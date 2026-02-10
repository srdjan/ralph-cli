// Ralph CLI command - autonomous agent loop driven by a PRD.
// Delegates sandboxed agent execution to macbox as a subprocess.

import { parseArgs } from "./mini_args.ts";
import { detectRepo, ensureWorktree } from "./git.ts";
import { defaultBaseDir, worktreeDir } from "./paths.ts";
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
import { loadThread, mkEvent, persistThread } from "./ralph_thread.ts";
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

export const ralphCmd = async (argv: ReadonlyArray<string>): Promise<Exit> => {
  const a = parseArgs(argv);
  const base = asString(a.flags.base) ?? defaultBaseDir();
  const repoHint = asString(a.flags.repo);
  const jsonOut = boolFlag(a.flags.json, false);
  const resumeFlag = boolFlag(a.flags.resume, false);
  const requireApproval = boolFlag(a.flags["require-approval"], false);
  const maxFailuresFlag = asString(a.flags["max-failures"]);
  const agentTimeoutFlag = asString(a.flags["agent-timeout-ms"]);
  const gateTimeoutFlag = asString(a.flags["gate-timeout-ms"]);

  // Positional argument: prompt text or path to prd.json (optional when resuming)
  const positional = a._[0];
  if (!positional && !resumeFlag) {
    throw new Error("ralph: requires a prompt string or path to prd.json (or --resume)");
  }

  // Detect repo
  const repo = await detectRepo(repoHint);

  // Resolve worktree name
  const worktreeFlag = asString(a.flags.worktree);
  if (resumeFlag && !worktreeFlag) {
    throw new Error("ralph: --resume requires --worktree <name>");
  }
  const prefix = "ralph";
  const worktreeName = worktreeFlag ??
    await nextWorktreeName({ baseDir: base, repoRoot: repo.root, prefix });
  const wtPath = await worktreeDir(base, repo.root, worktreeName);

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
        await Deno.writeTextFile(prdPath, JSON.stringify(prd, null, 2) + "\n", { create: true });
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
          console.log(`ralph: human input requested: ${reason}`);
          if (context) console.log(`  context: ${context}`);
          console.log("  Enter your response. End with a single '.' on its own line.");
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
