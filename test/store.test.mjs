import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openStore, normalizePhone } from "../store.mjs";
async function call(s, u, id, b) {
  return await s.work(u, id, {
    requestId: randomUUID(),
    outcome: "Connected",
    temperature: "Hot",
    reason: "Changed decision",
    ...b,
  });
}
async function fixture(t) {
  const s = await testStore(t);
  const admin = await s.createUser({
      name: "Admin",
      email: "admin@example.test",
      password: "test-password-123",
      role: "admin",
    }),
    v = await s.createUser({
      name: "Vishal",
      email: "v@example.test",
      password: "test-password-123",
    }),
    a = await s.createUser({
      name: "Asha",
      email: "a@example.test",
      password: "test-password-123",
    });
  await s.importRows(admin, [
    { name: "Example Lead", phone: "9000000001", course: "PM" },
  ]);
  return { s, admin, v, a, id: (await s.list(admin)).items[0].id };
}
test("normalize Indian phone numbers and reject invalid values", async (t) => {
  assert.equal(normalizePhone("90000 00001"), "+919000000001");
  assert.equal(normalizePhone("+91-9000000001"), "+919000000001");
  assert.equal(normalizePhone("123"), null);
});
test("import validates and skips duplicates; agents cannot import", async (t) => {
  const { s, admin, v } = await fixture(t);
  const r = await s.importRows(admin, [
    { name: "Duplicate", phone: "+919000000001" },
    { name: "Invalid", phone: "1" },
    { name: "New", phone: "9000000002" },
  ]);
  assert.deepEqual([r.inserted, r.duplicates, r.invalid], [1, 1, 1]);
  await assert.rejects(
    async () => await s.importRows(v, [{ name: "X", phone: "9000000003" }]),
    /Administrator/,
  );
});
test("assignment resets status on transfer, retains full immutable history and correct ownership", async (t) => {
  const { s, admin, v, a, id } = await fixture(t);
  await s.assign(admin, [id], v.id, "");
  let l = (await s.detail(v, id)).lead;
  assert.equal(l.status, "Untouched");
  await assert.rejects(async () => await s.detail(a, id), /not found/);
  await assert.rejects(
    async () =>
      await call(s, v, id, {
        version: l.version,
        status: "Call Back",
        note: "No pickup",
        outcome: "Did not pick up",
      }),
    /follow-up/,
  );
  l = await call(s, v, id, {
    version: l.version,
    status: "Call Back",
    note: "No pickup",
    outcome: "Did not pick up",
    followUp: "2026-12-13T10:30",
    outcome: "Did not pick up",
  });
  l = await call(s, v, id, {
    version: l.version,
    status: "Not Interested",
    note: "Declined",
  });
  await assert.rejects(
    async () => await s.assign(admin, [id], a.id, ""),
    /reason/,
  );
  await s.assign(admin, [id], a.id, "Second review");
  assert.equal((await s.detail(a, id)).lead.status, "Untouched");
  assert.equal((await s.detail(a, id)).lead.follow_up, null);
  assert.equal((await s.detail(a, id)).history.length, 1);
  await assert.rejects(async () => await s.detail(v, id), /not found/);
  await assert.rejects(
    async () =>
      await call(s, v, id, {
        version: l.version,
        status: "Interested",
        note: "attempt",
      }),
    /not found/,
  );
  const d = await s.detail(admin, id);
  assert.equal(d.history.length, 5);
  assert.equal(d.assignments[1].final_status, "Not Interested");
  assert.equal(d.history[0].from_name, "Vishal");
  assert.equal(d.history[0].to_name, "Asha");
  assert.equal(s.run, undefined);
});
test("date report credits historical agent, distinct leads and call attempts", async (t) => {
  const { s, admin, v, a, id } = await fixture(t);
  await s.assign(admin, [id], v.id, "");
  let l = (await s.detail(v, id)).lead;
  l = await call(s, v, id, {
    version: l.version,
    status: "Interested",
    note: "Good",
  });
  l = await call(s, v, id, {
    version: l.version,
    status: "Not Interested",
    note: "Changed mind",
  });
  await s.assign(admin, [id], a.id, "Review");
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const r = await s.report(admin, day, day);
  const vr = r.find((u) => u.id === v.id),
    ar = r.find((u) => u.id === a.id);
  assert.deepEqual(
    [
      vr.received,
      vr.worked,
      vr.attempts,
      vr.interested,
      vr.transferred_out,
      vr.untouched_now,
    ],
    [1, 1, 2, 1, 1, 0],
  );
  assert.deepEqual([ar.received, ar.worked, ar.untouched_now], [1, 0, 1]);
  assert.equal((await s.report(a, day, day)).length, 1);
  assert.equal((await s.list(admin, { start: day, end: day })).total, 1);
  assert.equal((await s.list(a, { start: day, end: day })).total, 0);
});
test("same owner does not reset status; optimistic locking rejects stale update", async (t) => {
  const { s, admin, v, id } = await fixture(t);
  await s.assign(admin, [id], v.id, "");
  const l = (await s.detail(v, id)).lead;
  await call(s, v, id, {
    version: l.version,
    status: "Interested",
    note: "Good",
  });
  assert.deepEqual(await s.assign(admin, [id], v.id, ""), {
    assigned: 0,
    skipped: 1,
  });
  assert.equal((await s.detail(v, id)).lead.status, "Interested");
  await assert.rejects(
    async () =>
      await call(s, v, id, {
        version: l.version,
        status: "Converted",
        note: "Stale",
      }),
    /changed/,
  );
});
test("login, session revocation and access restrictions", async (t) => {
  const { s, admin, v, id } = await fixture(t);
  await assert.rejects(
    async () => await s.login(v.email, "wrong"),
    /Invalid login/,
  );
  const r = await s.login(v.email, "test-password-123");
  assert.equal((await s.session(r.token)).id, v.id);
  await s.logout(r.token);
  assert.equal(await s.session(r.token), null);
  await assert.rejects(
    async () => await s.assign(v, [id], v.id, ""),
    /Administrator/,
  );
  await assert.rejects(async () => await s.users(v), /Administrator/);
  assert.equal((await s.list(v)).total, 0);
});

async function testStore(t) {
  const s = await openStore(
    process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017",
    "test_" + randomUUID(),
  );
  t.after(async () => {
    try {
      await s.db.dropDatabase();
    } finally {
      await s.close();
    }
  });
  return s;
}
