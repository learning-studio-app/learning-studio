/**
 * @fileoverview Unit tests for the deterministic contrast-based gap engine,
 * on a small synthetic fixture course.
 *
 * Run from the sidecar directory:
 *   node --test test/        (or: node test/run_all.mjs)
 */

import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadCurriculum } from '../lib/curriculum_loader.mjs';
import {
  DEFAULT_POLICY, analyzeQuestion, classify, composeTimeline, detectConcepts, detectProbe, frontier,
  nextDependentLectures, overlayMinutes, planOps, relationOf, resolvePolicy, updateMastery,
} from '../lib/gap_engine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const cur = loadCurriculum(join(HERE, 'fixtures', 'curriculum'));
const L01 = cur.lecture('L01');
const noEvidence = () => null;
const probe = (text) => detectProbe(cur.policy, text);
const score = (lecture_id, segment_id, concept_id, p, mastery = null) =>
  classify(cur, { lecture_id, segment_id, concept_id, probe: p, mastery });
const plan = (lecture_id, segment_id, concept_id, p, masteryOf = noEvidence) => {
  const record = score(lecture_id, segment_id, concept_id, p, masteryOf(concept_id));
  return planOps(cur, { lecture_id, segment_id, concept_id, record, masteryOf });
};
const shape = (ops) => ops.map((o) => `${o.lecture_id}:${o.type}:${o.anchor.position}:${o.payload.concept_id}`);

test('detectProbe reads explicit wording: ordered heuristics, analytical by default', () => {
  assert.equal(probe('What is a Jacobian?'), 'definitional');
  assert.equal(probe('what’s a vjp'), 'definitional');
  assert.equal(probe("I don't know what a cotangent is"), 'definitional');
  assert.equal(probe('Remind me what softmax is'), 'definitional');
  assert.equal(probe('How do I compute a Jacobian-vector product?'), 'procedural');
  assert.equal(probe('Why is backprop one pass?'), 'conceptual');
  assert.equal(probe('is jit the same as tracing?'), 'analytical');
  // Guards: these start like a definition request but are not one.
  assert.equal(probe('What is the difference between JVP and VJP?'), 'conceptual');
  assert.equal(probe('Can you derive what the VJP of softmax is?'), 'analytical');
  assert.equal(probe('What is the proof that one VJP suffices?'), 'analytical');
});

test('detectConcepts: word boundaries, longest hit, and the queried term first', () => {
  const basic = detectConcepts(cur.graph, 'Wait, what is a Jacobian?');
  assert.equal(basic[0].concept_id, 'math.jacobian');
  assert.equal(basic[0].focus, true);
  assert.equal(basic[0].confidence, 1);
  // "jacobian-vector product" suppresses the shorter "jacobian" hit inside it.
  assert.deepEqual(detectConcepts(cur.graph, 'How do I compute a Jacobian-vector product?').map((c) => c.concept_id),
    ['autodiff.jvp_forward_mode']);
  // The term being asked about outranks longer scene-setting keywords.
  const mixed = detectConcepts(cur.graph, "In FlashAttention's backward pass, what is a Jacobian?");
  assert.deepEqual(mixed.map((c) => c.concept_id), ['math.jacobian', 'sys.flash_attention']);
  // Without a queried term, the longest surviving keyword wins.
  const longest = detectConcepts(cur.graph, 'flashattention uses a jacobian somewhere');
  assert.equal(longest[0].concept_id, 'sys.flash_attention');
  // Boundaries: "jit" is not inside "jitter"; dotted API names match whole.
  assert.equal(detectConcepts(cur.graph, 'the loss curve has jitter').length, 0);
  assert.equal(detectConcepts(cur.graph, 'what does jax.vjp return?')[0].concept_id, 'autodiff.vjp_reverse_mode');
  assert.equal(detectConcepts(cur.graph, 'what are jacobians')[0].concept_id, 'math.jacobian'); // plural fallback
  assert.equal(detectConcepts(cur.graph, '').length, 0);
  assert.equal(detectConcepts(cur.graph, 'Can you tell me more about your favourite food?').length, 0);
});

test('relationOf: explicit lists first, then the DAG, then lecture order', () => {
  assert.equal(relationOf(cur, L01, 'autodiff.vjp_reverse_mode'), 'taught');
  assert.equal(relationOf(cur, L01, 'sys.roofline_model'), 'taught'); // previews behave like teaches
  assert.equal(relationOf(cur, L01, 'math.jacobian'), 'reviewed');
  assert.equal(relationOf(cur, L01, 'math.chain_rule'), 'assumed');
  assert.equal(relationOf(cur, L01, 'math.partial_derivatives'), 'ancestor');
  assert.equal(relationOf(cur, L01, 'sys.flash_attention'), 'future');
  assert.equal(relationOf(cur, L01, 'post.dpo'), 'unrelated');
  assert.equal(relationOf(cur, cur.lecture('L05'), 'math.jacobian'), 'ancestor');
});

test('classify: signed contrast, depth, probe weights, mastery and severity bands', () => {
  // Canonical: tier-2 segment, tier-1 Jacobian, definitional, no evidence (prior 0.3).
  assert.deepEqual(score('L01', 'L01.S03', 'math.jacobian', 'definitional'), {
    concept_id: 'math.jacobian', t_lec: 2, t_q: 1, contrast_delta: 1, relation: 'reviewed', depth: 1,
    probe: 'definitional', probe_weight: 1, mastery_before: 0.3, gap_score: 0.7, severity: 'moderate',
  });
  // Same words, softer probes.
  assert.deepEqual([score('L01', 'L01.S03', 'math.jacobian', 'procedural').gap_score, score('L01', 'L01.S03', 'math.jacobian', 'procedural').severity], [0.525, 'minor']);
  assert.deepEqual([score('L01', 'L01.S03', 'math.jacobian', 'conceptual').gap_score, score('L01', 'L01.S03', 'math.jacobian', 'conceptual').severity], [0.35, 'minor']);
  assert.deepEqual([score('L01', 'L01.S03', 'math.jacobian', 'analytical').gap_score, score('L01', 'L01.S03', 'math.jacobian', 'analytical').severity], [0.175, 'on_level']);
  // Demonstrated mastery scales the score away.
  assert.equal(score('L01', 'L01.S03', 'math.jacobian', 'definitional', 0.8).severity, 'on_level');
  // A tier-3 segment of the same lecture raises the contrast.
  const s8 = score('L01', 'L01.S08', 'math.jacobian', 'definitional');
  assert.deepEqual([s8.t_lec, s8.contrast_delta, s8.gap_score, s8.severity], [3, 2, 1.4, 'severe']);
  // The same question during a tier-4 lecture.
  const l5 = score('L05', null, 'math.jacobian', 'definitional');
  assert.deepEqual([l5.t_lec, l5.contrast_delta, l5.relation, l5.gap_score, l5.severity], [4, 3, 'ancestor', 2.1, 'severe']);
  // Taught here → on level, whatever the tiers say.
  const taught = score('L01', 'L01.S03', 'autodiff.vjp_reverse_mode', 'definitional');
  assert.deepEqual([taught.relation, taught.depth, taught.gap_score, taught.severity], ['taught', 0, 0, 'on_level']);
  // Taught later → stretch; not needed here → tangent; unmapped → tangent.
  assert.deepEqual([score('L01', 'L01.S03', 'sys.flash_attention', 'definitional').contrast_delta, score('L01', 'L01.S03', 'sys.flash_attention', 'definitional').severity], [-2, 'stretch']);
  assert.equal(score('L01', 'L01.S03', 'post.dpo', 'definitional').severity, 'tangent');
  const unmapped = score('L01', 'L01.S03', null, 'definitional');
  assert.deepEqual([unmapped.t_q, unmapped.contrast_delta, unmapped.mastery_before, unmapped.severity], [null, null, null, 'tangent']);
  // Same-tier prerequisite from an earlier lecture: fixed depth credit.
  const same = score('L02', null, 'jax.grad', 'definitional');
  assert.deepEqual([same.contrast_delta, same.relation, same.depth, same.gap_score, same.severity], [0, 'assumed', 0.5, 0.35, 'minor']);
});

test('policy: defaults mirror the course contract and malformed parts are ignored', () => {
  assert.equal(cur.policy.mastery_prior, 0.3);
  assert.deepEqual(cur.policy.severity_thresholds, { minor: 0.25, moderate: 0.6, severe: 1.2 });
  assert.equal(DEFAULT_POLICY.overlay_cap_min, 30);
  const p = resolvePolicy({
    mastery_prior: 5, probe_weights: { definitional: 'x' }, op_est_min: { insert_bridge_card: 7 },
    probe_heuristics: [{ probe: 'definitional', patterns: ['WTF is '] }, { probe: 'nonsense', patterns: ['x'] }],
    default_probe: 'conceptual', future_lectures: { severe: 3 },
  });
  assert.equal(p.mastery_prior, 1);
  assert.equal(p.probe_weights.definitional, 1);
  assert.equal(p.op_est_min.insert_bridge_card, 7);
  assert.equal(p.op_est_min.insert_pop_question, 1);
  assert.equal(p.future_lectures.severe, 3);
  assert.equal(detectProbe(p, 'wtf is a jaxpr'), 'definitional');
  assert.equal(detectProbe(p, 'tell me about tokenizers'), 'conceptual');
  assert.equal(updateMastery(cur.policy, null, 0, 1), 0.21);
  assert.equal(updateMastery(cur.policy, 0.21, 1, 1), 0.447);
  assert.equal(updateMastery(cur.policy, 0.447, 1, 1), 0.6129);
});

test('planOps: the op ladder for each severity, in a fixed order', () => {
  assert.deepEqual(nextDependentLectures(cur, 'L01', 'math.jacobian', 2), ['L02']);
  // minor → RQ1 here.
  assert.deepEqual(shape(plan('L01', 'L01.S03', 'math.jacobian', 'conceptual').ops), ['L01:insert_pop_question:after:math.jacobian']);
  // moderate → bridge + RQ1 + RQ2 here, warm-up at the start of the next dependent lecture.
  const moderate = plan('L01', 'L01.S03', 'math.jacobian', 'definitional');
  assert.deepEqual(shape(moderate.ops), [
    'L01:insert_bridge_card:after:math.jacobian', 'L01:insert_pop_question:after:math.jacobian',
    'L01:insert_pop_question:after:math.jacobian', 'L02:add_warmup_review:start:math.jacobian',
  ]);
  assert.deepEqual(moderate.ops[0].anchor, { segment_id: 'L01.S03', position: 'after' });
  assert.deepEqual(moderate.ops.map((o) => o.est_min), [4, 1, 1, 3]);
  assert.equal(moderate.ops[0].payload.title, 'Bridge: Jacobian matrix');
  assert.deepEqual([moderate.ops[1].payload.quiz_id, moderate.ops[2].payload.quiz_id], ['math.jacobian.RQ1', 'math.jacobian.RQ2']);
  assert.equal(moderate.ops[1].payload.answer_index, 1);
  assert.deepEqual(moderate.ops[3].payload.quiz_ids, ['math.jacobian.RQ1', 'math.jacobian.RQ2']);
  assert.deepEqual(moderate.frontier, []);

  // severe → diagnostics on unproven prerequisites (deepest first), then the
  // bridge and checks, a gate in the next dependent lecture.
  const severe = plan('L01', 'L01.S08', 'math.jacobian', 'definitional');
  assert.deepEqual(severe.frontier, ['math.gradient', 'math.chain_rule', 'math.partial_derivatives']);
  assert.deepEqual(shape(severe.ops), [
    'L01:insert_pop_question:after:math.partial_derivatives', 'L01:insert_pop_question:after:math.chain_rule',
    'L01:insert_pop_question:after:math.gradient', 'L01:insert_bridge_card:after:math.jacobian',
    'L01:insert_pop_question:after:math.jacobian', 'L01:insert_pop_question:after:math.jacobian',
    'L02:add_prereq_gate:start:math.jacobian',
  ]);
  assert.deepEqual([severe.ops[0].payload.diagnostic, severe.ops[0].payload.on_incorrect], [true, 'open_gap']);
  assert.deepEqual(severe.ops[6].payload.pass_rule, { min_correct: 2, of: 2 });
  // Prerequisites the learner has already shown are not probed again.
  assert.deepEqual(frontier(cur, 'math.jacobian', (c) => (c === 'math.gradient' ? 0.9 : null)), ['math.chain_rule', 'math.partial_derivatives']);

  // A roadmap lecture has no segments: anchor at the lecture end.
  const roadmap = plan('L05', null, 'math.jacobian', 'definitional');
  assert.deepEqual(roadmap.ops.at(-1).anchor, { segment_id: null, position: 'end' });
  assert.ok(!roadmap.ops.some((o) => o.lecture_id !== 'L05'), 'nothing later depends on it');

  // stretch → a card naming where it is taught; tangent → nothing unless a later lecture needs it.
  const stretch = plan('L01', 'L01.S03', 'sys.flash_attention', 'definitional');
  assert.deepEqual(shape(stretch.ops), ['L01:insert_stretch_card:after:sys.flash_attention']);
  assert.match(stretch.ops[0].payload.body_md, /Covered in full in L05\.$/);
  assert.deepEqual(plan('L01', 'L01.S03', 'post.dpo', 'definitional').ops, []);
  assert.deepEqual(plan('L01', 'L01.S03', 'autodiff.vjp_reverse_mode', 'definitional').ops, []);
});

test('analyzeQuestion ties detection, classification and the plan together', () => {
  const a = analyzeQuestion(cur, { lecture_id: 'L01', segment_id: 'L01.S03', question_text: 'Wait, what is a Jacobian?', masteryOf: noEvidence });
  assert.deepEqual([a.probe, a.primary.concept_id, a.record.severity, a.clear, a.actionable, a.plan.ops.length],
    ['definitional', 'math.jacobian', 'moderate', true, true, 4]);
  const taught = analyzeQuestion(cur, { lecture_id: 'L01', segment_id: 'L01.S03', question_text: 'What is a VJP?', masteryOf: noEvidence });
  assert.deepEqual([taught.record.severity, taught.actionable], ['on_level', false]);
  const derive = analyzeQuestion(cur, { lecture_id: 'L01', segment_id: 'L01.S03', question_text: 'Derive the Jacobian of softmax', masteryOf: noEvidence });
  assert.deepEqual([derive.probe, derive.record.severity, derive.actionable], ['analytical', 'on_level', false]);
  const none = analyzeQuestion(cur, { lecture_id: 'L01', segment_id: 'L01.S03', question_text: 'Could you say that again?', masteryOf: noEvidence });
  assert.deepEqual([none.primary, none.record.severity, none.actionable], [null, 'tangent', false]);
  const mastered = analyzeQuestion(cur, { lecture_id: 'L01', segment_id: 'L01.S03', question_text: 'what is a jacobian?', masteryOf: () => 0.9 });
  assert.equal(mastered.record.severity, 'on_level');
});

test('composeTimeline places only live ops at base anchors, in seq order', () => {
  const op = (id, seqNo, status, anchor, est) => ({ op_id: id, seq: seqNo, status, anchor, est_min: est, type: 'insert_bridge_card' });
  const overlay = {
    ops: [
      op('OP-b', 2, 'active', { segment_id: 'L01.S03', position: 'after' }, 4),
      op('OP-a', 1, 'completed', { segment_id: 'L01.S03', position: 'after' }, 2),
      op('OP-c', 3, 'dismissed', { segment_id: 'L01.S03', position: 'after' }, 9),
      op('OP-d', 4, 'active', { segment_id: null, position: 'start' }, 5),
      op('OP-e', 5, 'active', { segment_id: 'L01.S99', position: 'before' }, 1),
      op('OP-f', 6, 'active', { segment_id: 'L01.S01', position: 'before' }, 1),
      op('OP-g', 7, 'overflow', { segment_id: 'L01.S01', position: 'before' }, 20),
      op('OP-h', 8, 'active', { segment_id: null, position: 'end' }, 0),
    ],
  };
  const t = composeTimeline(L01, overlay);
  assert.deepEqual(t.start, ['OP-d']);
  assert.deepEqual(t.segments.find((s) => s.segment_id === 'L01.S03').after, ['OP-a', 'OP-b']);
  assert.deepEqual(t.segments.find((s) => s.segment_id === 'L01.S01').before, ['OP-f']);
  assert.deepEqual(t.end, ['OP-e', 'OP-h'], 'an anchor that no longer exists degrades to the end');
  assert.equal(overlayMinutes(overlay), 13); // dismissed and overflow ops do not count
  assert.equal(t.added_min, 13);
});

test('the curriculum loader keeps answer keys on the server', () => {
  const pub = JSON.stringify([cur.lecture('L01'), cur.graph.toPublic(), cur.roadmap(), cur.course]);
  assert.ok(!pub.includes('answer_index'));
  assert.ok(!pub.includes('"answer"'));
  assert.ok(!pub.includes('Rows are outputs.'));
  assert.equal(cur.quizKey('L01', 'L01.Q01').answer_index, 2);
  assert.equal(cur.quizKey('L01', 'L01.Q02').answer, 16);
  assert.equal(cur.graph.remedialQuestion('math.jacobian.RQ2').question.answer_index, 1);
  assert.equal(cur.lecture('L02').status, 'roadmap');
  assert.equal(cur.lecture('L02').segments.length, 0);
  assert.equal(cur.lectureIds.length, 5);
  assert.ok(cur.graph.ancestors('sys.flash_attention').has('math.jacobian'));
  assert.ok(cur.isKnownUrl('https://arxiv.org/abs/1502.05767'));
  assert.ok(!cur.isKnownUrl('https://example.com/'));
  assert.match(cur.baseMeta('L01').base_sha256, /^[0-9a-f]{64}$/);
  assert.equal(cur.baseMeta('L01').base_version, '1');
});
