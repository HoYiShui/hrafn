import "../../src/bootstrap/core.js";

// Load Core's modules without opening its database or listeners. The test releases
// this process only after the previous Core has exited.
process.stdout.write('{"kind":"core_prepared"}\n');
let command = "";
for await (const chunk of process.stdin.setEncoding("utf8")) command += chunk;
if (command !== "start") throw new Error("Expected Core start signal");
await import("../../src/bootstrap/role-process.js");
