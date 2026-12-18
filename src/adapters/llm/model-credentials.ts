import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fsyncSync, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync,
  type Stats,
} from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { loopback } from "../http/protocol.js";

export const model_credential_ref = z.uuidv4().regex(/^[0-9a-f-]+$/);
export const agent_secret_directory = z.string().refine(path =>
  isAbsolute(path) && path !== sep && resolve(path) === path && !path.includes("\0"));
export const messages_base_url = z.url({ protocol: /^https?$/ }).refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash
    && (url.protocol === "https:" || url.hostname === loopback);
});

const purpose = z.literal("messages");
const base_url = messages_base_url.refine(value => value.length <= 2048 && !/[?#]/.test(value));
const api_key = z.string().min(1).max(4096).refine(value => !/[^\x21-\x7e]/.test(value));
const model_credential_input = z.strictObject({ purpose, base_url, api_key });
const credential_record = model_credential_input.extend({ credential_ref: model_credential_ref });
export const max_model_credential_bytes = 16 * 1024;

export function normalize_credential_base_url(value: string, key: string): string {
  const canonical = new URL(value).href;
  // Decode ASCII escapes independently so an unrelated malformed escape cannot hide a key.
  const decode_escapes = (url: string) => url.replace(/%([0-9a-f]{2})/gi, (_, byte: string) => String.fromCharCode(parseInt(byte, 16)));
  if (canonical.length > 2048 || [value, canonical, decode_escapes(value), decode_escapes(canonical)].some(url => url.includes(key))) {
    throw new Error("Invalid model credential address");
  }
  return canonical;
}

function is_missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function open_agent_secret_store(directory: string) {
  const uid = process.geteuid?.();
  if (uid === undefined || !agent_secret_directory.safeParse(directory).success) {
    throw new Error("Invalid Agent Secret Store directory");
  }

  function check_directory(): void {
    // Walk from the root. Only trusted owners can replace entries already checked,
    // including entries in a sticky directory such as /tmp.
    let ancestor: string = sep;
    for (const component of directory.slice(1).split(sep)) {
      ancestor = join(ancestor, component);
      const stat = lstatSync(ancestor);
      if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) ||
          ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) ||
          (ancestor === directory && (stat.uid !== uid || (stat.mode & 0o7777) !== 0o700))) {
        throw new Error("Unsafe Agent Secret Store directory");
      }
    }
  }

  function get_path(ref: string): string {
    if (!model_credential_ref.safeParse(ref).success) throw new Error("Invalid model credential reference");
    check_directory();
    return join(directory, ref);
  }

  function check_file(stat: Stats): void {
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) {
      throw new Error("Unsafe model credential file");
    }
  }

  function with_credential_lock<T>(operation: () => T, timeout_ms = 1000): T {
    check_directory();
    const path = join(directory, ".messages-lock.sqlite");
    let stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      try { writeFileSync(path, "", { flag: "wx", mode: 0o600 }); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      }
      stat = lstatSync(path);
    }
    check_file(stat);
    if (stat.size !== 0) throw new Error("Invalid model credential lock file");
    // Keep this inode for all processes. The transaction performs no writes and
    // closing the connection (or exiting the process) releases its OS lock.
    using lock = new DatabaseSync(path, { timeout: timeout_ms });
    lock.exec("BEGIN IMMEDIATE");
    return operation();
  }

  function sync_directory(): void {
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); }
    finally { closeSync(fd); }
  }

  function read_credential(ref: string) {
    const fd = openSync(get_path(ref), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      check_file(stat);
      if (stat.size > max_model_credential_bytes) throw new Error("Invalid model credential record");
      const record = credential_record.parse(JSON.parse(readFileSync(fd, "utf8")));
      if (record.credential_ref !== ref) throw new Error("Invalid model credential record");
      return { ...record, base_url: normalize_credential_base_url(record.base_url, record.api_key) };
    } finally { closeSync(fd); }
  }

  function get_credential_metadata(ref: string, model?: string) {
    const { credential_ref, purpose, base_url, api_key } = read_credential(ref);
    if (model?.includes(api_key)) throw new Error("Invalid model identifier");
    return { credential_ref, purpose, base_url };
  }

  return {
    register_credential(input: unknown) {
      const { api_key, base_url, purpose } = model_credential_input.parse(input);
      const metadata = { purpose, base_url: normalize_credential_base_url(base_url, api_key) };
      const credential_ref = randomUUID();
      const path = get_path(credential_ref);
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        check_file(fstatSync(fd));
        writeFileSync(fd, JSON.stringify({ credential_ref, ...metadata, api_key }));
        fsyncSync(fd);
        sync_directory();
      } catch (error) {
        unlinkSync(path);
        throw error;
      } finally { closeSync(fd); }
      return { credential_ref, ...metadata };
    },
    get_credential_metadata,
    with_credential_metadata(ref: string, model: string, operation: (metadata: ReturnType<typeof get_credential_metadata>) => void) {
      // Candidate validation retries contention on the next Agent poll.
      with_credential_lock(() => operation(get_credential_metadata(ref, model)), 0);
    },
    revoke_credential(ref: string) {
      const path = get_path(ref);
      with_credential_lock(() => {
        try {
          check_file(lstatSync(path));
          unlinkSync(path);
        } catch (error) {
          if (!is_missing(error)) throw error;
        }
        sync_directory();
      });
    },
    dispatch_messages(ref: string, base_url: string, send: (key: string) => Promise<Response>) {
      return with_credential_lock(() => {
        // The record schema checks the Messages purpose on every read.
        const record = read_credential(ref);
        if (record.base_url !== base_url) throw new Error("Model credential target changed");
        // send calls native fetch synchronously. Release the lock before awaiting its response.
        return send(record.api_key);
      });
    },
  };
}
