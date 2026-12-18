import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { telegram_api_base, telegram_credential_ref } from "../../contracts/telegram-config.js";
import { telegram_bot_token } from "./protocol.js";

const credential = z.strictObject({ token: telegram_bot_token, api_base: telegram_api_base });

export function get_telegram_bot_id(token: string) {
  return token.slice(0, token.indexOf(":"));
}

export function open_telegram_secret_store(database: string) {
  const directory = `${database}.telegram-secrets`;
  const uid = process.geteuid?.();
  const file_limit = 4096;

  function open_directory(create: boolean) {
    if (create && !lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { mode: 0o700 });
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (uid === undefined || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) {
      closeSync(fd);
      throw new Error("Unsafe Telegram credential directory");
    }
    return fd;
  }

  return {
    register_credential(token: string, api_base: string) {
      const record = JSON.stringify(credential.parse({ token, api_base }));
      if (Buffer.byteLength(record) > file_limit) throw new Error("Invalid Telegram credential size");
      const ref = randomUUID();
      const dir = open_directory(true);
      const path = join(directory, ref);
      try {
        const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
          writeFileSync(fd, record);
          fsyncSync(fd);
          fsyncSync(dir);
        } catch (error) {
          unlinkSync(path);
          throw error;
        } finally { closeSync(fd); }
      } finally { closeSync(dir); }
      return ref;
    },
    get_credential(ref: string, api_base: string) {
      const dir = open_directory(false);
      try {
        const fd = openSync(join(directory, telegram_credential_ref.parse(ref)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > file_limit) {
            throw new Error("Unsafe Telegram credential file");
          }
          const record = credential.parse(JSON.parse(readFileSync(fd, "utf8")));
          if (record.api_base !== api_base) throw new Error("Telegram credential target changed");
          return record.token;
        } finally { closeSync(fd); }
      } finally { closeSync(dir); }
    },
    delete_credential(ref: string) {
      const dir = open_directory(false);
      try {
        unlinkSync(join(directory, telegram_credential_ref.parse(ref)));
        fsyncSync(dir);
      } finally { closeSync(dir); }
    },
  };
}
