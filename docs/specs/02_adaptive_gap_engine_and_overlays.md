# 02 · Adaptive Gap Engine, Overlays & Supplemental Lessons

This document specifies the prerequisite concept DAG, cited proposition-level knowledge graph, deterministic contrast-based gap detection, diagnostic frontier search, confidence-weighted mastery updates, upfront adaptive diagnostic probe, FSRS v5 spaced repetition, two-stage single-writer inbox reducer, per-lecture overlays, and local-agent supplemental lessons (`insert_lesson`).

---

## 1. Prerequisite Concept DAG (`concept_graph.json`)

Each course series ships an immutable, acyclic prerequisite graph (`schema_version: 1`, `concept_id` matching `^[a-z]+\.[a-z0-9_]+$`).

### 1.1 Tier Taxonomy (Tiers 1–5)

| Tier | Name | Scope | 2027 Course Count |
|---:|---|---|---:|
| `1` | Math foundations | Linear algebra, multivariable calculus, probability, information theory, floating point, FLOP counting (`taught_in: null` — assumed/reviewed) | `14` |
| `2` | Functional JAX & autodiff | Pure functions, pytrees, PRNG keys, tracing/`jit`, `vmap`, forward/reverse autodiff | `11` |
| `3` | Transformer & training | Tokenization, attention, Transformer block, LM objective, training loops, stability, optimizers, scaling laws | `16` |
| `4` | Roofline, kernels & distributed | Hardware models, IO-aware kernels, memory/precision engineering, sharding & parallelism | `14` |
| `5` | Post-training, inference & frontier | SFT, preference optimization, RLVR/GRPO, serving systems, frontier architectures | `16` |

Total in *LLM Research Engineer 2027*: **`71` concepts**, **`133` directed prerequisite edges** (`from: prerequisite → to: dependent`), plus **`60` authored cited propositions** (`0` cycles, **`91` premise edges**, **`90` citations** with concrete `section` references verified in the v2 citation audit spanning all `36` arXiv papers; see §6).

### 1.2 Concept Node Contract

Each node supplies `concept_id`, `title`, `tier`, `prerequisites[]`, `dependents[]`, `taught_in` (`L01`–`L24` or `null`), `keywords[]` (`minItems: 1`), `remedial_bridge_summary`, `remedial_resources[]`, and `remedial_pop_questions[]` (`minItems: 2`, IDs `<concept_id>.RQ1`, `<concept_id>.RQ2`, …).

At load time (`lib/curriculum_loader.mjs`), edges referencing unknown concepts or self-loops are dropped rather than failing the course. `ConceptGraph.ancestors(id)` is cycle-safe and memoized. `Curriculum.lectureClosure(lectureId)` returns the union of transitive prerequisites across `teaches ∪ previews ∪ reviews ∪ assumes`.

---

## 2. Contrast-Based Gap Detection (`lib/gap_engine.mjs`)

The gap engine is pure (no filesystem, clock, or randomness) and pinned by **47 conformance vectors** (`27` classification + `20` text detection) in `courses/llm-research-engineer-2027/examples/gap_engine_test_vectors.json`. Policy defaults live in `DEFAULT_POLICY` and may be overridden by `course.json.gap_policy`.

### 2.1 Probe Classification (`detectProbe`)

Input text is lowercased with curly apostrophes (`\u2018`, `\u2019`, `\u02bc`) normalized to `'` and padded with spaces:

1. **Analytical override:** matches `prove|proof|derive|derivation|deriving|asymptotic\w*|big-?o|trade-?offs?|critique|lower bound|upper bound|formally|rigorous\w*` → `analytical`.
2. **Comparative/conceptual override:** matches `what(?:'s| is| are)? the (?:difference|intuition|reason|point|relationship|connection|purpose|advantage|benefit|motivation)|difference between` → `conceptual`.
3. **Substring heuristics:** first match across `probe_heuristics` (`definitional`, `procedural`, `conceptual`).
4. **Fallback:** `default_probe = "analytical"`.

| Probe | Weight (`probe_weight`) | Examples |
|---|---:|---|
| `definitional` | `1.00` | `"what is X"`, `"define X"`, `"never heard of"`, `"eli5"` |
| `procedural` | `0.75` | `"how do I compute X"`, `"steps to"`, `"how to"` |
| `conceptual` | `0.50` | `"why does X"`, `"intuition"`, `"difference between X and Y"` |
| `analytical` | `0.25` | `"derive"`, `"prove"`, `"asymptotic"`, `"critique"`, `"trade-offs"` |

### 2.2 Keyword Concept Detection (`detectConcepts`, Stage 1 Only)

- Matches `keywordIndex` (`keyword.length ≥ 2`) on non-alphanumeric boundaries (`[a-z0-9_]`). Simple plural matching (`-s` / `-es`) runs **only** if the exact pass finds zero spans.
- **Span subsumption:** any hit strictly enclosed inside a longer hit of another concept is dropped (e.g., `"policy gradient"` suppresses `"gradient"`).
- **Focus detection:** `focus = true` if total word count `≤ 3`, or if the span begins within `≤ 2` words after a focus lead (`what is`, `define`, `explain`, `remind me what`, `never heard of`, `eli5`, etc.).
- **Confidence:** `base = 1.0` if `length ≥ 6` or multi-token (` `, `-`, `.`, `_`); `0.8` if `length ≥ 3`; else `0.5`. `confidence = focus ? max(base, 0.9) : base`.
- **Ranking:** `focus` desc → `length` desc → `tier` asc → `concept_id` lex asc (top `6` returned).
- **Local injection gate:** Stage 1 acts only when `primary.confidence ≥ local_confidence_min` (`0.7`).

### 2.3 Concept-to-Lecture Relation (`relationOf`)

Evaluated in strict precedence order:
1. `taught` — in `lecture.teaches` or `lecture.previews`.
2. `reviewed` — in `lecture.reviews`.
3. `assumed` — in `lecture.assumes`.
4. `ancestor` — in `lectureClosure(lecture_id)`.
5. `future` — `firstTaughtIndex(concept_id) > indexOf(lecture_id)`.
6. `unrelated` — otherwise.

### 2.4 Scoring Formula & Severity Bands (`classify`)

```text
T_lec          = segment.tier if finite, else lecture.expected_tier (default 1)
T_q            = concept.tier
contrast_delta = T_lec − T_q                                       (signed)
m              = mastery if evidence exists, else mastery_prior    (0.3, clamped [0, 1])
```

- Unknown concept → `relation = unrelated`, `depth = 0`, `gap_score = 0`, `severity = tangent`.
- `relation === "taught"` → `on_level`; `"future"` → `stretch`; `"unrelated"` → `tangent` (`depth = 0`, `gap_score = 0`).
- Prerequisite relations (`reviewed | assumed | ancestor`):

```text
depth     = contrast_delta   if contrast_delta ≥ 1
          = 0.5              otherwise  (same_tier_prerequisite_depth)
gap_score = round4(depth × probe_weight × (1 − m))
```

Severity rank order: `tangent < stretch < on_level < minor < moderate < severe`.

| Condition | Severity | Is Gap? |
|---|---|---|
| `gap_score < 0.25` (or `taught`) | `on_level` | No |
| `0.25 ≤ gap_score < 0.6` | `minor` | Yes |
| `0.6 ≤ gap_score < 1.2` | `moderate` | Yes |
| `gap_score ≥ 1.2` | `severe` | Yes |
| `relation === "future"` | `stretch` | No |
| `relation === "unrelated"` | `tangent` | No |

**Worked example:** During `L01.S09` (`T_lec = 2`), asking *"What is a Jacobian?"* (`math.jacobian`, `T_q = 1`, `reviewed`, `definitional` `w = 1.0`, prior `m = 0.3`):
`contrast_delta = 2 − 1 = 1`, `depth = 1`, `gap_score = 1 × 1.0 × (1 − 0.3) = 0.7` → **`moderate`**.

### 2.5 Diagnostic Frontier BFS (`frontier`)

Triggered only on `severe` gaps. Runs breadth-first search over `prerequisites` with:
- `max_depth = 2`
- `mastery_below = 0.6` (keeps prerequisites with no evidence or `mastery < 0.6`)
- `max_questions = 3`

Each frontier concept is injected **deepest-first** as `insert_pop_question` using its `RQ1` with `payload.diagnostic = true` and `payload.on_incorrect = "open_gap"`. Missing a diagnostic pop question, or an embedded warm-up/gate check, invokes `openGapFromMiss()` as a synthetic `definitional` question (`D-<10-hex>`, `countEvidence: false` so the missed answer is not double-counted).

### 2.6 Deterministic Op Plan (`planOps`)

Default `op_est_min`: `insert_bridge_card: 4`, `insert_pop_question: 1`, `insert_resource: 0`, `add_warmup_review: 3`, `add_prereq_gate: 3`, `annotate_segment: 0`, `insert_stretch_card: 2`, `suggest_skip: 0`, `insert_lesson: 20`.

Anchor in the pinned lecture is `{ segment_id, position: "after" }` when pinned to a valid base segment, else `{ segment_id: null, position: "end" }`. Future lectures (`nextDependentLectures`: next `k` lectures directly listing the concept in `assumes` or `reviews`) always anchor at `{ segment_id: null, position: "start" }`.

| Severity | Current Lecture Ops | Future Dependent Lectures (`k`) |
|---|---|---|
| `on_level` | *(none)* | `0` |
| `minor` | `RQ1` | `0` |
| `moderate` | Bridge card + `RQ1` + `RQ2` | `1`: `add_warmup_review` |
| `severe` | Frontier diagnostics (deepest-first `RQ1`) + Bridge card + `RQ1` + `RQ2` | `2`: 1st gets `add_prereq_gate` (`min_correct = min(2, n)` of `n`, `on_fail: "open_bridge"`), 2nd gets `add_warmup_review` |
| `stretch` | `insert_stretch_card` (notes home lecture if taught later) | `0` |
| `tangent` | *(none)* | `1`: `add_warmup_review` |

An `add_prereq_gate` always resolves at least one check question. When a proposal omits `quiz_ids`, the gate takes the concept's authored remedial questions (the first four `remedial_pop_questions`); an explicitly empty list is rejected (`bad_quiz_ids`), a concept with no authored questions cannot carry a gate, a tutor override can never empty an existing local gate, and `1 ≤ min_correct ≤ quiz_ids.length` is enforced.

### 2.7 Mastery EMA, Confidence Weighting, Status & Gap Closure

```text
m ← round4(clamp(m₀ + α_eff × weight × (target − m₀), 0, 1)),   α = 0.3,   prior m₀ = 0.3
```

When a quiz or probe answer supplies optional `confidence` ∈ `{low, medium, high}` (alongside optional think-out-loud `reasoning_md ≤ 600` chars), `confidenceAdjustedAlpha(baseAlpha, correct, confidence)` modulates `α_eff` (omitted/`medium` leaves `α_eff = base`):
- `!correct && high` (**high-confidence misconception**, `isHighConfidenceMisconception = true`): `min(max(base, 0.6), base × 1.6)` — surfaces a calm misconception callout with an *Ask tutor about my reasoning* action.
- `!correct && low`: `base × 0.85`
- `correct && high`: `min(max(base, 0.55), base × 1.35)`
- `correct && low`: `base × 0.55`

| Event | Target | Weight | `consecutive_correct` |
|---|---:|---:|---|
| Gap-eligible question (not `taught`, not `future`, not retracted false positive) | `0.0` | `probe_weight` | Reset to `0` |
| Quiz correct (first time solved only; `counted = !rec.correct`) | `1.0` | `1.0` | `+1` |
| Quiz incorrect (while `!rec.correct`) | `0.0` | `1.0` | Reset to `0` |
| Tutor-authored supplemental quiz (`SUP-*`) | `1.0` / `0.0` | `1.0` (1 concept) or `1/n` (capped at `n ≤ 2` concepts) | `+1` / reset to `0` |
| Marking a bridge/resource/reading complete (`evidence: "self_report"`) | *(none)* | — | Unchanged |

- **Concept status (`refreshConcept`):** `gap_open` (any `open` gap) → `remediating` (any `remediating` gap) → `unknown` (`evidence_count === 0`) → `mastered` (`m ≥ 0.8`) → `proficient` (`m ≥ 0.6`) → `developing`.
- **Pace mode:** `state.pace.mode = "remedial"` while any `open` or `remediating` gap has `severity === "severe"`; otherwise `"standard"`.
- **Gap resolution (`maybeResolveGap`):** closes a gap (`status = "resolved"`, emits `gap_resolved`) when **`consecutive_correct ≥ 2` AND `mastery ≥ 0.6`**.
- **Recurrence / reopening:** Each concept has at most one non-dismissed gap record (`G-<10-hex>`). A new gap-classified question on a `resolved` concept reopens it (`reopened_count += 1`) and reactivates its previously completed remedial ops in place (emits `op_restored`, `reason: "recurrence"`).
  - **Recurrence generation.** Each reactivation increments the op's `generation` (integer, `0` for a first-time op). Graded results are scoped to the generation: the earlier answers are archived, the reopened check is answerable again and counts as new evidence, and warm-ups and gates return to `review_queue`. The pane keys its answer cache with the generation (`…:g<generation>`), so a reopened check never shows the old verdict or a disabled form.
- **Evidence is an ordered log, not a running delta.** Mastery for a concept is recomputed by replaying its observations in order (`mastery`, `evidence_count`, `consecutive_correct`, gap status). When Stage 2 retracts or re-weights the provisional observation of a question (including when only the probe changes), that one observation is replaced in the log and everything after it is replayed, so later quiz answers are neither double-counted nor lost.

---

## 3. Two-Stage Single-Writer Inbox Reducer (`lib/inbox_reducer.mjs`)

```text
POST /api/ask  ──►  Stage 1 (local_heuristic): persist Q-…, apply clear local plan
       │
       ▼  hand off LEARNING_STUDIO_ASK_V1 (prompt line 1 + CONTEXT_JSON)
Host Tutor Agent ──►  answers in chat, writes inbox/<question_id>.json (≤ 64 KiB)
       │
       ▼  reconcileInbox() (poll-driven, no fs.watch) or POST /api/overlay/mutate {action:"import"}
Stage 2 (tutor_proposal / manual_import): validate, re-score, upsert/retract, commit, unlink inbox file
```

### 3.1 Prompt Envelope (`lib/prompt.mjs`)

Line 1 is `LEARNING_STUDIO_ASK_V1 <questionLine>` (whitespace flattened, `<`/`>`/`\`` replaced, clipped at `600` chars). Line 3 states the human-readable pin label (`L01 · S09 · 0:09 · Objective L01.O2`) and directs the agent to the `learning-tutor` skill. Line 5 is `CONTEXT_JSON: <one-line JSON>` (escaping `<`, `>`, `` ` ``, `U+2028`, `U+2029`), containing the exact `question_text`, frozen `context`/`pin`, `lecture`, `segment` (`tutor_context` clipped to `900` chars, plus optional `proposition_ids`), `objective`, `lecture_tier`, `candidate_concepts`, `lecture_concepts` (≤ 60), `local_analysis`, up to `24` relevant cited `propositions` (prioritizing segment/primary/candidate concepts, transitive premises, and lecture concepts, with `proposition_id`, `concept_id`, `claim_md`, `kind`, `status`, `mastery`, `premises`, `citations` with `section`, plus `broken_premises` and `recommended_citations` computed via `analyzePropositionGap` from `lib/gap_engine.mjs`), `series_id`, `upcoming` (next 2 lectures plus up to 2 dependent lectures with `anchor_rule` and `builds_on_primary`), and server-computed absolute `proposal_path`.

When the learner has saved a custom machine-local persona override for the active role (`Settings → Prompts`), `lib/prompt.mjs` injects a sanitized, bounded `PERSONA_PREFERENCES` / `END_PERSONA_PREFERENCES` style-only block (omitted when default so the crisp 5-line Ask envelope stays unchanged).

All **8** protocol markers share the same data-only, single-line `CONTEXT_JSON` contract: `LEARNING_STUDIO_ASK_V1`, `LEARNING_STUDIO_AUTHOR_V1`, `LEARNING_STUDIO_GRAPH_REVIEW_V1`, `LEARNING_STUDIO_BUILD_SWARM_V1`, `LEARNING_STUDIO_EVOLVE_V1`, `LEARNING_STUDIO_NOTE_V1`, `LEARNING_STUDIO_PAPER_PROBE_V1` (carries `inbox_dir`), and `LEARNING_STUDIO_PAPER_CODE_V1`.

### 3.2 Inbox Ingestion (`reconcileInbox`)

- Scans all retained `pending_tutor` or `invalid_proposal` questions (up to the 400-question bound); questions older than `PENDING_TTL_MS = 14 days` expire to `expired` and their stale inbox files are removed (along with stale `Q-*.json` files older than `PENDING_TTL_MS` left by trimmed or other-series questions, while preserving active pending files, symlinks, and unrelated filenames). Fresh proposals belonging to other series are left untouched.
- Skips `absent`, `incomplete` (0-byte or malformed JSON with `mtime` age `< 3,000 ms`), or unchanged signature `size:floor(mtimeMs)`.
- Rejects symlinks/non-regular files (`not_regular_file`), `> 64 KiB` (`too_large`), invalid UTF-8 (`not_utf8`), malformed JSON after grace (`malformed_json`), or schema errors via `rejectProposal()` — sets `status = "invalid_proposal"`, leaves the file on disk so the agent can rewrite it once, and leaves committed state untouched.
- Once accepted, `status` becomes `"reconciled"` and `inbox/<question_id>.json` is unlinked. A reconciled question is never re-processed.

### 3.3 Proposal Validation (`validateProposal`)

Strict key allowlists (`unknown_key` rejects the entire file — agents cannot supply tiers, mastery, severity, status, timestamps, or `G-…`/`OP-…` IDs):
- `schema_version` (`1`), `question_id` (must match pending `Q-…`), `lecture_id?` (must match pin), `decision` (`bridge | clarify | no_gap | stretch`), `rationale?` (`≤ 600`), `answer_summary?` (`≤ 2,000`), `context?`, `question_text?`.
- `detected_concepts[]` (`≤ 8`): `{ concept_id, probe, confidence ∈ [0, 1] }` — every `concept_id` must exist in `concept_graph.json`, no duplicates.
- `primary_concept_id`: required for `bridge` and `stretch`; must appear in `detected_concepts`.
- `proposed_ops[]` (`≤ 8`): `{ lecture_id, type, anchor, payload, est_min? }`. `lecture_id` must be the pinned lecture or a later one (`lecture_not_eligible` for earlier lectures). `est_min` is ceiled integer in `[0, 30]` (for standard in-lecture ops). Every `concept_id` inside `payload` must appear in `detected_concepts`. External URLs must be credential-free `https://` (`≤ 500` chars) and are tagged `verified: cur.isKnownUrl(url)`.
- `unmapped_concept?` (advisory only, never mutates the DAG): `{ label ≤ 120, suggested_tier? 1–5, suggested_prerequisites? ≤ 6 }`.
- **Paper & Notes inbox write-back:** `reconcileInbox()` also reduces deterministic drop files `inbox/PP-<probe_id>.json`, `inbox/PC-<req_id>.json`, and `inbox/N-<note_id>.json` (`{ notes[], propositions[], sections[], code[] }`) under the single writer — even when `no_course_mounted: true` — bumping `papers_rev` / `notes_rev` and updating `delivery_status` (`pending | applied | error`) on probe history.
- **Detected & proposed propositions:** `detected_propositions[]?` (`≤ 16`, `MAX_DETECTED_PROPOSITIONS`, with `status` restricted to `tentative | misconception`) updates `learner_state.proposition_mastery` and links proposition evidence from the tutoring exchange (contradictory `{ correct: false, status: 'mastered' }` is rejected).
- `proposed_propositions[]?` (`≤ 12`, `MAX_PROPOSED_PROPOSITIONS`): new cited atomic propositions validated (including cross-session premise acyclicity and concrete `citations[]` sections) and persisted to `state/<series>/propositions.jsonl`. Agent-supplied `status`, `mastery`, and `evidence_count` are stripped/ignored on both `proposed_propositions[]` and `upsert_proposition`.

| Op Type | Per-Kind Limit `(concept, lecture, type)` | Allowed Severities |
|---|---:|---|
| `insert_bridge_card` | `1` | `minor`, `moderate`, `severe` |
| `insert_pop_question` | `3` | `minor`, `moderate`, `severe` |
| `add_warmup_review` | `1` | `minor`, `moderate`, `severe`, `tangent` |
| `add_prereq_gate` | `1` | `minor`, `moderate`, `severe` |
| `annotate_segment` | `2` | all severities |
| `insert_resource` | `3` | all severities |
| `insert_stretch_card` | `1` | `stretch` |
| `suggest_skip` | `1` | `stretch`, `on_level` |
| `insert_lesson` | `1` per `(concept_ids[0], anchor_lecture_id)` | `minor`, `moderate`, `severe`, `stretch` |

*(See §5 for full `insert_lesson` validation, storage, and lifecycle rules.)*

### 3.4 Stage 2 Reconciliation, Downgrades & Slot Deduplication

- Re-scores using the **pre-question** `mastery_before` so each question counts as mastery evidence **exactly once**.
- **Downgrades:** If the server-derived severity is a gap severity, `decision === "no_gap"` or `"clarify"` downgrades to `on_level` (`falsePositive = true`), retracting the Stage 1 mastery delta, detaching from the gap, and dismissing orphaned Stage 1 ops with `dismissed_reason: "superseded_by_tutor"`. If `det.confidence < 0.5`, downgrades to `on_level` (`downgraded: "low_confidence"`).
- Ops disallowed for the final severity are recorded in `tutor.skipped` and not applied.
- **Deterministic slot identity (`withSlots`):**
  - Authored pop question (`<concept>.RQn`): `<concept>|<lecture_id>|insert_pop_question|<quiz_id>`
  - Inline pop question: `<concept>|<lecture_id>|insert_pop_question|<question_id>#<n>`
  - Other concept-scoped ops (`REMEDIAL_TYPES` + `insert_stretch_card`): `<concept>|<lecture_id>|<type>`
  - Non-concept-scoped ops (`annotate_segment`, `insert_resource`, `suggest_skip`): `<question_id>|<lecture_id>|<type>|<n>`
  - `op_id = OP-<sha256(slot|lecture_id)[:10]>`.
- **Upsert:** A `tutor`/`import` op replaces an `active` `local` op with the same slot in place (growing `est_min` only if within `overlay_cap_min`). `completed` ops are left untouched.
- **Dismissed slots keep their reason.** `dismissed_reason: "learner"` is final: a later proposal never revives something the learner removed. A slot that was withdrawn automatically (`"superseded_by_tutor"`) may be reactivated or replaced by a new, independent gap on the same concept, with its origin, time budget and `review_queue` entry refreshed. The summary "its bridge is already in place" is emitted only when at least one active bridge or check really exists.
- **Questions asked inside a supplemental lesson.** The question keeps the `SUP-…` id as its `lecture_id`. It is scored against the lesson, not its anchor: `T_lec` is the lesson's `expected_tier`, and the concepts in the lesson's `reviews` are treated as `taught` (on level, no negative mastery evidence). The anchor lecture is used only to decide where ops may go and for concepts the lesson does not cover: ops target `anchor_lecture_id` or a later base lecture (never the lesson itself), and the prompt lists the anchor in `upcoming` with `is_anchor: true`. Because such ops appear on another lecture, the pane shows a local hint in the lesson ("N reviews added to L04, the lecture this lesson prepares you for") with a button that opens it.
- **Retention.** A pending or rejected question older than `PENDING_TTL_MS` (14 days) becomes `expired`; a late proposal for it is refused.
- **Journal events (`gap_journal.jsonl`):** `question_asked`, `gap_detected`, `gap_revised`, `overlay_op_applied`, `op_dismissed`, `op_restored`, `op_completed`, `quiz_answered`, `exercise_updated`, `gap_resolved`, plus 5 supplemental-lesson events (`supplemental_lesson_added`, `supplemental_lesson_updated`, `supplemental_lesson_dismissed`, `supplemental_lesson_restored`, `supplemental_lesson_completed`).

---

## 4. In-Lecture Overlays (`overlays/<series_id>/LXX.overlay.json`)

- Fields: `schema_version: 1`, `lecture_id`, `base_version`, `base_sha256`, `revision`, `updated_at`, `time_budget { base_min, added_min, cap_min, overflow_op_ids }`, `ops[]`.
- **+30-minute cap (`overlay_cap_min = 30`):** `added_min` sums `est_min` across `active` and `completed` ops. Any op with `est_min > 0` that would exceed `cap_min` is saved with `status: "overflow"` and surfaced in `learner_state.bridge_session` — never silently dropped.
- **Op statuses:** `active`, `completed`, `dismissed`, `orphaned`, `overflow`. Each op also carries `generation` (see §2.7).
- **Composition (`composeTimeline`):** Places `active` and `completed` ops in ascending `seq` order at `start`, `before`/`after` a base `segment_id`, or `end`. Injections never anchor to other injections.
- **Rebase (`rebaseOverlay`):** Whenever `overlay.base_sha256 !== cur.baseMeta(lectureId).base_sha256`, ops anchored to a vanished base segment move from `active`/`completed` to `orphaned` (saving `prior_status`).
- **Learner mutations (`POST /api/overlay/mutate`):** Guarded by optimistic concurrency `expected_version` (`409 stale_version`). Supports `dismiss`, `restore` (re-checks cap → `409 overlay_cap_reached`), and `complete` (refused for `insert_pop_question` and `add_prereq_gate` with `400 answer_required`).

---

## 5. Local Agent Supplemental Lessons (`insert_lesson`)

When a learner exhibits a gap (or stretch topic) that warrants a dedicated standalone 5–60 minute lesson rather than an inline 4-minute bridge card, the local tutor agent may propose an `insert_lesson` operation. **Authoritative base lectures (`L01`–`L24`) inside `courses/<series_id>/` are never edited, created, or renumbered.** Supplemental lessons live exclusively inside the private learner repository and do **not** count toward any base lecture's `+30 min` overlay cap.

### 5.1 Storage Layout & WAL Order (Private Learner Repo Only)

1. **`overlays/<series_id>/course.overlay.json`** — private index of anchored supplemental lessons:
   ```json
   {
     "schema_version": 1,
     "series_id": "<series_id>",
     "revision": 1,
     "updated_at": "<ISO-8601>",
     "lessons": [
       {
         "lesson_id": "SUP-<slug>-<8-hex>",
         "op_id": "OP-<10-hex>",
         "slot": "<concept_ids[0]>|<anchor_lecture_id>|insert_lesson",
         "origin": {
           "gap_id": "G-... | null",
           "question_id": "Q-...",
           "source_lecture_id": "L01",
           "concept_id": "math.jacobian",
           "severity": "severe",
           "stage": "tutor | import"
         },
         "anchor_lecture_id": "L04",
         "position": "before | after",
         "status": "active | completed | dismissed",
         "content_rev": 1,
         "title": "...",
         "subtitle": "...",
         "est_min": 20,
         "reason_md": "...",
         "concept_ids": ["math.jacobian"],
         "created_at": "<ISO-8601>",
         "updated_at": "<ISO-8601>",
         "completed_at": "<ISO-8601, optional>",
         "dismissed_reason": "learner, optional"
       }
     ]
   }
   ```
   Public API responses strip the internal `slot` key and sort `supplemental_lessons[]` by anchor lecture index, `before` before `after`, then `created_at`. A lesson whose file is missing/malformed or whose index `origin` is missing/invalid is reported with `status: "unavailable"` (or `status: "dismissed"`, `unavailable: true` if already dismissed) instead of failing the whole response. A lesson whose `anchor_lecture_id` was removed by a course update retains its persisted status on disk (so `course_overlay.schema.json` remains valid) and is surfaced with `orphaned: true` (and `status: "orphaned"` when it was `active`), excluded from the 12-lesson active cap, still viewable/dismissible, and guarded against `500`s on `/api/ask`.

2. **`overlays/<series_id>/lessons/<lesson_id>.json`** — full playable lesson document:
   - `{ schema_version: 1, lecture_id, kind: "supplemental", authoritative_base: false, status: "full", anchor_lecture_id, position, title, subtitle, summary, reason_md, duration_min, expected_tier, objectives[], teaches: [], reviews[], assumes[], segments[], resources[], exercises[], quizzes[], media: [] }`.
   - **Server-derived fields:** `expected_tier = min(tier(concept_ids))`, `teaches = []` (never alters the base curriculum's `firstTaughtIndex`), `reviews = concept_ids`, `assumes = direct graph prereqs − concept_ids`, `objectives` (`<lesson_id>.O1..`), `segments[].segment_id` (`<lesson_id>.<local>`), and `resources[].verified = cur.isKnownUrl(url)`.
   - `content_rev` (integer, starts at `1`) is stored in the lesson document and mirrored in the index and in `/api/lecture`.
   - **WAL write order:** `lessons/<lesson_id>.json` → `course.overlay.json` → `learner_state.json`.
   - **Schemas.** `schemas/course_overlay.schema.json` and `schemas/supplemental_lesson.schema.json` describe these two files; `proposal.schema.json`, `learner_state.schema.json`, `overlay.schema.json` and `gap_journal_event.schema.json` accept `insert_lesson`, `SUP-…` ids, a `null` `current.lecture_id` / `gap_id` and the supplemental-lesson events. The test suite validates real proposals, state snapshots and emitted journal lines against them.
   - **Git & sync allowlist:** `git_repo.mjs` (`commitPaths`, `deferPaths`, `recoverUncommitted`) and `workspace.mjs` (`#sync`) allow `overlays/<series_id>/course.overlay.json` and `overlays/<series_id>/lessons/SUP-[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{8}.json`.

### 5.2 Server-Assigned Identity, Deduplication & Cap

- **`LESSON_ID_RE`:** `/^SUP-[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{8}$/` (strict path-traversal guard).
- **Slot & IDs:**
  - `slot = "${concept_ids[0]}|${anchor_lecture_id}|insert_lesson"`
  - `lesson_id = "SUP-${slugify(title, 'lesson').slice(0, 32)}-${sha256(slot + '|course').slice(0, 8)}"`
  - `op_id = "OP-${sha256(slot + '|course').slice(0, 10)}"`
- **Upsert:** An existing `active` lesson with the same `slot` is updated in place, reusing `lesson_id` and `op_id` (`supplemental_lesson_updated`). An existing `completed` or `dismissed` lesson is preserved untouched (`kept`).
- **In-place update never transfers old answers.** Every quiz, segment and exercise has a SHA-256 content fingerprint. An update increments `content_rev` and resets the learner's progress for exactly the activities whose fingerprint changed (unchanged ones keep theirs). `/api/quiz/submit` rejects an answer that names an older revision (`409 stale_question`), and the pane keys its pick and verdict caches as `<series_id>:<lecture_id>:<content_rev>:<quiz_id>`, so a replaced question is never shown as already solved.
- **Active cap:** `MAX_ACTIVE_SUPPLEMENTAL = 12` per series. Any new lesson beyond the cap is recorded in `tutor.skipped` with `reason: "supplemental_cap_reached"`. Restoring or reopening a lesson while 12 are active returns `409 supplemental_cap_reached`.

### 5.3 Proposal Op Envelope & Validation

`insert_lesson` reuses the uniform `proposed_ops[]` envelope of `proposal.schema.json`:

```json
{
  "lecture_id": "L04",
  "type": "insert_lesson",
  "anchor": { "segment_id": null, "position": "before" },
  "est_min": 20,
  "payload": {
    "title": "Jacobians and Chain Rule Workshop",
    "subtitle": "Optional bridge before hand-derived Transformer backprop",
    "reason_md": "You asked what a Jacobian is while L01 was already using VJPs. L04 derives every backward rule from Jacobians, so this short workshop rebuilds that idea first.",
    "est_min": 20,
    "concept_ids": ["math.jacobian"],
    "objectives": ["Compute Jacobian rows and columns by hand and with JAX."],
    "segments": [
      {
        "segment_id": "S01", "kind": "reading", "title": "Rows are outputs, columns are inputs",
        "start_min": 0, "duration_min": 8, "objective_indices": [0],
        "content": { "body_md": "For f: ℝⁿ → ℝᵐ the Jacobian J is an m×n matrix with Jᵢⱼ = ∂fᵢ/∂xⱼ. A JVP J·v pushes an input direction forward; a VJP uᵀ·J pulls an output weighting back.", "resource_ids": ["R.notes"] }
      },
      {
        "segment_id": "S02", "kind": "exercise", "title": "Assemble J from VJP rows",
        "start_min": 8, "duration_min": 7, "objective_indices": [0],
        "content": { "exercise_id": "EX1" }
      },
      {
        "segment_id": "S03", "kind": "quiz", "title": "Quick check",
        "start_min": 15, "duration_min": 5, "objective_indices": [0],
        "content": { "quiz_ids": ["Q1"] }
      }
    ],
    "resources": [
      { "resource_id": "R.notes", "title": "Automatic differentiation in machine learning: a survey", "url": "https://arxiv.org/abs/1502.05767", "kind": "paper" }
    ],
    "exercises": [
      {
        "exercise_id": "EX1", "title": "Build J via vjp rows", "est_min": 7,
        "brief_md": "Use `jax.vjp` with the two one-hot cotangents to assemble the 2×2 Jacobian of `f(x, y) = [x*y, x+y]`.",
        "done_when_md": "At (2, 3) your matrix equals [[3, 2], [1, 1]].",
        "functions": ["jacobian_rows"]
      }
    ],
    "quizzes": [
      {
        "quiz_id": "Q1", "band": "remedial", "type": "mcq",
        "prompt": "If f: ℝ³ → ℝ², what is the shape of its Jacobian J?",
        "choices": ["3 × 2", "2 × 3", "3 × 3", "2 × 2"],
        "answer_index": 1,
        "explanation": "Rows index the 2 outputs and columns index the 3 inputs."
      }
    ]
  }
}
```

This example is complete and valid as written (three segments of 8 + 7 + 5 minutes sum to `est_min: 20`, the reading has a non-empty `content.body_md`, and every referenced `resource_id`, `exercise_id` and `quiz_id` is defined). It is accepted by `validateProposal` for a proposal whose `detected_concepts` include `math.jacobian`.

- `lecture_id` names the authoritative base anchor lecture (`anchor_lecture_id`; must be pinned lecture or later).
- `anchor.segment_id` **must** be `null` (non-null fails with `segment_not_allowed`); `anchor.position` must be `"before"` or `"after"`.
- `est_min` is an integer in `[5, 60]`; if provided on the outer op, it must equal `payload.est_min`.
- **Strict `payload` keys** (supplying `lesson_id`, `tier`, `status`, or `media` is rejected as `unknown_key`):
  - `title` (`1–160` chars), `subtitle?` (`≤ 240` chars), `reason_md` (`1–2,000` chars), `est_min` (int `5–60`).
  - `concept_ids` (`1–6` unique IDs, must be a subset of `detected_concepts`).
  - `objectives?` (`0–6` strings, each `≤ 300` chars).
  - `segments` (`1–8` items, `kind` ∈ `{reading, paper, exercise, quiz}`, contiguous `start_min` starting at `0`, total `duration_min === est_min`).
  - `resources?` (`0–8`, credential-free `https://` URLs only).
  - `exercises?` (`0–4`; keys `exercise_id`, `title`, `brief_md`, `est_min?`, `done_when_md?`, `hints_md?`, `functions?`, `starter_file?`, `test_command?`). `test_command` is optional and must match `^(LAB_STARTER=1 )?python3? -m pytest [A-Za-z0-9_./:-]+$`: one pytest invocation with no shell metacharacters, pipes, redirects or extra arguments (`bad_test_command` otherwise). The pane still labels it *Suggested by the tutor — review before running in your terminal* and never shows the reviewed-course `LAB_STARTER=1` caption or a `cd` line for it.
  - `quizzes?` (`0–8`, inline `mcq` or `numeric`; answer keys stripped before returning to the browser).
- Local identifiers (`segment_id`, `resource_id`, `exercise_id`, `quiz_id`) must match `/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/`.
- `PER_KIND_LIMIT.insert_lesson = 1` per `(concept_ids[0], anchor_lecture_id)`.
- `ALLOWED_TYPES`: accepted for `minor`, `moderate`, `severe`, and `stretch`; excluded (skipped) for `on_level` and `tangent`.

### 5.4 Runtime Playback, Mutation & Journal Events

- **No new `POST` routes** are added:
  - `/api/course` and `/api/gaps` include `supplemental_lessons[]`.
  - `/api/lecture` accepts `SUP-*`, returning `is_supplemental: true`, `anchor_lecture_id`, `position`, `reason_md`, `supplemental_status`, `content_rev`, redacted `base`, and an empty `overlay` (`cap_min: 0`). An unreadable lesson answers `404 lesson_unavailable` for that lesson only.
  - `/api/progress/update`, `/api/quiz/submit`, `/api/exercise/update`, and `/api/ask` all accept `SUP-*`. `/api/ask` scores against the lesson and targets ops at `anchor_lecture_id` (§3.4).
  - `/api/overlay/mutate` accepts `{ action: "dismiss" | "restore" | "complete", lesson_id: "SUP-...", expected_version, series_id? }` (errors: `400 invalid_lesson_id`, `404 unknown_lesson | lesson_unavailable`, `409 lesson_not_active | lesson_not_dismissed | supplemental_cap_reached | stale_version`).
- **One lifecycle, one state machine:**

  | From | Action / event | To | Notes |
  |---|---|---|---|
  | `active` | all segments marked done, or explicit `complete` | `completed` | Explicit `complete` also sets the lesson's progress to completed, so the index and the progress record always agree. |
  | `completed` | a segment is un-marked, or `restore` (shown as **Reopen**) | `active` | Cap-checked: refused with `409 supplemental_cap_reached` when 12 lessons are already active. |
  | `active`, `completed` | `dismiss` | `dismissed` | `dismissed_reason: "learner"`. |
  | `dismissed` | `restore` | `active` | Cap-checked. Not offered when the lesson file is unavailable. |
  | `dismissed` | quiz, exercise or progress write | *(refused)* | `409 lesson_dismissed`: a dismissed lesson cannot be graded or advanced until it is restored. |

- **In the pane.** The lesson banner shows the status (**Active**, **Completed**, **Dismissed**) with **Mark complete**, **Reopen**, **Restore** and **Dismiss**. Dismissing the lesson that is open returns the learner to its anchor lecture. On boot, a saved position inside a dismissed or unavailable lesson falls back to the anchor lecture with a notice, and a lesson that fails to load never blocks the Studio.
- **Journal events:** `supplemental_lesson_added`, `supplemental_lesson_updated`, `supplemental_lesson_dismissed`, `supplemental_lesson_restored`, `supplemental_lesson_completed`.

---

## 6. Cited Proposition-Level Knowledge Graph (`lib/propositions.mjs`)

Propositions refine coarse concepts into atomic, testable claims backed by concrete paper sections:
- **Kinds (`PROPOSITION_KINDS`):** `definition`, `theorem`, `mechanism`, `tradeoff`, `empirical`, `intuition`.
- **Statuses (`PROPOSITION_STATUSES`):** `verified`, `tentative`, `misconception`, `mastered`.
- **Origins (`PROPOSITION_ORIGINS`):** `course`, `tutor`, `paper`, `note`.
- **IDs:** `PROPOSITION_ID_RE = /^(?:P|PROP)-[a-z0-9][a-z0-9._-]{1,79}$/i`.
- **Storage (`PropositionLedger`):** Authored propositions in `concept_graph.json` merge cleanly with learner/tutor/paper/note overlays stored in `learner_repo/state/<series>/propositions.jsonl` (or `learner_repo/propositions/standalone.jsonl` when `no_course_mounted: true`, mode `0600`), while per-proposition mastery snapshots live in `learner_state.proposition_mastery`. `hasPremiseCycle()` rejects any upsert or `proposed_propositions[]` entry that would create a cycle.
- **Flagship 2027 course:** `60` authored propositions, `0` cycles, `91` premise edges, `90` verified citations (`90/90` with concrete `section` fields across all `36` arXiv papers).
- **Proposition gap finding (`lib/gap_engine.mjs`):**
  - `findBrokenPremises(propositions, propositionId, { masteryThreshold })` runs a cycle-safe BFS over `premises[]`, stopping at mastered nodes (`status === 'mastered'` or `!misconception && mastery >= 0.6`), returning each unmastered or misconception premise (`broken_premises`).
  - `analyzePropositionGap(...)` computes `depth = baseDepth + min(2, broken_premises.length × 0.5) + (hasMisconception ? 0.5 : 0)`, clamps `effectiveMastery = min(mastery, 0.2)` when `status === 'misconception'`, scores `gap_score = round4(depth × probeWeight × (1 − effectiveMastery))` (`0` if `mastered` with zero broken premises), maps to the standard severity bands, and returns `recommended_citations` ordered deepest broken premises first.

---

## 7. Upfront Adaptive Diagnostic Probe (`lib/probe.mjs`)

- Builds a targeted pre-study diagnostic plan (`buildProbePlan`, `DEFAULT_PROBE_MAX_QUESTIONS = 8`, `MAX_PROBE_QUESTIONS = 20`) over prerequisite concepts (`POST /api/probe/start`) and serves sanitized questions one at a time (`nextProbeQuestion`), storing the served `{ concept_id, quiz_id }` on the session.
- **Resume & restart (`active_probe`):** `#publicState` exposes the current `active_probe`. Calling `POST /api/probe/start` without `restart: true` resumes the existing active session by returning `session_id`, `resumed: true`, and `question` (alongside `series_id`, `phase_id`, `status`, `max_questions`, `total_candidates`, and `version`) instead of discarding it; passing `restart: true` archives the prior active session to `probe_history` as `abandoned` and starts a fresh session.
- `applyProbeAnswer` (`POST /api/probe/answer`) requires `session_id` and enforces strict duplicate and out-of-scope protection: if `session_id` matches a completed session in `probe_history`, it returns **`409 probe_already_completed`** (rather than `404 no_active_probe`); it also rejects already-asked/skipped concepts or repeated `quiz_id`s (`409 already_answered`), out-of-scope concepts not in `session.candidates` (`400 concept_not_in_probe`), unknown concepts/quizzes (`404`), and invalid `confidence` or `reasoning_md` (`> 600` chars).
- Feeds confidence-weighted mastery updates and FSRS scheduling without altering the base course. `summarizeProbe` returns skipped counts and surfaced gaps.

---

## 8. FSRS v5 Spaced Repetition (`lib/fsrs.mjs`)

Zero-dependency implementation of FSRS v5 (`19` weights `w`, `request_retention: 0.9`, `maximum_interval: 36500` days; states `new | learning | review | relearning`; ratings `AGAIN=1, HARD=2, GOOD=3, EASY=4`):
- `ratingFromOutcome(correct, confidence)`: `!correct → AGAIN`; `correct + low → HARD`; `correct + medium/omitted → GOOD`; `correct + high → EASY`.
- `POST /api/fsrs/due` serves an **un-cued** review deck (concept titles are hidden until answered) surfaced in **Gaps & Roadmap → Due for Review (N)**, with deterministic replay via `replayFsrsFromEvents`.
