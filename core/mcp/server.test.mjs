/**
 * @fileoverview End-to-end JSON-RPC 2.0 stdio tests for `core/mcp/server.mjs`.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, 'server.mjs');
const FLAGSHIP_COURSE = join(HERE, '..', '..', 'courses', 'llm-research-engineer-2027');
const FIXTURE_COURSE = join(HERE, '..', '..', 'plugin', 'sidecars', 'learning_studio', 'test', 'fixtures', 'curriculum');
const HAS_FLAGSHIP = existsSync(join(FLAGSHIP_COURSE, 'course.json'));
const TEST_COURSE = HAS_FLAGSHIP ? FLAGSHIP_COURSE : FIXTURE_COURSE;
const TEST_SERIES_ID = HAS_FLAGSHIP ? 'llm-research-engineer-2027' : 'fixture-series';
const TEST_TOTAL_LECTURES = HAS_FLAGSHIP ? 24 : 5;
const TEST_EVOLVE_LECTURE = HAS_FLAGSHIP ? 'L20' : 'L01';

const temps = [];
const children = [];

after(() => {
  for (const child of children) {
    if (child.exitCode === null) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }
  }
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
});

class McpClient {
  #child;
  #nextId = 1;
  #pending = new Map();
  #buf = '';
  #stderr = '';
  #exited;

  constructor(dataDir, extraArgs = [], extraEnv = {}) {
    this.#child = spawn(process.execPath, [SERVER, `--data-dir=${dataDir}`, ...extraArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '', ...extraEnv },
    });
    children.push(this.#child);
    this.#child.stderr.on('data', (chunk) => { this.#stderr += chunk.toString('utf8'); });
    this.#child.stdout.on('data', (chunk) => {
      this.#buf += chunk.toString('utf8');
      let nl;
      while ((nl = this.#buf.indexOf('\n')) !== -1) {
        const line = this.#buf.slice(0, nl).trim();
        this.#buf = this.#buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const entry = this.#pending.get(msg.id);
        if (entry) {
          this.#pending.delete(msg.id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      }
    });
    this.#exited = new Promise((resolve) => this.#child.once('exit', (code) => {
      for (const [, entry] of this.#pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`server exited (code ${code})\nstderr:\n${this.#stderr}`));
      }
      this.#pending.clear();
      resolve(code);
    }));
  }

  get stderr() { return this.#stderr; }

  notify(method, params) {
    const payload = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
    this.#child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params, timeoutMs = 20000) {
    const id = this.#nextId++;
    const payload = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`timed out waiting for ${method} (id=${id})\nstderr:\n${this.#stderr}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async callTool(name, args = {}) {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.equal(res.error, undefined, `unexpected JSON-RPC error for ${name}: ${JSON.stringify(res.error)}`);
    assert.ok(Array.isArray(res.result.content) && res.result.content.length >= 1);
    const data = JSON.parse(res.result.content[0].text);
    return { isError: Boolean(res.result.isError), data };
  }

  async close() {
    this.#child.stdin.end();
    return this.#exited;
  }
}

const EXPECTED_TOOLS = [
  'learning_studio_status',
  'get_current_lecture',
  'get_next_step',
  'submit_quiz_answer',
  'update_progress',
  'record_question',
  'submit_remediation_proposal',
  'get_settings',
  'update_settings',
  'create_course_draft',
  'add_graph_comment',
  'approve_concept_graph',
  'evolve_course',
  'configure_course_remotes',
  'push_course_branch',
  'launch_studio_ui',
  'get_due_reviews',
  'start_diagnostic_probe',
  'submit_probe_answer',
  'list_propositions',
  'upsert_proposition',
  'get_prompt_overrides',
  'update_prompt_override',
  'reset_prompt_override',
  'list_notes',
  'save_note',
  'delete_note',
  'open_paper',
  'list_papers',
  'get_paper',
  'update_paper',
  'probe_paper',
  'list_paper_code',
  'read_paper_code',
  'save_paper_code',
  'request_paper_code_scaffold',
  'ls_get_learner_context',
  'ls_teaching_lines',
  'ls_answer_check',
  'ls_list_topics',
  'ls_get_topic',
  'ls_edit_topic_page',
  'ls_declare_fluency',
  'ls_correct_topic',
  'ls_erase',
  'ls_refresher',
  'ls_record_nudge',
];

test('MCP stdio round-trip: initialize, tools, settings, authoring, resources, and UI launch', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ls-mcp-test-'));
  temps.push(dataDir);
  const client = new McpClient(dataDir, [`--curriculum-dir=${TEST_COURSE}`, `--series-id=${TEST_SERIES_ID}`]);

  // 1. Initialize & handshake.
  const init = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '0.0.1' },
  });
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(init.result.serverInfo.name, 'learning-studio');
  assert.ok(init.result.capabilities.tools);
  assert.ok(init.result.capabilities.resources);
  client.notify('notifications/initialized');

  const ping = await client.request('ping');
  assert.deepEqual(ping.result, {});

  // 2. tools/list.
  const list = await client.request('tools/list');
  const names = list.result.tools.map((t) => t.name);
  for (const expected of EXPECTED_TOOLS) {
    assert.ok(names.includes(expected), `missing tool: ${expected}`);
  }

  // 3. learning_studio_status.
  const status0 = await client.callTool('learning_studio_status');
  assert.equal(status0.isError, false);
  assert.equal(status0.data.active_series_id, TEST_SERIES_ID);
  assert.equal(status0.data.progress.total_lectures, TEST_TOTAL_LECTURES);
  assert.equal(status0.data.ui_server.running, false);

  // 4. get_current_lecture (no answer keys leaked) & lecture resource on bundled course.
  const lec = await client.callTool('get_current_lecture', { lecture_id: 'L01', segment_id: 'L01.S09' });
  assert.equal(lec.isError, false);
  assert.equal(lec.data.lecture_id, 'L01');
  assert.equal(lec.data.active_segment_id, 'L01.S09');
  assert.ok(Array.isArray(lec.data.base.quizzes) && lec.data.base.quizzes.length > 0);
  for (const q of lec.data.base.quizzes) {
    assert.equal('answer_index' in q, false, 'answer_index must be stripped');
    assert.equal('correct_index' in q, false, 'correct_index must be stripped');
    assert.equal('answer_key' in q, false, 'answer_key must be stripped');
    assert.equal('explanation' in q, false, 'explanation must be stripped');
  }
  const resLec = await client.request('resources/read', { uri: 'learning-studio://lecture/L01' });
  const parsedLec = JSON.parse(resLec.result.contents[0].text);
  assert.ok(Array.isArray(parsedLec.base.quizzes) && parsedLec.base.quizzes.length > 0);
  assert.equal('answer_index' in parsedLec.base.quizzes[0], false);

  // 5. record_question & submit_remediation_proposal.
  const asked = await client.callTool('record_question', {
    lecture_id: 'L01',
    segment_id: 'L01.S09',
    question_text: 'Wait, what is a Jacobian?',
  });
  assert.equal(asked.isError, false);
  assert.match(asked.data.question_id, /^Q-/);
  assert.equal(asked.data.local.severity, HAS_FLAGSHIP ? 'moderate' : 'severe');
  assert.ok(asked.data.prompt.startsWith('LEARNING_STUDIO_ASK_V1'));

  const applied = await client.callTool('submit_remediation_proposal', {
    proposal: {
      schema_version: 1,
      question_id: asked.data.question_id,
      decision: 'bridge',
      rationale: 'Definitional question about tier-1 Jacobian during tier-2 VJP.',
      detected_concepts: [{ concept_id: 'math.jacobian', probe: 'definitional', confidence: 0.9 }],
      primary_concept_id: 'math.jacobian',
      answer_summary: 'Explained the Jacobian matrix and JVP vs VJP.',
      proposed_ops: [],
      unmapped_concept: null,
    },
  });
  assert.equal(applied.isError, false);
  assert.equal(applied.data.applied, true);

  // 6. get_settings & update_settings.
  const s0 = await client.callTool('get_settings');
  assert.equal(s0.isError, false);
  assert.equal(s0.data.ok, true);
  assert.equal(s0.data.settings.authoring.parallel_workers, 3);

  const s1 = await client.callTool('update_settings', {
    settings: { authoring: { parallel_workers: 5 } },
  });
  assert.equal(s1.isError, false);
  assert.equal(s1.data.settings.authoring.parallel_workers, 5);

  const s2 = await client.callTool('get_settings');
  assert.equal(s2.data.settings.authoring.parallel_workers, 5);

  const sBad = await client.callTool('update_settings', {
    settings: { authoring: { parallel_workers: 99 } },
  });
  assert.equal(sBad.isError, true);

  // 7. v2 pedagogy, prompt overrides, study notes, and paper reader tools (while bundled course is active).
  const props0 = await client.callTool('list_propositions', { limit: undefined });
  assert.equal(props0.isError, false, `list_propositions failed: ${JSON.stringify(props0.data)}`);
  assert.ok(Array.isArray(props0.data.propositions));
  if (HAS_FLAGSHIP) assert.ok(props0.data.propositions.length >= 1, 'bundled course exposes authored propositions');

  const upProp = await client.callTool('upsert_proposition', {
    proposition: {
      proposition_id: 'P-mcp-smoke-claim',
      concept_id: 'math.jacobian',
      claim_md: 'Reverse-mode AD computes vector-Jacobian products in O(1) passes per scalar loss.',
      kind: 'mechanism',
      premises: [],
      citations: [{ title: 'Automatic Differentiation in Machine Learning: a Survey', section: 'Section 3.2', pages: '10-12' }],
    },
    origin: 'paper',
  });
  assert.equal(upProp.isError, false, `upsert_proposition failed: ${JSON.stringify(upProp.data)}`);
  assert.equal(upProp.data.proposition.proposition_id, 'P-mcp-smoke-claim');

  const probeStart = await client.callTool('start_diagnostic_probe', { phase_id: 'P1', max_questions: 1 });
  assert.equal(probeStart.isError, false, `start_diagnostic_probe failed: ${JSON.stringify(probeStart.data)}`);
  assert.ok(probeStart.data.question && probeStart.data.question.concept_id && probeStart.data.question.quiz_id);
  assert.equal('answer_index' in probeStart.data.question, false);

  const pq = probeStart.data.question;
  const graph = JSON.parse(readFileSync(join(TEST_COURSE, 'concept_graph.json'), 'utf8'));
  const rq = graph.concepts.flatMap((c) => c.remedial_pop_questions || []).find((q) => q.quiz_id === pq.quiz_id);
  const probeAns = await client.callTool('submit_probe_answer', {
    session_id: probeStart.data.session_id,
    concept_id: pq.concept_id,
    quiz_id: pq.quiz_id,
    ...(rq.type === 'numeric' ? { answer: rq.answer } : { answer_index: rq.answer_index }),
    confidence: 'low',
    reasoning_md: 'secret-probe-canary-91827',
  });
  assert.equal(probeAns.isError, false, `submit_probe_answer failed: ${JSON.stringify(probeAns.data)}`);
  assert.equal(probeAns.data.done, true);
  assert.ok(probeAns.data.summary);

  const due = await client.callTool('get_due_reviews', { now_ms: Date.now() + 365 * 86_400_000 });
  assert.equal(due.isError, false, `get_due_reviews failed: ${JSON.stringify(due.data)}`);
  assert.ok(due.data.total_due >= 1);
  assert.equal('concept_title' in due.data.items[0], false, 'FSRS due items must remain un-cued');
  assert.equal('answer_index' in due.data.items[0], false);

  const poList = await client.callTool('get_prompt_overrides');
  assert.equal(poList.isError, false);
  assert.equal(poList.data.roles.length, 7);
  // Direct MCP mutation of prompt overrides is rejected as UI-only (403 ui_only_operation).
  const poUpd = await client.callTool('update_prompt_override', {
    role: 'tutor',
    text: 'Keep answers Socratic and derive shapes explicitly.',
    note: 'mcp test',
  });
  assert.equal(poUpd.isError, true);
  assert.equal(poUpd.data.error, 'ui_only_operation');
  assert.equal(poUpd.data.status, 403);
  const poOne = await client.callTool('get_prompt_overrides', { role: 'tutor' });
  assert.equal(poOne.data.revision, 0);

  const noteCreated = await client.callTool('save_note', {
    scope: 'standalone',
    author: 'llm_assisted',
    title: 'VJP intuition',
    body_md: 'secret-note-canary-44556: reverse mode caches primal activations.',
    tags: ['autodiff'],
    direct_to_llm: true,
    directed_instruction: 'Check for hidden assumptions.',
  });
  assert.equal(noteCreated.isError, false, `save_note create failed: ${JSON.stringify(noteCreated.data)}`);
  const noteId = noteCreated.data.note.note_id;
  assert.ok(noteCreated.data.agent_handoff.prompt.startsWith('LEARNING_STUDIO_NOTE_V1'));

  const noteUpdated = await client.callTool('save_note', {
    note_id: noteId,
    scope: 'standalone',
    pinned: true,
    body_md: 'secret-note-canary-44556: updated with checkpointing tradeoff.',
  });
  assert.equal(noteUpdated.isError, false, `save_note update failed: ${JSON.stringify(noteUpdated.data)}`);
  assert.equal(noteUpdated.data.note.pinned, true);

  const noteList = await client.callTool('list_notes', { scope: 'standalone', tag: 'autodiff' });
  assert.equal(noteList.isError, false);
  assert.equal(noteList.data.total, 1);

  const paperOpened = await client.callTool('open_paper', {
    arxiv_id_or_url: '1706.03762',
    title: 'Attention Is All You Need',
    authors: ['Ashish Vaswani'],
    year: 2017,
    fetch_remote: false,
  });
  assert.equal(paperOpened.isError, false, `open_paper failed: ${JSON.stringify(paperOpened.data)}`);
  assert.equal(paperOpened.data.paper.paper_id, 'arxiv-1706.03762');

  const paperList = await client.callTool('list_papers', { query: 'Attention' });
  assert.equal(paperList.isError, false);
  assert.equal(paperList.data.total, 1);

  const paperGot = await client.callTool('get_paper', { paper_id: 'arxiv-1706.03762' });
  assert.equal(paperGot.isError, false, `get_paper failed: ${JSON.stringify(paperGot.data)}`);
  assert.equal(paperGot.data.paper.paper_id, 'arxiv-1706.03762');

  const paperUpdated = await client.callTool('update_paper', {
    paper_id: 'arxiv-1706.03762',
    venue: 'NeurIPS',
    reading_progress: { status: 'reading', current_page: 4, total_pages: 15 },
  });
  assert.equal(paperUpdated.isError, false, `update_paper failed: ${JSON.stringify(paperUpdated.data)}`);
  assert.equal(paperUpdated.data.paper.venue, 'NeurIPS');
  assert.equal(paperUpdated.data.paper.reading_progress.status, 'reading');

  const paperProbe = await client.callTool('probe_paper', {
    paper_id: 'arxiv-1706.03762',
    section: 'Section 3.2.1',
    page: 4,
    focus: 'derive_math',
    question_text: 'Why scale dot products by sqrt(d_k)?',
  });
  assert.equal(paperProbe.isError, false, `probe_paper failed: ${JSON.stringify(paperProbe.data)}`);
  assert.ok(paperProbe.data.prompt.startsWith('LEARNING_STUDIO_PAPER_PROBE_V1'));
  const probeCtxLine = paperProbe.data.prompt.split('\n').pop();
  const probeCtx = JSON.parse(probeCtxLine.slice('CONTEXT_JSON: '.length));
  assert.ok(probeCtx.inbox_dir && probeCtx.inbox_dir.endsWith('inbox'));
  assert.equal('proposal_path' in probeCtx, false);

  const codeSaved = await client.callTool('save_paper_code', {
    paper_id: 'arxiv-1706.03762',
    filename: 'attention.py',
    content: 'def scale(d_k):\n  return d_k ** -0.5\n',
    language: 'python',
    section: 'Section 3.2.1',
    note: 'Scale helper',
  });
  assert.equal(codeSaved.isError, false, `save_paper_code failed: ${JSON.stringify(codeSaved.data)}`);

  const codeListed = await client.callTool('list_paper_code', { paper_id: 'arxiv-1706.03762' });
  assert.equal(codeListed.isError, false, `list_paper_code failed: ${JSON.stringify(codeListed.data)}`);
  assert.deepEqual(codeListed.data.filenames, ['attention.py']);
  assert.equal(codeListed.data.files[0].language, 'python');
  assert.equal(codeListed.data.files[0].section, 'Section 3.2.1');
  assert.equal(codeListed.data.files[0].note, 'Scale helper');

  const codeRead = await client.callTool('read_paper_code', { paper_id: 'arxiv-1706.03762', filename: 'attention.py' });
  assert.equal(codeRead.isError, false, `read_paper_code failed: ${JSON.stringify(codeRead.data)}`);
  assert.equal(codeRead.data.content, 'def scale(d_k):\n  return d_k ** -0.5\n');
  assert.equal(codeRead.data.language, 'python');
  assert.equal(codeRead.data.section, 'Section 3.2.1');

  // Default origin on mounted upsert_proposition: 'paper' iff provenance.paper_id is set, else 'note'.
  const mountedPaperProp = await client.callTool('upsert_proposition', {
    proposition: {
      proposition_id: 'P-mcp-origin-paper',
      concept_id: 'math.jacobian',
      claim_md: 'Paper-originated claim.',
      kind: 'intuition',
      provenance: { paper_id: 'arxiv-1706.03762' },
    },
  });
  assert.equal(mountedPaperProp.isError, false);
  assert.equal(mountedPaperProp.data.proposition.origin, 'paper');
  const mountedNoteProp = await client.callTool('upsert_proposition', {
    proposition: {
      proposition_id: 'P-mcp-origin-note',
      concept_id: 'math.jacobian',
      claim_md: 'Note-originated claim.',
      kind: 'intuition',
    },
  });
  assert.equal(mountedNoteProp.isError, false);
  assert.equal(mountedNoteProp.data.proposition.origin, 'note');

  const codeBad = await client.callTool('save_paper_code', {
    paper_id: 'arxiv-1706.03762',
    filename: 'run.sh',
    content: 'echo nope\n',
  });
  assert.equal(codeBad.isError, true);

  const scaffold = await client.callTool('request_paper_code_scaffold', {
    paper_id: 'arxiv-1706.03762',
    algorithm_name: 'Scaled Dot-Product Attention',
    framework: 'JAX',
    section: 'Section 3.2.1',
  });
  assert.equal(scaffold.isError, false, `request_paper_code_scaffold failed: ${JSON.stringify(scaffold.data)}`);
  assert.ok(scaffold.data.prompt.startsWith('LEARNING_STUDIO_PAPER_CODE_V1'));

  // 8. create_course_draft, add_graph_comment, approve_concept_graph, configure_course_remotes, evolve_course.
  const created = await client.callTool('create_course_draft', {
    slug: 'mcp-smoke-course',
    title: 'MCP Smoke Course',
    learning_objective: 'Build and test zero-dependency MCP servers.',
    topics: ['JSON-RPC 2.0', 'Tools', 'Resources'],
    books: [{ title: 'Designing Data-Intensive Applications', authors: 'Martin Kleppmann', chapters: 'Ch 1' }],
  });
  assert.equal(created.isError, false, `create_course_draft failed: ${JSON.stringify(created.data)}`);
  assert.equal(created.data.ok, true);
  assert.equal(created.data.draft.series_id, 'mcp-smoke-course');
  assert.equal(created.data.draft.stage, 'explore');
  assert.ok(String(created.data.prompt).includes('LEARNING_STUDIO_AUTHOR_V1'));

  const commented = await client.callTool('add_graph_comment', {
    series_id: 'mcp-smoke-course',
    comment: 'Add a concept node for stdio framing edge cases.',
  });
  assert.equal(commented.isError, false, `add_graph_comment failed: ${JSON.stringify(commented.data)}`);
  assert.equal(commented.data.draft.stage, 'graph_review');

  const approved = await client.callTool('approve_concept_graph', {
    series_id: 'mcp-smoke-course',
    parallel_workers: 4,
  });
  assert.equal(approved.isError, false, `approve_concept_graph failed: ${JSON.stringify(approved.data)}`);
  assert.equal(approved.data.draft.stage, 'approved');
  assert.ok(String(approved.data.prompt).includes('LEARNING_STUDIO_BUILD_SWARM_V1'));

  const badRemote = await client.callTool('configure_course_remotes', {
    series_id: 'mcp-smoke-course',
    origin_url: 'http://example.com/insecure.git',
  });
  assert.equal(badRemote.isError, true);

  const goodRemote = await client.callTool('configure_course_remotes', {
    series_id: 'mcp-smoke-course',
    origin_url: 'https://github.com/example-user/mcp-smoke-course.git',
  });
  assert.equal(goodRemote.isError, false, `configure_course_remotes failed: ${JSON.stringify(goodRemote.data)}`);

  const evolved = await client.callTool('evolve_course', {
    series_id: TEST_SERIES_ID,
    request: 'Add a short note on MCP tool-calling evaluation.',
    target_lectures: [TEST_EVOLVE_LECTURE],
  });
  assert.equal(evolved.isError, false, `evolve_course failed: ${JSON.stringify(evolved.data)}`);
  assert.match(evolved.data.branch, /^course-edit\//);

  const status1 = await client.callTool('learning_studio_status');
  assert.ok(status1.data.authored_drafts.some((d) => d.series_id === 'mcp-smoke-course'));

  // 8. launch_studio_ui (one-time bootstrap URL -> HttpOnly cookie, NEVER leaks bearer token).
  const ui1 = await client.callTool('launch_studio_ui', { theme: 'dark' });
  assert.equal(ui1.isError, false, `launch_studio_ui failed: ${JSON.stringify(ui1.data)}`);
  assert.equal(ui1.data.ok, true);
  assert.equal(ui1.data.already_running, false);
  assert.equal('token' in ui1.data, false, 'launch_studio_ui must never expose bearer token');
  assert.match(ui1.data.url, /^http:\/\/127\.0\.0\.1:\d+\/auth\/bootstrap\?once=[a-f0-9]{48}$/);
  assert.ok(!ui1.data.url.includes('token='), 'launch URL must not contain bearer token');

  const base = `http://127.0.0.1:${ui1.data.port}`;
  assert.equal((await fetch(`${base}/styles.css`)).status, 200);
  assert.equal((await fetch(`${base}/api/course`, { method: 'POST', body: '{}' })).status, 401);
  // The one-time bootstrap nonce is NOT accepted as X-Sidecar-Token.
  const onceNonce = new URL(ui1.data.url).searchParams.get('once');
  assert.equal((await fetch(`${base}/api/course`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': onceNonce },
    body: '{}',
  })).status, 401);
  // Redeeming the one-time URL sets an HttpOnly; SameSite=Strict cookie and redirects.
  const bootRes = await fetch(ui1.data.url, { redirect: 'manual' });
  assert.equal(bootRes.status, 302);
  assert.equal(bootRes.headers.get('location'), '/?theme=dark');
  const setCookie = bootRes.headers.get('set-cookie') || '';
  assert.match(setCookie, /^ls_session=[a-f0-9]{48}; Path=\/; HttpOnly; SameSite=Strict$/);
  const cookiePair = setCookie.split(';')[0];
  // Replaying the one-time bootstrap URL fails.
  assert.equal((await fetch(ui1.data.url, { redirect: 'manual' })).status, 401);
  // Same-origin POST with the HttpOnly cookie succeeds; cross-origin fails.
  const apiRes = await fetch(`${base}/api/course`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookiePair,
      Origin: base,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: '{}',
  });
  assert.equal(apiRes.status, 200);
  const crossRes = await fetch(`${base}/api/course`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookiePair,
      Origin: 'https://evil.example',
      'Sec-Fetch-Site': 'cross-site',
    },
    body: '{}',
  });
  assert.equal(crossRes.status, 401);

  // status ui_server exposes tokenless base URLs only.
  const statusUi = await client.callTool('learning_studio_status');
  assert.equal(statusUi.data.ui_server.running, true);
  assert.equal(statusUi.data.ui_server.studio_url, `${base}/`);
  assert.ok(!JSON.stringify(statusUi.data).includes('token='));

  const ui2 = await client.callTool('launch_studio_ui');
  assert.equal(ui2.data.already_running, true);
  assert.equal(ui2.data.port, ui1.data.port);
  assert.equal('token' in ui2.data, false);
  assert.notEqual(ui2.data.url, ui1.data.url);

  // 9. resources/list & resources/read (including all 8 portable skills and 4 v2 resources).
  const resList = await client.request('resources/list');
  const uris = resList.result.resources.map((r) => r.uri);
  for (const expectedUri of [
    'learning-studio://status',
    'learning-studio://settings',
    'learning-studio://concept-graph',
    'learning-studio://drafts',
    'learning-studio://propositions',
    'learning-studio://notes',
    'learning-studio://papers',
    'learning-studio://prompt-overrides',
    'learning-studio://skill/learning-companion',
    'learning-studio://skill/learning-tutor',
    'learning-studio://skill/course-author',
    'learning-studio://skill/course-evolve',
    'learning-studio://skill/book-to-course',
    'learning-studio://skill/paper-reader',
    'learning-studio://skill/study-notes',
    'learning-studio://skill/nudge',
  ]) {
    assert.ok(uris.includes(expectedUri), `missing resource: ${expectedUri}`);
  }

  const resStatus = await client.request('resources/read', { uri: 'learning-studio://status' });
  assert.equal(resStatus.result.contents[0].mimeType, 'application/json');
  const resSkill = await client.request('resources/read', { uri: 'learning-studio://skill/learning-tutor' });
  assert.match(resSkill.result.contents[0].text, /LEARNING_STUDIO_ASK_V1/);
  const resPaperSkill = await client.request('resources/read', { uri: 'learning-studio://skill/paper-reader' });
  assert.match(resPaperSkill.result.contents[0].text, /LEARNING_STUDIO_PAPER_PROBE_V1/);
  const resNoteSkill = await client.request('resources/read', { uri: 'learning-studio://skill/study-notes' });
  assert.match(resNoteSkill.result.contents[0].text, /LEARNING_STUDIO_NOTE_V1/);
  const resGraph = await client.request('resources/read', { uri: 'learning-studio://concept-graph' });
  assert.equal(resGraph.result.contents[0].mimeType, 'application/json');
  const resDrafts = await client.request('resources/read', { uri: 'learning-studio://drafts' });
  assert.ok(JSON.parse(resDrafts.result.contents[0].text).length >= 1);
  const resProps = await client.request('resources/read', { uri: 'learning-studio://propositions' });
  assert.ok(Array.isArray(JSON.parse(resProps.result.contents[0].text).propositions));
  const resNotes = await client.request('resources/read', { uri: 'learning-studio://notes' });
  assert.equal(JSON.parse(resNotes.result.contents[0].text).total, 1);
  const resPapers = await client.request('resources/read', { uri: 'learning-studio://papers' });
  assert.equal(JSON.parse(resPapers.result.contents[0].text).total, 1);
  const resPrompts = await client.request('resources/read', { uri: 'learning-studio://prompt-overrides' });
  assert.equal(JSON.parse(resPrompts.result.contents[0].text).roles.length, 7);

  // Clean up note and prompt override via MCP tools.
  const noteDel = await client.callTool('delete_note', { note_id: noteId, scope: 'standalone' });
  assert.equal(noteDel.isError, false);
  assert.equal(noteDel.data.deleted, true);
  assert.equal((await client.callTool('list_notes', { scope: 'standalone' })).data.total, 0);

  const poReset = await client.callTool('reset_prompt_override', { role: 'tutor' });
  assert.equal(poReset.isError, true);
  assert.equal(poReset.data.error, 'ui_only_operation');
  assert.equal(poReset.data.status, 403);

  // 10. Unknown method & unknown tool.
  const unknownMethod = await client.request('nope/unknown');
  assert.equal(unknownMethod.error.code, -32601);
  const unknownTool = await client.callTool('nope_tool');
  assert.equal(unknownTool.isError, true);

  // 11. Session secrets and learner text are never written to stderr.
  const exitCode = await client.close();
  assert.equal(exitCode, 0);
  assert.ok(!client.stderr.includes(onceNonce), 'bootstrap nonce must never be logged to stderr');
  assert.ok(!client.stderr.includes(cookiePair.split('=')[1]), 'session cookie must never be logged to stderr');
  assert.ok(!client.stderr.includes('Jacobian'), 'learner text must never be logged to stderr');
  assert.ok(!client.stderr.includes('secret-note-canary-44556'), 'note text must never be logged to stderr');
  assert.ok(!client.stderr.includes('secret-probe-canary-91827'), 'probe reasoning must never be logged to stderr');
});

test('MCP zero-course status progress shape, standalone upsert_proposition origin, remediating gaps & mastered count', async () => {
  // 1. Default course-free boot (no bundled curriculum/ inside the engine).
  const zeroData = mkdtempSync(join(tmpdir(), 'ls-mcp-zero-data-'));
  temps.push(zeroData);
  const zeroClient = new McpClient(zeroData, ['--no-git']);
  const zStatus = await zeroClient.callTool('learning_studio_status');
  assert.equal(zStatus.isError, false);
  assert.equal(zStatus.data.no_course_mounted, true);
  assert.deepEqual(zStatus.data.progress, {
    total_lectures: 0,
    completed_lectures: 0,
    in_progress_lectures: 0,
    tracked_concepts: 0,
    proficient_concepts: 0,
    current: null,
  });

  const spPaper = await zeroClient.callTool('upsert_proposition', {
    proposition: {
      proposition_id: 'P-zero-origin-paper',
      concept_id: 'attn.sdpa',
      claim_md: 'From paper.',
      kind: 'intuition',
      provenance: { paper_id: 'arxiv-1706.03762' },
    },
  });
  assert.equal(spPaper.isError, false);
  assert.equal(spPaper.data.proposition.origin, 'paper');

  const spNote = await zeroClient.callTool('upsert_proposition', {
    proposition: {
      proposition_id: 'P-zero-origin-note',
      concept_id: 'attn.sdpa',
      claim_md: 'From note.',
      kind: 'intuition',
    },
  });
  assert.equal(spNote.isError, false);
  assert.equal(spNote.data.proposition.origin, 'note');

  const spBadSibling = await zeroClient.callTool('upsert_proposition', {
    proposition: {
      proposition_id: 'P-zero-bad-sibling',
      concept_id: 'attn.sdpa',
      claim_md: 'Should fail.',
      kind: 'intuition',
    },
    claim_md: 'unexpected sibling',
  });
  assert.equal(spBadSibling.isError, true);
  assert.equal(spBadSibling.data.error, 'unknown_field');
  assert.equal(await zeroClient.close(), 0);

  // 2. Mounted status includes 'remediating' gaps and counts 'mastered' alongside 'proficient'.
  const seededData = mkdtempSync(join(tmpdir(), 'ls-mcp-seeded-'));
  temps.push(seededData);
  const statePath = join(seededData, 'learner_repo', 'state', TEST_SERIES_ID, 'learner_state.json');
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify({
    schema_version: 1,
    series_id: TEST_SERIES_ID,
    version: 2,
    current: { lecture_id: 'L01', segment_id: 'L01.S01', media_id: null, media_time_s: null },
    lecture_progress: {},
    concept_mastery: {
      'math.jacobian': { mastery: 0.75, status: 'proficient', evidence_count: 3 },
      'math.chain_rule': { mastery: 0.92, status: 'mastered', evidence_count: 5 },
      'math.softmax': { mastery: 0.3, status: 'developing', evidence_count: 1 },
    },
    gaps: {
      'G-1': { gap_id: 'G-1', concept_id: 'math.softmax', status: 'open', severity: 'moderate' },
      'G-2': { gap_id: 'G-2', concept_id: 'math.jacobian', status: 'remediating', severity: 'minor' },
      'G-3': { gap_id: 'G-3', concept_id: 'math.chain_rule', status: 'resolved', severity: 'minor' },
    },
    questions: {},
    attempts: [],
  }));
  const seededClient = new McpClient(seededData, ['--no-git', `--series-id=${TEST_SERIES_ID}`], { LEARNING_STUDIO_CURRICULUM_DIR: TEST_COURSE });
  const sStatus = await seededClient.callTool('learning_studio_status');
  assert.equal(sStatus.isError, false);
  assert.equal(sStatus.data.progress.proficient_concepts, 2);
  assert.equal(sStatus.data.progress.tracked_concepts, 3);
  assert.deepEqual(sStatus.data.active_gaps.map((g) => g.gap_id).sort(), ['G-1', 'G-2']);
  assert.equal(await seededClient.close(), 0);
});

test('MCP M-01 dual-process proxy (both boot orders), M-08 metric stripping, M-16 origin preservation, M-17 unknown_field', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ls-mcp-proxy-'));
  temps.push(dataDir);

  // Boot MCP #1 (sole writer) and MCP #2 (proxies to #1 via local/.writer.endpoint).
  const c1 = new McpClient(dataDir, ['--no-git']);
  await c1.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'c1', version: '1' } });
  const c2 = new McpClient(dataDir, ['--no-git']);
  await c2.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'c2', version: '1' } });

  // M-17: unknown arg rejected with 400 unknown_field.
  const badArg = await c2.callTool('list_notes', { bogus_field: 1 });
  assert.equal(badArg.isError, true);
  assert.equal(badArg.data.error, 'unknown_field');
  assert.equal(badArg.data.status, 400);

  // M-08: update_prompt_override rejected even through proxy.
  const uiOnly = await c2.callTool('update_prompt_override', { role: 'tutor', text: 'nope' });
  assert.equal(uiOnly.isError, true);
  assert.equal(uiOnly.data.error, 'ui_only_operation');
  assert.equal(uiOnly.data.status, 403);

  // Write via c2 (proxy), read via c1 (writer); verify N5 save_note defaults author to 'llm'.
  const saved = await c2.callTool('save_note', { title: 'Proxied note', body_md: 'Through writer endpoint' });
  assert.equal(saved.isError, false, JSON.stringify(saved.data));
  assert.equal(saved.data.note.author, 'llm');
  const listed = await c1.callTool('list_notes');
  assert.equal(listed.data.total, 1);
  assert.equal(listed.data.notes[0].title, 'Proxied note');

  // N2: proxied launch_studio_ui and status never expose bearer token.
  const proxiedStatus = await c2.callTool('learning_studio_status');
  assert.ok(!JSON.stringify(proxiedStatus.data).includes('token='));
  const proxiedUi = await c2.callTool('launch_studio_ui');
  assert.equal(proxiedUi.isError, false, JSON.stringify(proxiedUi.data));
  assert.equal('token' in proxiedUi.data, false);
  assert.match(proxiedUi.data.url, /^http:\/\/127\.0\.0\.1:\d+\/auth\/bootstrap\?once=[a-f0-9]{48}$/);

  // M-08 + M-16: upsert_proposition strips status/mastery/evidence_count and preserves existing origin when omitted.
  const p1 = await c1.callTool('upsert_proposition', {
    proposition: {
      proposition_id: 'P-origin-keep',
      concept_id: 'attn.sdpa',
      claim_md: 'Initial claim.',
      kind: 'mechanism',
      status: 'mastered',
      mastery: 0.99,
      evidence_count: 50,
    },
    origin: 'tutor',
  });
  assert.equal(p1.isError, false, JSON.stringify(p1.data));
  assert.equal(p1.data.proposition.origin, 'tutor');
  assert.equal(p1.data.proposition.status, 'tentative');
  assert.equal(p1.data.proposition.evidence_count, 0);

  const p2 = await c2.callTool('upsert_proposition', {
    proposition: {
      proposition_id: 'P-origin-keep',
      concept_id: 'attn.sdpa',
      claim_md: 'Revised claim.',
      kind: 'mechanism',
    },
  });
  assert.equal(p2.isError, false, JSON.stringify(p2.data));
  assert.equal(p2.data.proposition.origin, 'tutor', 'omitted origin must preserve existing origin');
  assert.equal(p2.data.proposition.claim_md, 'Revised claim.');

  // M-01: close writer c1 first -> surviving proxy c2 re-elects itself cleanly as writer.
  assert.equal(await c1.close(), 0);
  const afterFailoverList = await c2.callTool('list_notes');
  assert.equal(afterFailoverList.isError, false, JSON.stringify(afterFailoverList.data));
  assert.equal(afterFailoverList.data.total, 1);
  const afterFailoverSave = await c2.callTool('save_note', { title: 'Post-failover note', body_md: 'Re-elected writer' });
  assert.equal(afterFailoverSave.isError, false, JSON.stringify(afterFailoverSave.data));
  assert.equal(afterFailoverSave.data.note.author, 'llm');

  assert.equal(await c2.close(), 0);
});

test('MCP Fable #341 N3/N6: piped stdout drains before exit, Content-Type-first headers, >4MiB line without -32700', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ls-mcp-stdio-'));
  temps.push(dataDir);

  // N3: pipe 3 requests (including large resources/read) and close stdin immediately -> all 3 frames complete!
  const pipedOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, `--data-dir=${dataDir}`, '--no-git', `--curriculum-dir=${TEST_COURSE}`, `--series-id=${TEST_SERIES_ID}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' },
    });
    children.push(child);
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, out: Buffer.concat(chunks).toString('utf8') }));
    const reqs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pipe', version: '1' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'learning-studio://course' } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_concept_graph', arguments: { series_id: 'llm-research-engineer-2027' } } },
    ];
    child.stdin.end(`${reqs.map((r) => JSON.stringify(r)).join('\n')}\n`);
  });
  assert.equal(pipedOut.code, 0);
  const frames = pipedOut.out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(frames.length, 5);
  assert.deepEqual(frames.map((f) => f.id), [1, 2, 3, 4, 5]);
  assert.ok(frames[3].result.contents[0].text.length > (HAS_FLAGSHIP ? 50_000 : 1_000), 'course piped response must not be truncated');
  assert.ok(pipedOut.out.length > 70_000, `combined piped stdout (${pipedOut.out.length} B) must exceed 64 KiB pipe buffer without truncation`);

  // N6a: Content-Type-first Content-Length framing parses without spurious -32700.
  const ctOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, `--data-dir=${dataDir}`, '--no-git'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' },
    });
    children.push(child);
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, out: Buffer.concat(chunks).toString('utf8') }));
    const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' });
    const frame = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
    child.stdin.end(frame);
  });
  assert.equal(ctOut.code, 0);
  assert.ok(!ctOut.out.includes('-32700'), `unexpected parse error in: ${ctOut.out}`);
  assert.ok(ctOut.out.includes('"id":7'), `missing ping response in: ${ctOut.out}`);

  // N6b: >4 MiB NDJSON line emits a single -32600 and recovers cleanly on the next valid request with zero -32700.
  const bigOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, `--data-dir=${dataDir}`, '--no-git'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' },
    });
    children.push(child);
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, out: Buffer.concat(chunks).toString('utf8') }));
    const oversized = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${'a'.repeat(4 * 1024 * 1024 + 512)}"}}\n`;
    const nextReq = `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`;
    child.stdin.write(oversized);
    child.stdin.end(nextReq);
  });
  assert.equal(bigOut.code, 0);
  const bigFrames = bigOut.out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(bigFrames.some((f) => f.error && f.error.code === -32700), false, `spurious -32700: ${JSON.stringify(bigFrames)}`);
  assert.equal(bigFrames.filter((f) => f.error && f.error.code === -32600).length, 1);
  assert.equal(bigFrames.some((f) => f.id === 2 && f.result && Object.keys(f.result).length === 0), true);
});

const KEY_FIELDS = ['answer_index', 'correct_index', 'answer', 'tolerance', 'answer_key', 'explanation'];
const LESSON_TOOLS = ['get_next_step', 'submit_quiz_answer', 'update_progress'];

/** Dotted paths of every answer-key field anywhere in a payload. */
function keyPaths(value, path = [], out = []) {
  if (value === null || typeof value !== 'object') return out;
  for (const [k, v] of Object.entries(value)) {
    if (KEY_FIELDS.includes(k)) out.push([...path, k].join('.'));
    keyPaths(v, [...path, k], out);
  }
  return out;
}

/** Boots a writer and a second server that proxies to it: the two dispatch paths. */
async function writerAndProxy(dataDir, args) {
  const clients = [];
  for (const name of ['writer', 'proxy']) {
    const client = new McpClient(dataDir, ['--no-git', ...args]);
    await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name, version: '1' } });
    clients.push(client);
  }
  assert.match(clients[1].stderr, /proxy=true/);
  return clients;
}

test('MCP lesson tools: no_course_mounted on both dispatch paths', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ls-mcp-lesson-zero-'));
  temps.push(dataDir);
  const clients = await writerAndProxy(dataDir, []);
  const args = { get_next_step: {}, submit_quiz_answer: { lecture_id: 'L01', quiz_id: 'L01.Q01', answer_index: 0 }, update_progress: { lecture_id: 'L01', segment_id: 'L01.S01' } };
  for (const client of clients) {
    for (const name of LESSON_TOOLS) {
      const res = await client.callTool(name, args[name]);
      assert.equal(res.isError, true, name);
      assert.equal(res.data.error, 'no_course_mounted', name);
      assert.equal(res.data.status, 409, name);
    }
  }
  for (const client of clients.reverse()) await client.close();
});

test('MCP lesson tools: next step, grading, progress and key redaction on both dispatch paths', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ls-mcp-lesson-'));
  temps.push(dataDir);
  const clients = await writerAndProxy(dataDir, [`--curriculum-dir=${FIXTURE_COURSE}`, '--series-id=fixture-series']);
  const [writer, proxy] = clients;
  const endpoint = JSON.parse(readFileSync(join(dataDir, 'local', '.writer.endpoint'), 'utf8'));
  const route = async (path, body) => (await fetch(`${endpoint.base_url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': endpoint.token },
    body: JSON.stringify(body),
  })).json();
  const call = async (client, name, args) => {
    const res = await client.callTool(name, args);
    assert.equal(res.isError, false, `${name}: ${JSON.stringify(res.data)}`);
    return res.data;
  };
  const failsBoth = async (name, args, code) => {
    for (const client of clients) {
      const res = await client.callTool(name, args);
      assert.equal(res.isError, true, `${name} should fail with ${code}`);
      assert.equal(res.data.error, code);
    }
  };

  const fresh = await call(writer, 'get_next_step', {});
  assert.equal(fresh.lecture_id, 'L01');
  assert.equal(fresh.segment.segment_id, 'L01.S01');
  assert.deepEqual(fresh.position, { index: 1, of: 9 });
  assert.equal(fresh.following_segment_id, 'L01.S02');
  assert.equal(fresh.segment.media.transcript_md, undefined);
  assert.equal('available' in fresh.segment.media, Boolean(fresh.segment.media.file));
  assert.equal(fresh.next_lecture.lecture_id, 'L02');
  assert.equal(fresh.due_reviews, 0);
  assert.deepEqual(fresh.unattempted_quiz_ids, ['L01.Q01', 'L01.Q02'], 'a conditional check that is not shown is not offered');
  assert.deepEqual(await call(proxy, 'get_next_step', {}), fresh);

  // A gap adds a review stop whose checks carry no keys either.
  await call(writer, 'record_question', { lecture_id: 'L01', segment_id: 'L01.S01', question_text: 'Wait, what is a Jacobian?' });

  // Before any attempt: walk the whole payload of both lecture reads at every step.
  for (const client of clients) {
    for (const include_full_content of [true, false]) {
      assert.deepEqual(keyPaths(await call(client, 'get_current_lecture', { lecture_id: 'L01', include_full_content })), []);
    }
  }
  const stopped = await call(writer, 'get_next_step', {});
  const checks = stopped.pending_review_stop.items.flatMap((i) => i.checks);
  assert.ok(checks.length >= 1 && checks.every((c) => c.op_id && c.prompt), 'review stop lists its checks');
  assert.ok(stopped.pending_review_stop.minutes > 0);
  assert.deepEqual(keyPaths(stopped), []);
  assert.deepEqual(await call(proxy, 'get_next_step', {}), stopped);

  // update_progress on each path; the browser's route shows the step done.
  for (let n = 1; n <= 5; n += 1) {
    const segment_id = `L01.S0${n}`;
    const out = await call(clients[n % 2], 'update_progress', { lecture_id: 'L01', segment_id, done: true });
    assert.ok(out.segments_done.includes(segment_id));
    assert.deepEqual(keyPaths(await call(clients[n % 2], 'get_next_step', {})), []);
  }
  assert.equal((await route('/api/lecture', { lecture_id: 'L01' })).segments_done.length, 5);

  // An open lab the learner moves past stays not done and does not hold the lesson.
  const lab = await call(proxy, 'get_next_step', {});
  assert.equal(lab.segment.segment_id, 'L01.S06');
  assert.ok(lab.segment.exercise.brief_md);
  await call(proxy, 'update_progress', { lecture_id: 'L01', segment_id: lab.segment.segment_id });
  await call(proxy, 'update_progress', { lecture_id: 'L01', segment_id: lab.following_segment_id });
  const quiz = await call(writer, 'get_next_step', {});
  assert.equal(quiz.segment.segment_id, 'L01.S07');
  assert.equal(quiz.minutes_left, lab.minutes_left - lab.segment.duration_min);
  assert.deepEqual(quiz.open_exercises, [{ segment_id: 'L01.S06', step: 6, title: lab.segment.exercise.title }]);

  // Looking at another lecture keeps the place in this one.
  await route('/api/progress/update', { lecture_id: 'L02' });
  assert.equal((await call(writer, 'get_next_step', {})).lecture_id, 'L02');
  assert.equal((await call(writer, 'get_next_step', { lecture_id: 'L01' })).segment.segment_id, 'L01.S07');
  await call(writer, 'update_progress', { lecture_id: 'L01', segment_id: 'L01.S07' });
  assert.equal((await route('/api/lecture', { lecture_id: 'L01' })).segments_done.includes('L01.S06'), false);
  assert.ok(quiz.segment.quizzes.length >= 2 && quiz.segment.quizzes.every((q) => q.attempted === false));
  assert.deepEqual(keyPaths(quiz), []);

  // submit_quiz_answer: a wrong answer through the proxy, replayed on the writer and on the route.
  const attempt = { attempt_id: '11111111-1111-4111-8111-111111111111', lecture_id: 'L01', quiz_id: 'L01.Q01', answer_index: 3, confidence: 'high' };
  const graded = await call(proxy, 'submit_quiz_answer', attempt);
  assert.equal(graded.correct, false);
  assert.equal(graded.correct_index, 2);
  assert.ok(graded.explanation);
  assert.equal(graded.high_confidence_misconception, true);
  const replay = await call(writer, 'submit_quiz_answer', attempt);
  assert.equal(replay.replayed, true);
  assert.equal(replay.attempts, 1);
  assert.deepEqual(await route('/api/quiz/submit', attempt), replay);
  assert.deepEqual(await call(proxy, 'submit_quiz_answer', attempt), replay);
  const { replayed, version, ...body } = replay;
  const { version: gradedVersion, ...first } = graded;
  assert.deepEqual(body, first);

  // attempt_id is generated when omitted (numeric question, writer path; review check, proxy path).
  assert.equal((await call(writer, 'submit_quiz_answer', { lecture_id: 'L01', quiz_id: 'L01.Q02', answer: 1 })).attempts, 1);
  const check = checks[0];
  await call(proxy, 'submit_quiz_answer', {
    lecture_id: 'L01', quiz_id: check.quiz_id, op_id: check.op_id, ...(check.type === 'numeric' ? { answer: 1 } : { answer_index: 0 }),
  });

  // Afterwards keys appear only for attempted questions, and never from get_next_step.
  for (const client of clients) {
    const lecture = await call(client, 'get_current_lecture', { lecture_id: 'L01' });
    const stray = keyPaths(lecture).filter((p) => !/^quiz_results\.L01\.Q0[12]\./.test(p) && !/^overlay\.ops\.\d+\.(result|questions\.\d+\.result)\./.test(p));
    assert.deepEqual(stray, []);
    assert.deepEqual(keyPaths(await call(client, 'get_next_step', {})), []);
  }

  await failsBoth('submit_quiz_answer', { lecture_id: 'L01', quiz_id: 'L01.Q99', answer_index: 0 }, 'unknown_quiz');
  await failsBoth('submit_quiz_answer', { lecture_id: 'L01', quiz_id: 'L01.Q01' }, 'invalid_answer_index');
  await failsBoth('submit_quiz_answer', { ...attempt, attempt_id: 'nope' }, 'invalid_attempt_id');
  await failsBoth('submit_quiz_answer', { ...attempt, quiz_id: 'L01.Q02' }, 'attempt_id_conflict');
  await failsBoth('update_progress', { lecture_id: 'L01', segment_id: 'L01.S99', done: true }, 'unknown_segment');
  await failsBoth('update_progress', { lecture_id: 'L01' }, 'unknown_segment');
  await failsBoth('update_progress', { lecture_id: 'L01', segment_id: 'L01.S01', media_time_s: 3 }, 'unknown_field');
  await failsBoth('get_next_step', { lecture_id: 'L99' }, 'unknown_lecture');
  await failsBoth('get_next_step', { series_id: 'other-series' }, 'series_changed');

  // A lecture that is only planned has no step to teach.
  const planned = await call(writer, 'get_next_step', { lecture_id: 'L02' });
  assert.equal(planned.segment, null);
  assert.equal(planned.minutes_left, 0);

  for (const client of clients.reverse()) await client.close();
});

test('MCP teacher tools: what is known about the learner, on both dispatch paths', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ls-mcp-know-'));
  temps.push(dataDir);
  const clients = await writerAndProxy(dataDir, [`--curriculum-dir=${FIXTURE_COURSE}`, '--series-id=fixture-series']);
  const [writer, proxy] = clients;
  const call = async (client, name, args) => {
    const res = await client.callTool(name, args);
    assert.equal(res.isError, false, `${name}: ${JSON.stringify(res.data)}`);
    return res.data;
  };
  const failsBoth = async (name, args, code) => {
    for (const client of clients) {
      const res = await client.callTool(name, args);
      assert.equal(res.isError, true, `${name} should fail with ${code}`);
      assert.equal(res.data.error, code);
    }
  };

  const opening = await call(writer, 'ls_teaching_lines', { moment: 'opening', lecture_id: 'L01', utc_offset_minutes: -480, time_zone: 'America/Los_Angeles' });
  assert.equal(opening.paused, false);
  assert.ok(opening.fluency.text, 'an undeclared subject is asked about');
  assert.ok((await call(proxy, 'ls_declare_fluency', { area_id: opening.fluency.area_id, level: 'working', lecture_id: 'L01' })).line.text);
  for (const client of clients) {
    const step = await call(client, 'ls_teaching_lines', { moment: 'step', lecture_id: 'L01', segment_id: 'L01.S01' });
    assert.deepEqual(keyPaths(step), []);
    assert.deepEqual(keyPaths(await call(client, 'ls_get_learner_context', { lecture_id: 'L01' })), []);
  }

  await call(writer, 'submit_quiz_answer', { lecture_id: 'L01', quiz_id: 'L01.Q01', answer_index: 3, confidence: 'high' });
  assert.ok((await call(proxy, 'ls_teaching_lines', { moment: 'after_answer', lecture_id: 'L01', quiz_id: 'L01.Q01' })).lines);
  const list = await call(writer, 'ls_list_topics', {});
  const topic = list.subjects.flatMap((s) => s.topics)[0];
  assert.ok(topic.state_words);
  assert.deepEqual((await call(proxy, 'ls_list_topics', {})).subjects, list.subjects);

  const closing = await call(proxy, 'ls_get_learner_context', { lecture_id: 'L01', closing: true });
  const cited = closing.citable.find((c) => c.kind === 'answer');
  const topicId = cited.topic_ids[0];
  const sentence = { lecture_id: 'L01', topic_id: topicId, new_text: 'Picked a wrong answer while sure, on the first check.', evidence: [cited.event_id] };
  await call(writer, 'ls_edit_topic_page', sentence);
  await failsBoth('ls_edit_topic_page', { ...sentence, new_text: 'Another one.', evidence: ['nothing'] }, 'refused');
  const page = await call(proxy, 'ls_get_topic', { topic_id: topicId });
  assert.ok(page.text.includes(sentence.new_text));

  assert.equal((await call(writer, 'ls_record_nudge', { kind: 'plan', response: 'taken', lecture_id: 'L01' })).recorded, true);
  assert.equal((await call(proxy, 'ls_record_nudge', { kind: 'plan', response: 'taken', lecture_id: 'L01' })).recorded, false);
  await call(proxy, 'ls_correct_topic', { topic_id: topicId });
  await call(proxy, 'ls_erase', { topic_id: topicId });
  await failsBoth('ls_get_topic', { topic_id: topicId }, 'unknown_topic');
  await failsBoth('ls_refresher', { refresher_id: 'r-none', action: 'done' }, 'unknown_refresher');
  await failsBoth('ls_answer_check', { quiz_id: 'nope', topic_id: topicId, answer_index: 0, lecture_id: 'L01' }, 'unknown_quiz');
  await failsBoth('ls_teaching_lines', { moment: 'now' }, 'invalid_moment');
  await failsBoth('ls_list_topics', { mastery: 1 }, 'unknown_field');
  await failsBoth('ls_list_topics', { series_id: 'other-series' }, 'series_changed');
  assert.match((await call(writer, 'ls_erase', { everything: true })).history_note, /Git history/);

  for (const client of clients.reverse()) await client.close();
});
