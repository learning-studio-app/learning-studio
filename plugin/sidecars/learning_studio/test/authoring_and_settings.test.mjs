/**
 * @fileoverview Unit, Git, security and HTTP API tests for:
 *   - machine-local settings (`lib/settings.mjs`, `/api/settings/*`)
 *   - Ask agent/model selection (`studio.mjs`, `prompt.mjs`, `dev_host.mjs`)
 *   - course authoring, book-to-course, concept-graph review, parallel swarm
 *     approval, course evolution, fork/upstream remotes, local bare-repo push,
 *     and GitHub/GitLab PR-hint derivation (`lib/course_author.mjs`,
 *     `/api/author/*`, `/api/concept-graph`, `/api/catalog/graph`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CourseAuthor, derivePrHint, validateSlug } from '../lib/course_author.mjs';
import { DevHost, Response } from '../lib/dev_host.mjs';
import { gitVersion } from '../lib/git_repo.mjs';
import { parseContext } from '../lib/preview_tutor.mjs';
import { registerRoutes } from '../lib/routes.mjs';
import { DEFAULT_SETTINGS, SettingsStore, defaultSettings, validateAgentId } from '../lib/settings.mjs';
import { Workspace } from '../lib/workspace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures', 'curriculum');
const temps = [];
const open = [];
const hosts = [];

function tempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

function boot({
  dataRoot = tempDir('ls-auth-'),
  mode = 'test',
  useGit = true,
  now = () => Date.parse('2026-12-30T15:54:00Z'),
  author = {},
} = {}) {
  const w = new Workspace({
    dataRoot, mode, useGit, now, author,
    bundle: { seriesId: 'fixture-series', curriculumDir: FIXTURES, mediaDir: null, labsDir: null },
  });
  open.push(w);
  return { w, dataRoot, repo: join(dataRoot, 'learner_repo') };
}

async function startServer(provider, { onAgentMessage = null } = {}) {
  const publicDir = tempDir('ls-pub-');
  writeFileSync(join(publicDir, 'index.html'), '<!doctype html><html data-view="studio"></html>');
  writeFileSync(join(publicDir, 'app.js'), '');
  writeFileSync(join(publicDir, 'styles.css'), '');
  const token = 'test-token-0123456789abcdef';
  const host = new DevHost({ token, onAgentMessage });
  registerRoutes(host, provider, { Response, publicDir });
  await host.run();
  hosts.push(host);
  const base = `http://127.0.0.1:${host.port}`;
  const post = (path, body, headers = { 'X-Sidecar-Token': token }) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { host, base, token, post };
}

after(async () => {
  for (const h of hosts) await h.close();
  for (const w of open) w.close();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
}).trim();

function expectApi(fn, status, code) {
  assert.throws(fn, (e) => {
    assert.equal(e.code, code, `expected code ${code}, got ${e.code}`);
    assert.equal(e.status, status, `expected status ${status}, got ${e.status}`);
    return true;
  });
}

async function rejectsApi(fn, status, code) {
  await assert.rejects(fn, (e) => {
    assert.equal(e.code, code, `expected code ${code}, got ${e.code}`);
    assert.equal(e.status, status, `expected status ${status}, got ${e.status}`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test('settings: defaults, atomic persistence outside learner_repo, partial updates, restart', () => {
  const { w, dataRoot, repo } = boot();
  const initial = w.settings.get();
  assert.deepEqual(initial, { ok: true, settings: defaultSettings() });
  assert.equal(initial.settings.authoring.parallel_workers, 3);
  assert.equal(initial.settings.authoring.default_agent, '');
  assert.equal(initial.settings.authoring.auto_commit, true);
  assert.deepEqual(initial.settings.ask.agents, DEFAULT_SETTINGS.ask.agents);
  assert.equal(initial.settings.git.default_fork_remote, 'fork');
  assert.equal(existsSync(join(dataRoot, 'settings.json')), false);

  const updated = w.settings.update({
    settings: {
      authoring: { parallel_workers: 5, default_agent: '  pro  ' },
      ask: {
        default_agent: 'opus',
        agents: [
          { id: '', label: 'Host\t default\n' },
          { id: '  openai/gpt-4.1:mini  ', label: '  GPT 4.1 Mini  ' },
          { id: 'openai/gpt-4.1:mini', label: 'Duplicate ignored' },
          { id: 'claude_sonnet@2026', label: 'Claude Sonnet' },
        ],
      },
      git: { default_fork_remote: 'my-fork' },
    },
  });
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.settings, {
    authoring: { parallel_workers: 5, default_agent: 'pro', auto_commit: true },
    ask: {
      default_agent: 'opus',
      agents: [
        { id: '', label: 'Host default' },
        { id: 'openai/gpt-4.1:mini', label: 'GPT 4.1 Mini' },
        { id: 'claude_sonnet@2026', label: 'Claude Sonnet' },
      ],
    },
    git: { default_fork_remote: 'my-fork' },
  });

  const file = join(dataRoot, 'settings.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // Never inside learner_repo or tracked by Git.
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.ok(!git(repo, 'ls-files').includes('settings.json'));

  // Survives restart and preserves omitted fields on partial update.
  w.close();
  const again = boot({ dataRoot });
  assert.deepEqual(again.w.settings.read(), updated.settings);
  const partial = again.w.settings.update({ settings: { authoring: { auto_commit: false } } });
  assert.equal(partial.settings.authoring.parallel_workers, 5);
  assert.equal(partial.settings.authoring.auto_commit, false);
  assert.equal(partial.settings.git.default_fork_remote, 'my-fork');
});

test('settings: strict validation, corrupt fallback, symlink checks, symlinked dataRoot', () => {
  const dataRoot = tempDir('ls-set-val-');
  const store = new SettingsStore({ dataRoot });
  for (const bad of [0, 9, -1, 2.5, '3', null, true, NaN]) {
    expectApi(() => store.update({ settings: { authoring: { parallel_workers: bad } } }), 400, 'invalid_parallel_workers');
  }
  expectApi(() => store.update({ settings: { authoring: { auto_commit: 'yes' } } }), 400, 'invalid_auto_commit');
  expectApi(() => store.update({ settings: { api_key: 'sk-secret' } }), 400, 'unknown_field');
  expectApi(() => store.update({ settings: { authoring: { secret: 'nope' } } }), 400, 'unknown_field');
  expectApi(() => store.update({ settings: {}, extra: 1 }), 400, 'unknown_field');
  expectApi(() => store.update({ settings: 'bad' }), 400, 'invalid_settings');
  expectApi(() => store.get({ extra: 1 }), 400, 'unknown_field');

  const tooMany = Array.from({ length: 13 }, (_, i) => ({ id: `m${i}`, label: `Model ${i}` }));
  expectApi(() => store.update({ settings: { ask: { agents: tooMany } } }), 400, 'invalid_agents');
  expectApi(() => store.update({ settings: { ask: { agents: [{ id: 'a', label: 'A', secret: 1 }] } } }), 400, 'invalid_agents');
  expectApi(() => store.update({ settings: { ask: { agents: [{ id: 'bad agent', label: 'Bad' }] } } }), 400, 'invalid_agent');
  expectApi(() => store.update({ settings: { ask: { agents: [{ id: 'a'.repeat(65), label: 'Long' }] } } }), 400, 'invalid_agent');
  expectApi(() => store.update({ settings: { ask: { agents: [{ id: 'a', label: '   ' }] } } }), 400, 'invalid_agent_label');
  expectApi(() => store.update({ settings: { ask: { agents: [{ id: 'a', label: 'x'.repeat(81) }] } } }), 400, 'invalid_agent_label');

  for (const badRemote of ['', '-flag', 'a/b', 'a..b', 'bad remote', 'x'.repeat(33)]) {
    expectApi(() => store.update({ settings: { git: { default_fork_remote: badRemote } } }), 400, 'invalid_remote_name');
  }
  assert.equal(validateAgentId('  pro  '), 'pro');
  assert.equal(validateAgentId(undefined), '');
  expectApi(() => validateAgentId('bad$id'), 400, 'invalid_agent');

  // Corrupt JSON on disk falls back cleanly to defaults.
  writeFileSync(join(dataRoot, 'settings.json'), '{not-json');
  assert.deepEqual(store.read(), defaultSettings());

  // Symlinked settings.json is refused on both read and write.
  const outside = join(tempDir('ls-outside-'), 'target.json');
  writeFileSync(outside, '{}');
  rmSync(join(dataRoot, 'settings.json'));
  symlinkSync(outside, join(dataRoot, 'settings.json'));
  expectApi(() => store.read(), 503, 'storage_unavailable');
  expectApi(() => store.update({ settings: { authoring: { parallel_workers: 4 } } }), 503, 'storage_unavailable');

  // A symlinked dataRoot itself is allowed (e.g. host-provided data symlink).
  const realRoot = tempDir('ls-real-root-');
  const linkRoot = join(tempDir('ls-link-parent-'), 'data-link');
  symlinkSync(realRoot, linkRoot);
  const linked = new SettingsStore({ dataRoot: linkRoot });
  linked.update({ settings: { authoring: { parallel_workers: 6 } } });
  assert.equal(linked.read().authoring.parallel_workers, 6);

  // Missing dataRoot and lost lock.
  const none = new SettingsStore({ dataRoot: null });
  assert.deepEqual(none.read(), defaultSettings());
  expectApi(() => none.update({ settings: {} }), 503, 'storage_unavailable');
  const staleLock = new SettingsStore({ dataRoot: realRoot, lock: { held: false } });
  expectApi(() => staleLock.update({ settings: {} }), 503, 'storage_unavailable');
});

// ---------------------------------------------------------------------------
// Ask agent / model selection & DevHost
// ---------------------------------------------------------------------------

test('ask: agent and start_new_chat persisted, emitted in prompt header, validated', async () => {
  const { w, repo } = boot();
  const studio = w.studio();

  // Without agent: unchanged 5-line prompt and no requested_agent marker.
  const plain = studio.ask({
    request_id: randomUUID(), lecture_id: 'L01', question_text: 'What is a Jacobian?',
    pin: { segment_id: 'L01.S03' },
  });
  assert.equal(plain.agent, '');
  assert.equal(plain.start_new_chat, undefined);
  assert.equal(plain.prompt.split('\n').length, 5);
  assert.ok(!plain.prompt.includes('requested_agent'));

  // With agent + start_new_chat: trimmed, stored, returned, emitted in header and CONTEXT_JSON.
  const reqId = randomUUID();
  const chosen = studio.ask({
    request_id: reqId, lecture_id: 'L01', question_text: 'What is a Jacobian?',
    pin: { segment_id: 'L01.S03' }, agent: '  opus  ', start_new_chat: true,
  });
  assert.equal(chosen.agent, 'opus');
  assert.equal(chosen.start_new_chat, true);
  const header = chosen.prompt.slice(0, chosen.prompt.indexOf('CONTEXT_JSON:'));
  assert.ok(header.includes('LEARNING_STUDIO_ASK_V1'));
  assert.ok(header.includes('requested_agent'));
  assert.ok(header.includes('opus'));
  const ctx = parseContext(chosen.prompt);
  assert.equal(ctx.requested_agent, 'opus');

  const state = JSON.parse(readFileSync(join(repo, 'state', 'fixture-series', 'learner_state.json'), 'utf8'));
  assert.equal(state.questions[chosen.question_id].agent, 'opus');
  assert.equal(studio.gaps({}).audit.find((r) => r.question_id === chosen.question_id).agent, 'opus');

  // Idempotent replay vs conflict on changed agent.
  const replay = studio.ask({
    request_id: reqId, lecture_id: 'L01', question_text: 'What is a Jacobian?',
    pin: { segment_id: 'L01.S03' }, agent: 'opus', start_new_chat: false,
  });
  assert.equal(replay.question_id, chosen.question_id);
  expectApi(() => studio.ask({
    request_id: reqId, lecture_id: 'L01', question_text: 'What is a Jacobian?',
    pin: { segment_id: 'L01.S03' }, agent: 'flash',
  }), 409, 'request_id_conflict');

  // Validation errors.
  for (const bad of ['bad space', 'bad;cmd', 'x'.repeat(65), 42]) {
    expectApi(() => studio.ask({
      request_id: randomUUID(), lecture_id: 'L01', question_text: 'Hi',
      pin: { segment_id: null }, agent: bad,
    }), 400, 'invalid_agent');
  }
  expectApi(() => studio.ask({
    request_id: randomUUID(), lecture_id: 'L01', question_text: 'Hi',
    pin: { segment_id: null }, start_new_chat: 'yes',
  }), 400, 'invalid_start_new_chat');

  // DevHost passes model & title through /_sidecar/new-conversation.
  const received = [];
  const { post, host } = await startServer(w, { onAgentMessage: (m) => received.push(m) });
  const res = await post('/_sidecar/new-conversation', { message: chosen.prompt, title: 'Jacobian help', model: ' opus ' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.response.newConversation, { conversationId: 'preview-1', model: 'opus', title: 'Jacobian help' });
  assert.equal(received.length, 1);
  assert.deepEqual([received[0].model, received[0].title], ['opus', 'Jacobian help']);
  assert.equal(host.conversations.get('preview-1').model, 'opus');
  const meta = await (await post('/_sidecar/get-conversation-metadata', { conversationId: 'preview-1' })).json();
  assert.equal(meta.response.metadata.model, 'opus');
  assert.equal((await post('/_sidecar/new-conversation', { message: 'x', model: 'bad model!' })).status, 400);
});

// ---------------------------------------------------------------------------
// Course authoring lifecycle: create, mount, review, approve, evolve, push
// ---------------------------------------------------------------------------

test('author: create course draft, mount immediately, reload edits, comment & swarm approve', async () => {
  assert.ok(gitVersion(), 'git must be available');
  const { w, dataRoot, repo } = boot();
  const learnerHead = git(repo, 'rev-parse', 'HEAD');
  const { post } = await startServer(w);

  // Empty list initially; bundled series has authoring: null on both graph routes.
  assert.deepEqual(await (await post('/api/author/list', {})).json(), { ok: true, drafts: [] });
  const gBase1 = await (await post('/api/concept-graph', { series_id: 'fixture-series' })).json();
  const gBase2 = await (await post('/api/catalog/graph', { series_id: 'fixture-series' })).json();
  assert.equal(gBase1.authoring, null);
  assert.equal(gBase2.authoring, null);

  // Create a book-backed course.
  const createRes = await post('/api/author/create', {
    slug: 'distributed-systems-101',
    title: 'Distributed Systems 101',
    learning_objective: 'Build and reason about fault-tolerant consensus systems.',
    topics: ['Logical Clocks', 'Raft Consensus', 'Linearizability'],
    seed_urls: ['https://raft.github.io/raft.pdf'],
    books: [{
      title: 'Designing Data-Intensive Applications',
      authors: 'Martin Kleppmann',
      source: 'ISBN 978-1449373320',
      chapters: 'Ch 5, Ch 8, Ch 9',
    }],
    parallel_workers: 4,
    remote_url: 'https://github.com/alice/distributed-systems-101.git',
    agent: 'pro',
  });
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  assert.equal(created.ok, true);
  assert.equal(created.agent, 'pro');
  assert.equal(created.title, 'Create course: Distributed Systems 101');
  assert.equal(created.draft.schema_version, 1);
  assert.equal(created.draft.series_id, 'distributed-systems-101');
  assert.equal(created.draft.mode, 'create');
  assert.equal(created.draft.stage, 'explore');
  assert.equal(created.draft.parallel_workers, 4);
  assert.equal(created.draft.branch, 'main');
  assert.deepEqual(created.draft.remotes, {
    origin: 'https://github.com/alice/distributed-systems-101.git',
    upstream: null,
  });
  assert.equal(created.draft.books.length, 1);
  assert.equal(created.draft.books[0].authors, 'Martin Kleppmann');

  const draftRepo = join(dataRoot, 'authored_courses', 'distributed-systems-101');
  assert.ok(existsSync(join(draftRepo, '.git')));
  assert.ok(existsSync(join(draftRepo, 'course.json')));
  assert.ok(existsSync(join(draftRepo, 'concept_graph.json')));
  assert.ok(existsSync(join(draftRepo, 'source_catalog.json')));
  assert.ok(lstatSync(join(draftRepo, 'lectures')).isDirectory());
  assert.ok(existsSync(join(draftRepo, 'authoring', 'draft.json')));
  assert.equal(git(draftRepo, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(git(draftRepo, 'status', '--porcelain'), '');
  assert.equal(git(draftRepo, 'remote', 'get-url', 'origin'), 'https://github.com/alice/distributed-systems-101.git');
  // Learner repo stays completely untouched!
  assert.equal(git(repo, 'rev-parse', 'HEAD'), learnerHead);
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all'), '');

  const srcCatalog = JSON.parse(readFileSync(join(draftRepo, 'source_catalog.json'), 'utf8'));
  assert.equal(srcCatalog.counts.total, 2);
  assert.equal(srcCatalog.counts.book, 1);
  assert.equal(srcCatalog.counts.doc, 1);

  // Prompt checks.
  assert.ok(created.prompt.startsWith('LEARNING_STUDIO_AUTHOR_V1'));
  assert.ok(created.prompt.includes('skills/course-author/SKILL.md'));
  assert.ok(created.prompt.includes('skills/book-to-course/SKILL.md'));
  assert.ok(created.prompt.includes(draftRepo));
  assert.ok(created.prompt.includes('parallel_workers=4'));
  assert.ok(created.prompt.includes('requested_agent: pro'));
  assert.ok(created.prompt.includes('Designing Data-Intensive Applications'));
  assert.ok(created.prompt.includes('https://raft.github.io/raft.pdf'));

  // Immediately visible via /api/course, /api/concept-graph, /api/catalog/graph, /api/catalog, /api/repo/status.
  const course = await (await post('/api/course', {})).json();
  assert.equal(course.series_id, 'distributed-systems-101');
  assert.equal(course.host.course_source, 'authored');
  assert.equal(course.concept_graph.concepts.length, 3);
  const g1 = await (await post('/api/concept-graph', { series_id: 'distributed-systems-101' })).json();
  const g2 = await (await post('/api/catalog/graph', { series_id: 'distributed-systems-101' })).json();
  assert.equal(g1.authoring.series_id, 'distributed-systems-101');
  assert.equal(g2.authoring.stage, 'explore');
  assert.ok(!JSON.stringify(g1).includes(tmpdir()), 'concept-graph must never leak local paths');
  const catalog = await (await post('/api/catalog', {})).json();
  assert.ok(catalog.courses.some((c) => c.series_id === 'distributed-systems-101' && c.learner.active));
  const st = await (await post('/api/repo/status', {})).json();
  assert.ok(st.series.some((s) => s.series_id === 'distributed-systems-101' && s.source === 'authored' && s.authored));

  // Simulate agent editing concept_graph.json: /api/course picks it up automatically.
  const cgPath = join(draftRepo, 'concept_graph.json');
  const cg = JSON.parse(readFileSync(cgPath, 'utf8'));
  cg.concepts.push({
    concept_id: 'core.paxos', title: 'Paxos', tier: 2, prerequisites: ['core.logical_clocks'],
    dependents: [], taught_in: null, keywords: ['paxos'],
    remedial_bridge_summary: '', remedial_resources: [], remedial_pop_questions: [],
  });
  writeFileSync(cgPath, `${JSON.stringify(cg, null, 2)}\n`);
  const reloaded = await (await post('/api/course', {})).json();
  assert.equal(reloaded.concept_graph.concepts.length, 4);

  // Create without books omits book-to-course skill citation.
  const noBooks = await (await post('/api/author/create', {
    slug: 'tiny-compilers', title: 'Tiny Compilers', learning_objective: 'Write a parser.',
  })).json();
  assert.ok(noBooks.prompt.includes('skills/course-author/SKILL.md'));
  assert.ok(!noBooks.prompt.includes('skills/book-to-course/SKILL.md'));

  // Comment / graph review.
  const commentRes = await post('/api/author/comment', {
    series_id: 'distributed-systems-101',
    concept_id: 'core.raft_consensus',
    comment: 'Add log compaction and joint consensus — secret note xyzzy.',
    additional_urls: ['https://lamport.azurewebsites.net/pubs/time-clocks.pdf'],
    books: [],
    agent: 'flash',
  });
  assert.equal(commentRes.status, 200);
  const commented = await commentRes.json();
  assert.equal(commented.draft.stage, 'graph_review');
  assert.equal(commented.draft.graph_comments.length, 1);
  assert.match(commented.draft.graph_comments[0].id, /^C-[0-9a-f]{12}$/);
  assert.equal(commented.draft.graph_comments[0].concept_id, 'core.raft_consensus');
  assert.ok(commented.prompt.startsWith('LEARNING_STUDIO_GRAPH_REVIEW_V1'));
  assert.ok(commented.prompt.includes('concept_graph.json'));
  assert.ok(commented.prompt.includes('course.json'));
  assert.ok(!git(draftRepo, 'log', '-1', '--format=%B').includes('xyzzy'), 'no learner comment text in commit message');

  // Approve: falls back to settings.authoring.parallel_workers when omitted.
  await post('/api/settings/update', { settings: { authoring: { parallel_workers: 6 } } });
  const approveRes = await post('/api/author/approve', { series_id: 'distributed-systems-101' });
  assert.equal(approveRes.status, 200);
  const approved = await approveRes.json();
  assert.equal(approved.draft.stage, 'approved');
  assert.equal(approved.draft.parallel_workers, 6);
  assert.ok(approved.prompt.startsWith('LEARNING_STUDIO_BUILD_SWARM_V1'));
  assert.ok(approved.prompt.includes('6 workers at a time'));
  assert.ok(approved.prompt.includes('parallel_workers=6'));
  assert.ok(approved.prompt.includes('origin'));
  assert.equal(git(draftRepo, 'status', '--porcelain', '--', 'authoring/draft.json'), '');

  // Switching series and restarting preserves authored course selection.
  await post('/api/repo/series/select', { series_id: 'distributed-systems-101' });
  assert.equal((await (await post('/api/course', {})).json()).series_id, 'distributed-systems-101');
  await post('/api/repo/series/select', { series_id: 'fixture-series' });
  assert.equal((await (await post('/api/course', {})).json()).series_id, 'fixture-series');
  await post('/api/repo/series/select', { series_id: 'distributed-systems-101' });
  w.close();
  const restarted = boot({ dataRoot });
  assert.equal(restarted.w.activeSeriesId, 'distributed-systems-101');
  assert.equal(restarted.w.studio().course().host.course_source, 'authored');

  // Collisions & invalid slugs/URLs.
  assert.equal(validateSlug('ab'), 'ab');
  for (const bad of ['', 'a', 'UPPER', 'has_underscore', '-lead', 'a'.repeat(50), '../x', 'inbox', 'git']) {
    expectApi(() => validateSlug(bad), 400, 'invalid_slug');
  }
  expectApi(() => restarted.w.author.create({ slug: 'distributed-systems-101', title: 'Dup' }), 409, 'course_exists');
  expectApi(() => restarted.w.author.create({ slug: 'fixture-series', title: 'Collides with base' }), 409, 'course_exists');
  expectApi(() => restarted.w.author.create({ slug: 'ok-slug', title: '' }), 400, 'invalid_title');
  expectApi(() => restarted.w.author.create({ slug: 'ok-slug', title: 'T', seed_urls: ['http://example.com'] }), 400, 'invalid_seed_url');
  expectApi(() => restarted.w.author.create({ slug: 'ok-slug', title: 'T', seed_urls: ['https://u:p@example.com/a'] }), 400, 'invalid_seed_url');
  expectApi(() => restarted.w.author.create({ slug: 'ok-slug', title: 'T', remote_url: 'file:///tmp/x' }), 400, 'invalid_git_url');
  expectApi(() => restarted.w.author.create({ slug: 'ok-slug', title: 'T', books: [{ title: '' }] }), 400, 'invalid_books');
  expectApi(() => restarted.w.author.create({ slug: 'ok-slug', title: 'T', books: [{ title: 'B', source: 'javascript:alert(1)' }] }), 400, 'invalid_books');
  expectApi(() => restarted.w.author.approve({ series_id: 'distributed-systems-101', parallel_workers: 9 }), 400, 'invalid_parallel_workers');
  expectApi(() => restarted.w.author.approve({ series_id: 'no-such-draft' }), 404, 'unknown_draft');

  // auto_commit: false writes draft.json without committing.
  restarted.w.settings.update({ settings: { authoring: { auto_commit: false } } });
  const beforeCount = Number(git(draftRepo, 'rev-list', '--count', 'HEAD'));
  restarted.w.author.comment({ series_id: 'distributed-systems-101', comment: 'Uncommitted check' });
  assert.equal(Number(git(draftRepo, 'rev-list', '--count', 'HEAD')), beforeCount);
  assert.ok(git(draftRepo, 'status', '--porcelain', '--', 'authoring/draft.json').length > 0);
});

test('author: evolve creates contribution branch, preserves upstream, rejects bad remotes, pushes to bare repo', async () => {
  const { w, dataRoot, repo } = boot({ author: { allowLocalRemotes: true } });
  // Simulate a parent HTTPS URL on the mounted fixture-series submodule in .gitmodules
  // (while keeping the actual submodule checkout local).
  git(repo, 'config', '-f', '.gitmodules', 'submodule.courses/fixture-series.url', 'https://github.com/org/llm-course.git');
  const { post } = await startServer(w);

  const evolveRes = await post('/api/author/evolve', {
    series_id: 'fixture-series',
    request: 'Add mixture of experts routing and load balancing',
    topics: ['MoE Routing', 'Aux-Free Load Balancing'],
    books: [{ title: 'Systems for ML', authors: 'V. Janapa Reddi', source: 'https://mlsysbook.ai/', chapters: 'Ch 11' }],
    target_lectures: ['L04', 'L05'],
    fork_url: 'https://github.com/alice/llm-course.git',
    agent: 'pro',
  });
  assert.equal(evolveRes.status, 200);
  const evolved = await evolveRes.json();
  assert.equal(evolved.ok, true);
  assert.equal(evolved.draft.mode, 'evolve');
  assert.equal(evolved.branch, 'course-edit/moe-routing-20261230-1554');
  assert.equal(evolved.draft.branch, evolved.branch);
  assert.deepEqual(evolved.draft.remotes, {
    origin: 'https://github.com/alice/llm-course.git',
    upstream: 'https://github.com/org/llm-course.git',
  });
  assert.ok(evolved.prompt.startsWith('LEARNING_STUDIO_EVOLVE_V1'));
  assert.ok(evolved.prompt.includes('skills/course-evolve/SKILL.md'));
  assert.ok(evolved.prompt.includes('skills/book-to-course/SKILL.md'));
  assert.ok(evolved.prompt.includes(evolved.branch));

  const evRepo = join(dataRoot, 'authored_courses', 'fixture-series');
  assert.equal(git(evRepo, 'symbolic-ref', '--short', 'HEAD'), evolved.branch);
  assert.equal(git(evRepo, 'remote', 'get-url', 'upstream'), 'https://github.com/org/llm-course.git');
  assert.equal(git(evRepo, 'remote', 'get-url', 'origin'), 'https://github.com/alice/llm-course.git');
  assert.equal(git(evRepo, 'status', '--porcelain'), '');
  const evReq = JSON.parse(readFileSync(join(evRepo, 'authoring', 'evolution_request.json'), 'utf8'));
  assert.deepEqual(evReq.target_lectures, ['L04', 'L05']);
  assert.equal(evReq.branch, evolved.branch);
  // Active studio reloaded onto the evolved repo.
  assert.equal(w.studio().course().host.course_source, 'authored');

  // Second evolve in the same minute allocates a -2 branch and keeps upstream.
  const ev2 = await (await post('/api/author/evolve', {
    series_id: 'fixture-series',
    request: 'Add another MoE exercise',
    topics: ['MoE Routing'],
  })).json();
  assert.equal(ev2.branch, 'course-edit/moe-routing-20261230-1554-2');
  assert.equal(git(evRepo, 'remote', 'get-url', 'upstream'), 'https://github.com/org/llm-course.git');

  // Remotes validation: rejects file/ssh/http/creds without clobbering existing remotes.
  for (const bad of [
    'file:///tmp/bare.git', 'ssh://git@github.com/a/b.git', 'git@github.com:a/b.git',
    'http://github.com/a/b.git', 'https://tok:x@github.com/a/b.git',
    'https://github.com/a/b.git?x=1', 'https://github.com/a/../b.git', 'ext::sh -c id',
  ]) {
    const r = await post('/api/author/remotes', { series_id: 'fixture-series', origin_url: bad });
    assert.equal(r.status, 400, bad);
    assert.equal((await r.json()).error, 'invalid_git_url');
  }
  assert.equal(git(evRepo, 'remote', 'get-url', 'origin'), 'https://github.com/alice/llm-course.git');

  // Update remotes to valid GitHub URLs, then swap origin in .git/config to a local bare repo
  // (mimicking a real Git push) while keeping draft.remotes HTTPS URLs to exercise pr_hint.
  const bare = join(tempDir('ls-bare-'), 'fork.git');
  git(tmpdir(), 'init', '--bare', '-b', 'main', bare);
  git(evRepo, 'remote', 'set-url', 'origin', bare);
  const localHead = git(evRepo, 'rev-parse', 'HEAD');

  // Default strict CourseAuthor (allowLocalRemotes: false) refuses the local bare path!
  const strict = new CourseAuthor({ dataRoot, settings: w.settings });
  await rejectsApi(() => strict.push({ series_id: 'fixture-series', remote: 'origin', branch: ev2.branch }), 400, 'invalid_git_url');
  await rejectsApi(() => strict.push({ series_id: 'fixture-series', remote: 'missing' }), 409, 'no_remote');
  await rejectsApi(() => strict.push({ series_id: 'fixture-series', remote: 'origin', branch: 'no-such-branch' }), 404, 'unknown_branch');
  await rejectsApi(() => strict.push({ series_id: 'fixture-series', remote: '-bad' }), 400, 'invalid_remote_name');
  await rejectsApi(() => strict.push({ series_id: 'fixture-series', branch: '../bad' }), 400, 'invalid_branch');

  // With allowLocalRemotes: true, real push succeeds and lands exact SHA in bare repo.
  const pushRes = await post('/api/author/push', {
    series_id: 'fixture-series', remote: 'origin', branch: ev2.branch,
  });
  assert.equal(pushRes.status, 200);
  const pushed = await pushRes.json();
  assert.equal(pushed.ok, true);
  assert.equal(pushed.remote, 'origin');
  assert.equal(pushed.branch, ev2.branch);
  assert.equal(
    pushed.pr_hint,
    `https://github.com/org/llm-course/compare/main...alice:${encodeURIComponent(ev2.branch)}?expand=1`);
  assert.equal(git(tmpdir(), '--git-dir', bare, 'rev-parse', `refs/heads/${ev2.branch}`), localHead);

  // Concept graph still does not leak the bare repo path.
  const gAfter = await (await post('/api/concept-graph', { series_id: 'fixture-series' })).json();
  assert.equal(gAfter.authoring.mode, 'evolve');
  assert.ok(!JSON.stringify(gAfter).includes(tmpdir()));

  // Clearing a remote removes it from Git and draft.json.
  const cleared = await (await post('/api/author/remotes', { series_id: 'fixture-series', upstream_url: '' })).json();
  assert.equal(cleared.remotes.upstream, null);
  assert.throws(() => git(evRepo, 'remote', 'get-url', 'upstream'));

  // Validation on evolve.
  assert.equal((await post('/api/author/evolve', { series_id: 'does-not-exist', request: 'x' })).status, 404);
  assert.equal((await post('/api/author/evolve', { series_id: 'fixture-series', request: 'x', target_lectures: ['L999'] })).status, 400);
});

test('author: derivePrHint handles GitHub, GitLab, forks, renames and non-matching hosts', () => {
  assert.equal(
    derivePrHint({
      originUrl: 'https://github.com/alice/course.git',
      upstreamUrl: 'https://github.com/org/course.git',
      branch: 'course-edit/moe-1',
    }),
    'https://github.com/org/course/compare/main...alice:course-edit%2Fmoe-1?expand=1');
  assert.equal(
    derivePrHint({
      originUrl: 'https://github.com/alice/my-fork.git',
      upstreamUrl: 'https://github.com/org/course.git',
      branch: 'feat/x',
    }),
    'https://github.com/org/course/compare/main...alice:my-fork:feat%2Fx?expand=1');
  assert.equal(
    derivePrHint({
      originUrl: 'https://github.com/org/course.git',
      upstreamUrl: null,
      branch: 'feat/x',
    }),
    'https://github.com/org/course/compare/main...feat%2Fx?expand=1');
  assert.equal(
    derivePrHint({ originUrl: 'https://github.com/org/course.git', branch: 'main' }),
    null);
  assert.equal(
    derivePrHint({
      originUrl: 'https://gitlab.com/alice/group/course.git',
      upstreamUrl: 'https://gitlab.com/org/course.git',
      branch: 'course-edit/a',
    }),
    'https://gitlab.com/alice/group/course/-/merge_requests/new?merge_request%5Bsource_branch%5D=course-edit%2Fa&merge_request%5Btarget_branch%5D=main');
  assert.equal(
    derivePrHint({
      originUrl: 'https://gitlab.com/org/sub/course.git',
      branch: 'course-edit/a',
    }),
    'https://gitlab.com/org/sub/course/-/compare/main...course-edit%2Fa');
  assert.equal(
    derivePrHint({
      originUrl: 'https://github.com/alice/course.git',
      upstreamUrl: 'https://gitlab.com/org/course.git',
      branch: 'feat/x',
    }),
    null);
  assert.equal(
    derivePrHint({ originUrl: 'https://codeberg.org/alice/course.git', branch: 'feat/x' }),
    null);
  assert.equal(
    derivePrHint({ originUrl: 'file:///tmp/repo', branch: 'feat/x' }),
    null);
});

test('author: evolve works in useGit:false fallback and enforces symlink + HTTP auth checks', async () => {
  const { w, dataRoot } = boot({ useGit: false });
  const ev = w.author.evolve({ series_id: 'fixture-series', request: 'Add glossary' });
  assert.equal(ev.ok, true);
  assert.ok(existsSync(join(dataRoot, 'authored_courses', 'fixture-series', '.git')));
  assert.equal(w.studio().course().host.course_source, 'authored');

  // Create + switch back to bundled when useGit is false.
  w.author.create({ slug: 'side-course', title: 'Side Course' });
  assert.equal(w.activeSeriesId, 'side-course');
  w.repo.selectSeries({ series_id: 'fixture-series' });
  assert.equal(w.activeSeriesId, 'fixture-series');

  // Symlinked authored_courses root is refused.
  const symData = tempDir('ls-sym-');
  const outside = tempDir('ls-sym-out-');
  symlinkSync(outside, join(symData, 'authored_courses'));
  const symAuthor = new CourseAuthor({ dataRoot: symData });
  expectApi(() => symAuthor.list(), 503, 'storage_unavailable');
  expectApi(() => symAuthor.create({ slug: 'escape-test', title: 'Escape' }), 503, 'storage_unavailable');

  // HTTP surface: provider without settings/author returns 503; prototype pollution blocked.
  const bare = await startServer({ studio: () => w.studio() });
  assert.equal((await bare.post('/api/settings/get', {})).status, 503);
  assert.equal((await bare.post('/api/author/list', {})).status, 503);
  const full = await startServer(w);
  const proto = await fetch(`${full.base}/api/author/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': full.token },
    body: '{"__proto__":{"slug":"pwned","title":"Pwned"}}',
  });
  assert.equal(proto.status, 400);
});
