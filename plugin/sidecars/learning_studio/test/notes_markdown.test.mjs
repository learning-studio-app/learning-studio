import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { NotesStore } from '../lib/notes.mjs';
import { createCore, nodeFiles } from '../vendor/core/index.mjs';

const OLD = 'N-00000001-deadbeef';
const line = (id, body) => JSON.stringify({
  note_id: id, scope: 'standalone', author: 'human', title: 'old', body_md: body,
  created_at: '2026-12-01T09:00:00.000Z', updated_at: '2026-12-01T09:00:00.000Z',
});

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'ls-md-notes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const notes = join(root, 'learner_repo', 'notes');
  mkdirSync(notes, { recursive: true });
  return { root, notes, store: new NotesStore({ dataRoot: root }), core: createCore(nodeFiles(root)) };
}

/** A note as the app writes it, copied from an older line. */
function appCopy(core, oldId, body) {
  const note = core.createNote({
    slug: oldId.toLowerCase(), labels: { titled: 'yes', updated: '2026-12-02T09:00:00.000Z' },
    body: `# copied\n\n${body}\n`, now: Date.parse('2026-12-01T09:00:00.000Z'), utcOffsetMinutes: 0,
  });
  core.putAnchor('standalone', {
    anchorId: `A-${oldId.toLowerCase()}`, noteId: note.id, context: { courseId: 'standalone' },
    created: '2026-12-01T09:00:00.000Z', utcOffsetMinutes: 0,
  });
  return note;
}

test('a copied note is shown once, and the Markdown is the one edited and deleted', (t) => {
  const { root, notes, store, core } = setup(t);
  const file = join(notes, 'standalone.jsonl');
  const other = line('N-00000002-deadbeef', 'not copied');
  writeFileSync(file, `${line(OLD, 'SECRET old text')}\n${other}\n`);
  const copy = appCopy(core, OLD, 'SECRET new text');

  assert.deepEqual(store.list().notes.map((n) => [n.note_id, n.body_md]),
    [[OLD, 'SECRET new text'], ['N-00000002-deadbeef', 'not copied']]);
  assert.equal(store.list({ query: 'old text' }).total, 0);
  assert.equal(store.get(OLD).title, 'copied');

  const before = readFileSync(file, 'utf8');
  store.update({ note_id: OLD, body_md: 'SECRET edited', pinned: true });
  assert.equal(readFileSync(file, 'utf8'), before, 'the older line is left alone');
  assert.equal(new NotesStore({ dataRoot: root }).get(OLD).body_md, 'SECRET edited');
  assert.match(core.readNote(copy.id).body, /SECRET edited/);

  store.delete({ note_id: OLD });
  assert.equal(readFileSync(file, 'utf8'), `${other}\n`);
  assert.equal(core.listNotes().length, 0);
  assert.equal(store.get(OLD), null);
  // A line that comes back, as from a device that has not synced, stays marked.
  writeFileSync(file, `${line(OLD, 'SECRET old text')}\n${other}\n`);
  assert.equal(store.get(OLD), null);
  assert.equal(store.list().total, 1);
});

test('notes written in the app are read, and new notes keep every field', (t) => {
  const { notes, store, core } = setup(t);
  const app = core.createNote({
    slug: 'loss', labels: { titled: 'no' }, body: 'from the app\n', now: Date.now(), utcOffsetMinutes: 60,
  });
  core.putAnchor('fixture-series.L01', {
    anchorId: 'A-app', noteId: app.id, context: { courseId: 'fixture-series', lectureId: 'L01', stepId: 'L01.S01' },
    created: '2027-01-01T09:00:00.000Z', utcOffsetMinutes: 60,
  });
  const seen = store.get(app.id, 'fixture-series');
  assert.deepEqual([seen.body_md, seen.title, seen.anchor.kind, seen.anchor.segment_id], ['from the app', '', 'segment', 'L01.S01']);
  store.update({ note_id: app.id, title: 'Named' });
  assert.equal(store.get(app.id).title, 'Named');
  assert.equal(core.readAnchors('fixture-series.L01').items.length, 1);

  const made = store.create({
    scope: 'fixture-series', author: 'llm', title: '# T', body_md: '# a heading\n\n---\ntext', tags: ['a, b'],
    anchor: { kind: 'concept', concept_id: 'c.x', quote: 'q' }, linked_gap_ids: ['G-1234abcd'],
  }).note;
  assert.deepEqual(store.get(made.note_id), made);
  assert.equal(readdirSync(notes).some((f) => f.endsWith('.jsonl')), false);
  const [anchor] = core.readAnchors('fixture-series').items;
  assert.equal(anchor.anchorId, `A-${made.note_id.toLowerCase()}`);
});

test('a new note reads the clock once', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ls-md-clock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let at = Date.parse('2027-01-01T09:00:00.000Z');
  const store = new NotesStore({ dataRoot: root, now: () => at++ });
  const { note } = store.create({ title: 't', body_md: 'b' });
  assert.deepEqual(store.get(note.note_id), note);
});
