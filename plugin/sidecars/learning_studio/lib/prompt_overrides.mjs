/**
 * @fileoverview Machine-local, versioned prompt persona overrides stored under
 * `${dataRoot}/prompt_overrides/<role>.json` (outside `courses/` and
 * `learner_repo/`, so overrides are never committed or pushed).
 *
 * Overrides customize only the persona fragment for each role; the immutable
 * protocol envelope (`LEARNING_STUDIO_*_V1`, `CONTEXT_JSON`, security
 * boundaries, `proposal_path`) stays strictly separate and cannot be spoofed.
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { ApiError } from './gap_engine.mjs';

export const PROMPT_ROLES = Object.freeze([
  'tutor',
  'course_author',
  'course_evolve',
  'book_to_course',
  'paper_reader',
  'study_notes',
  'prober',
]);

export const MAX_OVERRIDE_CHARS = 4000;
export const MAX_NOTE_CHARS = 240;
const MAX_REVISIONS = 50;
const MAX_LCS_CELLS = 250_000;

// Reject any attempt to smuggle protocol headers or envelope delimiters
// anywhere in the text (case-insensitive, without \b word boundaries).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const FORMAT_CHARS_GLOBAL_RE = /\p{Cf}/gu;
export const PROTOCOL_SPOOF_RE = /LEARNING_STUDIO_|CONTEXT_JSON\s*:|(?:BEGIN_|END_)?PERSONA_PREFERENCES/i;
const PROTOCOL_SPOOF_GLOBAL_RE = /LEARNING_STUDIO_[A-Z0-9_]*|CONTEXT_JSON\s*:|(?:BEGIN_|END_)?PERSONA_PREFERENCES/gi;

/** Returns true if `text` contains any protocol header or persona boundary marker. */
export function hasProtocolSpoof(text) {
  if (typeof text !== 'string') return false;
  const stripped = text.replace(FORMAT_CHARS_GLOBAL_RE, '');
  const normalized = stripped.normalize('NFKC').replace(FORMAT_CHARS_GLOBAL_RE, '');
  return PROTOCOL_SPOOF_RE.test(text) || PROTOCOL_SPOOF_RE.test(normalized);
}

/**
 * Normalizes and neutralizes a persona fragment so it cannot spoof protocol
 * headers, `CONTEXT_JSON:`, or persona boundary markers (even when preceded by
 * word characters such as `_` or `x`, or obfuscated with Unicode Cf/NFKC).
 */
export function sanitizePersonaFragment(raw, { maxChars = MAX_OVERRIDE_CHARS } = {}) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .replace(FORMAT_CHARS_GLOBAL_RE, '')
    .normalize('NFKC')
    .replace(FORMAT_CHARS_GLOBAL_RE, '')
    .replace(/[\u2028\u2029]/g, '\n')
    .trim();
  if (!cleaned) return '';
  const cap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : MAX_OVERRIDE_CHARS;
  const clipped = cleaned.length > cap ? cleaned.slice(0, cap) : cleaned;
  return clipped
    .replace(PROTOCOL_SPOOF_GLOBAL_RE, (m) => (/^CONTEXT_JSON/i.test(m) ? '[quoted]:' : '[quoted]'))
    .replace(/</g, '‹').replace(/>/g, '›').replace(/`/g, '\'')
    .trim();
}

export const DEFAULT_PERSONAS = Object.freeze({
  tutor: [
    'Act as a rigorous, encouraging technical tutor.',
    'Explain concepts from first principles using concrete examples, clear intuition, and exact notation matching the lecture.',
    'When a learner makes a high-confidence mistake, acknowledge their line of reasoning first and gently isolate the broken assumption.',
    'Keep explanations concise, pinpoint prerequisite propositions and exact paper sections when helpful, and end with one check for understanding.',
  ].join('\n'),
  course_author: [
    'Act as a meticulous curriculum architect and domain researcher.',
    'Design coherent, prerequisite-ordered learning paths grounded strictly in verified primary sources, papers, and authoritative textbooks.',
    'State explicit atomic propositions with reasoning-chain premises, exact paper sections, and crisp prediction-before-explanation prompts.',
  ].join('\n'),
  course_evolve: [
    'Act as a careful course maintainer preparing a minimal, reviewable contribution branch.',
    'Preserve existing concept IDs, lecture numbering, contiguous time budgets, and DAG acyclicity.',
    'Document every newly introduced source in the root COPYRIGHT.md and keep edits focused on the learner request.',
  ].join('\n'),
  book_to_course: [
    'Act as an instructional designer distilling a textbook into an active, project-driven course.',
    'Map chapters into balanced lectures with clear prerequisites, worked intuition, and concrete self-check exercises rather than passive summaries.',
    'Record every referenced chapter, edition, and supplementary paper in COPYRIGHT.md without fabricating quotations or citations.',
  ].join('\n'),
  paper_reader: [
    'Act as an expert research-paper co-reader.',
    'Anchor every explanation to the exact section, page, equation, or quoted passage, calibrated to the learner mastery and open gaps.',
    'Highlight hidden assumptions, tradeoffs, and exact links to prerequisite or follow-up papers; keep code scaffolds minimal, clean, and testable.',
  ].join('\n'),
  study_notes: [
    'Act as a precise, collaborative study-note editor.',
    'Preserve the learner voice when refining or expanding notes, flag subtle misconceptions clearly, and extract atomic cited propositions with premises.',
    'Prefer tight structure, clear headings, and concrete counterexamples over filler prose.',
  ].join('\n'),
  prober: [
    'Act as a crisp, low-friction diagnostic interviewer.',
    'Ask focused, un-cued questions that separate genuine conceptual mastery from surface recall, and invite brief think-out-loud reasoning.',
    'Adapt quickly to missed prerequisites without lecturing until the diagnostic check finishes.',
  ].join('\n'),
});

const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const field = (d, k) => (own(d, k) ? d[k] : undefined);

function strictKeys(data, allowed) {
  if (!isPlain(data)) throw new ApiError(400, 'invalid_request');
  for (const k of Object.keys(data)) {
    if (!allowed.includes(k)) throw new ApiError(400, 'unknown_field');
  }
}

function assertRole(role) {
  if (typeof role !== 'string' || !PROMPT_ROLES.includes(role)) {
    throw new ApiError(400, 'unknown_role');
  }
  return role;
}

function inside(root, candidate) {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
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

function ensureSafeDir(root, dir) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const realRoot = realpathSync(root);
  const rel = relative(root, dir);
  let at = root;
  for (const part of rel.split(/[\\/]/)) {
    if (!part) continue;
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

function assertSafeTarget(root, dir, file) {
  let realRoot;
  try { realRoot = realpathSync(root); } catch { return; }
  const dirSt = lstatSync(dir, { throwIfNoEntry: false });
  if (dirSt) {
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory() || !inside(realRoot, realpathSync(dir))) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
  }
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile() || !inside(realRoot, realpathSync(file))) {
    throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
  }
}

function readNoFollow(file) {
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

function validateOverrideText(raw) {
  if (typeof raw !== 'string') throw new ApiError(400, 'invalid_override_text');
  if (CONTROL_CHARS_RE.test(raw)) throw new ApiError(400, 'invalid_override_text');
  const trimmed = raw.replace(/\r\n?/g, '\n').trim();
  if (!trimmed.length) throw new ApiError(400, 'invalid_override_text');
  if (trimmed.length > MAX_OVERRIDE_CHARS) throw new ApiError(400, 'override_too_long');
  if (hasProtocolSpoof(trimmed)) throw new ApiError(400, 'protocol_header_not_allowed');
  return trimmed;
}

function validateNote(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new ApiError(400, 'invalid_note');
  if (CONTROL_CHARS_RE.test(raw)) throw new ApiError(400, 'invalid_note');
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (trimmed.length > MAX_NOTE_CHARS) throw new ApiError(400, 'note_too_long');
  return trimmed;
}

function splitLines(text) {
  const s = String(text ?? '').replace(/\r\n?/g, '\n');
  return s.length === 0 ? [] : s.split('\n');
}

function buildHunks(ops, contextLines = 3) {
  const changeIndices = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== 'context') changeIndices.push(i);
  }
  if (!changeIndices.length) return [];
  const ranges = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) prev.end = end;
    else ranges.push({ start, end });
  }
  return ranges.map(({ start, end }) => {
    const slice = ops.slice(start, end + 1);
    const oldEntries = slice.filter((l) => l.type !== 'add');
    const newEntries = slice.filter((l) => l.type !== 'remove');
    return {
      old_start: oldEntries.length ? oldEntries[0].old_line : (slice[0]?.new_line ?? 1),
      old_lines: oldEntries.length,
      new_start: newEntries.length ? newEntries[0].new_line : (slice[0]?.old_line ?? 1),
      new_lines: newEntries.length,
      lines: slice,
    };
  });
}

/**
 * Computes a deterministic line-level diff between `baseText` and `customText`.
 * Uses LCS dynamic programming up to `MAX_LCS_CELLS`, falling back to a
 * prefix/suffix diff for very large line counts.
 *
 * @return {{hunks: Array<Object>, added: number, removed: number, unchanged: number}}
 */
export function computeLineDiff(baseText, customText, { context = 3 } = {}) {
  const a = splitLines(baseText);
  const b = splitLines(customText);
  const n = a.length;
  const m = b.length;

  let ops;
  if (n === 0 && m === 0) {
    ops = [];
  } else if (n * m <= MAX_LCS_CELLS) {
    const cols = m + 1;
    const dp = new Int32Array((n + 1) * cols);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
        else dp[i * cols + j] = Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)]);
      }
    }
    ops = [];
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        ops.push({ type: 'context', text: a[i], old_line: i + 1, new_line: j + 1 });
        i += 1;
        j += 1;
      } else if (i < n && (j === m || dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)])) {
        ops.push({ type: 'remove', text: a[i], old_line: i + 1 });
        i += 1;
      } else {
        ops.push({ type: 'add', text: b[j], new_line: j + 1 });
        j += 1;
      }
    }
  } else {
    let prefix = 0;
    while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix += 1;
    ops = [];
    for (let i = 0; i < prefix; i++) ops.push({ type: 'context', text: a[i], old_line: i + 1, new_line: i + 1 });
    for (let i = prefix; i < n - suffix; i++) ops.push({ type: 'remove', text: a[i], old_line: i + 1 });
    for (let j = prefix; j < m - suffix; j++) ops.push({ type: 'add', text: b[j], new_line: j + 1 });
    for (let k = 0; k < suffix; k++) {
      ops.push({ type: 'context', text: a[n - suffix + k], old_line: n - suffix + k + 1, new_line: m - suffix + k + 1 });
    }
  }

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const op of ops) {
    if (op.type === 'add') added += 1;
    else if (op.type === 'remove') removed += 1;
    else unchanged += 1;
  }
  const ctx = Number.isInteger(context) && context >= 0 ? context : 3;
  return { hunks: buildHunks(ops, ctx), added, removed, unchanged };
}

function emptyRecord(role) {
  return {
    schema_version: 1,
    role,
    current_revision: 0,
    active: null,
    history: [],
    updated_at: null,
  };
}

function normalizeStoredRecord(role, raw) {
  if (!isPlain(raw) || raw.role !== role) return null;
  const current = Number.isInteger(raw.current_revision) && raw.current_revision >= 0 ? raw.current_revision : 0;
  const sanitizeEntry = (e) => {
    if (!isPlain(e) || !Number.isInteger(e.revision) || e.revision < 1) return null;
    let text = null;
    if (e.text !== null && e.text !== undefined) {
      try { text = validateOverrideText(e.text); } catch { return null; }
    }
    const note = typeof e.note === 'string' && !CONTROL_CHARS_RE.test(e.note) ? e.note.slice(0, MAX_NOTE_CHARS) : '';
    const action = ['update', 'revert', 'reset'].includes(e.action) ? e.action : 'update';
    const updated_at = typeof e.updated_at === 'string' ? e.updated_at : null;
    return { revision: e.revision, text, note, action, updated_at };
  };
  const history = Array.isArray(raw.history) ? raw.history.map(sanitizeEntry).filter(Boolean).slice(-MAX_REVISIONS) : [];
  let active = null;
  if (isPlain(raw.active)) {
    const a = sanitizeEntry(raw.active);
    if (a && typeof a.text === 'string') {
      active = { revision: a.revision, text: a.text, note: a.note, updated_at: a.updated_at };
    }
  }
  const maxRev = history.reduce((m, h) => Math.max(m, h.revision), current);
  return {
    schema_version: 1,
    role,
    current_revision: maxRev,
    active,
    history,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : (active?.updated_at ?? null),
  };
}

export class PromptOverrideStore {
  #root;
  #dir;
  #lock;
  #now;

  /** @param {{dataRoot: ?string, lock?: ?Object, now?: function(): number}} options */
  constructor({ dataRoot = null, lock = null, now = Date.now } = {}) {
    this.#root = typeof dataRoot === 'string' && dataRoot && isAbsolute(dataRoot) ? resolve(dataRoot) : null;
    this.#dir = this.#root ? join(this.#root, 'prompt_overrides') : null;
    this.#lock = lock;
    this.#now = now;
  }

  get dir() { return this.#dir; }

  pathFor(role) {
    const r = assertRole(role);
    return this.#dir ? join(this.#dir, `${r}.json`) : null;
  }

  #quarantine(file) {
    if (this.#lock && !this.#lock.held) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'prompt_override_corrupt' });
    }
    const quarantined = `${file}.corrupt.${this.#now()}.${randomBytes(4).toString('hex')}`;
    try {
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile()) {
        renameSync(file, quarantined);
        fsyncDir(dirname(file));
      }
    } catch {
      throw new ApiError(503, 'storage_unavailable', { detail: 'prompt_override_corrupt' });
    }
    return quarantined;
  }

  #read(role) {
    if (!this.#root) return emptyRecord(role);
    const file = join(this.#dir, `${role}.json`);
    assertSafeTarget(this.#root, this.#dir, file);
    const rawText = readNoFollow(file);
    if (rawText === null) return emptyRecord(role);
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.#quarantine(file);
      return emptyRecord(role);
    }
    const normalized = normalizeStoredRecord(role, parsed);
    if (!normalized) {
      this.#quarantine(file);
      return emptyRecord(role);
    }
    return normalized;
  }

  #write(role, record) {
    if (!this.#root) throw new ApiError(503, 'storage_unavailable', { detail: 'data_root_missing' });
    if (this.#lock && !this.#lock.held) throw new ApiError(503, 'storage_unavailable', { detail: 'not_writer' });
    const file = join(this.#dir, `${role}.json`);
    try {
      ensureSafeDir(this.#root, this.#dir);
      assertSafeTarget(this.#root, this.#dir, file);
      atomicWrite(file, `${JSON.stringify(record, null, 2)}\n`);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(503, 'storage_unavailable', { detail: 'prompt_overrides_not_writable' });
    }
  }

  #view(role, record) {
    const default_text = DEFAULT_PERSONAS[role];
    const custom_text = record.active ? record.active.text : null;
    const effective_text = custom_text ?? default_text;
    return {
      role,
      default_text,
      custom_text,
      effective_text,
      is_custom: custom_text !== null,
      current_revision: record.current_revision,
      updated_at: record.updated_at,
      history: record.history.map((h) => ({ ...h })),
      diff: computeLineDiff(default_text, effective_text),
    };
  }

  list() {
    return PROMPT_ROLES.map((role) => this.get(role));
  }

  get(role) {
    const r = assertRole(role);
    return this.#view(r, this.#read(r));
  }

  effectiveFragment(role) {
    const r = assertRole(role);
    const rec = this.#read(r);
    return rec.active ? rec.active.text : DEFAULT_PERSONAS[r];
  }

  update(role, data = {}) {
    const r = assertRole(role);
    strictKeys(data, ['text', 'note']);
    const text = validateOverrideText(field(data, 'text'));
    const note = validateNote(field(data, 'note'));
    const rec = this.#read(r);
    const nowIso = new Date(this.#now()).toISOString();
    const revision = rec.current_revision + 1;
    const entry = { revision, text, note, action: 'update', updated_at: nowIso };
    rec.current_revision = revision;
    rec.active = { revision, text, note, updated_at: nowIso };
    rec.history = [...rec.history, entry].slice(-MAX_REVISIONS);
    rec.updated_at = nowIso;
    this.#write(r, rec);
    return this.#view(r, rec);
  }

  revert(role, revision) {
    const r = assertRole(role);
    if (!Number.isInteger(revision) || revision < 1) {
      throw new ApiError(400, 'invalid_revision');
    }
    const rec = this.#read(r);
    const target = rec.history.find((h) => h.revision === revision);
    if (!target) throw new ApiError(404, 'unknown_revision');
    const nowIso = new Date(this.#now()).toISOString();
    const nextRev = rec.current_revision + 1;
    const note = `Reverted to revision ${revision}`;
    const entry = { revision: nextRev, text: target.text, note, action: 'revert', updated_at: nowIso };
    rec.current_revision = nextRev;
    rec.active = target.text !== null ? { revision: nextRev, text: target.text, note, updated_at: nowIso } : null;
    rec.history = [...rec.history, entry].slice(-MAX_REVISIONS);
    rec.updated_at = nowIso;
    this.#write(r, rec);
    return this.#view(r, rec);
  }

  reset(role) {
    const r = assertRole(role);
    const rec = this.#read(r);
    if (rec.active === null) return this.#view(r, rec);
    const nowIso = new Date(this.#now()).toISOString();
    const nextRev = rec.current_revision + 1;
    const entry = { revision: nextRev, text: null, note: 'Reset to default', action: 'reset', updated_at: nowIso };
    rec.current_revision = nextRev;
    rec.active = null;
    rec.history = [...rec.history, entry].slice(-MAX_REVISIONS);
    rec.updated_at = nowIso;
    this.#write(r, rec);
    return this.#view(r, rec);
  }
}
