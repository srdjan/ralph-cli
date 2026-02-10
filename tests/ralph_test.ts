import { assert } from "./testutil.ts";
import {
  buildFailureArtifactPayload,
  buildPrompt,
  detectCompletionSignal,
  executeQualityGate,
  formatGateFailureSummary,
  parseRalphConfig,
  promptToPrd,
  resumeRalphLoop,
  selectNextStory,
  validatePrd,
} from "../src/ralph.ts";
import type { Prd, Story } from "../src/ralph_types.ts";
import { defaultRalphConfig } from "../src/ralph_types.ts";
import { appendEvent, createThread, mkEvent } from "../src/ralph_thread.ts";

// ---------------------------------------------------------------------------
// selectNextStory
// ---------------------------------------------------------------------------

const mkStory = (id: string, priority: number, passes: boolean): Story => ({
  id,
  title: `Story ${id}`,
  description: `Description for ${id}`,
  acceptanceCriteria: ["Criterion 1"],
  priority,
  passes,
});

const mkPrd = (stories: ReadonlyArray<Story>): Prd => ({
  project: "test",
  description: "test project",
  userStories: stories,
});

Deno.test("selectNextStory returns null when all stories pass", () => {
  const prd = mkPrd([mkStory("US-001", 1, true), mkStory("US-002", 2, true)]);
  assert(selectNextStory(prd) === null, "expected null");
});

Deno.test("selectNextStory returns the only incomplete story", () => {
  const prd = mkPrd([mkStory("US-001", 1, true), mkStory("US-002", 2, false)]);
  const next = selectNextStory(prd);
  assert(next !== null, "expected a story");
  assert(next!.id === "US-002", "expected US-002");
});

Deno.test("selectNextStory returns highest priority (lowest number) incomplete story", () => {
  const prd = mkPrd([
    mkStory("US-001", 3, false),
    mkStory("US-002", 1, false),
    mkStory("US-003", 2, false),
  ]);
  const next = selectNextStory(prd);
  assert(next !== null, "expected a story");
  assert(next!.id === "US-002", "expected US-002 (priority 1)");
});

Deno.test("selectNextStory skips already-passed stories", () => {
  const prd = mkPrd([
    mkStory("US-001", 1, true),
    mkStory("US-002", 2, false),
    mkStory("US-003", 3, false),
  ]);
  const next = selectNextStory(prd);
  assert(next!.id === "US-002", "expected US-002 (highest priority incomplete)");
});

Deno.test("selectNextStory returns null for empty story list", () => {
  const prd = mkPrd([]);
  assert(selectNextStory(prd) === null, "expected null for empty list");
});

// ---------------------------------------------------------------------------
// detectCompletionSignal
// ---------------------------------------------------------------------------

Deno.test("detectCompletionSignal returns true when signal present", () => {
  assert(
    detectCompletionSignal("All done. <promise>COMPLETE</promise> goodbye."),
    "expected true",
  );
});

Deno.test("detectCompletionSignal returns false when signal absent", () => {
  assert(!detectCompletionSignal("All done. goodbye."), "expected false");
});

Deno.test("detectCompletionSignal returns false for empty string", () => {
  assert(!detectCompletionSignal(""), "expected false for empty");
});

Deno.test("detectCompletionSignal returns false for partial match", () => {
  assert(!detectCompletionSignal("<promise>COMPLE</promise>"), "expected false for partial");
});

// ---------------------------------------------------------------------------
// promptToPrd
// ---------------------------------------------------------------------------

Deno.test("promptToPrd creates single-story PRD", () => {
  const prd = promptToPrd("Add a search feature");
  assert(prd.project === "ad-hoc", "expected ad-hoc project");
  assert(prd.userStories.length === 1, "expected 1 story");
  assert(prd.userStories[0].id === "US-001", "expected US-001");
  assert(prd.userStories[0].passes === false, "expected not passed");
  assert(prd.userStories[0].priority === 1, "expected priority 1");
});

Deno.test("promptToPrd truncates long titles", () => {
  const longPrompt = "A".repeat(100);
  const prd = promptToPrd(longPrompt);
  assert(prd.userStories[0].title.length <= 80, "expected truncated title");
  assert(prd.userStories[0].title.endsWith("..."), "expected ellipsis");
});

Deno.test("promptToPrd keeps short titles intact", () => {
  const prd = promptToPrd("Short prompt");
  assert(prd.userStories[0].title === "Short prompt", "expected exact title");
});

// ---------------------------------------------------------------------------
// validatePrd
// ---------------------------------------------------------------------------

Deno.test("validatePrd accepts valid PRD", () => {
  const raw = {
    project: "myproject",
    description: "A project",
    userStories: [
      {
        id: "US-001",
        title: "First story",
        description: "Do something",
        acceptanceCriteria: ["It works"],
        priority: 1,
        passes: false,
      },
    ],
  };
  const prd = validatePrd(raw);
  assert(prd.project === "myproject", "expected project name");
  assert(prd.userStories.length === 1, "expected 1 story");
  assert(prd.userStories[0].id === "US-001", "expected story id");
});

Deno.test("validatePrd rejects non-object", () => {
  let threw = false;
  try {
    validatePrd("not an object");
  } catch (e) {
    threw = true;
    assert((e as Error).message.includes("must be an object"), "expected object error");
  }
  assert(threw, "expected error");
});

Deno.test("validatePrd rejects empty stories array", () => {
  let threw = false;
  try {
    validatePrd({ project: "x", userStories: [] });
  } catch (e) {
    threw = true;
    assert((e as Error).message.includes("non-empty"), "expected non-empty error");
  }
  assert(threw, "expected error");
});

Deno.test("validatePrd rejects story without title", () => {
  let threw = false;
  try {
    validatePrd({
      project: "x",
      userStories: [{ id: "US-001", description: "no title" }],
    });
  } catch (e) {
    threw = true;
    assert((e as Error).message.includes("missing title"), "expected missing title error");
  }
  assert(threw, "expected error");
});

Deno.test("validatePrd auto-assigns id and priority when missing", () => {
  const prd = validatePrd({
    project: "x",
    userStories: [
      { title: "First" },
      { title: "Second" },
    ],
  });
  assert(prd.userStories[0].id === "US-001", "expected auto id");
  assert(prd.userStories[0].priority === 1, "expected auto priority 1");
  assert(prd.userStories[1].id === "US-002", "expected auto id 2");
  assert(prd.userStories[1].priority === 2, "expected auto priority 2");
});

Deno.test("validatePrd defaults passes to false", () => {
  const prd = validatePrd({
    project: "x",
    userStories: [{ title: "Story" }],
  });
  assert(prd.userStories[0].passes === false, "expected passes false");
});

Deno.test("validatePrd rejects duplicate story ids", () => {
  let threw = false;
  try {
    validatePrd({
      project: "x",
      userStories: [
        { id: "US-001", title: "First" },
        { id: "US-001", title: "Second" },
      ],
    });
  } catch (e) {
    threw = true;
    assert((e as Error).message.includes("duplicate id"), "expected duplicate id error");
  }
  assert(threw, "expected error");
});

Deno.test("validatePrd rejects invalid priority values", () => {
  let threw = false;
  try {
    validatePrd({
      project: "x",
      userStories: [{ id: "US-001", title: "First", priority: 0 }],
    });
  } catch (e) {
    threw = true;
    assert((e as Error).message.includes("invalid priority"), "expected invalid priority error");
  }
  assert(threw, "expected error");
});

// ---------------------------------------------------------------------------
// parseRalphConfig
// ---------------------------------------------------------------------------

Deno.test("parseRalphConfig returns defaults for null/undefined", () => {
  const cfg = parseRalphConfig(null);
  assert(cfg.maxIterations === defaultRalphConfig.maxIterations, "expected default maxIterations");
  assert(cfg.qualityGates.length === 0, "expected no gates");
  assert(cfg.commitOnPass === true, "expected commitOnPass true");
});

Deno.test("parseRalphConfig returns defaults for empty object", () => {
  const cfg = parseRalphConfig({});
  assert(cfg.maxIterations === defaultRalphConfig.maxIterations, "expected default maxIterations");
});

Deno.test("parseRalphConfig overrides maxIterations", () => {
  const cfg = parseRalphConfig({ maxIterations: 5 });
  assert(cfg.maxIterations === 5, "expected 5");
});

Deno.test("parseRalphConfig ignores invalid maxIterations", () => {
  const cfg = parseRalphConfig({ maxIterations: -1 });
  assert(cfg.maxIterations === defaultRalphConfig.maxIterations, "expected default for negative");
});

Deno.test("parseRalphConfig parses quality gates", () => {
  const cfg = parseRalphConfig({
    qualityGates: [
      { name: "typecheck", cmd: "npx tsc --noEmit" },
      { name: "lint", cmd: "npx eslint src/", continueOnFail: true },
    ],
  });
  assert(cfg.qualityGates.length === 2, "expected 2 gates");
  assert(cfg.qualityGates[0].name === "typecheck", "expected typecheck");
  assert(cfg.qualityGates[1].continueOnFail === true, "expected continueOnFail");
});

Deno.test("parseRalphConfig skips invalid gate entries", () => {
  const cfg = parseRalphConfig({
    qualityGates: [
      { name: "valid", cmd: "echo ok" },
      { name: "no-cmd" },
      "not-an-object",
    ],
  });
  assert(cfg.qualityGates.length === 1, "expected 1 valid gate");
});

Deno.test("parseRalphConfig overrides commitOnPass", () => {
  const cfg = parseRalphConfig({ commitOnPass: false });
  assert(cfg.commitOnPass === false, "expected false");
});

Deno.test("parseRalphConfig parses timeout fields", () => {
  const cfg = parseRalphConfig({ agentTimeoutMs: 5000, gateTimeoutMs: 3000 });
  assert(cfg.agentTimeoutMs === 5000, "expected agent timeout");
  assert(cfg.gateTimeoutMs === 3000, "expected gate timeout");
});

// ---------------------------------------------------------------------------
// buildPrompt
// ---------------------------------------------------------------------------

Deno.test("buildPrompt includes story details", () => {
  const story = mkStory("US-001", 1, false);
  const prd = mkPrd([story, mkStory("US-002", 2, false)]);
  const prompt = buildPrompt(prd, story, "", 1, defaultRalphConfig);
  assert(prompt.includes("US-001"), "expected story id");
  assert(prompt.includes("Story US-001"), "expected story title");
  assert(prompt.includes("iteration 1 of 10"), "expected iteration count");
});

Deno.test("buildPrompt includes PRD overview", () => {
  const stories = [
    mkStory("US-001", 1, true),
    mkStory("US-002", 2, false),
    mkStory("US-003", 3, false),
  ];
  const prd = mkPrd(stories);
  const prompt = buildPrompt(prd, stories[1], "", 2, defaultRalphConfig);
  assert(prompt.includes("1/3"), "expected passed count");
  assert(prompt.includes("US-002"), "expected remaining story");
  assert(prompt.includes("US-003"), "expected remaining story");
});

Deno.test("buildPrompt includes progress from previous iterations", () => {
  const story = mkStory("US-001", 1, false);
  const prd = mkPrd([story]);
  const progress = "## Iteration 1\nDid some work\n---\n";
  const prompt = buildPrompt(prd, story, progress, 2, defaultRalphConfig);
  assert(prompt.includes("Did some work"), "expected progress content");
});

Deno.test("buildPrompt shows 'No previous iterations' when progress is empty", () => {
  const story = mkStory("US-001", 1, false);
  const prd = mkPrd([story]);
  const prompt = buildPrompt(prd, story, "", 1, defaultRalphConfig);
  assert(prompt.includes("No previous iterations"), "expected no-progress message");
});

Deno.test("buildPrompt includes quality gate list", () => {
  const story = mkStory("US-001", 1, false);
  const prd = mkPrd([story]);
  const config = parseRalphConfig({
    qualityGates: [{ name: "test", cmd: "npm test" }],
  });
  const prompt = buildPrompt(prd, story, "", 1, config);
  assert(prompt.includes("test: npm test"), "expected gate in prompt");
});

Deno.test("buildPrompt shows '(none configured)' when no gates", () => {
  const story = mkStory("US-001", 1, false);
  const prd = mkPrd([story]);
  const prompt = buildPrompt(prd, story, "", 1, defaultRalphConfig);
  assert(prompt.includes("(none configured)"), "expected no-gates message");
});

Deno.test("buildPrompt includes completion signal instructions", () => {
  const story = mkStory("US-001", 1, false);
  const prd = mkPrd([story]);
  const prompt = buildPrompt(prd, story, "", 1, defaultRalphConfig);
  assert(prompt.includes("<promise>COMPLETE</promise>"), "expected completion signal instruction");
});

Deno.test("resumeRalphLoop continues from paused thread instead of returning paused state", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "ralph-resume-paused-" });
  try {
    const worktreePath = `${tempDir}/worktree`;
    const ralphDir = `${worktreePath}/.macbox/ralph`;
    await Deno.mkdir(ralphDir, { recursive: true });

    const prd: Prd = mkPrd([mkStory("US-001", 1, true)]);
    const pausedThread = appendEvent(
      createThread(prd, defaultRalphConfig),
      mkEvent("thread_completed", { reason: "paused" }),
    );
    await Deno.writeTextFile(`${ralphDir}/thread.json`, JSON.stringify(pausedThread, null, 2));

    const state = await resumeRalphLoop({
      prd,
      config: defaultRalphConfig,
      worktreePath,
      repoRoot: worktreePath,
      macboxArgs: [],
    });

    assert(state.terminationReason === "all_passed", "expected resumed run to continue and finish");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("resumeRalphLoop enforces maxConsecutiveFailures on fail_iteration path", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "ralph-max-failures-" });
  try {
    const worktreePath = `${tempDir}/worktree`;
    const ralphDir = `${worktreePath}/.macbox/ralph`;
    await Deno.mkdir(ralphDir, { recursive: true });

    const cfg = parseRalphConfig({ maxConsecutiveFailures: 2 });
    const prd: Prd = mkPrd([mkStory("US-001", 1, false)]);
    let thread = createThread(prd, cfg);
    thread = appendEvent(
      thread,
      mkEvent("iteration_started", { iteration: 1, storyId: "US-001", storyTitle: "Story US-001" }),
    );
    thread = appendEvent(
      thread,
      mkEvent("iteration_completed", { iteration: 1, storyId: "US-001", allGatesPassed: false }),
    );
    thread = appendEvent(
      thread,
      mkEvent("iteration_started", { iteration: 2, storyId: "US-001", storyTitle: "Story US-001" }),
    );
    thread = appendEvent(
      thread,
      mkEvent("commit_completed", { storyId: "US-001", success: false }),
    );
    await Deno.writeTextFile(`${ralphDir}/thread.json`, JSON.stringify(thread, null, 2));

    const state = await resumeRalphLoop({
      prd,
      config: cfg,
      worktreePath,
      repoRoot: worktreePath,
      macboxArgs: [],
    });

    assert(state.terminationReason === "human_input", "expected termination at human_input");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("executeQualityGate returns timedOut for hanging gate", async () => {
  const result = await executeQualityGate(
    { name: "hang", cmd: "sleep 2" },
    Deno.cwd(),
    50,
  );
  assert(result.passed === false, "timed out gate should fail");
  assert(result.timedOut === true, "expected timedOut=true");
  assert(typeof result.durationMs === "number", "expected durationMs");
  assert((result.durationMs ?? -1) >= 0, "expected non-negative duration");
});

Deno.test("formatGateFailureSummary includes command and timeout marker", () => {
  const msg = formatGateFailureSummary(
    { name: "typecheck", cmd: "deno check src/main.ts" },
    {
      name: "typecheck",
      exitCode: 124,
      stderr: "gate timed out after 5000ms",
      timedOut: true,
      passed: false,
    },
  );
  assert(msg.includes("typecheck"), "expected gate name");
  assert(msg.includes("timed out"), "expected timeout marker");
  assert(msg.includes("cmd: deno check src/main.ts"), "expected command line");
});

Deno.test("buildFailureArtifactPayload captures agent/phase/gate artifacts for iteration", () => {
  let thread = createThread(mkPrd([mkStory("US-001", 1, false)]), defaultRalphConfig);
  thread = appendEvent(
    thread,
    mkEvent("iteration_started", { iteration: 2, storyId: "US-001", storyTitle: "Story US-001" }),
  );
  thread = appendEvent(
    thread,
    mkEvent("phase_completed", {
      phase: "execute",
      role: "agent_b",
      agent: "codex",
      storyId: "US-001",
      iteration: 2,
      exitCode: 1,
      durationMs: 123,
      stdout: "phase out",
      stderr: "phase err",
    }),
  );
  thread = appendEvent(
    thread,
    mkEvent("agent_completed", {
      storyId: "US-001",
      exitCode: 1,
      durationMs: 77,
      stdout: "agent out",
      stderr: "agent err",
      completionSignal: false,
    }),
  );
  thread = appendEvent(
    thread,
    mkEvent("gate_completed", {
      storyId: "US-001",
      gateIndex: 0,
      result: {
        name: "lint",
        exitCode: 1,
        durationMs: 45,
        stdout: "lint out",
        stderr: "lint err",
        passed: false,
      },
    }),
  );
  thread = appendEvent(
    thread,
    mkEvent("error", { source: "agent_invocation", message: "boom", recoverable: true }),
  );

  const payload = buildFailureArtifactPayload(thread, 2, "US-001", "agent_exit_1");
  assert(payload.iteration === 2, "expected iteration");
  assert(payload.storyId === "US-001", "expected storyId");
  assert(payload.agent?.durationMs === 77, "expected agent duration");
  assert(payload.phases.length === 1, "expected one phase");
  assert(payload.phases[0].durationMs === 123, "expected phase duration");
  assert(payload.gates.length === 1, "expected one gate");
  assert(payload.gates[0].durationMs === 45, "expected gate duration");
  assert(payload.errors.length === 1, "expected one error");
});
