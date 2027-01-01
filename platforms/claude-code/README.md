# Learning Studio for Claude Code

Self-contained, **course-free** Claude Code plugin bundling:

- `.claude-plugin/plugin.json` — plugin manifest wiring skills, slash commands,
  and `.mcp.json`.
- `.claude-plugin/marketplace.json` — marketplace catalog entry for publishing.
- `.mcp.json` — zero-dependency Node.js stdio MCP 2024-11-05 server
  (`${CLAUDE_PLUGIN_ROOT}/mcp/server.mjs` — **47 tools**, **9 resources**, plus
  2 resource templates).
- `commands/` — `/learn`, `/create-course`, `/evolve-course`,
  `/book-to-course`, `/paper-reader`, `/study-notes`.
- `skills/` — all **8 portable Agent Skills** (`learning-companion`,
  `learning-tutor`,
  `course-author`, `course-evolve`, `book-to-course`, `paper-reader`,
  `study-notes`, `nudge`).
- `engine/` — Learning Studio's shared course-free ESM runtime, web UI, and
  offline parent catalog snapshot (populated when built via
  `scripts/build_platforms.sh`; zero bundled courses, media, or labs by
  default).

## Requirements

- Node.js 22.21 or newer on `PATH`
- `git` on `PATH` (optional; enables the private Git learner repo and course
  authoring repositories)

## Build the self-contained plugin bundle

From the repository root:

```shell
bash scripts/build_platforms.sh --target claude-code --out /tmp/ls-dist
```

This writes a leak-audited, course-free plugin directory at
`/tmp/ls-dist/claude-code`. (Pass `--include-course` only if you explicitly
want an offline demo bundle with the flagship course, media, and labs embedded;
add `--no-media` or `--no-labs` to trim that demo bundle.) On first run with no
course mounted (`no_course_mounted: true`), `/paper-reader` and `/study-notes`
work immediately, and the UI opens on **Explore** so you can mount a course
from Git, connect a remote catalog, or create a new course.

## Install in Claude Code

### From a local built bundle

```shell
claude plugin marketplace add /tmp/ls-dist/claude-code
claude plugin install learning-studio@learning-studio-marketplace
```

### From a published Git repository

```shell
claude plugin marketplace add <owner>/learning-studio-claude-code
claude plugin install learning-studio@learning-studio-marketplace
```

### Configure storage location (optional)

By default the MCP server stores learner data, `settings.json`, and
`authored_courses/` in `~/.learning-studio`. Override it with
`LEARNING_STUDIO_DATA_DIR=/abs/path` in your environment or `.mcp.json`.

## Slash commands

| Command | Purpose |
|---|---|
| `/learn [lecture or question]` | Teach the lesson in chat from where you stopped, or record and answer a question. |
| `/create-course <objective>` | Initialize a new course repo, build & review its concept graph, then author lectures `n` at a time. |
| `/evolve-course <request>` | Branch an existing course, apply updates safely, and push to your fork for a PR. |
| `/book-to-course <book>` | Map book chapters into a new or existing course with original explanations and exact citations. |
| `/paper-reader <arxiv id, url, or question>` | Open and co-read a research paper (standalone or course-linked), probe sections, extract cited propositions, and scaffold reference code. |
| `/study-notes [topic, query, or note]` | List, write, refine, or expand anchored study notes and extract cited propositions via the single-writer ledger. |

## Launching the interactive web UI

Ask Claude to call the `launch_studio_ui` MCP tool (or run `/learn` and ask to
open the UI). It starts a loopback-only, token-protected HTTP server and prints
the Studio and Companion URLs.
