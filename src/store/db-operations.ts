import { z } from "zod";
import { step_operations } from "../agent/loop.js";
import { analysis_operations } from "../research/analysis-store.js";
import { study_access_operations, study_operations } from "../research/tasks.js";
import { can_delegate_study } from "../context/personal.js";
import { personal_memory_operations } from "../context/personal-memory.js";
import { session_dialogue_operations } from "../context/session-dialogue.js";
import { side_chat_operations } from "../context/side-chat.js";
import { list_chart_fills } from "../context/chart-fills.js";
import { list_session_plans } from "../context/session-plans.js";
import { review_entries } from "../context/entry-review.js";
import { get_decision_review } from "../context/decision-review.js";
import { get_today, get_today_with_study_sources } from "../context/today.js";
import { health_operations } from "../delivery/health.js";
import { outbox_operations } from "../delivery/outbox-store.js";
import { client_scope_operations } from "../runtime/client-scopes.js";
import { client_workspace_operations } from "../runtime/client-workspace.js";
import { personal_conversation_operations } from "./personal-conversations.js";
import { ingress_operations } from "../runtime/ingress.js";
import { run_operations } from "../runtime/run_lifecycle.js";
import { session_progress_operations } from "../runtime/session-progress.js";
import { session_stop_operations } from "../runtime/session-stop.js";
import { research_skill_operations } from "../tool_runtime/research-skills.js";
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
  ...research_skill_operations,
  ...client_scope_operations,
  ...client_workspace_operations,
  ...personal_conversation_operations,
  ...session_dialogue_operations,
  ...side_chat_operations,
  ...personal_memory_operations,
  ...study_operations,
  ...study_access_operations(can_delegate_study),
  ...analysis_operations,
  list_chart_fills,
  list_session_plans,
  get_decision_review, review_entries,
  ...session_progress_operations,
  ...session_stop_operations,
  get_today,
  get_today_with_study_sources,
  ...health_operations,
  ...outbox_operations,
} satisfies DbOperations;
