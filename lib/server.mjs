import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";
import { openStore, fail } from "../store.mjs";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let storePromise;
async function getStore() {
  if (!storePromise) {
    storePromise = (async () => {
      const s = await openStore();
      if (!(await s.hasUsers())) {
        if (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD)
          throw Error(
            "Set ADMIN_EMAIL and ADMIN_PASSWORD (minimum 12 characters) to initialize the CRM.",
          );
        await s.createUser({
          name: process.env.ADMIN_NAME || "Administrator",
          email: process.env.ADMIN_EMAIL,
          password: process.env.ADMIN_PASSWORD,
          role: "admin",
        });
      }
      await s.recoverOutbox();
      return s;
    })();
  }
  return storePromise;
}
const store = new Proxy({}, {
  get(_, prop) {
    return (...args) => getStore().then((s) => s[prop].apply(s, args));
  },
});
const secure = process.env.COOKIE_SECURE === "true";
const providerURL = process.env.MESSAGE_PROVIDER_URL;
function startWorker() {
  if (!providerURL) return;
  if (
    new URL(providerURL).protocol !== "https:" ||
    !process.env.MESSAGE_PROVIDER_TOKEN
  )
    throw Error("Messaging requires HTTPS provider URL and token");
  let workerBusy = false;
  setInterval(async () => {
    if (workerBusy) return;
    workerBusy = true;
    try {
      const job = await store.claimOutbox();
      if (!job) return;
      try {
        const r = await fetch(providerURL, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + process.env.MESSAGE_PROVIDER_TOKEN,
            "Idempotency-Key": job.dedupe,
          },
          body: JSON.stringify({
            channel: job.channel,
            to: job.recipient,
            message: job.body,
            idempotencyKey: job.dedupe,
          }),
          signal: AbortSignal.timeout(15000),
        });
        const b = await r.json();
        if (!r.ok || !["Sent", "Delivered"].includes(b.status) || !b.reference)
          throw Error("Provider did not confirm delivery submission");
        await store.finishOutbox(job.id, {
          status: b.status,
          ref: String(b.reference),
        });
      } catch (e) {
        await store.finishOutbox(job.id, {
          status: "Failed",
          error: "Provider failed or not confirmed",
        });
      }
    } finally {
      workerBusy = false;
    }
  }, 5000).unref();
}
const safeEqual = (a, b) =>
  timingSafeEqual(
    createHash("sha256")
      .update(a || "")
      .digest(),
    createHash("sha256")
      .update(b || "")
      .digest(),
  );

const cookie = (token, maxAge = 43200) =>
  "session=" +
  token +
  "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" +
  maxAge +
  (secure ? "; Secure" : "");
const token = (req) =>
  req.headers.cookie?.match(/(?:^|; )session=([a-f0-9]{64})/)?.[1];
const attempts = new Map();
async function body(req, max = 25 * 1024 * 1024) {
  let chunks = [],
    size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) fail("Request too large", 413);
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
async function json(req) {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    fail("JSON required", 415);
  try {
    return JSON.parse((await body(req)).toString("utf8"));
  } catch (e) {
    if (e.status) throw e;
    fail("Invalid JSON");
  }
}
const aliases = {
  name: [
    "name",
    "customername",
    "leadname",
    "fullname",
    "studentname",
    "candidate name",
    "student",
    "candidate",
    "contactname",
  ],
  phone: [
    "phone",
    "phonenumber",
    "phoneno",
    "phnno",
    "mobile",
    "mobileno",
    "mobilenumber",
    "customerphone",
    "contactnumber",
    "contactno",
    "number",
    "whatsappnumber",
  ],
  email: ["email", "emailid", "customeremail", "emailaddress"],
  course: ["course", "product", "program", "programme", "interest"],
  source: ["source", "leadsource", "channel"],
  campaign: ["campaign", "campaignname"],
};
const key = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
function columnMap(rows) {
  if (
    !Array.isArray(rows) ||
    rows.length < 2 ||
    rows.length > 20001 ||
    !Array.isArray(rows[0]) ||
    rows[0].length > 100
  )
    fail("File needs a header and 1–20,000 data rows, at most 100 columns");
  const headers = rows[0].map(key);
  return Object.fromEntries(
    Object.entries(aliases).map(([k, a]) => [
      k,
      headers.findIndex((h) => a.map(key).includes(h)),
    ]),
  );
}
function mapRows(rows, override) {
  const indexes = columnMap(rows);
  if (override)
    for (const k of Object.keys(indexes)) {
      const n = Number(override[k]);
      if (!Number.isInteger(n) || n < -1 || n >= rows[0].length)
        fail("Invalid column mapping");
      indexes[k] = n;
    }
  if (indexes.name < 0 || indexes.phone < 0 || indexes.name === indexes.phone)
    fail("Map distinct Name and Phone columns");
  return rows
    .slice(1)
    .filter((r) => Array.isArray(r) && r.some((v) => String(v ?? "").trim()))
    .map((r) =>
      Object.fromEntries(
        Object.entries(indexes).map(([k, i]) => [k, i < 0 ? "" : (r[i] ?? "")]),
      ),
    );
}
function parseCSV(text) {
  const rows = [];
  let row = [],
    v = "",
    quoted = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    let c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        v += '"';
        i++;
      } else if (c === '"') quoted = false;
      else v += c;
    } else if (c === '"' && v === "") quoted = true;
    else if (c === ",") {
      row.push(v);
      v = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(v);
      rows.push(row);
      row = [];
      v = "";
    } else v += c;
  }
  if (quoted) fail("Unclosed CSV quote");
  if (v || row.length) {
    row.push(v);
    rows.push(row);
  }
  return rows;
}
function checkZip(data) {
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--)
    if (data.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) fail("Invalid XLSX archive");
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16),
    total = 0;
  if (count > 1000 || count === 65535) fail("Workbook archive too large", 413);
  for (let i = 0; i < count; i++) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50)
      fail("Invalid XLSX archive");
    total += data.readUInt32LE(offset + 24);
    if (total > 80 * 1024 * 1024) fail("Expanded workbook too large", 413);
    offset +=
      46 +
      data.readUInt16LE(offset + 28) +
      data.readUInt16LE(offset + 30) +
      data.readUInt16LE(offset + 32);
  }
}
async function importFile(req, raw = false) {
  const data = await body(req, 10 * 1024 * 1024);
  const fmt = req.headers["x-file-format"];
  if (fmt === "csv") {
    const rows = parseCSV(data.toString("utf8"));
    columnMap(rows);
    return raw ? rows : mapRows(rows);
  }
  if (fmt === "xlsx") {
    checkZip(data);
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(data);
    } catch {
      fail("Invalid Excel workbook");
    }
    const sheet = wb.worksheets[0];
    if (!sheet || sheet.rowCount > 20001 || sheet.columnCount > 100)
      fail(
        "Excel first sheet must have at most 20,000 data rows and 100 columns",
      );
    const rows = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      rows.push(
        Array.from({ length: sheet.columnCount }, (_, i) => {
          const c = row.getCell(i + 1);
          return typeof c.value === "number" ? String(c.value) : c.text;
        }),
      );
    });
    columnMap(rows);
    return raw ? rows : mapRows(rows);
  }
  fail("Upload CSV or XLSX", 415);
}
const assets = {
  "/": "index.html",
  "/crm-client.js": "crm-client.js",
  "/styles.css": "styles.css",
};
export const app = async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  const send = (status, data) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(data));
  };
  try {
    const url = new URL(req.url, "http://local"),
      p = url.pathname,
      m = req.method;
    if (m === "GET" && assets[p]) {
      const f = assets[p];
      res.writeHead(200, {
        "Content-Type":
          {
            ".html": "text/html",
            ".js": "text/javascript",
            ".css": "text/css",
          }[extname(f)] + "; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      return res.end(readFileSync(resolve(root, "public", f)));
    }
    if (!p.startsWith("/api/")) return send(404, { error: "Not found" });
    if (p === "/api/inbound/webhook" && m === "POST") {
      if (
        !process.env.INBOUND_TOKEN ||
        !safeEqual(
          req.headers.authorization,
          "Bearer " + process.env.INBOUND_TOKEN,
        )
      )
        fail("Not authorized", 401);
      const b = await json(req);
      if (!b.externalId) fail("External ID required");
      const actor = await store.activeAdmin();
      if (!actor) fail("No administrator available", 503);
      return send(201, await store.inbound(actor, b));
    }
    if (m !== "GET" && req.headers["x-crm-request"] !== "1")
      fail("Invalid request origin", 403);
    if (p === "/api/login" && m === "POST") {
      const ip =
          req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
          req.socket?.remoteAddress ||
          "unknown",
        entry = attempts.get(ip) || { n: 0, until: Date.now() + 60000 };
      if (entry.until < Date.now()) {
        entry.n = 0;
        entry.until = Date.now() + 60000;
      }
      entry.n++;
      attempts.set(ip, entry);
      if (entry.n > 15) fail("Too many attempts. Wait a minute.", 429);
      const b = await json(req),
        r = await store.login(b.email, b.password);
      attempts.delete(ip);
      res.setHeader("Set-Cookie", cookie(r.token));
      return send(200, r.user);
    }
    const user = await store.session(token(req));
    if (!user) fail("Sign in required", 401);
    if (p === "/api/me" && m === "GET") return send(200, user);
    if (p === "/api/logout" && m === "POST") {
      await store.logout(token(req));
      res.setHeader("Set-Cookie", cookie("", 0));
      return send(200, { ok: true });
    }
    if (p === "/api/users" && m === "GET")
      return send(200, await store.users(user));
    if (/^\/api\/users\/\d+$/.test(p) && m === "PATCH")
      return send(
        200,
        await store.updateUser(
          user,
          Number(p.split("/").pop()),
          await json(req),
        ),
      );
    if (p === "/api/users" && m === "POST") {
      if (user.role !== "admin") fail("Administrator access required", 403);
      return send(201, await store.createUser(await json(req)));
    }
    if (p === "/api/team/performance" && m === "GET")
      return send(200, await store.teamPerformance(user));
    const employee = p.match(/^\/api\/team\/(\d+)\/activity$/);
    if (employee && m === "GET")
      return send(
        200,
        await store.employeeActivity(
          user,
          Number(employee[1]),
          Object.fromEntries(url.searchParams),
        ),
      );
    if (p === "/api/summary" && m === "GET")
      return send(200, await store.summary(user));
    if (p === "/api/leads" && m === "GET")
      return send(
        200,
        await store.list(user, Object.fromEntries(url.searchParams)),
      );
    if (p === "/api/leads" && m === "POST")
      return send(201, await store.importRows(user, [await json(req)]));
    if (p === "/api/import/columns" && m === "POST") {
      if (user.role !== "admin") fail("Administrator access required", 403);
      const rows = await importFile(req, true);
      return send(200, {
        grid: rows,
        mapping: columnMap(rows),
        headers: rows[0],
      });
    }
    if (p === "/api/import/map-preview" && m === "POST") {
      if (user.role !== "admin") fail("Administrator access required", 403);
      const b = await json(req),
        rows = mapRows(b.grid, b.mapping),
        result = await store.preview(user, rows);
      return send(200, { ...result, valid: undefined, rows });
    }
    if (p === "/api/import/preview" && m === "POST") {
      if (user.role !== "admin") fail("Administrator access required", 403);
      const rows = await importFile(req),
        result = await store.preview(user, rows);
      return send(200, { ...result, valid: undefined, rows });
    }
    if (p === "/api/import/confirm" && m === "POST") {
      const b = await json(req);
      return send(
        200,
        await store.importRows(user, b.rows, b.autoAssign === true),
      );
    }
    if (p === "/api/import" && m === "POST") {
      if (user.role !== "admin") fail("Administrator access required", 403);
      return send(200, await store.importRows(user, await importFile(req)));
    }
    if (p === "/api/inbound" && m === "POST")
      return send(201, await store.inbound(user, await json(req)));
    if (p === "/api/auto-assign" && m === "POST") {
      const b = await json(req);
      return send(200, await store.autoAssign(user, b.ids));
    }
    if (p === "/api/settings" && m === "GET")
      return send(200, {
        ...(await store.settings(user)),
        providerConfigured: !!providerURL,
      });
    if (p === "/api/settings" && m === "POST")
      return send(200, await store.settings(user, await json(req)));
    if (p === "/api/routing" && m === "POST")
      return send(200, await store.routing(user, await json(req)));
    if (p === "/api/notifications" && m === "GET")
      return send(200, await store.notifications(user));
    if (p === "/api/notifications/read" && m === "POST")
      return send(200, { read: await store.readNotifications(user) });
    if (p === "/api/report/metrics" && m === "GET")
      return send(
        200,
        await store.metrics(
          user,
          url.searchParams.get("start"),
          url.searchParams.get("end"),
        ),
      );
    if (p === "/api/campaigns" && m === "GET")
      return send(200, await store.campaigns(user));
    if (p === "/api/campaigns" && m === "POST")
      return send(201, await store.createCampaign(user, await json(req)));
    if (p === "/api/campaigns/preview" && m === "POST")
      return send(200, await store.campaignPreview(user, await json(req)));
    const campaign = p.match(
      /^\/api\/campaigns\/(\d+)(?:\/(approve|cancel))?$/,
    );
    if (campaign) {
      const id = Number(campaign[1]);
      if (m === "GET" && !campaign[2])
        return send(200, await store.campaignDetail(user, id));
      if (m === "POST" && campaign[2])
        return send(
          200,
          campaign[2] === "approve"
            ? await store.approveCampaign(user, id)
            : await store.cancelCampaign(user, id),
        );
    }
    if (p === "/api/outbox" && m === "GET") {
      if (user.role !== "admin") fail("Administrator access required", 403);
      return send(200, await store.outbox());
    }
    if (p === "/api/export" && m === "GET") {
      if (user.role !== "admin") fail("Administrator access required", 403);
      const q = Object.fromEntries(url.searchParams),
        { total } = await store.list(user, { ...q, limit: 1 });
      if (total > 20000) fail("Filter export to at most 20,000 rows");
      const rows = [];
      for (let page = 1; page <= Math.ceil(total / 200); page++)
        rows.push(
          ...(await store.list(user, { ...q, page, limit: 200 })).items,
        );
      const csv = (v) =>
        '"' +
        String(v ?? "")
          .replace(/^[=+@-]/, "'$&")
          .replaceAll('"', '""') +
        '"';
      const headers = [
        "id",
        "name",
        "phone",
        "email",
        "course",
        "source",
        "owner_name",
        "status",
        "temperature",
        "reason",
        "current_attempts",
        "lifetime_attempts",
        "follow_up",
        "created_at",
        "archived_at",
      ];
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="leadflow-export.csv"',
        "Cache-Control": "no-store",
      });
      return res.end(
        [
          headers.join(","),
          ...rows.map((l) => headers.map((k) => csv(l[k])).join(",")),
        ].join("\r\n"),
      );
    }

    if (p === "/api/assign" && m === "POST") {
      const b = await json(req);
      return send(200, await store.assign(user, b.ids, b.ownerId, b.reason));
    }
    if (p === "/api/report/daily" && m === "GET")
      return send(
        200,
        await store.dailyReport(
          user,
          url.searchParams.get("start"),
          url.searchParams.get("end"),
        ),
      );
    if (p === "/api/report" && m === "GET")
      return send(
        200,
        await store.report(
          user,
          url.searchParams.get("start"),
          url.searchParams.get("end"),
        ),
      );
    const match = p.match(
      /^\/api\/leads\/(\d+)(?:\/(work|edit|archive|restore|review|communicate))?$/,
    );
    if (match) {
      const id = Number(match[1]),
        action = match[2];
      if (m === "GET" && !action)
        return send(200, await store.detail(user, id));
      if (m === "POST" && action) {
        const b = await json(req);
        const methods = {
          work: store.work,
          edit: store.edit,
          archive: async (u, i, b) => await store.archive(u, i, b),
          restore: async (u, i, b) => await store.archive(u, i, b, true),
          review: store.reviewLead,
          communicate: store.communicate,
        };
        return send(200, await methods[action](user, id, b));
      }
    }
    return send(404, { error: "Not found" });
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent)
      send(e.status || 500, {
        error: e.status ? e.message : "Unexpected server error",
      });
    else res.end();
  }
};

export async function startServer() {
  try {
    await getStore();
    startWorker();
  } catch (e) {
    console.error(e.message || e);
    process.exit(1);
  }
  const server = http.createServer(app);
  server.requestTimeout = 30000;
  const host = process.env.HOST || "0.0.0.0";
  let port = Number(process.env.PORT) || 3000;
  function retryBusyPort(error) {
    if (error.code !== "EADDRINUSE" || port === 0) throw error;
    const next = port === 65535 ? 0 : port + 1;
    console.warn(`Port ${port} is busy. Trying ${next || "an available port"}.`);
    port = next;
    server.listen(port, host);
  }
  server.on("error", retryBusyPort);
  server.once("listening", () => {
    server.off("error", retryBusyPort);
    const address = host === "0.0.0.0" ? "localhost" : host;
    const hostname = address.includes(":") ? `[${address}]` : address;
    console.log(`Leadflow CRM running on port ${server.address().port} at http://${hostname}:${server.address().port}`);
  });
  server.listen(port, host);
}
