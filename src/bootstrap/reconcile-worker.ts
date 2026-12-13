import { parentPort, workerData } from "node:worker_threads";
import { outbox_operations } from "../delivery/outbox-store.js";
import type { WorkerOptions } from "../store/db-protocol.js";
import { serve_database } from "../store/db-service.js";
import { testnet_reconciliation_operations } from "../trading/hl-testnet-reconciliation.js";
import { reconciliation_operations } from "../trading/reconciliation.js";

if (!parentPort) throw new Error("Reconciliation Worker requires a parent port");
const port = parentPort;
const options: WorkerOptions = workerData;
const { claim_reconciliation, apply_reconciliation } = reconciliation_operations;
await serve_database(port, options, { claim_reconciliation, apply_reconciliation, ...testnet_reconciliation_operations, ...outbox_operations }, message => port.postMessage(message));
