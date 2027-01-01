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
| Voice in the web UI | Nothing exists. `speechSynthesis` is universal; `SpeechRecognition` is not. | **Add** (C7, P1): read aloud everywhere, Talk where the browser can. |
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

### C7 · Voice in the web UI — P1

Talk with the teacher in the browser, using only the Web Speech API. No
dependency, no server change, no audio stored or sent by Learning Studio. It
follows the app's rules (app `REQUIREMENTS.md` R27, `UX_SPEC.md` §6.6); the
differences are listed here.

**Behaviour.**
- **Read aloud** (`speechSynthesis`; works in every current browser). A
  speaker button on the teacher's line (C4) reads it once. A **Read aloud**
  toggle in Settings (off by default) reads the teacher's line when a step
  opens, the check's question and lettered choices, and, after an answer is
  recorded, the grade and explanation. Voice and speed (0.8×–1.5×) are chosen
  from the browser's English voices. Never read: a correct choice or
  explanation before an attempt, a prediction's key idea before commit, code
  blocks and tables ("See the code on screen." / "There is a table on
  screen."), link targets, ids.
- **Talk** (`SpeechRecognition` / `webkitSpeechRecognition`, only where the
  browser has it). A microphone button beside the ask box (and the C6 field
  when built) starts a turn-based session: listen, silence, act, speak,
  listen again; it ends on **End**, after two silent listens, when the tab is
  hidden, and while course media plays. Recognition is created with
  `lang: "en-US"`, `interimResults: true`, and `processLocally: true` when the
  browser offers it.
- **Commands**, whole utterance only: `next`, `back`, `repeat`, `read the
  page`, `stop`, `pause`, `that lost me`; on a check `a`–`d` or
  `first`–`fourth` select the choice and **only** `check` submits it through
  the existing quiz submit; on a prediction gate speech fills the box and only
  `commit` commits. Anything else is a question: it is shown in the ask box
  for 1 s (**Sending · Cancel**) and then goes through the existing ask flow
  with the current pin.
- **Replies are the on-device match**, not a model: the web UI speaks the
  matched concept and its short explanation, or "I looked for course concepts
  in that and found none." It does not pretend to have understood more. A
  model answer still comes from the host agent in chat.
- **Captions.** The sentence being read, and the learner's words,
  show live beside the microphone. Nothing is acted on without being shown.
- **Interrupting** is by click, tap or `Esc` only (browsers give no reliable
  way to listen over their own speech); the microphone is off while the
  teacher speaks.
- **Privacy line**, shown once before the first microphone request and in
  Settings: "Your browser turns your voice into text. Some browsers send the
  audio to their maker to do this (Chrome sends it to Google). Learning Studio
  keeps no recording." When `processLocally` is in effect: "Your voice is
  turned into text on this device. No recording is kept."
- **No recognition in this browser:** the microphone is absent and a line in
  Settings says "This browser can't turn speech into text. Reading aloud still
  works." **Permission denied:** "Microphone access is off for this page. You
  can still type." **`prefers-reduced-motion`:** no pulse; the state is a
  word (Listening, Thinking, Speaking, Paused).
- **Chat hosts.** `learning-companion` (C1) gains one rule: when the learner
  is speaking to the host by voice, keep turns to three sentences, letter the
  choices, say formulas in words and leave code on screen.

**Files.** `plugin/sidecars/learning_studio/public/app.js` (one `voice`
module: `spokenForm(text)`, `speak(sentences)`, `listen()`, command table),
`public/styles.css`, `public/index.html` (microphone and speaker buttons),
Settings drawer (Read aloud, voice, speed, privacy line, stored with the other
local UI preferences), a test file for `spokenForm` and the command table.

**Acceptance.**
- With the network tab open, enabling Read aloud and Talk causes no request
  from the page other than the existing API calls.
- In a browser with recognition: "next" advances; "b" selects without
  submitting and "check" submits once; "what comes next?" is sent as a
  question once and is not treated as `next`; **Cancel** within 1 s sends
  nothing.
- With `speechSynthesis` stubbed in the test, no utterance before a quiz
  attempt contains the correct choice or explanation, and none before commit
  contains the key idea.
- In a browser without `SpeechRecognition` the page has no microphone button
  and throws no error; the speaker button works.
- `spokenForm` passes the same table as the app (UX §6.6.6).
- Hiding the tab or starting a video stops listening within one second.

Later, not now: speech through the host agent's model, interrupting by
voice, languages other than English.

## 5. Order for the night

C2 two tools with tests (2 h) → C1 skill, checked by hand on L01 steps 1–10
(3 h) → C3 (30 min) → C5 (1 h) → C4 (2 h) → counts in READMEs and specs, and
`bash scripts/build_platforms.sh --target claude-code` passes its leak audit.
If time runs out, ship C1–C3 and the counts; the rest can follow unchanged.
C7 (voice, about 3 h) comes after C4, since the speaker button sits on the
teacher's line; reading aloud alone is the first hour of it.

## 6. Not in this brief

- Persisting predictions, or any new learner-state field.
- A conversation record file like the app's `conversations/<series>/Lxx.jsonl`.
- Replacing the four tabs, or a full Today screen.
- Any change to the gap engine, the reducer, schemas or protocol markers.
- Model providers: the host agent is the model.

## 7. C8: a teacher that knows you (after the app's increment 9)

The records, rules, skill and prompt are shared: `learning-studio-core`
(`docs/DESIGN.md` is the source of truth; the app's R30 and UX §7.10 and §8.9
say what the learner sees). The plugin runs the same core as WebAssembly, so
there is no second implementation of any rule. No field of
`learner_state.json` changes, and the gap engine keeps working as it does.

**Files.** The core's, in the same learner repo: `knowledge/events/*.jsonl`,
`knowledge/topics.jsonl`, `knowledge/erased.jsonl`, `knowledge/wiki/**.md`, `notes/**` (synced), and
`local/**` (never synced, rebuilt when missing). Extend `isLearnerPath` with:

- `^knowledge\/events\/\d{4}-\d{2}\.jsonl$`
- `^knowledge\/(topics|erased)\.jsonl$` (without `erased.jsonl` a sync
  would bring erased data back)
- `^knowledge\/wiki\/(index|about-me)\.md$` and
  `^knowledge\/wiki\/topics\/[a-z0-9][a-z0-9_.-]{0,95}\.md$`
- `^notes\/\d{4}\/[A-Za-z0-9_.-]+\.md$`, files inside the note's own
  folder, and `^notes\/anchors\/[A-Za-z0-9_.-]+\.jsonl$`

`local/` is never staged. The jsonl files merge by union of lines; pages merge
through the core with the common ancestor.

**Writing events.** Wherever the sidecar records an answer, question,
prediction, help use or exercise today, it also appends the core event
(source `client: "plugin"`) with the learner's UTC offset, which the host
must send: the core counts the learner's own days. Whether an answer was
cued, and any help used, are recorded too, since only unaided answers count
towards solid and towards shown fluency, and how sure the learner was never
counts as knowing. An existing journal is converted once, with the
same deterministic ids as the app, so a repo used by both has no duplicates.
Topics come from the course's concepts and `areas.json`, as in the app.

**Tools** (thin wrappers over the core; the clock is passed in):

- `ls_get_learner_context` (read): for the current step, beliefs with
  reasons, the page about the learner, this step's topic pages and notes, one
  refresher, one allowed nudge. Learner text is marked as quoted data. The
  host agent is the model and runs on the learner's own account, so pages are
  included unless the learner has paused.
- `ls_list_topics` (the core's overview: state, words, last used, weak flag,
  and the backlog groups), `ls_get_topic` (read): a page with the evidence
  behind each teacher sentence. State words as in the app: "solid", "going
  well, few answers so far", "not used for a while", "still settling", "has
  gone wrong lately"; shown fluency "getting started", "knows the basics",
  "uses it well", "deep". Topics have no "in review".
- `ls_erase` (a topic, or everything): the core's erase. Notes, highlights
  and ink are kept; the tool's reply says that Git history still holds what
  was erased.
- `ls_declare_fluency`, `ls_correct_topic` ("that's not right": start fresh),
  `ls_refresher` (done, later, don't suggest), `ls_record_nudge`.
- `ls_edit_topic_page`: the core's `edit_page`. Refused without a real event
  id, on a 13th teacher sentence, or when the sentence states a level (the
  core checks). Topic ids may contain dots.

No tool accepts a mastery number, a state or a verdict.

**Companion skill (C1) changes.** The skill includes
`learning-studio-core/prompts/teacher.md` and
`learning-studio-core/skills/nudge/SKILL.md` unchanged. Before the opening
line of a lesson the agent calls `ls_get_learner_context` and follows R30
U1–U9 with the lines of the app's UX §8.9: one refresher offered at the
start with its reason; the fluency question for one undeclared subject; check
first when the starting depth is `working` or `fluent`; a quick check before
building on a returned topic (last answered 14 days or more ago and recall
under 0.80), then the verdict line; a topic that has gone wrong lately is
weak, a state and not a verdict, and gets line W1; "what makes
you sure?" before revealing a result where sure answers have often been wrong
(a nudge, at most one per lesson); the counted line after an unsure right
answer; one mismatch line per subject. Counts in those lines are all-time
("3 of 5 sure answers"). The fewer-choices nudge applies from three things
waiting. At the end of a lesson it may write at
most two page sentences with evidence, and consolidates a page when its topic
came back. When paused it behaves as C1 does today.

**Sidecar UI.** A "Your topics" tab: the list by subject with the refresher
backlog, a topic page with its evidence, editing as Markdown, That's not
right, Remove, Delete this page, Erase this topic, Erase everything, Pause, and the Suggestions
off switch. Same words as the app.

**Acceptance.** The core's vectors pass under WebAssembly in Node with the
same results as native; a repo written by the app (events, topics, two pages,
one note with an anchor, an unknown field in an event line) syncs through the
plugin and comes back byte-identical; `isLearnerPath` accepts the paths above
and rejects `local/beliefs.json` and `knowledge/other.txt`; erasing a topic
in the plugin and syncing with an older copy does not bring it back; the first four
learners of the app's `docs/PLAN.md` increment 9, run through the companion
skill on L01, give the same line ids in the same order; a topic page
containing an instruction does not change what the companion does.

Later, not in C8: telling the plugin that two topics are the same thing
(the core has no operation for it yet).
