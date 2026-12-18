import { MongoClient } from "mongodb";
import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createHash,
} from "node:crypto";

export const statuses = [
  "Untouched",
  "Contacting",
  "Call Back",
  "Interested",
  "Not Interested",
  "Not Workable",
  "Enrolled",
  "Converted",
];
export const temperatures = ["Hot", "Cold", "Future Prospect"];
export const lossReasons = [
  "Price too high",
  "Changed decision",
  "Value not offered",
  "Different course",
  "Offline course",
  "Competitor",
  "Other",
];
export const eligibilityReasons = [
  "Not eligible",
  "Age below approved criteria",
  "Age above approved criteria",
  "Wrong number",
  "Invalid number",
  "Undergraduate / not working",
  "Other",
];
export const outcomes = [
  "Connected",
  "Did not pick up",
  "Switched off",
  "No incoming",
  "Busy",
  "Wrong number",
  "Invalid number",
];
export const now = () => new Date().toISOString();
export const fail = (message, status = 400) => {
  throw Object.assign(new Error(message), { status });
};
export const clean = (s, max = 500) =>
  String(s ?? "")
    .trim()
    .slice(0, max);
const hash = (s) => createHash("sha256").update(s).digest("hex");
export function passwordHash(password) {
  const salt = randomBytes(16).toString("hex");
  return salt + ":" + scryptSync(password, salt, 64).toString("hex");
}
export function verifyPassword(p, h) {
  try {
    const [salt, key] = String(h || "").split(":");
    return timingSafeEqual(Buffer.from(key, "hex"), scryptSync(p, salt, 64));
  } catch {
    return false;
  }
}
export function normalizePhone(v) {
  let p = String(v ?? "")
    .trim()
    .replace(/[\s().-]/g, "");
  if (/^\d{10}$/.test(p)) p = "+91" + p;
  else if (/^91\d{10}$/.test(p)) p = "+" + p;
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}

export async function openStore(uri, database) {
  const client = new MongoClient(
    uri || process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/leadflow_crm",
    { serverSelectionTimeoutMS: 5000 },
  );
  try {
    await client.connect();
    const db = client.db(
      database ||
        process.env.MONGODB_DB ||
        client.options.dbName ||
        "leadflow_crm",
    );
    const hello = await db.command({ hello: 1 });
    if (!hello.setName && hello.msg !== "isdbgrid")
      throw Error(
        "Leadflow requires a MongoDB replica set or Atlas for transactions",
      );
    const col = (name) => db.collection(name);
    const usersC = col("users"),
      sessionsC = col("sessions"),
      leadsC = col("leads"),
      assignC = col("assignments"),
      eventsC = col("events"),
      enqC = col("enquiries"),
      settingsC = col("settings"),
      rulesC = col("routing_rules"),
      importsC = col("import_batches"),
      notesC = col("notifications"),
      campC = col("campaigns"),
      recipC = col("recipients"),
      outboxC = col("outbox"),
      followC = col("campaign_followups"),
      countersC = col("counters");
    await Promise.all([
      usersC.createIndex({ id: 1 }, { unique: true }),
      usersC.createIndex({ email: 1 }, { unique: true }),
      usersC.createIndex({ role: 1, active: 1 }),
      sessionsC.createIndex({ token: 1 }, { unique: true }),
      sessionsC.createIndex({ expires: 1 }),
      leadsC.createIndex({ id: 1 }, { unique: true }),
      leadsC.createIndex({ phone: 1 }, { unique: true }),
      leadsC.createIndex({ owner_id: 1, status: 1 }),
      leadsC.createIndex({ updated_at: -1, id: -1 }),
      assignC.createIndex({ id: 1 }, { unique: true }),
      assignC.createIndex({ lead_id: 1, id: -1 }),
      assignC.createIndex({ owner_id: 1, start_at: 1 }),
      eventsC.createIndex({ id: 1 }, { unique: true }),
      eventsC.createIndex({ lead_id: 1, id: -1 }),
      eventsC.createIndex({ actor_id: 1, at: -1, id: -1 }),
      eventsC.createIndex(
        { actor_id: 1, request_id: 1 },
        {
          unique: true,
          partialFilterExpression: { request_id: { $type: "string" } },
        },
      ),
      enqC.createIndex({ id: 1 }, { unique: true }),
      enqC.createIndex({ lead_id: 1, id: -1 }),
      enqC.createIndex(
        { external_id: 1 },
        {
          unique: true,
          partialFilterExpression: { external_id: { $type: "string" } },
        },
      ),
      notesC.createIndex({ user_id: 1, id: -1 }),
      notesC.createIndex({ user_id: 1, kind: 1, dedupe: 1 }, { unique: true }),
      rulesC.createIndex({ id: 1 }, { unique: true }),
      campC.createIndex({ id: 1 }, { unique: true }),
      recipC.createIndex({ id: 1 }, { unique: true }),
      recipC.createIndex({ campaign_id: 1, lead_id: 1 }, { unique: true }),
      outboxC.createIndex({ id: 1 }, { unique: true }),
      outboxC.createIndex({ dedupe: 1 }, { unique: true, sparse: true }),
      outboxC.createIndex({ status: 1, next_at: 1, id: 1 }),
      importsC.createIndex({ id: 1 }, { unique: true }),
      followC.createIndex({ campaign_id: 1 }, { unique: true }),
    ]);

    const api = operations();
    const writes = [
      "createUser",
      "updateUser",
      "login",
      "importRows",
      "inbound",
      "assign",
      "autoAssign",
      "work",
      "edit",
      "archive",
      "reviewLead",
      "communicate",
      "settings",
      "routing",
      "notifications",
      "createCampaign",
      "approveCampaign",
      "cancelCampaign",
      "claimOutbox",
      "finishOutbox",
      "recoverOutbox",
    ];
    for (const key of writes)
      api[key] = async (...args) => {
        try {
          return await client.withSession((session) =>
            session.withTransaction(() => operations(session)[key](...args)),
          );
        } catch (e) {
          if (e.code === 11000) fail("Duplicate record", 409);
          throw e;
        }
      };
    return { ...api, db, close: () => client.close() };
    function operations(mongoSession) {
      const opts = { session: mongoSession };
      const one = (c, query, options) =>
        c.findOne(query, { ...opts, ...options });
      const many = (c, query = {}, sort = { id: 1 }, limit = 0, projection) =>
        c
          .find(query, { ...opts, projection })
          .sort(sort)
          .limit(limit)
          .toArray();
      const count = (c, q) => c.countDocuments(q, opts);
      const distinct = (c, key, q) => c.distinct(key, q, opts);
      async function insert(c, values) {
        const id = await nextId(c.collectionName);
        await c.insertOne({ ...values, id }, opts);
        return id;
      }
      async function change(c, id, fields) {
        return (await c.updateOne({ id }, { $set: fields }, opts)).matchedCount;
      }
      async function updateLead(id, fields) {
        await leadsC.updateOne(
          { id },
          { $set: fields, $inc: { version: 1 } },
          opts,
        );
      }
      async function queue(values) {
        await insert(outboxC, {
          status: "Queued",
          attempts: 0,
          step: 1,
          error: "",
          provider_ref: "",
          ...values,
        });
      }
      async function nextId(name) {
        const r = await countersC.findOneAndUpdate(
          { _id: name },
          { $inc: { seq: 1 } },
          { ...opts, upsert: true, returnDocument: "after" },
        );
        return r.seq;
      }
      const pubUser = (u) =>
        u
          ? {
              id: u.id,
              name: u.name,
              email: u.email,
              role: u.role,
              active: !!u.active,
              available: !!u.available,
              team: u.team || "Admissions",
              capacity: u.capacity ?? 100,
            }
          : null;
      const admin = (u) => {
        if (!u || u.role !== "admin")
          fail("Administrator access required", 403);
      };
      const required = (s, label, max = 200) => {
        const v = clean(s, max);
        if (!v) fail(label + " is required");
        return v;
      };
      const day = () =>
        new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Kolkata",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date());
      const dateOnly = (v) =>
        /^\d{4}-\d{2}-\d{2}$/.test(v || "") &&
        !Number.isNaN(Date.parse(v)) &&
        new Date(v).toISOString().slice(0, 10) === v;
      const dateTime = (v) => {
        if (
          typeof v !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/.test(
            v,
          ) ||
          !dateOnly(v.slice(0, 10))
        )
          fail("Choose a valid date and time");
        const value = new Date(/(Z|[+-]\d\d:\d\d)$/.test(v) ? v : v + "+05:30");
        if (Number.isNaN(+value)) fail("Invalid date and time");
        return value.toISOString();
      };
      const dates = (start, end) => {
        if (!dateOnly(start) || !dateOnly(end) || start > end)
          fail("Choose a valid date range");
        return [
          new Date(start + "T00:00:00+05:30").toISOString(),
          new Date(
            Date.parse(end + "T00:00:00+05:30") + 86400000,
          ).toISOString(),
        ];
      };
      const asInt = (v, d = 0) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.floor(n) : d;
      };
      const bool = (v) => v === true || v === 1 || v === "1" || v === "true";
      const settingGet = async (key, fallback) => {
        const r = await one(settingsC, { _id: key });
        return r ? r.value : fallback;
      };
      const settingSet = async (key, value) => {
        await settingsC.updateOne(
          { _id: key },
          { $set: { value } },
          { ...opts, upsert: true },
        );
      };

      async function createUser({
        name,
        email,
        password,
        role = "agent",
        team = "Admissions",
        capacity = 100,
      }) {
        name = required(name, "Name", 100);
        email = clean(email, 254).toLowerCase();
        if (
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
          typeof password !== "string" ||
          password.length < 12 ||
          password.length > 128 ||
          !["admin", "agent"].includes(role)
        )
          fail("Valid name, email and password (12-128 characters) required");
        if (await one(usersC, { email })) fail("Email already exists", 409);
        capacity = Number(capacity);
        if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 20000)
          fail("Invalid capacity");
        const u = {
          id: await nextId("users"),
          name,
          email,
          password: passwordHash(password),
          role,
          created_at: now(),
          team: required(team, "Team", 100),
          capacity,
          active: 1,
          available: 1,
        };
        await usersC.insertOne(u, opts);
        return pubUser(u);
      }
      async function updateUser(actor, id, input) {
        admin(actor);
        const u = await one(usersC, { id: Number(id) });
        if (!u) fail("Employee not found", 404);
        const role = input.role ?? u.role,
          active =
            input.active === undefined ? u.active : bool(input.active) ? 1 : 0,
          available =
            input.available === undefined
              ? u.available
              : bool(input.available)
                ? 1
                : 0,
          capacity = Number(input.capacity ?? u.capacity);
        if (
          !["admin", "agent"].includes(role) ||
          !Number.isSafeInteger(capacity) ||
          capacity < 1 ||
          capacity > 20000
        )
          fail("Invalid role or capacity");
        if (
          u.role === "admin" &&
          (!active || role !== "admin") &&
          (await count(usersC, { active: 1, role: "admin" })) <= 1
        )
          fail("At least one active administrator is required");
        if (
          role !== "agent" &&
          u.role === "agent" &&
          (await one(leadsC, { owner_id: u.id, archived_at: null }))
        )
          fail("Transfer active leads before changing employee role");
        await usersC.updateOne(
          { id: u.id },
          {
            $set: {
              name: required(input.name ?? u.name, "Name", 100),
              team: required(input.team ?? u.team, "Team", 100),
              role,
              active,
              available,
              capacity,
            },
          },
          opts,
        );
        if (!active || role !== u.role)
          await sessionsC.deleteMany({ user_id: u.id }, opts);
        if (!active)
          await notifyAdmins(
            "handoff",
            u.id + ":" + now(),
            "Employee deactivated; review current assignments: " + u.name,
            null,
          );
        return pubUser(await one(usersC, { id: u.id }));
      }
      async function login(email, password) {
        if (typeof password !== "string" || password.length > 128)
          fail("Invalid login", 401);
        const u = await one(usersC, {
          email: clean(email, 254).toLowerCase(),
          active: 1,
        });
        if (!u || !verifyPassword(password, u.password))
          fail("Invalid login", 401);
        const token = randomBytes(32).toString("hex");
        await sessionsC.deleteMany({ expires: { $lte: now() } }, opts);
        await sessionsC.insertOne(
          {
            token: hash(token),
            user_id: u.id,
            expires: new Date(Date.now() + 12 * 3600000).toISOString(),
          },
          opts,
        );
        return { token, user: pubUser(u) };
      }
      async function session(token) {
        if (!token) return null;
        const s = await one(sessionsC, {
          token: hash(token),
          expires: { $gt: now() },
        });
        if (!s) return null;
        const u = await one(usersC, { id: s.user_id, active: 1 });
        return u ? pubUser(u) : null;
      }
      async function logout(token) {
        if (token) await sessionsC.deleteOne({ token: hash(token) }, opts);
      }

      async function addEvent({
        leadId,
        assignmentId = null,
        actor,
        kind,
        prev = null,
        next = null,
        from = null,
        to = null,
        note = "",
        follow = null,
        at = now(),
        outcome = "",
        direction = "",
        channel = "",
        duration = null,
        requestId = null,
        metadata = {},
        campaignId = null,
      }) {
        const e = {
          id: await nextId("events"),
          lead_id: leadId,
          assignment_id: assignmentId,
          actor_id: actor.id,
          kind,
          previous_status: prev,
          new_status: next,
          from_owner: from,
          to_owner: to,
          note: note || "",
          follow_up: follow || null,
          at,
          outcome: outcome || "",
          direction: direction || "",
          channel: channel || "",
          duration: duration ?? null,
          request_id: requestId || null,
          metadata: metadata || {},
          campaign_id: campaignId ?? null,
        };
        await eventsC.insertOne(e, opts);
        return e.id;
      }
      async function notify(userId, kind, dedupe, message, leadId = null) {
        const doc = {
          id: await nextId("notifications"),
          user_id: userId,
          kind,
          dedupe: String(dedupe),
          message,
          lead_id: leadId,
          created_at: now(),
          read_at: null,
        };
        const result = await notesC.updateOne(
          { user_id: userId, kind, dedupe: doc.dedupe },
          { $setOnInsert: doc },
          { ...opts, upsert: true },
        );
        if (
          result.upsertedCount &&
          (await settingGet("email_notifications", false))
        ) {
          const u = await one(usersC, { id: userId, active: 1 });
          if (u)
            await queue({
              kind: "notification",
              recipient: u.email,
              channel: "email",
              body: message,
              next_at: now(),
              dedupe: "notification:" + userId + ":" + kind + ":" + dedupe,
            });
        }
      }
      async function notifyAdmins(kind, dedupe, msg, leadId) {
        const admins = await usersC
          .find({ role: "admin", active: 1 }, opts)
          .project({ id: 1 })
          .toArray();
        for (const a of admins) await notify(a.id, kind, dedupe, msg, leadId);
      }

      async function linkedCampaigns(leadId) {
        const ids = await distinct(outboxC, "campaign_id", {
          lead_id: leadId,
          status: { $in: ["Sent", "Delivered"] },
          finished_at: {
            $gte: new Date(Date.now() - 30 * 86400000).toISOString(),
          },
        });
        return many(campC, { id: { $in: ids } }, { id: -1 }, 0, {
          id: 1,
          name: 1,
        });
      }
      async function attribution(leadId, id) {
        if (!id) return null;
        const n = Number(id);
        if (!(await linkedCampaigns(leadId)).some((c) => c.id === n))
          fail(
            "Campaign must have a confirmed send within 30 days for this lead",
          );
        return n;
      }
      async function access(actor, id) {
        const l = await one(leadsC, { id });
        if (
          !l ||
          (actor.role !== "admin" && (l.owner_id !== actor.id || l.archived_at))
        )
          fail("Lead not found", 404);
        return (await enrich([l]))[0];
      }
      function checkVersion(l, input) {
        if (!Number.isInteger(input.version) || input.version !== l.version)
          fail("Lead changed. Refresh and try again.", 409);
      }
      function eligible(u) {
        return u && u.role === "agent" && u.active && u.available;
      }
      const routable = (l) =>
        !l.archived_at &&
        !["Enrolled", "Converted", "Not Workable"].includes(l.status) &&
        l.consent !== "opt-out";
      async function assignOne(actor, l, owner, reason) {
        if (l.owner_id === owner.id) return false;
        const at = now();
        if (l.assignment_id)
          await change(assignC, l.assignment_id, {
            end_at: at,
            final_status: l.status,
          });
        const aid = await insert(assignC, {
          lead_id: l.id,
          owner_id: owner.id,
          by_id: actor.id,
          start_at: at,
          reason,
          end_at: null,
          final_status: null,
        });
        await updateLead(l.id, {
          owner_id: owner.id,
          status: "Untouched",
          assignment_id: aid,
          assigned_at: at,
          updated_at: at,
          follow_up: null,
          temperature: "",
          reason: "",
          review: 0,
        });
        const eid = await addEvent({
          leadId: l.id,
          assignmentId: aid,
          actor,
          kind: l.owner_id ? "transferred" : "assigned",
          prev: l.status,
          next: "Untouched",
          from: l.owner_id,
          to: owner.id,
          note: reason,
          follow: l.follow_up,
          metadata: { previousReason: l.reason, temperature: l.temperature },
          at,
        });
        await notify(
          owner.id,
          "assignment",
          eid,
          "New lead assigned: " + l.name,
          l.id,
        );
        return true;
      }
      async function routeOne(actor, l) {
        if (l.owner_id || !routable(l)) return false;
        const score = (r) => Number(!!r.course) + Number(!!r.source);
        const rule = (
          await many(rulesC, {
            enabled: 1,
            course: { $in: ["", l.course] },
            source: { $in: ["", l.source] },
          })
        ).sort((a, b) => score(b) - score(a))[0];
        if (rule) {
          const pool = await many(usersC, {
            role: "agent",
            active: 1,
            available: 1,
            team: rule.team,
          });
          for (const owner of [
            ...pool.filter((u) => u.id > rule.cursor),
            ...pool.filter((u) => u.id <= rule.cursor),
          ]) {
            if (
              (await count(leadsC, {
                owner_id: owner.id,
                archived_at: null,
                status: {
                  $nin: [
                    "Enrolled",
                    "Converted",
                    "Not Workable",
                    "Not Interested",
                  ],
                },
              })) >= owner.capacity
            )
              continue;
            await assignOne(
              actor,
              l,
              owner,
              "Automatic round robin · " + rule.team,
            );
            await change(rulesC, rule.id, { cursor: owner.id });
            return true;
          }
        }
        await notifyAdmins(
          "unassigned",
          l.id,
          "Lead awaiting assignment: " + l.name,
          l.id,
        );
        return false;
      }
      function validateRow(r) {
        const name = clean(r?.name, 200),
          phone = normalizePhone(r?.phone),
          email = clean(r?.email, 254);
        if (
          !name ||
          !phone ||
          (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        )
          return null;
        return {
          name,
          phone,
          email,
          course: clean(r.course, 200),
          source: clean(r.source, 200),
          campaign: clean(r.campaign, 200),
        };
      }
      async function preview(actor, rows) {
        admin(actor);
        if (!Array.isArray(rows) || !rows.length || rows.length > 20000)
          fail("Upload 1–20,000 rows");
        const seen = new Set(
            await distinct(leadsC, "phone", {
              phone: {
                $in: rows.map((r) => normalizePhone(r?.phone)).filter(Boolean),
              },
            }),
          ),
          errors = [],
          valid = [];
        let duplicates = 0,
          invalid = 0;
        for (const [i, r] of rows.entries()) {
          const v = validateRow(r);
          if (!v) {
            invalid++;
            errors.push({
              row: i + 2,
              reason: "Missing name, invalid phone or email",
            });
          } else if (seen.has(v.phone)) {
            duplicates++;
            errors.push({ row: i + 2, reason: "Duplicate phone" });
          } else {
            seen.add(v.phone);
            valid.push(v);
          }
        }
        return { inserted: valid.length, duplicates, invalid, errors, valid };
      }
      const freshLead = (
        v,
        origin = "import",
        consent = "unknown",
        evidence = "",
        at = now(),
      ) => ({
        ...v,
        origin,
        consent,
        consent_evidence: evidence,
        created_at: at,
        updated_at: now(),
        owner_id: null,
        status: "Untouched",
        version: 1,
        assignment_id: null,
        assigned_at: null,
        follow_up: null,
        last_worked: null,
        archive_reason: "",
        archived_at: null,
        temperature: "",
        reason: "",
        review: 0,
        enrollment_ref: "",
        enrollment_date: null,
      });
      async function insertLead(actor, ...args) {
        const l = freshLead(...args);
        l.id = await insert(leadsC, l);
        await addEvent({
          leadId: l.id,
          actor,
          kind: l.origin === "inbound" ? "inbound" : "imported",
          next: "Untouched",
        });
        return l;
      }
      async function importRows(actor, rows, auto = false) {
        admin(actor);
        const p = await preview(actor, rows);
        let routed = 0;
        for (const v of p.valid) {
          const l = await insertLead(actor, v);
          if (auto && (await routeOne(actor, l))) routed++;
          else if (!auto)
            await notifyAdmins(
              "unassigned",
              l.id,
              "Lead awaiting assignment: " + l.name,
              l.id,
            );
        }
        const result = {
          inserted: p.inserted,
          duplicates: p.duplicates,
          invalid: p.invalid,
          errors: p.errors,
          routed,
        };
        const batchId = await insert(importsC, {
          actor_id: actor.id,
          created_at: now(),
          result,
        });
        return { ...result, batchId };
      }
      async function inbound(actor, input) {
        admin(actor);
        const v = validateRow(input);
        if (!v) fail("Valid name and phone required");
        const external = clean(input.externalId, 200) || null,
          consent = ["opt-in", "opt-out"].includes(input.consent)
            ? input.consent
            : "unknown",
          evidence =
            consent === "unknown"
              ? ""
              : required(input.evidence, "Consent evidence", 1000);
        const at = input.at ? dateTime(input.at) : now();
        if (external) {
          const previous = await one(enqC, { external_id: external });
          if (previous) return { leadId: previous.lead_id, duplicate: true };
        }
        let l = await one(leadsC, { phone: v.phone }),
          repeat = !!l;
        if (!l)
          l = await insertLead(actor, v, "inbound", consent, evidence, at);
        else if (consent === "opt-out") await suppress(l, actor, evidence); // explicit opt-out is always honored; repeat enquiries never silently opt in
        const q = await insert(enqC, {
          lead_id: l.id,
          external_id: external,
          course: v.course,
          source: v.source,
          campaign: v.campaign,
          at,
          consent,
          evidence,
        });
        await addEvent({
          leadId: l.id,
          assignmentId: l.assignment_id,
          actor,
          kind: repeat ? "repeat enquiry" : "enquiry",
          note: v.course + " · " + v.source,
          metadata: { enquiryId: q, at, campaign: v.campaign },
        });
        if (repeat) {
          await updateLead(l.id, { review: 1 });
          await notifyAdmins(
            "repeat enquiry",
            q,
            "Repeat enquiry: " + l.name,
            l.id,
          );
        } else if (input.autoAssign !== false) await routeOne(actor, l);
        return { leadId: l.id, repeat, duplicate: false };
      }
      async function assign(actor, ids, ownerId, reason) {
        admin(actor);
        if (
          !Array.isArray(ids) ||
          !ids.length ||
          ids.length > 5000 ||
          ids.some((x) => !Number.isSafeInteger(x))
        )
          fail("Select 1–5,000 valid leads");
        const owner = await one(usersC, { id: Number(ownerId) });
        if (!eligible(owner)) fail("Select an active available employee");
        reason = clean(reason, 2000);
        let assigned = 0,
          skipped = 0;
        for (const id of new Set(ids)) {
          const l = await one(leadsC, { id });
          if (!l) fail("Lead not found", 404);
          if (
            l.owner_id === owner.id ||
            l.archived_at ||
            ["Enrolled", "Converted"].includes(l.status) ||
            l.consent === "opt-out"
          ) {
            skipped++;
            continue;
          }
          if ((l.owner_id || l.status === "Not Workable") && !reason)
            fail("A transfer reason is required");
          if (await assignOne(actor, l, owner, reason)) assigned++;
        }
        return { assigned, skipped };
      }
      async function autoAssign(actor, ids) {
        admin(actor);
        if (
          !Array.isArray(ids) ||
          !ids.length ||
          ids.length > 5000 ||
          ids.some((x) => !Number.isSafeInteger(x))
        )
          fail("Select valid leads");
        let assigned = 0;
        for (const id of new Set(ids)) {
          const l = await access(actor, id);
          if (await routeOne(actor, l)) assigned++;
        }
        return { assigned, skipped: new Set(ids).size - assigned };
      }
      async function suppress(l, actor, evidence) {
        await updateLead(l.id, {
          consent: "opt-out",
          consent_evidence: evidence,
          updated_at: now(),
        });
        await stopPending({ lead_id: l.id });
        await addEvent({
          leadId: l.id,
          assignmentId: l.assignment_id,
          actor,
          kind: "consent",
          note: "Opt-out: " + evidence,
        });
      }
      async function edit(actor, id, input) {
        const l = await access(actor, id);
        checkVersion(l, input);
        if (l.archived_at) fail("Restore archived lead first");
        if (input.consent === "opt-out") {
          await suppress(
            l,
            actor,
            required(input.evidence, "Consent evidence", 1000),
          );
          return await access(actor, id);
        }
        admin(actor);
        const v = validateRow({ ...l, ...input });
        if (!v) fail("Valid name, phone and email required");
        if (await one(leadsC, { phone: v.phone, id: { $ne: id } }))
          fail("Phone already exists", 409);
        const consent = input.consent ?? l.consent;
        if (!["unknown", "opt-in", "opt-out"].includes(consent))
          fail("Invalid consent");
        if (l.consent === "opt-out" && consent === "unknown")
          fail("Document renewed opt-in to clear opt-out");
        const evidence =
          consent !== l.consent
            ? required(input.evidence, "Consent evidence", 1000)
            : l.consent_evidence;
        await updateLead(id, {
          ...v,
          consent,
          consent_evidence: evidence,
          updated_at: now(),
        });
        await addEvent({
          leadId: id,
          assignmentId: l.assignment_id,
          actor,
          kind: "edited",
          note: "Contact details updated",
          metadata: {
            before: {
              name: l.name,
              phone: l.phone,
              email: l.email,
              course: l.course,
              source: l.source,
              consent: l.consent,
            },
            after: { ...v, consent },
          },
        });
        return await access(actor, id);
      }
      async function work(actor, id, input) {
        const l = await access(actor, id);
        if (actor.role !== "agent" || l.owner_id !== actor.id)
          fail("Only current employee can log work", 403);
        if (l.archived_at || ["Enrolled", "Converted"].includes(l.status))
          fail("Lead is closed; ask admin for review");
        const requestId = required(input.requestId, "Request ID", 100);
        const old = await one(eventsC, {
          actor_id: actor.id,
          request_id: requestId,
        });
        if (old) {
          if (old.lead_id !== id || old.assignment_id !== l.assignment_id)
            fail("Request ID already used", 409);
          return l;
        }
        checkVersion(l, input);
        const status = input.status,
          note = required(input.note, "Remarks", 2000),
          outcome = clean(input.outcome, 50);
        if (
          !statuses.includes(status) ||
          ["Untouched", "Converted"].includes(status) ||
          !outcomes.includes(outcome)
        )
          fail("Select a valid status and call outcome");
        const direction = input.direction || "outbound";
        if (!["inbound", "outbound"].includes(direction))
          fail("Invalid direction");
        if (direction === "outbound" && l.consent === "opt-out")
          fail("Lead opted out of outreach", 403);
        const temperature =
            status === "Interested" ? input.temperature || "" : "",
          reason = ["Not Interested", "Not Workable"].includes(status)
            ? input.reason || ""
            : "";
        if (status === "Interested" && !temperatures.includes(temperature))
          fail("Select interest temperature");
        if (status === "Not Interested" && !lossReasons.includes(reason))
          fail("Select loss reason");
        if (status === "Not Workable" && !eligibilityReasons.includes(reason))
          fail("Select eligibility reason");
        if (
          ["Interested", "Enrolled", "Not Interested"].includes(status) &&
          outcome !== "Connected" &&
          status !== l.status
        )
          fail("Log a connected conversation for this status");
        const follow = input.followUp ? dateTime(input.followUp) : null;
        if (status === "Call Back" && !follow)
          fail("Call Back requires a follow-up date and time");
        const enrollmentRef =
          status === "Enrolled"
            ? required(input.enrollmentRef, "Enrollment reference")
            : "";
        const enrollmentDate =
          status === "Enrolled" ? input.enrollmentDate : null;
        if (status === "Enrolled" && (!dateOnly(enrollmentDate) || !l.course))
          fail("Enrollment requires course and date");
        const duration =
          input.duration === "" || input.duration == null
            ? null
            : Number(input.duration);
        if (
          duration !== null &&
          (!Number.isInteger(duration) || duration < 0 || duration > 86400)
        )
          fail("Invalid duration");
        const prior = await count(eventsC, {
          lead_id: id,
          assignment_id: l.assignment_id,
          kind: "call",
          outcome: { $ne: "Connected" },
        });
        const threshold = await settingGet("retry_threshold", 3),
          review = Number(
            status === "Not Workable" ||
              (outcome !== "Connected" && prior + 1 >= threshold),
          );
        const at = now();
        await updateLead(id, {
          status,
          temperature,
          reason,
          follow_up: follow,
          updated_at: at,
          last_worked: at,
          review,
          enrollment_ref: enrollmentRef,
          enrollment_date: enrollmentDate,
        });
        const eid = await addEvent({
          leadId: id,
          assignmentId: l.assignment_id,
          actor,
          kind: "call",
          prev: l.status,
          next: status,
          from: l.owner_id,
          to: l.owner_id,
          note,
          follow,
          at,
          outcome,
          direction,
          channel: "phone",
          duration,
          requestId,
          campaignId: await attribution(id, input.campaignId),
          metadata: {
            temperature,
            reason,
            previousFollowUp: l.follow_up,
            enrollmentRef,
            enrollmentDate,
          },
        });
        if (review)
          await notifyAdmins("review", eid, "Review requested: " + l.name, id);
        return await access(actor, id);
      }
      async function archive(actor, id, input, restore = false) {
        admin(actor);
        const l = await access(actor, id);
        checkVersion(l, input);
        const reason = required(input.reason, "Reason", 2000);
        if (restore ? !l.archived_at : l.archived_at)
          fail("Lead already in requested state");
        const at = now();
        if (!restore) await stopPending({ lead_id: id });
        await updateLead(id, {
          archived_at: restore ? null : at,
          archive_reason: restore ? "" : reason,
          updated_at: at,
        });
        await addEvent({
          leadId: id,
          assignmentId: l.assignment_id,
          actor,
          kind: restore ? "restored" : "archived",
          note: reason,
        });
        return await access(actor, id);
      }
      async function reviewLead(actor, id, input) {
        admin(actor);
        const l = await access(actor, id);
        checkVersion(l, input);
        const note = required(input.note, "Review note", 2000);
        if (l.archived_at) fail("Restore lead first");
        let status = l.status,
          ref = l.enrollment_ref,
          dt = l.enrollment_date;
        if (input.confirmEnrollment) {
          if (
            l.status !== "Converted" ||
            !l.course ||
            !dateOnly(input.enrollmentDate)
          )
            fail(
              "Only a legacy conversion with course and valid date can be verified",
            );
          status = "Enrolled";
          ref = required(input.enrollmentRef, "Enrollment reference");
          dt = input.enrollmentDate;
        }
        await updateLead(id, {
          review: 0,
          status,
          enrollment_ref: ref,
          enrollment_date: dt,
          updated_at: now(),
        });
        await addEvent({
          leadId: id,
          assignmentId: l.assignment_id,
          actor,
          kind: "reviewed",
          prev: l.status,
          next: status,
          note,
          metadata: { ref, dt },
        });
        return await access(actor, id);
      }
      async function communicate(actor, id, input) {
        const l = await access(actor, id);
        checkVersion(l, input);
        if (l.archived_at) fail("Archived lead");
        const direction = input.direction || "outbound",
          channel = input.channel;
        if (
          !["email", "whatsapp"].includes(channel) ||
          !["outbound", "inbound"].includes(direction)
        )
          fail("Invalid communication");
        if (direction === "outbound" && l.consent === "opt-out")
          fail("Lead opted out", 403);
        const note = required(input.note, "Communication note", 2000);
        await addEvent({
          leadId: id,
          assignmentId: l.assignment_id,
          actor,
          kind: "communication",
          channel,
          direction,
          outcome: "Manual logged",
          note,
          campaignId: await attribution(id, input.campaignId),
          at: now(),
        });
        await updateLead(id, { last_worked: now(), updated_at: now() });
        return await access(actor, id);
      }
      const workKinds = ["call", "worked", "communication"];
      const activityKinds = [
        ...workKinds,
        "consent",
        "edited",
        "reviewed",
        "archived",
        "restored",
      ];
      const range = (start, end) => {
        const [$gte, $lt] = dates(start, end);
        return { $gte, $lt };
      };
      function group(rows, key) {
        const map = new Map();
        for (const row of rows) {
          const k = key(row);
          if (!map.has(k)) map.set(k, []);
          map.get(k).push(row);
        }
        return map;
      }
      async function enrich(rows) {
        if (!rows.length) return [];
        const lead_id = { $in: rows.map((l) => l.id) };
        const owners = new Map(
          (
            await many(
              usersC,
              { id: { $in: rows.map((l) => l.owner_id) } },
              { id: 1 },
              0,
              { name: 1, id: 1, active: 1 },
            )
          ).map((u) => [u.id, u]),
        );
        const calls = group(
          await many(eventsC, { lead_id, kind: "call" }, { id: -1 }, 0, {
            lead_id: 1,
            assignment_id: 1,
            outcome: 1,
          }),
          (e) => e.lead_id,
        );
        const enquiries = group(
          await many(enqC, { lead_id }, { id: 1 }, 0, { lead_id: 1 }),
          (e) => e.lead_id,
        );
        return rows.map((l) => {
          const owner = owners.get(l.owner_id),
            all = calls.get(l.id) || [],
            current = all.filter((e) => e.assignment_id === l.assignment_id);
          return {
            ...l,
            owner_name: owner?.name ?? null,
            owner_active: owner?.active ?? null,
            current_attempts: current.length,
            lifetime_attempts: all.length,
            last_outcome: all[0]?.outcome || "",
            enquiry_count: enquiries.get(l.id)?.length || 0,
          };
        });
      }
      async function filter(actor, q) {
        if (bool(q.archive) || bool(q.handoff)) admin(actor);
        const match = { archived_at: bool(q.archive) ? { $ne: null } : null };
        if (actor.role !== "admin") match.owner_id = actor.id;
        else if (q.owner)
          match.owner_id = q.owner === "unassigned" ? null : Number(q.owner);
        for (const k of [
          "status",
          "temperature",
          "reason",
          "course",
          "source",
          "origin",
          "consent",
        ])
          if (q[k]) match[k] = clean(q[k], 200);
        const and = [match];
        if (q.search) {
          const regex = new RegExp(RegExp.escape(clean(q.search, 100)), "i");
          and.push({
            $or: ["name", "phone", "email", "course", "source"].map((k) => ({
              [k]: regex,
            })),
          });
        }
        if (bool(q.review))
          and.push({ $or: [{ review: 1 }, { status: "Converted" }] });
        if (bool(q.handoff))
          and.push({
            owner_id: {
              $in: [null, ...(await distinct(usersC, "id", { active: 0 }))],
            },
          });
        if (q.start || q.end)
          match.id = {
            $in: await distinct(
              eventsC,
              "lead_id",
              periodQuery(actor, q.start, q.end),
            ),
          };
        for (const [key, col] of [
          ["created", "created_at"],
          ["assigned", "assigned_at"],
          ["callback", "follow_up"],
          ["worked", "last_worked"],
        ])
          if (q[key + "Start"] || q[key + "End"])
            match[col] = range(q[key + "Start"], q[key + "End"]);
        if (q.due) {
          const today = day(),
            tomorrow = new Date(Date.parse(today) + 86400000)
              .toISOString()
              .slice(0, 10);
          const due = {
            today: range(today, today),
            tomorrow: range(tomorrow, tomorrow),
            overdue: { $lt: now() },
            upcoming: { $gte: range(today, today).$lt },
          };
          if (!Object.hasOwn(due, q.due)) fail("Invalid due filter");
          and.push({ follow_up: due[q.due] });
        }
        const pipeline = [{ $match: { $and: and } }];
        if (bool(q.repeat))
          pipeline.push(
            {
              $lookup: {
                from: "enquiries",
                localField: "id",
                foreignField: "lead_id",
                pipeline: [{ $limit: 2 }, { $project: { _id: 1 } }],
                as: "repeatRows",
              },
            },
            { $match: { "repeatRows.1": { $exists: true } } },
            { $unset: "repeatRows" },
          );
        if (q.outcome || q.attempts !== undefined) {
          pipeline.push({
            $lookup: {
              from: "events",
              localField: "assignment_id",
              foreignField: "assignment_id",
              pipeline: [
                { $match: { kind: "call" } },
                { $project: { outcome: 1 } },
              ],
              as: "calls",
            },
          });
          if (q.outcome)
            pipeline.push({ $match: { "calls.outcome": clean(q.outcome) } });
        }
        for (const [k, expr] of [
          ["attempts", { $size: "$calls" }],
          [
            "age",
            {
              $divide: [
                { $subtract: ["$$NOW", { $toDate: "$created_at" }] },
                86400000,
              ],
            },
          ],
        ])
          if (q[k] !== undefined && q[k] !== "") {
            const n = Number(q[k]),
              op = new Map([
                ["eq", "$eq"],
                ["lt", "$lt"],
                ["gt", "$gt"],
              ]).get(q[k + "Op"] || "eq");
            if (!op || !Number.isSafeInteger(n) || n < 0)
              fail("Invalid comparator");
            pipeline.push({ $match: { $expr: { [op]: [expr, n] } } });
          }
        return [...pipeline, { $unset: "calls" }];
      }
      async function list(actor, q = {}) {
        const limit = Math.min(
            Math.max(Math.floor(Number(q.limit) || 50), 1),
            200,
          ),
          page = Math.min(100000, Math.max(1, Math.floor(Number(q.page) || 1)));
        const [result] = await leadsC
          .aggregate(
            [
              ...(await filter(actor, q)),
              {
                $facet: {
                  total: [{ $count: "n" }],
                  items: [
                    { $sort: { updated_at: -1, id: -1 } },
                    { $skip: (page - 1) * limit },
                    { $limit: limit },
                  ],
                },
              },
            ],
            opts,
          )
          .toArray();
        return {
          total: result.total[0]?.n || 0,
          items: await enrich(result.items),
        };
      }
      async function detail(actor, id) {
        const lead = await access(actor, id),
          full = actor.role === "admin",
          names = new Map(
            (await many(usersC, {}, { id: 1 }, 0, { id: 1, name: 1 })).map(
              (u) => [u.id, u.name],
            ),
          );
        const history = await many(
          eventsC,
          {
            lead_id: id,
            ...(full ? {} : { assignment_id: lead.assignment_id }),
          },
          { id: -1 },
        );
        for (const e of history)
          Object.assign(e, {
            actor_name: names.get(e.actor_id),
            from_name: names.get(e.from_owner),
            to_name: names.get(e.to_owner),
          });
        const assignments = full
          ? await many(assignC, { lead_id: id }, { id: -1 })
          : [];
        for (const a of assignments)
          Object.assign(a, {
            owner_name: names.get(a.owner_id),
            assigned_by: names.get(a.by_id),
          });
        return {
          lead,
          history,
          assignments,
          linkedCampaigns: await linkedCampaigns(id),
          enquiries: full ? await many(enqC, { lead_id: id }, { id: -1 }) : [],
        };
      }
      async function summary(actor) {
        return leadsC
          .aggregate(
            [
              ...(await filter(actor, {})),
              { $group: { _id: "$status", count: { $sum: 1 } } },
              { $project: { status: "$_id", count: 1, _id: 0 } },
            ],
            opts,
          )
          .toArray();
      }

      function periodQuery(actor, start, end) {
        return {
          kind: { $in: workKinds },
          at: range(start, end),
          ...(actor.role === "admin" ? {} : { actor_id: actor.id }),
        };
      }
      function stats(events) {
        const unique = (rows) => new Set(rows.map((e) => e.lead_id)).size,
          calls = events.filter((e) => e.kind === "call");
        return {
          activities: events.length,
          worked: unique(events.filter((e) => workKinds.includes(e.kind))),
          calls: calls.length,
          legacy_updates: events.filter((e) => e.kind === "worked").length,
          interested: unique(
            calls.filter((e) => e.new_status === "Interested"),
          ),
          enrolled: unique(calls.filter((e) => e.new_status === "Enrolled")),
        };
      }
      async function report(actor, start, end) {
        const dates = range(start, end),
          rows = [];
        for (const { id, name } of await many(
          usersC,
          {
            role: "agent",
            ...(actor.role === "admin" ? {} : { id: actor.id }),
          },
          { name: 1 },
        )) {
          const { calls, worked, legacy_updates, interested, enrolled } = stats(
            await many(eventsC, {
              ...periodQuery(actor, start, end),
              actor_id: id,
            }),
          );
          rows.push({
            id,
            name,
            worked,
            attempts: calls,
            legacy_updates,
            interested,
            enrolled,
            received: await count(assignC, { owner_id: id, start_at: dates }),
            transferred_out: await count(assignC, {
              owner_id: id,
              end_at: dates,
            }),
            untouched_now: await count(leadsC, {
              owner_id: id,
              archived_at: null,
              status: "Untouched",
            }),
          });
        }
        return rows;
      }
      async function metrics(actor, start, end) {
        const { worked, calls, enrolled } = stats(
          await many(eventsC, periodQuery(actor, start, end)),
        );
        return { worked, attempts: calls, enrolled };
      }
      async function dailyReport(actor, start, end) {
        const names = new Map((await many(usersC)).map((u) => [u.id, u.name])),
          rows = [];
        for (const [day, events] of group(
          await many(eventsC, periodQuery(actor, start, end)),
          (e) =>
            new Date(Date.parse(e.at) + 19800000).toISOString().slice(0, 10),
        )) {
          for (const [id, items] of group(events, (e) => e.actor_id)) {
            const { worked, calls, legacy_updates } = stats(items);
            rows.push({
              day,
              name: names.get(id),
              worked,
              attempts: calls,
              legacy_updates,
            });
          }
        }
        return rows.sort(
          (a, b) => b.day.localeCompare(a.day) || a.name.localeCompare(b.name),
        );
      }
      async function users(actor, query = {}) {
        admin(actor);
        return many(usersC, query, { name: 1, id: 1 }, 0, {
          password: 0,
          _id: 0,
        });
      }
      async function activities(query, limit, skip = 0) {
        return eventsC
          .aggregate(
            [
              { $match: { ...query, kind: { $in: activityKinds } } },
              { $sort: { at: -1, id: -1 } },
              { $skip: skip },
              { $limit: limit },
              {
                $lookup: {
                  from: "leads",
                  localField: "lead_id",
                  foreignField: "id",
                  as: "lead",
                },
              },
              {
                $project: {
                  _id: 0,
                  id: 1,
                  at: 1,
                  kind: 1,
                  lead_id: 1,
                  lead_name: { $first: "$lead.name" },
                  previous_status: 1,
                  new_status: 1,
                  outcome: 1,
                  direction: 1,
                  channel: 1,
                  note: 1,
                  follow_up: 1,
                },
              },
            ],
            opts,
          )
          .toArray();
      }
      async function teamPerformance(actor, employeeId = null) {
        admin(actor);
        if (
          employeeId !== null &&
          (!Number.isSafeInteger(employeeId) || employeeId < 1)
        )
          fail("Invalid employee ID");
        const rows = await users(
          actor,
          employeeId === null ? {} : { id: employeeId },
        );
        for (const u of rows) {
          const leads = await many(
            leadsC,
            { owner_id: u.id, archived_at: null },
            { id: 1 },
            0,
            { status: 1, temperature: 1 },
          );
          u.assigned_now = leads.length;
          for (const [i, k] of [
            "untouched",
            "contacting",
            "callback",
            "interested",
            "not_interested",
            "not_workable",
            "enrolled",
            "converted",
          ].entries())
            u[k + "_now"] = leads.filter(
              (l) => l.status === statuses[i],
            ).length;
          for (const [i, k] of ["hot", "cold", "future"].entries())
            u[k + "_now"] = leads.filter(
              (l) =>
                l.status === "Interested" && l.temperature === temperatures[i],
            ).length;
          u.last_activity =
            (await activities({ actor_id: u.id }, 1))[0] || null;
        }
        return rows;
      }
      async function employeeActivity(actor, id, q = {}) {
        admin(actor);
        const member = (await teamPerformance(actor, id))[0];
        if (!member) fail("Employee not found", 404);
        const start = q.start ?? day(),
          end = q.end ?? day(),
          [s, e] = dates(start, end);
        const page = Number(q.page ?? 1),
          limit = Number(q.limit ?? 20);
        if (
          !Number.isSafeInteger(page) ||
          page < 1 ||
          page > 100000 ||
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > 100
        )
          fail("Invalid activity pagination");
        const query = { actor_id: id, at: { $gte: s, $lt: e } },
          period = stats(
            await many(eventsC, { ...query, kind: { $in: activityKinds } }),
          ),
          activity = await activities(query, limit, (page - 1) * limit);
        return {
          member,
          start,
          end,
          period,
          activity,
          page,
          limit,
          total: period.activities,
        };
      }
      async function settings(actor, input) {
        admin(actor);
        if (input) {
          const threshold = Number(input.retryThreshold);
          if (!Number.isInteger(threshold) || threshold < 1 || threshold > 20)
            fail("Retry threshold 1–20 required");
          await settingSet("retry_threshold", threshold);
          await settingSet(
            "email_notifications",
            bool(input.emailNotifications),
          );
        }
        return {
          retryThreshold: await settingGet("retry_threshold", 3),
          emailNotifications: await settingGet("email_notifications", false),
          rules: await many(rulesC),
        };
      }
      async function routing(actor, input) {
        admin(actor);
        const team = required(input.team, "Team", 100),
          course = clean(input.course, 200),
          source = clean(input.source, 200),
          enabled = Number(bool(input.enabled));
        if (input.id) {
          if (
            !(await change(rulesC, Number(input.id), {
              team,
              course,
              source,
              enabled,
            }))
          )
            fail("Rule not found", 404);
        } else
          await insert(rulesC, { team, course, source, enabled, cursor: 0 });
        return settings(actor);
      }
      async function notifications(actor) {
        if (actor.role === "admin")
          for (const l of await many(
            leadsC,
            {
              archived_at: null,
              status: "Untouched",
              created_at: {
                $lte: new Date(Date.now() - 86400000).toISOString(),
              },
            },
            { created_at: 1 },
            100,
          ))
            await notify(
              actor.id,
              "ageing",
              l.id + ":" + day(),
              "Untouched lead older than 24 hours: " + l.name,
              l.id,
            );
        for (const l of await many(leadsC, {
          archived_at: null,
          owner_id: actor.id,
          follow_up: { $lte: now() },
        }))
          await notify(
            actor.id,
            "callback",
            l.id + ":" + l.follow_up,
            "Callback due: " + l.name,
            l.id,
          );
        return many(notesC, { user_id: actor.id }, { id: -1 }, 100);
      }
      async function stopPending(query) {
        const pending = { ...query, status: { $in: ["Queued", "Failed"] } };
        await recipC.updateMany(
          pending,
          { $set: { status: "Suppressed", updated_at: now() } },
          opts,
        );
        await outboxC.updateMany(
          pending,
          { $set: { status: "Suppressed" } },
          opts,
        );
      }
      async function campaignAudience(actor, segment, channel, kind) {
        admin(actor);
        const leads = await leadsC
          .aggregate(await filter(actor, segment), opts)
          .toArray();
        const seen = new Set(),
          eligible = [];
        for (const l of leads) {
          if (
            l.consent !== "opt-in" ||
            !l.consent_evidence ||
            l.archived_at ||
            l.status === "Not Workable" ||
            l.status === "Converted" ||
            (kind === "Student welcome" && l.status !== "Enrolled") ||
            (kind === "Prospect follow-up" &&
              !["Interested", "Call Back"].includes(l.status))
          )
            continue;
          const dest = channel === "email" ? l.email.toLowerCase() : l.phone;
          if (!dest || seen.has(dest)) continue;
          seen.add(dest);
          eligible.push(l);
        }
        return {
          audience: leads.length,
          eligible: eligible.length,
          excluded: leads.length - eligible.length,
          leads: eligible,
        };
      }
      async function campaignPreview(actor, input) {
        const { leads, ...r } = await campaignAudience(
          actor,
          input.segment || {},
          input.channel,
          input.kind,
        );
        return r;
      }
      async function createCampaign(actor, input) {
        admin(actor);
        const name = required(input.name, "Campaign name"),
          template = required(input.template, "Message", 3000),
          channel = input.channel,
          kind = input.kind || "Campaign",
          schedule = dateTime(input.scheduledAt),
          max = Number(input.maxRecipients);
        if (
          !["email", "whatsapp"].includes(channel) ||
          ![
            "Campaign",
            "Student welcome",
            "Prospect follow-up",
            "Reminder",
          ].includes(kind) ||
          !Number.isInteger(max) ||
          max < 1 ||
          max > 5000
        )
          fail("Choose channel, journey and recipient cap");
        const segment = {};
        for (const k of [
          "course",
          "source",
          "temperature",
          "status",
          "createdStart",
          "createdEnd",
          "workedStart",
          "workedEnd",
        ])
          if (input.segment?.[k]) segment[k] = clean(input.segment[k], 200);
        await campaignAudience(actor, segment, channel, kind);
        const followup = clean(input.followupTemplate, 3000),
          delay = Number(input.followupHours || 24);
        if (followup && (!Number.isInteger(delay) || delay < 24 || delay > 720))
          fail("Follow-up delay must be 24–720 hours");
        const id = await insert(campC, {
          name,
          channel,
          template,
          segment: JSON.stringify(segment),
          kind,
          scheduled_at: schedule,
          max_recipients: max,
          created_by: actor.id,
          created_at: now(),
          status: "Draft",
        });
        if (followup)
          await followC.insertOne(
            { campaign_id: id, template: followup, delay_hours: delay },
            opts,
          );
        return await one(campC, { id });
      }
      async function approveCampaign(actor, id) {
        admin(actor);
        const c = await one(campC, { id });
        if (!c || c.status !== "Draft")
          fail("Only draft campaigns can be approved");
        const a = await campaignAudience(
          actor,
          JSON.parse(c.segment),
          c.channel,
          c.kind,
        );
        if (!a.eligible) fail("No eligible consenting recipients");
        if (a.eligible > c.max_recipients)
          fail("Audience exceeds approved cap; narrow segment");
        for (const l of a.leads) {
          const rid = await insert(recipC, {
            campaign_id: id,
            lead_id: l.id,
            updated_at: now(),
            status: "Queued",
          });
          await queue({
            kind: "campaign",
            recipient: c.channel === "email" ? l.email : l.phone,
            channel: c.channel,
            body: render(c.template, l),
            lead_id: l.id,
            campaign_id: id,
            recipient_id: rid,
            next_at: c.scheduled_at,
            dedupe: "campaign:" + id + ":" + l.id,
          });
        }
        await change(campC, id, {
          status: "Approved",
          approved_by: actor.id,
          approved_at: now(),
        });
        return { queued: a.eligible };
      }
      const render = (template, l) =>
        template
          .replaceAll("{{name}}", l.name)
          .replaceAll("{{course}}", l.course);
      async function cancelCampaign(actor, id) {
        admin(actor);
        if (
          !(
            await campC.updateOne(
              { id, status: { $in: ["Draft", "Approved"] } },
              { $set: { status: "Cancelled" } },
              opts,
            )
          ).matchedCount
        )
          fail("Campaign not cancellable");
        await stopPending({ campaign_id: id });
        return { ok: true };
      }
      async function campaigns(actor) {
        admin(actor);
        const rows = await many(campC, {}, { id: -1 });
        for (const c of rows) {
          const q = { campaign_id: c.id },
            jobs = await many(outboxC, q),
            events = await many(eventsC, q),
            ids = await distinct(recipC, "lead_id", q);
          c.audience = ids.length;
          for (const status of [
            "Queued",
            "Sent",
            "Delivered",
            "Failed",
            "Suppressed",
            "Confirmed",
          ])
            c[status.toLowerCase()] = new Set(
              jobs
                .filter((o) =>
                  status === "Confirmed"
                    ? ["Sent", "Delivered"].includes(o.status)
                    : o.status === status,
                )
                .map((o) => o.recipient_id),
            ).size;
          c.replies = new Set(
            events
              .filter(
                (e) => e.kind === "communication" && e.direction === "inbound",
              )
              .map((e) => e.lead_id),
          ).size;
          const { interested, enrolled } = stats(events);
          Object.assign(c, {
            interested,
            enrolled,
            opted_out: await count(leadsC, {
              id: { $in: ids },
              consent: "opt-out",
            }),
          });
        }
        return rows;
      }
      async function campaignDetail(actor, id) {
        admin(actor);
        const campaign = await one(campC, { id });
        if (!campaign) fail("Campaign not found", 404);
        const recipients = await many(recipC, { campaign_id: id });
        const leads = new Map(
          (
            await many(leadsC, {
              id: { $in: recipients.map((r) => r.lead_id) },
            })
          ).map((l) => [l.id, l]),
        );
        for (const r of recipients) {
          const l = leads.get(r.lead_id);
          r.name = l.name;
          r.lead_status = l.status;
        }
        return {
          campaign,
          recipients,
          followup: await one(followC, { campaign_id: id }),
        };
      }
      async function claimOutbox() {
        const o = await one(
          outboxC,
          {
            status: { $in: ["Queued", "Failed"] },
            attempts: { $lt: 3 },
            next_at: { $lte: now() },
          },
          { sort: { id: 1 } },
        );
        if (!o) return null;
        if (o.lead_id) {
          const l = await one(leadsC, { id: o.lead_id }),
            c = await one(campC, { id: o.campaign_id });
          const goalReached =
            o.step > 1 &&
            ((c?.kind !== "Student welcome" && l?.status === "Enrolled") ||
              (await one(eventsC, {
                lead_id: o.lead_id,
                campaign_id: o.campaign_id,
                kind: "communication",
                direction: "inbound",
              })));
          if (
            !l ||
            !c ||
            goalReached ||
            l.archived_at ||
            l.consent !== "opt-in" ||
            !l.consent_evidence ||
            l.status === "Not Workable" ||
            l.status === "Converted" ||
            c.status !== "Approved" ||
            (c.channel === "email" ? l.email : l.phone) !== o.recipient ||
            (c.kind === "Prospect follow-up" &&
              !["Interested", "Call Back"].includes(l.status)) ||
            (c.kind === "Student welcome" && l.status !== "Enrolled")
          ) {
            await change(outboxC, o.id, { status: "Suppressed" });
            await change(recipC, o.recipient_id, {
              status: "Suppressed",
              updated_at: now(),
            });
            return null;
          }
        } else if (!(await one(usersC, { email: o.recipient, active: 1 }))) {
          await change(outboxC, o.id, { status: "Suppressed" });
          return null;
        }
        await change(outboxC, o.id, {
          status: "Sending",
          attempts: o.attempts + 1,
        });
        return o;
      }
      async function finishOutbox(id, { status, ref = "", error = "" }) {
        if (!["Sent", "Delivered", "Failed"].includes(status))
          fail("Invalid provider status");
        const o = await one(outboxC, { id, status: "Sending" });
        if (!o) return;
        await change(outboxC, id, {
          status,
          provider_ref: clean(ref, 200),
          error: clean(error, 300),
          next_at: new Date(Date.now() + 60000 * 2 ** o.attempts).toISOString(),
          finished_at: now(),
        });
        if (!o.recipient_id) return;
        await change(recipC, o.recipient_id, { status, updated_at: now() });
        const c = await one(campC, { id: o.campaign_id }),
          l = await one(leadsC, { id: o.lead_id });
        await addEvent({
          leadId: l.id,
          assignmentId: l.assignment_id,
          actor: { id: c.approved_by },
          kind: "campaign communication",
          channel: o.channel,
          direction: "outbound",
          outcome: status,
          note: "Campaign: " + c.name,
          campaignId: c.id,
          metadata: { providerRef: ref, step: o.step },
        });
        const next = await one(followC, { campaign_id: c.id });
        if (
          next &&
          o.step === 1 &&
          ["Sent", "Delivered"].includes(status) &&
          c.status === "Approved" &&
          l.consent === "opt-in" &&
          !l.archived_at
        )
          await queue({
            kind: "campaign",
            recipient: o.recipient,
            channel: o.channel,
            body: render(next.template, l),
            lead_id: l.id,
            campaign_id: c.id,
            recipient_id: o.recipient_id,
            next_at: new Date(
              Date.now() + next.delay_hours * 3600000,
            ).toISOString(),
            dedupe: o.dedupe + ":step2",
            step: 2,
          });
      }
      async function recoverOutbox() {
        const sending = { status: "Sending" };
        await recipC.updateMany(
          { id: { $in: await distinct(outboxC, "recipient_id", sending) } },
          { $set: { status: "Failed", updated_at: now() } },
          opts,
        );
        await outboxC.updateMany(
          sending,
          {
            $set: {
              status: "Failed",
              attempts: 3,
              error: "Interrupted send; verify with provider before any retry",
            },
          },
          opts,
        );
      }
      return {
        hasUsers: async () => !!(await one(usersC, {})),
        activeAdmin: () =>
          one(
            usersC,
            { role: "admin", active: 1 },
            { sort: { id: 1 }, projection: { id: 1, role: 1 } },
          ),
        outbox: () =>
          many(outboxC, {}, { id: -1 }, 200, {
            id: 1,
            kind: 1,
            channel: 1,
            status: 1,
            attempts: 1,
            next_at: 1,
            error: 1,
            provider_ref: 1,
            campaign_id: 1,
          }),
        readNotifications: async (actor) =>
          (
            await notesC.updateMany(
              { user_id: actor.id, read_at: null },
              { $set: { read_at: now() } },
              opts,
            )
          ).modifiedCount,
        users,
        createUser,
        updateUser,
        login,
        session,
        logout,
        preview,
        importRows,
        inbound,
        assign,
        autoAssign,
        work,
        edit,
        archive,
        reviewLead,
        communicate,
        list,
        detail,
        report,
        dailyReport,
        metrics,
        settings,
        routing,
        notifications,
        campaignPreview,
        createCampaign,
        approveCampaign,
        cancelCampaign,
        campaigns,
        campaignDetail,
        claimOutbox,
        finishOutbox,
        recoverOutbox,
        summary,
        teamPerformance,
        employeeActivity,
      };
    }
  } catch (e) {
    await client.close();
    throw e;
  }
}
