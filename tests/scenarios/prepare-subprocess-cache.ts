import { realpathSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const test_worktree_root = realpathSync(resolve(import.meta.dirname, "../.."));
export const subprocess_tmp_for_tests = join(test_worktree_root, ".local", "test-subprocess-tmp");

async function prepare_subprocess_cache_for_tests() {
  if (process.env.TSX_DISABLE_CACHE) return;
  await mkdir(subprocess_tmp_for_tests, { recursive: true, mode: 0o700 });
  process.env.TMPDIR = subprocess_tmp_for_tests;
  delete process.env.NODE_V8_COVERAGE;
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  const source_dir = join(test_worktree_root, "src");
  const source_url = pathToFileURL(`${source_dir}/`).href;
  // Ask tsx for the same transforms the subprocesses use, without evaluating app modules.
  const hook = registerHooks({
    load(url, context, next_load) {
      const result = next_load(url, context);
      return url.startsWith(source_url) ? { ...result, source: "" } : result;
    },
  });
  try {
    for (const file of await readdir(source_dir, { recursive: true, withFileTypes: true })) {
      if (file.isFile() && !file.name.startsWith(".") && file.name.endsWith(".ts") && !file.name.endsWith(".d.ts")) {
        await import(pathToFileURL(join(file.parentPath, file.name)).href);
      }
    }
  } finally {
    hook.deregister();
    await unregister();
  }
}

if (import.meta.main) await prepare_subprocess_cache_for_tests();
