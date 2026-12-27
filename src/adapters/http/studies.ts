import { z } from "zod";
import { study_change } from "../../research/tasks.js";
import type { StudyRunner } from "../../research/runner.js";
import type { Database } from "../../store/db.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

const path = /^\/v1\/sessions\/([^/]+)\/studies(?:\/([^/]+))?$/;
const integer = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int().positive());

export async function route_studies(db: Database, request: ApiRequest, runner: StudyRunner): Promise<ApiResponse> {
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
  if (method === "GET") {
    const revision = integer.safeParse(search_params.get("revision")).data;
    if (search_params.size !== Number(revision !== undefined)) reject_http(400, "INVALID_QUERY");
    const result = await db.execute("read_market_study", { session_ref, task_ref, include_artifact: true, ...(revision && { revision }) }, signal);
    if (!result) reject_http(404, "NOT_FOUND");
    const { study, selection, artifact_json } = result;
    return { status: 200, body: { study: { ...study, highlights: result.highlights }, selection, artifact: artifact_json ? JSON.parse(artifact_json) : null } };
  }
  if (method !== "POST" || request.has_query) reject_http(404, "NOT_FOUND");
  const change = study_change.safeParse(await request.read_json()).data;
  if (!change) reject_http(400, "INVALID_STUDY_CHANGE");
  const study = await db.execute("change_market_study", { session_ref, task_ref, change }, signal);
  if (!study) reject_http(404, "NOT_FOUND");
  if (study === "conflict") reject_http(409, "STUDY_CHANGED");
  if (study.status === "cancelled" || study.revision !== change.expected_revision) runner.wake(task_ref, change.expected_revision);
  return { status: 200, body: { study } };
}
