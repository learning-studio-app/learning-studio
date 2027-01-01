/**
 * @fileoverview The teacher's line, the Today card and pipe tables. The builders
 * are pure functions in public/app.js, marked `pure:*`, and are run here as shipped.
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
const oneLine = (name) => app.match(new RegExp(`^  const ${name} = .*$`, 'm'))[0];
const pure = skip ? {} : vm.runInNewContext(`${oneLine('plural')}\n${oneLine('plain')}\n${block('table')}\n${block('teacher')}\n({ parseTable, teacherLine, todayPlan })`);
// Values made inside the vm have another realm's prototypes.
const copy = (v) => JSON.parse(JSON.stringify(v));

const seg = (id, kind, extra = {}) => ({ segment_id: id, kind, title: `Title ${id}`, duration_min: 10, concept_ids: [], objective_ids: ['O1'], content: {}, ...extra });
const course = {
  roadmap: [{ lecture_id: 'L01', status: 'full', title: 'One' }, { lecture_id: 'L02', status: 'full', title: 'Two' }],
  concept_graph: { concepts: [{ concept_id: 'a', title: 'Alpha' }, { concept_id: 'b', title: 'Beta' }] },
  learner_state: { current: { lecture_id: 'L01', segment_id: 'S3' }, lecture_progress: {} },
  fsrs_due_count: 0,
};
const lecture = (extra = {}) => ({
  base: {
    number: 1, short_title: 'Basics', title: 'Basics', duration_min: 50,
    segments: [
      seg('S1', 'reading', { objective_ids: [] }),
      seg('S2', 'reading', { concept_ids: ['a', 'b'] }),
      seg('S3', 'quiz', { content: { quiz_ids: ['Q1', 'Q2'] }, objective_ids: ['O2'] }),
      seg('S4', 'exercise', { content: { exercise_id: 'E1' } }),
      seg('S5', 'recap'),
    ],
    quizzes: [{ quiz_id: 'Q1', concept_id: 'a' }, { quiz_id: 'Q2', concept_id: 'b' }],
    exercises: [{ exercise_id: 'E1', title: 'Build it', est_min: 10 }],
  },
  overlay: { ops: [] }, quiz_visibility: { Q1: true, Q2: true }, quiz_results: {}, segments_done: [], ...extra,
});
const line = (i, l = lecture()) => { const r = pure.teacherLine(l.base.segments[i], l, course); return r && r.text; };

test('the teacher says one true line per step, or nothing', { skip }, () => {
  assert.equal(line(0), "Lesson 1: Basics. About 50 minutes in 2 parts. Stop whenever you like; I'll keep your place.");
  assert.equal(line(1), 'This is where you meet **Alpha** and **Beta**. The check right after this covers what is new here.');
  assert.equal(line(2), "Let's see what stuck: 2 quick checks.");
  assert.equal(line(3), 'Lab 1 of 1: Build it, about 10 minutes in class.');
  assert.equal(line(4), null);
  const answered = lecture({ quiz_results: { Q1: { correct: true }, Q2: { correct: false } } });
  assert.deepEqual(copy(pure.teacherLine(answered.base.segments[2], answered, course)), { after: true, text: '1 of 2. The explanations above are worth a second read.' });
});

test('the Today card states where the learner stopped and offers at most two alternatives', { skip }, () => {
  const plan = (l, segmentId, c = course) => copy(pure.todayPlan(c, l, 'L01', segmentId, (s) => s.title));
  const mid = plan(lecture({ segments_done: ['S1', 'S2'] }), 'S4', { ...course, fsrs_due_count: 3 });
  assert.equal(mid.text, 'Welcome back. You stopped at step 4 of 5 in L01, on "Title S4". 20 minutes of this lesson remain. 3 questions are due for review.');
  assert.equal(mid.primary.label, 'Continue L01');
  assert.deepEqual(mid.quiet.map((q) => q.label), ['Review first · 3 questions', 'Do the 2 checks']);

  const end = plan(lecture(), 'S5');
  assert.equal(end.text, 'You reached the end of L01. Next is L02: Two.');
  assert.deepEqual([end.primary.label, end.primary.go, end.primary.id], ['Start L02', 'lecture', 'L02']);

  const fresh = plan(lecture(), 'S1', { ...course, learner_state: { current: null, lecture_progress: {} } });
  assert.equal(fresh.primary.label, 'Start L01');
  assert.deepEqual(fresh.quiet, []);
});

test('pipe tables parse; prose with a bar does not', { skip }, () => {
  const t = copy(pure.parseTable(['| a | b | c |', '| :-- | :-: | --: |', '| `x \\| y` | **2** |', 'after'], 0));
  assert.deepEqual(t, { head: ['a', 'b', 'c'], align: ['left', 'center', 'right'], rows: [['`x | y`', '**2**', '']], end: 3 });
  assert.deepEqual(copy(pure.parseTable(['| a |', '| - |', '| `max(|z|)` |'], 0).rows), [['`max(|z|)`']]);
  assert.ok(pure.parseTable(['  | a |', '  | --- |'], 0), 'an indented table, as under a list item');
  assert.equal(pure.parseTable(['p(a | b) is a conditional', '--- | ---'], 0), null);
  assert.equal(pure.parseTable(['| not a table |', 'plain text'], 0), null);
});
