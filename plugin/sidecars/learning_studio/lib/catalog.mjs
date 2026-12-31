/**
 * @fileoverview The parent course catalog and the concept-graph explorer.
 *
 * A *parent catalog* is one small `catalog.json` that lists the available
 * course series with an excerpt and a preview of each concept graph. It lives
 * in its own repository; every course it lists lives in a separate Git
 * repository that a learner mounts as a submodule. Three sources, in order:
 *
 *   bundled                  the snapshot shipped inside the plugin
 *                            (`catalog/catalog.json`): always available
 *   remote                   an HTTPS `catalog.json` the learner configured
 *   remote_blocked_fallback  that URL could not be used (offline, blocked by
 *                            the host sandbox, invalid): the bundled snapshot
 *                            is served instead, with the reason
 *
 * Rules kept here: HTTPS only, no credentials, no redirects to anything else,
 * a hard deadline and size cap, strict validation before anything is used,
 * and nothing from a catalog is ever executed. The remote file is fetched only
 * after the learner has configured a URL, on save or the first open of a
 * session, then cached (success or failure) until explicitly refreshed or the
 * URL changes. Catalog text reaches the browser as data, never as markup.
 *
 * The concept graph of a locally available series is read from its own
 * `concept_graph.json` and enriched with the learner's live mastery; for a
 * series that is not installed, the catalog's preview graph is returned.
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCurriculum } from './curriculum_loader.mjs';
import { ApiError } from './inbox_reducer.mjs';
import { SERIES_ID_RE } from './storage.mjs';

export const CATALOG_LIMITS = Object.freeze({
  bytes: 2 * 1024 * 1024, courses: 100, nodes: 500, edges: 5000, prerequisites: 32, phases: 100, list: 32,
  text: 2000, id: 128, url: 600,
});
export const FETCH_TIMEOUT_MS = 5000;
export const BUNDLED_SENTINEL = 'bundled';
const MAX_REDIRECTS = 3;
const DEFAULT_BUNDLED_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'catalog', 'catalog.json');
const RESERVED_SERIES = new Set(['con', 'prn', 'aux', 'nul', 'com1', 'lpt1', 'git', 'inbox', 'state', 'overlays', 'courses']);

const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const field = (d, k) => (own(d, k) ? d[k] : undefined);

/** A catalog that failed validation. `code` and `path` are safe to show. */
export class CatalogError extends Error {
  constructor(code, path = '$') {
    super(`catalog:${code} at ${path}`);
    this.code = code;
    this.path = path;
  }
}

// ---------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------

function publicHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h.includes('.') || h.startsWith('[') || h.endsWith('.')) return false;
  if (/^[0-9.]+$/.test(h)) return false; // IPv4 literal
  return !/(^|\.)(localhost|local|internal|lan|home|test|invalid)$/.test(h);
}

/**
 * Canonical HTTPS URL of a remote `catalog.json`, or a 400. No credentials,
 * query, fragment, port, dot segments, IP literals or local hosts: the URL is
 * stored and shown, so it must not be able to carry a secret.
 */
export function validateCatalogUrl(raw) {
  const bad = (detail) => new ApiError(400, 'invalid_catalog_url', { detail });
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== 'string' || raw.length > CATALOG_LIMITS.url || /[\u0000-\u0020\u007f\\'"`<>|^{}]/.test(raw)) throw bad('not_a_plain_url');
  // Checked on the raw text: URL parsing would silently resolve dot segments.
  if (/\/\.{1,2}(\/|$)/.test(raw)) throw bad('dot_segment');
  let u;
  try { u = new URL(raw); } catch { throw bad('not_a_plain_url'); }
  if (u.protocol !== 'https:') throw bad('https_only');
  if (u.username || u.password) throw bad('credentials_not_allowed');
  if (u.search || u.hash || raw.includes('?') || raw.includes('#')) throw bad('query_not_allowed');
  if (u.port) throw bad('port_not_allowed');
  if (!publicHost(u.hostname)) throw bad('host_not_allowed');
  if (u.pathname.includes('//') || !/^\/[A-Za-z0-9._~/@+-]+$/.test(u.pathname)) throw bad('path_not_allowed');
  if (!u.pathname.toLowerCase().endsWith('.json')) throw bad('must_point_to_json');
  return `https://${u.hostname.toLowerCase()}${u.pathname}`;
}

/** A redirect target: HTTPS on a public host, nothing else. */
function redirectTarget(location, from) {
  let u;
  try { u = new URL(String(location), from); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !publicHost(u.hostname)) return null;
  return u.href;
}

/** A course repository URL as listed by a catalog (same policy as mounting). */
function courseGitUrl(v) {
  // eslint-disable-next-line no-control-regex
  if (typeof v !== 'string' || v.length > 400 || /[\u0000-\u0020\u007f\\'"`$;|&<>%]/.test(v) || /\/\.{1,2}(\/|$)/.test(v)) return null;
  let u;
  try { u = new URL(v); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !u.hostname.includes('.')) return null;
  if (u.pathname.length < 2 || u.pathname.includes('//') || !/^\/[A-Za-z0-9._~/-]+$/.test(u.pathname) ||
      u.pathname.split('/').some((p) => p.startsWith('-'))) return null;
  return `https://${u.host}${u.pathname}`;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validates a parsed catalog and returns a normalised copy holding only the
 * known fields (extra fields are ignored so the format can grow). Counts are
 * derived from the validated graph; a summary or edge list that disagrees with
 * its nodes is rejected, never repaired.
 * @param {*} raw parsed JSON.
 * @param {{bundledSeriesId?: ?string}=} options the one series that may use
 *     the `"bundled"` sentinel as its `git_url`.
 */
export function validateCatalog(raw, { bundledSeriesId = null } = {}) {
  const fail = (code, path) => { throw new CatalogError(code, path); };
  const text = (v, path, { max = CATALOG_LIMITS.text, optional = false } = {}) => {
    if ((v === undefined || v === null) && optional) return '';
    // eslint-disable-next-line no-control-regex
    if (typeof v !== 'string' || v.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) fail('invalid_text', path);
    const t = v.trim();
    if (!t && !optional) fail('empty_text', path);
    return t;
  };
  const ident = (v, path) => {
    // eslint-disable-next-line no-control-regex
    if (typeof v !== 'string' || !v || v.length > CATALOG_LIMITS.id || v !== v.trim() || /[\u0000-\u001f\u007f]/.test(v)) fail('invalid_id', path);
    return v;
  };
  const count = (v, path, max = 1_000_000) => {
    if (!Number.isInteger(v) || v < 0 || v > max) fail('invalid_count', path);
    return v;
  };
  const strings = (v, path) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length > CATALOG_LIMITS.list) fail('invalid_list', path);
    return v.map((s, i) => text(s, `${path}[${i}]`, { max: 1000 }));
  };

  if (!isObj(raw)) fail('not_an_object', '$');
  if (raw.schema_version !== 1) fail('unsupported_schema_version', '$.schema_version');
  if (typeof raw.catalog_id !== 'string' || !SERIES_ID_RE.test(raw.catalog_id)) fail('invalid_id', '$.catalog_id');
  const updated = text(raw.updated_at, '$.updated_at', { max: 40 });
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$/.test(updated) || Number.isNaN(Date.parse(updated))) fail('invalid_timestamp', '$.updated_at');
  if (!Array.isArray(raw.courses) || raw.courses.length < 1 || raw.courses.length > CATALOG_LIMITS.courses) fail('invalid_courses', '$.courses');

  const seen = new Set();
  const courses = raw.courses.map((c, ci) => {
    const at = `$.courses[${ci}]`;
    if (!isObj(c)) fail('not_an_object', at);
    const series_id = c.series_id;
    if (typeof series_id !== 'string' || !SERIES_ID_RE.test(series_id) || RESERVED_SERIES.has(series_id)) fail('invalid_series_id', `${at}.series_id`);
    if (seen.has(series_id)) fail('duplicate_series_id', `${at}.series_id`);
    seen.add(series_id);
    if (c.status !== 'available' && c.status !== 'preview') fail('invalid_status', `${at}.status`);

    let git_url = null;
    if (c.git_url === BUNDLED_SENTINEL) {
      // Only the series that really ships inside this plugin may claim it.
      if (!bundledSeriesId || series_id !== bundledSeriesId) fail('bundled_not_shipped', `${at}.git_url`);
      git_url = BUNDLED_SENTINEL;
    } else if (c.git_url !== null && c.git_url !== undefined) {
      git_url = courseGitUrl(c.git_url);
      if (!git_url) fail('invalid_git_url', `${at}.git_url`);
    }

    const lecture_count = count(c.lecture_count, `${at}.lecture_count`, 999);
    const authored_lectures = count(c.authored_lectures, `${at}.authored_lectures`, 999);
    const roadmap_lectures = count(c.roadmap_lectures, `${at}.roadmap_lectures`, 999);
    if (authored_lectures + roadmap_lectures !== lecture_count) fail('lecture_counts_disagree', `${at}.lecture_count`);
    if (typeof c.estimated_hours !== 'number' || !Number.isFinite(c.estimated_hours) || c.estimated_hours < 0 || c.estimated_hours > 100_000) {
      fail('invalid_hours', `${at}.estimated_hours`);
    }

    if (c.phases_preview !== undefined && (!Array.isArray(c.phases_preview) || c.phases_preview.length > CATALOG_LIMITS.phases)) fail('invalid_list', `${at}.phases_preview`);
    const phases_preview = (c.phases_preview || []).map((p, pi) => {
      const pa = `${at}.phases_preview[${pi}]`;
      if (!isObj(p)) fail('not_an_object', pa);
      return { phase_id: ident(p.phase_id, `${pa}.phase_id`), title: text(p.title, `${pa}.title`, { max: 1000 }), lecture_count: count(p.lecture_count, `${pa}.lecture_count`, 999) };
    });

    // --- concept graph preview -------------------------------------------
    const ga = `${at}.concept_graph_preview`;
    const g = c.concept_graph_preview;
    if (!isObj(g) || !Array.isArray(g.nodes) || g.nodes.length > CATALOG_LIMITS.nodes) fail('invalid_graph', ga);
    const ids = new Set();
    const nodes = g.nodes.map((n, ni) => {
      const na = `${ga}.nodes[${ni}]`;
      if (!isObj(n)) fail('not_an_object', na);
      const concept_id = ident(n.concept_id, `${na}.concept_id`);
      if (ids.has(concept_id)) fail('duplicate_concept_id', `${na}.concept_id`);
      ids.add(concept_id);
      if (!Number.isInteger(n.tier) || n.tier < 1 || n.tier > 5) fail('invalid_tier', `${na}.tier`);
      if (!Array.isArray(n.prerequisites) || n.prerequisites.length > CATALOG_LIMITS.prerequisites) fail('invalid_list', `${na}.prerequisites`);
      const prerequisites = n.prerequisites.map((p, pi) => ident(p, `${na}.prerequisites[${pi}]`));
      if (new Set(prerequisites).size !== prerequisites.length) fail('duplicate_prerequisite', `${na}.prerequisites`);
      return {
        concept_id, title: text(n.title, `${na}.title`, { max: 1000 }), tier: n.tier, prerequisites,
        summary: text(n.summary, `${na}.summary`, { optional: true }),
      };
    });
    const implied = new Set();
    nodes.forEach((n, ni) => {
      for (const p of n.prerequisites) {
        if (!ids.has(p) || p === n.concept_id) fail('unknown_prerequisite', `${ga}.nodes[${ni}].prerequisites`);
        implied.add(`${p}\u0000${n.concept_id}`);
      }
    });
    if (implied.size > CATALOG_LIMITS.edges) fail('too_many_edges', `${ga}.edges`);
    if (g.edges !== undefined) {
      if (!Array.isArray(g.edges) || g.edges.length > CATALOG_LIMITS.edges) fail('invalid_list', `${ga}.edges`);
      const listed = new Set();
      g.edges.forEach((e, ei) => {
        if (!isObj(e)) fail('not_an_object', `${ga}.edges[${ei}]`);
        const key = `${ident(e.from, `${ga}.edges[${ei}].from`)}\u0000${ident(e.to, `${ga}.edges[${ei}].to`)}`;
        if (listed.has(key)) fail('duplicate_edge', `${ga}.edges[${ei}]`);
        listed.add(key);
        // `from` is the prerequisite, `to` the concept that needs it.
        if (!implied.has(key)) fail('edges_disagree_with_prerequisites', `${ga}.edges[${ei}]`);
      });
      if (listed.size !== implied.size) fail('edges_disagree_with_prerequisites', `${ga}.edges`);
    }
    // Acyclic: every node must be removable in prerequisite order.
    const indegree = new Map(nodes.map((n) => [n.concept_id, n.prerequisites.length]));
    const dependents = new Map(nodes.map((n) => [n.concept_id, []]));
    for (const n of nodes) for (const p of n.prerequisites) dependents.get(p).push(n.concept_id);
    const ready = nodes.filter((n) => !n.prerequisites.length).map((n) => n.concept_id);
    let removed = 0;
    while (ready.length) {
      const id = ready.pop();
      removed += 1;
      for (const d of dependents.get(id)) {
        indegree.set(d, indegree.get(d) - 1);
        if (indegree.get(d) === 0) ready.push(d);
      }
    }
    if (removed !== nodes.length) fail('graph_has_cycle', `${ga}.nodes`);

    const tier_counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const n of nodes) tier_counts[n.tier] += 1;
    const summary = { concept_count: nodes.length, edge_count: implied.size, tier_counts };
    const s = c.concept_graph_summary;
    if (s !== undefined) {
      const sa = `${at}.concept_graph_summary`;
      if (!isObj(s) || !isObj(s.tier_counts)) fail('invalid_summary', sa);
      if (s.concept_count !== summary.concept_count) fail('summary_disagrees_with_graph', `${sa}.concept_count`);
      if (s.edge_count !== summary.edge_count) fail('summary_disagrees_with_graph', `${sa}.edge_count`);
      for (const t of Object.keys(tier_counts)) {
        if ((own(s.tier_counts, t) ? s.tier_counts[t] : 0) !== tier_counts[t]) fail('summary_disagrees_with_graph', `${sa}.tier_counts.${t}`);
      }
      for (const t of Object.keys(s.tier_counts)) if (!own(tier_counts, t)) fail('invalid_summary', `${sa}.tier_counts.${t}`);
    }

    return {
      series_id,
      course_id: ident(c.course_id, `${at}.course_id`),
      title: text(c.title, `${at}.title`, { max: 1000 }),
      subtitle: text(c.subtitle, `${at}.subtitle`, { max: 1000, optional: true }),
      excerpt: text(c.excerpt, `${at}.excerpt`),
      level: text(c.level, `${at}.level`, { max: 1000, optional: true }),
      stack: strings(c.stack, `${at}.stack`),
      status: c.status,
      git_url,
      lecture_count, authored_lectures, roadmap_lectures,
      estimated_hours: c.estimated_hours,
      tags: strings(c.tags, `${at}.tags`),
      highlights: strings(c.highlights, `${at}.highlights`),
      phases_preview,
      concept_graph_summary: summary,
      concept_graph_preview: {
        nodes: nodes.map((n) => ({ ...n, dependents: dependents.get(n.concept_id) })),
        edges: [...implied].map((k) => { const [from, to] = k.split('\u0000'); return { from, to }; }),
      },
    };
  });

  return {
    schema_version: 1,
    catalog_id: raw.catalog_id,
    title: text(raw.title, '$.title', { max: 1000 }),
    description: text(raw.description, '$.description', { optional: true }),
    updated_at: updated,
    courses,
  };
}

/** Parses and validates catalog bytes; throws `CatalogError`. */
export function parseCatalog(bytes, options) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
  if (buf.length > CATALOG_LIMITS.bytes) throw new CatalogError('too_large');
  let json;
  try { json = JSON.parse(buf.toString('utf8')); } catch { throw new CatalogError('invalid_json'); }
  return validateCatalog(json, options);
}

// ---------------------------------------------------------------------------
// Remote fetch
// ---------------------------------------------------------------------------

class FetchFailure extends Error {
  constructor(reason, extra = {}) {
    super(reason);
    this.reason = reason;
    this.extra = extra;
  }
}

async function readCapped(res, cap) {
  const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
  if (Number.isFinite(declared) && declared > cap) throw new FetchFailure('too_large');
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > cap) {
        try { await reader.cancel(); } catch { /* already closed */ }
        throw new FetchFailure('too_large');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  const buf = Buffer.from(await res.text(), 'utf8');
  if (buf.length > cap) throw new FetchFailure('too_large');
  return buf;
}

/**
 * GETs one HTTPS document: manual redirects (HTTPS, public hosts only), one
 * deadline for the whole exchange, a size cap, no credentials or referrer.
 * @return {Promise<Buffer>}
 */
export async function fetchCatalogBytes(url, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') throw new FetchFailure('network');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    let target = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const res = await fetchImpl(target, {
        method: 'GET', redirect: 'manual', signal: ctl.signal, credentials: 'omit', cache: 'no-store',
        referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' },
      });
      if (res.status >= 300 && res.status < 400) {
        const next = redirectTarget(res.headers && res.headers.get ? res.headers.get('location') : null, target);
        if (!next) throw new FetchFailure('redirect_blocked');
        target = next;
        continue;
      }
      if (res.status !== 200) {
        let hint = '';
        if (res.status === 403) { try { hint = (await res.text()).slice(0, 400); } catch { hint = ''; } }
        throw new FetchFailure(/sandbox/i.test(hint) ? 'sandbox' : 'http_status', { http_status: res.status });
      }
      return await readCapped(res, CATALOG_LIMITS.bytes);
    }
    throw new FetchFailure('redirect_blocked');
  } catch (e) {
    if (e instanceof FetchFailure) throw e;
    if (ctl.signal.aborted) throw new FetchFailure('timeout');
    const cause = e && typeof e === 'object' && e.cause && typeof e.cause === 'object' ? e.cause : null;
    const code = String((cause && cause.code) || (e && e.code) || '');
    const msg = `${e && e.message ? e.message : ''} ${cause && cause.message ? cause.message : ''}`;
    if (/sandbox|allowed_http_hosts/i.test(msg) || code === 'EPERM' || code === 'EACCES') {
      throw new FetchFailure('sandbox');
    }
    if (/^(ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL|ENODATA)$/.test(code)) {
      throw new FetchFailure('network', { detail: 'dns_failed' });
    }
    if (/^(CERT_|ERR_TLS_|UNABLE_TO_VERIFY|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED|HOSTNAME_MISMATCH)/.test(code)) {
      throw new FetchFailure('network', { detail: 'tls_failed' });
    }
    if (code === 'ECONNREFUSED') throw new FetchFailure('network', { detail: 'connection_refused' });
    if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') throw new FetchFailure('network', { detail: 'offline' });
    if (code === 'ETIMEDOUT') throw new FetchFailure('timeout');
    throw new FetchFailure('network');
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Learner enrichment
// ---------------------------------------------------------------------------

const OPEN = new Set(['open', 'remediating']);
const gapList = (state) => (Array.isArray(state && state.gaps) ? state.gaps : isObj(state && state.gaps) ? Object.values(state.gaps) : []);

/** Progress, gaps and mastery counts of one learner state against its course. */
export function learnerSummary(cur, state) {
  const progress = isObj(state && state.lecture_progress) ? state.lecture_progress : {};
  let completed = 0;
  let started = 0;
  let authored = 0;
  let segDone = 0;
  let segTotal = 0;
  let fraction = 0;
  for (const id of cur.lectureIds) {
    const l = cur.lecture(id);
    const p = isObj(progress[id]) ? progress[id] : {};
    const total = l.segments.length;
    const done = Math.min(total, Array.isArray(p.segments_done) ? p.segments_done.filter((s) => cur.segment(id, s)).length : 0);
    if (l.status === 'full') { authored += 1; segTotal += total; segDone += done; }
    if (p.status === 'completed') { completed += 1; fraction += 1; } else if (total) fraction += done / total;
    if (p.status && p.status !== 'not_started') started += 1;
  }
  const gaps = gapList(state).filter((g) => isObj(g) && g.status !== 'dismissed');
  const mastery = isObj(state && state.concept_mastery) ? Object.values(state.concept_mastery).filter(isObj) : [];
  const by = (...names) => mastery.filter((e) => names.includes(e.status)).length;
  let pct = cur.lectureIds.length ? Math.round((100 * fraction) / cur.lectureIds.length) : 0;
  if (fraction > 0 && pct === 0) pct = 1;
  return {
    started: Boolean(state && Number.isInteger(state.version) && state.version > 0),
    progress_pct: pct,
    completed_lectures: completed,
    started_lectures: started,
    total_lectures: cur.lectureIds.length,
    authored_lectures: authored,
    segments_done: segDone,
    segments_total: segTotal,
    open_gaps: gaps.filter((g) => OPEN.has(g.status)).length,
    resolved_gaps: gaps.filter((g) => g.status === 'resolved').length,
    concepts_with_evidence: mastery.filter((e) => e.evidence_count > 0).length,
    developing_concepts: by('developing'),
    mastered_concepts: by('proficient', 'mastered'),
    last_activity_at: state && typeof state.updated_at === 'string' ? state.updated_at : null,
  };
}

const NOT_INSTALLED = Object.freeze({
  installed: false, mounted: false, active: false, source: null, installed_sha: null, update_available: false,
  started: false, progress_pct: 0, completed_lectures: 0, started_lectures: 0, total_lectures: 0, authored_lectures: 0,
  segments_done: 0, segments_total: 0, open_gaps: 0, resolved_gaps: 0, concepts_with_evidence: 0,
  developing_concepts: 0, mastered_concepts: 0, last_activity_at: null,
});

function tierCounts(nodes) {
  const out = {};
  for (const n of nodes) out[n.tier] = (out[n.tier] || 0) + 1;
  return out;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

const MESSAGES = Object.freeze({
  bundled: 'Showing the catalog snapshot bundled with the plugin.',
  remote: 'Showing the remote parent catalog.',
  sandbox_network_blocked: 'The host sandbox blocked outbound HTTP from this plugin, so the remote catalog could not be fetched. ' +
    'Showing the bundled snapshot instead. To allow it, add the catalog host to sandbox.allowed_http_hosts in the plugin\'s sidecar.json and restart the sidecar. Press Refresh to retry.',
  network_unavailable: 'The remote catalog could not be reached (offline, DNS/TLS error, or the host is unreachable). Showing the bundled snapshot instead. Press Refresh to retry.',
  network_unavailable_host: 'The remote catalog could not be reached (offline, DNS/TLS error, or blocked by the host sandbox). ' +
    'If the host sandbox blocks outbound HTTP, add the catalog host to sandbox.allowed_http_hosts in the plugin\'s sidecar.json and restart the sidecar. Showing the bundled snapshot instead. Press Refresh to retry.',
  timeout: 'The remote catalog did not answer within 5 seconds. Showing the bundled snapshot instead. Press Refresh to retry.',
  http_status: 'The remote host did not return the catalog. Showing the bundled snapshot instead. Press Refresh to retry.',
  redirect_blocked: 'The remote catalog redirected somewhere that is not a plain HTTPS address. Showing the bundled snapshot instead.',
  too_large: 'The remote catalog is larger than 2 MiB. Showing the bundled snapshot instead.',
  invalid_catalog: 'The remote file is not a valid catalog. Showing the bundled snapshot instead.',
  bundled_catalog_missing: 'The bundled catalog snapshot is missing or invalid; only locally installed courses are listed.',
});

export class CatalogService {
  #ws;
  #file;
  #fetch;
  #timeoutMs;
  #now;
  #log;
  #bundled = undefined;
  #remote = null; // { url, catalog, failure, fetched_at }
  #inflight = null;
  #curricula = new Map();

  /**
   * @param {{workspace: Object, bundledFile?: string, fetchImpl?: Function, timeoutMs?: number,
   *          now?: function(): number, log?: function(string): void}} options `workspace` supplies
   *     `inventory()`, `studio()`, `dataRoot`, `mode` and `bundledSeriesId` (see workspace.mjs).
   */
  constructor({ workspace, bundledFile, fetchImpl, timeoutMs = FETCH_TIMEOUT_MS, now = Date.now, log = () => {} }) {
    this.#ws = workspace;
    this.#file = bundledFile || DEFAULT_BUNDLED_FILE;
    this.#fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.#timeoutMs = timeoutMs;
    this.#now = now;
    this.#log = log;
  }

  // -- sources ----------------------------------------------------------------

  #validation() { return { bundledSeriesId: this.#ws.bundledSeriesId || null }; }

  #bundledCatalog() {
    if (this.#bundled === undefined) {
      try {
        if (statSync(this.#file).size > CATALOG_LIMITS.bytes) throw new CatalogError('too_large');
        this.#bundled = { catalog: parseCatalog(readFileSync(this.#file), this.#validation()), error: null };
      } catch (e) {
        this.#bundled = { catalog: null, error: e instanceof CatalogError ? e.code : 'missing' };
        this.#log(`[learning-studio] bundled catalog unavailable: ${this.#bundled.error}`);
      }
    }
    return this.#bundled;
  }

  #configFile() {
    const root = this.#ws.dataRoot;
    return root ? join(root, 'local', 'catalog_config.json') : null;
  }

  /** The configured remote catalog URL, or null. Machine-local, never committed. */
  configuredUrl() {
    const file = this.#configFile();
    if (!file) return null;
    try {
      const url = JSON.parse(readFileSync(file, 'utf8')).catalog_url;
      return typeof url === 'string' ? validateCatalogUrl(url) : null;
    } catch {
      return null;
    }
  }

  #saveUrl(url) {
    const file = this.#configFile();
    if (!file) throw new ApiError(503, 'storage_unavailable', { detail: 'data_root_missing' });
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ schema_version: 1, catalog_url: url, updated_at: new Date(this.#now()).toISOString() }, null, 1)}\n`, { mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      throw new ApiError(503, 'storage_unavailable', { detail: 'catalog_config_not_writable' });
    }
  }

  async #fetchRemote(url) {
    // One request at a time; concurrent callers share it.
    if (this.#inflight && this.#inflight.url === url) return this.#inflight.promise;
    const promise = (async () => {
      const at = new Date(this.#now()).toISOString();
      try {
        const bytes = await fetchCatalogBytes(url, { fetchImpl: this.#fetch, timeoutMs: this.#timeoutMs });
        const catalog = parseCatalog(bytes, this.#validation());
        this.#remote = { url, catalog, failure: null, fetched_at: at };
      } catch (e) {
        let failure;
        if (e instanceof CatalogError) failure = { reason: e.code === 'too_large' ? 'too_large' : 'invalid_catalog', detail: `${e.code} at ${e.path}` };
        else if (e instanceof FetchFailure) {
          // Only report sandbox_network_blocked when there is an explicit sandbox
          // denial; DNS/TLS/offline/connection errors stay network_unavailable.
          const blocked = e.reason === 'sandbox';
          failure = { reason: blocked ? 'sandbox_network_blocked' : e.reason === 'network' ? 'network_unavailable' : e.reason, ...e.extra };
        } else failure = { reason: 'network_unavailable' };
        this.#remote = { url, catalog: null, failure, fetched_at: at };
        this.#log(`[learning-studio] remote catalog unavailable: ${failure.reason}`);
      }
      return this.#remote;
    })();
    this.#inflight = { url, promise };
    try { return await promise; } finally { if (this.#inflight && this.#inflight.promise === promise) this.#inflight = null; }
  }

  async #resolve(refresh) {
    const bundled = this.#bundledCatalog();
    const url = this.configuredUrl();
    const meta = bundled.catalog ? { catalog_id: bundled.catalog.catalog_id, updated_at: bundled.catalog.updated_at } : null;
    const base = { catalog_url: url, bundled: meta, can_configure: Boolean(this.#configFile()) };
    if (!url) {
      this.#remote = null;
      const missing = !bundled.catalog;
      return {
        catalog: bundled.catalog,
        source: { mode: 'bundled', ...base, reason: missing ? 'bundled_catalog_missing' : null, detail: missing ? bundled.error : null,
          message: MESSAGES[missing ? 'bundled_catalog_missing' : 'bundled'], fetched_at: null },
      };
    }
    let r = this.#remote && this.#remote.url === url ? this.#remote : null;
    if (!r || refresh) r = await this.#fetchRemote(url);
    if (r.catalog) return { catalog: r.catalog, source: { mode: 'remote', ...base, reason: null, detail: null, message: MESSAGES.remote, fetched_at: r.fetched_at } };
    const f = r.failure;
    const msg = f.reason === 'network_unavailable' && this.#ws.mode === 'host'
      ? MESSAGES.network_unavailable_host
      : (MESSAGES[f.reason] || MESSAGES.network_unavailable);
    return {
      catalog: bundled.catalog,
      source: {
        mode: 'remote_blocked_fallback', ...base, reason: f.reason, detail: f.detail || null,
        ...(f.http_status ? { http_status: f.http_status } : {}),
        message: msg, fetched_at: r.fetched_at,
      },
    };
  }

  // -- local series -------------------------------------------------------------

  #inventory() {
    try { return this.#ws.inventory(); } catch { return []; }
  }

  /** Curriculum and learner state of a locally available series, or null. */
  #local(entry) {
    try {
      if (entry.active) {
        const studio = this.#ws.studio();
        const cur = studio.curriculum;
        if (!cur) return null;
        let state = null;
        try { state = studio.course().learner_state; } catch { state = null; }
        return { cur, state };
      }
      const key = `${entry.sha || ''}|${entry.course_dir}`;
      let hit = this.#curricula.get(entry.series_id);
      if (!hit || hit.key !== key) {
        hit = { key, cur: loadCurriculum(entry.course_dir, { mediaDir: join(entry.course_dir, 'media') }) };
        this.#curricula.set(entry.series_id, hit);
      }
      let state = null;
      const root = this.#ws.dataRoot;
      if (root) {
        try { state = JSON.parse(readFileSync(join(root, 'learner_repo', 'state', entry.series_id, 'learner_state.json'), 'utf8')); } catch { state = null; }
      }
      return { cur: hit.cur, state: isObj(state) ? state : null };
    } catch {
      return null;
    }
  }

  #learner(entry, local) {
    return {
      ...NOT_INSTALLED,
      installed: true, mounted: Boolean(entry.mounted), active: Boolean(entry.active), source: entry.source || null,
      installed_sha: entry.sha || null, update_available: Boolean(entry.update_available),
      ...(local ? learnerSummary(local.cur, local.state) : {}),
    };
  }

  /** A catalog-shaped entry for a mounted series the catalog does not list. */
  #localEntry(entry, local) {
    const cur = local.cur;
    const nodes = cur.graph.list;
    const authored = cur.lectureIds.filter((id) => cur.lecture(id).status === 'full').length;
    const minutes = cur.lectureIds.reduce((m, id) => m + (cur.lecture(id).duration_min || 0), 0);
    return {
      series_id: entry.series_id,
      course_id: cur.course.course_id,
      title: cur.course.title,
      subtitle: typeof cur.course.subtitle === 'string' ? cur.course.subtitle : '',
      excerpt: 'Installed in your learner repository. This series is not listed in the current parent catalog.',
      level: '', stack: [], status: authored ? 'available' : 'preview',
      git_url: null,
      lecture_count: cur.lectureIds.length, authored_lectures: authored, roadmap_lectures: cur.lectureIds.length - authored,
      estimated_hours: Math.round(minutes / 60),
      tags: [], highlights: [],
      phases_preview: cur.course.phases.map((p) => ({ phase_id: p.phase_id, title: p.title, lecture_count: p.lecture_ids.length })),
      concept_graph_summary: {
        concept_count: nodes.length, edge_count: nodes.reduce((n, c) => n + c.prerequisites.length, 0), tier_counts: tierCounts(nodes),
      },
      in_catalog: false,
    };
  }

  // -- routes -------------------------------------------------------------------

  /** `POST /api/catalog {refresh?}` */
  async catalog(data = {}) {
    for (const k of Object.keys(data || {})) if (k !== 'refresh') throw new ApiError(400, 'unknown_field');
    const refresh = field(data, 'refresh');
    if (refresh !== undefined && typeof refresh !== 'boolean') throw new ApiError(400, 'invalid_refresh');
    const { catalog, source } = await this.#resolve(refresh === true);
    const inventory = new Map(this.#inventory().map((e) => [e.series_id, e]));
    const courses = [];
    for (const c of catalog ? catalog.courses : []) {
      const entry = inventory.get(c.series_id);
      inventory.delete(c.series_id);
      const { concept_graph_preview: _preview, ...card } = c;
      const local = entry ? this.#local(entry) : null;
      const summary = local ? {
        concept_count: local.cur.graph.list.length,
        edge_count: local.cur.graph.list.reduce((n, x) => n + x.prerequisites.length, 0),
        tier_counts: tierCounts(local.cur.graph.list),
      } : c.concept_graph_summary;
      const learner = entry ? this.#learner(entry, local) : { ...NOT_INSTALLED };
      // The catalog may describe a newer edition than the installed pin.
      if (local) {
        card.latest_authored_lectures = card.authored_lectures;
        card.latest_roadmap_lectures = card.roadmap_lectures;
        card.lecture_count = learner.total_lectures;
        card.authored_lectures = learner.authored_lectures;
        card.roadmap_lectures = learner.total_lectures - learner.authored_lectures;
        card.status = learner.authored_lectures ? 'available' : 'preview';
      }
      courses.push({
        ...card, concept_graph_summary: summary, in_catalog: true,
        graph_source: local ? 'mounted' : 'catalog_preview', learner,
      });
    }
    // Series the learner has mounted but this catalog does not list.
    for (const entry of inventory.values()) {
      const local = this.#local(entry);
      if (!local) continue;
      courses.push({ ...this.#localEntry(entry, local), graph_source: 'mounted', learner: this.#learner(entry, local) });
    }
    return {
      source,
      catalog: catalog ? { catalog_id: catalog.catalog_id, title: catalog.title, description: catalog.description, updated_at: catalog.updated_at } : null,
      courses,
      active_series_id: this.#ws.activeSeriesId || null,
    };
  }

  /** `POST /api/catalog/source {catalog_url}`; an empty string returns to the bundled snapshot. */
  async setSource(data = {}) {
    for (const k of Object.keys(data || {})) if (k !== 'catalog_url') throw new ApiError(400, 'unknown_field');
    const raw = field(data, 'catalog_url');
    if (typeof raw !== 'string') throw new ApiError(400, 'invalid_catalog_url', { detail: 'not_a_plain_url' });
    const url = raw.trim() === '' ? null : validateCatalogUrl(raw.trim());
    this.#saveUrl(url);
    this.#remote = null;
    return this.catalog({ refresh: Boolean(url) });
  }

  /** `POST /api/concept-graph {series_id}` */
  async conceptGraph(data = {}) {
    for (const k of Object.keys(data || {})) if (k !== 'series_id') throw new ApiError(400, 'unknown_field');
    const id = field(data, 'series_id');
    if (typeof id !== 'string' || !SERIES_ID_RE.test(id)) throw new ApiError(400, 'invalid_series_id');
    const entry = this.#inventory().find((e) => e.series_id === id);
    const local = entry ? this.#local(entry) : null;
    if (local) return this.#mountedGraph(entry, local);
    const { catalog } = await this.#resolve(false);
    const course = catalog ? catalog.courses.find((c) => c.series_id === id) : null;
    if (!course) throw new ApiError(404, 'unknown_series');
    const nodes = course.concept_graph_preview.nodes.map((n) => ({
      concept_id: n.concept_id, title: n.title, tier: n.tier, domain: n.concept_id.split('.')[0],
      prerequisites: n.prerequisites, dependents: n.dependents, summary: n.summary,
      status: 'preview', mastery: null, evidence_count: 0, open_gap_ids: [], gap: null,
      taught_in: null, used_in: [], remedial_bridge_summary: '', remedial_pop_questions: [], remedial_resources: [],
    }));
    return {
      series_id: id, course_id: course.course_id, title: course.title, subtitle: course.subtitle,
      source: 'catalog_preview', live_mastery: false, active: false, installed: false,
      tiers: [], tier_counts: tierCounts(nodes),
      nodes, edges: course.concept_graph_preview.edges, lectures: [],
      stats: { concept_count: nodes.length, edge_count: course.concept_graph_preview.edges.length, open_gaps: 0, developing: 0, proficient: 0, no_evidence: nodes.length },
    };
  }

  #mountedGraph(entry, { cur, state }) {
    const lectures = cur.roadmap().map((l) => ({
      lecture_id: l.lecture_id, title: l.title, short_title: l.short_title, status: l.status, phase_id: l.phase_id,
      expected_tier: l.expected_tier, teaches: l.teaches, reviews: l.reviews, assumes: l.assumes, previews: l.previews,
    }));
    const byId = new Map(lectures.map((l) => [l.lecture_id, l]));
    const mastery = isObj(state && state.concept_mastery) ? state.concept_mastery : {};
    const gaps = gapList(state).filter((g) => isObj(g) && g.status !== 'dismissed');
    const dependents = new Map(cur.graph.list.map((c) => [c.concept_id, []]));
    for (const c of cur.graph.list) for (const p of c.prerequisites) dependents.get(p).push(c.concept_id);
    const edges = [];
    const stats = { concept_count: cur.graph.list.length, edge_count: 0, open_gaps: 0, developing: 0, proficient: 0, no_evidence: 0 };
    const nodes = cur.graph.list.map((c) => {
      for (const p of c.prerequisites) edges.push({ from: p, to: c.concept_id });
      const e = own(mastery, c.concept_id) && isObj(mastery[c.concept_id]) ? mastery[c.concept_id] : null;
      const status = e && typeof e.status === 'string' ? e.status : 'unknown';
      const evidence = e && Number.isInteger(e.evidence_count) ? e.evidence_count : 0;
      const gap = gaps.find((g) => g.concept_id === c.concept_id && OPEN.has(g.status)) || gaps.find((g) => g.concept_id === c.concept_id) || null;
      if (status === 'gap_open' || status === 'remediating') stats.open_gaps += 1;
      else if (status === 'developing') stats.developing += 1;
      else if (status === 'proficient' || status === 'mastered') stats.proficient += 1;
      else stats.no_evidence += 1;
      // The lecture that teaches it: the graph's own pointer, else the first lecture listing it.
      const first = cur.firstTaughtIndex(c.concept_id);
      const taughtId = c.taught_in && byId.has(c.taught_in) ? c.taught_in : first >= 0 ? cur.lectureIds[first] : null;
      const taught = taughtId ? byId.get(taughtId) : null;
      return {
        concept_id: c.concept_id, title: c.title, tier: c.tier, domain: c.domain,
        prerequisites: c.prerequisites, dependents: dependents.get(c.concept_id), keywords: c.keywords, summary: '',
        status, mastery: evidence > 0 && Number.isFinite(e.mastery) ? e.mastery : null, evidence_count: evidence,
        open_gap_ids: e && Array.isArray(e.open_gap_ids) ? e.open_gap_ids.filter((x) => typeof x === 'string') : [],
        gap: gap ? { gap_id: gap.gap_id, status: gap.status, severity: gap.severity, first_lecture_id: gap.first_lecture_id || null } : null,
        taught_in: taught ? { lecture_id: taught.lecture_id, title: taught.short_title || taught.title, status: taught.status } : null,
        used_in: lectures.filter((l) => l.lecture_id !== taughtId && (l.reviews.includes(c.concept_id) || l.assumes.includes(c.concept_id) || l.previews.includes(c.concept_id) || l.teaches.includes(c.concept_id))).map((l) => l.lecture_id),
        remedial_bridge_summary: c.remedial_bridge_summary,
        // Check questions without their answer keys: grading stays on the server.
        remedial_pop_questions: c.remedial_pop_questions.map((q) => ({
          quiz_id: q.quiz_id, type: q.type, prompt: q.prompt, ...(q.type === 'mcq' ? { choices: q.choices } : {}),
        })),
        remedial_resources: c.remedial_resources,
      };
    });
    stats.edge_count = edges.length;
    const tiers = Array.isArray(cur.course.tiers)
      ? cur.course.tiers.filter((t) => isObj(t) && Number.isFinite(t.tier)).map((t) => ({ tier: t.tier, name: typeof t.name === 'string' ? t.name : '', description: typeof t.description === 'string' ? t.description : '' }))
      : [];
    return {
      series_id: entry.series_id, course_id: cur.course.course_id, title: cur.course.title,
      subtitle: typeof cur.course.subtitle === 'string' ? cur.course.subtitle : '',
      source: 'mounted', live_mastery: true, active: Boolean(entry.active), installed: true,
      course_source: entry.source || null, installed_sha: entry.sha || null,
      mastery_prior: cur.policy.mastery_prior,
      tiers, tier_counts: tierCounts(nodes), nodes, edges, lectures, stats,
      version: state && Number.isInteger(state.version) ? state.version : 0,
    };
  }
}
