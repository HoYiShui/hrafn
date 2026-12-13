import { parentPort, workerData } from "node:worker_threads";
import type { WorkerOptions } from "../store/db-protocol.js";
import { serve_database } from "../store/db-service.js";
import { session_operations } from "../tool_runtime/session.js";
import { execution_operations } from "../trading/execution.js";
import { episode_operations } from "../trading/episodes.js";
import { recap_operations } from "../context/recap.js";

import { market_watch_operations } from "../watch/market.js";

const operations = { ...session_operations, ...execution_operations, ...episode_operations, ...recap_operations, ...market_watch_operations };
export type SessionOperations = typeof operations;

if (!parentPort) throw new Error("Session worker requires core");
const port = parentPort;
const options: WorkerOptions = workerData;
await serve_database(port, options, operations, message => port.postMessage(message));
