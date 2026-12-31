/**
 * @fileoverview Simulated tutor for the standalone preview only.
 *
 * In a real host the right-hand agent conversation answers the pinned question
 * and writes one proposal into the private inbox. The preview has no agent, so
 * this module plays that role with synthetic content: it parses the
 * `CONTEXT_JSON` line of the prompt and, after a short delay, writes a
 * well-formed proposal the same way an agent would (temp file, then rename).
 * It exists so the live-refresh path can be exercised and seen without a host.
 */

import { renameSync, writeFileSync } from 'node:fs';

export function parseContext(message) {
  const line = String(message).split('\n').find((l) => l.startsWith('CONTEXT_JSON: '));
  if (!line) return null;
  try {
    const ctx = JSON.parse(line.slice('CONTEXT_JSON: '.length));
    return ctx && ctx.protocol === 'LEARNING_STUDIO_ASK_V1' ? ctx : null;
  } catch {
    return null;
  }
}

function buildPreviewLessonOp({ anchorId, position, primary, concept }) {
  const rq = (concept.remedial_pop_questions || [])[0] || null;
  const quiz = rq
    ? (rq.type === 'numeric'
      ? { quiz_id: 'Q1', band: 'remedial', type: 'numeric', prompt: rq.prompt, answer: rq.answer, tolerance: rq.tolerance ?? 0, explanation: rq.explanation || `Check your calculation for ${concept.title}.` }
      : { quiz_id: 'Q1', band: 'remedial', type: 'mcq', prompt: rq.prompt, choices: [...rq.choices], answer_index: rq.answer_index, explanation: rq.explanation || `Review the definition of ${concept.title}.` })
    : {
      quiz_id: 'Q1', band: 'remedial', type: 'mcq',
      prompt: `Why review ${concept.title} before ${anchorId}?`,
      choices: ['It is a prerequisite idea used directly in upcoming derivations.', 'It replaces the base course lectures permanently.'],
      answer_index: 0,
      explanation: `${concept.title} supports upcoming material without modifying the base lecture.`,
    };
  return {
    lecture_id: anchorId,
    type: 'insert_lesson',
    anchor: { segment_id: null, position },
    est_min: 10,
    payload: {
      title: `${concept.title} Workshop`,
      subtitle: `Short preview lesson ${position} ${anchorId}`,
      reason_md: `Your question showed a deeper gap in **${concept.title}**. This brief preview lesson rebuilds the core idea before you rely on it in ${anchorId}.`,
      est_min: 10,
      concept_ids: [primary],
      objectives: [`Recall and apply the core idea of ${concept.title} before ${anchorId}.`],
      segments: [
        {
          segment_id: 'S01', title: `Core intuition · ${concept.title}`, kind: 'reading',
          start_min: 0, duration_min: 6, objective_indices: [0],
          content: {
            body_md: `### ${concept.title}\n\n${concept.remedial_bridge_summary}\n\n*Preview supplemental lesson written by the simulated tutor.*`,
          },
        },
        {
          segment_id: 'S02', title: 'Quick check', kind: 'quiz',
          start_min: 6, duration_min: 4, objective_indices: [0],
          content: { quiz_ids: ['Q1'] },
        },
      ],
      quizzes: [quiz],
    },
  };
}

/** Builds a synthetic proposal for a parsed prompt context. */
export function buildPreviewProposal(ctx, curriculum) {
  const local = ctx.local_analysis || {};
  const primary = local.primary_concept_id || (ctx.candidate_concepts[0] && ctx.candidate_concepts[0].concept_id) || null;
  const concept = primary ? curriculum.graph.get(primary) : null;
  const base = { schema_version: 1, question_id: ctx.question_id, lecture_id: ctx.context.lecture_id };
  // The question stays pinned to the lesson, but only base lectures own ops.
  const target = ctx.lecture.anchor_lecture_id || ctx.context.lecture_id;
  const targetExists = Boolean(target && curriculum.hasLecture(target));
  const pinnedSegment = ctx.lecture.is_supplemental ? null : ctx.context.segment_id;
  const here = pinnedSegment
    ? { segment_id: pinnedSegment, position: 'after' } : { segment_id: null, position: 'end' };
  if (!concept || !targetExists) {
    return {
      ...base, decision: 'no_gap', detected_concepts: concept ? [{ concept_id: primary, probe: local.probe || 'conceptual', confidence: 0.9 }] : [],
      ...(concept ? { primary_concept_id: primary } : {}),
      rationale: !concept
        ? 'Preview tutor: the question does not map to a concept in the course graph.'
        : 'Preview tutor: the anchor lecture is no longer present in this course.',
      answer_summary: 'Answered in chat; no prerequisite gap recorded.',
    };
  }
  const detected = [{ concept_id: primary, probe: local.probe || 'conceptual', confidence: 0.9 }];
  const wantsLesson = /\b(?:supplemental|mini|full|dedicated)\s+lesson\b/i.test(ctx.question_text || '');
  const isGap = ['minor', 'moderate', 'severe'].includes(local.severity);
  if (!isGap) {
    const isStretch = local.severity === 'stretch';
    const ops = (pinnedSegment || ctx.lecture.is_supplemental) ? [{
      lecture_id: target, type: 'annotate_segment',
      anchor: here,
      payload: { concept_id: primary, note_md: `Tutor note: you asked about ${concept.title} here; the answer is in the chat on the right.` },
    }] : [];
    if (isStretch && wantsLesson) {
      ops.push(buildPreviewLessonOp({ anchorId: target, position: 'after', primary, concept }));
    }
    return {
      ...base, decision: isStretch ? 'stretch' : 'no_gap',
      detected_concepts: detected, primary_concept_id: primary,
      rationale: `Preview tutor: asking about ${concept.title} here is ${String(local.severity || 'on_level').replace('_', ' ')}, not a missing prerequisite.`,
      answer_summary: `Explained ${concept.title} in the context of the pinned objective.`,
      proposed_ops: ops,
    };
  }
  const ops = [{
    lecture_id: target, type: 'insert_bridge_card', anchor: here, est_min: 4,
    payload: {
      concept_id: primary,
      title: `Tutor bridge · ${concept.title}`,
      body_md: `**Why this came up:** you asked a ${local.probe || 'definitional'} question about ${concept.title} ` +
        `while working on “${ctx.objective ? ctx.objective.text : ctx.lecture.title}”.\n\n` +
        `${concept.remedial_bridge_summary}\n\n` +
        '*Preview content written by the simulated tutor.*',
    },
  }];
  ops.push({
    lecture_id: target, type: 'annotate_segment', anchor: here, est_min: 0,
    payload: { concept_id: primary, note_md: `You asked about ${concept.title} here. The full answer is in the tutor chat on the right.` },
  });
  const later = (ctx.upcoming || []).find((u) => !u.is_anchor && u.builds_on_primary);
  if (later) {
    ops.push({
      lecture_id: later.lecture_id, type: 'add_warmup_review', anchor: { segment_id: null, position: 'start' }, est_min: 5,
      payload: {
        concept_id: primary,
        title: `Warm-up · ${concept.title} before ${later.lecture_id}`,
        body_md: `${later.title} leans on ${concept.title}. Re-derive the tiny example from ${ctx.context.lecture_id} before starting.`,
      },
    });
  }
  if (local.severity === 'severe' || wantsLesson) {
    const anchorId = (later && curriculum.hasLecture(later.lecture_id)) ? later.lecture_id : target;
    ops.push(buildPreviewLessonOp({ anchorId, position: later ? 'before' : 'after', primary, concept }));
  }
  return {
    ...base, decision: 'bridge', detected_concepts: detected, primary_concept_id: primary,
    rationale: `A ${local.probe || 'definitional'} question about a tier-${concept.tier} concept during a tier-${ctx.lecture_tier} segment.`,
    answer_summary: `Explained ${concept.title} with intuition, one equation and a small JAX check.`,
    proposed_ops: ops,
  };
}

/**
 * Schedules a synthetic proposal for an agent message, if it is a pinned ask.
 * @return {boolean} whether a proposal was scheduled.
 */
export function simulateTutor({ studio, message, delayMs = 2500, log = () => {} }) {
  const ctx = parseContext(message);
  if (!ctx || !studio.curriculum) return false;
  let path;
  try {
    // Never trust a path from the message: derive it from the pending record.
    path = studio.proposalPath(ctx.question_id);
  } catch {
    return false;
  }
  const proposal = buildPreviewProposal(ctx, studio.curriculum);
  const timer = setTimeout(() => {
    try {
      const tmp = `${path}.preview.tmp`;
      writeFileSync(tmp, JSON.stringify(proposal, null, 1), { mode: 0o600 });
      renameSync(tmp, path);
      log(`[learning-studio] preview tutor wrote a proposal (${proposal.decision})`);
    } catch {
      log('[learning-studio] preview tutor could not write its proposal');
    }
  }, delayMs);
  timer.unref();
  return true;
}
