import { z } from "zod";
import { step_operations } from "../agent/loop.js";
import { study_operations } from "../research/tasks.js";
import { session_dialogue_operations } from "../context/session-dialogue.js";
import { list_chart_fills } from "../context/chart-fills.js";
import { health_operations } from "../delivery/health.js";
import { outbox_operations } from "../delivery/outbox-store.js";
import { client_scope_operations } from "../runtime/client-scopes.js";
import { ingress_operations } from "../runtime/ingress.js";
import { run_operations } from "../runtime/run_lifecycle.js";
import { session_progress_operations } from "../runtime/session-progress.js";
import { session_stop_operations } from "../runtime/session-stop.js";
import { general_operations } from "../tool_runtime/general.js";
import { get_database_info } from "./db-connection.js";
import { exchange_connection_operations } from "./exchange-connections.js";
import { session_model_config_operations } from "./session-model-config.js";
import { model_config_operations } from "./model-config.js";
import { model_provider_operations } from "./model-provider.js";
import { telegram_config_operations } from "./telegram-config.js";
import { define_operation, type DbOperations } from "./db-operation.js";

export { define_operation, type DbOperation, type DbOperations } from "./db-operation.js";

export const database_operations = {
  get_database_info: define_operation("read", z.undefined(), get_database_info),
  ...ingress_operations,
  ...run_operations,
  ...model_config_operations,
  ...exchange_connection_operations,
  ...session_model_config_operations,
  ...model_provider_operations,
  ...telegram_config_operations,
  ...step_operations,
  ...general_operations,
  ...client_scope_operations,
  ...session_dialogue_operations,
  ...study_operations,
  list_chart_fills,
  ...session_progress_operations,
  ...session_stop_operations,
  ...health_operations,
  ...outbox_operations,
} satisfies DbOperations;
