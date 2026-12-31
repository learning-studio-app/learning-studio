# 04 · Course Authoring & 2027 LLM Curriculum Specification

This document specifies the repository contract for an authoritative Learning Studio course series, its JSON Schemas, the complete 24-lecture **LLM Research Engineer 2027** JAX-first curriculum (48 core hours plus 20 h 55 min of designated homework), source verification rules, media standards, and dual-environment portable JAX lab conventions.

---

## 1. Authoritative Course Series Repository Contract

Courses live **strictly outside `plugin/`**. In this repository, the flagship series resides at `courses/llm-research-engineer-2027/` (paired with `labs/lecture_01..24/` when exported). Each course series is published as its own immutable Git repository via `bash plugin/package_portable.sh --series-export DIR [--series-id <slug>]` and mounted by learners as `learner_repo/courses/<series_id>/`. Because the default portable plugin is course-free, the export uses the **canonical mount slug `llm-research-engineer-2027`** (a `-remote` suffix is used only when combined with the optional offline-demo `--include-bundled-course` flag).

```text
<series-repo>/
  README.md
  COPYRIGHT.md                       # attribution & reviewer sign-off copy (identical to repo root)
  course.json                        # manifest, tiers, phases, lecture index, gap_policy, source_catalog, labs
  concept_graph.json                 # prerequisite DAG + 77 cited propositions + remedial bridges & quizzes
  source_catalog.json                # published inventory of every URL the course cites (§4)
  lectures/
    L01.json .. L24.json             # full authored 120-min lecture manifests (547 segments, 64 prediction gates)
    roadmap_L02_L24.json             # roadmap stubs (for any lecture with status: "roadmap")
  media/
    lecture_01/ .. lecture_24/       # allowlisted local MP4 animations (25) & PNG diagrams (26)
      ...
  labs/
    lecture_01/ .. lecture_24/       # 24 runnable JAX labs (all 96 exercises bundled_runnable); 5 allowlisted files each
      README.md
      exercises.py
      solutions.py
      lab_test.py
      requirements.txt
  schemas/                           # Draft 2020-12 JSON Schemas (10 files)
    course.schema.json
    concept_graph.schema.json
    lecture.schema.json
    roadmap.schema.json
    overlay.schema.json
    course_overlay.schema.json       # learner's index of supplemental lessons
    supplemental_lesson.schema.json  # one supplemental lesson document
    proposal.schema.json
    learner_state.schema.json
    gap_journal_event.schema.json
  examples/                          # reference fixtures & 47 gap-engine conformance vectors
    gap_engine_test_vectors.json
    gap_journal.example.jsonl
    L01.rendered.example.json
    learner_state.example.json
    proposal.example.json
    overlays/
```

### 1.1 Structural & Loader Constraints

- **Tree limits (`inspectSeriesTree`):** `≤ 4,000` regular files, `≤ 512 MiB` total bytes, **no** `.gitmodules` (nested submodules prohibited), **no** symlinks, **no** special files. Course content is pure data; nothing inside it is ever executed by the sidecar.
- **Text format:** `"markdown-lite with Unicode math; no LaTeX"` — prose uses Unicode math (`∂`, `∈`, `ℝ`, `ᵀ`, `·`, `×`, `≈`, `μ`, `α`) and fenced code blocks, with **no** raw LaTeX backslashes (`\frac`, `\sum`, `$$`) or raw HTML.
- **Full vs. roadmap loading:** `curriculum_loader.mjs` inspects each entry in `course.json.lectures[]`. If `status === "full"` (or `file` is set with `status !== "roadmap"`), it loads the per-lecture JSON file and hashes its exact bytes into `base_sha256`. Otherwise, it merges the index entry with `lectures/roadmap_L02_L24.json` and hashes the normalized pair.
- **Deep immutability & redaction:** Every loaded lecture is deep-frozen in memory. Answer-key fields (`answer_index`, `correct_index`, `answer`, `tolerance`, `answer_key`) are recursively stripped before serving to the browser.

### 1.2 JSON Schema Contracts (Draft 2020-12)

| Schema | Key Required Fields & Constraints |
|---|---|
| `course.schema.json` | `schema_version: 1`, `course_id`, `version`, `title`, `tiers[]` (1–5), `phases[]` (`phase_id`, `title`, `summary`, `outcome`, `lecture_ids`), `lectures[]` (exactly `24` items for this series, `^L(0[1-9]\|1[0-9]\|2[0-4])$`, `status: "full"\|"roadmap"`, `teaches`/`previews`/`reviews`/`assumes`), `gap_policy`. |
| `concept_graph.schema.json` | `schema_version: 1`, `concepts[]` (`minItems: 40`). Each concept: `concept_id` (`^[a-z]+\.[a-z0-9_]+$`), `title`, `tier` (1–5), `prerequisites[]`, `dependents[]`, `taught_in` (`L01`–`L24` or `null` for assumed Tier-1 foundations), `keywords[]` (`minItems: 1`), `remedial_bridge_summary`, `remedial_resources[]`, `remedial_pop_questions[]` (`minItems: 2`, `type: "mcq"`, 2–6 choices). Optional top-level `propositions[]` (required by authoring convention for v2 courses): `proposition_id` (`^P-…`), `concept_id`, `claim_md`, `kind`, acyclic `premises[]`, `citations[]` (with `section`), optional `taught_in`. |
| `lecture.schema.json` | `schema_version: 1`, `lecture_id`, `version`, `status: "full"`, `title`, `expected_tier` (1–5), `duration_min` (`120`), `objectives[]` (`bloom`, `concept_ids`, `objective_id`, `text`), `teaches`, `reviews`, `assumes`, `segments[]` (`minItems: 1`, `kind` ∈ `{video, manim, diagram, reading, paper, exercise, quiz, break, recap}`; optional `prediction: { prompt_md, hint_md, expected_key_idea_md }` gate, optional `proposition_ids[]`, and optional `content.section` on `paper` segments), `media[]` (`kind` ∈ `{youtube, manim, diagram}`), `resources[]` (`kind` ∈ `{paper, book, video, doc}`), `exercises[]`, `quizzes[]` (`band` ∈ `{baseline, remedial, stretch}`). Optional continuity objects: `builds_on`, `feeds_into`, `tutor_guidance.contrasts[]`. |
| `roadmap.schema.json` | `schema_version: 1`, `lectures[]` (`minItems: 1` so 1..N stubs including fresh 24-stub authored drafts validate — previously fixed at 23 stubs `L02`–`L24`; each stub carries `builds_on { lecture_ids, math, mental_model, codebase }` and `lab { title, deliverable }`). Standalone draft schemas are copied into `<draft>/schemas/` on `create()`. |
| `overlay.schema.json` | Per-lecture private overlay schema (`LXX.overlay.json`, `base_version`, `base_sha256`, `revision`, `time_budget`, `ops[]`; an op's `origin.source_lecture_id` may be a `SUP-…` id). |
| `course_overlay.schema.json` | The learner's index of supplemental lessons (`course.overlay.json`: `lessons[]` with `lesson_id`, `anchor_lecture_id`, `position`, `status`, `content_rev`, `origin`). |
| `supplemental_lesson.schema.json` | One supplemental lesson document (`lessons/SUP-….json`): the lecture shape restricted to `reading`, `paper`, `exercise` and `quiz` segments, with `kind: "supplemental"` and `authoritative_base: false`. |
| `proposal.schema.json` | Strict tutor proposal contract (`inbox/<question_id>.json`, `additionalProperties: false`). The top-level `lecture_id` is a base lecture or a `SUP-…` lesson id; op `type` includes `insert_lesson`; every op requires `anchor`, and `insert_lesson` requires `segment_id: null` with `before \| after`. |
| `learner_state.schema.json` | Private state snapshot (`version`, `current`, `pace`, `lecture_progress`, `concept_mastery`, `gaps`, `review_queue`, `counters`). `current.lecture_id` may be a base lecture, a `SUP-…` lesson or `null`. |
| `gap_journal_event.schema.json` | One JSON object per line in `gap_journal.jsonl` (`event_id`, `seq`, `ts`, `type`, `lecture_id`, plus event-specific fields), including the supplemental-lesson events; `lecture_id` may be `SUP-…` and `gap_id` may be `null`. |

**Exercise fields in `lecture.schema.json` (what ships is stated, never implied).** Every exercise declares one of two statuses, and the conformance test enforces it against the files on disk:

| `starter_status` | Meaning | Required shape |
|---|---|---|
| `"bundled_runnable"` | A runnable lab ships for this exercise. | `starter_file` and `test_file` are paths that exist in the course (`labs/lecture_NN/…`); `test_class` and `test_command` are set. |
| `"guided_spec"` | A guided implementation spec: the learner builds it in their own workspace and assesses the result. No files ship. | `starter_file`, `test_file`, `test_class`, `test_command` and `test_command_cwd` are all `null`. Optional `target_module` (for example `"nanolm/model.py"`) and `suggested_test_class` say where the code naturally goes. `done_when_md` is a concrete self-check (numbers, shapes, invariants), never "the tests pass". |

The schemas are exercised by tests that validate the bundled lectures, a real `insert_lesson` proposal, a state snapshot and emitted journal lines.

### 1.3 Authoring Standards for Full Lectures (`L01`–`L24`)

- **Contiguous 120-minute timeline:** `segments[0].start_min === 0`, every subsequent `start_min === prev.start_min + prev.duration_min`, and `last.start_min + last.duration_min === 120`. Typically 18–27 segments, including 1 short `break` (3 min) and 1 closing `recap` (2–3 min).
- **Cross-reference integrity:** Every `media_id`, `resource_id`, `exercise_id`, `quiz_id`, `objective_id`, `concept_id`, and `proposition_id` referenced by segments or quizzes must resolve within the lecture or `concept_graph.json`.
- **Prediction-before-explanation gates:** Attach **2–3** `prediction` gates (`{ prompt_md, hint_md, expected_key_idea_md }`, Unicode math, no raw LaTeX/HTML) per 120-minute lecture at key conceptual inflection segments (`reading`, `manim`, `paper`, or `diagram`) without altering segment timing. Keep gated segment titles non-spoilering (the UI also masks locked gate titles until unlocked/revealed).
- **Cited propositions:** Author atomic propositions in `concept_graph.json.propositions[]` (target `≥ 2` per core taught concept) forming an acyclic `premises[]` DAG with valid `concept_id`s and non-empty `citations[]`. Fetch each source's table of contents directly to verify exact `section` numbers and verbatim headings (since `source_catalog.json` stores no section lists); populate `content.section` on `paper` segments so the Paper Reader jumps to the right section.
- **Quiz authoring:** **10 MCQs** per 120-minute lecture (`LXX.Q01`–`LXX.Q10`) mixing `baseline`, `remedial`, and `stretch` bands (recommended `6 / 2 / 2`), 4 distinct choices, `answer_index` distributed across `0–3`, concise explanations (`≤ 45` words), optional `show_when` gating (`always | if_all | if_any` over `gap_open`, `mastery_below`, `missed`, `correct`).
- **Continuity:** Every lecture specifies `builds_on` and `feeds_into` linking math, mental model, and the evolving `nanolm` codebase from `L(N-1)` → `L(N)` → `L(N+1)`.
- **No dangling local media:** `media[]` may only set `file` for local MP4/PNG/JPG/WEBP assets that actually exist under `media/lecture_NN/`.

---

## 2. Parent Catalog Entry & Validation

Published independently in the parent catalog repo (`catalog.json`, validated by `schemas/catalog.schema.json`, `≤ 2 MiB`, `1–100` courses):
- Required cross-field invariants (checked in addition to Draft 2020-12 schema):
  1. Unique `series_id` across all courses.
  2. `authored_lectures + roadmap_lectures === lecture_count`.
  3. `sum(p.lecture_count for p in phases_preview) === lecture_count`.
  4. `concept_graph_preview.nodes` has `1–500` unique IDs, `≤ 32` unique prerequisites per node, all prerequisites resolve locally, and the graph is acyclic (topological sort succeeds).
  5. `concept_graph_preview.edges` (`≤ 5,000`, `{"from": prereq, "to": dependent}`) matches the exact implied prerequisite edge set.
  6. `concept_graph_summary` matches exact node count, edge count, and `tier_counts["1".."5"]`.
  7. `git_url: null` is used for unpublished previews and for standalone series not yet hosted (in `catalog_repo/catalog.json`, `llm-research-engineer-2027` uses `status: "available"` with `git_url: null` until its exported repo is published); published courses use a credential-free `https://` Git clone URL. The `"bundled"` sentinel is rejected unless the plugin was built with the optional `--include-bundled-course` / `--include-course` offline-demo flag matching `series_id: "llm-research-engineer-2027"`.

---

## 3. *LLM Research Engineer 2027* Curriculum (24 Lectures · 48 Hours)

- **Series ID:** `llm-research-engineer-2027` · **Course ID:** `llm-research-engineer-2027-jax` · **Version:** `1.0.0`
- **Authored Totals:** `24 / 24` full lectures (`authored_lectures: 24`, `roadmap_lectures: 0`), `547` contiguous segments, `2,880` minutes (`48.0` core hours), **`64` prediction-before-explanation gates** (`2–3` per lecture across `L01`–`L24`), `96` JAX exercises (`4` per lecture) and `240` MCQs (`10` per lecture).
- **Time budget:** `48` core hours in class, plus `1,255` minutes (**20 h 55 min**) of designated homework: the sum of `homework_min` over the 96 exercises. Each exercise brief separates what is done in its in-class slot from what is homework, so the 120-minute timeline never depends on homework being finished in class.
- **What ships for the exercises:** All **`96` exercises across `L01`–`L24`** declare `starter_status: "bundled_runnable"`, backed by `24` runnable standalone JAX labs (`labs/lecture_01/`–`labs/lecture_24/`). Future or newly authored courses may still mix in `starter_status: "guided_spec"` exercises.
- **Concept Graph & Cited Propositions:** `71` concepts, `133` directed prerequisite edges across 5 tiers (`T1: 14`, `T2: 11`, `T3: 16`, `T4: 14`, `T5: 16`) and 10 domains (`math: 14`, `tfm: 9`, `sys: 8`, `jax: 7`, `train: 7`, `dist: 6`, `post: 6`, `frontier: 5`, `inf: 5`, `autodiff: 4`), plus **`77` authored propositions** (`0` cycles, **`119` premise edges**, **`121` citations** with `source_id` links and verbatim verified `section` references across all **`48` papers**; zero uncovered taught concepts). All 14 Tier-1 concepts have `taught_in: null` (assumed foundations reviewed on demand).
- **Single evolving codebase:** `nanolm` (pure JAX, extended lecture by lecture).

**How to read the phase tables (runnable labs and time budget).**

- **All 24 lectures (`L01`–`L24`) ship runnable JAX labs.** Every exercise is `starter_status: "bundled_runnable"`: each `labs/lecture_NN/` directory ships the 5 allowlisted portable files (`README.md`, `requirements.txt`, `exercises.py`, `solutions.py`, `lab_test.py`). Distributed-training and multi-device serving labs (`lecture_13`–`lecture_16`, `lecture_21`) set `XLA_FLAGS` for 8 virtual CPU devices automatically. (Future courses may still author `starter_status: "guided_spec"` exercises with `target_module` and no shipped lab files.)
- **Two milestones per lecture.** The **core milestone** is what the four in-class exercise slots are sized for: the functions each exercise brief lists under "In class". The **extended milestone** is the full deliverable in the table, reached with the designated homework that the same briefs list under "Homework". The lecture's 120-minute timeline only ever assumes the core milestone.
- **Budget.** In-class exercise time totals `1,201` minutes inside the `2,880` core minutes (**48 core hours**). Designated homework totals `1,255` minutes (**20 h 55 min**), which is additional to the 48 hours.

### Phase 1 (`P1`) — Foundations: JAX, Autodiff, Tokens & a Transformer from Scratch *(8 h)*
*Outcome:* `nanolm` — a tokenizer, a pure-JAX Transformer, a jitted training loop, and hand-checked gradients.

| ID | Tier | Title | Deliverable (extended milestone) | In-class exercise time | Designated homework |
|---|---|---|---|---:|---:|
| `L01` | T2 | JAX Execution Model, Jacobians/VJP/JVP Autodiff, BPE Tokenization & LLM FLOP/Memory Roofline | **Runnable lab** `labs/lecture_01/`: `BudgetTest`, `JacobianTest`, `BpeTest`, `RooflineTest` (4 exercises) | 55 min | 50 min |
| `L02` | T3 | A Transformer forward pass in pure JAX: embeddings, causal attention, the residual stream | `nanolm/model.py`: `init_params` & `forward` with `lax.scan`, causality & param-count tests | 50 min | 55 min |
| `L03` | T3 | The language-modeling objective and a jitted training loop | `nanolm/train.py`: single-batch overfit + falling validation perplexity curve | 49 min | 55 min |
| `L04` | T3 | Backprop through the Transformer by hand: custom VJPs and an exact FLOP and memory audit | `nanolm/vjp_rules.py`: hand pullbacks matching `jax.grad` to `1e-5` + activation-bytes table | 51 min | 60 min |

### Phase 2 (`P2`) — Training Science: Stability, Optimizers, Modern Architecture & Scaling Laws *(8 h)*
*Outcome:* A modern, well-instrumented model whose loss you can forecast before launching a run.

| ID | Tier | Title | Deliverable (extended milestone) | In-class exercise time | Designated homework |
|---|---|---|---|---:|---:|
| `L05` | T3 | Training stability: initialization, signal propagation, clipping and warmup | `nanolm/diagnostics.py`: reproduced divergence, diagnostic plots, and minimal fix | 54 min | 55 min |
| `L06` | T3 | Optimizers from SGD to AdamW, Shampoo and Muon | `nanolm/optim.py`: Optax-matching AdamW, Muon, and Shampoo-lite comparisons | 52 min | 60 min |
| `L07` | T3 | The modern block: RMSNorm, RoPE, SwiGLU and grouped-query attention | `nanolm/model.py` v2: parameter-matched ablation table | 51 min | 55 min |
| `L08` | T3 | Scaling laws: Chinchilla compute-optimal training and μP hyperparameter transfer | `experiments/scaling`: fitted `L(N, D)`, budget recommendation, LR-vs-width μP plot | 51 min | 60 min |

### Phase 3 (`P3`) — Performance Engineering on One Accelerator *(8 h)*
*Outcome:* A profiled training step with a measured MFU and a hand-written attention kernel.

| ID | Tier | Title | Deliverable (extended milestone) | In-class exercise time | Designated homework |
|---|---|---|---|---:|---:|
| `L09` | T4 | Hardware roofline: GPU tensor cores, TPU MXUs, HBM and where the time goes | `nanolm/profile.py`: measured per-op roofline plot and step MFU | 51 min | 45 min |
| `L10` | T4 | FlashAttention and the online softmax | `nanolm/flash.py`: exact blocked forward/backward (`1e-5`) + memory-vs-length plot | 51 min | 45 min |
| `L11` | T4 | Writing kernels with Pallas (Mosaic on TPU and GPU), with Triton as the reference point | `nanolm/kernels/flash_pallas.py`: Pallas attention kernel + benchmark vs. L10 | 51 min | 50 min |
| `L12` | T4 | Memory engineering: activation checkpointing and mixed precision | `nanolm/train.py` v2: predicted vs. measured memory/time for remat & BF16 | 50 min | 50 min |

### Phase 4 (`P4`) — Distributed Training in JAX *(8 h)*
*Outcome:* A sharding plan with predicted communication cost, validated in a production JAX stack.

| ID | Tier | Title | Deliverable (extended milestone) | In-class exercise time | Designated homework |
|---|---|---|---|---:|---:|
| `L13` | T4 | Meshes, sharding and data parallelism: from all-reduce to FSDP / ZeRO | `nanolm/dist/mesh.py`: DP & FSDP runs on a simulated multi-device mesh | 48 min | 25 min |
| `L14` | T4 | Tensor parallelism; automatic partitioning (GSPMD / Shardy) versus explicit `shard_map` | `nanolm/dist/tp.py`: two identical TP implementations + collective counts | 48 min | 25 min |
| `L15` | T4 | Pipeline, context and expert parallelism: composing a parallelism plan | `nanolm/dist/plan.py`: 5D parallelism planner for 3 model/cluster scenarios | 48 min | 35 min |
| `L16` | T4 | Production JAX training stacks: MaxText and Levanter | Reproducible run with checkpoint-restore verification and one-page MFU report | 48 min | 35 min |

### Phase 5 (`P5`) — Post-Training and Reasoning RL *(8 h)*
*Outcome:* A small model post-trained with SFT, DPO, and GRPO against a verifier you wrote.

| ID | Tier | Title | Deliverable (extended milestone) | In-class exercise time | Designated homework |
|---|---|---|---|---:|---:|
| `L17` | T5 | Supervised fine-tuning, chat templates and LoRA | `nanolm/post/sft.py`: LoRA fine-tune beating base on held-out instructions | 51 min | 60 min |
| `L18` | T5 | Reward modeling and Direct Preference Optimization | `nanolm/post/dpo.py`: DPO run with growing log-prob margin & win-rate gain | 49 min | 55 min |
| `L19` | T5 | Policy gradients for language models: REINFORCE, PPO and GRPO with verifiable rewards | `nanolm/post/grpo.py`: GRPO on a verifiable task with rising reward & bounded KL | 49 min | 60 min |
| `L20` | T5 | Verifiers, reward design and an end-to-end reasoning recipe with Tunix | `nanolm/post/verifiers.py`: reward-hacking audit, fixed verifier, `nanolm` vs. Tunix parity | 49 min | 60 min |

### Phase 6 (`P6`) — Inference at Scale and the Frontier *(8 h)*
*Outcome:* A measured serving stack and a reproduced frontier result with an honest write-up.

| ID | Tier | Title | Deliverable (extended milestone) | In-class exercise time | Designated homework |
|---|---|---|---|---:|---:|
| `L21` | T5 | High-throughput inference I: KV cache, paged memory, continuous batching and partitioning | `nanolm/serve/`: cached vs. uncached parity + throughput-vs-latency curve | 49 min | 60 min |
| `L22` | T5 | High-throughput inference II: speculative decoding and quantization | `nanolm/serve/speculative.py`: distribution-match test + INT8/INT4 table | 50 min | 60 min |
| `L23` | T5 | Frontier architectures: mixture of experts, multi-head latent attention, long context and multimodal inputs | `nanolm/frontier/`: FLOP-matched MoE & MLA vs. L07 baseline | 46 min | 65 min |
| `L24` | T5 | Capstone: reproduce a frontier paper at small scale | `capstone/`: reproducible repo + four-page report for one reproduced claim | 50 min | 75 min |

*Note on manifest status:* All 24 lectures (`L01`–`L24`) are wired into `course.json` with `status: "full"` and `file: "lectures/LXX.json"`, and the parent catalog records `authored_lectures: 24, roadmap_lectures: 0`. `lectures/roadmap_L02_L24.json` remains supported by the loader for future or preview course series (such as `robotics-trajectory-control` `0/16` and `accelerator-kernels-pallas` `0/12`). Every lecture (`L01`–`L24`) ships bundled narrated Manim animations (25 total MP4s), technical diagrams (26 total PNGs), verified YouTube lectures, full reading prose, paper segments, MCQs, and a runnable standalone JAX lab (`labs/lecture_01/`–`labs/lecture_24/`).

*Note on runnable labs:* All 24 labs (`labs/lecture_01/`–`labs/lecture_24/`) ship with the five allowlisted portable files (`README.md`, `requirements.txt`, `exercises.py`, `solutions.py`, `lab_test.py`) and all 96 exercises use `starter_status: "bundled_runnable"`. Future courses may still mix `bundled_runnable` and `guided_spec` exercises; the installer, packager, seed builder, and UI discover `lecture_[0-9][0-9]` folders automatically. The conformance test fails if an exercise claims a file that is not there, or if a guided spec names one.

---

## 4. Source Verification Rules

Every external URL and YouTube video ID in the curriculum must come verbatim from the course's **published source catalog**, `courses/llm-research-engineer-2027/source_catalog.json` (referenced from `course.json.source_catalog.file` and copied into every series export), and every referenced material is recorded in the root `COPYRIGHT.md` (and byte-identical `courses/llm-research-engineer-2027/COPYRIGHT.md`) for human reviewer sign-off. Authors must never invent, shorten, or guess a URL or video ID.

- **Shape:** `{ schema_version, course_id, generated_date, verification_policy, counts, sources: [{ url, title, kind, … }] }`. `url` is required on every entry; optional keys record how the entry was verified, the video's channel and title as returned by oEmbed, authors, year and the lectures that use it.
- **Current verified totals:** `source_catalog.json` records `264` cataloged entries (`book: 8`, `doc: 62`, `paper: 48`, `playlist: 3`, `repo: 12`, `video: 131`, `used_by_course: 191`). `COPYRIGHT.md` summarizes the materials actively referenced by the course (`6` books, `90` YouTube videos & playlists, `48` arXiv/peer-reviewed research papers, `47` official docs/course websites/open-source repos, plus original course assets) alongside a reviewer approval checklist.
- **Enforced, not advisory:** `conformance.test.mjs` fails if any `url` in a lecture's `media[]` or `resources[]`, or in a concept's `remedial_resources[]`, is missing from `sources[].url`. Coverage of `concept_graph.json`'s `propositions[].citations[].url` against `sources[].url` is enforced by the v2 citation audit and course-authoring/schema verification checks.
- **Videos must come from their original creators.** A video may be listed only if its oEmbed lookup succeeds and its channel is the creator's own; third-party re-uploads and translated re-uploads must not be used. Where an official single-lecture upload is not embeddable, the lecture uses an embeddable primary-creator video on the same topic, describes that video accurately, and links the official playlist as a `doc` resource.

The table below is the initial composition of the curator's working catalog from which `source_catalog.json` was drawn (expanded to `264` entries total, including `48` papers and `191` actively cited sources, in the current verified `source_catalog.json` above).

| Source Category | Curated Count | Verification Requirement |
|---|---|---|
| YouTube videos | `138` (`139` entries incl. cross-refs) | Passed video oEmbed verification with confirmed thumbnail and canonical 11-character `youtube_id` (`^[A-Za-z0-9_-]{11}$`). |
| arXiv papers | `27` | Verified directly against live search/retrieval. |
| O'Reilly books | `6` | Verified canonical ISBN/book URL. |
| JAX Scaling Book chapters | `13` | Verified canonical chapter URL. |
| Official JAX ecosystem docs | `19` | Verified canonical doc URL (JAX, Flax, Optax, Pallas, Tunix, etc.). |
| Course websites & web books | `13` | Verified canonical URL (e.g., Stanford CS336/CS224N, CMU 11-711, Raschka, Ultra-Scale Playbook, GPU MODE). |

**Honesty & watch-window rules:**
- Suggested YouTube clip windows (`start_s` / `end_s`) are editorial guidance, **not** frame-verified transcripts, and must carry `"window_verified": false` and `"chapters": []` unless individually verified.
- `paper` segments must clearly distinguish verbatim attributed excerpts from paraphrases; never fabricate quotes.
- At runtime, `Curriculum.isKnownUrl()` indexes every URL from base `media[]`, `resources[]`, `concept_graph.json` `remedial_resources[]`, and `concept_graph.json` `propositions[].citations[]`. Tutor-proposed links outside this set are allowed (if valid `https://`) but flagged `verified: false`.

---

## 5. Media Standards (Manim Animations & Diagrams)

All bundled media is served whole by the sidecar (no HTTP byte-range streaming) and converted to client Blob URLs, so files must remain compact and strictly under `MAX_MEDIA_BYTES = 32 MiB`. Filenames must match `^lecture_[0-9]{2}/[A-Za-z0-9_-]+\.(mp4|png|jpg|webp)$`.

### 5.1 Manim Narrated Animations (`.mp4`)

- **Resolution & frame rate:** `1280 × 720` (16:9), `30 fps`, H.264 MP4, paired with audio narration synced to exact per-act durations (`ActPacer` + `MANIM_DURATIONS_JSON`).
- **Visual palette & typography (`media_gen/common.py`):** deep slate background `#0B1120`, surfaces `#131C31` / `#1B2845`, border `#334155`, text `#F8FAFC` / `#94A3B8`, accents Gold `#F5C451`, Teal `#38BDF8`, Emerald `#34D399`, Coral `#FB7185`, Purple `#C084FC`, Amber `#FBBF24`; `DejaVu Sans` / `DejaVu Sans Mono`; authentic `MathTex` for equations inside animations.
- **Metadata in `LXX.json`:** `duration_s` and `alt` are required on every animation. `chapters[]` (`{ t_s, title, segment_id? }`) and `transcript_md` are required for newly authored narrated animations and are currently populated on `L01.M1`, `L01.M2`, and `L17.M1`–`L24.M1` (`10` of `25` animations; authoring `chapters[]`/`transcript_md` for `L02.M1`–`L16.M1` and populating `32` remaining chapter `segment_id` links are tracked as a post-v2 follow-up).
- **Example `L01` assets (25 narrated MP4 animations total across `L01`–`L24`):**
  - `lecture_01/l01_jax_vjp_jvp_jacobian.mp4` (`70 s`, `~2.58 MiB`, 4 chapters)
  - `lecture_01/l01_roofline_arithmetic_intensity.mp4` (`76 s`, `~2.40 MiB`, 4 chapters)

### 5.2 High-Resolution Technical Diagrams (`.png` / `.webp`)

- **Format & aspect:** `1376 × 768` (~16:9) PNG (or WEBP/JPG), crisp legible typography at split-pane width, zoomable via the lightbox dialog.
- **Metadata required in `LXX.json`:** `kind: "diagram"`, `file`, `title`, and thorough `alt` text (`~220–450` chars explaining structure for accessibility and fallback).
- **Example `L01` assets (26 diagrams total across `L01`–`L24`):**
  - `lecture_01/l01_jax_execution_pipeline.png` (`1376 × 768`, `~823 KiB`)
  - `lecture_01/l01_bpe_tokenization_flow.png` (`1376 × 768`, `~762 KiB`)
  - `lecture_01/l01_llm_memory_anatomy.png` (`1376 × 768`, `~738 KiB`)

---

## 6. Dual-Environment Portable JAX Lab Conventions

These conventions apply to **runnable** labs: a `labs/lecture_NN/` directory that backs `starter_status: "bundled_runnable"` exercises (all 24 lectures `labs/lecture_01/`–`labs/lecture_24/` in the flagship 2027 series). Guided-spec exercises have no lab directory and nothing here applies to them.

Each lab directory under `labs/lecture_NN/` must run both inside a hermetic build checkout and as a completely standalone directory copied to a learner's machine.

1. **Fixed export allowlist:** Only 5 files per `lecture_NN/` directory are ever copied into the portable tarball, installed by `install.sh`, or embedded in the bare course seed:
   `README.md`, `exercises.py`, `solutions.py`, `lab_test.py`, `requirements.txt`.
   Build wrappers and internal metadata remain strictly outside the exported bundle. Lab folders are discovered by name (`lecture_[0-9][0-9]`); `install.sh` records the learner's editable copy as `lab_root` in `install_info.json`.
2. **CPU-only, fast, deterministic:** All tests run on CPU using tiny local tensors or `jax.ShapeDtypeStruct` (no GPU/TPU required, no downloads).
3. **Standalone dependencies (`requirements.txt`):** Python `3.11` or `3.12`, minimal pins (`jax>=0.9.0`, `numpy>=1.26`, `pytest>=8`). `jax>=0.9.0` is the floor for the whole course, labs and guided specs alike, because the lectures rely on APIs and defaults of current JAX:
   - `jax.make_mesh(...)` creates axes of type `AxisType.Explicit` by default. Lectures that want automatic (GSPMD-style) partitioning therefore pass `axis_types=(AxisType.Auto, …)` explicitly and say so; no lecture describes `Auto` as the default.
   - `jax.shard_map` is used from the top-level namespace.
   - `jax.typeof` is used to inspect the sharding-aware type of a value.
4. **Dual-environment dynamic import (`lab_test.py`):**
   ```python
   import importlib, os
   _MODULE = 'exercises' if os.environ.get('LAB_STARTER') == '1' else 'solutions'
   lab = importlib.import_module(f'{__package__}.{_MODULE}' if __package__ else _MODULE)
   ```
   - Uses standard-library `unittest.TestCase` (compatible with both `pytest` and hermetic test runners).
   - Defaults to `solutions.py` (so CI verifies the reference implementation).
   - **Setting `LAB_STARTER=1` tests the learner's `exercises.py`**; unfinished stubs raise `NotImplementedError`. Every exercise card in the UI and `SKILL.md` reminds the learner that running without `LAB_STARTER=1` does not test their own code.
5. **No code execution by the sidecar:** Learning Studio never executes `exercises.py` or `pytest`. Learners mark exercises `not_started`, `in_progress`, or `self_reported_done` (`evidence: "self_report"`). `POST /api/exercise/update` rejects `status: "tests_passed"` with `400 observed_run_required`.
