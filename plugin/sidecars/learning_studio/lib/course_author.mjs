/**
 * @fileoverview Local Git-backed course authoring, concept-graph review,
 * parallel swarm build handoff, book-to-course inputs, and branch-based course
 * evolution with fork/upstream remote management.
 *
 * Authored and evolved courses live as independent Git repositories under:
 *
 *   ${dataRoot}/authored_courses/<slug>/
 *     .gitignore
 *     README.md
 *     course.json
 *     concept_graph.json
 *     source_catalog.json
 *     lectures/
 *     authoring/
 *       draft.json
 *       evolution_request.json   (created/updated on evolve)
 *
 * Keeping authored repositories separate from `${dataRoot}/learner_repo/`
 * ensures drafts and evolution branches never pollute the learner's private
 * progress history or sync rules, while allowing the workspace to mount them
 * directly for immediate viewing in `/api/course` and `/api/concept-graph`.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

import { CurriculumError, loadCurriculum } from './curriculum_loader.mjs';
import { DEFAULT_POLICY } from './gap_engine.mjs';
import {
  GIT_IDENTITY, GitError, RESERVED_SERIES_IDS, copyTree, gitVersion, runGit,
  runGitAsync, shellQuote, validateRemoteUrl, validateSeriesId,
} from './git_repo.mjs';
import { ApiError } from './inbox_reducer.mjs';
import {
  buildAuthorPrompt, buildEvolvePrompt, buildGraphReviewPrompt, buildSwarmPrompt,
} from './prompt.mjs';
import {
  MAX_PARALLEL_WORKERS, MIN_PARALLEL_WORKERS, REMOTE_NAME_RE, SettingsStore,
  validateAgentId,
} from './settings.mjs';
import { SERIES_ID_RE } from './storage.mjs';

export const AUTHOR_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
export const AUTHOR_MODES = Object.freeze(['create', 'evolve']);
export const AUTHOR_STAGES = Object.freeze(['explore', 'graph_review', 'approved', 'building', 'ready']);
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const LECTURE_ID_RE = /^L[0-9]{2}$/;
const CONCEPT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_GRAPH_COMMENTS = 200;

const DEFAULT_TIERS = Object.freeze([
  Object.freeze({ tier: 1, name: 'Foundations', description: 'Core primitives, terminology, and prerequisite tools.' }),
  Object.freeze({ tier: 2, name: 'Core mechanisms', description: 'Fundamental models, representations, and building blocks.' }),
  Object.freeze({ tier: 3, name: 'Applied methods', description: 'Composing core ideas to solve realistic problems.' }),
  Object.freeze({ tier: 4, name: 'Systems & scale', description: 'Performance, architecture, debugging, and trade-offs.' }),
  Object.freeze({ tier: 5, name: 'Synthesis & frontier', description: 'Advanced topics, open questions, and end-to-end integration.' }),
]);

const DRAFT_GITIGNORE = '# Learning Studio course repository\n*.tmp\n*.lock\n.DS_Store\n';

const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const field = (d, k) => (own(d, k) ? d[k] : undefined);

function strictKeys(data, allowed, code = 'unknown_field') {
  if (!isPlain(data)) throw new ApiError(400, 'invalid_request');
  for (const k of Object.keys(data)) {
    if (!allowed.includes(k)) throw new ApiError(400, code);
  }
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

function atomicWrite(path, data, mode = 0o644) {
  const tmp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', mode);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, data);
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

/** Validates a slug for a newly created authored course (`[a-z0-9][a-z0-9-]{1,48}`). */
export function validateSlug(raw) {
  if (typeof raw !== 'string' || !AUTHOR_SLUG_RE.test(raw) || RESERVED_SERIES_IDS.has(raw)) {
    throw new ApiError(400, 'invalid_slug');
  }
  return raw;
}

function cleanText(raw, { max, min = 0, multiline = false, code = 'invalid_text', optional = true } = {}) {
  if (raw === undefined || raw === null) {
    if (optional && min === 0) return '';
    throw new ApiError(400, code);
  }
  if (typeof raw !== 'string') throw new ApiError(400, code);
  // eslint-disable-next-line no-control-regex
  const re = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g;
  const cleaned = raw.replace(re, ' ').trim();
  if (cleaned.length < min || cleaned.length > max) throw new ApiError(400, code);
  return cleaned;
}

function cleanStringList(raw, { maxItems, maxLen, code }) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > maxItems) throw new ApiError(400, code);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const val = cleanText(item, { max: maxLen, min: 0, code, optional: false });
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

function cleanSeedUrls(raw, { maxItems = 30, code = 'invalid_seed_url' } = {}) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > maxItems) throw new ApiError(400, code);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') throw new ApiError(400, code);
    const trimmed = item.trim();
    if (!trimmed) continue;
    // eslint-disable-next-line no-control-regex
    if (trimmed.length > 600 || /[\u0000-\u0020\u007f\\'"`<>]/.test(trimmed)) throw new ApiError(400, code);
    let u;
    try { u = new URL(trimmed); } catch { throw new ApiError(400, code); }
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.')) {
      throw new ApiError(400, code);
    }
    const href = u.href;
    if (!seen.has(href)) {
      seen.add(href);
      out.push(href);
    }
  }
  return out;
}

function cleanBookField(raw, { max, code }) {
  if (raw === undefined || raw === null) return '';
  if (Array.isArray(raw)) {
    if (raw.length > 10) throw new ApiError(400, code);
    const joined = raw.map((x) => cleanText(x, { max: 100, min: 0, code, optional: false })).filter(Boolean).join(', ');
    if (joined.length > max) throw new ApiError(400, code);
    return joined;
  }
  return cleanText(raw, { max, min: 0, code, optional: false });
}

const LOCAL_FILE_EXT_RE = /\.(?:pdf|epub|djvu|mobi|azw3?|docx?|pptx?|xlsx?|txt|md|markdown|rtf|odt|html?|zip|tar|gz|tgz|7z|rar|tex|ipynb|py|csv|json|yaml|yml)$/i;

function isLocalFilesystemPath(val) {
  if (typeof val !== 'string') return false;
  const t = val.trim();
  if (!t || /^https:\/\//i.test(t)) return false;
  // Absolute POSIX, home-relative, dot-relative, Windows drive, UNC, file URI.
  if (/^(\/|~\/|\.\.?[\\/]|[A-Za-z]:[\\/]|\\\\|file:)/i.test(t)) return true;
  // Any backslash looks like a Windows/local filesystem path.
  if (t.includes('\\')) return true;
  // Any relative path segment with a slash (e.g. `books/reading.pdf`, `dir/sub/file`)
  // or a bare filename with a local document/archive extension.
  if (/(?:^|[\s(])[^\s/:]+\/[^\s/]+/.test(t)) return true;
  if (!/\s/.test(t) && LOCAL_FILE_EXT_RE.test(t)) return true;
  if (LOCAL_FILE_EXT_RE.test(t) && (t.includes('/') || t.includes('\\'))) return true;
  return false;
}

function sanitizeCommittedBookSource(val) {
  if (typeof val !== 'string' || !val.trim()) return '';
  return isLocalFilesystemPath(val) ? 'local copy (path omitted)' : val;
}

function sanitizeCommittedBook(book) {
  return { ...book, source: sanitizeCommittedBookSource(book.source) };
}

function mergeUniqueBooks(base, extra) {
  const out = [];
  const byKey = new Map();
  for (const list of [base || [], extra || []]) {
    for (const b of list) {
      if (!b || typeof b.title !== 'string' || !b.title.trim()) continue;
      const key = `${b.title.trim().toLowerCase()}|${String(b.authors || '').trim().toLowerCase()}|${String(b.source || '').trim().toLowerCase()}`;
      if (byKey.has(key)) {
        const idx = byKey.get(key);
        if (!out[idx].chapters && b.chapters) out[idx] = { ...out[idx], chapters: b.chapters };
      } else {
        byKey.set(key, out.length);
        out.push({ title: b.title, authors: b.authors || '', source: b.source || '', chapters: b.chapters || '' });
      }
    }
  }
  return out;
}

function cleanBookSource(raw, code = 'invalid_books') {
  const val = cleanText(raw, { max: 500, min: 0, code, optional: true });
  if (!val) return '';
  if (/^(javascript|data|vbscript|file|ssh):/i.test(val)) throw new ApiError(400, code);
  if (/^https?:/i.test(val)) {
    let u;
    try { u = new URL(val); } catch { throw new ApiError(400, code); }
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.')) {
      throw new ApiError(400, code);
    }
    return u.href;
  }
  return val;
}

function cleanBooks(raw, { maxItems = 20, code = 'invalid_books' } = {}) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > maxItems) throw new ApiError(400, code);
  const out = [];
  for (const item of raw) {
    if (!isPlain(item)) throw new ApiError(400, code);
    strictKeys(item, ['title', 'authors', 'source', 'chapters'], code);
    const title = cleanText(field(item, 'title'), { max: 240, min: 1, code, optional: false });
    const authors = cleanBookField(field(item, 'authors'), { max: 300, code });
    const source = cleanBookSource(field(item, 'source'), code);
    const chapters = cleanBookField(field(item, 'chapters'), { max: 400, code });
    out.push({ title, authors, source, chapters });
  }
  return out;
}

function cleanParallelWorkers(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (!Number.isInteger(raw) || raw < MIN_PARALLEL_WORKERS || raw > MAX_PARALLEL_WORKERS) {
    throw new ApiError(400, 'invalid_parallel_workers');
  }
  return raw;
}

function cleanAgent(raw, fallback = '') {
  if (raw === undefined || raw === null) return fallback;
  return validateAgentId(raw, { optional: false });
}

function cleanRemoteName(raw, fallback = 'origin') {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') throw new ApiError(400, 'invalid_remote_name');
  const trimmed = raw.trim();
  if (!REMOTE_NAME_RE.test(trimmed) || trimmed.includes('..')) {
    throw new ApiError(400, 'invalid_remote_name');
  }
  return trimmed;
}

function cleanBranch(raw, fallback = 'main') {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') throw new ApiError(400, 'invalid_branch');
  const b = raw.trim();
  if (!BRANCH_RE.test(b) || b.includes('..') || b.includes('//') || b.includes('@{') ||
      b.endsWith('.') || b.endsWith('/') || b.endsWith('.lock')) {
    throw new ApiError(400, 'invalid_branch');
  }
  return b;
}

function cleanTargetLectures(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 50) throw new ApiError(400, 'invalid_target_lectures');
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') throw new ApiError(400, 'invalid_target_lectures');
    const id = item.trim();
    if (!LECTURE_ID_RE.test(id)) throw new ApiError(400, 'invalid_target_lectures');
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function tryValidateRemote(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try { return validateRemoteUrl(raw.trim()); } catch { return null; }
}

function tryGit(cwd, args) {
  try { return runGit(args, { cwd }).trim(); } catch { return null; }
}

function toConceptKey(text, fallback) {
  const k = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return k && /^[a-z0-9_]+$/.test(k) ? k : fallback;
}

function slugifyBranchPart(request, topics, seriesId) {
  const seed = (Array.isArray(topics) && topics[0]) || request || seriesId || 'update';
  const slug = String(seed).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28).replace(/-+$/g, '');
  return slug || 'update';
}

function utcStamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

function buildInitialConcepts({ slug, title, topics, books }) {
  const seeds = [];
  if (topics.length) {
    for (const t of topics.slice(0, 12)) seeds.push({ title: t, keyword: t.toLowerCase() });
  } else if (books.length) {
    for (const b of books.slice(0, 8)) seeds.push({ title: b.title, keyword: b.title.toLowerCase() });
  }
  if (!seeds.length) {
    seeds.push({ title, keyword: slug.replace(/-/g, ' ') });
  }
  const used = new Set();
  return seeds.map((s, i) => {
    const base = `core.${toConceptKey(s.title, `topic_${i + 1}`)}`;
    let id = base;
    let n = 2;
    while (used.has(id)) {
      id = `${base}_${n}`;
      n += 1;
    }
    used.add(id);
    return {
      concept_id: id,
      title: s.title,
      tier: 1,
      prerequisites: [],
      dependents: [],
      taught_in: i === 0 ? 'L01' : null,
      keywords: [s.keyword.length >= 2 ? s.keyword : id.replace('core.', '').replace(/_/g, ' ')],
      remedial_bridge_summary: '',
      remedial_resources: [],
      remedial_pop_questions: [],
    };
  });
}

function buildInitialSourceCatalog({ slug, nowIso, seedUrls, books }) {
  const sources = [];
  for (const url of seedUrls) {
    sources.push({ url, title: url, kind: 'doc', verification: 'user_seed_unverified' });
  }
  for (const b of books) {
    const httpsSource = /^https:\/\//i.test(b.source) ? b.source : null;
    sources.push({
      title: b.title,
      authors: b.authors,
      ...(httpsSource ? { url: httpsSource } : {}),
      ...(b.source ? { source: b.source } : {}),
      ...(b.chapters ? { chapters: b.chapters } : {}),
      kind: 'book',
      verification: 'user_seed_unverified',
    });
  }
  return {
    schema_version: 1,
    course_id: slug,
    generated_date: nowIso.slice(0, 10),
    verification_policy: 'Seed inventory created during course initialization. Verify every external URL before publishing lectures.',
    counts: {
      total: sources.length,
      book: books.length,
      doc: seedUrls.length,
      paper: 0,
      playlist: 0,
      repo: 0,
      video: 0,
      used_by_course: 0,
    },
    sources,
  };
}

function buildInitialGapPolicy() {
  return {
    mastery_prior: DEFAULT_POLICY.mastery_prior,
    probe_weights: { ...DEFAULT_POLICY.probe_weights },
    default_probe: DEFAULT_POLICY.default_probe || 'analytical',
    same_tier_prerequisite_depth: DEFAULT_POLICY.same_tier_prerequisite_depth,
    severity_thresholds: { ...DEFAULT_POLICY.severity_thresholds },
    overlay_cap_min: DEFAULT_POLICY.overlay_cap_min,
    frontier_walk: { max_depth: 3, max_questions: 4, mastery_below: 0.6 },
    gap_resolution: { consecutive_correct: 2, min_mastery: 0.7 },
    status_thresholds: { proficient: 0.7, mastered: 0.9 },
  };
}

/**
 * Derives a GitHub or GitLab compare / merge-request URL hint when the head
 * (`originUrl`) and optional base (`upstreamUrl`) are matching GitHub/GitLab
 * HTTPS repository URLs. Returns `null` when not derivable or cross-host.
 */
export function derivePrHint({ originUrl, upstreamUrl = null, branch, baseBranch = 'main' } = {}) {
  const cleanOrigin = tryValidateRemote(originUrl);
  if (!cleanOrigin || typeof branch !== 'string' || !branch) return null;
  const origin = new URL(cleanOrigin);
  const host = origin.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'gitlab.com') return null;

  const cleanUp = tryValidateRemote(upstreamUrl);
  const upstream = cleanUp ? new URL(cleanUp) : null;
  if (upstream && upstream.hostname.toLowerCase() !== host) return null;

  const repoPath = (u) => u.pathname.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const orPath = repoPath(origin);
  const orParts = orPath.split('/').filter(Boolean);
  const upPath = upstream ? repoPath(upstream) : null;
  const upParts = upPath ? upPath.split('/').filter(Boolean) : null;

  if (host === 'github.com') {
    if (orParts.length !== 2) return null;
    const [orOwner, orRepo] = orParts;
    if (upParts) {
      if (upParts.length !== 2) return null;
      const [upOwner, upRepo] = upParts;
      if (orOwner === upOwner && orRepo === upRepo) {
        if (branch === baseBranch) return null;
        return `https://github.com/${orOwner}/${orRepo}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(branch)}?expand=1`;
      }
      const head = orRepo === upRepo
        ? `${encodeURIComponent(orOwner)}:${encodeURIComponent(branch)}`
        : `${encodeURIComponent(orOwner)}:${encodeURIComponent(orRepo)}:${encodeURIComponent(branch)}`;
      return `https://github.com/${upOwner}/${upRepo}/compare/${encodeURIComponent(baseBranch)}...${head}?expand=1`;
    }
    if (branch === baseBranch) return null;
    return `https://github.com/${orOwner}/${orRepo}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(branch)}?expand=1`;
  }

  // gitlab.com (supports nested group namespaces)
  if (orParts.length < 2) return null;
  if (upParts) {
    if (upParts.length < 2) return null;
    if (orPath === upPath) {
      if (branch === baseBranch) return null;
      return `https://gitlab.com/${orPath}/-/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(branch)}`;
    }
    const params = new URLSearchParams({
      'merge_request[source_branch]': branch,
      'merge_request[target_branch]': baseBranch,
    });
    return `https://gitlab.com/${orPath}/-/merge_requests/new?${params.toString()}`;
  }
  if (branch === baseBranch) return null;
  return `https://gitlab.com/${orPath}/-/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(branch)}`;
}

function normalizeDraft(raw, fallbackSeriesId) {
  if (!isPlain(raw)) return null;
  const seriesId = typeof raw.series_id === 'string' && SERIES_ID_RE.test(raw.series_id) ? raw.series_id : fallbackSeriesId;
  const mode = AUTHOR_MODES.includes(raw.mode) ? raw.mode : 'create';
  const stage = AUTHOR_STAGES.includes(raw.stage) ? raw.stage : 'explore';
  const remotes = isPlain(raw.remotes) ? raw.remotes : {};
  const comments = Array.isArray(raw.graph_comments)
    ? raw.graph_comments.filter(isPlain).map((c) => ({
      id: typeof c.id === 'string' ? c.id : '',
      concept_id: typeof c.concept_id === 'string' ? c.concept_id : null,
      comment: typeof c.comment === 'string' ? c.comment : '',
      additional_urls: Array.isArray(c.additional_urls) ? c.additional_urls.filter((u) => typeof u === 'string') : [],
      books: Array.isArray(c.books) ? c.books.filter(isPlain).map((b) => ({
        title: typeof b.title === 'string' ? b.title : '',
        authors: typeof b.authors === 'string' ? b.authors : '',
        source: sanitizeCommittedBookSource(typeof b.source === 'string' ? b.source : ''),
        chapters: typeof b.chapters === 'string' ? b.chapters : '',
      })) : [],
      created_at: typeof c.created_at === 'string' ? c.created_at : '',
    }))
    : [];
  const books = Array.isArray(raw.books)
    ? raw.books.filter(isPlain).map((b) => ({
      title: typeof b.title === 'string' ? b.title : '',
      authors: typeof b.authors === 'string' ? b.authors : '',
      source: sanitizeCommittedBookSource(typeof b.source === 'string' ? b.source : ''),
      chapters: typeof b.chapters === 'string' ? b.chapters : '',
    }))
    : [];
  return {
    schema_version: 1,
    series_id: seriesId,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : seriesId,
    mode,
    stage,
    learning_objective: typeof raw.learning_objective === 'string' ? raw.learning_objective : '',
    topics: Array.isArray(raw.topics) ? raw.topics.filter((t) => typeof t === 'string') : [],
    seed_urls: Array.isArray(raw.seed_urls) ? raw.seed_urls.filter((u) => typeof u === 'string') : [],
    books,
    parallel_workers: Number.isInteger(raw.parallel_workers) &&
      raw.parallel_workers >= MIN_PARALLEL_WORKERS && raw.parallel_workers <= MAX_PARALLEL_WORKERS
      ? raw.parallel_workers : 3,
    branch: typeof raw.branch === 'string' && raw.branch.trim() ? raw.branch.trim() : 'main',
    remotes: {
      origin: tryValidateRemote(remotes.origin),
      upstream: tryValidateRemote(remotes.upstream),
    },
    graph_comments: comments,
    lecture_status: isPlain(raw.lecture_status) ? { ...raw.lecture_status } : {},
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : '',
  };
}

function readLecturesSummary(repoDir) {
  try {
    const course = JSON.parse(readFileSync(join(repoDir, 'course.json'), 'utf8'));
    if (!isPlain(course) || !Array.isArray(course.lectures)) return [];
    return course.lectures
      .filter((l) => isPlain(l) && typeof l.lecture_id === 'string' && LECTURE_ID_RE.test(l.lecture_id))
      .map((l) => ({
        lecture_id: l.lecture_id,
        title: typeof l.title === 'string' ? l.title : l.lecture_id,
        status: l.status === 'full' ? 'full' : 'roadmap',
      }));
  } catch {
    return [];
  }
}

export class CourseAuthor {
  #root;
  #settings;
  #lock;
  #now;
  #mode;
  #log;
  #resolveBaseCourse;
  #onRegistered;
  #hasSeries;
  #allowLocalRemotes;
  #getPersonaFragment;
  #busy = new Set();

  /**
   * @param {{dataRoot: ?string, settings?: ?SettingsStore, lock?: ?Object,
   *          now?: function(): number, mode?: string, log?: function(string): void,
   *          resolveBaseCourse?: function(string): ?{courseDir: string, upstreamUrl?: ?string, hasGit?: boolean},
   *          onRegistered?: function(string, {switchTo?: boolean, reloadIfActive?: boolean}): void,
   *          hasSeries?: function(string): boolean,
   *          allowLocalRemotes?: boolean,
   *          getPersonaFragment?: ?function(string): string}} options
   */
  constructor({
    dataRoot,
    settings = null,
    lock = null,
    now = Date.now,
    mode = 'host',
    log = () => {},
    resolveBaseCourse = () => null,
    onRegistered = () => {},
    hasSeries = () => false,
    allowLocalRemotes = false,
    getPersonaFragment = null,
  } = {}) {
    this.#root = typeof dataRoot === 'string' && dataRoot && isAbsolute(dataRoot) ? resolve(dataRoot) : null;
    this.#settings = settings || new SettingsStore({ dataRoot: this.#root, lock });
    this.#lock = lock;
    this.#now = now;
    this.#mode = mode;
    this.#log = log;
    this.#resolveBaseCourse = resolveBaseCourse;
    this.#onRegistered = onRegistered;
    this.#hasSeries = hasSeries;
    this.#allowLocalRemotes = allowLocalRemotes === true;
    this.#getPersonaFragment = typeof getPersonaFragment === 'function' ? getPersonaFragment : null;
  }

  #persona(role, hasBooks = false) {
    if (!this.#getPersonaFragment) return '';
    const parts = [this.#getPersonaFragment(role)];
    if (hasBooks) parts.push(this.#getPersonaFragment('book_to_course'));
    return parts.filter(Boolean).join('\n\n');
  }

  get authoredRoot() { return this.#root ? join(this.#root, 'authored_courses') : null; }

  #iso() { return new Date(this.#now()).toISOString(); }

  #requireWriter() {
    if (!this.#root) throw new ApiError(503, 'storage_unavailable', { detail: 'data_root_missing' });
    if (this.#lock && !this.#lock.held) throw new ApiError(503, 'storage_unavailable', { detail: 'not_writer' });
  }

  #requireGit() {
    if (!gitVersion()) throw new ApiError(503, 'git_unavailable');
  }

  #ensureAuthoredRoot({ create = false } = {}) {
    if (!this.#root) return null;
    let realRoot;
    try {
      if (create) mkdirSync(this.#root, { recursive: true });
      realRoot = realpathSync(this.#root);
    } catch {
      if (create) throw new ApiError(503, 'storage_unavailable', { detail: 'data_root_missing' });
      return null;
    }
    const dir = join(this.#root, 'authored_courses');
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) {
      if (!create) return null;
      mkdirSync(dir, { mode: 0o700 });
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
    const realDir = realpathSync(dir);
    if (!inside(realRoot, realDir)) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
    return dir;
  }

  #repoDirSafe(seriesId, { mustExist = true } = {}) {
    const base = this.#ensureAuthoredRoot({ create: false });
    if (!base) {
      if (mustExist) throw new ApiError(404, 'unknown_draft');
      return null;
    }
    const dir = join(base, seriesId);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) {
      if (mustExist) throw new ApiError(404, 'unknown_draft');
      return null;
    }
    if (st.isSymbolicLink() || !st.isDirectory() || !inside(realpathSync(base), realpathSync(dir))) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
    return dir;
  }

  #draftFileSafe(repoDir) {
    const realRepo = realpathSync(repoDir);
    const authoringDir = join(repoDir, 'authoring');
    const aSt = lstatSync(authoringDir, { throwIfNoEntry: false });
    if (aSt) {
      if (aSt.isSymbolicLink() || !aSt.isDirectory() || !inside(realRepo, realpathSync(authoringDir))) {
        throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
      }
    }
    const file = join(authoringDir, 'draft.json');
    const fSt = lstatSync(file, { throwIfNoEntry: false });
    if (fSt) {
      if (fSt.isSymbolicLink() || !fSt.isFile() || !inside(realRepo, realpathSync(file))) {
        throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
      }
    }
    return file;
  }

  #writeSafeFile(repoDir, relPath, content, mode = 0o644) {
    const realRepo = realpathSync(repoDir);
    const target = resolve(realRepo, relPath);
    if (!inside(realRepo, target)) throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    const dir = dirname(target);
    let at = realRepo;
    for (const part of relative(realRepo, dir).split(/[\\/]/).filter(Boolean)) {
      at = join(at, part);
      const st = lstatSync(at, { throwIfNoEntry: false });
      if (!st) mkdirSync(at, { mode: 0o755 });
      else if (st.isSymbolicLink() || !st.isDirectory()) throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
    if (dir !== realRepo && !inside(realRepo, realpathSync(dir))) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
    const fSt = lstatSync(target, { throwIfNoEntry: false });
    if (fSt && (fSt.isSymbolicLink() || !fSt.isFile())) {
      throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
    }
    atomicWrite(target, content, mode);
    return target;
  }

  #isGitRepo(repoDir) {
    const gitEntry = join(repoDir, '.git');
    const st = lstatSync(gitEntry, { throwIfNoEntry: false });
    return Boolean(st && !st.isSymbolicLink() && (st.isDirectory() || st.isFile()));
  }

  #syncDraftFromGit(repoDir, draft) {
    if (!this.#isGitRepo(repoDir)) return draft;
    const branch = tryGit(repoDir, ['symbolic-ref', '--short', 'HEAD']);
    if (branch) draft.branch = branch;
    const originRaw = tryGit(repoDir, ['remote', 'get-url', 'origin']);
    const upstreamRaw = tryGit(repoDir, ['remote', 'get-url', 'upstream']);
    const originHttps = tryValidateRemote(originRaw);
    const upstreamHttps = tryValidateRemote(upstreamRaw);
    if (originRaw === null) draft.remotes.origin = null;
    else if (originHttps) draft.remotes.origin = originHttps;
    if (upstreamRaw === null) draft.remotes.upstream = null;
    else if (upstreamHttps) draft.remotes.upstream = upstreamHttps;
    return draft;
  }

  #readDraft(repoDir, seriesId) {
    const file = this.#draftFileSafe(repoDir);
    if (!lstatSync(file, { throwIfNoEntry: false })) return null;
    let parsed;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
    const draft = normalizeDraft(parsed, seriesId);
    return draft ? this.#syncDraftFromGit(repoDir, draft) : null;
  }

  #configureIdentity(repoDir) {
    runGit(['config', '--local', 'user.name', GIT_IDENTITY.name], { cwd: repoDir });
    runGit(['config', '--local', 'user.email', GIT_IDENTITY.email], { cwd: repoDir });
  }

  #commitPaths(repoDir, relPaths, subject, { force = false } = {}) {
    if (!force && this.#settings.read().authoring.auto_commit === false) return false;
    this.#configureIdentity(repoDir);
    runGit(['add', '--', ...relPaths], { cwd: repoDir });
    const dirty = runGit(['status', '--porcelain', '--', ...relPaths], { cwd: repoDir }).trim();
    if (!dirty) return false;
    runGit(['commit', '--only', '-m', String(subject).slice(0, 80), '--', ...relPaths], { cwd: repoDir });
    return true;
  }

  #mapGitError(e, operation = null, manual = null) {
    if (e instanceof ApiError) return e;
    if (e instanceof CurriculumError) return new ApiError(422, 'invalid_course', { detail: e.code });
    if (e instanceof GitError) {
      const extra = { ...(operation ? { operation } : {}), ...(manual ? { manual_commands: manual } : {}) };
      if (e.kind === 'sandbox') return new ApiError(403, 'sandbox_network_blocked', extra);
      if (e.kind === 'network') {
        return new ApiError(502, 'network_unavailable', {
          ...extra,
          ...(e.detail ? { detail: e.detail } : {}),
          ...(this.#mode === 'host' ? { may_be_sandbox: true } : {}),
        });
      }
      if (e.kind === 'auth') return new ApiError(401, 'auth_required', extra);
      if (e.kind === 'remote') return new ApiError(404, 'remote_not_found', extra);
      if (e.kind === 'conflict') return new ApiError(409, 'diverged', extra);
      if (e.code === 'git_unavailable') return new ApiError(503, 'git_unavailable');
      return new ApiError(500, 'git_failed', extra);
    }
    return e;
  }

  #setSingleRemote(repoDir, name, rawUrl) {
    const existing = tryGit(repoDir, ['remote', 'get-url', name]);
    if (rawUrl === null || rawUrl === '') {
      if (existing !== null) runGit(['remote', 'remove', name], { cwd: repoDir });
      return null;
    }
    const url = validateRemoteUrl(rawUrl);
    if (existing === url) {
      const push = tryGit(repoDir, ['remote', 'get-url', '--push', name]);
      if (push !== url) throw new ApiError(409, 'remote_push_url_mismatch');
      return url;
    }
    runGit(existing !== null ? ['remote', 'set-url', name, url] : ['remote', 'add', name, url], { cwd: repoDir });
    const push = tryGit(repoDir, ['remote', 'get-url', '--push', name]);
    if (push !== url) {
      if (existing !== null) runGit(['remote', 'set-url', name, existing], { cwd: repoDir });
      else tryGit(repoDir, ['remote', 'remove', name]);
      throw new ApiError(409, 'remote_push_url_mismatch');
    }
    return url;
  }

  #withSeriesLock(seriesId, fn) {
    if (this.#busy.has(seriesId)) throw new ApiError(409, 'author_busy');
    this.#busy.add(seriesId);
    try {
      const out = fn();
      if (out && typeof out.then === 'function') {
        return out.finally(() => { this.#busy.delete(seriesId); });
      }
      this.#busy.delete(seriesId);
      return out;
    } catch (e) {
      this.#busy.delete(seriesId);
      throw e;
    }
  }

  // -- read helpers -----------------------------------------------------------

  /** Returns the verified local repo path if `seriesId` is an authored course with `course.json` + `draft.json`. */
  courseDir(seriesId) {
    if (!this.#root || typeof seriesId !== 'string' || !SERIES_ID_RE.test(seriesId)) return null;
    const dir = this.#repoDirSafe(seriesId, { mustExist: false });
    if (!dir) return null;
    const courseFile = join(dir, 'course.json');
    const cSt = lstatSync(courseFile, { throwIfNoEntry: false });
    if (!cSt || cSt.isSymbolicLink() || !cSt.isFile()) return null;
    const draftFile = this.#draftFileSafe(dir);
    if (!lstatSync(draftFile, { throwIfNoEntry: false })) return null;
    return dir;
  }

  /** Returns the 40-char HEAD SHA for an authored course repo, or null. */
  headSha(seriesId) {
    if (!this.#root || typeof seriesId !== 'string' || !SERIES_ID_RE.test(seriesId)) return null;
    const dir = this.#repoDirSafe(seriesId, { mustExist: false });
    if (!dir || !this.#isGitRepo(dir)) return null;
    const sha = tryGit(dir, ['rev-parse', 'HEAD']);
    return sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  }

  /** Returns the sanitized draft (never containing local paths) for `seriesId`, or null. */
  getDraft(seriesId) {
    if (!this.#root || typeof seriesId !== 'string' || !SERIES_ID_RE.test(seriesId)) return null;
    const dir = this.#repoDirSafe(seriesId, { mustExist: false });
    if (!dir) return null;
    return this.#readDraft(dir, seriesId);
  }

  /** Internal helper returning `{ draft, courseDir, sha }` for workspace integration. */
  entries() {
    const base = this.#ensureAuthoredRoot({ create: false });
    if (!base) return [];
    const realBase = realpathSync(base);
    const out = [];
    for (const entry of readdirSync(base, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !SERIES_ID_RE.test(entry.name)) continue;
      const dir = join(base, entry.name);
      try {
        if (!inside(realBase, realpathSync(dir))) continue;
        const draft = this.#readDraft(dir, entry.name);
        if (!draft) continue;
        const courseFile = join(dir, 'course.json');
        const cSt = lstatSync(courseFile, { throwIfNoEntry: false });
        const hasCourse = Boolean(cSt && !cSt.isSymbolicLink() && cSt.isFile());
        const sha = this.#isGitRepo(dir) ? tryGit(dir, ['rev-parse', 'HEAD']) : null;
        out.push({
          draft,
          courseDir: hasCourse ? dir : null,
          sha: sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null,
        });
      } catch (e) {
        this.#log(`[learning-studio] skipping invalid authored course ${entry.name}: ${e?.code || 'error'}`);
      }
    }
    return out;
  }

  // -- API methods ------------------------------------------------------------

  /** `POST /api/author/list` */
  list(data = {}) {
    strictKeys(data, []);
    const drafts = this.entries()
      .map((e) => e.draft)
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')) ||
        a.series_id.localeCompare(b.series_id));
    return { ok: true, drafts };
  }

  /** `POST /api/author/create` */
  create(data) {
    strictKeys(data, [
      'slug', 'title', 'learning_objective', 'topics', 'seed_urls', 'books',
      'parallel_workers', 'remote_url', 'agent',
    ]);
    this.#requireWriter();
    this.#requireGit();

    const slug = validateSlug(field(data, 'slug'));
    const title = cleanText(field(data, 'title'), { max: 160, min: 1, code: 'invalid_title', optional: false });
    const learning_objective = cleanText(field(data, 'learning_objective'), {
      max: 4000, min: 0, multiline: true, code: 'invalid_learning_objective', optional: true,
    });
    const topics = cleanStringList(field(data, 'topics'), { maxItems: 60, maxLen: 120, code: 'invalid_topics' });
    const seed_urls = cleanSeedUrls(field(data, 'seed_urls'));
    const rawBooks = cleanBooks(field(data, 'books'));
    const books = rawBooks.map(sanitizeCommittedBook);
    const currentSettings = this.#settings.read();
    const parallel_workers = cleanParallelWorkers(field(data, 'parallel_workers'), currentSettings.authoring.parallel_workers);
    const rawRemote = field(data, 'remote_url');
    const originUrl = rawRemote === undefined || rawRemote === null || rawRemote === ''
      ? null : validateRemoteUrl(rawRemote);
    const agent = cleanAgent(field(data, 'agent'), currentSettings.authoring.default_agent);

    return this.#withSeriesLock(slug, () => {
      const base = this.#ensureAuthoredRoot({ create: true });
      const repoDir = join(base, slug);
      if (lstatSync(repoDir, { throwIfNoEntry: false }) || this.#hasSeries(slug)) {
        throw new ApiError(409, 'course_exists');
      }

      const nowIso = this.#iso();
      const concepts = buildInitialConcepts({ slug, title, topics, books });
      const firstConceptId = concepts[0].concept_id;
      const subtitle = learning_objective
        ? (learning_objective.length > 140 ? `${learning_objective.slice(0, 139)}…` : learning_objective)
        : 'Draft course in exploration';

      const course = {
        schema_version: 1,
        course_id: slug,
        version: '0.1.0',
        title,
        subtitle,
        description_md: learning_objective || `Draft course: ${title}.`,
        language: 'en',
        total_lectures: 1,
        lecture_duration_min: 120,
        core_hours: 2,
        tiers: DEFAULT_TIERS.map((t) => ({ ...t })),
        phases: [{
          phase_id: 'P1',
          title: 'Foundations & Orientation',
          summary: 'Initial draft phase — refine during concept-graph review.',
          outcome: learning_objective || title,
          lecture_ids: ['L01'],
        }],
        lectures: [{
          lecture_id: 'L01',
          phase_id: 'P1',
          title: `${title}: Overview & Roadmap`,
          short_title: 'Overview',
          expected_tier: 1,
          duration_min: 120,
          status: 'roadmap',
          file: 'lectures/L01.json',
          summary: learning_objective || `Initial roadmap draft for ${title}.`,
          teaches: [firstConceptId],
          previews: [],
          reviews: [],
          assumes: [],
        }],
        files: {
          concept_graph: 'concept_graph.json',
          source_catalog: 'source_catalog.json',
        },
        gap_policy: buildInitialGapPolicy(),
      };

      const conceptGraph = {
        schema_version: 1,
        course_id: slug,
        version: '0.1.0',
        tiers: DEFAULT_TIERS.map((t) => ({ ...t })),
        concepts,
      };

      const sourceCatalog = buildInitialSourceCatalog({ slug, nowIso, seedUrls: seed_urls, books });

      const draft = {
        schema_version: 1,
        series_id: slug,
        title,
        mode: 'create',
        stage: 'explore',
        learning_objective,
        topics,
        seed_urls,
        books,
        parallel_workers,
        branch: 'main',
        remotes: { origin: originUrl, upstream: null },
        graph_comments: [],
        lecture_status: {},
        updated_at: nowIso,
      };

      const readme = `# ${title}\n\n${learning_objective || 'Locally authored Learning Studio course draft.'}\n\n` +
        'Authoring metadata lives in `authoring/draft.json`. Full lecture JSON files go in `lectures/`.\n' +
        'Declared third-party materials (books, videos, papers, links) live in `COPYRIGHT.md` for reviewer approval.\n';
      const lecturesReadme = '# Lectures\n\nAuthored lecture files (`L01.json`, `L02.json`, ...) are written here after concept-graph approval.\n';
      const escCell = (v) => String(v || '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '—';
      const copyrightLines = [
        `# Copyright & Third-Party Material Declaration — ${title}`,
        '',
        'This file declares all books, videos, papers, courses, and external links used by this course',
        'so reviewers can evaluate copyright, licensing, and attribution approval.',
        '',
        '## Declared Books',
        '',
        ...(books.length
          ? ['| Title | Authors | Source / Link | Chapters | Status |', '|---|---|---|---|---|',
            ...books.map((b) => `| ${escCell(b.title)} | ${escCell(b.authors)} | ${escCell(b.source)} | ${escCell(b.chapters)} | Pending review |`)]
          : ['_No books declared yet._']),
        '',
        '## Declared Seed URLs & Courses',
        '',
        ...(seed_urls.length
          ? ['| URL | Kind | Status |', '|---|---|---|',
            ...seed_urls.map((u) => `| ${escCell(u)} | seed_url | Pending review |`)]
          : ['_No seed URLs declared yet._']),
        '',
        '## Additional Sources (from `source_catalog.json`)',
        '',
        'Agents authoring or evolving lectures in this repository must append every cited book, paper,',
        'video channel, and documentation link to this file alongside `source_catalog.json`.',
        '',
      ];
      const copyrightMd = `${copyrightLines.join('\n')}`;

      try {
        mkdirSync(repoDir, { mode: 0o700 });
        this.#writeSafeFile(repoDir, '.gitignore', DRAFT_GITIGNORE);
        this.#writeSafeFile(repoDir, 'README.md', readme);
        this.#writeSafeFile(repoDir, 'COPYRIGHT.md', copyrightMd);
        this.#writeSafeFile(repoDir, 'course.json', `${JSON.stringify(course, null, 2)}\n`);
        this.#writeSafeFile(repoDir, 'concept_graph.json', `${JSON.stringify(conceptGraph, null, 2)}\n`);
        this.#writeSafeFile(repoDir, 'source_catalog.json', `${JSON.stringify(sourceCatalog, null, 2)}\n`);
        this.#writeSafeFile(repoDir, 'lectures/README.md', lecturesReadme);
        const schemaPaths = [];
        const templatesDir = join(HERE, 'schemas');
        if (existsSync(templatesDir)) {
          for (const entry of readdirSync(templatesDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
            if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.schema.json')) continue;
            const rel = `schemas/${entry.name}`;
            this.#writeSafeFile(repoDir, rel, readFileSync(join(templatesDir, entry.name), 'utf8'));
            schemaPaths.push(rel);
          }
        }
        const draftPath = this.#writeSafeFile(repoDir, 'authoring/draft.json', `${JSON.stringify(draft, null, 2)}\n`);

        loadCurriculum(repoDir, { mediaDir: join(repoDir, 'media') });

        try { runGit(['init', '-b', 'main'], { cwd: repoDir }); } catch (e) {
          if (e instanceof GitError && e.code === 'git_unavailable') throw e;
          runGit(['init'], { cwd: repoDir });
          runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: repoDir });
        }
        this.#configureIdentity(repoDir);
        if (originUrl) this.#setSingleRemote(repoDir, 'origin', originUrl);
        this.#commitPaths(repoDir, [
          '.gitignore', 'README.md', 'COPYRIGHT.md', 'course.json', 'concept_graph.json',
          'source_catalog.json', 'lectures/README.md', ...schemaPaths, 'authoring/draft.json',
        ], `Initialize course draft ${slug}`);

        this.#onRegistered(slug, { switchTo: true });

        const prompt = buildAuthorPrompt({
          draft: { ...draft, books: rawBooks }, repoPath: repoDir, draftPath, settingsPath: this.#settings.path, agent,
          personaFragment: this.#persona('course_author', books.length > 0),
        });
        return { ok: true, draft, prompt, title: `Create course: ${title}`, agent };
      } catch (e) {
        rmSync(repoDir, { recursive: true, force: true });
        throw this.#mapGitError(e, 'author_create');
      }
    });
  }

  /** `POST /api/author/comment` */
  comment(data) {
    strictKeys(data, ['series_id', 'concept_id', 'comment', 'additional_urls', 'books', 'agent']);
    this.#requireWriter();
    this.#requireGit();

    const seriesId = validateSeriesId(field(data, 'series_id'));
    const rawConcept = field(data, 'concept_id');
    let concept_id = null;
    if (rawConcept !== undefined && rawConcept !== null && rawConcept !== '') {
      if (typeof rawConcept !== 'string' || !CONCEPT_ID_RE.test(rawConcept.trim())) {
        throw new ApiError(400, 'invalid_concept_id');
      }
      concept_id = rawConcept.trim();
    }
    const comment = cleanText(field(data, 'comment'), {
      max: 4000, min: 1, multiline: true, code: 'invalid_comment', optional: false,
    });
    const additional_urls = cleanSeedUrls(field(data, 'additional_urls'), { maxItems: 20 });
    const rawBooks = cleanBooks(field(data, 'books'), { maxItems: 10 });
    const books = rawBooks.map(sanitizeCommittedBook);
    const currentSettings = this.#settings.read();
    const agent = cleanAgent(field(data, 'agent'), currentSettings.authoring.default_agent);

    return this.#withSeriesLock(seriesId, () => {
      const repoDir = this.#repoDirSafe(seriesId, { mustExist: true });
      const draft = this.#readDraft(repoDir, seriesId);
      if (!draft) throw new ApiError(404, 'unknown_draft');
      if (draft.graph_comments.length >= MAX_GRAPH_COMMENTS) throw new ApiError(409, 'too_many_comments');

      const nowIso = this.#iso();
      const entry = {
        id: `C-${randomBytes(6).toString('hex')}`,
        concept_id,
        comment,
        additional_urls,
        books,
        created_at: nowIso,
      };
      draft.graph_comments.push(entry);
      draft.stage = 'graph_review';
      draft.updated_at = nowIso;
      this.#syncDraftFromGit(repoDir, draft);

      try {
        const draftPath = this.#writeSafeFile(repoDir, 'authoring/draft.json', `${JSON.stringify(draft, null, 2)}\n`);
        this.#commitPaths(repoDir, ['authoring/draft.json'], `Record concept-graph review comment (${seriesId})`);
        const prompt = buildGraphReviewPrompt({
          draft, comment: { ...entry, books: rawBooks }, repoPath: repoDir, draftPath, agent,
          personaFragment: this.#persona('course_author', books.length > 0 || draft.books.length > 0),
          autoCommit: currentSettings.authoring.auto_commit,
        });
        return { ok: true, draft, prompt, title: `Review graph: ${draft.title}`, agent };
      } catch (e) {
        throw this.#mapGitError(e, 'author_comment');
      }
    });
  }

  /** `POST /api/author/approve` */
  approve(data) {
    strictKeys(data, ['series_id', 'parallel_workers', 'agent']);
    this.#requireWriter();
    this.#requireGit();

    const seriesId = validateSeriesId(field(data, 'series_id'));
    const currentSettings = this.#settings.read();
    const parallel_workers = cleanParallelWorkers(field(data, 'parallel_workers'), currentSettings.authoring.parallel_workers);
    const agent = cleanAgent(field(data, 'agent'), currentSettings.authoring.default_agent);

    return this.#withSeriesLock(seriesId, () => {
      const repoDir = this.#repoDirSafe(seriesId, { mustExist: true });
      const draft = this.#readDraft(repoDir, seriesId);
      if (!draft) throw new ApiError(404, 'unknown_draft');

      const commentBooks = (draft.graph_comments || []).flatMap((c) => (Array.isArray(c.books) ? c.books : []));
      if (commentBooks.length) {
        draft.books = mergeUniqueBooks(draft.books, commentBooks).map(sanitizeCommittedBook);
      }
      draft.parallel_workers = parallel_workers;
      draft.stage = 'approved';
      draft.updated_at = this.#iso();
      this.#syncDraftFromGit(repoDir, draft);

      try {
        const draftPath = this.#writeSafeFile(repoDir, 'authoring/draft.json', `${JSON.stringify(draft, null, 2)}\n`);
        this.#commitPaths(repoDir, ['authoring/draft.json'], `Approve concept graph (${seriesId})`);
        const lectures = readLecturesSummary(repoDir);
        const prompt = buildSwarmPrompt({
          draft, lectures, repoPath: repoDir, draftPath, settingsPath: this.#settings.path, agent,
          personaFragment: this.#persona('course_author', draft.books.length > 0),
          autoCommit: currentSettings.authoring.auto_commit,
        });
        return { ok: true, draft, prompt, title: `Build lectures: ${draft.title}`, agent };
      } catch (e) {
        throw this.#mapGitError(e, 'author_approve');
      }
    });
  }

  /** `POST /api/author/evolve` */
  evolve(data) {
    strictKeys(data, ['series_id', 'request', 'topics', 'books', 'target_lectures', 'fork_url', 'agent']);
    this.#requireWriter();
    this.#requireGit();

    const seriesId = validateSeriesId(field(data, 'series_id'));
    const request = cleanText(field(data, 'request'), {
      max: 4000, min: 1, multiline: true, code: 'invalid_request', optional: false,
    });
    const topics = cleanStringList(field(data, 'topics'), { maxItems: 60, maxLen: 120, code: 'invalid_topics' });
    const rawBooks = cleanBooks(field(data, 'books'));
    const books = rawBooks.map(sanitizeCommittedBook);
    const target_lectures = cleanTargetLectures(field(data, 'target_lectures'));
    const rawFork = field(data, 'fork_url');
    const forkUrl = rawFork === undefined || rawFork === null || rawFork === ''
      ? null : validateRemoteUrl(rawFork);
    const currentSettings = this.#settings.read();
    const agent = cleanAgent(field(data, 'agent'), currentSettings.authoring.default_agent);

    return this.#withSeriesLock(seriesId, () => {
      const baseRoot = this.#ensureAuthoredRoot({ create: true });
      let repoDir = this.#repoDirSafe(seriesId, { mustExist: false });
      const createdNew = !repoDir;
      const baseInfo = this.#resolveBaseCourse(seriesId);
      const baseUpstream = baseInfo ? tryValidateRemote(baseInfo.upstreamUrl) : null;

      if (createdNew) {
        if (!baseInfo || !baseInfo.courseDir || !existsSync(baseInfo.courseDir)) {
          throw new ApiError(404, 'unknown_series');
        }
        repoDir = join(baseRoot, seriesId);
        try {
          if (baseInfo.hasGit && this.#isGitRepo(baseInfo.courseDir)) {
            runGit(['clone', '--no-hardlinks', '--', baseInfo.courseDir, repoDir], { cwd: baseRoot });
            // Never keep a local filesystem path as `origin`.
            if (tryGit(repoDir, ['remote', 'get-url', 'origin']) !== null) {
              runGit(['remote', 'remove', 'origin'], { cwd: repoDir });
            }
            // Ensure a `main` branch exists even when cloning a detached submodule HEAD.
            const headBranch = tryGit(repoDir, ['symbolic-ref', '--short', 'HEAD']);
            if (!headBranch) {
              runGit(['checkout', '-B', 'main'], { cwd: repoDir });
            }
            this.#configureIdentity(repoDir);
          } else {
            mkdirSync(repoDir, { mode: 0o700 });
            copyTree(baseInfo.courseDir, repoDir);
            try { runGit(['init', '-b', 'main'], { cwd: repoDir }); } catch (e) {
              if (e instanceof GitError && e.code === 'git_unavailable') throw e;
              runGit(['init'], { cwd: repoDir });
              runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: repoDir });
            }
            this.#configureIdentity(repoDir);
            runGit(['add', '-A', '--', '.'], { cwd: repoDir });
            runGit(['commit', '-m', `Import base course ${seriesId}`], { cwd: repoDir });
          }
          if (baseUpstream) this.#setSingleRemote(repoDir, 'upstream', baseUpstream);
          if (forkUrl) this.#setSingleRemote(repoDir, 'origin', forkUrl);
        } catch (e) {
          rmSync(repoDir, { recursive: true, force: true });
          throw this.#mapGitError(e, 'author_evolve');
        }
      }

      try {
        if (!this.#isGitRepo(repoDir)) throw new GitError('repo_metadata_missing');
        this.#configureIdentity(repoDir);
        if (!createdNew) {
          if (forkUrl) this.#setSingleRemote(repoDir, 'origin', forkUrl);
          if (baseUpstream && tryGit(repoDir, ['remote', 'get-url', 'upstream']) === null) {
            this.#setSingleRemote(repoDir, 'upstream', baseUpstream);
          }
        }

        const slugPart = slugifyBranchPart(request, topics, seriesId);
        const stamp = utcStamp(this.#now());
        let branch = `course-edit/${slugPart}-${stamp}`;
        let suffix = 2;
        while (tryGit(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== null) {
          branch = `course-edit/${slugPart}-${stamp}-${suffix}`;
          suffix += 1;
        }
        runGit(['checkout', '-b', branch], { cwd: repoDir });

        const nowIso = this.#iso();
        let courseTitle = seriesId;
        try {
          const parsedCourse = JSON.parse(readFileSync(join(repoDir, 'course.json'), 'utf8'));
          if (isPlain(parsedCourse) && typeof parsedCourse.title === 'string' && parsedCourse.title.trim()) {
            courseTitle = parsedCourse.title.trim();
          }
        } catch { /* fallback to seriesId */ }

        const existingDraft = this.#readDraft(repoDir, seriesId);
        const mergedTopics = [...new Set([...(existingDraft ? existingDraft.topics : []), ...topics])];
        const mergedBooks = mergeUniqueBooks(existingDraft ? existingDraft.books : [], books);
        const draft = existingDraft ? {
          ...existingDraft,
          mode: 'evolve',
          stage: 'explore',
          learning_objective: existingDraft.learning_objective || request,
          topics: mergedTopics,
          books: mergedBooks,
          branch,
          updated_at: nowIso,
        } : {
          schema_version: 1,
          series_id: seriesId,
          title: courseTitle,
          mode: 'evolve',
          stage: 'explore',
          learning_objective: request,
          topics,
          seed_urls: [],
          books,
          parallel_workers: currentSettings.authoring.parallel_workers,
          branch,
          remotes: { origin: null, upstream: null },
          graph_comments: [],
          lecture_status: {},
          updated_at: nowIso,
        };
        this.#syncDraftFromGit(repoDir, draft);

        const evolutionRequest = {
          schema_version: 1,
          series_id: seriesId,
          branch,
          request,
          topics,
          books,
          target_lectures,
          created_at: nowIso,
        };

        const evolutionRequestPath = this.#writeSafeFile(
          repoDir, 'authoring/evolution_request.json', `${JSON.stringify(evolutionRequest, null, 2)}\n`);
        const draftPath = this.#writeSafeFile(
          repoDir, 'authoring/draft.json', `${JSON.stringify(draft, null, 2)}\n`);
        this.#commitPaths(
          repoDir, ['authoring/evolution_request.json', 'authoring/draft.json'],
          `Start course evolution (${seriesId})`);

        this.#onRegistered(seriesId, { switchTo: false, reloadIfActive: true });

        const prompt = buildEvolvePrompt({
          draft, evolutionRequest: { ...evolutionRequest, books: rawBooks }, repoPath: repoDir, draftPath, evolutionRequestPath, agent,
          personaFragment: this.#persona('course_evolve', books.length > 0 || draft.books.length > 0),
          autoCommit: currentSettings.authoring.auto_commit,
        });
        return { ok: true, draft, branch, prompt, title: `Evolve course: ${draft.title}`, agent };
      } catch (e) {
        if (createdNew) rmSync(repoDir, { recursive: true, force: true });
        throw this.#mapGitError(e, 'author_evolve');
      }
    });
  }

  /** `POST /api/author/remotes` */
  setRemotes(data) {
    strictKeys(data, ['series_id', 'origin_url', 'upstream_url']);
    this.#requireWriter();
    this.#requireGit();

    const seriesId = validateSeriesId(field(data, 'series_id'));
    const hasOrigin = own(data, 'origin_url');
    const hasUpstream = own(data, 'upstream_url');
    const originInput = hasOrigin ? data.origin_url : undefined;
    const upstreamInput = hasUpstream ? data.upstream_url : undefined;
    if (hasOrigin && originInput !== undefined && originInput !== null && originInput !== '') {
      validateRemoteUrl(originInput);
    }
    if (hasUpstream && upstreamInput !== undefined && upstreamInput !== null && upstreamInput !== '') {
      validateRemoteUrl(upstreamInput);
    }

    return this.#withSeriesLock(seriesId, () => {
      const repoDir = this.#repoDirSafe(seriesId, { mustExist: true });
      const draft = this.#readDraft(repoDir, seriesId);
      if (!draft) throw new ApiError(404, 'unknown_draft');
      if (!this.#isGitRepo(repoDir)) throw new ApiError(500, 'git_failed');

      try {
        if (hasOrigin && originInput !== undefined) {
          draft.remotes.origin = this.#setSingleRemote(repoDir, 'origin', originInput);
        }
        if (hasUpstream && upstreamInput !== undefined) {
          draft.remotes.upstream = this.#setSingleRemote(repoDir, 'upstream', upstreamInput);
        }
        draft.updated_at = this.#iso();
        this.#syncDraftFromGit(repoDir, draft);
        this.#writeSafeFile(repoDir, 'authoring/draft.json', `${JSON.stringify(draft, null, 2)}\n`);
        this.#commitPaths(repoDir, ['authoring/draft.json'], `Update course remotes (${seriesId})`);
        return { ok: true, draft, remotes: { ...draft.remotes } };
      } catch (e) {
        throw this.#mapGitError(e, 'author_remotes');
      }
    });
  }

  /** `POST /api/author/push` */
  async push(data) {
    strictKeys(data, ['series_id', 'remote', 'branch']);
    this.#requireWriter();
    this.#requireGit();

    const seriesId = validateSeriesId(field(data, 'series_id'));
    const remote = cleanRemoteName(field(data, 'remote'), 'origin');
    const requestedBranch = field(data, 'branch');

    return this.#withSeriesLock(seriesId, async () => {
      const repoDir = this.#repoDirSafe(seriesId, { mustExist: true });
      const draft = this.#readDraft(repoDir, seriesId);
      if (!draft) throw new ApiError(404, 'unknown_draft');
      if (!this.#isGitRepo(repoDir)) throw new ApiError(500, 'git_failed');

      const currentBranch = tryGit(repoDir, ['symbolic-ref', '--short', 'HEAD']);
      const branch = cleanBranch(requestedBranch, currentBranch || draft.branch || 'main');
      if (tryGit(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) === null) {
        throw new ApiError(404, 'unknown_branch');
      }

      const fetchUrl = tryGit(repoDir, ['remote', 'get-url', remote]);
      if (fetchUrl === null || !fetchUrl) throw new ApiError(409, 'no_remote');
      const pushUrl = tryGit(repoDir, ['remote', 'get-url', '--push', remote]);

      if (!this.#allowLocalRemotes) {
        const validFetch = validateRemoteUrl(fetchUrl);
        const validPush = validateRemoteUrl(pushUrl);
        if (validFetch !== validPush) throw new ApiError(409, 'remote_push_url_mismatch');
      } else {
        const validHttps = tryValidateRemote(fetchUrl);
        const localOk = !validHttps && isAbsolute(fetchUrl) && existsSync(fetchUrl) && fetchUrl === pushUrl;
        if (validHttps) {
          if (tryValidateRemote(pushUrl) !== validHttps) throw new ApiError(409, 'remote_push_url_mismatch');
        } else if (!localOk) {
          throw new ApiError(400, 'invalid_git_url');
        }
      }

      const manual = [
        `git -C ${shellQuote(repoDir)} push --set-upstream -- ${shellQuote(remote)} ${shellQuote(`refs/heads/${branch}:refs/heads/${branch}`)}`,
      ];
      try {
        await runGitAsync(
          ['push', '--set-upstream', '--', remote, `refs/heads/${branch}:refs/heads/${branch}`],
          { cwd: repoDir });
      } catch (e) {
        throw this.#mapGitError(e, 'author_push', manual);
      }

      const upstreamRaw = tryGit(repoDir, ['remote', 'get-url', 'upstream']);
      const upstreamUrl = tryValidateRemote(upstreamRaw) || draft.remotes.upstream || null;
      const originUrl = tryValidateRemote(fetchUrl) ||
        (this.#allowLocalRemotes && remote === 'origin' ? draft.remotes.origin : null);
      const pr_hint = derivePrHint({ originUrl, upstreamUrl, branch, baseBranch: 'main' });
      return { ok: true, remote, branch, pr_hint };
    });
  }
}
