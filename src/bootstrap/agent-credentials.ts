import { max_model_credential_bytes, open_agent_secret_store } from "../adapters/llm/model-credentials.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { read_credential_from_terminal } from "./agent-credential-terminal.js";

async function read_credential_input() {
  if (process.stdin.isTTY) throw new Error("Credential registration requires a private input pipe");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > max_model_credential_bytes) throw new Error("Model credential input too large");
    chunks.push(chunk);
  }
  const input = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
  return parse_json_with_unique_keys(input);
}

async function run_credential_admin(args: string[], directory: string | undefined) {
  const [command, ref] = args;
  if (directory === undefined) throw new Error("Missing Agent Secret Store directory");
  const store = open_agent_secret_store(directory);
  if (command === "register" && args.length === 1) return store.register_credential(await read_credential_input());
  if (command === "register" && ref === "--interactive" && args.length === 2) {
    return store.register_credential(await read_credential_from_terminal());
  }
  if (ref !== undefined && args.length === 2) {
    if (command === "get") return store.get_credential_metadata(ref);
    if (command === "revoke") {
      store.revoke_credential(ref);
      return { credential_ref: ref, status: "revoked" };
    }
  }
  throw new Error("Invalid model credential command");
}

process.umask(0o077);
try {
  const result = await run_credential_admin(process.argv.slice(2), process.env.HRAFN_AGENT_SECRET_DIR);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch {
  process.stderr.write("Agent model credential operation failed\n");
  process.exitCode = 1;
}
