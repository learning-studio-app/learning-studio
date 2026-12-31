/** @fileoverview End-to-end tests for late corrections and repeated checks. */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { LearningStudio } from '../lib/studio.mjs';

const curriculumDir = fileURLToPath(new URL('fixtures/curriculum/', import.meta.url));
const concept = 'math.jacobian';
const ids = ['math.jacobian.RQ1', 'math.jacobian.RQ2'];

function boot(t) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'studio-evidence-'));
  const studio = new LearningStudio({ dataRoot, curriculumDir });
  t.after(() => {
    studio.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return studio;
}

const ask = (s, segment_id = 'L01.S03') => s.ask({
  request_id: randomUUID(), lecture_id: 'L01', pin: { segment_id }, question_text: 'What is a Jacobian?',
});
const ops = (s, lecture_id = 'L01') => s.lecture({ lecture_id }).overlay.ops;
const state = (s) => s.course().learner_state;
const mastery = (s) => state(s).concept_mastery[concept];
const pop = (s, op, answer_index = 1) => s.quizSubmit({
  attempt_id: randomUUID(), lecture_id: 'L01', quiz_id: op.op_id, answer_index,
});
const check = (s, op, quiz_id) => s.quizSubmit({
  attempt_id: randomUUID(), lecture_id: 'L02', op_id: op.op_id, quiz_id, answer_index: 1,
});

function reconcile(s, q, { decision = 'no_gap', probe = 'definitional', gate } = {}) {
  return s.overlayMutate({
    action: 'import',
    proposal: {
      question_id: q.question_id, decision, primary_concept_id: concept,
      detected_concepts: [{ concept_id: concept, probe, confidence: 1 }],
      proposed_ops: gate ? [{
        lecture_id: 'L02', type: 'add_prereq_gate', anchor: { segment_id: null, position: 'start' },
        payload: { concept_id: concept, title: 'Check the Jacobian', body_md: 'Check the shape.', ...gate },
      }] : [],
    },
  });
}

test('tutor veto replays a subsequent wrong answer from the original prior', (t) => {
  const s = boot(t);
  const q = ask(s);
  pop(s, ops(s)[1], 0);
  reconcile(s, q);
  assert.equal(mastery(s).mastery, 0.21);
  assert.equal(mastery(s).evidence_count, 1);
  assert.equal(state(s).gaps[0].status, 'dismissed');
});

test('a probe-only revision reweights the question before the next answer', (t) => {
  const s = boot(t);
  const q = ask(s);
  pop(s, ops(s)[1]);
  const last = mastery(s).last_evidence_at;
  reconcile(s, q, { decision: 'bridge', probe: 'conceptual' });
  // 0.3 -> 0.255 (weight 0.5) -> 0.4785 (correct).
  assert.equal(mastery(s).mastery, 0.4785);
  assert.equal(mastery(s).evidence_count, 2);
  assert.equal(mastery(s).consecutive_correct, 1);
  assert.equal(mastery(s).last_evidence_at, last);
});

test('vetoing an intervening ask restores the streak and resolves the surviving gap', (t) => {
  const s = boot(t);
  ask(s);
  const [, first, second] = ops(s);
  pop(s, first);
  const extra = ask(s);
  pop(s, second);
  assert.equal(state(s).gaps[0].status, 'remediating');
  reconcile(s, extra);
  assert.equal(mastery(s).mastery, 0.6129);
  assert.equal(mastery(s).consecutive_correct, 2);
  assert.equal(state(s).gaps[0].status, 'resolved');
  assert.equal(s.gaps({}).journal.filter((e) => e.type === 'gap_resolved').length, 1);
});

test('out-of-order corrections retain later reweighted observations in ask order', (t) => {
  const s = boot(t);
  const first = ask(s);
  const next = ask(s);
  pop(s, ops(s)[1]);
  reconcile(s, next, { decision: 'bridge', probe: 'conceptual' });
  reconcile(s, first);
  assert.equal(mastery(s).mastery, 0.4785);
  assert.equal(mastery(s).evidence_count, 2);
  assert.deepEqual(state(s).gaps[0].question_ids, [next.question_id]);
});

test('reopening a gap exposes fresh pop questions and counts new answers', (t) => {
  const s = boot(t);
  ask(s);
  const [, first, second] = ops(s);
  pop(s, first);
  pop(s, second);
  ask(s);
  const reopened = ops(s)[1];
  assert.equal(reopened.op_id, first.op_id);
  assert.equal(reopened.generation, 1);
  assert.equal(reopened.result, undefined);
  const retry = pop(s, reopened);
  assert.equal(retry.counted, true);
  assert.equal(retry.attempts, 1);
  assert.equal(mastery(s).evidence_count, 5);
});

for (const [kind, segment] of [['add_warmup_review', 'L01.S03'], ['add_prereq_gate', 'L01.S08']]) {
  test(`${kind} is queued again and requires fresh answers after recurrence`, (t) => {
    const s = boot(t);
    ask(s, segment);
    const [review] = ops(s, 'L02');
    assert.equal(review.type, kind);
    check(s, review, ids[0]);
    check(s, review, ids[1]);
    assert.equal(state(s).review_queue.length, 0);
    ask(s);
    const [fresh] = ops(s, 'L02');
    assert.deepEqual(state(s).review_queue.map((r) => r.op_id), [review.op_id]);
    assert.equal(fresh.generation, 1);
    assert.deepEqual(fresh.questions.map((q) => q.result), [undefined, undefined]);
    assert.equal(check(s, fresh, ids[0]).counted, true);
    assert.equal(ops(s, 'L02')[0].status, 'active');
    assert.equal(check(s, fresh, ids[1]).counted, true);
    assert.equal(ops(s, 'L02')[0].status, 'completed');
    assert.equal(state(s).review_queue.length, 0);
  });
}

test('a new gap reuses withdrawn slots with fresh ownership, budget and queue', (t) => {
  const s = boot(t);
  const q = ask(s);
  const before = ops(s);
  reconcile(s, q);
  const next = ask(s);
  const after = ops(s);
  assert.notEqual(next.local.gap_id, q.local.gap_id);
  assert.deepEqual(after.map((o) => o.op_id), before.map((o) => o.op_id));
  assert.deepEqual(after.map((o) => o.status), ['active', 'active', 'active']);
  assert.equal(after[0].origin.question_id, next.question_id);
  assert.equal(after[0].origin.gap_id, next.local.gap_id);
  assert.equal(after[0].dismissed_reason, undefined);
  assert.equal(s.lecture({ lecture_id: 'L01' }).added_min, 6);
  assert.deepEqual(state(s).review_queue.map((r) => r.gap_id), [next.local.gap_id]);
});

test('learner dismissals persist, without claiming a bridge is in place', (t) => {
  const s = boot(t);
  const q = ask(s);
  for (const lecture_id of ['L01', 'L02']) {
    for (const op of ops(s, lecture_id)) {
      s.overlayMutate({ action: 'dismiss', lecture_id, op_id: op.op_id, expected_version: state(s).version });
    }
  }
  reconcile(s, q);
  const next = ask(s);
  assert.deepEqual(ops(s).map((o) => o.dismissed_reason), ['learner', 'learner', 'learner']);
  assert.deepEqual(state(s).review_queue, []);
  const change = s.stateVersion({ since: next.version - 1 }).changes[0];
  assert.doesNotMatch(change.summary, /already in place/);
});

test('a gate can inherit authored checks but cannot drop them or require more than exist', (t) => {
  const s = boot(t);
  const q = ask(s, 'L01.S08');
  const submit = (gate) => reconcile(s, q, { decision: 'bridge', gate });
  for (const [gate, code] of [
    [{ quiz_ids: [] }, 'bad_quiz_ids'],
    [{ quiz_ids: ids, pass_rule: { min_correct: 0 } }, 'bad_pass_rule'],
    [{ quiz_ids: [ids[0], ids[0]], pass_rule: { min_correct: 2 } }, 'bad_pass_rule'],
  ]) {
    assert.throws(() => submit(gate), (e) => e.code === 'invalid_proposal' && e.extra.errors[0].code === code);
  }
  submit({ pass_rule: { min_correct: 1 } });
  const [gate] = ops(s, 'L02');
  assert.deepEqual(gate.questions.map((q) => q.quiz_id), ids);
  assert.deepEqual(gate.payload.pass_rule, { min_correct: 1, of: 2 });
  check(s, gate, ids[0]);
  assert.equal(ops(s, 'L02')[0].status, 'completed');
});
