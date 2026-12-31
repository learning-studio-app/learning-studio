/**
 * @fileoverview Git plumbing for the private learner repository and its
 * course-series submodules. No infrastructure beyond the installed `git`.
 *
 *   <data>/seeds/<series>.git      local bare course remote, generated from the
 *                                  bundled series so everything works offline
 *   <data>/learner_repo/           private worktree, branch `main`
 *     .gitignore  .gitmodules
 *     courses/<series>/            one gitlink (mode 160000) per mounted series
 *     state/<series>/…             learner state + append-only gap journal
 *     overlays/<series>/…          per-lecture overlays
 *     inbox/                       ignored; the tutor's only writable directory
 *
 * Rules kept here: argument arrays only (never a shell), an explicit cwd, a
 * deadline, no prompts, no hooks, repository-local identity, exact paths when
 * staging (never `add -A` in the learner repo), HTTPS-only remotes, and no
 * network unless the learner explicitly asks. Git's own protocol policy is
 * never overridden. Raw Git output is never returned to callers.
 */

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { ApiError } from './inbox_reducer.mjs';
import { SERIES_ID_RE } from './storage.mjs';

export const GIT_IDENTITY = Object.freeze({ name: 'Learning Studio', email: 'studio@example.invalid' });
const IDENTITY = GIT_IDENTITY;
const SEED_DATE = '2027-01-01T00:00:00Z';
export const RESERVED_SERIES_IDS = new Set([
  'con', 'prn', 'aux', 'nul', 'com1', 'lpt1', 'git', 'inbox', 'state', 'overlays', 'courses',
  'standalone', 'notes', 'papers', 'propositions',
]);
const RESERVED = RESERVED_SERIES_IDS;
const GITIGNORE = '# Learning Studio private learner repository\n/inbox/\n*.tmp\n*.lock\ntxn*.json\n';
const SERIES_LIMITS = Object.freeze({ files: 4000, bytes: 512 * 1024 * 1024 });
const COPY_SKIP = new Set(['__pycache__', 'BUILD', 'BUILD.bazel', '.git', '.DS_Store', 'node_modules']);
// The lab ships as a fixed allowlist per `lecture_NN/` directory; anything else
// beside it (build metadata, internal notes) never enters the course seed.
const LAB_FILES = Object.freeze(['README.md', 'exercises.py', 'lab_test.py', 'requirements.txt', 'solutions.py']);
const LAB_DIR_RE = /^lecture_[0-9]{2}$/;

// Matches `CODE_FILENAME_RE` in paper_reader.mjs (kept local to avoid a circular import).
const PAPER_CODE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.(py|md|txt|json|jax|ts|js)$/;

export function isLearnerPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('..') || rel.includes('\\')) return false;
  if (/^(state|overlays)\/[a-z0-9][a-z0-9_-]{0,63}\/[A-Za-z0-9_.]+$/.test(rel)) return true;
  if (/^overlays\/[a-z0-9][a-z0-9_-]{0,63}\/lessons\/SUP-[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{8}\.json$/.test(rel)) return true;
  if (rel === 'propositions/standalone.jsonl') return true;
  const noteMatch = rel.match(/^notes\/([a-z0-9][a-z0-9_-]{0,63})\.jsonl$/);
  if (noteMatch) return noteMatch[1] === 'standalone' || !RESERVED.has(noteMatch[1]);
  const paperMatch = rel.match(/^papers\/([a-z0-9][a-z0-9._-]{1,79})\/(.+)$/);
  if (paperMatch) {
    const [, paperId, rest] = paperMatch;
    if (RESERVED.has(paperId)) return false;
    if (rest === 'paper.json') return true;
    if (rest.startsWith('code/')) return PAPER_CODE_FILENAME_RE.test(rest.slice('code/'.length));
  }
  return false;
}

/** A Git failure, classified. `code` is safe to show; raw output is not kept. */
export class GitError extends Error {
  constructor(code, kind = 'git', detail = null) {
    super(code);
    this.code = code;
    this.kind = kind;
    this.detail = detail;
  }
}

export function validateSeriesId(id) {
  if (typeof id !== 'string' || !SERIES_ID_RE.test(id) || RESERVED.has(id)) throw new ApiError(400, 'invalid_series_id');
  return id;
}

/**
 * Canonical absolute HTTPS repository URL, or a 400. No credentials, query,
 * fragment, option-like or control characters, dot segments, or other schemes.
 */
export function validateRemoteUrl(raw) {
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== 'string' || raw.length > 400 || /[\u0000-\u0020\u007f\\'"`$;|&<>%]/.test(raw) ||
      /\/\.{1,2}(\/|$)/.test(raw)) {
    // Checked on the raw text: URL parsing would silently resolve dot segments.
    throw new ApiError(400, 'invalid_git_url');
  }
  let u;
  try { u = new URL(raw); } catch { throw new ApiError(400, 'invalid_git_url'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !u.hostname.includes('.')) {
    throw new ApiError(400, 'invalid_git_url');
  }
  const path = u.pathname;
  if (path.length < 2 || path.includes('//') || path.split('/').some((p) => p === '..' || p === '.' || p.startsWith('-')) ||
      !/^\/[A-Za-z0-9._~\/-]+$/.test(path)) {
    throw new ApiError(400, 'invalid_git_url');
  }
  return `https://${u.host}${path}`;
}

/**
 * Validates an opt-in standalone-only local course directory path: absolute,
 * symlink-free, outside `dataRoot` (and not an ancestor of `dataRoot`), and
 * containing a regular `course.json`.
 */
export function validateLocalCoursePath(raw, dataRoot = null) {
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 600 || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new ApiError(400, 'invalid_local_path');
  }
  const trimmed = raw.trim();
  if (/^file:/i.test(trimmed) || !isAbsolute(trimmed)) {
    throw new ApiError(400, 'invalid_local_path');
  }
  if (trimmed.split(/[\\/]/).some((seg) => seg === '.' || seg === '..')) {
    throw new ApiError(400, 'invalid_local_path', { detail: 'dot_segment_not_allowed' });
  }
  const resolved = resolve(trimmed);
  let st;
  try { st = lstatSync(resolved); } catch {
    throw new ApiError(404, 'local_path_not_found');
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ApiError(400, 'invalid_local_path', { detail: 'not_a_directory' });
  }
  let real;
  try { real = realpathSync(resolved); } catch {
    throw new ApiError(400, 'invalid_local_path');
  }
  if (real !== resolved) {
    throw new ApiError(400, 'invalid_local_path', { detail: 'symlink_not_allowed' });
  }
  if (typeof dataRoot === 'string' && dataRoot && isAbsolute(dataRoot)) {
    const realRoot = existsSync(dataRoot) ? realpathSync(dataRoot) : resolve(dataRoot);
    const relIntoRoot = relative(realRoot, real);
    const relFromLocal = relative(real, realRoot);
    if (relIntoRoot === '' || (!relIntoRoot.startsWith('..') && !isAbsolute(relIntoRoot)) ||
        (!relFromLocal.startsWith('..') && !isAbsolute(relFromLocal))) {
      throw new ApiError(400, 'invalid_local_path', { detail: 'overlaps_data_root' });
    }
  }
  const courseFile = join(real, 'course.json');
  const cSt = lstatSync(courseFile, { throwIfNoEntry: false });
  if (!cSt || cSt.isSymbolicLink() || !cSt.isFile()) {
    throw new ApiError(422, 'invalid_course', { detail: 'missing_course_json' });
  }
  return real;
}

/** Single-quotes a path for display inside a copy-paste command. */
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

/** Classifies Git stderr into a safe error kind and optional non-leaky detail. */
export function classifyGitError(stderr, timedOut = false) {
  const t = String(stderr || '').toLowerCase();
  if (timedOut) return new GitError('network_unavailable', 'network', 'timeout');
  if (/sandbox|allowed_http_hosts|(?:failed to connect|could not connect|unable to access|network).*operation not permitted/.test(t)) {
    return new GitError('sandbox_network_blocked', 'sandbox');
  }
  if (/authentication failed|could not read username|terminal prompts disabled|returned error: 40[13]|permission denied|access denied/.test(t)) {
    return new GitError('auth_required', 'auth');
  }
  if (/could not resolve host|name or service not known|temporary failure in name resolution/.test(t)) {
    return new GitError('network_unavailable', 'network', 'dns_failed');
  }
  if (/ssl|tls|certificate/.test(t)) {
    return new GitError('network_unavailable', 'network', 'tls_failed');
  }
  if (/connection refused/.test(t)) {
    return new GitError('network_unavailable', 'network', 'connection_refused');
  }
  if (/network is unreachable|no route to host/.test(t)) {
    return new GitError('network_unavailable', 'network', 'offline');
  }
  if (/connection timed out|operation timed out/.test(t)) {
    return new GitError('network_unavailable', 'network', 'timeout');
  }
  if (/failed to connect|proxy|tunnel|could not connect|unable to access/.test(t)) {
    return new GitError('network_unavailable', 'network', 'connection_failed');
  }
  if (/repository .* not found|does not appear to be a git repository|returned error: 404/.test(t)) return new GitError('remote_not_found', 'remote');
  if (/non-fast-forward|fetch first|rejected/.test(t)) return new GitError('diverged', 'conflict');
  return new GitError('git_failed', 'git');
}
const classify = classifyGitError;

function gitEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    // No caller-controlled Git overrides, askpass helpers or agent tokens.
    if (/^GIT_/.test(k) || /ASKPASS$/.test(k) || /TOKEN|SECRET|PASSWORD/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...extra };
}

// Never run hooks, sign, page or auto-gc on behalf of the learner.
const SAFE_CONFIG = ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false',
  '-c', 'gc.auto=0', '-c', 'advice.detachedHead=false', '-c', 'core.pager=cat'];

export function runGit(args, { cwd, timeout = 20_000, env = {} }) {
  try {
    const stdout = execFileSync('git', [...SAFE_CONFIG, ...args], {
      cwd, timeout, env: gitEnv(env), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true,
    });
    return stdout;
  } catch (e) {
    if (e && e.code === 'ENOENT') throw new GitError('git_unavailable', 'git');
    throw classify(e && e.stderr, e && (e.code === 'ETIMEDOUT' || e.killed));
  }
}

export function runGitAsync(args, { cwd, timeout = 90_000, env = {} }) {
  return new Promise((resolve, reject) => {
    execFile('git', [...SAFE_CONFIG, ...args], {
      cwd, timeout, env: gitEnv(env), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, shell: false, windowsHide: true,
    }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.code === 'ENOENT') return reject(new GitError('git_unavailable', 'git'));
      return reject(classify(stderr, err.killed || err.code === 'ETIMEDOUT'));
    });
  });
}

/** @return {?string} the installed Git version, or null when Git is absent. */
export function gitVersion() {
  try {
    const m = runGit(['--version'], { cwd: process.cwd(), timeout: 5000 }).match(/git version (\S+)/);
    return m ? m[1] : 'unknown';
  } catch {
    return null;
  }
}

export function copyTree(src, dest) {
  cpSync(src, dest, {
    recursive: true, dereference: false, errorOnExist: false, force: true,
    filter: (from) => {
      const name = from.split(sep).pop();
      if (COPY_SKIP.has(name) || name.endsWith('.pyc') || name.endsWith('.tmp')) return false;
      try { return !lstatSync(from).isSymbolicLink(); } catch { return false; }
    },
  });
}

/** Regular, allowlisted lab files as `[relative path, absolute path]` pairs. */
function labFiles(labsDir) {
  const out = [];
  if (!labsDir || !existsSync(labsDir)) return out;
  for (const entry of readdirSync(labsDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !LAB_DIR_RE.test(entry.name)) continue;
    for (const name of LAB_FILES) {
      const p = join(labsDir, entry.name, name);
      try { if (lstatSync(p).isFile()) out.push([`${entry.name}/${name}`, p]); } catch { /* not shipped for this lecture */ }
    }
  }
  return out;
}

function walk(dir, visit, base = dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name === '.git') continue;
    const p = join(dir, entry.name);
    visit(p, entry, relative(base, p).split(sep).join('/'));
    if (entry.isDirectory() && !entry.isSymbolicLink()) walk(p, visit, base);
  }
}

/**
 * Checks a mounted series tree before it may be activated: plain files and
 * directories only, bounded size, no nested submodules. Course content is
 * data; nothing in it is ever executed.
 */
export function inspectSeriesTree(dir) {
  let files = 0;
  let bytes = 0;
  if (existsSync(join(dir, '.gitmodules'))) throw new ApiError(422, 'invalid_course', { detail: 'nested_submodules' });
  walk(dir, (p, entry) => {
    if (entry.isSymbolicLink()) throw new ApiError(422, 'invalid_course', { detail: 'symlink_in_series' });
    if (entry.isFile()) {
      files += 1;
      bytes += statSync(p).size;
      if (files > SERIES_LIMITS.files || bytes > SERIES_LIMITS.bytes) throw new ApiError(422, 'invalid_course', { detail: 'series_too_large' });
    } else if (!entry.isDirectory()) {
      throw new ApiError(422, 'invalid_course', { detail: 'special_file_in_series' });
    }
  });
  return { files, bytes };
}

export class GitRepo {
  #root;
  #repo;
  #seeds;
  #local;
  #pending = new Set();
  #timer = null;
  #log;
  #lock;

  /** @param {{dataRoot: string, log?: function(string): void, lock?: Object}} options */
  constructor({ dataRoot, log = () => {}, lock = null }) {
    this.#lock = lock;
    this.#root = dataRoot;
    this.#repo = join(dataRoot, 'learner_repo');
    this.#seeds = join(dataRoot, 'seeds');
    this.#local = join(dataRoot, 'local');
    this.#log = log;
    this.version = gitVersion();
    this.ready = false;
  }

  get repoDir() { return this.#repo; }
  courseDir(seriesId) { return join(this.#repo, 'courses', seriesId); }
  seedDir(seriesId) { return join(this.#seeds, `${seriesId}.git`); }

  #assertWriter() {
    if (this.#lock && !this.#lock.held) throw new ApiError(503, 'storage_unavailable', { detail: 'not_writer' });
  }

  #git(args, opts = {}) { return runGit(args, { cwd: this.#repo, ...opts }); }
  #try(args, opts = {}) { try { return this.#git(args, opts); } catch { return null; } }

  // -- bootstrap --------------------------------------------------------------

  /** Initialises the private learner repository on first use (idempotent). */
  ensureRepo() {
    if (!this.version) throw new GitError('git_unavailable');
    mkdirSync(this.#repo, { recursive: true, mode: 0o700 });
    mkdirSync(this.#local, { recursive: true, mode: 0o700 });
    if (!existsSync(join(this.#repo, '.git'))) {
      // Existing learner data without Git metadata is a recovery case, never
      // something to re-initialise over silently.
      if (['state', 'overlays', 'propositions', 'notes', 'papers'].some((d) => existsSync(join(this.#repo, d)))) {
        throw new GitError('repo_metadata_missing');
      }
      try { this.#git(['init', '-b', 'main']); } catch (e) {
        if (e.code === 'git_unavailable') throw e;
        this.#git(['init']);
        this.#git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
      }
    }
    // Do not adopt a surrounding repository: the worktree root must be ours.
    const top = this.#try(['rev-parse', '--show-toplevel']);
    if (!top || !existsSync(join(this.#repo, '.git'))) throw new GitError('repo_metadata_missing');
    const gitDir = join(this.#repo, '.git');
    // Never unlink a fresh or uncertain index.lock (an external Git process may
    // hold it). Only unlink a provably stale regular file (> 60s old).
    if (this.#lock?.held) {
      const indexLock = join(gitDir, 'index.lock');
      const lst = lstatSync(indexLock, { throwIfNoEntry: false });
      if (lst) {
        const isRegular = !lst.isSymbolicLink() && lst.isFile();
        const ageMs = isRegular && Number.isFinite(lst.mtimeMs) ? Date.now() - lst.mtimeMs : NaN;
        if (isRegular && Number.isFinite(ageMs) && ageMs > 60_000) {
          try {
            unlinkSync(indexLock);
            this.#log('[learning-studio] removed stale git index.lock');
          } catch {
            throw new GitError(
              'git_index_locked',
              'conflict',
              'Unable to remove stale .git/index.lock. Verify no Git process is running and remove .git/index.lock manually.',
            );
          }
        } else {
          throw new GitError(
            'git_index_locked',
            'conflict',
            'Git index is locked (.git/index.lock). Wait for any external Git command to finish, or remove .git/index.lock manually if no Git process is running.',
          );
        }
      }
    }
    if (existsSync(join(gitDir, 'MERGE_HEAD'))) {
      throw new GitError('merge_in_progress', 'conflict');
    }
    this.#git(['config', '--local', 'user.name', IDENTITY.name]);
    this.#git(['config', '--local', 'user.email', IDENTITY.email]);
    const ignore = join(this.#repo, '.gitignore');
    if (!existsSync(ignore)) {
      writeFileSync(ignore, GITIGNORE, { mode: 0o600 });
      this.#git(['add', '--', '.gitignore']);
      this.#git(['commit', '--only', '-m', 'Initialise private learner repository', '--', '.gitignore']);
    }
    this.ready = true;
  }

  /**
   * Builds (or advances) the local bare seed for the bundled series. The seed
   * commit is reproducible: fixed identity and date, normalised modes, exact
   * bytes. A new bundled version is appended to the seed's history; it never
   * moves a learner's pinned commit by itself.
   * @return {{head: string, changed: boolean}}
   */
  ensureSeed(seriesId, { curriculumDir, mediaDir, labsDir, version }) {
    validateSeriesId(seriesId);
    const seed = this.seedDir(seriesId);
    const marker = join(this.#local, `seed.${seriesId}.json`);
    const fingerprint = this.#fingerprint([curriculumDir, mediaDir], labFiles(labsDir));
    if (existsSync(seed)) {
      try {
        const m = JSON.parse(readFileSync(marker, 'utf8'));
        if (m.fingerprint === fingerprint && typeof m.head === 'string') return { head: m.head, changed: false };
      } catch { /* rebuild the marker below */ }
    }
    const work = join(this.#local, 'seed_work', seriesId);
    rmSync(work, { recursive: true, force: true });
    mkdirSync(join(this.#local, 'seed_work'), { recursive: true, mode: 0o700 });
    mkdirSync(this.#seeds, { recursive: true, mode: 0o700 });
    const env = {
      GIT_AUTHOR_NAME: IDENTITY.name, GIT_AUTHOR_EMAIL: IDENTITY.email, GIT_AUTHOR_DATE: SEED_DATE,
      GIT_COMMITTER_NAME: IDENTITY.name, GIT_COMMITTER_EMAIL: IDENTITY.email, GIT_COMMITTER_DATE: SEED_DATE,
    };
    const inWork = (args) => runGit(args, { cwd: work, env });
    if (existsSync(seed)) {
      runGit(['clone', '--no-hardlinks', '--', seed, work], { cwd: this.#local });
      for (const name of readdirSync(work)) if (name !== '.git') rmSync(join(work, name), { recursive: true, force: true });
    } else {
      mkdirSync(work, { mode: 0o700 });
      try { inWork(['init', '-b', 'main']); } catch { inWork(['init']); inWork(['symbolic-ref', 'HEAD', 'refs/heads/main']); }
    }
    inWork(['config', '--local', 'user.name', IDENTITY.name]);
    inWork(['config', '--local', 'user.email', IDENTITY.email]);
    // The author export: curriculum flattened at the root, media/ and labs/ beside it.
    copyTree(curriculumDir, work);
    if (mediaDir && existsSync(mediaDir)) copyTree(mediaDir, join(work, 'media'));
    for (const [rel, from] of labFiles(labsDir)) {
      const to = join(work, 'labs', rel);
      mkdirSync(join(to, '..'), { recursive: true });
      cpSync(from, to);
    }
    if (!existsSync(join(work, 'README.md'))) {
      writeFileSync(join(work, 'README.md'),
        `# ${seriesId}\n\nCourse series for Learning Studio (version ${version || 'unversioned'}).\n\n` +
        'This repository holds course content only: `course.json`, `concept_graph.json`, `lectures/`, `media/`, `labs/`,\n' +
        '`schemas/` and `examples/`. Learner progress lives in a separate private repository that mounts this one as a\n' +
        'Git submodule under `courses/`.\n');
    }
    walk(work, (p, entry) => { try { chmodSync(p, entry.isDirectory() ? 0o755 : 0o644); } catch { /* non-POSIX */ } });
    inWork(['add', '-A', '--', '.']);
    const dirty = inWork(['status', '--porcelain']).trim() !== '';
    if (dirty) inWork(['commit', '-m', `Bundled series ${seriesId} ${version || ''}`.trim()]);
    const head = inWork(['rev-parse', 'HEAD']).trim();
    if (!existsSync(seed)) {
      runGit(['clone', '--bare', '--no-hardlinks', '--', work, seed], { cwd: this.#local });
    } else if (dirty) {
      // Fast-forward the bare seed from the scratch worktree (local path only).
      // Bare repositories are always addressed explicitly, never discovered from cwd.
      runGit(['--git-dir', seed, 'fetch', '--', work, 'main:main'], { cwd: this.#local });
    }
    rmSync(work, { recursive: true, force: true });
    writeFileSync(marker, JSON.stringify({ fingerprint, head }), { mode: 0o600 });
    return { head, changed: dirty };
  }

  #fingerprint(dirs, files = []) {
    const h = createHash('sha256');
    for (const [rel, p] of files) h.update(`labs/${rel}`).update('\u0000').update(readFileSync(p));
    for (const dir of dirs) {
      if (!dir || !existsSync(dir)) { h.update('-'); continue; }
      walk(dir, (p, entry, rel) => {
        const name = rel.split('/').pop();
        if (COPY_SKIP.has(name) || !entry.isFile()) return;
        h.update(rel).update('\u0000').update(readFileSync(p));
      });
    }
    return h.digest('hex');
  }

  /** Mounts the generated seed as a registered submodule (idempotent). */
  mountSeed(seriesId) {
    validateSeriesId(seriesId);
    const rel = `courses/${seriesId}`;
    if (this.#gitlink(seriesId)) return false;
    const url = `../seeds/${seriesId}.git`;
    mkdirSync(join(this.#repo, 'courses'), { recursive: true, mode: 0o700 });
    if (!existsSync(join(this.#repo, rel, '.git'))) {
      rmSync(join(this.#repo, rel), { recursive: true, force: true });
      this.#git(['clone', '--no-hardlinks', '--', url, rel]);
    }
    this.#git(['submodule', 'add', '--', url, rel]);
    this.#git(['submodule', 'absorbgitdirs', '--', rel]);
    this.#git(['commit', '--only', '-m', `Mount bundled series ${seriesId}`, '--', '.gitmodules', rel]);
    return true;
  }

  // -- queries ----------------------------------------------------------------

  #gitlink(seriesId) {
    const out = this.#try(['ls-tree', 'HEAD', '--', `courses/${seriesId}`]);
    const m = out && out.match(/^160000 commit ([0-9a-f]{40})/);
    return m ? m[1] : null;
  }

  #modules() {
    const out = this.#try(['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.(path|url)$']) || '';
    const byName = new Map();
    for (const line of out.split('\n')) {
      const m = line.match(/^submodule\.(.+)\.(path|url) (.*)$/);
      if (!m) continue;
      if (!byName.has(m[1])) byName.set(m[1], {});
      byName.get(m[1])[m[2]] = m[3];
    }
    const list = [];
    for (const mod of byName.values()) {
      const m = (mod.path || '').match(/^courses\/([a-z0-9][a-z0-9_-]{0,63})$/);
      if (m) list.push({ series_id: m[1], url: mod.url || '' });
    }
    return list;
  }

  // Never let Git discover the parent learner repo from an empty gitlink.
  hasCheckout(id) {
    const dir = this.courseDir(id);
    try {
      return lstatSync(dir).isDirectory() && existsSync(join(dir, '.git')) &&
        !lstatSync(join(dir, '.git')).isSymbolicLink();
    } catch { return false; }
  }

  #courseGit(id, args) {
    if (!this.hasCheckout(id)) throw new ApiError(409, 'course_checkout_missing', {
      detail: 'Stop the sidecar, restore the pinned course checkout, then restart the sidecar.',
    });
    return runGit(args, { cwd: this.courseDir(id) }).trim();
  }

  #checkPin(id, sha) {
    if (this.#courseGit(id, ['rev-parse', 'HEAD']) !== sha || this.#courseGit(id, ['status', '--porcelain'])) {
      throw new ApiError(409, 'dirty_worktree', { detail: 'course_checkout_modified' });
    }
  }

  courseSource(id) {
    try { this.#checkPin(id, this.#gitlink(id)); return 'submodule'; }
    catch { return 'submodule_modified'; }
  }

  /** Mounted series with their pinned commit and (for seeds) local update availability. */
  seriesList() {
    return this.#modules().map(({ series_id, url }) => {
      const local = url === `../seeds/${series_id}.git`;
      const sha = this.#gitlink(series_id);
      let head = null;
      try { head = this.#courseGit(series_id, ['rev-parse', 'HEAD']); } catch { /* missing or invalid checkout */ }
      let latest = null;
      if (local && existsSync(this.seedDir(series_id))) {
        try { latest = runGit(['--git-dir', this.seedDir(series_id), 'rev-parse', 'main'], { cwd: this.#local }).trim(); } catch { latest = null; }
      }
      return {
        series_id,
        // A bundled source is shown by a safe label, never as a local path.
        git_url: local ? 'bundled (local seed)' : url,
        source: local ? 'seed' : 'remote',
        sha,
        checkout_sha: head,
        committed: Boolean(sha),
        update_available: Boolean(local && latest && sha && latest !== sha),
      };
    });
  }

  remoteUrl() {
    const out = this.#try(['remote', 'get-url', 'origin']);
    return out ? out.trim() : null;
  }

  status(activeSeriesId) {
    const branch = (this.#try(['symbolic-ref', '--short', 'HEAD']) || '').trim() || null;
    const log = this.#try(['log', '-10', '--format=%H%x1f%s%x1f%cI']) || '';
    const commits = log.split('\n').filter(Boolean).map((l) => {
      const [sha, subject, date] = l.split('\u001f');
      return { sha, subject: String(subject || '').slice(0, 120), date };
    });
    const dirty = this.#try(['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=none']) !== '';
    return {
      repo_path: this.#repo, branch, remote: this.remoteUrl(), active_series_id: activeSeriesId,
      series: this.seriesList(), commits, dirty: dirty || this.#pending.size > 0,
      git: { available: true, version: this.version },
    };
  }

  // -- learner commits --------------------------------------------------------

  /**
   * Commits exactly the given changed files (state, journal, overlays) with a
   * generic subject. Failures are remembered and retried with the next commit;
   * they never fail the learning transaction that produced the files.
   */
  commitPaths(paths, subject) {
    for (const p of paths) {
      const rel = relative(this.#repo, p).split(sep).join('/');
      if (isLearnerPath(rel)) this.#pending.add(rel);
    }
    return this.flush(subject);
  }

  /** Records changed files to be committed with the next significant commit or timer. */
  deferPaths(paths) {
    for (const p of paths) {
      const rel = relative(this.#repo, p).split(sep).join('/');
      if (isLearnerPath(rel)) this.#pending.add(rel);
    }
    if (!this.#timer && this.#pending.size) {
      this.#timer = setTimeout(() => { this.#timer = null; this.flush('Progress checkpoint'); }, 30_000);
      this.#timer.unref();
    }
  }

  flush(subject = 'Progress checkpoint') {
    // A deferred checkpoint may fire after a failed write or a lost lock.
    if (!this.ready || !this.#pending.size || (this.#lock && !this.#lock.held)) return false;
    if (this.#hasPendingTransaction()) return false;
    if (existsSync(join(this.#repo, '.git', 'MERGE_HEAD'))) return false;
    const branch = (this.#try(['symbolic-ref', '--short', 'HEAD']) || '').trim();
    if (branch !== 'main') return false;
    const rels = [...this.#pending].filter((r) =>
      existsSync(join(this.#repo, r)) || this.#try(['ls-files', '--error-unmatch', '--', r]) !== null);
    if (!rels.length) { this.#pending.clear(); return false; }
    try {
      this.#git(['add', '-A', '--', ...rels]);
      if (this.#git(['status', '--porcelain', '--', ...rels]).trim() === '') {
        this.#pending.clear();
        return false;
      }
      // Generic subject only: never learner text in commit messages.
      this.#git(['commit', '--only', '-m', `Learning Studio: ${String(subject).slice(0, 60)}`, '--', ...rels]);
      this.#pending.clear();
      if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
      return true;
    } catch {
      this.#log('[learning-studio] git commit pending (will retry)');
      return false;
    }
  }

  /** Picks up learner files changed on disk but not yet committed (e.g. after a crash). */
  recoverUncommitted() {
    if (!this.ready) return false;
    const out = this.#try([
      'status', '--porcelain', '--untracked-files=all', '--',
      'state', 'overlays', 'propositions', 'notes', 'papers',
    ]) || '';
    for (const line of out.split('\n')) {
      const rel = line.slice(3).trim();
      if (isLearnerPath(rel)) this.#pending.add(rel);
    }
    return this.flush('Recovered uncommitted progress');
  }

  close() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.flush('Progress checkpoint');
  }

  // -- series management --------------------------------------------------------

  /**
   * Registers a remote HTTPS series as a submodule. Network. The gitlink is
   * committed only after `validate(courseDir)` accepts the checkout; on any
   * failure the registration is rolled back.
   */
  async addSeries(seriesId, gitUrl, validate) {
    validateSeriesId(seriesId);
    const url = validateRemoteUrl(gitUrl);
    const rel = `courses/${seriesId}`;
    const existing = this.#modules().find((m) => m.series_id === seriesId);
    if (this.#gitlink(seriesId)) throw new ApiError(409, 'series_exists');
    if (this.remoteUrl() === url) throw new ApiError(400, 'course_url_is_learner_remote');
    const resume = existing && existing.url === url && this.hasCheckout(seriesId);
    let createdCoursesDir = false;
    if (!resume) {
      if (existing || existsSync(join(this.#repo, rel))) throw new ApiError(409, 'series_path_occupied');
      const coursesDir = join(this.#repo, 'courses');
      createdCoursesDir = !existsSync(coursesDir);
      mkdirSync(coursesDir, { recursive: true, mode: 0o700 });
      try {
        await runGitAsync(['submodule', 'add', '--', url, rel], { cwd: this.#repo });
      } catch (e) {
        this.#rollbackSeries(seriesId, { removeEmptyCoursesDir: createdCoursesDir });
        throw e;
      }
    }
    this.#assertWriter();
    try {
      inspectSeriesTree(join(this.#repo, rel));
      validate(join(this.#repo, rel));
      this.#git(['submodule', 'absorbgitdirs', '--', rel]);
      this.#git(['commit', '--only', '-m', `Mount series ${seriesId}`, '--', '.gitmodules', rel]);
    } catch (e) {
      this.#rollbackSeries(seriesId, { removeEmptyCoursesDir: createdCoursesDir });
      throw e;
    }
  }

  /**
   * Imports a validated standalone-only local directory into a local bare seed
   * and mounts it as a submodule without recording the caller's filesystem path
   * inside `.gitmodules`.
   */
  addLocalSeries(seriesId, localPath, validate) {
    this.#assertWriter();
    validateSeriesId(seriesId);
    const realPath = validateLocalCoursePath(localPath, this.#root);
    const rel = `courses/${seriesId}`;
    const existing = this.#modules().find((m) => m.series_id === seriesId);
    if (this.#gitlink(seriesId)) throw new ApiError(409, 'series_exists');
    if (existing || existsSync(join(this.#repo, rel))) throw new ApiError(409, 'series_path_occupied');
    inspectSeriesTree(realPath);
    validate(realPath);
    let version = null;
    try { version = JSON.parse(readFileSync(join(realPath, 'course.json'), 'utf8')).version || null; } catch { /* ignore */ }
    const seed = this.seedDir(seriesId);
    const hadSeed = existsSync(seed);
    const coursesDir = join(this.#repo, 'courses');
    const createdCoursesDir = !existsSync(coursesDir);
    try {
      this.ensureSeed(seriesId, { curriculumDir: realPath, mediaDir: null, labsDir: null, version });
      this.mountSeed(seriesId);
    } catch (e) {
      this.#rollbackSeries(seriesId, { removeEmptyCoursesDir: createdCoursesDir });
      if (!hadSeed) {
        rmSync(seed, { recursive: true, force: true });
        rmSync(join(this.#local, `seed.${seriesId}.json`), { force: true });
      }
      throw e;
    }
  }

  /** Cleanly unmounts a series submodule while preserving `state/` and `overlays/`. */
  removeSeries(seriesId) {
    this.#assertWriter();
    validateSeriesId(seriesId);
    const rel = `courses/${seriesId}`;
    const mod = this.#modules().find((m) => m.series_id === seriesId);
    const link = this.#gitlink(seriesId);
    if (!mod && !link) throw new ApiError(404, 'unknown_series');
    // Refuse to unmount a submodule with uncommitted edits, untracked files, or
    // a HEAD that drifted from the pinned commit so learner work is never wiped.
    const dir = this.courseDir(seriesId);
    if (this.hasCheckout(seriesId)) {
      let dirty = false;
      try {
        const statusOut = this.#courseGit(seriesId, ['status', '--porcelain', '--untracked-files=all']);
        if (statusOut) dirty = true;
        if (link) {
          const head = this.#courseGit(seriesId, ['rev-parse', 'HEAD']);
          if (head !== link) dirty = true;
        }
      } catch {
        dirty = true;
      }
      if (dirty) {
        throw new ApiError(409, 'dirty_submodule', {
          detail: 'Submodule has uncommitted changes, untracked files, or a modified HEAD. Save or clean them before unmounting.',
        });
      }
    } else if (existsSync(dir)) {
      let entries = [];
      try { entries = readdirSync(dir); } catch { entries = ['?']; }
      if (entries.length > 0) {
        throw new ApiError(409, 'dirty_submodule', {
          detail: 'Submodule directory contains local files without a clean checkout. Move or clean them before unmounting.',
        });
      }
    }
    const hadGitmodules = existsSync(join(this.#repo, '.gitmodules'));
    this.#try(['submodule', 'deinit', '--', rel]);
    if (this.#try(['ls-files', '--error-unmatch', '--', rel]) !== null) {
      this.#git(['rm', '--', rel]);
    } else {
      rmSync(join(this.#repo, rel), { recursive: true, force: true });
    }
    rmSync(join(this.#repo, '.git', 'modules', 'courses', seriesId), { recursive: true, force: true });
    this.#try(['config', '--remove-section', `submodule.${rel}`]);
    const commitTargets = [rel];
    if (hadGitmodules) {
      this.#try(['config', '-f', '.gitmodules', '--remove-section', `submodule.${rel}`]);
      const gmPath = join(this.#repo, '.gitmodules');
      const remaining = existsSync(gmPath) ? readFileSync(gmPath, 'utf8').trim() : '';
      if (!remaining) {
        if (this.#try(['ls-files', '--error-unmatch', '--', '.gitmodules']) !== null) {
          this.#git(['rm', '-f', '--', '.gitmodules']);
        } else {
          rmSync(gmPath, { force: true });
        }
      } else {
        this.#git(['add', '--', '.gitmodules']);
      }
      commitTargets.unshift('.gitmodules');
    }
    const coursesDir = join(this.#repo, 'courses');
    try {
      if (existsSync(coursesDir) && readdirSync(coursesDir).length === 0) rmdirSync(coursesDir);
    } catch { /* ignore */ }
    if (this.#git(['status', '--porcelain', '--', ...commitTargets]).trim() !== '') {
      this.#git(['commit', '--only', '-m', `Remove series ${seriesId}`, '--', ...commitTargets]);
    }
    return true;
  }

  #rollbackSeries(seriesId, { removeEmptyCoursesDir = false } = {}) {
    this.#assertWriter();
    const rel = `courses/${seriesId}`;
    this.#try(['submodule', 'deinit', '-f', '--', rel]);
    this.#try(['rm', '-f', '--cached', '--', rel]);
    this.#try(['config', '-f', '.gitmodules', '--remove-section', `submodule.${rel}`]);
    this.#try(['config', '--remove-section', `submodule.${rel}`]);
    rmSync(join(this.#repo, rel), { recursive: true, force: true });
    rmSync(join(this.#repo, '.git', 'modules', 'courses', seriesId), { recursive: true, force: true });
    if (removeEmptyCoursesDir) {
      const coursesDir = join(this.#repo, 'courses');
      try {
        if (existsSync(coursesDir) && readdirSync(coursesDir).length === 0) rmdirSync(coursesDir);
      } catch { /* ignore */ }
    }
    // Restore .gitmodules to its committed content (or drop it if it never was).
    if (this.#try(['cat-file', '-e', 'HEAD:.gitmodules']) !== null) this.#try(['checkout', 'HEAD', '--', '.gitmodules']);
    else {
      this.#try(['rm', '-f', '--cached', '--', '.gitmodules']);
      rmSync(join(this.#repo, '.gitmodules'), { force: true });
    }
  }

  /**
   * Moves a series' pin to the newest commit of its source. The candidate is
   * validated before the gitlink is committed; a bad update restores the old
   * pin. Local seeds need no network; remote series do.
   * @return {Promise<{from: ?string, to: ?string, changed: boolean}>}
   */
  async updateSeries(seriesId, validate) {
    validateSeriesId(seriesId);
    const mod = this.#modules().find((m) => m.series_id === seriesId);
    const old = this.#gitlink(seriesId);
    if (!mod || !old) throw new ApiError(404, 'unknown_series');
    const rel = `courses/${seriesId}`;
    const dir = this.courseDir(seriesId);
    this.#checkPin(seriesId, old);
    this.#git(['diff', '--cached', '--quiet', '--', rel]);
    try {
      if (mod.url === `../seeds/${seriesId}.git`) {
        this.#courseGit(seriesId, ['fetch', '--no-recurse-submodules', this.seedDir(seriesId), 'main']);
        this.#courseGit(seriesId, ['checkout', '--detach', 'FETCH_HEAD']);
      } else {
        await runGitAsync(['submodule', 'update', '--remote', '--checkout', '--', rel], { cwd: this.#repo });
      }
      this.#assertWriter();
      const now = this.#courseGit(seriesId, ['rev-parse', 'HEAD']);
      if (now === old) return { from: old, to: now, changed: false };
      inspectSeriesTree(dir);
      validate(dir);
      this.#git(['add', '--', rel]);
      this.#git(['commit', '--only', '-m', `Update course ${seriesId}`, '--', rel]);
      return { from: old, to: now, changed: true };
    } catch (e) {
      this.#assertWriter();
      // Validation, staging and committing are one operation. Restore both
      // checkout and index, without disturbing unrelated staged progress.
      this.#try(['reset', 'HEAD', '--', rel]);
      this.#restorePins([{ id: seriesId, old }]);
      throw e;
    }
  }

  /** Configures the learner repository's `origin`. Never contacts it. */
  setRemote(remoteUrl, { replace = false } = {}) {
    const url = validateRemoteUrl(remoteUrl);
    if (this.#modules().some((m) => m.url === url)) throw new ApiError(400, 'remote_is_course_url');
    const current = this.remoteUrl();
    if (current === url) return false;
    if (current && !replace) throw new ApiError(409, 'remote_exists', { remote: current });
    this.#git(current ? ['remote', 'set-url', 'origin', url] : ['remote', 'add', 'origin', url]);
    // Fetch and push must point at the one confirmed destination.
    const push = (this.#try(['remote', 'get-url', '--push', 'origin']) || '').trim();
    if (push !== url) {
      this.#try(['remote', 'remove', 'origin']);
      throw new ApiError(409, 'remote_push_url_mismatch');
    }
    return true;
  }

  #restorePins(pins) {
    let failed = false;
    for (const { id, old } of pins) {
      try {
        this.#courseGit(id, ['checkout', '--detach', old]);
        this.#checkPin(id, old);
        this.#git(['diff', '--cached', '--quiet', '--', `courses/${id}`]);
      } catch { failed = true; }
    }
    if (failed) throw new ApiError(409, 'course_rollback_failed', {
      detail: 'Stop the sidecar and restore the original course pin and index before restarting.',
    });
  }

  #hasPendingTransaction() {
    return readdirSync(this.#local).some((name) => /^txn\..*\.json$/.test(name));
  }

  #requireClean() {
    this.#assertWriter();
    if (this.#hasPendingTransaction()) throw new ApiError(409, 'commit_pending');
    this.flush('Progress checkpoint');
    if (this.#pending.size) throw new ApiError(409, 'commit_pending');
    const branch = (this.#try(['symbolic-ref', '--short', 'HEAD']) || '').trim();
    if (branch !== 'main') throw new ApiError(409, 'unexpected_branch');
    if (this.#git(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']).trim()) {
      throw new ApiError(409, 'dirty_worktree');
    }
  }

  // Bootstrap commits have device-local timestamps. Only the original setup
  // commit(s) — either the single zero-course init commit or the two-commit
  // bundled-course setup — with no learner files or folders may be displaced.
  #onlyBootstrap() {
    const history = this.#git(['log', '-3', '--format=%s']).trim();
    const noLearnerFiles = () => !this.#git([
      'status', '--porcelain', '--ignored', '--untracked-files=all', '--',
      'state', 'overlays', 'inbox', 'propositions', 'notes', 'papers',
    ]).trim();
    if (history === 'Initialise private learner repository') {
      const files = this.#git(['ls-tree', '-r', '--name-only', 'HEAD']).trim();
      const hasLearnerDir = ['state', 'overlays', 'inbox', 'propositions', 'notes', 'papers', 'courses']
        .some((d) => existsSync(join(this.#repo, d)));
      return files === '.gitignore' && !hasLearnerDir && noLearnerFiles();
    }
    const match = history.match(/^Mount bundled series ([a-z0-9_-]+)\nInitialise private learner repository$/);
    if (!match || !this.hasCheckout(match[1])) return false;
    const files = this.#git(['ls-tree', '-r', '--name-only', 'HEAD']).trim();
    return files === `.gitignore\n.gitmodules\ncourses/${match[1]}` &&
      this.#git(['ls-tree', '-r', '--name-only', 'HEAD^']).trim() === '.gitignore' &&
      noLearnerFiles();
  }

  #incomingPins(target, allowed) {
    // With rename detection off, each NUL-delimited raw record has just one
    // path. A type change can be unsafe even if the name never changed.
    const raw = this.#git(['diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff',
      '--ignore-submodules=none', 'HEAD', target, '--']).split('\0');
    const pins = [];
    let registrationChanged = false;
    for (let i = 0; i < raw.length - 1; i += 2) {
      const [, mode, old, next, status] = raw[i].split(' ');
      const name = raw[i + 1];
      const course = name.startsWith('courses/');
      if (!allowed(name) || mode !== (status === 'D' ? '000000' : course ? '160000' : '100644')) {
        throw new ApiError(409, 'unexpected_remote_content');
      }
      if (name === '.gitmodules') registrationChanged = true;
      if (course) pins.push({ id: name.slice('courses/'.length), old, next });
    }
    // Never follow a new source URL or silently change the mounted set.
    const seeds = new Set(this.#modules().filter((m) => m.url === `../seeds/${m.series_id}.git`).map((m) => m.series_id));
    if (registrationChanged || pins.some(({ id, old, next }) => !seeds.has(id) || /^0+$/.test(old) || /^0+$/.test(next))) {
      throw new ApiError(409, 'course_pin_unavailable', {
        detail: 'Stop the sidecar, verify the changed course sources and restore their exact pins before restarting. No pull applied.',
      });
    }
    return pins;
  }

  #preparePin({ id, next }, validate) {
    try {
      this.#courseGit(id, ['fetch', '--no-recurse-submodules', '--no-tags', this.seedDir(id), next]);
    } catch {
      throw new ApiError(409, 'course_pin_unavailable', {
        detail: 'Install the matching bundled course version and retry the pull. No pull applied.',
      });
    }
    this.#courseGit(id, ['checkout', '--detach', '--no-overwrite-ignore', next]);
    this.#checkPin(id, next);
    inspectSeriesTree(this.courseDir(id));
    validate(this.courseDir(id));
  }

  /** Explicit sync: fast-forward only, except a pristine bootstrap restore. */
  async sync({ push, beforeMerge, afterMerge, allowed, validate, validateState = null }) {
    if (!this.remoteUrl()) throw new ApiError(409, 'no_remote');
    this.#requireClean();
    await runGitAsync(['fetch', '--no-recurse-submodules', '--no-tags', 'origin'], { cwd: this.#repo });
    // The learner may have changed progress while the fetch was in flight.
    this.#requireClean();
    let pulled = 0;
    const target = this.#try(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'])?.trim();
    if (target) {
      const ours = this.#git(['rev-parse', 'HEAD']).trim();
      const base = this.#try(['merge-base', ours, target])?.trim();
      if (base !== target) {
        const restore = base !== ours;
        if (restore && !this.#onlyBootstrap()) throw new ApiError(409, 'diverged');
        const pins = this.#incomingPins(target, allowed);
        const pulledFiles = (this.#try(['diff', '--name-only', '-z', '--no-renames', 'HEAD', target, '--']) || '')
          .split('\0').filter(Boolean);
        pulled = Number(this.#git(['rev-list', '--count', `${ours}..${target}`]).trim());
        const moved = [];
        let rollbackSucceeded = true;
        let rolledBack = false;
        beforeMerge();
        try {
          for (const pin of pins) {
            this.#checkPin(pin.id, pin.old);
            moved.push(pin);
            this.#preparePin(pin, validate);
          }
          // Use the immutable object we checked, not a mutable remote ref.
          let headMoved = false;
          if (restore) this.#git(['reset', '--keep', '--no-recurse-submodules', target]);
          else this.#git(['-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-edit', target]);
          headMoved = true;
          if (typeof validateState === 'function') {
            try {
              validateState();
            } catch (ve) {
              if (headMoved) {
                rolledBack = true;
                this.#try(['reset', '--hard', '--no-recurse-submodules', ours]);
                const nowHead = (this.#try(['rev-parse', 'HEAD']) || '').trim();
                rollbackSucceeded = nowHead === ours;
              }
              if (!rollbackSucceeded) {
                throw new ApiError(500, 'remote_state_rollback_failed', { detail: 'head_mismatch_after_rollback' });
              }
              throw ve;
            }
          }
        } catch (e) {
          this.#restorePins(moved);
          throw e;
        } finally {
          afterMerge(rolledBack ? [] : pulledFiles);
        }
      }
    }
    let pushed = false;
    if (push) {
      this.#assertWriter();
      await runGitAsync(['push', '--recurse-submodules=no', 'origin', 'main'], { cwd: this.#repo });
      pushed = true;
    }
    return { pulled, pushed };
  }
}
