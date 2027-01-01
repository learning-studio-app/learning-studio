# Learning Studio

A lightweight, **course-free**, Git-native study environment that lives inside
an agent host such as the Antigravity app (and connects to Claude Code, VS Code,
Zed, and ChatGPT/Codex via its stdio MCP server). It plays the lecture, runs the
reading, the exercises and the quizzes beside it, opens research papers with an
embedded PDF viewer and expert sidebar, tracks anchored study notes and cited
propositions, and puts the host's own agent conversation on the right as your
tutor. When a question shows that a foundation is missing, the course changes
for you: a short bridge and check questions appear in the current lecture, the
lectures that depend on that idea get a warm-up, and for a larger gap the tutor
can add a whole supplemental lesson to your roadmap.

**Courses live strictly outside the plugin.** The default portable tarball
(`~670 KB` / `~0.65 MiB`) ships zero courses, zero media, and zero labs. On a fresh workspace
with no course mounted (`no_course_mounted: true`), Studio opens cleanly on
**Explore** (with **Mount from Git URL…**, **Connect Remote Catalog**, and
**+ Create Course**), while **Papers** and **Notes** work standalone
immediately. The standalone flagship course series — *LLM Research Engineer
2027* (`courses/llm-research-engineer-2027/` in the source repository) — is
exported as its own Git repository and mounted as a read-only submodule: 24
two-hour lectures in six phases over a 71-concept prerequisite graph (547
segments, 48 core hours plus 20 h 55 min of designated homework), **77 cited
propositions** (0 cycles, 119 premise edges, 121 citations with concrete paper
sections verified in the v2 citation audit across all 48 papers), **64
prediction-before-explanation gates** (2–3 per lecture), **25 narrated Manim
animations**, **26 technical diagrams**, **240 MCQs**, and **24 runnable JAX
labs** (`labs/lecture_01/`–`labs/lecture_24/`, all 96 exercises marked
`starter_status: "bundled_runnable"`) extending one codebase, `nanolm`.

What ships for any course's exercises is stated per exercise, in the course data
and on every exercise card:

| `starter_status` | What ships |
|---|---|
| `"bundled_runnable"` (all 96 exercises of `L01`–`L24` in the flagship 2027 series) | A runnable lab (`labs/lecture_NN/`): starter file (`exercises.py`), reference solutions (`solutions.py`), tests (`lab_test.py`), `requirements.txt`, `README.md`, and a copyable `pytest` command. |
| `"guided_spec"` (supported for future/authored courses) | A **guided implementation spec**, self-assessed: the functions to write, a suggested module and a concrete expected result. No starter or test files ship, and the pane shows no `cd` line and no test command for them. |

## What is in the pane

| Section | What it is for |
|---|---|
| **Lecture** | One step at a time, driven by a single step cursor across all 9 step kinds plus detours and supplemental lessons: click-to-load YouTube clip (with local `/yt-embed` relay on opaque origins to prevent YouTube Error 153), narrated animation, diagram, reading, paper excerpt, exercise, check (with optional `Low \| Medium \| High` confidence pills and think-out-loud reasoning), break/recap, and **prediction-before-explanation gates** (locking explanation/media until committed or skipped, with side-by-side comparison and Ask pre-fill). Collapsible outline grouped by goal (drawer below 1,000 px), `← Prev · Ask about this · Next →`, reversible **Focus** control, contextual details, inline step notes, and **All lecture materials**. |
| **Gaps & Roadmap** | Un-cued **FSRS v5** `Due for Review` deck (hides concept title until answered), upfront **Quick Diagnostic Probe** card (duplicate/out-of-scope protected), actionable suggested review cards (**Start / Later / Not needed**), **Cited Propositions & Recommended Paper Sections**, and the question history + 10-column audit log behind **Why suggested? / Audit log**. Below it, the **Base \| Personalized** roadmap distinguishes available and planned lectures and collapses future phases. |
| **Papers** | **Immersive Research Paper Reader** — works standalone even with zero courses mounted (`no_course_mounted: true`) or launched from course paper segments, references, and proposition citations. Open by arXiv ID/URL, HTTPS PDF URL, or local `.pdf` upload; embedded PDF viewer served via authenticated `POST /api/papers/pdf` -> Blob URL (binary PDFs stored in `local/papers/<id>.pdf` outside Git, max 50 MiB, `%PDF-` magic check, per-hop DNS SSRF guard). Includes a 4-tab expert sidebar: **Probe** (6 focus chips + `LEARNING_STUDIO_PAPER_PROBE_V1`), **Notes & Propositions**, **Implement & Code** (`learner_repo/papers/<id>/code/` + `LEARNING_STUDIO_PAPER_CODE_V1`, zero sidecar code execution), and **Related Papers** (plus `Copy COPYRIGHT.md row`). |
| **Explore** (default when empty) | **Course Catalog**: when no course is mounted, offers **Mount from Git URL…**, **Connect Remote Catalog**, and **+ Create Course**; otherwise leads with a resume hero, explicit `available · planned` counts, and **Preview map** for previews. **Concept Map**: opens on the selected concept and its direct neighbors (with **Full map**, jump-to-match search, **Back**, **List** view, cited propositions in the inspector, and **Resume this step**). |

Top-bar actions include:
- **Notes** — slide-over drawer (`learner_repo/notes/`) for creating,
  filtering, pinning, editing, deleting, exporting as Markdown, and sending
  anchored human or LLM-directed notes (`LEARNING_STUDIO_NOTE_V1`).
- **Companion** — always-visible button opening the compact **Study Companion**
  view (also available from any conversation toolbar). It uses the same one-shot
  **Ask about this** pin and follows the Studio's open step without ever moving
  the Studio's saved place.
- **Settings** — 4-tab slide-over drawer:
  1. **Repositories & Sync** — active course, privacy summary, and (under **Advanced**) paths, hashes, submodule management, remote `origin`, and recent commits.
  2. **Agents & Swarm** — default Ask agent/model, agent list, and concurrent `parallel_workers` (`1`–`8`, default `3`).
  3. **Course Drafts & Contributions** — locally authored/forked courses under `authored_courses/<slug>/` and branch/PR publishing.
  4. **Prompts** — versioned machine-local persona overrides for **7 roles** (`tutor`, `course_author`, `course_evolve`, `book_to_course`, `paper_reader`, `study_notes`, `prober`) with unified line diff, `Revert`, and `Reset to Default` (stored `0600` outside Git, spoof-sanitized, immutable protocol envelope).
- **Open tutor chat** — quiet button shown only when a course-scoped tutor
  conversation already exists and the host supports split view.

## How the course adapts

A lecture segment is pitched at a tier (1 math … 5 frontier). A question is
evidence about a concept, which has a tier too. The contrast is the signal:

```text
contrast_delta = T_lecture − T_concept                    (signed)
gap_score      = depth × probe_weight × (1 − mastery)
                 depth: contrast_delta when ≥ 1; a small fixed credit for a
                        same-tier prerequisite from an earlier lecture
                 probe: "what is X?" 1.0 · "how do I compute X?" 0.75 ·
                        "why does X…?" 0.5 · derive / critique 0.25
```

| Result | What happens |
|---|---|
| on level (the lecture teaches it, or a low score) | the tutor answers; nothing is added |
| minor | one check question here |
| moderate | bridge card + two check questions here, a warm-up at the start of the next lecture that relies on the concept |
| severe | the same, plus one diagnostic per unproven prerequisite and a prerequisite check in the next dependent lecture |
| stretch (taught later) | a short "ahead of the curve" card |
| tangent (not needed here) | at most a warm-up where it is next needed |

Example: during the worked VJP example of Lecture 1 (tier 2) you ask "what is a
Jacobian?" (tier 1, a concept the lecture reviews). 1 × 1.0 × (1 − 0.3) = 0.7,
a *moderate* gap: a Jacobian bridge and two checks appear under that segment
and Lecture 4 gets a warm-up. Two correct checks in a row with mastery at 0.6
or more close the gap; reading a card never counts as evidence. A lecture
grows by at most 30 minutes; anything beyond is held for a bridge session.
Base lectures are never edited: every change is an entry in a per-lecture
overlay that you can dismiss or restore.

**Supplemental lessons.** When a gap is too large for a card, the tutor may
propose an `insert_lesson`: a complete 5 to 60 minute lesson of its own
(reading, exercise and check steps) that is anchored *before* or *after* one
base lecture. Learning Studio validates it as strictly as any other proposal,
stores it in your private repository (never in the course) and shows it in the
lecture list and on the Personalized roadmap as a dashed **Supplemental
lesson · Added for you** card. Inside the lesson a banner shows its status
(**Active**, **Completed** or **Dismissed**) with **Mark complete**,
**Reopen**, **Dismiss** and **Restore**; dismissing the lesson you are in
returns you to its anchor lecture. At most **12** supplemental lessons can be
active at once; a further one is refused until you complete or dismiss one.
A lesson's exercises are written by the tutor, so any command they suggest is
labelled *Suggested by the tutor — review before running in your terminal* and
is limited to a plain `python -m pytest <path>` shape. The **Base** roadmap,
and the lecture sheet opened from it, show the course as authored with none of
this.

Every question takes two passes, and Learning Studio is the only writer:

```text
 Learning Studio                                 Host conversation (tutor)
 ───────────────                                 ─────────────────────────
 Ask & save  [JVP animation · 0:09]
   │
   ▼
 1 local pass: keywords + contrast        ───►   prompt LEARNING_STUDIO_ASK_V1
   bridge and checks appear at once                │ answers in chat:
                                                   │ intuition, math, JAX
                                                   ▼
 3 validate, re-score, commit             ◄───   2 one proposal file in
   journal · state · overlays · git                inbox/<question_id>.json
   │
   ▼
 4 the pane refreshes within a second or two:
   "Tutor added a remedial bridge for Jacobian matrix & 1 pop question"
```

The tutor can confirm the local reading, tailor the bridge to your question,
or overrule it (`no_gap`), in which case the provisional cards are withdrawn.
Tiers, severity, ids and the 30-minute cap are always computed by Learning
Studio, never taken from the proposal. The bundled `learning-tutor` skill and
a short always-on rule teach the host agent this protocol.

**First question in a host.** The first time the tutor answers, the host may
ask **"Allow read access to this path?"** for
`skills/learning-tutor/SKILL.md` inside the plugin's install directory. That
file is the tutor protocol, and reading it is all the request covers. Approve
it once. Until you do, your question keeps the bridge from the local pass and
no tutor proposal arrives; nothing is lost, and the proposal is applied as
soon as the tutor writes it.

## Protocol markers & MCP surface

`rules/AGENTS.md` triggers **only** when a message starts with one of the **8**
protocol markers below, routing to the matching skill among the **7** portable
skills (`skills/` and byte-identical `plugin/skills/`):

| First-line marker | Skill(s) | Purpose |
|---|---|---|
| `LEARNING_STUDIO_ASK_V1` | `learning-tutor` | Pinned lecture question + remediation proposal (incl. `detected_propositions[]` / `proposed_propositions[]` and `insert_lesson`). |
| `LEARNING_STUDIO_AUTHOR_V1` | `course-author` *(+ `book-to-course` if books present)* | Initialize a new course repo and draft its concept graph. |
| `LEARNING_STUDIO_GRAPH_REVIEW_V1` | `course-author` *(+ `book-to-course`)* | Revise a concept graph from human review comments. |
| `LEARNING_STUDIO_BUILD_SWARM_V1` | `course-author` *(+ `book-to-course`)* | Author approved lectures `n` at a time (`parallel_workers`). |
| `LEARNING_STUDIO_EVOLVE_V1` | `course-evolve` *(+ `book-to-course`)* | Update an existing course on a contribution branch for a PR. |
| `LEARNING_STUDIO_NOTE_V1` | `study-notes` | Create, refine, expand, or fact-check an anchored study note. |
| `LEARNING_STUDIO_PAPER_PROBE_V1` | `paper-reader` | Gap/mastery-aware research paper co-reading probe. |
| `LEARNING_STUDIO_PAPER_CODE_V1` | `paper-reader` | Scaffold runnable paper algorithm code in the user's workspace. |

The bundled zero-dependency stdio MCP `2024-11-05` server (`mcp/server.mjs`,
registered automatically in Antigravity via `mcp_config.json`) exposes
**47 tools** and **9 static resources** (plus 2 templates covering lectures and
all 8 skills), coordinating with the sidecar through `local/.writer.lock` and
`local/.writer.endpoint` in either boot order (with `inbox/` retained as a
fallback when MCP tools are unavailable):

- **Learning loop & review (13):** `learning_studio_status`, `get_current_lecture`, `get_next_step`, `submit_quiz_answer`, `update_progress`, `record_question`, `submit_remediation_proposal`, `get_due_reviews`, `start_diagnostic_probe`, `submit_probe_answer`, `list_propositions`, `upsert_proposition`, `launch_studio_ui`.
- **Notes (3):** `list_notes`, `save_note`, `delete_note`.
- **Paper reader (9):** `open_paper`, `list_papers`, `get_paper`, `update_paper`, `probe_paper`, `list_paper_code`, `read_paper_code`, `save_paper_code`, `request_paper_code_scaffold`.
- **Settings & prompts (5):** `get_settings`, `update_settings`, `get_prompt_overrides` (read-only; `update_prompt_override` and `reset_prompt_override` are UI-only in **Settings → Prompts** and return `403 ui_only_operation` over MCP).
- **Authoring & evolution (6):** `create_course_draft`, `add_graph_comment`, `approve_concept_graph`, `evolve_course`, `configure_course_remotes`, `push_course_branch`.
- **Resources (9):** `learning-studio://status`, `course`, `concept-graph`, `settings`, `drafts`, `propositions`, `notes`, `papers`, `prompt-overrides` (templates: `learning-studio://lecture/{lecture_id}`, `learning-studio://skill/{skill_name}`).

## Your data: a private Git repository

No server and no account. Your progress is a local Git repository, and each
mounted course is a Git submodule inside it, so course updates and personal
history never mix.

```text
<plugin data>/                       the host's private data directory for the
                                     plugin named "learning-studio"
  learner_repo/                      your private repository (branch main)
    courses/<series_id>/             mounted course: a submodule pinned to one commit
    state/<series_id>/learner_state.json      (incl. proposition_mastery & FSRS state)
    state/<series_id>/gap_journal.jsonl       append-only audit log
    state/<series_id>/propositions.jsonl      course-scoped cited propositions
    propositions/standalone.jsonl             standalone cited propositions
    overlays/<series_id>/LXX.overlay.json     your changes to each base lecture
    overlays/<series_id>/course.overlay.json  index of your supplemental lessons
    overlays/<series_id>/lessons/SUP-….json   one file per supplemental lesson
    notes/<year>/<date>-<slug>.md             a note, as the app writes it
    notes/anchors/<source>.jsonl              where each note belongs
    notes/<scope>.jsonl                       older notes, still read (<series_id> or standalone)
    papers/<paper_id>/paper.json              paper metadata, probes & reading state
    papers/<paper_id>/code/<file>             reference snippets (never executed here)
    inbox/                           tutor proposals; ignored by Git
  authored_courses/<slug>/           locally authored or forked course Git repos
  settings.json                      machine-local preferences (never committed)
  prompt_overrides/<role>.json       versioned persona overrides (mode 0600, untracked)
  local/                             untracked locks, in-flight txns & binary PDFs
    papers/<paper_id>.pdf            downloaded/uploaded PDFs (0600, max 50 MiB, untracked)
```

*(When built with the optional `--include-bundled-course` offline-demo flag, a
reproducible local bare seed also lives at `seeds/<series>.git/`.)*

*   **Local only by default.** Each learning action becomes a small commit.
    Nothing is fetched or pushed unless you press a button.
*   **Remote backup and sync are opt-in.** In
    **Settings → Repositories & Sync** you can set a private `https://` origin
    and then **Pull** or **Pull & push**. A push uploads your whole learning
    history (excluding untracked binary PDFs in `local/papers/`,
    `prompt_overrides/`, `settings.json`, and `inbox/`). Commit subjects are
    generic and never contain learner text. When two devices have both gone
    on, a pull merges them with an ordinary merge commit; nothing is forced or
    rewritten, and a file that cannot be merged is kept in `local/` and
    reported. On a fresh machine, a pull
    restores your backup automatically only when the local repository still
    holds nothing but its pristine bootstrap history — either the single
    zero-course bootstrap commit (`Initialise private learner repository`, with
    only `.gitignore` and zero learner directories), which automatically
    restores **learner-only** backups (no `.gitmodules` or mounted course
    submodules), or, for an optional
    bundled-course install, the 2-commit bootstrap with matching mounted series
    and locally available pinned commits. A backup that registers unavailable
    or newly added courses (including any mounted course submodule on a fresh
    zero-course install) or moves a remote course pin is not applied silently
    (`409 course_pin_unavailable`): the drawer
    says what differs and which `git` commands to run yourself after checking
    them. It is not a multi-device sync.
*   **What a pull may contain.** Only regular non-executable files in the
    learner layout above are accepted (including `propositions.jsonl`,
    `propositions/standalone.jsonl`, `notes/<scope>.jsonl`,
    `papers/<id>/paper.json`, and `papers/<id>/code/<file>`). A backup that
    carries a symbolic link, an executable, a PDF, or a file outside that
    layout is rejected whole, and nothing is pulled.
*   **If the host's sandbox blocks the network**, the drawer shows the exact
    `git` commands to run yourself, with the sidecar stopped.
*   **More courses.** **Mount from Git URL…** in **Explore** (or **Add course**
    under **Settings → Repositories & Sync → Advanced**) mounts any course
    repository as a submodule; **Update course** moves the pin. Your state,
    propositions, notes, and overlays are kept per series. If a mounted
    course's files stop matching the commit it is pinned to, the drawer says
    so. `package_portable.sh --series-export DIR` turns
    `courses/llm-research-engineer-2027/` (paired with `labs/lecture_01..24/`)
    into a standalone course repository using the canonical slug
    `llm-research-engineer-2027` (a `-remote` suffix is used only when combined
    with `--include-bundled-course` to avoid colliding with a bundled demo
    mount).
*   **One writer.** A fenced lock file (`local/.writer.lock`) with an owner
    token keeps a second Learning Studio process from writing the same data
    directory (failing closed with a `{ held: false }` sentinel). In standalone
    and MCP modes, the lock-holding engine publishes `local/.writer.endpoint`
    (`0600`, `127.0.0.1`, token-verified with `timingSafeEqual`) so a second
    engine (such as VS Code UI + MCP in either boot order) proxies requests to
    the sole writer cleanly.
*   **Privacy.** The history contains your questions, progress and gaps, also
    after later deletions. Local Git is not encryption, and a remote is only as
    private as you make it. Learning Studio cannot check that for you.
*   The host agent can read and write only `learner_repo/inbox/`,
    `authored_courses/`, and `settings.json` (never `learner_repo/state/`,
    `overlays/`, `notes/`, `papers/`, `propositions/`, `prompt_overrides/`, or
    `courses/`).

If `git` is not installed, Learning Studio still opens cleanly (keeping
standalone notes, papers, and propositions — plus any course passed via
`--curriculum-dir` or `--include-bundled-course` — as plain files without Git
history).

## Explore courses: the parent catalog

Courses are listed in a **parent catalog**: one small `catalog.json` that
lives in its own repository and is referred to by its `https://` address. It
holds, for each course series, a title, an excerpt, the stack, lecture counts,
phases, the address of the course's own Git repository, and a preview of its
concept graph. It holds no lectures and no learner data.

```text
parent catalog repository            course repositories (one per series)
  catalog.json  ──lists──►             course-llm-research-engineer  (mounted as llm-research-engineer-2027)
  schemas/catalog.schema.json          robotics-trajectory-control/  (preview)
  README.md                            ...
                                              │ git submodule
                                              ▼
                              <plugin data>/learner_repo/courses/<series_id>/
```

*   **Works offline.** A snapshot of the catalog ships inside the plugin
    (`sidecars/learning_studio/catalog/catalog.json`), so **Explore**
    needs no network.
*   **Remote is opt-in.** Paste the address of a raw `catalog.json` into
    **Connect Remote Catalog** (the official catalog is published at
    https://github.com/learning-studio-app/catalog — raw URL
    `https://raw.githubusercontent.com/learning-studio-app/catalog/main/catalog.json`).
    It must be plain `https://`, end in `.json`,
    and carry no credentials, query or port. Learning Studio then fetches that
    one file (5 second limit, 2 MiB limit, HTTPS-only redirects) when you save
    the address or first open **Explore** in a session, keeps that result
    (including a failure) cached until you press **Refresh**, change the URL or
    restart, and validates it strictly before use. The
    address is saved in `<plugin data>/local/catalog_config.json`: it stays on
    this machine and is never committed or pushed.
*   **Clear fallback.** If the file cannot be fetched or is not a valid
    catalog, the bundled snapshot is shown instead, with the reason. Inside a
    host, the plugin's sandbox declares `allowed_http_hosts: ["export.arxiv.org",
    "arxiv.org", "raw.githubusercontent.com", "github.com"]` by default (blocking all other
    outbound HTTP, and requiring Node.js ≥ 22.21 so `fetch` honors
    `HTTPS_PROXY`); to use a custom catalog host or another hosted course Git repo
    there, add its host to `sandbox.allowed_http_hosts` in
    `sidecars/learning_studio/sidecar.json` and restart the sidecar.
*   **Add course** mounts a listed course to your learner repository as a
    submodule, matching **Add course** in **Settings → Repositories & Sync → Advanced**. A
    course with no published repository is a preview: you can read its excerpt
    and open **Preview map** without logging questions against your active
    course.
*   **Concept Map** works for every course. For an installed course it shows
    your observations, mastery, open gaps, the lecture that teaches each concept
    and its remedial bridge. For a course you have not installed it is the
    preview from the catalog, marked as such.

`package_portable.sh --catalog-export DIR` writes the parent catalog as a
stand-alone directory, ready for `git init`. The catalog format is described
by `schemas/catalog.schema.json` in that directory.

## Install

Requirements: **Node.js `>=22.21 <23` or `>=24.5`** on `PATH` (required by
`engines.node` and so `fetch` honors `HTTPS_PROXY` inside a host sandbox —
Node.js `23.x` and `24.0`–`24.4` lack sandbox `HTTPS_PROXY` support in built-in
`fetch`; the host starts the sidecar with `node main.mjs` and supplies the
Sidecar SDK; there are no npm packages to install), **Git** for the learner
repository, and for the lab a separate Python 3.11 or 3.12 environment.

### The Antigravity app (portable bundle)

Build the course-free bundle (~670 KB / ~0.65 MiB) once from a source checkout, then
install it anywhere:

```shell
bash package_portable.sh --out /tmp/learning-studio-dist     # in plugin/ (course-free)
tar -xzf learning-studio-portable-1.0.0.tar.gz               # on the target machine
bash learning-studio/install.sh
```

`install.sh` copies the lightweight plugin to
`~/.gemini/config/plugins/learning-studio/` (course-free by default; zero
bundled courses, media, or labs). It downloads nothing. Pass
`--include-bundled-course` to `package_portable.sh` and `install.sh` **only**
if you explicitly want an offline demo bundle that embeds the flagship course
and copies editable labs (`lecture_01/`–`lecture_24/`) to
`~/learning-studio-labs/`. Then restart Antigravity, check `agy plugin list`
(enable with `agy plugin enable learning-studio` if needed) and open
**Learning Studio** under Extensions in the left sidebar.

Options: `--dest DIR`, `--lab-dir DIR`, `--no-lab`, `--include-bundled-course`,
`--dry-run`, `--uninstall`. Reinstalling replaces the plugin files in one step
and never touches your data or files you already have in the lab directory.
Keep the install directory named `learning-studio`: the host keys your data on
it.

The installer protects your work and its own source before it changes anything,
for an install and for `--uninstall` alike:

*   `--dest`, `--lab-dir` and the directory you install from must not be the
    same directory or contain one another (symbolic links are resolved first).
    A lab copy inside the install directory would be deleted by the next
    reinstall, so that combination is refused.
*   Every install carries a `.learning-studio-installed` marker. Only a
    directory with that marker (or with the shape of an older install) is ever
    replaced or removed; a source checkout or an unpacked bundle is not.
*   When installing from an unpacked portable bundle, `install.sh` requires
    `MANIFEST.sha256` to be present and verifies both every file's SHA-256
    checksum (when `sha256sum` or `shasum` is available) and **exact file-set
    equality** (refusing to install if any core entry is missing or any extra
    unmanifested file was added under `skills/`, `rules/`, `sidecars/`, `mcp/`,
    or elsewhere in the bundle). Note that `MANIFEST.sha256` is a **transfer
    corruption and accidental-modification integrity check**, **not** a
    cryptographic authenticity guarantee (for authenticity, verify the tarball
    against a separately published checksum or signed release). `LAB_ROOT` is
    resolved only when labs are actually being installed
    (`--include-bundled-course` with labs present).
*   The sidecar learns where your labs are from `install_info.json`
    (`lab_root`, plus `lab_dir` for the Lecture 1 lab).


## Try it without a host

```shell
cd sidecars/learning_studio
# Course-free preview (opens Explore; Papers & Notes work immediately)
node main.mjs --standalone --simulate-tutor

# Preview with the flagship course loaded from the repo root
node main.mjs --standalone --simulate-tutor \
  --curriculum-dir=../../../courses/llm-research-engineer-2027 \
  --media-dir=../../../courses/llm-research-engineer-2027/media \
  --series-id=llm-research-engineer-2027
```

This prints a Studio and a Companion URL (loopback only, with a per-run
token) backed by disposable synthetic data. `--simulate-tutor` plays the
agent: a few seconds after you ask, a proposal arrives and the pane updates
(severe gaps, or questions that explicitly ask for a supplemental/mini lesson,
also emit a valid `insert_lesson` in preview mode).
Useful flags: `--port=4173`, `--data-dir=/abs/dir`, `--no-git` (plain-file
fallback), `--remote-catalog-file=catalog.json` (answers any remote catalog
address from a local file, to try **Connect Remote Catalog** without a
network); add `&theme=dark` to the URL. The preview stands in for the host bridge; it is not a host or a sandbox.

## The JAX labs and guided specs

**All 24 lectures of *LLM Research Engineer 2027* ship runnable JAX labs
(`labs/lecture_01/`–`labs/lecture_24/`, included when exported via
`--series-export`).** Each folder contains `exercises.py`, `solutions.py`,
`lab_test.py`, `requirements.txt`, and `README.md`. For example, from
`lecture_01/`:

```shell
python -m pip install -r requirements.txt
LAB_STARTER=1 python -m pytest lab_test.py::JacobianTest
```

`LAB_STARTER=1` tests **your** `exercises.py`. Without it the same tests run
the reference solutions, which says nothing about your work. Distributed-training
and multi-device serving labs (`lecture_13`–`lecture_16`, `lecture_21`) set
`XLA_FLAGS` for 8 virtual CPU devices automatically so every test runs on a
standard laptop. Future courses can also mix in self-assessed `guided_spec`
exercises, which the exercise card marks with a *Guided implementation spec ·
self-assessed* badge. The pane offers a lab folder only for the lecture it
belongs to and only when that folder really exists on your machine, so any
`labs/lecture_NN/` folder is picked up by the installer, the packager and the
pane automatically.

Learning Studio never executes code (not for labs and not in the Paper Reader's
**Implement & Code** tab): an exercise is marked done because you said so, and
the card says that.

## For developers

```text
plugin.json   README.md   install.sh   package_portable.sh
assets/logo.svg
rules/AGENTS.md                      routes all 8 LEARNING_STUDIO_*_V1 markers
skills/                              8 portable skills (byte-identical to ../skills/)
sidecars/learning_studio/
  sidecar.json   package.json   main.mjs
  lib/          gap engine, FSRS, probe, propositions, prompt overrides, notes,
                paper reader, curriculum loader, storage, reducer, Git, catalog,
                settings, authoring, routes
  public/       the pane (index.html, app.js, styles.css)
  catalog/      catalog.json, the offline snapshot of the parent course catalog
  test/         Node tests and small synthetic fixtures (test/fixtures/)
```

*(The flagship course lives outside `plugin/` at
`../courses/llm-research-engineer-2027/` and its 24 labs at `../labs/`.)*

Pure Node.js ESM with built-in modules only. Tests:

```shell
cd sidecars/learning_studio
node test/run_all.mjs        # or: node --test test/
```

`run_all.mjs` exists because some Node builds cannot discover files for
`--test`. The tests cover the gap engine (including the curriculum's own
conformance vectors from its reference engine), the two-stage reducer, crash
recovery and the writer lock, the Git learner repository, supplemental
lessons, the JSON Schemas against real records, the bundled course itself
(every `bundled_runnable` exercise has its files, every `guided_spec` exercise
names none), the course catalog (validation, the remote source and every
fallback, with an injected `fetch`), the concept graph and the HTTP surface,
on synthetic data in throwaway directories. They need `git` on `PATH`; the Git
tests are skipped without it.

`package_portable.sh` audits what it stages before it writes anything: the
bundle, a series export, a catalog export, and an MCP export all fail to
package if any staged file still names a host-internal product, path, or build
environment. All learner data is read and written through token-checked `POST`
routes (60 routes); `GET` serves only the pane's static files, the local
`/yt-embed` relay, and allowlisted media when an optional bundled course is
present.

## Privacy and safety

*   **Ask & save** sends your question and its frozen lecture context to the
    host's agent conversation, where the host's normal retention applies; chat
    follow-ups are not tracked by Learning Studio. For Git backup, nothing is
    pushed unless you configure a private origin and press **Pull & push**.
*   The sidecar makes no network requests unless you ask. The three cases are
    Git (when you press a sync or mount button), one HTTPS request for a remote
    catalog's `catalog.json`, and optional Paper Reader fetches for arXiv Atom
    metadata or an explicit HTTPS PDF URL (protected by a per-hop DNS SSRF
    guard, max 3 redirects, and 50 MiB / `%PDF-` validation; you can also
    upload a local PDF without network access). YouTube loads in your browser
    only after you click a video (routed via the local `/yt-embed` relay on
    non-HTTP opaque origins to prevent YouTube Error 153).
*   The sidecar runs with a least-privilege sandbox declaring
    `allowed_http_hosts: ["export.arxiv.org", "arxiv.org",
    "raw.githubusercontent.com", "github.com"]` (never
    unrestricted network): it reads its own files, writes only the plugin data
    directory, and allows outbound HTTPS only to arXiv (for optional Paper
    Reader fetches), `raw.githubusercontent.com` (for the official remote
    catalog at `https://raw.githubusercontent.com/learning-studio-app/catalog/main/catalog.json`),
    and `github.com` (for mounting official GitHub course repositories such as
    `https://github.com/learning-studio-app/course-llm-research-engineer.git`;
    Node.js ≥ 22.21 is required so `fetch` honors
    `HTTPS_PROXY`; when `HTTPS_PROXY`/`https_proxy` is set, Paper Reader skips
    default pre-connect DNS lookup while keeping lexical `publicHost()` checks).
    Add any additional custom catalog or course Git host explicitly only when needed.
*   Uninstalling the plugin leaves the plugin data directory in place. Back it
    up, or delete it, yourself.

## Status and limits

*   Verified with automated Node tests, the standalone preview in a browser,
    and a local run of `main.mjs` against the real Sidecar SDK (routing, token
    checks, media). **Not yet exercised inside a real agent host**, so plugin
    discovery, the agent bridge, split view, and sandbox enforcement (including
    `allowed_http_hosts: ["export.arxiv.org", "arxiv.org", "raw.githubusercontent.com", "github.com"]` proxy routing on
    Node.js ≥ 22.21 and whether `git` is available inside the sandbox) are
    unverified there. Remote Git sync has not been run against a real remote.
    The agent workspace URI assumes POSIX paths; Windows is untested.
*   The standalone flagship course (`courses/llm-research-engineer-2027/`) is
    not bundled in the default plugin; `catalog.json` points
    `llm-research-engineer-2027` at
    `https://github.com/learning-studio-app/course-llm-research-engineer.git`
    (while the two preview series remain `git_url: null`). You can mount it
    directly from **Explore**, export a standalone copy with
    `package_portable.sh --series-export` (canonical slug
    `llm-research-engineer-2027`), mount a local checkout in **standalone mode**
    via the opt-in `local_path` option on `POST /api/repo/series/add` (absolute,
    symlink-free directory outside `dataRoot`; `git_url` itself stays strictly
    `https://` and still rejects `file://`), or pass `--include-bundled-course`
    for an offline demo.
*   All 24 lectures ship runnable JAX labs (`labs/lecture_01/`–`labs/lecture_24/`)
    verified against CPU / 8-virtual-CPU-device test suites, plus 25 narrated
    Manim animations and 26 technical diagrams. Distributed-training and Pallas
    labs run on simulated CPU devices / `interpret=True` locally; multi-host
    TPU/GPU hardware benchmarking requires your own accelerator environment.
*   Git sync runs only when you ask, and courses mounted on two devices must
    match: differing course registrations or pins are not merged.
*   YouTube watch windows are
    suggestions. The embedded YouTube player may not report its playhead to
    the pane (after loading it displays *time unavailable* instead of a live
    playhead); when it does not, a video question defaults to the segment's
    chapter start and lets you enter a validated `m:ss` (or `h:mm:ss`)
    timestamp in the Ask box before sending (which assigns a fresh request ID).
    The pin labels whether the time is `(playhead)`, `(chapter start)`, or
    `(manual)`.
*   Bundled media is served whole and seeked in the browser, so files are kept
    small.
*   The local keyword pass is deliberately simple; the tutor's proposal is
    what corrects it.
*   Not published to a plugin marketplace. Before submitting, pick a final
    directory whose last component is `learning-studio` (it becomes the
    install identity and the data directory name).
