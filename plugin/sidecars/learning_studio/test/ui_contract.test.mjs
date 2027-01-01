/**
 * @fileoverview Contracts of the pane that the backend and the tutor rely on,
 * checked against the shipped static files: four destinations, one step
 * cursor, no second composer, and a course-safe, local-first ask.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { previewPreload } from '../lib/dev_host.mjs';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const present = existsSync(join(PUBLIC, 'index.html')) && existsSync(join(PUBLIC, 'app.js'));
const skip = present ? false : 'public/ is not bundled in this checkout';
const html = present ? readFileSync(join(PUBLIC, 'index.html'), 'utf8') : '';
const app = present ? readFileSync(join(PUBLIC, 'app.js'), 'utf8') : '';
const css = present ? readFileSync(join(PUBLIC, 'styles.css'), 'utf8') : '';

test('five destinations: Lecture, Gaps & Roadmap, Papers, Explore, Your topics', { skip }, () => {
  const tabs = [...html.matchAll(/role="tab" data-layout="([a-z]+)"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(tabs, [['lecture', 'Lecture'], ['gaps', 'Gaps &amp; Roadmap'], ['papers', 'Papers'], ['explore', 'Explore'], ['topics', 'Your topics']]);
  assert.match(app, /const LAYOUTS = \['lecture', 'gaps', 'papers', 'explore', 'topics'\];/);
  assert.match(app, /tab\('catalog', 'Course Catalog'\), tab\('graph', 'Concept Map'\)/);
  for (const gone of ['Cinema Focus', 'Deep Reading', 'data-layout="cinema"', 'data-layout="deep"']) {
    assert.ok(!html.includes(gone) && !app.includes(gone) && !css.includes(gone), gone);
  }
});

test('no permanent tutor rail, split button or media chooser', { skip }, () => {
  for (const gone of ['id="tutor"', 'id="ask-fab"', 'id="player"', 'id="rail"']) assert.ok(!html.includes(gone), gone);
  for (const gone of ['Split Agent Panel', 'source-tabs', 'Choose media', 'Lecture video', 'tutor-open', 'Ask Tutor']) {
    assert.ok(!app.includes(gone) && !css.includes(gone), gone);
  }
  // The only way into the conversation from the Studio is the quiet button for an existing chat.
  assert.match(html, /id="tutor-chat-button" hidden>/);
  assert.ok(html.includes('Open tutor chat'));
  assert.ok(html.includes('Courses &amp; data') && !html.includes('Repo &amp; Series') && !app.includes('Repo & Series'));
});

test('ask is one-shot, local-first and frozen to its course and pin', { skip }, () => {
  // Exactly one place calls /api/ask, with the course frozen when the pin was taken.
  const calls = app.split("api('/api/ask'").length - 1;
  assert.equal(calls, 1);
  assert.match(app, /api\('\/api\/ask', \{ request_id: a\.request_id, lecture_id: a\.lecture_id, question_text: text, pin: a\.pin, series_id: a\.series_id \}\)/);
  // The pin and its request id are created on click, in one place.
  assert.match(app, /return \{ request_id: uuid\(\), lecture_id: S\.lectureId, series_id: S\.seriesId, pin: snap\.pin, label: snap\.label,/);
  // The local record exists before anything is handed to the host.
  const body = app.slice(app.indexOf('async function submitAsk()'), app.indexOf('function privacyNote()'));
  assert.ok(body.indexOf("api('/api/ask'") < body.indexOf('deliver(item)'));
  assert.ok(app.includes('Saves this question to your study plan and sends it to ${HOST_NAME}. Chat follow-ups aren’t tracked.'));
  for (const label of ['Ask about this', 'Ask & save', "'Retry'", "'Copy prompt'", "'Import proposal…'", "'Repin'"]) assert.ok(app.includes(label), label);
  for (const state of ["'Saved'", "'Sent'", "'Review pending'", "'Applied'", "'Suggestion withdrawn'"]) assert.ok(app.includes(state), state);
});

test('a concept of a preview or non-active course can never be logged', { skip }, () => {
  const inspector = app.slice(app.indexOf('function renderInspector()'), app.indexOf('// Study Companion'));
  // Asking is offered only for the mounted, active course that is open in the pane.
  assert.match(inspector, /const mine = g\.source === 'mounted' && g\.active && S\.seriesId === g\.series_id;/);
  const guard = inspector.slice(inspector.indexOf('      mine\n'));
  const [own, other] = guard.split('// Never log a question about another course against the one being studied.');
  assert.ok(own.includes('askFromCard({ item_id: n.concept_id }'));
  assert.ok(other.includes('Copy a general chat question') && other.includes('Nothing was saved to your study plan.'));
  assert.ok(!other.includes('askFromCard') && !other.includes('openAsk') && !other.includes('/api/ask'));
  assert.ok(!app.includes('askAboutConcept'));
});

test('the simulated tutor is labelled only when --simulate-tutor is on', { skip }, () => {
  assert.ok(previewPreload(true).includes("dataset.simulateTutor = 'true'"));
  assert.ok(!previewPreload(false).includes('simulateTutor'));
  assert.match(app, /const SIMULATED = document\.documentElement\.dataset\.simulateTutor === 'true';/);
});

test('locked prediction-gate titles are hidden behind neutral placeholder and no internal leaks exist', { skip }, () => {
  assert.match(app, /const stepDisplayTitle = \(seg\) => \(seg \? \(isPredictionGated\(seg\) \? 'Prediction check' : seg\.title\) : ''\);/);
  assert.ok(app.includes("h('span', { class: 'ol-title' }, label)"), 'outline uses stepDisplayTitle');
  assert.ok(app.includes('stepTitleEl.textContent = d ? reviewTitle(d) : seg ? stepDisplayTitle(seg) : lectureName(b)'), 'stage title uses stepDisplayTitle');
  assert.equal(/\.(innerHTML|outerHTML)\b|insertAdjacentHTML\b/.exec(app), null, 'no raw HTML insertion');
  assert.equal(/\bastra\b/i.exec(app), null, 'no internal agent name in shipped app.js');
  assert.equal(/\bastra\b/i.exec(html), null, 'no internal agent name in shipped index.html');
  assert.equal(/\bastra\b/i.exec(css), null, 'no internal agent name in shipped styles.css');
  assert.ok(!app.includes('Paste or highlight a passage'), 'no false highlight-capture claim');
});

test('a11y, contrast, reflow, and reduced-motion contracts hold in shipped assets', { skip }, () => {
  // #outline-resizer exposes separator ARIA value attributes.
  assert.match(html, /id="outline-resizer"[^>]*aria-valuemin="220"[^>]*aria-valuemax="460"[^>]*aria-valuenow="300"/);
  // Skip link is wired and destination panels accept programmatic focus.
  assert.match(html, /id="skip-link" href="#workspace"/);
  for (const id of ['gaps', 'papers', 'explore', 'companion']) {
    assert.match(html, new RegExp(`id="${id}"[^>]*tabindex="-1"`));
  }
  // Narrow overflow & note blowout protections in styles.css.
  assert.match(css, /\.note-item\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.note-item h4\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.note-item \.prose\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.prop-card\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.paper-pane\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  // Dark-mode >=4.5:1 contrast adjustments on severity tokens and current outline duration.
  assert.match(css, /--sev-ok:\s*color-mix\(in srgb,\s*#247d48 54%,\s*var\(--foreground\)\)/);
  assert.match(css, /--sev-severe:\s*color-mix\(in srgb,\s*#c83228 54%,\s*var\(--foreground\)\)/);
  assert.match(css, /\.ol-step\[aria-current="step"\] \.ol-dur\s*\{\s*color:\s*var\(--secondary-foreground\)/);
  // Reduced-motion scroll guard, unique graph resume IDs, and no unreadable note delete.
  assert.ok(!app.includes("behavior: 'smooth'"), 'no unconditional smooth scrolling');
  assert.match(app, /behavior:\s*REDUCED_MOTION\.matches \? 'auto' : 'smooth'/);
  assert.match(app, /resumeStepButton\('btn btn-small btn-primary', 'cg-resume'\)/);
  assert.match(app, /resumeStepButton\('btn', 'insp-resume'\)/);
  assert.ok(!app.includes('delete-unreadable-note'), 'never wire /api/notes/delete on synthetic unreadable note IDs');
});

test('Your topics: the app’s words, the knowledge routes, and no second ask', { skip }, () => {
  for (const words of ["'Pause'", 'That\\u2019s not right', "'Start fresh on this'", "'Remove'", "'Delete this page'",
    'Erase this topic\\u2026', 'Erase everything my teacher knows\\u2026', "toggle('Suggestions'", 'Refreshers · ', "'Why I think so'"]) {
    assert.ok(app.includes(words), words);
  }
  for (const route of ['overview', 'refreshers', "'topic'", 'topic/save', 'topic/remove_sentence', 'topic/delete_page', 'topic/correct', "'erase'", "'declare'", "'refresher'", "'settings'"]) {
    assert.ok(app.includes(route), route);
  }
});
