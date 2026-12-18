import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MongoClient } from "mongodb";

const cached = join(
  homedir(),
  ".cache",
  "mongodb-binaries",
  "mongod-x64-win32-7.0.24.exe",
);
const binary =
  process.env.MONGOD_PATH ||
  (process.platform === "win32" && existsSync(cached) ? cached : "mongod");
const dir = process.env.MONGODB_DBPATH || "data/mongodb";
const port = Number(process.env.MONGODB_PORT || 27017);
mkdirSync(dir, { recursive: true });
const child = spawn(
  binary,
  [
    "--dbpath",
    dir,
    "--bind_ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--replSet",
    "leadflow",
    "--logpath",
    join(dir, "mongo.log"),
    "--logappend",
  ],
  { stdio: "inherit", windowsHide: true },
);
child.on("error", () => {
  console.error("Install MongoDB Community Server or set MONGOD_PATH");
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 1));
const c = new MongoClient(
  `mongodb://127.0.0.1:${port}/?directConnection=true`,
  {
    serverSelectionTimeoutMS: 15000,
  },
);
try {
  const admin = c.db("admin");
  const info = await admin.command({ serverStatus: 1 });
  if (info.pid !== child.pid) throw Error(`Port ${port} already in use`);
  if (!(await admin.command({ hello: 1 })).setName) {
    try {
      await admin.command({
        replSetInitiate: {
          _id: "leadflow",
          members: [{ _id: 0, host: `127.0.0.1:${port}` }],
        },
      });
    } catch (e) {
      // A previous run may have already initialized this dbpath.
      if (e.code !== 23) throw e;
    }
  }
  while (!(await admin.command({ hello: 1 })).isWritablePrimary)
    await new Promise((r) => setTimeout(r, 300));
  console.log(`MongoDB ready on 127.0.0.1:${port}`);
} catch (e) {
  child.kill();
  throw e;
} finally {
  await c.close();
}
