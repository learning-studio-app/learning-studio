/** @fileoverview Filesystem regressions for the writer lock and write-ahead log. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync,
  symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

import { Storage, StorageError, WriterLock, layoutFor, replayAllPendingTransactions } from '../lib/storage.mjs';

const lessonId = 'SUP-review-deadbeef';
const event = { event_id: 'E-first', seq: 1 };
const lesson = {
  schema_version: 1, lecture_id: lessonId, kind: 'supplemental', anchor_lecture_id: 'L01',
  expected_tier: 1, segments: [{ segment_id: `${lessonId}.S01`, content: {} }],
  reviews: [], assumes: [], teaches: [], objectives: [], resources: [], exercises: [], quizzes: [], media: [],
};

function layout(t) {
  const root = mkdtempSync(join(tmpdir(), 'ls-storage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return layoutFor(root, 'default');
}

const error = (code) => (e) => e instanceof StorageError && e.code === code;

test('journal symlinks are refused before tail repair, load, and append', (t) => {
  const paths = layout(t);
  const target = join(paths.root, 'not-the-journal');
  const journal = join(paths.stateDir, 'gap_journal.jsonl');
  mkdirSync(paths.stateDir, { recursive: true });
  writeFileSync(target, 'leave this unterminated');
  symlinkSync(target, journal);
  assert.throws(() => new Storage(paths).init(), error('journal_corrupt'));
  assert.equal(readFileSync(target, 'utf8'), 'leave this unterminated');
  unlinkSync(journal);
  const store = new Storage(paths).init();
  t.after(() => store.close());
  symlinkSync(target, journal);
  assert.throws(() => store.commit({ state: { version: 1 }, events: [event] }), error('journal_corrupt'));
  assert.equal(readFileSync(target, 'utf8'), 'leave this unterminated');
});

for (const [boundary, directory, name] of [
  ['journal', 'stateDir', 'gap_journal.jsonl'],
  ['lecture overlay', 'overlaysDir', 'L01.overlay.json'],
  ['supplemental lesson', 'lessonsDir', `${lessonId}.json`],
  ['course overlay', 'overlaysDir', 'course.overlay.json'],
  ['learner state', 'stateDir', 'learner_state.json'],
]) {
  test(`in-process recovery after a failed ${boundary} write preserves the WAL and event order`, (t) => {
    const paths = layout(t);
    const published = [];
    const store = new Storage(paths, { onMaterialized: (files) => published.push(files) }).init();
    t.after(() => store.close());
    const wal = join(paths.localDir, 'txn.default.json');
    const journal = join(paths.stateDir, 'gap_journal.jsonl');
    const obstruction = join(paths[directory], name);
    mkdirSync(obstruction);
    assert.throws(() => store.commit({
      state: { version: 1 }, events: [event], overlays: { L01: { revision: 1 } },
      lessons: { [lessonId]: lesson }, courseOverlay: { revision: 1 },
    }), StorageError);
    const pending = readFileSync(wal, 'utf8');
    assert.throws(() => store.readState(), error('storage_unavailable'));
    const next = { state: { version: 2 }, events: [{ event_id: 'E-second', seq: 2 }] };
    assert.throws(() => store.commit(next), error('storage_unavailable'));
    assert.equal(readFileSync(wal, 'utf8'), pending);
    assert.equal(published.length, 0);

    rmdirSync(obstruction);
    assert.equal(store.recoverPending(), true);
    assert.equal(store.recoverPending(), false);
    assert.equal(existsSync(wal), false);
    assert.equal(store.readState().version, 1);
    assert.equal(store.readOverlay('L01').revision, 1);
    assert.equal(store.readSupplementalLesson(lessonId).lecture_id, lessonId);
    assert.equal(store.readCourseOverlay().revision, 1);
    assert.ok(published[0].includes(journal));
    store.commit(next);
    assert.equal(store.readState().version, 2);
    assert.deepEqual(store.readJournal(), [event, ...next.events]);
    const lines = readFileSync(journal, 'utf8').trim().split('\n');
    assert.deepEqual(lines.map((line) => JSON.parse(line)), [event, ...next.events]);
  });
}

test('an interrupted journal append is re-read before the next commit', (t) => {
  const paths = layout(t);
  const store = new Storage(paths).init();
  t.after(() => store.close());
  const second = { event_id: 'E-second', seq: 2 };
  writeFileSync(join(paths.localDir, 'txn.default.json'), JSON.stringify({
    state: { version: 1 }, events: [event, second],
  }));
  appendFileSync(join(paths.stateDir, 'gap_journal.jsonl'), `${JSON.stringify(event)}\n{"seq":`);
  store.commit({ state: { version: 2 }, events: [{ event_id: 'E-third', seq: 3 }] });
  assert.deepEqual(store.readJournal().map((e) => e.seq), [1, 2, 3]);
});

test('a corrupt WAL is neither discarded nor overwritten by the next commit', (t) => {
  const paths = layout(t);
  const store = new Storage(paths).init();
  t.after(() => store.close());
  const wal = join(paths.localDir, 'txn.default.json');
  writeFileSync(wal, '{');
  assert.throws(() => store.commit({ state: { version: 1 } }), error('storage_unavailable'));
  assert.equal(readFileSync(wal, 'utf8'), '{');
});

test('missing or structurally invalid lessons do not become playable', (t) => {
  const paths = layout(t);
  const store = new Storage(paths).init();
  t.after(() => store.close());
  assert.equal(store.readSupplementalLesson(lessonId), null);
  const file = join(paths.lessonsDir, `${lessonId}.json`);
  writeFileSync(file, JSON.stringify({ ...lesson, quizzes: [null] }));
  assert.throws(() => store.readSupplementalLesson(lessonId), error('lesson_corrupt'));
  writeFileSync(file, JSON.stringify({ ...lesson, lecture_id: 'SUP-other-12345678' }));
  assert.throws(() => store.readSupplementalLesson(lessonId), error('lesson_corrupt'));
});

test('live processes retain lock with fresh heartbeat; stale heartbeats are reaped; unknown owners fail closed', (t) => {
  const { root } = layout(t);
  const file = join(root, '.writer.lock');
  // Fresh heartbeat from a live process blocks acquisition.
  writeFileSync(file, JSON.stringify({ pid: process.ppid, started_at: Date.now(), heartbeat_at: Date.now() }));
  assert.throws(() => new WriterLock(root).acquire(), error('locked_by_other_writer'));
  // Stale heartbeat (> 6 * LOCK_HEARTBEAT_MS) is reaped even if the PID is still alive.
  writeFileSync(file, JSON.stringify({ pid: process.ppid, started_at: 1, heartbeat_at: 1 }));
  utimesSync(file, 1, 1);
  const reclaimed = new WriterLock(root).acquire();
  assert.equal(reclaimed.held, true);
  reclaimed.release();
  // Unknown/corrupt owners still fail closed.
  writeFileSync(file, '{');
  assert.throws(() => new WriterLock(root).acquire(), error('locked_by_other_writer'));
});

test('same-process double-open cannot steal the first writer’s lock', (t) => {
  const paths = layout(t);
  const store = new Storage(paths).init();
  t.after(() => store.close());
  assert.throws(() => new Storage(paths).init(), error('locked_by_other_writer'));
  store.commit({ state: { version: 1 } });
  assert.equal(store.readState().version, 1);
});

test('a replaced token fences writes, refresh and release', (t) => {
  const paths = layout(t);
  mkdirSync(paths.localDir);
  const file = join(paths.localDir, '.writer.lock');
  const lock = new WriterLock(paths.localDir).acquire();
  t.after(() => lock.release());
  const store = new Storage(paths, { lock }).init();
  const previous = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...previous, heartbeat_at: 1 }));
  lock.refresh();
  const refreshed = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(refreshed.owner_id, previous.owner_id);
  assert.ok(refreshed.heartbeat_at > 1);
  const replacement = { ...previous, owner_id: 'replacement' };
  writeFileSync(file, JSON.stringify(replacement));
  assert.throws(() => store.commit({ state: { version: 1 } }), error('not_writer'));
  assert.equal(lock.held, false);
  lock.refresh();
  lock.release();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), replacement);
});

test('concurrent contenders for a dead writer elect exactly one owner', async (t) => {
  const { root } = layout(t);
  const { pid, status } = spawnSync(process.execPath, ['-e', '']);
  assert.equal(status, 0);
  const path = join(root, '.writer.lock');
  writeFileSync(path, JSON.stringify({ pid, started_at: 1 }));
  // Keep the winner alive until every contender has reported its result.
  const code = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { WriterLock } from ${JSON.stringify(new URL('../lib/storage.mjs', import.meta.url).href)};
    try {
      const lock = new WriterLock(workerData).acquire();
      parentPort.once('message', () => lock.release());
      parentPort.postMessage('acquired');
    } catch (e) { parentPort.postMessage(e.code); }
  `;
  const workers = Array.from({ length: 4 }, () => new Worker(
    new URL(`data:text/javascript,${encodeURIComponent(code)}`), { workerData: root }));
  try {
    const results = await Promise.all(workers.map((worker) => once(worker, 'message')));
    assert.deepEqual(results.flat().sort(), ['acquired', ...Array(3).fill('locked_by_other_writer')]);
    const owner = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(owner.pid, process.pid);
    assert.ok(owner.owner_id);
    assert.ok(owner.heartbeat_at >= owner.started_at);
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
});

test('replayAllPendingTransactions replays every valid WAL and preserves corrupt ones', (t) => {
  const { root, localDir } = layout(t);
  mkdirSync(localDir, { recursive: true });
  const lock = new WriterLock(localDir).acquire();
  t.after(() => lock.release());
  writeFileSync(join(localDir, 'txn.series-a.json'), JSON.stringify({ state: { version: 2 }, events: [event] }));
  writeFileSync(join(localDir, 'txn.series-b.json'), '{corrupt');
  const res = replayAllPendingTransactions(root, { lock });
  assert.deepEqual(res.replayed, ['series-a']);
  assert.deepEqual(res.failed, ['series-b']);
  assert.equal(existsSync(join(localDir, 'txn.series-a.json')), false);
  assert.equal(existsSync(join(localDir, 'txn.series-b.json')), true);
  assert.equal(JSON.parse(readFileSync(join(root, 'learner_repo', 'state', 'series-a', 'learner_state.json'), 'utf8')).version, 2);
});
