import { once } from "node:events";
import "../../src/bootstrap/core.js";

// Load Core's modules before the access request. Start the role after the old Core exits.
const start = once(process, "SIGUSR2");
const keep_alive = setInterval(() => {}, 1000);
process.stdout.write('{"kind":"core_preloaded"}\n');
await start.finally(() => clearInterval(keep_alive));
await import("../../src/bootstrap/role-process.js");
