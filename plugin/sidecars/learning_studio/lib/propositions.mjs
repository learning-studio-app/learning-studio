/**
 * @fileoverview Proposition-level knowledge graph and cited reasoning-chain
 * ledger for Learning Studio.
 *
 * Merges read-only authored propositions from `concept_graph.json` with
 * private learner overrides and additions persisted atomically in:
 *   - `${dataRoot}/learner_repo/state/<series>/propositions.jsonl` (course-scoped)
 *   - `${dataRoot}/learner_repo/propositions/standalone.jsonl` (standalone)
 *
 * Reads never create files or directories. Writes are symlink-guarded
 * (`O_NOFOLLOW` + ancestor checks), published via same-directory temp file +
 * `fsyncSync` + `renameSync` (`0o600`), and invoke `onMaterialized` with a
 * generic, non-personal Git commit label.
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import {
  ApiError, CONFIDENCE_LEVELS, DEFAULT_POLICY, PROBES, confidenceAdjustedAlpha, findBrokenPremises,
  isHighConfidenceMisconception, updateMastery,
} from './gap_engine.mjs';
import { SERIES_ID_RE } from './storage.mjs';

export const PROPOSITION_ID_RE = /^(?:P|PROP)-[a-z0-9][a-z0-9._-]{1,79}$/i;
export const PROPOSITION_KINDS = Object.freeze([
  'definition', 'theorem', 'mechanism', 'tradeoff', 'empirical', 'intuition',
]);
export const PROPOSITION_STATUSES = Object.freeze([
  'verified', 'tentative', 'misconception', 'mastered',
]);
export const PROPOSITION_ORIGINS = Object.freeze(['course', 'tutor', 'paper', 'note']);

const CONCEPT_ID_RE = /^[a-z][a-z0-9_.-]{0,99}$/i;
const SOURCE_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,99}$/i;
const ARXIV_ID_RE = /^(?:arXiv:)?(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[a-z]{2})?\/\d{7}(?:v\d+)?)$/i;
const LECTURE_ID_RE = /^L[0-9]{2}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const CITATION_KEYS = Object.freeze([
  'source_id', 'title', 'url', 'arxiv_id', 'authors', 'year', 'section', 'pages', 'note',
]);
const PROVENANCE_KEYS = Object.freeze([
  'lecture_id', 'segment_id', 'paper_id', 'question_id', 'note_id',
]);
const PROPOSITION_KEYS = Object.freeze([
  'proposition_id', 'concept_id', 'claim_md', 'kind', 'premises', 'citations',
  'status', 'mastery', 'evidence_count', 'origin', 'provenance', 'taught_in', 'updated_at',
]);

const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clamp = (x, lo, hi) => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : lo);
const round4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : 0);

function safeKey(k) {
  return String(k).replace(/[^A-Za-z0-9_]/g, '?').slice(0, 40);
}

function inside(root, candidate) {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function checkText(errors, v, path, { min = 1, max, optional = false }) {
  if (v === undefined || v === null) {
    if (optional) return undefined;
    errors.push({ code: 'required', path });
    return undefined;
  }
  if (typeof v !== 'string') {
    errors.push({ code: 'not_string', path });
    return undefined;
  }
  if (CONTROL_CHARS_RE.test(v)) {
    errors.push({ code: 'control_chars', path });
    return undefined;
  }
  const t = v.trim();
  if (t.length === 0 && optional) return undefined;
  if (t.length < min) {
    errors.push({ code: 'too_short', path });
    return undefined;
  }
  if (t.length > max) {
    errors.push({ code: 'too_long', path });
    return undefined;
  }
  return t;
}

function checkHttps(errors, v, path) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > 1000) {
    errors.push({ code: 'bad_url', path });
    return undefined;
  }
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' || u.username || u.password) {
      errors.push({ code: 'bad_url', path });
      return undefined;
    }
    return u.href;
  } catch {
    errors.push({ code: 'bad_url', path });
    return undefined;
  }
}

/**
 * Validates one citation record (including paper section and optional arXiv ID).
 * @return {{ok: true, citation: Object}|{ok: false, errors: Array<{code, path}>}}
 */
export function validateCitation(raw, { path = '$' } = {}) {
  const errors = [];
  if (!isPlain(raw)) return { ok: false, errors: [{ code: 'not_object', path }] };
  for (const k of Object.keys(raw)) {
    if (!CITATION_KEYS.includes(k)) errors.push({ code: 'unknown_key', path: `${path}.${safeKey(k)}` });
  }
  const title = checkText(errors, raw.title, `${path}.title`, { max: 300 });
  const source_id = checkText(errors, raw.source_id, `${path}.source_id`, { max: 100, optional: true });
  if (source_id && !SOURCE_ID_RE.test(source_id)) errors.push({ code: 'bad_source_id', path: `${path}.source_id` });
  const url = checkHttps(errors, raw.url, `${path}.url`);
  const rawArxiv = checkText(errors, raw.arxiv_id, `${path}.arxiv_id`, { max: 40, optional: true });
  let arxiv_id;
  if (rawArxiv) {
    if (!ARXIV_ID_RE.test(rawArxiv)) errors.push({ code: 'bad_arxiv_id', path: `${path}.arxiv_id` });
    else arxiv_id = rawArxiv.replace(/^arXiv:/i, '');
  }
  let authors;
  if (raw.authors !== undefined && raw.authors !== null) {
    if (typeof raw.authors === 'string') {
      authors = checkText(errors, raw.authors, `${path}.authors`, { max: 300, optional: true });
    } else if (Array.isArray(raw.authors) && raw.authors.length <= 20) {
      const list = [];
      raw.authors.forEach((a, i) => {
        const s = checkText(errors, a, `${path}.authors[${i}]`, { max: 120 });
        if (s) list.push(s);
      });
      if (list.length) authors = list;
    } else {
      errors.push({ code: 'bad_authors', path: `${path}.authors` });
    }
  }
  let year;
  if (raw.year !== undefined && raw.year !== null) {
    if (!Number.isInteger(raw.year) || raw.year < 1900 || raw.year > 2100) {
      errors.push({ code: 'bad_year', path: `${path}.year` });
    } else {
      year = raw.year;
    }
  }
  const section = checkText(errors, raw.section, `${path}.section`, { max: 200, optional: true });
  let pages;
  if (raw.pages !== undefined && raw.pages !== null) {
    if (Number.isInteger(raw.pages) && raw.pages >= 1 && raw.pages <= 100000) {
      pages = String(raw.pages);
    } else {
      pages = checkText(errors, raw.pages, `${path}.pages`, { max: 60, optional: true });
    }
  }
  const note = checkText(errors, raw.note, `${path}.note`, { max: 600, optional: true });

  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
  const citation = { title };
  if (source_id !== undefined) citation.source_id = source_id;
  if (url !== undefined) citation.url = url;
  if (arxiv_id !== undefined) citation.arxiv_id = arxiv_id;
  if (authors !== undefined) citation.authors = authors;
  if (year !== undefined) citation.year = year;
  if (section !== undefined) citation.section = section;
  if (pages !== undefined) citation.pages = pages;
  if (note !== undefined) citation.note = note;
  return { ok: true, citation };
}

function hasConcept(knownConcepts, id) {
  if (!knownConcepts) return true;
  if (typeof knownConcepts.has === 'function') return knownConcepts.has(id);
  if (typeof knownConcepts === 'function') return Boolean(knownConcepts(id));
  if (Array.isArray(knownConcepts)) return knownConcepts.includes(id);
  return true;
}

/**
 * Validates one proposition record (including `premises[]`, `citations[]`, and
 * `provenance`). Rejects unknown keys and self-premises.
 *
 * @return {{ok: true, proposition: Object}|{ok: false, errors: Array<{code, path}>}}
 */
export function validateProposition(raw, { path = '$', origin = null, knownConcepts = null, requireCitation = false } = {}) {
  const errors = [];
  if (!isPlain(raw)) return { ok: false, errors: [{ code: 'not_object', path }] };
  for (const k of Object.keys(raw)) {
    if (!PROPOSITION_KEYS.includes(k)) errors.push({ code: 'unknown_key', path: `${path}.${safeKey(k)}` });
  }

  const proposition_id = checkText(errors, raw.proposition_id, `${path}.proposition_id`, { max: 85 });
  if (proposition_id && (!PROPOSITION_ID_RE.test(proposition_id) || UNSAFE_KEYS.has(proposition_id))) {
    errors.push({ code: 'bad_proposition_id', path: `${path}.proposition_id` });
  }

  const concept_id = checkText(errors, raw.concept_id, `${path}.concept_id`, { max: 100 });
  if (concept_id) {
    if (!CONCEPT_ID_RE.test(concept_id) || UNSAFE_KEYS.has(concept_id)) {
      errors.push({ code: 'bad_concept_id', path: `${path}.concept_id` });
    } else if (!hasConcept(knownConcepts, concept_id)) {
      errors.push({ code: 'unknown_concept', path: `${path}.concept_id` });
    }
  }

  const claim_md = checkText(errors, raw.claim_md, `${path}.claim_md`, { max: 2000 });

  let kind = raw.kind;
  if (kind === undefined || kind === null) {
    errors.push({ code: 'required', path: `${path}.kind` });
  } else if (typeof kind !== 'string' || !PROPOSITION_KINDS.includes(kind)) {
    errors.push({ code: 'bad_kind', path: `${path}.kind` });
  }

  const premises = [];
  if (raw.premises !== undefined && raw.premises !== null) {
    if (!Array.isArray(raw.premises) || raw.premises.length > 20) {
      errors.push({ code: 'bad_premises', path: `${path}.premises` });
    } else {
      const seen = new Set();
      raw.premises.forEach((pid, i) => {
        if (typeof pid !== 'string' || !PROPOSITION_ID_RE.test(pid) || UNSAFE_KEYS.has(pid)) {
          errors.push({ code: 'bad_premise_id', path: `${path}.premises[${i}]` });
          return;
        }
        if (proposition_id && pid === proposition_id) {
          errors.push({ code: 'self_premise', path: `${path}.premises[${i}]` });
          return;
        }
        if (!seen.has(pid)) {
          seen.add(pid);
          premises.push(pid);
        }
      });
    }
  }

  const citations = [];
  if (raw.citations !== undefined && raw.citations !== null) {
    if (!Array.isArray(raw.citations) || raw.citations.length > 16) {
      errors.push({ code: 'bad_citations', path: `${path}.citations` });
    } else {
      raw.citations.forEach((cit, i) => {
        const v = validateCitation(cit, { path: `${path}.citations[${i}]` });
        if (v.ok) citations.push(v.citation);
        else errors.push(...v.errors);
      });
    }
  }
  if (requireCitation && citations.length === 0) {
    errors.push({ code: 'citation_required', path: `${path}.citations` });
  }

  const resolvedOrigin = origin ?? (raw.origin !== undefined && raw.origin !== null ? raw.origin : 'note');
  if (typeof resolvedOrigin !== 'string' || !PROPOSITION_ORIGINS.includes(resolvedOrigin)) {
    errors.push({ code: 'bad_origin', path: `${path}.origin` });
  }

  let status = raw.status;
  if (status === undefined || status === null) {
    status = resolvedOrigin === 'course' ? 'verified' : 'tentative';
  } else if (typeof status !== 'string' || !PROPOSITION_STATUSES.includes(status)) {
    errors.push({ code: 'bad_status', path: `${path}.status` });
  }

  let mastery = DEFAULT_POLICY.mastery_prior;
  if (raw.mastery !== undefined && raw.mastery !== null) {
    if (typeof raw.mastery !== 'number' || !Number.isFinite(raw.mastery) || raw.mastery < 0 || raw.mastery > 1) {
      errors.push({ code: 'bad_mastery', path: `${path}.mastery` });
    } else {
      mastery = round4(raw.mastery);
    }
  }

  let evidence_count = 0;
  if (raw.evidence_count !== undefined && raw.evidence_count !== null) {
    if (!Number.isInteger(raw.evidence_count) || raw.evidence_count < 0) {
      errors.push({ code: 'bad_evidence_count', path: `${path}.evidence_count` });
    } else {
      evidence_count = raw.evidence_count;
    }
  }

  const provenance = {};
  if (raw.provenance !== undefined && raw.provenance !== null) {
    if (!isPlain(raw.provenance)) {
      errors.push({ code: 'not_object', path: `${path}.provenance` });
    } else {
      for (const k of Object.keys(raw.provenance)) {
        if (!PROVENANCE_KEYS.includes(k)) {
          errors.push({ code: 'unknown_key', path: `${path}.provenance.${safeKey(k)}` });
          continue;
        }
        const val = checkText(errors, raw.provenance[k], `${path}.provenance.${k}`, { max: 120, optional: true });
        if (val !== undefined) provenance[k] = val;
      }
    }
  }

  let taught_in;
  if (raw.taught_in !== undefined && raw.taught_in !== null) {
    const t = checkText(errors, raw.taught_in, `${path}.taught_in`, { max: 16, optional: true });
    if (t && !LECTURE_ID_RE.test(t)) errors.push({ code: 'bad_taught_in', path: `${path}.taught_in` });
    else if (t) {
      taught_in = t;
      if (!provenance.lecture_id) provenance.lecture_id = t;
    }
  }

  let updated_at = null;
  if (raw.updated_at !== undefined && raw.updated_at !== null) {
    const u = checkText(errors, raw.updated_at, `${path}.updated_at`, { max: 64, optional: true });
    if (u) updated_at = u;
  }

  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
  const proposition = {
    proposition_id,
    concept_id,
    claim_md,
    kind,
    premises,
    citations,
    status,
    mastery,
    evidence_count,
    origin: resolvedOrigin,
    provenance,
    ...(taught_in ? { taught_in } : {}),
    updated_at,
  };
  return { ok: true, proposition };
}

/** Returns true if adding `premises` for `propositionId` would create a cycle. */
export function hasPremiseCycle(map, propositionId, premises) {
  if (!Array.isArray(premises) || !premises.length) return false;
  const visited = new Set();
  const stack = [...premises];
  while (stack.length) {
    const id = stack.pop();
    if (id === propositionId) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = map instanceof Map ? map.get(id) : (own(map, id) ? map[id] : null);
    if (node && Array.isArray(node.premises)) {
      for (const p of node.premises) stack.push(p);
    }
  }
  return false;
}

/**
 * Single shared proposition mastery update helper used identically by both
 * `applyProposal()` (inbox reducer) and `PropositionLedger.recordEvidence()`.
 *
 * Uses `policy.mastery_update.alpha`, enforces the `status_thresholds.mastered`
 * (>= 0.8 default) floor, applies `policy.probe_weights` on tentative/probe
 * updates, and increments `evidence_count` on `verified`. Returns
 * `changed: false` when neither `correct`, `status`, nor `probe` is supplied.
 */
export function applyPropositionEvidence(prev, {
  correct = undefined, confidence = null, status = null, probe = null, alpha = null, policy = null,
} = {}) {
  const pol = isPlain(policy) ? policy : DEFAULT_POLICY;
  const prior = Number.isFinite(pol.mastery_prior) ? pol.mastery_prior : DEFAULT_POLICY.mastery_prior;
  const baseAlpha = typeof alpha === 'number' && Number.isFinite(alpha)
    ? alpha
    : (pol.mastery_update?.alpha ?? DEFAULT_POLICY.mastery_update.alpha);
  const effPolicy = {
    ...DEFAULT_POLICY,
    ...pol,
    mastery_prior: prior,
    mastery_update: { alpha: baseAlpha },
    status_thresholds: { ...DEFAULT_POLICY.status_thresholds, ...(isPlain(pol.status_thresholds) ? pol.status_thresholds : {}) },
    probe_weights: { ...DEFAULT_POLICY.probe_weights, ...(isPlain(pol.probe_weights) ? pol.probe_weights : {}) },
  };
  const masteredFloor = effPolicy.status_thresholds.mastered;

  const prevMastery = Number.isFinite(prev?.mastery) ? clamp(prev.mastery, 0, 1) : prior;
  const prevCount = Number.isInteger(prev?.evidence_count) && prev.evidence_count >= 0 ? prev.evidence_count : 0;
  const prevStatus = PROPOSITION_STATUSES.includes(prev?.status) ? prev.status : 'tentative';

  const hasCorrect = typeof correct === 'boolean';
  const hasStatus = status !== null && status !== undefined;
  const hasProbe = probe !== null && probe !== undefined;

  let mastery = prevMastery;
  let nextStatus = prevStatus;
  let evidence_count = prevCount;
  let changed = false;

  if (hasCorrect && correct === false && status === 'mastered') {
    throw new ApiError(400, 'contradictory_evidence', { detail: 'cannot_mark_incorrect_as_mastered' });
  }

  if (hasCorrect) {
    const effAlpha = confidenceAdjustedAlpha(baseAlpha, correct, confidence);
    const weight = hasProbe ? (effPolicy.probe_weights[probe] ?? 0.5) : 1;
    mastery = updateMastery(effPolicy, prevMastery, correct ? 1 : 0, weight, effAlpha);
    evidence_count = prevCount + 1;
    changed = true;

    if (isHighConfidenceMisconception(correct, confidence)) {
      nextStatus = 'misconception';
    } else if (mastery >= masteredFloor) {
      nextStatus = 'mastered';
    } else if (!correct) {
      if (nextStatus !== 'misconception') nextStatus = 'tentative';
    } else if (nextStatus === 'misconception') {
      nextStatus = mastery >= effPolicy.status_thresholds.proficient ? 'verified' : 'tentative';
    } else if (mastery >= effPolicy.status_thresholds.proficient) {
      nextStatus = 'verified';
    }
    if (hasStatus) {
      nextStatus = status;
      if (status === 'mastered') mastery = round4(Math.max(masteredFloor, mastery));
    }
  } else if (hasStatus || hasProbe) {
    changed = true;
    evidence_count = prevCount + 1;
    if (status === 'misconception') {
      const effAlpha = confidenceAdjustedAlpha(baseAlpha, false, 'high');
      mastery = updateMastery(effPolicy, prevMastery, 0, 1, effAlpha);
      nextStatus = 'misconception';
    } else if (status === 'mastered') {
      mastery = round4(Math.max(masteredFloor, updateMastery(effPolicy, prevMastery, 1, 1, baseAlpha)));
      nextStatus = 'mastered';
    } else if (status === 'tentative' || hasProbe) {
      const weight = effPolicy.probe_weights[probe || 'conceptual'] ?? 0.5;
      mastery = updateMastery(effPolicy, prevMastery, 0, weight, baseAlpha);
      if (!hasStatus) {
        if (prevStatus !== 'misconception') nextStatus = 'tentative';
      } else {
        nextStatus = status;
      }
    } else if (status === 'verified') {
      nextStatus = 'verified';
    }
  }

  return { mastery: round4(clamp(mastery, 0, 1)), status: nextStatus, evidence_count, changed };
}

function fsyncDir(dir) {
  let fd;
  try {
    fd = openSync(dir, constants.O_RDONLY | (constants.O_DIRECTORY || 0));
    fsyncSync(fd);
  } catch (e) {
    if (!['EINVAL', 'EBADF', 'EPERM', 'EROFS', 'EISDIR', 'ENOSYS'].includes(e?.code)) throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function assertSafePath(root, file) {
  let realRoot;
  try { realRoot = realpathSync(root); } catch { return; }
  const rel = relative(root, file);
  let at = root;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    at = join(at, parts[i]);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st) break;
    const isLast = i === parts.length - 1;
    if (st.isSymbolicLink() || (isLast ? !st.isFile() : !st.isDirectory())) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
    if (!inside(realRoot, realpathSync(at))) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
  }
}

function ensureSafeParent(root, dir) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const realRoot = realpathSync(root);
  const rel = relative(root, dir);
  let at = root;
  for (const part of rel.split(/[\\/]/).filter(Boolean)) {
    at = join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
      }
    } else {
      mkdirSync(at, { mode: 0o700 });
      try { chmodSync(at, 0o700); } catch { /* non-POSIX */ }
    }
  }
  if (!inside(realRoot, realpathSync(dir))) {
    throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
  }
}

function readJsonlNoFollow(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    if (!fstatSync(fd).isFile()) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
    return readFileSync(fd, 'utf8');
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e?.code === 'ENOENT') return null;
    if (e?.code === 'ELOOP') throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function atomicWrite(path, data) {
  const tmp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, data);
      try { fchmodSync(fd, 0o600); } catch { /* non-POSIX */ }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    renamed = true;
    fsyncDir(dirname(path));
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp); } catch { /* already removed */ }
    }
  }
}

function cloneProp(p) {
  return structuredClone(p);
}

function normalizeArxivId(id) {
  if (typeof id !== 'string') return '';
  return id.trim().replace(/^arxiv[-:]/i, '').replace(/v\d+$/i, '').toLowerCase();
}

function matchesPaper(prop, paperId) {
  if (!paperId) return true;
  if (prop.provenance?.paper_id === paperId) return true;
  const normalized = normalizeArxivId(paperId);
  if (prop.provenance?.paper_id && normalized && ARXIV_ID_RE.test(normalized) &&
      normalizeArxivId(prop.provenance.paper_id) === normalized) {
    return true;
  }
  for (const c of prop.citations || []) {
    if (c.source_id === paperId) return true;
    if (c.arxiv_id) {
      if (c.arxiv_id === paperId || `arxiv-${c.arxiv_id}` === paperId) return true;
      if (normalized && normalizeArxivId(c.arxiv_id) === normalized) return true;
    }
  }
  return false;
}

/** Compares all persisted content/metadata fields of two proposition records. */
export function propositionsContentEqual(a, b) {
  if (!isPlain(a) || !isPlain(b)) return false;
  return a.claim_md === b.claim_md &&
    a.concept_id === b.concept_id &&
    a.kind === b.kind &&
    (a.origin ?? null) === (b.origin ?? null) &&
    (a.taught_in ?? null) === (b.taught_in ?? null) &&
    JSON.stringify(a.premises || []) === JSON.stringify(b.premises || []) &&
    JSON.stringify(a.citations || []) === JSON.stringify(b.citations || []) &&
    JSON.stringify(a.provenance || {}) === JSON.stringify(b.provenance || {});
}

export class PropositionLedger {
  #root;
  #file;
  #lock;
  #now;
  #onMaterialized;
  #knownConcepts;
  #authored = new Map();
  #overrides = new Map();
  #loaded = false;

  /**
   * @param {{dataRoot?: ?string, seriesId?: ?string, authored?: Array<Object>,
   *          knownConcepts?: ?(Set<string>|Array<string>|Function|Object),
   *          lock?: ?Object, now?: function(): number,
   *          onMaterialized?: ?function(Array<string>, Object): void}} options
   */
  constructor({ dataRoot = null, seriesId = null, authored = [], knownConcepts = null, lock = null, now = Date.now, onMaterialized = null } = {}) {
    this.#root = typeof dataRoot === 'string' && dataRoot && isAbsolute(dataRoot) ? resolve(dataRoot) : null;
    if (seriesId !== null && seriesId !== undefined) {
      if (typeof seriesId !== 'string' || !SERIES_ID_RE.test(seriesId)) {
        throw new ApiError(400, 'bad_series_id');
      }
      this.#file = this.#root ? join(this.#root, 'learner_repo', 'state', seriesId, 'propositions.jsonl') : null;
    } else {
      this.#file = this.#root ? join(this.#root, 'learner_repo', 'propositions', 'standalone.jsonl') : null;
    }
    this.#lock = lock;
    this.#now = now;
    this.#onMaterialized = onMaterialized;
    this.#knownConcepts = knownConcepts;
    this.setAuthored(authored);
  }

  get path() { return this.#file; }

  /** Replaces the read-only authored propositions (e.g. from `concept_graph.json`). */
  setAuthored(authored = []) {
    this.#authored.clear();
    if (!Array.isArray(authored)) return;
    for (const raw of authored) {
      const v = validateProposition(raw, { origin: 'course' });
      if (v.ok) this.#authored.set(v.proposition.proposition_id, v.proposition);
    }
  }

  #ensureLoaded() {
    if (this.#loaded) return;
    const next = new Map();
    if (!this.#root || !this.#file) {
      this.#overrides = next;
      this.#loaded = true;
      return;
    }
    assertSafePath(this.#root, this.#file);
    let text;
    try {
      text = readJsonlNoFollow(this.#file);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(503, 'storage_unavailable', { detail: 'propositions_unreadable' });
    }
    if (text) {
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed;
        try { parsed = JSON.parse(trimmed); } catch {
          throw new ApiError(503, 'storage_unavailable', { detail: 'propositions_corrupt' });
        }
        const v = validateProposition(parsed, { origin: parsed?.origin || 'note' });
        if (!v.ok) {
          throw new ApiError(503, 'storage_unavailable', { detail: 'propositions_corrupt' });
        }
        next.set(v.proposition.proposition_id, v.proposition);
      }
    }
    this.#overrides = next;
    this.#loaded = true;
  }

  #mergedMap() {
    this.#ensureLoaded();
    const merged = new Map();
    for (const [id, p] of this.#authored) merged.set(id, p);
    for (const [id, p] of this.#overrides) merged.set(id, p);
    return merged;
  }

  #persist(label, nextOverrides) {
    if (!this.#root || !this.#file) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'data_root_missing' });
    }
    if (this.#lock && !this.#lock.held) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'not_writer' });
    }
    try {
      ensureSafeParent(this.#root, dirname(this.#file));
      assertSafePath(this.#root, this.#file);
      const ids = [...nextOverrides.keys()].sort();
      const body = ids.map((id) => `${JSON.stringify(nextOverrides.get(id))}\n`).join('');
      atomicWrite(this.#file, body);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(503, 'storage_unavailable', { detail: 'propositions_not_writable' });
    }
    // Commit in-memory overrides only after durable atomicWrite succeeds.
    this.#overrides = nextOverrides;
    if (this.#onMaterialized) {
      try { this.#onMaterialized([this.#file], { significant: true, label }); } catch { /* retried by repo layer */ }
    }
  }

  /** Lists merged propositions matching optional filters, sorted by ID. */
  list({ concept_id, status, paper_id, query, origin, kind } = {}) {
    const merged = this.#mergedMap();
    const q = typeof query === 'string' && query.trim() ? query.trim().toLowerCase() : null;
    const out = [];
    for (const p of merged.values()) {
      if (concept_id && p.concept_id !== concept_id) continue;
      if (status && p.status !== status) continue;
      if (origin && p.origin !== origin) continue;
      if (kind && p.kind !== kind) continue;
      if (paper_id && !matchesPaper(p, paper_id)) continue;
      if (q) {
        const hay = [
          p.proposition_id,
          p.concept_id,
          p.claim_md,
          ...(p.citations || []).flatMap((c) => [c.title, c.section, c.note, c.arxiv_id]),
        ].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(cloneProp(p));
    }
    out.sort((a, b) => a.proposition_id.localeCompare(b.proposition_id));
    return out;
  }

  /** Returns one cloned proposition by ID, or null. */
  get(id) {
    if (typeof id !== 'string' || UNSAFE_KEYS.has(id) || !PROPOSITION_ID_RE.test(id)) return null;
    this.#ensureLoaded();
    if (this.#overrides.has(id)) return cloneProp(this.#overrides.get(id));
    if (this.#authored.has(id)) return cloneProp(this.#authored.get(id));
    return null;
  }

  /**
   * Validates, strips untrusted `status`/`mastery`/`evidence_count` fields,
   * merges with any existing entry, checks concept membership and acyclicity,
   * and returns the prepared proposition without writing to disk.
   */
  prepareUpsert(raw, origin = null, { at = null, knownConcepts = undefined } = {}) {
    if (!isPlain(raw)) {
      throw new ApiError(400, 'invalid_proposition', { errors: [{ code: 'not_object', path: '$' }] });
    }
    if (origin !== null && origin !== undefined && !PROPOSITION_ORIGINS.includes(origin)) {
      throw new ApiError(400, 'invalid_proposition', { errors: [{ code: 'bad_origin', path: '$.origin' }] });
    }
    const merged = this.#mergedMap();
    const id = typeof raw.proposition_id === 'string' ? raw.proposition_id.trim() : '';
    const existing = id && !UNSAFE_KEYS.has(id) ? merged.get(id) || null : null;

    // Reject unknown keys against the incoming payload directly before merging.
    for (const k of Object.keys(raw)) {
      if (!PROPOSITION_KEYS.includes(k)) {
        throw new ApiError(400, 'invalid_proposition', { errors: [{ code: 'unknown_key', path: `$.${safeKey(k)}` }] });
      }
    }

    // Learner mastery metrics are computed strictly by `recordEvidence` / inbox
    // reducers, never supplied directly through upsert payloads.
    const sanitized = { ...raw };
    delete sanitized.status;
    delete sanitized.mastery;
    delete sanitized.evidence_count;

    const hasPaperId = isPlain(sanitized.provenance) &&
      typeof sanitized.provenance.paper_id === 'string' && sanitized.provenance.paper_id.trim() !== '';
    const explicitRawOrigin = own(sanitized, 'origin') && sanitized.origin !== undefined && sanitized.origin !== null
      ? sanitized.origin : null;
    const effectiveOrigin = origin ?? explicitRawOrigin ?? existing?.origin ?? (hasPaperId ? 'paper' : 'note');

    const claimChanged = Boolean(existing && own(sanitized, 'claim_md') && typeof sanitized.claim_md === 'string' &&
      sanitized.claim_md.trim() !== existing.claim_md);
    const conceptChanged = Boolean(existing && own(sanitized, 'concept_id') && typeof sanitized.concept_id === 'string' &&
      sanitized.concept_id.trim() !== existing.concept_id);

    // Never allow tutor proposals or claim/concept/origin rewrites to overwrite
    // a course-authored proposition.
    if (existing && existing.origin === 'course' &&
        (effectiveOrigin === 'tutor' || (effectiveOrigin !== 'course' && (origin !== null || explicitRawOrigin !== null)) ||
          claimChanged || conceptChanged)) {
      throw new ApiError(403, 'course_proposition_immutable', {
        errors: [{ code: 'course_proposition_immutable', path: '$.proposition_id' }],
      });
    }

    const combined = existing ? { ...cloneProp(existing), ...sanitized } : sanitized;
    if (existing && own(sanitized, 'provenance') && isPlain(sanitized.provenance)) {
      combined.provenance = { ...(existing.provenance || {}), ...sanitized.provenance };
    }
    if (claimChanged || conceptChanged) {
      combined.status = 'tentative';
      combined.mastery = DEFAULT_POLICY.mastery_prior;
      combined.evidence_count = 0;
    }
    const conceptCheck = knownConcepts !== undefined ? knownConcepts : this.#knownConcepts;
    const v = validateProposition(combined, { origin: effectiveOrigin, knownConcepts: conceptCheck });
    if (!v.ok) {
      throw new ApiError(400, 'invalid_proposition', { errors: v.errors });
    }
    const prop = v.proposition;
    if (hasPremiseCycle(merged, prop.proposition_id, prop.premises)) {
      throw new ApiError(400, 'invalid_proposition', { errors: [{ code: 'premise_cycle', path: '$.premises' }] });
    }
    prop.updated_at = typeof at === 'string' && at ? at : new Date(this.#now()).toISOString();
    return { proposition: cloneProp(prop), existing: existing ? cloneProp(existing) : null };
  }

  /** Idempotently writes a WAL-committed / pre-validated proposition snapshot. */
  applyPrepared(prop, { label = 'proposition updated' } = {}) {
    if (!isPlain(prop)) throw new ApiError(400, 'invalid_proposition');
    const v = validateProposition(prop, { origin: prop.origin || 'note' });
    if (!v.ok) throw new ApiError(400, 'invalid_proposition', { errors: v.errors });
    const merged = this.#mergedMap();
    if (hasPremiseCycle(merged, v.proposition.proposition_id, v.proposition.premises)) {
      throw new ApiError(400, 'invalid_proposition', { errors: [{ code: 'premise_cycle', path: '$.premises' }] });
    }
    const nextOverrides = new Map(this.#overrides);
    nextOverrides.set(v.proposition.proposition_id, v.proposition);
    this.#persist(label, nextOverrides);
    return cloneProp(v.proposition);
  }

  /** Validates, merges (if updating), checks acyclicity, and persists one proposition. */
  upsert(raw, origin = null, { at = null, knownConcepts = undefined } = {}) {
    const { proposition } = this.prepareUpsert(raw, origin, { at, knownConcepts });
    const nextOverrides = new Map(this.#overrides);
    nextOverrides.set(proposition.proposition_id, proposition);
    this.#persist('proposition updated', nextOverrides);
    return cloneProp(proposition);
  }

  /**
   * Records confidence-weighted mastery evidence for an existing proposition
   * using the shared `applyPropositionEvidence()` math. Clean no-op (no write
   * or commit) when `correct`, `status`, and `probe` are all omitted.
   */
  recordEvidence(id, {
    correct, confidence = null, status = null, probe = null, alpha = null, policy = null, at = null,
  } = {}) {
    if (typeof id !== 'string' || UNSAFE_KEYS.has(id) || !PROPOSITION_ID_RE.test(id)) {
      throw new ApiError(400, 'invalid_proposition_id');
    }
    if (confidence !== null && confidence !== undefined && !CONFIDENCE_LEVELS.includes(confidence)) {
      throw new ApiError(400, 'invalid_confidence');
    }
    if (status !== null && status !== undefined && !PROPOSITION_STATUSES.includes(status)) {
      throw new ApiError(400, 'invalid_status');
    }
    if (probe !== null && probe !== undefined && !PROBES.includes(probe)) {
      throw new ApiError(400, 'invalid_probe');
    }
    const merged = this.#mergedMap();
    const existing = merged.get(id);
    if (!existing) throw new ApiError(404, 'unknown_proposition');

    const update = applyPropositionEvidence(existing, { correct, confidence, status, probe, alpha, policy });
    if (!update.changed) return cloneProp(existing);

    const next = cloneProp(existing);
    next.mastery = update.mastery;
    next.status = update.status;
    next.evidence_count = update.evidence_count;
    next.updated_at = typeof at === 'string' && at ? at : new Date(this.#now()).toISOString();
    const nextOverrides = new Map(this.#overrides);
    nextOverrides.set(id, next);
    this.#persist('proposition evidence recorded', nextOverrides);
    return cloneProp(next);
  }

  /**
   * Heals the ledger from WAL-committed `learner_state.proposition_mastery`
   * (and any pending tutor-proposed propositions) after a crash between
   * `Storage.commit()` and writing `propositions.jsonl`. No-op when aligned.
   * @return {boolean} true if any entry was written.
   */
  reconcile(masteryMap, pendingProps = []) {
    const entries = isPlain(masteryMap) ? Object.entries(masteryMap) : [];
    const pending = Array.isArray(pendingProps) ? pendingProps : (isPlain(pendingProps) ? Object.values(pendingProps) : []);
    if (!entries.length && !pending.length) return false;
    this.#ensureLoaded();
    const nextOverrides = new Map(this.#overrides);
    const merged = new Map(this.#authored);
    for (const [k, v] of nextOverrides) merged.set(k, v);
    let changed = false;

    for (const raw of pending) {
      if (!isPlain(raw)) continue;
      const v = validateProposition(raw, { origin: raw.origin || 'tutor' });
      if (!v.ok) continue;
      const prop = v.proposition;
      if (hasPremiseCycle(merged, prop.proposition_id, prop.premises)) continue;
      const existing = merged.get(prop.proposition_id);
      if (existing) {
        const pTs = typeof prop.updated_at === 'string' ? Date.parse(prop.updated_at) : NaN;
        const eTs = typeof existing.updated_at === 'string' ? Date.parse(existing.updated_at) : NaN;
        const eCount = Number.isInteger(existing.evidence_count) ? existing.evidence_count : 0;
        const sameTs = (!Number.isFinite(pTs) && !Number.isFinite(eTs)) || pTs === eTs;
        const contentDiffers = !propositionsContentEqual(prop, existing);
        const pAhead = (Number.isFinite(pTs) && (!Number.isFinite(eTs) || pTs > eTs)) ||
          (sameTs && (prop.evidence_count > eCount || contentDiffers));
        if (!pAhead) continue;
      }
      nextOverrides.set(prop.proposition_id, prop);
      merged.set(prop.proposition_id, prop);
      changed = true;
    }

    for (const [id, entry] of entries) {
      if (!own(masteryMap, id) || !isPlain(entry)) continue;
      if (typeof id !== 'string' || UNSAFE_KEYS.has(id) || !PROPOSITION_ID_RE.test(id)) continue;
      if (typeof entry.mastery !== 'number' || !Number.isFinite(entry.mastery)) continue;
      if (!PROPOSITION_STATUSES.includes(entry.status)) continue;
      if (!Number.isInteger(entry.evidence_count) || entry.evidence_count < 0) continue;
      const existing = merged.get(id);
      if (!existing) continue;
      const entryTs = typeof entry.updated_at === 'string' ? Date.parse(entry.updated_at) : NaN;
      const existingTs = typeof existing.updated_at === 'string' ? Date.parse(existing.updated_at) : NaN;
      const existingCount = Number.isInteger(existing.evidence_count) ? existing.evidence_count : 0;
      const bothMissing = !Number.isFinite(entryTs) && !Number.isFinite(existingTs);
      const sameTs = Number.isFinite(entryTs) && Number.isFinite(existingTs) && entryTs === existingTs;
      const entryAhead =
        (Number.isFinite(entryTs) && (!Number.isFinite(existingTs) || entryTs > existingTs)) ||
        ((bothMissing || sameTs) && entry.evidence_count > existingCount);
      if (!entryAhead) continue;
      const mastery = round4(clamp(entry.mastery, 0, 1));
      if (existing.mastery === mastery && existing.status === entry.status && existingCount === entry.evidence_count) continue;
      const patched = cloneProp(existing);
      patched.mastery = mastery;
      patched.status = entry.status;
      patched.evidence_count = entry.evidence_count;
      if (typeof entry.updated_at === 'string') patched.updated_at = entry.updated_at;
      nextOverrides.set(id, patched);
      merged.set(id, patched);
      changed = true;
    }

    if (!changed) return false;
    this.#persist('propositions reconciled', nextOverrides);
    return true;
  }

  /**
   * BFS over `premises[]` returning unmastered or misconception prerequisite
   * propositions along with their recommended `citations[]` (including paper
   * `section`).
   */
  brokenPremises(id, options = {}) {
    return findBrokenPremises(this.#mergedMap(), id, options);
  }

  /** Plain-object snapshot of all merged propositions. */
  toMap() {
    const out = {};
    for (const p of this.list()) out[p.proposition_id] = p;
    return out;
  }

  /** Lightweight summary counts for course/gaps responses. */
  summary() {
    const merged = this.#mergedMap();
    const by_status = { verified: 0, tentative: 0, misconception: 0, mastered: 0 };
    let with_citations = 0;
    for (const p of merged.values()) {
      if (own(by_status, p.status)) by_status[p.status] += 1;
      if (Array.isArray(p.citations) && p.citations.length > 0) with_citations += 1;
    }
    return {
      total: merged.size,
      by_status,
      misconceptions: by_status.misconception,
      mastered: by_status.mastered,
      with_citations,
    };
  }
}

export { findBrokenPremises };
