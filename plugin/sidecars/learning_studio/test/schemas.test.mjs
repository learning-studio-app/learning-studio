/** @fileoverview Schema contracts for tutor inputs and private persisted data. */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { newState } from '../lib/inbox_reducer.mjs';
import { LearningStudio } from '../lib/studio.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SIDECAR = join(HERE, '..');
const REPO_SCHEMAS = join(SIDECAR, '..', '..', '..', 'courses', 'llm-research-engineer-2027', 'schemas');
const SCHEMAS_DIR = existsSync(join(REPO_SCHEMAS, 'lecture.schema.json'))
  ? REPO_SCHEMAS
  : join(SIDECAR, 'curriculum', 'schemas');
const skip = existsSync(join(SCHEMAS_DIR, 'lecture.schema.json')) ? false : 'course schemas/ are not present in this checkout';
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const schema = (name) => read(join(SCHEMAS_DIR, `${name}.schema.json`));

// The portable sidecar has no package dependencies. Exercise the subset of
// JSON Schema used here, failing explicitly if a new keyword needs support.
function matches(s, value) {
  if (typeof s === 'boolean') return s;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  for (const [key, rule] of Object.entries(s)) {
    switch (key) {
      case '$schema': case 'title': case 'then': case 'else': case 'additionalProperties': break;
      case 'type':
        if (![rule].flat().some((t) => t === type || (t === 'integer' && Number.isInteger(value)))) return false;
        break;
      case 'const': if (value !== rule) return false; break;
      case 'enum': if (!rule.includes(value)) return false; break;
      case 'pattern': if (type === 'string' && !new RegExp(rule, 'u').test(value)) return false; break;
      case 'minimum': if (type === 'number' && value < rule) return false; break;
      case 'maximum': if (type === 'number' && value > rule) return false; break;
      case 'minItems': if (type === 'array' && value.length < rule) return false; break;
      case 'maxItems': if (type === 'array' && value.length > rule) return false; break;
      case 'items': if (type === 'array' && !value.every((item) => matches(rule, item))) return false; break;
      case 'required': if (type === 'object' && !rule.every((k) => Object.hasOwn(value, k))) return false; break;
      case 'properties':
        if (type === 'object' && Object.entries(rule).some(([k, sub]) => Object.hasOwn(value, k) && !matches(sub, value[k]))) return false;
        break;
      case 'anyOf': if (!rule.some((sub) => matches(sub, value))) return false; break;
      case 'if': if (!matches((matches(rule, value) ? s.then : s.else) ?? true, value)) return false; break;
      default: assert.fail(`Unsupported schema keyword: ${key}`);
    }
  }
  return type !== 'object' || s.additionalProperties === undefined || Object.entries(value).every(
    ([k, v]) => Object.hasOwn(s.properties || {}, k) || matches(s.additionalProperties, v));
}

test('exercise schema accepts nullable guided-spec fields, but not arbitrary statuses or field types', { skip }, () => {
  const exercise = schema('lecture').properties.exercises.items;
  const guided = {
    exercise_id: 'L02.EX1', title: 'Forward pass', objective_ids: ['L02.O1'], est_min: 10,
    brief_md: 'Implement the forward pass.', functions: ['forward'], starter_status: 'guided_spec',
    target_module: 'nanolm/model.py', suggested_test_class: 'ForwardTest',
    starter_file: null, test_file: null, test_class: null, test_command: null, test_command_cwd: null,
  };
  assert.ok(matches(exercise, guided));
  assert.ok(!matches(exercise, { ...guided, starter_status: 'missing' }));
  assert.ok(!matches(exercise, { ...guided, test_command_cwd: false }));
});

function proposal(question_id, lecture_id = 'L01') {
  return {
    schema_version: 1, question_id, lecture_id, decision: 'bridge',
    rationale: 'Review Jacobians before backpropagation.', answer_summary: 'One row per output.',
    primary_concept_id: 'math.jacobian',
    detected_concepts: [{ concept_id: 'math.jacobian', confidence: 0.95, probe: 'definitional' }],
    proposed_ops: [{
      type: 'insert_lesson', lecture_id: 'L04', anchor: { segment_id: null, position: 'before' },
      payload: {
        title: 'Jacobian review', reason_md: 'Practice identifying shape.', est_min: 5,
        concept_ids: ['math.jacobian'],
        segments: [{
          segment_id: 'S1', title: 'Shape', kind: 'quiz', start_min: 0, duration_min: 5,
          content: { quiz_ids: ['Q1'] },
        }],
        quizzes: [{
          quiz_id: 'Q1', prompt: 'Rows for two outputs?', choices: ['1', '2'],
          answer_index: 1, explanation: 'One row per output.',
        }],
      },
    }],
  };
}

test('insert_lesson pins accept SUP ids but op anchors must be at a base lecture boundary', { skip }, () => {
  const s = schema('proposal');
  const p = proposal('Q-001', 'SUP-review-abcdef01');
  assert.ok(matches(s, p));
  assert.ok(!matches(s, { ...p, lecture_id: 'SUP-../review-abcdef01' }));
  assert.ok(!matches(s, { ...p, lecture_id: 'L25' }));
  const op = p.proposed_ops[0];
  assert.ok(!matches(s, { ...p, proposed_ops: [{ ...op, lecture_id: p.lecture_id }] }));
  for (const anchor of [{ segment_id: null, position: 'start' }, { segment_id: 'S1', position: 'before' }]) {
    assert.ok(!matches(s, { ...p, proposed_ops: [{ ...op, anchor }] }));
  }
  delete op.anchor;
  assert.ok(!matches(s, p));
});

test('schema snapshots cover real insert_lesson, upsert, SUP progress, quiz and lifecycle events', { skip }, (t) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'ls-schema-'));
  const studio = new LearningStudio({
    dataRoot, seriesId: 'default', curriculumDir: join(HERE, 'fixtures', 'curriculum'), mode: 'test',
  });
  t.after(() => {
    studio.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const overlays = join(dataRoot, 'learner_repo', 'overlays', 'default');
  const state = join(dataRoot, 'learner_repo', 'state', 'default');
  assert.ok(matches(schema('learner_state'), newState(new Date().toISOString(), studio.curriculum)));
  for (const question_text of ['What is a Jacobian?', 'Can you explain the Jacobian again?']) {
    const q = studio.ask({ request_id: randomUUID(), lecture_id: 'L01', pin: { segment_id: 'L01.S03' }, question_text });
    const p = proposal(q.question_id);
    assert.ok(matches(schema('proposal'), p));
    studio.overlayMutate({ action: 'import', proposal: p });
  }
  const index = read(join(overlays, 'course.overlay.json'));
  assert.ok(matches(schema('course_overlay'), index));
  const [{ lesson_id }] = index.lessons;
  const lesson = read(join(overlays, 'lessons', `${lesson_id}.json`));
  assert.equal(lesson.content_rev, 2);
  assert.ok(matches(schema('supplemental_lesson'), lesson));
  assert.ok(!matches(schema('supplemental_lesson'), { ...lesson, lecture_id: 'L04' }));
  assert.ok(!matches(schema('course_overlay'), { ...index, lessons: [{ ...index.lessons[0], anchor_lecture_id: lesson_id }] }));
  studio.progressUpdate({ lecture_id: lesson_id, segment_id: lesson.segments[0].segment_id });
  studio.quizSubmit({ attempt_id: randomUUID(), lecture_id: lesson_id, quiz_id: 'Q1', answer_index: 1 });
  const followUp = studio.ask({
    request_id: randomUUID(), lecture_id: lesson_id, question_text: 'What is the Jacobian?',
    pin: { segment_id: lesson.segments[0].segment_id },
  });
  const annotation = {
    ...proposal(followUp.question_id, lesson_id), decision: 'no_gap',
    proposed_ops: [{
      type: 'annotate_segment', lecture_id: 'L04', anchor: { segment_id: null, position: 'end' },
      payload: { concept_id: 'math.jacobian', note_md: 'Recall the shape example.' },
    }],
  };
  assert.ok(matches(schema('proposal'), annotation));
  studio.overlayMutate({ action: 'import', proposal: annotation });
  const overlay = read(join(overlays, 'L04.overlay.json'));
  assert.ok(overlay.ops.some((op) => op.origin.source_lecture_id === lesson_id));
  assert.ok(matches(schema('overlay'), overlay));
  const snapshot = read(join(state, 'learner_state.json'));
  assert.equal(snapshot.current.lecture_id, lesson_id);
  assert.ok(matches(schema('learner_state'), snapshot));
  for (const action of ['dismiss', 'restore', 'complete']) {
    studio.overlayMutate({ action, lesson_id, expected_version: studio.stateVersion({}).version });
  }
  const lines = readFileSync(join(state, 'gap_journal.jsonl'), 'utf8').trim().split('\n');
  const events = lines.map((line) => JSON.parse(line));
  const journal = schema('gap_journal_event');
  for (const event of events) assert.ok(matches(journal, event), `event ${event.seq}: ${event.type}`);
  assert.deepEqual(events.filter((e) => e.lesson_id === lesson_id).map((e) => e.type), [
    'supplemental_lesson_added', 'supplemental_lesson_updated', 'supplemental_lesson_dismissed',
    'supplemental_lesson_restored', 'supplemental_lesson_completed',
  ]);
  assert.ok(events.some((e) => e.type === 'quiz_answered' && e.lecture_id === lesson_id && e.gap_id === null));
});
