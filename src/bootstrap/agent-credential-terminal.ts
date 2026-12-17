import { writeSync } from "node:fs";
import { max_model_credential_bytes } from "../adapters/llm/model-credentials.js";

const input_signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGTSTP"] as const;

type InteractiveCredential = { purpose: "messages"; base_url: string; api_key: string };

export async function read_credential_from_terminal(): Promise<InteractiveCredential> {
  const { stdin, stderr } = process;
  if (!stdin.isTTY || !stderr.isTTY) throw new Error("Credential registration requires a terminal");

  const line = Buffer.alloc(max_model_credential_bytes);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const was_raw = stdin.isRaw;
  let bytes = 0;
  let invalid_line = false;
  let after_cr = false;
  let base_url: string | undefined;
  let api_key: string | undefined;
  const input = Promise.withResolvers<InteractiveCredential>();
  const cancel_input = () => input.reject(new Error("Terminal credential input interrupted"));

  function read_input(chunk: Buffer): void {
    try {
      for (const byte of chunk) {
        const is_crlf = after_cr && byte === 0x0a;
        after_cr = byte === 0x0d;
        if (is_crlf) continue;
        if (api_key !== undefined) return cancel_input();
        // Raw mode delivers Ctrl-C, Ctrl-D and Ctrl-Z as input bytes.
        if (byte === 0x03 || byte === 0x04 || byte === 0x1a) return cancel_input();

        if (byte === 0x0d || byte === 0x0a) {
          if (bytes === 0 || invalid_line) return cancel_input();
          const value = decoder.decode(line.subarray(0, bytes));
          line.fill(0, 0, bytes);
          bytes = 0;
          if (base_url === undefined) {
            base_url = value;
            writeSync(stderr.fd, "\nModel API key (hidden): ");
          } else {
            api_key = value;
          }
        } else if (invalid_line) {
          continue;
        } else if (byte === 0x7f || byte === 0x08) {
          if (bytes > 0) {
            // Erase a whole UTF-8 character, including any continuation bytes.
            bytes -= 1;
            while (bytes > 0 && (line[bytes]! & 0xc0) === 0x80) bytes -= 1;
          }
        } else if (byte < 0x20 || bytes === line.length) {
          // Keep echo off through Enter even when an invalid paste arrives in multiple chunks.
          invalid_line = true;
        } else {
          line[bytes++] = byte;
        }
      }
      if (base_url !== undefined && api_key !== undefined) input.resolve({ purpose: "messages", base_url, api_key });
    } catch {
      cancel_input();
    } finally {
      chunk.fill(0);
    }
  }

  try {
    for (const signal of input_signals) process.on(signal, cancel_input);
    stdin.on("error", cancel_input);
    stdin.once("end", cancel_input);
    stdin.once("close", cancel_input);
    try {
      if (!stdin.readableEnded && !stdin.destroyed && !was_raw) stdin.setRawMode(true);
      if (stdin.readableEnded || stdin.destroyed || !stdin.isRaw) {
        cancel_input();
      } else {
        writeSync(stderr.fd, "Messages base URL (hidden, Ctrl-C to cancel): ");
        stdin.on("data", read_input);
      }
    } catch {
      cancel_input();
    }
    return await input.promise;
  } finally {
    line.fill(0);
    stdin.pause();
    try {
      if (!was_raw && stdin.isRaw) {
        stdin.setRawMode(false);
        if (stdin.isRaw) throw new Error("Unable to restore terminal input mode");
      }
    } finally {
      stdin.off("data", read_input);
      stdin.off("end", cancel_input);
      stdin.off("close", cancel_input);
      stdin.off("error", cancel_input);
      for (const signal of input_signals) process.off(signal, cancel_input);
    }
    writeSync(stderr.fd, "\n");
  }
}
