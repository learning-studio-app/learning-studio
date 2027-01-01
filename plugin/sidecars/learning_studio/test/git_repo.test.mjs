/**
 * @fileoverview Tests for the Git-native learner repository: offline
 * bootstrap from the bundled series, submodule mount, auto-commits, restart,
 * course updates with rollback, series switching, remote validation and
 * explicit sync. Uses only the installed `git` and throwaway directories; no
 * network is contacted.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { classifyGitError, GitRepo, gitVersion, validateRemoteUrl, validateSeriesId } from '../lib/git_repo.mjs';
import { Workspace } from '../lib/workspace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures', 'curriculum');
const temps = [];
const open = [];
const skip = gitVersion() ? false : 'git is not installed';

function tempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

function boot({ dataRoot = tempDir('ls-git-'), curriculumDir = FIXTURES, mode = 'test', useGit = true } = {}) {
  const w = new Workspace({ dataRoot, mode, useGit, bundle: { seriesId: 'fixture-series', curriculumDir, mediaDir: null, labsDir: null } });
  open.push(w);
  return { w, dataRoot, repo: join(dataRoot, 'learner_repo') };
}

after(() => {
  for (const w of open) w.close();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
const ask = (w, text = 'what is a jacobian?') =>
  w.studio().ask({ request_id: randomUUID(), lecture_id: 'L01', question_text: text, pin: { segment_id: 'L01.S03' } });
const expectApi = async (fn, status, code) => {
  await assert.rejects(async () => fn(), (e) => {
    assert.equal(e.code, code);
    assert.equal(e.status, status);
    return true;
  });
};

function bumpedBundle(mutate) {
  const dir = tempDir('ls-bundle-');
  cpSync(FIXTURES, dir, { recursive: true });
  mutate(dir);
  return dir;
}

test('offline bootstrap: private repo, deterministic seed, course mounted as a submodule', { skip }, () => {
  const { w, repo, dataRoot } = boot();
  assert.deepEqual([w.gitState, w.activeSeriesId], ['ok', 'fixture-series']);
  const host = w.studio().course().host;
  assert.deepEqual([host.git, host.course_source], ['ok', 'submodule']);
  // The course is read from the submodule checkout, not from the plugin bundle.
  assert.ok(existsSync(join(repo, 'courses', 'fixture-series', 'course.json')));
  assert.equal(readFileSync(join(repo, '.gitmodules'), 'utf8').includes('url = ../seeds/fixture-series.git'), true);
  assert.ok(!readFileSync(join(repo, '.gitmodules'), 'utf8').includes(dataRoot), 'no local path in .gitmodules');
  assert.match(git(repo, 'ls-tree', 'HEAD', '--', 'courses/fixture-series'), /^160000 commit [0-9a-f]{40}\tcourses\/fixture-series$/);
  assert.equal(git(repo, 'config', '--local', 'user.email'), 'studio@example.invalid');
  assert.equal(git(repo, 'symbolic-ref', '--short', 'HEAD'), 'main');
  const st = w.status();
  assert.deepEqual([st.repo_path, st.branch, st.remote, st.active_series_id, st.dirty], [repo, 'main', null, 'fixture-series', false]);
  assert.deepEqual(st.series.map((s) => [s.series_id, s.git_url, s.source, s.committed, s.update_available]),
    [['fixture-series', 'bundled (local seed)', 'seed', true, false]]);
  assert.equal(st.series[0].sha, git(join(repo, 'courses', 'fixture-series'), 'rev-parse', 'HEAD'));
  assert.deepEqual(st.commits.map((c) => c.subject), ['Mount bundled series fixture-series', 'Initialise private learner repository']);
  // The seed commit is reproducible: a second machine gets the same SHA.
  const other = boot();
  assert.equal(other.w.status().series[0].sha, st.series[0].sha);
});

test('every learning transaction is committed locally; the inbox and runtime files never are', { skip }, () => {
  const { w, repo, dataRoot } = boot();
  const q = ask(w, 'what is a jacobian? my secret phrase xyzzy');
  assert.equal(q.local.actionable, true);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  const subjects = git(repo, 'log', '--format=%s').split('\n');
  assert.equal(subjects[0], 'Learning Studio: question asked');
  // Generic subjects only: learner text never reaches a commit message.
  assert.ok(!git(repo, 'log', '--format=%B').includes('xyzzy'));
  const files = git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort();
  // What the teacher knows is committed with the records it was made from.
  assert.match(files.shift(), /^knowledge\/events\/\d{4}-\d{2}\.jsonl$/);
  assert.equal(files.shift(), 'knowledge/topics.jsonl');
  assert.deepEqual(files, [
    'overlays/fixture-series/L01.overlay.json', 'overlays/fixture-series/L02.overlay.json',
    'state/fixture-series/gap_journal.jsonl', 'state/fixture-series/learner_state.json',
  ]);
  // A tutor proposal is staged in the ignored inbox; reconciling it is one more commit.
  writeFileSync(join(repo, 'inbox', `${q.question_id}.json`), JSON.stringify({
    question_id: q.question_id, decision: 'bridge', primary_concept_id: 'math.jacobian',
    detected_concepts: [{ concept_id: 'math.jacobian', probe: 'definitional', confidence: 0.9 }],
  }));
  assert.equal(git(repo, 'status', '--porcelain', '--ignored=no'), '');
  w.studio().stateVersion({});
  assert.equal(git(repo, 'log', '-1', '--format=%s'), 'Learning Studio: tutor proposal reconciled');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.ok(!git(repo, 'ls-files').includes('inbox/'));
  assert.ok(existsSync(join(dataRoot, 'local', '.writer.lock')));
  assert.ok(!git(repo, 'ls-files').split('\n').some((f) => f.startsWith('local') || f.endsWith('.lock') || f.includes('txn')));
  // A position checkpoint is persisted but batched instead of committed on its own.
  const before = git(repo, 'rev-list', '--count', 'HEAD');
  w.studio().progressUpdate({ lecture_id: 'L01', segment_id: 'L01.S05' });
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), before);
  assert.equal(w.status().dirty, true);
  w.close();
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(git(repo, 'log', '-1', '--format=%s'), 'Learning Studio: Progress checkpoint');
});

test('restart is idempotent; uncommitted progress from a crash is picked up', { skip }, () => {
  const first = boot();
  const q = ask(first.w);
  const head = git(first.repo, 'rev-parse', 'HEAD');
  const seed = first.w.status().series[0].sha;
  first.w.close();
  const second = boot({ dataRoot: first.dataRoot });
  assert.equal(git(second.repo, 'rev-parse', 'HEAD'), head, 'no bootstrap commits on restart');
  assert.equal(second.w.status().series[0].sha, seed);
  assert.equal(second.w.studio().gaps({}).audit[0].question_id, q.question_id);
  second.w.close();
  // Simulate a crash after files were written but before the commit.
  const state = join(first.repo, 'state', 'fixture-series', 'learner_state.json');
  const s = JSON.parse(readFileSync(state, 'utf8'));
  s.version += 1;
  writeFileSync(state, JSON.stringify(s));
  const third = boot({ dataRoot: first.dataRoot });
  assert.equal(git(third.repo, 'status', '--porcelain'), '');
  assert.equal(git(third.repo, 'log', '-1', '--format=%s'), 'Learning Studio: Recovered uncommitted progress');
  assert.equal(third.w.studio().stateVersion({}).version, s.version);
});

test('a new bundled course version never moves the pin by itself; Update course does, with rollback on a bad course', { skip }, async () => {
  const first = boot();
  ask(first.w);
  const pinned = first.w.status().series[0].sha;
  first.w.close();
  // Plugin upgrade ships a changed lecture (segment S03 removed) as version 2.
  const v2 = bumpedBundle((dir) => {
    const p = join(dir, 'lectures', 'L01.json');
    const l = JSON.parse(readFileSync(p, 'utf8'));
    l.version = 2;
    l.segments = l.segments.filter((x) => x.segment_id !== 'L01.S03');
    writeFileSync(p, JSON.stringify(l));
  });
  const second = boot({ dataRoot: first.dataRoot, curriculumDir: v2 });
  let st = second.w.status();
  assert.deepEqual([st.series[0].sha, st.series[0].update_available], [pinned, true]);
  assert.equal(second.w.studio().lecture({ lecture_id: 'L01' }).base.base_version, '1', 'still studying the pinned version');
  st = await second.w.repo.updateSeries({ series_id: 'fixture-series' });
  assert.equal(st.update.changed, true);
  assert.notEqual(st.series[0].sha, pinned);
  assert.equal(st.series[0].update_available, false);
  assert.equal(st.commits[0].subject, 'Update course fixture-series');
  // The lecture reopened on the new base; personal overlays survived as orphaned.
  const lecture = second.w.studio().lecture({ lecture_id: 'L01' });
  assert.equal(lecture.base.base_version, '2');
  assert.ok(lecture.overlay.ops.length === 3 && lecture.overlay.ops.every((o) => o.status === 'orphaned'));
  assert.equal(second.w.studio().gaps({}).learner_state.gaps.length, 1);
  const again = await second.w.repo.updateSeries({ series_id: 'fixture-series' });
  assert.equal(again.update.changed, false);
  second.w.close();
  // A broken course arrives next: the update is refused and the old pin restored.
  const good = st.series[0].sha;
  const broken = bumpedBundle((dir) => writeFileSync(join(dir, 'concept_graph.json'), '{"concepts": []}'));
  const third = boot({ dataRoot: first.dataRoot, curriculumDir: broken });
  assert.equal(third.w.status().series[0].update_available, true);
  await expectApi(() => third.w.repo.updateSeries({ series_id: 'fixture-series' }), 422, 'invalid_course');
  assert.equal(third.w.status().series[0].sha, good);
  assert.equal(git(join(third.repo, 'courses', 'fixture-series'), 'rev-parse', 'HEAD'), good);
  assert.equal(third.w.studio().diagnostics.curriculum, 'ok');
  assert.equal(git(third.repo, 'status', '--porcelain'), '');
  await expectApi(() => third.w.repo.updateSeries({ series_id: 'no-such-series' }), 404, 'unknown_series');
});

test('series are isolated: switching reopens that series\' own state and overlays', { skip }, async () => {
  const { w, repo, dataRoot } = boot();
  const qa = ask(w);
  // Mount a second series from another local seed (the API itself accepts HTTPS remotes only).
  const raw = new GitRepo({ dataRoot });
  raw.ensureSeed('second-series', { curriculumDir: FIXTURES, mediaDir: null, labsDir: null, version: '1' });
  git(repo, 'clone', '--no-hardlinks', '--', '../seeds/second-series.git', 'courses/second-series');
  git(repo, 'submodule', 'add', '--', '../seeds/second-series.git', 'courses/second-series');
  git(repo, 'commit', '--only', '-m', 'Mount second series', '--', '.gitmodules', 'courses/second-series');
  let st = w.repo.selectSeries({ series_id: 'second-series' });
  assert.equal(st.active_series_id, 'second-series');
  assert.equal(st.series.length, 2);
  assert.equal(w.studio().seriesId, 'second-series');
  assert.equal(w.studio().stateVersion({}).version, 0);
  assert.deepEqual(w.studio().lecture({ lecture_id: 'L01' }).overlay.ops, []);
  // A stale client still pointing at the first series is refused.
  assert.throws(() => w.studio().ask({ request_id: randomUUID(), lecture_id: 'L01', question_text: 'q', pin: { segment_id: null }, series_id: 'fixture-series' }),
    (e) => e.status === 409 && e.code === 'series_changed');
  const qb = ask(w);
  assert.notEqual(qb.question_id, qa.question_id);
  assert.ok(existsSync(join(repo, 'state', 'second-series', 'learner_state.json')));
  // The selection survives a restart and is not part of the Git history.
  w.close();
  const again = boot({ dataRoot });
  assert.equal(again.w.activeSeriesId, 'second-series');
  assert.ok(!git(repo, 'ls-files').includes('active_series'));
  st = again.w.repo.selectSeries({ series_id: 'fixture-series' });
  assert.equal(again.w.studio().gaps({}).audit[0].question_id, qa.question_id);
  assert.throws(() => again.w.repo.selectSeries({ series_id: 'missing-series' }), (e) => e.status === 404 && e.code === 'unknown_series');
  assert.throws(() => again.w.repo.selectSeries({ series_id: '../x' }), (e) => e.status === 400 && e.code === 'invalid_series_id');
});

test('remote URLs and slugs are validated before Git ever sees them', { skip }, async () => {
  for (const bad of [
    'git@github.com:me/private.git', 'ssh://git@host.example/me/r.git', 'http://host.example/me/r.git',
    'file:///etc/passwd', '/tmp/repo', '../seeds/x.git', 'https://user:token@host.example/me/r.git',
    'https://host.example/me/r.git?x=1', 'https://host.example/me/r.git#frag', 'https://host.example/me/../r.git',
    'https://host.example/--upload-pack=x', 'https://localhost/r.git', 'https://host.example/a b', 'ext::sh -c id', '', null, 42,
  ]) {
    assert.throws(() => validateRemoteUrl(bad), (e) => e.status === 400 && e.code === 'invalid_git_url', String(bad));
  }
  assert.equal(validateRemoteUrl('https://github.com/me/learning-private.git'), 'https://github.com/me/learning-private.git');
  for (const bad of ['', 'UPPER', '../up', 'a/b', '-lead', 'x'.repeat(65), 'inbox', 'state', null]) {
    assert.throws(() => validateSeriesId(bad), (e) => e.status === 400 && e.code === 'invalid_series_id', String(bad));
  }
  const { w, repo } = boot();
  await expectApi(() => w.repo.addSeries({ series_id: 'new-series', git_url: 'file:///tmp/x' }), 400, 'invalid_git_url');
  await expectApi(() => w.repo.addSeries({ series_id: 'Bad Slug', git_url: 'https://host.example/r.git' }), 400, 'invalid_series_id');
  await expectApi(() => w.repo.addSeries({ series_id: 'fixture-series', git_url: 'https://host.example/r.git' }), 409, 'series_exists');
  await expectApi(() => w.repo.addSeries({ series_id: 'new-series', git_url: 'https://host.example/r.git', force: true }), 400, 'unknown_field');
  // Configuring a remote contacts nothing.
  let st = w.repo.setRemote({ remote_url: 'https://127.0.0.1:9/private.git' });
  assert.equal(st.remote, 'https://127.0.0.1:9/private.git');
  assert.equal(git(repo, 'remote', 'get-url', '--push', 'origin'), 'https://127.0.0.1:9/private.git');
  assert.throws(() => w.repo.setRemote({ remote_url: 'https://127.0.0.1:9/other.git' }), (e) => e.status === 409 && e.code === 'remote_exists');
  st = w.repo.setRemote({ remote_url: 'https://127.0.0.1:9/other.git', replace: true });
  assert.equal(st.remote, 'https://127.0.0.1:9/other.git');
  // An unreachable remote: a structured failure with the exact manual command, nothing rolled into state.
  ask(w);
  const head = git(repo, 'rev-parse', 'HEAD');
  await assert.rejects(() => w.repo.sync({ push: true }), (e) => {
    assert.deepEqual([e.status, e.code, e.extra.operation], [502, 'network_unavailable', 'pull_push']);
    const commands = e.extra.manual_commands;
    assert.match(commands[0], /Stop the sidecar/);
    assert.equal(commands[2], `git -C '${repo}' fetch --no-recurse-submodules --no-tags origin main && git -C '${repo}' diff --raw --no-renames HEAD FETCH_HEAD`);
    assert.match(commands[3], /100644/);
    assert.equal(commands[4], `git -C '${repo}' -c submodule.recurse=false merge --ff-only --no-edit FETCH_HEAD`);
    assert.equal(commands[5], `git -C '${repo}' push --recurse-submodules=no origin main`);
    assert.match(commands[6], /restart the sidecar/);
    return true;
  });
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  await expectApi(() => w.repo.sync({ push: 'yes' }), 400, 'invalid_push');
  // A remote series that cannot be fetched leaves no half-registered submodule behind.
  await assert.rejects(() => w.repo.addSeries({ series_id: 'new-series', git_url: 'https://127.0.0.1:9/course.git' }), (e) => {
    assert.deepEqual([e.code, e.extra.operation], ['network_unavailable', 'series_add']);
    assert.match(e.extra.manual_commands[0], /Stop the sidecar/);
    assert.match(e.extra.manual_commands[2], /submodule add -- 'https:\/\/127\.0\.0\.1:9\/course\.git' 'courses\/new-series'$/);
    assert.match(e.extra.manual_commands[3], /inspectSeriesTree.*loadCurriculum.*commit --only.*\.gitmodules 'courses\/new-series'/);
    assert.match(e.extra.manual_commands[4], /Restart the sidecar/);
    return true;
  });
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.ok(!existsSync(join(repo, 'courses', 'new-series')));
  assert.equal(w.status().series.length, 1);
  assert.equal(w.activeSeriesId, 'fixture-series');
});

test('inside the host sandbox non-sandbox network failures return 502 with may_be_sandbox; classifyGitError distinguishes causes', { skip }, async () => {
  const { w } = boot({ mode: 'host' });
  w.repo.setRemote({ remote_url: 'https://127.0.0.1:9/private.git' });
  await assert.rejects(() => w.repo.sync({ push: false }), (e) => {
    assert.deepEqual([e.status, e.code, e.extra.operation, e.extra.may_be_sandbox], [502, 'network_unavailable', 'pull', true]);
    assert.ok(['connection_refused', 'connection_failed'].includes(e.extra.detail), `unexpected detail: ${e.extra.detail}`);
    assert.match(e.extra.manual_commands[0], /Stop the sidecar/);
    assert.ok(!e.extra.manual_commands.some((line) => line.includes(' push ')));
    return true;
  });
  await expectApi(() => boot().w.repo.sync({ push: false }), 409, 'no_remote');

  assert.equal(classifyGitError('fatal: blocked by sandbox allowed_http_hosts').kind, 'sandbox');
  assert.equal(classifyGitError('fatal: unable to access https://x: Failed to connect: Operation not permitted').kind, 'sandbox');
  assert.deepEqual([classifyGitError('Could not resolve host: example.com').kind, classifyGitError('Could not resolve host: example.com').detail], ['network', 'dns_failed']);
  assert.deepEqual([classifyGitError('SSL certificate problem: self-signed').kind, classifyGitError('SSL certificate problem: self-signed').detail], ['network', 'tls_failed']);
  assert.deepEqual([classifyGitError('Failed to connect: Connection refused').kind, classifyGitError('Failed to connect: Connection refused').detail], ['network', 'connection_refused']);
  assert.deepEqual([classifyGitError('Network is unreachable').kind, classifyGitError('Network is unreachable').detail], ['network', 'offline']);
  assert.deepEqual([classifyGitError('', true).kind, classifyGitError('', true).detail], ['network', 'timeout']);
  assert.equal(classifyGitError('Authentication failed for https://example.com').kind, 'auth');
});

test('explicit sync: push main, then then pull of learner files only; merge two sides, never force', { skip }, async () => {
  const { w, repo } = boot();
  ask(w);
  // A local bare repository stands in for the private remote (set directly:
  // the API itself only accepts HTTPS).
  const remote = join(tempDir('ls-remote-'), 'private.git');
  git(tmpdir(), 'init', '--bare', '-b', 'main', remote);
  git(repo, 'remote', 'add', 'origin', remote);
  let st = await w.repo.sync({ push: true });
  assert.deepEqual(st.sync, { pulled: 0, pushed: true });
  assert.equal(git(tmpdir(), '--git-dir', remote, 'rev-parse', 'main'), git(repo, 'rev-parse', 'HEAD'));
  // "Another device" appends progress to the remote.
  const other = join(tempDir('ls-other-'), 'clone');
  git(tmpdir(), 'clone', '--no-recurse-submodules', remote, other);
  const statePath = join(other, 'state', 'fixture-series', 'learner_state.json');
  const s = JSON.parse(readFileSync(statePath, 'utf8'));
  s.version += 5;
  writeFileSync(statePath, JSON.stringify(s));
  git(other, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-am', 'progress elsewhere');
  git(other, 'push', 'origin', 'main');
  st = await w.repo.sync({ push: false });
  assert.deepEqual(st.sync, { pulled: 1, pushed: false });
  assert.equal(w.studio().stateVersion({}).version, s.version, 'the reopened series sees the pulled state');
  // Diverged histories are merged with an ordinary merge commit.
  ask(w, 'what is a jacobian? again');
  writeFileSync(statePath, JSON.stringify({ ...s, version: s.version + 1 }));
  git(other, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-am', 'more progress elsewhere');
  git(other, 'push', 'origin', 'main');
  const head = git(repo, 'rev-parse', 'HEAD');
  const theirs = git(other, 'rev-parse', 'HEAD');
  st = await w.repo.sync({ push: true });
  assert.equal(st.sync.pushed, true);
  assert.deepEqual(git(repo, 'log', '-1', '--format=%P').split(' '), [head, theirs]);
  assert.equal(git(tmpdir(), '--git-dir', remote, 'rev-parse', 'main'), git(repo, 'rev-parse', 'HEAD'));
  assert.equal(w.studio().diagnostics.storage, 'ok');
  // Incoming commits that touch anything but learner files and course pins are refused.
  const { w: w2, repo: repo2 } = boot();
  const remote2 = join(tempDir('ls-remote-'), 'private.git');
  git(tmpdir(), 'init', '--bare', '-b', 'main', remote2);
  git(repo2, 'remote', 'add', 'origin', remote2);
  await w2.repo.sync({ push: true });
  const evil = join(tempDir('ls-other-'), 'clone');
  git(tmpdir(), 'clone', '--no-recurse-submodules', remote2, evil);
  writeFileSync(join(evil, 'run_me.sh'), '#!/bin/sh\n');
  git(evil, 'add', 'run_me.sh');
  git(evil, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-m', 'unexpected file');
  git(evil, 'push', 'origin', 'main');
  await expectApi(() => w2.repo.sync({ push: false }), 409, 'unexpected_remote_content');
  assert.ok(!existsSync(join(repo2, 'run_me.sh')));
});

test('lab discovery lists only real lecture folders under the selected root', () => {
  const labsDir = tempDir('ls-labs-');
  for (const name of ['lecture_23', 'lecture_02', 'lecture_9', 'lecture_001']) mkdirSync(join(labsDir, name));
  writeFileSync(join(labsDir, 'lecture_07'), 'not a directory');
  symlinkSync('lecture_02', join(labsDir, 'lecture_08'));
  const bundle = { seriesId: 'fixture-series', curriculumDir: FIXTURES, labsDir };
  const source = new Workspace({ dataRoot: tempDir('ls-data-'), bundle, useGit: false });
  open.push(source);
  assert.deepEqual(source.studio().course().host.lab, {
    lab_root: null, lab_dir: null, installed_at: null, course_labs_dir: labsDir, available_labs: ['lecture_02', 'lecture_23'],
  });
  const lab_root = tempDir('ls-editable-');
  mkdirSync(join(lab_root, 'lecture_04'));
  const installed = new Workspace({ dataRoot: tempDir('ls-data-'), bundle, useGit: false, lab: { lab_root } });
  open.push(installed);
  assert.deepEqual(installed.studio().course().host.lab.available_labs, ['lecture_04']);
});

test('modified files and checkout drift are reported on reopen, not mistaken for the pinned source', { skip }, async () => {
  const first = boot();
  first.w.close();
  const dir = join(first.repo, 'courses', 'fixture-series');
  writeFileSync(join(dir, 'README.md'), 'modified');
  const modified = boot({ dataRoot: first.dataRoot });
  assert.equal(modified.w.studio().course().host.course_source, 'submodule_modified');
  assert.equal(modified.w.status().dirty, true);
  modified.w.close();
  git(dir, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-am', 'local edit');
  const drifted = boot({ dataRoot: first.dataRoot });
  assert.equal(drifted.w.studio().course().host.course_source, 'submodule_modified');
  await expectApi(() => drifted.w.repo.updateSeries({ series_id: 'fixture-series' }), 409, 'dirty_worktree');
});

test('an empty checkout never resolves Git commands against the learner repo', { skip }, async () => {
  const { w, repo } = boot();
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'submodule', 'deinit', '--', 'courses/fixture-series');
  assert.equal(w.status().series[0].checkout_sha, null);
  await expectApi(() => w.repo.updateSeries({ series_id: 'fixture-series' }), 409, 'course_checkout_missing');
  await expectApi(() => w.repo.selectSeries({ series_id: 'fixture-series' }), 409, 'course_checkout_missing');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(repo, 'symbolic-ref', '--short', 'HEAD'), 'main');
});

test('failure to commit a validated update restores the old checkout and index', { skip }, async () => {
  const { w, repo, dataRoot } = boot();
  const old = w.status().series[0].sha;
  const curriculumDir = bumpedBundle((dir) => writeFileSync(join(dir, 'README.md'), 'next edition'));
  new GitRepo({ dataRoot }).ensureSeed('fixture-series', { curriculumDir });
  // An empty author name prevents committing but not staging the gitlink.
  git(repo, 'config', '--local', 'user.name', '');
  await expectApi(() => w.repo.updateSeries({ series_id: 'fixture-series' }), 500, 'git_failed');
  const series = w.status().series[0];
  assert.deepEqual([series.sha, series.checkout_sha], [old, old]);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

async function backup(w, repo) {
  const remote = join(tempDir('ls-backup-'), 'private.git');
  git(tmpdir(), 'init', '--bare', '-b', 'main', remote);
  git(repo, 'remote', 'add', 'origin', remote);
  await w.repo.sync({ push: true });
  const other = join(tempDir('ls-peer-'), 'clone');
  git(tmpdir(), 'clone', '--no-recurse-submodules', remote, other);
  const publish = () => {
    git(other, 'add', '--all');
    git(other, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-m', 'peer checkpoint');
    git(other, 'push', 'origin', 'main');
  };
  return { remote, other, publish };
}

test('pull refuses symlink and executable modes on allowlisted names without changing local state', { skip }, async () => {
  const { w, repo } = boot();
  ask(w);
  const head = git(repo, 'rev-parse', 'HEAD');
  const { other, publish } = await backup(w, repo);
  const journal = join(other, 'state', 'fixture-series', 'gap_journal.jsonl');
  rmSync(journal);
  symlinkSync('another-file', journal);
  publish();
  await expectApi(() => w.repo.sync({ push: false }), 409, 'unexpected_remote_content');
  rmSync(journal);
  writeFileSync(journal, '');
  chmodSync(journal, 0o755);
  publish();
  await expectApi(() => w.repo.sync({ push: false }), 409, 'unexpected_remote_content');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(w.studio().gaps({}).audit.length, 1);
});

test('pull onto an unrelated bootstrap restores the backup; with learner data the two are merged instead', { skip }, async () => {
  const first = boot();
  const q = ask(first.w);
  const { remote } = await backup(first.w, first.repo);
  const second = boot();
  // Make histories distinct even when both devices boot within one second.
  git(second.repo, 'commit', '--amend', '--no-edit', '--author=Other device <device@example.invalid>');
  git(second.repo, 'remote', 'add', 'origin', remote);
  await second.w.repo.sync({ push: false });
  assert.equal(git(second.repo, 'rev-parse', 'HEAD'), git(first.repo, 'rev-parse', 'HEAD'));
  assert.equal(second.w.studio().gaps({}).audit[0].question_id, q.question_id);
  assert.equal(second.w.studio().course().host.course_source, 'submodule');
  const third = boot();
  ask(third.w, 'what is a different question?');
  git(third.repo, 'remote', 'add', 'origin', remote);
  const head = git(third.repo, 'rev-parse', 'HEAD');
  await third.w.repo.sync({ push: false });
  assert.deepEqual(git(third.repo, 'log', '-1', '--format=%P').split(' '), [head, git(first.repo, 'rev-parse', 'HEAD')]);
  assert.equal(third.w.studio().gaps({}).audit.length, 2, 'both devices\' questions');
});

test('pull fetches and validates an exact seed pin, and defers an unavailable one', { skip }, async () => {
  const first = boot();
  const { other, publish } = await backup(first.w, first.repo);
  const next = bumpedBundle((dir) => {
    const path = join(dir, 'lectures', 'L01.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), version: 7 }));
  });
  const seed = new GitRepo({ dataRoot: first.dataRoot });
  const { head } = seed.ensureSeed('fixture-series', { curriculumDir: next });
  git(other, 'clone', '--no-hardlinks', '--', seed.seedDir('fixture-series'), 'courses/fixture-series');
  publish();
  const result = await first.w.repo.sync({ push: false });
  assert.deepEqual([result.series[0].sha, result.series[0].checkout_sha], [head, head]);
  assert.equal(first.w.studio().lecture({ lecture_id: 'L01' }).base.base_version, '7');
  const dir = join(other, 'courses', 'fixture-series');
  writeFileSync(join(dir, 'README.md'), 'unpublished');
  git(dir, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-am', 'not in seed');
  publish();
  await expectApi(() => first.w.repo.sync({ push: false }), 409, 'course_pin_unavailable');
  assert.equal(git(first.repo, 'status', '--porcelain'), '');
  assert.equal(first.w.status().series[0].checkout_sha, head);
});

test('pull reports indexed lessons with missing files without disabling the rest of the course', { skip }, async () => {
  const { w, repo } = boot();
  const { other, publish } = await backup(w, repo);
  const dir = join(other, 'overlays', 'fixture-series');
  mkdirSync(dir, { recursive: true });
  const lesson_id = 'SUP-missing-12345678';
  writeFileSync(join(dir, 'course.overlay.json'), JSON.stringify({
    schema_version: 1, revision: 1, series_id: 'fixture-series',
    lessons: [{ lesson_id, status: 'active', anchor_lecture_id: 'L01', position: 'after' }],
  }));
  publish();
  const result = await w.repo.sync({ push: false });
  assert.deepEqual(result.sync.unavailable_lessons, [lesson_id]);
  assert.equal(w.studio().course().supplemental_lessons[0].status, 'unavailable');
});

test('without Git the Studio still runs on the bundled course, as a declared read-only fallback', () => {
  const { w, repo } = boot({ useGit: false });
  assert.equal(w.gitState, 'disabled');
  const host = w.studio().course().host;
  assert.deepEqual([host.git, host.course_source], ['disabled', 'bundled_read_only']);
  const q = ask(w);
  assert.equal(q.local.actionable, true);
  assert.ok(existsSync(join(repo, 'state', 'fixture-series', 'learner_state.json')));
  assert.ok(!existsSync(join(repo, '.git')));
  const st = w.status();
  assert.deepEqual([st.repo_path, st.git.available, st.git.state, st.series[0].source], [null, false, 'disabled', 'bundled']);
  assert.throws(() => w.repo.selectSeries({ series_id: 'fixture-series' }), (e) => e.status === 503 && e.code === 'repo_unavailable');
});

test('lost ownership fences deferred progress commits and Git routes', { skip }, async () => {
  const { w, repo, dataRoot } = boot();
  const head = git(repo, 'rev-parse', 'HEAD');
  w.studio().progressUpdate({ lecture_id: 'L01', segment_id: 'L01.S03' });
  const path = join(dataRoot, 'local', '.writer.lock');
  const replacement = { pid: process.pid, owner_id: 'new-writer' };
  writeFileSync(path, JSON.stringify(replacement));
  await expectApi(() => w.repo.sync({ push: false }), 503, 'storage_unavailable');
  w.close();
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), replacement);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
});

test('a second process on the same data root is refused; a symlinked repository is never initialised', { skip }, () => {
  const first = boot();
  writeFileSync(join(first.dataRoot, 'local', '.writer.lock'), JSON.stringify({ pid: process.ppid, started_at: Date.now() }));
  const second = new Workspace({ dataRoot: first.dataRoot, mode: 'test', bundle: { seriesId: 'fixture-series', curriculumDir: FIXTURES } });
  assert.equal(second.diagnostics.storage, 'locked_by_other_writer');
  assert.throws(() => second.studio().course(), (e) => e.status === 503 && e.extra.detail === 'locked_by_other_writer');
  assert.equal(second.gitState, 'disabled', 'no Git bootstrap without the writer lock');
  const noRoot = new Workspace({ dataRoot: null, mode: 'test', bundle: { seriesId: 'fixture-series', curriculumDir: FIXTURES } });
  assert.throws(() => noRoot.studio().course(), (e) => e.status === 503 && e.code === 'storage_unavailable');
});

test('startup replays pending WAL for inactive series before recoverUncommitted commits it to Git', { skip }, () => {
  const { w, repo, dataRoot } = boot();
  w.close();
  // Simulate a crashed write on an inactive series `other-series` whose state file
  // was left at v1 while the WAL holds v2 + a journal event.
  const otherDir = join(repo, 'state', 'other-series');
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(join(otherDir, 'learner_state.json'), JSON.stringify({ version: 1 }));
  const evt = { event_id: 'E-wal-1', type: 'note', at: '2026-01-01T00:00:00Z' };
  writeFileSync(join(dataRoot, 'local', 'txn.other-series.json'), JSON.stringify({ state: { version: 2 }, events: [evt] }));

  const { w: w2 } = boot({ dataRoot });
  assert.equal(w2.activeSeriesId, 'fixture-series');
  assert.equal(existsSync(join(dataRoot, 'local', 'txn.other-series.json')), false);
  const committedState = JSON.parse(git(repo, 'show', 'HEAD:state/other-series/learner_state.json'));
  assert.equal(committedState.version, 2);
  const committedJournal = git(repo, 'show', 'HEAD:state/other-series/gap_journal.jsonl');
  assert.ok(committedJournal.includes('E-wal-1'));
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('host mode flags inbox_grant_mismatch when PLUGIN_DATA is unset and ANTIGRAVITY_EXECUTABLE_DATA_DIR is used', { skip }, (t) => {
  const prevPlugin = process.env.PLUGIN_DATA;
  const prevExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  t.after(() => {
    if (prevPlugin === undefined) delete process.env.PLUGIN_DATA; else process.env.PLUGIN_DATA = prevPlugin;
    if (prevExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR; else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExec;
  });
  const dataRoot = tempDir('ls-env-');
  delete process.env.PLUGIN_DATA;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataRoot;
  const logs = [];
  const w = new Workspace({ dataRoot, mode: 'host', log: (m) => logs.push(m), bundle: { seriesId: 'fixture-series', curriculumDir: FIXTURES } });
  open.push(w);
  assert.equal(w.studio().course().host.inbox_grant_mismatch, true);
  assert.ok(logs.some((m) => m.includes('PLUGIN_DATA')));
  w.close();

  process.env.PLUGIN_DATA = dataRoot;
  const w2 = new Workspace({ dataRoot, mode: 'host', bundle: { seriesId: 'fixture-series', curriculumDir: FIXTURES } });
  open.push(w2);
  assert.ok(!w2.studio().course().host.inbox_grant_mismatch);
});

test('course-free boot (bundle: null) initialises learner_repo cleanly, serves empty routes, and activates a newly created or mounted course', { skip }, async () => {
  const { DevHost, Response } = await import('../lib/dev_host.mjs');
  const { registerRoutes } = await import('../lib/routes.mjs');
  const dataRoot = tempDir('ls-course-free-');
  const w = new Workspace({ dataRoot, mode: 'test', bundle: null });
  open.push(w);
  assert.equal(w.gitState, 'ok');
  assert.equal(w.activeSeriesId, null);
  assert.equal(w.bundledSeriesId, null);
  assert.equal(w.studio(), null);
  assert.equal(w.diagnostics.curriculum, 'no_course_mounted');
  const st = w.status();
  assert.equal(st.active_series_id, null);
  assert.deepEqual(st.series, []);

  // Verify HTTP routes behave cleanly with zero mounted courses.
  const host = new DevHost({ token: '0123456789abcdef', port: 0 });
  registerRoutes(host, w, { Response, publicDir: join(HERE, '..', 'public') });
  await host.run();
  const post = async (path, body = {}) => {
    const res = await fetch(`http://127.0.0.1:${host.port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': '0123456789abcdef' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  try {
    const c = await post('/api/course');
    assert.equal(c.status, 200);
    assert.equal(c.json.no_course_mounted, true);
    assert.equal(c.json.series_id, null);
    assert.equal(c.json.host.course_source, 'none');

    const v = await post('/api/state/version', { since: 0 });
    assert.equal(v.status, 200);
    assert.equal(v.json.no_course_mounted, true);

    const g = await post('/api/gaps');
    assert.equal(g.status, 200);
    assert.equal(g.json.no_course_mounted, true);

    const lec = await post('/api/lecture', { lecture_id: 'L01' });
    assert.equal(lec.status, 409);
    assert.equal(lec.json.error, 'no_course_mounted');

    const cat = await post('/api/catalog');
    assert.equal(cat.status, 200);
    assert.ok(cat.json.courses.length >= 3);

    // Authoring a new course inside the empty workspace immediately activates it.
    const created = await post('/api/author/create', {
      slug: 'my-first-course',
      title: 'My First Repo-First Course',
      learning_objective: 'Understand transformers from first principles',
    });
    assert.equal(created.status, 200);
    assert.equal(w.activeSeriesId, 'my-first-course');
    const c2 = await post('/api/course');
    assert.equal(c2.status, 200);
    assert.equal(c2.json.series_id, 'my-first-course');
    assert.equal(c2.json.course.title, 'My First Repo-First Course');
  } finally {
    await host.close();
  }
  w.close();

  // Restarting course-free automatically reopens the persisted course.
  const w2 = new Workspace({ dataRoot, mode: 'test', bundle: null });
  open.push(w2);
  assert.equal(w2.activeSeriesId, 'my-first-course');
  assert.equal(w2.studio().course().course.title, 'My First Repo-First Course');
});
