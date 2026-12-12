import { DatabaseSync } from "node:sqlite";
import { open_database } from "../../src/store/db.js";
import { open_fixture_database_for_tests } from "./worker-fixture.js";

const [mode, path, id, ready, release] = process.argv.slice(2);
if (!path || !process.send) throw new Error("Fixture requires a database file and IPC");
const send = process.send.bind(process);

switch (mode) {
  case "open": {
    const db = await open_database(path);
    send(await db.execute("get_database_info", undefined));
    await db.close();
    process.disconnect?.();
    break;
  }
  case "hold": {
    const db = new DatabaseSync(path, { timeout: 5000 });
    db.exec("BEGIN IMMEDIATE");
    if (id) db.prepare("INSERT INTO trading_systems VALUES (?, 'Synthetic holder', 'draft', 0, 0)").run(id);
    process.once("message", () => {
      db.exec("COMMIT");
      db.close();
      process.disconnect?.();
    });
    send("locked");
    break;
  }
  case "crash_before_commit":
  case "crash_after_commit": {
    if (!id || !ready || !release) throw new Error("Fixture requires an identity and gate");
    const db = await open_fixture_database_for_tests(path);
    await db.execute(mode === "crash_before_commit" ? "pause_write" : "pause_after_commit", { id, gate: { ready, release } });
    throw new Error("Crash boundary was released");
  }
  default:
    throw new Error("Unknown fixture mode");
}
