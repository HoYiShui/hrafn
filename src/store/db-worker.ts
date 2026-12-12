import { parentPort, workerData } from "node:worker_threads";
import { database_operations } from "./db-operations.js";
import type { WorkerOptions } from "./db-protocol.js";
import { serve_database } from "./db-service.js";

if (!parentPort) throw new Error("Database Worker requires a parent port");
const port = parentPort;
const options: WorkerOptions = workerData;
await serve_database(port, options, database_operations, (message) => port.postMessage(message));
