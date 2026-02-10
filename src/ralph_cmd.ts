// Ralph CLI command - autonomous agent loop driven by a PRD.
// Delegates sandboxed agent execution to macbox as a subprocess.

import { parseArgs } from "./mini_args.ts";
import {
  detectRepo,
  ensureWorktree,
  removeWorktree,
  worktreeHasUncommittedChanges,
} from "./git.ts";
import { defaultBaseDir, repoIdForRoot, worktreeDir } from "./paths.ts";
import { ensureDir, ensureGitignoreInmacbox } from "./fs.ts";
import { nextWorktreeName } from "./worktree_naming.ts";
import { pathJoin } from "./os.ts";
import {
  clearPause,
  forceStopActiveProcess,
  loadPrdFromFile,
  promptToPrd,
  requestPause,
  resumeRalphLoop,
  runRalphLoop,
} from "./ralph.ts";
import type { Prd, QualityGate, RalphConfig } from "./ralph_types.ts";
import { defaultRalphConfig } from "./ralph_types.ts";
import {
  classifyResumableThread,
  loadThread,
  mkEvent,
  persistThread,
  type RalphThread,
} from "./ralph_thread.ts";
import type { Exit } from "./main.ts";

const asString = (v: string | boolean | undefined): string | undefined =>
  v === undefined ? undefined : typeof v === "string" ? v : undefined;

const boolFlag = (v: string | boolean | undefined, dflt: boolean): boolean => {
  if (v === undefined) return dflt;
  if (typeof v === "boolean") return v;
  return v === "true" || v === "1" || v === "yes";
};

const pathExists = async (p: string): Promise<boolean> => {
  try {
    await Deno.stat(p);
    return true;
  } catch {
    return false;
  }
};

const DEFAULT_COMPLETED_PRUNE_DAYS = 14;
const DEFAULT_ABANDONED_PRUNE_DAYS = 30;
const DEFAULT_MAX_PRUNED_PER_RUN = 5;

type PositionalInputResolution =
  | { readonly kind: "prompt"; readonly prompt: string }
  | { readonly kind: "prd_file"; readonly sourcePath: string };

export const resolvePositionalInput = async (
  positional: string,
  wtPath: string,
  cwd: string,
): Promise<PositionalInputResolution> => {
  if (!positional.endsWith(".json")) {
    return { kind: "prompt", prompt: positional };
  }
  const wtCandidate = pathJoin(wtPath, positional);
  const absCandidate = positional.startsWith("/") ? positional : pathJoin(cwd, positional);

  if (await pathExists(wtCandidate)) {
    return { kind: "prd_file", sourcePath: wtCandidate };
  }
  if (await pathExists(absCandidate)) {
    return { kind: "prd_file", sourcePath: absCandidate };
  }
  throw new Error(`ralph: PRD file not found: ${positional}`);
};

export const readHumanInputResponse = async (
  input: ReadableStream<Uint8Array> = Deno.stdin.readable,
): Promise<string> => {
  const decoder = new TextDecoder();
  const reader = input.getReader();
  const lines: string[] = [];
  let pending = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });

      while (true) {
        const nl = pending.indexOf("\n");
        if (nl < 0) break;
        const raw = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        const line = raw.replace(/\r$/, "");
        if (line.trim() === ".") return lines.join("\n").trim();
        lines.push(line);
      }
    }
    pending += decoder.decode();
  } finally {
    reader.releaseLock();
  }

  const tail = pending.replace(/\r/g, "");
  if (tail.length > 0) lines.push(tail);
  return lines.join("\n").trim();
};

/** Parse --gate "name:cmd" flags into QualityGate array. */
const parseGateFlags = (raw: string | boolean | undefined): QualityGate[] => {
  if (!raw || typeof raw !== "string") return [];
  return raw.split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const colon = entry.indexOf(":");
    if (colon < 0) throw new Error(`ralph: --gate must be "name:cmd", got: ${entry}`);
    return { name: entry.slice(0, colon).trim(), cmd: entry.slice(colon + 1).trim() };
  });
};

export type ResumableRun = {
  readonly worktreeName: string;
  readonly worktreePath: string;
  readonly reason: "paused" | "human_input";
  readonly updatedAt: string;
  readonly humanInputReason?: string;
  readonly humanInputContext?: string;
};

export type PruneCategory = "completed" | "abandoned";

export type PruneClassification = {
  readonly category: PruneCategory;
  readonly reason: string;
  readonly updatedAt: string;
};

export const listResumableRuns = async (
  baseDir: string,
  repoRoot: string,
): Promise<ReadonlyArray<ResumableRun>> => {
  const repoId = await repoIdForRoot(repoRoot);
  const repoWorktreesDir = pathJoin(baseDir, "worktrees", repoId);
  try {
    const st = await Deno.stat(repoWorktreesDir);
    if (!st.isDirectory) return [];
  } catch {
    return [];
  }

  const runs: ResumableRun[] = [];
  for await (const entry of Deno.readDir(repoWorktreesDir)) {
    if (!entry.isDirectory) continue;
    const worktreeName = entry.name;
    const worktreePath = pathJoin(repoWorktreesDir, worktreeName);
    const thread = await loadThread(pathJoin(worktreePath, ".macbox", "ralph"));
    if (!thread) continue;
    const resumable = classifyResumableThread(thread);
    if (!resumable) continue;
    runs.push({
      worktreeName,
      worktreePath,
      reason: resumable.reason,
      updatedAt: resumable.updatedAt,
      humanInputReason: resumable.humanInputReason,
      humanInputContext: resumable.humanInputContext,
    });
  }

  runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return runs;
};

export const formatResumableRuns = (runs: ReadonlyArray<ResumableRun>): string => {
  if (runs.length === 0) return "ralph: no resumable runs found";
  const lines: string[] = ["ralph: resumable runs"];
  for (const run of runs) {
    lines.push(`  - ${run.worktreeName} (${run.reason}) updated ${run.updatedAt}`);
    if (run.reason === "human_input" && run.humanInputReason) {
      lines.push(`    input: ${run.humanInputReason}`);
    }
    if (run.reason === "human_input" && run.humanInputContext) {
      lines.push(`    context: ${run.humanInputContext}`);
    }
  }
  return lines.join("\n");
};

const parseIsoMs = (iso: string): number | null => {
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : null;
};

const olderThan = (iso: string, maxAgeMs: number, nowMs: number): boolean => {
  const ts = parseIsoMs(iso);
  return ts !== null && (nowMs - ts) >= maxAgeMs;
};

const worktreeUpdatedAtFromStat = (st: Deno.FileInfo): string | null => {
  const m = st.mtime?.getTime();
  if (m === undefined) return null;
  return new Date(m).toISOString();
};

const isTerminalCompletionReason = (reason: string | undefined): boolean =>
  reason === "all_passed" || reason === "max_iterations" || reason === "completion_signal";

export const classifyStaleWorktree = (
  args: {
    readonly thread: RalphThread | null;
    readonly worktreeUpdatedAt?: string;
    readonly nowMs: number;
    readonly completedMaxAgeMs: number;
    readonly abandonedMaxAgeMs: number;
  },
): PruneClassification | null => {
  if (args.thread) {
    const last = args.thread.events.at(-1);
    if (!last || last.type !== "thread_completed") return null;
    const reason = typeof last.data.reason === "string" ? last.data.reason : undefined;
    if (!isTerminalCompletionReason(reason)) return null;
    if (!olderThan(last.timestamp, args.completedMaxAgeMs, args.nowMs)) return null;
    return { category: "completed", reason: reason!, updatedAt: last.timestamp };
  }

  if (
    args.worktreeUpdatedAt &&
    olderThan(args.worktreeUpdatedAt, args.abandonedMaxAgeMs, args.nowMs)
  ) {
    return { category: "abandoned", reason: "missing_thread", updatedAt: args.worktreeUpdatedAt };
  }

  return null;
};

export type PruneResult = {
  readonly scanned: number;
  readonly pruned: number;
  readonly skippedDirty: number;
  readonly removed: ReadonlyArray<{
    readonly worktreeName: string;
    readonly category: PruneCategory;
    readonly reason: string;
  }>;
};

export const pruneStaleWorktrees = async (
  baseDir: string,
  repoRoot: string,
  opts?: {
    readonly nowMs?: number;
    readonly completedPruneDays?: number;
    readonly abandonedPruneDays?: number;
    readonly maxPrunedPerRun?: number;
  },
): Promise<PruneResult> => {
  const repoId = await repoIdForRoot(repoRoot);
  const repoWorktreesDir = pathJoin(baseDir, "worktrees", repoId);
  try {
    const st = await Deno.stat(repoWorktreesDir);
    if (!st.isDirectory) return { scanned: 0, pruned: 0, skippedDirty: 0, removed: [] };
  } catch {
    return { scanned: 0, pruned: 0, skippedDirty: 0, removed: [] };
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const completedPruneDays = opts?.completedPruneDays ?? DEFAULT_COMPLETED_PRUNE_DAYS;
  const abandonedPruneDays = opts?.abandonedPruneDays ?? DEFAULT_ABANDONED_PRUNE_DAYS;
  const maxPrunedPerRun = opts?.maxPrunedPerRun ?? DEFAULT_MAX_PRUNED_PER_RUN;
  const completedMaxAgeMs = completedPruneDays * 24 * 60 * 60 * 1000;
  const abandonedMaxAgeMs = abandonedPruneDays * 24 * 60 * 60 * 1000;

  let scanned = 0;
  let skippedDirty = 0;
  const removed: Array<{ worktreeName: string; category: PruneCategory; reason: string }> = [];
  for await (const entry of Deno.readDir(repoWorktreesDir)) {
    if (!entry.isDirectory) continue;
    scanned++;
    if (removed.length >= maxPrunedPerRun) continue;

    const worktreeName = entry.name;
    const worktreePath = pathJoin(repoWorktreesDir, worktreeName);
    const thread = await loadThread(pathJoin(worktreePath, ".macbox", "ralph"));
    let worktreeUpdatedAt: string | undefined;
    try {
      const st = await Deno.stat(worktreePath);
      worktreeUpdatedAt = worktreeUpdatedAtFromStat(st) ?? undefined;
    } catch {
      worktreeUpdatedAt = undefined;
    }
    const classification = classifyStaleWorktree({
      thread,
      worktreeUpdatedAt,
      nowMs,
      completedMaxAgeMs,
      abandonedMaxAgeMs,
    });
    if (!classification) continue;

    if (await worktreeHasUncommittedChanges(worktreePath)) {
      skippedDirty++;
      continue;
    }

    try {
      await removeWorktree(repoRoot, worktreePath, true);
      removed.push({
        worktreeName,
        category: classification.category,
        reason: classification.reason,
      });
    } catch {
      // Ignore prune failures; keep worktree intact.
    }
  }

  return {
    scanned,
    pruned: removed.length,
    skippedDirty,
    removed,
  };
};

export type DryRunSummary = {
  readonly mode: "dry-run";
  readonly action: "resume" | "start";
  readonly worktreeName: string;
  readonly worktreePath: string;
  readonly stories: number;
  readonly maxIterations: number;
  readonly gates: ReadonlyArray<string>;
  readonly agentTimeoutMs?: number;
  readonly gateTimeoutMs?: number;
  readonly prdCopyPath?: string;
};

export const buildDryRunSummary = (
  args: {
    readonly resume: boolean;
    readonly worktreeName: string;
    readonly worktreePath: string;
    readonly stories: number;
    readonly maxIterations: number;
    readonly gateNames: ReadonlyArray<string>;
    readonly agentTimeoutMs?: number;
    readonly gateTimeoutMs?: number;
    readonly prdCopyPath?: string;
  },
): DryRunSummary => ({
  mode: "dry-run",
  action: args.resume ? "resume" : "start",
  worktreeName: args.worktreeName,
  worktreePath: args.worktreePath,
  stories: args.stories,
  maxIterations: args.maxIterations,
  gates: [...args.gateNames],
  agentTimeoutMs: args.agentTimeoutMs,
  gateTimeoutMs: args.gateTimeoutMs,
  prdCopyPath: args.prdCopyPath,
});

export type ResumeTarget = {
  readonly worktreeName: string;
  readonly autoSelected: boolean;
  readonly resumableCount: number;
  readonly reason?: "paused" | "human_input";
};

const isInteractiveTty = (): boolean => {
  try {
    return Deno.stdin.isTerminal() && Deno.stdout.isTerminal();
  } catch {
    return false;
  }
};

export const parseResumeSelectionIndex = (
  raw: string | null | undefined,
  runCount: number,
): number | null => {
  const text = (raw ?? "").trim();
  if (text.length === 0) return 0;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > runCount) return null;
  return n - 1;
};

export const selectResumeTarget = (
  worktreeFlag: string | undefined,
  runs: ReadonlyArray<ResumableRun>,
  selectedIndex?: number,
): ResumeTarget => {
  if (worktreeFlag) {
    return {
      worktreeName: worktreeFlag,
      autoSelected: false,
      resumableCount: runs.length,
    };
  }
  if (runs.length === 0) {
    throw new Error("ralph: no resumable runs found. Use --list-resumable to inspect.");
  }
  if (selectedIndex !== undefined) {
    if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= runs.length) {
      throw new Error(`ralph: invalid resume selection index: ${selectedIndex}`);
    }
    const run = runs[selectedIndex];
    return {
      worktreeName: run.worktreeName,
      autoSelected: false,
      resumableCount: runs.length,
      reason: run.reason,
    };
  }
  return {
    worktreeName: runs[0].worktreeName,
    autoSelected: true,
    resumableCount: runs.length,
    reason: runs[0].reason,
  };
};

export const ralphCmd = async (argv: ReadonlyArray<string>): Promise<Exit> => {
  const a = parseArgs(argv);
  const base = asString(a.flags.base) ?? defaultBaseDir();
  const repoHint = asString(a.flags.repo);
  const jsonOut = boolFlag(a.flags.json, false);
  const dryRunFlag = boolFlag(a.flags["dry-run"], false);
  const listResumableFlag = boolFlag(a.flags["list-resumable"], false);
  const noPruneFlag = boolFlag(a.flags["no-prune"], false);
  const resumeFlag = boolFlag(a.flags.resume, false);
  const requireApproval = boolFlag(a.flags["require-approval"], false);
  const maxFailuresFlag = asString(a.flags["max-failures"]);
  const agentTimeoutFlag = asString(a.flags["agent-timeout-ms"]);
  const gateTimeoutFlag = asString(a.flags["gate-timeout-ms"]);

  if (dryRunFlag && listResumableFlag) {
    throw new Error("ralph: --dry-run cannot be combined with --list-resumable");
  }

  const repo = await detectRepo(repoHint);

  if (!resumeFlag && !dryRunFlag && !listResumableFlag && !noPruneFlag) {
    const pruneResult = await pruneStaleWorktrees(base, repo.root);
    if (pruneResult.pruned > 0 && !jsonOut) {
      const summary = pruneResult.removed.map((x) =>
        `${x.worktreeName} (${x.category}:${x.reason})`
      ).join(", ");
      console.error(`ralph: pruned ${pruneResult.pruned} stale worktree(s): ${summary}`);
    }
    if (pruneResult.skippedDirty > 0 && !jsonOut) {
      console.error(
        `ralph: skipped ${pruneResult.skippedDirty} stale worktree(s) with uncommitted changes`,
      );
    }
  }

  if (listResumableFlag) {
    const runs = await listResumableRuns(base, repo.root);
    if (jsonOut) {
      console.log(JSON.stringify(runs, null, 2));
    } else {
      console.log(formatResumableRuns(runs));
    }
    return { code: 0 };
  }

  // Positional argument: prompt text or path to prd.json (optional when resuming)
  const positional = a._[0];
  if (!positional && !resumeFlag) {
    throw new Error("ralph: requires a prompt string or path to prd.json (or --resume)");
  }

  // Resolve worktree name
  const worktreeFlag = asString(a.flags.worktree);
  const prefix = "ralph";
  let worktreeName: string;
  if (resumeFlag) {
    const runs = await listResumableRuns(base, repo.root);
    let selectedIndex: number | undefined;
    if (!worktreeFlag && !jsonOut && runs.length > 1 && isInteractiveTty()) {
      console.error("ralph: multiple resumable runs found:");
      runs.forEach((run, i) => {
        console.error(`  ${i + 1}. ${run.worktreeName} (${run.reason}) updated ${run.updatedAt}`);
      });
      const rawChoice = prompt(`ralph: choose run [1-${runs.length}] (default 1):`);
      const parsed = parseResumeSelectionIndex(rawChoice, runs.length);
      if (parsed === null) {
        throw new Error(`ralph: invalid selection "${(rawChoice ?? "").trim()}"`);
      }
      selectedIndex = parsed;
    }

    const target = selectResumeTarget(worktreeFlag, runs, selectedIndex);
    worktreeName = target.worktreeName;
    if (!jsonOut && worktreeFlag === undefined) {
      if (target.autoSelected) {
        console.error(
          `ralph: auto-selected resumable worktree '${target.worktreeName}' (${target.reason})`,
        );
        if (target.resumableCount > 1) {
          console.error(
            `ralph: found ${target.resumableCount} resumable runs; use --worktree <name> to choose another`,
          );
        }
      } else {
        console.error(`ralph: selected resumable worktree '${target.worktreeName}'`);
      }
    }
  } else {
    worktreeName = worktreeFlag ??
      await nextWorktreeName({ baseDir: base, repoRoot: repo.root, prefix });
  }
  const wtPath = await worktreeDir(base, repo.root, worktreeName);

  // Build macbox CLI args passed to each subprocess invocation.
  // Ralph calls `macbox --prompt "..." <macboxArgs>` for each agent iteration.
  const macboxArgs: string[] = [];
  const presetName = asString(a.flags.preset);
  if (presetName) macboxArgs.push("--preset", presetName);
  const profileFlag = asString(a.flags.profile);
  if (profileFlag) macboxArgs.push("--profile", profileFlag);
  if (boolFlag(a.flags["block-network"], false) || boolFlag(a.flags["no-network"], false)) {
    macboxArgs.push("--block-network");
  }
  if (boolFlag(a.flags["block-exec"], false)) {
    macboxArgs.push("--block-exec");
  }
  const cmdOverride = asString(a.flags.cmd);
  if (cmdOverride) macboxArgs.push("--cmd", cmdOverride);
  macboxArgs.push("--worktree", worktreeName);
  macboxArgs.push("--repo", repo.root);
  if (base !== defaultBaseDir()) macboxArgs.push("--base", base);

  // Load or generate PRD
  let prd: Prd;
  let prdPath: string | undefined;
  let writePrdToWorktree = false;
  if (resumeFlag && !positional) {
    const wtPrdPath = pathJoin(wtPath, "prd.json");
    if (await pathExists(wtPrdPath)) {
      prd = await loadPrdFromFile(wtPrdPath);
      prdPath = wtPrdPath;
    } else {
      throw new Error("ralph: --resume without prompt requires prd.json in worktree");
    }
  } else if (positional) {
    const resolved = await resolvePositionalInput(positional, wtPath, Deno.cwd());
    if (resolved.kind === "prd_file") {
      const sourcePath = resolved.sourcePath;
      prd = await loadPrdFromFile(sourcePath);
      const wtPrefix = wtPath.endsWith("/") ? wtPath : `${wtPath}/`;
      if (sourcePath === wtPath || sourcePath.startsWith(wtPrefix)) {
        prdPath = sourcePath;
      } else {
        prdPath = pathJoin(wtPath, "prd.json");
        writePrdToWorktree = true;
      }
    } else {
      prd = promptToPrd(resolved.prompt);
    }
  } else {
    throw new Error("ralph: requires a prompt string or path to prd.json (or --resume)");
  }

  // Build Ralph config from CLI flags
  const maxIterationsFlag = asString(a.flags["max-iterations"]);
  const maxIterations = maxIterationsFlag
    ? parseInt(maxIterationsFlag, 10)
    : defaultRalphConfig.maxIterations;
  const commitOnPass = a.flags["no-commit"] !== undefined ? false : defaultRalphConfig.commitOnPass;
  const cliGates = parseGateFlags(a.flags.gate as string | boolean | undefined);
  const maxConsecutiveFailures = maxFailuresFlag
    ? parseInt(maxFailuresFlag, 10)
    : defaultRalphConfig.maxConsecutiveFailures;
  const agentTimeoutMs = agentTimeoutFlag ? parseInt(agentTimeoutFlag, 10) : undefined;
  const gateTimeoutMs = gateTimeoutFlag ? parseInt(gateTimeoutFlag, 10) : undefined;

  const ralphConfig: RalphConfig = {
    maxIterations: maxIterations > 0 ? maxIterations : defaultRalphConfig.maxIterations,
    qualityGates: cliGates,
    delayBetweenIterationsMs: defaultRalphConfig.delayBetweenIterationsMs,
    commitOnPass,
    promptTemplate: defaultRalphConfig.promptTemplate,
    requireApprovalBeforeCommit: requireApproval || defaultRalphConfig.requireApprovalBeforeCommit,
    maxConsecutiveFailures: maxConsecutiveFailures && maxConsecutiveFailures > 0
      ? maxConsecutiveFailures
      : undefined,
    agentTimeoutMs: agentTimeoutMs && agentTimeoutMs > 0 ? agentTimeoutMs : undefined,
    gateTimeoutMs: gateTimeoutMs && gateTimeoutMs > 0 ? gateTimeoutMs : undefined,
  };

  if (dryRunFlag) {
    const dryRunSummary = buildDryRunSummary({
      resume: resumeFlag,
      worktreeName,
      worktreePath: wtPath,
      stories: prd.userStories.length,
      maxIterations: ralphConfig.maxIterations,
      gateNames: ralphConfig.qualityGates.map((g) => g.name),
      agentTimeoutMs: ralphConfig.agentTimeoutMs,
      gateTimeoutMs: ralphConfig.gateTimeoutMs,
      prdCopyPath: writePrdToWorktree ? prdPath : undefined,
    });
    if (jsonOut) {
      console.log(JSON.stringify(dryRunSummary, null, 2));
    } else {
      console.log("ralph");
      console.log(`  worktree:       ${dryRunSummary.worktreeName}`);
      console.log(`  max-iterations: ${dryRunSummary.maxIterations}`);
      console.log(`  stories:        ${dryRunSummary.stories}`);
      if (dryRunSummary.gates.length > 0) {
        console.log(`  gates:          ${dryRunSummary.gates.join(", ")}`);
      }
      if (dryRunSummary.agentTimeoutMs) {
        console.log(`  agent-timeout:  ${dryRunSummary.agentTimeoutMs}ms`);
      }
      if (dryRunSummary.gateTimeoutMs) {
        console.log(`  gate-timeout:   ${dryRunSummary.gateTimeoutMs}ms`);
      }
      console.log("  mode:           dry-run");
      console.log(
        `  action:         ${
          dryRunSummary.action === "resume"
            ? "would resume existing run"
            : "would create worktree and start run"
        }`,
      );
      if (dryRunSummary.prdCopyPath) {
        console.log(`  prd-copy:       would copy PRD to ${dryRunSummary.prdCopyPath}`);
      }
    }
    return { code: 0 };
  }

  if (!jsonOut) {
    // Print summary
    console.log("ralph");
    console.log(`  worktree:       ${worktreeName}`);
    console.log(`  max-iterations: ${ralphConfig.maxIterations}`);
    console.log(`  stories:        ${prd.userStories.length}`);
    if (ralphConfig.qualityGates.length > 0) {
      console.log(`  gates:          ${ralphConfig.qualityGates.map((g) => g.name).join(", ")}`);
    }
    if (ralphConfig.agentTimeoutMs) {
      console.log(`  agent-timeout:  ${ralphConfig.agentTimeoutMs}ms`);
    }
    if (ralphConfig.gateTimeoutMs) {
      console.log(`  gate-timeout:   ${ralphConfig.gateTimeoutMs}ms`);
    }
  }

  // Create worktree (ralph owns the worktree, delegates agent execution to macbox)
  if (!resumeFlag) {
    const startPoint = asString(a.flags.branch) ?? "HEAD";
    const wtBranch = `macbox/${worktreeName}`;
    await ensureWorktree(repo.root, wtPath, wtBranch, startPoint);
  }

  // Ensure .macbox dirs for ralph state
  const mp = `${wtPath}/.macbox`;
  await ensureDir(`${mp}/home`);
  await ensureDir(`${mp}/cache`);
  await ensureDir(`${mp}/tmp`);
  await ensureDir(`${mp}/logs`);
  await ensureGitignoreInmacbox(wtPath);
  if (writePrdToWorktree && prdPath) {
    await Deno.writeTextFile(prdPath, JSON.stringify(prd, null, 2) + "\n", { create: true });
  }

  // Install SIGINT handler for graceful pause
  clearPause();
  let sigintCount = 0;
  const sigintHandler = () => {
    sigintCount++;
    if (sigintCount === 1) {
      console.error("\nralph: pause requested (will stop after current operation)");
      requestPause();
      return;
    }
    const stopped = forceStopActiveProcess();
    if (stopped) {
      console.error("\nralph: force-stopping current subprocess");
    } else {
      console.error("\nralph: pause still pending (no active subprocess to stop)");
    }
    requestPause();
  };
  Deno.addSignalListener("SIGINT", sigintHandler);

  // Run the Ralph loop
  const ralphRunArgs = {
    prd,
    prdPath,
    config: ralphConfig,
    worktreePath: wtPath,
    repoRoot: repo.root,
    macboxArgs,
  };

  let state;
  try {
    if (resumeFlag) {
      const ralphDir = pathJoin(wtPath, ".macbox", "ralph");
      const existingThread = await loadThread(ralphDir);
      if (existingThread) {
        const lastEv = existingThread.events.at(-1);
        const prevEv = existingThread.events.at(-2);
        if (lastEv?.type === "thread_completed" && prevEv?.type === "human_input_requested") {
          const reason = (prevEv.data.reason as string) ?? "Input requested";
          const context = (prevEv.data.context as string) ?? "";
          console.error(`ralph: human input requested: ${reason}`);
          if (context) console.error(`  context: ${context}`);
          console.error("  Enter your response. End with a single '.' on its own line.");
          const response = await readHumanInputResponse();
          const eventsWithoutCompleted = existingThread.events.slice(0, -1);
          const lastPhase = eventsWithoutCompleted.findLast((e) => e.type === "phase_completed");
          const humanInputData: Record<string, unknown> = { response };
          if (typeof lastPhase?.data.phase === "string") {
            humanInputData.resumeFromPhase = lastPhase.data.phase;
          }
          const thread = {
            schema: "macbox.ralph.thread.v1" as const,
            events: [...eventsWithoutCompleted, mkEvent("human_input_received", humanInputData)],
          };
          await persistThread(ralphDir, thread);
        }
      }
      state = await resumeRalphLoop(ralphRunArgs);
    } else {
      state = await runRalphLoop(ralphRunArgs);
    }
  } finally {
    Deno.removeSignalListener("SIGINT", sigintHandler);
  }

  if (jsonOut) {
    console.log(JSON.stringify(state, null, 2));
  }

  return { code: state.allStoriesPassed ? 0 : 1 };
};
