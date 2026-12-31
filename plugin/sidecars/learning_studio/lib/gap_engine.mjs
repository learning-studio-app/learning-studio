/**
 * @fileoverview Deterministic contrast-based gap engine for Learning Studio.
 *
 * Everything here is pure: no file system, clock or randomness. Given the
 * immutable curriculum (course policy, concept DAG, lectures) and a learner
 * question pinned to a lecture segment, it derives
 *
 *   T_lec          = segment.tier ?? lecture.expected_tier
 *   T_q            = tier(primary concept)
 *   contrast_delta = T_lec − T_q                                  (signed)
 *   relation       ∈ taught|reviewed|assumed|ancestor|future|unrelated
 *   depth          = contrast_delta if ≥ 1, else same_tier_prerequisite_depth
 *   gap_score      = depth × probe_weight × (1 − mastery)
 *   severity       ∈ tangent|stretch|on_level|minor|moderate|severe
 *
 * and the op plan that severity warrants (bridge card, check questions,
 * diagnostics on unproven prerequisites, warm-up / gate in later lectures).
 *
 * It is a port of the curriculum's normative reference engine and is pinned by
 * `curriculum/examples/gap_engine_test_vectors.json`. Two deliberate, purely
 * conservative refinements apply to free text only (never to scoring):
 *   - a derivation/critique or "difference between" question is not treated as
 *     a missing definition even when it starts with "what is";
 *   - the term actually being asked about ("what is a ___") outranks a longer
 *     keyword that merely sets the scene.
 * The same scoring is reused when the tutor's proposal arrives, so
 * agent-supplied tiers or severities are never trusted.
 */

export const PROBES = Object.freeze(['definitional', 'procedural', 'conceptual', 'analytical']);
export const CONFIDENCE_LEVELS = Object.freeze(['low', 'medium', 'high']);
export const RELATIONS = Object.freeze(['taught', 'reviewed', 'assumed', 'ancestor', 'future', 'unrelated']);
export const SEVERITIES = Object.freeze(['tangent', 'stretch', 'on_level', 'minor', 'moderate', 'severe']);
export const GAP_SEVERITIES = Object.freeze(['minor', 'moderate', 'severe']);
export const OP_TYPES = Object.freeze([
  'insert_bridge_card', 'insert_pop_question', 'insert_resource', 'add_warmup_review',
  'add_prereq_gate', 'annotate_segment', 'insert_stretch_card', 'suggest_skip', 'insert_lesson',
]);
export const REMEDIAL_TYPES = Object.freeze([
  'insert_bridge_card', 'insert_pop_question', 'add_warmup_review', 'add_prereq_gate',
]);
const PREREQ_RELATIONS = Object.freeze(['reviewed', 'assumed', 'ancestor']);

export const DEFAULT_POLICY = Object.freeze({
  mastery_prior: 0.3,
  probe_weights: Object.freeze({ definitional: 1, procedural: 0.75, conceptual: 0.5, analytical: 0.25 }),
  default_probe: 'analytical',
  probe_heuristics: Object.freeze([
    Object.freeze({
      probe: 'definitional',
      patterns: Object.freeze([
        'what is ', "what's ", 'what are ', 'whats ', 'what does ', 'define ', 'definition of', 'meaning of',
        'never heard of', 'never seen ', 'remind me what', 'eli5', 'what do you mean by', "i don't know what",
        'i dont know what', 'no idea what', 'explain what ',
      ]),
    }),
    Object.freeze({
      probe: 'procedural',
      patterns: Object.freeze([
        'how do i ', 'how do you ', 'how do we ', 'how to ', 'how can i ', 'how is it computed', 'how would i ',
        'steps to ', 'how does one ',
      ]),
    }),
    Object.freeze({
      probe: 'conceptual',
      patterns: Object.freeze([
        'why ', 'how come', 'intuition', 'what happens if', 'difference between', 'how does ', 'how is ',
        'when should', 'when would',
      ]),
    }),
  ]),
  same_tier_prerequisite_depth: 0.5,
  severity_thresholds: Object.freeze({ minor: 0.25, moderate: 0.6, severe: 1.2 }),
  overlay_cap_min: 30,
  op_est_min: Object.freeze({
    insert_bridge_card: 4, insert_pop_question: 1, insert_resource: 0, add_warmup_review: 3,
    add_prereq_gate: 3, annotate_segment: 0, insert_stretch_card: 2, suggest_skip: 0, insert_lesson: 20,
  }),
  future_lectures: Object.freeze({ moderate: 1, severe: 2 }),
  frontier_walk: Object.freeze({ max_depth: 2, max_questions: 3, mastery_below: 0.6 }),
  mastery_update: Object.freeze({ alpha: 0.3 }),
  gap_resolution: Object.freeze({ consecutive_correct: 2, min_mastery: 0.6 }),
  status_thresholds: Object.freeze({ proficient: 0.6, mastered: 0.8 }),
  // A local (pre-tutor) injection needs at least this keyword-match confidence.
  local_confidence_min: 0.7,
});

const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round4 = (x) => Math.round(x * 10000) / 10000;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export class ApiError extends Error {
  /**
   * @param {number} status HTTP status (400 invalid, 404 unknown, 409 conflict, 503 unavailable).
   * @param {string} code stable machine code; safe to show.
   * @param {Object=} extra safe extra fields for the response body.
   */
  constructor(status, code, extra) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Resolves a course `gap_policy` over the defaults, ignoring malformed parts. */
export function resolvePolicy(raw) {
  const p = isObj(raw) ? raw : {};
  const D = DEFAULT_POLICY;
  const sub = (key) => (isObj(p[key]) ? p[key] : {});
  const weights = {};
  for (const probe of PROBES) weights[probe] = num(sub('probe_weights')[probe], D.probe_weights[probe]);
  const est = {};
  for (const t of OP_TYPES) est[t] = Math.max(0, Math.round(num(sub('op_est_min')[t], D.op_est_min[t])));
  let heuristics = D.probe_heuristics;
  if (Array.isArray(p.probe_heuristics)) {
    const rules = p.probe_heuristics
      .filter((r) => isObj(r) && PROBES.includes(r.probe) && Array.isArray(r.patterns))
      .map((r) => Object.freeze({
        probe: r.probe,
        patterns: Object.freeze(r.patterns.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.toLowerCase())),
      }));
    if (rules.length) heuristics = Object.freeze(rules);
  }
  const th = sub('severity_thresholds');
  const fw = sub('frontier_walk');
  return Object.freeze({
    mastery_prior: Math.min(1, Math.max(0, num(p.mastery_prior, D.mastery_prior))),
    probe_weights: Object.freeze(weights),
    default_probe: PROBES.includes(p.default_probe) ? p.default_probe : D.default_probe,
    probe_heuristics: heuristics,
    same_tier_prerequisite_depth: Math.max(0, num(p.same_tier_prerequisite_depth, D.same_tier_prerequisite_depth)),
    severity_thresholds: Object.freeze({
      minor: num(th.minor, D.severity_thresholds.minor),
      moderate: num(th.moderate, D.severity_thresholds.moderate),
      severe: num(th.severe, D.severity_thresholds.severe),
    }),
    overlay_cap_min: Math.max(0, num(p.overlay_cap_min, D.overlay_cap_min)),
    op_est_min: Object.freeze(est),
    future_lectures: Object.freeze({
      moderate: Math.max(0, Math.round(num(sub('future_lectures').moderate, D.future_lectures.moderate))),
      severe: Math.max(0, Math.round(num(sub('future_lectures').severe, D.future_lectures.severe))),
    }),
    frontier_walk: Object.freeze({
      max_depth: clamp(Math.round(num(fw.max_depth, D.frontier_walk.max_depth)), 0, 12),
      max_questions: clamp(Math.round(num(fw.max_questions, D.frontier_walk.max_questions)), 0, 20),
      mastery_below: clamp(num(fw.mastery_below, D.frontier_walk.mastery_below), 0, 1),
    }),
    mastery_update: Object.freeze({ alpha: Math.min(1, Math.max(0, num(sub('mastery_update').alpha, D.mastery_update.alpha))) }),
    gap_resolution: Object.freeze({
      consecutive_correct: Math.max(1, Math.round(num(sub('gap_resolution').consecutive_correct, D.gap_resolution.consecutive_correct))),
      min_mastery: num(sub('gap_resolution').min_mastery, D.gap_resolution.min_mastery),
    }),
    status_thresholds: Object.freeze({
      proficient: num(sub('status_thresholds').proficient, D.status_thresholds.proficient),
      mastered: num(sub('status_thresholds').mastered, D.status_thresholds.mastered),
    }),
    local_confidence_min: num(p.local_confidence_min, D.local_confidence_min),
  });
}

// ---------------------------------------------------------------------------
// Free-text detection (probe + concepts)
// ---------------------------------------------------------------------------

function lower(text) {
  return String(text ?? '').toLowerCase().replace(/[\u2018\u2019\u02bc]/g, "'");
}

const RE_ANALYTICAL = /(?<![a-z0-9_])(?:prove|proof|derive|derivation|deriving|asymptotic\w*|big-?o|trade-?offs?|critique|lower bound|upper bound|formally|rigorous\w*)(?![a-z0-9_])/;
const RE_COMPARATIVE = /(?<![a-z0-9_])(?:what(?:'s| is| are)? the (?:difference|intuition|reason|point|relationship|connection|purpose|advantage|benefit|motivation)|difference between)(?![a-z0-9_])/;

/**
 * Infers how the learner is probing a concept, from explicit wording only.
 * Definitional asks carry the most evidence of a missing foundation;
 * analytical asks (derive, prove, compare) carry the least.
 */
export function detectProbe(policy, questionText) {
  const q = ` ${lower(questionText).trim()} `;
  if (RE_ANALYTICAL.test(q)) return 'analytical';
  if (RE_COMPARATIVE.test(q)) return 'conceptual';
  for (const rule of policy.probe_heuristics) {
    if (rule.patterns.some((p) => q.includes(p))) return rule.probe;
  }
  return policy.default_probe;
}

const RE_FOCUS_LEAD = /(?<![a-z0-9_])(?:what(?:'s| exactly is| is| are| was| were| does| do)|whats|define|definition of|meaning of|explain what|explain|remind me what|never heard of|never seen|i don'?t know what|no idea what|what do you mean by|eli5)\s+(?:(?:is|are)\s+)?(?:(?:a|an|the|this|that|these|those|some)\s+)?/g;
const isWordChar = (ch) => ch !== undefined && /[a-z0-9_]/.test(ch);

function keywordSpans(graph, q, { plurals }) {
  const spans = [];
  for (const entry of graph.keywordIndex) {
    const kw = entry.keyword;
    let from = 0;
    for (;;) {
      const start = q.indexOf(kw, from);
      if (start < 0) break;
      from = start + 1;
      let end = start + kw.length;
      if (isWordChar(q[start - 1])) continue;
      if (isWordChar(q[end])) {
        // Optional simple plural ("jacobians"), only on the fallback pass.
        if (!plurals) continue;
        if (q[end] === 's' && !isWordChar(q[end + 1])) end += 1;
        else if (q[end] === 'e' && q[end + 1] === 's' && !isWordChar(q[end + 2])) end += 2;
        else continue;
      }
      spans.push({ start, end, concept_id: entry.concept_id, keyword: kw });
    }
  }
  return spans;
}

/**
 * Keyword detection over the concept graph, on non-alphanumeric boundaries.
 * A hit whose span lies inside a longer hit of another concept is dropped
 * ("policy gradient" suppresses "gradient"). Ordered by: the queried term
 * first, then the longest surviving keyword, the lower tier, the id.
 *
 * @return {Array<{concept_id, matched, length, confidence, focus, position}>}
 */
export function detectConcepts(graph, questionText, { limit = 6 } = {}) {
  const q = lower(questionText);
  if (!q.trim()) return [];
  let spans = keywordSpans(graph, q, { plurals: false });
  if (!spans.length) spans = keywordSpans(graph, q, { plurals: true });
  const leads = [];
  RE_FOCUS_LEAD.lastIndex = 0;
  for (let m = RE_FOCUS_LEAD.exec(q); m !== null; m = RE_FOCUS_LEAD.exec(q)) leads.push(m.index + m[0].length);
  const words = q.trim().split(/\s+/).length;
  const best = new Map();
  for (const s of spans) {
    const len = s.end - s.start;
    const inside = spans.some((o) => o.concept_id !== s.concept_id && o.start <= s.start && s.end <= o.end && (o.end - o.start) > len);
    if (inside) continue;
    let focus = words <= 3;
    for (const lead of leads) {
      if (s.start < lead) continue;
      const between = q.slice(lead, s.start).trim();
      if (between === '' || between.split(/\s+/).length <= 2) { focus = true; break; }
    }
    const prev = best.get(s.concept_id);
    if (!prev || len > prev.length || (len === prev.length && focus && !prev.focus)) {
      best.set(s.concept_id, { concept_id: s.concept_id, matched: s.keyword, length: len, focus: focus || Boolean(prev && prev.focus), position: s.start });
    } else if (focus) {
      prev.focus = true;
    }
  }
  const out = [...best.values()].map((h) => {
    const multi = h.matched.includes(' ') || h.matched.includes('-') || h.matched.includes('.') || h.matched.includes('_');
    const base = h.length >= 6 || multi ? 1 : h.length >= 3 ? 0.8 : 0.5;
    return { ...h, tier: graph.get(h.concept_id).tier, confidence: h.focus ? Math.max(base, 0.9) : base };
  });
  out.sort((a, b) => (b.focus - a.focus) || (b.length - a.length) || (a.tier - b.tier) || a.concept_id.localeCompare(b.concept_id));
  return out.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export function lectureTier(lecture, segment) {
  if (segment && Number.isFinite(segment.tier)) return segment.tier;
  return Number.isFinite(lecture?.expected_tier) ? lecture.expected_tier : 1;
}

/** How `conceptId` relates to a lecture: explicit lists first, then the DAG. */
export function relationOf(cur, lecture, conceptId) {
  if (!lecture) return 'unrelated';
  const has = (list) => Array.isArray(list) && list.includes(conceptId);
  // A previewed concept is introduced here, so asking about it is on level.
  if (has(lecture.teaches) || has(lecture.previews)) return 'taught';
  if (has(lecture.reviews)) return 'reviewed';
  if (has(lecture.assumes)) return 'assumed';
  if (cur.lectureClosure(lecture.lecture_id).has(conceptId)) return 'ancestor';
  const home = cur.firstTaughtIndex(conceptId);
  if (home > cur.indexOf(lecture.lecture_id)) return 'future';
  // A known concept this lecture does not depend on.
  return 'unrelated';
}

/**
 * The deterministic contrast record for one (lecture segment, concept, probe).
 * `mastery` null/undefined means "no evidence": the course prior is used.
 */
export function classify(cur, { lecture_id, segment_id = null, concept_id, probe, mastery = null, supplemental = null }) {
  const pol = cur.policy;
  const lecture = cur.lecture(lecture_id);
  const segment = segment_id ? cur.segment(lecture_id, segment_id) : null;
  const t_lec = supplemental?.expected_tier ?? lectureTier(lecture, segment);
  const probe_weight = pol.probe_weights[probe] ?? pol.probe_weights[pol.default_probe];
  const concept = concept_id ? cur.graph.get(concept_id) : null;
  if (!concept) {
    return {
      concept_id: null, t_lec, t_q: null, contrast_delta: null, relation: 'unrelated', depth: 0, probe,
      probe_weight, mastery_before: null, gap_score: 0, severity: 'tangent',
    };
  }
  const m = mastery === null || mastery === undefined ? pol.mastery_prior : Math.min(1, Math.max(0, mastery));
  const t_q = concept.tier;
  const contrast_delta = t_lec - t_q;
  const relation = supplemental?.reviews.includes(concept_id) ? 'taught' : relationOf(cur, lecture, concept_id);
  let depth = 0;
  let gap_score = 0;
  let severity;
  if (relation === 'taught') severity = 'on_level';
  else if (relation === 'future') severity = 'stretch';
  else if (relation === 'unrelated') severity = 'tangent';
  else {
    depth = contrast_delta >= 1 ? contrast_delta : pol.same_tier_prerequisite_depth;
    gap_score = round4(depth * probe_weight * (1 - m));
    const th = pol.severity_thresholds;
    severity = gap_score < th.minor ? 'on_level' : gap_score < th.moderate ? 'minor' : gap_score < th.severe ? 'moderate' : 'severe';
  }
  return {
    concept_id, t_lec, t_q, contrast_delta, relation, depth, probe, probe_weight,
    mastery_before: round4(m), gap_score, severity,
  };
}

export const isGapSeverity = (sev) => GAP_SEVERITIES.includes(sev);

export function severityRank(sev) {
  return Math.max(0, SEVERITIES.indexOf(sev));
}

/** Whether an outcome represents a high-confidence misconception. */
export function isHighConfidenceMisconception(correct, confidence) {
  return Boolean(!correct && confidence === 'high');
}

/**
 * Adjusts the EMA learning rate by the learner's stated confidence.
 * Returns `baseAlpha` unchanged when `confidence` is omitted/null or `'medium'`.
 */
export function confidenceAdjustedAlpha(baseAlpha, correct, confidence) {
  const base = clamp(num(baseAlpha, DEFAULT_POLICY.mastery_update.alpha), 0, 1);
  if (confidence === undefined || confidence === null || confidence === '' || confidence === 'medium') {
    return base;
  }
  if (!correct && confidence === 'high') return round4(Math.min(Math.max(base, 0.6), base * 1.6));
  if (!correct && confidence === 'low') return round4(base * 0.85);
  if (correct && confidence === 'high') return round4(Math.min(Math.max(base, 0.55), base * 1.35));
  if (correct && confidence === 'low') return round4(base * 0.55);
  return base;
}

/** m ← m + α · weight · (target − m), starting from the course prior. */
export function updateMastery(policy, before, target, weight = 1, alphaOverride = null) {
  const m0 = before === null || before === undefined ? policy.mastery_prior : before;
  const alpha = alphaOverride === null || alphaOverride === undefined
    ? policy.mastery_update.alpha
    : clamp(num(alphaOverride, policy.mastery_update.alpha), 0, 1);
  return round4(clamp(m0 + alpha * weight * (target - m0), 0, 1));
}

function propositionLookup(propositions) {
  if (!propositions) return () => null;
  if (typeof propositions.get === 'function') return (id) => propositions.get(id) || null;
  if (Array.isArray(propositions)) {
    const map = new Map();
    for (const p of propositions) {
      if (isObj(p) && typeof p.proposition_id === 'string') map.set(p.proposition_id, p);
    }
    return (id) => map.get(id) || null;
  }
  if (isObj(propositions)) {
    return (id) => (Object.prototype.hasOwnProperty.call(propositions, id) ? propositions[id] : null);
  }
  return () => null;
}

const MAX_BROKEN_PREMISE_DEPTH = 12;
const MAX_BROKEN_PREMISE_COUNT = 64;
const DEFAULT_BROKEN_PREMISE_DEPTH = 6;
const DEFAULT_BROKEN_PREMISE_COUNT = 24;
const DEFAULT_BROKEN_CLAIM_CHARS = 400;

function clipClaim(s, maxChars) {
  if (typeof s !== 'string') return '';
  if (!Number.isFinite(maxChars) || maxChars <= 0 || s.length <= maxChars) return s;
  return `${s.slice(0, maxChars - 1)}…`;
}

/**
 * Breadth-first walk over `premises[]` returning unmastered or misconception
 * prerequisite propositions (cycle-safe, depth/count bounded). Stops expanding mastered nodes.
 */
export function findBrokenPremises(propositions, propositionId, {
  masteryThreshold = DEFAULT_POLICY.status_thresholds.proficient,
  maxDepth = DEFAULT_BROKEN_PREMISE_DEPTH,
  maxCount = DEFAULT_BROKEN_PREMISE_COUNT,
  maxClaimChars = DEFAULT_BROKEN_CLAIM_CHARS,
} = {}) {
  const get = propositionLookup(propositions);
  const root = typeof propositionId === 'string' ? get(propositionId) : null;
  if (!root || !Array.isArray(root.premises) || !root.premises.length) return [];
  const threshold = clamp(num(masteryThreshold, DEFAULT_POLICY.status_thresholds.proficient), 0, 1);
  const depthCap = clamp(Math.round(num(maxDepth, DEFAULT_BROKEN_PREMISE_DEPTH)), 1, MAX_BROKEN_PREMISE_DEPTH);
  const countCap = clamp(Math.round(num(maxCount, DEFAULT_BROKEN_PREMISE_COUNT)), 1, MAX_BROKEN_PREMISE_COUNT);
  const claimCap = clamp(Math.round(num(maxClaimChars, DEFAULT_BROKEN_CLAIM_CHARS)), 32, 2000);
  const visited = new Set([propositionId]);
  const queue = root.premises
    .filter((id) => typeof id === 'string' && !visited.has(id))
    .map((id) => ({ id, depth: 1 }));
  for (const item of queue) visited.add(item.id);
  const broken = [];
  for (let i = 0; i < queue.length && broken.length < countCap; i++) {
    const { id, depth } = queue[i];
    if (depth > depthCap) continue;
    const prop = get(id);
    if (!prop) {
      broken.push({
        proposition_id: id,
        concept_id: null,
        claim_md: '',
        kind: null,
        status: 'missing',
        mastery: 0,
        depth,
        reason: 'missing_premise',
        citations: [],
      });
      continue;
    }
    const mastery = clamp(num(prop.mastery, DEFAULT_POLICY.mastery_prior), 0, 1);
    const isMisconception = prop.status === 'misconception';
    const isMastered = prop.status === 'mastered' || (!isMisconception && mastery >= threshold);
    if (isMastered) continue;
    broken.push({
      proposition_id: prop.proposition_id,
      concept_id: prop.concept_id ?? null,
      claim_md: clipClaim(typeof prop.claim_md === 'string' ? prop.claim_md : '', claimCap),
      kind: prop.kind ?? null,
      status: prop.status ?? 'tentative',
      mastery: round4(mastery),
      depth,
      reason: isMisconception ? 'misconception' : 'unmastered',
      citations: Array.isArray(prop.citations) ? prop.citations.map((c) => ({ ...c })) : [],
    });
    if (depth < depthCap && broken.length < countCap && Array.isArray(prop.premises)) {
      for (const nextId of prop.premises) {
        if (typeof nextId === 'string' && !visited.has(nextId)) {
          visited.add(nextId);
          queue.push({ id: nextId, depth: depth + 1 });
        }
      }
    }
  }
  return broken;
}

/**
 * Scores a proposition-level gap using proposition mastery and broken
 * prerequisite premises, surfacing deduplicated citations (with paper section)
 * ordered deepest-premise first for targeted study.
 */
export function analyzePropositionGap({
  propositions, propositionId, probe = 'conceptual', lectureTier: tLec = null, conceptTier = null, policy = null,
  maxPremiseDepth = DEFAULT_BROKEN_PREMISE_DEPTH,
  maxPremiseCount = DEFAULT_BROKEN_PREMISE_COUNT,
  maxClaimChars = DEFAULT_BROKEN_CLAIM_CHARS,
  maxCitations = 24,
}) {
  const pol = policy ? resolvePolicy(policy) : DEFAULT_POLICY;
  const get = propositionLookup(propositions);
  const prop = typeof propositionId === 'string' ? get(propositionId) : null;
  if (!prop) {
    return {
      proposition_id: propositionId ?? null,
      concept_id: null,
      severity: 'tangent',
      gap_score: 0,
      mastery: null,
      broken_premises: [],
      recommended_citations: [],
    };
  }
  const mastery = clamp(num(prop.mastery, pol.mastery_prior), 0, 1);
  const broken_premises = findBrokenPremises(propositions, propositionId, {
    masteryThreshold: pol.status_thresholds.proficient,
    maxDepth: maxPremiseDepth,
    maxCount: maxPremiseCount,
    maxClaimChars,
  });
  const probeWeight = pol.probe_weights[probe] ?? pol.probe_weights[pol.default_probe];
  const tQ = Number.isFinite(conceptTier) ? conceptTier : (Number.isFinite(prop.tier) ? prop.tier : null);
  const baseDepth = Number.isFinite(tLec) && tQ !== null
    ? Math.max(pol.same_tier_prerequisite_depth, tLec - tQ)
    : 1;
  const premiseBoost = Math.min(2, broken_premises.length * 0.5);
  const hasMisconception = prop.status === 'misconception' || broken_premises.some((b) => b.status === 'misconception');
  const misconceptionBoost = hasMisconception ? 0.5 : 0;
  const depth = round4(baseDepth + premiseBoost + misconceptionBoost);
  const effectiveMastery = prop.status === 'misconception' ? Math.min(mastery, 0.2) : mastery;
  const gap_score = prop.status === 'mastered' && broken_premises.length === 0
    ? 0
    : round4(depth * probeWeight * (1 - effectiveMastery));
  const th = pol.severity_thresholds;
  const severity = gap_score < th.minor ? 'on_level'
    : gap_score < th.moderate ? 'minor'
    : gap_score < th.severe ? 'moderate'
    : 'severe';

  // Deepest broken premises first (foundations), then the target proposition.
  const ordered = [
    ...[...broken_premises].sort((a, b) => (b.depth - a.depth) || a.proposition_id.localeCompare(b.proposition_id))
      .map((b) => ({ prop: b, isPremise: true })),
    { prop, isPremise: false },
  ];
  const seen = new Set();
  const citationCap = clamp(Math.round(num(maxCitations, 24)), 1, 64);
  const recommended_citations = [];
  for (const { prop: item, isPremise } of ordered) {
    if (recommended_citations.length >= citationCap) break;
    for (const cit of Array.isArray(item.citations) ? item.citations : []) {
      if (recommended_citations.length >= citationCap) break;
      if (!isObj(cit) || typeof cit.title !== 'string') continue;
      const key = `${cit.source_id || cit.url || cit.arxiv_id || cit.title.toLowerCase()}|${cit.section || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      recommended_citations.push({
        ...(cit.source_id ? { source_id: cit.source_id } : {}),
        title: cit.title,
        ...(cit.url ? { url: cit.url } : {}),
        ...(cit.arxiv_id ? { arxiv_id: cit.arxiv_id } : {}),
        ...(cit.authors ? { authors: cit.authors } : {}),
        ...(cit.year ? { year: cit.year } : {}),
        ...(cit.section ? { section: cit.section } : {}),
        ...(cit.pages ? { pages: cit.pages } : {}),
        ...(cit.note ? { note: cit.note } : {}),
        for_proposition_id: item.proposition_id,
        is_premise: isPremise,
      });
    }
  }
  return {
    proposition_id: prop.proposition_id,
    concept_id: prop.concept_id ?? null,
    severity,
    gap_score,
    mastery: round4(mastery),
    broken_premises,
    recommended_citations,
  };
}

// ---------------------------------------------------------------------------
// Op planning
// ---------------------------------------------------------------------------

/** The next `k` lectures after `lectureId` that directly assume or review the concept. */
export function nextDependentLectures(cur, lectureId, conceptId, k) {
  const out = [];
  const ids = cur.lectureIds;
  const start = cur.indexOf(lectureId);
  if (start < 0) return out;
  for (let i = start + 1; i < ids.length && out.length < k; i++) {
    const l = cur.lecture(ids[i]);
    if ((l.assumes || []).includes(conceptId) || (l.reviews || []).includes(conceptId)) out.push(ids[i]);
  }
  return out;
}

/**
 * Prerequisites of a concept (breadth-first, bounded depth) whose mastery is
 * unknown or low: probe them before presuming they are missing.
 * @param {function(string): ?number} masteryOf null when there is no evidence.
 */
export function frontier(cur, conceptId, masteryOf) {
  const fw = cur.policy.frontier_walk;
  const maxDepth = clamp(Math.round(num(fw.max_depth, DEFAULT_POLICY.frontier_walk.max_depth)), 0, 12);
  const maxQuestions = clamp(Math.round(num(fw.max_questions, DEFAULT_POLICY.frontier_walk.max_questions)), 0, 20);
  const out = [];
  let level = [conceptId];
  for (let d = 0; d < maxDepth && level.length > 0 && out.length < maxQuestions; d++) {
    const next = [];
    for (const c of level) {
      for (const p of cur.graph.get(c)?.prerequisites || []) {
        const m = masteryOf ? masteryOf(p) : null;
        if ((m === null || m === undefined || m < fw.mastery_below) && !out.includes(p)) {
          out.push(p);
          next.push(p);
        }
      }
    }
    level = next;
  }
  return out.slice(0, maxQuestions);
}

/**
 * Maps a classification to overlay ops (without ids), in a fixed order:
 *   minor    → RQ1 here
 *   moderate → bridge + RQ1 + RQ2 here, warm-up in the next dependent lecture
 *   severe   → one diagnostic RQ1 per frontier concept (deepest first), bridge
 *              + RQ1 + RQ2 here, a prerequisite gate in the next dependent
 *              lecture and a warm-up in the one after
 *   stretch  → a stretch card here
 *   tangent  → a warm-up in the next dependent lecture only
 * @return {{ops: Array<Object>, frontier: Array<string>}}
 */
export function planOps(cur, { lecture_id, segment_id = null, concept_id, record, masteryOf = null }) {
  const pol = cur.policy;
  const concept = concept_id ? cur.graph.get(concept_id) : null;
  const ops = [];
  let front = [];
  if (!concept || !lecture_id || !cur.hasLecture(lecture_id)) return { ops, frontier: front };
  const sev = record.severity;
  const hasSeg = Boolean(segment_id && cur.segment(lecture_id, segment_id));
  const here = hasSeg ? { segment_id, position: 'after' } : { segment_id: null, position: 'end' };
  const start = { segment_id: null, position: 'start' };
  const est = (type) => pol.op_est_min[type];

  const pop = (cid, i, diagnostic = false) => {
    const rq = cur.graph.get(cid).remedial_pop_questions[i];
    if (!rq) return null;
    const payload = {
      concept_id: cid, quiz_id: rq.quiz_id, type: rq.type || 'mcq', prompt: rq.prompt,
      explanation: rq.explanation,
    };
    if (rq.type === 'numeric') {
      payload.answer = rq.answer;
      payload.tolerance = rq.tolerance;
    } else {
      payload.choices = [...rq.choices];
      payload.answer_index = rq.answer_index;
    }
    if (diagnostic) {
      // A miss opens a gap on this deeper concept.
      payload.diagnostic = true;
      payload.on_incorrect = 'open_gap';
    }
    return { lecture_id, type: 'insert_pop_question', anchor: here, est_min: est('insert_pop_question'), payload };
  };
  const quizIds = concept.remedial_pop_questions.map((q) => q.quiz_id);
  const warmup = (lid) => ({
    lecture_id: lid, type: 'add_warmup_review', anchor: start, est_min: est('add_warmup_review'),
    payload: {
      concept_id, title: `Warm-up: ${concept.title}`,
      body_md: `You asked about this in ${lecture_id}. Two-minute refresher before it is used here:\n\n${concept.remedial_bridge_summary}`,
      quiz_ids: quizIds, resources: concept.remedial_resources,
    },
  });
  const gate = (lid) => ({
    lecture_id: lid, type: 'add_prereq_gate', anchor: start, est_min: est('add_prereq_gate'),
    payload: {
      concept_id, title: `Check before you start: ${concept.title}`,
      body_md: `This lecture leans on ${concept.title}. Answer both questions; if either is missed, open the bridge first.`,
      quiz_ids: quizIds, pass_rule: { min_correct: Math.min(2, quizIds.length), of: quizIds.length }, on_fail: 'open_bridge',
    },
  });

  if (sev === 'minor') {
    ops.push(pop(concept_id, 0));
  } else if (sev === 'moderate' || sev === 'severe') {
    if (sev === 'severe') {
      front = frontier(cur, concept_id, masteryOf);
      for (const p of [...front].reverse()) ops.push(pop(p, 0, true));
    }
    ops.push({
      lecture_id, type: 'insert_bridge_card', anchor: here, est_min: est('insert_bridge_card'),
      payload: {
        concept_id, title: `Bridge: ${concept.title}`, body_md: concept.remedial_bridge_summary,
        resources: concept.remedial_resources,
      },
    });
    ops.push(pop(concept_id, 0));
    ops.push(pop(concept_id, 1));
    nextDependentLectures(cur, lecture_id, concept_id, pol.future_lectures[sev]).forEach((lid, i) => {
      ops.push(sev === 'severe' && i === 0 ? gate(lid) : warmup(lid));
    });
  } else if (sev === 'stretch') {
    const homeIdx = cur.firstTaughtIndex(concept_id);
    const home = homeIdx >= 0 ? cur.lectureIds[homeIdx] : null;
    ops.push({
      lecture_id, type: 'insert_stretch_card', anchor: here, est_min: est('insert_stretch_card'),
      payload: {
        concept_id, title: `Ahead of the curve: ${concept.title}`,
        body_md: concept.remedial_bridge_summary + (home ? `\n\nCovered in full in ${home}.` : ''),
        resources: concept.remedial_resources,
      },
    });
  } else if (sev === 'tangent') {
    for (const lid of nextDependentLectures(cur, lecture_id, concept_id, 1)) ops.push(warmup(lid));
  }
  return { ops: ops.filter(Boolean), frontier: front };
}

/**
 * Immediate local analysis of a pinned question: probe, concepts, the contrast
 * record of the primary concept and the op plan it warrants.
 *
 * @param {Object} cur curriculum (see curriculum_loader.mjs)
 * @param {{lecture_id: string, segment_id: ?string, question_text: string,
 *          masteryOf: function(string): ?number}} input `masteryOf` returns
 *     null for a concept with no evidence yet.
 */
export function analyzeQuestion(cur, { lecture_id, segment_id = null, question_text, masteryOf = null, supplemental = null }) {
  const probe = detectProbe(cur.policy, question_text);
  const hits = detectConcepts(cur.graph, question_text);
  const score = (cid) => classify(cur, { lecture_id, segment_id, supplemental, concept_id: cid, probe, mastery: masteryOf ? masteryOf(cid) : null });
  const candidates = hits.map((h) => ({ ...h, ...score(h.concept_id), title: cur.graph.get(h.concept_id).title }));
  const primary = candidates[0] || null;
  const record = primary ? score(primary.concept_id) : classify(cur, { lecture_id, segment_id, supplemental, concept_id: null, probe });
  const plan = primary
    ? planOps(cur, { lecture_id, segment_id, concept_id: primary.concept_id, record, masteryOf })
    : { ops: [], frontier: [] };
  const clear = Boolean(primary) && primary.confidence >= cur.policy.local_confidence_min;
  return {
    probe, t_lec: record.t_lec, candidates, primary, record, plan, clear,
    // Only a clear match with something to do is acted on before the tutor replies.
    actionable: clear && plan.ops.length > 0,
  };
}

// ---------------------------------------------------------------------------
// Overlay arithmetic and composition
// ---------------------------------------------------------------------------

/** Minutes an overlay currently adds to its lecture (active + completed ops). */
export function overlayMinutes(overlay) {
  let total = 0;
  for (const op of (overlay && overlay.ops) || []) {
    if (op.status === 'active' || op.status === 'completed') total += num(op.est_min, 0);
  }
  return total;
}

/**
 * Composes base ⊕ overlay for display. Only `active` and `completed` ops are
 * placed, in `seq` order, at base anchors (`before|after` a base segment, or
 * the lecture `start|end`). Injections never anchor to other injections.
 */
export function composeTimeline(base, overlay) {
  const segIds = new Set((base.segments || []).map((s) => s.segment_id));
  const ops = [...((overlay && overlay.ops) || [])]
    .filter((op) => op.status === 'active' || op.status === 'completed')
    .sort((a, b) => a.seq - b.seq);
  const start = [];
  const end = [];
  const before = new Map();
  const after = new Map();
  for (const op of ops) {
    const pos = op.anchor && op.anchor.position;
    const seg = op.anchor && op.anchor.segment_id;
    if (pos === 'start') start.push(op.op_id);
    else if (pos === 'end' || !seg || !segIds.has(seg)) end.push(op.op_id);
    else {
      const bucket = pos === 'before' ? before : after;
      if (!bucket.has(seg)) bucket.set(seg, []);
      bucket.get(seg).push(op.op_id);
    }
  }
  return {
    start,
    segments: (base.segments || []).map((s) => ({
      segment_id: s.segment_id,
      before: before.get(s.segment_id) || [],
      after: after.get(s.segment_id) || [],
    })),
    end,
    added_min: overlayMinutes(overlay),
  };
}

export { PREREQ_RELATIONS };
