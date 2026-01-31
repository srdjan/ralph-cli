# ralph-cli

Autonomous loop engine for AI agent orchestration (extracted from macbox).

Ralph orchestrates PRD-driven development with quality gates, multi-agent collaboration, and approval workflows.

## Installation

```bash
deno install -A -n ralph https://raw.githubusercontent.com/srdjan/ralph-cli/main/src/main.ts
```

## Usage

Ralph requires [macbox](https://github.com/srdjan/macbox) to be installed.

```bash
# Run Ralph with a PRD file
ralph prd.json --gate "typecheck:deno check src/main.ts"

# Run with a prompt
ralph --prompt "Add a search endpoint to the API"
```

## Features

- PRD-driven development with user stories
- Quality gates (typecheck, test, lint)
- Multi-agent collaboration (brainstorm → plan → execute → AAR)
- Pause/resume capability
- Approval workflows
- Completion signal detection

## License

MIT

