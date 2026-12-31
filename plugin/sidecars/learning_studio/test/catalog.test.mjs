/**
 * @fileoverview Tests for the parent course catalog and the concept-graph
 * explorer: URL policy, strict catalog validation, the bundled snapshot, the
 * remote source with every fallback, learner enrichment, the concept graph of
 * installed and preview courses, and the three HTTP routes.
 *
 * No network is contacted: the remote catalog is always an injected `fetch`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CATALOG_LIMITS, CatalogError, fetchCatalogBytes, parseCatalog, validateCatalog, validateCatalogUrl,
} from '../lib/catalog.mjs';
import { DevHost, Response } from '../lib/dev_host.mjs';
import { GitRepo, gitVersion } from '../lib/git_repo.mjs';
import { registerRoutes } from '../lib/routes.mjs';
import { Workspace } from '../lib/workspace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SIDECAR = join(HERE, '..');
const FIXTURES = join(HERE, 'fixtures', 'curriculum');
const SNAPSHOT = join(SIDECAR, 'catalog', 'catalog.json');
const BUNDLED_SLUG = 'llm-research-engineer-2027';
const REMOTE_URL = 'https://raw.githubusercontent.com/example-org/learning-catalog/main/catalog.json';
const skipGit = gitVersion() ? false : 'git is not installed';
const temps = [];
const open = [];

function tempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

after(() => {
  for (const w of open) w.close();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const clone = (v) => JSON.parse(JSON.stringify(v));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();

/** A small valid catalog: the fixture series (bundled), one HTTPS course, one preview. */
function fixtureCatalog() {
  const graph = JSON.parse(readFileSync(join(FIXTURES, 'concept_graph.json'), 'utf8'));
  const nodes = graph.concepts.map((c) => ({
    concept_id: c.concept_id, title: c.title, tier: c.tier, prerequisites: c.prerequisites, summary: `About ${c.title}.`,
  }));
  const edges = nodes.flatMap((n) => n.prerequisites.map((p) => ({ from: p, to: n.concept_id })));
  const tiers = (list) => { const t = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }; for (const n of list) t[n.tier] += 1; return t; };
  const small = [
    { concept_id: 'math.jacobian', title: 'Jacobian matrix', tier: 1, prerequisites: [], summary: 'How outputs move with inputs.' },
    { concept_id: 'robot.forward_kinematics', title: 'Forward kinematics', tier: 2, prerequisites: ['math.jacobian'], summary: 'Joint angles to tool pose.' },
    { concept_id: 'robot.trajectory', title: 'Trajectory optimization', tier: 3, prerequisites: ['robot.forward_kinematics', 'math.jacobian'], summary: 'Plan a smooth reach.' },
  ];
  const course = (over, list) => ({
    series_id: 'x', course_id: 'x', title: 'Course', subtitle: 'Sub', excerpt: 'What you build and master.', level: 'Intermediate',
    stack: ['JAX'], status: 'preview', git_url: null, lecture_count: 4, authored_lectures: 0, roadmap_lectures: 4, estimated_hours: 8,
    tags: ['Tag'], highlights: ['One thing'], phases_preview: [{ phase_id: 'P1', title: 'Phase one', lecture_count: 4 }],
    concept_graph_summary: { concept_count: list.length, edge_count: list.reduce((n, x) => n + x.prerequisites.length, 0), tier_counts: tiers(list) },
    concept_graph_preview: { nodes: list, edges: list.flatMap((n) => n.prerequisites.map((p) => ({ from: p, to: n.concept_id }))) },
    ...over,
  });
  return {
    schema_version: 1, catalog_id: 'fixture-catalog', title: 'Fixture catalog', description: 'Synthetic.', updated_at: '2026-12-01T00:00:00Z',
    courses: [
      course({
        series_id: 'fixture-series', course_id: 'fixture-llm-jax', title: 'Fixture · LLM engineering in JAX', status: 'available', git_url: 'bundled',
        lecture_count: 5, authored_lectures: 1, roadmap_lectures: 4,
        concept_graph_summary: { concept_count: nodes.length, edge_count: edges.length, tier_counts: tiers(nodes) },
        concept_graph_preview: { nodes, edges },
      }, nodes),
      course({ series_id: 'external-course', course_id: 'external', title: 'External course', status: 'available', git_url: 'https://git.example.com/org/external-course.git', lecture_count: 4, authored_lectures: 2, roadmap_lectures: 2 }, clone(small)),
      course({ series_id: 'robotics-preview', course_id: 'robotics', title: 'Robotics Trajectory & Control' }, clone(small)),
    ],
  };
}

function writeCatalog(catalog) {
  const file = join(tempDir('ls-catalog-'), 'catalog.json');
  writeFileSync(file, JSON.stringify(catalog));
  return file;
}

/** A fetch stand-in: `reply(url, init, n)` returns a response-like object or throws. */
function fakeFetch(reply) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return reply(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}
const ok = (body, headers = {}) => ({
  status: 200, headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});
const status = (code, headers = {}, body = '') => ({ status: code, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => body });

function boot({ dataRoot = tempDir('ls-cat-'), mode = 'test', useGit = true, catalog = fixtureCatalog(), fetchImpl, timeoutMs } = {}) {
  const w = new Workspace({
    dataRoot, mode, useGit,
    bundle: { seriesId: 'fixture-series', curriculumDir: FIXTURES, mediaDir: null, labsDir: null },
    catalog: { bundledFile: catalog === null ? join(dataRoot, 'missing.json') : writeCatalog(catalog), fetchImpl: fetchImpl || fakeFetch(() => { throw new Error('unexpected network use'); }), timeoutMs },
  });
  open.push(w);
  return { w, dataRoot, repo: join(dataRoot, 'learner_repo') };
}
const ask = (w, text = 'what is a jacobian?') =>
  w.studio().ask({ request_id: randomUUID(), lecture_id: 'L01', question_text: text, pin: { segment_id: 'L01.S03' } });
const rejectsApi = (fn, code, statusCode) => assert.rejects(async () => fn(), (e) => {
  assert.equal(e.code, code);
  assert.equal(e.status, statusCode);
  return true;
});
const invalid = (mutate, code, options = { bundledSeriesId: 'fixture-series' }) => {
  const c = fixtureCatalog();
  mutate(c);
  assert.throws(() => validateCatalog(c, options), (e) => {
    assert.ok(e instanceof CatalogError);
    assert.equal(e.code, code, `${e.code} at ${e.path}`);
    return true;
  });
};

// ---------------------------------------------------------------------------

test('catalog URL policy: plain HTTPS to a .json file on a public host, nothing else', () => {
  assert.equal(validateCatalogUrl(REMOTE_URL), REMOTE_URL);
  assert.equal(validateCatalogUrl('https://GitLab.example.com/group/catalog/-/raw/main/catalog.json'), 'https://gitlab.example.com/group/catalog/-/raw/main/catalog.json');
  const bad = {
    'http://example.com/catalog.json': 'https_only',
    'file:///etc/catalog.json': 'https_only',
    'https://user:pw@example.com/catalog.json': 'credentials_not_allowed',
    'https://example.com/catalog.json?token=abc': 'query_not_allowed',
    'https://example.com/catalog.json#frag': 'query_not_allowed',
    'https://example.com:8443/catalog.json': 'port_not_allowed',
    'https://localhost/catalog.json': 'host_not_allowed',
    'https://127.0.0.1/catalog.json': 'host_not_allowed',
    'https://[::1]/catalog.json': 'host_not_allowed',
    'https://printer.local/catalog.json': 'host_not_allowed',
    'https://example.com/a/../catalog.json': 'dot_segment',
    'https://example.com//catalog.json': 'path_not_allowed',
    'https://example.com/org/repo': 'must_point_to_json',
    'https://example.com/cat alog.json': 'not_a_plain_url',
    'https://example.com/<owner>/catalog.json': 'not_a_plain_url',
    'not a url': 'not_a_plain_url',
  };
  for (const [url, detail] of Object.entries(bad)) {
    assert.throws(() => validateCatalogUrl(url), (e) => e.status === 400 && e.code === 'invalid_catalog_url' && e.extra.detail === detail, `${url} → ${detail}`);
  }
  for (const v of [null, 42, {}, `https://example.com/${'a'.repeat(700)}.json`]) {
    assert.throws(() => validateCatalogUrl(v), (e) => e.code === 'invalid_catalog_url');
  }
});

test('the bundled snapshot is a valid catalog and matches the course series graph', (t) => {
  const repoCourse = join(SIDECAR, '..', '..', '..', 'courses', BUNDLED_SLUG);
  const courseDir = existsSync(join(repoCourse, 'concept_graph.json')) ? repoCourse : join(SIDECAR, 'curriculum');
  if (!existsSync(SNAPSHOT) || !existsSync(join(courseDir, 'concept_graph.json'))) return t.skip('catalog/ or flagship course is not present in this checkout');
  const bytes = readFileSync(SNAPSHOT);
  // Valid even when bundledSeriesId is omitted (course-free plugin distribution).
  const catalog = parseCatalog(bytes);
  assert.equal(catalog.schema_version, 1);
  assert.ok(catalog.courses.length >= 3);
  const llm = catalog.courses.find((c) => c.series_id === BUNDLED_SLUG);
  assert.equal(llm.git_url, 'https://github.com/learning-studio-app/course-llm-research-engineer.git');
  assert.equal(llm.status, 'available');
  assert.ok(llm.excerpt.length > 40);
  // Same concepts, tiers and prerequisites as the flagship course series.
  const graph = JSON.parse(readFileSync(join(courseDir, 'concept_graph.json'), 'utf8')).concepts;
  const shape = (list) => list.map((c) => [c.concept_id, c.tier, [...c.prerequisites].sort()]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  assert.deepEqual(shape(llm.concept_graph_preview.nodes), shape(graph));
  assert.equal(llm.concept_graph_summary.concept_count, graph.length);
  assert.equal(llm.concept_graph_summary.edge_count, graph.reduce((n, c) => n + c.prerequisites.length, 0));
  const course = JSON.parse(readFileSync(join(courseDir, 'course.json'), 'utf8'));
  assert.equal(llm.lecture_count, course.lectures.length);
  assert.equal(llm.course_id, course.course_id);
  assert.deepEqual(llm.phases_preview.map((p) => p.phase_id), course.phases.map((p) => p.phase_id));
  for (const c of catalog.courses) {
    assert.ok(c.git_url === null || c.git_url.startsWith('https://'), c.series_id);
    assert.equal(c.concept_graph_preview.nodes.length, c.concept_graph_summary.concept_count);
    assert.equal(c.concept_graph_preview.edges.length, c.concept_graph_summary.edge_count);
  }
  // The snapshot is a byte-for-byte copy of the parent repository's file, which sits
  // next to the plugin in a source checkout and inside an unpacked portable bundle.
  for (const parent of [join(SIDECAR, '..', '..', '..', 'catalog_repo', 'catalog.json'), join(SIDECAR, '..', '..', 'catalog_repo', 'catalog.json')]) {
    if (existsSync(parent)) assert.ok(bytes.equals(readFileSync(parent)), 'catalog/catalog.json is out of sync with catalog_repo/catalog.json');
  }
  // Portable: the snapshot names no local machine, local path or plain-HTTP address.
  assert.doesNotMatch(bytes.toString('utf8'), /(file|http):\/\/|localhost|\/(home|Users|usr|tmp|var)\//i);
});

test('catalog validation is strict: bad structure is rejected, never repaired', () => {
  const good = validateCatalog(fixtureCatalog(), { bundledSeriesId: 'fixture-series' });
  assert.deepEqual(good.courses.map((c) => [c.series_id, c.git_url]), [
    ['fixture-series', 'bundled'], ['external-course', 'https://git.example.com/org/external-course.git'], ['robotics-preview', null],
  ]);
  // Counts and dependents are derived from the validated nodes.
  const robo = good.courses[2];
  assert.deepEqual(robo.concept_graph_summary, { concept_count: 3, edge_count: 3, tier_counts: { 1: 1, 2: 1, 3: 1, 4: 0, 5: 0 } });
  assert.deepEqual(robo.concept_graph_preview.nodes[0].dependents, ['robot.forward_kinematics', 'robot.trajectory']);
  // Unknown extra fields are ignored so the format can grow.
  const extra = fixtureCatalog();
  extra.future_field = { anything: true };
  extra.courses[2].badge = 'new';
  assert.equal(validateCatalog(extra, { bundledSeriesId: 'fixture-series' }).courses[2].badge, undefined);
  // A missing edge list is derived; a listed one must agree.
  const noEdges = fixtureCatalog();
  delete noEdges.courses[2].concept_graph_preview.edges;
  assert.equal(validateCatalog(noEdges, { bundledSeriesId: 'fixture-series' }).courses[2].concept_graph_preview.edges.length, 3);

  invalid((c) => { c.schema_version = 2; }, 'unsupported_schema_version');
  invalid((c) => { c.catalog_id = 'Bad Id'; }, 'invalid_id');
  invalid((c) => { c.updated_at = 'yesterday'; }, 'invalid_timestamp');
  invalid((c) => { c.courses = []; }, 'invalid_courses');
  invalid((c) => { c.courses = Array.from({ length: CATALOG_LIMITS.courses + 1 }, () => c.courses[2]); }, 'invalid_courses');
  invalid((c) => { c.courses[2].series_id = 'external-course'; }, 'duplicate_series_id');
  invalid((c) => { c.courses[2].series_id = '../escape'; }, 'invalid_series_id');
  invalid((c) => { c.courses[2].series_id = 'courses'; }, 'invalid_series_id');
  invalid((c) => { c.courses[2].status = 'draft'; }, 'invalid_status');
  invalid((c) => { c.courses[2].git_url = 'bundled'; }, 'bundled_not_shipped');
  invalid((c) => { c.courses[0].git_url = 'bundled'; }, 'bundled_not_shipped', {});
  for (const url of ['http://git.example.com/org/x.git', 'https://user:pw@git.example.com/org/x.git', 'https://git.example.com/org/x.git?ref=main',
    'git@example.com:org/x.git', 'https://<owner>.example.com/x.git', 'https://git.example.com/org/--upload-pack=x', 42]) {
    invalid((c) => { c.courses[1].git_url = url; }, 'invalid_git_url');
  }
  invalid((c) => { c.courses[1].roadmap_lectures = 3; }, 'lecture_counts_disagree');
  invalid((c) => { c.courses[1].lecture_count = -1; }, 'invalid_count');
  invalid((c) => { c.courses[1].estimated_hours = '8'; }, 'invalid_hours');
  invalid((c) => { c.courses[1].title = ''; }, 'empty_text');
  invalid((c) => { c.courses[1].excerpt = 'bell\u0007'; }, 'invalid_text');
  invalid((c) => { c.courses[1].excerpt = 'x'.repeat(CATALOG_LIMITS.text + 1); }, 'invalid_text');
  invalid((c) => { c.courses[1].stack = 'JAX'; }, 'invalid_list');
  invalid((c) => { c.courses[2].concept_graph_preview = null; }, 'invalid_graph');
  invalid((c) => { c.courses[2].concept_graph_preview.nodes[1].tier = 6; }, 'invalid_tier');
  invalid((c) => { c.courses[2].concept_graph_preview.nodes[1].tier = '2'; }, 'invalid_tier');
  invalid((c) => { c.courses[2].concept_graph_preview.nodes[1].concept_id = 'math.jacobian'; }, 'duplicate_concept_id');
  invalid((c) => { c.courses[2].concept_graph_preview.nodes[1].prerequisites = ['math.unknown']; }, 'unknown_prerequisite');
  invalid((c) => { c.courses[2].concept_graph_preview.nodes[1].prerequisites = ['robot.forward_kinematics']; }, 'unknown_prerequisite');
  invalid((c) => { c.courses[2].concept_graph_preview.nodes[1].prerequisites = ['math.jacobian', 'math.jacobian']; }, 'duplicate_prerequisite');
  invalid((c) => {
    const g = c.courses[2].concept_graph_preview;
    g.nodes[0].prerequisites = ['robot.trajectory'];
    g.edges.push({ from: 'robot.trajectory', to: 'math.jacobian' });
    c.courses[2].concept_graph_summary.edge_count = 4;
  }, 'graph_has_cycle');
  invalid((c) => { c.courses[2].concept_graph_preview.edges.pop(); }, 'edges_disagree_with_prerequisites');
  invalid((c) => { c.courses[2].concept_graph_preview.edges[0] = { from: 'robot.trajectory', to: 'math.jacobian' }; }, 'edges_disagree_with_prerequisites');
  invalid((c) => { c.courses[2].concept_graph_summary.concept_count = 16; }, 'summary_disagrees_with_graph');
  invalid((c) => { c.courses[2].concept_graph_summary.edge_count = 2; }, 'summary_disagrees_with_graph');
  invalid((c) => { c.courses[2].concept_graph_summary.tier_counts['1'] = 3; }, 'summary_disagrees_with_graph');
  assert.throws(() => validateCatalog([], {}), (e) => e.code === 'not_an_object');
  assert.throws(() => parseCatalog('{not json'), (e) => e.code === 'invalid_json');
  assert.throws(() => parseCatalog(Buffer.alloc(CATALOG_LIMITS.bytes + 1, 0x20)), (e) => e.code === 'too_large');
});

test('remote fetch: HTTPS-only redirects, a deadline, a size cap, no credentials', async () => {
  const body = JSON.stringify({ hello: 'world' });
  const direct = fakeFetch(() => ok(body));
  assert.equal((await fetchCatalogBytes(REMOTE_URL, { fetchImpl: direct })).toString('utf8'), body);
  const init = direct.calls[0].init;
  assert.deepEqual([init.method, init.redirect, init.credentials, init.referrerPolicy, init.cache], ['GET', 'manual', 'omit', 'no-referrer', 'no-store']);
  assert.ok(init.signal instanceof AbortSignal);

  const hop = fakeFetch((url, _i, n) => (n === 1 ? status(302, { location: 'https://cdn.example.org/blob/catalog.json?sig=1' }) : ok(body)));
  assert.equal((await fetchCatalogBytes(REMOTE_URL, { fetchImpl: hop })).toString('utf8'), body);
  assert.equal(hop.calls[1].url, 'https://cdn.example.org/blob/catalog.json?sig=1');

  const reason = async (fetchImpl, options = {}) => {
    try { await fetchCatalogBytes(REMOTE_URL, { fetchImpl, ...options }); } catch (e) { return e.reason; }
    return 'no failure';
  };
  for (const location of ['http://example.org/catalog.json', 'https://127.0.0.1/catalog.json', 'https://localhost/c.json', 'file:///etc/passwd', null]) {
    assert.equal(await reason(fakeFetch(() => status(301, location ? { location } : {}))), 'redirect_blocked', String(location));
  }
  assert.equal(await reason(fakeFetch(() => status(302, { location: REMOTE_URL }))), 'redirect_blocked', 'redirect loop is bounded');
  assert.equal(await reason(fakeFetch(() => status(404))), 'http_status');
  assert.equal(await reason(fakeFetch(() => status(403, {}, 'the sidecar sandbox does not allow raw.githubusercontent.com'))), 'sandbox');
  assert.equal(await reason(fakeFetch(() => { throw new TypeError('fetch failed'); })), 'network');
  assert.equal(await reason(fakeFetch(() => ok('x', { 'content-length': String(CATALOG_LIMITS.bytes + 1) }))), 'too_large');
  assert.equal(await reason(fakeFetch(() => ok('x'.repeat(CATALOG_LIMITS.bytes + 1)))), 'too_large');
  // A streamed body is cut off at the cap instead of being buffered whole.
  const chunk = new Uint8Array(512 * 1024);
  let reads = 0;
  const streamed = { status: 200, headers: { get: () => null }, body: { getReader: () => ({ read: async () => { reads += 1; return { done: false, value: chunk }; }, cancel: async () => {} }) } };
  assert.equal(await reason(fakeFetch(() => streamed)), 'too_large');
  assert.equal(reads, 5);
  // A host that never answers is abandoned at the deadline.
  const hang = fakeFetch((_u, i) => new Promise((_res, rej) => i.signal.addEventListener('abort', () => rej(new Error('aborted')))));
  const t0 = Date.now();
  assert.equal(await reason(hang, { timeoutMs: 40 }), 'timeout');
  assert.ok(Date.now() - t0 < 2000);
});

test('bundled catalog: every course is enriched with live learner status', { skip: skipGit }, async () => {
  const { w, repo } = boot();
  let out = await w.catalog.catalog({});
  assert.deepEqual(out.source, {
    mode: 'bundled', catalog_url: null, bundled: { catalog_id: 'fixture-catalog', updated_at: '2026-12-01T00:00:00Z' }, can_configure: true,
    reason: null, detail: null, message: 'Showing the catalog snapshot bundled with the plugin.', fetched_at: null,
  });
  assert.deepEqual(out.catalog, { catalog_id: 'fixture-catalog', title: 'Fixture catalog', description: 'Synthetic.', updated_at: '2026-12-01T00:00:00Z' });
  assert.equal(out.active_series_id, 'fixture-series');
  assert.deepEqual(out.courses.map((c) => [c.series_id, c.in_catalog, c.graph_source, c.learner.installed, c.learner.mounted, c.learner.active]), [
    ['fixture-series', true, 'mounted', true, true, true],
    ['external-course', true, 'catalog_preview', false, false, false],
    ['robotics-preview', true, 'catalog_preview', false, false, false],
  ]);
  // Cards never carry the whole preview graph; it is fetched per course.
  for (const c of out.courses) assert.equal(c.concept_graph_preview, undefined);
  const mine = out.courses[0];
  assert.equal(mine.learner.installed_sha, git(join(repo, 'courses', 'fixture-series'), 'rev-parse', 'HEAD'));
  assert.deepEqual([mine.learner.source, mine.learner.started, mine.learner.progress_pct, mine.learner.open_gaps, mine.learner.completed_lectures, mine.learner.total_lectures, mine.learner.authored_lectures, mine.learner.segments_total],
    ['seed', false, 0, 0, 0, 5, 1, 9]);
  assert.deepEqual(mine.concept_graph_summary, { concept_count: 16, edge_count: 16, tier_counts: { 1: 5, 2: 5, 3: 3, 4: 2, 5: 1 } });
  assert.equal(out.courses[1].git_url, 'https://git.example.com/org/external-course.git');
  assert.equal(out.courses[2].learner.progress_pct, 0);

  // Learning activity shows up on the card: a gap, then progress.
  ask(w);
  w.studio().progressUpdate({ lecture_id: 'L01', segment_id: 'L01.S01', done: true });
  w.studio().progressUpdate({ lecture_id: 'L01', segment_id: 'L01.S02', done: true });
  out = await w.catalog.catalog({});
  const l = out.courses[0].learner;
  assert.deepEqual([l.started, l.open_gaps, l.segments_done, l.started_lectures, l.completed_lectures, l.progress_pct], [true, 1, 2, 1, 0, 4]);
  assert.ok(l.concepts_with_evidence >= 1);
  assert.match(l.last_activity_at, /^\d{4}-\d\d-\d\dT/);

  await rejectsApi(() => w.catalog.catalog({ refresh: 'yes' }), 'invalid_refresh', 400);
  await rejectsApi(() => w.catalog.catalog({ url: REMOTE_URL }), 'unknown_field', 400);
});

test('installed cards describe the pinned curriculum, not the latest published counts', { skip: skipGit }, async () => {
  const catalog = fixtureCatalog();
  Object.assign(catalog.courses[0], { status: 'preview', lecture_count: 24, authored_lectures: 24, roadmap_lectures: 0 });
  const { w } = boot({ catalog });
  const [pinned, external] = (await w.catalog.catalog()).courses;
  assert.deepEqual([pinned.lecture_count, pinned.authored_lectures, pinned.roadmap_lectures], [5, 1, 4]);
  assert.equal(pinned.status, 'available');
  assert.deepEqual([pinned.latest_authored_lectures, pinned.latest_roadmap_lectures], [24, 0]);
  assert.deepEqual([external.authored_lectures, external.roadmap_lectures], [2, 2]);
});

test('mounted series outside the catalog are still listed, each with its own state', { skip: skipGit }, async () => {
  const { w, repo, dataRoot } = boot();
  ask(w);
  const raw = new GitRepo({ dataRoot });
  raw.ensureSeed('second-series', { curriculumDir: FIXTURES, mediaDir: null, labsDir: null, version: '1' });
  git(repo, 'clone', '--no-hardlinks', '--', '../seeds/second-series.git', 'courses/second-series');
  git(repo, 'submodule', 'add', '--', '../seeds/second-series.git', 'courses/second-series');
  git(repo, 'commit', '--only', '-m', 'Mount second series', '--', '.gitmodules', 'courses/second-series');
  let out = await w.catalog.catalog({});
  assert.deepEqual(out.courses.map((c) => [c.series_id, c.in_catalog, c.learner.active, c.learner.open_gaps]), [
    ['fixture-series', true, true, 1], ['external-course', true, false, 0], ['robotics-preview', true, false, 0], ['second-series', false, false, 0],
  ]);
  const second = out.courses[3];
  assert.deepEqual([second.title, second.lecture_count, second.authored_lectures, second.git_url, second.graph_source], ['Fixture · LLM engineering in JAX', 5, 1, null, 'mounted']);
  assert.equal(second.concept_graph_summary.concept_count, 16);
  // After switching, the first series is read from its committed state file, not from the open service.
  w.repo.selectSeries({ series_id: 'second-series' });
  out = await w.catalog.catalog({});
  assert.deepEqual(out.courses.filter((c) => c.learner.installed).map((c) => [c.series_id, c.learner.active, c.learner.open_gaps, c.learner.started]),
    [['fixture-series', false, 1, true], ['second-series', true, 0, false]]);
  const idle = await w.catalog.conceptGraph({ series_id: 'fixture-series' });
  assert.deepEqual([idle.source, idle.active, idle.live_mastery, idle.stats.open_gaps], ['mounted', false, true, 1]);
  assert.equal(idle.nodes.find((n) => n.concept_id === 'math.jacobian').status, 'gap_open');
  const fresh = await w.catalog.conceptGraph({ series_id: 'second-series' });
  assert.deepEqual([fresh.active, fresh.stats.open_gaps, fresh.stats.no_evidence], [true, 0, 16]);
});

test('remote catalog: configure, fetch once, refresh on demand, reset to bundled', { skip: skipGit }, async () => {
  const remote = fixtureCatalog();
  remote.catalog_id = 'remote-catalog';
  remote.title = 'Remote parent catalog';
  remote.courses.push({ ...clone(remote.courses[2]), series_id: 'kernels-preview', title: 'Accelerator kernels' });
  const fetchImpl = fakeFetch(() => ok(remote));
  const { w, dataRoot, repo } = boot({ fetchImpl });

  await rejectsApi(() => w.catalog.setSource({ catalog_url: 'http://example.com/catalog.json' }), 'invalid_catalog_url', 400);
  await rejectsApi(() => w.catalog.setSource({ catalog_url: 'https://example.com/catalog.json?token=secret' }), 'invalid_catalog_url', 400);
  await rejectsApi(() => w.catalog.setSource({}), 'invalid_catalog_url', 400);
  await rejectsApi(() => w.catalog.setSource({ catalog_url: REMOTE_URL, extra: 1 }), 'unknown_field', 400);
  assert.equal(fetchImpl.calls.length, 0, 'a rejected URL is never fetched');
  assert.equal(existsSync(join(dataRoot, 'local', 'catalog_config.json')), false);

  let out = await w.catalog.setSource({ catalog_url: `  ${REMOTE_URL} ` });
  assert.equal(out.source.mode, 'remote');
  assert.equal(out.source.catalog_url, REMOTE_URL);
  assert.equal(out.source.reason, null);
  assert.match(out.source.fetched_at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(out.source.bundled, { catalog_id: 'fixture-catalog', updated_at: '2026-12-01T00:00:00Z' });
  assert.equal(out.catalog.catalog_id, 'remote-catalog');
  assert.deepEqual(out.courses.map((c) => c.series_id), ['fixture-series', 'external-course', 'robotics-preview', 'kernels-preview']);
  assert.equal(out.courses[0].learner.mounted, true, 'remote entries are enriched too');
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, REMOTE_URL);

  // The setting is machine-local: saved privately, outside the learner's Git history.
  const saved = JSON.parse(readFileSync(join(dataRoot, 'local', 'catalog_config.json'), 'utf8'));
  assert.deepEqual([saved.schema_version, saved.catalog_url], [1, REMOTE_URL]);
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.ok(!git(repo, 'ls-files').includes('catalog_config'));

  // Opening the catalog again reuses the fetched copy; Refresh asks again.
  out = await w.catalog.catalog({});
  assert.equal(out.source.mode, 'remote');
  assert.equal(fetchImpl.calls.length, 1);
  out = await w.catalog.catalog({ refresh: true });
  assert.equal(fetchImpl.calls.length, 2);
  // A preview course that only the remote catalog lists has a graph.
  const graph = await w.catalog.conceptGraph({ series_id: 'kernels-preview' });
  assert.deepEqual([graph.source, graph.title, graph.nodes.length], ['catalog_preview', 'Accelerator kernels', 3]);

  // A restart keeps the URL and fetches when the catalog is first opened.
  w.close();
  const again = boot({ dataRoot, fetchImpl });
  assert.equal(again.w.catalog.configuredUrl(), REMOTE_URL);
  out = await again.w.catalog.catalog({});
  assert.equal(out.source.mode, 'remote');
  assert.equal(fetchImpl.calls.length, 3);

  // An empty URL returns to the bundled snapshot without touching the network.
  out = await again.w.catalog.setSource({ catalog_url: '' });
  assert.deepEqual([out.source.mode, out.source.catalog_url, out.catalog.catalog_id], ['bundled', null, 'fixture-catalog']);
  assert.equal(fetchImpl.calls.length, 3);
  assert.equal(again.w.catalog.configuredUrl(), null);
  await rejectsApi(() => again.w.catalog.conceptGraph({ series_id: 'kernels-preview' }), 'unknown_series', 404);
});

test('remote failures fall back to the bundled snapshot with a clear reason', async () => {
  const errWithCode = (msg, code) => Object.assign(new TypeError(msg), { cause: Object.assign(new Error(code), { code }) });
  const cases = [
    ['network_unavailable', () => { throw new TypeError('fetch failed'); }, 'test'],
    // Non-sandbox network errors stay network_unavailable even in host mode, with neutral messaging.
    ['network_unavailable', () => { throw new TypeError('fetch failed'); }, 'host'],
    ['network_unavailable', () => { throw errWithCode('fetch failed', 'ENOTFOUND'); }, 'host'],
    ['network_unavailable', () => { throw errWithCode('fetch failed', 'CERT_HAS_EXPIRED'); }, 'host'],
    ['network_unavailable', () => { throw errWithCode('fetch failed', 'ECONNREFUSED'); }, 'host'],
    ['network_unavailable', () => { throw errWithCode('fetch failed', 'ENETUNREACH'); }, 'host'],
    // Explicit sandbox denials map to sandbox_network_blocked.
    ['sandbox_network_blocked', () => { throw errWithCode('fetch failed', 'EPERM'); }, 'host'],
    ['sandbox_network_blocked', () => status(403, {}, 'the sidecar sandbox does not allow raw.githubusercontent.com'), 'host'],
    ['http_status', () => status(404), 'test'],
    ['http_status', () => status(500), 'host'],
    ['redirect_blocked', () => status(302, { location: 'http://example.org/catalog.json' }), 'test'],
    ['invalid_catalog', () => ok('<html>not json</html>'), 'test'],
    ['invalid_catalog', () => ok({ schema_version: 1 }), 'test'],
    ['invalid_catalog', () => { const c = fixtureCatalog(); c.courses[2].git_url = 'bundled'; return ok(c); }, 'test'],
    ['too_large', () => ok('x', { 'content-length': String(CATALOG_LIMITS.bytes + 1) }), 'test'],
    ['timeout', (_u, i) => new Promise((_res, rej) => i.signal.addEventListener('abort', () => rej(new Error('aborted')))), 'test'],
  ];
  for (const [reason, reply, mode] of cases) {
    const fetchImpl = fakeFetch(reply);
    const { w } = boot({ fetchImpl, mode, timeoutMs: 40, useGit: false });
    const out = await w.catalog.setSource({ catalog_url: REMOTE_URL });
    assert.equal(out.source.mode, 'remote_blocked_fallback', reason);
    assert.equal(out.source.reason, reason);
    assert.equal(out.source.catalog_url, REMOTE_URL, 'the configured URL is kept so Refresh can retry');
    assert.match(out.source.message, /bundled snapshot/);
    if (reason === 'sandbox_network_blocked') assert.match(out.source.message, /sandbox.*allowed_http_hosts/);
    if (reason === 'network_unavailable' && mode === 'host') assert.match(out.source.message, /offline.*sandbox/i);
    if (reason === 'http_status') assert.ok([404, 500].includes(out.source.http_status));
    // The learner still sees the whole bundled catalog, enriched.
    assert.equal(out.catalog.catalog_id, 'fixture-catalog');
    assert.deepEqual(out.courses.map((c) => c.series_id), ['fixture-series', 'external-course', 'robotics-preview']);
    assert.equal(out.courses[0].learner.installed, true);
    // No error text, paths or response bodies leak into the payload.
    assert.doesNotMatch(JSON.stringify(out.source), /fetch failed|aborted|<html>|TypeError/);
    // The failure is remembered until the learner refreshes.
    const calls = fetchImpl.calls.length;
    assert.equal((await w.catalog.catalog({})).source.mode, 'remote_blocked_fallback');
    assert.equal(fetchImpl.calls.length, calls);
    w.close();
  }
  // Verify specific non-sandbox failure details are preserved without leaking error text.
  for (const [code, detail] of [['ENOTFOUND', 'dns_failed'], ['CERT_HAS_EXPIRED', 'tls_failed'], ['ECONNREFUSED', 'connection_refused'], ['ENETUNREACH', 'offline']]) {
    const { w: hw } = boot({ fetchImpl: fakeFetch(() => { throw errWithCode('fetch failed', code); }), mode: 'host', useGit: false });
    const res = await hw.catalog.setSource({ catalog_url: REMOTE_URL });
    assert.deepEqual([res.source.reason, res.source.detail], ['network_unavailable', detail]);
    hw.close();
  }
  let healthy = false;
  const flaky = fakeFetch(() => (healthy ? ok(fixtureCatalog()) : ok({ schema_version: 1, catalog_id: 'x', title: 'X', updated_at: '2026-12-01T00:00:00Z', courses: [] })));
  const { w } = boot({ fetchImpl: flaky, useGit: false });
  let out = await w.catalog.setSource({ catalog_url: REMOTE_URL });
  assert.deepEqual([out.source.reason, out.source.detail], ['invalid_catalog', 'invalid_courses at $.courses']);
  healthy = true;
  out = await w.catalog.catalog({ refresh: true });
  assert.equal(out.source.mode, 'remote');
});

test('concept graph of an installed course: full graph, live mastery and gaps, lecture mapping, no answer keys', { skip: skipGit }, async () => {
  const { w } = boot();
  let g = await w.catalog.conceptGraph({ series_id: 'fixture-series' });
  assert.deepEqual([g.series_id, g.course_id, g.title, g.source, g.live_mastery, g.active, g.installed, g.course_source],
    ['fixture-series', 'fixture-llm-jax', 'Fixture · LLM engineering in JAX', 'mounted', true, true, true, 'seed']);
  assert.equal(g.nodes.length, 16);
  assert.equal(g.edges.length, 16);
  assert.deepEqual(g.tier_counts, { 1: 5, 2: 5, 3: 3, 4: 2, 5: 1 });
  assert.deepEqual(g.stats, { concept_count: 16, edge_count: 16, open_gaps: 0, developing: 0, proficient: 0, no_evidence: 16 });
  assert.equal(g.lectures.length, 5);
  assert.deepEqual(g.lectures.slice(0, 2).map((l) => [l.lecture_id, l.status]), [['L01', 'full'], ['L02', 'roadmap']]);
  const node = (id) => g.nodes.find((n) => n.concept_id === id);
  let jac = node('math.jacobian');
  assert.deepEqual([jac.tier, jac.domain, jac.status, jac.mastery, jac.evidence_count, jac.open_gap_ids, jac.gap], [1, 'math', 'unknown', null, 0, [], null]);
  assert.deepEqual(jac.prerequisites, ['math.gradient', 'math.chain_rule']);
  assert.deepEqual(jac.dependents, ['autodiff.jvp_forward_mode', 'autodiff.vjp_reverse_mode']);
  assert.ok(g.edges.some((e) => e.from === 'math.gradient' && e.to === 'math.jacobian'), 'edges run prerequisite → dependent');
  assert.ok(jac.remedial_bridge_summary.length > 20);
  assert.equal(jac.remedial_pop_questions.length, 2);
  assert.deepEqual(Object.keys(jac.remedial_pop_questions[0]).sort(), ['choices', 'prompt', 'quiz_id', 'type']);
  // Lecture mapping: the lecture that teaches a concept, and whether it is authored.
  assert.deepEqual(node('jax.grad').taught_in, { lecture_id: 'L01', title: node('jax.grad').taught_in.title, status: 'full' });
  assert.equal(jac.taught_in, null, 'assumed background is taught nowhere');

  // The canonical question opens a gap; the graph shows it at once.
  ask(w);
  g = await w.catalog.conceptGraph({ series_id: 'fixture-series' });
  jac = node('math.jacobian');
  assert.equal(jac.status, 'gap_open');
  assert.equal(jac.open_gap_ids.length, 1);
  assert.equal(jac.gap.gap_id, jac.open_gap_ids[0]);
  assert.deepEqual([jac.gap.status, jac.gap.first_lecture_id], ['open', 'L01']);
  assert.ok(['minor', 'moderate', 'severe'].includes(jac.gap.severity));
  assert.ok(jac.evidence_count >= 1 && jac.mastery !== null && jac.mastery < 0.5);
  assert.equal(g.stats.open_gaps, 1);
  assert.equal(g.stats.no_evidence, 15);
  assert.ok(g.version > 0);

  // Evidence from a correct answer moves another concept off "unknown".
  w.studio().quizSubmit({ attempt_id: randomUUID(), lecture_id: 'L01', quiz_id: 'L01.Q01', answer_index: 2 });
  g = await w.catalog.conceptGraph({ series_id: 'fixture-series' });
  const vjp = node('autodiff.vjp_reverse_mode');
  assert.ok(vjp.evidence_count >= 1 && vjp.mastery > 0);
  assert.notEqual(vjp.status, 'unknown');

  // Answer keys never leave the server.
  const wire = JSON.stringify(g);
  for (const secret of ['answer_index', '"answer"', '"explanation"', '"tolerance"']) assert.ok(!wire.includes(secret), `leaked ${secret}`);
  // Nor do local paths.
  assert.ok(!wire.includes(tmpdir()), 'no local path in the graph payload');

  await rejectsApi(() => w.catalog.conceptGraph({}), 'invalid_series_id', 400);
  await rejectsApi(() => w.catalog.conceptGraph({ series_id: '../etc' }), 'invalid_series_id', 400);
  await rejectsApi(() => w.catalog.conceptGraph({ series_id: 'no-such-course' }), 'unknown_series', 404);
  await rejectsApi(() => w.catalog.conceptGraph({ series_id: 'fixture-series', depth: 2 }), 'unknown_field', 400);
});

test('concept graph of a course that is not installed: the catalog preview, clearly marked', { skip: skipGit }, async () => {
  const { w } = boot();
  const g = await w.catalog.conceptGraph({ series_id: 'robotics-preview' });
  assert.deepEqual([g.series_id, g.title, g.source, g.live_mastery, g.active, g.installed], ['robotics-preview', 'Robotics Trajectory & Control', 'catalog_preview', false, false, false]);
  assert.deepEqual(g.nodes.map((n) => [n.concept_id, n.tier, n.status, n.mastery, n.prerequisites, n.dependents]), [
    ['math.jacobian', 1, 'preview', null, [], ['robot.forward_kinematics', 'robot.trajectory']],
    ['robot.forward_kinematics', 2, 'preview', null, ['math.jacobian'], ['robot.trajectory']],
    ['robot.trajectory', 3, 'preview', null, ['robot.forward_kinematics', 'math.jacobian'], []],
  ]);
  assert.equal(g.nodes[0].summary, 'How outputs move with inputs.');
  assert.deepEqual(g.edges, [
    { from: 'math.jacobian', to: 'robot.forward_kinematics' }, { from: 'robot.forward_kinematics', to: 'robot.trajectory' }, { from: 'math.jacobian', to: 'robot.trajectory' },
  ]);
  assert.deepEqual(g.lectures, []);
  assert.deepEqual(g.stats, { concept_count: 3, edge_count: 3, open_gaps: 0, developing: 0, proficient: 0, no_evidence: 3 });
  // An HTTPS course that is listed but not mounted is a preview too.
  assert.equal((await w.catalog.conceptGraph({ series_id: 'external-course' })).source, 'catalog_preview');
});

test('without Git, without storage or without a snapshot the explorer still answers', async () => {
  // No Git: the bundled course is read in place and its graph is still live.
  const plain = boot({ useGit: false });
  ask(plain.w);
  let out = await plain.w.catalog.catalog({});
  assert.deepEqual(out.courses.map((c) => [c.series_id, c.learner.installed, c.learner.mounted, c.learner.source, c.learner.open_gaps]), [
    ['fixture-series', true, false, 'bundled_read_only', 1], ['external-course', false, false, null, 0], ['robotics-preview', false, false, null, 0],
  ]);
  const g = await plain.w.catalog.conceptGraph({ series_id: 'fixture-series' });
  assert.deepEqual([g.source, g.course_source, g.stats.open_gaps], ['mounted', 'bundled_read_only', 1]);

  // No snapshot: installed courses are still listed, with a clear notice.
  const bare = boot({ useGit: false, catalog: null });
  out = await bare.w.catalog.catalog({});
  assert.deepEqual([out.source.mode, out.source.reason, out.catalog], ['bundled', 'bundled_catalog_missing', null]);
  assert.deepEqual(out.courses.map((c) => [c.series_id, c.in_catalog, c.learner.installed]), [['fixture-series', false, true]]);
  assert.equal((await bare.w.catalog.conceptGraph({ series_id: 'fixture-series' })).source, 'mounted');

  // No private storage: the catalog is readable, but a remote URL cannot be saved.
  const w = new Workspace({
    dataRoot: null, mode: 'test', useGit: false, bundle: { seriesId: 'fixture-series', curriculumDir: FIXTURES, mediaDir: null, labsDir: null },
    catalog: { bundledFile: writeCatalog(fixtureCatalog()) },
  });
  open.push(w);
  out = await w.catalog.catalog({});
  assert.deepEqual([out.source.mode, out.source.can_configure, out.courses.length], ['bundled', false, 3]);
  await rejectsApi(() => w.catalog.setSource({ catalog_url: REMOTE_URL }), 'storage_unavailable', 503);
});

test('HTTP surface: the three catalog routes are token-checked POST only', { skip: skipGit }, async () => {
  const publicDir = tempDir('ls-public-');
  for (const [name, text] of [['index.html', '<!doctype html><html data-view="studio"></html>'], ['app.js', ''], ['styles.css', '']]) writeFileSync(join(publicDir, name), text);
  const remote = fixtureCatalog();
  remote.catalog_id = 'remote-catalog';
  const { w } = boot({ fetchImpl: fakeFetch(() => ok(remote)) });
  ask(w);
  const token = 'test-token-0123456789abcdef';
  const host = new DevHost({ token });
  registerRoutes(host, w, { Response, publicDir });
  await host.run();
  const base = `http://127.0.0.1:${host.port}`;
  const post = (path, body, headers = { 'X-Sidecar-Token': token }) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    for (const path of ['/api/catalog', '/api/catalog/source', '/api/concept-graph']) {
      assert.equal((await post(path, {}, {})).status, 401, `unauthenticated POST ${path}`);
      assert.equal((await fetch(base + path)).status, 405, `GET ${path}`);
      assert.equal((await fetch(`${base}${path}?series_id=fixture-series`)).status, 405);
    }
    let res = await post('/api/catalog', {});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    let body = await res.json();
    assert.deepEqual([body.source.mode, body.courses.length, body.courses[0].learner.open_gaps], ['bundled', 3, 1]);

    res = await post('/api/catalog/source', { catalog_url: 'ftp://example.com/catalog.json' });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'invalid_catalog_url', detail: 'https_only' });
    body = await (await post('/api/catalog/source', { catalog_url: REMOTE_URL })).json();
    assert.deepEqual([body.source.mode, body.source.catalog_url, body.catalog.catalog_id], ['remote', REMOTE_URL, 'remote-catalog']);
    body = await (await post('/api/catalog/source', { catalog_url: '' })).json();
    assert.equal(body.source.mode, 'bundled');

    body = await (await post('/api/concept-graph', { series_id: 'fixture-series' })).json();
    assert.deepEqual([body.source, body.nodes.length, body.stats.open_gaps], ['mounted', 16, 1]);
    body = await (await post('/api/concept-graph', { series_id: 'robotics-preview' })).json();
    assert.deepEqual([body.source, body.nodes.length], ['catalog_preview', 3]);
    res = await post('/api/concept-graph', { series_id: 'nope' });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'unknown_series' });
    // A prototype-polluting body cannot smuggle a series id past the own-property check.
    res = await fetch(`${base}/api/concept-graph`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token }, body: '{"__proto__":{"series_id":"fixture-series"}}' });
    assert.equal(res.status, 400);
  } finally {
    await host.close();
  }

  // A provider without a catalog answers with a stable code instead of failing.
  const lone = new DevHost({ token });
  registerRoutes(lone, { studio: () => w.studio() }, { Response, publicDir });
  await lone.run();
  try {
    const res = await fetch(`http://127.0.0.1:${lone.port}/api/catalog`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token }, body: '{}' });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'catalog_unavailable', detail: 'catalog_not_configured' });
  } finally {
    await lone.close();
  }
});
