/**
 * @fileoverview Upfront adaptive diagnostic prober (before L01 or any phase
 * P1..P6). Pure helpers operating on the immutable curriculum, learner state,
 * and a JSON-serializable probe session.
 *
 * Uses `concept_graph.json` `remedial_pop_questions[]`, `ancestors()`, and
 * `dependents()` to pick high-information DAG split points:
 *   - high-confidence correct answers skip all transitive ancestors;
 *   - misses walk down the direct prerequisite frontier to pinpoint exact
 *     missing concepts and propositions.
 *
 * Never embeds `answer_index`, `answer`, `tolerance`, or `explanation` inside
 * session snapshots or un-answered question payloads.
 */

import { ApiError, CONFIDENCE_LEVELS, isHighConfidenceMisconception } from './gap_engine.mjs';

export const DEFAULT_PROBE_MAX_QUESTIONS = 8;
export const MAX_PROBE_QUESTIONS = 20;
export const MAX_REASONING_CHARS = 600;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function dependentsOf(cur, conceptId) {
  if (typeof cur.graph.dependents === 'function') return cur.graph.dependents(conceptId);
  const out = new Set();
  for (const c of cur.graph.list) {
    if (c.concept_id !== conceptId && cur.graph.ancestors(c.concept_id).has(conceptId)) {
      out.add(c.concept_id);
    }
  }
  return out;
}

function isProficient(cur, state, conceptId) {
  const entry = state?.concept_mastery?.[conceptId];
  if (!entry || !(entry.evidence_count > 0) || !Number.isFinite(entry.mastery)) return false;
  return entry.mastery >= cur.policy.status_thresholds.proficient &&
    (!Array.isArray(entry.open_gap_ids) || entry.open_gap_ids.length === 0);
}

function hasQuestion(cur, conceptId) {
  const c = cur.graph.get(conceptId);
  return Boolean(c && Array.isArray(c.remedial_pop_questions) && c.remedial_pop_questions.length > 0);
}

function propositionsForConcept(cur, conceptId) {
  const list = Array.isArray(cur.graph.propositions) ? cur.graph.propositions : [];
  return list.filter((p) => p && p.concept_id === conceptId);
}

/**
 * Picks the next concept from `eligible` that best splits the DAG in half
 * (number of eligible transitive ancestors closest to `eligible.length / 2`).
 */
function pickSplitConcept(cur, eligible) {
  if (!eligible.length) return null;
  const set = new Set(eligible);
  const target = Math.floor(eligible.length / 2);
  let best = null;
  let bestScore = null;
  for (const cid of eligible) {
    let ancCount = 0;
    for (const a of cur.graph.ancestors(cid)) if (set.has(a)) ancCount += 1;
    let depCount = 0;
    for (const d of dependentsOf(cur, cid)) if (set.has(d)) depCount += 1;
    const dist = Math.abs(ancCount - target);
    const tier = cur.graph.get(cid)?.tier ?? 1;
    const score = {
      // Prefer concepts that can actually skip at least one ancestor when available.
      noAnc: ancCount === 0 ? 1 : 0,
      dist,
      reach: -(ancCount + depCount),
      tier: -tier,
      cid,
    };
    if (!bestScore ||
      score.noAnc !== bestScore.noAnc && (score.noAnc < bestScore.noAnc) ||
      (score.noAnc === bestScore.noAnc && (
        score.dist < bestScore.dist ||
        (score.dist === bestScore.dist && (
          score.reach < bestScore.reach ||
          (score.reach === bestScore.reach && (
            score.tier < bestScore.tier ||
            (score.tier === bestScore.tier && score.cid.localeCompare(bestScore.cid) < 0)
          ))
        ))
      ))) {
      best = cid;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Builds an initial adaptive diagnostic probe session for the whole course or
 * a specific phase (`phase_id`, e.g. `P1`..`P6`).
 */
export function buildProbePlan(cur, state, { phase_id = null, max_questions = DEFAULT_PROBE_MAX_QUESTIONS, session_id = null, started_at = null } = {}) {
  let scopeIds;
  let resolvedPhase = null;
  if (phase_id !== null && phase_id !== undefined) {
    const phase = (cur.course.phases || []).find((p) => p.phase_id === phase_id);
    if (!phase) throw new ApiError(404, 'unknown_phase');
    resolvedPhase = phase.phase_id;
    const set = new Set();
    for (const lid of phase.lecture_ids || []) {
      const lec = cur.lecture(lid);
      if (!lec) continue;
      for (const cid of [...(lec.assumes || []), ...(lec.reviews || []), ...(lec.teaches || [])]) {
        if (!cur.graph.has(cid)) continue;
        set.add(cid);
        for (const a of cur.graph.ancestors(cid)) set.add(a);
      }
    }
    scopeIds = [...set];
  } else {
    scopeIds = cur.graph.list.map((c) => c.concept_id);
  }

  const maxQ = Number.isInteger(max_questions)
    ? Math.max(1, Math.min(MAX_PROBE_QUESTIONS, max_questions))
    : DEFAULT_PROBE_MAX_QUESTIONS;

  const testable = scopeIds.filter((cid) => hasQuestion(cur, cid)).sort();
  const candidates = testable.filter((cid) => !isProficient(cur, state, cid));
  const known_proficient = testable.filter((cid) => isProficient(cur, state, cid));

  return {
    session_id: typeof session_id === 'string' && session_id ? session_id : `PRB-${Date.now().toString(36)}`,
    phase_id: resolvedPhase,
    max_questions: maxQ,
    status: candidates.length > 0 ? 'active' : 'completed',
    candidates,
    known_proficient,
    priority_queue: [],
    asked: [],
    skipped: [],
    skipped_by: {},
    current_question: null,
    results: [],
    started_at: typeof started_at === 'string' ? started_at : null,
    completed_at: candidates.length > 0 ? null : (typeof started_at === 'string' ? started_at : null),
  };
}

/**
 * Selects the next diagnostic question for `session` without mutating it.
 * Strips all answer keys, tolerances, and explanations.
 */
export function nextProbeQuestion(cur, _state, session) {
  if (!session || session.status === 'completed') return null;
  if ((session.asked || []).length >= session.max_questions) return null;
  const asked = new Set(session.asked || []);
  const skipped = new Set(session.skipped || []);
  const eligible = (session.candidates || []).filter((cid) => !asked.has(cid) && !skipped.has(cid) && hasQuestion(cur, cid));
  if (!eligible.length) return null;
  const eligibleSet = new Set(eligible);
  const usedQuizIds = new Set((session.results || []).map((r) => r.quiz_id));

  // If the session already bound a served `current_question`, keep returning
  // that exact pair as long as it remains eligible and valid.
  const served = session.current_question;
  if (served && typeof served === 'object' &&
      typeof served.concept_id === 'string' && typeof served.quiz_id === 'string' &&
      eligibleSet.has(served.concept_id) && !usedQuizIds.has(served.quiz_id)) {
    const concept = cur.graph.get(served.concept_id);
    const rq = concept?.remedial_pop_questions?.find((q) => q.quiz_id === served.quiz_id) || null;
    if (concept && rq) {
      const fromFrontier = Array.isArray(session.priority_queue) && session.priority_queue.includes(served.concept_id);
      return {
        session_id: session.session_id,
        index: asked.size,
        max_questions: session.max_questions,
        remaining_candidates: eligible.length,
        concept_id: served.concept_id,
        quiz_id: rq.quiz_id,
        tier: concept.tier,
        type: rq.type || 'mcq',
        prompt: rq.prompt,
        ...(rq.type === 'numeric' ? {} : { choices: [...rq.choices] }),
        proposition_ids: propositionsForConcept(cur, served.concept_id).map((p) => p.proposition_id),
        reason: fromFrontier ? 'prerequisite_frontier' : 'adaptive_split',
      };
    }
  }

  let chosen = null;
  let fromFrontier = false;
  for (const cid of session.priority_queue || []) {
    if (eligibleSet.has(cid)) {
      chosen = cid;
      fromFrontier = true;
      break;
    }
  }
  if (!chosen) chosen = pickSplitConcept(cur, eligible);
  if (!chosen) return null;

  const concept = cur.graph.get(chosen);
  const rq = concept.remedial_pop_questions.find((q) => !usedQuizIds.has(q.quiz_id)) || concept.remedial_pop_questions[0];
  if (!rq) return null;

  return {
    session_id: session.session_id,
    index: asked.size,
    max_questions: session.max_questions,
    remaining_candidates: eligible.length,
    concept_id: chosen,
    quiz_id: rq.quiz_id,
    tier: concept.tier,
    type: rq.type || 'mcq',
    prompt: rq.prompt,
    ...(rq.type === 'numeric' ? {} : { choices: [...rq.choices] }),
    proposition_ids: propositionsForConcept(cur, chosen).map((p) => p.proposition_id),
    reason: fromFrontier ? 'prerequisite_frontier' : 'adaptive_split',
  };
}

/**
 * Grades one probe response, updates adaptive DAG state (high-confidence pass
 * skips ancestors; miss queues direct prerequisites), and returns
 * `{ session, result, next_question, done }` without mutating `session`.
 */
export function applyProbeAnswer(cur, state, session, {
  concept_id, quiz_id, answer_index, answer, confidence = null, reasoning_md = null, at = null,
}) {
  if (!session || typeof session !== 'object') throw new ApiError(404, 'no_active_probe');
  if (session.status === 'completed') throw new ApiError(409, 'probe_already_completed');
  if (typeof concept_id !== 'string' || !cur.graph.has(concept_id)) {
    throw new ApiError(404, 'unknown_concept');
  }
  const hit = typeof quiz_id === 'string' ? cur.graph.remedialQuestion(quiz_id) : null;
  if (!hit || hit.concept_id !== concept_id) {
    throw new ApiError(404, 'unknown_quiz');
  }
  const prevAsked = Array.isArray(session.asked) ? session.asked : [];
  const prevSkipped = Array.isArray(session.skipped) ? session.skipped : [];
  const prevResults = Array.isArray(session.results) ? session.results : [];
  const prevCandidates = Array.isArray(session.candidates) ? session.candidates : [];
  if (prevAsked.includes(concept_id) || prevSkipped.includes(concept_id) ||
      prevResults.some((r) => r && r.quiz_id === quiz_id)) {
    throw new ApiError(409, 'already_answered');
  }
  if (!prevCandidates.includes(concept_id)) {
    throw new ApiError(400, 'concept_not_in_probe');
  }
  const served = session.current_question;
  if (served && typeof served === 'object' &&
      (served.concept_id !== concept_id || served.quiz_id !== quiz_id)) {
    throw new ApiError(409, 'probe_question_mismatch');
  }
  if (confidence !== null && confidence !== undefined && !CONFIDENCE_LEVELS.includes(confidence)) {
    throw new ApiError(400, 'invalid_confidence');
  }
  let reasoning = '';
  if (reasoning_md !== null && reasoning_md !== undefined) {
    if (typeof reasoning_md !== 'string' || CONTROL_CHARS_RE.test(reasoning_md)) {
      throw new ApiError(400, 'invalid_reasoning');
    }
    reasoning = reasoning_md.trim();
    if (reasoning.length > MAX_REASONING_CHARS) throw new ApiError(400, 'invalid_reasoning');
  }

  const key = hit.question;
  let correct;
  let givenIndex = null;
  let givenValue = null;
  if (key.type === 'numeric') {
    if (typeof answer !== 'number' || !Number.isFinite(answer)) throw new ApiError(400, 'invalid_answer');
    givenValue = answer;
    correct = Math.abs(answer - key.answer) <= (key.tolerance || 0) + 1e-12;
  } else {
    if (!Number.isInteger(answer_index) || answer_index < 0 || answer_index >= key.choices.length) {
      throw new ApiError(400, 'invalid_answer_index');
    }
    givenIndex = answer_index;
    correct = answer_index === key.answer_index;
  }

  const next = structuredClone(session);
  next.candidates ??= [];
  next.priority_queue ??= [];
  next.asked ??= [];
  next.skipped ??= [];
  next.skipped_by ??= {};
  next.results ??= [];

  next.asked.push(concept_id);
  next.priority_queue = next.priority_queue.filter((id) => id !== concept_id);

  const skipped_concepts = [];
  const queued_prereqs = [];
  const concept = cur.graph.get(concept_id);
  const misconception = isHighConfidenceMisconception(correct, confidence);

  if (correct && confidence === 'high') {
    const ancestors = [...cur.graph.ancestors(concept_id)].sort();
    for (const anc of ancestors) {
      if (next.candidates.includes(anc) && !next.asked.includes(anc) && !next.skipped.includes(anc)) {
        next.skipped.push(anc);
        next.skipped_by[anc] = concept_id;
        skipped_concepts.push(anc);
      }
    }
    if (skipped_concepts.length) {
      const skipSet = new Set(skipped_concepts);
      next.priority_queue = next.priority_queue.filter((id) => !skipSet.has(id));
    }
  } else if (!correct) {
    // Walk direct prerequisites; when one lacks questions, keep traversing
    // upward to enqueue the nearest testable ancestors.
    const found = [];
    const visited = new Set([concept_id]);
    const queue = [];
    for (const p of concept.prerequisites || []) {
      if (!visited.has(p)) {
        visited.add(p);
        queue.push(p);
      }
    }
    for (let i = 0; i < queue.length; i++) {
      const p = queue[i];
      if (hasQuestion(cur, p)) {
        if (!next.asked.includes(p) && !next.skipped.includes(p)) found.push(p);
      } else {
        for (const anc of cur.graph.get(p)?.prerequisites || []) {
          if (!visited.has(anc)) {
            visited.add(anc);
            queue.push(anc);
          }
        }
      }
    }
    const prereqs = found.sort((a, b) => ((cur.graph.get(b)?.tier ?? 1) - (cur.graph.get(a)?.tier ?? 1)) || a.localeCompare(b));
    for (const p of prereqs) {
      if (!next.candidates.includes(p)) next.candidates.push(p);
      if (!next.priority_queue.includes(p)) queued_prereqs.push(p);
    }
    if (queued_prereqs.length) {
      next.priority_queue = [...queued_prereqs, ...next.priority_queue];
    }
  }

  // Note: avoid naming persisted fields `answer` or `answer_index` so public
  // state dumps never match secret-key patterns.
  next.results.push({
    concept_id,
    quiz_id,
    correct,
    confidence: confidence ?? null,
    reasoning_md: reasoning,
    given_index: givenIndex,
    given_value: givenValue,
    high_confidence_misconception: misconception,
    skipped_concepts,
    queued_prereqs,
    at: typeof at === 'string' ? at : null,
  });

  const next_question = nextProbeQuestion(cur, state, next);
  next.current_question = next_question
    ? { concept_id: next_question.concept_id, quiz_id: next_question.quiz_id }
    : null;
  if (!next_question) {
    next.status = 'completed';
    next.completed_at = typeof at === 'string' ? at : null;
  }

  const result = {
    concept_id,
    concept_title: concept.title,
    quiz_id,
    correct,
    explanation: key.explanation || '',
    ...(key.type === 'numeric' ? { correct_answer: key.answer } : { correct_index: key.answer_index }),
    confidence: confidence ?? null,
    misconception,
    high_confidence_misconception: misconception,
    skipped_concepts,
    queued_prereqs,
    affected_dependents: !correct ? [...dependentsOf(cur, concept_id)].sort() : [],
  };

  return {
    session: next,
    result,
    next_question,
    done: next.status === 'completed',
  };
}

/** Summarizes a completed (or in-progress) probe session for guidance. */
export function summarizeProbe(cur, _state, session) {
  const results = Array.isArray(session?.results) ? session.results : [];
  const confirmed = [];
  const missedSet = new Set();
  const misconceptionSet = new Set();
  const high_confidence_misconceptions = [];

  for (const r of results) {
    if (r.correct) {
      if (!confirmed.includes(r.concept_id)) confirmed.push(r.concept_id);
    } else {
      missedSet.add(r.concept_id);
      if (r.high_confidence_misconception) {
        misconceptionSet.add(r.concept_id);
        high_confidence_misconceptions.push({
          concept_id: r.concept_id,
          title: cur.graph.get(r.concept_id)?.title || r.concept_id,
          quiz_id: r.quiz_id,
          reasoning_md: r.reasoning_md || '',
        });
      }
    }
  }

  const missing_concepts = [...missedSet].map((cid) => {
    const c = cur.graph.get(cid);
    const hasMissedPrereq = (c?.prerequisites || []).some((p) => missedSet.has(p));
    return {
      concept_id: cid,
      title: c?.title || cid,
      tier: c?.tier ?? 1,
      is_root_cause: !hasMissedPrereq,
      high_confidence_misconception: misconceptionSet.has(cid),
      affected_dependents: [...dependentsOf(cur, cid)].sort(),
    };
  }).sort((a, b) =>
    (Number(b.is_root_cause) - Number(a.is_root_cause)) ||
    (a.tier - b.tier) ||
    (b.affected_dependents.length - a.affected_dependents.length) ||
    a.concept_id.localeCompare(b.concept_id),
  );

  const missing_propositions = [];
  for (const mc of missing_concepts) {
    for (const p of propositionsForConcept(cur, mc.concept_id)) {
      missing_propositions.push({
        proposition_id: p.proposition_id,
        concept_id: p.concept_id,
        claim_md: p.claim_md,
        kind: p.kind,
        citations: Array.isArray(p.citations) ? p.citations.map((c) => ({ ...c })) : [],
      });
    }
  }

  let recommended_starting_lecture = null;
  if (session?.phase_id) {
    const phase = (cur.course.phases || []).find((p) => p.phase_id === session.phase_id);
    recommended_starting_lecture = phase?.lecture_ids?.[0] || cur.lectureIds[0] || null;
  } else {
    recommended_starting_lecture = cur.lectureIds[0] || null;
  }
  const roots = missing_concepts.filter((m) => m.is_root_cause);
  if (roots.length) {
    let earliest = Infinity;
    for (const r of roots) {
      const idx = cur.firstTaughtIndex(r.concept_id);
      if (idx >= 0 && idx < earliest) earliest = idx;
      for (let i = 0; i < cur.lectureIds.length && i < earliest; i++) {
        const lec = cur.lecture(cur.lectureIds[i]);
        if ((lec?.reviews || []).includes(r.concept_id) || (lec?.teaches || []).includes(r.concept_id)) {
          earliest = i;
        }
      }
    }
    if (Number.isFinite(earliest)) recommended_starting_lecture = cur.lectureIds[earliest];
  }

  const skipped = [...(session?.skipped || [])];
  return {
    session_id: session?.session_id || null,
    phase_id: session?.phase_id || null,
    status: session?.status || 'completed',
    questions_answered: results.length,
    max_questions: session?.max_questions ?? DEFAULT_PROBE_MAX_QUESTIONS,
    correct_count: confirmed.length,
    incorrect_count: missing_concepts.length,
    skipped_count: skipped.length,
    confirmed_concepts: confirmed,
    inferred_skipped: skipped,
    missing_concepts,
    high_confidence_misconceptions,
    missing_propositions,
    recommended_starting_lecture,
    started_at: session?.started_at || null,
    completed_at: session?.completed_at || null,
  };
}
