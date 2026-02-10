// Ralph autonomous loop engine.
// Decoupled from CLI so both `macbox ralph` and `steps:ralph.run` can call it.
//
// The loop is structured as a stateless reducer dispatch:
//   while (true) { intent = determineNextStep(thread); execute(intent); persist(thread); }

import type {
  GateResult,
  MultiAgentConfig,
  MultiAgentPhase,
  Prd,
  QualityGate,
  RalphConfig,
  RalphState,
  Story,
} from "./ralph_types.ts";
import { defaultRalphConfig, PHASE_ORDER } from "./ralph_types.ts";
import { exec } from "./exec.ts";
import type { AgentKind } from "./ralph_types.ts";
import { ensureDir } from "./fs.ts";
import { pathJoin } from "./os.ts";
import type { RalphThread } from "./ralph_thread.ts";
import {
  appendEvent,
  consecutiveFailures,
  createThread,
  loadThread,
  mkEvent,
  persistThread,
  serializeForPrompt,
  threadToPrd,
  threadToState,
} from "./ralph_thread.ts";
import { determineNextStep, type PhasePromptFn } from "./ralph_reducer.ts";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const isoNow = () => new Date().toISOString();

const formatElapsedMs = (startedAtMs: number): string =>
  `${Math.max(0, Date.now() - startedAtMs)}ms`;

const phaseProgressLabel = (phase: MultiAgentPhase): string => {
  const idx = PHASE_ORDER.indexOf(phase);
  return idx >= 0 ? `${idx + 1}/${PHASE_ORDER.length}` : `?/${PHASE_ORDER.length}`;
};

const isObj = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x);

/** Select the highest-priority incomplete story, or null if all pass. */
export const selectNextStory = (prd: Prd): Story | null => {
  const incomplete = prd.userStories.filter((s) => !s.passes);
  if (incomplete.length === 0) return null;
  return incomplete.reduce((best, s) => (s.priority < best.priority ? s : best));
};

/** Check whether agent output contains the completion signal. */
export const detectCompletionSignal = (output: string): boolean =>
  output.includes("<promise>COMPLETE</promise>");

/** Generate a single-story PRD from a free-form prompt string. */
export const promptToPrd = (prompt: string): Prd => ({
  project: "ad-hoc",
  description: prompt,
  userStories: [{
    id: "US-001",
    title: prompt.length > 80 ? prompt.slice(0, 77) + "..." : prompt,
    description: prompt,
    acceptanceCriteria: ["Implementation matches the prompt requirements"],
    priority: 1,
    passes: false,
  }],
});

/** Validate a raw object as a Prd. */
export const validatePrd = (raw: unknown): Prd => {
  if (!isObj(raw)) throw new Error("prd must be an object");
  const project = typeof raw.project === "string" ? raw.project : "unknown";
  const description = typeof raw.description === "string" ? raw.description : "";
  const stories = Array.isArray(raw.userStories) ? raw.userStories : [];
  if (stories.length === 0) throw new Error("prd.userStories must be a non-empty array");

  const seenIds = new Set<string>();
  const userStories: Story[] = stories.map((s: unknown, i: number) => {
    if (!isObj(s)) throw new Error(`prd.userStories[${i}] must be an object`);
    const id = typeof s.id === "string" && s.id.trim().length > 0
      ? s.id.trim()
      : `US-${String(i + 1).padStart(3, "0")}`;
    const title = typeof s.title === "string" ? s.title.trim() : "";
    const desc = typeof s.description === "string" ? s.description : title;
    const ac = Array.isArray(s.acceptanceCriteria)
      ? (s.acceptanceCriteria as unknown[])
        .filter((x) => typeof x === "string")
        .map((x) => (x as string).trim())
        .filter((x) => x.length > 0) as string[]
      : [];
    let priority = i + 1;
    if (s.priority !== undefined) {
      if (typeof s.priority !== "number" || !Number.isFinite(s.priority) || s.priority <= 0) {
        throw new Error(`prd.userStories[${i}] has invalid priority (must be a positive number)`);
      }
      priority = s.priority;
    }
    const passes = typeof s.passes === "boolean" ? s.passes : false;
    const notes = typeof s.notes === "string" ? s.notes : undefined;
    if (!title) throw new Error(`prd.userStories[${i}] missing title`);
    if (seenIds.has(id)) throw new Error(`prd.userStories[${i}] duplicate id: ${id}`);
    seenIds.add(id);
    return { id, title, description: desc, acceptanceCriteria: ac, priority, passes, notes };
  });

  return { project, description, userStories };
};

/** Parse and merge user config with defaults. */
export const parseRalphConfig = (raw: unknown): RalphConfig => {
  if (!raw || !isObj(raw)) return { ...defaultRalphConfig };
  const maxIterations = typeof raw.maxIterations === "number" && raw.maxIterations > 0
    ? raw.maxIterations
    : defaultRalphConfig.maxIterations;
  const delay = typeof raw.delayBetweenIterationsMs === "number"
    ? raw.delayBetweenIterationsMs
    : defaultRalphConfig.delayBetweenIterationsMs;
  const commitOnPass = typeof raw.commitOnPass === "boolean"
    ? raw.commitOnPass
    : defaultRalphConfig.commitOnPass;
  const promptTemplate = typeof raw.promptTemplate === "string" ? raw.promptTemplate : undefined;
  const requireApprovalBeforeCommit = typeof raw.requireApprovalBeforeCommit === "boolean"
    ? raw.requireApprovalBeforeCommit
    : undefined;
  const maxConsecutiveFailures =
    typeof raw.maxConsecutiveFailures === "number" && raw.maxConsecutiveFailures > 0
      ? raw.maxConsecutiveFailures
      : undefined;
  const agentTimeoutMs = typeof raw.agentTimeoutMs === "number" && raw.agentTimeoutMs > 0
    ? raw.agentTimeoutMs
    : undefined;
  const gateTimeoutMs = typeof raw.gateTimeoutMs === "number" && raw.gateTimeoutMs > 0
    ? raw.gateTimeoutMs
    : undefined;

  const qualityGates: QualityGate[] = [];
  if (Array.isArray(raw.qualityGates)) {
    for (const g of raw.qualityGates) {
      if (isObj(g) && typeof g.name === "string" && typeof g.cmd === "string") {
        qualityGates.push({
          name: g.name,
          cmd: g.cmd,
          continueOnFail: typeof g.continueOnFail === "boolean" ? g.continueOnFail : undefined,
        });
      }
    }
  }

  // Parse multi-agent config if present
  const rawMulti = isObj(raw.multiAgent) ? raw.multiAgent : undefined;
  const multiAgent: MultiAgentConfig | undefined = rawMulti && rawMulti.enabled
    ? {
      enabled: true,
      agentA: (typeof rawMulti.agentA === "string" && isAgentKind(rawMulti.agentA))
        ? rawMulti.agentA
        : "claude",
      agentB: (typeof rawMulti.agentB === "string" && isAgentKind(rawMulti.agentB))
        ? rawMulti.agentB
        : "codex",
      cmdA: typeof rawMulti.cmdA === "string" ? rawMulti.cmdA : undefined,
      cmdB: typeof rawMulti.cmdB === "string" ? rawMulti.cmdB : undefined,
    }
    : undefined;

  return {
    maxIterations,
    qualityGates,
    delayBetweenIterationsMs: delay,
    commitOnPass,
    promptTemplate,
    requireApprovalBeforeCommit,
    maxConsecutiveFailures,
    agentTimeoutMs,
    gateTimeoutMs,
    multiAgent,
  };
};

const isAgentKind = (v: string): v is AgentKind =>
  v === "claude" || v === "codex" || v === "custom";

/** Build the per-iteration prompt sent to the agent (legacy signature for backward compat). */
export const buildPrompt = (
  prd: Prd,
  story: Story,
  progress: string,
  iteration: number,
  config: RalphConfig,
): string => {
  const totalStories = prd.userStories.length;
  const passedCount = prd.userStories.filter((s) => s.passes).length;
  const remaining = prd.userStories
    .filter((s) => !s.passes)
    .sort((a, b) => a.priority - b.priority)
    .map((s) => `  - [${s.id}] (priority ${s.priority}) ${s.title}`)
    .join("\n");

  const acList = story.acceptanceCriteria
    .map((c, i) => `  ${i + 1}. ${c}`)
    .join("\n");

  const gateList = config.qualityGates.length > 0
    ? config.qualityGates.map((g) => `  - ${g.name}: ${g.cmd}`).join("\n")
    : "  (none configured)";

  const notesSection = story.notes ? `\nNotes: ${story.notes}\n` : "";

  const progressSection = progress.trim().length > 0 ? progress.trim() : "No previous iterations.";

  return `You are an autonomous coding agent working on: ${prd.project}
Project description: ${prd.description}

== Current Story ==
ID: ${story.id}
Title: ${story.title}
Description: ${story.description}
Acceptance Criteria:
${acList}
${notesSection}
== PRD Overview ==
Stories completed: ${passedCount}/${totalStories}
Remaining stories (by priority):
${remaining}

== Progress from Previous Iterations ==
${progressSection}

== Instructions ==
1. Implement ONLY the current story (${story.id}).
2. Make minimal, focused changes. Follow existing code patterns.
3. After implementation, the following quality gates will run automatically:
${gateList}
4. Do NOT commit. The system handles commits after quality gates pass.
5. If you discover reusable patterns or gotchas, note them clearly in your output.
6. If ALL project stories are complete, output exactly: <promise>COMPLETE</promise>

This is iteration ${iteration} of ${config.maxIterations}.`;
};

// ---------------------------------------------------------------------------
// Structured prompt construction (Thread-based)
// ---------------------------------------------------------------------------

/** Build the per-iteration prompt from Thread state using XML sections. */
export const buildPromptFromThread = (
  thread: RalphThread,
  story: Story,
  iteration: number,
  config: RalphConfig,
): string => {
  const prd = threadToPrd(thread);
  const totalStories = prd.userStories.length;
  const passedCount = prd.userStories.filter((s) => s.passes).length;
  const remaining = prd.userStories
    .filter((s) => !s.passes)
    .sort((a, b) => a.priority - b.priority)
    .map((s) => `  [${s.id}] (priority ${s.priority}) ${s.title}`)
    .join("\n  ");

  const acList = story.acceptanceCriteria
    .map((c, i) => `  ${i + 1}. ${c}`)
    .join("\n");

  const gateList = config.qualityGates.length > 0
    ? config.qualityGates.map((g) => `  - ${g.name}: ${g.cmd}`).join("\n")
    : "  (none configured)";

  const notesSection = story.notes ? `\nNotes: ${story.notes}` : "";

  const executionHistory = serializeForPrompt(thread);

  return `You are an autonomous coding agent working on: ${prd.project}
Project description: ${prd.description}

<current-story>
ID: ${story.id}
Title: ${story.title}
Description: ${story.description}
Acceptance Criteria:
${acList}${notesSection}
</current-story>

<prd-overview>
Stories completed: ${passedCount}/${totalStories}
Remaining stories (by priority):
  ${remaining}
</prd-overview>

${executionHistory}

<quality-gates>
${gateList}
</quality-gates>

<instructions>
1. Implement ONLY the current story (${story.id}).
2. Make minimal, focused changes. Follow existing code patterns.
3. After implementation, the following quality gates will run automatically.
4. Do NOT commit. The system handles commits after quality gates pass.
5. If you discover reusable patterns or gotchas, note them clearly in your output.
6. If ALL project stories are complete, output exactly: <promise>COMPLETE</promise>
7. If you need human input, output: <request-input>reason</request-input>
</instructions>

This is iteration ${iteration} of ${config.maxIterations}.`;
};

// ---------------------------------------------------------------------------
// Multi-agent phase prompt construction
// ---------------------------------------------------------------------------

const PHASE_ROLE_DESCRIPTIONS: Record<MultiAgentPhase, string> = {
  brainstorm:
    "You are Agent-A in a multi-agent coding pipeline. Your role is to BRAINSTORM approaches for implementing this story. Do NOT write code yet.",
  clarify:
    "You are Agent-B reviewing a brainstorm from Agent-A. Your role is to CLARIFY by identifying gaps, asking questions, and refining the approach. Do NOT write code yet.",
  plan:
    "You are Agent-A creating a DETAILED IMPLEMENTATION PLAN. You have your brainstorm and Agent-B's review. Produce a step-by-step plan that Agent-B will follow.",
  execute:
    "You are Agent-B implementing a plan created by Agent-A. Follow the plan precisely and write all necessary code.",
  aar:
    "You are Agent-A conducting an After Action Review of Agent-B's implementation. Review the code changes against the plan and acceptance criteria. Do NOT modify code.",
  incorporate_aar:
    "You are Agent-B refining your implementation based on Agent-A's After Action Review. Apply the fixes identified.",
};

const PHASE_INSTRUCTIONS: Record<MultiAgentPhase, string> = {
  brainstorm: `1. Analyze the story requirements and codebase structure
2. Identify 2-3 possible implementation approaches
3. For each approach, explain: strategy, files to modify, risks, and complexity
4. Recommend your preferred approach with reasoning
5. Note any ambiguities or questions that need clarification
6. Output your analysis in plain text (no code files yet)`,
  clarify: `1. Review Agent-A's proposed approaches critically
2. Identify any missed edge cases, architectural concerns, or ambiguities
3. Ask specific questions about unclear aspects
4. Suggest refinements to the recommended approach
5. If the brainstorm is solid, confirm and add supplementary considerations
6. Output your review in plain text (no code files yet)`,
  plan: `1. Address all questions and concerns raised in the clarification phase
2. Produce a numbered, step-by-step implementation plan
3. For each step, specify: file path, what to change, and why
4. Include test strategy
5. Be precise enough that another agent can execute without ambiguity
6. Do NOT write the actual code - describe what code to write`,
  execute: `1. Follow the implementation plan step by step
2. Write all necessary code changes
3. If the plan has ambiguities, use your best judgment and note deviations
4. Make minimal, focused changes following existing code patterns
5. Do NOT commit - the system handles commits
6. Summarize what you changed and any deviations from the plan`,
  aar: `1. Review the code changes against the plan and acceptance criteria
2. Identify any issues: bugs, missed requirements, style violations, test gaps
3. For each issue, describe: what is wrong, where, and how to fix it
4. If the implementation looks correct, confirm with a brief summary
5. Be specific and actionable - Agent-B will use this to refine
6. Do NOT modify code - only review and describe issues`,
  incorporate_aar: `1. Address each issue identified in the AAR
2. Apply fixes to the codebase
3. If the AAR found no issues, confirm the implementation is complete
4. Make minimal changes - only fix what was identified
5. Do NOT commit - the system handles commits
6. Summarize all changes made in response to the AAR`,
};

const MAX_PHASE_OUTPUT_CHARS = 8000;

const truncatePhaseOutput = (output: string): string =>
  output.length > MAX_PHASE_OUTPUT_CHARS
    ? output.slice(-MAX_PHASE_OUTPUT_CHARS) + "\n[...truncated]"
    : output;

/** Build a phase-specific prompt for multi-agent mode. */
export const buildPhasePrompt: PhasePromptFn = (
  prd: Prd,
  story: Story,
  iteration: number,
  phase: MultiAgentPhase,
  priorPhaseOutputs: ReadonlyArray<{ phase: MultiAgentPhase; output: string }>,
): string => {
  const totalStories = prd.userStories.length;
  const passedCount = prd.userStories.filter((s) => s.passes).length;
  const remaining = prd.userStories
    .filter((s) => !s.passes)
    .sort((a, b) => a.priority - b.priority)
    .map((s) => `  [${s.id}] (priority ${s.priority}) ${s.title}`)
    .join("\n  ");

  const acList = story.acceptanceCriteria
    .map((c, i) => `  ${i + 1}. ${c}`)
    .join("\n");

  const notesSection = story.notes ? `\nNotes: ${story.notes}` : "";

  const roleDescription = PHASE_ROLE_DESCRIPTIONS[phase];
  const phaseInstructions = PHASE_INSTRUCTIONS[phase];

  const priorContext = priorPhaseOutputs.length > 0
    ? priorPhaseOutputs.map((p) =>
      `<phase-output phase="${p.phase}">\n${truncatePhaseOutput(p.output)}\n</phase-output>`
    ).join("\n\n")
    : "";

  return `${roleDescription}

Project: ${prd.project}
Description: ${prd.description}

<current-story>
ID: ${story.id}
Title: ${story.title}
Description: ${story.description}
Acceptance Criteria:
${acList}${notesSection}
</current-story>

<prd-overview>
Stories completed: ${passedCount}/${totalStories}
Remaining stories (by priority):
  ${remaining}
</prd-overview>

${priorContext ? `<prior-phases>\n${priorContext}\n</prior-phases>` : ""}

<instructions>
${phaseInstructions}
</instructions>

This is phase "${phase}" of iteration ${iteration}.`;
};

// ---------------------------------------------------------------------------
// I/O helpers
// ---------------------------------------------------------------------------

/** Load and validate a prd.json file. */
export const loadPrdFromFile = async (path: string): Promise<Prd> => {
  const text = await Deno.readTextFile(path);
  const raw = JSON.parse(text);
  return validatePrd(raw);
};

const appendProgressFile = async (
  ralphDir: string,
  iteration: number,
  story: Story,
  gateResults: ReadonlyArray<GateResult>,
  committed: boolean,
) => {
  const gateSummary = gateResults.length > 0
    ? gateResults.map((g) => `${g.name}: ${g.passed ? "PASS" : "FAIL"}`).join(", ")
    : "no gates";
  const entry = `## Iteration ${iteration} - ${isoNow()}
Story: ${story.id} - ${story.title}
Gates: ${gateSummary}
Committed: ${committed ? "yes" : "no"}
---
`;
  const file = pathJoin(ralphDir, "progress.txt");
  await Deno.writeTextFile(file, entry, { append: true, create: true });
};

const persistState = async (ralphDir: string, state: RalphState) => {
  const file = pathJoin(ralphDir, "state.json");
  await Deno.writeTextFile(file, JSON.stringify(state, null, 2) + "\n", { create: true });
};

const sanitizeFilePart = (raw: string): string => {
  const s = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return s.length > 0 ? s : "unknown";
};

const findLastIterationStartIndex = (thread: RalphThread, iteration: number): number => {
  for (let i = thread.events.length - 1; i >= 0; i--) {
    const ev = thread.events[i];
    if (ev.type === "iteration_started" && ev.data.iteration === iteration) return i;
  }
  return -1;
};

const eventsForIteration = (
  thread: RalphThread,
  iteration: number,
): ReadonlyArray<RalphThread["events"][number]> => {
  const startIdx = findLastIterationStartIndex(thread, iteration);
  if (startIdx < 0) return [];
  let endIdx = thread.events.length;
  for (let i = startIdx + 1; i < thread.events.length; i++) {
    if (thread.events[i].type === "iteration_started") {
      endIdx = i;
      break;
    }
  }
  return thread.events.slice(startIdx, endIdx);
};

export type FailureArtifactPayload = {
  readonly createdAt: string;
  readonly iteration: number;
  readonly storyId: string;
  readonly reason: string;
  readonly agent?: {
    readonly exitCode: number;
    readonly durationMs?: number;
    readonly stdout?: string;
    readonly stderr?: string;
  };
  readonly phases: ReadonlyArray<{
    readonly phase?: string;
    readonly role?: string;
    readonly agent?: string;
    readonly exitCode: number;
    readonly durationMs?: number;
    readonly stdout?: string;
    readonly stderr?: string;
  }>;
  readonly gates: ReadonlyArray<{
    readonly gateIndex: number;
    readonly name: string;
    readonly exitCode: number;
    readonly durationMs?: number;
    readonly timedOut?: boolean;
    readonly passed: boolean;
    readonly stdout?: string;
    readonly stderr?: string;
  }>;
  readonly errors: ReadonlyArray<{
    readonly source?: string;
    readonly message?: string;
    readonly phase?: string;
  }>;
};

export const buildFailureArtifactPayload = (
  thread: RalphThread,
  iteration: number,
  storyId: string,
  reason: string,
): FailureArtifactPayload => {
  const iterEvents = eventsForIteration(thread, iteration);
  const lastAgent = iterEvents.findLast((e) => e.type === "agent_completed");
  const phaseEvents = iterEvents.filter((e) => e.type === "phase_completed");
  const gateEvents = iterEvents.filter((e) => e.type === "gate_completed");
  const errorEvents = iterEvents.filter((e) => e.type === "error");

  return {
    createdAt: isoNow(),
    iteration,
    storyId,
    reason,
    agent: lastAgent
      ? {
        exitCode: (lastAgent.data.exitCode as number) ?? 1,
        durationMs: typeof lastAgent.data.durationMs === "number"
          ? lastAgent.data.durationMs
          : undefined,
        stdout: lastAgent.data.stdout as string | undefined,
        stderr: lastAgent.data.stderr as string | undefined,
      }
      : undefined,
    phases: phaseEvents.map((e) => ({
      phase: e.data.phase as string | undefined,
      role: e.data.role as string | undefined,
      agent: e.data.agent as string | undefined,
      exitCode: (e.data.exitCode as number) ?? 1,
      durationMs: typeof e.data.durationMs === "number" ? e.data.durationMs : undefined,
      stdout: e.data.stdout as string | undefined,
      stderr: e.data.stderr as string | undefined,
    })),
    gates: gateEvents.map((e) => {
      const result = e.data.result as GateResult;
      return {
        gateIndex: (e.data.gateIndex as number) ?? 0,
        name: result.name,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        passed: result.passed,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }),
    errors: errorEvents.map((e) => ({
      source: e.data.source as string | undefined,
      message: e.data.message as string | undefined,
      phase: e.data.phase as string | undefined,
    })),
  };
};

const writeIfNonEmpty = async (path: string, text: string | undefined): Promise<void> => {
  if (!text || text.length === 0) return;
  await Deno.writeTextFile(path, text, { create: true });
};

const persistFailureArtifacts = async (
  ralphDir: string,
  thread: RalphThread,
  iteration: number,
  storyId: string,
  reason: string,
): Promise<void> => {
  const payload = buildFailureArtifactPayload(thread, iteration, storyId, reason);
  const artifactDir = pathJoin(
    ralphDir,
    "artifacts",
    `iteration-${String(iteration).padStart(3, "0")}-${sanitizeFilePart(storyId)}`,
  );
  await ensureDir(artifactDir);
  await Deno.writeTextFile(
    pathJoin(artifactDir, "failure.json"),
    JSON.stringify(payload, null, 2) + "\n",
    { create: true },
  );

  await writeIfNonEmpty(pathJoin(artifactDir, "agent.stdout.txt"), payload.agent?.stdout);
  await writeIfNonEmpty(pathJoin(artifactDir, "agent.stderr.txt"), payload.agent?.stderr);

  for (let i = 0; i < payload.phases.length; i++) {
    const p = payload.phases[i];
    const phaseLabel = sanitizeFilePart(p.phase ?? `phase_${i + 1}`);
    const base = pathJoin(artifactDir, `phase-${String(i + 1).padStart(2, "0")}-${phaseLabel}`);
    await writeIfNonEmpty(`${base}.stdout.txt`, p.stdout);
    await writeIfNonEmpty(`${base}.stderr.txt`, p.stderr);
  }

  for (const g of payload.gates) {
    const gateLabel = sanitizeFilePart(g.name);
    const base = pathJoin(
      artifactDir,
      `gate-${String(g.gateIndex + 1).padStart(2, "0")}-${gateLabel}`,
    );
    await writeIfNonEmpty(`${base}.stdout.txt`, g.stdout);
    await writeIfNonEmpty(`${base}.stderr.txt`, g.stderr);
  }
};

/** Update a single story's passes field in the prd.json file. */
const updatePrdFile = async (prdPath: string, storyId: string): Promise<Prd> => {
  const text = await Deno.readTextFile(prdPath);
  const raw = JSON.parse(text);
  if (Array.isArray(raw.userStories)) {
    for (const s of raw.userStories) {
      if (isObj(s) && s.id === storyId) {
        (s as Record<string, unknown>).passes = true;
      }
    }
  }
  await Deno.writeTextFile(prdPath, JSON.stringify(raw, null, 2) + "\n");
  return validatePrd(raw);
};

// ---------------------------------------------------------------------------
// Extracted side-effect functions
// ---------------------------------------------------------------------------

type AgentExecResult = { code: number; stdout?: string; stderr?: string; timedOut?: boolean };

let activeSubprocess: Deno.ChildProcess | null = null;

const setActiveSubprocess = (child: Deno.ChildProcess | null) => {
  activeSubprocess = child;
};

const clearActiveSubprocess = (child: Deno.ChildProcess) => {
  if (activeSubprocess === child) activeSubprocess = null;
};

const terminateChild = (child: Deno.ChildProcess): void => {
  try {
    child.kill("SIGTERM");
  } catch {
    // already exited
  }
};

/** Force-stop the currently running subprocess (agent or quality gate). */
export const forceStopActiveProcess = (): boolean => {
  const child = activeSubprocess;
  if (!child) return false;
  terminateChild(child);
  setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
  }, 1000);
  return true;
};

/** Resolve the --cmd override for a multi-agent phase. */
const resolvePhaseCmd = (
  phaseAgent: AgentKind,
  multiConfig: MultiAgentConfig,
): string | undefined => {
  if (phaseAgent === multiConfig.agentA && multiConfig.cmdA) return multiConfig.cmdA;
  if (phaseAgent === multiConfig.agentB && multiConfig.cmdB) return multiConfig.cmdB;
  return undefined;
};

/** Execute an agent via macbox subprocess. */
export const executeAgentViaMacbox = async (
  args: {
    prompt: string;
    macboxArgs: ReadonlyArray<string>;
    env?: Readonly<Record<string, string>>;
    cmdOverride?: string;
    timeoutMs?: number;
  },
): Promise<AgentExecResult> => {
  const cliArgs: string[] = ["--prompt", args.prompt];

  // Pass env vars via --env flag
  if (args.env && Object.keys(args.env).length > 0) {
    const envPairs = Object.entries(args.env)
      .map(([k, v]) => `${k}=${v}`)
      .join(",");
    cliArgs.push("--env", envPairs);
  }

  // Copy macboxArgs, potentially overriding --cmd for multi-agent
  if (args.cmdOverride) {
    const filtered: string[] = [];
    let skipNext = false;
    for (const arg of args.macboxArgs) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (arg === "--cmd") {
        skipNext = true;
        continue;
      }
      filtered.push(arg);
    }
    cliArgs.push("--cmd", args.cmdOverride, ...filtered);
  } else {
    cliArgs.push(...args.macboxArgs);
  }

  const child = new Deno.Command("macbox", {
    args: cliArgs,
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  setActiveSubprocess(child);

  let timedOut = false;
  let timeoutId: number | undefined;
  if (args.timeoutMs && args.timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      terminateChild(child);
    }, args.timeoutMs);
  }

  // Stream stdout to terminal while accumulating for return value
  const chunks: Uint8Array[] = [];
  let statusCode = 1;
  try {
    const reader = child.stdout.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      await Deno.stdout.write(value);
    }

    const status = await child.status;
    statusCode = status.code;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    clearActiveSubprocess(child);
  }
  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  const stdout = new TextDecoder().decode(merged);

  if (timedOut) {
    const timeoutLabel = args.timeoutMs ? ` after ${args.timeoutMs}ms` : "";
    return {
      code: statusCode === 0 ? 124 : statusCode,
      stdout,
      stderr: `agent timed out${timeoutLabel}`,
      timedOut: true,
    };
  }
  return { code: statusCode, stdout };
};

/** Execute a quality gate command in the worktree. */
export const executeQualityGate = async (
  gate: QualityGate,
  worktreePath: string,
  timeoutMs?: number,
): Promise<GateResult> => {
  const startedAtMs = Date.now();
  const child = new Deno.Command("bash", {
    args: ["-lc", gate.cmd],
    cwd: worktreePath,
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  setActiveSubprocess(child);

  let timedOut = false;
  let timeoutId: number | undefined;
  if (timeoutMs && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      terminateChild(child);
    }, timeoutMs);
  }

  let out: Deno.CommandOutput;
  try {
    out = await child.output();
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    clearActiveSubprocess(child);
  }
  const td = new TextDecoder();
  const durationMs = Math.max(0, Date.now() - startedAtMs);
  const exitCode = timedOut && out.code === 0 ? 124 : out.code;
  const stderr = td.decode(out.stderr).trimEnd();
  const timeoutStderr = timedOut
    ? `${stderr ? `${stderr}\n` : ""}gate timed out${timeoutMs ? ` after ${timeoutMs}ms` : ""}`
    : stderr;
  return {
    name: gate.name,
    exitCode,
    durationMs,
    stdout: td.decode(out.stdout).trimEnd(),
    stderr: timeoutStderr,
    timedOut,
    passed: exitCode === 0 && !timedOut,
  };
};

export const formatGateFailureSummary = (
  gate: QualityGate,
  result: GateResult,
  maxStderrChars = 400,
): string => {
  const timeoutNote = result.timedOut ? " (timed out)" : "";
  const stderr = (result.stderr ?? "").trim();
  const excerpt = stderr.length === 0
    ? "no stderr output"
    : stderr.length <= maxStderrChars
    ? stderr
    : `${stderr.slice(0, maxStderrChars)}...`;

  return [
    `ralph: gate '${gate.name}' failed${timeoutNote} (exit ${result.exitCode})`,
    `  cmd: ${gate.cmd}`,
    `  stderr: ${excerpt.replaceAll("\n", " ")}`,
  ].join("\n");
};

/** Execute git commit in the worktree. */
export const executeCommit = async (
  worktreePath: string,
  storyId: string,
  storyTitle: string,
): Promise<{ success: boolean; message: string }> => {
  await exec(["git", "add", "-A"], { cwd: worktreePath });
  const commitMsg = `feat: ${storyId} - ${storyTitle}`;
  const commitResult = await exec(["git", "commit", "-m", commitMsg, "--allow-empty"], {
    cwd: worktreePath,
  });
  if (commitResult.code !== 0) {
    return { success: false, message: commitResult.stderr ?? "commit failed" };
  }
  return { success: true, message: "committed" };
};

// ---------------------------------------------------------------------------
// Core loop (reducer dispatch)
// ---------------------------------------------------------------------------

export type RalphRunArgs = {
  readonly prd: Prd;
  readonly prdPath?: string;
  readonly config: RalphConfig;
  readonly worktreePath: string;
  readonly repoRoot: string;
  readonly macboxArgs: ReadonlyArray<string>;
};

/** Signal set by SIGINT handler to pause the loop. */
let pauseRequested = false;

export const requestPause = () => {
  pauseRequested = true;
};
export const clearPause = () => {
  pauseRequested = false;
};

/** Run the reducer dispatch loop from a given Thread. */
const runLoop = async (
  thread: RalphThread,
  args: RalphRunArgs,
): Promise<RalphState> => {
  const { config, worktreePath, macboxArgs } = args;
  const ralphDir = pathJoin(worktreePath, ".macbox", "ralph");
  await ensureDir(ralphDir);

  const prdPath = args.prdPath ?? pathJoin(worktreePath, "prd.json");
  // Write the working copy of prd.json if it does not exist at the expected location
  try {
    await Deno.stat(prdPath);
  } catch {
    const prd = threadToPrd(thread);
    await Deno.writeTextFile(prdPath, JSON.stringify(prd, null, 2) + "\n", { create: true });
  }

  // Build the prompt function for the reducer
  const buildPromptFn = (_prd: Prd, story: Story, iteration: number): string => {
    if (config.promptTemplate) return config.promptTemplate;
    return buildPromptFromThread(thread, story, iteration, config);
  };

  // Phase prompt builder for multi-agent mode (always provided; reducer checks config)
  const buildPhasePromptFn: PhasePromptFn = buildPhasePrompt;

  // Tracking for backward-compat derived state
  let currentStory: Story | null = null;
  let iterationGateResults: GateResult[] = [];
  let iterationCommitted = false;

  const completeFailedIteration = async (
    storyId: string,
    reason: string,
  ): Promise<boolean> => {
    const iterEvent = thread.events.findLast((e) => e.type === "iteration_started");
    const iteration = (iterEvent?.data.iteration as number) ?? 1;

    thread = appendEvent(
      thread,
      mkEvent("iteration_completed", {
        iteration,
        storyId,
        allGatesPassed: false,
        reason,
      }),
    );

    try {
      await persistFailureArtifacts(ralphDir, thread, iteration, storyId, reason);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      thread = appendEvent(
        thread,
        mkEvent("error", {
          source: "failure_artifacts",
          message: msg,
          recoverable: true,
        }),
      );
      console.error(`ralph: failed to persist failure artifacts: ${msg}`);
    }

    const prd = threadToPrd(thread);
    const storyForProgress = currentStory ?? prd.userStories.find((s) => s.id === storyId) ?? null;
    if (storyForProgress) {
      await appendProgressFile(
        ralphDir,
        iteration,
        storyForProgress,
        iterationGateResults,
        false,
      );
    }

    const failures = consecutiveFailures(thread, storyId);
    if (config.maxConsecutiveFailures && failures >= config.maxConsecutiveFailures) {
      const reasonMsg = `${failures} consecutive failures on story ${storyId}`;
      thread = appendEvent(
        thread,
        mkEvent("human_input_requested", {
          reason: reasonMsg,
          context: `Latest failure: ${reason}`,
        }),
      );
      thread = appendEvent(thread, mkEvent("thread_completed", { reason: "human_input" }));
      await persistThread(ralphDir, thread);
      await persistState(ralphDir, threadToState(thread));
      return true;
    }

    await persistState(ralphDir, threadToState(thread));
    await persistThread(ralphDir, thread);

    if (config.delayBetweenIterationsMs > 0) {
      await new Promise((r) => setTimeout(r, config.delayBetweenIterationsMs));
    }
    return false;
  };

  while (true) {
    // Check for pause between iterations
    if (pauseRequested) {
      pauseRequested = false;
      thread = appendEvent(thread, mkEvent("thread_completed", { reason: "paused" }));
      await persistThread(ralphDir, thread);
      break;
    }

    const intent = determineNextStep(thread, config, buildPromptFn, buildPhasePromptFn);

    switch (intent.kind) {
      // -------------------------------------------------------------------
      case "run_agent": {
        const { story, prompt, iteration, phase, role, agent: phaseAgent } = intent;

        // Multi-agent phase dispatch
        if (phase && phaseAgent && config.multiAgent?.enabled) {
          // Emit iteration_started if not already emitted for this iteration
          const lastIterStart = thread.events.findLast((e) => e.type === "iteration_started");
          const needsIterStart = !lastIterStart ||
            (lastIterStart.data.iteration as number) !== iteration;

          if (needsIterStart) {
            currentStory = story;
            iterationGateResults = [];
            iterationCommitted = false;

            console.error(
              `ralph: iteration ${iteration}/${config.maxIterations} - story ${story.id}: ${story.title}`,
            );
            thread = appendEvent(
              thread,
              mkEvent("iteration_started", {
                iteration,
                storyId: story.id,
                storyTitle: story.title,
              }),
            );
          }

          const phaseLabel = phaseProgressLabel(phase);
          console.error(`ralph:   phase ${phaseLabel} ${phase} (${phaseAgent})`);

          // Emit phase_started
          thread = appendEvent(
            thread,
            mkEvent("phase_started", {
              phase,
              role,
              agent: phaseAgent,
              storyId: story.id,
              iteration,
            }),
          );

          // Resolve --cmd override for this agent (multi-agent may use different executables)
          const cmdOverride = resolvePhaseCmd(phaseAgent, config.multiAgent);

          // Build env vars for this phase
          const env: Record<string, string> = {};
          env["MACBOX_RALPH_ITERATION"] = String(iteration);
          env["MACBOX_RALPH_STORY_ID"] = story.id;
          env["MACBOX_RALPH_MAX_ITERATIONS"] = String(config.maxIterations);
          env["MACBOX_RALPH_PHASE"] = phase;
          env["MACBOX_RALPH_ROLE"] = role!;

          // Execute agent via macbox subprocess
          const phaseStartedAtMs = Date.now();
          let agentResult: AgentExecResult;
          try {
            agentResult = await executeAgentViaMacbox({
              prompt,
              macboxArgs,
              env,
              cmdOverride,
              timeoutMs: config.agentTimeoutMs,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            thread = appendEvent(
              thread,
              mkEvent("error", {
                source: "phase_agent_invocation",
                message: msg,
                recoverable: true,
                phase,
              }),
            );
            console.error(`ralph: phase ${phase} agent invocation failed: ${msg}`);
            agentResult = { code: 1, stdout: "", stderr: msg };
          }
          const phaseDurationMs = Math.max(0, Date.now() - phaseStartedAtMs);
          const phaseElapsed = formatElapsedMs(phaseStartedAtMs);
          const phaseTimeout = agentResult.timedOut ? ", timed out" : "";
          console.error(
            `ralph:   phase ${phase} complete (exit ${agentResult.code}, ${phaseElapsed}${phaseTimeout})`,
          );

          // Emit phase_completed
          thread = appendEvent(
            thread,
            mkEvent("phase_completed", {
              phase,
              role,
              agent: phaseAgent,
              storyId: story.id,
              iteration,
              exitCode: agentResult.code,
              durationMs: phaseDurationMs,
              stdout: agentResult.stdout,
              stderr: agentResult.stderr,
            }),
          );

          // If execution phases fail, complete iteration as failed
          if (agentResult.code !== 0 && (phase === "execute" || phase === "incorporate_aar")) {
            console.error(`ralph: phase ${phase} failed (exit ${agentResult.code})`);
            const shouldStop = await completeFailedIteration(
              story.id,
              `phase_${phase}_failed`,
            );
            if (shouldStop) break;
            continue;
          }

          await persistThread(ralphDir, thread);
          continue;
        }

        // Single-agent path (unchanged)
        currentStory = story;
        iterationGateResults = [];
        iterationCommitted = false;

        console.error(
          `ralph: iteration ${iteration}/${config.maxIterations} - story ${story.id}: ${story.title}`,
        );

        // Append iteration_started
        thread = appendEvent(
          thread,
          mkEvent("iteration_started", {
            iteration,
            storyId: story.id,
            storyTitle: story.title,
          }),
        );

        // Append agent_dispatched
        thread = appendEvent(
          thread,
          mkEvent("agent_dispatched", {
            storyId: story.id,
            iteration,
          }),
        );

        // Build env vars for this iteration
        const env: Record<string, string> = {};
        env["MACBOX_RALPH_ITERATION"] = String(iteration);
        env["MACBOX_RALPH_STORY_ID"] = story.id;
        env["MACBOX_RALPH_MAX_ITERATIONS"] = String(config.maxIterations);

        // Execute agent via macbox subprocess
        const agentStartedAtMs = Date.now();
        let agentResult: AgentExecResult;
        try {
          agentResult = await executeAgentViaMacbox({
            prompt,
            macboxArgs,
            env,
            timeoutMs: config.agentTimeoutMs,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          thread = appendEvent(
            thread,
            mkEvent("error", {
              source: "agent_invocation",
              message: msg,
              recoverable: true,
            }),
          );
          console.error(`ralph: agent invocation failed: ${msg}`);
          agentResult = { code: 1, stdout: "", stderr: msg };
        }
        const agentDurationMs = Math.max(0, Date.now() - agentStartedAtMs);
        const agentElapsed = formatElapsedMs(agentStartedAtMs);
        const agentTimeout = agentResult.timedOut ? ", timed out" : "";
        console.error(
          `ralph:   agent complete (exit ${agentResult.code}, ${agentElapsed}${agentTimeout})`,
        );

        // Check for completion signal
        const completionSignal = detectCompletionSignal(agentResult.stdout ?? "");

        // Append agent_completed
        thread = appendEvent(
          thread,
          mkEvent("agent_completed", {
            storyId: story.id,
            exitCode: agentResult.code,
            durationMs: agentDurationMs,
            stdout: agentResult.stdout,
            stderr: agentResult.stderr,
            completionSignal,
          }),
        );

        // If agent failed (no gates to run), complete iteration
        if (agentResult.code !== 0 && !completionSignal) {
          const shouldStop = await completeFailedIteration(
            story.id,
            `agent_exit_${agentResult.code}`,
          );
          if (shouldStop) break;
          continue;
        }

        // If completion signal, complete iteration and break
        if (completionSignal) {
          thread = appendEvent(
            thread,
            mkEvent("iteration_completed", {
              iteration,
              storyId: story.id,
              allGatesPassed: true,
            }),
          );
          thread = appendEvent(
            thread,
            mkEvent("thread_completed", {
              reason: "completion_signal",
            }),
          );
          await appendProgressFile(ralphDir, iteration, story, [], false);
          await persistState(ralphDir, threadToState(thread));
          await persistThread(ralphDir, thread);
          break;
        }

        // Continue to let reducer decide next step (gates or commit)
        await persistThread(ralphDir, thread);
        continue;
      }

      // -------------------------------------------------------------------
      case "run_gate": {
        const { gate, storyId, gateIndex } = intent;
        const gateTotal = config.qualityGates.length;
        console.error(`ralph:   gate ${gateIndex + 1}/${gateTotal} '${gate.name}'`);

        thread = appendEvent(
          thread,
          mkEvent("gate_started", {
            storyId,
            gateName: gate.name,
            gateIndex,
          }),
        );

        const result = await executeQualityGate(gate, worktreePath, config.gateTimeoutMs);
        const gateElapsed = `${result.durationMs ?? 0}ms`;
        iterationGateResults.push(result);

        thread = appendEvent(
          thread,
          mkEvent("gate_completed", {
            storyId,
            gateIndex,
            result,
          }),
        );

        if (!result.passed) {
          const timeoutSuffix = result.timedOut ? ", timed out" : "";
          console.error(`ralph:   gate '${gate.name}' failed (${gateElapsed}${timeoutSuffix})`);
          console.error(formatGateFailureSummary(gate, result));
          if (!gate.continueOnFail) {
            const shouldStop = await completeFailedIteration(
              storyId,
              `gate_failed:${gate.name}`,
            );
            if (shouldStop) break;
            continue;
          }
          console.error(`ralph:   continuing despite '${gate.name}' failure (continueOnFail=true)`);
        } else {
          console.error(`ralph:   gate '${gate.name}' passed (${gateElapsed})`);
        }

        // Check if all gates done (reducer will handle more gates or proceed)
        await persistThread(ralphDir, thread);
        continue;
      }

      // -------------------------------------------------------------------
      case "fail_iteration": {
        const { storyId, reason } = intent;
        const shouldStop = await completeFailedIteration(storyId, reason);
        if (shouldStop) break;
        continue;
      }

      // -------------------------------------------------------------------
      case "commit": {
        const { storyId, storyTitle } = intent;
        let commitError: string | null = null;

        try {
          // Persist story pass marker to prd.json before committing so status and
          // code changes are captured atomically in one commit.
          await updatePrdFile(prdPath, storyId);
          const commitResult = await executeCommit(worktreePath, storyId, storyTitle);
          if (commitResult.success) {
            iterationCommitted = true;
          } else {
            commitError = commitResult.message;
          }
        } catch (err) {
          commitError = err instanceof Error ? err.message : String(err);
        }

        if (commitError) {
          thread = appendEvent(
            thread,
            mkEvent("error", {
              source: "commit",
              message: commitError,
              recoverable: true,
            }),
          );
          console.error(`ralph: git commit failed: ${commitError}`);
        }

        thread = appendEvent(
          thread,
          mkEvent("commit_completed", {
            storyId,
            success: iterationCommitted,
          }),
        );

        // On failed commit, finish the iteration as failed immediately so the
        // loop can move to the next retry iteration.
        if (!iterationCommitted) {
          // Best-effort rollback of the pre-commit prd.json mutation so disk
          // state remains aligned with the event log on commit failure.
          try {
            const expectedPrd = threadToPrd(thread);
            await Deno.writeTextFile(prdPath, JSON.stringify(expectedPrd, null, 2) + "\n");
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            thread = appendEvent(
              thread,
              mkEvent("error", {
                source: "commit",
                message: `failed to rollback prd.json after commit failure: ${msg}`,
                recoverable: true,
              }),
            );
            console.error(`ralph: failed to rollback prd.json after commit failure: ${msg}`);
          }

          const shouldStop = await completeFailedIteration(storyId, "commit_failed");
          if (shouldStop) break;
          continue;
        }

        await persistThread(ralphDir, thread);
        continue;
      }

      // -------------------------------------------------------------------
      case "mark_passed": {
        const { storyId } = intent;

        // Update prd.json on disk if not yet done via commit path
        if (!iterationCommitted) {
          try {
            await updatePrdFile(prdPath, storyId);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            thread = appendEvent(
              thread,
              mkEvent("error", {
                source: "mark_passed",
                message: msg,
                recoverable: true,
              }),
            );
            console.error(`ralph: failed to update prd.json: ${msg}`);
          }
        }

        thread = appendEvent(thread, mkEvent("story_passed", { storyId }));

        // Complete the iteration
        const iterEvent = thread.events.findLast((e) => e.type === "iteration_started");
        const iteration = (iterEvent?.data.iteration as number) ?? 1;
        thread = appendEvent(
          thread,
          mkEvent("iteration_completed", {
            iteration,
            storyId,
            allGatesPassed: true,
          }),
        );

        // Write backward-compat files
        if (currentStory) {
          await appendProgressFile(
            ralphDir,
            iteration,
            currentStory,
            iterationGateResults,
            iterationCommitted,
          );
        }
        await persistState(ralphDir, threadToState(thread));
        await persistThread(ralphDir, thread);

        // Delay before next iteration
        if (config.delayBetweenIterationsMs > 0) {
          await new Promise((r) => setTimeout(r, config.delayBetweenIterationsMs));
        }
        continue;
      }

      // -------------------------------------------------------------------
      case "request_human_input": {
        const { reason, context } = intent;
        thread = appendEvent(thread, mkEvent("human_input_requested", { reason, context }));
        thread = appendEvent(thread, mkEvent("thread_completed", { reason: "human_input" }));
        await persistThread(ralphDir, thread);
        await persistState(ralphDir, threadToState(thread));
        break;
      }

      // -------------------------------------------------------------------
      case "complete": {
        const { reason } = intent;
        // Only append thread_completed if not already present
        const lastEv = thread.events.at(-1);
        if (!lastEv || lastEv.type !== "thread_completed") {
          thread = appendEvent(thread, mkEvent("thread_completed", { reason }));
        }
        await persistThread(ralphDir, thread);
        break;
      }

      // -------------------------------------------------------------------
      case "wait_delay": {
        // This should not normally be reached in the dispatch loop.
        // Safety: small delay to prevent busy-wait.
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
    }

    // If we reach here (non-continue cases: complete, request_human_input), break
    break;
  }

  const finalState = threadToState(thread);
  await persistState(ralphDir, finalState);

  // Print summary
  const prd = threadToPrd(thread);
  const passed = prd.userStories.filter((s) => s.passes).length;
  const total = prd.userStories.length;
  const iterations = finalState.iterations.length;
  console.error(
    `ralph: done - ${finalState.terminationReason} (${iterations} iterations, ${passed}/${total} stories passed)`,
  );

  return finalState;
};

/** Start a new Ralph loop from scratch. */
export const runRalphLoop = (args: RalphRunArgs): Promise<RalphState> => {
  const thread = createThread(args.prd, args.config, {
    worktreePath: args.worktreePath,
  });
  return runLoop(thread, args);
};

/** Resume an existing Ralph loop from a persisted Thread. */
export const resumeRalphLoop = async (args: RalphRunArgs): Promise<RalphState> => {
  const ralphDir = pathJoin(args.worktreePath, ".macbox", "ralph");
  const thread = await loadThread(ralphDir);
  if (!thread) {
    throw new Error("ralph: no thread.json found to resume from");
  }

  // If thread is already completed, return the derived state
  const lastEv = thread.events.at(-1);
  if (lastEv?.type === "thread_completed") {
    const reason = lastEv.data.reason as string | undefined;
    if (reason !== "paused") {
      return threadToState(thread);
    }
    // Reopen paused thread and continue from the pre-pause event stream.
    const resumedThread: RalphThread = {
      schema: thread.schema,
      events: thread.events.slice(0, -1),
    };
    return runLoop(resumedThread, args);
  }

  return runLoop(thread, args);
};
