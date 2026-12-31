/**
 * @fileoverview Runs the sidecar entry point on the real Sidecar SDK
 * (`SidecarApp`), the primary runtime path, and checks the host-facing
 * contract: course-free default boot (`no_course_mounted: true`), authenticated
 * POST, public GET for package assets only, refusal to start without a UI
 * token, and explicit `--standalone --curriculum-dir` mounting for the flagship
 * course.
 *
 * The SDK is supplied by the host, not bundled, so the hosted tests are opt-in:
 * set `SIDECAR_SDK_REGISTER` to the SDK's `register_loader.js` (the module the
 * host passes to `node --import`). Without it the hosted tests are skipped.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SIDECAR = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_COURSE = join(SIDECAR, '..', '..', '..', 'courses', 'llm-research-engineer-2027');
const HAS_PUBLIC = existsSync(join(SIDECAR, 'public', 'index.html'));
const HAS_FLAGSHIP = existsSync(join(REPO_COURSE, 'course.json'));
const LOADER = process.env.SIDECAR_SDK_REGISTER || '';
const skipHosted = !LOADER ? 'SIDECAR_SDK_REGISTER is not set (the host supplies the SDK)'
  : !existsSync(LOADER) ? 'SIDECAR_SDK_REGISTER does not point to a file'
    : !HAS_PUBLIC ? 'public/ is not present in this checkout' : false;
const skipStandalone = !HAS_PUBLIC ? 'public/ is not present in this checkout'
  : !HAS_FLAGSHIP ? 'flagship course is not present in this checkout' : false;

const temps = [];
const children = [];
after(() => {
  for (const c of children) c.kill('SIGTERM');
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function launch(env, args = ['--import', LOADER, 'main.mjs']) {
  const child = spawn(process.execPath, args, {
    cwd: SIDECAR, stdio: ['ignore', 'pipe', 'pipe'],
    // A clean host-style environment: nothing inherited that could look like a host.
    env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '', ...env },
  });
  children.push(child);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  return { child, exited, output: () => out };
}

async function waitFor(fn, ms = 30_000) {
  const until = Date.now() + ms;
  for (;;) {
    try { if (await fn()) return; } catch { /* not up yet */ }
    if (Date.now() > until) throw new Error('timed out waiting for the sidecar');
    await new Promise((r) => setTimeout(r, 150));
  }
}

test('main.mjs on the real SidecarApp: course-free boot, token-checked POST, public GET assets only', { skip: skipHosted }, async () => {
  assert.equal(existsSync(join(SIDECAR, 'curriculum')), false, 'plugin sidecar must not bundle curriculum/');
  assert.equal(existsSync(join(SIDECAR, 'media')), false, 'plugin sidecar must not bundle media/');
  const data = mkdtempSync(join(tmpdir(), 'ls-host-'));
  temps.push(data);
  const port = await freePort();
  const token = 'host-ui-token-0123456789abcdef';
  const run = launch({
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9', ANTIGRAVITY_CSRF_TOKEN: 'csrf', ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
    ANTIGRAVITY_SIDECAR_UI_TOKEN: token, PLUGIN_DATA: data,
  });
  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(`${base}/styles.css`)).ok);
  const post = (path, body, headers = { 'X-Sidecar-Token': token }) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  // Public GET: the shell (variant marked server-side), assets, the SDK bridge.
  const shell = await fetch(`${base}/`);
  assert.equal(shell.status, 200);
  assert.match(shell.headers.get('content-type'), /^text\/html/);
  assert.match(await shell.text(), /data-view="studio"/);
  assert.match(await (await fetch(`${base}/companion`)).text(), /data-view="companion"/);
  assert.match((await fetch(`${base}/app.js`)).headers.get('content-type'), /javascript/);
  assert.match(await (await fetch(`${base}/preload.js`)).text(), /window\.sidecar/);

  // Learner data: POST with the UI token only.
  assert.equal((await post('/api/course', {}, {})).status, 401);
  assert.equal((await post('/api/course', {}, { 'X-Sidecar-Token': 'wrong' })).status, 401);
  assert.equal((await fetch(`${base}/api/course`)).status, 405);
  assert.equal((await fetch(`${base}/api/state/version`)).status, 405);
  const course = await post('/api/course', {});
  assert.equal(course.status, 200);
  assert.equal(course.headers.get('cache-control'), 'no-store');
  const body = await course.json();
  assert.equal(body.no_course_mounted, true);
  assert.equal(body.series_id, null);
  assert.deepEqual(body.roadmap, []);
  assert.equal(body.version, 0);
  assert.equal(body.host.bundled_series_id, null);
  assert.equal(body.host.course_source, 'none');

  // Course-scoped endpoints report no_course_mounted cleanly when empty.
  const noLec = await post('/api/lecture', { lecture_id: 'L01' });
  assert.equal(noLec.status, 409);
  assert.deepEqual(await noLec.json(), { error: 'no_course_mounted' });

  // Course catalog and concept graph: the bundled snapshot, enriched, POST only.
  for (const p of ['/api/catalog', '/api/catalog/source', '/api/concept-graph']) {
    assert.equal((await post(p, {}, {})).status, 401, p);
    assert.equal((await fetch(base + p)).status, 405, p);
  }
  const catalog = await (await post('/api/catalog', {})).json();
  assert.equal(catalog.source.mode, 'bundled');
  assert.ok(catalog.courses.length >= 3);
  const flagship = catalog.courses.find((c) => c.series_id === 'llm-research-engineer-2027');
  assert.deepEqual([flagship.git_url, flagship.learner.installed, flagship.learner.active], ['https://github.com/learning-studio-app/course-llm-research-engineer.git', false, false]);
  assert.equal(flagship.concept_graph_summary.concept_count, 71);
  const graph = await (await post('/api/concept-graph', { series_id: 'llm-research-engineer-2027' })).json();
  assert.deepEqual([graph.source, graph.nodes.length, graph.edges.length], ['catalog_preview', 71, 133]);
  const rejected = await post('/api/catalog/source', { catalog_url: 'http://example.com/catalog.json' });
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { error: 'invalid_catalog_url', detail: 'https_only' });
  for (const p of ['/catalog/catalog.json', '/catalog.json']) assert.equal((await fetch(base + p)).status, 404, p);
  for (const p of ['/main.mjs', '/lib/studio.mjs', '/learner_repo/state', '/.git/config', '/curriculum/course.json']) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
  // No media is bundled with the plugin.
  assert.equal((await fetch(`${base}/api/media?file=${encodeURIComponent('lecture_01/l01_jax_execution_pipeline.png')}`)).status, 404);
  assert.equal((await fetch(`${base}/api/media?file=${encodeURIComponent('../main.mjs')}`)).status, 404);

  run.child.kill('SIGTERM');
  await run.exited;
  assert.ok(!run.output().includes(token), 'the UI token is never logged');
});

test('main.mjs --standalone --curriculum-dir mounts the flagship course with media and ask flow', { skip: skipStandalone }, async () => {
  const data = mkdtempSync(join(tmpdir(), 'ls-standalone-'));
  temps.push(data);
  const port = await freePort();
  const run = launch({}, [
    'main.mjs',
    '--standalone',
    `--port=${port}`,
    `--data-dir=${data}`,
    `--curriculum-dir=${REPO_COURSE}`,
    '--series-id=llm-research-engineer-2027',
    '--no-git',
  ]);
  const base = `http://127.0.0.1:${port}`;
  let token = '';
  await waitFor(async () => {
    const m = run.output().match(/Studio:\s+http:\/\/127\.0\.0\.1:\d+\/\?token=([0-9a-f]+)/);
    if (!m) return false;
    token = m[1];
    return (await fetch(`${base}/styles.css`)).ok;
  });
  const post = (path, body, headers = { 'X-Sidecar-Token': token }) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  assert.equal((await post('/api/course', {}, {})).status, 401);
  const body = await (await post('/api/course', {})).json();
  assert.equal(body.host.mode, 'preview');
  assert.equal(body.series_id, 'llm-research-engineer-2027');
  assert.equal(body.roadmap.length, 24);
  assert.equal(body.version, 0);

  const asked = await post('/api/ask', {
    request_id: '11111111-2222-4333-8444-555555555555', lecture_id: 'L01',
    question_text: 'Wait, what is a Jacobian?', pin: { segment_id: 'L01.S09' },
  });
  assert.equal(asked.status, 200);
  const q = await asked.json();
  assert.equal(q.local.severity, 'moderate');
  assert.ok(q.prompt.startsWith('LEARNING_STUDIO_ASK_V1'));
  assert.ok(q.prompt.includes(join(data, 'learner_repo', 'inbox', `${q.question_id}.json`)));

  const missing = await post('/api/lecture', { lecture_id: 'L99' });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'unknown_lecture' });

  const graph = await (await post('/api/concept-graph', { series_id: 'llm-research-engineer-2027' })).json();
  assert.deepEqual([graph.source, graph.nodes.length, graph.edges.length, graph.stats.open_gaps], ['mounted', 71, 133, 1]);
  assert.equal(graph.nodes.find((n) => n.concept_id === 'math.jacobian').status, 'gap_open');

  const media = await post('/api/media', { file: 'lecture_01/l01_jax_execution_pipeline.png', series_id: 'llm-research-engineer-2027' });
  assert.equal(media.status, 200);
  assert.equal(media.headers.get('content-type'), 'image/png');
  assert.equal(media.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(`${base}/api/media?file=${encodeURIComponent('../main.mjs')}`)).status, 404);

  run.child.kill('SIGTERM');
  await run.exited;
  assert.ok(!run.output().includes('Jacobian'), 'learner text is never logged');
});

test('main.mjs refuses to serve without a UI token, and without a host', { skip: skipHosted }, async () => {
  const data = mkdtempSync(join(tmpdir(), 'ls-host-'));
  temps.push(data);
  const port = await freePort();
  const noToken = launch({
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9', ANTIGRAVITY_CSRF_TOKEN: 'csrf', ANTIGRAVITY_SIDECAR_WEB_PORT: String(port), PLUGIN_DATA: data,
  });
  assert.equal(await noToken.exited, 1);
  assert.match(noToken.output(), /ANTIGRAVITY_SIDECAR_UI_TOKEN is not set/);
  // A missing host never falls back to an unauthenticated preview.
  const noHost = launch({ ANTIGRAVITY_SIDECAR_WEB_PORT: String(port), PLUGIN_DATA: data });
  assert.equal(await noHost.exited, 1);
  assert.match(noHost.output(), /No host detected/);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
});
