import { exec, mustExec } from "./exec.ts";

export type RepoInfo = {
  readonly root: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
};

export const detectRepo = async (hint?: string): Promise<RepoInfo> => {
  const cwd = hint ?? Deno.cwd();
  const root = await mustExec(
    ["git", "rev-parse", "--show-toplevel"],
    { cwd, label: "ralph: git repo detection" },
  );
  const gitDir = await mustExec(
    ["git", "rev-parse", "--git-dir"],
    { cwd, label: "ralph: git-dir" },
  );
  const gitCommonDir = await mustExec(
    ["git", "rev-parse", "--git-common-dir"],
    { cwd, label: "ralph: git-common-dir" },
  );
  // Resolve relative paths to absolute
  const resolve = (p: string) =>
    p.startsWith("/") ? p : `${root}/${p}`.replaceAll("//", "/");
  return {
    root: root.trim(),
    gitDir: resolve(gitDir.trim()),
    gitCommonDir: resolve(gitCommonDir.trim()),
  };
};

export const ensureWorktree = async (
  repoRoot: string,
  worktreePath: string,
  branch: string,
  startPoint: string,
): Promise<void> => {
  try {
    await Deno.stat(worktreePath);
    return; // already exists
  } catch {
    // does not exist, create it
  }

  // Create branch if it doesn't exist
  const branchCheck = await exec(
    ["git", "rev-parse", "--verify", branch],
    { cwd: repoRoot, quiet: true },
  );
  if (branchCheck.code !== 0) {
    await mustExec(
      ["git", "worktree", "add", "-b", branch, worktreePath, startPoint],
      { cwd: repoRoot, label: "ralph: create worktree" },
    );
  } else {
    await mustExec(
      ["git", "worktree", "add", worktreePath, branch],
      { cwd: repoRoot, label: "ralph: attach worktree" },
    );
  }
};
