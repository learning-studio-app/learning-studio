/**
 * @fileoverview Proposal validation and the state reducers behind the
 * single-writer commit path.
 *
 * The right-hand tutor agent may only drop one proposal JSON per pinned
 * question into `learner/inbox/<question_id>.json`. Everything that ends up in
 * `gap_journal.jsonl`, `learner_state.json` and the lecture overlays is derived
 * here, deterministically, from that proposal plus the immutable curriculum:
 * tiers, relation, contrast, severity, gap/op IDs, sequence numbers, status and
 * the +30 minute overlay cap are never taken from the agent.
 *
 * Two stages share one record per question:
 *   1. local   — immediate keyword pass at /api/ask (`gap_detected`,
 *                source `local_heuristic`);
 *   2. tutor   — the agent's semantic proposal, re-classified by the sidecar
 *                and upserted onto the same gap and the same op identities
 *                (`gap_revised`): ops are added or dismissed to match the
 *                revised severity, never duplicated, and a question counts as
 *                evidence exactly once.
 *
 * Reducers mutate a `Draft` (see studio.mjs) and never touch the file system.
 */

import { createHash } from 'node:crypto';

import { fsrsCardId, isDue, newCard, ratingFromOutcome, replayFsrsFromEvents, reviewCard } from './fsrs.mjs';
import {
  ApiError, CONFIDENCE_LEVELS, OP_TYPES, PROBES, REMEDIAL_TYPES, classify, confidenceAdjustedAlpha,
  isGapSeverity, isHighConfidenceMisconception, overlayMinutes, planOps, severityRank, updateMastery,
} from './gap_engine.mjs';
import {
  PROPOSITION_ID_RE, PROPOSITION_STATUSES, applyPropositionEvidence, hasPremiseCycle, validateProposition,
} from './propositions.mjs';
import { LESSON_ID_RE, QUESTION_ID_RE } from './storage.mjs';

export { ApiError };

export const DETECTED_PROPOSITION_STATUSES = Object.freeze(['tentative', 'misconception']);

export const DECISIONS = Object.freeze(['bridge', 'clarify', 'no_gap', 'stretch']);
export const POSITIONS = Object.freeze(['before', 'after', 'start', 'end']);
export const SUPPLEMENTAL_POSITIONS = Object.freeze(['before', 'after']);
export const SUPPLEMENTAL_SEGMENT_KINDS = Object.freeze(['reading', 'paper', 'exercise', 'quiz']);
export const MAX_ACTIVE_SUPPLEMENTAL = 12;
export const OP_STATUSES = Object.freeze(['active', 'completed', 'dismissed', 'orphaned', 'overflow']);
export const EXERCISE_STATUSES = Object.freeze(['not_started', 'in_progress', 'self_reported_done', 'tests_passed']);
const SOURCE_OF = Object.freeze({ local: 'local_heuristic', tutor: 'tutor_proposal', import: 'manual_import' });
const LECTURE_ID_RE = /^L[0-9]{2}$/;
const SAFE_LOCAL_ID_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/;
export const TEST_COMMAND_RE = /^(?:LAB_STARTER=1 )?python3? -m pytest [A-Za-z0-9_./:-]+$/;
export const MAX_SUP_QUIZ_CONCEPTS = 2;

// Local ids become dictionary keys even after JSON and structuredClone round trips.
export function safeLocalId(id) {
  return typeof id === 'string' && SAFE_LOCAL_ID_RE.test(id) && id !== 'prototype' && !Object.hasOwn(Object.prototype, id);
}

const FN_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_OPS = 8;
const PER_KIND_LIMIT = Object.freeze({
  insert_bridge_card: 1, insert_pop_question: 3, insert_resource: 3, add_warmup_review: 1,
  add_prereq_gate: 1, annotate_segment: 2, insert_stretch_card: 1, suggest_skip: 1, insert_lesson: 1,
});
// What a proposal may add for each server-derived severity.
const ALLOWED_TYPES = Object.freeze({
  minor: [...REMEDIAL_TYPES, 'insert_lesson', 'insert_resource', 'annotate_segment'],
  moderate: [...REMEDIAL_TYPES, 'insert_lesson', 'insert_resource', 'annotate_segment'],
  severe: [...REMEDIAL_TYPES, 'insert_lesson', 'insert_resource', 'annotate_segment'],
  stretch: ['insert_stretch_card', 'suggest_skip', 'insert_lesson', 'insert_resource', 'annotate_segment'],
  tangent: ['add_warmup_review', 'insert_resource', 'annotate_segment'],
  on_level: ['insert_resource', 'annotate_segment', 'suggest_skip'],
});
const CONCEPT_SCOPED = Object.freeze([...REMEDIAL_TYPES, 'insert_stretch_card']);
const MAX_DETECTED_PROPOSITIONS = 16;
const MAX_PROPOSED_PROPOSITIONS = 12;
const MAX_REASONING_CHARS = 600;

const sha = (s, n = 10) => createHash('sha256').update(s).digest('hex').slice(0, n);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------------------
// Proposal validation
// ---------------------------------------------------------------------------

function safeKey(k) {
  return String(k).replace(/[^A-Za-z0-9_]/g, '?').slice(0, 40);
}

class Checker {
  errors = [];
  fail(code, path) {
    if (this.errors.length < 20) this.errors.push({ code, path });
    return undefined;
  }
  keys(obj, allowed, path) {
    for (const k of Object.keys(obj)) {
      if (!allowed.includes(k)) this.fail('unknown_key', `${path}.${safeKey(k)}`);
    }
  }
  text(v, path, { min = 1, max, optional = false }) {
    if (v === undefined || v === null) return optional ? '' : this.fail('required', path);
    if (typeof v !== 'string') return this.fail('not_string', path);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) return this.fail('control_chars', path);
    const t = v.trim();
    if (t.length < min) return optional && t.length === 0 ? '' : this.fail('too_short', path);
    if (t.length > max) return this.fail('too_long', path);
    return t;
  }
  https(v, path) {
    if (typeof v !== 'string' || v.length > 500) return this.fail('bad_url', path);
    try {
      const u = new URL(v);
      if (u.protocol !== 'https:' || u.username || u.password) return this.fail('bad_url', path);
      return u.href;
    } catch {
      return this.fail('bad_url', path);
    }
  }
}

function validatePayload(c, type, raw, path, { cur, detected }) {
  if (!isPlain(raw)) return c.fail('not_object', path);
  const conceptId = (optional) => {
    if (raw.concept_id === undefined || raw.concept_id === null) {
      return optional ? undefined : c.fail('required', `${path}.concept_id`);
    }
    if (typeof raw.concept_id !== 'string' || !cur.graph.has(raw.concept_id)) {
      return c.fail('unknown_concept', `${path}.concept_id`);
    }
    if (!detected.has(raw.concept_id)) return c.fail('concept_not_detected', `${path}.concept_id`);
    return raw.concept_id;
  };
  const resources = () => {
    if (raw.resources === undefined) return undefined;
    if (!Array.isArray(raw.resources) || raw.resources.length > 6) return c.fail('bad_resources', `${path}.resources`);
    const out = [];
    raw.resources.forEach((r, i) => {
      const p = `${path}.resources[${i}]`;
      if (!isPlain(r)) return c.fail('not_object', p);
      c.keys(r, ['title', 'url', 'kind'], p);
      const title = c.text(r.title, `${p}.title`, { max: 200 });
      const url = c.https(r.url, `${p}.url`);
      const kind = ['video', 'paper', 'book', 'doc', 'link'].includes(r.kind) ? r.kind : 'link';
      // Links outside the reviewed curriculum are kept, but labelled.
      if (title && url) out.push({ title, url, kind, verified: cur.isKnownUrl(url) });
      return undefined;
    });
    return out;
  };
  const quizIds = (concept) => {
    const gate = type === 'add_prereq_gate';
    const ids = gate && raw.quiz_ids === undefined
      ? cur.graph.get(concept)?.remedial_pop_questions.slice(0, 4).map((q) => q.quiz_id) || []
      : raw.quiz_ids;
    if (ids === undefined) return undefined;
    if (!Array.isArray(ids) || ids.length > 4 || (gate && !ids.length)) return c.fail('bad_quiz_ids', `${path}.quiz_ids`);
    for (const [i, id] of ids.entries()) {
      const hit = typeof id === 'string' ? cur.graph.remedialQuestion(id) : null;
      if (!hit || hit.concept_id !== concept) return c.fail('unknown_quiz', `${path}.quiz_ids[${i}]`);
    }
    return [...new Set(ids)];
  };

  switch (type) {
    case 'insert_bridge_card':
    case 'insert_stretch_card':
    case 'add_warmup_review':
    case 'add_prereq_gate': {
      const extra = type === 'add_warmup_review' ? ['quiz_ids']
        : type === 'add_prereq_gate' ? ['quiz_ids', 'pass_rule', 'on_fail'] : [];
      c.keys(raw, ['concept_id', 'title', 'body_md', 'resources', ...extra], path);
      const out = {
        concept_id: conceptId(false),
        title: c.text(raw.title, `${path}.title`, { max: 160 }),
        body_md: c.text(raw.body_md, `${path}.body_md`, { max: 4000 }),
      };
      const res = resources();
      if (res && res.length) out.resources = res;
      if (extra.includes('quiz_ids')) {
        const ids = quizIds(out.concept_id);
        if (ids && ids.length) out.quiz_ids = ids;
      }
      if (type === 'add_prereq_gate') {
        const n = out.quiz_ids ? out.quiz_ids.length : 0;
        if (raw.pass_rule !== undefined) {
          const pr = raw.pass_rule;
          if (!isPlain(pr) || !Number.isInteger(pr.min_correct) || pr.min_correct < 1 || pr.min_correct > n) {
            c.fail('bad_pass_rule', `${path}.pass_rule`);
          } else out.pass_rule = { min_correct: pr.min_correct, of: n };
        } else if (n) out.pass_rule = { min_correct: n, of: n };
        if (raw.on_fail !== undefined && raw.on_fail !== 'open_bridge') c.fail('bad_on_fail', `${path}.on_fail`);
        out.on_fail = 'open_bridge';
      }
      return out;
    }
    case 'insert_pop_question': {
      c.keys(raw, [
        'concept_id', 'quiz_id', 'type', 'prompt', 'choices', 'answer_index', 'answer', 'tolerance',
        'explanation', 'diagnostic', 'on_incorrect',
      ], path);
      const concept = conceptId(false);
      // A proposal may simply reference an authored remedial question by id.
      const authored = typeof raw.quiz_id === 'string' ? cur.graph.remedialQuestion(raw.quiz_id) : null;
      if (raw.quiz_id !== undefined && raw.prompt === undefined) {
        if (!authored || authored.concept_id !== concept) return c.fail('unknown_quiz', `${path}.quiz_id`);
        const q = authored.question;
        const out = { concept_id: concept, quiz_id: q.quiz_id, type: q.type, prompt: q.prompt, explanation: q.explanation };
        if (q.type === 'numeric') Object.assign(out, { answer: q.answer, tolerance: q.tolerance });
        else Object.assign(out, { choices: [...q.choices], answer_index: q.answer_index });
        return out;
      }
      const qtype = raw.type === undefined ? 'mcq' : raw.type;
      if (qtype !== 'mcq' && qtype !== 'numeric') c.fail('bad_type', `${path}.type`);
      const out = {
        concept_id: concept,
        type: qtype,
        prompt: c.text(raw.prompt, `${path}.prompt`, { max: 1200 }),
        explanation: c.text(raw.explanation, `${path}.explanation`, { max: 1500 }),
      };
      if (qtype === 'numeric') {
        if (typeof raw.answer !== 'number' || !Number.isFinite(raw.answer)) c.fail('bad_answer', `${path}.answer`);
        const tol = raw.tolerance === undefined ? 0 : raw.tolerance;
        if (typeof tol !== 'number' || !Number.isFinite(tol) || tol < 0) c.fail('bad_tolerance', `${path}.tolerance`);
        out.answer = raw.answer;
        out.tolerance = tol;
      } else if (!Array.isArray(raw.choices) || raw.choices.length < 2 || raw.choices.length > 6) {
        c.fail('bad_choices', `${path}.choices`);
      } else {
        const choices = raw.choices.map((ch, i) => c.text(ch, `${path}.choices[${i}]`, { max: 400 }));
        if (new Set(choices).size !== choices.length) c.fail('duplicate_choices', `${path}.choices`);
        out.choices = choices;
        if (!Number.isInteger(raw.answer_index) || raw.answer_index < 0 || raw.answer_index >= choices.length) {
          c.fail('answer_out_of_range', `${path}.answer_index`);
        }
        out.answer_index = raw.answer_index;
      }
      return out;
    }
    case 'insert_resource': {
      c.keys(raw, ['concept_id', 'title', 'url', 'kind', 'note_md'], path);
      const url = c.https(raw.url, `${path}.url`);
      return {
        concept_id: conceptId(true),
        title: c.text(raw.title, `${path}.title`, { max: 200 }),
        url,
        kind: ['video', 'paper', 'book', 'doc', 'link'].includes(raw.kind) ? raw.kind : 'link',
        note_md: c.text(raw.note_md, `${path}.note_md`, { max: 1000, optional: true }),
        verified: Boolean(url && cur.isKnownUrl(url)),
      };
    }
    case 'annotate_segment': {
      c.keys(raw, ['concept_id', 'note_md'], path);
      return { concept_id: conceptId(true), note_md: c.text(raw.note_md, `${path}.note_md`, { max: 2000 }) };
    }
    case 'suggest_skip': {
      c.keys(raw, ['concept_id', 'reason_md'], path);
      return { concept_id: conceptId(true), reason_md: c.text(raw.reason_md, `${path}.reason_md`, { max: 1000 }) };
    }
    case 'insert_lesson':
      return validateInsertLessonPayload(c, raw, path, { cur, detected });
    default:
      return c.fail('bad_type', path);
  }
}

function validateInsertLessonPayload(c, raw, path, { cur, detected }) {
  c.keys(raw, [
    'title', 'subtitle', 'reason_md', 'est_min', 'concept_ids', 'objectives',
    'segments', 'resources', 'exercises', 'quizzes',
  ], path);
  const title = c.text(raw.title, `${path}.title`, { max: 160 });
  const subtitle = c.text(raw.subtitle, `${path}.subtitle`, { max: 240, optional: true });
  const reason_md = c.text(raw.reason_md, `${path}.reason_md`, { max: 2000 });
  let est_min;
  if (!Number.isInteger(raw.est_min) || raw.est_min < 5 || raw.est_min > 60) {
    c.fail('bad_est_min', `${path}.est_min`);
  } else est_min = raw.est_min;

  const conceptList = (val, p, { required = false } = {}) => {
    if (val === undefined) return required ? (c.fail('required', p), []) : undefined;
    if (!Array.isArray(val) || val.length < 1 || val.length > 6) {
      c.fail('bad_concept_ids', p);
      return [];
    }
    const seen = new Set();
    const out = [];
    val.forEach((cid, i) => {
      if (typeof cid !== 'string' || !cur.graph.has(cid)) return c.fail('unknown_concept', `${p}[${i}]`);
      if (!detected.has(cid)) return c.fail('concept_not_detected', `${p}[${i}]`);
      if (seen.has(cid)) return c.fail('duplicate_concept', `${p}[${i}]`);
      seen.add(cid);
      out.push(cid);
      return undefined;
    });
    return out;
  };
  const concept_ids = conceptList(raw.concept_ids, `${path}.concept_ids`, { required: true });

  const objectives = [];
  if (raw.objectives !== undefined) {
    if (!Array.isArray(raw.objectives) || raw.objectives.length > 6) c.fail('bad_objectives', `${path}.objectives`);
    else {
      raw.objectives.forEach((o, i) => {
        const t = c.text(o, `${path}.objectives[${i}]`, { max: 300 });
        if (t) objectives.push(t);
      });
    }
  }

  const localId = (val, fallback, p, code) => {
    const id = val === undefined ? fallback : val;
    if (!safeLocalId(id)) return c.fail(code, p);
    return id;
  };

  const resources = [];
  const resIds = new Set();
  if (raw.resources !== undefined) {
    if (!Array.isArray(raw.resources) || raw.resources.length > 8) c.fail('bad_resources', `${path}.resources`);
    else {
      raw.resources.forEach((r, i) => {
        const p = `${path}.resources[${i}]`;
        if (!isPlain(r)) return c.fail('not_object', p);
        c.keys(r, ['resource_id', 'title', 'url', 'kind', 'authors', 'year', 'note'], p);
        const resource_id = localId(r.resource_id, `R${i + 1}`, `${p}.resource_id`, 'bad_resource_id');
        if (resource_id && resIds.has(resource_id)) return c.fail('duplicate_resource_id', `${p}.resource_id`);
        const rtitle = c.text(r.title, `${p}.title`, { max: 200 });
        const url = c.https(r.url, `${p}.url`);
        const kind = r.kind === undefined ? 'link'
          : ['video', 'paper', 'book', 'doc', 'link'].includes(r.kind) ? r.kind : c.fail('bad_kind', `${p}.kind`);
        const authors = c.text(r.authors, `${p}.authors`, { max: 200, optional: true });
        let year;
        if (r.year !== undefined) {
          if (!Number.isInteger(r.year) || r.year < 1900 || r.year > 2100) c.fail('bad_year', `${p}.year`);
          else year = r.year;
        }
        const note = c.text(r.note, `${p}.note`, { max: 500, optional: true });
        if (resource_id && rtitle && url && kind) {
          resIds.add(resource_id);
          resources.push(prune({ resource_id, title: rtitle, url, kind, authors, year, note, verified: cur.isKnownUrl(url) }));
        }
        return undefined;
      });
    }
  }

  const exercises = [];
  const exIds = new Set();
  if (raw.exercises !== undefined) {
    if (!Array.isArray(raw.exercises) || raw.exercises.length > 4) c.fail('bad_exercises', `${path}.exercises`);
    else {
      raw.exercises.forEach((e, i) => {
        const p = `${path}.exercises[${i}]`;
        if (!isPlain(e)) return c.fail('not_object', p);
        c.keys(e, ['exercise_id', 'title', 'brief_md', 'est_min', 'done_when_md', 'hints_md', 'functions', 'starter_file', 'test_command'], p);
        const exercise_id = localId(e.exercise_id, `EX${i + 1}`, `${p}.exercise_id`, 'bad_exercise_id');
        if (exercise_id && exIds.has(exercise_id)) return c.fail('duplicate_exercise_id', `${p}.exercise_id`);
        const etitle = c.text(e.title, `${p}.title`, { max: 160 });
        const brief_md = c.text(e.brief_md, `${p}.brief_md`, { max: 3000 });
        let eMin;
        if (e.est_min !== undefined) {
          if (!Number.isInteger(e.est_min) || e.est_min < 1 || e.est_min > 60) c.fail('bad_est_min', `${p}.est_min`);
          else eMin = e.est_min;
        }
        const done_when_md = c.text(e.done_when_md, `${p}.done_when_md`, { max: 600, optional: true });
        const hints_md = c.text(e.hints_md, `${p}.hints_md`, { max: 1500, optional: true });
        let functions;
        if (e.functions !== undefined) {
          if (!Array.isArray(e.functions) || e.functions.length > 8 ||
              e.functions.some((f) => typeof f !== 'string' || f.length > 60 || !FN_NAME_RE.test(f))) {
            c.fail('bad_functions', `${p}.functions`);
          } else functions = [...e.functions];
        }
        let starter_file;
        if (e.starter_file !== undefined) {
          const sf = c.text(e.starter_file, `${p}.starter_file`, { max: 80 });
          if (sf && (sf.includes('..') || sf.includes('/') || sf.includes('\\'))) c.fail('bad_starter_file', `${p}.starter_file`);
          else if (sf) starter_file = sf;
        }
        const test_command = c.text(e.test_command, `${p}.test_command`, { max: 200, optional: true });
        if (test_command && !TEST_COMMAND_RE.test(test_command)) c.fail('bad_test_command', `${p}.test_command`);
        if (exercise_id && etitle && brief_md) {
          exIds.add(exercise_id);
          exercises.push(prune({ exercise_id, title: etitle, brief_md, est_min: eMin, done_when_md, hints_md, functions, starter_file, test_command }));
        }
        return undefined;
      });
    }
  }

  const quizzes = [];
  const qIds = new Set();
  if (raw.quizzes !== undefined) {
    if (!Array.isArray(raw.quizzes) || raw.quizzes.length > 8) c.fail('bad_quizzes', `${path}.quizzes`);
    else {
      raw.quizzes.forEach((q, i) => {
        const p = `${path}.quizzes[${i}]`;
        if (!isPlain(q)) return c.fail('not_object', p);
        c.keys(q, ['quiz_id', 'band', 'type', 'prompt', 'choices', 'answer_index', 'answer', 'tolerance', 'explanation', 'concept_ids'], p);
        const quiz_id = localId(q.quiz_id, `Q${i + 1}`, `${p}.quiz_id`, 'bad_quiz_id');
        if (quiz_id && qIds.has(quiz_id)) return c.fail('duplicate_quiz_id', `${p}.quiz_id`);
        const band = q.band === undefined ? 'remedial'
          : ['baseline', 'remedial', 'stretch'].includes(q.band) ? q.band : c.fail('bad_band', `${p}.band`);
        const qtype = q.type === undefined ? 'mcq'
          : (q.type === 'mcq' || q.type === 'numeric') ? q.type : c.fail('bad_type', `${p}.type`);
        const prompt = c.text(q.prompt, `${p}.prompt`, { max: 1200 });
        const explanation = c.text(q.explanation, `${p}.explanation`, { max: 1500 });
        const qConcepts = conceptList(q.concept_ids, `${p}.concept_ids`) || concept_ids;
        const out = { quiz_id, band: band || 'remedial', type: qtype || 'mcq', prompt, explanation, concept_ids: qConcepts };
        if (qtype === 'numeric') {
          if (typeof q.answer !== 'number' || !Number.isFinite(q.answer)) c.fail('bad_answer', `${p}.answer`);
          const tol = q.tolerance === undefined ? 0 : q.tolerance;
          if (typeof tol !== 'number' || !Number.isFinite(tol) || tol < 0) c.fail('bad_tolerance', `${p}.tolerance`);
          out.answer = q.answer;
          out.tolerance = tol;
        } else if (qtype === 'mcq') {
          if (!Array.isArray(q.choices) || q.choices.length < 2 || q.choices.length > 6) {
            c.fail('bad_choices', `${p}.choices`);
          } else {
            const choices = q.choices.map((ch, j) => c.text(ch, `${p}.choices[${j}]`, { max: 400 }));
            if (new Set(choices).size !== choices.length) c.fail('duplicate_choices', `${p}.choices`);
            out.choices = choices;
            if (!Number.isInteger(q.answer_index) || q.answer_index < 0 || q.answer_index >= choices.length) {
              c.fail('answer_out_of_range', `${p}.answer_index`);
            }
            out.answer_index = q.answer_index;
          }
        }
        if (quiz_id) {
          qIds.add(quiz_id);
          quizzes.push(out);
        }
        return undefined;
      });
    }
  }

  const segments = [];
  const segIds = new Set();
  if (!Array.isArray(raw.segments) || raw.segments.length < 1 || raw.segments.length > 8) {
    c.fail('bad_segments', `${path}.segments`);
  } else {
    let cursor = 0;
    let contiguous = true;
    raw.segments.forEach((s, i) => {
      const p = `${path}.segments[${i}]`;
      if (!isPlain(s)) { contiguous = false; return c.fail('not_object', p); }
      c.keys(s, ['segment_id', 'title', 'kind', 'start_min', 'duration_min', 'concept_ids', 'objective_indices', 'content', 'tutor_context'], p);
      const segment_id = localId(s.segment_id, `S${String(i + 1).padStart(2, '0')}`, `${p}.segment_id`, 'bad_segment_id');
      if (segment_id && segIds.has(segment_id)) c.fail('duplicate_segment_id', `${p}.segment_id`);
      const stitle = c.text(s.title, `${p}.title`, { max: 160 });
      const kind = SUPPLEMENTAL_SEGMENT_KINDS.includes(s.kind) ? s.kind : c.fail('bad_segment_kind', `${p}.kind`);
      const startOk = Number.isInteger(s.start_min) && s.start_min >= 0;
      const durOk = Number.isInteger(s.duration_min) && s.duration_min >= 1 && s.duration_min <= 60;
      if (!startOk) { c.fail('bad_start_min', `${p}.start_min`); contiguous = false; }
      else if (s.start_min !== cursor) { c.fail('non_contiguous_segments', `${p}.start_min`); contiguous = false; }
      if (!durOk) { c.fail('bad_duration', `${p}.duration_min`); contiguous = false; }
      else cursor = (startOk ? s.start_min : cursor) + s.duration_min;
      const sConcepts = conceptList(s.concept_ids, `${p}.concept_ids`) || concept_ids;
      const objective_indices = [];
      if (s.objective_indices !== undefined) {
        if (!Array.isArray(s.objective_indices) || s.objective_indices.length > 6 ||
            s.objective_indices.some((idx) => !Number.isInteger(idx) || idx < 0 || idx >= objectives.length)) {
          c.fail('bad_objective_indices', `${p}.objective_indices`);
        } else objective_indices.push(...new Set(s.objective_indices));
      }
      const tutor_context = c.text(s.tutor_context, `${p}.tutor_context`, { max: 600, optional: true });
      const content = {};
      if (!isPlain(s.content)) c.fail('not_object', `${p}.content`);
      else if (kind === 'reading') {
        c.keys(s.content, ['body_md', 'resource_ids'], `${p}.content`);
        content.body_md = c.text(s.content.body_md, `${p}.content.body_md`, { max: 8000 });
        if (s.content.resource_ids !== undefined) {
          if (!Array.isArray(s.content.resource_ids) || s.content.resource_ids.length > 8) c.fail('bad_resource_ids', `${p}.content.resource_ids`);
          else {
            s.content.resource_ids.forEach((rid, j) => {
              if (typeof rid !== 'string' || !resIds.has(rid)) c.fail('unknown_resource', `${p}.content.resource_ids[${j}]`);
            });
            content.resource_ids = [...new Set(s.content.resource_ids)];
          }
        }
      } else if (kind === 'paper') {
        c.keys(s.content, ['resource_id', 'excerpt_md', 'attribution'], `${p}.content`);
        content.excerpt_md = c.text(s.content.excerpt_md, `${p}.content.excerpt_md`, { max: 4000 });
        if (s.content.resource_id !== undefined && s.content.resource_id !== null) {
          if (typeof s.content.resource_id !== 'string' || !resIds.has(s.content.resource_id)) {
            c.fail('unknown_resource', `${p}.content.resource_id`);
          } else content.resource_id = s.content.resource_id;
        }
        const attr = c.text(s.content.attribution, `${p}.content.attribution`, { max: 300, optional: true });
        if (attr) content.attribution = attr;
      } else if (kind === 'exercise') {
        c.keys(s.content, ['exercise_id'], `${p}.content`);
        if (typeof s.content.exercise_id !== 'string' || !exIds.has(s.content.exercise_id)) {
          c.fail('unknown_exercise', `${p}.content.exercise_id`);
        } else content.exercise_id = s.content.exercise_id;
      } else if (kind === 'quiz') {
        c.keys(s.content, ['quiz_ids'], `${p}.content`);
        if (!Array.isArray(s.content.quiz_ids) || s.content.quiz_ids.length < 1 || s.content.quiz_ids.length > 8) {
          c.fail('bad_quiz_ids', `${p}.content.quiz_ids`);
        } else {
          s.content.quiz_ids.forEach((qid, j) => {
            if (typeof qid !== 'string' || !qIds.has(qid)) c.fail('unknown_quiz', `${p}.content.quiz_ids[${j}]`);
          });
          content.quiz_ids = [...new Set(s.content.quiz_ids)];
        }
      }
      if (segment_id) segIds.add(segment_id);
      segments.push({
        segment_id, title: stitle, kind, start_min: s.start_min, duration_min: s.duration_min,
        concept_ids: sConcepts, objective_indices, content, tutor_context: tutor_context || '',
      });
      return undefined;
    });
    if (contiguous && est_min !== undefined && cursor !== est_min) {
      c.fail('duration_mismatch', `${path}.segments`);
    }
  }

  return {
    title, subtitle: subtitle || '', reason_md, est_min, concept_ids, objectives,
    segments, resources, exercises, quizzes,
  };
}

function buildPropositionMap(cur, propositions) {
  const map = new Map();
  for (const ap of Array.isArray(cur?.graph?.propositions) ? cur.graph.propositions : []) {
    if (ap && typeof ap.proposition_id === 'string') map.set(ap.proposition_id, ap);
  }
  if (propositions instanceof Map) {
    for (const [id, p] of propositions) if (p && typeof id === 'string') map.set(id, p);
  } else if (Array.isArray(propositions)) {
    for (const p of propositions) if (p && typeof p.proposition_id === 'string') map.set(p.proposition_id, p);
  } else if (isPlain(propositions)) {
    for (const [id, p] of Object.entries(propositions)) {
      if (Object.hasOwn(propositions, id) && p && typeof id === 'string') map.set(id, p);
    }
  }
  return map;
}

/**
 * Strictly validates a tutor proposal against the pending question and the
 * immutable curriculum. Unknown keys are rejected so a proposal cannot smuggle
 * its own tier, mastery, status, timestamps or `G-…`/`OP-…` IDs.
 *
 * Pass `propositions` (e.g. `PropositionLedger.toMap()`) to validate
 * cross-session premise cycles and `detected_propositions` against prior
 * tutor/learner propositions as well as authored ones.
 *
 * @return {{ok: true, proposal: Object}|{ok: false, errors: Array<{code, path}>}}
 */
export function validateProposal(raw, { question, cur, propositions = null }) {
  const c = new Checker();
  if (!isPlain(raw)) return { ok: false, errors: [{ code: 'not_object', path: '$' }] };
  c.keys(raw, [
    'schema_version', 'question_id', 'lecture_id', 'decision', 'rationale', 'context', 'question_text',
    'detected_concepts', 'primary_concept_id', 'answer_summary', 'proposed_ops', 'unmapped_concept',
    'detected_propositions', 'proposed_propositions',
  ], '$');
  if (raw.schema_version !== undefined && raw.schema_version !== 1) c.fail('unsupported_schema_version', '$.schema_version');
  if (typeof raw.question_id !== 'string' || !QUESTION_ID_RE.test(raw.question_id)) c.fail('bad_question_id', '$.question_id');
  else if (raw.question_id !== question.question_id) c.fail('question_mismatch', '$.question_id');
  // The pending record owns the pin; anything echoed back must agree with it.
  if (raw.lecture_id !== undefined && raw.lecture_id !== question.lecture_id) c.fail('context_mismatch', '$.lecture_id');
  if (raw.context !== undefined) {
    if (!isPlain(raw.context)) c.fail('not_object', '$.context');
    else {
      c.keys(raw.context, ['lecture_id', 'segment_id', 'media_id', 'media_time_s'], '$.context');
      if (raw.context.lecture_id !== undefined && raw.context.lecture_id !== question.lecture_id) {
        c.fail('context_mismatch', '$.context.lecture_id');
      }
    }
  }
  if (raw.question_text !== undefined && typeof raw.question_text !== 'string') c.fail('not_string', '$.question_text');

  const detected = new Map();
  if (raw.detected_concepts !== undefined) {
    if (!Array.isArray(raw.detected_concepts) || raw.detected_concepts.length > 8) {
      c.fail('bad_detected_concepts', '$.detected_concepts');
    } else {
      raw.detected_concepts.forEach((d, i) => {
        const p = `$.detected_concepts[${i}]`;
        if (!isPlain(d)) return c.fail('not_object', p);
        c.keys(d, ['concept_id', 'probe', 'confidence'], p);
        if (typeof d.concept_id !== 'string' || !cur.graph.has(d.concept_id)) return c.fail('unknown_concept', `${p}.concept_id`);
        if (!PROBES.includes(d.probe)) return c.fail('bad_probe', `${p}.probe`);
        if (typeof d.confidence !== 'number' || !Number.isFinite(d.confidence) || d.confidence < 0 || d.confidence > 1) {
          return c.fail('bad_confidence', `${p}.confidence`);
        }
        if (detected.has(d.concept_id)) return c.fail('duplicate_concept', `${p}.concept_id`);
        detected.set(d.concept_id, { concept_id: d.concept_id, probe: d.probe, confidence: d.confidence });
        return undefined;
      });
    }
  }

  let primary = null;
  if (raw.primary_concept_id !== undefined && raw.primary_concept_id !== null) {
    if (typeof raw.primary_concept_id !== 'string' || !detected.has(raw.primary_concept_id)) {
      c.fail('primary_not_detected', '$.primary_concept_id');
    } else primary = raw.primary_concept_id;
  }

  const ops = [];
  if (raw.proposed_ops !== undefined) {
    if (!Array.isArray(raw.proposed_ops) || raw.proposed_ops.length > MAX_OPS) c.fail('bad_proposed_ops', '$.proposed_ops');
    else {
      const rawSourceIdx = cur.indexOf(question.anchor_lecture_id || question.lecture_id);
      const sourceIdx = rawSourceIdx < 0 ? 0 : rawSourceIdx;
      const perKind = new Map();
      raw.proposed_ops.forEach((op, i) => {
        const p = `$.proposed_ops[${i}]`;
        if (!isPlain(op)) return c.fail('not_object', p);
        c.keys(op, ['lecture_id', 'type', 'anchor', 'payload', 'est_min'], p);
        if (!OP_TYPES.includes(op.type)) return c.fail('bad_type', `${p}.type`);
        if (typeof op.lecture_id !== 'string' || !LECTURE_ID_RE.test(op.lecture_id) || !cur.hasLecture(op.lecture_id)) {
          return c.fail('unknown_lecture', `${p}.lecture_id`);
        }
        // Edits may touch the pinned lecture and later ones, never earlier.
        if (cur.indexOf(op.lecture_id) < sourceIdx) return c.fail('lecture_not_eligible', `${p}.lecture_id`);
        const isLesson = op.type === 'insert_lesson';
        const target = cur.lecture(op.lecture_id);
        let anchor = null;
        if (!isPlain(op.anchor)) c.fail('not_object', `${p}.anchor`);
        else {
          c.keys(op.anchor, ['segment_id', 'position'], `${p}.anchor`);
          const pos = op.anchor.position;
          const seg = op.anchor.segment_id === undefined ? null : op.anchor.segment_id;
          if (isLesson) {
            if (seg !== null) c.fail('segment_not_allowed', `${p}.anchor.segment_id`);
            if (!SUPPLEMENTAL_POSITIONS.includes(pos)) c.fail('bad_position', `${p}.anchor.position`);
            else if (seg === null) anchor = { segment_id: null, position: pos };
          } else if (!POSITIONS.includes(pos)) c.fail('bad_position', `${p}.anchor.position`);
          else if (seg !== null && (typeof seg !== 'string' || !cur.segment(op.lecture_id, seg))) {
            // Anchors reference base segments only, never other injections.
            c.fail('unknown_segment', `${p}.anchor.segment_id`);
          } else if ((pos === 'before' || pos === 'after') && seg === null) {
            c.fail(target.status === 'full' ? 'segment_required' : 'roadmap_anchor_must_be_boundary', `${p}.anchor`);
          } else {
            anchor = { segment_id: pos === 'start' || pos === 'end' ? null : seg, position: pos };
          }
        }
        const payload = validatePayload(c, op.type, op.payload, `${p}.payload`, { cur, detected });
        let est = isLesson ? (payload?.est_min ?? cur.policy.op_est_min.insert_lesson) : cur.policy.op_est_min[op.type];
        if (op.est_min !== undefined) {
          if (isLesson) {
            if (!Number.isInteger(op.est_min) || op.est_min < 5 || op.est_min > 60 ||
                (payload && Number.isInteger(payload.est_min) && op.est_min !== payload.est_min)) {
              c.fail('bad_est_min', `${p}.est_min`);
            } else est = op.est_min;
          } else if (typeof op.est_min !== 'number' || !Number.isFinite(op.est_min) || op.est_min < 0 || op.est_min > 30) {
            c.fail('bad_est_min', `${p}.est_min`);
          } else est = Math.ceil(op.est_min);
        }
        const conceptKey = isLesson ? (payload?.concept_ids?.[0] || '-') : (payload?.concept_id || '-');
        const kind = `${conceptKey}|${op.lecture_id}|${op.type}`;
        const n = (perKind.get(kind) || 0) + 1;
        perKind.set(kind, n);
        if (n > PER_KIND_LIMIT[op.type]) return c.fail('too_many_ops_of_type', p);
        if (anchor && payload) {
          ops.push({ lecture_id: op.lecture_id, type: op.type, anchor, payload: isLesson ? payload : prune(payload), est_min: est });
        }
        return undefined;
      });
    }
  }

  let decision = raw.decision;
  if (decision === undefined) decision = ops.some((o) => REMEDIAL_TYPES.includes(o.type) || o.type === 'insert_lesson') ? 'bridge' : 'no_gap';
  else if (!DECISIONS.includes(decision)) c.fail('bad_decision', '$.decision');
  if ((decision === 'bridge' || decision === 'stretch') && !primary) c.fail('primary_required', '$.primary_concept_id');

  let unmapped = null;
  if (raw.unmapped_concept !== undefined && raw.unmapped_concept !== null) {
    const u = raw.unmapped_concept;
    if (!isPlain(u)) c.fail('not_object', '$.unmapped_concept');
    else {
      c.keys(u, ['label', 'suggested_tier', 'suggested_prerequisites'], '$.unmapped_concept');
      const label = c.text(u.label, '$.unmapped_concept.label', { max: 120 });
      let tier = null;
      if (u.suggested_tier !== undefined && u.suggested_tier !== null) {
        if (!Number.isInteger(u.suggested_tier) || u.suggested_tier < 1 || u.suggested_tier > 5) {
          c.fail('bad_tier', '$.unmapped_concept.suggested_tier');
        } else tier = u.suggested_tier;
      }
      let prereqs = [];
      if (u.suggested_prerequisites !== undefined) {
        if (!Array.isArray(u.suggested_prerequisites) || u.suggested_prerequisites.length > 6 ||
            u.suggested_prerequisites.some((x) => typeof x !== 'string' || x.length > 80)) {
          c.fail('bad_prerequisites', '$.unmapped_concept.suggested_prerequisites');
        } else prereqs = u.suggested_prerequisites.filter((x) => cur.graph.has(x));
      }
      // Advisory only: it is shown in the audit and never mutates the graph.
      unmapped = { label, suggested_tier: tier, suggested_prerequisites: prereqs };
    }
  }

  const rationale = c.text(raw.rationale, '$.rationale', { max: 600, optional: true });
  const answer_summary = c.text(raw.answer_summary, '$.answer_summary', { max: 2000, optional: true });

  const propMap = buildPropositionMap(cur, propositions);
  const proposed_propositions = [];
  if (raw.proposed_propositions !== undefined) {
    if (!Array.isArray(raw.proposed_propositions) || raw.proposed_propositions.length > MAX_PROPOSED_PROPOSITIONS) {
      c.fail('bad_proposed_propositions', '$.proposed_propositions');
    } else {
      const seenProposed = new Set();
      raw.proposed_propositions.forEach((pp, i) => {
        const p = `$.proposed_propositions[${i}]`;
        // Strip agent-supplied mastery metrics before validation; new tutor
        // propositions always start tentative with zero evidence.
        const sanitized = isPlain(pp) ? { ...pp } : pp;
        if (isPlain(sanitized)) {
          delete sanitized.status;
          delete sanitized.mastery;
          delete sanitized.evidence_count;
        }
        const v = validateProposition(sanitized, { path: p, origin: 'tutor', knownConcepts: cur.graph });
        if (!v.ok) {
          for (const err of v.errors) c.fail(err.code, err.path);
          return;
        }
        if (seenProposed.has(v.proposition.proposition_id)) {
          c.fail('duplicate_proposition', `${p}.proposition_id`);
          return;
        }
        const existingProp = propMap.get(v.proposition.proposition_id);
        let rejected = false;
        if (existingProp && existingProp.origin === 'course') {
          c.fail('course_proposition_immutable', `${p}.proposition_id`);
          rejected = true;
        }
        if (hasPremiseCycle(propMap, v.proposition.proposition_id, v.proposition.premises)) {
          c.fail('premise_cycle', `${p}.premises`);
          rejected = true;
        }
        if (rejected) return;
        seenProposed.add(v.proposition.proposition_id);
        propMap.set(v.proposition.proposition_id, v.proposition);
        proposed_propositions.push(v.proposition);
      });
    }
  }

  const detected_propositions = [];
  if (raw.detected_propositions !== undefined) {
    if (!Array.isArray(raw.detected_propositions) || raw.detected_propositions.length > MAX_DETECTED_PROPOSITIONS) {
      c.fail('bad_detected_propositions', '$.detected_propositions');
    } else {
      const seenProps = new Set();
      raw.detected_propositions.forEach((dp, i) => {
        const p = `$.detected_propositions[${i}]`;
        if (!isPlain(dp)) return c.fail('not_object', p);
        c.keys(dp, ['proposition_id', 'probe', 'status', 'misconception_note'], p);
        if (typeof dp.proposition_id !== 'string' || !PROPOSITION_ID_RE.test(dp.proposition_id)) {
          return c.fail('bad_proposition_id', `${p}.proposition_id`);
        }
        if (!propMap.has(dp.proposition_id)) {
          return c.fail('unknown_proposition', `${p}.proposition_id`);
        }
        if (seenProps.has(dp.proposition_id)) return c.fail('duplicate_proposition', `${p}.proposition_id`);
        let probe;
        if (dp.probe !== undefined && dp.probe !== null) {
          if (!PROBES.includes(dp.probe)) c.fail('bad_probe', `${p}.probe`);
          else probe = dp.probe;
        }
        let status;
        if (dp.status !== undefined && dp.status !== null) {
          if (!DETECTED_PROPOSITION_STATUSES.includes(dp.status)) c.fail('bad_status', `${p}.status`);
          else status = dp.status;
        }
        const misconception_note = c.text(dp.misconception_note, `${p}.misconception_note`, { max: 600, optional: true });
        seenProps.add(dp.proposition_id);
        detected_propositions.push(prune({
          proposition_id: dp.proposition_id, probe, status, misconception_note,
        }));
        return undefined;
      });
    }
  }

  if (c.errors.length) return { ok: false, errors: c.errors };
  return {
    ok: true,
    proposal: {
      question_id: question.question_id, decision, rationale, answer_summary,
      detected_concepts: [...detected.values()], primary_concept_id: primary, ops, unmapped_concept: unmapped,
      detected_propositions, proposed_propositions,
    },
  };
}

function prune(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== '') out[k] = v;
  return out;
}

const ARTIFACT_PROPOSAL_KEYS = Object.freeze([
  'schema_version', 'delivery_id', 'probe_id', 'request_id', 'note_id', 'paper_id', 'scope',
  'answer_summary', 'notes', 'propositions', 'sections', 'code',
]);

/**
 * Validates an inbox artifact proposal dropped for a paper probe (`PP-*`),
 * paper code scaffold (`PC-*`), or directed study note (`N-*`).
 * @return {{ok: true, proposal: Object}|{ok: false, errors: Array<{code: string, path: string}>}}
 */
export function validateArtifactProposal(raw, { kind, targetId }) {
  const errors = [];
  if (!isPlain(raw)) return { ok: false, errors: [{ code: 'not_object', path: '$' }] };
  for (const k of Object.keys(raw)) {
    if (!ARTIFACT_PROPOSAL_KEYS.includes(k)) {
      errors.push({ code: 'unknown_key', path: `$.${String(k).replace(/[^A-Za-z0-9_]/g, '?').slice(0, 40)}` });
    }
  }
  if (raw.schema_version !== undefined && raw.schema_version !== 1) {
    errors.push({ code: 'bad_schema_version', path: '$.schema_version' });
  }
  let delivery_id = null;
  if (raw.delivery_id !== undefined && raw.delivery_id !== null && raw.delivery_id !== '') {
    if (typeof raw.delivery_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(raw.delivery_id) || raw.delivery_id.includes('..')) {
      errors.push({ code: 'bad_delivery_id', path: '$.delivery_id' });
    } else {
      delivery_id = raw.delivery_id;
    }
  }
  if (kind === 'paper_probe' && raw.probe_id !== undefined && raw.probe_id !== targetId) {
    errors.push({ code: 'id_mismatch', path: '$.probe_id' });
  }
  if (kind === 'paper_code' && raw.request_id !== undefined && raw.request_id !== targetId) {
    errors.push({ code: 'id_mismatch', path: '$.request_id' });
  }
  if (kind === 'note' && raw.note_id !== undefined && raw.note_id !== targetId) {
    errors.push({ code: 'id_mismatch', path: '$.note_id' });
  }
  let paper_id = null;
  if (raw.paper_id !== undefined && raw.paper_id !== null && raw.paper_id !== '') {
    if (typeof raw.paper_id !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,79}$/.test(raw.paper_id) || raw.paper_id.includes('..')) {
      errors.push({ code: 'bad_paper_id', path: '$.paper_id' });
    } else {
      paper_id = raw.paper_id;
    }
  }
  let scope = null;
  if (raw.scope !== undefined && raw.scope !== null && raw.scope !== '') {
    if (typeof raw.scope !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw.scope)) {
      errors.push({ code: 'bad_scope', path: '$.scope' });
    } else {
      scope = raw.scope;
    }
  }
  let answer_summary = null;
  if (raw.answer_summary !== undefined && raw.answer_summary !== null) {
    // eslint-disable-next-line no-control-regex
    if (typeof raw.answer_summary !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw.answer_summary) || raw.answer_summary.trim().length > 4000) {
      errors.push({ code: 'bad_answer_summary', path: '$.answer_summary' });
    } else {
      answer_summary = raw.answer_summary.trim();
    }
  }
  const notes = [];
  if (raw.notes !== undefined) {
    if (!Array.isArray(raw.notes) || raw.notes.length > 16) {
      errors.push({ code: 'bad_notes', path: '$.notes' });
    } else {
      raw.notes.forEach((n, i) => {
        if (!isPlain(n)) errors.push({ code: 'not_object', path: `$.notes[${i}]` });
        else if (n.direct_to_llm === true) errors.push({ code: 'direct_to_llm_forbidden', path: `$.notes[${i}].direct_to_llm` });
        else notes.push({ ...n });
      });
    }
  }
  const propositions = [];
  if (raw.propositions !== undefined) {
    if (!Array.isArray(raw.propositions) || raw.propositions.length > 16) {
      errors.push({ code: 'bad_propositions', path: '$.propositions' });
    } else {
      raw.propositions.forEach((pp, i) => {
        if (!isPlain(pp)) {
          errors.push({ code: 'not_object', path: `$.propositions[${i}]` });
          return;
        }
        const copy = { ...pp };
        delete copy.status;
        delete copy.mastery;
        delete copy.evidence_count;
        propositions.push(copy);
      });
    }
  }
  const sections = [];
  if (raw.sections !== undefined) {
    if (!Array.isArray(raw.sections) || raw.sections.length > 200) {
      errors.push({ code: 'bad_sections', path: '$.sections' });
    } else {
      raw.sections.forEach((s, i) => {
        if (!isPlain(s)) errors.push({ code: 'not_object', path: `$.sections[${i}]` });
        else sections.push({ ...s });
      });
    }
  }
  const code = [];
  if (raw.code !== undefined) {
    if (!Array.isArray(raw.code) || raw.code.length > 16) {
      errors.push({ code: 'bad_code', path: '$.code' });
    } else {
      raw.code.forEach((c, i) => {
        if (!isPlain(c)) errors.push({ code: 'not_object', path: `$.code[${i}]` });
        else code.push({ ...c });
      });
    }
  }
  if (kind === 'note' && (sections.length > 0 || code.length > 0) && !paper_id) {
    errors.push({ code: 'paper_id_required', path: '$.paper_id' });
  }
  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
  return {
    ok: true,
    proposal: { delivery_id, paper_id, scope, answer_summary, notes, propositions, sections, code },
  };
}

// ---------------------------------------------------------------------------
// State helpers
// ---------------------------------------------------------------------------

export function newState(nowIso, cur) {
  return {
    schema_version: 1,
    learner_id: 'local',
    course_id: cur ? cur.course.course_id : 'course',
    course_version: cur ? cur.course.version : '1',
    version: 0,
    created_at: nowIso,
    updated_at: nowIso,
    current: { lecture_id: null, segment_id: null, media_id: null, media_time_s: null },
    pace: { mode: 'standard' },
    lecture_progress: {},
    concept_mastery: {},
    gaps: {},
    review_queue: [],
    fsrs_cards: {},
    probe_history: [],
    proposition_mastery: {},
    active_probe: null,
    counters: { next_event_seq: 1, next_op_seq: 1, next_gap_seq: 1, next_question_seq: 1 },
    questions: {},
    requests: {},
    attempts: {},
    changes: [],
  };
}

export function emptyCourseOverlay(seriesId) {
  return { schema_version: 1, series_id: seriesId || 'course', revision: 0, updated_at: '', lessons: [] };
}

function slugify(text, fallback = 'lesson') {
  const s = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
  return s || fallback;
}

export function supplementalLessonId(title, slot) {
  return `SUP-${slugify(title, 'lesson')}-${sha(`${slot}|course`, 8)}`;
}

function buildSupplementalLesson(cur, { lessonId, anchorLectureId, position, payload }) {
  const conceptIds = [...payload.concept_ids];
  const tiers = conceptIds.map((id) => cur.graph.get(id)?.tier).filter((t) => Number.isFinite(t));
  const expected_tier = tiers.length ? Math.min(5, Math.max(1, Math.round(Math.min(...tiers)))) : 1;
  const conceptSet = new Set(conceptIds);
  const assumes = [...new Set(conceptIds.flatMap((id) => cur.graph.get(id)?.prerequisites || []).filter((p) => !conceptSet.has(p) && cur.graph.has(p)))];
  const objectives = (payload.objectives || []).map((text, i) => ({
    objective_id: `${lessonId}.O${i + 1}`,
    text,
    concept_ids: conceptIds,
  }));
  const quizSeg = new Map();
  const segments = payload.segments.map((s) => {
    const segId = `${lessonId}.${s.segment_id}`;
    if (s.kind === 'quiz') {
      for (const qid of s.content.quiz_ids || []) if (!quizSeg.has(qid)) quizSeg.set(qid, segId);
    }
    return {
      segment_id: segId,
      title: s.title,
      kind: s.kind,
      start_min: s.start_min,
      duration_min: s.duration_min,
      tier: expected_tier,
      objective_ids: (s.objective_indices || []).map((idx) => objectives[idx]?.objective_id).filter(Boolean),
      concept_ids: [...s.concept_ids],
      content: structuredClone(s.content),
      tutor_context: s.tutor_context || '',
    };
  });
  const quizzes = (payload.quizzes || []).map((q) => {
    const out = {
      quiz_id: q.quiz_id,
      band: q.band || 'remedial',
      type: q.type || 'mcq',
      prompt: q.prompt,
      explanation: q.explanation,
      concept_ids: [...(q.concept_ids || conceptIds)],
      segment_id: quizSeg.get(q.quiz_id) || null,
    };
    if (out.type === 'numeric') {
      out.answer = q.answer;
      out.tolerance = q.tolerance || 0;
    } else {
      out.choices = [...q.choices];
      out.answer_index = q.answer_index;
    }
    return out;
  });
  return {
    schema_version: 1,
    lecture_id: lessonId,
    content_rev: 1,
    kind: 'supplemental',
    authoritative_base: false,
    status: 'full',
    anchor_lecture_id: anchorLectureId,
    position,
    title: payload.title,
    subtitle: payload.subtitle || '',
    summary: payload.reason_md,
    reason_md: payload.reason_md,
    duration_min: payload.est_min,
    expected_tier,
    objectives,
    teaches: [],
    reviews: conceptIds,
    assumes,
    segments,
    resources: (payload.resources || []).map((r) => ({ ...r })),
    exercises: (payload.exercises || []).map((e) => ({ ...e })),
    quizzes,
    media: [],
  };
}

export function emptyOverlay(cur, lectureId) {
  const meta = cur.baseMeta(lectureId);
  const lecture = cur.lecture(lectureId);
  return {
    schema_version: 1, lecture_id: lectureId, base_version: meta.base_version, base_sha256: meta.base_sha256,
    revision: 0, updated_at: '',
    time_budget: { base_min: lecture.duration_min, added_min: 0, cap_min: cur.policy.overlay_cap_min, overflow_op_ids: [] },
    ops: [],
  };
}

export function syncBudget(cur, overlay) {
  const lecture = cur.lecture(overlay.lecture_id);
  overlay.time_budget = {
    base_min: lecture ? lecture.duration_min : 120,
    added_min: overlayMinutes(overlay),
    cap_min: cur.policy.overlay_cap_min,
    overflow_op_ids: overlay.ops.filter((o) => o.status === 'overflow').map((o) => o.op_id),
  };
}

/**
 * Re-points an overlay at the current base. Ops whose base segment vanished
 * are preserved as `orphaned`; anchors are never guessed.
 * @return {boolean} whether the overlay changed.
 */
export function rebaseOverlay(cur, overlay) {
  const meta = cur.baseMeta(overlay.lecture_id);
  if (!meta || overlay.base_sha256 === meta.base_sha256) return false;
  for (const op of overlay.ops) {
    const seg = op.anchor && op.anchor.segment_id;
    if (seg && !cur.segment(overlay.lecture_id, seg) && (op.status === 'active' || op.status === 'completed')) {
      op.prior_status = op.status;
      op.status = 'orphaned';
    }
  }
  overlay.base_version = meta.base_version;
  overlay.base_sha256 = meta.base_sha256;
  overlay.revision += 1;
  syncBudget(cur, overlay);
  return true;
}

/** Mastery with evidence, or null when the concept has none (use the prior). */
export function evidenceMastery(state, conceptId) {
  const e = state.concept_mastery[conceptId];
  return e && e.evidence_count > 0 && Number.isFinite(e.mastery) ? e.mastery : null;
}

export function masteryOf(state, cur, conceptId) {
  const m = evidenceMastery(state, conceptId);
  return m === null ? cur.policy.mastery_prior : m;
}

export function progressOf(state, lectureId) {
  const p = (state.lecture_progress[lectureId] ??= {});
  p.status ??= 'not_started';
  p.segments_done ??= [];
  p.segments_visited ??= [];
  for (const key of ['exercises', 'quizzes']) {
    if (!p[key] || Object.getPrototypeOf(p[key]) !== null) p[key] = Object.assign(Object.create(null), p[key]);
  }
  p.overlay_added_min ??= 0;
  return p;
}

function conceptEntry(draft, conceptId) {
  const cm = draft.state.concept_mastery;
  cm[conceptId] ??= {
    mastery: draft.cur.policy.mastery_prior, evidence_count: 0, consecutive_correct: 0, status: 'unknown',
    open_gap_ids: [], last_evidence_at: null,
  };
  return cm[conceptId];
}

function refreshConcept(draft, conceptId) {
  const { state, cur } = draft;
  const entry = conceptEntry(draft, conceptId);
  const open = Object.values(state.gaps).filter((g) => g.concept_id === conceptId && (g.status === 'open' || g.status === 'remediating'));
  entry.open_gap_ids = open.map((g) => g.gap_id);
  const th = cur.policy.status_thresholds;
  if (open.some((g) => g.status === 'open')) entry.status = 'gap_open';
  else if (open.length) entry.status = 'remediating';
  else if (entry.evidence_count === 0) entry.status = 'unknown';
  else if (entry.mastery >= th.mastered) entry.status = 'mastered';
  else if (entry.mastery >= th.proficient) entry.status = 'proficient';
  else entry.status = 'developing';
  // Severe open gaps switch the learner to a remedial pace until they close.
  const severe = Object.values(state.gaps).some((g) => g.severity === 'severe' && (g.status === 'open' || g.status === 'remediating'));
  state.pace = { ...(state.pace || {}), mode: severe ? 'remedial' : 'standard' };
}

function findOp(draft, lectureId, opId) {
  const ov = draft.peek(lectureId);
  return { ov, op: ov ? ov.ops.find((o) => o.op_id === opId) : null };
}

/** Bumps an overlay after any change and keeps derived budget fields in sync. */
function touchOverlay(draft, ov) {
  ov.revision += 1;
  ov.updated_at = draft.now;
  syncBudget(draft.cur, ov);
  progressOf(draft.state, ov.lecture_id).overlay_added_min = ov.time_budget.added_min;
  draft.mark(ov.lecture_id);
}

function setOp(draft, ov, op, status, extra = {}) {
  op.status = status;
  op.updated_at = draft.now;
  Object.assign(op, extra);
  touchOverlay(draft, ov);
}

function dropReview(state, opId) {
  state.review_queue = state.review_queue.filter((r) => r.op_id !== opId);
}

function queueReview(state, op, lectureId) {
  if (op.type !== 'add_warmup_review' && op.type !== 'add_prereq_gate') return;
  dropReview(state, op.op_id);
  state.review_queue.push({
    concept_id: op.origin.concept_id, due_lecture_id: lectureId, gap_id: op.origin.gap_id,
    op_id: op.op_id, kind: op.type,
  });
}

function gapSeverity(gap) {
  let best = 'on_level';
  for (const e of Object.values(gap.evidence)) if (severityRank(e.severity) > severityRank(best)) best = e.severity;
  return best;
}

function opTitle(op) {
  const p = op.payload || {};
  return p.title || p.prompt || p.note_md || p.reason_md || op.type;
}

/**
 * Op identity for de-duplication: (target lecture, type, concept, quiz). Ops
 * that are not about a concept (notes, resources) are scoped to the question.
 */
function withSlots(ops, question) {
  const counts = new Map();
  return ops.map((op) => {
    const concept = op.payload.concept_id || '-';
    let slot;
    if (op.type === 'insert_pop_question') {
      const authored = op.payload.quiz_id && draftSafeAuthored(op.payload.quiz_id);
      if (authored) slot = `${concept}|${op.lecture_id}|${op.type}|${op.payload.quiz_id}`;
      else {
        const key = `${question.question_id}|pop`;
        const n = counts.get(key) || 0;
        counts.set(key, n + 1);
        slot = `${concept}|${op.lecture_id}|${op.type}|${question.question_id}#${n}`;
      }
    } else if (CONCEPT_SCOPED.includes(op.type) && op.payload.concept_id) {
      slot = `${concept}|${op.lecture_id}|${op.type}`;
    } else {
      const key = `${op.lecture_id}|${op.type}`;
      const n = counts.get(key) || 0;
      counts.set(key, n + 1);
      slot = `${question.question_id}|${op.lecture_id}|${op.type}|${n}`;
    }
    return { ...op, slot };
  });
}

// Authored remedial question ids look like `<concept_id>.RQn`.
function draftSafeAuthored(quizId) {
  return /^[a-z]+\.[a-z0-9_]+\.RQ[0-9]+$/.test(quizId);
}

function noteRef(question, ref, action) {
  question.op_refs ??= [];
  const hit = question.op_refs.find((r) => r.op_id === ref.op_id);
  if (hit) {
    if (hit.action === 'kept') hit.action = action;
    return;
  }
  question.op_refs.push({
    lecture_id: ref.lecture_id, op_id: ref.op_id, type: ref.type, slot: ref.slot, action,
    ...(ref.lesson_id ? { lesson_id: ref.lesson_id } : {}),
  });
}

// An activity id is local to one version of a tutor-authored document. Include
// referenced activities in a segment's fingerprint, not just their stable ids.
function lessonFingerprints(lesson) {
  const digest = (item) => createHash('sha256').update(JSON.stringify(item)).digest('hex');
  const quizzes = new Map((lesson?.quizzes || []).map((q) => [q.quiz_id, digest(q)]));
  const exercises = new Map((lesson?.exercises || []).map((e) => [e.exercise_id, digest(e)]));
  const segments = new Map((lesson?.segments || []).map((s) => [s.segment_id, digest([
    s, exercises.get(s.content.exercise_id), (s.content.quiz_ids || []).map((id) => quizzes.get(id)),
  ])]));
  return { quizzes, exercises, segments };
}

function retainUnchangedProgress(state, previous, lesson) {
  const id = lesson.lecture_id;
  if (!state.lecture_progress[id]) return;
  const progress = progressOf(state, id);
  const before = lessonFingerprints(previous);
  const after = lessonFingerprints(lesson);
  const unchanged = (kind, key) => after[kind].has(key) && before[kind].get(key) === after[kind].get(key);
  for (const kind of ['quizzes', 'exercises']) {
    for (const key of Object.keys(progress[kind])) if (!unchanged(kind, key)) delete progress[kind][key];
  }
  progress.segments_done = progress.segments_done.filter((key) => unchanged('segments', key));
  if (Array.isArray(progress.segments_visited)) {
    progress.segments_visited = progress.segments_visited.filter((key) => unchanged('segments', key));
  }
  if (state.current.lecture_id === id && !after.segments.has(state.current.segment_id)) state.current.segment_id = null;
}

/**
 * Upserts course-level supplemental lessons (`insert_lesson`) into
 * `course.overlay.json` and writes each full playable JSON under
 * `overlays/<series_id>/lessons/<lesson_id>.json`. Active slots are updated
 * in place (reusing `lesson_id`); completed/dismissed learner decisions are
 * preserved; new lessons past `MAX_ACTIVE_SUPPLEMENTAL` are skipped explicitly.
 */
function upsertSupplementalLessons(draft, { gap, question, ops, stage, record }) {
  const { cur, state, now } = draft;
  const res = { added: [], updated: [], kept: [], skipped: [] };
  if (!ops.length) return res;
  const co = draft.peekCourseOverlay();
  for (const op of ops) {
    const primaryConcept = op.payload.concept_ids[0];
    const slot = `${primaryConcept}|${op.lecture_id}|insert_lesson`;
    const existing = co.lessons.find((l) => l.slot === slot || (l.anchor_lecture_id === op.lecture_id && l.concept_ids?.[0] === primaryConcept));
    if (existing) {
      const ref = {
        lecture_id: op.lecture_id, op_id: existing.op_id, type: 'insert_lesson', slot,
        concept_id: primaryConcept, lesson_id: existing.lesson_id, position: op.anchor.position,
      };
      linkOp(gap, op.lecture_id, existing.op_id);
      if (existing.status === 'active') {
        const lessonDoc = buildSupplementalLesson(cur, {
          lessonId: existing.lesson_id, anchorLectureId: op.lecture_id, position: op.anchor.position, payload: op.payload,
        });
        const previous = draft.loadLesson(existing.lesson_id);
        lessonDoc.content_rev = (existing.content_rev ?? previous?.content_rev ?? 1) + 1;
        existing.content_rev = lessonDoc.content_rev;
        retainUnchangedProgress(state, previous, lessonDoc);
        existing.position = op.anchor.position;
        existing.title = op.payload.title;
        existing.subtitle = op.payload.subtitle || '';
        existing.est_min = op.payload.est_min;
        existing.reason_md = op.payload.reason_md;
        existing.concept_ids = [...op.payload.concept_ids];
        existing.origin = {
          gap_id: gap ? gap.gap_id : (existing.origin?.gap_id ?? null),
          question_id: question.question_id,
          source_lecture_id: question.lecture_id,
          concept_id: primaryConcept,
          severity: record ? record.severity : (existing.origin?.severity || 'on_level'),
          stage,
        };
        existing.updated_at = now;
        co.revision += 1;
        co.updated_at = now;
        draft.putLesson(existing.lesson_id, lessonDoc);
        draft.markCourseOverlay();
        draft.emit('supplemental_lesson_updated', {
          lecture_id: question.lecture_id, gap_id: existing.origin.gap_id, op_id: existing.op_id,
          lesson_id: existing.lesson_id, anchor_lecture_id: existing.anchor_lecture_id,
          position: existing.position, est_min: existing.est_min, title: existing.title,
          concept_ids: existing.concept_ids, source: SOURCE_OF[stage],
        }, `sup_update|${existing.lesson_id}|${question.question_id}`);
        res.updated.push(ref);
        noteRef(question, ref, 'updated');
      } else {
        res.kept.push({ ...ref, status: existing.status });
        noteRef(question, ref, 'kept');
      }
      continue;
    }
    const activeCount = co.lessons.filter((l) => l.status === 'active' && cur.hasLecture(l.anchor_lecture_id)).length;
    if (activeCount >= MAX_ACTIVE_SUPPLEMENTAL) {
      res.skipped.push({ lecture_id: op.lecture_id, type: 'insert_lesson', reason: 'supplemental_cap_reached' });
      continue;
    }
    const lessonId = supplementalLessonId(op.payload.title, slot);
    if (!LESSON_ID_RE.test(lessonId)) throw new ApiError(500, 'invalid_lesson_id');
    const opId = `OP-${sha(`${slot}|course`)}`;
    const lessonDoc = buildSupplementalLesson(cur, {
      lessonId, anchorLectureId: op.lecture_id, position: op.anchor.position, payload: op.payload,
    });
    const origin = {
      gap_id: gap ? gap.gap_id : null,
      question_id: question.question_id,
      source_lecture_id: question.lecture_id,
      concept_id: primaryConcept,
      severity: record ? record.severity : 'on_level',
      stage,
    };
    co.lessons.push({
      lesson_id: lessonId,
      op_id: opId,
      slot,
      origin,
      anchor_lecture_id: op.lecture_id,
      content_rev: lessonDoc.content_rev,
      position: op.anchor.position,
      status: 'active',
      title: op.payload.title,
      subtitle: op.payload.subtitle || '',
      est_min: op.payload.est_min,
      reason_md: op.payload.reason_md,
      concept_ids: [...op.payload.concept_ids],
      created_at: now,
      updated_at: now,
    });
    co.revision += 1;
    co.updated_at = now;
    state.counters.next_op_seq += 1;
    draft.putLesson(lessonId, lessonDoc);
    draft.markCourseOverlay();
    linkOp(gap, op.lecture_id, opId);
    const ref = {
      lecture_id: op.lecture_id, op_id: opId, type: 'insert_lesson', slot,
      concept_id: primaryConcept, lesson_id: lessonId, position: op.anchor.position,
    };
    draft.emit('supplemental_lesson_added', {
      lecture_id: question.lecture_id, gap_id: origin.gap_id, op_id: opId,
      lesson_id: lessonId, anchor_lecture_id: op.lecture_id,
      position: op.anchor.position, est_min: op.payload.est_min, title: op.payload.title,
      concept_ids: [...op.payload.concept_ids], source: SOURCE_OF[stage],
    }, `sup_add|${lessonId}|${question.question_id}`);
    res.added.push(ref);
    noteRef(question, ref, 'added');
  }
  return res;
}

/**
 * Upserts proposal-shaped ops into their target overlays by identity.
 * Completed and learner-dismissed ops are preserved; a tutor op replaces an
 * active graph-backed op in place; an op that would exceed the per-lecture
 * cap is stored with status `overflow` (offered as a bridge session), never
 * silently dropped.
 */
function upsertOps(draft, { gap, question, ops, stage, record }) {
  const { state, cur, now } = draft;
  const cap = cur.policy.overlay_cap_min;
  const res = { added: [], updated: [], kept: [], overflow: [] };
  for (const op of ops) {
    const ov = draft.peek(op.lecture_id);
    const opStage = op.stage || stage;
    // Imported courses may have no authored checks for a local gate.
    if (op.type === 'add_prereq_gate' && !op.payload.quiz_ids?.length) continue;
    const existing = ov.ops.find((o) => o.slot === op.slot);
    // A tutor withdrawal is specific to the original question, not a learner
    // preference. Reuse its identity, but charge the new op against today's cap.
    const replace = existing?.status === 'dismissed' && existing.dismissed_reason === 'superseded_by_tutor' &&
      existing.origin.question_id !== question.question_id;
    const ref = { lecture_id: op.lecture_id, op_id: null, type: op.type, slot: op.slot, concept_id: op.payload.concept_id || null };
    if (existing && !replace) {
      ref.op_id = existing.op_id;
      linkOp(gap, op.lecture_id, existing.op_id);
      if (existing.status === 'active' && existing.origin.stage === 'local' && opStage !== 'local') {
        existing.payload = op.payload;
        existing.anchor = op.anchor;
        const grow = op.est_min - existing.est_min;
        if (grow <= 0 || overlayMinutes(ov) + grow <= cap) existing.est_min = op.est_min;
        existing.origin.stage = opStage;
        existing.updated_at = now;
        touchOverlay(draft, ov);
        draft.emit('overlay_op_applied', {
          lecture_id: question.lecture_id, gap_id: existing.origin.gap_id, op_id: existing.op_id,
          target_lecture_id: op.lecture_id, op_type: op.type, est_min: existing.est_min,
          source: SOURCE_OF[opStage], supersedes: 'local_heuristic', title: opTitle(op),
        }, `apply|${existing.op_id}|${opStage}|${question.question_id}`);
        res.updated.push(ref);
        noteRef(question, ref, 'updated');
      } else {
        res.kept.push({ ...ref, status: existing.status });
        noteRef(question, ref, 'kept');
      }
      continue;
    }
    const origin = {
      gap_id: gap ? gap.gap_id : null, question_id: question.question_id, source_lecture_id: question.lecture_id,
      concept_id: op.payload.concept_id || (record && record.concept_id) || null,
      severity: record ? record.severity : 'on_level', stage: opStage,
    };
    const opId = `OP-${sha(`${op.slot}|${op.lecture_id}`)}`;
    ref.op_id = opId;
    const fits = !(op.est_min > 0 && overlayMinutes(ov) + op.est_min > cap);
    const next = {
      op_id: opId, seq: existing?.seq ?? (ov.ops.reduce((m, o) => Math.max(m, o.seq), 0) + 1),
      created_at: existing?.created_at || now, updated_at: now, origin, slot: op.slot, type: op.type,
      generation: existing ? (existing.generation || 0) + 1 : 0,
      anchor: op.anchor, status: fits ? 'active' : 'overflow', est_min: op.est_min, payload: op.payload,
    };
    if (existing) {
      ov.ops[ov.ops.indexOf(existing)] = next;
    } else {
      state.counters.next_op_seq += 1;
      ov.ops.push(next);
    }
    touchOverlay(draft, ov);
    linkOp(gap, op.lecture_id, opId);
    if (fits) queueReview(state, next, op.lecture_id);
    draft.emit('overlay_op_applied', {
      lecture_id: question.lecture_id, gap_id: origin.gap_id, op_id: opId, target_lecture_id: op.lecture_id,
      op_type: op.type, est_min: op.est_min, source: SOURCE_OF[opStage], anchor: op.anchor, title: opTitle(op),
      ...(fits ? {} : { status: 'overflow', cap_min: cap }),
    }, `apply|${opId}|${opStage}|${question.question_id}`);
    (fits ? res.added : res.overflow).push(ref);
    noteRef(question, ref, 'added');
  }
  return res;
}

function linkOp(gap, lectureId, opId) {
  if (!gap || gap.op_ids.includes(opId)) return;
  gap.op_ids.push(opId);
  gap.op_refs.push({ lecture_id: lectureId, op_id: opId });
}

function joinParts(parts) {
  if (parts.length <= 1) return parts.join('');
  if (parts.length === 2) return `${parts[0]} & ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')} & ${parts[parts.length - 1]}`;
}

function hasActiveBridge(res) {
  return res.kept.some((r) => r.status === 'active' && REMEDIAL_TYPES.includes(r.type));
}

/** Human summary for the live-refresh toast, e.g. "a remedial bridge for Jacobian matrix & 2 pop questions". */
export function summarizeOps(cur, refs, conceptId) {
  const of = (t) => refs.filter((r) => r.type === t);
  const title = (cid) => (cid && cur.graph.get(cid) ? cur.graph.get(cid).title : 'this topic');
  const lectures = (t) => [...new Set(of(t).map((r) => r.lecture_id))].join(', ');
  const parts = [];
  if (of('insert_bridge_card').length) parts.push(`a remedial bridge for ${title(conceptId)}`);
  const pops = of('insert_pop_question').length;
  if (pops) parts.push(`${pops} pop question${pops === 1 ? '' : 's'}`);
  if (of('add_prereq_gate').length) parts.push(`a prerequisite check in ${lectures('add_prereq_gate')}`);
  if (of('add_warmup_review').length) parts.push(`a warm-up review in ${lectures('add_warmup_review')}`);
  if (of('insert_stretch_card').length) parts.push(`a stretch card for ${title(conceptId)}`);
  const lessons = of('insert_lesson');
  if (lessons.length) parts.push(`${lessons.length === 1 ? 'a supplemental lesson' : `${lessons.length} supplemental lessons`} anchored to ${lectures('insert_lesson')}`);
  const res = of('insert_resource').length;
  if (res) parts.push(`${res} resource${res === 1 ? '' : 's'}`);
  if (of('annotate_segment').length) parts.push('a segment note');
  if (of('suggest_skip').length) parts.push('a skip suggestion');
  return joinParts(parts);
}

// ---------------------------------------------------------------------------
// Evidence and gaps
// ---------------------------------------------------------------------------

/**
 * The checkpoint before each pending observation lets a late proposal insert,
 * replace or remove evidence in ask order, even when timestamps tie. Replaying
 * only the affected suffix preserves EMA rounding and correct-answer streaks.
 * Keep the log private and fold away history older than the oldest open ask.
 */
function recordObservation(draft, cid, observation, remove = false) {
  const { state, cur } = draft;
  const entry = conceptEntry(draft, cid);
  const logs = (state.mastery_replay ??= {});
  const log = (logs[cid] ??= []);
  const index = log.findIndex((o) => o.seq >= observation.seq);
  const start = index < 0 ? log.length : index;
  if (index >= 0) Object.assign(entry, log[index].before);
  if (observation.question_id && log[start]?.question_id === observation.question_id) log.splice(start, 1);
  if (!remove) log.splice(start, 0, observation);
  for (let i = start; i < log.length; ++i) {
    const o = log[i];
    const { mastery, evidence_count, consecutive_correct, last_evidence_at } = entry;
    o.before = { mastery, evidence_count, consecutive_correct, last_evidence_at };
    entry.mastery = updateMastery(cur.policy, mastery, o.target, o.weight, o.alpha ?? null);
    entry.evidence_count++;
    entry.consecutive_correct = o.target === 1 ? consecutive_correct + 1 : 0;
    entry.last_evidence_at = o.at;
    const q = o.question_id && state.questions[o.question_id];
    if (q) q.evidence = { concept_id: cid, mastery_before: mastery, mastery_after: entry.mastery };
  }
  let oldest = Infinity;
  for (const q of Object.values(state.questions)) {
    if (q.status === 'pending_tutor' || q.status === 'invalid_proposal') {
      oldest = Math.min(oldest, q.observation_seq ?? Infinity);
    }
  }
  const keep = log.findIndex((o) => o.seq >= oldest);
  if (keep < 0) delete logs[cid];
  else if (keep > 0) log.splice(0, keep);
  refreshConcept(draft, cid);
}

/**
 * Rebuilds a concept of a merged state from what two devices last shared plus
 * what each saw since, oldest first; each observation's `seq` must rise.
 */
export function replayConcept(cur, state, concept, shared, since, nowIso) {
  const draft = { state, cur, now: nowIso, emit() { state.counters.next_event_seq++; }, change() {} };
  if (shared === undefined) delete state.concept_mastery[concept];
  else state.concept_mastery[concept] = structuredClone(shared);
  if (state.mastery_replay) delete state.mastery_replay[concept];
  for (const observation of since) recordObservation(draft, concept, observation);
  for (const gap of Object.values(state.gaps)) {
    if (gap.concept_id === concept) maybeResolveGap(draft, gap, gap.first_lecture_id || '');
  }
  refreshConcept(draft, concept);
}

function masteryBeforeQuestion(state, question, cid) {
  if (!cid) return null;
  const checkpoint = state.mastery_replay?.[cid]?.find((o) => o.seq >= question.observation_seq)?.before;
  if (checkpoint) return checkpoint.evidence_count ? checkpoint.mastery : null;
  if (question.evidence?.concept_id === cid) return question.evidence.mastery_before;
  return evidenceMastery(state, cid);
}

/** Removes a question from its gap; a gap with no evidence left is dismissed with its ops. */
function detachFromGap(draft, question, reason) {
  const { state, now } = draft;
  const gap = question.gap_id ? state.gaps[question.gap_id] : null;
  question.gap_id = null;
  const dismissed = [];
  if (!gap) return dismissed;
  gap.question_ids = gap.question_ids.filter((q) => q !== question.question_id);
  delete gap.evidence[question.question_id];
  gap.updated_at = now;
  if (gap.question_ids.length) {
    gap.severity = gapSeverity(gap);
  } else {
    gap.status = 'dismissed';
    gap.dismissed_reason = reason;
    for (const ref of gap.op_refs) {
      const { ov, op } = findOp(draft, ref.lecture_id, ref.op_id);
      if (!op || op.origin.gap_id !== gap.gap_id || (op.status !== 'active' && op.status !== 'overflow')) continue;
      setOp(draft, ov, op, 'dismissed', { dismissed_reason: reason });
      dropReview(state, op.op_id);
      draft.emit('op_dismissed', {
        lecture_id: question.lecture_id, gap_id: gap.gap_id, op_id: op.op_id, target_lecture_id: ref.lecture_id, reason,
      }, `dismiss|${op.op_id}|${reason}|${question.question_id}`);
      dismissed.push({ lecture_id: ref.lecture_id, op_id: op.op_id, type: op.type });
    }
  }
  refreshConcept(draft, gap.concept_id);
  return dismissed;
}

function reopenGap(draft, gap, question) {
  const { state } = draft;
  gap.status = 'open';
  gap.resolved_at = null;
  gap.reopened_count += 1;
  for (const ref of gap.op_refs) {
    const { ov, op } = findOp(draft, ref.lecture_id, ref.op_id);
    if (!op || op.status !== 'completed' || !REMEDIAL_TYPES.includes(op.type)) continue;
    op.generation = (op.generation || 0) + 1;
    delete op.completed_at;
    setOp(draft, ov, op, 'active');
    queueReview(state, op, ref.lecture_id);
    draft.emit('op_restored', {
      lecture_id: question.lecture_id, gap_id: gap.gap_id, op_id: op.op_id, target_lecture_id: ref.lecture_id, reason: 'recurrence',
    }, `restore|${op.op_id}|${question.question_id}`);
  }
}

/**
 * Attaches a question to the single gap record of its concept: created,
 * advanced, or reopened (reactivating its completed bridge, not copying it).
 */
function attachToGap(draft, question, record, stage) {
  const { state, now } = draft;
  const cid = record.concept_id;
  let gap = Object.values(state.gaps).find((g) => g.concept_id === cid && g.status !== 'dismissed');
  let action = 'advanced';
  if (!gap) {
    gap = {
      gap_id: `G-${sha(`${cid}|${question.question_id}`)}`, concept_id: cid, status: 'open', severity: record.severity,
      first_lecture_id: question.lecture_id, first_segment_id: question.context.segment_id,
      question_ids: [], op_ids: [], op_refs: [], evidence: {}, opened_at: now, updated_at: now, resolved_at: null,
      reopened_count: 0,
    };
    state.gaps[gap.gap_id] = gap;
    state.counters.next_gap_seq += 1;
    action = 'created';
  }
  const already = gap.question_ids.includes(question.question_id);
  if (!already) {
    gap.question_ids.push(question.question_id);
    if (gap.status === 'resolved') {
      action = 'reopened';
      reopenGap(draft, gap, question);
    }
  } else {
    action = 'revised';
  }
  gap.evidence[question.question_id] = { stage, lecture_id: question.lecture_id, segment_id: question.context.segment_id, ...record };
  gap.severity = gapSeverity(gap);
  gap.updated_at = now;
  question.gap_id = gap.gap_id;
  refreshConcept(draft, cid);
  return { gap, action };
}

/**
 * Applies one classification of one question (either stage, or a missed
 * diagnostic): mastery evidence, gap membership and the overlay ops it
 * warrants, retiring what an earlier stage injected and no longer applies.
 *
 * @return {{gap: ?Object, action: ?string, res: Object, retired: Array<Object>}}
 */
function applyClassification(draft, question, { record, ops, stage, countEvidence = true, falsePositive = false }) {
  const { state } = draft;
  const cid = record.concept_id;
  const previous = question.evidence?.concept_id;
  const wasEligible = cid && state.concept_mastery[cid] && meetsResolution(draft, state.concept_mastery[cid]);
  const wantEvidence = countEvidence && !falsePositive && Boolean(cid) && record.relation !== 'taught' && record.relation !== 'future';
  const observation = {
    question_id: question.question_id, seq: question.observation_seq ?? state.version + 1,
    at: question.asked_at, target: 0, weight: record.probe_weight,
  };
  if (previous && !question.observation_seq) {
    // Pre-log snapshots have only the original before/after pair. Restore it
    // only when still current; never double-count a legacy ask on confirmation.
    const entry = conceptEntry(draft, previous);
    if (entry.last_evidence_at === question.asked_at && entry.mastery === question.evidence.mastery_after) {
      entry.mastery = question.evidence.mastery_before;
      entry.evidence_count = Math.max(0, entry.evidence_count - 1);
      entry.last_evidence_at = null;
      question.evidence = null;
      refreshConcept(draft, previous);
    }
  } else if (previous && (!wantEvidence || previous !== cid)) {
    recordObservation(draft, previous, observation, true);
    question.evidence = null;
  }
  if (wantEvidence && (question.observation_seq || question.evidence?.concept_id !== cid)) {
    recordObservation(draft, cid, observation);
  }

  const isGap = isGapSeverity(record.severity);
  const prior = question.gap_id ? draft.state.gaps[question.gap_id] : null;
  const retired = [];
  if (prior && (!isGap || prior.concept_id !== cid)) retired.push(...detachFromGap(draft, question, 'superseded_by_tutor'));
  let gap = null;
  let action = null;
  if (isGap) ({ gap, action } = attachToGap(draft, question, record, stage));

  // A corrected question can restore a streak which already closes a
  // different, still-open gap, or change whether a resolution was earned.
  if (stage !== 'local') {
    for (const g of Object.values(state.gaps)) {
      if (g.concept_id !== previous && g.concept_id !== cid) continue;
      const entry = conceptEntry(draft, g.concept_id);
      if (g.status === 'resolved' && wasEligible && g === gap && !meetsResolution(draft, entry)) {
        reopenGap(draft, g, question);
        g.updated_at = draft.now;
        refreshConcept(draft, cid);
      } else {
        maybeResolveGap(draft, g, question.lecture_id);
      }
    }
  }

  const slotted = withSlots(ops, question);
  const wanted = new Set(slotted.map((o) => o.slot));
  // Retire what this question injected at an earlier stage and is no longer
  // warranted, unless other questions still rely on the same gap.
  for (const ref of question.op_refs || []) {
    if (ref.action !== 'added' || wanted.has(ref.slot)) continue;
    const { ov, op } = findOp(draft, ref.lecture_id, ref.op_id);
    if (!op || op.origin.stage !== 'local' || (op.status !== 'active' && op.status !== 'overflow')) continue;
    const owner = op.origin.gap_id ? draft.state.gaps[op.origin.gap_id] : null;
    if (owner && owner.status !== 'dismissed' && owner.question_ids.some((q) => q !== question.question_id)) continue;
    setOp(draft, ov, op, 'dismissed', { dismissed_reason: 'superseded_by_tutor' });
    dropReview(draft.state, op.op_id);
    draft.emit('op_dismissed', {
      lecture_id: question.lecture_id, gap_id: op.origin.gap_id, op_id: op.op_id, target_lecture_id: ref.lecture_id,
      reason: 'superseded_by_tutor',
    }, `dismiss|${op.op_id}|superseded_by_tutor|${question.question_id}`);
    retired.push({ lecture_id: ref.lecture_id, op_id: op.op_id, type: op.type });
  }
  const res = upsertOps(draft, { gap, question, ops: slotted, stage, record });
  return { gap, action, res, retired };
}

// ---------------------------------------------------------------------------
// Reducers
// ---------------------------------------------------------------------------

function classificationFields(record) {
  return {
    primary_concept_id: record.concept_id, probe: record.probe, t_lec: record.t_lec, t_q: record.t_q,
    contrast_delta: record.contrast_delta, relation: record.relation, depth: record.depth,
    probe_weight: record.probe_weight, mastery_before: record.mastery_before, gap_score: record.gap_score,
    severity: record.severity,
  };
}

function masteryAfter(draft, conceptId) {
  return conceptId ? { [conceptId]: conceptEntry(draft, conceptId).mastery } : {};
}

/**
 * Stage 1: records the immediate local analysis of a freshly asked question
 * and commits whatever the policy plans for it (bridge and checks for a gap,
 * a stretch card, or a deferred warm-up), labelled as the local heuristic.
 */
export function applyLocalAnalysis(draft, question, analysis) {
  const { cur } = draft;
  question.observation_seq = draft.state.version + 1;
  const p = analysis.primary;
  const record = analysis.record;
  question.local = {
    probe: analysis.probe, clear: analysis.clear, actionable: analysis.actionable,
    record, title: p ? p.title : null, confidence: p ? p.confidence : null, matched: p ? p.matched : null,
    candidates: analysis.candidates.slice(0, 5).map((c) => ({
      concept_id: c.concept_id, title: c.title, t_q: c.t_q, relation: c.relation, contrast_delta: c.contrast_delta,
      severity: c.severity, gap_score: c.gap_score, confidence: c.confidence, matched: c.matched,
    })),
    frontier_concept_ids: analysis.plan.frontier, gap_id: null, summary: '',
  };
  if (!analysis.clear || !p) return question.local;
  const { gap, res } = applyClassification(draft, question, {
    record, ops: analysis.actionable ? analysis.plan.ops : [], stage: 'local',
  });
  const applied = [...res.added, ...res.updated];
  if (gap) {
    question.local.gap_id = gap.gap_id;
    draft.emit('gap_detected', {
      lecture_id: question.lecture_id, question_id: question.question_id, gap_id: gap.gap_id,
      source: 'local_heuristic', segment_id: question.context.segment_id,
      detected_concepts: analysis.candidates.slice(0, 5).map((c) => ({ concept_id: c.concept_id, probe: analysis.probe, confidence: c.confidence })),
      frontier_concept_ids: analysis.plan.frontier,
      op_ids: [...applied, ...res.kept, ...res.overflow].map((r) => r.op_id),
      mastery_after: masteryAfter(draft, record.concept_id), ...classificationFields(record),
    }, `gap|${question.question_id}|${record.concept_id}|local`);
  }
  const text = summarizeOps(cur, applied, record.concept_id);
  question.local.summary = text;
  if (text || gap) {
    let summary = text
      ? `Learning Studio added ${text} — tutor review pending`
      : `Logged another question about ${p.title}${hasActiveBridge(res) ? '; its bridge is already in place' : ''}`;
    if (res.overflow.length) summary += ` (${res.overflow.length} held for a bridge session: lecture is at its +${cur.policy.overlay_cap_min} min cap)`;
    draft.change({
      source: 'local', kind: gap ? 'gap' : 'adjustment', notify: true, question_id: question.question_id,
      gap_id: gap ? gap.gap_id : null, summary,
    });
  }
  return question.local;
}

/**
 * Stage 2: reconciles a validated tutor proposal with the pending question.
 * The sidecar re-classifies with the tutor's concept and probe; `no_gap` or
 * `clarify` downgrades a heuristic false positive to on-level and dismisses
 * its ops. The proposal cannot add remediation the policy does not allow.
 */
export function applyProposal(draft, question, proposal, stage = 'tutor', { propositions = null } = {}) {
  const { cur, state, now } = draft;
  const primary = proposal.primary_concept_id;
  const det = primary ? proposal.detected_concepts.find((d) => d.concept_id === primary) : null;
  const hadGap = Boolean(question.gap_id);
  // Score against mastery as it was before this very question lowered it.
  const mastery = masteryBeforeQuestion(state, question, primary);
  const baseLectureId = question.anchor_lecture_id || question.lecture_id;
  const baseSegmentId = question.anchor_lecture_id ? null : question.context.segment_id;
  let record = classify(cur, {
    lecture_id: baseLectureId, segment_id: baseSegmentId, concept_id: primary,
    supplemental: question.supplemental || (question.anchor_lecture_id ? draft.loadLesson(question.lecture_id) : null),
    probe: det ? det.probe : (question.local && question.local.probe) || cur.policy.default_probe, mastery,
  });
  const derived = record.severity;
  let downgraded = null;
  if (isGapSeverity(record.severity)) {
    if (proposal.decision === 'no_gap' || proposal.decision === 'clarify') downgraded = proposal.decision;
    else if (det && det.confidence < 0.5) downgraded = 'low_confidence';
    if (downgraded) record = { ...record, severity: 'on_level' };
  }

  const allowed = ALLOWED_TYPES[record.severity] || ALLOWED_TYPES.on_level;
  const accepted = proposal.ops.filter((o) => allowed.includes(o.type));
  const skipped = proposal.ops.filter((o) => !allowed.includes(o.type))
    .map((o) => ({ lecture_id: o.lecture_id, type: o.type, reason: `not_allowed_for_${record.severity}` }));
  const inLectureAccepted = accepted.filter((o) => o.type !== 'insert_lesson');
  const lessonAccepted = accepted.filter((o) => o.type === 'insert_lesson');
  // The authored plan for the revised severity stays in place (graph-backed);
  // tailored tutor ops are upserted over it by identity.
  const plan = downgraded || !primary ? { ops: [], frontier: [] } : planOps(cur, {
    lecture_id: baseLectureId, segment_id: baseSegmentId, concept_id: primary, record,
    masteryOf: (cid) => (cid === primary ? mastery : evidenceMastery(state, cid)),
  });
  const ops = [...plan.ops.map((o) => ({ ...o, stage: 'local' })), ...inLectureAccepted];
  const { gap, res, retired } = applyClassification(draft, question, {
    record, ops, stage, falsePositive: proposal.decision === 'no_gap' || proposal.decision === 'clarify',
  });
  const sup = upsertSupplementalLessons(draft, { gap, question, ops: lessonAccepted, stage, record });
  skipped.push(...sup.skipped);

  const detectedProps = Array.isArray(proposal.detected_propositions) ? proposal.detected_propositions : [];
  const proposedProps = Array.isArray(proposal.proposed_propositions) ? proposal.proposed_propositions : [];
  if (detectedProps.length || proposedProps.length) {
    const pm = (state.proposition_mastery ??= {});
    const knownProps = buildPropositionMap(cur, propositions);
    for (const pp of proposedProps) {
      const existing = knownProps.get(pp.proposition_id) || null;
      // Never allow a tutor proposal to overwrite a course-authored proposition.
      if (existing && existing.origin === 'course') continue;
      const enriched = {
        ...structuredClone(pp),
        provenance: {
          ...(pp.provenance || {}),
          lecture_id: pp.provenance?.lecture_id || question.lecture_id,
          question_id: question.question_id,
        },
        updated_at: now,
      };
      // Preserve previously earned mastery only when claim_md and concept_id
      // are unchanged; changing the claim or concept resets to tentative/0.
      const claimOrConceptChanged = Boolean(
        existing && (enriched.claim_md !== existing.claim_md || enriched.concept_id !== existing.concept_id),
      );
      if (existing && !claimOrConceptChanged) {
        const base = Object.hasOwn(pm, enriched.proposition_id) ? pm[enriched.proposition_id] : existing;
        enriched.mastery = base.mastery;
        enriched.status = base.status;
        enriched.evidence_count = base.evidence_count;
      } else {
        enriched.status = 'tentative';
        enriched.mastery = cur.policy.mastery_prior;
        enriched.evidence_count = 0;
      }
      if (Array.isArray(draft.proposedPropositions)) draft.proposedPropositions.push(enriched);
      const pending = (state.pending_propositions ??= {});
      pending[enriched.proposition_id] = structuredClone(enriched);
      knownProps.set(enriched.proposition_id, enriched);
      pm[enriched.proposition_id] = {
        proposition_id: enriched.proposition_id,
        concept_id: enriched.concept_id,
        status: enriched.status,
        mastery: enriched.mastery,
        evidence_count: enriched.evidence_count,
        updated_at: now,
      };
      draft.touch();
    }
    for (const dp of detectedProps) {
      const known = knownProps.get(dp.proposition_id) || (Object.hasOwn(pm, dp.proposition_id) ? pm[dp.proposition_id] : null);
      if (!known) continue;
      const prev = Object.hasOwn(pm, dp.proposition_id) ? pm[dp.proposition_id] : {
        proposition_id: dp.proposition_id,
        concept_id: known.concept_id || primary || null,
        status: known.status || 'tentative',
        mastery: Number.isFinite(known.mastery) ? known.mastery : cur.policy.mastery_prior,
        evidence_count: known.evidence_count || 0,
        updated_at: now,
      };
      const safeStatus = DETECTED_PROPOSITION_STATUSES.includes(dp.status) ? dp.status : null;
      const update = applyPropositionEvidence(prev, {
        status: safeStatus,
        probe: dp.probe ?? null,
        policy: cur.policy,
      });
      if (!update.changed && !dp.misconception_note) continue;
      pm[dp.proposition_id] = {
        ...prev,
        status: update.status,
        mastery: update.mastery,
        evidence_count: update.evidence_count,
        ...(dp.probe ? { probe: dp.probe } : {}),
        ...(dp.misconception_note ? { misconception_note: dp.misconception_note } : {}),
        last_question_id: question.question_id,
        updated_at: now,
      };
      knownProps.set(dp.proposition_id, {
        ...known,
        status: update.status,
        mastery: update.mastery,
        evidence_count: update.evidence_count,
        updated_at: now,
      });
      if (update.changed && Array.isArray(draft.detectedPropositions)) {
        draft.detectedPropositions.push({ ...dp, question_id: question.question_id });
      }
      draft.touch();
    }
  }

  const applied = [...res.added, ...res.updated, ...sup.added, ...sup.updated];
  const kept = [...res.kept, ...sup.kept];
  question.tutor = {
    source: SOURCE_OF[stage], decision: proposal.decision, rationale: proposal.rationale,
    answer_summary: proposal.answer_summary, primary_concept_id: primary, confidence: det ? det.confidence : null,
    detected_concepts: proposal.detected_concepts, record, derived_severity: derived, downgraded,
    gap_id: gap ? gap.gap_id : null, applied, kept, overflow: res.overflow, retired, skipped,
    unmapped_concept: proposal.unmapped_concept, reconciled_at: now,
    ...(detectedProps.length ? { detected_propositions: detectedProps } : {}),
    ...(proposedProps.length ? { proposed_proposition_ids: proposedProps.map((p) => p.proposition_id) } : {}),
  };
  question.status = 'reconciled';
  question.proposal_errors = null;

  const opIds = (question.op_refs || []).map((r) => r.op_id);
  const common = {
    lecture_id: question.lecture_id, question_id: question.question_id, source: SOURCE_OF[stage],
    decision: proposal.decision, rationale: proposal.rationale, answer_summary: proposal.answer_summary,
    detected_concepts: proposal.detected_concepts, op_ids: opIds, ...classificationFields(record),
    ...(proposal.unmapped_concept ? { unmapped_label: proposal.unmapped_concept.label } : {}),
    ...(detectedProps.length ? { detected_propositions: detectedProps } : {}),
    ...(proposedProps.length ? { proposed_proposition_ids: proposedProps.map((p) => p.proposition_id) } : {}),
  };
  if (gap && !hadGap) {
    draft.emit('gap_detected', {
      ...common, gap_id: gap.gap_id, segment_id: question.context.segment_id,
      frontier_concept_ids: plan.frontier, mastery_after: masteryAfter(draft, primary),
    }, `gap|${question.question_id}|${primary}|${stage}`);
  } else {
    draft.emit('gap_revised', {
      ...common, ...(gap ? { gap_id: gap.gap_id } : {}), ...(downgraded ? { downgraded } : {}),
      dismissed_op_ids: retired.map((r) => r.op_id),
    }, `revise|${question.question_id}`);
  }

  const who = stage === 'import' ? 'Imported tutor proposal' : 'Tutor';
  const title = primary ? cur.graph.get(primary).title : null;
  const text = summarizeOps(cur, applied, primary);
  let summary;
  if (text) summary = `${who} added ${text}`;
  else if (gap) summary = `${who} confirmed the ${hasActiveBridge(res) ? 'bridge' : 'gap'} for ${title}`;
  else if (record.severity === 'stretch') summary = `${who}: a stretch question ahead of this lecture — no remediation needed`;
  else if (downgraded === 'clarify') summary = `${who} asked a clarifying question before deciding on a bridge`;
  else summary = `${who} reviewed your question: no prerequisite gap${title ? ` for ${title}` : ''}`;
  if (retired.length && !gap) summary += ` (${retired.length} provisional item${retired.length === 1 ? '' : 's'} removed)`;
  if (res.overflow.length) summary += ` (${res.overflow.length} held for a bridge session: lecture is at its +${cur.policy.overlay_cap_min} min cap)`;
  if (sup.skipped.length) summary += ` (${sup.skipped.length} supplemental lesson${sup.skipped.length === 1 ? '' : 's'} skipped: at the ${MAX_ACTIVE_SUPPLEMENTAL}-lesson limit)`;
  draft.change({ source: stage, kind: 'proposal', notify: true, question_id: question.question_id, gap_id: gap ? gap.gap_id : null, summary });
  return question.tutor;
}

/** Marks a pending question's proposal as invalid but recoverable. */
export function rejectProposal(draft, question, errors, sig) {
  question.status = 'invalid_proposal';
  question.proposal_sig = sig || null;
  question.proposal_errors = errors.slice(0, 20);
  draft.change({
    source: 'tutor', kind: 'proposal_rejected', notify: true, question_id: question.question_id,
    summary: 'A tutor proposal was rejected by validation; nothing was changed. It can be rewritten or imported manually.',
  });
}

function meetsResolution(draft, entry) {
  const rule = draft.cur.policy.gap_resolution;
  return entry.consecutive_correct >= rule.consecutive_correct && entry.mastery >= rule.min_mastery;
}

function maybeResolveGap(draft, gap, lectureId) {
  const { now, cur } = draft;
  if (gap.status !== 'open' && gap.status !== 'remediating') return false;
  const entry = conceptEntry(draft, gap.concept_id);
  const rule = cur.policy.gap_resolution;
  if (!meetsResolution(draft, entry)) return false;
  gap.status = 'resolved';
  gap.resolved_at = now;
  gap.updated_at = now;
  refreshConcept(draft, gap.concept_id);
  draft.emit('gap_resolved', {
    lecture_id: lectureId, gap_id: gap.gap_id, concept_id: gap.concept_id, mastery: entry.mastery,
    rule: `${rule.consecutive_correct} consecutive correct and mastery >= ${rule.min_mastery}`,
  }, `resolve|${gap.gap_id}|${gap.reopened_count}`);
  const title = cur.graph.get(gap.concept_id)?.title || gap.concept_id;
  draft.change({ source: 'learner', kind: 'gap_resolved', notify: true, gap_id: gap.gap_id, summary: `Gap closed: ${title} — checks answered correctly` });
  return true;
}

/** A missed diagnostic or gate check is treated as a definitional question at that position. */
function openGapFromMiss(draft, { lectureId, op, conceptId, masteryBefore, trigger, prompt }) {
  const { cur, state, now } = draft;
  const segmentId = op.anchor.segment_id;
  const record = classify(cur, { lecture_id: lectureId, segment_id: segmentId, concept_id: conceptId, probe: 'definitional', mastery: masteryBefore });
  const id = `D-${sha(`${opQuizKey(op)}|${conceptId}`)}`;
  const question = (state.questions[id] ??= {
    question_id: id, kind: trigger, lecture_id: lectureId,
    context: { lecture_id: lectureId, segment_id: segmentId, media_id: null, media_time_s: null },
    pin: { segment_id: segmentId }, question_text: prompt, objective: null, asked_at: now, status: 'reconciled',
    local: null, tutor: null, evidence: null, gap_id: null, op_refs: [], source_op_id: op.op_id,
  });
  const plan = planOps(cur, {
    lecture_id: lectureId, segment_id: segmentId, concept_id: conceptId, record,
    masteryOf: (cid) => evidenceMastery(state, cid),
  });
  // The wrong answer already moved mastery; do not count it twice.
  const { gap, res } = applyClassification(draft, question, { record, ops: plan.ops, stage: 'local', countEvidence: false });
  const title = cur.graph.get(conceptId).title;
  question.local = {
    probe: 'definitional', clear: true, actionable: plan.ops.length > 0, record, title, confidence: 1, matched: null,
    candidates: [], frontier_concept_ids: plan.frontier, gap_id: gap ? gap.gap_id : null, summary: '',
  };
  if (!gap) return null;
  const applied = [...res.added, ...res.updated];
  draft.emit('gap_detected', {
    lecture_id: lectureId, question_id: id, gap_id: gap.gap_id, source: 'local_heuristic', trigger,
    segment_id: segmentId, frontier_concept_ids: plan.frontier,
    op_ids: [...applied, ...res.kept, ...res.overflow].map((r) => r.op_id),
    mastery_after: masteryAfter(draft, conceptId), ...classificationFields(record),
  }, `gap|${id}|${conceptId}|local`);
  const text = summarizeOps(cur, applied, conceptId);
  question.local.summary = text;
  draft.change({
    source: 'local', kind: 'gap', notify: true, gap_id: gap.gap_id,
    summary: text ? `That check exposed a deeper gap: added ${text}` : `That check exposed a gap in ${title}${hasActiveBridge(res) ? '; its bridge is already in place' : ''}`,
  });
  return gap.gap_id;
}

/** Preserve past attempts for audit, but only grade/reveal this generation. */
export function opQuizKey(op, quizId = null) {
  const key = quizId === null ? op.op_id : `${op.op_id}:${quizId}`;
  return op.generation > 0 ? `${key}:g${op.generation}` : key;
}

/**
 * Resolves what is being answered: a base quiz, an injected pop question, or a
 * remedial question embedded in a warm-up / gate card.
 */
function resolveQuiz(draft, { lecture_id, quiz_id, op_id }) {
  const { cur } = draft;
  if (LESSON_ID_RE.test(lecture_id)) {
    if (op_id || !safeLocalId(quiz_id)) return null;
    const lesson = draft.loadLesson ? draft.loadLesson(lecture_id) : null;
    const q = lesson && Array.isArray(lesson.quizzes) ? lesson.quizzes.find((x) => x.quiz_id === quiz_id) : null;
    if (!q) return null;
    return {
      key: {
        type: q.type || 'mcq', choices: q.choices, answer_index: q.answer_index, answer: q.answer,
        tolerance: q.tolerance || 0, explanation: q.explanation || '',
        concept_ids: Array.isArray(q.concept_ids) && q.concept_ids.length ? q.concept_ids : (lesson.reviews || []),
      },
      record_id: quiz_id, op: null, ov: null, rq_id: null, supplemental: true,
    };
  }
  const base = cur.quizKey(lecture_id, quiz_id);
  if (base && !op_id) return { key: base, record_id: quiz_id, op: null, ov: null, rq_id: null };
  const ov = draft.peek(lecture_id);
  const live = (o) => o.status === 'active' || o.status === 'completed';
  const op = ov.ops.find((o) => o.op_id === (op_id || quiz_id) && live(o)) || null;
  if (!op) {
    // Allow re-answering an authored remedial question without an op_id only
    // when it is already tracked in `fsrs_cards` for this exact `lecture_id`.
    if (!op_id) {
      const hit = cur.graph.remedialQuestion(quiz_id);
      if (hit) {
        const firstIdx = typeof cur.firstTaughtIndex === 'function' ? cur.firstTaughtIndex(hit.concept_id) : -1;
        const homeLecId = firstIdx >= 0 ? cur.lectureIds[firstIdx] : (cur.lectureIds?.[0] || null);
        const trackedCard = Object.values(draft.state?.fsrs_cards || {}).find((c) => {
          if (!c || c.quiz_id !== quiz_id) return false;
          if (typeof c.lecture_id === 'string' && c.lecture_id) return c.lecture_id === lecture_id;
          return homeLecId ? lecture_id === homeLecId : false;
        });
        if (trackedCard) {
          return {
            key: { ...hit.question, tolerance: hit.question.tolerance || 0, concept_ids: [hit.concept_id] },
            record_id: `fsrs:${quiz_id}`, op: null, ov: null, rq_id: quiz_id, fsrs_tracked: true,
          };
        }
      }
    }
    return null;
  }
  if (op.type === 'insert_pop_question') {
    const p = op.payload;
    return {
      key: {
        type: p.type || 'mcq', choices: p.choices, answer_index: p.answer_index, answer: p.answer,
        tolerance: p.tolerance || 0, explanation: p.explanation || '', concept_ids: p.concept_id ? [p.concept_id] : [],
      },
      record_id: opQuizKey(op), op, ov, rq_id: p.quiz_id || null,
    };
  }
  if ((op.type === 'add_warmup_review' || op.type === 'add_prereq_gate') && (op.payload.quiz_ids || []).includes(quiz_id)) {
    const hit = cur.graph.remedialQuestion(quiz_id);
    if (!hit) return null;
    return {
      key: { ...hit.question, tolerance: hit.question.tolerance || 0, concept_ids: [hit.concept_id] },
      record_id: opQuizKey(op, quiz_id), op, ov, rq_id: quiz_id,
    };
  }
  return null;
}

function normalizeConfidence(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !CONFIDENCE_LEVELS.includes(raw)) {
    throw new ApiError(400, 'invalid_confidence');
  }
  return raw;
}

function normalizeReasoning(raw) {
  if (raw === undefined || raw === null) return null;
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) {
    throw new ApiError(400, 'invalid_reasoning');
  }
  const t = raw.trim();
  if (t.length > MAX_REASONING_CHARS) throw new ApiError(400, 'invalid_reasoning');
  return t;
}

function findOrMigrateFsrsCard(state, { concept_id, quiz_id, lecture_id, proposition_id }, mutate = false) {
  const cards = state.fsrs_cards;
  const cardId = fsrsCardId({ concept_id, quiz_id, lecture_id, proposition_id });
  if (cards && Object.hasOwn(cards, cardId)) return { cardId, card: cards[cardId] };
  const hasScopedLecture = typeof lecture_id === 'string' && (LECTURE_ID_RE.test(lecture_id) || LESSON_ID_RE.test(lecture_id));
  // Migrate legacy un-prefixed proposition card IDs (`prop:<prop_id>:<qid>`).
  if (cards && hasScopedLecture && proposition_id) {
    const legacyPropId = fsrsCardId({ concept_id, quiz_id, lecture_id: null, proposition_id });
    if (legacyPropId !== cardId && Object.hasOwn(cards, legacyPropId)) {
      const legacy = cards[legacyPropId];
      if (!legacy.lecture_id || legacy.lecture_id === lecture_id) {
        const migrated = { ...legacy, card_id: cardId, lecture_id };
        if (mutate) {
          cards[cardId] = migrated;
          delete cards[legacyPropId];
        }
        return { cardId, card: migrated };
      }
    }
  }
  // Migrate legacy base-lecture card IDs created before `lecture_id` prefixing.
  if (cards && typeof lecture_id === 'string' && LECTURE_ID_RE.test(lecture_id) && !proposition_id) {
    const legacyId = fsrsCardId({ concept_id, quiz_id, lecture_id: null, proposition_id: null });
    if (legacyId !== cardId && Object.hasOwn(cards, legacyId)) {
      const legacy = cards[legacyId];
      if (!legacy.lecture_id || legacy.lecture_id === lecture_id) {
        const migrated = { ...legacy, card_id: cardId, lecture_id };
        if (mutate) {
          cards[cardId] = migrated;
          delete cards[legacyId];
        }
        return { cardId, card: migrated };
      }
    }
  }
  return { cardId, card: null };
}

function updateFsrsCard(state, { concept_id, quiz_id, lecture_id, proposition_id, correct, confidence, nowIso }) {
  const cards = (state.fsrs_cards ??= {});
  const { cardId, card } = findOrMigrateFsrsCard(state, { concept_id, quiz_id, lecture_id, proposition_id }, true);
  const existing = card || newCard(cardId, { concept_id, proposition_id, quiz_id, lecture_id });
  const updated = reviewCard(existing, ratingFromOutcome(correct, confidence), Date.parse(nowIso));
  cards[cardId] = updated;
  return updated;
}

/**
 * Grades one quiz attempt on the server and folds it into mastery evidence and
 * FSRS spaced-repetition scheduling.
 * @return {{correct, explanation, correct_index?, correct_answer?, attempts, counted, resolved_gap_ids, opened_gap_ids, fsrs_card}}
 */
export function applyQuizAnswer(draft, {
  lecture_id, quiz_id, op_id, attempt_id, answer_index, answer,
  confidence: rawConfidence = null, reasoning_md: rawReasoning = null, proposition_id: rawPropId = null,
  expected_concept_id = null,
}) {
  const { state, cur, now } = draft;
  const confidence = normalizeConfidence(rawConfidence);
  const reasoning = normalizeReasoning(rawReasoning);
  let proposition_id = null;
  if (rawPropId !== undefined && rawPropId !== null) {
    if (typeof rawPropId !== 'string' || !PROPOSITION_ID_RE.test(rawPropId)) {
      throw new ApiError(400, 'invalid_proposition_id');
    }
    proposition_id = rawPropId;
  }
  const hit = resolveQuiz(draft, { lecture_id, quiz_id, op_id });
  if (!hit) throw new ApiError(404, 'unknown_quiz');
  const { key, op, ov } = hit;
  if (expected_concept_id && !(key.concept_ids || []).includes(expected_concept_id)) {
    throw new ApiError(400, 'proposition_concept_mismatch');
  }

  let correct;
  let given;
  if (key.type === 'numeric') {
    if (typeof answer !== 'number' || !Number.isFinite(answer)) throw new ApiError(400, 'invalid_answer');
    given = answer;
    correct = Math.abs(answer - key.answer) <= (key.tolerance || 0) + 1e-12;
  } else {
    if (!Number.isInteger(answer_index) || answer_index < 0 || answer_index >= key.choices.length) {
      throw new ApiError(400, 'invalid_answer_index');
    }
    given = answer_index;
    correct = answer_index === key.answer_index;
  }

  const progress = progressOf(state, lecture_id);
  if (progress.status === 'not_started') progress.status = 'in_progress';
  if (!Object.hasOwn(progress.quizzes, hit.record_id)) {
    progress.quizzes[hit.record_id] = { attempts: 0, correct: false, first_try: null };
  }
  const rec = progress.quizzes[hit.record_id];
  const rawConcepts = [...new Set(key.concept_ids || [])].filter((c) => cur.graph.has(c));
  // Cap tutor-authored supplemental quiz updates and split the unit weight so
  // one quiz cannot inflate up to 6 concepts at full weight 1.0.
  const concepts = hit.supplemental ? rawConcepts.slice(0, MAX_SUP_QUIZ_CONCEPTS) : rawConcepts;
  const effectiveQuizId = hit.rq_id || quiz_id;
  const nowMs = Date.parse(now);
  const { card: existingCard } = findOrMigrateFsrsCard(state, {
    concept_id: concepts[0] || null, quiz_id: effectiveQuizId, lecture_id, proposition_id,
  }, true);
  const cardDue = Boolean(existingCard && isDue(existingCard, nowMs));

  // Per-question submission retry cap & cooldown to prevent answer-key brute forcing.
  // Resets when the matching FSRS card is due or after the cooldown window elapses.
  const QUIZ_RETRY_WINDOW_MS = 15 * 60_000;
  const MAX_QUIZ_ATTEMPTS_PER_WINDOW = 3;
  const MAX_WRONG_ATTEMPTS_PER_WINDOW = 2;
  const winStartMs = typeof rec.window_started_at === 'string' ? Date.parse(rec.window_started_at) : NaN;
  const windowExpired = cardDue || !Number.isFinite(winStartMs) || (nowMs - winStartMs) >= QUIZ_RETRY_WINDOW_MS;
  const winAttempts = windowExpired ? 0 : (Number.isInteger(rec.window_attempts) ? rec.window_attempts : 0);
  const winWrong = windowExpired ? 0 : (Number.isInteger(rec.window_wrong) ? rec.window_wrong : 0);
  if (winAttempts >= MAX_QUIZ_ATTEMPTS_PER_WINDOW || winWrong >= MAX_WRONG_ATTEMPTS_PER_WINDOW) {
    const retryAfterMs = Number.isFinite(winStartMs)
      ? Math.max(1000, QUIZ_RETRY_WINDOW_MS - Math.max(0, nowMs - winStartMs))
      : QUIZ_RETRY_WINDOW_MS;
    throw new ApiError(429, 'quiz_retry_limit', {
      retry_after_ms: retryAfterMs,
      max_attempts: MAX_QUIZ_ATTEMPTS_PER_WINDOW,
    });
  }

  // Re-answering a solved question — or a tracked remedial FSRS card answered
  // outside an overlay op — only counts as new mastery evidence when its
  // matching FSRS card is currently due.
  const counted = hit.fsrs_tracked
    ? cardDue
    : (!rec.correct || cardDue);
  const first = rec.attempts === 0;
  rec.attempts += 1;
  rec.window_started_at = windowExpired ? now : rec.window_started_at;
  rec.window_attempts = winAttempts + 1;
  rec.window_wrong = winWrong + (correct ? 0 : 1);
  rec.last_answer_index = key.type === 'numeric' ? null : given;
  rec.last_answer = given;
  rec.last_correct = correct;
  rec.answered_at = now;
  if (confidence !== null) rec.last_confidence = confidence;
  if (reasoning !== null && reasoning.length) rec.last_reasoning_md = reasoning;
  if (correct && !rec.correct) {
    rec.correct = true;
    rec.first_try = first;
  }

  const obsWeight = hit.supplemental && concepts.length > 1 ? 1 / concepts.length : 1;
  const effAlpha = confidence !== null ? confidenceAdjustedAlpha(cur.policy.mastery_update.alpha, correct, confidence) : null;
  const misconception = isHighConfidenceMisconception(correct, confidence);
  const before = {};
  const after = {};
  if (counted) {
    for (const cid of concepts) {
      const entry = conceptEntry(draft, cid);
      before[cid] = entry.evidence_count > 0 ? entry.mastery : null;
      const obs = { seq: state.version + 1, at: now, target: correct ? 1 : 0, weight: obsWeight };
      if (effAlpha !== null) obs.alpha = effAlpha;
      recordObservation(draft, cid, obs);
      after[cid] = entry.mastery;
      for (const gap of Object.values(state.gaps)) {
        if (gap.concept_id === cid && gap.status === 'open') {
          gap.status = 'remediating';
          gap.updated_at = now;
        }
      }
      refreshConcept(draft, cid);
    }
  }

  const fsrsCard = (counted || !existingCard)
    ? updateFsrsCard(state, {
      concept_id: concepts[0] || null,
      quiz_id: effectiveQuizId,
      lecture_id,
      proposition_id,
      correct,
      confidence,
      nowIso: now,
    })
    : existingCard;

  if (op && correct && op.type === 'insert_pop_question' && op.status === 'active') {
    setOp(draft, ov, op, 'completed', { completed_at: now });
  }
  if (op && op.type !== 'insert_pop_question' && op.status === 'active') {
    // A warm-up or gate completes once enough of its embedded checks are right.
    const ids = op.payload.quiz_ids || [];
    const right = ids.filter((id) => progress.quizzes[opQuizKey(op, id)]?.correct).length;
    const need = op.payload.pass_rule ? op.payload.pass_rule.min_correct : ids.length;
    if (ids.length && right >= need) {
      setOp(draft, ov, op, 'completed', { completed_at: now });
      dropReview(state, op.op_id);
      draft.emit('op_completed', { lecture_id, gap_id: op.origin.gap_id, op_id: op.op_id, target_lecture_id: lecture_id, evidence: 'checks_passed' },
        `complete|${op.op_id}|${ov.revision}`);
    }
  }

  draft.emit('quiz_answered', {
    lecture_id, gap_id: op ? op.origin.gap_id : null, ...(op ? { op_id: op.op_id } : {}),
    quiz_id: effectiveQuizId, attempt_id, correct, attempts: rec.attempts, counted,
    ...(key.type === 'numeric' ? { answer: given } : { answer_index: given }),
    concept_ids: concepts, mastery_after: after,
    ...(confidence !== null ? { confidence } : {}),
    ...(reasoning ? { reasoning_md: reasoning } : {}),
    ...(misconception ? { high_confidence_misconception: true } : {}),
    ...(proposition_id ? { proposition_id } : {}),
  }, `quiz|${attempt_id}`);

  const resolved = [];
  const opened = [];
  if (counted && correct) {
    for (const cid of concepts) {
      for (const gap of Object.values(state.gaps)) {
        if (gap.concept_id === cid && maybeResolveGap(draft, gap, lecture_id)) resolved.push(gap.gap_id);
      }
    }
  }
  if (counted && !correct && op) {
    const diagnostic = op.type === 'insert_pop_question' && op.payload.diagnostic === true;
    const gateMiss = op.type === 'add_prereq_gate' || op.type === 'add_warmup_review';
    if ((diagnostic || gateMiss) && concepts.length) {
      const cid = concepts[0];
      const gapId = openGapFromMiss(draft, {
        lectureId: lecture_id, op, conceptId: cid, masteryBefore: before[cid],
        trigger: diagnostic ? 'diagnostic_miss' : 'review_miss',
        prompt: op.payload.prompt || op.payload.title || 'Check question',
      });
      if (gapId) opened.push(gapId);
    }
  }
  if (counted && !correct && cardDue) {
    for (const cid of concepts) {
      for (const gap of Object.values(state.gaps)) {
        if (gap.concept_id === cid && gap.status === 'resolved' && !opened.includes(gap.gap_id)) {
          reopenGap(draft, gap, { lecture_id, question_id: `FSRS-${attempt_id}` });
          gap.updated_at = now;
          refreshConcept(draft, cid);
          opened.push(gap.gap_id);
        }
      }
    }
  }
  const out = {
    correct, explanation: key.explanation || '', attempts: rec.attempts, counted,
    resolved_gap_ids: resolved, opened_gap_ids: opened, fsrs_card: fsrsCard,
  };
  if (confidence !== null) out.confidence = confidence;
  if (misconception) {
    out.misconception = true;
    out.high_confidence_misconception = true;
  }
  if (key.type === 'numeric') out.correct_answer = key.answer;
  else out.correct_index = key.answer_index;
  return out;
}

/**
 * Folds one answered diagnostic probe item into concept mastery, FSRS cards,
 * and `gap_journal.jsonl` (as a replayable `quiz_answered` event).
 */
export function recordProbeEvidence(draft, {
  session_id, lecture_id, concept_id, quiz_id, correct, confidence = null, reasoning_md = null,
  answer_index = null, answer = null, is_numeric = false,
}) {
  const { state, cur, now } = draft;
  const effAlpha = confidence !== null ? confidenceAdjustedAlpha(cur.policy.mastery_update.alpha, correct, confidence) : null;
  const misconception = isHighConfidenceMisconception(correct, confidence);
  const obs = { seq: state.version + 1, at: now, target: correct ? 1 : 0, weight: 1 };
  if (effAlpha !== null) obs.alpha = effAlpha;
  const entry = conceptEntry(draft, concept_id);
  const prevEvidenceCount = entry.evidence_count;
  const prevProbeEvidenceCount = Number.isInteger(entry.probe_evidence_count) ? entry.probe_evidence_count : 0;
  const nonProbeEvidenceCount = Math.max(0, prevEvidenceCount - prevProbeEvidenceCount);
  recordObservation(draft, concept_id, obs);
  entry.probe_evidence_count = prevProbeEvidenceCount + 1;
  refreshConcept(draft, concept_id);
  const masteryAfterMap = { [concept_id]: entry.mastery };
  const firstIdx = typeof cur.firstTaughtIndex === 'function' ? cur.firstTaughtIndex(concept_id) : -1;
  const homeLecId = firstIdx >= 0 ? cur.lectureIds[firstIdx] : null;
  const homeStatus = homeLecId ? state.lecture_progress?.[homeLecId]?.status : null;
  const alreadyStudied = Boolean((homeStatus && homeStatus !== 'not_started') || nonProbeEvidenceCount > 0);
  const fsrsSkipped = !correct && !alreadyStudied;
  const fsrsCard = fsrsSkipped ? null : updateFsrsCard(state, {
    concept_id, quiz_id, lecture_id, proposition_id: null, correct, confidence, nowIso: now,
  });
  const attemptId = `${session_id}:${quiz_id}:${state.version + 1}`;
  draft.emit('quiz_answered', {
    lecture_id, gap_id: null, trigger: 'diagnostic_probe', probe_session_id: session_id,
    quiz_id, attempt_id: attemptId, correct, attempts: 1, counted: true,
    ...(fsrsSkipped ? { fsrs_skipped: true } : {}),
    ...(is_numeric ? { answer } : { answer_index }),
    concept_ids: [concept_id], mastery_after: masteryAfterMap,
    ...(confidence !== null ? { confidence } : {}),
    ...(reasoning_md ? { reasoning_md } : {}),
    ...(misconception ? { high_confidence_misconception: true } : {}),
  }, `probe|${attemptId}`);
  return { mastery_after: masteryAfterMap, fsrs_card: fsrsCard };
}

/**
 * Deterministically replays `quiz_answered` journal events into concept mastery
 * (using `confidenceAdjustedAlpha`), `fsrs_cards`, and flagged
 * `high_confidence_misconceptions`. Does not mutate `events`.
 */
export function replayQuizEvents(cur, events, nowMs = Date.now()) {
  const concept_mastery = {};
  const misconceptions = [];
  if (!Array.isArray(events)) return { concept_mastery, fsrs_cards: {}, misconceptions };
  const indexed = events.map((e, idx) => ({ e, idx }));
  if (indexed.some(({ e }) => e && Number.isInteger(e.seq))) {
    indexed.sort((a, b) => {
      const sa = Number.isInteger(a.e?.seq) ? a.e.seq : Number.MAX_SAFE_INTEGER;
      const sb = Number.isInteger(b.e?.seq) ? b.e.seq : Number.MAX_SAFE_INTEGER;
      return (sa - sb) || (a.idx - b.idx);
    });
  }
  const baseAlpha = cur.policy.mastery_update.alpha;
  for (const { e } of indexed) {
    if (!e || e.type !== 'quiz_answered' || typeof e.correct !== 'boolean') continue;
    const confidence = CONFIDENCE_LEVELS.includes(e.confidence) ? e.confidence : null;
    if (e.high_confidence_misconception || isHighConfidenceMisconception(e.correct, confidence)) {
      misconceptions.push({
        quiz_id: e.quiz_id, lecture_id: e.lecture_id ?? null,
        concept_ids: Array.isArray(e.concept_ids) ? [...e.concept_ids] : [],
        reasoning_md: typeof e.reasoning_md === 'string' ? e.reasoning_md : '',
        ts: e.ts ?? null,
      });
    }
    if (e.counted === false) continue;
    const concepts = Array.isArray(e.concept_ids) ? e.concept_ids.filter((c) => cur.graph.has(c)) : [];
    const weight = typeof e.lecture_id === 'string' && e.lecture_id.startsWith('SUP-') && concepts.length > 1
      ? 1 / concepts.length : 1;
    const effAlpha = confidence !== null ? confidenceAdjustedAlpha(baseAlpha, e.correct, confidence) : null;
    for (const cid of concepts) {
      const entry = (concept_mastery[cid] ??= {
        mastery: cur.policy.mastery_prior, evidence_count: 0, consecutive_correct: 0,
        last_evidence_at: null,
      });
      entry.mastery = updateMastery(cur.policy, entry.mastery, e.correct ? 1 : 0, weight, effAlpha);
      entry.evidence_count += 1;
      entry.consecutive_correct = e.correct ? entry.consecutive_correct + 1 : 0;
      entry.last_evidence_at = e.ts ?? null;
    }
  }
  return {
    concept_mastery,
    fsrs_cards: replayFsrsFromEvents(events, nowMs),
    misconceptions,
  };
}

/**
 * Learner-driven op status changes: dismiss, restore, or mark a card complete.
 * @return {boolean} whether anything changed (repeats are no-ops).
 */
export function setOpStatus(draft, { lecture_id, op_id, action }) {
  const { state, cur, now } = draft;
  const { ov, op } = findOp(draft, lecture_id, op_id);
  if (!op) throw new ApiError(404, 'unknown_op');
  const gap = op.origin.gap_id ? state.gaps[op.origin.gap_id] : null;
  const base = { lecture_id: op.origin.source_lecture_id, gap_id: op.origin.gap_id, op_id, target_lecture_id: lecture_id };
  if (action === 'dismiss') {
    if (op.status === 'dismissed') return false;
    if (op.status !== 'active' && op.status !== 'overflow' && op.status !== 'orphaned') throw new ApiError(409, 'op_not_active');
    setOp(draft, ov, op, 'dismissed', { dismissed_reason: 'learner' });
    dropReview(state, op_id);
    draft.emit('op_dismissed', { ...base, reason: 'learner' }, `dismiss|${op_id}|${ov.revision}`);
  } else if (action === 'restore') {
    if (op.status === 'active') return false;
    if (op.status !== 'dismissed' && op.status !== 'overflow') throw new ApiError(409, 'op_not_dismissed');
    if (op.est_min > 0 && overlayMinutes(ov) + op.est_min > cur.policy.overlay_cap_min) {
      throw new ApiError(409, 'overlay_cap_reached');
    }
    setOp(draft, ov, op, 'active');
    delete op.dismissed_reason;
    queueReview(state, op, lecture_id);
    draft.emit('op_restored', { ...base, reason: 'learner' }, `restore|${op_id}|${ov.revision}`);
  } else if (action === 'complete') {
    if (op.status === 'completed') return false;
    if (op.status !== 'active') throw new ApiError(409, 'op_not_active');
    // A check is completed by answering it, not by clicking past it.
    if (op.type === 'insert_pop_question' || op.type === 'add_prereq_gate') throw new ApiError(400, 'answer_required');
    setOp(draft, ov, op, 'completed', { completed_at: now });
    dropReview(state, op_id);
    if (gap && gap.status === 'open') {
      gap.status = 'remediating';
      refreshConcept(draft, gap.concept_id);
    }
    // Viewing a bridge is never mastery evidence; this only records progress.
    draft.emit('op_completed', { ...base, evidence: 'self_report' }, `complete|${op_id}|${ov.revision}`);
  } else {
    throw new ApiError(400, 'invalid_action');
  }
  if (gap) gap.updated_at = now;
  return true;
}

/**
 * Learner-driven status changes on a supplemental lesson: dismiss, restore, or
 * mark complete. Repeats of the current status are no-ops.
 * @return {boolean} whether anything changed.
 */
export function setSupplementalStatus(draft, { lesson_id, action }) {
  const { cur, state, now } = draft;
  const co = draft.peekCourseOverlay();
  const rec = co.lessons.find((l) => l.lesson_id === lesson_id);
  if (!rec) throw new ApiError(404, 'unknown_lesson');
  const gap = rec.origin && rec.origin.gap_id ? state.gaps[rec.origin.gap_id] : null;
  const base = {
    lecture_id: rec.origin ? rec.origin.source_lecture_id : rec.anchor_lecture_id,
    gap_id: rec.origin ? rec.origin.gap_id : null,
    op_id: rec.op_id,
    lesson_id: rec.lesson_id,
    anchor_lecture_id: rec.anchor_lecture_id,
  };
  const nextRev = co.revision + 1;
  if (action === 'dismiss') {
    if (rec.status === 'dismissed') return false;
    if (!['active', 'completed', 'orphaned'].includes(rec.status)) throw new ApiError(409, 'lesson_not_active');
    rec.status = 'dismissed';
    rec.dismissed_reason = 'learner';
    rec.updated_at = now;
    draft.emit('supplemental_lesson_dismissed', { ...base, reason: 'learner' }, `sup_dismiss|${lesson_id}|${nextRev}`);
  } else if (action === 'restore') {
    if (rec.status === 'active') return false;
    if (!['dismissed', 'completed', 'orphaned'].includes(rec.status)) throw new ApiError(409, 'lesson_not_dismissed');
    const anchorExists = cur.hasLecture(rec.anchor_lecture_id);
    if (rec.status === 'dismissed' && !anchorExists) throw new ApiError(409, 'anchor_missing');
    if (anchorExists && co.lessons.filter((l) => l.status === 'active' && cur.hasLecture(l.anchor_lecture_id)).length >= MAX_ACTIVE_SUPPLEMENTAL) {
      throw new ApiError(409, 'supplemental_cap_reached');
    }
    rec.status = 'active';
    const progress = progressOf(state, lesson_id);
    if (progress.status === 'completed') progress.status = 'in_progress';
    delete rec.completed_at;
    delete rec.dismissed_reason;
    rec.updated_at = now;
    draft.emit('supplemental_lesson_restored', { ...base, reason: 'learner' }, `sup_restore|${lesson_id}|${nextRev}`);
  } else if (action === 'complete') {
    if (rec.status === 'completed') return false;
    if (rec.status !== 'active') throw new ApiError(409, 'lesson_not_active');
    rec.status = 'completed';
    const progress = progressOf(state, lesson_id);
    progress.status = 'completed';
    progress.segments_done = draft.loadLesson(lesson_id).segments.map((s) => s.segment_id);
    progress.segments_visited = [...progress.segments_done];
    rec.completed_at = now;
    rec.updated_at = now;
    if (gap && gap.status === 'open') {
      gap.status = 'remediating';
      refreshConcept(draft, gap.concept_id);
    }
    draft.emit('supplemental_lesson_completed', { ...base, evidence: 'self_report' }, `sup_complete|${lesson_id}|${nextRev}`);
  } else {
    throw new ApiError(400, 'invalid_action');
  }
  co.revision = nextRev;
  co.updated_at = now;
  draft.markCourseOverlay();
  if (gap) gap.updated_at = now;
  return true;
}
