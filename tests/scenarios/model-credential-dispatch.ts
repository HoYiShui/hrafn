import { existsSync, writeSync } from "node:fs";
import { create_messages_client } from "../../src/adapters/llm/messages.js";

const [directory, ref, base_url, pause_at, resume_path] = process.argv.slice(2);
if (!directory || !ref || !base_url || !resume_path || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base_url)) {
  throw new Error("Expected a synthetic loopback Messages target");
}

function pause_dispatch_for_tests(resume_path: string) {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + 10_000;
  writeSync(1, "paused\n");
  while (!existsSync(resume_path)) {
    if (performance.now() >= deadline) throw new Error("Dispatch gate expired");
    Atomics.wait(gate, 0, 0, 10);
  }
}

const model = "synthetic-model";
const request = create_messages_client({ kind: "agent", LLM_MODEL: model, LLM_TIMEOUT_MS: 15_000,
  HRAFN_AGENT_SECRET_DIR: directory, HRAFN_MODEL_CREDENTIAL_REF: ref });
const body = JSON.stringify({ model, max_tokens: 100, stream: false, system: "", messages: [{ role: "user", content: "Synthetic request" }], tools: [] });
const native_fetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  if (String(url) !== `${base_url}/v1/messages`) throw new Error("Unexpected Messages target");
  if (pause_at === "fetch") pause_dispatch_for_tests(resume_path);
  writeSync(1, "native_fetch\n");
  return native_fetch(url, options);
};

const signal = new AbortController().signal;
if (pause_at === "request") pause_dispatch_for_tests(resume_path);
const first = await request(body, signal, () => true, "general");
writeSync(1, `first:${first.kind}\n`);
if (first.kind === "reply") {
  const second = await request(body, signal, () => true, "general");
  writeSync(1, `second:${second.kind}\n`);
}
