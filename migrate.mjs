import { DatabaseSync } from "node:sqlite";
import { openStore } from "./store.mjs";
export async function migrate(path, db) {
  const sql = new DatabaseSync(path, { readOnly: true });
  try {
    sql.exec("BEGIN");
    const names = new Set(
      sql
        .prepare("select name from sqlite_master where type='table'")
        .all()
        .map((r) => r.name),
    );
    if (!names.has("users") || !names.has("leads"))
      throw Error("Expected a Leadflow database");
    const defaults = {
      users: { active: 1, available: 1, capacity: 100, team: "Admissions" },
      leads: {
        version: 1,
        review: 0,
        archived_at: null,
        consent: "unknown",
        origin: "import",
        temperature: "",
        reason: "",
        consent_evidence: "",
        enrollment_ref: "",
        enrollment_date: null,
      },
    };
    return await db.client.withSession((session) =>
      session.withTransaction(async () => {
        const totals = {};
        for (const name of [
          "users",
          "leads",
          "assignments",
          "events",
          "enquiries",
          "settings",
          "routing_rules",
          "import_batches",
          "notifications",
          "campaigns",
          "recipients",
          "campaign_followups",
          "outbox",
          "counters",
          "sessions",
        ]) {
          const col = db.collection(name);
          if (await col.findOne({}, { session }))
            throw Error("Migration requires an empty MongoDB database");
          if (!names.has(name) || ["sessions", "counters"].includes(name))
            continue;
          const rows = sql
            .prepare("SELECT * FROM " + name)
            .all()
            .map((row) => {
              if (name === "settings")
                return { _id: row.key, value: JSON.parse(row.value) };
              if (name === "events" && row.metadata)
                row.metadata = JSON.parse(row.metadata);
              return { ...defaults[name], ...row };
            });
          if (rows.length) await col.insertMany(rows, { session });
          totals[name] = rows.length;
        }
        for (const name of Object.keys(totals)) {
          const last = await db
            .collection(name)
            .findOne({}, { sort: { id: -1 }, session });
          if (last?.id)
            await db
              .collection("counters")
              .insertOne({ _id: name, seq: last.id }, { session });
        }
        return totals;
      }),
    );
  } finally {
    sql.close();
  }
}
if (import.meta.main) {
  const store = await openStore();
  try {
    console.log(await migrate(process.argv[2] || "data/crm.sqlite", store.db));
  } finally {
    await store.close();
  }
}
