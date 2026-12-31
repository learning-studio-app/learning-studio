# 03 · UX & Interaction Specification

This document specifies the redesigned user experience and interaction contract for Learning Studio (implementing independent UX review **Items 1–11**, recording the **Item 12 NO-GO** decision, and adding **Learning Studio v2** surfaces and empty-workspace boot). It applies to the primary sidebar view (`data-view="studio"`) and the toolbar auxiliary pane (`data-view="companion"`).

---

## 1. Design Mandates (Items 1–12 Summary)

| ID | Priority | Decision | Core Requirement |
|---|---|---|---|
| Item 1 | P0 | **Cut** permanent tutor rail & redundant split button | Remove custom `#tutor` column, floating ask button, and duplicate "Split Agent Panel" button. Keep one quiet **Open tutor chat** button (visible only when a course-scoped conversation exists and split is supported). Move question history into **Gaps & Roadmap → Why suggested? / Audit log**. |
| Item 2 | P0 | **Keep** local-first pinned ask as a transient inline action | **Ask about this** freezes a snapshot on click, pauses media, allows **Repin** (new `request_id`). **Ask & save** writes `/api/ask` first, then hands off to a course-scoped conversation and dismisses the composer. Separate status badges and recoverable failure UI. |
| Item 3 | P0 | **Cut** media tabs & picker; single step cursor | One cursor drives top stage, outline, `← Prev · Ask about this · Next →`, contextual details, and pin across all 9 step kinds plus detours. Switching steps stops old audio/iframe immediately. |
| Item 4 | P0 | **Redesign** narrow layout & details | Breakpoints driven by **plugin pane width**: outline beside lesson at `≥ 1,000 px`, drawer at `< 1,000 px`, single scroll column at `≤ 760 px`. Zero clipped navigation, stale players, or horizontal page scroll across `1520 / 900 / 763 / 600 px`. |
| Item 5 | P0 | **Redesign** privacy & attribution copy | Separate host chat, local Git backup, and YouTube/catalog requests. Preview/non-active courses in Concept Map can never log questions against the active course (copy-only prompt + backend `409 series_changed`). |
| Item 6 | P1 | **Cut** redundant layout modes; **keep** Focus & resize | Replace the legacy 5-mode bar (`Cinema Focus`, `Deep Reading & JAX Lab`, etc.) with 3 destinations (`Lecture \| Gaps & Roadmap \| Explore`) plus reversible **Focus** (`Stage \| Notes`) and CSS-variable resizers (no DOM/media reset on resize). |
| Item 7 | P1 | **Redesign** outline & optional reviews | Group outline by learning objective, wrap active titles, remove repeated tier-pill spam, show duration + completion, consolidate optional bridge time separately (`+X min review`). Replace global bottom tabs with contextual **Details for this step** plus **All lecture materials** drawer. |
| Item 8 | P1 | **Redesign** Gaps & Roadmap as review-first | Lead with actionable review cards (**Start / Later / Not needed**). Put formulas, confidence, 10-column audit table, and question history behind **Why suggested? / Audit log**. Keep **Base \| Personalized**, distinguish `Available` vs `Planned`, collapse Phases 2–6, remove duplicate DAG. |
| Item 9 | P1 | **Redesign** Course Catalog around resume & availability | Lead with **Resume L01 · X/N steps** hero. Show explicit `available · planned` lecture counts instead of conflicting percentages. Preview courses show **Preview map** (no disabled repo button). Tuck remote catalog setup and technical inventories inside `<details>`. |
| Item 10 | P1 | **Keep** one Concept Map; default to direct neighbors | Open centered on the selected concept and its direct prerequisites/dependents, fitted to view; **Full map** is opt-in. Search jumps to and cycles matches (`‹` / `›`). Add **← Back**, **List** view toggle, and **Resume this step**. Headline observation counts instead of raw floats. |
| Item 11 | P2 | **Redesign** repository drawer | Rename **Repo & Series** → **Courses & data**. Lead with current course + `"Progress saved locally"`. Move filesystem paths, commit hashes, submodule URLs, add-course form, and recent commits under **Advanced**. |
| Item 12 | P2 | **NO-GO** on automatic native typed-turn tracking | Do not install `PreInvocation` or `UserPromptSubmit` hooks for automatic native chat capture (see §9). |

---

## 2. Top-Level Navigation & Views

### 2.1 Studio View (`/`, `data-view="studio"`)

The top bar (`header.topbar`) contains:
1. **Brand & lecture switcher** (`#lecture-switch`): opens the lecture picker dialog listing authoritative base lectures (`L01`–`L24`) with any active or completed supplemental lessons interleaved directly above/below their anchor lecture (completed lessons display a `Completed` badge), plus an **Unanchored supplemental lessons** group at the bottom when a course update removes an anchor lecture.
2. **Four-destination tablist** (`role="tablist"`, `aria-label="Sections"`): each tab carries `aria-controls` pointing to its `<section role="tabpanel" aria-labelledby="…">` (inactive panels have the `hidden` attribute):
   - **Lecture** (default when a course is mounted)
   - **Gaps & Roadmap**
   - **Papers** (Immersive Research Paper Reader — works standalone even when zero courses are mounted)
   - **Explore** (default when `no_course_mounted: true`; sub-tabs: `Course Catalog` and `Concept Map`)
3. **Top-bar actions:**
   - `Preview` chip (standalone mode only).
   - Open-gap / pace chip (shown only when `openGaps().length > 0`, e.g., `1 open gap · remedial pace`).
   - **Open tutor chat** (`#tutor-chat-button`): quiet ghost button shown **only** when `canSplit()` is true (`VIEW === 'studio' && !PREVIEW && typeof window.sidecar?.ui?.toggleConversation === 'function'`) **and** either `sessionStorage['ls.tutorId.<seriesId>']` or `window.sidecar.conversationId` exists.
   - **Notes** (`#notes-btn`): opens the right-hand **Notes** slide-over drawer (`#notes-dialog`) for creating, filtering, pinning, editing, deleting, exporting as Markdown, and sending anchored human or LLM-directed notes (`LEARNING_STUDIO_NOTE_V1`).
   - **Companion** (`#open-companion`): always-visible button to toggle the compact **Study Companion** view alongside the lesson.
   - **Settings** (`#settings-btn`): opens the 4-tab slide-over drawer (`#repo-dialog`: **Repositories & Sync**, **Agents & Swarm**, **Course Drafts & Contributions**, **Prompts**), with a status dot when Git failed to initialize or when the mounted course no longer matches its pinned commit (`course_source === 'submodule_modified'`).

### 2.1a Empty-Workspace Boot (`no_course_mounted: true`)

Because the default plugin ships **course-free**, booting with zero mounted courses renders cleanly without errors:
- Studio automatically lands on **Explore** (or stays on **Papers** if navigated there), presenting **Mount from Git URL…**, **Connect Remote Catalog**, and **+ Create Course**.
- **Papers** and **Notes** (plus standalone propositions, settings, and prompt overrides) work immediately with zero courses mounted.
- Opening **Lecture** or **Gaps & Roadmap** without a course shows a reusable empty-course card (`#lesson-empty`, hiding rather than clearing `#outline`/`#workspace` so mounting restores the shell cleanly) with actions **Explore Catalog**, **Open Paper Reader**, **Add Course by Git URL**, and **+ Create Course**.

### 2.2 Study Companion View (`/companion`, `data-view="companion"`)

Hides the 4-tab bar, **Notes**, **Companion**, **Settings**, and **Open tutor chat**. Displays the current pinned context, the **same one-shot `Ask about this` transient composer** (not a permanent second text box), recent ask statuses, and an optional link back to the full Studio view (`openHostRoute`).

**Follow mode.** The Studio owns the saved position (`learner_state.current`); the Companion follows it and never writes it.

- On every refresh, while no question is being written (`!S.ask`), the Companion compares `learner_state.current` (`lecture_id`, `segment_id`) with the position it last followed. When the Studio has moved (to another step, another lecture or a supplemental lesson), the Companion loads that lecture if needed and shows that step. A saved position inside a dismissed or unavailable lesson is not followed.
- While the ask composer is open the Companion holds still, so a pin cannot shift under the learner; it catches up when the composer closes.
- The step selector in the Companion is **local to the pin**: it changes which step the next question is pinned to, in this pane only. The Companion makes no `POST /api/progress/update` calls, so it can never overwrite the Studio's cursor or change where the Studio resumes. When the local choice differs from the Studio's position, the pane says so and offers **Back to the Studio's step**; otherwise it shows "Following the step that is open in the Studio."

### 2.3 Dialogs & Overlays

All overlays use native `<dialog>` elements: lecture picker (`#lecture-dialog`), 4-tab `Settings` drawer (`#repo-dialog`), `Notes` drawer (`#notes-dialog`), `All lecture materials` drawer (`#materials-dialog`), manual JSON `Import proposal` sheet (`#import-dialog`), `Create Course` dialog (`#create-course-dialog`), `Evolve Course` dialog (`#evolve-course-dialog`), diagram zoom lightbox (`#lightbox`), and item/orphaned-op detail sheet (`#detail-dialog`).

---

## 3. Single Sequential Lecture Flow

### 3.1 Page Order

1. Course / lecture switcher (top bar).
2. Step bar: **Outline** toggle · `Step k of N · start–end min` (with optional review minutes shown separately, never inflating `N` or `120 min`) · reversible **Focus** control (`Off | Stage | Notes`).
3. Full wrapped step title (`font-read`, `clamp(21px, 2.3vw, 27px)`), kind tag, duration, completion control, and learning objective.
4. **Primary stage** (`#stage-media` + `.stage-body`) — renders **only** the current step's activity.
5. **Action row** (`.step-nav`): `← Prev` · **Ask about this** · `Next: <title> →`.
6. Transient inline ask composer (`#ask-slot`) and recent ask status/review-suggestion strip (`#ask-status`).
7. **Details for this step** — contextual sections in the same vertical scroll flow, plus a secondary **All lecture materials** button.

Prose, code, and controls share a centered column (`.measure`, `max-width: 44rem`); only media frames expand wider (up to `.lesson-col` `max-width: 1000px`, or full width in Stage Focus).

### 3.2 Step-to-Stage Table (All 9 Base Kinds + Detours & Supplemental Lessons)

| Step Kind | Primary Stage | Contextual Details Below |
|---|---|---|
| `video` | Assigned YouTube clip facade (**click-to-load** via `https://www.youtube-nocookie.com/embed/<id>?rel=0&playsinline=1&enablejsapi=1&autoplay=1&start=...`, or via the local **`/yt-embed` HTTP relay** at `http://localhost:<local_http_port>/yt-embed?...` when running on a non-HTTP opaque origin such as desktop `plugin://` webviews where Chromium omits `Referer` and YouTube returns **Error 153**, or on raw `127.0.0.1` loopback), speaker/credit, suggested window (e.g., `0:00–5:00`), **Load video player** button, and external watch fallback link. | Key ideas, notes, transcript (if present), linked source resource. |
| `manim` | Assigned local MP4 fetched via authenticated `POST /api/media` into a seekable Blob URL (the public `GET /api/media` fallback is used only while the active course is the plugin's own read-only bundled copy), normal playback controls, chapter jump pills, and live `Player time m:ss / m:ss`. Blob URLs are cached per series and course version, so another course's file or an older revision is never shown. | Transcript/narration, derivation, and worked JAX check. |
| `diagram` | Legible 16:9 image (`object-fit: contain`, `cursor: zoom-in` opening `#lightbox`) with concise takeaway. | Alt-text explanation, annotated walkthrough, and related concepts. |
| `reading` | Compact central idea, key equation (Unicode math), or worked first step — **no empty or leftover player**. | Full prose, derivations, code snippets, references; expands naturally. |
| `paper` | Claim and why it matters, plus **Read in Paper Reader** launch action. | Attributed excerpt or clearly labeled paraphrase, verified source link, and limitations. |
| `exercise` | Exact task, expected result, progress controls (`not_started` / `in_progress` / `Mark done` → `self_reported_done`), and next action. **Never** displays a `"Run"` button because Learning Studio does not execute code; explicitly distinguishes self-report from observed tests. The card states which of the four exercise modes below applies. | Depends on the mode (see the table below); collapsible hints in every mode. |
| `quiz` | **Only** this step's eligible question(s) (filtered by `segment_id` and server-computed `quiz_visibility`), answer selection, optional **`Low \| Medium \| High` confidence pills** and **think-out-loud** textarea (`maxlength="600"`), and immediate server-graded feedback. High-confidence wrong answers show a calm misconception callout with **Ask tutor about my reasoning**. No duplicate global quiz deck. | Explanation (revealed after attempt), retry option, and related review links. |
| `break` | Pause prompt, optional countdown timer (`1 s` tick), and **Resume** / **Skip**. | Brief stretch/reflection prompt. |
| `recap` | Synthesis summary and **Finish** control. | Takeaways, review links, and jump to the next available lecture. |
| **Remedial detour** (`remedial_bridge` / anchored overlay ops) | Accent-bordered optional detour card: why suggested, added minutes (`+X min`), linked bridge/pop questions, and **Start / Later / Return** (or **Not needed**). Distinguishes terminal states: `Withdrawn` (empty or all dismissed with `superseded_by_tutor`), `Dismissed` (learner-dismissed, with restore hint), `Review complete` (green, all completed), and `Unavailable`. | Short worked explanation, linked checks, resources, and dismissal. Always preserves `returnId` (the exact step the learner came from, e.g., opening S08's review from S10 returns to S10). |
| **Supplemental lesson** (`SUP-*`) | Played through the **exact same** single-step lecture flow (`reading`, `paper`, `exercise`, `quiz`) with a subtle top banner: `"Supplemental lesson added for you · Anchor: before/after LXX · ← Return to base course"`. | Identical contextual details and independent `lecture_progress[lesson_id]`. |

**Prediction-before-explanation gates.** When a `reading`, `manim`, `diagram`, or `paper` segment defines `seg.prediction` (`64` authored gates across `L01`–`L24` in the flagship 2027 course, 2–3 per lecture), the stage explanation/media, `#stage-resizer`, and details stay locked behind the gate until the learner commits or skips: supports an optional hint, confidence pills, **Commit prediction & reveal**, **Skip & show**, `sessionStorage` persistence, a side-by-side comparison of the learner's prediction against the explanation, and **Ask tutor about my prediction** (pre-filling the transient Ask composer).

**Exercise modes.** An exercise is presented as runnable only when all of these hold: the lecture is a base lecture, `exercise.starter_status !== "guided_spec"`, `exercise.starter_file` is set, and `host.lab.available_labs` contains this lecture's own folder (`lecture_NN`). The folder path is `<lab_root or course_labs_dir>/lecture_NN`; the pane never falls back to another lecture's folder.

| Mode | When | Task card | Details below |
|---|---|---|---|
| **Runnable lab** | All conditions above hold (flagship 2027 series: all 96 exercises across `L01`–`L24`, `starter_status: "bundled_runnable"`). | `Next:` "copy the test command below and run it in your own terminal." | **Starter pointers:** a copyable `cd <lab folder>` line (with a "copy the folder first" note when it is the course's own copy), function chips, "Your code goes in …". **Test command:** the copyable `pytest` command; the `LAB_STARTER=1` caption appears only when the command contains it. |
| **Guided implementation spec** | `starter_status: "guided_spec"` (supported for future/authored courses), or no lab folder for a legacy exercise. | Badge `Guided implementation spec · self-assessed`. `Next:` "implement the functions below in your own nanolm workspace and verify the expected result, then choose Mark done." (the workspace name is the first path segment of `target_module`). | **Guided implementation spec:** the badge, a plain statement that no starter or test files ship, `target_module` (if set), function chips, and `suggested_test_class` (if set). The expected result (`done_when_md`) on the task card is the whole check. **No `cd` line, no "Your code goes in …", no test command and no `LAB_STARTER=1` caption.** |
| **Lab folder missing** | The course marks the exercise `bundled_runnable` but its folder is not on this machine. | `Next:` says the folder was not found. | A warning naming the folder and how to restore it (run the installer again or copy it from the course), function chips, and the test command with a neutral caption. |
| **Supplemental (tutor-written)** | Any exercise of a `SUP-*` lesson. | Badge `Written by the tutor · self-assessed`. | Function chips and an optional "Suggested file, in a workspace of your own". A `test_command`, if any, is shown under **Suggested check** with the warning `Suggested by the tutor — review before running in your terminal`; never a `cd` line or the `LAB_STARTER=1` caption. |

**Supplemental lesson banner.** Beyond the anchor line and **← Return to base course**, the banner displays `reason_md` inline as visible text (not only in a hover tooltip), shows the lesson's `supplemental_status` as a badge (**Active**, **Completed**, **Dismissed**, **Anchor removed**, **Unavailable**) and its lifecycle controls: **Mark complete** (active or orphaned), **Reopen** (completed), **Restore** (dismissed, when the lesson file is readable and its anchor still exists) and **Dismiss** (active, completed, or orphaned). Dismissing the open lesson returns the learner to its anchor lecture (or fallback base lecture when orphaned) with a notice. A dismissed lesson states that answers and progress are not saved until it is restored. On the last step of a supplemental lesson (which has no `recap` segment), the primary navigation button offers **Continue to `<next lecture>` →** (the anchor lecture for `position: "before"`, or the next base lecture for `position: "after"`).

**Opening a lecture is all-or-nothing.** `studyLecture()` changes nothing on screen until the lecture has loaded: on a `404` or an unreadable lesson the learner stays exactly where they were (cursor, optional review and scroll intact) and sees a toast. On boot, if the saved lecture cannot be opened (missing, dismissed, unreadable), the Studio opens the lesson's anchor lecture, or else the first available base lecture, and says so. If the open lecture disappears during a session (for example after a course update), the next refresh does the same.

### 3.3 Playback, Navigation & Focus Invariants

- **Clean media handoff:** `stopPlayer()` runs on every step change — pauses `<video>`, posts `pauseVideo` to YouTube iframe, clears `iframe.src = 'about:blank'`, and increments `S.player.token` to cancel stale async loads.
- **Distinct clocks:** Actual player position (`Player time 0:09 / 1:10`, `Player time 0:00 (not started)` before loading, or `Chapter start 0:00 (time unavailable)` after loading a YouTube embed that has not reported its playhead) is always kept separate from planned lecture minutes (`32–34 min`).
- **No forced advancement:** When media ends (`playerState === 0` or `ended`), show a `Finished.` bar with **Next: `<title>` →** (and **Replay** for local MP4). Never auto-load third-party video or auto-advance past reading, exercises, quizzes, or breaks. Jumping to a step never marks it complete.
- **Preservation across navigation & late updates:** Drafts (`S.draft`), in-progress quiz selections (`S.quizPick`), and per-step scroll positions (`S.scroll`) survive step changes. Live background refreshes (`renderData()`) update data panels only — they never reset the player, shift `S.segmentId`, renumber the authored base steps, wipe the ask draft, or steal focus. A background repaint is held back while the learner has text selected in the lesson and painted once the selection is released.
- **Coherent refresh:** A refresh reads course, lecture and gaps as one snapshot and applies it only when all three arrived for the active series; the rendered version advances only then, and never from a write reply (see [01_platform_architecture_and_git_model.md](01_platform_architecture_and_git_model.md) §4). A forced refresh requested during a running poll is always executed.
- **Player rebuild on content change only:** The player is rebuilt when the identity of what it shows changes (course series, course version, lecture, content revision, step, or media file), for example after **Update course** on the active series. Ordinary learner-state polls never touch it.
- **Answer caches follow the content:** `S.quizPick` and `S.quizLast` are keyed `<series_id>:<lecture_id>:<content_rev>:<quiz_id>`, with `:g<generation>` appended for overlay checks. An updated supplemental lesson or a check reopened by a recurring gap therefore starts unanswered; for supplemental lessons the pane also sends `content_rev` with the answer, and a `409 stale_question` clears the stale pick.
- **Focus & outline interaction:** Reversible `data-focus` (`off | stage | notes`) hides the outline and either `.details` (`stage`) or `#stage-media` (`notes`). At `≥ 1,000 px`, clicking **Outline** while focused exits Focus (`setFocus('off')`), opens the outline, and keeps `aria-expanded` in sync. `outline-resizer` clamps `--outline-w` to `[220, 460]` px (default `300 px`); `stage-resizer` clamps `--stage-h` to `[160, innerHeight - 120]` px (default `58vh`). Resizing mutates CSS variables only, never resetting DOM or playback.
- **Outline grouping:** Steps are grouped under their learning objective with wrapped active titles, duration, checkmark completion, and consolidated optional review pills (`.ol-review`, e.g., `+6 min review`).

---

## 4. Transient Frozen-Pin `Ask about this` → Native Split Chat

1. **Freeze on click:** Clicking **Ask about this** opens an inline composer beneath `.step-nav`, calls `pauseMedia()`, assigns a fresh UUID `request_id`, and freezes a human-readable snapshot (e.g., `JVP animation · 0:09 (playhead)`, `Clip · 1:20 (chapter start)`, or `S09`, using readable titles rather than raw `SUP-…` IDs) bound to the current `series_id`, `lecture_id`, `segment_id`, `media_id`, `media_time_s`, and `time_kind` (`playhead | chapter | manual`). When a video's playhead is unavailable (`chapter` or `manual`), the composer offers an optional `m:ss` (or `h:mm:ss`) manual timestamp field before sending; applying a validated time updates the pin label to `(manual)` and assigns a fresh `request_id`. The snapshot also records the course-switch generation and that course's tutor-session key.
   - **Repin** means "where I am now": it captures only the currently visible activity with a new `request_id`, and drops any item override that came from a card elsewhere.
   - **Ask about this on a review card** pins that item. When the card belongs to another lecture (for example a warm-up shown in a later lecture's detail sheet), the Studio first opens that lecture and shows the item at its anchor, then freezes the pin there, so the question is never classified against whatever step happened to be open.
2. **Disclosure & quick question:** Displays `"Saves this question to your study plan and sends it to <host label>. Chat follow-ups aren't tracked."` plus a brief note explaining the possible first-use host permission prompt and a **What is shared?** disclosure. The host label is the neutral phrase `your tutor chat`; the pane names no specific host product. Any one-click quick question displays its actual wording before sending.
3. **Local-first commit (`Ask & save`):**
   - Calls `POST /api/ask` **first** with `{ request_id, lecture_id, question_text, pin, series_id }`.
   - Records the returned `question_id` (`Q-…`), stores the item in `S.asked` (max 5 visible recent rows), clears `S.draft`, and forces a version sync.
   - If the local pass added active ops in the current lecture, immediately shows a non-blocking banner: `"<Concept> review suggested · X min · Review / Later"`.
   - If the question placed reviews on a *different* lecture than the one it was asked in, the status strip says where: `"N reviews added to L04 · Open L04 / Later"`. For a question asked inside a supplemental lesson this is the lesson's anchor lecture, and the line adds "the lecture this lesson prepares you for". A newly added supplemental lesson is announced the same way with **Start lesson**.
4. **Course-scoped host handoff:**
   - Looks up `sessionStorage['ls.tutorId.<seriesId>']` (or ambient `sc.conversationId`). Calls `sendMessage(prompt, id)` if present, otherwise `startConversation(prompt)` and caches the returned `conversationId`.
   - Calls `toggleConversation(id, { split: 'right', replace: true })` when `canSplit()` is true, then dismisses the inline composer.
   - In standalone preview **without** `--simulate-tutor`, skips handoff, labels the item `Local check only`, and dismisses the composer.
5. **Separated status badges (`askStates()`):**
   - Always starts with `Saved`.
   - Delivery badge: `Sending…` | `Sent` | `Not sent` | `Local check only`.
   - Reconciliation badge (checked in order): `Proposal rejected` (when `row.status === 'invalid_proposal'`, checked **before** `!row.provisional`), else if reconciled (`!row.provisional`): `Applied` (any active/completed op) | `Suggestion withdrawn` (downgraded / retired / prior ops) | `Reviewed · no change`, else if `delivery === 'sent'`: `Review pending`.
6. **Failure recovery (never silently resent):**
   - If `/api/ask` fails, keeps the draft and frozen pin open with a quiet error (no `Saved` badge). On `409 request_id_conflict`, rotates `request_id`.
   - If host handoff fails after `/api/ask` succeeds, keeps the same `request_id` and `Q-…` and shows **Retry**, **Copy prompt**, and **Import proposal…**. Closing or reopening the Ask composer calls `renderAskStatus()` immediately so recovery buttons remain visible on `.ask-row`.
7. **Series isolation:** Switching series (`switchSeriesView()`) stops the player, revokes every cached media Blob URL, closes open sheets and clears `S.ask`, `S.asked`, `S.draft`, `S.detour`, quiz picks and verdicts, and scroll positions — drafts never cross courses.
   - **A switch during an ask cannot cross courses either.** Each ask carries the series id, a counter that increases on every switch, and the tutor-session key captured when it was pinned. After every `await` in `submitAsk()` and in the hand-off the pane re-checks them. If the course changed meanwhile, the question stays saved in the course it was asked in, is **not** delivered to the new course's tutor conversation, the new course's draft and composer are left untouched, and a toast says so. A conversation started for the old course is remembered under the old course's key only.

---

## 5. Gaps & Roadmap (Review-First)

1. **FSRS review deck & Diagnostic Probe:**
   - **Due for Review (N):** un-cued FSRS v5 spaced-repetition deck (hides the concept title until answered; keyed by `fsrs:<seriesId>:<card_id>:<reps>:<last_reviewed_at>` so each review starts fresh and updates the due count immediately).
   - **Quick Diagnostic Probe:** upfront adaptive diagnostic card with recommended badge, phase selector, one-question-at-a-time runner (with confidence + think-out-loud), and skipped/gap summary.
2. **Actionable suggested reviews & cited propositions:** Active gaps and active supplemental lessons render as accent-bordered cards (`Start / Later / Not needed`, with `data-fk` focus-preservation keys) and an expandable **Why suggested?** disclosure showing the triggering question/rationale or `reason_md`, accompanied by **Cited Propositions & Recommended Paper Sections** (linking directly into **Papers** for paper citations, keeping non-paper links external).
2. **Audit log on demand:** Question history, contrast formulas, confidence, and the 10-column audit table sit inside a collapsed `<details class="audit-log">` (**Why suggested? / Audit log**). At `≤ 999 px`, each table row stacks vertically via CSS Grid (`128px minmax(0, 1fr)` with `data-label` prefixes, and single-column `minmax(0, 1fr)` at `≤ 760 px`) — no horizontal page scroll.
3. **Roadmap (`Base | Personalized`):**
   - Displays Phases 1–6 (future phases `P2`–`P6` collapsed by default via `<details class="phase">`).
   - Clearly distinguishes `Available` (`status: "full"`) from `Planned` (`status: "roadmap"`, dashed border).
   - In **Personalized** mode, displays per-lecture added minutes/op pills and any active or completed supplemental lessons anchored as dashed-border cards before/after their target lecture (**Start | Dismiss**, and **Review | Reopen | Dismiss** once completed). In **Base** mode, all overlays and supplemental lessons are hidden so the authoritative base curriculum is unambiguous.
   - **The lecture detail sheet follows the toggle.** Opened from a roadmap card in **Base** mode, the sheet shows only the authored lecture (summary, tier, concepts, objectives): no supplemental-lesson block, no Dismiss controls and no personalized items. It carries one quiet line, "Base view: the lecture as authored. Anything added for you is not shown here.", with a **Switch to Personalized view** button that flips the toggle and re-renders the sheet. Re-renders after an action keep the view the sheet was opened in. Entry points that are personal by nature (a suggested review's **Start**, an audit-log item, the "reviews added to L04" hint) always open the personalized sheet.
   - Dismissed supplemental lessons are listed under the audit log with **Restore** (unless unavailable or orphaned); a lesson whose file is missing or unreadable is listed as unavailable with **Dismiss** only. Readable supplemental lessons whose anchor lecture was removed by a course update appear in an **Unanchored supplemental lessons** block with an **Anchor removed** badge, **Start**/**Review**, and **Dismiss**. All supplemental action buttons carry `data-fk` keys, and all learner-facing labels show readable titles instead of raw `SUP-…` IDs.
   - Replaces any duplicate embedded DAG with a direct **Open concept map** link into `Explore → Concept Map`.

---

## 6. Explore: Course Catalog & Concept Map

### 6.1 Course Catalog (Resume-First)

1. **Resume hero:** Leads with **Resume `<lecture_id>` · `X/N` steps** for the active course (using concrete segment/lecture counts).
2. **Course grid:** Displays explicit `available · planned` lecture counts (e.g., `24 lectures available · 0 planned` for the bundled course, or `0 lectures available · 16 planned` for a preview series) rather than conflicting percentages, plus concise excerpts, level, and stack. Preview courses (`git_url: null`) display **Preview map** rather than a disabled repository button.
3. **Collapsed technical setup:** Phase/tier/repository inventories and the **Connect Remote Catalog** URL form sit inside `<details>` disclosures (`details.catalog-source`), showing the active source mode (`bundled`, `remote`, or `remote_blocked_fallback` with reason) and a **Refresh** button. The disclosure states that a remote catalog is fetched on save or first open of **Explore** in a session and kept cached (including failures) until **Refresh**, a URL change, or restart.

### 6.2 Concept Map (Direct-Neighbor Default)

1. **Direct-neighbor neighborhood:** Opens centered on the selected concept and its direct prerequisites (solid links) and direct dependents (dashed links), fitted to the viewport. **Full map (`N`)** is an opt-in toggle.
2. **Navigation & controls:**
   - Search input jumps to and selects matching concepts with `‹` / `›` cycling and a `k of m` counter. Switching courses resets search state.
   - **← Back** pops selection history, resets `X.searching = false`, clears stale search query/match state and `#cg-search.value`, and updates the search count and Back button cleanly.
   - **List** view toggle provides a keyboard-accessible flat listing grouped by tier/status.
   - **Resume this step** returns to the learner's active lecture step.
3. **Inspector & cross-course guard:**
   - Headlines human-readable observation counts (e.g., `"1 observation"` or `"No observations yet"`) rather than a raw prior float like `0.30` or `0.21`.
   - For **preview or non-active** courses, asking against the active course is disabled: displays an explanation and **Copy a general chat question** only (backed by `409 series_changed` on write endpoints).

---

---

## 5a. Immersive Research Paper Reader (`Papers`) & Study Notes

### 5a.1 Research Paper Reader (`Papers`)

Works both from course links (**Read in Paper Reader** on `paper` segments, paper resources, lecture materials, and paper proposition citations — gated by `isPaperResource()` so videos/docs stay external links) **and** standalone even when `no_course_mounted: true` (via arXiv ID/URL, HTTPS PDF URL, or local `.pdf` upload with client-side `≤ 50 MiB` and `%PDF-` magic checks).

- **Embedded PDF viewer:** Fetches bytes via authenticated `POST /api/papers/pdf` into a Blob URL rendered in `<iframe class="pdf-frame" title="PDF Viewer">` with `#page=` jump support, clean `URL.revokeObjectURL` on switch/unload, and a sandbox-blocked fallback with local upload. Binary PDFs live outside Git at `local/papers/<id>.pdf`.
- **Reading controls:** Collapsible Paper Brief & live prerequisite readiness, Quote & Section Pinboard (`quote ≤ 1,200` chars), reading status (`Queued | Reading | Studied | Implemented`), page/section bookmark, and **Copy COPYRIGHT.md row**.
- **4-tab expert sidebar:**
  1. **Probe** — 6 focus chips (**Explain at my level**, **Check prerequisite gaps**, **Hidden assumptions**, **Derive math**, **Quiz this section**, **Compare related**), agent picker, `start_new_chat` toggle, and gap/mastery-aware `LEARNING_STUDIO_PAPER_PROBE_V1` handoff/preview.
  2. **Notes & Propositions** — inline paper-anchored notes and **+ Add Proposition** (drafts preserved across refreshes via `keepFocus()`).
  3. **Implement & Code** — reference snippet editor persisted under `learner_repo/papers/<id>/code/` with an explicit **zero sidecar code execution** notice and `LEARNING_STUDIO_PAPER_CODE_V1` scaffold handoff.
  4. **Related Papers** — **+ Add Related Paper** (`prerequisite | followup | contrast | implementation`), **Open in Paper Reader**, and **Copy COPYRIGHT.md row**.

### 5a.2 Human & LLM-Directed Study Notes (`Notes`)

Accessible both inline on lecture steps (`#notes-panel`) and from the topbar **Notes** drawer (`#notes-dialog`). Supports create, edit, pin, delete, scope/query/tag/pinned filters, **Send to Agent…** (`LEARNING_STUDIO_NOTE_V1`), and **Export Markdown** (`POST /api/notes/export`). Notes persist in `learner_repo/notes/<scope>.jsonl` with generic Git commit subjects containing zero learner text.

---

## 7. `Settings` Drawer (4 Tabs)

Replaces the single-view *Courses & data* / *Repo & Series* drawer with a 4-tab slide-over drawer (`#repo-dialog`):

1. **Repositories & Sync** — leads with the active course title, `"Progress saved locally"` (or read-only fallback notice when Git is unavailable), and the narrow privacy summary separating host chat, local Git backup, and YouTube/catalog/Paper Reader requests. Under **Advanced** (`<details>`): filesystem `repo_path`, branch, pinned commit SHA, submodule URLs, **Add course** and **Update course** controls, remote `https://` `origin` configuration (with explicit confirmation and full-history warning before **Pull & push**), manual fallback `git` commands when sandboxed, and the last 10 commits. Shows a warning when `host.course_source === 'submodule_modified'`. Describes Git backup accurately as an opt-in, single-device backup with fast-forward pulls and pristine-bootstrap restore (1-commit zero-course or 2-commit bundled-course).
2. **Agents & Swarm** — configures default Ask agent/model, available agents, and `authoring.parallel_workers` (`1`–`8`, default `3`), stored in machine-local `settings.json` (never committed).
3. **Course Drafts & Contributions** — lists locally authored or forked course Git repositories under `authored_courses/<slug>/` with controls for concept-graph review, parallel build, remote setup, and pushing `course-edit/<slug>-...` contribution branches.
4. **Prompts** (`#settings-tab-prompts`) — selector for all **7** persona roles (`tutor`, `course_author`, `course_evolve`, `book_to_course`, `paper_reader`, `study_notes`, `prober`), `Editable Persona Fragment` / `Immutable Protocol Envelope` badges, save with revision note, unified line diff vs. shipped default, revision history with **Revert** (disabled on the active revision), and **Reset to Default**. Stored `0600` under `prompt_overrides/<role>.json` outside Git.

---

## 8. Responsive Breakpoints (Plugin Pane Width)

All CSS media queries respond to the **plugin pane viewport width**, not the outer monitor width (a 1,792 px display in split chat leaves roughly `763 px` for the Studio pane).

| Pane Width (Verified Targets) | CSS Rule | Layout Behavior |
|---|---|---|
| `> 1,240 px` (verified `1520 px`) | Default | Outline sidebar beside lesson (`--outline-w: 300px`, resizable `220–460 px`); centered `.measure` (`44rem`), 16:9 stage up to `1000 px`; 4-column phase grid; Concept Map canvas + side inspector. |
| `≤ 1,240 px` | `@media (max-width: 1240px)` | Concept Map inspector narrows to `minmax(250px, 300px)`. |
| `≤ 1,080 px` | `@media (max-width: 1080px)` | Phase grid switches to 2 columns; Concept Map stacks inspector below canvas (`minmax(170px, 38%)`); course grid `minmax(300px, 1fr)`. |
| `≤ 999 px` (verified `900 px`, `763 px`) | `@media (max-width: 999px)` (`NARROW`) | Top bar wraps cleanly (`.layouts` moves to row `order: 3`). Outline switches to a slide-over modal drawer (`min(340px, 88vw)`, `role="dialog"`, `aria-modal="true"`) with scrim, marking background siblings (`.topbar`, `#banner`, `#workspace`, `#outline-resizer`) `inert` and trapping `Tab`/`Shift+Tab` inside `#outline`; `Escape`, the Close button, and clicking the scrim all restore focus to `#outline-toggle`. Action toasts carry an explicit **Dismiss** button and remain open until acted on or dismissed. Resizers hidden. Stage frame takes `100%` width. Review cards stack to 1 column. Audit table stacks via CSS Grid (`128px minmax(0, 1fr)`). |
| `≤ 760 px` (verified `600 px`) | `@media (max-width: 760px)` (`SINGLE`) | Single vertical scroll column (`.app` `height: auto; overflow: visible`). Full-width 4-tab bar with wrapping labels. Fixed-position outline drawer. Phase & course grids stack to 1 column. `.step-nav` puts `Prev` / `Ask about this` on row 1 and full-width `Next` on row 2. `.focus-label` hidden. Audit rows stack to 1 column. |
| Reduced motion | `@media (prefers-reduced-motion: reduce)` | Disables all animations, transitions, and smooth scrolling inside `.app`. |

**Invariants across `1520 / 900 / 763 / 600 px`:** zero horizontal page overflow, zero clipped navigation controls, zero stale players on non-media steps, and only code blocks or zoomed diagrams may pan horizontally.

---

## 9. Item 12 Technical Decision: Native Split-Chat Capture — NO-GO

Automatic capture of questions typed directly into the host's native chat panel (via `PreInvocation` or `UserPromptSubmit` hooks) is **NO-GO** and must **not** be shipped.

| Criterion | Finding |
|---|---|
| **1. Payload availability** | `PreInvocation` exposes flat fields (`conversationId`, `lastUserInput`, `invocationNum`, `initialNumSteps`, etc.) with no message UUID, accepted-send timestamp, course, pin, or sidecar credentials; `lastUserInput` reads the latest trajectory input rather than guaranteeing a new native send. `UserPromptSubmit` receives only `hook_event_name`, `session_id`, `cwd`, and `prompt` — still no message UUID, pin, or credentials. |
| **2. Cadence & deduplication** | `PreInvocation` runs before **every** model call (including post-tool turns); neither `invocationNum` nor `initialNumSteps` distinguishes retries from deliberate repeats. `UserPromptSubmit` fires pre-queue; if another handler subsequently denies the send, a recorded question would leave a phantom study-plan mutation. |
| **3. Authenticated transport** | Hook runners do not receive the sidecar port or `X-Sidecar-Token`. Writing raw questions into `inbox/` cannot create a record because reconciliation only processes proposals for known pending `Q-…` IDs. |
| **4. Scope & consent** | Neither hook supports host-side conversation-ID filtering prior to dispatch, so unrelated coding-chat prompts would be delivered to the hook process before filtering. Both hooks **fail open** on timeout or handler error. |
| **5. Pin freshness** | The host bridge has no native-submit event; a mutable "latest cursor" file races playback, step changes, and tab switches (e.g., recording S09 when the learner meant S08 at `0:09`). |
| **6. Host portability** | `UserPromptSubmit` is flag- and schema-gated and lacks uniform support across local desktop, web, and remote-agent sessions. |

**Reopen criteria:** Only reconsider if the host provides (a) host-side opt-in filtering **before** prompt text is dispatched, (b) a stable accepted-message ID plus source (excluding `LEARNING_STUDIO_ASK_V1`, subagents, and retries), (c) an immutable user-confirmed pin snapshot, and (d) an authorized, idempotent handoff to `/api/ask` with visible acknowledgment and recovery. Until then, **Ask about this → Ask & save** is the sole tracked entry point, and ordinary native chat follow-ups remain untracked.
