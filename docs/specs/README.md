# Learning Studio Platform Specifications

This directory holds the authoritative, portable technical specifications for the **Learning Studio** platform and **Antigravity Learning Studio** plugin (version `1.0.0`, v2 capabilities and course-outside-plugin architecture). Every contract, route, threshold, file layout, and interaction rule matches the implemented sidecar, MCP server, host integration, and curriculum schemas.

## Specification Index

| Document | Scope |
|---|---|
| [01_platform_architecture_and_git_model.md](01_platform_architecture_and_git_model.md) | Course-outside-plugin layout (~670 KB / ~0.65 MiB course-free plugin tarball, optional `--include-bundled-course` / `--include-course` demo flag), plugin and sidecar manifests, installer and packager safety rules, host/standalone lifecycles, empty-workspace (`no_course_mounted: true`) boot, `window.sidecar` bridge, 3-repository Git model with zero-course 1-commit bootstrap restore, fenced writer lock, WAL storage, client refresh contract, 60 authenticated `POST` routes + 7 public `GET` routes (including the YouTube Error 153 `/yt-embed` relay and binary `POST /api/papers/pdf`), 33-tool / 9-resource stdio MCP server, all 8 protocol markers, and security/SSRF/privacy invariants. |
| [02_adaptive_gap_engine_and_overlays.md](02_adaptive_gap_engine_and_overlays.md) | Prerequisite concept DAG (Tiers 1–5), contrast-based gap detection and op planning, diagnostic frontier BFS, confidence-weighted mastery EMA & high-confidence misconception callouts, cited proposition-level knowledge graph (`propositions.jsonl`, `analyzePropositionGap`, `findBrokenPremises`, `detected_propositions[]` / `proposed_propositions[]`), upfront adaptive diagnostic probe (`lib/probe.mjs`), FSRS v5 spaced repetition (`lib/fsrs.mjs`), two-stage single-writer inbox reducer, per-lecture overlays, and local-agent supplemental lessons (`insert_lesson`). |
| [03_ux_and_interaction_spec.md](03_ux_and_interaction_spec.md) | UX and interaction contract (Items 1–11, Item 12 NO-GO, plus v2 additions): 4-destination navigation (`Lecture`, `Gaps & Roadmap`, `Papers`, `Explore`), empty-workspace boot, topbar `Notes` drawer, always-visible `Companion` button, 4-tab `Settings` drawer (`Repositories & Sync`, `Agents & Swarm`, `Course Drafts & Contributions`, `Prompts`), single sequential lecture flow across all 9 step kinds plus prediction-before-explanation gates, the Immersive Research Paper Reader, YouTube Error 153 `/yt-embed` relay, confidence + think-out-loud quiz UX, FSRS review deck, diagnostic probe card, and responsive breakpoints. |
| [04_course_authoring_and_2027_llm_spec.md](04_course_authoring_and_2027_llm_spec.md) | Authoritative standalone course series repository contract (`courses/llm-research-engineer-2027/`, outside `plugin/`), 10 JSON Schemas, the 24-lecture *LLM Research Engineer 2027* JAX-first curriculum across 6 phases (547 segments, 48 core hours + 20 h 55 min designated homework, 96 runnable JAX exercises across `labs/lecture_01..24/`, 240 MCQs, 60 cited propositions, 64 prediction gates), `source_catalog.json` & `COPYRIGHT.md` verification rules, Manim and diagram media standards, and dual-environment portable JAX lab conventions (`jax>=0.9.0`). |

## Core Design Principles

1. **Three-Repository Boundary (Courses Outside `plugin/`)**
   - **Parent Catalog Repository** (`catalog_repo/`) — a single small `catalog.json` listing course series, excerpts, lecture counts, Git URLs (`null` until hosted), and concept-graph previews. Contains no lessons, no learner state, and no credentials. A byte-identical offline snapshot ships inside the plugin.
   - **Authoritative Course Series Repository** (`courses/<series_id>/`) — one immutable Git repository per course series, stored **outside `plugin/`** and mounted inside the learner's repository as a pinned Git submodule (`courses/<series_id>/`). Course updates advance the pin only when the learner requests it and only after validation succeeds.
   - **Private Learner Repository** — a local Git repository (`learner_repo/`, branch `main`) holding per-series state, the append-only gap journal, per-lecture overlays, supplemental lessons, cited propositions (`state/<series>/propositions.jsonl` and `propositions/standalone.jsonl`), study notes (`notes/<scope>.jsonl`), and paper metadata/code (`papers/<id>/paper.json`, `papers/<id>/code/`). Binary PDFs (`local/papers/<id>.pdf`) and prompt persona overrides (`prompt_overrides/<role>.json`) stay strictly outside Git. Never committed to the course repo; synced to a learner-chosen private `https://` origin only on explicit user action.
2. **Authoritative Base vs. Private Adaptive Overlay**
   - Base lectures (`L01`–`L24`) and the concept DAG are strictly read-only at runtime.
   - All in-lecture adaptations (`overlays/<series_id>/LXX.overlay.json`) and standalone agent-authored supplemental lessons (`overlays/<series_id>/course.overlay.json` and `overlays/<series_id>/lessons/<lesson_id>.json`) live inside the private learner repository.
   - Authoritative base lecture numbering (`L01`–`L24`) and segment numbering are never rewritten or shifted by overlays or supplemental lessons. Toggling **Base | Personalized** shows the exact distinction.
3. **Single-Writer Sovereignty**
   - The host agent has filesystem access only to `${PLUGIN_DATA}/learner_repo/inbox` (remediation proposals), `${PLUGIN_DATA}/authored_courses` (locally authored/forked course repos), and `${PLUGIN_DATA}/settings.json`.
   - The sidecar is the sole writer of `learner_state.json`, `gap_journal.jsonl`, `overlays/`, `propositions/`, `notes/`, and `papers/`. It re-derives tiers, relations, `contrast_delta`, `gap_score`, severity, IDs, sequence numbers, and caps from the immutable curriculum. Agent-supplied scoring fields are rejected.
4. **Local-First, Frozen-Pin Question Flow**
   - The host owns the conversation; Learning Studio owns the pinned snapshot.
   - Clicking **Ask about this** freezes a visible snapshot before sending. **Ask & save** commits the local `Q-…` record and provisional analysis first, then hands `LEARNING_STUDIO_ASK_V1` to a course-scoped host conversation. Ordinary chat follow-ups remain untracked.
5. **Zero-Infrastructure Portability**
   - Pure Node.js `>=22.21` ESM with built-in `node:*` modules only — no npm packages, no database server, no cloud account, and no required network access (Node `>=22.21` ensures `fetch` honors `HTTPS_PROXY` inside a host sandbox).
   - Ships **course-free** by default (~670 KB tarball); boots cleanly with `no_course_mounted: true` (opening **Explore**, with **Papers** and **Notes** usable immediately) and supports an optional offline-demo flag (`--include-bundled-course` / `--include-course`) that seeds a reproducible local bare copy (`seeds/<series_id>.git`). Falls back cleanly to plain files when `git` is unavailable.
   - Ships with a least-privilege sandbox (`"sandbox": { "allowed_http_hosts": ["export.arxiv.org", "arxiv.org", "raw.githubusercontent.com", "github.com"] }`), zero other outbound HTTP unless explicitly configured, and deterministic portable archive packaging (`package_portable.sh`).
   - Names no specific host product: the pane's copy is host-neutral, and packaging refuses to produce a bundle, series export or catalog export that still contains a host-internal name or path.
6. **Honest About What Ships**
   - Every exercise declares `starter_status`. A `bundled_runnable` exercise has its files in `labs/lecture_NN/`; a `guided_spec` exercise ships none and says so on its card. The pane shows a lab folder and a test command only for a folder that exists for that lecture.

## Compliance Verification Commands

Run from the plugin repository root (`plugin/`):

```shell
# 1. Full sidecar automated test suite (gap engine, 47 conformance vectors,
#    two-stage reducer, WAL crash recovery and writer lock, Git repo, catalog,
#    supplemental lessons, JSON Schemas, course conformance, v2 pedagogy,
#    notes & paper reader, UI contract, HTTP API, and real Sidecar SDK integration
#    when SIDECAR_SDK_REGISTER is set).
cd sidecars/learning_studio
node test/run_all.mjs          # or: node --test test/

# 1b. Stdio MCP server round-trip tests (from repository root).
node core/mcp/server.test.mjs

# 2. Shell script syntax checks.
bash -n install.sh && bash -n package_portable.sh

# 3. Course-free portable tarball (~670 KB / ~0.65 MiB) + reproducible standalone exports
#    (canonical slug llm-research-engineer-2027). Packaging audits everything
#    it stages and fails, writing nothing, if a file still names a
#    host-internal product, path, or build environment.
bash package_portable.sh \
  --out /tmp/learning-studio-dist \
  --series-export /tmp/learning-studio-series \
  --catalog-export /tmp/learning-studio-catalog

# 4. Verify bundle integrity checksums.
(cd /tmp/learning-studio-dist && sha256sum -c learning-studio-portable-1.0.0.tar.gz.sha256)

# 5. Standalone local preview (loopback only, synthetic disposable data).
cd sidecars/learning_studio
node main.mjs --standalone --simulate-tutor
```

Validate the parent catalog against its JSON Schema (Draft 2020-12) from the exported catalog directory (Python 3.9+ with `jsonschema` 4.18+): see the validation snippet in `catalog_repo/README.md` or Section 3 of [04_course_authoring_and_2027_llm_spec.md](04_course_authoring_and_2027_llm_spec.md).

Run the standalone Lecture 1 JAX lab (Python 3.11 or 3.12):

```shell
cd labs/lecture_01
python -m pip install -r requirements.txt
python -m pytest lab_test.py                     # reference solutions
LAB_STARTER=1 python -m pytest lab_test.py       # learner exercises.py
```

Check specification portability (substitute your organization's forbidden path/host tokens; must report zero matches):

```shell
# Verify zero internal hostnames, private usernames, or monorepo paths:
grep -rnE '(internal-repo|corp\.example|private-user)' docs/specs/
```
