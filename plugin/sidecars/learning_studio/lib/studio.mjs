/**
 * @fileoverview The Learning Studio service for one course series: one object
 * that owns the series' curriculum, its private learner storage and every
 * read/modify/write path.
 *
 * All handlers are synchronous, so within one Node process every mutation is
 * naturally serialised (Studio view, Companion view and inbox reconciliation
 * cannot interleave). Each mutation runs in a `Draft`, a cloned snapshot that
 * reducers edit freely; only a dirty draft is committed, bumping the monotonic
 * `learner_state.version` exactly once.
 */

import { createHash } from 'node:crypto';

import { CurriculumError, loadCurriculum } from './curriculum_loader.mjs';
import { CONFIDENCE_LEVELS, analyzeQuestion, composeTimeline, overlayMinutes } from './gap_engine.mjs';
import { dueCards } from './fsrs.mjs';
import {
  ApiError, SUPPLEMENTAL_SEGMENT_KINDS, TEST_COMMAND_RE, applyLocalAnalysis, applyProposal, applyQuizAnswer,
  emptyCourseOverlay, emptyOverlay, evidenceMastery, masteryOf, newState, opQuizKey, progressOf, rebaseOverlay,
  recordProbeEvidence, rejectProposal, safeLocalId, setOpStatus, setSupplementalStatus, validateProposal,
} from './inbox_reducer.mjs';
import { MAX_PROBE_QUESTIONS, applyProbeAnswer, buildProbePlan, nextProbeQuestion, summarizeProbe } from './probe.mjs';
import { buildPrompt } from './prompt.mjs';
import { sanitizePersonaFragment } from './prompt_overrides.mjs';
import {
  PROPOSITION_ID_RE, PROPOSITION_ORIGINS, PropositionLedger, applyPropositionEvidence, propositionsContentEqual,
} from './propositions.mjs';
import { validateAgentId } from './settings.mjs';
import { LESSON_ID_RE, MAX_PROPOSAL_BYTES, Storage, StorageError, layoutFor } from './storage.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LECTURE_ID_RE = /^L[0-9]{2}$/;
const OP_ID_RE = /^OP-[0-9a-f]{10}$/;
const ITEM_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const PIN_TABS = Object.freeze(['player', 'reading', 'papers', 'lab', 'quiz', 'bridges', 'gaps', 'roadmap']);
const TIME_KINDS = Object.freeze(['playhead', 'chapter', 'manual']);
// `tests_passed` needs an observed run; the UI can only self-report.
const SETTABLE_EXERCISE_STATUSES = Object.freeze(['not_started', 'in_progress', 'self_reported_done']);
const PENDING_TTL_MS = 14 * 24 * 3600 * 1000;
const MAX_QUESTIONS = 400;
const RECENT_QUESTIONS = 60;
const MAX_ATTEMPTS = 800;
const MAX_CHANGES = 30;

const sha = (s, n = 16) => createHash('sha256').update(s).digest('hex').slice(0, n);
const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Reads only own properties of the SDK's merged parameter object. */
function field(data, key) {
  return own(data, key) ? data[key] : undefined;
}

function strictKeys(data, allowed) {
  if (!isPlain(data)) throw new ApiError(400, 'invalid_request');
  for (const k of Object.keys(data)) {
    if (!allowed.includes(k)) throw new ApiError(400, 'unknown_field');
  }
}

function pendingTutor(q) {
  return q.status === 'pending_tutor' || q.status === 'invalid_proposal';
}

function isValidOrigin(origin) {
  return isPlain(origin) && typeof origin.stage === 'string';
}

/**
 * Deep playable-shape check for a supplemental lesson JSON read from disk or
 * pulled via Git, so malformed files are isolated as `unavailable` rather than
 * causing 500s or client-side throws.
 */
export function isValidSupplementalDoc(doc, expectedId = null) {
  if (!isPlain(doc)) return false;
  if (typeof doc.lecture_id !== 'string' || !LESSON_ID_RE.test(doc.lecture_id)) return false;
  if (expectedId !== null && doc.lecture_id !== expectedId) return false;
  if (doc.kind !== 'supplemental' || !LECTURE_ID_RE.test(doc.anchor_lecture_id)) return false;
  if (doc.position !== 'before' && doc.position !== 'after') return false;
  if (typeof doc.title !== 'string' || !doc.title.trim()) return false;
  if (!Number.isFinite(doc.duration_min) || doc.duration_min < 0 || !Number.isFinite(doc.expected_tier)) return false;
  if (doc.content_rev !== undefined && (!Number.isInteger(doc.content_rev) || doc.content_rev < 1)) return false;
  for (const key of ['reviews', 'assumes', 'teaches']) {
    if (!Array.isArray(doc[key]) || !doc[key].every((v) => typeof v === 'string')) return false;
  }
  for (const key of ['segments', 'quizzes', 'exercises', 'resources', 'media', 'objectives']) {
    if (!Array.isArray(doc[key]) || !doc[key].every(isPlain)) return false;
  }
  if (!doc.segments.length) return false;
  const strArr = (v) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
  if (!doc.objectives.every((o) => typeof o.objective_id === 'string' && typeof o.text === 'string')) return false;
  if (!doc.resources.every((r) => typeof r.resource_id === 'string' && typeof r.title === 'string' &&
      (r.url === undefined || typeof r.url === 'string'))) return false;
  if (!doc.exercises.every((e) => safeLocalId(e.exercise_id) && typeof e.title === 'string' &&
      typeof e.brief_md === 'string' && strArr(e.functions) &&
      (e.test_command === undefined || (typeof e.test_command === 'string' && TEST_COMMAND_RE.test(e.test_command))))) {
    return false;
  }
  if (!doc.quizzes.every((q) => safeLocalId(q.quiz_id) && typeof q.prompt === 'string' && (q.type === 'numeric'
    ? Number.isFinite(q.answer)
    : Array.isArray(q.choices) && q.choices.length >= 2 && q.choices.every((c) => typeof c === 'string') &&
      Number.isInteger(q.answer_index) && q.answer_index >= 0 && q.answer_index < q.choices.length))) {
    return false;
  }
  return doc.segments.every((s) => typeof s.segment_id === 'string' && typeof s.title === 'string' &&
    SUPPLEMENTAL_SEGMENT_KINDS.includes(s.kind) && Number.isFinite(s.start_min) && Number.isFinite(s.duration_min) &&
    isPlain(s.content) && strArr(s.objective_ids) && strArr(s.concept_ids) &&
    strArr(s.content.quiz_ids) && strArr(s.content.resource_ids) &&
    (s.content.body_md === undefined || typeof s.content.body_md === 'string') &&
    (s.content.excerpt_md === undefined || typeof s.content.excerpt_md === 'string') &&
    (s.content.exercise_id === undefined || typeof s.content.exercise_id === 'string'));
}

class Draft {
  #overlays = new Map();
  #dirtyOverlays = new Set();
  #courseOverlay = null;
  #dirtyCourseOverlay = false;
  #dirtyLessons = new Map();
  #load;
  #loadCourseOverlay;
  #loadLesson;

  constructor({ state, cur, nowIso, loadOverlay, loadCourseOverlay, loadLesson }) {
    this.state = state;
    this.cur = cur;
    this.now = nowIso;
    this.#load = loadOverlay;
    this.#loadCourseOverlay = loadCourseOverlay;
    this.#loadLesson = loadLesson;
    this.events = [];
    this.changes = [];
    this.removeInbox = [];
    this.proposedPropositions = [];
    this.detectedPropositions = [];
    this.dirty = false;
    // Whether this transaction is worth its own Git commit right away.
    this.significant = false;
  }

  /** Mutable working copy of a lecture overlay (empty if none exists yet). */
  peek(lectureId) {
    if (!this.#overlays.has(lectureId)) {
      const ov = this.#load(lectureId);
      if (rebaseOverlay(this.cur, ov)) this.#dirtyOverlays.add(lectureId);
      this.#overlays.set(lectureId, ov);
    }
    return this.#overlays.get(lectureId);
  }

  peekCourseOverlay() {
    if (!this.#courseOverlay) this.#courseOverlay = this.#loadCourseOverlay();
    return this.#courseOverlay;
  }

  markCourseOverlay() {
    this.#dirtyCourseOverlay = true;
    this.dirty = true;
  }

  putLesson(lessonId, lesson) {
    this.#dirtyLessons.set(lessonId, lesson);
    this.dirty = true;
  }

  loadLesson(lessonId) {
    return this.#dirtyLessons.has(lessonId) ? this.#dirtyLessons.get(lessonId) : this.#loadLesson(lessonId);
  }

  mark(lectureId) {
    this.#dirtyOverlays.add(lectureId);
    this.dirty = true;
  }

  touch() { this.dirty = true; }

  /** Queues a journal event with a deterministic, retry-stable ID. */
  emit(type, fields, key) {
    this.events.push({
      schema_version: 1, event_id: `E-${sha(`${type}|${key}`)}`, seq: this.state.counters.next_event_seq++,
      ts: this.now, type, ...fields,
    });
    this.dirty = true;
    this.significant = true;
  }

  change(entry) {
    this.changes.push(entry);
    this.dirty = true;
  }

  dirtyOverlays() {
    const out = {};
    for (const id of this.#dirtyOverlays) out[id] = this.#overlays.get(id);
    return out;
  }

  dirtyCourseOverlay() {
    return this.#dirtyCourseOverlay ? this.#courseOverlay : undefined;
  }

  dirtyLessons() {
    const out = {};
    for (const [id, lesson] of this.#dirtyLessons.entries()) out[id] = lesson;
    return out;
  }
}

export class LearningStudio {
  #cur = null;
  #curError = null;
  #storage = null;
  #storageError = null;
  #reloadPending = false;
  #state = null;
  #overlays = new Map();
  #courseOverlay = null;
  #now;
  #mode;
  #lab;
  #hostInfo;
  #seriesId;
  #dataRoot;
  #lock;
  #onMaterialized;
  #getPersonaFragment;
  #activity = null;
  #propositions = null;
  #ledgerNeedsReconcile = false;

  /**
   * @param {{dataRoot: ?string, seriesId?: string, curriculumDir: string, mediaDir?: string,
   *          now?: function(): number, mode?: string, lab?: ?Object, hostInfo?: ?Object,
   *          lock?: ?Object, onMaterialized?: function(Array<string>, Object): void,
   *          getPersonaFragment?: ?function(string): string, activity?: ?Object}} options
   *     `dataRoot` must be the absolute host-provided plugin data directory.
   *     `lock` lends an already held data-root writer lock (see workspace.mjs).
   */
  constructor({
    dataRoot, seriesId = 'default', curriculumDir, mediaDir, now = Date.now, mode = 'host', lab = null,
    hostInfo = null, lock = null, onMaterialized = null, getPersonaFragment = null, activity = null, bootError = null,
  }) {
    this.#now = now;
    this.#mode = mode;
    this.#lab = lab;
    this.#hostInfo = hostInfo;
    this.#seriesId = seriesId;
    this.#dataRoot = dataRoot;
    this.#lock = lock;
    this.#onMaterialized = onMaterialized;
    this.#getPersonaFragment = typeof getPersonaFragment === 'function' ? getPersonaFragment : null;
    this.#activity = activity || null;
    try {
      if (typeof curriculumDir !== 'string' || !curriculumDir) throw new CurriculumError('missing_file');
      this.#cur = loadCurriculum(curriculumDir, { mediaDir });
    } catch (e) {
      this.#curError = e instanceof CurriculumError ? e.code : 'curriculum_unavailable';
    }
    try {
      // A workspace that could not take the data-root lock reports why.
      if (bootError) throw new StorageError(bootError);
      this.#storage = new Storage(layoutFor(dataRoot, seriesId), { now, onMaterialized, lock }).init();
      this.#state = this.#storage.readState() || newState(this.#iso(), this.#cur);
      this.#normalizeState();
    } catch (e) {
      if (this.#storage) this.#storage.close();
      this.#storage = null;
      this.#storageError = e instanceof StorageError ? e.code : 'unavailable';
    }
    if (this.#cur && this.#storage) {
      this.#reconcileLedgerSafe();
      try { this.reconcileInbox(); } catch { /* retried on the next request */ }
    }
  }

  /** Non-sensitive health summary (codes only, never paths). */
  get diagnostics() {
    return {
      mode: this.#mode,
      curriculum: this.#curError || 'ok',
      storage: this.#storageError || 'ok',
      lectures: this.#cur ? this.#cur.lectureIds.length : 0,
      concepts: this.#cur ? this.#cur.graph.list.length : 0,
      version: this.#state ? this.#state.version : null,
    };
  }

  get curriculum() { return this.#cur; }
  get seriesId() { return this.#seriesId; }
  get inboxPathHint() { return this.#storage ? this.#storage.inboxDir : null; }

  close() {
    if (this.#storage) this.#storage.close();
    this.#storage = null;
    if (!this.#storageError) this.#storageError = 'closed';
  }

  // -- routes ---------------------------------------------------------------

  course() {
    this.#ready();
    this.reconcileInbox();
    return {
      series_id: this.#seriesId,
      course: this.#cur.course,
      concept_graph: this.#cur.graph.toPublic(),
      roadmap: this.#cur.roadmap().map((l) => {
        const lp = this.#state.lecture_progress[l.lecture_id] || null;
        const doneCount = Array.isArray(lp?.segments_done) ? lp.segments_done.length : 0;
        const visitedSet = new Set([
          ...(Array.isArray(lp?.segments_visited) ? lp.segments_visited : []),
          ...(Array.isArray(lp?.segments_done) ? lp.segments_done : []),
        ]);
        const actTime = this.#activity?.lectureTime(this.#seriesId, l.lecture_id) || { time_s: 0, segment_time_s: {} };
        const segTotal = l.status === 'full' ? (this.#cur.lecture(l.lecture_id)?.segments?.length || 0) : 0;
        const lecStatus = lp?.status || (visitedSet.size > 0 || actTime.time_s > 0 ? 'in_progress' : 'not_started');
        return {
          ...l,
          adjustments: this.#adjustments(l.lecture_id),
          progress: {
            status: lecStatus,
            segments_done: doneCount,
            segments_visited: visitedSet.size,
            segments_total: segTotal,
            time_spent_s: actTime.time_s || 0,
            last_visited_at: lp?.last_visited_at || actTime.last_visited_at || null,
          },
        };
      }),
      supplemental_lessons: this.#publicSupplementalLessons(),
      learner_state: this.#publicState(),
      fsrs_due_count: this.#fsrsDueCount(),
      probe_recommended: this.#probeRecommended(),
      propositions_summary: this.#ledger().summary(),
      host: { mode: this.#mode, plugin: 'learning-studio', sidecar: 'learning_studio', lab: this.#lab, ...(this.#hostInfo || {}) },
      version: this.#state.version,
    };
  }

  lecture(data) {
    this.#ready();
    this.reconcileInbox();
    const id = field(data, 'lecture_id');
    if (typeof id === 'string' && id.startsWith('SUP-')) {
      if (!LESSON_ID_RE.test(id)) throw new ApiError(400, 'invalid_lesson_id');
      const raw = this.#supplementalLessonRaw(id);
      const meta = this.#courseOverlayRaw().lessons.find((l) => l.lesson_id === id);
      if (!meta) throw new ApiError(404, 'unknown_lecture');
      const orphaned = !this.#cur.hasLecture(meta.anchor_lecture_id);
      if (!raw || !isValidOrigin(meta.origin)) throw new ApiError(404, 'lesson_unavailable');
      const pub = this.#publicSupplementalLesson(raw);
      const progress = this.#state.lecture_progress[id] || {};
      const quizResults = {};
      const visibility = {};
      for (const q of raw.quizzes || []) {
        const rec = field(progress.quizzes, q.quiz_id);
        if (rec && rec.attempts) quizResults[q.quiz_id] = this.#reveal(rec, q);
        visibility[q.quiz_id] = true;
      }
      const overlay = {
        schema_version: 1, lecture_id: id, base_version: 'supplemental', base_sha256: null,
        revision: 0, updated_at: meta.updated_at || '',
        time_budget: { base_min: raw.duration_min, added_min: 0, cap_min: 0, overflow_op_ids: [] },
        ops: [],
      };
      return {
        series_id: this.#seriesId,
        is_supplemental: true,
        anchor_lecture_id: meta.anchor_lecture_id,
        position: meta.position === 'after' ? 'after' : 'before',
        reason_md: typeof meta.reason_md === 'string' ? meta.reason_md : '',
        supplemental_status: orphaned && meta.status === 'active' ? 'orphaned' : meta.status,
        orphaned,
        base: pub,
        overlay,
        timeline: composeTimeline(pub, overlay),
        media_available: {},
        quiz_results: quizResults,
        quiz_visibility: visibility,
        exercise_status: progress.exercises || {},
        segments_done: progress.segments_done || [],
        segments_visited: raw.segments.map((s) => s.segment_id).filter((sid) =>
          (progress.segments_visited || []).includes(sid) || (progress.segments_done || []).includes(sid)),
        time_spent_s: this.#activity?.lectureTime(this.#seriesId, id)?.time_s || 0,
        segment_time_s: this.#activity?.lectureTime(this.#seriesId, id)?.segment_time_s || {},
        added_min: 0,
        cap_min: 0,
        version: this.#state.version,
      };
    }
    const base = typeof id === 'string' ? this.#cur.lecture(id) : null;
    if (!base) throw new ApiError(404, 'unknown_lecture');
    const overlay = this.#overlayView(id);
    const progress = this.#state.lecture_progress[id] || {};
    const quizResults = {};
    const visibility = {};
    for (const q of base.quizzes) {
      const rec = field(progress.quizzes, q.quiz_id);
      if (rec && rec.attempts) quizResults[q.quiz_id] = this.#reveal(rec, this.#cur.quizKey(id, q.quiz_id));
      visibility[q.quiz_id] = this.#showWhen(q.show_when, progress);
    }
    const mediaAvailable = {};
    for (const m of base.media) mediaAvailable[m.media_id] = m.file ? this.#cur.mediaAvailable(m.file) : false;
    return {
      series_id: this.#seriesId,
      base,
      overlay: this.#publicOverlay(overlay, progress),
      timeline: composeTimeline(base, overlay),
      media_available: mediaAvailable,
      quiz_results: quizResults,
      quiz_visibility: visibility,
      exercise_status: progress.exercises || {},
      segments_done: progress.segments_done || [],
      segments_visited: base.segments.map((s) => s.segment_id).filter((sid) =>
        (progress.segments_visited || []).includes(sid) || (progress.segments_done || []).includes(sid)),
      time_spent_s: this.#activity?.lectureTime(this.#seriesId, id)?.time_s || 0,
      segment_time_s: this.#activity?.lectureTime(this.#seriesId, id)?.segment_time_s || {},
      added_min: overlayMinutes(overlay),
      cap_min: this.#cur.policy.overlay_cap_min,
      version: this.#state.version,
    };
  }

  ask(data) {
    this.#ready();
    this.reconcileInbox();
    strictKeys(data, ['request_id', 'lecture_id', 'question_text', 'pin', 'series_id', 'agent', 'start_new_chat']);
    this.#checkSeries(data);
    const requestId = field(data, 'request_id');
    if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) throw new ApiError(400, 'invalid_request_id');
    const lectureId = field(data, 'lecture_id');
    const { lecture, isSupplemental, meta: supMeta } = this.#resolveLecture(lectureId);
    const rawText = field(data, 'question_text');
    if (typeof rawText !== 'string') throw new ApiError(400, 'invalid_question');
    // eslint-disable-next-line no-control-regex
    const text = rawText.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
    if (text.length < 1 || text.length > 4000) throw new ApiError(400, 'invalid_question');
    const pin = this.#validatePin(lecture, field(data, 'pin'), isSupplemental);
    const rawAgent = field(data, 'agent');
    const agent = rawAgent === undefined || rawAgent === null ? '' : validateAgentId(rawAgent);
    const rawStartNew = field(data, 'start_new_chat');
    if (rawStartNew !== undefined && typeof rawStartNew !== 'boolean') throw new ApiError(400, 'invalid_start_new_chat');
    const startNewChat = rawStartNew === true;
    const requestKey = requestId.toLowerCase();
    const hash = agent ? sha(JSON.stringify([lectureId, text, pin, agent])) : sha(JSON.stringify([lectureId, text, pin]));

    const retired = this.#state.request_tombstones?.[requestKey];
    if (retired) {
      if (retired.request_hash !== hash) throw new ApiError(409, 'request_id_conflict');
      throw new ApiError(409, 'request_expired', { question_id: retired.question_id });
    }
    const prior = this.#state.requests[requestKey];
    if (prior) {
      const q = this.#state.questions[prior];
      // Same request ID + same data reuses the record; different data conflicts.
      if (!q || q.request_hash !== hash) throw new ApiError(409, 'request_id_conflict');
      if (q.status === 'expired') throw new ApiError(409, 'request_expired', { question_id: q.question_id });
      return this.#askResponse(q, startNewChat);
    }

    const question = this.#transact((draft) => {
      const segment = pin.segment_id ? lecture.segments.find((s) => s.segment_id === pin.segment_id) || null : null;
      const objectiveId = (segment && segment.objective_ids && segment.objective_ids[0]) || (lecture.objectives[0] && lecture.objectives[0].objective_id) || null;
      const objective = lecture.objectives.find((o) => o.objective_id === objectiveId) || null;
      const baseLectureId = isSupplemental ? supMeta.anchor_lecture_id : lectureId;
      const q = {
        // Globally unique across series: the inbox is shared.
        question_id: `Q-${this.#now().toString(36).padStart(8, '0').slice(-12)}-${sha(`${this.#seriesId}|${requestKey}`, 8)}`,
        kind: 'question', series_id: this.#seriesId,
        request_id: requestKey, request_hash: hash, lecture_id: lectureId,
        // Freeze the scoring context too: a tutor may update the lesson in
        // place before this question is reconciled.
        ...(isSupplemental ? {
          anchor_lecture_id: baseLectureId,
          supplemental: { expected_tier: lecture.expected_tier, reviews: lecture.reviews },
        } : {}),
        context: { lecture_id: lectureId, segment_id: pin.segment_id, media_id: pin.media_id ?? null, media_time_s: pin.media_time_s ?? null },
        pin, question_text: text, agent,
        objective: objective ? { objective_id: objective.objective_id, text: objective.text } : null,
        asked_at: draft.now, status: 'pending_tutor', local: null, tutor: null, evidence: null, gap_id: null,
        op_refs: [], proposal_sig: null, proposal_errors: null,
      };
      draft.state.questions[q.question_id] = q;
      draft.state.requests[requestKey] = q.question_id;
      draft.state.counters.next_question_seq += 1;
      if (draft.state.current.lecture_id === null) draft.state.current = { ...q.context };
      const progress = progressOf(draft.state, lectureId);
      if (progress.status === 'not_started') progress.status = 'in_progress';
      const analysis = analyzeQuestion(this.#cur, {
        lecture_id: baseLectureId, segment_id: isSupplemental ? null : pin.segment_id, question_text: text,
        supplemental: q.supplemental, masteryOf: (cid) => evidenceMastery(draft.state, cid),
      });
      draft.emit('question_asked', {
        lecture_id: lectureId, question_id: q.question_id, segment_id: pin.segment_id,
        media_id: q.context.media_id, media_time_s: q.context.media_time_s, question_text: text,
        objective_id: objectiveId, probe: analysis.probe, t_lec: analysis.t_lec,
        primary_concept_id: analysis.record.concept_id, relation: analysis.record.relation,
        contrast_delta: analysis.record.contrast_delta, severity: analysis.record.severity,
      }, `ask|${q.question_id}`);
      applyLocalAnalysis(draft, q, analysis);
      return q;
    }, 'question asked');
    return this.#askResponse(question, startNewChat);
  }

  quizSubmit(data) {
    this.#ready();
    this.reconcileInbox();
    strictKeys(data, [
      'attempt_id', 'lecture_id', 'quiz_id', 'op_id', 'answer_index', 'answer', 'series_id', 'content_rev',
      'confidence', 'reasoning_md', 'proposition_id',
    ]);
    this.#checkSeries(data);
    const attemptId = field(data, 'attempt_id');
    if (typeof attemptId !== 'string' || !UUID_RE.test(attemptId)) throw new ApiError(400, 'invalid_attempt_id');
    const lectureId = field(data, 'lecture_id');
    const { lecture, isSupplemental } = this.#resolveLecture(lectureId);
    const rev = field(data, 'content_rev');
    if (isSupplemental && rev !== undefined && rev !== lecture.content_rev) throw new ApiError(409, 'stale_question');
    const quizId = field(data, 'quiz_id');
    if (typeof quizId !== 'string' || !ITEM_ID_RE.test(quizId)) throw new ApiError(400, 'invalid_quiz_id');
    const opId = field(data, 'op_id') ?? null;
    if (opId !== null && (typeof opId !== 'string' || !OP_ID_RE.test(opId))) throw new ApiError(400, 'invalid_op_id');
    const confidence = field(data, 'confidence') ?? null;
    if (confidence !== null && (typeof confidence !== 'string' || !CONFIDENCE_LEVELS.includes(confidence))) {
      throw new ApiError(400, 'invalid_confidence');
    }
    const rawReasoning = field(data, 'reasoning_md');
    let reasoning = null;
    if (rawReasoning !== undefined && rawReasoning !== null) {
      // eslint-disable-next-line no-control-regex
      if (typeof rawReasoning !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(rawReasoning)) {
        throw new ApiError(400, 'invalid_reasoning');
      }
      reasoning = rawReasoning.trim();
      if (reasoning.length > 600) throw new ApiError(400, 'invalid_reasoning');
    }
    const propositionId = field(data, 'proposition_id') ?? null;
    if (propositionId !== null && (typeof propositionId !== 'string' || !PROPOSITION_ID_RE.test(propositionId))) {
      throw new ApiError(400, 'invalid_proposition_id');
    }
    const key = attemptId.toLowerCase();
    const prior = this.#state.attempts[key];
    if (prior) {
      if (isSupplemental && (prior.content_rev ?? 1) !== lecture.content_rev) throw new ApiError(409, 'stale_question');
      if (prior.lecture_id !== lectureId || prior.quiz_id !== quizId) throw new ApiError(409, 'attempt_id_conflict');
      return { ...prior.result, version: this.#state.version, replayed: true };
    }
    const existingProp = propositionId ? this.#ledger().get(propositionId) : null;
    if (propositionId !== null && !existingProp) {
      throw new ApiError(404, 'unknown_proposition');
    }
    let quizPropUpdate = null;
    const result = this.#transact((draft) => {
      const r = applyQuizAnswer(draft, {
        lecture_id: lectureId, quiz_id: quizId, op_id: opId, attempt_id: key,
        answer_index: field(data, 'answer_index'), answer: field(data, 'answer'),
        confidence, reasoning_md: reasoning, proposition_id: propositionId,
        expected_concept_id: existingProp ? existingProp.concept_id : null,
      });
      if (propositionId && r.counted && existingProp) {
        const pm = (draft.state.proposition_mastery ??= {});
        const prev = own(pm, propositionId) ? pm[propositionId] : existingProp;
        const upd = applyPropositionEvidence(prev, { correct: r.correct, confidence, policy: this.#cur.policy });
        if (upd.changed) {
          pm[propositionId] = {
            proposition_id: propositionId,
            concept_id: existingProp.concept_id,
            status: upd.status,
            mastery: upd.mastery,
            evidence_count: upd.evidence_count,
            updated_at: draft.now,
          };
          quizPropUpdate = { propositionId, correct: r.correct, confidence, at: draft.now };
        }
      }
      draft.state.attempts[key] = {
        lecture_id: lectureId, quiz_id: quizId, at: draft.now, result: r,
        ...(isSupplemental ? { content_rev: lecture.content_rev } : {}),
      };
      return r;
    }, 'quiz answered');
    if (quizPropUpdate) {
      try {
        this.#ledger().recordEvidence(quizPropUpdate.propositionId, {
          correct: quizPropUpdate.correct,
          confidence: quizPropUpdate.confidence,
          policy: this.#cur.policy,
          at: quizPropUpdate.at,
        });
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'unknown_proposition') {
          this.#ledgerNeedsReconcile = true;
          throw e;
        }
      }
    }
    return { ...result, version: this.#state.version };
  }

  /**
   * Returns un-cued due FSRS review items (hiding `concept_title` until
   * answered, and stripping all answer keys and explanations).
   */
  fsrsDue(data = {}) {
    this.#ready();
    this.reconcileInbox();
    const d = data || {};
    strictKeys(d, ['limit', 'series_id', 'now_ms', 'concept_id']);
    this.#checkSeries(d);
    const rawLimit = field(d, 'limit');
    let limit = 20;
    if (rawLimit !== undefined && rawLimit !== null) {
      if (!Number.isInteger(rawLimit) || rawLimit < 0 || rawLimit > 100) throw new ApiError(400, 'invalid_limit');
      limit = rawLimit;
    }
    const rawNow = field(d, 'now_ms');
    let nowMs = this.#now();
    if (rawNow !== undefined && rawNow !== null) {
      if (typeof rawNow !== 'number' || !Number.isFinite(rawNow) || Math.abs(rawNow) > 8.64e15) {
        throw new ApiError(400, 'invalid_time');
      }
      nowMs = rawNow;
    }
    const conceptFilter = field(d, 'concept_id') ?? null;
    if (conceptFilter !== null && (typeof conceptFilter !== 'string' || !this.#cur.graph.has(conceptFilter))) {
      throw new ApiError(404, 'unknown_concept');
    }
    const allDue = dueCards(this.#state.fsrs_cards || {}, nowMs);
    const filtered = conceptFilter ? allDue.filter((c) => c.concept_id === conceptFilter) : allDue;
    const resolved = [];
    for (const card of filtered) {
      const q = this.#resolvePublicQuizForCard(card);
      if (!q) continue;
      const item = {
        card_id: card.card_id,
        concept_id: card.concept_id,
        quiz_id: card.quiz_id,
        lecture_id: card.lecture_id || null,
        type: q.type || 'mcq',
        prompt: q.prompt,
        ...(q.type === 'numeric' ? {} : { choices: [...q.choices] }),
        due_at: card.due_at,
        last_reviewed_at: card.last_reviewed_at,
        stability: card.stability,
        difficulty: card.difficulty,
        reps: card.reps,
        lapses: card.lapses,
        state: card.state,
      };
      if (card.proposition_id) item.proposition_id = card.proposition_id;
      resolved.push(item);
    }
    return {
      series_id: this.#seriesId,
      as_of: new Date(nowMs).toISOString(),
      total_due: resolved.length,
      items: resolved.slice(0, limit),
      version: this.#state.version,
    };
  }

  /** Starts (or resumes) an upfront adaptive diagnostic probe (before L01 or a phase). */
  probeStart(data = {}) {
    this.#ready();
    this.reconcileInbox();
    const d = data || {};
    strictKeys(d, ['phase_id', 'max_questions', 'series_id', 'restart']);
    this.#checkSeries(d);
    const phaseId = field(d, 'phase_id') ?? null;
    if (phaseId !== null && typeof phaseId !== 'string') throw new ApiError(400, 'invalid_phase_id');
    const rawRestart = field(d, 'restart');
    if (rawRestart !== undefined && typeof rawRestart !== 'boolean') throw new ApiError(400, 'invalid_restart');
    const restart = rawRestart === true;
    const rawMax = field(d, 'max_questions');
    let maxQuestions = 8;
    if (rawMax !== undefined && rawMax !== null) {
      if (!Number.isInteger(rawMax) || rawMax < 1 || rawMax > MAX_PROBE_QUESTIONS) {
        throw new ApiError(400, 'invalid_max_questions');
      }
      maxQuestions = rawMax;
    }

    const rawPersona = this.#getPersonaFragment ? this.#getPersonaFragment('prober') : '';
    const personaFragment = sanitizePersonaFragment(rawPersona);

    const existing = this.#state.active_probe;
    if (existing && existing.status === 'active' && !restart) {
      const resumedQuestion = nextProbeQuestion(this.#cur, this.#state, existing);
      if (resumedQuestion) {
        const stored = existing.current_question;
        const needsBind = !stored || typeof stored !== 'object' ||
          stored.concept_id !== resumedQuestion.concept_id ||
          stored.quiz_id !== resumedQuestion.quiz_id;
        if (needsBind) {
          this.#transact((draft) => {
            if (draft.state.active_probe && draft.state.active_probe.session_id === existing.session_id) {
              draft.state.active_probe.current_question = {
                concept_id: resumedQuestion.concept_id,
                quiz_id: resumedQuestion.quiz_id,
              };
              draft.touch();
            }
          }, 'diagnostic probe resumed');
        }
        return {
          series_id: this.#seriesId,
          session_id: existing.session_id,
          phase_id: existing.phase_id,
          status: existing.status,
          max_questions: existing.max_questions,
          total_candidates: (existing.candidates || []).length,
          resumed: true,
          question: resumedQuestion,
          ...(personaFragment ? { persona_fragment: personaFragment } : {}),
          version: this.#state.version,
        };
      }
    }

    const nowIso = this.#iso();
    const historyLen = Array.isArray(this.#state.probe_history) ? this.#state.probe_history.length : 0;
    const sessionId = `PRB-${this.#now().toString(36).padStart(8, '0').slice(-12)}-${sha(`${this.#seriesId}|${this.#state.version}|${historyLen}|${phaseId || 'all'}`, 8)}`;
    const session = buildProbePlan(this.#cur, this.#state, {
      phase_id: phaseId, max_questions: maxQuestions, session_id: sessionId, started_at: nowIso,
    });
    const question = nextProbeQuestion(this.#cur, this.#state, session);
    session.current_question = question ? { concept_id: question.concept_id, quiz_id: question.quiz_id } : null;
    let summary = null;
    this.#transact((draft) => {
      if (draft.state.active_probe && draft.state.active_probe.status === 'active') {
        const prior = { ...draft.state.active_probe, status: 'abandoned', completed_at: draft.now };
        const abandoned = summarizeProbe(this.#cur, draft.state, prior);
        draft.state.probe_history = [...(draft.state.probe_history || []), abandoned].slice(-20);
      }
      if (question) {
        draft.state.active_probe = session;
      } else {
        session.status = 'completed';
        session.completed_at = draft.now;
        summary = summarizeProbe(this.#cur, draft.state, session);
        draft.state.active_probe = null;
        draft.state.probe_history = [...(draft.state.probe_history || []), summary].slice(-20);
      }
      draft.touch();
    }, 'diagnostic probe started');
    return {
      series_id: this.#seriesId,
      session_id: session.session_id,
      phase_id: session.phase_id,
      status: session.status,
      max_questions: session.max_questions,
      total_candidates: session.candidates.length,
      question,
      ...(summary ? { summary } : {}),
      ...(personaFragment ? { persona_fragment: personaFragment } : {}),
      version: this.#state.version,
    };
  }

  /**
   * Grades one diagnostic probe answer, persists evidence into learner_state,
   * gap_journal.jsonl, and fsrs_cards, and advances the adaptive frontier.
   */
  probeAnswer(data = {}) {
    this.#ready();
    this.reconcileInbox();
    const d = data || {};
    strictKeys(d, ['session_id', 'concept_id', 'quiz_id', 'answer_index', 'answer', 'confidence', 'reasoning_md', 'series_id']);
    this.#checkSeries(d);
    const sessionId = field(d, 'session_id');
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new ApiError(400, 'missing_session_id');
    }
    const isCompletedInHistory = (this.#state.probe_history || []).some(
      (h) => h && h.session_id === sessionId && h.status === 'completed',
    );
    const active = this.#state.active_probe;
    if (isCompletedInHistory || (active && active.session_id === sessionId && active.status === 'completed')) {
      throw new ApiError(409, 'probe_already_completed');
    }
    if (!active || active.status === 'completed') throw new ApiError(404, 'no_active_probe');
    if (sessionId !== active.session_id) {
      throw new ApiError(409, 'probe_session_mismatch');
    }
    const conceptId = field(d, 'concept_id');
    const quizId = field(d, 'quiz_id');
    const answerIndex = field(d, 'answer_index');
    const answer = field(d, 'answer');
    const confidence = field(d, 'confidence') ?? null;
    const reasoningMd = field(d, 'reasoning_md') ?? null;

    const out = this.#transact((draft) => {
      if (!draft.state.active_probe.current_question) {
        const expected = nextProbeQuestion(this.#cur, draft.state, draft.state.active_probe);
        if (expected) {
          draft.state.active_probe.current_question = {
            concept_id: expected.concept_id,
            quiz_id: expected.quiz_id,
          };
        }
      }
      const step = applyProbeAnswer(this.#cur, draft.state, draft.state.active_probe, {
        concept_id: conceptId, quiz_id: quizId, answer_index: answerIndex, answer,
        confidence, reasoning_md: reasoningMd, at: draft.now,
      });
      const homeIdx = this.#cur.firstTaughtIndex(conceptId);
      const phase = step.session.phase_id
        ? (this.#cur.course.phases || []).find((p) => p.phase_id === step.session.phase_id)
        : null;
      const lectureId = homeIdx >= 0
        ? this.#cur.lectureIds[homeIdx]
        : (phase?.lecture_ids?.[0] || this.#cur.lectureIds[0]);
      const rqHit = this.#cur.graph.remedialQuestion(quizId);
      const isNumeric = rqHit?.question?.type === 'numeric';
      const ev = recordProbeEvidence(draft, {
        session_id: step.session.session_id,
        lecture_id: lectureId,
        concept_id: conceptId,
        quiz_id: quizId,
        correct: step.result.correct,
        confidence,
        reasoning_md: typeof reasoningMd === 'string' ? reasoningMd.trim() : null,
        answer_index: isNumeric ? null : answerIndex,
        answer: isNumeric ? answer : null,
        is_numeric: isNumeric,
      });
      let summary = null;
      if (step.done) {
        summary = summarizeProbe(this.#cur, draft.state, step.session);
        draft.state.active_probe = null;
        draft.state.probe_history = [...(draft.state.probe_history || []), summary].slice(-20);
        draft.change({
          source: 'learner',
          kind: 'probe_completed',
          notify: true,
          summary: `Diagnostic probe completed: ${summary.correct_count}/${summary.questions_answered} correct` +
            (summary.missing_concepts.length ? `, ${summary.missing_concepts.length} gap${summary.missing_concepts.length === 1 ? '' : 's'} pinpointed` : ''),
        });
      } else {
        draft.state.active_probe = step.session;
      }
      return {
        session_id: step.session.session_id,
        result: { ...step.result, mastery_after: ev.mastery_after, fsrs_card: ev.fsrs_card },
        next_question: step.next_question,
        done: step.done,
        ...(summary ? { summary } : {}),
      };
    }, 'diagnostic probe answered');
    return { series_id: this.#seriesId, ...out, version: this.#state.version };
  }

  /** Lists merged authored + learner propositions with optional filters. */
  listPropositions(data = {}) {
    this.#ready();
    this.reconcileInbox();
    const d = data || {};
    strictKeys(d, ['concept_id', 'status', 'paper_id', 'query', 'origin', 'kind', 'series_id']);
    this.#checkSeries(d);
    const ledger = this.#ledger();
    return {
      series_id: this.#seriesId,
      propositions: ledger.list({
        concept_id: field(d, 'concept_id'),
        status: field(d, 'status'),
        paper_id: field(d, 'paper_id'),
        query: field(d, 'query'),
        origin: field(d, 'origin'),
        kind: field(d, 'kind'),
      }),
      summary: ledger.summary(),
      version: this.#state.version,
    };
  }

  /** Preflight-validates one proposition upsert against the mounted course without writing to disk. */
  prepareUpsertProposition(data = {}) {
    this.#ready();
    const d = data || {};
    if (!isPlain(d)) throw new ApiError(400, 'invalid_request');
    this.#checkSeries(d);
    let raw;
    let origin = null;
    if (own(d, 'proposition')) {
      strictKeys(d, ['proposition', 'origin', 'series_id']);
      raw = field(d, 'proposition');
      const o = field(d, 'origin');
      if (o !== undefined && o !== null) {
        if (typeof o !== 'string' || !PROPOSITION_ORIGINS.includes(o)) {
          throw new ApiError(400, 'invalid_proposition', { errors: [{ code: 'bad_origin', path: '$.origin' }] });
        }
        origin = o;
      }
    } else {
      const copy = {};
      for (const k of Object.keys(d)) {
        if (k !== 'series_id') copy[k] = d[k];
      }
      raw = copy;
    }
    const ledger = this.#ledger();
    return ledger.prepareUpsert(raw, origin, {
      at: this.#iso(),
      knownConcepts: this.#cur.graph,
    });
  }

  /** Validates, upserts, and persists a proposition (committing via onMaterialized). */
  upsertProposition(data = {}) {
    this.#ready();
    this.reconcileInbox();
    const d = data || {};
    if (!isPlain(d)) throw new ApiError(400, 'invalid_request');
    this.#checkSeries(d);
    let raw;
    let origin = null;
    if (own(d, 'proposition')) {
      strictKeys(d, ['proposition', 'origin', 'series_id']);
      raw = field(d, 'proposition');
      const o = field(d, 'origin');
      if (o !== undefined && o !== null) {
        if (typeof o !== 'string' || !PROPOSITION_ORIGINS.includes(o)) {
          throw new ApiError(400, 'invalid_proposition', { errors: [{ code: 'bad_origin', path: '$.origin' }] });
        }
        origin = o;
      }
    } else {
      const copy = {};
      for (const k of Object.keys(d)) {
        if (k !== 'series_id') copy[k] = d[k];
      }
      raw = copy;
    }
    const ledger = this.#ledger();
    // Validate and prepare first (no ledger write yet), then WAL both the
    // pending proposition and mastery snapshot before materializing to disk.
    const { proposition } = ledger.prepareUpsert(raw, origin, {
      at: this.#iso(),
      knownConcepts: this.#cur.graph,
    });
    this.#transact((draft) => {
      const pm = (draft.state.proposition_mastery ??= {});
      pm[proposition.proposition_id] = {
        proposition_id: proposition.proposition_id,
        concept_id: proposition.concept_id,
        status: proposition.status,
        mastery: proposition.mastery,
        evidence_count: proposition.evidence_count,
        updated_at: proposition.updated_at || draft.now,
      };
      const pending = (draft.state.pending_propositions ??= {});
      pending[proposition.proposition_id] = structuredClone(proposition);
      draft.proposedPropositions.push(structuredClone(proposition));
      draft.touch();
      draft.significant = true;
    }, 'proposition updated');
    return {
      series_id: this.#seriesId,
      proposition: ledger.get(proposition.proposition_id) || proposition,
      summary: ledger.summary(),
      version: this.#state.version,
    };
  }

  exerciseUpdate(data) {
    this.#ready();
    strictKeys(data, ['lecture_id', 'exercise_id', 'status', 'series_id']);
    this.#checkSeries(data);
    const lectureId = field(data, 'lecture_id');
    const { lecture, isSupplemental } = this.#resolveLecture(lectureId);
    const exerciseId = field(data, 'exercise_id');
    if ((isSupplemental && !safeLocalId(exerciseId)) || !lecture.exercises.some((e) => e.exercise_id === exerciseId)) throw new ApiError(404, 'unknown_exercise');
    const status = field(data, 'status');
    if (status === 'tests_passed') throw new ApiError(400, 'observed_run_required');
    if (!SETTABLE_EXERCISE_STATUSES.includes(status)) throw new ApiError(400, 'invalid_status');
    const current = field(this.#state.lecture_progress[lectureId]?.exercises, exerciseId)?.status || 'not_started';
    if (current !== status) {
      this.#transact((draft) => {
        const progress = progressOf(draft.state, lectureId);
        if (progress.status === 'not_started') progress.status = 'in_progress';
        // Declared progress only: the sidecar never runs or inspects code.
        progress.exercises[exerciseId] = { status, evidence: 'self_report', updated_at: draft.now };
        draft.emit('exercise_updated', { lecture_id: lectureId, exercise_id: exerciseId, status, evidence: 'self_report' },
          `exercise|${lectureId}|${exerciseId}|${status}|${draft.state.version}`);
      }, 'exercise progress');
    }
    return { exercise_id: exerciseId, status, version: this.#state.version };
  }

  progressUpdate(data) {
    this.#ready();
    strictKeys(data, ['lecture_id', 'segment_id', 'media_id', 'media_time_s', 'done', 'series_id']);
    this.#checkSeries(data);
    const lectureId = field(data, 'lecture_id');
    const { lecture, isSupplemental, meta: supMeta } = this.#resolveLecture(lectureId);
    const segmentId = field(data, 'segment_id') ?? null;
    if (segmentId !== null && !lecture.segments.some((s) => s.segment_id === segmentId)) throw new ApiError(400, 'unknown_segment');
    const cur = this.#state.current;
    const moved = cur.lecture_id !== lectureId || cur.segment_id !== segmentId;
    const mediaId = own(data, 'media_id') ? data.media_id : moved ? null : cur.media_id;
    if (mediaId !== null && !lecture.media.some((m) => m.media_id === mediaId)) throw new ApiError(400, 'unknown_media');
    const t = own(data, 'media_time_s') ? data.media_time_s : moved ? null : cur.media_time_s;
    if (t !== null && (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 86400)) throw new ApiError(400, 'invalid_time');
    const done = field(data, 'done');
    if (done !== undefined && typeof done !== 'boolean') throw new ApiError(400, 'invalid_done');
    const doneNow = (this.#state.lecture_progress[lectureId]?.segments_done || []).includes(segmentId);
    const visitedNow = segmentId !== null && (this.#state.lecture_progress[lectureId]?.segments_visited || []).includes(segmentId);
    const needsVisit = segmentId !== null && !visitedNow;
    const toggled = segmentId !== null && done !== undefined && done !== doneNow;
    if (moved || toggled || needsVisit || cur.media_id !== mediaId || cur.media_time_s !== t) {
      // A position checkpoint: persisted, but not worth a Git commit of its own.
      this.#transact((draft) => {
        draft.state.current = { lecture_id: lectureId, segment_id: segmentId, media_id: mediaId, media_time_s: t };
        const progress = progressOf(draft.state, lectureId);
        if (progress.status === 'not_started') progress.status = 'in_progress';
        if (segmentId !== null) {
          const vSet = new Set([...(progress.segments_visited || []), ...(progress.segments_done || [])]);
          vSet.add(segmentId);
          progress.segments_visited = lecture.segments.map((s) => s.segment_id).filter((id) => vSet.has(id));
          progress.first_visited_at ??= draft.now;
          progress.last_visited_at = draft.now;
        }
        if (toggled) {
          const set = new Set(progress.segments_done);
          if (done) set.add(segmentId); else set.delete(segmentId);
          progress.segments_done = lecture.segments.map((s) => s.segment_id).filter((id) => set.has(id));
          progress.status = progress.segments_done.length === lecture.segments.length && lecture.segments.length ? 'completed' : 'in_progress';
          if (isSupplemental && progress.status === 'completed' && supMeta && supMeta.status === 'active') {
            setSupplementalStatus(draft, { lesson_id: lectureId, action: 'complete' });
          } else if (isSupplemental && !done && supMeta.status === 'completed') {
            setSupplementalStatus(draft, { lesson_id: lectureId, action: 'restore' });
          }
        }
        draft.touch();
      }, 'progress checkpoint');
    }
    const finalProg = this.#state.lecture_progress[lectureId];
    return {
      current: this.#state.current,
      segments_done: finalProg?.segments_done || [],
      segments_visited: finalProg?.segments_visited || [],
      status: finalProg?.status || 'not_started',
      version: this.#state.version,
    };
  }

  gaps(data = {}) {
    this.#ready();
    this.reconcileInbox();
    const d = data || {};
    strictKeys(d, ['lecture_id', 'limit', 'series_id']);
    this.#checkSeries(d);
    const lectureId = field(d, 'lecture_id');
    let isSupFilter = false;
    if (lectureId !== undefined && lectureId !== null) {
      if (typeof lectureId !== 'string') throw new ApiError(404, 'unknown_lecture');
      if (lectureId.startsWith('SUP-')) {
        if (!LESSON_ID_RE.test(lectureId)) throw new ApiError(400, 'invalid_lesson_id');
        if (!this.#courseOverlayRaw().lessons.some((l) => l.lesson_id === lectureId)) throw new ApiError(404, 'unknown_lecture');
        isSupFilter = true;
      } else if (!this.#cur.hasLecture(lectureId)) {
        throw new ApiError(404, 'unknown_lecture');
      }
    }
    const limit = Math.min(500, Math.max(1, Number.isInteger(field(data, 'limit')) ? data.limit : 200));
    let journal = this.#storage.readJournal({ limit: 2000 });
    if (lectureId) journal = journal.filter((e) => !e.lecture_id || e.lecture_id === lectureId || e.target_lecture_id === lectureId || e.lesson_id === lectureId);
    const overlays = {};
    const ids = isSupFilter ? [] : lectureId ? [lectureId] : this.#overlayIds();
    for (const id of ids) {
      const ov = this.#overlayView(id);
      if (ov.ops.length) overlays[id] = this.#publicOverlay(ov, this.#state.lecture_progress[id] || {});
    }
    const ledger = this.#ledger();
    return {
      series_id: this.#seriesId,
      journal: journal.slice(-limit),
      audit: this.#auditRows(lectureId),
      learner_state: this.#publicState(),
      overlays,
      supplemental_lessons: this.#publicSupplementalLessons(),
      fsrs_due_count: this.#fsrsDueCount(),
      probe_recommended: this.#probeRecommended(),
      propositions_summary: ledger.summary(),
      propositions: ledger.list(),
      version: this.#state.version,
    };
  }

  overlayMutate(data) {
    this.#ready();
    this.reconcileInbox();
    this.#checkSeries(data);
    const action = field(data, 'action');
    if (action === 'import') {
      strictKeys(data, ['action', 'proposal', 'series_id']);
      const raw = field(data, 'proposal');
      if (!isPlain(raw)) throw new ApiError(400, 'invalid_proposal', { errors: [{ code: 'not_object', path: '$' }] });
      if (Buffer.byteLength(JSON.stringify(raw)) > MAX_PROPOSAL_BYTES) throw new ApiError(400, 'proposal_too_large');
      const qid = own(raw, 'question_id') ? raw.question_id : null;
      const q = typeof qid === 'string' && own(this.#state.questions, qid) ? this.#state.questions[qid] : null;
      if (!q || q.kind !== 'question') throw new ApiError(404, 'unknown_question');
      if (q.status === 'expired') throw new ApiError(409, 'question_expired');
      // A question is reconciled once; retrying the same ID has no effect.
      if (q.status === 'reconciled') return { applied: false, reason: 'already_reconciled', version: this.#state.version };
      const existingProps = this.#ledger().toMap();
      const v = validateProposal(raw, { question: q, cur: this.#cur, propositions: existingProps });
      if (!v.ok) throw new ApiError(400, 'invalid_proposal', { errors: v.errors });
      this.#transact((draft) => {
        applyProposal(draft, draft.state.questions[qid], v.proposal, 'import', { propositions: existingProps });
        draft.removeInbox.push(qid);
      }, 'tutor proposal imported');
      return { applied: true, version: this.#state.version };
    }
    if (action === 'dismiss' || action === 'restore' || action === 'complete') {
      if (field(data, 'lesson_id') !== undefined) {
        strictKeys(data, ['action', 'lesson_id', 'expected_version', 'series_id']);
        const lessonId = field(data, 'lesson_id');
        if (typeof lessonId !== 'string' || !LESSON_ID_RE.test(lessonId)) throw new ApiError(400, 'invalid_lesson_id');
        const expected = field(data, 'expected_version');
        if (!Number.isInteger(expected)) throw new ApiError(400, 'invalid_expected_version');
        if (expected !== this.#state.version) throw new ApiError(409, 'stale_version', { version: this.#state.version });
        const meta = this.#courseOverlayRaw().lessons.find((l) => l.lesson_id === lessonId);
        if (action !== 'dismiss' && meta && (!isValidOrigin(meta.origin) || !this.#supplementalLessonRaw(lessonId))) {
          throw new ApiError(404, 'lesson_unavailable');
        }
        const applied = this.#transact((draft) => setSupplementalStatus(draft, { lesson_id: lessonId, action }), `supplemental lesson ${action}`);
        return { applied: Boolean(applied), version: this.#state.version };
      }
      strictKeys(data, ['action', 'lecture_id', 'op_id', 'expected_version', 'series_id']);
      const lectureId = field(data, 'lecture_id');
      if (typeof lectureId !== 'string' || !LECTURE_ID_RE.test(lectureId) || !this.#cur.hasLecture(lectureId)) {
        throw new ApiError(404, 'unknown_lecture');
      }
      const opId = field(data, 'op_id');
      if (typeof opId !== 'string' || !OP_ID_RE.test(opId)) throw new ApiError(400, 'invalid_op_id');
      const expected = field(data, 'expected_version');
      if (!Number.isInteger(expected)) throw new ApiError(400, 'invalid_expected_version');
      if (expected !== this.#state.version) throw new ApiError(409, 'stale_version', { version: this.#state.version });
      const applied = this.#transact((draft) => setOpStatus(draft, { lecture_id: lectureId, op_id: opId, action }), `overlay ${action}`);
      return { applied: Boolean(applied), version: this.#state.version };
    }
    throw new ApiError(400, 'invalid_action');
  }

  stateVersion(data) {
    this.#ready();
    this.reconcileInbox();
    const since = field(data, 'since');
    const out = { version: this.#state.version, series_id: this.#seriesId };
    if (Number.isInteger(since)) out.changes = this.#state.changes.filter((c) => c.version > since);
    return out;
  }

  /** Absolute inbox destination for a known question (trusted, server-derived). */
  proposalPath(questionId) {
    this.#ready();
    if (typeof questionId !== 'string' || !own(this.#state.questions, questionId)) throw new ApiError(404, 'unknown_question');
    return this.#storage.inboxPath(questionId);
  }

  /** @return {?{buffer: Buffer, mime: string}} allowlisted media of this series. */
  media(data) {
    if (!this.#cur) return null;
    const file = field(data, 'file');
    return typeof file === 'string' ? this.#cur.readMedia(file) : null;
  }

  // -- inbox reconciliation ---------------------------------------------------

  /**
   * Drains tutor proposals for known pending questions of this series. Called
   * at startup and before every read of the version, so it does not depend on
   * file watching. Each proposal is validated and committed in its own
   * transaction; proposals for other series' questions are left untouched.
   * @return {number} proposals applied.
   */
  reconcileInbox() {
    if (!this.#cur || !this.#storage) return 0;
    this.#recover();
    const cutoff = this.#now() - PENDING_TTL_MS;
    const questions = Object.values(this.#state.questions);
    if (questions.length > MAX_QUESTIONS || questions.some((q) => pendingTutor(q) && Date.parse(q.asked_at) < cutoff)) {
      this.#transact((draft) => draft.touch(), 'expire pending questions');
    }
    const present = this.#storage.inboxIds();
    // Clean up stale inbox files for already-expired/reconciled questions of
    // this series (without bumping version) and stale Q-*.json files older than
    // PENDING_TTL_MS left behind by trimmed or other-series questions.
    for (const id of present) {
      const q = own(this.#state.questions, id) ? this.#state.questions[id] : null;
      if (q && (q.status === 'expired' || q.status === 'reconciled')) {
        if (this.#storage.removeInboxFile(id)) present.delete(id);
      }
    }
    const keepIds = new Set(Object.values(this.#state.questions).filter(pendingTutor).map((q) => q.question_id));
    this.#storage.sweepExpiredInboxFiles(cutoff, keepIds);
    // All retained questions are reachable, not just the newest 60.
    const pending = Object.values(this.#state.questions).filter(pendingTutor);
    if (!pending.length) return 0;
    let applied = 0;
    for (const q of pending) {
      if (!present.has(q.question_id)) continue;
      const r = this.#storage.readInbox(q.question_id);
      if (r.status === 'absent' || r.status === 'incomplete') continue;
      if (r.sig === q.proposal_sig) continue; // this exact file was already judged
      let errors = null;
      let proposal = null;
      let existingProps = null;
      if (r.status === 'invalid') errors = [{ code: r.error, path: '$' }];
      else {
        existingProps = this.#ledger().toMap();
        const v = validateProposal(r.value, { question: q, cur: this.#cur, propositions: existingProps });
        if (v.ok) proposal = v.proposal;
        else errors = v.errors;
      }
      try {
        this.#transact((draft) => {
          const dq = draft.state.questions[q.question_id];
          if (proposal) {
            applyProposal(draft, dq, proposal, 'tutor', { propositions: existingProps });
            draft.removeInbox.push(q.question_id);
          } else {
            // Recoverable: the file stays so it can be rewritten; nothing
            // already committed is touched.
            rejectProposal(draft, dq, errors, r.sig);
          }
        }, proposal ? 'tutor proposal reconciled' : 'tutor proposal rejected');
        if (proposal) applied += 1;
      } catch (e) {
        if (e instanceof StorageError) throw e;
        this.#transact((draft) => rejectProposal(draft, draft.state.questions[q.question_id], [{ code: 'internal', path: '$' }], r.sig),
          'tutor proposal rejected');
      }
    }
    return applied;
  }

  // -- internals --------------------------------------------------------------

  #iso() { return new Date(this.#now()).toISOString(); }

  #ready() {
    if (this.#curError) throw new ApiError(503, 'curriculum_unavailable', { detail: this.#curError });
    if (this.#storageError) throw new ApiError(503, 'storage_unavailable', { detail: this.#storageError });
    this.#recover();
    if (this.#ledgerNeedsReconcile) this.#reconcileLedgerSafe();
  }

  #recover() {
    if (this.#storage.recoverPending()) this.#reloadPending = true;
    if (!this.#reloadPending) return;
    // Publication may have failed after writing any subset of files. The WAL
    // is authoritative, so never apply a new draft to the pre-failure cache.
    const snapshot = this.#storage.readState();
    if (!snapshot) throw new StorageError('storage_unavailable');
    this.#state = snapshot;
    this.#normalizeState();
    this.#overlays.clear();
    this.#courseOverlay = null;
    this.#propositions = null;
    this.#ledgerNeedsReconcile = true;
    this.#reloadPending = false;
    this.#reconcileLedgerSafe();
  }

  /** Rejects a write aimed at a series other than the one that is open. */
  #checkSeries(data) {
    const s = field(data, 'series_id');
    if (s !== undefined && s !== null && s !== this.#seriesId) throw new ApiError(409, 'series_changed', { series_id: this.#seriesId });
  }

  #normalizeState() {
    const base = newState(this.#iso(), this.#cur);
    const s = this.#state;
    if (!Number.isInteger(s.version) || s.version < 0) throw new StorageError('state_corrupt');
    for (const [k, v] of Object.entries(base)) {
      if (k === 'version') continue;
      if (v === null) {
        if (s[k] === undefined) s[k] = null;
        continue;
      }
      if (s[k] === undefined || s[k] === null || typeof s[k] !== typeof v || Array.isArray(s[k]) !== Array.isArray(v)) s[k] = v;
    }
    for (const [k, v] of Object.entries(base.counters)) {
      if (!Number.isInteger(s.counters[k])) s.counters[k] = v;
    }
  }

  #transact(fn, label = 'update') {
    this.#recover();
    const draft = new Draft({
      state: structuredClone(this.#state),
      cur: this.#cur,
      nowIso: this.#iso(),
      loadOverlay: (id) => structuredClone(this.#overlayRaw(id)),
      loadCourseOverlay: () => structuredClone(this.#courseOverlayRaw()),
      loadLesson: (id) => this.#supplementalLessonRaw(id),
    });
    const cutoff = Date.parse(draft.now) - PENDING_TTL_MS;
    for (const q of Object.values(draft.state.questions)) {
      if (pendingTutor(q) && Date.parse(q.asked_at) < cutoff) {
        q.status = 'expired';
        draft.removeInbox.push(q.question_id);
      }
    }
    const result = fn(draft);
    if (!draft.dirty) return result;
    const state = draft.state;
    state.version = this.#state.version + 1;
    state.updated_at = draft.now;
    for (const c of draft.changes) state.changes.push({ version: state.version, at: draft.now, ...c });
    if (state.changes.length > MAX_CHANGES) state.changes.splice(0, state.changes.length - MAX_CHANGES);
    this.#trim(state, draft.removeInbox);
    const overlays = draft.dirtyOverlays();
    const courseOverlay = draft.dirtyCourseOverlay();
    const lessons = draft.dirtyLessons();
    this.#storage.commit({
      state, overlays, courseOverlay, lessons, events: draft.events, removeInbox: draft.removeInbox,
      // Generic, non-personal commit subject for the learner repository.
      meta: { label, significant: draft.significant, version: state.version },
    });
    this.#state = state;
    for (const [id, ov] of Object.entries(overlays)) this.#overlays.set(id, ov);
    if (courseOverlay !== undefined) this.#courseOverlay = courseOverlay;
    if (draft.proposedPropositions.length || draft.detectedPropositions.length) {
      const ledger = this.#ledger();
      let syncedAll = true;
      for (const pp of draft.proposedPropositions) {
        try {
          ledger.applyPrepared({ ...pp, updated_at: pp.updated_at || draft.now }, { label: 'proposition updated' });
        } catch {
          syncedAll = false;
        }
      }
      for (const dp of draft.detectedPropositions) {
        if (!ledger.get(dp.proposition_id)) {
          syncedAll = false;
          continue;
        }
        try {
          ledger.recordEvidence(dp.proposition_id, {
            status: dp.status ?? null,
            probe: dp.probe ?? null,
            policy: this.#cur.policy,
            at: draft.now,
          });
        } catch {
          syncedAll = false;
        }
      }
      if (syncedAll) this.#clearSyncedPendingPropositions(ledger);
      else this.#ledgerNeedsReconcile = true;
    }
    return result;
  }

  #ensureLedger() {
    if (!this.#propositions) {
      this.#propositions = new PropositionLedger({
        dataRoot: this.#dataRoot,
        seriesId: this.#seriesId,
        authored: this.#cur?.graph?.propositions || [],
        knownConcepts: this.#cur?.graph || null,
        lock: this.#lock,
        now: this.#now,
        onMaterialized: this.#onMaterialized,
      });
    }
    return this.#propositions;
  }

  #hasLedgerState(state = this.#state) {
    if (!state) return false;
    const pm = state.proposition_mastery;
    const pp = state.pending_propositions;
    return Boolean((isPlain(pm) && Object.keys(pm).length > 0) || (isPlain(pp) && Object.keys(pp).length > 0));
  }

  #clearSyncedPendingPropositions(ledger) {
    const pending = this.#state?.pending_propositions;
    if (!isPlain(pending)) return;
    for (const [id, pp] of Object.entries(pending)) {
      if (!own(pending, id)) continue;
      const curProp = ledger.get(id);
      if (!curProp) continue;
      const pTs = typeof pp?.updated_at === 'string' ? Date.parse(pp.updated_at) : NaN;
      const cTs = typeof curProp.updated_at === 'string' ? Date.parse(curProp.updated_at) : NaN;
      const newerOnDisk = Number.isFinite(cTs) && Number.isFinite(pTs) && cTs > pTs;
      const sameTsAndAligned = ((!Number.isFinite(pTs) && !Number.isFinite(cTs)) || (Number.isFinite(cTs) && Number.isFinite(pTs) && cTs === pTs)) &&
        propositionsContentEqual(curProp, pp);
      if (newerOnDisk || sameTsAndAligned) delete pending[id];
    }
    if (Object.keys(pending).length === 0) delete this.#state.pending_propositions;
  }

  #reconcileLedgerSafe() {
    if (!this.#cur || !this.#storage || !this.#dataRoot) return;
    if (!this.#hasLedgerState()) {
      this.#ledgerNeedsReconcile = false;
      return;
    }
    try {
      const ledger = this.#ensureLedger();
      ledger.reconcile(this.#state.proposition_mastery, this.#state.pending_propositions);
      this.#clearSyncedPendingPropositions(ledger);
      this.#ledgerNeedsReconcile = false;
    } catch {
      this.#ledgerNeedsReconcile = true;
    }
  }

  #ledger() {
    if (this.#ledgerNeedsReconcile) this.#reconcileLedgerSafe();
    return this.#ensureLedger();
  }

  #fsrsDueCount() {
    let count = 0;
    for (const card of dueCards(this.#state?.fsrs_cards || {}, this.#now())) {
      if (this.#resolvePublicQuizForCard(card)) count += 1;
    }
    return count;
  }

  #probeRecommended() {
    const history = this.#state?.probe_history;
    return Boolean(this.#state && this.#state.version === 0 && (!Array.isArray(history) || history.length === 0));
  }

  #resolvePublicQuizForCard(card) {
    const qid = card.quiz_id;
    const lid = card.lecture_id;
    if (!qid) return null;
    if (lid && lid.startsWith('SUP-')) {
      const meta = this.#courseOverlayRaw().lessons.find((l) => l.lesson_id === lid);
      if (!meta || meta.status === 'dismissed' || !isValidOrigin(meta.origin)) return null;
      const lesson = this.#supplementalLessonRaw(lid);
      const sq = lesson?.quizzes?.find((x) => x.quiz_id === qid);
      if (sq) return { type: sq.type || 'mcq', prompt: sq.prompt, ...(sq.type === 'numeric' ? {} : { choices: sq.choices }) };
      return null;
    }
    const rq = this.#cur.graph.remedialQuestion(qid);
    if (rq) {
      const q = rq.question;
      return { type: q.type || 'mcq', prompt: q.prompt, ...(q.type === 'numeric' ? {} : { choices: q.choices }) };
    }
    if (lid && this.#cur.hasLecture(lid)) {
      const base = this.#cur.quizKey(lid, qid);
      if (base) return { type: base.type || 'mcq', prompt: base.prompt, ...(base.type === 'numeric' ? {} : { choices: base.choices }) };
      const ov = this.#overlayView(lid);
      const op = ov.ops.find((o) =>
        o.type === 'insert_pop_question' &&
        (o.status === 'active' || o.status === 'completed') &&
        (o.op_id === qid || o.payload?.quiz_id === qid));
      if (op) {
        const p = op.payload;
        return { type: p.type || 'mcq', prompt: p.prompt, ...(p.type === 'numeric' ? {} : { choices: p.choices }) };
      }
    }
    return null;
  }

  #trim(state, removeInbox = []) {
    const questions = Object.values(state.questions);
    if (questions.length > MAX_QUESTIONS) {
      // Keep the newest asks retryable even when they have just reconciled.
      // Evict expired and older terminal bodies before older live questions.
      const activity = (q) => q.tutor?.reconciled_at || q.asked_at;
      questions.sort((a, b) => activity(a).localeCompare(activity(b)));
      const recent = new Set(questions.slice(-RECENT_QUESTIONS));
      const priority = (q) => q.status === 'expired' ? 0 : recent.has(q) ? 3 : pendingTutor(q) ? 2 : 1;
      questions.sort((a, b) => priority(a) - priority(b));
      const retired = state.request_tombstones ??= {};
      for (const q of questions.slice(0, questions.length - MAX_QUESTIONS)) {
        delete state.questions[q.question_id];
        removeInbox.push(q.question_id);
        if (q.request_id) {
          delete state.requests[q.request_id];
          retired[q.request_id] = { question_id: q.question_id, request_hash: q.request_hash };
        }
      }
      for (const key of Object.keys(retired).slice(0, -MAX_QUESTIONS)) delete retired[key];
    }
    const attempts = Object.keys(state.attempts);
    for (const id of attempts.slice(0, Math.max(0, attempts.length - MAX_ATTEMPTS))) delete state.attempts[id];
  }

  #overlayRaw(lectureId) {
    if (!this.#overlays.has(lectureId)) {
      const stored = this.#storage.readOverlay(lectureId);
      const ok = stored && Array.isArray(stored.ops) && stored.lecture_id === lectureId && Number.isInteger(stored.revision);
      this.#overlays.set(lectureId, ok ? stored : emptyOverlay(this.#cur, lectureId));
    }
    return this.#overlays.get(lectureId);
  }

  #courseOverlayRaw() {
    if (!this.#courseOverlay) {
      const stored = this.#storage.readCourseOverlay();
      const ok = stored && Array.isArray(stored.lessons) && Number.isInteger(stored.revision);
      if (ok) {
        stored.lessons = stored.lessons.filter((l) => isPlain(l) && typeof l.lesson_id === 'string' && LESSON_ID_RE.test(l.lesson_id));
        this.#courseOverlay = stored;
      } else {
        this.#courseOverlay = emptyCourseOverlay(this.#seriesId);
      }
    }
    return this.#courseOverlay;
  }

  #supplementalLessonRaw(lessonId) {
    if (typeof lessonId !== 'string' || !LESSON_ID_RE.test(lessonId)) return null;
    // A lesson is independently recoverable (including by restoring its
    // file). Do not cache a success or failure past a file change.
    let doc;
    try {
      doc = this.#storage.readSupplementalLesson(lessonId);
    } catch (e) {
      if (e instanceof StorageError && e.code === 'lesson_corrupt') return null;
      throw e;
    }
    if (!isValidSupplementalDoc(doc, lessonId)) return null;
    doc.content_rev ??= 1;
    return doc;
  }

  unavailableLessons() {
    this.#ready();
    return this.#courseOverlayRaw().lessons
      .filter((l) => !isValidOrigin(l.origin) || !this.#supplementalLessonRaw(l.lesson_id))
      .map((l) => l.lesson_id);
  }

  #resolveLecture(lectureId) {
    if (typeof lectureId !== 'string') throw new ApiError(404, 'unknown_lecture');
    if (lectureId.startsWith('SUP-')) {
      if (!LESSON_ID_RE.test(lectureId)) throw new ApiError(400, 'invalid_lesson_id');
      const lesson = this.#supplementalLessonRaw(lectureId);
      const meta = this.#courseOverlayRaw().lessons.find((l) => l.lesson_id === lectureId) || null;
      if (!meta) throw new ApiError(404, 'unknown_lecture');
      if (!lesson || !isValidOrigin(meta.origin)) throw new ApiError(404, 'lesson_unavailable');
      if (meta.status === 'dismissed') throw new ApiError(409, 'lesson_dismissed');
      return { lecture: lesson, isSupplemental: true, meta };
    }
    const base = this.#cur.lecture(lectureId);
    if (!base) throw new ApiError(404, 'unknown_lecture');
    return { lecture: base, isSupplemental: false, meta: null };
  }

  #publicSupplementalLessons() {
    const posRank = (p) => (p === 'before' ? 0 : 1);
    const idxOf = (id) => { const i = this.#cur.indexOf(id); return i >= 0 ? i : 999; };
    return [...this.#courseOverlayRaw().lessons]
      .sort((a, b) => (idxOf(a.anchor_lecture_id) - idxOf(b.anchor_lecture_id)) ||
        (posRank(a.position) - posRank(b.position)) ||
        String(a.created_at || '').localeCompare(String(b.created_at || '')) ||
        String(a.lesson_id || '').localeCompare(String(b.lesson_id || '')))
      .map(({ slot: _slot, ...rec }) => {
        const out = structuredClone(rec);
        out.title = typeof out.title === 'string' && out.title.trim() ? out.title : 'Supplemental lesson';
        out.position = out.position === 'after' ? 'after' : 'before';
        out.est_min = Number.isFinite(out.est_min) ? out.est_min : 0;
        out.reason_md = typeof out.reason_md === 'string' ? out.reason_md : '';
        out.concept_ids = Array.isArray(out.concept_ids) ? out.concept_ids.filter((c) => typeof c === 'string') : [];
        const bad = !isValidOrigin(rec.origin) || !this.#supplementalLessonRaw(rec.lesson_id);
        const missingAnchor = typeof rec.anchor_lecture_id !== 'string' || !this.#cur.hasLecture(rec.anchor_lecture_id);
        if (missingAnchor) out.orphaned = true;
        if (bad) {
          out.unavailable = true;
          if (out.status !== 'dismissed') out.status = 'unavailable';
        } else if (missingAnchor && out.status === 'active') {
          out.status = 'orphaned';
        }
        return out;
      });
  }

  #publicSupplementalLesson(raw) {
    const { quizzes = [], ...rest } = raw;
    const pub = structuredClone(rest);
    pub.quizzes = quizzes.map((q) => {
      const { answer_index, correct_index, answer, tolerance, explanation, answer_key, ...clean } = q;
      return structuredClone(clean);
    });
    return pub;
  }

  /** Overlay as it should be displayed against the current base. */
  #overlayView(lectureId) {
    const raw = this.#overlayRaw(lectureId);
    if (raw.base_sha256 === this.#cur.baseMeta(lectureId).base_sha256) return raw;
    const view = structuredClone(raw);
    rebaseOverlay(this.#cur, view);
    return view;
  }

  #overlayIds() {
    const ids = new Set([...this.#storage.listOverlayIds(), ...this.#overlays.keys()]);
    return [...ids].filter((id) => this.#cur.hasLecture(id)).sort();
  }

  #reveal(rec, key) {
    const out = {
      attempts: rec.attempts, correct: Boolean(rec.correct), last_correct: Boolean(rec.last_correct),
      last_answer: rec.last_answer ?? rec.last_answer_index ?? null, first_try: rec.first_try ?? null,
    };
    if (key) {
      out.explanation = key.explanation || '';
      if (key.type === 'numeric') out.correct_answer = key.answer;
      else out.correct_index = key.answer_index;
    }
    return out;
  }

  /** Strips answer keys from an op; reveals them only after an attempt. */
  #publicOp(op, progress) {
    const quizzes = (progress && progress.quizzes) || {};
    if (op.type === 'insert_pop_question') {
      const { answer_index, answer, tolerance, explanation, ...payload } = op.payload;
      const out = { ...op, payload };
      const rec = field(quizzes, opQuizKey(op));
      if (rec && rec.attempts) out.result = this.#reveal(rec, { type: payload.type || 'mcq', answer_index, answer, explanation });
      return out;
    }
    if ((op.type === 'add_warmup_review' || op.type === 'add_prereq_gate') && Array.isArray(op.payload.quiz_ids)) {
      // Embedded checks reference authored remedial questions by id.
      const questions = [];
      for (const id of op.payload.quiz_ids) {
        const hit = this.#cur.graph.remedialQuestion(id);
        if (!hit) continue;
        const q = hit.question;
        const item = { quiz_id: id, type: q.type, prompt: q.prompt };
        if (q.type !== 'numeric') item.choices = q.choices;
        const rec = field(quizzes, opQuizKey(op, id));
        if (rec && rec.attempts) item.result = this.#reveal(rec, q);
        questions.push(item);
      }
      return { ...op, questions };
    }
    return op;
  }

  #publicOverlay(overlay, progress) {
    return { ...overlay, ops: overlay.ops.map((op) => this.#publicOp(op, progress)) };
  }

  #publicState() {
    const s = this.#state;
    const overflow = [];
    for (const id of this.#overlayIds()) {
      for (const op of this.#overlayView(id).ops) {
        if (op.status === 'overflow') overflow.push({ lecture_id: id, ...this.#publicOp(op, null) });
      }
    }
    return {
      schema_version: 1,
      learner_id: s.learner_id, course_id: s.course_id, course_version: s.course_version,
      version: s.version, updated_at: s.updated_at,
      current: s.current, pace: s.pace,
      lecture_progress: s.lecture_progress,
      concept_mastery: s.concept_mastery,
      review_queue: s.review_queue,
      fsrs_cards: s.fsrs_cards || {},
      active_probe: s.active_probe ? structuredClone(s.active_probe) : null,
      probe_history: s.probe_history || [],
      proposition_mastery: s.proposition_mastery || {},
      gaps: Object.values(s.gaps),
      bridge_session: overflow,
      mastery_prior: this.#cur.policy.mastery_prior,
    };
  }

  #adjustments(lectureId) {
    const ov = this.#overlayView(lectureId);
    const counts = { active: 0, completed: 0, dismissed: 0, orphaned: 0, overflow: 0 };
    const types = {};
    const concepts = new Set();
    for (const op of ov.ops) {
      counts[op.status] = (counts[op.status] || 0) + 1;
      if (op.status === 'active' || op.status === 'completed') {
        types[op.type] = (types[op.type] || 0) + 1;
        if (op.payload.concept_id) concepts.add(op.payload.concept_id);
      }
    }
    return {
      revision: ov.revision, ...counts, types, concept_ids: [...concepts],
      added_min: overlayMinutes(ov), cap_min: this.#cur.policy.overlay_cap_min,
    };
  }

  #showWhen(sw, progress) {
    if (!isPlain(sw) || sw.mode === 'always' || !Array.isArray(sw.conditions) || !sw.conditions.length) return true;
    const quizzes = (progress && progress.quizzes) || {};
    const test = (c) => {
      if (!isPlain(c)) return false;
      const entry = c.concept_id ? this.#state.concept_mastery[c.concept_id] : null;
      const rec = c.quiz_id ? field(quizzes, c.quiz_id) : null;
      switch (c.type) {
        case 'gap_open': return Boolean(entry && entry.open_gap_ids && entry.open_gap_ids.length);
        // Only evidence counts: an untouched concept does not unlock remedial items.
        case 'mastery_below': return Boolean(entry && entry.evidence_count > 0 &&
          entry.mastery < (Number.isFinite(c.threshold) ? c.threshold : this.#cur.policy.status_thresholds.proficient));
        case 'missed': return Boolean(rec && rec.attempts && (!rec.correct || rec.first_try === false));
        case 'correct': return Boolean(rec && rec.correct);
        default: return false;
      }
    };
    return sw.mode === 'if_all' ? sw.conditions.every(test) : sw.conditions.some(test);
  }

  #validatePin(lecture, raw, isSupplemental = false) {
    if (!isPlain(raw)) throw new ApiError(400, 'invalid_pin');
    const allowed = ['segment_id', 'media_id', 'resource_id', 'media_time_s', 'time_kind', 'tab', 'item_id', 'excerpt'];
    for (const k of Object.keys(raw)) if (!allowed.includes(k)) throw new ApiError(400, 'invalid_pin');
    const pin = { segment_id: null };
    const seg = field(raw, 'segment_id') ?? null;
    if (seg !== null) {
      if (typeof seg !== 'string' || !lecture.segments.some((s) => s.segment_id === seg)) throw new ApiError(400, 'unknown_segment');
      pin.segment_id = seg;
    }
    const mediaId = field(raw, 'media_id');
    if (mediaId !== undefined && mediaId !== null) {
      if (!lecture.media.some((m) => m.media_id === mediaId)) throw new ApiError(400, 'unknown_media');
      pin.media_id = mediaId;
    }
    const resourceId = field(raw, 'resource_id');
    if (resourceId !== undefined && resourceId !== null) {
      if (!lecture.resources.some((r) => r.resource_id === resourceId)) throw new ApiError(400, 'unknown_resource');
      pin.resource_id = resourceId;
    }
    const t = field(raw, 'media_time_s');
    if (t !== undefined && t !== null) {
      if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 86400) throw new ApiError(400, 'invalid_time');
      pin.media_time_s = Math.round(t * 10) / 10;
      const kind = field(raw, 'time_kind') ?? 'manual';
      if (!TIME_KINDS.includes(kind)) throw new ApiError(400, 'invalid_time_kind');
      pin.time_kind = kind;
    }
    const tab = field(raw, 'tab');
    if (tab !== undefined && tab !== null) {
      if (!PIN_TABS.includes(tab)) throw new ApiError(400, 'invalid_tab');
      pin.tab = tab;
    }
    const itemId = field(raw, 'item_id');
    if (itemId !== undefined && itemId !== null) {
      if (typeof itemId !== 'string' || !ITEM_ID_RE.test(itemId)) throw new ApiError(400, 'invalid_item');
      const known = lecture.exercises.some((e) => e.exercise_id === itemId) ||
        lecture.quizzes.some((q) => q.quiz_id === itemId) ||
        lecture.resources.some((r) => r.resource_id === itemId) ||
        this.#cur.graph.has(itemId) ||
        (!isSupplemental && this.#overlayView(lecture.lecture_id).ops.some((o) => o.op_id === itemId));
      if (!known) throw new ApiError(400, 'unknown_item');
      pin.item_id = itemId;
    }
    const excerpt = field(raw, 'excerpt');
    if (excerpt !== undefined && excerpt !== null) {
      if (typeof excerpt !== 'string' || excerpt.length > 600) throw new ApiError(400, 'invalid_excerpt');
      // eslint-disable-next-line no-control-regex
      const clean = excerpt.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
      if (clean) pin.excerpt = clean;
    }
    return pin;
  }

  #askResponse(q, startNewChat = false) {
    const local = q.local || {};
    const record = local.record || null;
    const supplemental = q.anchor_lecture_id ? this.#supplementalLessonRaw(q.lecture_id) : null;
    return {
      question_id: q.question_id,
      series_id: this.#seriesId,
      agent: typeof q.agent === 'string' ? q.agent : '',
      ...(startNewChat ? { start_new_chat: true } : {}),
      prompt: buildPrompt({
        cur: this.#cur, question: q, proposalPath: this.#storage.inboxPath(q.question_id), supplemental,
        propositions: this.#ledger().list(),
        personaFragment: this.#getPersonaFragment ? this.#getPersonaFragment('tutor') : '',
      }),
      status: q.status,
      local: {
        actionable: Boolean(local.actionable),
        record: record && record.concept_id ? record : null,
        concept_title: local.title || null,
        confidence: local.confidence ?? null,
        severity: record ? record.severity : 'tangent',
        gap_id: local.gap_id || null,
        summary: local.summary || '',
      },
      version: this.#state.version,
    };
  }

  #auditRows(lectureId) {
    const rows = Object.values(this.#state.questions)
      .filter((q) => !lectureId || q.lecture_id === lectureId)
      .sort((a, b) => (a.asked_at < b.asked_at ? 1 : -1))
      .slice(0, 200);
    return rows.map((q) => {
      const tutor = q.tutor;
      const rec = tutor ? tutor.record : q.local ? q.local.record : null;
      const concept = rec && rec.concept_id ? this.#cur.graph.get(rec.concept_id) : null;
      const ops = (q.op_refs || []).map((ref) => {
        if (ref.type === 'insert_lesson') {
          const sup = this.#courseOverlayRaw().lessons.find((l) => l.op_id === ref.op_id || (ref.lesson_id && l.lesson_id === ref.lesson_id));
          return sup ? {
            lecture_id: sup.anchor_lecture_id, op_id: sup.op_id, type: 'insert_lesson', status: sup.status,
            stage: sup.origin?.stage || 'tutor', title: sup.title || 'Supplemental lesson', lesson_id: sup.lesson_id, position: sup.position,
          } : null;
        }
        const op = this.#cur.hasLecture(ref.lecture_id) ? this.#overlayView(ref.lecture_id).ops.find((o) => o.op_id === ref.op_id) : null;
        return op ? {
          lecture_id: ref.lecture_id, op_id: ref.op_id, type: op.type, status: op.status, stage: op.origin.stage,
          title: op.payload.title || op.payload.prompt || op.payload.note_md || op.payload.reason_md || op.type,
        } : null;
      }).filter(Boolean);
      return {
        question_id: q.question_id, kind: q.kind || 'question', asked_at: q.asked_at, lecture_id: q.lecture_id,
        segment_id: q.context.segment_id, media_time_s: q.context.media_time_s,
        question_text: q.question_text, agent: typeof q.agent === 'string' ? q.agent : '', objective: q.objective, status: q.status,
        source: tutor ? tutor.source : 'local_heuristic', provisional: !tutor && (q.kind || 'question') === 'question',
        t_lec: rec ? rec.t_lec : null,
        concept_id: rec ? rec.concept_id : null, concept_title: concept ? concept.title : null,
        t_q: rec ? rec.t_q : null, contrast_delta: rec ? rec.contrast_delta : null,
        relation: rec ? rec.relation : null, probe: rec ? rec.probe : null,
        depth: rec ? rec.depth : null, probe_weight: rec ? rec.probe_weight : null,
        mastery_before: rec ? rec.mastery_before : null, gap_score: rec ? rec.gap_score : null,
        severity: rec ? rec.severity : 'tangent',
        derived_severity: tutor ? tutor.derived_severity : null, downgraded: tutor ? tutor.downgraded : null,
        confidence: tutor ? tutor.confidence : q.local ? q.local.confidence : null,
        acted: Boolean(q.local && q.local.clear) || Boolean(tutor),
        decision: tutor ? tutor.decision : null, rationale: tutor ? tutor.rationale : '',
        answer_summary: tutor ? tutor.answer_summary : '',
        gap_id: q.gap_id || null,
        ops, skipped: tutor ? tutor.skipped : [],
        unmapped_concept: tutor ? tutor.unmapped_concept : null,
        proposal_errors: q.proposal_errors || null,
      };
    });
  }
}

export { ApiError, masteryOf };
