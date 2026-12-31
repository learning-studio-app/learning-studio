/**
 * @fileoverview Private learner storage for Learning Studio.
 *
 * Layout under the host-provided data root (never CWD or HOME). The learner
 * repository is a private Git worktree (see git_repo.mjs); runtime-only files
 * live beside it in `local/` and are never committed:
 *
 *   learner_repo/state/<series>/learner_state.json   snapshot, monotonic `version`
 *   learner_repo/state/<series>/gap_journal.jsonl    append-only audit events
 *   learner_repo/overlays/<series>/LXX.overlay.json  per-lecture overlay
 *   learner_repo/inbox/<question_id>.json            tutor proposals (ignored by
 *                                                    Git; the only agent-writable
 *                                                    directory)
 *   local/txn.<series>.json                          write-ahead record of an
 *                                                    in-flight commit
 *   local/.writer.lock                               single-writer lock, heartbeat
 *
 * A commit is recoverable rather than atomic across files: the validated
 * resulting snapshots and intended events are persisted to `txn.<series>.json`
 * first, then journal lines are appended (at most once per `event_id`),
 * overlays are replaced via same-directory temp file + rename, and the learner
 * state (carrying the version) is published last. An unfinished transaction is
 * replayed before anything is read.
 */

import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync,
  mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const MAX_PROPOSAL_BYTES = 64 * 1024;
export const QUESTION_ID_RE = /^Q-[0-9a-z]{6,12}-[0-9a-f]{8}$/;
export const ARTIFACT_INBOX_ID_RE = /^(?:PP|PC|N)-[0-9a-z]{6,12}-[0-9a-f]{8}$/;
export const SERIES_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const LESSON_ID_RE = /^SUP-[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{8}$/;
const LECTURE_ID_RE = /^L[0-9]{2}$/;
export const LOCK_HEARTBEAT_MS = 5_000;
export const LOCK_STALE_MS = 6 * LOCK_HEARTBEAT_MS;
const INCOMPLETE_GRACE_MS = 3_000;
const JOURNAL_MEMORY = 5_000;
const ENDPOINT_URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;

/** Sentinel passed to stores when writer-lock acquisition fails (never `null`). */
export const UNHELD_LOCK = Object.freeze({
  held: false,
  refresh() {},
  release() {},
});

export class StorageError extends Error {
  /** @param {string} code stable diagnostic code; never contains a path. */
  constructor(code) {
    super(`storage:${code}`);
    this.code = code;
  }
}

function inside(root, candidate) {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Paths of one series' learner data below a host-provided data root.
 * @param {string} dataRoot absolute plugin data directory.
 * @param {string} seriesId local mount slug of the course series.
 */
export function layoutFor(dataRoot, seriesId) {
  if (typeof dataRoot !== 'string' || !dataRoot || !isAbsolute(dataRoot)) throw new StorageError('data_root_missing');
  if (typeof seriesId !== 'string' || !SERIES_ID_RE.test(seriesId)) throw new StorageError('bad_series_id');
  const root = resolve(dataRoot);
  const repo = join(root, 'learner_repo');
  return Object.freeze({
    root, repo, seriesId,
    stateDir: join(repo, 'state', seriesId),
    overlaysDir: join(repo, 'overlays', seriesId),
    lessonsDir: join(repo, 'overlays', seriesId, 'lessons'),
    inboxDir: join(repo, 'inbox'),
    localDir: join(root, 'local'),
  });
}

// Flush directory metadata so renames, links and unlinks survive power loss.
function fsyncDir(dir) {
  let fd;
  try {
    fd = openSync(dir, constants.O_RDONLY | (constants.O_DIRECTORY || 0));
    fsyncSync(fd);
  } catch (e) {
    // Some filesystems (e.g. non-POSIX or virtual mounts) reject directory fsync.
    if (!['EINVAL', 'EBADF', 'EPERM', 'EROFS', 'EISDIR', 'ENOSYS'].includes(e?.code)) throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Publish complete files only. linkSync gives the WAL and lock a no-clobber
// publication point; ordinary snapshots can replace a previous version.
function atomicWrite(path, data, publish = renameSync) {
  const tmp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    publish(tmp, path);
    renamed = publish === renameSync;
    fsyncDir(dirname(path));
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp); } catch { /* already renamed or swept */ }
    }
  }
}

export class Storage {
  #root;
  #learner;
  #inbox;
  #overlays;
  #lessons;
  #local;
  #txnPath;
  #pendingTxn = false;
  #eventIds = new Set();
  #events = [];
  #lock = null;
  #ownsLock = false;
  #now;
  #onMaterialized;

  /**
   * @param {ReturnType<typeof layoutFor>} layout
   * @param {{now?: function(): number, onMaterialized?: function(Array<string>): void}} options
   *     `onMaterialized` receives the absolute paths a transaction changed,
   *     after they are durably on disk (used to commit them to Git).
   */
  constructor(layout, { now = Date.now, onMaterialized = null, lock = null } = {}) {
    if (!layout || typeof layout.root !== 'string') throw new StorageError('data_root_missing');
    this.#root = layout.root;
    this.#learner = layout.stateDir;
    this.#inbox = layout.inboxDir;
    this.#overlays = layout.overlaysDir;
    this.#lessons = layout.lessonsDir || join(layout.overlaysDir, 'lessons');
    this.#local = layout.localDir;
    this.#txnPath = join(this.#local, `txn.${layout.seriesId}.json`);
    this.#now = now;
    this.#onMaterialized = onMaterialized;
    // A workspace that already holds the data-root lock can lend it.
    this.#lock = lock;
  }

  get inboxDir() { return this.#inbox; }

  /** Absolute proposal destination for a server-assigned question ID. */
  inboxPath(questionId) {
    if (!QUESTION_ID_RE.test(questionId)) throw new StorageError('bad_question_id');
    return join(this.#inbox, `${questionId}.json`);
  }

  /** Creates private directories, takes the writer lock, replays any txn. */
  init() {
    try {
      mkdirSync(this.#root, { recursive: true });
      const realRoot = realpathSync(this.#root);
      for (const dir of [this.#local, this.#inbox, this.#learner, this.#overlays, this.#lessons]) {
        // Every component below the trusted root must be a real directory.
        let at = this.#root;
        for (const part of relative(this.#root, dir).split(/[\\/]/)) {
          at = join(at, part);
          try {
            const st = lstatSync(at);
            if (st.isSymbolicLink()) throw new StorageError('symlink_escape');
            if (!st.isDirectory()) throw new StorageError('not_a_directory');
          } catch (e) {
            if (e instanceof StorageError) throw e;
            mkdirSync(at, { mode: 0o700 });
            try { chmodSync(at, 0o700); } catch { /* non-POSIX */ }
          }
        }
        if (!inside(realRoot, realpathSync(dir))) throw new StorageError('symlink_escape');
      }
    } catch (e) {
      if (e instanceof StorageError) throw e;
      throw new StorageError('unavailable');
    }
    if (!this.#lock) {
      this.#lock = new WriterLock(this.#local).acquire();
      this.#ownsLock = true;
    } else if (!this.#lock.held) {
      throw new StorageError('not_writer');
    }
    try {
      this.#sweepTemps();
      if (!this.recoverPending()) this.#loadJournal();
      return this;
    } catch (e) {
      this.close();
      throw e;
    }
  }

  close() {
    if (this.#lock && this.#ownsLock) this.#lock.release();
    this.#lock = null;
  }

  // -- reads ----------------------------------------------------------------

  /** @return {?Object} parsed learner state, or null on first boot. */
  readState() {
    this.recoverPending();
    return this.#readJson(join(this.#learner, 'learner_state.json'), 'state_corrupt');
  }

  readOverlay(lectureId) {
    this.recoverPending();
    if (!LECTURE_ID_RE.test(lectureId)) return null;
    return this.#readJson(join(this.#overlays, `${lectureId}.overlay.json`), 'overlay_corrupt');
  }

  listOverlayIds() {
    this.recoverPending();
    try {
      return readdirSync(this.#overlays)
        .map((f) => f.match(/^(L[0-9]{2})\.overlay\.json$/))
        .filter(Boolean).map((m) => m[1]).sort();
    } catch {
      return [];
    }
  }

  /** @return {?Object} parsed course-level overlay, or null when none exists. */
  readCourseOverlay() {
    this.recoverPending();
    return this.#readJson(join(this.#overlays, 'course.overlay.json'), 'course_overlay_corrupt');
  }

  /** @return {?Object} parsed supplemental lesson, or null when absent or invalid id. */
  readSupplementalLesson(lessonId) {
    this.recoverPending();
    if (typeof lessonId !== 'string' || !LESSON_ID_RE.test(lessonId)) return null;
    const file = resolve(this.#lessons, `${lessonId}.json`);
    if (!inside(this.#lessons, file)) return null;
    const lesson = this.#readJson(file, 'lesson_corrupt');
    if (!lesson) return null;
    // Guard the collections used directly by the player and tutor. A bad
    // lesson must not poison reads of the base course or other lessons.
    const items = ['segments', 'quizzes', 'exercises', 'resources', 'media', 'objectives'];
    if (lesson.lecture_id !== lessonId || lesson.kind !== 'supplemental' ||
        !LECTURE_ID_RE.test(lesson.anchor_lecture_id) || !Number.isFinite(lesson.expected_tier) ||
        !Array.isArray(lesson.reviews) || !Array.isArray(lesson.assumes) || !Array.isArray(lesson.teaches) ||
        (lesson.content_rev !== undefined && (!Number.isInteger(lesson.content_rev) || lesson.content_rev < 1)) ||
        !items.every((key) => Array.isArray(lesson[key]) && lesson[key].every(
          (v) => v && typeof v === 'object' && !Array.isArray(v))) || !lesson.segments.length) {
      throw new StorageError('lesson_corrupt');
    }
    return lesson;
  }

  listSupplementalLessonIds() {
    this.recoverPending();
    try {
      return readdirSync(this.#lessons)
        .map((f) => f.match(/^(SUP-[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{8})\.json$/))
        .filter(Boolean).map((m) => m[1]).sort();
    } catch {
      return [];
    }
  }

  /** Most recent journal events, oldest first. */
  readJournal({ limit = 200 } = {}) {
    this.recoverPending();
    return this.#events.slice(-Math.max(1, Math.min(limit, JOURNAL_MEMORY)));
  }

  hasEvent(eventId) {
    this.recoverPending();
    return this.#eventIds.has(eventId);
  }

  // A single directory read avoids hundreds of absent-file syscalls per poll
  // for learners who have accumulated many unanswered questions.
  inboxIds() {
    this.recoverPending();
    try {
      return new Set(readdirSync(this.#inbox).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)));
    } catch (e) {
      if (e?.code === 'ENOENT') return new Set();
      throw e;
    }
  }

  /**
   * Removes a stale regular proposal file for a valid question ID.
   * Never follows symlinks or touches unrelated files.
   * @return {boolean} true if a file was removed.
   */
  removeInboxFile(questionId) {
    if (!this.#lock?.held) throw new StorageError('not_writer');
    if (typeof questionId !== 'string' || !QUESTION_ID_RE.test(questionId)) return false;
    const path = this.inboxPath(questionId);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return false;
    try { unlinkSync(path); return true; } catch { return false; }
  }

  /**
   * Sweeps stale `Q-*.json` regular files whose mtime is older than `cutoffMs`
   * (e.g. expired or trimmed proposals left by another series). Never follows
   * symlinks and never touches non-question files.
   */
  sweepExpiredInboxFiles(cutoffMs, keepIds = null) {
    if (!this.#lock?.held) throw new StorageError('not_writer');
    let names;
    try { names = readdirSync(this.#inbox); } catch { return 0; }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const qid = name.slice(0, -5);
      if (!QUESTION_ID_RE.test(qid) || (keepIds && keepIds.has(qid))) continue;
      const path = join(this.#inbox, name);
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      if (st.mtimeMs < cutoffMs) {
        try { unlinkSync(path); removed += 1; } catch { /* ignore */ }
      }
    }
    return removed;
  }

  /**
   * Looks at the proposal file for a known pending question.
   * @return {{status: 'absent'}|{status: 'incomplete', sig: string}|
   *          {status: 'invalid', error: string, sig: string}|
   *          {status: 'ok', value: *, sig: string}}
   */
  readInbox(questionId) {
    this.recoverPending();
    let path;
    try { path = this.inboxPath(questionId); } catch { return { status: 'absent' }; }
    return readInboxFileNoFollow(path, { now: this.#now, maxBytes: MAX_PROPOSAL_BYTES });
  }

  // -- writes ---------------------------------------------------------------

  /**
   * Durably applies one validated transaction.
   * @param {{state: Object, overlays?: Object<string, Object>, events?: Array<Object>,
   *          removeInbox?: Array<string>}} txn
   */
  commit({ state, overlays = {}, courseOverlay = undefined, lessons = {}, events = [], removeInbox = [], meta = {} }) {
    if (this.recoverPending() && state.version <= this.readState().version) {
      // Never apply a draft created from a snapshot older than the replay.
      throw new StorageError('storage_unavailable');
    }
    const record = {
      schema_version: 1,
      txn_id: randomBytes(6).toString('hex'),
      state, overlays, lessons, events, meta,
      ...(courseOverlay !== undefined ? { course_overlay: courseOverlay } : {}),
      remove_inbox: removeInbox.filter((q) => QUESTION_ID_RE.test(q)),
    };
    try {
      atomicWrite(this.#txnPath, JSON.stringify(record), linkSync);
      this.#pendingTxn = true;
      this.#materialize(record);
    } catch (e) {
      if (e instanceof StorageError) throw e;
      throw new StorageError(this.#pendingTxn ? 'storage_unavailable' : 'write_failed');
    }
  }

  #materialize(record) {
    const changed = [];
    const fresh = record.events.filter((e) => e && typeof e.event_id === 'string' && !this.#eventIds.has(e.event_id));
    const journal = join(this.#learner, 'gap_journal.jsonl');
    // Include the journal in Git bookkeeping even when an earlier attempt
    // wrote every event but failed before the state was published.
    if (record.events.length) changed.push(journal);
    if (fresh.length) {
      const created = !lstatSync(journal, { throwIfNoEntry: false });
      const lines = fresh.map((e) => `${JSON.stringify(e)}\n`).join('');
      this.#withJournal(true, (fd) => {
        writeFileSync(fd, lines);
        fsyncSync(fd);
      });
      if (created) fsyncDir(this.#learner);
      for (const e of fresh) this.#remember(e);
    }
    for (const [lectureId, overlay] of Object.entries(record.overlays || {})) {
      if (!LECTURE_ID_RE.test(lectureId)) continue;
      const file = join(this.#overlays, `${lectureId}.overlay.json`);
      atomicWrite(file, `${JSON.stringify(overlay, null, 1)}\n`);
      changed.push(file);
    }
    // Supplemental lesson files are written before course.overlay.json so the
    // index never points to a missing lesson on crash.
    for (const [lessonId, lesson] of Object.entries(record.lessons || {})) {
      if (!LESSON_ID_RE.test(lessonId)) continue;
      const file = resolve(this.#lessons, `${lessonId}.json`);
      if (!inside(this.#lessons, file)) continue;
      atomicWrite(file, `${JSON.stringify(lesson, null, 1)}\n`);
      changed.push(file);
    }
    if (record.course_overlay && typeof record.course_overlay === 'object') {
      const file = join(this.#overlays, 'course.overlay.json');
      atomicWrite(file, `${JSON.stringify(record.course_overlay, null, 1)}\n`);
      changed.push(file);
    }
    // The state carries the version, so it is published last.
    const stateFile = join(this.#learner, 'learner_state.json');
    atomicWrite(stateFile, `${JSON.stringify(record.state, null, 1)}\n`);
    changed.push(stateFile);
    for (const q of record.remove_inbox || []) {
      try { unlinkSync(this.inboxPath(q)); } catch { /* already consumed */ }
    }
    unlinkSync(this.#txnPath);
    fsyncDir(this.#local);
    this.#pendingTxn = false;
    if (this.#onMaterialized) {
      // Git bookkeeping must never fail a learning transaction.
      try { this.#onMaterialized(changed, record.meta || {}); } catch { /* retried by the repo layer */ }
    }
  }

  /**
   * Replays an interrupted commit before any further access, including in
   * this process. A true result tells the caller to invalidate its caches.
   */
  recoverPending() {
    if (!this.#lock?.held) throw new StorageError('not_writer');
    try {
      if (!this.#pendingTxn && !lstatSync(this.#txnPath, { throwIfNoEntry: false })) return false;
      this.#pendingTxn = true;
      const record = this.#readJson(this.#txnPath, 'storage_unavailable');
      if (!Number.isInteger(record?.state?.version) || !Array.isArray(record.events ?? [])) {
        throw new StorageError('storage_unavailable');
      }
      record.events ??= [];
      // A write can succeed partially before throwing. Rebuild the in-memory
      // event set from the repaired journal rather than trusting its old tail.
      this.#loadJournal();
      this.#materialize(record);
      return true;
    } catch {
      // Never discard even an unreadable WAL, or publish another over it.
      throw new StorageError('storage_unavailable');
    }
  }

  // -- internals --------------------------------------------------------------

  #readJson(path, corruptCode) {
    let st;
    try { st = lstatSync(path); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw new StorageError(corruptCode);
    }
    if (st.isSymbolicLink() || !st.isFile()) throw new StorageError(corruptCode);
    try {
      const v = JSON.parse(readFileSync(path, 'utf8'));
      if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('shape');
      return v;
    } catch {
      // Never treat a malformed existing file as a new learner.
      throw new StorageError(corruptCode);
    }
  }

  #sweepTemps() {
    for (const dir of [this.#learner, this.#overlays, this.#lessons, this.#local]) {
      let names = [];
      try { names = readdirSync(dir); } catch { continue; }
      for (const n of names) {
        if (n.endsWith('.tmp') && !n.startsWith('.writer.lock.')) {
          try { unlinkSync(join(dir, n)); } catch { /* ignore */ }
        }
      }
    }
  }

  // Bind each repair/read/append to one regular-file descriptor. Neither a
  // symlink already on disk nor one substituted after lstat may be followed.
  #withJournal(create, fn) {
    const path = join(this.#learner, 'gap_journal.jsonl');
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st && !create) return;
    if (st && !st.isFile()) throw new StorageError('journal_corrupt');
    const flags = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW |
      constants.O_NONBLOCK | (create ? constants.O_CREAT : 0);
    let fd;
    try {
      fd = openSync(path, flags, 0o600);
      if (!fstatSync(fd).isFile()) throw new StorageError('journal_corrupt');
      fn(fd);
    } catch (e) {
      if (e.code === 'ELOOP') throw new StorageError('journal_corrupt');
      throw e;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  #loadJournal() {
    this.#eventIds.clear();
    this.#events = [];
    this.#withJournal(false, (fd) => {
      const buf = readFileSync(fd);
      let end = buf.length;
      if (end && buf[end - 1] !== 0x0a) {
        // A crash mid-append can leave a partial last line. Retain a complete
        // event without a newline, but truncate an unparseable tail only.
        const start = buf.lastIndexOf(0x0a) + 1;
        try { JSON.parse(buf.subarray(start).toString('utf8')); } catch { end = start; }
        if (end === start) ftruncateSync(fd, end);
        else writeFileSync(fd, '\n');
        fsyncSync(fd);
      }
      this.#parseJournal(buf.toString('utf8', 0, end));
    });
  }

  #parseJournal(text) {
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (e && typeof e.event_id === 'string') this.#remember(e);
      } catch { /* skip an unreadable line, keep the rest */ }
    }
  }

  #remember(e) {
    this.#eventIds.add(e.event_id);
    this.#events.push(e);
    if (this.#events.length > JOURNAL_MEMORY) this.#events.splice(0, this.#events.length - JOURNAL_MEMORY);
  }

}

/**
 * Replays every `local/txn.<series>.json` present under `dataRoot` (including
 * inactive series) so crash recovery finishes before Git scans uncommitted
 * files. A corrupt or unreplayable WAL is left intact and reported in `failed`.
 * @return {{replayed: Array<string>, failed: Array<string>}}
 */
export function replayAllPendingTransactions(dataRoot, { lock, now = Date.now } = {}) {
  const replayed = [];
  const failed = [];
  if (typeof dataRoot !== 'string' || !dataRoot || !isAbsolute(dataRoot)) return { replayed, failed };
  const localDir = join(resolve(dataRoot), 'local');
  let names;
  try { names = readdirSync(localDir).sort(); } catch { return { replayed, failed }; }
  for (const name of names) {
    const m = name.match(/^txn\.([a-z0-9][a-z0-9_-]{0,63})\.json$/);
    if (!m) continue;
    const seriesId = m[1];
    const store = new Storage(layoutFor(dataRoot, seriesId), { lock, now });
    try {
      store.init();
      replayed.push(seriesId);
    } catch {
      failed.push(seriesId);
    } finally {
      store.close();
    }
  }
  return { replayed, failed };
}

function readOwner(path) {
  try {
    if (!lstatSync(path).isFile()) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function demonstrablyDead(owner, now = Date.now()) {
  if (!owner || typeof owner !== 'object') return false;
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); } catch (e) { if (e.code === 'ESRCH') return true; }
  const hb = Number.isFinite(owner.heartbeat_at) ? owner.heartbeat_at : owner.started_at;
  if (Number.isFinite(hb) && (now - hb) > LOCK_STALE_MS) return true;
  return false;
}

/**
 * Claim by linking an already complete record. Serialize stale-owner removal
 * under a separate claim, so two observers of a dead PID cannot both unlink
 * the lock. If a reaper itself crashed, reclaim that claim the same way.
 */
function claim(candidate, path, depth = 0) {
  try {
    linkSync(candidate, path);
    return;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  if (depth >= 8 || !demonstrablyDead(readOwner(path))) throw new StorageError('locked_by_other_writer');
  const guard = `${path}.reap`;
  claim(candidate, guard, depth + 1);
  try {
    // Re-check under the guard: a contender may already have won.
    if (!demonstrablyDead(readOwner(path))) throw new StorageError('locked_by_other_writer');
    unlinkSync(path);
    linkSync(candidate, path);
  } finally {
    const owner = readOwner(guard);
    if (owner?.owner_id && owner.owner_id === readOwner(candidate)?.owner_id) unlinkSync(guard);
  }
}

/**
 * Reads a single JSON inbox file safely using `O_NOFOLLOW` + `fstatSync` on the
 * same descriptor to avoid TOCTOU symlink substitution.
 * @return {{status: 'absent'}|{status: 'incomplete', sig: string}|
 *          {status: 'invalid', error: string, sig: string}|
 *          {status: 'ok', value: *, sig: string}}
 */
export function readInboxFileNoFollow(path, { now = Date.now, maxBytes = MAX_PROPOSAL_BYTES } = {}) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = openSync(path, flags);
    const st = fstatSync(fd);
    const sig = `${st.size}:${Math.floor(st.mtimeMs)}`;
    if (!st.isFile()) return { status: 'invalid', error: 'not_regular_file', sig };
    if (st.size > maxBytes) return { status: 'invalid', error: 'too_large', sig };
    const fresh = now() - st.mtimeMs < INCOMPLETE_GRACE_MS;
    if (st.size === 0) return fresh ? { status: 'incomplete', sig } : { status: 'invalid', error: 'empty', sig };
    const buf = readFileSync(fd);
    if (buf.length > maxBytes) return { status: 'invalid', error: 'too_large', sig };
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return { status: 'invalid', error: 'not_utf8', sig };
    }
    try {
      return { status: 'ok', value: JSON.parse(text), sig };
    } catch {
      return fresh ? { status: 'incomplete', sig } : { status: 'invalid', error: 'malformed_json', sig };
    }
  } catch (e) {
    if (e?.code === 'ENOENT') return { status: 'absent' };
    if (e?.code === 'ELOOP') return { status: 'invalid', error: 'not_regular_file', sig: '0:0' };
    return { status: 'invalid', error: 'unreadable', sig: '0:0' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Path to the loopback endpoint descriptor written by the active writer lock holder. */
export function writerEndpointPath(localDir) {
  return join(localDir, '.writer.endpoint');
}

/** Publishes `local/.writer.endpoint` (`0600`, loopback-only) for the sole writer. */
export function writeWriterEndpoint(localDir, { pid = process.pid, base_url, token }) {
  if (!Number.isInteger(pid) || pid <= 0) throw new StorageError('invalid_endpoint');
  if (typeof base_url !== 'string' || !ENDPOINT_URL_RE.test(base_url)) throw new StorageError('invalid_endpoint');
  if (typeof token !== 'string' || token.length < 16) throw new StorageError('invalid_endpoint');
  mkdirSync(localDir, { recursive: true, mode: 0o700 });
  const file = writerEndpointPath(localDir);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new StorageError('symlink_escape');
  atomicWrite(file, JSON.stringify({ pid, base_url, token, written_at: Date.now() }));
}

/**
 * Reads `local/.writer.endpoint` if it is a regular loopback descriptor whose
 * owning PID is still alive; otherwise returns `null`.
 */
export function readWriterEndpoint(localDir) {
  const file = writerEndpointPath(localDir);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = openSync(file, flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0 || st.size > 4096) return null;
    const raw = JSON.parse(readFileSync(fd, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    if (!Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    if (typeof raw.base_url !== 'string' || !ENDPOINT_URL_RE.test(raw.base_url)) return null;
    if (typeof raw.token !== 'string' || raw.token.length < 16) return null;
    try { process.kill(raw.pid, 0); } catch (e) { if (e?.code === 'ESRCH') return null; }
    return { pid: raw.pid, base_url: raw.base_url, token: raw.token };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Removes `local/.writer.endpoint` only if owned by `pid` (and matching `token`). */
export function removeWriterEndpoint(localDir, { pid = process.pid, token = null } = {}) {
  try {
    const cur = readOwner(writerEndpointPath(localDir));
    if (!cur || cur.pid !== pid) return false;
    if (token !== null && !tokensEqual(cur.token, token)) return false;
    unlinkSync(writerEndpointPath(localDir));
    return true;
  } catch {
    return false;
  }
}

/**
 * Performs a direct loopback HTTP request (`127.0.0.1`) bypassing any
 * `HTTP_PROXY`/`HTTPS_PROXY` environment variables so writer-endpoint proxy
 * traffic stays strictly local inside host sandboxes.
 */
export function loopbackRequest(url, { method = 'POST', headers = {}, body = null, timeoutMs = 30_000 } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new StorageError('invalid_endpoint');
  }
  if (!ENDPOINT_URL_RE.test(parsed.origin)) throw new StorageError('invalid_endpoint');
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new StorageError('invalid_endpoint');
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode || 500,
            headers: res.headers,
            buffer: Buffer.concat(chunks),
          });
        });
        res.on('error', rejectReq);
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('loopback_timeout'));
    });
    req.on('error', rejectReq);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

/** Single writer per data root. Reaps dead PIDs and stale heartbeats (>6× interval). */
export class WriterLock {
  #path;
  #timer = null;
  #owner = null;

  /** @param {string} localDir the untracked `local/` directory of the data root. */
  constructor(localDir) {
    this.#path = join(localDir, '.writer.lock');
  }

  get held() {
    if (!this.#owner) return false;
    const owner = readOwner(this.#path);
    return owner?.pid === process.pid && owner.owner_id === this.#owner.owner_id;
  }

  acquire() {
    if (this.#owner) throw new StorageError('locked_by_other_writer');
    const now = Date.now();
    const owner = { owner_id: randomBytes(16).toString('hex'), pid: process.pid, started_at: now, heartbeat_at: now };
    try {
      atomicWrite(this.#path, JSON.stringify(owner), claim);
    } catch (e) {
      if (e instanceof StorageError) throw e;
      throw new StorageError(e.code === 'EEXIST' ? 'locked_by_other_writer' : 'unavailable');
    }
    this.#owner = owner;
    this.#timer = setInterval(() => {
      try { this.refresh(); } catch { /* heartbeat is best effort */ }
    }, LOCK_HEARTBEAT_MS);
    this.#timer.unref();
    return this;
  }

  refresh() {
    if (!this.held) return;
    this.#owner.heartbeat_at = Date.now();
    atomicWrite(this.#path, JSON.stringify(this.#owner), (tmp, path) => {
      if (this.held) renameSync(tmp, path);
    });
  }

  release() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (this.held) {
      try { unlinkSync(this.#path); } catch { /* already gone */ }
    }
    this.#owner = null;
  }
}
