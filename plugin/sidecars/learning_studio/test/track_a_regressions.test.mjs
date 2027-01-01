/**
 * @fileoverview Focused regression tests covering Track A (M-01 through M-18).
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DevHost, Response, previewPreload } from '../lib/dev_host.mjs';
import { fsrsCardId, replayFsrsFromEvents } from '../lib/fsrs.mjs';
import { findBrokenPremises } from '../lib/gap_engine.mjs';
import { validateRemoteUrl } from '../lib/git_repo.mjs';
import { ApiError } from '../lib/inbox_reducer.mjs';
import { NotesStore } from '../lib/notes.mjs';
import { PaperReaderStore, fetchSafeBytes, findActiveSection } from '../lib/paper_reader.mjs';
import { buildSwarmPrompt } from '../lib/prompt.mjs';
import { PromptOverrideStore, hasProtocolSpoof } from '../lib/prompt_overrides.mjs';
import { PropositionLedger, applyPropositionEvidence } from '../lib/propositions.mjs';
import { registerRoutes } from '../lib/routes.mjs';
import { DEFAULT_AGENTS } from '../lib/settings.mjs';
import {
  Storage, WriterLock, layoutFor, readWriterEndpoint, removeWriterEndpoint, writeWriterEndpoint,
  writerEndpointPath,
} from '../lib/storage.mjs';
import { LearningStudio } from '../lib/studio.mjs';
import { Workspace } from '../lib/workspace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SIDECAR = join(HERE, '..');
const REPO_ROOT = join(SIDECAR, '..', '..', '..');
const FIXTURES = join(HERE, 'fixtures', 'curriculum');
const MAIN_MJS = join(SIDECAR, 'main.mjs');
const SAMPLE_PDF_A = Buffer.from('%PDF-1.4\n% paper A\n%%EOF\n', 'ascii');
const SAMPLE_PDF_B = Buffer.from('%PDF-1.4\n% paper B (different)\n%%EOF\n', 'ascii');

const SAMPLE_ATOM = (title) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <published>2017-06-12T17:57:34Z</published>
    <title>${title}</title>
    <summary>Transformer architecture summary.</summary>
    <author><name>Ashish Vaswani</name></author>
    <link title="pdf" href="http://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf"/>
  </entry>
</feed>`;

function tempDir(t, prefix = 'ls-track-a-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
}).trim();

const hasGit = (() => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

const apiErr = (status, code) => (e) => e instanceof ApiError && e.status === status && e.code === code;

function spawnStandalone(t, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN_MJS, '--standalone', '--port=0', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' },
    });
    t.after(() => { if (child.exitCode === null) try { child.kill('SIGTERM'); } catch { /* ignore */ } });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error(`timeout\nout:\n${out}\nerr:\n${err}`)); }
    }, 20000);
    child.stdout.on('data', (c) => {
      out += c.toString('utf8');
      const m = out.match(/Studio:\s+http:\/\/127\.0\.0\.1:(\d+)\/\?token=([a-f0-9]+)/i);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, port: Number(m[1]), token: m[2] });
      }
    });
    child.stderr.on('data', (c) => { err += c.toString('utf8'); });
    child.once('exit', (code) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`exit ${code}\n${err}`)); }
    });
  });
}

test('M-01: unheld lock sentinel refuses writes on all stores and writer endpoint is 0600 loopback', async (t) => {
  const dataRoot = tempDir(t);
  const w1 = new Workspace({ dataRoot, useGit: false });
  t.after(() => w1.close());
  assert.equal(w1.hasWriterLock, true);

  const w2 = new Workspace({ dataRoot, useGit: false });
  t.after(() => w2.close());
  assert.equal(w2.hasWriterLock, false);
  assert.equal(w2.bootError, 'locked_by_other_writer');
  assert.throws(() => w2.notes.create({ title: 'no' }), apiErr(503, 'storage_unavailable'));
  await assert.rejects(() => w2.papers.open({ title: 'no', fetch_remote: false }), apiErr(503, 'storage_unavailable'));
  assert.throws(() => w2.standalonePropositions.upsert({
    proposition_id: 'P-blocked', concept_id: 'm.a', claim_md: 'No.', kind: 'definition',
  }), apiErr(503, 'storage_unavailable'));
  assert.throws(() => w2.prompts.update('tutor', { text: 'No.' }), apiErr(503, 'storage_unavailable'));
  assert.throws(() => w2.settings.update({ settings: { authoring: { parallel_workers: 2 } } }), apiErr(503, 'storage_unavailable'));
  assert.throws(() => w2.author.create({ slug: 'nope', title: 'Nope' }), (e) => e instanceof ApiError && e.status === 503);

  const localDir = join(dataRoot, 'local');
  const tok = 'a'.repeat(48);
  assert.throws(() => writeWriterEndpoint(localDir, { base_url: 'http://example.com:8080', token: tok }));
  writeWriterEndpoint(localDir, { pid: process.pid, base_url: 'http://127.0.0.1:41234', token: tok });
  if (process.platform !== 'win32') {
    assert.equal(statSync(writerEndpointPath(localDir)).mode & 0o777, 0o600);
  }
  assert.deepEqual(readWriterEndpoint(localDir), { pid: process.pid, base_url: 'http://127.0.0.1:41234', token: tok });
  assert.equal(removeWriterEndpoint(localDir, { pid: process.pid, token: 'b'.repeat(48) }), false);
  assert.equal(removeWriterEndpoint(localDir, { pid: process.pid, token: tok }), true);
  assert.equal(readWriterEndpoint(localDir), null);
});

test('M-02 & M-12: inbox drop paths and artifact reduction work course-free and bump papers_rev/notes_rev', async (t) => {
  const dataRoot = tempDir(t);
  const w = new Workspace({ dataRoot, useGit: false });
  t.after(() => w.close());
  const token = '0123456789abcdef0123456789abcdef';
  const host = new DevHost({ token });
  registerRoutes(host, w, { Response, publicDir: join(SIDECAR, 'public') });
  await host.run();
  t.after(() => host.close());
  const post = (p, body = {}) => fetch(`http://127.0.0.1:${host.port}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const v0 = await post('/api/state/version');
  assert.equal(v0.status, 200);
  assert.equal(v0.body.no_course_mounted, true);
  assert.equal(v0.body.papers_rev, 0);
  assert.equal(v0.body.notes_rev, 0);

  const opened = await post('/api/papers/open', { arxiv_id_or_url: '1706.03762', title: 'Attention', fetch_remote: false });
  const probed = await post('/api/papers/probe', { paper_id: 'arxiv-1706.03762', question_text: 'Why scale?' });
  assert.ok(probed.body.inbox_proposal_path.endsWith(`inbox/${probed.body.probe.probe_id}.json`));
  assert.equal(probed.body.probe.delivery_status, 'pending');
  const probeCtx = JSON.parse(probed.body.prompt.split('\n').pop().slice('CONTEXT_JSON: '.length));
  assert.equal(probeCtx.inbox_proposal_path, probed.body.inbox_proposal_path);

  const scaffold = await post('/api/papers/code/scaffold', { paper_id: 'arxiv-1706.03762', algorithm_name: 'SDPA' });
  assert.match(scaffold.body.request_id, /^PC-/);
  assert.ok(scaffold.body.inbox_proposal_path.endsWith(`inbox/${scaffold.body.request_id}.json`));

  const note = await post('/api/notes/create', { title: 'My note', body_md: 'Draft', direct_to_llm: true });
  assert.ok(note.body.agent_handoff.inbox_proposal_path.endsWith(`inbox/${note.body.note.note_id}.json`));

  const v1 = await post('/api/state/version');
  assert.ok(v1.body.papers_rev > v0.body.papers_rev);
  assert.ok(v1.body.notes_rev > v0.body.notes_rev);

  // Invalid probe payload marks delivery_status=error and stays on disk.
  mkdirSync(dirname(probed.body.inbox_proposal_path), { recursive: true });
  writeFileSync(probed.body.inbox_proposal_path, JSON.stringify({ rogue_key: 1 }));
  const gotErr = await post('/api/papers/get', { paper_id: 'arxiv-1706.03762' });
  assert.equal(gotErr.body.paper.probes[0].delivery_status, 'error');
  assert.equal(existsSync(probed.body.inbox_proposal_path), true);

  // Valid probe payload applies sections, code, notes, propositions, removes file, marks applied.
  writeFileSync(probed.body.inbox_proposal_path, JSON.stringify({
    schema_version: 1,
    probe_id: probed.body.probe.probe_id,
    answer_summary: 'Scaling prevents softmax saturation.',
    sections: [{ section_id: '3.2.1', title: 'Scaled Dot-Product Attention', page: 4 }],
    code: [{ filename: 'sdpa.py', content: 'x = 1\n', language: 'python' }],
    notes: [{ title: 'Scaling takeaway', body_md: 'Variance grows as d_k.' }],
    propositions: [{
      proposition_id: 'P-inbox-scale',
      concept_id: 'attn.sdpa',
      claim_md: 'Dot products scale with sqrt(d_k).',
      kind: 'mechanism',
      status: 'mastered',
      mastery: 0.99,
    }],
  }));
  const v2 = await post('/api/state/version');
  assert.ok(v2.body.papers_rev > v1.body.papers_rev);
  assert.ok(v2.body.notes_rev > v1.body.notes_rev);
  assert.equal(existsSync(probed.body.inbox_proposal_path), false);
  const gotOk = await post('/api/papers/get', { paper_id: 'arxiv-1706.03762' });
  assert.equal(gotOk.body.paper.probes[0].delivery_status, 'applied');
  assert.equal(gotOk.body.paper.sections.length, 1);
  assert.deepEqual(gotOk.body.code_files, ['sdpa.py']);
  const props = await post('/api/propositions/list');
  const p = props.body.propositions.find((x) => x.proposition_id === 'P-inbox-scale');
  assert.ok(p);
  assert.equal(p.status, 'tentative', 'inbox propositions must strip mastered status');

  // PC-* scaffold drop applies code and removes file.
  writeFileSync(scaffold.body.inbox_proposal_path, JSON.stringify({
    code: [{ filename: 'test_sdpa.py', content: 'assert True\n' }],
  }));
  const codeList = await post('/api/papers/code/list', { paper_id: 'arxiv-1706.03762' });
  assert.deepEqual(codeList.body.filenames, ['sdpa.py', 'test_sdpa.py']);
  assert.equal(existsSync(scaffold.body.inbox_proposal_path), false);

  // N-* note drop creates/updates note.
  writeFileSync(note.body.agent_handoff.inbox_proposal_path, JSON.stringify({
    notes: [{ note_id: note.body.note.note_id, body_md: 'Expanded by agent' }],
  }));
  const notesList = await post('/api/notes/list');
  assert.equal(notesList.body.notes.find((n) => n.note_id === note.body.note.note_id).body_md, 'Expanded by agent');
});

test('M-03 & M-05: sandbox config, proxy-aware DNS skip, local_path mount, and delete/remove routes', async (t) => {
  const sidecar = JSON.parse(readFileSync(join(SIDECAR, 'sidecar.json'), 'utf8'));
  assert.deepEqual(sidecar.sandbox.allowed_http_hosts, [
    'export.arxiv.org',
    'arxiv.org',
    'openreview.net',
    'aclanthology.org',
    'proceedings.mlr.press',
    'proceedings.neurips.cc',
    'raw.githubusercontent.com',
    'github.com',
  ]);
  const pkg = JSON.parse(readFileSync(join(SIDECAR, 'package.json'), 'utf8'));
  assert.equal(pkg.engines.node, '>=22.21 <23 || >=24.5');

  // With HTTPS_PROXY set, default dnsLookup is skipped, lexical publicHost still runs, injected lookupImpl still runs.
  const prevProxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8888';
  t.after(() => {
    if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevProxy;
  });
  let fetched = 0;
  const bytes = await fetchSafeBytes('https://export.arxiv.org/api/query?id_list=1706.03762', {
    fetchImpl: async () => { fetched += 1; return { status: 200, headers: new Headers(), text: async () => 'ok' }; },
    timeoutMs: 2000,
    maxBytes: 1024,
  });
  assert.equal(bytes.toString('utf8'), 'ok');
  assert.equal(fetched, 1);
  await assert.rejects(() => fetchSafeBytes('https://secret.corp/a', {
    fetchImpl: async () => ({ status: 200, headers: new Headers(), text: async () => 'nope' }),
    timeoutMs: 2000,
    maxBytes: 1024,
  }), (e) => e.code === 'invalid_url');
  let customLookupCalled = 0;
  await assert.rejects(() => fetchSafeBytes('https://export.arxiv.org/a', {
    fetchImpl: async () => ({ status: 200, headers: new Headers(), text: async () => 'nope' }),
    lookupImpl: async () => { customLookupCalled += 1; return [{ address: '127.0.0.1' }]; },
    timeoutMs: 2000,
    maxBytes: 1024,
  }), (e) => e.reason === 'host_not_allowed');
  assert.equal(customLookupCalled, 1);

  // network_unavailable hint mentions sandbox.allowed_http_hosts and >=22.21.
  const pr = new PaperReaderStore({
    dataRoot: tempDir(t),
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
  });
  const failOpen = await pr.open({ arxiv_id_or_url: '1706.03762' });
  assert.equal(failOpen.fetch_status.reason, 'network_unavailable');
  assert.ok(failOpen.fetch_status.manual_hint.includes('sandbox.allowed_http_hosts'));
  assert.ok(failOpen.fetch_status.manual_hint.includes('>=22.21'));

  // validateRemoteUrl stays strictly https.
  assert.throws(() => validateRemoteUrl(`file://${FIXTURES}`), apiErr(400, 'invalid_git_url'));

  if (!hasGit) return;
  const hostWs = new Workspace({ dataRoot: tempDir(t), mode: 'host' });
  t.after(() => hostWs.close());
  await assert.rejects(
    () => hostWs.repo.addSeries({ series_id: 'loc-a', local_path: FIXTURES }),
    apiErr(403, 'local_path_standalone_only'),
  );

  const previewRoot = tempDir(t);
  const w = new Workspace({ dataRoot: previewRoot, mode: 'preview' });
  t.after(() => w.close());
  await assert.rejects(() => w.repo.addSeries({ series_id: 'loc-rel', local_path: './fixtures' }), apiErr(400, 'invalid_local_path'));
  await assert.rejects(() => w.repo.addSeries({ series_id: 'loc-in', local_path: join(previewRoot, 'sub') }), (e) => e instanceof ApiError);
  const linkPath = join(tempDir(t), 'link-course');
  symlinkSync(FIXTURES, linkPath);
  await assert.rejects(() => w.repo.addSeries({ series_id: 'loc-sym', local_path: linkPath }), apiErr(400, 'invalid_local_path'));

  const mounted = await w.repo.addSeries({ series_id: 'loc-ok', local_path: FIXTURES });
  assert.equal(mounted.active_series_id, 'loc-ok');
  assert.ok(mounted.series.some((s) => s.series_id === 'loc-ok'));
  // M-05: removeSeries unmounts cleanly and leaves active_series_id null.
  const removed = await w.repo.removeSeries({ series_id: 'loc-ok' });
  assert.equal(removed.active_series_id, null);
  assert.equal(removed.series.some((s) => s.series_id === 'loc-ok'), false);

  // M-05: paper/code/pdf delete routes + related_papers clear.
  await w.papers.open({
    paper_id: 'arxiv-1706.03762',
    title: 'Attention',
    fetch_remote: false,
    related_papers: [{ title: 'Ref', relation: 'prerequisite' }],
  });
  w.papers.uploadPdf({ paper_id: 'arxiv-1706.03762', pdf_base64: SAMPLE_PDF_A.toString('base64') });
  w.papers.saveCode({ paper_id: 'arxiv-1706.03762', filename: 'a.py', content: 'x=1\n' });
  assert.equal(w.papers.update({ paper_id: 'arxiv-1706.03762', related_papers: [] }).paper.related_papers.length, 0);
  assert.equal(w.papers.deleteCode({ paper_id: 'arxiv-1706.03762', filename: 'a.py' }).deleted, true);
  assert.equal(w.papers.deletePdf({ paper_id: 'arxiv-1706.03762' }).deleted, true);
  assert.equal(w.papers.delete({ paper_id: 'arxiv-1706.03762' }).deleted, true);
  assert.equal(w.papers.list().total, 0);
});

test('M-04: byte-length caps before write, corrupt paper isolation, propositions temp-map load, prompt quarantine', async (t) => {
  const root = tempDir(t);
  const notes = new NotesStore({ dataRoot: root, maxFileBytes: 400 });
  notes.create({ title: 'small', body_md: 'ok' });
  assert.throws(() => notes.create({ title: 'big', body_md: 'x'.repeat(500) }), apiErr(413, 'notes_too_large'));
  assert.equal(notes.list().total, 1);

  const papers = new PaperReaderStore({ dataRoot: root, maxPaperJsonBytes: 900 });
  await papers.open({ paper_id: 'arxiv-1706.03762', title: 'Attention', fetch_remote: false });
  await assert.rejects(
    () => papers.open({ paper_id: 'arxiv-2205.14135', title: 'Flash', abstract_md: 'z'.repeat(1200), fetch_remote: false }),
    apiErr(413, 'paper_too_large'),
  );
  // Corrupt paper isolated in list(), and still deletable.
  const corruptDir = join(root, 'learner_repo', 'papers', 'paper-corrupt-1');
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, 'paper.json'), '{not valid json');
  const plist = papers.list();
  assert.equal(plist.papers.some((p) => p.paper_id === 'arxiv-1706.03762'), true);
  const bad = plist.papers.find((p) => p.paper_id === 'paper-corrupt-1');
  assert.equal(bad.unreadable, true);
  assert.equal(bad.error, 'paper_corrupt');
  assert.equal(papers.delete({ paper_id: 'paper-corrupt-1' }).deleted, true);

  // PropositionLedger refuses corrupt snapshot and refuses mutation without marking loaded.
  const propFile = join(root, 'learner_repo', 'propositions', 'standalone.jsonl');
  mkdirSync(dirname(propFile), { recursive: true });
  writeFileSync(propFile, '{"proposition_id":"P-ok","concept_id":"m.a","claim_md":"ok","kind":"definition"}\n{broken\n');
  const ledger = new PropositionLedger({ dataRoot: root });
  assert.throws(() => ledger.list(), apiErr(503, 'storage_unavailable'));
  assert.throws(() => ledger.upsert({ proposition_id: 'P-new', concept_id: 'm.a', claim_md: 'x', kind: 'definition' }), apiErr(503, 'storage_unavailable'));

  // PromptOverrideStore quarantines corrupt and role-mismatched files instead of wiping silently.
  const poDir = join(root, 'prompt_overrides');
  mkdirSync(poDir, { recursive: true });
  writeFileSync(join(poDir, 'tutor.json'), '{corrupt history');
  writeFileSync(join(poDir, 'prober.json'), JSON.stringify({ role: 'tutor', current_revision: 3 }));
  const po = new PromptOverrideStore({ dataRoot: root });
  assert.equal(po.get('tutor').is_custom, false);
  assert.equal(po.get('prober').is_custom, false);
  const files = readdirSync(poDir);
  assert.ok(files.some((f) => f.startsWith('tutor.json.corrupt.')));
  assert.ok(files.some((f) => f.startsWith('prober.json.corrupt.')));
});

test('M-06, M-08, M-09, M-10, M-11, M-16, M-17: pedagogy, section matching, PDF seed, FSRS, spoof guards', async (t) => {
  // M-08: contradictory evidence rejected.
  assert.throws(() => applyPropositionEvidence({ mastery: 0.3 }, { correct: false, status: 'mastered' }), apiErr(400, 'contradictory_evidence'));

  // M-17: dangling premise reported as missing_premise.
  const broken = findBrokenPremises([{ proposition_id: 'P-a', premises: ['P-missing'] }], 'P-a');
  assert.equal(broken.length, 1);
  assert.equal(broken[0].reason, 'missing_premise');

  // M-17: Unicode Cf / NFKC spoof detection.
  assert.equal(hasProtocolSpoof('LEARNING\u200B_STUDIO_ASK_V1'), true);
  assert.equal(hasProtocolSpoof('\uFF2C\uFF25\uFF21\uFF32\uFF2E\uFF29\uFF2E\uFF27_STUDIO_'), true);

  // M-17: fsrsCardId includes lecture_id for base lectures + replay migration.
  assert.equal(fsrsCardId({ concept_id: 'm.a', quiz_id: 'Q1', lecture_id: 'L01' }), 'L01:m.a:Q1');
  assert.equal(fsrsCardId({ concept_id: 'm.a', quiz_id: 'Q1', lecture_id: 'L02' }), 'L02:m.a:Q1');
  const replayed = replayFsrsFromEvents([
    { type: 'quiz_answered', card_id: 'm.a:Q1', concept_id: 'm.a', quiz_id: 'Q1', lecture_id: 'L01', correct: true, counted: true, ts: 1000 },
    { type: 'quiz_answered', concept_id: 'm.a', quiz_id: 'Q1', lecture_id: 'L01', correct: true, counted: false, ts: 2000 },
  ]);
  assert.equal(replayed['L01:m.a:Q1'].reps, 1);

  // M-11: findActiveSection normalization.
  const paper = {
    sections: [
      { section_id: '3.2.1', title: 'Scaled Dot-Product Attention' },
      { section_id: '2.1.2', title: 'Low-Rank Key-Value Joint Compression' },
      { section_id: 'Appendix A.1', title: 'Proof of Lemma 1' },
      { section_id: 'B', title: 'Additional Training Details' },
    ],
  };
  assert.equal(findActiveSection(paper, '§3.2.1').section_id, '3.2.1');
  assert.equal(findActiveSection(paper, '§2.1.2 & §2.1.3 (Eqs. 9–19)').section_id, '2.1.2');
  assert.equal(findActiveSection(paper, 'Section 3.2.1–3.2.2').section_id, '3.2.1');
  assert.equal(findActiveSection(paper, 'Appendix A.1 (Theorem 1)').section_id, 'Appendix A.1');
  assert.equal(findActiveSection(paper, 'App. B').section_id, 'B');
  assert.equal(findActiveSection(paper, 'low rank key value').section_id, '2.1.2');

  // M-16: saveCode preserves omitted fields & clears on null; open skips cached arXiv refetch unless refresh:true; PDF SHA-256 seed; note author flip.
  const root = tempDir(t);
  let metaCalls = 0;
  let atomTitle = 'Original Title';
  const pr = new PaperReaderStore({
    dataRoot: root,
    fetchImpl: async (url) => {
      if (url.includes('export.arxiv.org')) {
        metaCalls += 1;
        return { status: 200, headers: new Headers(), text: async () => SAMPLE_ATOM(atomTitle) };
      }
      return { status: 200, headers: new Headers(), arrayBuffer: async () => SAMPLE_PDF_A };
    },
  });
  await pr.open({ arxiv_id_or_url: '1706.03762' });
  assert.equal(metaCalls, 1);
  atomTitle = 'Updated Title';
  const cached = await pr.open({ arxiv_id_or_url: '1706.03762' });
  assert.equal(metaCalls, 1, 'cached arXiv metadata must not refetch');
  assert.equal(cached.paper.title, 'Original Title');
  const refreshed = await pr.open({ arxiv_id_or_url: '1706.03762', refresh: true });
  assert.equal(metaCalls, 2);
  assert.equal(refreshed.paper.title, 'Updated Title');

  pr.saveCode({ paper_id: 'arxiv-1706.03762', filename: 'k.py', content: 'a=1', language: 'python', section: '3.2', note: 'keep' });
  pr.saveCode({ paper_id: 'arxiv-1706.03762', filename: 'k.py', content: 'a=2' });
  const k1 = pr.readCode({ paper_id: 'arxiv-1706.03762', filename: 'k.py' });
  assert.equal(k1.language, 'python');
  assert.equal(k1.section, '3.2');
  assert.equal(k1.note, 'keep');
  pr.saveCode({ paper_id: 'arxiv-1706.03762', filename: 'k.py', content: 'a=3', note: null });
  assert.equal(pr.readCode({ paper_id: 'arxiv-1706.03762', filename: 'k.py' }).note, undefined);

  const upA = pr.uploadPdf({ pdf_base64: SAMPLE_PDF_A.toString('base64'), filename: 'main.pdf' });
  const upB = pr.uploadPdf({ pdf_base64: SAMPLE_PDF_B.toString('base64'), filename: 'main.pdf' });
  assert.notEqual(upA.paper.paper_id, upB.paper.paper_id);

  const notes = new NotesStore({ dataRoot: root });
  const llmNote = notes.create({ author: 'llm', title: 'Draft', body_md: 'v1' }).note;
  const edited = notes.update({ note_id: llmNote.note_id, body_md: 'v2 human edit' }).note;
  assert.equal(edited.author, 'llm_assisted');

  // M-06, M-09, M-10, M-17 (studio).
  const sRoot = tempDir(t);
  const studio = new LearningStudio({ dataRoot: sRoot, seriesId: 's1', curriculumDir: FIXTURES });
  t.after(() => studio.close());

  // M-17: fsrsDue now_ms bounds, gaps strictKeys, unknown concept on course ledger, quizSubmit proposition checks.
  assert.throws(() => studio.fsrsDue({ now_ms: 9e15 }), apiErr(400, 'invalid_time'));
  assert.throws(() => studio.gaps({ rogue: 1 }), apiErr(400, 'unknown_field'));
  assert.throws(() => studio.gaps({ series_id: 'other' }), apiErr(409, 'series_changed'));
  assert.throws(() => studio.upsertProposition({
    proposition_id: 'P-bad-concept', concept_id: 'nonexistent.concept', claim_md: 'x', kind: 'definition',
  }), apiErr(400, 'invalid_proposition'));
  const firstConcept = studio.curriculum.graph.list[0].concept_id;
  studio.upsertProposition({ proposition_id: 'P-prem', concept_id: firstConcept, claim_md: 'Premise.', kind: 'definition' });
  studio.upsertProposition({ proposition_id: 'P-main', concept_id: firstConcept, claim_md: 'Main.', kind: 'mechanism', premises: ['P-prem'] });

  // M-10: ASK_V1 includes broken_premises and recommended_citations.
  const asked = studio.ask({ request_id: randomUUID(), lecture_id: 'L01', pin: { segment_id: null }, question_text: 'Explain this?' });
  const askCtx = JSON.parse(asked.prompt.split('\n').pop().slice('CONTEXT_JSON: '.length));
  const mainCtx = askCtx.propositions.find((p) => p.proposition_id === 'P-main');
  assert.ok(mainCtx);
  assert.ok(Array.isArray(mainCtx.broken_premises));
  assert.ok(Array.isArray(mainCtx.recommended_citations));

  // M-09: probeAnswer requires session_id, restart archives prior as abandoned.
  const p0 = studio.probeStart({ max_questions: 2 });
  assert.throws(() => studio.probeAnswer({ concept_id: p0.question.concept_id, quiz_id: p0.question.quiz_id, answer_index: 0 }), apiErr(400, 'missing_session_id'));
  const p1 = studio.probeStart({ max_questions: 2, restart: true });
  assert.notEqual(p1.session_id, p0.session_id);
  assert.equal(studio.course().learner_state.probe_history.at(-1).status, 'abandoned');
  // Bound to served question.
  const otherConcept = studio.curriculum.graph.list.find((c) => c.concept_id !== p1.question.concept_id && c.remedial_pop_questions?.length);
  if (otherConcept) {
    assert.throws(() => studio.probeAnswer({
      session_id: p1.session_id,
      concept_id: otherConcept.concept_id,
      quiz_id: otherConcept.remedial_pop_questions[0].quiz_id,
      answer_index: 0,
    }), apiErr(409, 'probe_question_mismatch'));
  }

  // M-06: delete propositions.jsonl after upsert -> heals on reload from WAL'd pending_propositions.
  const l01Quiz = studio.curriculum.lecture('L01').quizzes[0];
  assert.throws(() => studio.quizSubmit({
    attempt_id: randomUUID(), lecture_id: 'L01', quiz_id: l01Quiz.quiz_id, answer_index: 0, proposition_id: 'P-does-not-exist',
  }), apiErr(404, 'unknown_proposition'));
  const mismatchConcept = studio.curriculum.graph.list.find((c) => !(studio.curriculum.quizKey('L01', l01Quiz.quiz_id).concept_ids || []).includes(c.concept_id));
  if (mismatchConcept) {
    studio.upsertProposition({ proposition_id: 'P-mismatch', concept_id: mismatchConcept.concept_id, claim_md: 'Other.', kind: 'definition' });
    assert.throws(() => studio.quizSubmit({
      attempt_id: randomUUID(), lecture_id: 'L01', quiz_id: l01Quiz.quiz_id, answer_index: 0, proposition_id: 'P-mismatch',
    }), apiErr(400, 'proposition_concept_mismatch'));
  }
  // M-06: simulate crash right after upsertProposition's WAL commit (before subsequent commits).
  studio.upsertProposition({ proposition_id: 'P-wal-heal', concept_id: firstConcept, claim_md: 'WAL healed.', kind: 'definition' });
  const propJsonl = join(sRoot, 'learner_repo', 'state', 's1', 'propositions.jsonl');
  unlinkSync(propJsonl);
  studio.close();
  const healed = new LearningStudio({ dataRoot: sRoot, seriesId: 's1', curriculumDir: FIXTURES });
  t.after(() => healed.close());
  assert.ok(healed.listPropositions().propositions.some((p) => p.proposition_id === 'P-wal-heal'));

  // M-17: Storage.inboxIds handles ENOENT.
  const stPaths = layoutFor(tempDir(t), 'def');
  const st = new Storage(stPaths).init();
  t.after(() => st.close());
  rmSync(stPaths.inboxDir, { recursive: true, force: true });
  assert.equal(st.inboxIds().size, 0);
});

test('M-13 & M-14: git index.lock cleanup, MERGE_HEAD detection, authoring redaction/schemas/merge, prompt guards', { skip: !hasGit }, async (t) => {
  // M-14: local book paths redacted from committed files; schemas copied; comment books merged on approve.
  const root = tempDir(t);
  const w = new Workspace({ dataRoot: root, useGit: false });
  t.after(() => w.close());
  const created = w.author.create({
    slug: 'clean-course',
    title: 'Clean Course',
    learning_objective: 'Learn cleanly.',
    remote_url: 'https://github.com/example/clean-course.git',
    books: [{ title: 'Secret Local Book', authors: 'Author', source: '/home/alice/private/book.pdf', chapters: 'Ch 1' }],
  });
  const repoDir = join(root, 'authored_courses', 'clean-course');
  for (const rel of ['source_catalog.json', 'authoring/draft.json', 'COPYRIGHT.md']) {
    const content = readFileSync(join(repoDir, rel), 'utf8');
    assert.ok(!content.includes('/home/alice/private/book.pdf'), `${rel} leaked local path`);
  }
  assert.ok(existsSync(join(repoDir, 'schemas', 'roadmap.schema.json')));
  const rmSchema = JSON.parse(readFileSync(join(repoDir, 'schemas', 'roadmap.schema.json'), 'utf8'));
  assert.equal(rmSchema.properties.lectures.minItems, 1);

  // Add a book in graph comment; approve merges & dedupes books and activates book-to-course.
  const noBook = w.author.create({ slug: 'merge-books', title: 'Merge Books', learning_objective: 'Test' });
  assert.ok(!noBook.prompt.includes('book-to-course'));
  w.author.comment({
    series_id: 'merge-books',
    comment: 'Use this book',
    books: [{ title: 'Added Book', authors: 'Bob', source: '/Users/bob/book.pdf', chapters: 'Ch 2' }],
  });
  w.settings.update({ settings: { authoring: { auto_commit: false } } });
  const approved = w.author.approve({ series_id: 'merge-books' });
  assert.equal(approved.draft.books.length, 1);
  assert.equal(approved.draft.books[0].title, 'Added Book');
  assert.ok(!approved.draft.books[0].source.includes('/Users/bob'));
  assert.ok(approved.prompt.includes('skills/book-to-course/SKILL.md'));
  assert.ok(approved.prompt.includes('do NOT auto-commit'));

  const swarmPrompt = buildSwarmPrompt({
    draft: { ...created.draft, parallel_workers: 2 },
    repoPath: repoDir,
    draftPath: join(repoDir, 'authoring/draft.json'),
    autoCommit: false,
  });
  assert.ok(swarmPrompt.includes('Do NOT push automatically'));
  assert.ok(!swarmPrompt.includes('Push completed commits to'));

  // M-13: fresh index.lock is preserved with git_index_locked; stale (>60s) index.lock is cleaned up; MERGE_HEAD surfaced.
  const gRoot = tempDir(t);
  const gw = new Workspace({ dataRoot: gRoot, mode: 'preview' });
  gw.close();
  const lRepo = join(gRoot, 'learner_repo');
  const idxLock = join(lRepo, '.git', 'index.lock');
  writeFileSync(idxLock, 'fresh');
  const gwFresh = new Workspace({ dataRoot: gRoot, mode: 'preview' });
  assert.equal(gwFresh.gitState, 'git_index_locked');
  assert.equal(existsSync(idxLock), true);
  gwFresh.close();

  const staleDate = new Date(Date.now() - 120_000);
  utimesSync(idxLock, staleDate, staleDate);
  const gw2 = new Workspace({ dataRoot: gRoot, mode: 'preview' });
  assert.equal(gw2.gitState, 'ok');
  assert.equal(existsSync(idxLock), false);
  gw2.close();

  writeFileSync(join(lRepo, '.git', 'MERGE_HEAD'), `${git(lRepo, 'rev-parse', 'HEAD')}\n`);
  const gw3 = new Workspace({ dataRoot: gRoot, mode: 'preview' });
  assert.equal(gw3.gitState, 'merge_in_progress');
  gw3.close();
  unlinkSync(join(lRepo, '.git', 'MERGE_HEAD'));

  // M-17: corrupt pulled learner_state.json rolls back HEAD.
  const remote = tempDir(t);
  git(remote, 'init', '--bare', '-b', 'main');
  const gw4 = new Workspace({ dataRoot: tempDir(t), mode: 'preview' });
  t.after(() => gw4.close());
  await gw4.repo.addSeries({ series_id: 's1', local_path: FIXTURES });
  const r4 = join(gw4.dataRoot, 'learner_repo');
  git(r4, 'remote', 'add', 'origin', remote);
  await gw4.repo.sync({ push: true });
  const headBefore = git(r4, 'rev-parse', 'HEAD');
  const peer = tempDir(t);
  git(peer, 'clone', remote, 'clone');
  const pRepo = join(peer, 'clone');
  git(pRepo, 'config', 'user.name', 'Test');
  git(pRepo, 'config', 'user.email', 't@example.invalid');
  mkdirSync(join(pRepo, 'state', 's1'), { recursive: true });
  writeFileSync(join(pRepo, 'state', 's1', 'learner_state.json'), '{corrupt json');
  git(pRepo, 'add', 'state/s1/learner_state.json');
  git(pRepo, 'commit', '-m', 'corrupt');
  git(pRepo, 'push', 'origin', 'main');
  await assert.rejects(() => gw4.repo.sync({ push: false }), apiErr(409, 'remote_state_corrupt'));
  assert.equal(git(r4, 'rev-parse', 'HEAD'), headBefore);
});

test('M-15, M-18 & M-01 standalone: course-neutral copy, no removed legacy agent, --k v args, standalone proxy, mcpHosted preload', async (t) => {
  const removedAgentId = ['as', 'tra'].join('');
  assert.equal(DEFAULT_AGENTS.some((a) => a.id === removedAgentId), false);
  const pluginJson = readFileSync(join(REPO_ROOT, 'plugin', 'plugin.json'), 'utf8');
  assert.ok(!/\b(jax|llm|jvp|vjp)\b/i.test(pluginJson));
  const preload = previewPreload(false, { mcpHosted: true });
  assert.ok(preload.includes("dataset.mcpHosted = 'true'"));
  assert.ok(preload.includes('Local (MCP)'));
  const zedRs = readFileSync(join(REPO_ROOT, 'platforms', 'zed', 'src', 'lib.rs'), 'utf8');
  assert.ok(zedRs.includes('is_file()') && zedRs.includes('server_path'));
  const vscodeJs = readFileSync(join(REPO_ROOT, 'platforms', 'vscode', 'src', 'extension.js'), 'utf8');
  assert.ok(vscodeJs.includes('no_course_mounted') && vscodeJs.includes('Open in external browser'));

  // M-15 (--k v) + M-01 (second standalone process proxies to first via .writer.endpoint).
  const dataRoot = tempDir(t);
  const s1 = await spawnStandalone(t, ['--no-git', '--data-dir', dataRoot]);
  const s2 = await spawnStandalone(t, ['--no-git', '--data-dir', dataRoot]);
  const created = await fetch(`http://127.0.0.1:${s2.port}/api/notes/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': s2.token },
    body: JSON.stringify({ title: 'Via proxy', body_md: 'Hello' }),
  });
  assert.equal(created.status, 200);
  const listed = await fetch(`http://127.0.0.1:${s1.port}/api/notes/list`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': s1.token },
    body: '{}',
  }).then((r) => r.json());
  assert.equal(listed.total, 1);
  assert.equal(listed.notes[0].title, 'Via proxy');
});
