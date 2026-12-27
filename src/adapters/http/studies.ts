import { z } from "zod";
import { analysis_change } from "../../research/analysis-store.js";
import { personal_study_source } from "../../contracts/study.js";
import type { AnalysisRunner } from "../../research/analysis.js";
import { study_change } from "../../research/tasks.js";
import type { StudyRunner } from "../../research/runner.js";
import type { Database } from "../../store/db.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

const path = /^\/v1\/sessions\/([^/]+)\/studies(?:\/([^/]+)(\/(?:analysis|export))?)?$/;
const integer = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int().positive());

export async function route_studies(db: Database, request: ApiRequest, runner: StudyRunner, analyses: AnalysisRunner): Promise<ApiResponse> {
  const { method, search_params, signal } = request;
  const match = path.exec(request.pathname);
  const session_ref = z.uuid().safeParse(match?.[1]).data;
  if (!session_ref) reject_http(404, "NOT_FOUND");
  if (method === "GET" && !match?.[2]) {
    const before = integer.safeParse(search_params.get("before")).data;
    if (search_params.size !== Number(before !== undefined)) reject_http(400, "INVALID_QUERY");
    return { status: 200, body: await db.execute("list_market_studies", { session_ref, ...(before && { before }) }, signal) };
  }
  const task_ref = z.uuid().safeParse(match?.[2]).data;
  if (!task_ref) reject_http(404, "NOT_FOUND");
  const personal = personal_study_source.safeParse({ personal_ref: search_params.get("personal_ref"), source_ref: search_params.get("source_ref") }).data;
  if (match?.[3] === "/export") {
    if (method !== "GET") reject_http(404, "NOT_FOUND");
    const revision = integer.safeParse(search_params.get("revision")).data;
    const run_ref = z.uuid().safeParse(search_params.get("run_ref")).data;
    if (!revision || search_params.size !== (personal ? 3 : 1) + Number(!!run_ref)) reject_http(400, "INVALID_QUERY");
    const result = await db.execute("read_study_export", { session_ref, task_ref, revision, personal, run_ref }, signal);
    if (!result) reject_http(404, "NOT_FOUND");
    if (result === "incomplete") reject_http(409, "STUDY_EXPORT_INCOMPLETE");
    const { study, selection, artifact_json, analysis } = result;
    return { status: 200, body: { session_ref, evidence: { schema_version: 1, study, selection, artifact: JSON.parse(artifact_json) }, analysis } };
  }
  if (match?.[3] === "/analysis") {
    if (method === "GET") {
      const revision = integer.safeParse(search_params.get("revision")).data;
      const run_ref = z.uuid().safeParse(search_params.get("run_ref")).data;
      if (!revision || search_params.size !== (personal ? 3 : 1) + Number(!!run_ref)) reject_http(400, "INVALID_QUERY");
      const body = await db.execute("read_study_analysis", { session_ref, task_ref, revision, personal, run_ref }, signal);
      if (!body) reject_http(404, "NOT_FOUND");
      return { status: 200, body };
    }
    if (method !== "POST" || request.has_query) reject_http(404, "NOT_FOUND");
    const change = analysis_change.safeParse(await request.read_json()).data;
    if (!change) reject_http(400, "INVALID_ANALYSIS_CHANGE");
    // After accepting the body, deliver the wake even if the client disconnects during commit.
    const result = await db.execute("change_study_analysis", { session_ref, task_ref, change, enabled: !!analyses.backend });
    if (!result) reject_http(404, "NOT_FOUND");
    if (result === "conflict") reject_http(409, "STUDY_CHANGED");
    if (result === "disabled") reject_http(503, "STUDY_PYTHON_DISABLED");
    analyses.wake(result.cancelled);
    return { status: 200, body: { analysis: result.analysis } };
  }
  if (method === "GET") {
    const revision = integer.safeParse(search_params.get("revision")).data;
    if (search_params.size !== Number(revision !== undefined) + (personal ? 2 : 0)) reject_http(400, "INVALID_QUERY");
    const result = await db.execute("read_market_study", { session_ref, task_ref, include_artifact: true, revision, personal }, signal);
    if (!result) reject_http(404, "NOT_FOUND");
    const { study, selection, artifact_json } = result;
    return { status: 200, body: { study: { ...study, highlights: result.highlights }, selection, artifact: artifact_json ? JSON.parse(artifact_json) : null } };
  }
  if (method !== "POST" || request.has_query) reject_http(404, "NOT_FOUND");
  const change = study_change.safeParse(await request.read_json()).data;
  if (!change) reject_http(400, "INVALID_STUDY_CHANGE");
  // Finish the wake after a committed change even if the caller disconnected.
  const study = await db.execute("change_market_study", { session_ref, task_ref, change });
  if (!study) reject_http(404, "NOT_FOUND");
  if (study === "conflict") reject_http(409, "STUDY_CHANGED");
  if (study.status === "cancelled" || study.revision !== change.expected_revision) runner.wake(task_ref, change.expected_revision);
  return { status: 200, body: { study } };
}
