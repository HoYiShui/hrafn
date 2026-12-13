import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempDisposableSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { check_private_file, get_private_path, run_recovery } from "./sqlite-recovery.js";

const usage = "Usage: ops/takeover.ts (run|verify) --bundle DIRECTORY\n";
const count = z.int().nonnegative();
const evidence_schema = z.strictObject({
  format_version: z.literal(1),
  before_sha256: z.hash("sha256"),
  after_sha256: z.hash("sha256"),
  confirmed_ids: z.array(z.uuid()).nonempty(),
  restored_receipts: count,
  restarted_receipts: count,
  session_ref: z.uuid(),
  attempt_ref: z.uuid(),
  reconcile_job_ref: z.uuid(),
  future_watch_ref: z.uuid(),
  interrupted_watch_ref: z.uuid(),
  timer_ref: z.uuid(),
  proposal_ref: z.uuid(),
  proposed_item_ref: z.uuid(),
  deferred_item_ref: z.uuid(),
  approval_input_ref: z.uuid(),
  replay_http_input_ref: z.uuid(),
  replay_telegram_input_ref: z.uuid(),
  simulator_submissions: z.tuple([count, count, count]),
  authorization_statuses: z.strictObject({
    read_token_submit: z.literal(403), old_api_token: z.literal(401), unauthenticated_session: z.literal(401),
    unauthenticated_view: z.literal(401), unauthenticated_approval: z.literal(401), unauthenticated_message: z.literal(401),
    wrong_scope: z.literal(404), wrong_telegram_user: z.literal(404), unauthorized_telegram_replay_receipt: z.literal(404),
  }),
});
export type TakeoverEvidence = z.infer<typeof evidence_schema>;

function get_snapshot_digest(path: string) {
  check_private_file(path, true);
  const bytes = readFileSync(path);
  return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function verify_takeover_receipts(before: DatabaseSync, after: DatabaseSync, confirmed_ids: readonly string[]) {
  // The synthetic source acknowledges every incoming user message and callback before stopping.
  const fields = "id,scope_id,source,source_event_id,kind,seq";
  const expected = before.prepare(`SELECT ${fields} FROM inbox_events WHERE kind IN ('user_message','user_callback')`).all();
  assert.deepEqual([...confirmed_ids].sort(), expected.map(row => z.uuid().parse(row.id)).sort());
  const restored = after.prepare(`SELECT ${fields} FROM inbox_events WHERE id=?`);
  for (const row of expected) assert.deepEqual(restored.get(row.id ?? null), row);
}

export function verify_replay_channels(db: DatabaseSync, session_ref: string, http_ref: string, telegram_ref: string) {
  const callback = db.prepare(`SELECT e.source FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
    WHERE c.session_id=? AND e.id=? AND e.kind='user_callback'`);
  assert.equal(callback.get(session_ref, http_ref)?.source, "http");
  const source = callback.get(session_ref, telegram_ref)?.source;
  assert.ok(typeof source === "string" && /^telegram:.+$/u.test(source));
}

async function verify_bundle(bundle: string) {
  assert.ok(lstatSync(bundle).isDirectory(), "Expected a private bundle directory");
  const path = get_private_path(join(bundle, "summary.json"));
  check_private_file(path, true);
  const evidence = evidence_schema.parse(JSON.parse(readFileSync(path, "utf8")));
  const { confirmed_ids, attempt_ref, reconcile_job_ref, session_ref, future_watch_ref, interrupted_watch_ref, timer_ref,
    proposal_ref, proposed_item_ref, deferred_item_ref, approval_input_ref, replay_http_input_ref, replay_telegram_input_ref } = evidence;
  assert.deepEqual([evidence.restored_receipts, evidence.restarted_receipts], [confirmed_ids.length, confirmed_ids.length]);
  assert.deepEqual(evidence.simulator_submissions, [1, 1, 1]);

  using scratch = mkdtempDisposableSync(join(dirname(bundle), ".takeover-verify-"));
  const manifest = join(scratch.path, "confirmed.json");
  writeFileSync(manifest, JSON.stringify(confirmed_ids), { mode: 0o600, flag: "wx" });
  async function restore_snapshot(phase: "before" | "after") {
    const snapshot = join(bundle, `${phase}.sqlite`);
    const digest = get_snapshot_digest(snapshot);
    assert.equal(digest.sha256, evidence[`${phase}_sha256`]);
    const copy = join(scratch.path, `${phase}.sqlite`);
    const result = await run_recovery(["restore", "--backup", snapshot, "--confirmed-ids", manifest, "--output", copy]);
    assert.ok("confirmed_ids_checked" in result);
    assert.equal(result.confirmed_ids_checked, confirmed_ids.length);
    return { copy, ...digest, pages: result.pages };
  }
  const before_snapshot = await restore_snapshot("before");
  const after_snapshot = await restore_snapshot("after");
  using before = new DatabaseSync(before_snapshot.copy, { readOnly: true });
  using after = new DatabaseSync(after_snapshot.copy, { readOnly: true });
  verify_takeover_receipts(before, after, confirmed_ids);
  assert.ok(confirmed_ids.includes(approval_input_ref));

  const attempt_query = "SELECT id,item_id,binding_id,client_order_id,operation_key,status FROM order_attempts";
  const attempts = before.prepare(attempt_query).all();
  assert.equal(attempts.length, 1);
  const attempt = attempts[0];
  assert.equal(attempt?.id, attempt_ref);
  assert.equal(attempt.status, "response_lost");
  assert.deepEqual(after.prepare(attempt_query).all().map(row => ({ ...row })), [{ ...attempt, status: "succeeded" }]);
  const reconcile_query = "SELECT id,status FROM jobs WHERE kind='reconcile_order' AND attempt_id=?";
  assert.deepEqual({ ...before.prepare(reconcile_query).get(attempt_ref) }, { id: reconcile_job_ref, status: "queued" });
  const reconciliation = after.prepare(reconcile_query).get(attempt_ref);
  assert.deepEqual({ ...reconciliation }, { id: reconcile_job_ref, status: "succeeded" });
  const submit_query = "SELECT id,item_id,status FROM jobs WHERE kind='submit_order'";
  const submissions = after.prepare(submit_query).all();
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0]?.item_id, attempt.item_id);
  assert.equal(submissions[0]?.status, "succeeded");
  const original_submissions = before.prepare(submit_query).all();
  assert.deepEqual(submissions.map(({ id, item_id }) => ({ id, item_id })),
    original_submissions.map(({ id, item_id }) => ({ id, item_id })));
  const executions = after.prepare(`SELECT o.attempt_id,o.origin_session_id,o.status,f.quantity FROM orders o
    JOIN fills f ON f.order_id=o.id AND f.origin_session_id=o.origin_session_id`).all();
  assert.deepEqual(executions.map(row => ({ ...row })), [{ attempt_id: attempt_ref, origin_session_id: session_ref,
    status: "cancelled", quantity: "0.004" }]);
  const watch_query = "SELECT * FROM watches WHERE id=? AND session_id=?";
  const watches_before = before.prepare(watch_query);
  const watches_after = after.prepare(watch_query);
  const interrupted = watches_before.get(interrupted_watch_ref, session_ref);
  assert.equal(interrupted?.status, "interrupted");
  assert.equal(interrupted.capability_status, "unavailable");
  assert.equal(interrupted.trigger_generation, 0);
  assert.deepEqual(watches_after.get(interrupted_watch_ref, session_ref), interrupted);
  const future = watches_before.get(future_watch_ref, session_ref);
  assert.equal(future?.status, "active");
  const cancelled = watches_after.get(future_watch_ref, session_ref);
  assert.equal(cancelled?.status, "cancelled");
  assert.equal(cancelled.revision, Number(future.revision) + 1);
  assert.equal(watches_before.get(timer_ref, session_ref)?.trigger_generation, 0);
  const timer = watches_after.get(timer_ref, session_ref);
  assert.equal(timer?.status, "completed");
  assert.equal(timer.trigger_generation, 1);
  const notices = after.prepare(`SELECT m.status FROM inbox_events e JOIN outbox_messages m ON m.dedupe_key='follow:'||e.id
    WHERE e.source='core:follow' AND json_extract(e.payload_json,'$.watch_ref')=?`).all(timer_ref);
  assert.deepEqual(notices.map(row => row.status), ["sent"]);
  const items_query = "SELECT id,status FROM proposal_items WHERE proposal_id=?";
  const items_before = before.prepare(items_query).all(proposal_ref);
  const items_after = after.prepare(items_query).all(proposal_ref);
  assert.deepEqual(Object.fromEntries(items_before.map(row => [row.id, row.status])),
    { [proposed_item_ref]: "proposed", [deferred_item_ref]: "deferred" });
  assert.deepEqual(Object.fromEntries(items_after.map(row => [row.id, row.status])),
    { [proposed_item_ref]: "rejected", [deferred_item_ref]: "deferred" });
  const decisions = after.prepare(`SELECT d.input_id,d.outcome,json_extract(e.processing_json,'$.result.reason') reason
    FROM proposal_decisions d JOIN proposal_decision_items i ON i.decision_id=d.id
    JOIN inbox_events e ON e.id=d.input_id WHERE i.item_id=?`).all(attempt.item_id ?? null);
  assert.deepEqual(new Map(decisions.map(row => [row.input_id, row.outcome])), new Map([
    [approval_input_ref, "accepted"], [replay_http_input_ref, "rejected"], [replay_telegram_input_ref, "rejected"],
  ]));
  assert.equal(decisions.length, 3);
  verify_replay_channels(after, session_ref, replay_http_input_ref, replay_telegram_input_ref);
  const replays = decisions.filter(row => row.outcome === "rejected");
  assert.deepEqual(replays.map(row => row.reason), ["binding_or_basis_changed", "binding_or_basis_changed"]);
  return {
    before: { bytes: before_snapshot.bytes, sha256: before_snapshot.sha256, pages: before_snapshot.pages },
    after: { bytes: after_snapshot.bytes, sha256: after_snapshot.sha256, pages: after_snapshot.pages },
    confirmed_ids_checked: confirmed_ids.length, restored_receipts: evidence.restored_receipts,
    restarted_receipts: evidence.restarted_receipts, simulator_submissions: evidence.simulator_submissions,
    new_submit_jobs: submissions.length - original_submissions.length, reconciliation_status: reconciliation?.status,
    interrupted_watch_status: interrupted.status, overdue_notifications: notices.length,
    retained_proposal_statuses: items_before.map(row => row.status).sort(),
    rejected_replays: replays.length, replay_reasons: replays.map(row => row.reason),
    authorization_statuses: evidence.authorization_statuses,
  };
}

class TakeoverFailure extends Error {}

async function run_takeover(bundle: string) {
  if (lstatSync(bundle, { throwIfNoEntry: false })) throw new TakeoverFailure("bundle_exists");
  if (process.platform === "linux") {
    const interfaces = readFileSync("/proc/net/dev", "utf8").trimEnd().split("\n").slice(2);
    if (interfaces.length !== 1 || interfaces[0]?.split(":")[0]?.trim() !== "lo") {
      throw new TakeoverFailure("loopback_namespace_required");
    }
  } else if (process.platform !== "darwin") {
    throw new TakeoverFailure("unsupported_platform");
  }
  using scratch = mkdtempDisposableSync(join(dirname(bundle), ".takeover-"));
  const stage = join(scratch.path, "bundle");
  mkdirSync(stage, { mode: 0o700 });
  const test_path = fileURLToPath(new URL("../tests/recovery/takeover.test.ts", import.meta.url));
  const node_args = ["--disable-warning=ExperimentalWarning", "--import", import.meta.resolve("tsx"), "--test", test_path];
  const sandbox = `(version 1) (allow default)
    (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))
    (deny file-write*) (allow file-write* (subpath (param "TAKEOVER_ROOT")) (literal "/dev/null"))`;
  const [program, ...args]: [string, ...string[]] = process.platform === "darwin"
    ? ["/usr/bin/sandbox-exec", "-D", `TAKEOVER_ROOT=${scratch.path}`, "-p", sandbox, process.execPath, ...node_args]
    : [process.execPath, ...node_args];
  const run = spawnSync(program, args, {
    env: { HOME: scratch.path, TMPDIR: scratch.path, TSX_DISABLE_CACHE: "1", NODE_V8_COVERAGE: undefined,
      HRAFN_TAKEOVER_EVIDENCE_DIR: stage },
    timeout: 100_000, maxBuffer: 2 * 1024 * 1024,
  });
  if (run.status !== 0) throw new TakeoverFailure("scenario_failed");
  const verified = await verify_bundle(stage);
  mkdirSync(bundle, { mode: 0o700 });
  try {
    renameSync(stage, bundle);
  } catch (error) {
    rmdirSync(bundle);
    throw error;
  }
  return verified;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage);
  } else {
    const [command, option, directory] = args;
    if (args.length !== 3 || (command !== "run" && command !== "verify") || option !== "--bundle" ||
      !directory || directory.startsWith("-") || directory.includes("\0")) {
      process.stderr.write(usage);
      process.exitCode = 2;
    } else {
      try {
        const bundle = get_private_path(directory);
        const result = await (command === "run" ? run_takeover(bundle) : verify_bundle(bundle));
        process.stdout.write(JSON.stringify({ ok: true, ...result }) + "\n");
      } catch (error) {
        const reason = error instanceof TakeoverFailure ? error.message : "bundle_verification_failed";
        process.stderr.write(JSON.stringify({ ok: false, command, error: reason }) + "\n");
        process.exitCode = 1;
      }
    }
  }
}
