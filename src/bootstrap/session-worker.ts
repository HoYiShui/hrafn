import { parentPort, workerData } from "node:worker_threads";
import type { WorkerOptions } from "../store/db-protocol.js";
import { serve_database } from "../store/db-service.js";
import { session_operations } from "../tool_runtime/session.js";

if (!parentPort) throw new Error("Session worker requires core");
const port = parentPort;
const options: WorkerOptions = workerData;
await serve_database(port, options, session_operations, message => port.postMessage(message));
