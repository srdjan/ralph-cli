# ralph-cli

Autonomous agent loop engine for PRD-driven development. Extracted from
[macbox](https://github.com/srdjan/macbox).

Ralph iterates over user stories in a PRD, dispatching each to an AI agent running inside a macbox
sandbox. Quality gates run after each iteration. Stories that pass all gates are committed and
marked done. The loop continues until all stories pass or the iteration limit is reached.

## Requirements

- [macbox](https://github.com/srdjan/macbox) installed and on PATH
- [Deno](https://deno.land/) (for running from source)

## Installation

```bash
deno install -A -n ralph https://raw.githubusercontent.com/srdjan/ralph-cli/main/src/main.ts
```

Or compile a standalone binary:

```bash
git clone https://github.com/srdjan/ralph-cli.git
cd ralph-cli
deno task compile
```

## Usage

Ralph takes a positional argument: either a prompt string or a path to a `prd.json` file. By
default, each new non-resume run prunes a small number of stale worktrees (terminally completed runs
older than 14 days, or missing-thread worktrees older than 30 days), and skips any worktree that has
uncommitted changes.

```bash
# Run with a PRD file and quality gates
ralph prd.json --gate "typecheck:deno check src/main.ts" --gate "test:deno test -A"

# Run with a free-form prompt (creates a single-story PRD)
ralph "Add a search endpoint to the API"

# Resume a paused run
ralph --resume --worktree ralph-1
# If prompted for human input, finish your response with '.' on a new line

# Resume latest paused/human-input run automatically
ralph --resume
# If multiple resumable runs exist in a terminal, Ralph prompts you to choose one.

# List resumable runs for the current repo
ralph --list-resumable

# Preview run setup without creating worktrees or running agents
ralph prd.json --dry-run

# With macbox sandbox options
ralph prd.json --preset fullstack-typescript --block-network

# Disable automatic stale worktree pruning for this run
ralph prd.json --no-prune
```

### Flags

```
ralph <prompt|prd.json> [options]

  --gate "name:cmd"         Quality gate (repeatable, comma-separated)
  --max-iterations <n>      Max loop iterations (default: 10)
  --max-failures <n>        Max consecutive failures before requesting human input
  --agent-timeout-ms <n>    Agent subprocess timeout in milliseconds
  --gate-timeout-ms <n>     Quality gate timeout in milliseconds
  --no-commit               Skip auto-commit on story pass
  --require-approval        Require human approval before committing
  --resume                  Resume a previous run (auto-selects latest if no --worktree)
  --list-resumable          List paused/human-input runs for the current repo
  --dry-run                 Preview run setup without side effects
  --no-prune                Disable automatic stale worktree pruning
  --worktree <name>         Named worktree
  --branch <ref>            Git ref for new worktrees (default: HEAD)
  --preset <name>           macbox preset to apply
  --profile <name>          macbox profile(s) to compose
  --cmd <path>              Override agent executable
  --block-network           Disable network in sandbox
  --block-exec              Disable subprocess execution in sandbox
  --repo <path>             Repository path
  --base <path>             Base directory for worktrees
  --json                    Output final state as JSON
                            (suppresses non-JSON stdout during run)
```

### PRD format

```json
{
  "project": "my-project",
  "description": "Project description",
  "userStories": [
    {
      "id": "US-001",
      "title": "Add search endpoint",
      "description": "Create a GET /search endpoint that queries the database",
      "acceptanceCriteria": [
        "Endpoint returns 200 with results",
        "Supports query parameter for search term"
      ],
      "priority": 1
    }
  ]
}
```

## How it works

1. Ralph prunes stale completed/abandoned worktrees (safe, bounded cleanup)
2. Ralph creates a git worktree for isolation
3. Selects the highest-priority incomplete story
4. Builds a structured prompt with story details, progress history, and instructions
5. Calls `macbox --prompt "..." --env "MACBOX_RALPH_ITERATION=1,..." <args>` as a subprocess
6. Runs quality gates against the worktree
7. If all gates pass: commits changes, marks story done, moves to next story
8. If gates fail: retries with failure context in the next iteration
9. Continues until all stories pass, max iterations reached, or human input requested

Phase and gate durations are persisted in `.macbox/ralph/thread.json` and
`.macbox/ralph/state.json`.

Failure diagnostics are written to `.macbox/ralph/artifacts/iteration-*/failure.json` with captured
agent/phase/gate outputs for failed iterations.

### Multi-agent mode

Ralph supports a brainstorm-clarify-plan-execute-AAR pipeline using two agents:

- Agent A: brainstorms, plans, reviews (AAR)
- Agent B: clarifies, executes, incorporates feedback

Configure via PRD config:

```json
{
  "multiAgent": {
    "enabled": true,
    "agentA": "claude",
    "agentB": "codex"
  }
}
```

## Development

```bash
deno task test     # run tests
deno task fmt      # format
deno task lint     # lint
deno task dev      # run from source
```

## License

MIT
