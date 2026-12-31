/**
 * @fileoverview Conformance of the Node gap engine with the curriculum's
 * normative reference engine, using the vectors shipped in
 * `curriculum/examples/gap_engine_test_vectors.json` and the worked contrasts
 * embedded in `lectures/L01.json`.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadCurriculum } from '../lib/curriculum_loader.mjs';
import { classify, detectConcepts, detectProbe, planOps } from '../lib/gap_engine.mjs';

const SIDECAR = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_COURSE = join(SIDECAR, '..', '..', '..', 'courses', 'llm-research-engineer-2027');
const useRepo = existsSync(join(REPO_COURSE, 'course.json'));
const BUNDLED = useRepo ? REPO_COURSE : join(SIDECAR, 'curriculum');
const MEDIA_DIR = useRepo ? join(REPO_COURSE, 'media') : join(SIDECAR, 'media');
const VECTORS = join(BUNDLED, 'examples', 'gap_engine_test_vectors.json');
const present = existsSync(join(BUNDLED, 'course.json')) && existsSync(VECTORS);
const skip = present ? false : 'flagship course is not present in this checkout';

const cur = present ? loadCurriculum(BUNDLED, { mediaDir: MEDIA_DIR }) : null;
const vectors = present ? JSON.parse(readFileSync(VECTORS, 'utf8')) : { classification: [], text_detection: [] };

test('bundled curriculum loads: 24 lectures in 6 phases over a 5-tier concept DAG', { skip }, () => {
  assert.equal(cur.lectureIds.length, 24);
  assert.equal(cur.course.phases.length, 6);
  assert.ok(cur.course.phases.every((p) => p.lecture_ids.length === 4));
  assert.ok(cur.graph.list.length >= 40);
  assert.deepEqual([...new Set(cur.graph.list.map((c) => c.tier))].sort(), [1, 2, 3, 4, 5]);
  const l01 = cur.lecture('L01');
  assert.equal(l01.status, 'full');
  assert.equal(l01.segments.reduce((m, s) => m + s.duration_min, 0), 120);
  assert.equal(l01.exercises.length, 4);
  assert.equal(l01.quizzes.length, 10);
  // Every local media file referenced by the lecture is allowlisted and bundled.
  for (const m of l01.media.filter((x) => x.file)) assert.ok(cur.mediaAvailable(m.file), m.file);
  assert.ok(l01.media.some((m) => m.kind === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(m.youtube_id)));
  assert.ok(!JSON.stringify([l01, cur.graph.toPublic()]).includes('answer_index'));
  for (const id of cur.lectureIds.slice(1)) {
    const l = cur.lecture(id);
    assert.equal(l.status, 'full', id);
    assert.equal(l.segments.reduce((m, s) => m + s.duration_min, 0), 120, id);
    assert.ok(!JSON.stringify(l).includes('answer_index'), id);
  }
});

test('exercise starters are runnable files or explicit self-assessed guided specs', { skip }, () => {
  const root = realpathSync(join(SIDECAR, '..', '..', '..'));
  for (const id of cur.lectureIds) {
    const { exercises } = cur.lecture(id);
    assert.equal(exercises.length, 4, id);
    for (const ex of exercises) {
      if (id === 'L01') assert.equal(ex.starter_status, 'bundled_runnable', ex.exercise_id);
      if (ex.starter_status === 'guided_spec') {
        for (const field of ['starter_file', 'test_file', 'test_class', 'test_command', 'test_command_cwd']) {
          assert.equal(ex[field], null, `${ex.exercise_id}: ${field} must be null`);
        }
      } else {
        assert.equal(ex.starter_status, 'bundled_runnable', ex.exercise_id);
        for (const field of ['starter_file', 'test_file']) {
          const path = ex[field];
          assert.ok(typeof path === 'string' && path.startsWith(`labs/lecture_${id.slice(1)}/`), `${ex.exercise_id}: ${field}`);
          const file = realpathSync(join(root, path));
          assert.ok(file.startsWith(root + sep) && statSync(file).isFile(), `${ex.exercise_id}: ${path}`);
        }
      }
    }
  }
});

const sourceCatalog = join(BUNDLED, 'source_catalog.json');
test('the source catalog covers all lecture and remedial resource URLs', {
  skip: skip || (!existsSync(sourceCatalog) && 'source catalog is not bundled in this checkout'),
}, () => {
  const { sources } = JSON.parse(readFileSync(sourceCatalog, 'utf8'));
  // The runtime loader already normalizes HTTPS URLs (e.g. a root trailing slash).
  const urls = new Set(sources.map((source) => new URL(source.url).href));
  const check = (owner, refs) => {
    for (const { url } of refs) {
      if (url) assert.ok(urls.has(url), `${owner}: missing source ${url}`);
    }
  };
  for (const id of cur.lectureIds) {
    const lecture = cur.lecture(id);
    check(id, [...lecture.resources, ...lecture.media]);
  }
  for (const concept of cur.graph.list) check(concept.concept_id, concept.remedial_resources);
});

test(`classification vectors (${vectors.classification.length}) reproduce the reference engine exactly`, { skip }, () => {
  assert.ok(vectors.classification.length >= 20);
  for (const v of vectors.classification) {
    const { lecture_id, segment_id, primary_concept_id, probe, mastery } = v.input;
    const record = classify(cur, { lecture_id, segment_id, concept_id: primary_concept_id, probe, mastery });
    const got = {
      t_lec: record.t_lec, t_q: record.t_q, contrast_delta: record.contrast_delta, relation: record.relation,
      depth: record.depth, probe_weight: record.probe_weight, mastery_before: record.mastery_before,
      gap_score: record.gap_score, severity: record.severity,
    };
    assert.deepEqual(got, v.expected, v.name);
    const plan = planOps(cur, {
      lecture_id, segment_id, concept_id: primary_concept_id, record,
      masteryOf: (cid) => (cid === primary_concept_id ? mastery : null),
    });
    const ops = plan.ops.map((o) => ({
      lecture_id: o.lecture_id, type: o.type, position: o.anchor.position, concept_id: o.payload.concept_id,
    }));
    assert.deepEqual(ops, v.expected_ops, `${v.name} (op plan)`);
    assert.deepEqual(plan.frontier, v.expected_frontier, `${v.name} (frontier)`);
  }
});

test(`text vectors (${vectors.text_detection.length}) reproduce probe and concept detection`, { skip }, () => {
  assert.ok(vectors.text_detection.length >= 5);
  for (const v of vectors.text_detection) {
    assert.equal(detectProbe(cur.policy, v.question), v.expected_probe, v.question);
    const hits = detectConcepts(cur.graph, v.question).map((h) => h.concept_id);
    assert.deepEqual(hits, v.expected_concepts, v.question);
    assert.equal(hits[0] ?? null, v.expected_primary_concept_id, v.question);
  }
});

test('worked contrasts embedded in L01 equal what the sidecar computes', { skip }, () => {
  const raw = JSON.parse(readFileSync(join(BUNDLED, 'lectures', 'L01.json'), 'utf8'));
  const contrasts = raw.tutor_guidance.contrasts;
  assert.ok(contrasts.length >= 3);
  for (const c of contrasts) {
    const r = classify(cur, { lecture_id: 'L01', segment_id: c.segment_id, concept_id: c.primary_concept_id, probe: c.probe });
    assert.deepEqual(
      [r.t_lec, r.t_q, r.contrast_delta, r.relation, r.gap_score, r.severity],
      [c.t_lec, c.t_q, c.contrast_delta, c.relation, c.gap_score, c.severity], c.question);
  }
});

test('the canonical question, as free text, is detected in every lecture that leans on Jacobians', { skip }, () => {
  for (const [lecture_id, segment_id, severity] of [['L01', 'L01.S09', 'moderate'], ['L04', null, 'severe'], ['L10', null, 'severe']]) {
    const q = 'Wait, what is a Jacobian?';
    const primary = detectConcepts(cur.graph, q)[0];
    assert.equal(primary.concept_id, 'math.jacobian');
    const r = classify(cur, { lecture_id, segment_id, concept_id: primary.concept_id, probe: detectProbe(cur.policy, q) });
    assert.equal(r.severity, severity, lecture_id);
  }
  // Scene-setting keywords do not hijack the question.
  const hits = detectConcepts(cur.graph, "In FlashAttention's backward pass, what is a Jacobian?");
  assert.equal(hits[0].concept_id, 'math.jacobian');
});
