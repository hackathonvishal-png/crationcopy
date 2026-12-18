import { migrate } from "../migrate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../store.mjs";
async function fixture(t) {
  let s = await testStore(t);
  const admin = await s.createUser({
      name: "Admin",
      email: "admin@example.test",
      password: "test-password-123",
      role: "admin",
    }),
    a = await s.createUser({
      name: "Vishal",
      email: "v@example.test",
      password: "test-password-123",
      capacity: 2,
    }),
    b = await s.createUser({
      name: "Rahul",
      email: "r@example.test",
      password: "test-password-123",
      capacity: 2,
    });
  return { s, admin, a, b };
}
async function add(s, admin, n = 1) {
  await s.importRows(
    admin,
    Array.from({ length: n }, (_, i) => ({
      name: "Lead " + i,
      phone: "90000000" + String(i).padStart(2, "0"),
      email: "lead" + i + "@example.test",
      course: "PM",
      source: "Website",
    })),
  );
  return (await s.list(admin, { limit: 200 })).items
    .map((l) => l.id)
    .sort((a, b) => a - b);
}
async function call(s, a, id, data = {}) {
  return await s.work(a, id, {
    version: (await s.detail(a, id)).lead.version,
    outcome: "Connected",
    status: "Interested",
    temperature: "Hot",
    note: "Discussed course",
    requestId: randomUUID(),
    ...data,
  });
}
test("preview has no writes; confirm deduplicates in transaction", async (t) => {
  const { s, admin } = await fixture(t);
  const rows = [
    { name: "A", phone: "9000000000" },
    { name: "B", phone: "+919000000000" },
    { name: "X", phone: "bad" },
  ];
  let p = await s.preview(admin, rows);
  assert.deepEqual([p.inserted, p.duplicates, p.invalid], [1, 1, 1]);
  assert.equal((await s.list(admin)).total, 0);
  await s.importRows(admin, rows);
  assert.equal((await s.preview(admin, rows)).inserted, 0);
});
test("attempts, required reasons, retry review, idempotency and reassignment", async (t) => {
  const { s, admin, a, b } = await fixture(t),
    [id] = await add(s, admin);
  await s.assign(admin, [id], a.id, "");
  await assert.rejects(
    async () => await call(s, a, id, { temperature: "" }),
    /temperature/,
  );
  const req = {
    version: (await s.detail(a, id)).lead.version,
    outcome: "Did not pick up",
    status: "Call Back",
    note: "No answer",
    followUp: "2026-12-17T11:00",
    requestId: "first",
  };
  await s.work(a, id, req);
  await s.work(a, id, req);
  await call(s, a, id, { status: "Contacting", outcome: "Switched off" });
  let l = await call(s, a, id, {
    status: "Contacting",
    outcome: "No incoming",
  });
  assert.equal(l.current_attempts, 3);
  assert.equal(l.review, 1);
  assert.equal(
    (await s.list(admin, { attempts: 2, attemptsOp: "gt" })).total,
    1,
  );
  await s.assign(admin, [id], b.id, "Review");
  l = (await s.detail(b, id)).lead;
  assert.deepEqual(
    [l.status, l.current_attempts, l.lifetime_attempts, l.follow_up],
    ["Untouched", 0, 3, null],
  );
  await assert.rejects(async () => await s.work(a, id, req), /not found/);
  assert.equal((await s.detail(b, id)).history.length, 1);
});
test("IST callbacks and distinct status/outcome validation", async (t) => {
  const { s, admin, a } = await fixture(t),
    [id] = await add(s, admin);
  await s.assign(admin, [id], a.id, "");
  await assert.rejects(
    async () => await call(s, a, id, { status: "Not Interested", reason: "" }),
    /loss reason/,
  );
  await assert.rejects(
    async () =>
      await call(s, a, id, {
        status: "Enrolled",
        enrollmentRef: "",
        enrollmentDate: "2026-12-16",
      }),
    /Enrollment reference/,
  );
  const l = await call(s, a, id, {
    status: "Call Back",
    outcome: "Did not pick up",
    followUp: "2026-12-17T11:00",
  });
  assert.equal(l.follow_up, "2026-12-17T05:30:00.000Z");
  assert.equal(
    (
      await s.list(a, {
        callbackStart: "2026-12-17",
        callbackEnd: "2026-12-17",
      })
    ).total,
    1,
  );
});
test("round robin respects capacity, unavailable agents and no eligible fallback", async (t) => {
  const { s, admin, a, b } = await fixture(t),
    ids = await add(s, admin, 5);
  await s.routing(admin, { team: "Admissions", enabled: true });
  const r = await s.autoAssign(admin, ids);
  assert.deepEqual(r, { assigned: 4, skipped: 1 });
  assert.equal((await s.list(a)).total, 2);
  assert.equal((await s.list(b)).total, 2);
  assert.equal((await s.list(admin, { owner: "unassigned" })).total, 1);
  assert.equal((await s.autoAssign(admin, ids)).assigned, 0);
});
test("deactivation revokes existing session and exposes handoff queue", async (t) => {
  const { s, admin, a } = await fixture(t),
    [id] = await add(s, admin);
  await s.assign(admin, [id], a.id, "");
  const token = (await s.login(a.email, "test-password-123")).token;
  await s.updateUser(admin, a.id, { active: false });
  assert.equal(await s.session(token), null);
  assert.equal((await s.list(admin, { handoff: 1 })).total, 1);
  await assert.rejects(
    async () => await s.assign(admin, [id], a.id, "Retry"),
    /active available/,
  );
});
test("archive is admin-only, restore keeps historical calls and opt-out", async (t) => {
  const { s, admin, a } = await fixture(t),
    [id] = await add(s, admin);
  await s.assign(admin, [id], a.id, "");
  await call(s, a, id);
  let l = (await s.detail(a, id)).lead;
  await assert.rejects(
    async () => await s.archive(a, id, { version: l.version, reason: "x" }),
    /Administrator/,
  );
  await s.edit(a, id, {
    version: l.version,
    consent: "opt-out",
    evidence: "Requested do not contact",
  });
  l = (await s.detail(admin, id)).lead;
  await s.archive(admin, id, {
    version: l.version,
    reason: "Archive requested",
  });
  assert.equal((await s.list(admin)).total, 0);
  assert.equal((await s.list(admin, { archive: 1 })).total, 1);
  await assert.rejects(async () => await s.detail(a, id), /not found/);
  l = (await s.detail(admin, id)).lead;
  await s.archive(
    admin,
    id,
    { version: l.version, reason: "Review", true: 1 },
    true,
  );
  l = (await s.detail(admin, id)).lead;
  assert.equal(l.consent, "opt-out");
  assert.equal(l.lifetime_attempts, 1);
  await assert.rejects(async () => await call(s, a, id), /opted out/);
});
test("inbound repeat idempotency preserves ownership and honors opt-out", async (t) => {
  const { s, admin, a } = await fixture(t);
  await s.routing(admin, { team: "Admissions", enabled: true });
  const data = {
    name: "Inbound",
    phone: "9000000000",
    course: "PM",
    source: "Website",
    externalId: "event-1",
    consent: "opt-in",
    evidence: "Form checkbox",
  };
  let r = await s.inbound(admin, data);
  assert.equal((await s.detail(admin, r.leadId)).lead.owner_id, a.id);
  assert.equal((await s.inbound(admin, data)).duplicate, true);
  assert.equal(
    (
      await s.inbound(admin, {
        ...data,
        externalId: "event-2",
        consent: "opt-out",
        evidence: "request",
      })
    ).repeat,
    true,
  );
  assert.equal((await s.list(admin, { repeat: 1 })).total, 1);
  assert.equal((await s.detail(admin, r.leadId)).lead.consent, "opt-out");
  assert.equal((await s.list(admin)).total, 1);
});
test("campaign approval excludes unknown consent, rechecks queued opt-out and cap", async (t) => {
  const { s, admin, a } = await fixture(t),
    [id, other] = await add(s, admin, 2);
  let l = (await s.detail(admin, id)).lead;
  await s.edit(admin, id, {
    version: l.version,
    consent: "opt-in",
    evidence: "Website checkbox",
  });
  const cfg = {
    name: "Welcome",
    channel: "email",
    template: "Hello {{name}}",
    kind: "Campaign",
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
    maxRecipients: 1,
    segment: { course: "PM" },
  };
  assert.equal((await s.campaignPreview(admin, cfg)).eligible, 1);
  let c = await s.createCampaign(admin, cfg);
  await assert.rejects(
    async () => await s.approveCampaign(a, c.id),
    /Administrator/,
  );
  assert.equal((await s.approveCampaign(admin, c.id)).queued, 1);
  l = (await s.detail(admin, id)).lead;
  await s.edit(admin, id, {
    version: l.version,
    consent: "opt-out",
    evidence: "unsubscribe",
  });
  assert.equal(await s.claimOutbox(), null);
  assert.equal((await s.campaigns(admin))[0].suppressed, 1);
  assert.equal((await s.detail(admin, other)).lead.consent, "unknown");
});
test("provider result and 30-day explicit attribution", async (t) => {
  const { s, admin, a } = await fixture(t),
    [id] = await add(s, admin);
  let l = (await s.detail(admin, id)).lead;
  await s.edit(admin, id, {
    version: l.version,
    consent: "opt-in",
    evidence: "Form",
  });
  await s.assign(admin, [id], a.id, "");
  let c = await s.createCampaign(admin, {
    name: "PM",
    channel: "email",
    template: "Hello",
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
    maxRecipients: 1,
  });
  await s.approveCampaign(admin, c.id);
  const job = await s.claimOutbox();
  assert.ok(job);
  await s.finishOutbox(job.id, { status: "Delivered", ref: "provider-id" });
  assert.equal((await s.campaigns(admin))[0].delivered, 1);
  await call(s, a, id, { campaignId: c.id });
  assert.equal((await s.campaigns(admin))[0].interested, 1);
  await assert.rejects(
    async () => await call(s, a, id, { campaignId: 999 }),
    /confirmed send/,
  );
});
test("notifications are scoped and read state persists", async (t) => {
  const { s, admin, a, b } = await fixture(t),
    [id] = await add(s, admin);
  await s.assign(admin, [id], a.id, "");
  assert.equal(
    (await s.notifications(a)).filter((n) => n.kind === "assignment").length,
    1,
  );
  assert.equal((await s.notifications(b)).length, 0);
  await s.readNotifications(a);
  assert.ok((await s.notifications(a))[0].read_at);
});
test("migration preserves historical work events without fabricating verified calls", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "leadflow-v2-")),
    path = join(dir, "old.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let old = new DatabaseSync(path);
  old.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE,password TEXT NOT NULL,role TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE TABLE leads(id INTEGER PRIMARY KEY,name TEXT NOT NULL,phone TEXT UNIQUE,email TEXT NOT NULL DEFAULT '',course TEXT NOT NULL DEFAULT '',source TEXT NOT NULL DEFAULT '',owner_id INTEGER,status TEXT NOT NULL DEFAULT 'Untouched',assignment_id INTEGER,assigned_at TEXT,updated_at TEXT NOT NULL,created_at TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 0,follow_up TEXT);
 CREATE TABLE assignments(id INTEGER PRIMARY KEY,lead_id INTEGER,owner_id INTEGER,by_id INTEGER,start_at TEXT,end_at TEXT,final_status TEXT,reason TEXT);
 CREATE TABLE events(id INTEGER PRIMARY KEY,lead_id INTEGER,assignment_id INTEGER,actor_id INTEGER,kind TEXT,previous_status TEXT,new_status TEXT,from_owner INTEGER,to_owner INTEGER,note TEXT,follow_up TEXT,at TEXT);
 INSERT INTO users VALUES(1,'Admin','admin@example.test','unused','admin','2026-12-01T00:00:00Z'),(2,'Agent','agent@example.test','unused','agent','2026-12-01T00:00:00Z');
 INSERT INTO leads(id,name,phone,owner_id,status,assignment_id,updated_at,created_at,follow_up) VALUES(1,'Old','+919000000001',2,'Converted',1,'2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','2026-12-03');
 INSERT INTO assignments VALUES(1,1,2,1,'2026-12-01T00:00:00Z',NULL,NULL,'');
 INSERT INTO events VALUES(1,1,1,2,'worked','Interested','Converted',2,2,'Legacy conversion','2026-12-03','2026-12-01T00:00:00Z');`);
  old.close();
  const s = await testStore(t);
  await migrate(path, s.db);
  const admin = { id: 1, role: "admin" },
    d = await s.detail(admin, 1);
  assert.equal(d.lead.status, "Converted");
  assert.equal(d.lead.lifetime_attempts, 0);
  assert.equal(d.lead.follow_up, "2026-12-03");
  assert.equal(d.history[0].note, "Legacy conversion");
  assert.equal(
    (await s.report(admin, "2026-12-01", "2026-12-01"))[0].legacy_updates,
    1,
  );
  assert.equal(
    (await s.report(admin, "2026-12-01", "2026-12-01"))[0].attempts,
    0,
  );
});
test("scheduled second touch stops on an attributed inbound reply", async (t) => {
  const { s, admin, a } = await fixture(t),
    [id] = await add(s, admin);
  let l = (await s.detail(admin, id)).lead;
  await s.edit(admin, id, {
    version: l.version,
    consent: "opt-in",
    evidence: "Form",
  });
  await s.assign(admin, [id], a.id, "");
  let c = await s.createCampaign(admin, {
    name: "Follow-up",
    channel: "email",
    template: "Hello",
    followupTemplate: "Any questions?",
    followupHours: 24,
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
    maxRecipients: 1,
  });
  await s.approveCampaign(admin, c.id);
  const job = await s.claimOutbox();
  await s.finishOutbox(job.id, { status: "Sent", ref: "first-message" });
  assert.equal(
    await s.db
      .collection("outbox")
      .countDocuments({ campaign_id: c.id, step: 2, status: "Queued" }),
    1,
  );
  l = (await s.detail(a, id)).lead;
  await s.communicate(a, id, {
    version: l.version,
    channel: "email",
    direction: "inbound",
    note: "Replied",
    campaignId: c.id,
  });
  await s.db
    .collection("outbox")
    .updateMany({ step: 2 }, { $set: { next_at: new Date().toISOString() } });
  assert.equal(await s.claimOutbox(), null);
  assert.equal(
    (await s.db.collection("outbox").findOne({ step: 2 })).status,
    "Suppressed",
  );
  assert.equal((await s.campaigns(admin))[0].replies, 1);
});

test("team portfolio counts current ownership while last activity retains original employee attribution", async (t) => {
  const { s, admin, a, b } = await fixture(t),
    [first, second, third] = await add(s, admin, 3);
  await s.assign(admin, [first, second, third], a.id, "");
  let snapshot = (await s.teamPerformance(admin)).find((u) => u.id === a.id);
  assert.equal(snapshot.assigned_now, 3);
  assert.equal(snapshot.interested_now, 0);
  assert.equal(snapshot.last_activity, null);
  await call(s, a, first, { temperature: "Hot", note: "First conversation" });
  await call(s, a, first, {
    temperature: "Hot",
    note: "Second conversation; still interested",
  });
  await call(s, a, second, { temperature: "Cold", note: "Cold prospect" });
  await call(s, a, third, {
    status: "Call Back",
    outcome: "Did not pick up",
    followUp: "2026-12-17T11:00",
    note: "Retry tomorrow",
  });
  snapshot = (await s.teamPerformance(admin)).find((u) => u.id === a.id);
  assert.deepEqual(
    [
      snapshot.interested_now,
      snapshot.hot_now,
      snapshot.cold_now,
      snapshot.callback_now,
    ],
    [2, 1, 1, 1],
  );
  assert.equal(snapshot.last_activity.lead_id, third);
  assert.equal(snapshot.last_activity.new_status, "Call Back");
  assert.equal(snapshot.last_activity.outcome, "Did not pick up");
  assert.equal(snapshot.last_activity.note, "Retry tomorrow");
  const lastId = snapshot.last_activity.id;
  await s.assign(admin, [first, third], b.id, "Manager redistribution");
  const after = await s.teamPerformance(admin),
    old = after.find((u) => u.id === a.id),
    next = after.find((u) => u.id === b.id);
  assert.deepEqual(
    [
      old.assigned_now,
      old.interested_now,
      next.assigned_now,
      next.interested_now,
      next.untouched_now,
    ],
    [1, 1, 2, 0, 2],
  );
  assert.equal(old.last_activity.id, lastId);
  assert.equal(next.last_activity, null);
  const archived = (await s.detail(admin, second)).lead;
  await s.archive(admin, second, {
    version: archived.version,
    reason: "Archived after review",
  });
  assert.deepEqual(
    [
      (await s.teamPerformance(admin, a.id))[0].assigned_now,
      (await s.teamPerformance(admin, a.id))[0].interested_now,
    ],
    [0, 0],
  );
  const detail = await s.employeeActivity(admin, a.id, { limit: 2 });
  assert.deepEqual(
    [
      detail.period.worked,
      detail.period.calls,
      detail.period.interested,
      detail.total,
    ],
    [3, 4, 2, 4],
  );
  assert.equal(detail.activity[0].lead_id, third);
  assert.equal(detail.activity.length, 2);
  assert.equal(
    (await s.employeeActivity(admin, a.id, { limit: 2, page: 2 })).activity
      .length,
    2,
  );
  assert.equal(
    (await s.list(admin, { owner: b.id, status: "Interested" })).total,
    0,
  );
});

test("employee activity date ranges are IST, pagination is bounded and employee details are admin-only", async (t) => {
  const { s, admin, a, b } = await fixture(t),
    [id] = await add(s, admin);
  await s.assign(admin, [id], a.id, "");
  let seq = 500;
  const insert = (at, kind, note) =>
    s.db
      .collection("events")
      .insertOne({
        id: ++seq,
        lead_id: id,
        actor_id: a.id,
        kind,
        new_status: "Interested",
        outcome: "Connected",
        note,
        at,
      });
  await insert("2026-12-15T18:29:59.999Z", "call", "Outside IST date");
  await insert("2026-12-15T18:30:00.000Z", "call", "Start of IST date");
  await insert(
    "2026-12-16T18:29:59.999Z",
    "communication",
    "Last action within day",
  );
  await insert(
    "2026-12-16T18:29:59.999Z",
    "worked",
    "Same timestamp, higher ID",
  );
  await insert(
    "2026-12-16T18:30:00.000Z",
    "campaign communication",
    "Automated; excluded",
  );
  let d = await s.employeeActivity(admin, a.id, {
    start: "2026-12-16",
    end: "2026-12-16",
  });
  assert.equal(d.total, 3);
  assert.equal(d.period.calls, 1);
  assert.equal(d.period.legacy_updates, 1);
  assert.equal(d.activity[0].note, "Same timestamp, higher ID");
  assert.equal(d.member.last_activity.note, "Same timestamp, higher ID");
  assert.equal(
    (
      await s.employeeActivity(admin, a.id, {
        start: "2026-12-01",
        end: "2026-12-01",
      })
    ).total,
    0,
  );
  assert.equal(
    (await s.employeeActivity(admin, b.id)).member.last_activity,
    null,
  );
  await assert.rejects(async () => await s.teamPerformance(a), /Administrator/);
  await assert.rejects(
    async () => await s.employeeActivity(a, b.id),
    /Administrator/,
  );
  await assert.rejects(
    async () => await s.employeeActivity(admin, 9999),
    /Employee not found/,
  );
  await assert.rejects(
    async () => await s.employeeActivity(admin, a.id, { limit: 101 }),
    /Invalid activity pagination/,
  );
  await assert.rejects(
    async () =>
      await s.employeeActivity(admin, a.id, {
        start: "2026-12-17",
        end: "2026-12-16",
      }),
    /valid date range/,
  );
  assert.ok(!("password" in d.member));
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
