# 05 · Agent-first companion

## 1. Why

The plugin today is a course player with a tutor on call: the learner opens the
browser UI, clicks through a lecture, and the host agent speaks only when a
`LEARNING_STUDIO_ASK_V1` question arrives. The Learning Studio app has moved to
a teacher-led flow (teacher's line, then the page, then the learner's reply).
In the plugin the host agent already **is** a teacher with a model behind it,
so the shortest route to the same experience is to let it run the lesson in
chat, through the engine that already exists.

This brief is the smallest set of changes that does that. It adds no new state
files, no new schema, and no second writer: every learner record still goes
through `studio.mjs` and the inbox reducer.

## 2. What was checked in the code (and what was cut)

| Idea | Finding | Decision |
|---|---|---|
| A skill that runs a lesson in chat | `skills/learning-tutor` only answers pinned questions and files proposals. Nothing leads. | **Build** (C1, P0) |
| `/learn` for Claude Code | `platforms/claude-code/commands/learn.md` exists but summarises the current step and offers the browser UI. | **Rewrite** (C3, P0) |
| Record a check answer from chat | `studio.quizSubmit` (`POST /api/quiz/submit`) grades, updates mastery, FSRS and gaps, and reveals the key only after an attempt. It has no MCP tool. | **Add tool** (C2, P0) |
| Mark a step done / keep the place from chat | `studio.progressUpdate` (`POST /api/progress/update`) exists. No MCP tool. | **Add tool** (C2, P0) |
| "What is next" tool | Can be derived from `learning_studio_status` + `get_current_lecture` (`include_full_content: false`) + `get_due_reviews`, but costs three calls and a full timeline each turn. | **Add thin read-only tool** (C2, P1) |
| `lost_on` tool | `record_question` already runs the gap engine on the learner's words, pinned to a step. | **No tool.** The skill calls `record_question`. |
| Record a prediction | Predictions live only in the browser (`S.predictions` in `public/app.js`). Persisting them needs a new state field. | **No tool.** The prediction is made in chat. Persisting it is out of scope. |
| Answer keys | `get_current_lecture` strips `answer_index`, `correct_index`, `answer`, `tolerance`, `answer_key`, `explanation` from base quizzes; `/api/lecture` strips overlay quiz keys until attempted. | **Keep.** New tools must not widen this (C2 acceptance). |
| Lectures that are roadmap-only | `public/app.js` already shows "Planned lecture" in the outline, stage and roadmap. | **Cut.** Already handled. |
| Markdown pipe tables | `md()` in `public/app.js` handles headings, lists, code fences and inline marks only. The flagship course has 28 pipe tables, which render as runs of `|` text. | **Fix** (C5, P1) |
| Web UI opens on a dashboard | It does not; it opens on `Lecture`. There is no teacher-led entry. | **Add a small Today card** (C4, P1), not a new tab. |
| Teacher line + reply field in the web lesson | The Companion panel and the ask box exist; the lesson page itself has neither. | Teacher line **P1** (C4). Reply field **P2** (C6). |

## 3. Voice rules (same as the app; the skill quotes these)

1. **Lead.** Every turn ends with one next action the learner can take by
   replying a word ("ready", "A", "that lost me", "stop").
2. **One page at a time.** Never paste a whole lecture. One step per message.
3. **Predict before reveal.** Where a step has a `prediction`, ask for it first
   and show the key idea only after the learner has committed (or says "just
   show me").
4. **Checks are the learner's.** Never hint at the right choice before the
   answer is recorded. After it, give the authored explanation first, then your
   own words.
5. **Say only what is true.** Counts, times and statuses come from tool
   results. Do not say "well done" for a wrong answer, "we covered" for a step
   that was skipped, or "I've noted that" unless a tool call succeeded.
6. **Sound like a teacher.** Second person, plain words, short sentences. Say
   "me", not "the tutor" or "Learning Studio". No praise by default; name what
   was right.
7. **Labs never trap.** An unfinished exercise is stated once and the lesson
   moves on.
8. **Stop cleanly.** On "stop" or "later": record the place, say where it is,
   say what is due next time, and end.

## 4. Changes

### C1 · New skill `learning-companion` — P0

**Behaviour.** The learner says "let's study", "continue", "teach me L03", or
runs `/learn`. The agent then runs the lesson in chat:

1. **Open.** One message: where they are, how long is left, and the one next
   action. If reviews are due, offer them first in one line ("2 reviews are
   due, about 3 minutes. Those first, or straight on?"). If no course is
   mounted, say so and offer `launch_studio_ui` to mount one.
2. **Each step**, by `kind`:
   - `reading`, `diagram`, `paper`, `recap`: a one-sentence lead ("This is
     where you meet **A** and **B**."), then the step's own text quoted
     faithfully (tables and maths intact), then "Tell me when you're ready, or
     if this loses you."
   - `video`, `manim`: title, source, where to watch (URL and start time, or
     "open the Studio UI" for local media), the authored watching prompt, then
     wait.
   - Step with a `prediction`: ask the prompt, take the answer and an optional
     "how sure?", then reveal the key idea and ask "had it, partly, or missed
     it?". Nothing is recorded (see §2).
   - `quiz`: one question at a time, choices lettered, ask "how sure: low,
     medium, high?". Call `submit_quiz_answer` (C2). React to the result using
     rule 4. A wrong answer given with high confidence gets one follow-up
     question about the reasoning, then the explanation.
   - `exercise`: state the task and the "done when" line, give the lab path,
     and move on unless the learner wants to do it now. Never run learner code
     unasked.
   - `break`: say so in one line.
3. **After each step** the learner confirms, call `update_progress` (C2) with
   `done: true`, then advance.
4. **"That lost me"** or any question: call `record_question` with the
   learner's words pinned to the step, answer in chat, and follow
   `learning-tutor` steps 3–4 for the proposal. If the engine adds a review
   stop, say what was added and how long it is, and offer it now or later.
5. **Close.** At the recap: facts from tool results only (steps done, checks
   tried and right first time, gaps opened, reviews scheduled), then the next
   lesson as a suggestion, not a list.

The skill links to `learning-tutor` for question handling and proposals and
does not repeat that protocol. It never edits files.

**Files.**
- `skills/learning-companion/SKILL.md` (new, target under 250 lines) and the
  mirror `plugin/skills/learning-companion/SKILL.md`.
- `skills/learning-tutor/SKILL.md`: one line under "Handoffs to companion
  skills" pointing here.
- `.claude-plugin` / platform manifests and `scripts/build_platforms.sh` so
  the seventh skill ships on every platform; skill counts in READMEs (6 → 7).

**Acceptance.**
- With the flagship course mounted and L01 not started, "let's study" yields
  an opening of at most four sentences that ends in one action; replying
  "ready" five times reaches the first check without the learner naming a
  lecture, step or tool.
- At L01.S05 the agent shows Q01 without its answer; after "D, high" the reply
  states that it was wrong, gives the authored explanation, and
  `quiz_results` in the learner state shows one attempt with confidence high.
- At L01.S08 the key idea does not appear in any message before the learner's
  prediction.
- "that lost me" at L01.S09 produces a recorded question (visible in Gaps &
  Roadmap) and, when the engine adds one, a stated review stop with its
  minutes.
- "stop" ends the session in one message that names the step to resume at;
  running `/learn` again resumes there.
- A transcript of ten steps contains no claim that is not backed by a tool
  result in the same session.

### C2 · MCP tools — P0 (two), P1 (one)

All three are thin wrappers. Each must be added to **both** dispatch paths in
`core/mcp/server.mjs` (the HTTP proxy path near the `get_current_lecture` case
and the in-process path), to the tool list, and to `core/mcp/server.test.mjs`.
Unknown keys are rejected as for the other tools.

| Tool | Priority | Arguments (`*` required) | Goes through | Returns |
|---|---|---|---|---|
| `submit_quiz_answer` | P0 | `lecture_id*`, `quiz_id*`, `answer_index` or `answer` (one required), `confidence?` (`low`/`medium`/`high`), `reasoning_md?`, `op_id?`, `attempt_id?` (UUID; generated if omitted), `series_id?` | `studio.quizSubmit` / `POST /api/quiz/submit` | The route's result unchanged: correct or not, the revealed key and explanation for **this** question, mastery and review effects, `version`. |
| `update_progress` | P0 | `lecture_id*`, `segment_id*`, `done?` (boolean), `series_id?` | `studio.progressUpdate` / `POST /api/progress/update` | The route's result unchanged. Media fields are not exposed. |
| `get_next_step` | P1 | `lecture_id?`, `series_id?` | Read-only composition of `course()`, `lecture()`, `fsrsDue()` | `{ lecture_id, segment: <first step not done, keys stripped>, position: {index, of}, minutes_left, pending_review_stop?, due_reviews: n, unattempted_quiz_ids: [...], next_lecture? }` |

**Existing tools that suffice:** `learning_studio_status` (open),
`get_current_lecture` with `include_full_content: false` (step content),
`record_question` and `submit_remediation_proposal` (questions, "that lost
me"), `get_due_reviews` (review offer), `save_note` (learner asks to keep
something), `launch_studio_ui` (media, labs view, mounting a course).

**Files.** `core/mcp/server.mjs`, `core/mcp/server.test.mjs`; tool counts in
`README.md`, `plugin/README.md`, `docs/specs/README.md`, `docs/specs/01_…md`,
and each `platforms/*/README.md` (33 → 35, or 36 with `get_next_step`).

**Acceptance.**
- `submit_quiz_answer` with a wrong `answer_index` returns the same body as
  `POST /api/quiz/submit` for the same input, and a replay with the same
  `attempt_id` returns `replayed: true` without a second attempt.
- Before any attempt, no response from `get_current_lecture` or
  `get_next_step` contains `answer_index`, `correct_index`, `answer`,
  `tolerance`, `answer_key` or `explanation` for an unattempted question,
  base or overlay. A test asserts this by walking the whole payload.
- After `update_progress {done: true}` the step is in `segments_done` and the
  browser UI shows it done after its next refresh.
- Both tools fail with `no_course_mounted` (409) when nothing is mounted, and
  with the route's own error codes otherwise.
- `server.test.mjs` runs each new tool through both dispatch paths.

### C3 · `/learn` leads — P0

**Behaviour.** `/learn` with no argument starts or resumes the lesson in chat
under `learning-companion`. `/learn L03` starts that lecture. `/learn <a
question>` keeps today's behaviour (record, answer, propose) and then offers to
carry on with the lesson. The browser UI is offered only when the step needs
it (local video, lab files) or the learner asks.

**Files.** `platforms/claude-code/commands/learn.md` (rewrite, about 20
lines). The same entry wording for the other hosts:
`platforms/chatgpt-codex/AGENTS.md`, and the rules or README entry for
`vscode`, `zed`, `antigravity`.

**Acceptance.** In Claude Code with a course mounted, `/learn` produces the C1
opening and no tool list, status dump or offer to open a browser. `/learn what
is a Jacobian?` records exactly one question.

### C4 · Web UI: teacher's line and a Today card — P1

**Behaviour.**
- **Teacher's line.** Above every step in the Lecture view, one line in the
  teacher's voice, set off by an accent rule and tagged "from the course",
  built only from authored fields and learner state: lesson opener on the
  first step ("Lesson 1: … About 120 minutes in 4 parts. Stop whenever you
  like; I'll keep your place."), "This is where you meet **A** and **B**." on
  the first step that teaches concepts, "Let's see what stuck: 2 quick
  checks." on a quiz, "Lab 2 of 4: …" on an exercise, and the result link
  after a check ("1 of 2. The explanations above are worth a second read.").
  No line when nothing true and useful can be said.
- **Today card.** When the Lecture view loads and the learner is not mid-step
  in this browser session, a card sits above the step: where they stopped,
  minutes left, one primary button (**Continue L01** / **Start L02**), and at
  most two quiet alternatives (**Review first · 3 min**, **Do the 5 checks**).
  Dismissed by any of its buttons. The four tabs and every existing view stay
  as they are.

**Files.** `plugin/sidecars/learning_studio/public/app.js` (one
`teacherLine(seg, lecture, state)` function and one `todayCard()` function,
called from the stage renderer), `public/styles.css` for the rule and card,
`plugin/sidecars/learning_studio/test/` for the line builder.

**Acceptance.**
- L01.S01, S04, S05, S06 each show the expected line; a step with no
  concepts, checks or lab shows none.
- Every number in a line or on the card matches `/api/lecture` and
  `/api/fsrs/due` at that moment.
- The card never appears over a step the learner is already reading, and
  never blocks the step (it is above it, not a dialog).
- Works at 360 px width and with the outline closed.

### C5 · Pipe tables in `md()` — P1

**Behaviour.** A block of lines starting and ending with `|`, whose second
line is a separator (`| --- | :-: |`), renders as a table with header cells,
column alignment from the separator, inline marks inside cells, and
horizontal scrolling inside its own box on narrow screens. Anything else
renders as before.

**Files.** `plugin/sidecars/learning_studio/public/app.js` (`md()`),
`public/styles.css`, one test file.

**Acceptance.** The 28 tables in the flagship course render as tables; a
paragraph that merely contains `|` does not; a table inside a list item or
after a heading works; escaped `\|` stays a literal bar.

### C6 · Reply field in the web lesson — P2

A single-line "Reply or ask…" field under the step that sends through the
existing ask flow (`/api/ask`, same pin as the Companion), so the learner does
not have to open the Companion to say "that lost me". Only worth doing after
C4. Files: `public/app.js`, styles. Acceptance: a question typed there appears
in the Companion thread and in Gaps & Roadmap exactly once.

## 5. Order for the night

C2 two tools with tests (2 h) → C1 skill, checked by hand on L01 steps 1–10
(3 h) → C3 (30 min) → C5 (1 h) → C4 (2 h) → counts in READMEs and specs, and
`bash scripts/build_platforms.sh --target claude-code` passes its leak audit.
If time runs out, ship C1–C3 and the counts; the rest can follow unchanged.

## 6. Not in this brief

- Persisting predictions, or any new learner-state field.
- A conversation record file like the app's `conversations/<series>/Lxx.jsonl`.
- Replacing the four tabs, or a full Today screen.
- Any change to the gap engine, the reducer, schemas or protocol markers.
- Model providers: the host agent is the model.
