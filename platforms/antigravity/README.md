# Learning Studio for Antigravity

The Antigravity adapter packages the lightweight, **course-free** native
sidecar UI plugin located under `../../plugin/` (~670 KB / ~0.65 MiB portable
tarball; zero bundled courses, media, or labs), combining:

- **Sidecar web UI** (`plugin/sidecars/learning_studio/sidecar.json`):
  - Full **Learning Studio** view (`/`) in the sidebar with 4 top-level
    destinations (`Lecture`, `Gaps & Roadmap`, `Papers`, `Explore`), a `Notes`
    drawer, an always-visible `Companion` button, and a 4-tab `Settings` drawer
    (`Repositories & Sync`, `Agents & Swarm`, `Course Drafts & Contributions`,
    `Prompts`).
  - Compact **Study Companion** view (`/companion`) in the auxiliary pane.
  - Empty-workspace boot (`no_course_mounted: true`) opens on **Explore**
    (**Mount from Git URL…**, **Connect Remote Catalog**, **+ Create Course**);
    **Papers** works standalone immediately with zero courses mounted.
- **Sandbox & runtime** (`sidecar.json`):
  - Requires **Node.js `>=22.21 <23` or `>=24.5`** (so `fetch` honors
    `HTTPS_PROXY` inside the host sandbox; `23.x` and `24.0`–`24.4` lack this).
  - Declares least-privilege `"sandbox": { "allowed_http_hosts":
    ["export.arxiv.org", "arxiv.org", "raw.githubusercontent.com",
    "github.com"] }` (arXiv for optional Paper Reader fetches,
    `raw.githubusercontent.com` for the official remote catalog, and
    `github.com` for mounting official course Git repositories; all other
    outbound HTTP is blocked by default; never enable unrestricted network).
    Add any custom catalog or course Git host explicitly only when needed.
- **Direct MCP server & writer-lock coordination (`plugin/mcp_config.json`):**
  Registers `mcp/server.mjs` (copied from `core/mcp/server.mjs` — **47 tools**,
  **9 resources**, plus 2 resource templates; `update_prompt_override` /
  `reset_prompt_override` are UI-only) directly with Antigravity. Both the
  hosted sidecar and `mcp/server.mjs` participate symmetrically in
  `local/.writer.lock` and `local/.writer.endpoint` (`0600`, loopback-only
  `127.0.0.1` via proxy-bypassing `loopbackRequest`): whichever process starts
  first owns the sole writer lock and publishes its loopback endpoint, and the
  second proxies cleanly to it (with automatic re-election if the writer exits).
- **Scoped agent permissions (`sidecar.json`):**
  - `${PLUGIN_DATA}/learner_repo/inbox` — **fallback write-back channel** when
    MCP tools are unavailable: tutor remediation proposals
    (`inbox/<question_id>.json`) plus Paper Reader and Notes envelopes (copy
    `CONTEXT_JSON.inbox_proposal_path` verbatim — `inbox/<probe_id>.json`,
    `inbox/<request_id>.json`, or `inbox/<note_id>.json`; IDs already carry
    their `PP-`/`PC-`/`N-` prefix), reduced by the single writer as
    `{ paper_id?, notes[], propositions[], sections[], code[] }` even when
    `no_course_mounted: true`.
  - `${PLUGIN_DATA}/authored_courses` — locally authored/forked course repos.
  - `${PLUGIN_DATA}/settings.json` — user settings (parallel swarm workers,
    default Ask agent/model, Git defaults).
- **Portable Agent Skills** (`plugin/skills/*`, **8 skills**, byte-identical to
  `../../skills/`): `learning-companion`, `learning-tutor`, `course-author`, `course-evolve`,
  `book-to-course`, `paper-reader`, `study-notes`, and `nudge`.
- **Always-on routing rule** (`plugin/rules/AGENTS.md`) covering all 8
  `LEARNING_STUDIO_*_V1` protocol markers.

## Studying in chat

Say "let's study", "continue" or "teach me L03" (or `/learn`): the agent follows
`skills/learning-companion/SKILL.md` and runs the lesson in chat, one step at a
time. `/learn <question>` records and answers the question, then offers to carry
on. The browser UI is only needed for local video and lab files, or when you
ask for it.

## Build a portable bundle

```shell
# Multi-platform directory bundle (course-free by default, leak-audited)
bash scripts/build_platforms.sh --target antigravity --out /tmp/ls-dist

# Or reproducible tarball via the plugin packager (~670 KB / ~0.65 MiB, course-free)
bash plugin/package_portable.sh --out /tmp/ls-dist

# Export the standalone flagship course series separately (canonical slug)
bash plugin/package_portable.sh --no-tarball \
  --series-export /tmp/llm-research-engineer-2027
```

Pass `--include-course` to `build_platforms.sh` or `--include-bundled-course`
to `package_portable.sh` only when you explicitly want an offline demo bundle
that embeds the course, media, and labs.

## Install

```shell
bash plugin/install.sh
```

By default `install.sh` installs strictly course-free (pass
`--include-bundled-course` only for an optional offline demo). Then restart
Antigravity (or reload the window) and enable `learning-studio`:

```shell
agy plugin list
agy plugin enable learning-studio
```

Open **Learning Studio** under Extensions in the left sidebar, or launch
**Study Companion** from the toolbar inside any conversation.

## Manifest pointer

See [`manifest.json`](./manifest.json) for machine-readable pointers to
`plugin/plugin.json`, `plugin/sidecars/learning_studio/sidecar.json`,
`core/mcp/server.mjs`, and the bundled skills.
