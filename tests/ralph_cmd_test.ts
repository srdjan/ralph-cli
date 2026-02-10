import { assert } from "./testutil.ts";
import {
  buildDryRunSummary,
  classifyStaleWorktree,
  formatResumableRuns,
  listResumableRuns,
  parseResumeSelectionIndex,
  readHumanInputResponse,
  resolvePositionalInput,
  selectResumeTarget,
} from "../src/ralph_cmd.ts";
import { repoIdForRoot } from "../src/paths.ts";

const textStream = (chunks: ReadonlyArray<string>): ReadableStream<Uint8Array> => {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
      controller.close();
    },
  });
};

Deno.test("resolvePositionalInput returns prompt for non-json positional input", async () => {
  const resolved = await resolvePositionalInput("Add a search endpoint", "/tmp/wt", "/tmp");
  assert(resolved.kind === "prompt", "expected prompt kind");
  if (resolved.kind === "prompt") {
    assert(resolved.prompt === "Add a search endpoint", "expected exact prompt");
  }
});

Deno.test("resolvePositionalInput resolves json file in cwd", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "ralph-positional-json-" });
  try {
    const file = `${tmp}/prd.json`;
    await Deno.writeTextFile(file, '{"project":"x","userStories":[{"title":"t"}]}');
    const resolved = await resolvePositionalInput("prd.json", `${tmp}/wt`, tmp);
    assert(resolved.kind === "prd_file", "expected prd_file kind");
    if (resolved.kind === "prd_file") {
      assert(resolved.sourcePath === file, "expected cwd prd.json path");
    }
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("resolvePositionalInput throws when json path is missing", async () => {
  let threw = false;
  try {
    await resolvePositionalInput("missing.json", "/tmp/wt", "/tmp");
  } catch (err) {
    threw = true;
    const msg = err instanceof Error ? err.message : String(err);
    assert(msg.includes("PRD file not found"), "expected not-found message");
  }
  assert(threw, "expected missing json to throw");
});

Deno.test("readHumanInputResponse reads multiline input until '.' terminator", async () => {
  const response = await readHumanInputResponse(
    textStream(["Line one\n", "Line two\n.\n", "Ignored tail\n"]),
  );
  assert(response === "Line one\nLine two", "expected multiline response");
});

Deno.test("readHumanInputResponse falls back to EOF when no terminator line", async () => {
  const response = await readHumanInputResponse(textStream(["Single line response"]));
  assert(response === "Single line response", "expected EOF-based response");
});

Deno.test("listResumableRuns returns paused and human-input worktrees", async () => {
  const base = await Deno.makeTempDir({ prefix: "ralph-list-resumable-" });
  const repoRoot = "/tmp/example-repo";
  const repoId = await repoIdForRoot(repoRoot);
  const repoWorktrees = `${base}/worktrees/${repoId}`;

  const writeThread = async (name: string, thread: unknown) => {
    const ralphDir = `${repoWorktrees}/${name}/.macbox/ralph`;
    await Deno.mkdir(ralphDir, { recursive: true });
    await Deno.writeTextFile(`${ralphDir}/thread.json`, JSON.stringify(thread, null, 2));
  };

  try {
    await writeThread("ralph-1", {
      schema: "macbox.ralph.thread.v1",
      events: [
        { type: "thread_started", timestamp: "2026-02-10T10:00:00.000Z", data: {} },
        {
          type: "thread_completed",
          timestamp: "2026-02-10T10:01:00.000Z",
          data: { reason: "paused" },
        },
      ],
    });
    await writeThread("ralph-2", {
      schema: "macbox.ralph.thread.v1",
      events: [
        { type: "thread_started", timestamp: "2026-02-10T10:00:00.000Z", data: {} },
        {
          type: "human_input_requested",
          timestamp: "2026-02-10T10:02:00.000Z",
          data: { reason: "Need API choice", context: "Choose provider" },
        },
        {
          type: "thread_completed",
          timestamp: "2026-02-10T10:03:00.000Z",
          data: { reason: "human_input" },
        },
      ],
    });
    await writeThread("ralph-3", {
      schema: "macbox.ralph.thread.v1",
      events: [
        { type: "thread_started", timestamp: "2026-02-10T10:00:00.000Z", data: {} },
        {
          type: "thread_completed",
          timestamp: "2026-02-10T10:04:00.000Z",
          data: { reason: "all_passed" },
        },
      ],
    });

    const runs = await listResumableRuns(base, repoRoot);
    assert(runs.length === 2, "expected 2 resumable runs");
    assert(runs[0].worktreeName === "ralph-2", "expected newest run first");
    assert(runs[0].reason === "human_input", "expected human_input reason");
    assert(runs[0].humanInputReason === "Need API choice", "expected human input reason");
    assert(runs[1].worktreeName === "ralph-1", "expected paused run second");
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("formatResumableRuns renders human input details", () => {
  const output = formatResumableRuns([
    {
      worktreeName: "ralph-9",
      worktreePath: "/tmp/wt",
      reason: "human_input",
      updatedAt: "2026-02-10T11:00:00.000Z",
      humanInputReason: "Need architecture decision",
      humanInputContext: "Two valid options",
    },
  ]);
  assert(output.includes("ralph-9"), "expected worktree name");
  assert(output.includes("Need architecture decision"), "expected input reason");
  assert(output.includes("Two valid options"), "expected input context");
});

Deno.test("buildDryRunSummary captures preview metadata", () => {
  const summary = buildDryRunSummary({
    resume: true,
    worktreeName: "ralph-5",
    worktreePath: "/tmp/worktree/ralph-5",
    stories: 3,
    maxIterations: 12,
    gateNames: ["lint", "test"],
    agentTimeoutMs: 1000,
    gateTimeoutMs: 2000,
    prdCopyPath: "/tmp/worktree/ralph-5/prd.json",
  });
  assert(summary.mode === "dry-run", "expected dry-run mode");
  assert(summary.action === "resume", "expected resume action");
  assert(summary.gates.length === 2, "expected gate names");
  assert(summary.prdCopyPath?.endsWith("/prd.json"), "expected prd copy path");
});

Deno.test("selectResumeTarget chooses explicit worktree when provided", () => {
  const target = selectResumeTarget("ralph-42", []);
  assert(target.worktreeName === "ralph-42", "expected explicit worktree");
  assert(target.autoSelected === false, "expected explicit selection");
});

Deno.test("selectResumeTarget auto-selects latest resumable run", () => {
  const target = selectResumeTarget(undefined, [
    {
      worktreeName: "ralph-8",
      worktreePath: "/tmp/r8",
      reason: "human_input",
      updatedAt: "2026-02-10T12:00:00.000Z",
    },
    {
      worktreeName: "ralph-7",
      worktreePath: "/tmp/r7",
      reason: "paused",
      updatedAt: "2026-02-10T11:00:00.000Z",
    },
  ]);
  assert(target.worktreeName === "ralph-8", "expected first resumable worktree");
  assert(target.autoSelected, "expected auto selection");
  assert(target.reason === "human_input", "expected selected reason");
});

Deno.test("selectResumeTarget honors explicit selected index", () => {
  const target = selectResumeTarget(undefined, [
    {
      worktreeName: "ralph-9",
      worktreePath: "/tmp/r9",
      reason: "paused",
      updatedAt: "2026-02-10T11:00:00.000Z",
    },
    {
      worktreeName: "ralph-10",
      worktreePath: "/tmp/r10",
      reason: "human_input",
      updatedAt: "2026-02-10T12:00:00.000Z",
    },
  ], 1);
  assert(target.worktreeName === "ralph-10", "expected second resumable worktree");
  assert(target.autoSelected === false, "expected explicit selection path");
});

Deno.test("selectResumeTarget throws when no resumable runs exist", () => {
  let threw = false;
  try {
    selectResumeTarget(undefined, []);
  } catch (err) {
    threw = true;
    const msg = err instanceof Error ? err.message : String(err);
    assert(msg.includes("no resumable runs found"), "expected helpful error message");
  }
  assert(threw, "expected error when no resumable runs exist");
});

Deno.test("parseResumeSelectionIndex uses default when empty", () => {
  const idx = parseResumeSelectionIndex("", 3);
  assert(idx === 0, "expected default first run");
});

Deno.test("parseResumeSelectionIndex parses 1-based choices", () => {
  const idx = parseResumeSelectionIndex("2", 3);
  assert(idx === 1, "expected second index");
});

Deno.test("parseResumeSelectionIndex rejects out-of-range values", () => {
  const idx = parseResumeSelectionIndex("9", 3);
  assert(idx === null, "expected null for invalid choice");
});

Deno.test("classifyStaleWorktree marks old terminal completion as prunable", () => {
  const nowMs = Date.parse("2026-02-10T12:00:00.000Z");
  const classification = classifyStaleWorktree({
    thread: {
      schema: "macbox.ralph.thread.v1",
      events: [
        { type: "thread_started", timestamp: "2026-01-01T00:00:00.000Z", data: {} },
        {
          type: "thread_completed",
          timestamp: "2026-01-20T00:00:00.000Z",
          data: { reason: "all_passed" },
        },
      ],
    },
    nowMs,
    completedMaxAgeMs: 14 * 24 * 60 * 60 * 1000,
    abandonedMaxAgeMs: 30 * 24 * 60 * 60 * 1000,
  });
  assert(classification?.category === "completed", "expected completed prune classification");
  assert(classification?.reason === "all_passed", "expected completion reason");
});

Deno.test("classifyStaleWorktree keeps human-input completed runs", () => {
  const nowMs = Date.parse("2026-02-10T12:00:00.000Z");
  const classification = classifyStaleWorktree({
    thread: {
      schema: "macbox.ralph.thread.v1",
      events: [
        { type: "thread_started", timestamp: "2026-01-01T00:00:00.000Z", data: {} },
        {
          type: "thread_completed",
          timestamp: "2026-01-01T00:01:00.000Z",
          data: { reason: "human_input" },
        },
      ],
    },
    nowMs,
    completedMaxAgeMs: 14 * 24 * 60 * 60 * 1000,
    abandonedMaxAgeMs: 30 * 24 * 60 * 60 * 1000,
  });
  assert(classification === null, "expected non-prunable human-input run");
});

Deno.test("classifyStaleWorktree marks old missing-thread worktree as abandoned", () => {
  const nowMs = Date.parse("2026-02-10T12:00:00.000Z");
  const classification = classifyStaleWorktree({
    thread: null,
    worktreeUpdatedAt: "2025-12-01T00:00:00.000Z",
    nowMs,
    completedMaxAgeMs: 14 * 24 * 60 * 60 * 1000,
    abandonedMaxAgeMs: 30 * 24 * 60 * 60 * 1000,
  });
  assert(classification?.category === "abandoned", "expected abandoned prune classification");
  assert(classification?.reason === "missing_thread", "expected missing_thread reason");
});
