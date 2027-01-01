/**
 * @fileoverview Local study activity, time-spent tracking, and action log for
 * Learning Studio.
 *
 * Stored exclusively under `${dataRoot}/local/` (outside `learner_repo/`), so
 * frequent time pings and UI actions never pollute Git history or bump
 * `learner_state.version`:
 *
 *   ${dataRoot}/local/activity_stats.json   aggregated totals, daily, lecture,
 *                                           segment, and paper time/visit stats
 *   ${dataRoot}/local/activity_log.jsonl    append-only structured action log
 *                                           (auto-compacted above 4,000 lines)
 *
 * Works both with a mounted course series and standalone (no course mounted).
 */

import { randomBytes } from 'node:crypto';
import {
  appendFileSync, chmodSync, closeSync, constants, fsyncSync, lstatSync,
  mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { ApiError } from './inbox_reducer.mjs';

export const ACTION_TYPES = Object.freeze([
  'lecture_open', 'segment_visit', 'segment_done', 'segment_undone', 'lecture_completed',
  'quiz_submit', 'exercise_update', 'prediction_submit', 'question_ask',
  'probe_start', 'probe_answer', 'overlay_mutate',
  'paper_open', 'paper_pdf_fetch', 'paper_pdf_upload', 'paper_pdf_delete', 'paper_pdf_view',
  'paper_progress', 'paper_probe', 'paper_code_save', 'paper_delete',
  'note_create', 'note_update', 'note_delete',
  'resource_open', 'video_play', 'layout_switch',
]);

export const ACTION_CATEGORIES = Object.freeze({
  lessons: Object.freeze(['lecture_open', 'segment_visit', 'segment_done', 'segment_undone', 'lecture_completed', 'video_play', 'resource_open', 'layout_switch']),
  checks: Object.freeze(['quiz_submit', 'exercise_update', 'prediction_submit', 'probe_start', 'probe_answer']),
  papers: Object.freeze(['paper_open', 'paper_pdf_fetch', 'paper_pdf_upload', 'paper_pdf_delete', 'paper_pdf_view', 'paper_progress', 'paper_probe', 'paper_code_save', 'paper_delete']),
  notes: Object.freeze(['note_create', 'note_update', 'note_delete', 'question_ask', 'overlay_mutate']),
});

const ACTION_TYPE_SET = new Set(ACTION_TYPES);
const LAYOUTS = new Set(['lecture', 'gaps', 'papers', 'explore', 'companion']);
const SAFE_ID_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// eslint-disable-next-line no-control-regex
const CTRL_ALL_RE = /[\u0000-\u001f\u007f]/g;
const NOFOLLOW = constants.O_NOFOLLOW || 0;

const MAX_DAYS = 90;
const MAX_LOG_LINES = 4_000;
const COMPACT_KEEP_LINES = 2_000;
const MAX_STATS_BYTES = 4 * 1024 * 1024;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_META_KEYS = 16;
const MAX_META_BYTES = 1_024;
const MAX_PING_SECONDS = 600;

const PING_KEYS = Object.freeze(['elapsed_s', 'layout', 'series_id', 'lecture_id', 'segment_id', 'paper_id']);
const LOG_KEYS = Object.freeze(['type', 'series_id', 'lecture_id', 'segment_id', 'paper_id', 'label', 'meta']);
const STATS_KEYS = Object.freeze(['series_id', 'limit', 'type', 'category']);

const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const field = (d, k) => (own(d, k) ? d[k] : undefined);

function strictKeys(data, allowed) {
  if (!isPlain(data)) throw new ApiError(400, 'invalid_request');
  for (const k of Object.keys(data)) {
    if (!allowed.includes(k)) throw new ApiError(400, 'unknown_field');
  }
}

function inside(root, candidate) {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function cleanText(raw, maxLen = 240) {
  if (typeof raw !== 'string') return '';
  return raw.replace(CTRL_ALL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function validateOptionalId(raw, code = 'invalid_id') {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new ApiError(400, code);
  const v = raw.trim();
  if (!SAFE_ID_RE.test(v)) throw new ApiError(400, code);
  return v;
}

function sanitizeMeta(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlain(raw)) throw new ApiError(400, 'invalid_meta');
  const out = {};
  let count = 0;
  for (const k of Object.keys(raw)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (count >= MAX_META_KEYS) break;
    const v = raw[k];
    if (v === null || typeof v === 'boolean') {
      out[k.slice(0, 64)] = v;
      count += 1;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k.slice(0, 64)] = v;
      count += 1;
    } else if (typeof v === 'string') {
      out[k.slice(0, 64)] = cleanText(v, 200);
      count += 1;
    }
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_META_BYTES) {
    throw new ApiError(400, 'meta_too_large');
  }
  return Object.keys(out).length ? out : undefined;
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

function ensureLocalDir(root) {
  const dir = join(root, 'local');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const realRoot = realpathSync(root);
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) {
    mkdirSync(dir, { mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* non-POSIX */ }
  } else if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
  }
  if (!inside(realRoot, realpathSync(dir))) {
    throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
  }
  return { realRoot, dir };
}

function atomicWriteNoFollow(realRoot, file, data) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile() || !inside(realRoot, realpathSync(file)))) {
    throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
  }
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    renamed = true;
    fsyncDir(dirname(file));
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

function emptyStats() {
  return {
    schema_version: 1,
    total_time_s: 0,
    actions_count: 0,
    last_active_at: null,
    by_day: {},
    by_layout: {},
    series: {},
    papers: {},
  };
}

function pruneDays(byDay) {
  const keys = Object.keys(byDay).sort();
  if (keys.length <= MAX_DAYS) return;
  for (const k of keys.slice(0, keys.length - MAX_DAYS)) delete byDay[k];
}

function ensureDay(stats, day) {
  const entry = (stats.by_day[day] ??= { time_s: 0, actions: 0, segments_done: 0 });
  pruneDays(stats.by_day);
  return entry;
}

function ensureSeries(stats, seriesId) {
  if (!seriesId) return null;
  const s = (stats.series[seriesId] ??= { time_s: 0, actions: 0, lectures: {} });
  if (!isPlain(s.lectures)) s.lectures = {};
  return s;
}

function ensureLecture(seriesEntry, lectureId) {
  if (!seriesEntry || !lectureId) return null;
  const l = (seriesEntry.lectures[lectureId] ??= {
    time_s: 0,
    opens: 0,
    visits: [],
    segment_time_s: {},
    last_visited_at: null,
  });
  if (!Array.isArray(l.visits)) l.visits = [];
  if (!isPlain(l.segment_time_s)) l.segment_time_s = {};
  return l;
}

function ensurePaper(stats, paperId) {
  if (!paperId) return null;
  return (stats.papers[paperId] ??= { time_s: 0, opens: 0, last_opened_at: null });
}

function makeActionId(nowMs) {
  return `ACT-${nowMs.toString(36)}-${randomBytes(4).toString('hex')}`;
}

export class ActivityStore {
  #root;
  #lock;
  #now;
  #stats = null;
  #loaded = false;

  /**
   * @param {{dataRoot: ?string, lock?: ?Object, now?: function(): number}} options
   */
  constructor({ dataRoot = null, lock = null, now = Date.now } = {}) {
    this.#root = typeof dataRoot === 'string' && dataRoot && isAbsolute(dataRoot) ? resolve(dataRoot) : null;
    this.#lock = lock;
    this.#now = now;
  }

  get statsPath() { return this.#root ? join(this.#root, 'local', 'activity_stats.json') : null; }
  get logPath() { return this.#root ? join(this.#root, 'local', 'activity_log.jsonl') : null; }

  #canWrite() {
    return Boolean(this.#root && (!this.#lock || this.#lock.held));
  }

  #assertWritable() {
    if (!this.#root) throw new ApiError(503, 'storage_unavailable', { detail: 'data_root_missing' });
    if (this.#lock && !this.#lock.held) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'not_writer' });
    }
  }

  #loadStats() {
    if (this.#loaded && this.#stats) return this.#stats;
    this.#loaded = true;
    const base = emptyStats();
    if (!this.#root) { this.#stats = base; return base; }
    try {
      const file = this.statsPath;
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_STATS_BYTES) {
        this.#stats = base;
        return base;
      }
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!isPlain(parsed)) { this.#stats = base; return base; }
      this.#stats = {
        schema_version: 1,
        total_time_s: Number.isFinite(parsed.total_time_s) && parsed.total_time_s >= 0 ? Math.round(parsed.total_time_s) : 0,
        actions_count: Number.isInteger(parsed.actions_count) && parsed.actions_count >= 0 ? parsed.actions_count : 0,
        last_active_at: typeof parsed.last_active_at === 'string' ? parsed.last_active_at : null,
        by_day: isPlain(parsed.by_day) ? parsed.by_day : {},
        by_layout: isPlain(parsed.by_layout) ? parsed.by_layout : {},
        series: isPlain(parsed.series) ? parsed.series : {},
        papers: isPlain(parsed.papers) ? parsed.papers : {},
      };
    } catch {
      this.#stats = base;
    }
    return this.#stats;
  }

  #saveStats() {
    if (!this.#canWrite()) return;
    const { realRoot } = ensureLocalDir(this.#root);
    const payload = `${JSON.stringify(this.#stats, null, 2)}\n`;
    if (Buffer.byteLength(payload, 'utf8') > MAX_STATS_BYTES) return;
    atomicWriteNoFollow(realRoot, this.statsPath, payload);
  }

  #appendLog(entry) {
    if (!this.#canWrite()) return;
    const { realRoot } = ensureLocalDir(this.#root);
    const file = this.logPath;
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isFile() || !inside(realRoot, realpathSync(file)))) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
    const line = `${JSON.stringify(entry)}\n`;
    appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
    try {
      const nextSt = lstatSync(file, { throwIfNoEntry: false });
      if (nextSt && nextSt.size > MAX_LOG_BYTES / 4) {
        const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
        if (lines.length > MAX_LOG_LINES) {
          atomicWriteNoFollow(realRoot, file, `${lines.slice(-COMPACT_KEEP_LINES).join('\n')}\n`);
        }
      }
    } catch { /* compaction is best effort */ }
  }

  #readLogLines() {
    if (!this.#root) return [];
    const file = this.logPath;
    try {
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_LOG_BYTES) return [];
      const text = readFileSync(file, 'utf8');
      const out = [];
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (isPlain(parsed) && typeof parsed.type === 'string') out.push(parsed);
        } catch { /* skip torn tail line */ }
      }
      return out;
    } catch {
      return [];
    }
  }

  /** Fast read of time spent on one lecture and its segments (safe when uninitialized). */
  lectureTime(seriesId, lectureId) {
    const stats = this.#loadStats();
    const lec = seriesId && lectureId ? stats.series?.[seriesId]?.lectures?.[lectureId] : null;
    if (!lec || !isPlain(lec)) return { time_s: 0, opens: 0, visits: [], segment_time_s: {}, last_visited_at: null };
    return {
      time_s: Number.isFinite(lec.time_s) ? Math.round(lec.time_s) : 0,
      opens: Number.isInteger(lec.opens) ? lec.opens : 0,
      visits: Array.isArray(lec.visits) ? [...lec.visits] : [],
      segment_time_s: isPlain(lec.segment_time_s) ? { ...lec.segment_time_s } : {},
      last_visited_at: typeof lec.last_visited_at === 'string' ? lec.last_visited_at : null,
    };
  }

  /** Fast summary for a course series. */
  seriesSummary(seriesId) {
    const stats = this.#loadStats();
    const s = seriesId ? stats.series?.[seriesId] : null;
    const today = dayKey(this.#now());
    return {
      total_time_s: stats.total_time_s || 0,
      today_time_s: Number.isFinite(stats.by_day?.[today]?.time_s) ? stats.by_day[today].time_s : 0,
      actions_count: stats.actions_count || 0,
      series_time_s: s && Number.isFinite(s.time_s) ? Math.round(s.time_s) : 0,
      series_actions: s && Number.isInteger(s.actions) ? s.actions : 0,
    };
  }

  /** Records elapsed active study time without appending noisy log rows. */
  ping(data) {
    strictKeys(data, PING_KEYS);
    this.#assertWritable();
    const rawElapsed = field(data, 'elapsed_s');
    if (typeof rawElapsed !== 'number' || !Number.isFinite(rawElapsed) || rawElapsed < 1 || rawElapsed > MAX_PING_SECONDS) {
      throw new ApiError(400, 'invalid_elapsed_s');
    }
    const elapsed = Math.round(rawElapsed);
    const rawLayout = field(data, 'layout');
    let layout = null;
    if (rawLayout !== undefined && rawLayout !== null && rawLayout !== '') {
      if (typeof rawLayout !== 'string' || !LAYOUTS.has(rawLayout)) throw new ApiError(400, 'invalid_layout');
      layout = rawLayout;
    }
    const seriesId = validateOptionalId(field(data, 'series_id'), 'invalid_series_id');
    const lectureId = validateOptionalId(field(data, 'lecture_id'), 'invalid_lecture_id');
    const segmentId = validateOptionalId(field(data, 'segment_id'), 'invalid_segment_id');
    const paperId = validateOptionalId(field(data, 'paper_id'), 'invalid_paper_id');

    const nowMs = this.#now();
    const iso = new Date(nowMs).toISOString();
    const day = dayKey(nowMs);
    const stats = this.#loadStats();

    stats.total_time_s = (stats.total_time_s || 0) + elapsed;
    stats.last_active_at = iso;
    const dayEntry = ensureDay(stats, day);
    dayEntry.time_s = (dayEntry.time_s || 0) + elapsed;
    if (layout) stats.by_layout[layout] = (stats.by_layout[layout] || 0) + elapsed;

    let lectureTimeS = 0;
    let segmentTimeS = 0;
    if (seriesId) {
      const sEntry = ensureSeries(stats, seriesId);
      sEntry.time_s = (sEntry.time_s || 0) + elapsed;
      if (lectureId) {
        const lEntry = ensureLecture(sEntry, lectureId);
        lEntry.time_s = (lEntry.time_s || 0) + elapsed;
        lEntry.last_visited_at = iso;
        lectureTimeS = lEntry.time_s;
        if (segmentId) {
          lEntry.segment_time_s[segmentId] = (lEntry.segment_time_s[segmentId] || 0) + elapsed;
          segmentTimeS = lEntry.segment_time_s[segmentId];
          if (!lEntry.visits.includes(segmentId)) lEntry.visits.push(segmentId);
        }
      }
    }

    let paperTimeS = 0;
    if (paperId) {
      const pEntry = ensurePaper(stats, paperId);
      pEntry.time_s = (pEntry.time_s || 0) + elapsed;
      paperTimeS = pEntry.time_s;
    }

    this.#saveStats();
    return {
      ok: true,
      total_time_s: stats.total_time_s,
      today_time_s: dayEntry.time_s,
      lecture_time_s: lectureTimeS,
      segment_time_s: segmentTimeS,
      paper_time_s: paperTimeS,
    };
  }

  /** Internal helper: records a tracked action safely without throwing on lock/storage errors. */
  record(entry) {
    if (!entry || !ACTION_TYPE_SET.has(entry.type) || !this.#canWrite()) return null;
    try {
      return this.#recordValidated({
        type: entry.type,
        series_id: typeof entry.series_id === 'string' && SAFE_ID_RE.test(entry.series_id) ? entry.series_id : null,
        lecture_id: typeof entry.lecture_id === 'string' && SAFE_ID_RE.test(entry.lecture_id) ? entry.lecture_id : null,
        segment_id: typeof entry.segment_id === 'string' && SAFE_ID_RE.test(entry.segment_id) ? entry.segment_id : null,
        paper_id: typeof entry.paper_id === 'string' && SAFE_ID_RE.test(entry.paper_id) ? entry.paper_id : null,
        label: cleanText(entry.label || '', 240) || null,
        meta: isPlain(entry.meta) ? sanitizeMeta(entry.meta) : undefined,
      });
    } catch {
      return null;
    }
  }

  /** Public API handler for client-reported actions. */
  log(data) {
    strictKeys(data, LOG_KEYS);
    this.#assertWritable();
    const type = field(data, 'type');
    if (typeof type !== 'string' || !ACTION_TYPE_SET.has(type)) {
      throw new ApiError(400, 'invalid_action_type');
    }
    const action = this.#recordValidated({
      type,
      series_id: validateOptionalId(field(data, 'series_id'), 'invalid_series_id'),
      lecture_id: validateOptionalId(field(data, 'lecture_id'), 'invalid_lecture_id'),
      segment_id: validateOptionalId(field(data, 'segment_id'), 'invalid_segment_id'),
      paper_id: validateOptionalId(field(data, 'paper_id'), 'invalid_paper_id'),
      label: cleanText(field(data, 'label') || '', 240) || null,
      meta: sanitizeMeta(field(data, 'meta')),
    });
    return { ok: true, action };
  }

  #recordValidated({ type, series_id, lecture_id, segment_id, paper_id, label, meta }) {
    const nowMs = this.#now();
    const iso = new Date(nowMs).toISOString();
    const day = dayKey(nowMs);
    const action = {
      action_id: makeActionId(nowMs),
      type,
      timestamp: iso,
      ...(series_id ? { series_id } : {}),
      ...(lecture_id ? { lecture_id } : {}),
      ...(segment_id ? { segment_id } : {}),
      ...(paper_id ? { paper_id } : {}),
      ...(label ? { label } : {}),
      ...(meta ? { meta } : {}),
    };

    const stats = this.#loadStats();
    stats.actions_count = (stats.actions_count || 0) + 1;
    stats.last_active_at = iso;
    const dayEntry = ensureDay(stats, day);
    dayEntry.actions = (dayEntry.actions || 0) + 1;
    if (type === 'segment_done') dayEntry.segments_done = (dayEntry.segments_done || 0) + 1;

    if (series_id) {
      const sEntry = ensureSeries(stats, series_id);
      sEntry.actions = (sEntry.actions || 0) + 1;
      if (lecture_id) {
        const lEntry = ensureLecture(sEntry, lecture_id);
        lEntry.last_visited_at = iso;
        if (type === 'lecture_open') lEntry.opens = (lEntry.opens || 0) + 1;
        if (segment_id && !lEntry.visits.includes(segment_id)) lEntry.visits.push(segment_id);
      }
    }
    if (paper_id) {
      const pEntry = ensurePaper(stats, paper_id);
      if (type === 'paper_open') pEntry.opens = (pEntry.opens || 0) + 1;
      pEntry.last_opened_at = iso;
    }

    this.#appendLog(action);
    this.#saveStats();
    return action;
  }

  /** Returns aggregated stats and newest-first filtered action log entries. */
  stats(data = {}) {
    strictKeys(data, STATS_KEYS);
    const seriesId = validateOptionalId(field(data, 'series_id'), 'invalid_series_id');
    const rawLimit = field(data, 'limit');
    const limit = rawLimit === undefined || rawLimit === null
      ? 50
      : (Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 200 ? rawLimit : 50);
    const rawType = field(data, 'type');
    let typeFilter = null;
    if (rawType !== undefined && rawType !== null && rawType !== '') {
      if (typeof rawType !== 'string' || !ACTION_TYPE_SET.has(rawType)) {
        throw new ApiError(400, 'invalid_action_type');
      }
      typeFilter = rawType;
    }
    const rawCategory = field(data, 'category');
    let catSet = null;
    if (rawCategory !== undefined && rawCategory !== null && rawCategory !== '') {
      if (typeof rawCategory !== 'string' || !own(ACTION_CATEGORIES, rawCategory)) {
        throw new ApiError(400, 'invalid_category');
      }
      catSet = new Set(ACTION_CATEGORIES[rawCategory]);
    }

    const stats = this.#loadStats();
    const today = dayKey(this.#now());
    const allLines = this.#readLogLines();
    const filtered = [];
    for (let i = allLines.length - 1; i >= 0; i -= 1) {
      const row = allLines[i];
      if (seriesId && row.series_id && row.series_id !== seriesId) continue;
      if (typeFilter && row.type !== typeFilter) continue;
      if (catSet && !catSet.has(row.type)) continue;
      filtered.push(row);
      if (filtered.length >= limit) break;
    }

    const seriesRaw = seriesId ? stats.series?.[seriesId] : null;
    const papersOpened = Object.keys(stats.papers || {}).length;
    return {
      ok: true,
      stats: {
        total_time_s: stats.total_time_s || 0,
        today_time_s: Number.isFinite(stats.by_day?.[today]?.time_s) ? stats.by_day[today].time_s : 0,
        today_actions: Number.isInteger(stats.by_day?.[today]?.actions) ? stats.by_day[today].actions : 0,
        today_segments_done: Number.isInteger(stats.by_day?.[today]?.segments_done) ? stats.by_day[today].segments_done : 0,
        actions_count: stats.actions_count || 0,
        papers_opened: papersOpened,
        last_active_at: stats.last_active_at || null,
        by_day: { ...stats.by_day },
        by_layout: { ...stats.by_layout },
        papers: structuredClone(stats.papers || {}),
      },
      series_stats: seriesRaw ? structuredClone(seriesRaw) : { time_s: 0, actions: 0, lectures: {} },
      recent_actions: filtered,
      total_actions: allLines.length,
    };
  }
}
