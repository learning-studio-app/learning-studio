/**
 * @fileoverview Voice in the web UI: the spoken form (app UX §6.6.6), the command
 * table and the turn-taking session. They are the `pure:*` blocks of
 * public/app.js, run here as shipped against stubbed speech objects.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'app.js');
const skip = existsSync(APP) ? false : 'public/ is not bundled in this checkout';
const app = skip ? '' : readFileSync(APP, 'utf8');
const block = (name) => app.slice(app.indexOf(`/* pure:${name} */`), app.indexOf('/* pure:end */', app.indexOf(`/* pure:${name} */`)));
const pure = skip ? {} : vm.runInNewContext(`${block('table')}\n${block('voice')}\n({ spokenForm, matchCommand, createVoice })`);

const IDS = new Set(['jax.pytrees', 'math.jacobian']);
const said = (text) => pure.spokenForm(text, IDS).join(' ');

test('spoken form: every row of the table', { skip }, () => {
  const rows = [
    ['**Pytrees & tree_map**', 'Pytrees and tree map'],
    ['*column*', 'column'],
    ['# Heading', 'Heading'],
    ['- one\n- two', 'one two'],
    ['1. one\n2. two', 'one two'],
    ['[The Jacobian matrix](https://example.org/j)', 'The Jacobian matrix'],
    ['Read https://example.org/a.b now', 'Read a link on screen now'],
    ['```py\na = 1\n```\n\n```py\nb = 2\n```', 'See the code on screen.'],
    ['`jax.jit`', 'jax dot jit'],
    ['`tree_map`', 'tree map'],
    ['`count_params(tree)`', 'count params of tree'],
    ['`jax.vmap(jax.grad(f))(params, batch)`', 'the code on screen'],
    ['| Name | Bytes |\n| --- | --- |\n| a | 1 |\n| b | 2 |', 'There is a table on screen: Name, Bytes, 2 rows.'],
    ['10⁹', 'ten to the nine'],
    ['x²', 'x squared'],
    ['ℝⁿ → ℝᵐ', 'R n to R m'],
    ['J·v', 'J times v'],
    ['6·N·D', '6 times N times D'],
    ['m×n', 'm by n'],
    ['a ≈ b', 'a is about b'],
    ['a ≤ b', 'a at most b'],
    ['a ≥ b', 'a at least b'],
    ['a ≠ b', 'a is not b'],
    ['uᵀ·J', 'u transpose times J'],
    ['Jᵢⱼ', 'J i j'],
    ['∂fᵢ/∂xⱼ', 'd f i by d x j'],
    ['O(m·n)', 'order m times n'],
    ['$x^2$', 'x squared'],
    ['$\\frac{a}{b}$', 'a over b'],
    ['$\\sum_i x_i$', 'the sum over i of x i'],
    ['$\\int f$', 'the formula on screen'],
    ['$a+b+c+d+e+f+g$', 'the formula on screen'],
    ['L01', 'lesson 1'],
    ['L01.S09', 'step 9'],
    ['7B', '7 billion'],
    ['112 GB', '112 gigabytes'],
    ['3.35 TFLOP/s', '3.35 teraflops per second'],
    ['L01.Q01 math.jacobian `jax.pytrees` G-abc-123', ''],
    ['from the course', ''],
    ['412 tokens', ''],
  ];
  for (const [shown, spoken] of rows) assert.equal(said(shown), spoken, shown);
  assert.equal(pure.spokenForm('One. Two? Three: four\n\nfive').length, 5);
});

test('commands are whole utterances; loose letters count only while a question waits', { skip }, () => {
  const name = (u, question = false) => { const c = pure.matchCommand(u, { question }); return c && (c.name === 'choice' ? 'abcd'[c.index] : c.name); };
  const table = {
    next: 'next', Continue: 'next', back: 'back', repeat: 'repeat', 'Read the page.': 'read', stop: 'stop', pause: 'pause',
    'that lost me': 'lost', check: 'check', commit: 'commit', 'just show me': 'show', 'say it again': 'again',
    low: 'confidence', medium: 'confidence', high: 'confidence', 'okay next please': 'next',
    a: 'a', B: 'b', 'option c': 'c', 'answer d': 'd', first: 'a', 'the second': 'b', third: 'c', fourth: 'd',
  };
  for (const [u, want] of Object.entries(table)) assert.equal(name(u), want, u);
  for (const u of ['next one', 'what comes next?', 'check it', 'commit to it', 'be', 'see', 'fifth', 'stop that', '']) assert.equal(name(u), null, u);
  assert.equal(name('be', true), 'b');
  assert.equal(name('see', true), 'c');
});

/** A session over stub speech objects, with a hand-cranked clock. */
function session(context = {}) {
  const log = [];
  const recs = [];
  const spoken = [];
  const timers = [];
  const page = { blocked: null, context, sent: [], ran: [], dictated: [], reply: ['I matched that to Jacobian matrix.'] };
  class Recognition {
    start() { this.on = true; recs.push(this); }
    abort() { this.on = false; }
    hear(text) {
      this.onresult({ results: [Object.assign([{ transcript: text }], { isFinal: true })] });
      this.on = false;
      this.onend();
    }
  }
  const synth = { speak: (u) => { assert.ok(!recs.some((r) => r.on), 'microphone on while speaking'); spoken.push(u); }, cancel() {} };
  const voice = pure.createVoice({
    Recognition, synth, Utterance: class { constructor(text) { this.text = text; } },
    timers: { setTimeout: (f, ms) => timers.push({ f, ms }), clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].f = null; } },
    host: {
      context: () => page.context,
      run: async (cmd) => { page.ran.push(cmd.name); return null; },
      draft: (text) => { log.push(`draft ${text}`); return async () => { page.sent.push(text); return page.reply; }; },
      dictate: (text) => page.dictated.push(text),
      blocked: () => page.blocked,
      style() {}, changed() {},
    },
  });
  const mic = () => recs[recs.length - 1];
  const hear = async (text) => { mic().hear(text); await new Promise((r) => setImmediate(r)); };
  const finish = () => { for (let i = 0; i < 20 && voice.state === 'speaking'; i++) spoken[spoken.length - 1].onend(); };
  const tick = async () => { for (const t of timers.splice(0, timers.length)) if (t.f) t.f(); await new Promise((r) => setImmediate(r)); };
  return { voice, page, recs, spoken, timers, mic, hear, finish, tick, begin: () => { voice.start(); voice.listen(); } };
}

test('a message waits one second, is sent once, and is not sent after Cancel', { skip }, async () => {
  const s = session();
  s.begin();
  assert.equal(s.mic().lang, 'en-US');
  assert.equal(s.mic().processLocally, undefined);
  await s.hear('what comes next?');
  assert.equal(s.voice.state, 'sending');
  assert.equal(s.timers[0].ms, 1000);
  assert.deepEqual(s.page.sent, []);
  await s.tick();
  assert.deepEqual([s.page.sent, s.page.ran], [['what comes next?'], []]);
  assert.equal(s.voice.state, 'speaking');
  s.finish();
  assert.equal(s.voice.state, 'listening');
  await s.hear('why one pass');
  s.voice.cancel();
  await s.tick();
  assert.equal(s.page.sent.length, 1);
  assert.equal(s.voice.state, 'listening');
});

test('commands act, dictation fills the gate, and on-device use is asked for', { skip }, async () => {
  const s = session();
  s.voice.local = true;
  s.begin();
  assert.equal(s.mic().processLocally, true);
  await s.hear('next');
  assert.deepEqual(s.page.ran, ['next']);
  assert.equal(s.voice.state, 'listening');
  s.page.context = { gate: true };
  await s.hear('it traces once');
  assert.deepEqual([s.page.dictated, s.page.sent], [['it traces once'], []]);
});

test('the session ends or pauses, and the microphone goes off with it', { skip }, async () => {
  const off = (s) => assert.ok(!s.recs.some((r) => r.on), 'microphone still on');
  const silent = session();
  silent.begin();
  silent.mic().on = false;
  silent.mic().onend();
  assert.equal(silent.spoken[0].text, "I didn't hear anything.");
  silent.finish();
  silent.mic().on = false;
  silent.mic().onend();
  assert.equal(silent.voice.session, false);
  assert.match(silent.voice.note, /nobody spoke/);

  const s = session();
  s.begin();
  s.page.blocked = 'media';
  s.voice.check();
  assert.equal(s.voice.state, 'paused');
  off(s);
  s.voice.say(['not while the clip plays']);
  assert.equal(s.spoken.length, 0);
  s.page.blocked = null;
  s.voice.check();
  assert.equal(s.voice.state, 'listening');
  await s.hear('pause');
  s.voice.check();
  assert.equal(s.voice.state, 'paused', 'a spoken pause waits for Resume');
  s.voice.resume();
  await s.hear('a question');
  s.page.blocked = 'hidden';
  s.voice.check();
  await s.tick();
  assert.deepEqual([s.voice.session, s.page.sent], [false, []]);
  off(s);

  const e = session();
  e.begin();
  e.voice.end();
  off(e);
  const denied = session();
  denied.begin();
  denied.mic().onerror({ error: 'not-allowed' });
  assert.equal(denied.voice.note, 'Microphone access is off for this page. You can still type.');
});

test('reading aloud without a session never opens the microphone', { skip }, () => {
  const s = session();
  s.voice.say(['One.', 'Two.']);
  s.finish();
  assert.deepEqual([s.spoken.map((u) => u.text), s.recs.length, s.voice.state], [['One.', 'Two.'], 0, 'off']);
});
