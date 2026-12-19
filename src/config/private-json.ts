import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";

export function get_config_directory(env: NodeJS.ProcessEnv = process.env, platform = process.platform) {
  const home = env.HOME || homedir();
  const xdg = env.XDG_CONFIG_HOME;
  return env.HRAFN_CONFIG_DIR || (platform === "darwin" ? join(home, "Library", "Application Support", "Hrafn")
    : join(xdg && isAbsolute(xdg) ? xdg : join(home, ".config"), "hrafn"));
}

const identifier = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const limit = 64 * 1024;

export function open_private_json(directory: string, purpose: string) {
  const uid = process.geteuid?.();
  if (uid === undefined || !identifier.test(purpose) || !isAbsolute(directory) || directory === sep ||
    resolve(directory) !== directory || directory.includes("\0")) throw new Error("Invalid private configuration directory");
  const folder = join(directory, purpose);

  function check_directory(create: boolean) {
    let path: string = sep;
    for (const part of folder.slice(1).split(sep)) {
      path = join(path, part);
      let stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) {
        if (!create) return false;
        mkdirSync(path, { mode: 0o700 });
        stat = lstatSync(path);
      }
      if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) ||
          ((stat.mode & 0o022) && !(stat.mode & 0o1000)) ||
          ((path === folder || path === directory) && (stat.uid !== uid || (stat.mode & 0o7777) !== 0o700))) {
        throw new Error("Unsafe private configuration directory");
      }
    }
    return true;
  }

  function path_for(id: string) {
    if (!identifier.test(id)) throw new Error("Invalid credential identifier");
    return join(folder, id + ".json");
  }

  function check_file(stat: Stats) {
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > limit) {
      throw new Error("Unsafe private configuration file");
    }
  }

  function sync_directory() {
    const fd = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  function write(id: string, value: unknown, action: "create" | "update") {
    const target = path_for(id);
    const data = JSON.stringify(value, null, 2) + "\n";
    if (Buffer.byteLength(data) > limit) throw new Error("Private record too large");
    check_directory(action === "create");
    if (action === "update") check_file(lstatSync(target));
    const temp = join(folder, "." + randomUUID());
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      check_file(fstatSync(fd));
      writeFileSync(fd, data);
      fsyncSync(fd);
      if (action === "create") linkSync(temp, target);
      else renameSync(temp, target);
    } finally {
      closeSync(fd);
      if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
    }
    sync_directory();
  }

  return {
    list() {
      return check_directory(false) ? readdirSync(folder).filter(file => file.endsWith(".json"))
        .map(file => file.slice(0, -5)).filter(id => identifier.test(id)).sort() : [];
    },
    get(id: string): unknown {
      const path = path_for(id);
      if (!check_directory(false) || !lstatSync(path, { throwIfNoEntry: false })) return;
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        check_file(fstatSync(fd));
        return parse_json_with_unique_keys(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)));
      } finally { closeSync(fd); }
    },
    create(id: string, value: unknown) { write(id, value, "create"); },
    update(id: string, value: unknown) { write(id, value, "update"); },
    delete(id: string) {
      const target = path_for(id);
      check_directory(false);
      check_file(lstatSync(target));
      unlinkSync(target);
      sync_directory();
    },
  };
}
