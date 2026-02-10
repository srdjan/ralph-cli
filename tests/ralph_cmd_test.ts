import { assert } from "./testutil.ts";
import { readHumanInputResponse, resolvePositionalInput } from "../src/ralph_cmd.ts";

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
