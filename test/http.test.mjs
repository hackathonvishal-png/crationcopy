import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
test("HTTP integration: CSV, XLSX, role permissions and report", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "leadflow-test-"));
  const port = 32000 + Math.floor(Math.random() * 10000);
  const database = "test_" + randomUUID();
  const child = spawn(process.execPath, ["server.mjs"], {
    env: {
      ...process.env,
      MONGODB_URI: process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017",
      MONGODB_DB: database,
      ADMIN_EMAIL: "admin@example.test",
      ADMIN_PASSWORD: "test-password-123",
      PORT: String(port),
      HOST: "127.0.0.1",
      COOKIE_SECURE: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    child.kill();
    await new Promise((r) => child.once("exit", r));
    const { MongoClient } = await import("mongodb");
    const c = new MongoClient(
      process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017",
    );
    await c.db(database).dropDatabase();
    await c.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Server timeout")), 8000);
    child.stdout.on("data", (d) => {
      if (String(d).includes("running on port")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("Server exited: " + code));
    });
  });
  const base = "http://127.0.0.1:" + port,
    common = { "X-CRM-Request": "1" };
  let cookie = "";
  async function req(path, method = "GET", body, headers = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...common,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body && !(body instanceof Uint8Array)
          ? { "Content-Type": "application/json" }
          : {}),
        ...headers,
      },
      body:
        body instanceof Uint8Array
          ? body
          : body
            ? JSON.stringify(body)
            : undefined,
    });
    return { res, obj: await res.json() };
  }
  let r = await req("/api/login", "POST", {
    email: "admin@example.test",
    password: "test-password-123",
  });
  assert.equal(r.res.status, 200);
  cookie = r.res.headers.get("set-cookie").split(";")[0];
  r = await req("/api/users", "POST", {
    name: "Vishal",
    email: "v@example.test",
    password: "test-password-123",
  });
  const agent = r.obj.id;
  assert.equal(r.res.status, 201);
  r = await req(
    "/api/import",
    "POST",
    Buffer.from(
      'Customer Name,Customer Phone,Email,Course\n"Lead, One",9000000001,lead@example.test,PM\n',
    ),
    { "X-File-Format": "csv", "Content-Type": "application/octet-stream" },
  );
  assert.equal(r.obj.inserted, 1);
  const w = new ExcelJS.Workbook();
  const sh = w.addWorksheet("Leads");
  sh.addRow(["Name", "Phone"]);
  sh.addRow(["Second", 9000000002]);
  const bytes = await w.xlsx.writeBuffer();
  r = await req("/api/import", "POST", bytes, {
    "X-File-Format": "xlsx",
    "Content-Type": "application/octet-stream",
  });
  assert.equal(r.obj.inserted, 1);
  const mapped = await req(
    "/api/import/columns",
    "POST",
    Buffer.from("Person,Contact,Program\nMapped,9000000003,BA\n"),
    { "X-File-Format": "csv", "Content-Type": "application/octet-stream" },
  );
  assert.equal(mapped.res.status, 200);
  const p = await req("/api/import/map-preview", "POST", {
    grid: mapped.obj.grid,
    mapping: {
      name: 0,
      phone: 1,
      email: -1,
      course: 2,
      source: -1,
      campaign: -1,
    },
  });
  assert.equal(p.obj.inserted, 1);
  assert.equal(p.obj.rows[0].course, "BA");
  r = await req("/api/leads");
  assert.equal(r.obj.total, 2);
  const lead = r.obj.items[0].id;
  r = await req("/api/assign", "POST", {
    ids: [lead],
    ownerId: agent,
    reason: "",
  });
  assert.equal(r.obj.assigned, 1);
  r = await req("/api/login", "POST", {
    email: "v@example.test",
    password: "test-password-123",
  });
  cookie = r.res.headers.get("set-cookie").split(";")[0];
  r = await req("/api/leads");
  assert.equal(r.obj.total, 1);
  assert.equal(r.obj.items[0].status, "Untouched");
  r = await req("/api/leads/" + lead + "/work", "POST", {
    version: r.obj.items[0].version,
    status: "Interested",
    note: "Good conversation",
    outcome: "Connected",
    temperature: "Hot",
    requestId: "http-call-1",
  });
  assert.equal(r.obj.status, "Interested");
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  r = await req("/api/report/daily?start=" + day + "&end=" + day);
  assert.equal(r.obj[0].worked, 1);
  assert.equal((await req("/api/users")).res.status, 403);
  assert.equal((await req("/api/team/performance")).res.status, 403);
  assert.equal((await req("/api/team/" + agent + "/activity")).res.status, 403);
  r = await req("/api/login", "POST", {
    email: "admin@example.test",
    password: "test-password-123",
  });
  cookie = r.res.headers.get("set-cookie").split(";")[0];
  r = await req("/api/team/performance");
  assert.equal(r.res.status, 200);
  const member = r.obj.find((u) => u.id === agent);
  assert.equal(member.interested_now, 1);
  assert.equal(member.last_activity.note, "Good conversation");
  r = await req(
    "/api/team/" + agent + "/activity?start=" + day + "&end=" + day,
  );
  assert.equal(r.res.status, 200);
  assert.equal(r.obj.period.calls, 1);
  assert.equal(r.obj.activity[0].lead_id, lead);
  assert.equal((await req("/api/team/99999/activity")).res.status, 404);
  assert.equal((await fetch(base)).status, 200);
});
