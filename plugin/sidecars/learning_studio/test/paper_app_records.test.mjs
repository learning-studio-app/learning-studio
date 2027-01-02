import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { PaperReaderStore } from '../lib/paper_reader.mjs';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64');

/** What the app adds to a paper's record. */
const APP = {
  pages: 3,
  steps: [{ course_id: 'c', lecture_id: 'L01', step_id: 'L01.S01' }],
  ext: 'jpg',
  source_sha256: 'a'.repeat(64),
  turns: 1,
  crop: { left: 0.1, top: 0, width: 0.5, height: 1 },
  pins: [{ pin_id: 'p1', page: 1, quote: 'q' }],
};

function setup(t, fields) {
  const root = mkdtempSync(join(tmpdir(), 'ls-app-paper-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'learner_repo', 'papers', 'photo-1');
  mkdirSync(dir, { recursive: true });
  const record = {
    paper_id: 'photo-1', title: 'Photo', authors: [], year: null, abstract_md: '', pdf_url: null, source_url: null,
    pdf_local: false, pdf_bytes: 0, pdf_sha256: null, sections: [], related_papers: [], concept_ids: [],
    proposition_ids: [], course_links: [], probes: [],
    reading_progress: { status: 'queued', current_page: 1, total_pages: null, completed_sections: [], zoom: 2 },
    ...fields,
  };
  writeFileSync(join(dir, 'paper.json'), JSON.stringify(record));
  const store = new PaperReaderStore({ dataRoot: root });
  const read = () => JSON.parse(readFileSync(join(dir, 'paper.json'), 'utf8'));
  return { store, read };
}

const writeAll = async (store) => {
  await store.open({ paper_id: 'photo-1', fetch_remote: false, concept_ids: ['c.x'] });
  store.update({ paper_id: 'photo-1', title: 'Named', reading_progress: { status: 'reading' } });
  const { probe } = store.probe({ paper_id: 'photo-1', question_text: 'why?' });
  store.setProbeDelivery('photo-1', probe.probe_id, { status: 'applied' });
  store.saveCode({ paper_id: 'photo-1', filename: 'a.py', content: 'x = 1\n', note: 'n' });
  store.deleteCode({ paper_id: 'photo-1', filename: 'a.py' });
};

const keeps = (record, fields) => {
  for (const [k, v] of Object.entries(fields)) assert.deepEqual(record[k], v, k);
  assert.equal(record.reading_progress.zoom, 2);
};

test('a picture is listed, never treated as a PDF, and keeps the app\'s fields', async (t) => {
  const fields = { ...APP, kind: 'image', sha256: 'b'.repeat(64), bytes: 1234 };
  const { store, read } = setup(t, fields);
  assert.deepEqual(store.list().papers.map((p) => [p.paper_id, p.kind, p.pdf_local]), [['photo-1', 'image', false]]);
  assert.equal(store.get({ paper_id: 'photo-1' }).pdf_cached, false);
  assert.throws(() => store.issuePdfTicket({ paper_id: 'photo-1' }), (e) => e.code === 'pdf_not_found');
  assert.throws(() => store.uploadPdf({ paper_id: 'photo-1', pdf_base64: PDF }), (e) => e.code === 'paper_is_image');
  await writeAll(store);
  keeps(read(), fields);
});

test('a PDF keeps the app\'s fields, and sha256 and bytes follow the file', async (t) => {
  const fields = { ...APP, kind: 'pdf', ext: 'pdf' };
  const { store, read } = setup(t, { ...fields, sha256: null, bytes: 0 });
  await writeAll(store);
  keeps(read(), { ...fields, sha256: null, bytes: 0 });
  const up = store.uploadPdf({ paper_id: 'photo-1', pdf_base64: PDF });
  keeps(read(), { ...fields, sha256: up.pdf_sha256, bytes: up.pdf_bytes });
  store.deletePdf({ paper_id: 'photo-1' });
  keeps(read(), { ...fields, sha256: null, bytes: 0 });
});
