# 01 · Platform Architecture & Git Model

This document specifies the Antigravity Learning Studio plugin packaging, sidecar lifecycle, host bridge contract, three-repository Git architecture, local transactional storage, HTTP API, and security invariants.

---

## 1. Plugin Manifest & Package Layout

### 1.1 `plugin.json`

| Field | Value / Contract |
|---|---|
| `name` | `"learning-studio"` — **must** remain the final directory component on disk; the host keys `${PLUGIN_DATA}` on it. |
| `displayName` | `"Learning Studio"` |
| `version` | `"1.0.0"` |
| `category` | `"learning"` |
| `logo` | `"assets/logo.svg"` |
| `description` | Short catalog summary. |
| `keywords` | Course-neutral catalog keywords (e.g., `["learning", "course", "tutor", "research", "notes", "git"]`). |
| `suggestedPrompts` | Three starter prompts for the host agent panel. |

### 1.2 Directory Layout (Portable Tarball vs. Installed Tree)

**Courses live strictly outside `plugin/`.** The default portable tarball (`~670 KB` / `~0.65 MiB`) and installed plugin are **course-free** (zero bundled course content, media, or labs). In the source repository, the standalone flagship course lives at `courses/llm-research-engineer-2027/`, its 24 runnable labs live at `labs/lecture_01..24/`, and the parent catalog lives at `catalog_repo/`.

```text
learning-studio/                      # course-free portable tarball root (~670 KB / ~0.65 MiB)
  plugin.json
  README.md                           # internal-only block stripped automatically
  MANIFEST.sha256                     # tarball only; written by package_portable.sh
  install.sh                          # tarball only; offline installer (--dest, --lab-dir, --no-lab,
                                      #   --include-bundled-course, --dry-run, --uninstall)
  package_portable.sh                 # tarball only; tarball + --series-export/--catalog-export/--mcp-export
  catalog_repo/                       # tarball only; exportable parent catalog repo
  assets/logo.svg
  rules/AGENTS.md                     # always-on routing rule (all 8 LEARNING_STUDIO_*_V1 markers)
  skills/                             # 8 portable Agent Skills (byte-identical to repo-root skills/)
    learning-companion/
    learning-tutor/   course-author/   course-evolve/
    book-to-course/   paper-reader/    study-notes/     nudge/
  mcp/server.mjs                      # zero-dep stdio MCP 2024-11-05 server (47 tools, 9 resources)
  sidecars/learning_studio/
    sidecar.json
    package.json                      # "type": "module", engines.node >= 22.21, zero dependencies
    main.mjs
    vendor/core/                      # pinned learning-studio-core (scripts/vendor_core.sh)
    lib/                              # pure Node ESM modules (node:* built-ins only)
    public/                           # index.html, app.js, styles.css
    catalog/catalog.json              # offline snapshot of the parent course catalog
    test/                             # tarball only; Node test suite (run_all.mjs) + test/fixtures/
```

*(Only when the optional offline-demo flag `--include-bundled-course` is passed to `package_portable.sh` / `install.sh` — or `--include-course` to `scripts/build_platforms.sh` — are `sidecars/learning_studio/curriculum/`, `sidecars/learning_studio/media/`, and `labs/lecture_01..24/` embedded.)*

**Installed tree:** `install.sh` copies only the runtime plugin files (`plugin.json`, `README.md`, `assets/`, `rules/`, `skills/`, optional `mcp/server.mjs`, and `sidecars/learning_studio/{sidecar.json,package.json,main.mjs,lib,public,catalog/catalog.json}`) plus `.learning-studio-installed` (and `curriculum/`, `media/`, `labs/lecture_NN/`, plus `sidecars/learning_studio/install_info.json` only when `--include-bundled-course` is used). It does **not** install `MANIFEST.sha256`, `install.sh`, `package_portable.sh`, `catalog_repo/`, or `sidecars/learning_studio/test/`.

`install.sh` defaults to `~/.gemini/config/plugins/learning-studio` (overridable via `LEARNING_STUDIO_PLUGIN_DIR` or `--dest`) and copies an editable copy of every bundled lab to `~/learning-studio-labs/lecture_NN` (root overridable via `LEARNING_STUDIO_LAB_DIR` or `--lab-dir`) without overwriting existing learner files or touching `${PLUGIN_DATA}`.

**Lab discovery (installer, packager, sidecar and pane agree).** Labs are discovered by scanning for directories named `lecture_[0-9][0-9]`; nothing hard-codes `lecture_01`. The installer writes `sidecars/learning_studio/install_info.json`:

```json
{ "lab_root": "<abs>/learning-studio-labs", "lab_dir": "<abs>/learning-studio-labs/lecture_01", "installed_at": "<ISO-8601 UTC>" }
```

`lab_root` is always present when a lab copy was made; `lab_dir` is written only when `lecture_01` exists and is kept for older sidecars. The sidecar reads it into `host.lab` (see §5.2) and falls back to `dirname(lab_dir)` only when `basename(lab_dir)` is a `lecture_NN` folder.

**Installer safety invariants (checked before any change, for install and `--uninstall` alike):**

1. Every path is canonicalised first: `pwd -P` of the nearest existing parent directory plus the not-yet-existing suffix, so a symlinked parent or a missing directory cannot hide an overlap.
2. The source directory (`SCRIPT_DIR`), the lab sources, `--dest` and `--lab-dir` must be pairwise disjoint: none may equal or contain another. In particular `--lab-dir` inside `--dest` (or the reverse) is refused, because the install directory is replaced on reinstall and removed on uninstall.
3. Every install carries a `.learning-studio-installed` marker file. A non-empty `--dest` is replaced or removed only when it is this plugin **and** carries the marker (or has the shape of a pre-marker install: no `install.sh`, `package_portable.sh`, `MANIFEST.sha256` or `test/`). A source checkout or an unpacked bundle is therefore never deleted.
4. If an existing install recorded an editable lab inside the install directory, both reinstall and uninstall stop and ask the learner to move it first.
5. The new tree is staged beside the destination and swapped in with one rename; a failed swap restores the previous install.
6. When installing from an unpacked portable bundle, `install.sh` requires `MANIFEST.sha256` to be present and verifies both every file's SHA-256 checksum (when `sha256sum` or `shasum` is available) and exact file-set equality (rejecting extra unmanifested files or missing core entries). `MANIFEST.sha256` is a transfer corruption/integrity check, not cryptographic authenticity. `LAB_ROOT` is resolved only when labs are actually being installed (`LAB_COUNT > 0`), or on `--uninstall` when explicitly named. The `<!-- host-internal:start -->` … `<!-- host-internal:end -->` block is stripped from the installed `README.md`.

`package_portable.sh` strips internal-only documentation blocks, writes `MANIFEST.sha256` and `<tarball>.sha256`, and produces a deterministic GNU tar archive (`learning-studio-portable-<version>.tar.gz`, sorted names, numeric owner `0:0`, `gzip -n -9`, `SOURCE_DATE_EPOCH` default `1767225600` = `2026-01-01T00:00:00Z`). It also exports standalone, Git-ready directories via `--series-export DIR` and `--catalog-export DIR` (optionally `--no-tarball`).

- **Portability audit (hard gate).** After staging and before anything is archived or moved into place, the staged bundle, series export and catalog export are each scanned (file contents and file names, case-insensitive) for host-internal product names, source-tree paths and build-environment names. Any match aborts packaging with the offending lines; no tarball is written. The pattern is assembled from pieces inside the script so the script, which ships in the bundle, does not match itself.
- **Series export slug.** Because the default portable plugin is course-free, `--series-export` defaults to the **canonical slug `llm-research-engineer-2027`** (sourcing from `courses/llm-research-engineer-2027/` paired with `labs/lecture_01..24/` and including `source_catalog.json` and `COPYRIGHT.md`). Only when combined with `--include-bundled-course` does the default switch to `llm-research-engineer-2027-remote` (and reject `--series-id llm-research-engineer-2027`) to avoid colliding with a bundled demo mount (`409 series_exists`).
- `package_portable.sh` also supports `--mcp-export DIR` (self-contained `mcp/server.mjs`, `engine/`, `skills/`, `README.md`) and `--no-tarball`. `scripts/build_platforms.sh` builds all 5 course-free platform adapters (`antigravity`, `claude-code`, `vscode`, `zed`, `chatgpt-codex`) with optional `--include-course` (`--no-media`, `--no-labs`, order-independent) for offline demos, writes `.learning-studio-platform-bundle` into each output target directory, and refuses to overwrite a non-empty target directory lacking that marker.

---

## 2. Sidecar Manifest & Runtime Lifecycle

### 2.1 `sidecars/learning_studio/sidecar.json`

- **Runtime:** `command: "node"`, `args: ["main.mjs"]`, `restart_policy: "always"`, `has_web_ui: true`.
- **UI entrypoints (`ui_config.views`):**

| Path | Entrypoint | Title | Flags | Server-Injected Attribute |
|---|---|---|---|---|
| `/` | `SIDECAR_UI_ENTRYPOINT_SIDEBAR` | `Learning Studio` | — | `<html data-view="studio">` |
| `/companion` | `SIDECAR_UI_ENTRYPOINT_AUX_PANE` | `Study Companion` | `show_in_toolbar: true`, `hide_floating_composer: true` | `<html data-view="companion">` |

Both views share `public/index.html`. The variant is injected server-side because a remote iframe's `window.location` is not guaranteed to reflect the view path.

- **Sandbox:** `"sandbox": { "allowed_http_hosts": ["export.arxiv.org", "arxiv.org", "raw.githubusercontent.com", "github.com"] }` (least-privilege profile — reads its own plugin directory, writes only `${PLUGIN_DATA}`, and permits outbound HTTPS solely to arXiv for optional Paper Reader fetches, `raw.githubusercontent.com` for the official remote catalog at `https://raw.githubusercontent.com/learning-studio-app/catalog/main/catalog.json`, and `github.com` for mounting official GitHub course repositories such as `https://github.com/learning-studio-app/course-llm-research-engineer.git`; **never** set `allow_unrestricted_network`). Because Node `fetch` honors `HTTPS_PROXY` only from **Node 22.21 / 24.5**, `package.json` requires `engines.node >= 22.21`. To enable a custom catalog host or another hosted course Git repo inside a sandboxed host, add its hostname to `sandbox.allowed_http_hosts` and restart the sidecar.
- **Agent permissions (`agent_permissions`):**
  - `allows_user_interactions: true`
  - `workspace_uris:`
    - `"file://${PLUGIN_DATA}/learner_repo/inbox"`
    - `"file://${PLUGIN_DATA}/authored_courses"`
    - `"file://${PLUGIN_DATA}/settings.json"`
  - `access_grants:`
    - `read_file` and `write_file` on each of `${PLUGIN_DATA}/learner_repo/inbox`, `${PLUGIN_DATA}/authored_courses`, and `${PLUGIN_DATA}/settings.json`.
  - The agent has **no** write grant to `learner_repo/state/`, `overlays/`, `propositions/`, `notes/`, `papers/`, `courses/`, `prompt_overrides/`, or `local/`.

### 2.2 Startup Modes (`main.mjs`)

| Mode | Trigger | Auth & Data Root |
|---|---|---|
| **Hosted (primary)** | `ANTIGRAVITY_LS_ADDRESS` set (no `--standalone`) | Imports `SidecarApp` and `Response` from host-supplied `sidecar_sdk`. **Refuses to start** if `ANTIGRAVITY_SIDECAR_UI_TOKEN` is unset. Resolves `dataRoot` from `PLUGIN_DATA \|\| ANTIGRAVITY_EXECUTABLE_DATA_DIR \|\| null` (never CWD or `HOME`). `${PLUGIN_DATA}` is the canonical directory referenced by `sidecar.json`'s `agent_permissions`; if a host sets only `ANTIGRAVITY_EXECUTABLE_DATA_DIR`, the agent inbox grant targets `${PLUGIN_DATA}/learner_repo/inbox` rather than the fallback path, so the workspace logs a warning, sets `host.inbox_grant_mismatch: true`, and proposals require manual **Import proposal…**. Missing `dataRoot` surfaces `503 storage_unavailable` (`detail: "data_root_missing"`). |
| **Standalone preview** | Explicit `--standalone` flag only (never automatic fallback) | Uses `DevHost` (`lib/dev_host.mjs`), loopback default `127.0.0.1`, random port `0` (or `--port=<n>`). Generates a 24-byte (48-hex-char) per-run token; non-GET requests are verified with `crypto.timingSafeEqual` against `X-Sidecar-Token` (or `?token=`). Uses `--data-dir=/abs/dir` or a disposable temp directory (`mkdtempSync`). **Not a sandbox.** |

Standalone CLI flags: `--port=<n>`, `--host=<addr>`, `--data-dir=<abs-dir>`, `--simulate-tutor[=<ms>]` (default delay `2500` ms; sets `document.documentElement.dataset.simulateTutor = 'true'` via `/preload.js` only when passed), `--no-git`, `--curriculum-dir=<dir>`, `--media-dir=<dir>`, `--series-id=<slug>`, `--remote-catalog-file=<path>`.

- **Empty-workspace boot (`no_course_mounted: true`):** When neither `--curriculum-dir` nor an embedded `curriculum/course.json` exists and no course submodule is mounted yet, `createWorkspace()` initializes with `bundle: null`. `/api/course`, `/api/gaps`, and `/api/state/version` return `200` with `no_course_mounted: true` (and live `standalonePropositions` summary/list); course-specific routes (`/api/lecture`, `/api/ask`, `/api/quiz/submit`, `/api/exercise/update`, `/api/progress/update`, `/api/overlay/mutate`, `/api/fsrs/due`, `/api/probe/*`) return `409 no_course_mounted`. The UI opens cleanly on **Explore** (**Mount from Git URL…**, **Connect Remote Catalog**, **+ Create Course**), while **Papers**, **Notes**, standalone propositions, settings, and prompt overrides work immediately.

On `SIGTERM`, `SIGINT`, or `exit`, `workspace.close()` flushes pending deferred Git commits and releases `WriterLock`.

### 2.3 `preload.js` Host Bridge (`window.sidecar`)

`public/index.html` loads `<script src="/preload.js"></script>` before `<script src="/app.js" defer></script>`. Learning Studio uses:

| API | Usage |
|---|---|
| `window.sidecar.fetch(url, init)` | Authenticated `POST` calls; injects `X-Sidecar-Token`. |
| `window.sidecar.conversationId` | Ambient conversation ID when opened as an aux pane. |
| `window.sidecar.agent.startConversation(prompt)` | Creates a new course-scoped tutor conversation when none is cached. |
| `window.sidecar.agent.sendMessage(prompt, id)` | Sends a pinned prompt to an existing conversation. |
| `window.sidecar.agent.getConversationMetadata(id)` | Provided by the bridge contract (optional inspection). |
| `window.sidecar.ui.toggleConversation(id, { split: 'right', replace: true })` | Best-effort request to show the tutor conversation beside the Studio. Not a confirmation; hosts may navigate or ignore it. |
| `window.sidecar.ui.setTabTitle(title)` | Sets the Companion tab title (`Study Companion · <lecture_id>`, or `Study Companion · Supplemental · <title>` for supplemental lessons). |
| `window.sidecar.ui.openExternal(url)` | Opens external `https://` links safely. |
| `window.sidecar.ui.openHostRoute(path)` | Optional navigation back to the full host route. |

The host bridge does **not** expose a native-composer submit event (see [03_ux_and_interaction_spec.md](03_ux_and_interaction_spec.md) §9).

**Theme tokens:** Color comes strictly from the 17 host theme CSS custom properties injected inline on `<html>` (`--background`, `--content`, `--card`, `--secondary`, `--muted`, `--sidebar`, `--sidebar-secondary`, `--sidebar-muted`, `--foreground`, `--secondary-foreground`, `--muted-foreground`, `--primary-foreground`, `--placeholder`, `--primary`, `--accent`, `--border`, `--card-border`). `styles.css` provides light and `prefers-color-scheme: dark` fallbacks; no `--vscode-*` variables are used.

**Client-side session keys (`window.sessionStorage`, never `localStorage`):** `ls.tutorId.<seriesId>`, `ls.layout`, `ls.outline`, `ls.explore`. All calls are wrapped in `try/catch` for sandboxed iframes.

**Host-neutral copy.** The pane never names a specific host product. Text that refers to the conversation uses the neutral constant `HOST_NAME = 'your tutor chat'` (or "the host"); the same bundle runs unchanged in any compatible agent host.

---

## 3. Three-Repository Git Model

```text
[1] Parent Catalog Repo (optional remote HTTPS)
      catalog.json · schemas/catalog.schema.json · README.md
        │  lists HTTPS git_url (or null until hosted / preview)
        ▼
[2] Course Series Repo (one immutable Git repo per series, outside plugin/)
      course.json · concept_graph.json · source_catalog.json · COPYRIGHT.md
      lectures/ · media/ · labs/ · schemas/ · examples/
        │  mounted as pinned Git submodule (mode 160000)
        ▼
[3] <dataRoot>/learner_repo/ (private local Git repo, branch main)
      ├── .gitignore                      # ignores /inbox/, *.tmp, *.lock, txn*.json
      ├── .gitmodules                     # present once at least one course is mounted
      ├── courses/<series_id>/            # pinned submodule worktree (read-only)
      ├── state/<series_id>/
      │     ├── learner_state.json        # snapshot with monotonic `version`, `proposition_mastery`, FSRS
      │     ├── gap_journal.jsonl         # append-only audit event log
      │     └── propositions.jsonl        # course-scoped cited propositions
      ├── propositions/
      │     └── standalone.jsonl          # standalone cited propositions (no course required)
      ├── overlays/<series_id>/
      │     ├── LXX.overlay.json          # per-lecture adaptive overlays
      │     ├── course.overlay.json       # supplemental lesson index (when present)
      │     └── lessons/<lesson_id>.json  # standalone agent-authored supplemental lessons
      ├── notes/
      │     └── <scope>.jsonl             # older notes, still read; new ones are <year>/*.md with anchors/*.jsonl
      ├── papers/
      │     └── <paper_id>/
      │           ├── paper.json          # metadata, reading state, probes, links, code_meta
      │           └── code/<filename>     # reference snippets (never executed by sidecar)
      └── inbox/                          # agent-writable write-back dir (Git-ignored):
            ├── <question_id>.json        # tutor remediation proposals
            ├── PP-<probe_id>.json        # paper-probe write-back ({notes,propositions,sections,code})
            ├── PC-<req_id>.json          # paper-code scaffold write-back
            └── N-<note_id>.json          # directed study-note write-back

    <dataRoot>/authored_courses/<slug>/   # locally authored or forked course Git repos
    <dataRoot>/settings.json              # machine-local preferences (parallel_workers, agents, git)
    <dataRoot>/prompt_overrides/<role>.json # versioned persona overrides (mode 0600, untracked)
    <dataRoot>/seeds/<series_id>.git      # only when built with optional --include-bundled-course
    <dataRoot>/local/                     # untracked runtime files (never committed)
      ├── .writer.lock                    # single-writer lock + heartbeat
      ├── .writer.endpoint                # mode 0600 {pid, base_url, token} on 127.0.0.1 (proxy target)
      ├── txn.<series_id>.json            # write-ahead commit record (removed after materialize)
      ├── active_series.json              # selected series_id (mode 0600)
      ├── catalog_config.json             # optional remote catalog_url (mode 0600)
      ├── papers/<paper_id>.pdf           # binary PDFs (mode 0600, max 50 MiB, %PDF-, untracked)
      └── seed.<series_id>.json           # seed content SHA-256 fingerprint + HEAD (if seeded)
```

### 3.1 Repository 1 — Parent Catalog

- Bundled offline snapshot lives at `sidecars/learning_studio/catalog/catalog.json` (byte-identical to `catalog_repo/catalog.json`; 3 courses: `llm-research-engineer-2027` with `status: "available"`, `24/0` lectures, and `git_url: "https://github.com/learning-studio-app/course-llm-research-engineer.git"`, plus preview series `robotics-trajectory-control` `0/16` and `accelerator-kernels-pallas` `0/12` with `git_url: null`).
- Remote catalog URL is opt-in and stored in `local/catalog_config.json` (machine-local, never committed or pushed). Clearing the URL (`""`) returns to the bundled snapshot.
- Resolution modes returned in `source.mode`:
  - `bundled` — no remote URL configured.
  - `remote` — fetched, validated remote catalog active.
  - `remote_blocked_fallback` — remote failed; bundled snapshot is served alongside `source.reason` (`sandbox_network_blocked`, `network_unavailable`, `timeout`, `http_status`, `redirect_blocked`, `too_large`, `invalid_catalog`, or `bundled_catalog_missing`).
- Concurrent remote fetches for the same URL share one in-flight promise (`#inflight`). The resolved result (whether `remote` or `remote_blocked_fallback`) is cached indefinitely for the same URL until the caller passes `refresh: true`, changes the URL, or restarts the sidecar.
- Mounted local series not listed in the active catalog are still surfaced with `in_catalog: false` and `graph_source: "mounted"`.

### 3.2 Repository 2 — Course Series Submodule

- On first boot with Git, `GitRepo.ensureSeed()` builds a reproducible local bare repository at `seeds/<series_id>.git` using fixed identity `Learning Studio <studio@example.invalid>`, fixed timestamp `2027-01-01T00:00:00Z`, normalized modes (`0755` dirs, `0644` files), and an allowlisted lab copy (`README.md`, `exercises.py`, `lab_test.py`, `requirements.txt`, `solutions.py`). Build files (`BUILD`, `BUILD.bazel`, `__pycache__`, `.git`, `.DS_Store`, `node_modules`, `*.pyc`, `*.tmp`) and symlinks are skipped.
- `mountSeed()` mounts `../seeds/<series_id>.git` at `courses/<series_id>` and runs `git submodule absorbgitdirs`. Updating the plugin appends a new commit to the bare seed if its SHA-256 fingerprint changed, **without** moving the learner's pinned gitlink.
- Adding or updating any series runs `inspectSeriesTree()` (max `4,000` files, `512 MiB`, no `.gitmodules` nested submodules, no symlinks, no special files) and `loadCurriculum()` before committing the gitlink. Failed adds roll back `.gitmodules`, `.git/modules/courses/<id>`, and the checkout. Failed updates restore the detached prior SHA.
- Switching or updating an active series triggers `rebaseOverlay()` against the new `base_sha256`: ops anchored to vanished segments transition to `status: "orphaned"` (with `prior_status` preserved) rather than being dropped or guessed.
- **Submodule integrity.** When a series is opened, the course checkout is compared with its pin: `git -C courses/<id> rev-parse HEAD` must equal the gitlink recorded in the learner repository and `git status --porcelain` must be empty. A mismatch is reported as `host.course_source: "submodule_modified"` (the pane shows a warning in **Settings → Repositories & Sync** and a dot on its button) instead of being served silently as if it were the pinned course.
- Every Git command that runs inside a course checkout first verifies that the directory has its own `.git` entry (not a symlink). A missing checkout yields `409 course_checkout_missing` with recovery instructions; Git is never run in a directory where it would silently operate on the parent learner repository.
- `updateSeries` validates the new commit before the gitlink is committed, and the `git add` / `git commit` of the new pin are inside the same rollback scope: any failure resets the index entry and the detached checkout to the previous SHA.

### 3.3 Repository 3 — Private Learner Repo & Auto-Commits

- If `learner_repo/state` or `learner_repo/overlays` already exists without `.git`, bootstrap fails closed (`repo_metadata_missing`) instead of re-initializing over existing data.
- **Significant transactions** (any mutation emitting a journal event) commit immediately via:
  `git commit --only -m "Learning Studio: <generic subject>" -- <exact paths>`
  Subjects are capped at 60 characters and **never** contain learner text. `git add -A` is never used in `learner_repo/`.
- **Deferred checkpoints** (e.g., cursor/segment progress in `/api/progress/update`) are queued in `#pending` and flushed on the next significant commit, series switch, sync, clean shutdown, or after a `30 s` unref'd timer.
- **Boot recovery:** `Workspace` replays **all** pending `local/txn.<series>.json` files across every series (via `replayAllPendingTransactions`) **before** opening the active series or running `recoverUncommitted()`, so an inactive series' half-written transaction is never committed to Git before replay (corrupt WALs are left intact and block commits). `recoverUncommitted()` then stages and commits any remaining untracked/modified allowlisted files under `state/` and `overlays/`.
- **Explicit HTTPS Sync (`POST /api/repo/sync`):**
  - Never automatic. Serialized per workspace (`409 repo_busy`).
  - Requires a configured `origin` (`409 no_remote`), zero pending commits after flush (`409 commit_pending`), `HEAD` on `main` (`409 unexpected_branch`), and a clean tracked worktree (`409 dirty_worktree`).
  - Fetches `main` only (`git fetch --no-recurse-submodules --no-tags --no-prune origin +refs/heads/main:refs/remotes/origin/main`, and `remote.origin.fetch` is set to that refspec; the app keeps PDFs and pictures on a `files` branch that the plugin never downloads, changes or pushes), then re-checks that the worktree is still clean. Checks `merge-base`; fast-forwards when it can and merges the two sides when both went on (see *Merge* below).
  - Verifies every incoming change with `git diff --raw -z --no-renames HEAD <target>` against a strict allowlist of **path and file mode** before anything is applied (`isLearnerPath()` in `lib/git_repo.mjs`): `state/<series>/(learner_state.json|gap_journal.jsonl|propositions.jsonl)`, `propositions/standalone.jsonl`, `overlays/<series>/LXX.overlay.json`, `overlays/<series>/course.overlay.json`, `overlays/<series>/lessons/SUP-[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{8}.json`, `notes/<scope>.jsonl` (`standalone` or valid non-reserved `series_id`), `papers/<paper_id>/paper.json`, `papers/<paper_id>/code/<filename>` (matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.(py|md|txt|json|jax|ts|js)$`), `.gitmodules`, and `.gitignore` must be regular non-executable files (mode `100644`), and `courses/<series>` must be a gitlink (mode `160000`). A symbolic link (`120000`), an executable (`100755`), a `.pdf`, a `.sh`, or any other path yields `409 unexpected_remote_content` and nothing is pulled. Checking names alone is not enough: a symlinked `gap_journal.jsonl` would let later appends escape the data root. `Storage` additionally opens journal and state files without following symlinks.
  - **Course pins in a pull.** A pull never follows a new source URL and never changes the mounted set silently. If the incoming history changes `.gitmodules`, adds or removes a course, or moves the pin of a course that is not a local seed, the pull is refused with `409 course_pin_unavailable` and manual verification steps. A moved pin of a local seed is fetched, validated as course data and checked out at exactly that commit before the merge; on any failure the previous pins are restored.
  - **Merge.** Files that `sync.synced` of the vendored core accepts are merged by the core from the merge base's tree; `lib/sync_merge.mjs` merges what only the host understands (course state by replaying both journals with the gap engine, overlays, conversations, older notes by `note_id` with the newest `updated_at` winning, paper records). The result is an ordinary two-parent merge commit built in a temporary index, then applied like a fast-forward. Other files changed on both sides (`.gitmodules`, course pins) are refused. Files that cannot be merged are kept under `local/sync/set-aside/` and reported (`set_aside`, `both_kept`). `local/merge.json` lets a cut-off checkout be undone at the next start. A push that loses a race starts over, up to four times.
  - Applies the checked commit object itself (not a mutable remote ref) via `git merge --ff-only --no-edit <sha>` (closing and reopening the active series service around the merge, and clearing `#standalonePropositions` on `afterMerge`). After the merge the workspace verifies that every indexed supplemental lesson file exists and parses; unreadable ones are reported as `unavailable` (§5.2).
  - **Bootstrap restore (single-device backup, incl. zero-course 1-commit restore).** On a fresh machine the local repository and the backup have unrelated or diverged histories. A pull is allowed to adopt the backup (`git reset --keep <sha>`) only when `#onlyBootstrap()` returns true — either:
    1. **Zero-course 1-commit bootstrap** (default course-free install): `HEAD` has the single commit `Initialise private learner repository` containing only `.gitignore`, with none of `state`, `overlays`, `inbox`, `propositions`, `notes`, `papers`, or `courses` present and zero untracked/ignored learner files. This restores **learner-only** backups automatically (no `.gitmodules` or mounted course submodules; backups registering mounted courses return `409 course_pin_unavailable` with manual verification steps); or
    2. **Bundled-course 2-commit bootstrap** (optional `--include-bundled-course` install): `Initialise private learner repository` followed by `Mount bundled series <series_id>`, matching mounted series, locally available pinned seed commits, and zero learner files.
    Every other diverged case is merged as described above.
  - If `push: true`, re-asserts the writer lock, then executes `git push --recurse-submodules=no origin main`.
  - On failure, returns a safe error code plus copy-paste shell-quoted `manual_commands` for the user's own terminal. The instructions tell the learner to stop the sidecar first (or restart it afterwards): a live sidecar holds state in memory and must not be written underneath.
- **Hardened Git invocation:** `execFile` / `execFileSync` with `shell: false`, explicit `cwd`, `maxBuffer: 4 MiB`, timeouts `20 s` (local sync), `90 s` (network async), `5 s` (`--version`). Environment strips all `GIT_*`, `*ASKPASS`, and `TOKEN|SECRET|PASSWORD` variables, and sets `GIT_TERMINAL_PROMPT=0`, `LC_ALL=C`. Always prepends:
  `-c core.hooksPath=/dev/null -c commit.gpgsign=false -c tag.gpgsign=false -c gc.auto=0 -c advice.detachedHead=false -c core.pager=cat`.
- **Plain-file fallback:** When `git` is absent (`git_unavailable`) or `--no-git` is passed, the sidecar serves the bundled course directly (`course_source: "bundled_read_only"`) and persists learner files in the same layout without Git history. Repo mutation endpoints return `503`.

---

## 4. Transactional Storage & Crash Recovery (`lib/storage.mjs`)

- **Single-writer lock & `.writer.endpoint` proxy:** `local/.writer.lock` holds `{ owner_id, pid, started_at, heartbeat_at }`, where `owner_id` is 16 random bytes generated per acquisition.
  - **Acquire:** the complete record is written to a temporary file and then hard-linked to the lock path, so the lock either does not exist or is complete, and a second claimant gets `EEXIST`. On lock failure, the workspace passes a strict `{ held: false }` sentinel (never `null`) so every store strictly refuses writes with a locked/read-only error instead of silently clobbering.
  - **Stale reclaim:** an existing lock is reaped if its recorded `pid` is gone (`process.kill(pid, 0)` throws `ESRCH`) **or** its `heartbeat_at` is stale (`> ~6 × LOCK_HEARTBEAT_MS`, ~30 s; heartbeat refreshes every `5 s`). A corrupt record or a lock naming the current process is **not** taken over; the second opener fails closed with `locked_by_other_writer`.
  - **Serialised reclaim:** removing a stale/dead owner's lock happens under a second claim (`.writer.lock.reap`) and is re-checked under it, so two observers cannot both unlink and both win.
  - **Token-checked refresh and release:** the holder re-reads the file and compares `owner_id` before every heartbeat write and before unlinking. A process that lost the lock never overwrites or removes another owner's record, and Git writes re-assert `lock.held` first.
  - **Dual-engine proxy (`local/.writer.endpoint`):** whichever standalone or MCP engine holds `WriterLock` publishes `local/.writer.endpoint` (mode `0600`, `{ pid, base_url, token }` bound strictly to `127.0.0.1`, authenticated via `crypto.timingSafeEqual`). Any second engine sharing the same data directory (e.g., VS Code webview `main.mjs --standalone` + `mcp/server.mjs` in either boot order, or two MCP hosts sharing `~/.learning-studio`) proxies requests to the sole writer instead of skipping active-course discovery or failing with `storage_unavailable`.
- **Symlink & permission hardening:** Every path component created under `dataRoot` is verified via `lstatSync` (not a symlink, is a directory), created with mode `0700`, and checked with `realpathSync` containment. Data files are written mode `0600`.
- **Write-ahead commit order:**
  1. Atomically write `local/txn.<series>.json` (`<path>.<pid>.<rand>.tmp` with `wx`, `fsyncSync`, no-clobber `linkSync`, then parent-directory `fsyncSync`).
  2. Append fresh journal events (deduplicated by `event_id`) to `gap_journal.jsonl` (opened with `O_NOFOLLOW`), call `fsyncSync` on the journal file descriptor, and `fsyncSync` the parent directory when the journal file is first created. (Up to `5,000` events are cached in memory.)
  3. Atomically write each dirty file (`wx`, `fsyncSync`, `renameSync`, parent-directory `fsyncSync`) in order: per-lecture overlays (`LXX.overlay.json`), supplemental lesson bodies (`lessons/SUP-*.json`), then `course.overlay.json` (when modified).
  4. Atomically write `learner_state.json` (carrying the bumped monotonic `version`) **last** (with parent-directory `fsyncSync`).
  5. Unlink consumed `inbox/<question_id>.json` files (including expired or evicted questions' stale proposal files).
  6. Unlink `local/txn.<series>.json` and `fsyncSync` `local/`.
  7. Invoke `onMaterialized` for Git staging/commit (Git errors never fail the learning transaction).
- **Startup recovery:** `#sweepTemps()` removes stale `*.tmp` files; `replayAllPendingTransactions()` replays every `local/txn.<series>.json` across all series before `recoverUncommitted()`; `#loadJournal()` repairs a partial/corrupt final JSONL line (or appends a missing trailing newline) and hydrates the `event_id` set; `recoverPending()` finishes any valid `txn.<series>.json` (corrupt/unreadable WALs are never discarded or overwritten).
- **In-process recovery (no split state).** A transaction record is never overwritten: `commit()` refuses to start while `txn.<series>.json` exists. If materialisation fails part-way, the storage layer marks a pending transaction and, before the next read or commit, calls `recoverPending()` to replay the record; the service then reloads its in-memory state and overlay caches. Until the replay succeeds every operation fails closed with `503 storage_unavailable`, so a second commit can never reuse a `seq` or publish state that disagrees with the journal.
- **Bounded state retention:** Up to `400` question bodies. Pending or rejected questions older than `14 days` become `expired` (a late proposal or import for one is refused: `409 question_expired` / `409 request_expired`). When the cap is exceeded, expired and older terminal records are evicted before live ones, and recent request ids are kept as separate idempotency tombstones so a retried `request_id` is still recognised. Also bounded: `800` quiz `attempts` and `30` `changes` entries in `learner_state.json`.
- **Poll-driven reconciliation & Paper/Notes inbox write-back:** `reconcileInbox()` runs on startup and before reads/writes that touch learner state (no filesystem watcher dependency). In addition to tutor remediation proposals (`inbox/<question_id>.json`), it reduces validated `{ notes[], propositions[], sections[], code[] }` drop files at `inbox/PP-<probe_id>.json`, `inbox/PC-<req_id>.json`, and `inbox/N-<note_id>.json` under the single writer — even when `no_course_mounted: true` — bumping `papers_rev` / `notes_rev` and recording `delivery_status` (`pending | applied | error`) on probe history. The client polls `POST /api/state/version` every `1 s` while visible and healthy, pausing when `document.hidden` and backing off exponentially up to `15 s` (`1000 * 2^min(failures, 4)`) on errors.
- **Client refresh contract (`public/app.js`).** The pane keeps one number, the last version that was *read in full and rendered*:
  1. A refresh fetches `/api/course`, `/api/lecture` and `/api/gaps` into local variables and commits them to the view state only when all three succeeded for the same series; a failed read leaves the previous screen intact and marks the refresh as still owed, so it is retried even if the version does not move.
  2. The rendered version advances only after that commit, to the oldest version among the reads (never beyond the version the poll was asked about). Write replies never advance it: a reply's version may include changes the pane has not read.
  3. One refresh loop runs at a time. A forced refresh requested while it runs is queued and drained by the same loop, and its caller awaits that loop, whichever way the pass in flight ends.
  4. A server version *lower* than the rendered one means the state was replaced (for example by a pull) and triggers a full read.
  5. Work started before a course switch or before another lecture was opened is discarded by generation counters instead of being applied late.
  6. Polls repaint text only; the player is rebuilt only when the identity of what it shows changes (series, course version, lecture, content revision, step or media file). A background repaint is deferred while the learner has text selected in the lesson.

---

## 5. HTTP Route & Status Contract (`lib/routes.mjs`)

### 5.1 Public `GET` Routes (Static Assets & Bundled Media Only)

| Route | Content-Type | Cache-Control | Notes |
|---|---|---|---|
| `GET /` | `text/html; charset=utf-8` | `no-store` | `data-view="studio"`; `Referrer-Policy: strict-origin-when-cross-origin`; `X-Content-Type-Options: nosniff`. |
| `GET /companion` | `text/html; charset=utf-8` | `no-store` | `data-view="companion"`; same security headers. |
| `GET /app.js` | `application/javascript; charset=utf-8` | `no-store` | Single-file client UI. |
| `GET /styles.css` | `text/css; charset=utf-8` | `no-store` | Host-token adaptive stylesheet. |
| `GET /preload.js` | `application/javascript` | host-defined | Served by host SDK (or `DevHost` in `--standalone`). |
| `GET /yt-embed?v=<id>&start=<n>[&end=<n>]` | `text/html; charset=utf-8` | `no-store` | **Local HTTP relay for YouTube Error 153.** Used when the Studio runs under a non-HTTP opaque origin (e.g. desktop `plugin://` webviews where Chromium omits `Referer`) or raw `127.0.0.1` loopback, loaded at `http://localhost:<local_http_port>/yt-embed?...`. Strictly validates 11-char `v` (`^[A-Za-z0-9_-]{11}$`, else `400`) and integer `start`/`end` in `[0, 86400]`. Serves zero learner data and zero tokens; embeds `https://www.youtube-nocookie.com/embed/<id>` with `Referrer-Policy: strict-origin-when-cross-origin` and relays `infoDelivery` (`ls-yt-event`) and `pauseVideo` (`ls-yt-cmd`) via `postMessage`. |
| `GET /api/media?file=<rel>` | `video/mp4`, `image/png`, `image/jpeg`, `image/webp` | `private, max-age=3600` | **Optional bundled course allowlisted media only.** Returns `404` when course-free or on any miss/invalid path. |

### 5.2 Authenticated `POST` Routes (Token-Checked — 81 Routes)

All `POST` routes require `X-Sidecar-Token` (enforced by `SidecarApp` or `DevHost`). Every JSON response sets `Content-Type: application/json; charset=utf-8`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`. Write, repository-mutation, catalog, and concept-graph routes enforce strict key allowlists (`400 unknown_field` on unexpected keys) and series-match guards (`409 series_changed` when optional `series_id` disagrees with the active series). The read-only routes `/api/course`, `/api/lecture`, `/api/gaps`, `/api/state/version`, `/api/repo/status`, and `POST /api/media` ignore unknown extra keys. Routes that read or reconcile adaptive state (`/api/course`, `/api/lecture`, `/api/ask`, `/api/quiz/submit`, `/api/gaps`, `/api/overlay/mutate`, `/api/state/version`) call `reconcileInbox()` before handling the request; `/api/exercise/update`, `/api/progress/update`, `/api/media`, and the `/api/repo/*` and `/api/catalog*` routes do **not** run inbox reconciliation.

| Route | Request Body | Response Highlights | Primary Error Codes |
|---|---|---|---|
| `/api/course` | `{}` *(extra keys ignored; reconciles inbox)* | `series_id`, `course`, `concept_graph` (keys redacted), `roadmap` (with per-lecture `adjustments`), `supplemental_lessons[]` (sorted by anchor index, `before` before `after`, `created_at`; `slot` stripped; each with `status` ∈ `active \| completed \| dismissed \| orphaned \| unavailable`, `content_rev`, `unavailable: true` when its file or index `origin` is missing/invalid, and `orphaned: true` when `anchor_lecture_id` was removed by a course update), `learner_state`, `host`, `version`. `host` carries `course_source` (`submodule \| submodule_modified \| bundled_read_only \| missing`), `bundled_series_id`, `git`, optional `inbox_grant_mismatch: true` (when `PLUGIN_DATA` is unset in host mode), and `lab: { lab_root, lab_dir, course_labs_dir, available_labs: ["lecture_NN", …], installed_at }`, where `available_labs` lists the lab folders that really exist under the root the pane uses (`lab_root` when set, else `course_labs_dir`). | `503 curriculum_unavailable \| storage_unavailable` |
| `/api/lecture` | `{ lecture_id }` (`LXX` or `SUP-*`; *extra keys ignored; reconciles inbox*) | `series_id`, `base` (keys redacted), `overlay`, `timeline`, `media_available`, `quiz_results`, `quiz_visibility`, `exercise_status`, `segments_done`, `added_min`, `cap_min`, `version`. For `SUP-*`: adds `is_supplemental: true`, `anchor_lecture_id`, `position`, `reason_md`, `supplemental_status`, `orphaned`, and `base.content_rev` (integer from `1`, incremented when the lesson is updated in place), with empty `overlay` and `cap_min: 0`. Overlay ops carry `generation` (integer from `0`, incremented when a completed check is reopened by a recurring gap). | `400 invalid_lesson_id`, `404 unknown_lecture \| lesson_unavailable` (one unreadable lesson never yields `503`) |
| `/api/ask` | `{ request_id, lecture_id, question_text, pin, series_id? }` (`lecture_id` may be `SUP-*`, anchored to `anchor_lecture_id` for classification/eligibility) | `question_id`, `series_id`, `prompt` (`LEARNING_STUDIO_ASK_V1`), `status`, `local`, `version` | `400 invalid_request_id \| invalid_lesson_id \| invalid_question \| invalid_pin \| unknown_segment \| unknown_media \| unknown_resource \| invalid_time \| invalid_time_kind \| invalid_tab \| invalid_item \| unknown_item \| invalid_excerpt`, `404 unknown_lecture`, `409 request_id_conflict \| series_changed` |
| `/api/quiz/submit` | `{ attempt_id, lecture_id, quiz_id, op_id?, answer_index?, answer?, content_rev?, confidence?, reasoning_md?, proposition_id?, series_id? }` (`LXX` or `SUP-*`; `confidence` ∈ `low \| medium \| high`; `reasoning_md ≤ 600` chars) | `correct`, `explanation`, `correct_index` or `correct_answer`, `attempts`, `counted`, `high_confidence_misconception?`, `resolved_gap_ids`, `opened_gap_ids`, `version`, `replayed?` | `400 invalid_attempt_id \| invalid_lesson_id \| invalid_quiz_id \| invalid_op_id \| invalid_answer \| invalid_answer_index`, `404 unknown_lecture \| unknown_quiz \| lesson_unavailable`, `409 attempt_id_conflict \| series_changed \| stale_question \| lesson_dismissed` |
| `/api/exercise/update` | `{ lecture_id, exercise_id, status, series_id? }` (`LXX` or `SUP-*`; *does not reconcile inbox*) | `{ exercise_id, status, version }` (`status` ∈ `not_started`, `in_progress`, `self_reported_done`). Note: `evidence: "self_report"` is persisted in `learner_state` and emitted in the `exercise_updated` journal event, not included in the HTTP response body. | `400 observed_run_required` (if `tests_passed`) `\| invalid_status \| invalid_lesson_id`, `404 unknown_lecture \| unknown_exercise \| lesson_unavailable`, `409 series_changed \| lesson_dismissed` |
| `/api/progress/update` | `{ lecture_id, segment_id?, media_id?, media_time_s?, done?, series_id? }` (`LXX` or `SUP-*`; *does not reconcile inbox*; completing all segments of a `SUP-*` auto-marks it `completed`, and un-marking one reopens it). Called by the Studio view only; the Study Companion never writes the shared cursor. | `current`, `segments_done`, `version` | `400 invalid_lesson_id \| unknown_segment \| unknown_media \| invalid_time \| invalid_done`, `404 unknown_lecture \| lesson_unavailable`, `409 series_changed \| lesson_dismissed \| supplemental_cap_reached` |
| `/api/gaps` | `{ lecture_id?, limit? }` *(extra keys ignored; reconciles inbox)* | `series_id`, `journal` (up to `500`, default `200`), `audit` (up to `200` newest questions), `learner_state`, `overlays`, `supplemental_lessons[]`, `version` | `400 invalid_lesson_id`, `404 unknown_lecture` |
| `/api/overlay/mutate` | `{ action: "import", proposal, series_id? }`, `{ action: "dismiss"\|"restore"\|"complete", lecture_id, op_id, expected_version, series_id? }`, or `{ action: "dismiss"\|"restore"\|"complete", lesson_id: "SUP-...", expected_version, series_id? }` | `applied`, `reason?` (`already_reconciled`), `version` | `400 invalid_action \| invalid_proposal \| proposal_too_large \| invalid_op_id \| invalid_lesson_id \| invalid_expected_version \| answer_required`, `404 unknown_question \| unknown_lecture \| unknown_op \| unknown_lesson \| lesson_unavailable`, `409 stale_version \| op_not_active \| op_not_dismissed \| lesson_not_active \| lesson_not_dismissed \| anchor_missing \| overlay_cap_reached \| supplemental_cap_reached \| question_expired \| series_changed`. For a lesson: `restore` is accepted from `dismissed` (only while its anchor lecture still exists; otherwise `409 anchor_missing`) and from `completed` (reopen, cap-checked), `dismiss` from `active`, `completed`, `orphaned`, and `unavailable`, `complete` from `active` (including readable `orphaned`). |
| `/api/state/version` | `{ since? }` *(extra keys ignored; reconciles inbox)* | `version`, `papers_rev`, `notes_rev`, `series_id`, `changes?` (entries with `version > since`); `papers_rev` and `notes_rev` are populated even when `no_course_mounted: true` | `503` |
| `/api/media` | `{ file, series_id? }` *(extra keys ignored; does not reconcile inbox)* | Raw bytes + `Content-Length`, `Cache-Control: no-store`. Serves active series media (including privately mounted submodules). Client converts to a Blob URL because the SDK does not stream byte ranges. The client cache is keyed by `<series_id>\|<course version>\|<file>`, is a true LRU of `6` entries (a hit refreshes recency), is revoked on eviction, on `pagehide` and entirely on a course switch, and discards a response that arrives after the course or its version changed. The public `GET /api/media` fallback is used only while `host.course_source` is `bundled_read_only` for the bundled series. | `404 Not found` |
| `/api/repo/status` | `{}` *(extra keys ignored)* | When Git is active: `repo_path`, `branch`, `remote`, `active_series_id`, `series[]`, `commits[]` (last 10), `dirty`, `git`, `version`. Alternate `200` fallback shape when Git is unavailable/disabled: `repo_path: null`, `branch: null`, `remote: null`, `active_series_id`, one bundled entry in `series[]`, `commits: []`, `dirty: false`, `git: { available, version, state }`, and **no** top-level `version` field. | `503 repo_unavailable` |
| `/api/repo/series/add` | `{ series_id, git_url }` *(or standalone-only `{ series_id, local_path }`)* | Repo status (and activates added series). `git_url` remains strictly `https://` (rejects `file://`); in standalone mode only, `local_path` is an opt-in absolute, symlink-free directory outside `dataRoot` for mounting local courses or `--series-export` trees without a public Git host. | `400 invalid_series_id \| invalid_git_url \| course_url_is_learner_remote`, `401 auth_required`, `403 sandbox_network_blocked`, `404 remote_not_found`, `409 repo_busy \| series_exists \| series_path_occupied`, `422 invalid_course`, `502 network_unavailable`, `503 git_unavailable` |
| `/api/repo/series/select` | `{ series_id }` | Repo status | `400`, `404 unknown_series`, `409 repo_busy`, `422 invalid_course`, `503` |
| `/api/repo/series/update` | `{ series_id }` | Repo status + `update: { from, to, changed }` | `400`, `401`, `403`, `404 unknown_series \| remote_not_found`, `409 repo_busy \| dirty_worktree`, `422 invalid_course`, `502`, `503` |
| `/api/repo/series/remove` | `{ series_id }` | Cleanly unmounts a series submodule and returns updated repo status | `400 invalid_series_id`, `404 unknown_series`, `409 repo_busy \| dirty_worktree`, `503 git_unavailable` |
| `/api/repo/remote` | `{ remote_url, replace? }` | Repo status | `400 invalid_git_url \| invalid_replace \| remote_is_course_url`, `409 remote_exists \| remote_push_url_mismatch`, `503` |
| `/api/repo/sync` | `{ push }` | Repo status + `sync: { pulled, pushed }` | `400 invalid_push`, `401`, `403`, `404`, `409 repo_busy \| no_remote \| commit_pending \| unexpected_branch \| dirty_worktree \| diverged \| unexpected_remote_content`, `502`, `503` |
| `/api/catalog` | `{ refresh? }` | `source`, `catalog`, `courses[]` (each enriched with `learner` summary & `graph_source`), `active_series_id` | `400 unknown_field \| invalid_refresh`, `503 catalog_unavailable` |
| `/api/catalog/source` | `{ catalog_url }` | Same as `/api/catalog` (`""` resets to bundled) | `400 invalid_catalog_url`, `503 storage_unavailable \| catalog_unavailable` |
| `/api/catalog/graph` | `{ series_id }` | Alias of `/api/concept-graph` (both enrich with optional `authoring` draft metadata). | `400 invalid_series_id`, `404 unknown_series`, `503` |
| `/api/concept-graph` | `{ series_id }` | Full mounted graph (with live mastery, answer keys redacted, optional `authoring` draft) or catalog preview graph (`live_mastery: false`) | `400 invalid_series_id`, `404 unknown_series`, `503` |
| `/api/settings/get` | `{}` | Machine-local `settings.json` (`authoring.parallel_workers` default `3`, `ask`, `git`). | `503 settings_unavailable` |
| `/api/settings/update` | Partial settings patch | Updated machine-local `settings.json` (never committed to Git). | `400`, `503` |
| `/api/author/list` | `{}` | Locally authored/forked course drafts under `authored_courses/`. | `503 author_unavailable` |
| `/api/author/create` | `{ slug?, title?, objective, topics?, links?, books?, ... }` | Initializes local Git course repo and returns `LEARNING_STUDIO_AUTHOR_V1` prompt. | `400`, `409`, `503` |
| `/api/author/comment` | `{ slug, ... }` | Records concept-graph review comment and returns `LEARNING_STUDIO_GRAPH_REVIEW_V1` prompt. | `400`, `404`, `503` |
| `/api/author/approve` | `{ slug, ... }` | Approves concept graph and returns `LEARNING_STUDIO_BUILD_SWARM_V1` prompt. | `400`, `404`, `503` |
| `/api/author/evolve` | `{ series_id, request, topics?, books?, target_lectures?, fork_url? }` | Creates clean `course-edit/<slug>-...` branch and returns `LEARNING_STUDIO_EVOLVE_V1` prompt. | `400`, `404`, `409`, `503` |
| `/api/author/remotes` | `{ slug, ... }` | Configures `origin` / `upstream` remotes on an authored/evolved repo. | `400`, `404`, `503` |
| `/api/author/push` | `{ slug, ... }` | Pushes contribution branch to `origin` and returns PR/compare link. | `400`, `404`, `502`, `503` |
| `/api/fsrs/due` | `{ ... }` | Un-cued due FSRS v5 review cards (concept titles hidden until answered). | `409 no_course_mounted`, `503` |
| `/api/probe/start` | `{ phase_id?, max_questions?, restart?, series_id? }` | Starts or resumes an upfront adaptive diagnostic probe (`lib/probe.mjs`, default max 8, cap 20). Resumes an existing active session by returning `session_id`, `resumed: true`, and `question` (plus `series_id`, `phase_id`, `status`, `max_questions`, `total_candidates`, `version`) unless `restart: true` (which archives the prior session to `probe_history` as `abandoned`). | `400`, `409 no_course_mounted`, `503` |
| `/api/probe/answer` | `{ session_id, concept_id, quiz_id, answer_index?, answer?, confidence?, reasoning_md? }` | Grades probe question, updates mastery/FSRS, returns next question or summary. | `400 concept_not_in_probe`, `404 no_active_probe`, `409 already_answered \| probe_already_completed` |
| `/api/propositions/list` | `{ concept_id?, status?, paper_id?, query?, origin?, kind?, series_id? }` | Merged authored + learner propositions for active course, or standalone ledger when `no_course_mounted`. | `400`, `409 no_course_mounted`, `503` |
| `/api/propositions/upsert` | `{ proposition, origin?, series_id? }` (or direct fields) | Validates & writes cited proposition (acyclic premise check) to `propositions.jsonl` (or `propositions/standalone.jsonl`). | `400`, `409 no_course_mounted`, `503` |
| `/api/prompts/list` | `{}` | All 7 prompt override roles with default, effective text, diff, `is_custom`/`customized`, `current_revision`/`revision`. | `400`, `503 prompts_unavailable` |
| `/api/prompts/get` | `{ role }` | Single role detail, unified line diff, and revision history (up to 50). | `400`, `503` |
| `/api/prompts/update` | `{ role, text, note? }` | Saves sanitized persona fragment (`≤ 4,000` chars; `note ≤ 240` chars) to `prompt_overrides/<role>.json` (`0600`). | `400`, `503` |
| `/api/prompts/revert` | `{ role, revision }` | Reverts role persona to a prior revision. | `400`, `503` |
| `/api/prompts/reset` | `{ role }` | Resets role back to its shipped default persona. | `400`, `503` |
| `/api/notes/list` | `{ scope?, anchor_kind?, query?, tag?, pinned?, ... }` | Lists anchored study notes across mounted/standalone scopes (corrupt/oversize items isolated as `{ unreadable: true, id/scope, error }`). | `400`, `503 notes_unavailable` |
| `/api/notes/create` | `{ title?, body_md, anchor, scope?, tags?, quote?, directed_instruction?, agent?, ... }` | Writes the note to `learner_repo/notes/<year>/` with an anchor in `notes/anchors/` (generic commit subject); returns `LEARNING_STUDIO_NOTE_V1` prompt (with `inbox_proposal_path: inbox/<note_id>.json`, where `note_id` starts with `N-`) when directed. | `400`, `503` |
| `/api/notes/update` | `{ note_id, scope?, ... }` | Updates existing note (and emits `LEARNING_STUDIO_NOTE_V1` with `inbox_proposal_path` when directed). | `400`, `404`, `503` |
| `/api/notes/delete` | `{ note_id, scope? }` | Deletes the note, its anchors and any older line of it in `notes/<scope>.jsonl`. | `400`, `404`, `503` |
| `/api/notes/export` | `{ scope?, ... }` | Exports filtered notes as Markdown. | `400`, `503` |
| `/api/papers/list` | `{ status?, query?, ... }` | Lists tracked papers in the Paper Reader library (works standalone; corrupt/oversize entries isolated as `{ unreadable: true, id, error }`). | `400`, `503 papers_unavailable` |
| `/api/papers/get` | `{ paper_id }` | Returns full `paper.json` record, probes (with `delivery_status`), reading state, and `code_meta`. | `400`, `404`, `503` |
| `/api/papers/open` | `{ arxiv_id_or_url?, pdf_url?, source_url?, fetch_remote?, fetch_pdf?, refresh?, ... }` | Creates/merges `paper.json`; skips arXiv metadata refetch when already cached unless `refresh: true`; optionally fetches arXiv Atom metadata (`10 s`, `1 MiB`) and PDF (`30 s`, `50 MiB`) via SSRF guard. | `400`, `403`, `502`, `503` |
| `/api/papers/delete` | `{ paper_id }` | Deletes a paper record (`learner_repo/papers/<paper_id>/`) and any associated cached local PDF, bumping `papers_rev`. | `400`, `404`, `503` |
| `/api/papers/upload` | `{ paper_id, pdf_base64, filename? }` | Stores uploaded PDF (`≤ 50 MiB`, `%PDF-` magic check; `72 MiB` JSON body cap in `DevHost`) to `local/papers/<id>.pdf` (`0600`). | `400`, `413 too_large`, `503` |
| `/api/papers/pdf` | `{ paper_id }` | Returns raw binary `application/pdf` (`Content-Length`, `Cache-Control: no-store`) for client Blob URL rendering (never `GET`). | `404 pdf_not_found`, `503` |
| `/api/papers/pdf/delete` | `{ paper_id }` | Deletes the cached local PDF at `local/papers/<paper_id>.pdf` while retaining `paper.json`. | `400`, `404`, `503` |
| `/api/papers/update` | `{ paper_id, ... }` | Updates reading status (`queued \| reading \| studied \| implemented`), page/section, pinned quotes, or related papers. | `400`, `404`, `503` |
| `/api/papers/probe` | `{ paper_id, focus?, question?, section?, agent?, start_new_chat?, ... }` | Records probe and returns gap/mastery-aware `LEARNING_STUDIO_PAPER_PROBE_V1` prompt (with `inbox_proposal_path: inbox/<probe_id>.json` where `probe_id` starts with `PP-`, and `inbox_dir`). | `400`, `404`, `503` |
| `/api/papers/code/list` | `{ paper_id }` | Lists saved reference snippets and `code_meta` under `learner_repo/papers/<id>/code/`. | `400`, `404`, `503` |
| `/api/papers/code/read` | `{ paper_id, filename }` | Reads a saved reference snippet (`≤ 256 KiB`). | `400`, `404`, `503` |
| `/api/papers/code/save` | `{ paper_id, filename, content, language?, section?, note? }` | Saves allowlisted snippet (`.py/.md/.txt/.json/.jax/.ts/.js`, cap 64 files) + `code_meta` atomically (omitted `language`/`section`/`note` preserved; `null` clears); **never executed**. | `400`, `404`, `503` |
| `/api/papers/code/delete` | `{ paper_id, filename }` | Deletes a saved reference snippet and updates `code_meta`, bumping `papers_rev`. | `400`, `404`, `503` |
| `/api/papers/code/scaffold` | `{ paper_id, algorithm_name?, section?, framework?, target_notes?, agent?, start_new_chat? }` | Returns `LEARNING_STUDIO_PAPER_CODE_V1` prompt (with `inbox_proposal_path: inbox/<request_id>.json` where `request_id` starts with `PC-`) to scaffold runnable code in the user's workspace. | `400`, `404`, `503` |
| `/api/papers/copyright` | `{ paper_id }` | Formats a ready-to-paste `COPYRIGHT.md` Markdown table row for the paper. | `400`, `404`, `503` |

**What the teacher knows** (`lib/knowledge.mjs`, over the pinned core in `vendor/core/`). Every body may also carry `series_id`, `utc_offset_minutes` (the learner's minutes ahead of UTC) and `time_zone` (IANA); unknown keys are `400 unknown_field`. A refusal by the core is `400 { error: "refused", detail }`. `topic_id` may be `about-me`.

| Route | Request Body | Response |
|---|---|---|
| `/api/knowledge/overview` | `{}` | `{ paused, suggestions, about_me, refreshers: { waiting, next }, subjects: [{ area_id, title, declared, shown, shown_reason, pace_text, topics: [row] }], not_started: [{ topic_id, name }] }`; a `row` is `{ topic_id, name, state_words, weak, mix_up, corrected_today, last_used, expected_text, courses }`; `declared` and `shown` are `unsaid`, `new`, `some`, `working` or `fluent`. |
| `/api/knowledge/refreshers` | `{}` | `{ before_next, worth_another_look, rest, done_lately }`, each a list of `{ refresher_id, topic_id, title, minutes, note, last_used, done_at }`. |
| `/api/knowledge/topic` | `{ topic_id }` | `{ topic_id, title, area_title, courses, state_words, mix_up, last_used, expected_text, why: [{ text, evidence }], refresher, exists, blocks, text }`. A block is `{ kind: "markdown", markdown }`, `{ kind: "both_kept" }` or `{ kind: "teacher", sentence: { section, text, number, evidence } }`; evidence is `{ event_id, at, kind, course_id, lecture_id, text, correct?, confidence?, reasoning? }`. `text` is the whole page file, for the Markdown editor. |
| `/api/knowledge/topic/save` | `{ topic_id, base, text }` | The topic view. `base` is the `text` the editor opened; a page changed since is merged, and `409 page_erased` means it was erased since. |
| `/api/knowledge/topic/remove_sentence` | `{ topic_id, section, text }` | The topic view (a teacher sentence's **Remove**). |
| `/api/knowledge/topic/delete_page` | `{ topic_id }` | `{ deleted: true }` |
| `/api/knowledge/topic/correct` | `{ topic_id }` | The topic view (**That's not right**). |
| `/api/knowledge/erase` | `{ topic_id }` or `{ everything: true }` | `{ erased, notes_left, history_note }`; show `history_note`. |
| `/api/knowledge/declare` | `{ area_id, level, keep_explaining?, lecture_id? }` | `{ line }` |
| `/api/knowledge/refresher` | `{ refresher_id, action: "done" \| "later" \| "dismiss", lecture_id? }` | `{ lines }` |
| `/api/knowledge/settings` | `{ paused?, suggestions? }` (none reads) | `{ paused, suggestions }` |
| `/api/knowledge/context`, `/lines`, `/check`, `/nudge`, `/topic/propose` | As the MCP tools `ls_get_learner_context`, `ls_teaching_lines`, `ls_answer_check`, `ls_record_nudge`, `ls_edit_topic_page`. | |

Events are made from the course journal when it is written (and on the next knowledge request), with the app's topic and event ids, and committed with it. They live in `learner_repo/knowledge/`; `local/` is never synced. Sync stays fast-forward only.

### 5.3 HTTP Status Code Summary

- `200` — Success.
- `400` — Validation failure, unknown field, invalid URL/ID/enum, or disallowed self-report (`observed_run_required`, `answer_required`).
- `401` — Missing/invalid `X-Sidecar-Token` (`unauthorized`) or Git remote authentication failure (`auth_required`).
- `403` — Explicit sandbox network denial (`sandbox_network_blocked`, e.g., sandbox error message or `operation not permitted`).
- `404` — Unknown lecture, question, quiz, exercise, op, series, media file, or remote repository.
- `405` — Method not allowed (e.g., `GET` to a `POST` route).
- `409` — Concurrency/state conflict (`request_id_conflict`, `attempt_id_conflict`, `stale_version`, `stale_question`, `series_changed`, `repo_busy`, `diverged`, `dirty_worktree`, `overlay_cap_reached`, `supplemental_cap_reached`, `lesson_dismissed`, `anchor_missing`, `question_expired`, `request_expired`, `unexpected_remote_content`, `course_pin_unavailable`, `course_checkout_missing`).
- `413` — Request body exceeds `1 MiB` (`72 MiB` strictly on `/api/papers/upload` for base64-encoded 50 MiB PDFs + JSON envelope) in standalone `DevHost`.
- `422` — Invalid course repository tree or curriculum manifest (`invalid_course`).
- `500` — Unexpected internal error (`{ "error": "internal" }`; exception text logged by class name only, never returned).
- `502` — Non-sandbox network failure (`network_unavailable`, with optional `detail` such as `dns_failed`, `tls_failed`, `connection_refused`, `offline`, `timeout`; in hosted mode, includes `may_be_sandbox: true` when an unattributed network failure could also be sandbox-related).
- `503` — Missing/corrupt curriculum, storage lock/unavailable, missing Git, or unconfigured subsystem.

### 5.4 Shared Stdio MCP Server & Protocol Markers (`core/mcp/server.mjs`)

`core/mcp/server.mjs` implements stdio MCP `2024-11-05` with zero npm dependencies, exposing **47 tools**, **9 static resources**, and **2 resource templates** (covering all 8 portable skills):

- **What the teacher knows (11):** `ls_get_learner_context`, `ls_teaching_lines`, `ls_answer_check`, `ls_list_topics`, `ls_get_topic`, `ls_edit_topic_page`, `ls_declare_fluency`, `ls_correct_topic`, `ls_erase`, `ls_refresher`, `ls_record_nudge`.
- **Learning loop & review (13):** `learning_studio_status`, `get_current_lecture`, `get_next_step`, `submit_quiz_answer`, `update_progress`, `record_question`, `submit_remediation_proposal`, `get_due_reviews`, `start_diagnostic_probe`, `submit_probe_answer`, `list_propositions`, `upsert_proposition`, `launch_studio_ui`.
- **Notes (3):** `list_notes`, `save_note`, `delete_note`.
- **Paper reader (9):** `open_paper`, `list_papers`, `get_paper`, `update_paper`, `probe_paper`, `list_paper_code`, `read_paper_code`, `save_paper_code`, `request_paper_code_scaffold`.
- **Settings & prompts (5):** `get_settings`, `update_settings`, `get_prompt_overrides` (read-only); `update_prompt_override` and `reset_prompt_override` are UI-only (`Settings → Prompts`) and rejected over MCP with `403 ui_only_operation`.
- **Authoring & evolution (6):** `create_course_draft`, `add_graph_comment`, `approve_concept_graph`, `evolve_course`, `configure_course_remotes`, `push_course_branch`.
- **Static resources (9):** `learning-studio://status`, `course`, `concept-graph`, `settings`, `drafts`, `propositions`, `notes`, `papers`, `prompt-overrides` (plus `learning-studio://skill/<name>` for all 6 skills and templates `learning-studio://lecture/{lecture_id}`, `learning-studio://skill/{skill_name}`).

All **8** protocol markers routed by `plugin/rules/AGENTS.md`: `LEARNING_STUDIO_ASK_V1`, `LEARNING_STUDIO_AUTHOR_V1`, `LEARNING_STUDIO_GRAPH_REVIEW_V1`, `LEARNING_STUDIO_BUILD_SWARM_V1`, `LEARNING_STUDIO_EVOLVE_V1`, `LEARNING_STUDIO_NOTE_V1`, `LEARNING_STUDIO_PAPER_PROBE_V1`, and `LEARNING_STUDIO_PAPER_CODE_V1`.

---

## 6. Security, SSRF & Privacy Invariants

1. **Identifier allowlists:**
   - `series_id` / `catalog_id`: `^[a-z0-9][a-z0-9_-]{0,63}$`, excluding reserved names `con`, `prn`, `aux`, `nul`, `com1`, `lpt1`, `git`, `inbox`, `state`, `overlays`, `courses`, `standalone`, `notes`, `papers`, `propositions`.
   - `lecture_id` (base): `^L[0-9]{2}$` (`L01`–`L24` in the 24-lecture schema). `lesson_id` (supplemental): `^SUP-[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{8}$`.
   - `question_id`: `^Q-[0-9a-z]{6,12}-[0-9a-f]{8}$` (timestamp + SHA-256 of `<series_id>|<request_id>` so the shared `inbox/` cannot collide across series). Diagnostic-miss synthetic IDs use `D-<10-hex>`.
   - `op_id`: `^OP-[0-9a-f]{10}$`. `gap_id`: `G-<10-hex>`. `event_id`: `E-<16-hex>`.
   - `request_id` / `attempt_id`: RFC 4122 UUID (`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`).
2. **URL & SSRF guards:**
   - **Git remotes (`validateRemoteUrl`):** `https://` only, `≤ 400` chars, hostname contains `.`, no userinfo/query/fragment/control/whitespace/`\`/`'`/`"`/`` ` ``/`$`/`;`/`|`/`&`/`<`/`>`/`%`, no raw dot segments (`/./`, `/../`), no `//`, no path segment starting with `-`.
   - **Remote catalog (`validateCatalogUrl` & `fetchCatalogBytes`):** `https://` only, `≤ 600` chars, no userinfo/query/fragment/port/dot-segments, path must end in `.json`, `publicHost()` rejects single-label hosts, IPv4 literals, IPv6 bracketed hosts, trailing dots, and `localhost`/`.local`/`.internal`/`.lan`/`.home`/`.test`/`.invalid`. Manual redirects only (`MAX_REDIRECTS = 3`), each target re-checked as `https:` + `publicHost` + no port/credentials. Hard `5,000 ms` total abort deadline, `2 MiB` streaming byte cap (`Content-Length` + chunk counting), `credentials: 'omit'`, `cache: 'no-store'`, `referrerPolicy: 'no-referrer'`. *(Note: DNS rebinding is bounded by the host sandbox blocking outbound HTTP by default rather than pre-connect DNS pinning in Node.)*
   - **Paper Reader (`fetchSafeBytes` in `lib/paper_reader.mjs`):** Public-host `https://` only, no credentials or ports (query strings allowed on explicit `source_url`/`pdf_url`), `publicHost()` rejects IP literals and internal TLDs/suffixes (including `.corp`, `.arpa`, `.localdomain`, `.intranet`, `.local`, `.internal`, `.lan`, `.home`, `.test`, `.invalid`, `localhost`), manual redirects (`MAX_REDIRECTS = 3`, canceling 3xx bodies and re-validating every `Location`), plus **per-hop DNS resolution** via `dns.promises.lookup(..., { all: true })` checked against fail-closed `isPrivateOrReservedIp()` (skipped when `HTTPS_PROXY`/`https_proxy` is set, keeping lexical `publicHost()` and any injected test `lookupImpl`; IPv4 `0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`, `>=224.0.0.0`; IPv6 `::`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`, zone IDs, and IPv4-mapped/compatible IPv6). Timeouts: `10 s` metadata (`1 MiB`), `30 s` PDF (`50 MiB`, `%PDF-` magic header check).
   - **Prompt persona overrides (`lib/prompt_overrides.mjs`):** 7 roles (`tutor`, `course_author`, `course_evolve`, `book_to_course`, `paper_reader`, `study_notes`, `prober`), stored mode `0600` at `<dataRoot>/prompt_overrides/<role>.json` outside Git (`≤ 4,000` chars, `≤ 50` revisions). Sanitized via shared case-insensitive `sanitizePersonaFragment()` (strips/neutralizes `LEARNING_STUDIO_*`, `CONTEXT_JSON:`, `PERSONA_PREFERENCES` markers, `<`/`>`/backticks, and control chars) and injected only inside a bounded `PERSONA_PREFERENCES` / `END_PERSONA_PREFERENCES` style-only block; protocol envelopes, `CONTEXT_JSON`, `proposal_path`/`inbox_dir`, and data-only boundaries remain immutable.
   - **Course/remote separation:** A course submodule URL cannot equal `origin` (`course_url_is_learner_remote` / `remote_is_course_url`), and `remote.origin.pushurl` must equal `remote.origin.url` (`remote_push_url_mismatch`).
3. **Media containment:** `^lecture_[0-9]{2}/[A-Za-z0-9_-]+\.(mp4|png|jpg|webp)$`, `≤ 32 MiB`, strictly allowlisted from base lecture `media[]`, verified via `lstatSync` (regular file, non-empty) and `realpathSync` matching and residing inside `mediaRoot`.
4. **Server-side grading & answer redaction:** `curriculum_loader.mjs` recursively strips `answer_index`, `correct_index`, `answer`, `tolerance`, and `answer_key` from every public lecture payload, and `studio.mjs` strips them from `insert_pop_question` and embedded warm-up/gate checks. Correct answers and explanations are revealed only after at least one recorded attempt.
5. **Prompt-injection containment:** `questionLine()` flattens all whitespace, replaces `<`/`>` with `‹`/`›` and backticks with `'`, and clips at `600` chars. `CONTEXT_JSON` is a single line with `<`, `>`, `` ` ``, `U+2028`, and `U+2029` Unicode-escaped. `proposal_path` is computed strictly by the server (`Storage.inboxPath()`). Proposal ingestion enforces `≤ 64 KiB`, strict `unknown_key` rejection, symlink rejection (`lstatSync`), fatal UTF-8 decoding, and `3 s` incomplete-write grace window.
6. **Non-leaky errors:** Raw Git stderr and unexpected exception messages are never returned to clients.
7. **Privacy boundaries (three separate surfaces):**
   - **Host chat:** Clicking **Ask & save** sends the question and frozen context snapshot to the host's agent conversation, governed by the host's normal retention policy.
   - **Git backup:** Local only by default. Local Git is **not** encrypted, and Git history retains questions, progress, and gaps even after later dismissal or deletion. Pushing to a remote happens only after configuring a private `https://` `origin` and pressing **Pull & push**; Learning Studio cannot verify whether a remote repository is private.
   - **External requests:** YouTube embeds load strictly in the browser from `https://www.youtube-nocookie.com` only after the learner clicks **Load video player** (routed through the local `/yt-embed` relay on non-HTTP opaque origins or raw `127.0.0.1` loopback to avoid YouTube Error 153). Remote catalog fetch occurs when a URL is saved or on the first open of **Explore** in a session, and the result (including a failure) stays cached until **Refresh** is pressed, the URL changes, or the sidecar restarts. Optional Paper Reader fetches (arXiv Atom metadata and explicit HTTPS PDF URLs) occur only when the learner opens a paper with remote fetch enabled and are gated by `fetchSafeBytes` (per-hop DNS SSRF guard, max 3 redirects). Uninstalling the plugin leaves `${PLUGIN_DATA}` intact.
