# Learning Studio

A **multi-platform, Git-native adaptive learning studio** for studying deeply
authored technical courses, diagnosing prerequisite gaps deterministically,
creating new courses from learning objectives or books in parallel, and
evolving existing courses through Git branches and pull requests.

Runs with **zero npm dependencies** on Node.js 22.21+ and connects cleanly to
**Antigravity**, **Claude Code**, **VS Code**, **Zed**, and **ChatGPT / OpenAI
Codex** via a shared **Model Context Protocol (MCP 2024-11-05)** server and
portable **Agent Skills (`SKILL.md`)**.

- **Plugin & Platform Repository:** https://github.com/learning-studio-app/learning-studio
- **Parent Course Catalog Repository:** https://github.com/learning-studio-app/catalog
  (raw HTTPS catalog URL: `https://raw.githubusercontent.com/learning-studio-app/catalog/main/catalog.json`)
- **Flagship Course Repository (`llm-research-engineer-2027`):** https://github.com/learning-studio-app/course-llm-research-engineer

## Repository architecture

Courses live **strictly outside `plugin/`**. By default, `plugin/` and all five
platform adapters build as lightweight, **course-free** packages (~670 KB /
~0.65 MiB portable tarball; zero bundled courses, media, or labs) that mount courses from
their own Git repositories as submodules.

```text
learning-studio/
├── COPYRIGHT.md                 # Root attribution & reviewer sign-off notice
│                                # (books, 48 arXiv/venue papers, docs/repos, videos)
├── core/
│   └── mcp/
│       ├── server.mjs           # Zero-dep stdio MCP 2024-11-05 server (47 tools, 9 resources)
│       └── server.test.mjs      # Stdio JSON-RPC round-trip tests
├── skills/                      # Canonical portable Agent Skills (8 SKILL.md skills)
│   ├── learning-companion/      # Teaches a lesson in chat, one step at a time
│   ├── nudge/                   # When and how to suggest (from learning-studio-core)
│   ├── learning-tutor/          # Pinned-question tutoring & remediation proposals
│   ├── course-author/           # Objective -> graph review -> n-way swarm build
│   ├── course-evolve/           # Branch-based course updates & fork/PR workflow
│   ├── book-to-course/          # Books -> new/merged courses (original prose + citations)
│   ├── paper-reader/            # Research paper co-reading, probing & code scaffolds
│   └── study-notes/             # Human & LLM-directed anchored study notes
├── courses/
│   └── llm-research-engineer-2027/  # Standalone flagship course series (outside plugin/)
│       ├── course.json          # Manifest, phases, lecture index, gap policy
│       ├── concept_graph.json   # 71-concept DAG + 77 cited propositions (119 premise edges)
│       ├── source_catalog.json  # Verified source inventory (264 entries; 191 used)
│       ├── COPYRIGHT.md         # Course-scoped attribution copy (identical to root)
│       ├── lectures/            # L01.json .. L24.json (24 full authored lectures)
│       ├── schemas/             # 10 Draft 2020-12 JSON Schemas
│       ├── examples/            # Reference fixtures & 47 gap-engine conformance vectors
│       └── media/               # 25 narrated Manim MP4s & 26 technical PNG diagrams
├── labs/                        # 24 runnable JAX labs (lecture_01 .. lecture_24;
│                                # paired with the series on --series-export)
├── catalog_repo/                # Standalone parent course catalog repository
│   ├── catalog.json             # Excerpts, preview graphs & hosted course git_url
│   ├── schemas/catalog.schema.json
│   └── README.md
├── platforms/                   # Thin, course-free publishing adapters for each host
│   ├── antigravity/             # Manifest pointer & docs for plugin/
│   ├── claude-code/             # .claude-plugin/, .mcp.json, 6 slash commands
│   ├── vscode/                  # Webview views, MCP provider, @learning-studio chat
│   ├── zed/                     # extension.toml, Cargo.toml, src/lib.rs (context server)
│   └── chatgpt-codex/           # .codex-plugin/, .mcp.json, AGENTS.md, openapi.yaml
├── plugin/                      # Lightweight, course-free Antigravity plugin & shared engine
│   ├── plugin.json              # Plugin manifest
│   ├── mcp_config.json          # Registers mcp/server.mjs directly in Antigravity
│   ├── install.sh               # Local installer (course-free default; dynamic skills + MCP)
│   ├── package_portable.sh      # Reproducible tarball (~670 KB / ~0.65 MiB) & series/catalog/MCP export
│   ├── rules/AGENTS.md          # Always-on routing rule for all 8 LEARNING_STUDIO_*_V1 markers
│   ├── skills/                  # Byte-identical copy of the 8 portable Agent Skills
│   └── sidecars/learning_studio/
│       ├── main.mjs             # SidecarApp & --standalone loopback entry point
│       ├── sidecar.json         # UI views & scoped ${PLUGIN_DATA} agent grants
│       ├── lib/                 # Workspace, Studio, gap engine, FSRS, probe,
│       │                        # propositions, prompt overrides, notes, paper reader,
│       │                        # reducer, Git, catalog, settings, authoring, routes
│       ├── public/              # Interactive Studio & Companion web UI
│       ├── catalog/             # Offline parent catalog snapshot (byte-identical to catalog_repo)
│       └── test/                # Node test suite (incl. small synthetic test/fixtures/)
├── docs/specs/                  # Architecture, gap engine, UX & authoring specs
└── scripts/
    └── build_platforms.sh       # Unified leak-audited multi-platform bundler (course-free default)
```

## Core design

- **Three-repository Git model** (offline-first, no account required):
  1. **Parent catalog (`catalog.json`)** — course excerpts and preview concept
     graphs only.
  2. **Course series repos** — immutable, versioned courses mounted read-only
     as Git submodules (`courses/<series_id>/`).
  3. **Private learner repo (`learner_repo/`)** — progress, append-only gap
     journal, and non-destructive overlays (`overlays/<series_id>/`, including
     standalone `SUP-*` supplemental lessons).
- **Deterministic contrast gap engine**: compares lecture tier `T_lec` against
  concept tier `T_concept`, probe weight, and prior mastery evidence to inject
  inline bridges, check questions, warm-ups, or `insert_lesson` supplemental
  lessons without editing the authoritative base course. Learning Studio is
  the sole writer of learner state (transactional WAL + single-writer lock).
- **Course authoring, book-to-course & evolution**:
  - New and forked courses live as independent local Git repositories under
    `<data_dir>/authored_courses/<slug>/`.
  - User preferences (concurrent `parallel_workers` `1`–`8`, default Ask
    agent/model, Git defaults) live in `<data_dir>/settings.json` (never
    committed to Git).
  - Human-in-the-loop concept-graph review precedes parallel `n`-at-a-time
    lecture authoring.
  - Course evolution works on a clean contribution branch
    (`course-edit/<slug>-...`) preserving `upstream` and targeting the user's
    `origin` fork for pull requests.
- **Empty-workspace boot & zero-course Git restore**:
  - When no course is mounted (`no_course_mounted: true`), Studio opens cleanly
    on **Explore** (with **Mount from Git URL…**, **Connect Remote Catalog**,
    and **+ Create Course**), while **Papers** and **Notes** work standalone
    immediately.
  - On a fresh course-free machine whose local repo contains only its single
    bootstrap commit (`Initialise private learner repository`), syncing an
    existing remote private learner repo restores **learner-only** backups
    (notes, standalone propositions, papers, and state/overlays with no
    `.gitmodules` or mounted course submodules) cleanly (single-device restore;
    diverged histories are never merged). Backups that register mounted courses
    return `409 course_pin_unavailable` with manual verification steps so no
    external course URL is followed silently.
- **Learning Studio v2 interface**:
  - **4 top-level destinations**: `Lecture`, `Gaps & Roadmap`, `Papers`, and
    `Explore`, plus a topbar `Notes` drawer, an always-visible `Companion`
    button, and a 4-tab `Settings` drawer (`Repositories & Sync`,
    `Agents & Swarm`, `Course Drafts & Contributions`, `Prompts`).
- **Immersive Research Paper Reader (`Papers`)**:
  - Dual entry from course paper segments/references/proposition citations OR
    standalone via arXiv ID/URL, HTTPS PDF URL, or local `.pdf` upload.
  - Embedded PDF viewer fed by authenticated `POST /api/papers/pdf` -> Blob URL
    (binary PDFs live strictly outside Git under `local/papers/<id>.pdf`,
    mode `0600`, max 50 MiB, `%PDF-` magic check, per-hop DNS SSRF guard).
  - 4-tab expert sidebar: **Probe** (6 focus chips + gap/mastery-aware
    `LEARNING_STUDIO_PAPER_PROBE_V1`), **Notes & Propositions**,
    **Implement & Code** (`learner_repo/papers/<id>/code/` +
    `LEARNING_STUDIO_PAPER_CODE_V1`; zero sidecar code execution), and
    **Related Papers** (plus `Copy COPYRIGHT.md row`).
- **Human & LLM-directed notes, propositions, gates, FSRS, probe & prompts**:
  - **Study notes** (`learner_repo/notes/<scope>.jsonl`, generic commit
    subjects, zero learner text) anchored to lecture/segment/concept/proposition/paper,
    written directly or directed to an agent via `LEARNING_STUDIO_NOTE_V1`,
    exportable as Markdown.
  - **Cited propositions** (`state/<series>/propositions.jsonl` and
    `propositions/standalone.jsonl`, plus `learner_state.proposition_mastery`)
    record atomic claims, acyclic premise chains, and concrete paper sections,
    with `analyzePropositionGap` / `findBrokenPremises` and tutor
    `detected_propositions[]` / `proposed_propositions[]`.
  - **Prediction-before-explanation gates** lock explanation/media until
    committed or skipped, with side-by-side comparison and Ask pre-fill.
  - **Upfront adaptive diagnostic probe** (`lib/probe.mjs`, duplicate/out-of-scope
    protected), optional **confidence** (`low` / `medium` / `high`) +
    **think-out-loud** reasoning (`confidenceAdjustedAlpha` EMA +
    high-confidence misconception callouts), and zero-dep **FSRS v5**
    (`lib/fsrs.mjs`) un-cued review deck in **Gaps & Roadmap**.
  - **Versioned prompt persona overrides** in **Settings → Prompts** (7 roles,
    unified line diff, revert, reset, `0600` machine-local under
    `prompt_overrides/<role>.json` outside Git, spoof-sanitized, immutable
    protocol envelope).
- **Standalone flagship course**: *LLM Research Engineer 2027*
  (`courses/llm-research-engineer-2027/`, outside `plugin/`) — 24 two-hour
  lectures across 6 phases (547 segments, 48 core hours + 20 h 55 min
  designated homework), a 71-concept prerequisite DAG (133 edges), **77 cited
  propositions** (0 cycles, 119 premise edges, 121 citations with concrete paper
  sections verified in the v2 citation audit across all 48 papers), **64
  prediction-before-explanation gates** (2–3 per lecture), 96 runnable JAX
  exercises (`labs/lecture_01/`–`labs/lecture_24/`), 240 MCQs, 25 narrated
  Manim animations, 26 technical diagrams, and `source_catalog.json` +
  `COPYRIGHT.md`. Export with `plugin/package_portable.sh --series-export`
  using the canonical slug `llm-research-engineer-2027`.

## Build all platform bundles

```shell
# Course-free platform bundles (default)
bash scripts/build_platforms.sh --out /tmp/learning-studio-dist --target all

# Optional: reproducible course-free Antigravity tarball (~670 KB / ~0.65 MiB) + standalone exports
bash plugin/package_portable.sh \
  --out /tmp/learning-studio-dist \
  --series-export /tmp/llm-research-engineer-2027 \
  --catalog-export /tmp/learning-studio-catalog
```

Pass `--target antigravity|claude-code|vscode|zed|chatgpt-codex` to build a
single target. Every bundle includes the shared course-free engine,
`mcp/server.mjs`, the offline parent catalog snapshot, and all 8 portable
skills, and is checked by the zero-internal-leak audit before being written.
Pass `--include-course` to `build_platforms.sh` (with optional `--no-media` /
`--no-labs`) or `--include-bundled-course` to `plugin/package_portable.sh` /
`plugin/install.sh` **only** when you explicitly want an offline demo bundle
with the flagship course embedded.

## Platform quickstarts

### 1. Antigravity

```shell
bash plugin/install.sh
agy plugin enable learning-studio
```

Open **Learning Studio** from Extensions in the sidebar, or click **Companion**
inside the Studio top bar / conversation toolbar. See
[platforms/antigravity/README.md](platforms/antigravity/README.md).

### 2. Claude Code

```shell
bash scripts/build_platforms.sh --target claude-code --out /tmp/ls-dist
claude plugin marketplace add /tmp/ls-dist/claude-code
claude plugin install learning-studio@learning-studio-marketplace
```

Use `/learn`, `/create-course`, `/evolve-course`, `/book-to-course`,
`/paper-reader`, and `/study-notes`, or ask Claude to run `launch_studio_ui`.
See [platforms/claude-code/README.md](platforms/claude-code/README.md).

### 3. VS Code

```shell
bash scripts/build_platforms.sh --target vscode --out /tmp/ls-dist
cd /tmp/ls-dist/vscode && npx @vscode/vsce package
code --install-extension learning-studio-1.0.0.vsix
```

Provides the **Learning Studio** Activity Bar container (Studio & Companion
webviews), the `learningStudio.mcp` server provider, `learningStudio.*`
settings, and `@learning-studio` in Chat. See
[platforms/vscode/README.md](platforms/vscode/README.md).

### 4. Zed

```shell
bash scripts/build_platforms.sh --target zed --out /tmp/ls-dist
```

In Zed, run **zed: install dev extension** and choose `/tmp/ls-dist/zed` (or
register `node /tmp/ls-dist/zed/mcp/server.mjs` directly under
`context_servers` in `settings.json`). See
[platforms/zed/README.md](platforms/zed/README.md).

### 5. ChatGPT & OpenAI Codex

```shell
bash scripts/build_platforms.sh --target chatgpt-codex --out /tmp/ls-dist
```

- **Codex CLI / Desktop**: register `/tmp/ls-dist/chatgpt-codex/mcp/server.mjs`
  in `~/.codex/config.toml` and load the bundled `AGENTS.md` + `skills/`.
- **ChatGPT Actions / Connectors**: start the standalone local server and
  import `platforms/chatgpt-codex/openapi.yaml` using `X-Sidecar-Token` header
  authentication.

See [platforms/chatgpt-codex/README.md](platforms/chatgpt-codex/README.md).

## Shared MCP server (`core/mcp/server.mjs`)

Any MCP-compatible client (Claude Code, VS Code, Zed, Cursor, Codex, etc.) can
run:

```shell
node core/mcp/server.mjs --data-dir "$HOME/.learning-studio"
```

Exposes **47 tools**, **9 static resources**, and **2 resource templates**
(covering all **7** portable skills) over stdio MCP `2024-11-05`:

- **Learning loop & review (13):** `learning_studio_status`,
  `get_current_lecture`, `get_next_step`, `submit_quiz_answer`, `update_progress`, `record_question`, `submit_remediation_proposal`,
  `get_due_reviews`, `start_diagnostic_probe`, `submit_probe_answer`,
  `list_propositions`, `upsert_proposition`, `launch_studio_ui`.
- **Notes (3):** `list_notes`, `save_note`, `delete_note`.
- **Research paper reader (9):** `open_paper`, `list_papers`, `get_paper`,
  `update_paper`, `probe_paper`, `list_paper_code`, `read_paper_code`,
  `save_paper_code`, `request_paper_code_scaffold`.
- **Settings & prompt overrides (5):** `get_settings`, `update_settings`,
  `get_prompt_overrides` (read-only); `update_prompt_override` and
  `reset_prompt_override` are UI-only (`Settings → Prompts`) and return
  `403 ui_only_operation` over MCP.
- **Authoring & evolution (6):** `create_course_draft`, `add_graph_comment`,
  `approve_concept_graph`, `evolve_course`, `configure_course_remotes`,
  `push_course_branch`.
- **Resources (9 + templates):** `learning-studio://status`, `course`,
  `concept-graph`, `settings`, `drafts`, `propositions`, `notes`, `papers`,
  `prompt-overrides` (plus `learning-studio://skill/<name>` and templates
  `learning-studio://lecture/{lecture_id}`,
  `learning-studio://skill/{skill_name}`).

## Standalone web UI preview

```shell
# Course-free preview (boots on Explore; Papers & Notes work immediately)
cd plugin/sidecars/learning_studio
node main.mjs --standalone --simulate-tutor

# Preview with the flagship course loaded from courses/
node main.mjs --standalone --simulate-tutor \
  --curriculum-dir=../../../courses/llm-research-engineer-2027 \
  --media-dir=../../../courses/llm-research-engineer-2027/media \
  --series-id=llm-research-engineer-2027
```

## Tests

```shell
# Core sidecar & authoring suite
node plugin/sidecars/learning_studio/test/run_all.mjs

# MCP server stdio round-trip suite
node core/mcp/server.test.mjs
```

## Specifications

See [`docs/specs/`](docs/specs/) for the full design documents:

- `01_platform_architecture_and_git_model.md`
- `02_adaptive_gap_engine_and_overlays.md`
- `03_ux_and_interaction_spec.md`
- `04_course_authoring_and_2027_llm_spec.md`
