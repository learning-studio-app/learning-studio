/**
 * @fileoverview Syncing two devices that both went on: two clones of one private
 * repository (a local bare remote), in either order.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadCurriculum } from '../lib/curriculum_loader.mjs';
import { GitRepo, gitVersion, isLearnerPath } from '../lib/git_repo.mjs';
import { resolver } from '../lib/sync_merge.mjs';
import { sync as coreSync } from '../vendor/core/index.mjs';
import { Workspace } from '../lib/workspace.mjs';

const CURRICULUM = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'curriculum');
const skip = gitVersion() ? false : 'git is not installed';
const temps = [];
const open = [];

after(() => {
  for (const w of open) w.close();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const tempDir = (prefix = 'ls-merge-') => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
const commit = (repo, message = 'by hand') => {
  git(repo, 'add', '--all');
  git(repo, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-qm', message);
};
const put = (repo, path, text) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};

let clock = Date.parse('2027-02-01T09:00:00Z');
const later = (ms = 60_000) => (clock += ms);

function boot(dataRoot = tempDir()) {
  const w = new Workspace({
    dataRoot, mode: 'test', now: () => clock,
    bundle: { seriesId: 'fixture-series', curriculumDir: CURRICULUM, mediaDir: null, labsDir: null },
  });
  open.push(w);
  return { w, dataRoot, repo: join(dataRoot, 'learner_repo') };
}

/** Two devices that last agreed after `before` ran on the first. */
async function pair(before = () => {}) {
  const remote = join(tempDir('ls-merge-remote-'), 'private.git');
  git(tmpdir(), 'init', '-q', '--bare', '-b', 'main', remote);
  const a = boot();
  before(a);
  git(a.repo, 'remote', 'add', 'origin', remote);
  await a.w.repo.sync({ push: true });
  const b = boot();
  git(b.repo, 'remote', 'add', 'origin', remote);
  await b.w.repo.sync({ push: false });
  return { a, b, remote };
}

const sync = async (device) => {
  later();
  return (await device.w.repo.sync({ push: true })).sync;
};

/** Both send what they have and end up the same, whichever goes first. */
async function converge(first, second) {
  await sync(first);
  await sync(second);
  await sync(first);
  assert.equal(git(first.repo, 'rev-parse', 'HEAD'), git(second.repo, 'rev-parse', 'HEAD'));
  assert.equal(git(first.repo, 'status', '--porcelain'), '');
  assert.equal(git(second.repo, 'status', '--porcelain'), '');
}

function answer({ w }, n, right = true) {
  later();
  const { curriculum } = w.studio();
  const quiz = curriculum.lecture('L01').quizzes[n];
  const key = curriculum.quizKey('L01', quiz.quiz_id);
  w.studio().quizSubmit({
    attempt_id: randomUUID(), lecture_id: 'L01', quiz_id: quiz.quiz_id,
    ...(key.type === 'numeric' ? { answer: key.answer + (right ? 0 : 99) }
      : { answer_index: right ? key.answer_index : (key.answer_index + 1) % quiz.choices.length }),
    confidence: 'high',
  });
}

const stateOf = ({ repo }) => JSON.parse(readFileSync(join(repo, 'state', 'fixture-series', 'learner_state.json'), 'utf8'));
const journalOf = ({ repo }) => readFileSync(join(repo, 'state', 'fixture-series', 'gap_journal.jsonl'), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l));

for (const order of ['a first', 'b first']) {
  const sides = ({ a, b }) => (order === 'a first' ? [a, b] : [b, a]);

  test(`answers and questions on both devices are all there (${order})`, { skip }, async () => {
    const devices = await pair();
    const { a, b } = devices;
    answer(a, 0, false);
    later(86_400_000);
    answer(b, 1);
    later();
    b.w.studio().ask({ request_id: randomUUID(), lecture_id: 'L01', question_text: 'what is a jacobian?', pin: { segment_id: 'L01.S03' } });
    await converge(...sides(devices));
    const journal = journalOf(a);
    assert.equal(journal.filter((e) => e.type === 'quiz_answered').length, 2);
    assert.deepEqual(journal.map((e) => e.seq), journal.map((_, i) => i + 1));
    const state = stateOf(a);
    assert.equal(Object.keys(state.lecture_progress.L01.quizzes).length, 2);
    assert.equal(Object.keys(state.questions).length, 1);
    assert.equal(state.counters.next_event_seq, journal.at(-1).seq + 1);
    assert.equal(b.w.studio().diagnostics.storage, 'ok');
    // The device carries on.
    answer(b, 0);
    assert.equal(journalOf(b).filter((e) => e.type === 'quiz_answered').length, 3);
  });

  test(`a concept answered on both is as if answered on one (${order})`, { skip }, async () => {
    const devices = await pair();
    const { a, b } = devices;
    const alone = boot();
    const at = clock;
    answer(alone, 0, false);
    later(86_400_000);
    answer(alone, 0, true);
    clock = at;
    answer(a, 0, false);
    later(86_400_000);
    answer(b, 0, true);
    await converge(...sides(devices));
    const concept = a.w.studio().curriculum.lecture('L01').quizzes[0].concept_ids[0];
    const of = (d) => {
      const e = stateOf(d).concept_mastery[concept];
      return [e.mastery, e.evidence_count, e.consecutive_correct];
    };
    assert.deepEqual(of(a), of(alone));
  });

  test(`older notes both devices changed are both kept, and a deletion stays (${order})`, { skip }, async () => {
    const path = 'notes/standalone.jsonl';
    const line = (id, body, at) => JSON.stringify({
      note_id: id, scope: 'standalone', title: 'n', body_md: body, created_at: '2027-01-01T09:00:00.000Z', updated_at: at,
    });
    const [kept, gone, revived] = ['N-mzl29ew0-00000001', 'N-mzl29ew0-00000002', 'N-mzl29ew0-00000003'];
    const first = [kept, gone, revived].map((id) => line(id, 'first', '2027-01-01T09:00:00.000Z'));
    const devices = await pair((d) => { put(d.repo, path, `${first.join('\n')}\n`); commit(d.repo); });
    const { a, b } = devices;
    put(a.repo, path, `${line(kept, 'on A', '2027-01-02T09:00:00.000Z')}\n${first[1]}\n`);
    commit(a.repo);
    put(b.repo, path, `${line(kept, 'on B', '2027-01-03T09:00:00.000Z')}\n${line(revived, 'edited on B', '2027-01-03T09:00:00.000Z')}\n`);
    commit(b.repo);
    await converge(...sides(devices));
    for (const d of [a, b]) {
      const notes = d.w.notes.list().notes;
      assert.deepEqual(notes.map((n) => n.body_md).sort(), ['edited on B', 'on A', 'on B']);
      assert.equal(notes.filter((n) => n.title === 'n (from another device)').length, 1);
    }
  });

  test(`an erased topic stays erased when a stale device syncs (${order})`, { skip }, async () => {
    const devices = await pair((d) => { answer(d, 0, false); d.w.knowledge.overview({}); });
    const { a, b } = devices;
    const events = (d) => d.w.knowledge.overview({}).subjects.flatMap((s) => s.topics).map((t) => t.topic_id);
    const [topic] = events(a);
    assert.ok(topic);
    later();
    a.w.knowledge.erase({ topic_id: topic });
    b.w.knowledge.overview({});
    b.w.notes.create({ title: 'stale', body_md: 'still here' });
    await converge(...sides(devices));
    for (const d of [a, b]) assert.ok(!events(d).includes(topic), 'erased');
  });
}

test('what cannot be merged is set aside in local/ and reported', { skip }, async () => {
  const path = 'overlays/fixture-series/lessons/SUP-extra-0a1b2c3d.json';
  const { a, b } = await pair((d) => { put(d.repo, path, '{"v":0}\n'); commit(d.repo); });
  put(a.repo, path, '{"v":"a"}\n');
  commit(a.repo);
  put(b.repo, path, '{"v":"b"}\n');
  commit(b.repo);
  await sync(a);
  const result = await sync(b);
  assert.equal(result.set_aside.length, 1);
  assert.equal(result.set_aside[0].path, path);
  assert.equal(readFileSync(join(b.dataRoot, result.set_aside[0].kept_at), 'utf8'), '{"v":"a"}\n');
  assert.equal(readFileSync(join(b.repo, path), 'utf8'), '{"v":"b"}\n');
});

test('a push that loses the race starts over', { skip }, async () => {
  const { a, b, remote } = await pair();
  answer(a, 0);
  await sync(a);
  answer(b, 1);
  const third = join(tempDir('ls-merge-third-'), 'clone');
  git(tmpdir(), 'clone', '-q', '--no-recurse-submodules', remote, third);
  let races = 0;
  const repo = new GitRepo({ dataRoot: b.dataRoot });
  const result = await repo.sync({
    push: true,
    allowed: isLearnerPath,
    resolve: () => null,
    validate: () => {},
    beforeMerge: () => {},
    // Someone else pushes between the merge and our push.
    afterMerge: () => {
      if (races) return;
      races += 1;
      put(third, 'knowledge/wiki/about-me.md', 'From a third device.\n');
      commit(third);
      git(third, 'push', '-q', 'origin', 'main');
    },
  });
  assert.equal(result.pushed, true);
  assert.equal(git(tmpdir(), '--git-dir', remote, 'rev-parse', 'main'), git(b.repo, 'rev-parse', 'HEAD'));
  assert.ok(existsSync(join(b.repo, 'knowledge', 'wiki', 'about-me.md')));
});

test('a merge cut off before HEAD moved is undone on the next start', { skip }, async () => {
  const first = boot();
  put(first.repo, 'propositions/standalone.jsonl', 'from\n');
  put(first.repo, 'notes/standalone.jsonl', 'from\n');
  commit(first.repo);
  const from = git(first.repo, 'rev-parse', 'HEAD');
  put(first.repo, 'propositions/standalone.jsonl', 'merged\n');
  put(first.repo, 'notes/standalone.jsonl', 'merged\n');
  put(first.repo, 'knowledge/wiki/about-me.md', 'merged\n');
  commit(first.repo);
  const to = git(first.repo, 'rev-parse', 'HEAD');
  git(first.repo, 'reset', '-q', '--hard', from);
  first.w.close();
  // Half a checkout, and one file the learner has since written again.
  put(first.repo, 'propositions/standalone.jsonl', 'merged\n');
  put(first.repo, 'knowledge/wiki/about-me.md', 'merged\n');
  put(first.repo, 'notes/standalone.jsonl', 'written since\n');
  put(first.dataRoot, 'local/merge.json', JSON.stringify({ from, to }));
  const again = boot(first.dataRoot);
  assert.equal(readFileSync(join(again.repo, 'propositions/standalone.jsonl'), 'utf8'), 'from\n');
  assert.ok(!existsSync(join(again.repo, 'knowledge/wiki/about-me.md')));
  assert.equal(readFileSync(join(again.repo, 'notes/standalone.jsonl'), 'utf8'), 'written since\n');
  assert.equal(git(again.repo, 'status', '--porcelain'), '');
  assert.ok(!existsSync(join(again.dataRoot, 'local', 'merge.json')));
});

/**
 * `fixtures/merge`: two devices' records (base, ours, theirs) and, in `app/`,
 * what the app's merger (rust/src/sync/merge.rs) makes of them at the same time.
 */
test('the course records merge as in the app', () => {
  const root = join(dirname(CURRICULUM), 'merge');
  const tree = (name) => new Map(readdirSync(join(root, name), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => [relative(join(root, name), join(e.parentPath, e.name)),
      new Uint8Array(readFileSync(join(e.parentPath, e.name)))]));
  const curriculum = loadCurriculum(CURRICULUM, {});
  const merged = coreSync.merge(tree('base'), tree('ours'), tree('theirs'),
    resolver({ courseOf: () => curriculum, nowMs: 1801566780000 }));
  const values = (path, bytes) => {
    const text = Buffer.from(bytes).toString('utf8');
    return path.endsWith('.jsonl') ? text.trim().split('\n').map((l) => JSON.parse(l)) : JSON.parse(text);
  };
  const expected = tree('app');
  assert.ok(expected.size >= 5);
  for (const [path, bytes] of expected) assert.deepEqual(values(path, merged.tree.get(path)), values(path, bytes), path);
  assert.deepEqual(merged.setAside, []);
});

test('only main is fetched and pushed: the app\'s files branch stays where it is', { skip }, async () => {
  const { a, b, remote } = await pair();
  // The app's second branch, with a file no commit of main has.
  const app = join(tempDir('ls-files-'), 'app');
  git(tmpdir(), 'clone', '-q', remote, app);
  git(app, 'checkout', '-q', '--orphan', 'files');
  git(app, 'rm', '-qrf', '.');
  writeFileSync(join(app, 'big.bin'), randomBytes(200_000));
  git(app, 'add', 'big.bin');
  git(app, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'files');
  git(app, 'push', '-q', 'origin', 'files');
  const blob = git(app, 'rev-parse', 'files:big.bin');
  const tip = git(app, 'rev-parse', 'files');
  const has = (repo) => spawnSync('git', ['cat-file', '-e', blob], { cwd: repo }).status === 0;
  // As a repository set up before, which fetched every branch and prunes.
  git(a.repo, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  git(a.repo, 'config', 'fetch.prune', 'true');
  git(a.repo, 'update-ref', 'refs/remotes/origin/kept', 'HEAD');
  answer(b, 0);
  await sync(b);
  answer(a, 1);
  await sync(a);
  assert.equal(has(a.repo), false);
  assert.equal(git(a.repo, 'config', '--get-all', 'remote.origin.fetch'), '+refs/heads/main:refs/remotes/origin/main');
  assert.ok(git(a.repo, 'rev-parse', 'refs/remotes/origin/kept'), 'nothing is pruned');
  git(a.repo, 'fetch', '-q', 'origin');
  assert.equal(has(a.repo), false, 'nor by a fetch run by hand');
  assert.equal(git(remote, 'rev-parse', 'refs/heads/files'), tip);
  assert.deepEqual(git(remote, 'for-each-ref', '--format=%(refname)').split('\n'), ['refs/heads/files', 'refs/heads/main']);
});

test('a remote with a files branch and no main yet is filled without fetching the files', { skip }, async () => {
  const remote = join(tempDir('ls-files-only-'), 'private.git');
  git(tmpdir(), 'init', '-q', '--bare', '-b', 'files', remote);
  const app = join(tempDir('ls-files-'), 'app');
  git(tmpdir(), 'clone', '-q', remote, app);
  writeFileSync(join(app, 'f'), 'x');
  git(app, 'add', 'f');
  git(app, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'files');
  git(app, 'push', '-q', 'origin', 'HEAD:files');
  const a = boot();
  git(a.repo, 'remote', 'add', 'origin', remote);
  assert.equal((await sync(a)).pushed, true);
  assert.equal(git(a.repo, 'for-each-ref', '--format=%(refname)', 'refs/remotes'), 'refs/remotes/origin/main');
});
