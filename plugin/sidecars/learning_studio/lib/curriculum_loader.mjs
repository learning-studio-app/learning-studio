/**
 * @fileoverview Loads the bundled, read-only curriculum (course index, concept
 * DAG, authored lectures and roadmap stubs) and exposes indexed, normalised
 * views of it.
 *
 * Base files are never modified. Answer keys stay on the server: the public
 * views returned to the browser have every `answer_index` / `answer` /
 * `explanation` removed, and grading goes through `quizKey()`.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { resolvePolicy } from './gap_engine.mjs';

export const MEDIA_FILE_RE = /^lecture_[0-9]{2}\/[A-Za-z0-9_-]+\.(mp4|png|jpg|webp)$/;
export const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const MEDIA_MIME = Object.freeze({ mp4: 'video/mp4', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' });
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LECTURE_ID_RE = /^L[0-9]{2}$/;
const PROPOSITION_ID_RE = /^(?:P|PROP)-[a-z0-9][a-z0-9._-]{1,79}$/i;
const SAFE_CURRICULUM_ID_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UNSAFE_ID_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeCurriculumId(v) {
  return typeof v === 'string' && SAFE_CURRICULUM_ID_RE.test(v) && !UNSAFE_ID_KEYS.has(v);
}

export class CurriculumError extends Error {
  constructor(code, detail) {
    super(`curriculum:${code}${detail ? ` (${detail})` : ''}`);
    this.code = code;
  }
}

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v, d = '') => (typeof v === 'string' ? v : d);
const strs = (v) => arr(v).filter((x) => typeof x === 'string');
const finite = (v, d = null) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function inside(root, candidate) {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function readJsonFile(root, relPath) {
  const abs = resolve(root, relPath);
  if (!inside(root, abs)) throw new CurriculumError('path_escape', relPath);
  let bytes;
  try {
    bytes = readFileSync(abs);
  } catch {
    throw new CurriculumError('missing_file', relPath);
  }
  try {
    return { json: JSON.parse(bytes.toString('utf8')), bytes };
  } catch {
    throw new CurriculumError('invalid_json', relPath);
  }
}

function httpsUrl(v) {
  if (typeof v !== 'string' || v.length > 2048) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

function youtubeIdFrom(m) {
  const direct = str(m.youtube_id || m.video_id);
  if (YOUTUBE_ID_RE.test(direct)) return direct;
  const url = str(m.url || m.youtube_url);
  const hit = url.match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})(?:[?&#/]|$)/);
  return hit ? hit[1] : null;
}

// ---------------------------------------------------------------------------
// Concept graph
// ---------------------------------------------------------------------------

function normalizePopQuestion(q, quizId) {
  if (!isObj(q)) return null;
  const choices = strs(q.choices || q.options);
  const type = q.type === 'numeric' ? 'numeric' : 'mcq';
  const out = {
    quiz_id: str(q.quiz_id || q.id, quizId),
    type,
    prompt: str(q.prompt || q.question),
    explanation: str(q.explanation || q.rationale),
  };
  if (type === 'mcq') {
    const idx = Number.isInteger(q.answer_index) ? q.answer_index : q.correct_index;
    if (choices.length < 2 || !Number.isInteger(idx) || idx < 0 || idx >= choices.length) return null;
    out.choices = choices;
    out.answer_index = idx;
  } else {
    if (finite(q.answer) === null) return null;
    out.answer = q.answer;
    out.tolerance = Math.abs(finite(q.tolerance, 0));
  }
  return out.prompt ? out : null;
}

function normalizeResourceRef(r) {
  if (typeof r === 'string') return { resource_id: r };
  if (!isObj(r)) return null;
  const url = httpsUrl(r.url);
  const out = {
    resource_id: str(r.resource_id) || undefined,
    title: str(r.title) || undefined,
    kind: str(r.kind) || undefined,
    url: url || undefined,
    note: str(r.note || r.why) || undefined,
  };
  const yt = youtubeIdFrom(r);
  if (yt) out.youtube_id = yt;
  return out.resource_id || out.title || out.url ? out : null;
}

function normalizeAuthoredProposition(raw) {
  if (!isObj(raw)) return null;
  const proposition_id = str(raw.proposition_id).trim();
  const concept_id = str(raw.concept_id).trim();
  const claim_md = str(raw.claim_md).trim();
  if (!PROPOSITION_ID_RE.test(proposition_id) || !isSafeCurriculumId(concept_id) || !claim_md) return null;
  const clean = redactDeep(raw);
  return deepFreeze({
    ...clean,
    proposition_id,
    concept_id,
    claim_md,
    kind: str(raw.kind, 'mechanism'),
    premises: strs(raw.premises).filter((id) => PROPOSITION_ID_RE.test(id) && id !== proposition_id),
    citations: arr(raw.citations).filter((c) => isObj(c) && str(c.title).trim()).map((c) => {
      const url = httpsUrl(c.url);
      const { url: _u, ...rest } = redactDeep(c);
      return {
        ...rest,
        title: str(c.title).trim(),
        ...(url ? { url } : {}),
      };
    }),
    status: str(raw.status, 'verified'),
    mastery: finite(raw.mastery, 0.3),
    evidence_count: Number.isInteger(raw.evidence_count) && raw.evidence_count >= 0 ? raw.evidence_count : 0,
    origin: 'course',
    provenance: isObj(raw.provenance) ? redactDeep(raw.provenance) : {},
    ...(str(raw.taught_in) ? { taught_in: str(raw.taught_in) } : {}),
    updated_at: typeof raw.updated_at === 'string' && raw.updated_at ? raw.updated_at : null,
  });
}

export class ConceptGraph {
  #concepts = new Map();
  #ancestors = new Map();
  #dependents = new Map();
  #directDependents = new Map();
  #remedial = new Map();

  constructor(rawConcepts, rawPropositions = []) {
    for (const raw of arr(rawConcepts)) {
      if (!isObj(raw)) continue;
      const id = str(raw.concept_id || raw.id);
      const tier = finite(raw.tier);
      if (!id || tier === null) continue;
      if (!isSafeCurriculumId(id)) {
        throw new CurriculumError('invalid_concept_id', id.replace(/[\r\n\t]/g, ' ').slice(0, 40));
      }
      const pops = arr(raw.remedial_pop_questions)
        .map((q, i) => normalizePopQuestion(q, `${id}.RQ${i + 1}`))
        .filter(Boolean);
      this.#concepts.set(id, Object.freeze({
        concept_id: id,
        title: str(raw.title || raw.name, id),
        tier,
        domain: id.split('.')[0],
        prerequisites: strs(raw.prerequisites),
        keywords: strs(raw.keywords),
        taught_in: str(raw.taught_in) || null,
        remedial_bridge_summary: str(raw.remedial_bridge_summary),
        remedial_resources: arr(raw.remedial_resources).map(normalizeResourceRef).filter(Boolean),
        remedial_pop_questions: pops,
      }));
    }
    // Drop edges to unknown concepts rather than failing the whole course.
    for (const [id, c] of this.#concepts) {
      const known = c.prerequisites.filter((p) => this.#concepts.has(p) && p !== id);
      if (known.length !== c.prerequisites.length) {
        this.#concepts.set(id, Object.freeze({ ...c, prerequisites: known }));
      }
    }
    this.list = Object.freeze([...this.#concepts.values()]);
    for (const c of this.list) this.#directDependents.set(c.concept_id, []);
    for (const c of this.list) {
      for (const p of c.prerequisites) {
        this.#directDependents.get(p)?.push(c.concept_id);
      }
    }
    this.propositions = Object.freeze(arr(rawPropositions).map(normalizeAuthoredProposition).filter(Boolean));
    this.keywordIndex = Object.freeze(this.#buildKeywordIndex());
    for (const c of this.list) {
      for (const q of c.remedial_pop_questions) this.#remedial.set(q.quiz_id, { concept_id: c.concept_id, question: q });
    }
  }

  #buildKeywordIndex() {
    const out = [];
    const seen = new Set();
    for (const c of this.list) {
      for (const raw of c.keywords) {
        const keyword = raw.toLowerCase().replace(/[\u2018\u2019\u02bc]/g, "'").trim();
        const key = `${c.concept_id}\u0000${keyword}`;
        if (keyword.length < 2 || seen.has(key)) continue;
        seen.add(key);
        out.push({ concept_id: c.concept_id, keyword });
      }
    }
    return out;
  }

  get(id) { return this.#concepts.get(id) || null; }
  has(id) { return this.#concepts.has(id); }

  /** An authored remedial question (with its answer key) by `<concept_id>.RQn`. */
  remedialQuestion(quizId) { return this.#remedial.get(quizId) || null; }

  /** Transitive prerequisites of `id` (cycle-safe, memoised). */
  ancestors(id) {
    const memo = this.#ancestors.get(id);
    if (memo) return memo;
    const out = new Set();
    const stack = [...(this.get(id)?.prerequisites || [])];
    while (stack.length) {
      const p = stack.pop();
      if (out.has(p) || p === id) continue;
      out.add(p);
      for (const pp of this.get(p)?.prerequisites || []) stack.push(pp);
    }
    this.#ancestors.set(id, out);
    return out;
  }

  /** Transitive dependents of `id` (cycle-safe, memoised). */
  dependents(id) {
    const memo = this.#dependents.get(id);
    if (memo) return memo;
    const out = new Set();
    const stack = [...(this.#directDependents.get(id) || [])];
    while (stack.length) {
      const d = stack.pop();
      if (out.has(d) || d === id) continue;
      out.add(d);
      for (const dd of this.#directDependents.get(d) || []) stack.push(dd);
    }
    this.#dependents.set(id, out);
    return out;
  }

  /** Graph without answer keys, for the browser. */
  toPublic() {
    return {
      concepts: this.list.map((c) => ({
        concept_id: c.concept_id, title: c.title, tier: c.tier, domain: c.domain,
        prerequisites: c.prerequisites, keywords: c.keywords, taught_in: c.taught_in,
        remedial_bridge_summary: c.remedial_bridge_summary,
        remedial_resources: c.remedial_resources,
        remedial_question_count: c.remedial_pop_questions.length,
      })),
      propositions: this.propositions,
    };
  }
}

// ---------------------------------------------------------------------------
// Lectures
// ---------------------------------------------------------------------------

function normalizeMedia(m) {
  if (!isObj(m)) return null;
  const media_id = str(m.media_id || m.id);
  if (!media_id) return null;
  const file = MEDIA_FILE_RE.test(str(m.file || m.path || m.src)) ? str(m.file || m.path || m.src) : null;
  const youtube_id = youtubeIdFrom(m);
  let kind = str(m.kind || m.type);
  if (kind === 'video' || kind === 'lecture_video') kind = youtube_id ? 'youtube' : 'manim';
  if (kind === 'animation') kind = 'manim';
  if (kind === 'image' || kind === 'nano_banana') kind = 'diagram';
  if (!['youtube', 'manim', 'diagram'].includes(kind)) {
    kind = youtube_id ? 'youtube' : file && file.endsWith('.mp4') ? 'manim' : 'diagram';
  }
  return {
    ...m,
    media_id, kind,
    title: str(m.title, media_id),
    youtube_id: kind === 'youtube' ? youtube_id : null,
    url: httpsUrl(m.url) || (youtube_id ? `https://www.youtube.com/watch?v=${youtube_id}` : null),
    file,
    start_s: finite(m.start_s, 0),
    end_s: finite(m.end_s),
    duration_s: finite(m.duration_s),
    chapters: arr(m.chapters).filter(isObj).map((c) => ({
      t_s: Math.max(0, finite(c.t_s ?? c.start_s ?? c.time_s, 0)),
      title: str(c.title || c.label),
      segment_id: str(c.segment_id) || null,
    })),
    alt: str(m.alt || m.alt_text || m.description),
    transcript_md: str(m.transcript_md || m.narration_md || m.narration || m.transcript),
    credit: str(m.credit || m.channel || m.source || m.attribution),
  };
}

function normalizeQuiz(q, fallbackId) {
  if (!isObj(q)) return null;
  const quiz_id = str(q.quiz_id || q.id, fallbackId);
  const key = normalizePopQuestion(q, quiz_id);
  if (!key) return null;
  const pub = {
    quiz_id,
    band: ['baseline', 'remedial', 'stretch'].includes(q.band) ? q.band : 'baseline',
    type: key.type,
    prompt: key.prompt,
    concept_ids: strs(q.concept_ids),
    objective_ids: strs(q.objective_ids),
    segment_id: str(q.segment_id) || null,
    show_when: isObj(q.show_when) ? q.show_when : null,
  };
  if (key.type === 'mcq') pub.choices = key.choices;
  return { pub, key: { ...key, concept_ids: pub.concept_ids } };
}

const SECRET_KEYS = new Set(['answer_index', 'correct_index', 'answer', 'tolerance', 'answer_key']);

function redactDeep(v) {
  if (Array.isArray(v)) return v.map(redactDeep);
  if (!isObj(v)) return v;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (SECRET_KEYS.has(k)) continue;
    out[k] = redactDeep(val);
  }
  return out;
}

function normalizeSegment(s, i, lectureId) {
  if (!isObj(s)) return null;
  const segment_id = str(s.segment_id || s.id, `${lectureId}.S${String(i + 1).padStart(2, '0')}`);
  if (!isSafeCurriculumId(segment_id)) {
    throw new CurriculumError('invalid_segment_id', segment_id.replace(/[\r\n\t]/g, ' ').slice(0, 40));
  }
  const out = {
    ...redactDeep(s),
    segment_id,
    title: str(s.title, segment_id),
    kind: str(s.kind, 'reading'),
    start_min: finite(s.start_min, 0),
    duration_min: finite(s.duration_min, 0),
    tier: finite(s.tier),
    objective_ids: strs(s.objective_ids).filter(isSafeCurriculumId),
    concept_ids: strs(s.concept_ids).filter(isSafeCurriculumId),
    content: isObj(s.content) ? redactDeep(s.content) : {},
    tutor_context: str(s.tutor_context),
  };
  if (Array.isArray(s.proposition_ids)) out.proposition_ids = strs(s.proposition_ids);
  if (isObj(s.prediction) && str(s.prediction.prompt_md).trim()) {
    out.prediction = {
      prompt_md: str(s.prediction.prompt_md).trim(),
      ...(str(s.prediction.hint_md).trim() ? { hint_md: str(s.prediction.hint_md).trim() } : {}),
      ...(str(s.prediction.expected_key_idea_md).trim() ? { expected_key_idea_md: str(s.prediction.expected_key_idea_md).trim() } : {}),
    };
  } else {
    delete out.prediction;
  }
  return out;
}

function normalizeObjective(o, i, lectureId) {
  if (typeof o === 'string') return { objective_id: `${lectureId}.O${i + 1}`, text: o, concept_ids: [] };
  if (!isObj(o)) return null;
  const objective_id = str(o.objective_id || o.id, `${lectureId}.O${i + 1}`);
  if (!isSafeCurriculumId(objective_id)) {
    throw new CurriculumError('invalid_objective_id', objective_id.replace(/[\r\n\t]/g, ' ').slice(0, 40));
  }
  return {
    ...o,
    objective_id,
    text: str(o.text || o.statement || o.title || o.description),
    concept_ids: strs(o.concept_ids).filter(isSafeCurriculumId),
  };
}

function normalizeLecture(raw, index, { bytes, status }) {
  const lecture_id = str(raw.lecture_id || raw.id || index.lecture_id);
  const quizzes = [];
  const keys = new Map();
  arr(raw.quizzes).forEach((q, i) => {
    const n = normalizeQuiz(q, `${lecture_id}.Q${String(i + 1).padStart(2, '0')}`);
    if (!n || keys.has(n.pub.quiz_id)) return;
    quizzes.push(n.pub);
    keys.set(n.pub.quiz_id, n.key);
  });
  const { quizzes: _q, ...rest } = raw;
  const pub = {
    ...redactDeep(rest),
    schema_version: 1,
    lecture_id,
    status,
    title: str(raw.title || index.title, lecture_id),
    short_title: str(raw.short_title || index.short_title),
    subtitle: str(raw.subtitle || index.subtitle),
    summary: str(raw.summary || raw.abstract || raw.description || index.summary),
    phase_id: str(raw.phase_id || raw.phase || index.phase_id || index.phase) || null,
    expected_tier: finite(raw.expected_tier, finite(index.expected_tier, 1)),
    duration_min: finite(raw.duration_min, finite(index.duration_min, 120)),
    teaches: strs(raw.teaches ?? index.teaches),
    previews: strs(raw.previews ?? index.previews),
    reviews: strs(raw.reviews ?? index.reviews),
    assumes: strs(raw.assumes ?? index.assumes),
    objectives: arr(raw.objectives ?? index.objectives).map((o, i) => normalizeObjective(o, i, lecture_id)).filter(Boolean),
    segments: arr(raw.segments).map((s, i) => normalizeSegment(s, i, lecture_id)).filter(Boolean),
    media: arr(raw.media).map(normalizeMedia).filter(Boolean),
    resources: arr(raw.resources).filter(isObj).map((r) => ({
      ...r,
      resource_id: str(r.resource_id || r.id),
      title: str(r.title),
      kind: str(r.kind || r.type, 'doc'),
      url: httpsUrl(r.url),
    })).filter((r) => r.resource_id),
    exercises: arr(raw.exercises).filter(isObj).map((e, i) => ({
      ...e,
      exercise_id: str(e.exercise_id || e.id, `${lecture_id}.EX${i + 1}`),
      title: str(e.title),
    })),
    quizzes,
  };
  const version = raw.base_version ?? raw.version;
  pub.base_version = typeof version === 'string' || typeof version === 'number' ? String(version) : status;
  pub.base_sha256 = createHash('sha256').update(bytes).digest('hex');
  return { pub: deepFreeze(pub), keys };
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

// ---------------------------------------------------------------------------
// Curriculum
// ---------------------------------------------------------------------------

export class Curriculum {
  #lectures = new Map();
  #keys = new Map();
  #segments = new Map();
  #media = new Map();
  #mediaRoot;
  #firstTaught = new Map();
  #closure = new Map();
  #urls = new Set();

  /**
   * @param {string} curriculumDir directory holding course.json etc.
   * @param {{mediaDir?: string}} options media root (defaults to ../media).
   */
  constructor(curriculumDir, { mediaDir } = {}) {
    const root = resolve(curriculumDir);
    this.#mediaRoot = resolve(mediaDir || join(root, '..', 'media'));

    const course = readJsonFile(root, 'course.json').json;
    if (!isObj(course)) throw new CurriculumError('invalid_course');
    const files = isObj(course.files) ? course.files : {};
    const graphRaw = readJsonFile(root, str(files.concept_graph, 'concept_graph.json')).json;
    this.graph = new ConceptGraph(
      isObj(graphRaw) ? graphRaw.concepts : graphRaw,
      isObj(graphRaw) ? graphRaw.propositions : [],
    );
    if (!this.graph.list.length) throw new CurriculumError('empty_concept_graph');
    this.policy = resolvePolicy(course.gap_policy);

    const index = arr(course.lectures).filter(isObj)
      .map((l) => ({ ...l, lecture_id: str(l.lecture_id || l.id) }))
      .filter((l) => LECTURE_ID_RE.test(l.lecture_id));
    if (!index.length) throw new CurriculumError('no_lectures');

    // Roadmap stubs: {lectures:[…]}, a bare array, or an object keyed by id.
    const stubs = new Map();
    const roadmapFile = str(files.roadmap, 'lectures/roadmap_L02_L24.json');
    let roadmapRaw = null;
    try { roadmapRaw = readJsonFile(root, roadmapFile).json; } catch (e) {
      if (!(e instanceof CurriculumError) || e.code !== 'missing_file') throw e;
    }
    const stubList = Array.isArray(roadmapRaw) ? roadmapRaw
      : isObj(roadmapRaw) && Array.isArray(roadmapRaw.lectures) ? roadmapRaw.lectures
      : isObj(roadmapRaw) ? Object.entries(roadmapRaw).filter(([k, v]) => LECTURE_ID_RE.test(k) && isObj(v))
        .map(([k, v]) => ({ lecture_id: k, ...v }))
      : [];
    for (const s of stubList) {
      if (isObj(s) && LECTURE_ID_RE.test(str(s.lecture_id || s.id))) stubs.set(str(s.lecture_id || s.id), s);
    }

    for (const entry of index) {
      const id = entry.lecture_id;
      const wantsFull = (entry.status === 'full' || (entry.file && entry.status !== 'roadmap'));
      let loaded = null;
      if (wantsFull) {
        const file = str(entry.file, `lectures/${id}.json`);
        const { json, bytes } = readJsonFile(root, file);
        if (!isObj(json)) throw new CurriculumError('invalid_lecture', id);
        loaded = normalizeLecture(json, entry, { bytes, status: 'full' });
      } else {
        const stub = stubs.get(id) || {};
        const bytes = Buffer.from(JSON.stringify({ index: entry, stub }));
        loaded = normalizeLecture({ ...stub, lecture_id: id }, entry, { bytes, status: 'roadmap' });
      }
      this.#lectures.set(id, loaded.pub);
      this.#keys.set(id, loaded.keys);
      this.#segments.set(id, new Map(loaded.pub.segments.map((s) => [s.segment_id, s])));
      for (const m of loaded.pub.media) {
        if (m.file) this.#media.set(m.file, MEDIA_MIME[m.file.split('.').pop()]);
        if (m.url) this.#urls.add(m.url);
      }
      for (const r of loaded.pub.resources) if (r.url) this.#urls.add(r.url);
    }
    for (const c of this.graph.list) {
      for (const r of c.remedial_resources) if (r.url) this.#urls.add(r.url);
    }
    for (const p of this.graph.propositions) {
      for (const cit of p.citations || []) if (cit.url) this.#urls.add(cit.url);
    }
    this.lectureIds = Object.freeze(index.map((l) => l.lecture_id));
    this.lectureIds.forEach((id, i) => {
      for (const c of this.#lectures.get(id).teaches) {
        if (!this.#firstTaught.has(c)) this.#firstTaught.set(c, i);
      }
    });

    const phases = arr(course.phases).filter(isObj).map((p, i) => {
      const phase_id = str(p.phase_id || p.id, `P${i + 1}`);
      let lecture_ids = strs(p.lecture_ids || p.lectures).filter((id) => this.#lectures.has(id));
      if (!lecture_ids.length) {
        lecture_ids = this.lectureIds.filter((id) => this.#lectures.get(id).phase_id === phase_id);
      }
      return { ...p, phase_id, title: str(p.title || p.name, phase_id), lecture_ids };
    });
    const { lectures: _l, gap_policy: _g, ...courseRest } = course;
    this.course = deepFreeze({
      ...courseRest,
      schema_version: 1,
      course_id: str(course.course_id || course.id, 'course'),
      version: typeof course.version === 'string' || typeof course.version === 'number' ? String(course.version) : '1',
      title: str(course.title, 'Learning Studio'),
      phases,
      gap_policy: this.policy,
    });
  }

  lecture(id) { return this.#lectures.get(id) || null; }
  hasLecture(id) { return this.#lectures.has(id); }
  segment(lectureId, segmentId) { return this.#segments.get(lectureId)?.get(segmentId) || null; }
  indexOf(lectureId) { return this.lectureIds.indexOf(lectureId); }

  /** Transitive prerequisites of everything a lecture teaches, previews, reviews or assumes. */
  lectureClosure(lectureId) {
    let set = this.#closure.get(lectureId);
    if (!set) {
      set = new Set();
      const l = this.#lectures.get(lectureId);
      for (const c of [...l.teaches, ...l.previews, ...l.reviews, ...l.assumes]) {
        for (const a of this.graph.ancestors(c)) set.add(a);
      }
      this.#closure.set(lectureId, set);
    }
    return set;
  }

  /** Whether a URL appears in the reviewed curriculum (lecture resources, media, bridges). */
  isKnownUrl(url) { return this.#urls.has(url); }

  /** Index of the first lecture that teaches `conceptId`, or -1. */
  firstTaughtIndex(conceptId) {
    return this.#firstTaught.has(conceptId) ? this.#firstTaught.get(conceptId) : -1;
  }

  /** Server-side answer key for a base quiz, or null. */
  quizKey(lectureId, quizId) { return this.#keys.get(lectureId)?.get(quizId) || null; }

  baseMeta(lectureId) {
    const l = this.lecture(lectureId);
    return l ? { base_version: l.base_version, base_sha256: l.base_sha256 } : null;
  }

  /** Compact lecture summaries for the roadmap. */
  roadmap() {
    return this.lectureIds.map((id) => {
      const l = this.#lectures.get(id);
      return {
        lecture_id: id, title: l.title, subtitle: l.subtitle, summary: l.summary, phase_id: l.phase_id,
        status: l.status, expected_tier: l.expected_tier, duration_min: l.duration_min,
        short_title: l.short_title,
        teaches: l.teaches, previews: l.previews, reviews: l.reviews, assumes: l.assumes,
        objectives: l.objectives.map((o) => ({ objective_id: o.objective_id, text: o.text })),
        builds_on: l.builds_on || null, lab: l.lab || null,
      };
    });
  }

  /**
   * Resolves an allowlisted media file. Only exact names referenced by base
   * lecture media are served; anything else is "not found" with no detail.
   * @return {?{buffer: Buffer, mime: string}}
   */
  readMedia(file) {
    if (typeof file !== 'string' || !MEDIA_FILE_RE.test(file)) return null;
    const mime = this.#media.get(file);
    if (!mime) return null;
    try {
      const root = realpathSync(this.#mediaRoot);
      const candidate = join(root, file);
      const st = lstatSync(candidate);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_MEDIA_BYTES) return null;
      const real = realpathSync(candidate);
      if (real !== candidate || !inside(root, real)) return null;
      return { buffer: readFileSync(real), mime };
    } catch {
      return null;
    }
  }

  /** Whether an allowlisted media file is actually bundled. */
  mediaAvailable(file) {
    if (!this.#media.has(file)) return false;
    try {
      const st = lstatSync(join(this.#mediaRoot, file));
      return st.isFile() && st.size > 0 && st.size <= MAX_MEDIA_BYTES;
    } catch {
      return false;
    }
  }
}

export function loadCurriculum(curriculumDir, options) {
  return new Curriculum(curriculumDir, options);
}
