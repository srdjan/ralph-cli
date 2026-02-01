import { worktreeDir } from "./paths.ts";

/** Generate the next available worktree name with auto-incrementing suffix. */
export const nextWorktreeName = async (opts: {
  baseDir: string;
  repoRoot: string;
  prefix: string;
}): Promise<string> => {
  for (let i = 1; i <= 999; i++) {
    const name = `${opts.prefix}-${i}`;
    const dir = await worktreeDir(opts.baseDir, opts.repoRoot, name);
    try {
      await Deno.stat(dir);
      continue; // exists, try next
    } catch {
      return name; // doesn't exist, use it
    }
  }
  throw new Error(`ralph: exhausted worktree name space for prefix "${opts.prefix}"`);
};
