/**
 * @fileoverview Pure, zero-dependency FSRS v4.5/v5 spaced-repetition scheduler.
 *
 * Deterministic math with finite-number guards and no I/O. Card timestamps are
 * stored as ISO-8601 UTC strings (`due_at`, `last_reviewed_at`); callers may
 * pass epoch milliseconds or ISO timestamps for `nowMs`.
 */

export const FSRS_RATINGS = Object.freeze({ AGAIN: 1, HARD: 2, GOOD: 3, EASY: 4 });
export const FSRS_STATES = Object.freeze(['new', 'learning', 'review', 'relearning']);

const MS_PER_MIN = 60_000;
const MS_PER_DAY = 86_400_000;
const MIN_STABILITY = 0.1;
const DECAY = -0.5;
// 0.9^(1 / -0.5) - 1 = 100/81 - 1 = 19/81, so R(S, S) === 0.9.
const FACTOR = 19 / 81;

/** Standard FSRS v5 default 19-parameter weights. */
export const DEFAULT_FSRS_PARAMS = Object.freeze({
  request_retention: 0.9,
  maximum_interval: 36500,
  w: Object.freeze([
    0.40255, 1.18385, 3.173, 15.69105,
    7.1949, 0.5345, 1.4604, 0.0046,
    1.54575, 0.1192, 1.01925,
    1.9395, 0.11, 0.29605, 2.2698,
    0.2315, 2.9898,
    0.51655, 0.6621,
  ]),
});

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const clamp = (x, lo, hi) => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : lo);
const round4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : 0);

function toMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.length) return Date.parse(value);
  if (value instanceof Date) return value.getTime();
  return NaN;
}

function iso(ms) {
  return new Date(Math.trunc(ms)).toISOString();
}

function resolveParams(raw) {
  const D = DEFAULT_FSRS_PARAMS;
  if (!raw || typeof raw !== 'object') return D;
  const w = Array.isArray(raw.w) && raw.w.length >= 19 && raw.w.slice(0, 19).every((x) => typeof x === 'number' && Number.isFinite(x))
    ? raw.w.slice(0, 19)
    : D.w;
  const retention = typeof raw.request_retention === 'number' && Number.isFinite(raw.request_retention)
    ? clamp(raw.request_retention, 0.5, 0.99)
    : D.request_retention;
  const maxInterval = typeof raw.maximum_interval === 'number' && Number.isFinite(raw.maximum_interval)
    ? Math.max(1, Math.round(raw.maximum_interval))
    : D.maximum_interval;
  return { w, request_retention: retention, maximum_interval: maxInterval };
}

function initStability(w, rating) {
  return Math.max(MIN_STABILITY, w[rating - 1]);
}

function initDifficulty(w, rating) {
  return clamp(w[4] - Math.exp(w[5] * (rating - 1)) + 1, 1, 10);
}

function linearDamping(deltaD, oldD) {
  return ((10 - oldD) * deltaD) / 9;
}

function meanReversion(w, init, current) {
  return w[7] * init + (1 - w[7]) * current;
}

function nextDifficulty(w, d, rating) {
  const deltaD = -w[6] * (rating - 3);
  const nextD = d + linearDamping(deltaD, d);
  return clamp(meanReversion(w, initDifficulty(w, FSRS_RATINGS.EASY), nextD), 1, 10);
}

function shortTermStability(w, s, rating) {
  let inc = Math.exp(w[17] * (rating - 3 + w[18]));
  if (rating >= FSRS_RATINGS.GOOD) inc = Math.max(1, inc);
  return Math.max(MIN_STABILITY, s * inc);
}

function nextRecallStability(w, d, s, r, rating) {
  const hardPenalty = rating === FSRS_RATINGS.HARD ? w[15] : 1;
  const easyBonus = rating === FSRS_RATINGS.EASY ? w[16] : 1;
  const inc = Math.exp(w[8]) * (11 - d) * Math.pow(s, -w[9]) * (Math.exp((1 - r) * w[10]) - 1) * hardPenalty * easyBonus;
  const next = s * (inc + 1);
  return Number.isFinite(next) ? Math.max(MIN_STABILITY, next) : s;
}

function nextForgetStability(w, d, s, r) {
  const sMin = s / Math.exp(w[17] * w[18]);
  const next = w[11] * Math.pow(d, -w[12]) * (Math.pow(s + 1, w[13]) - 1) * Math.exp((1 - r) * w[14]);
  const bounded = Number.isFinite(next) ? Math.min(next, s, sMin) : MIN_STABILITY;
  return Math.max(MIN_STABILITY, bounded);
}

/** Retrievability R(t, S) in [0, 1] using the FSRS-4.5/5 power-law curve. */
export function retrievability(elapsedDays, stability) {
  if (!Number.isFinite(stability) || stability <= 0) return 0;
  if (!Number.isFinite(elapsedDays) || elapsedDays <= 0) return 1;
  return clamp(Math.pow(1 + (FACTOR * elapsedDays) / stability, DECAY), 0, 1);
}

function intervalDays(stability, retention, maxInterval) {
  const s = Math.max(MIN_STABILITY, Number.isFinite(stability) ? stability : MIN_STABILITY);
  const raw = (s / FACTOR) * (Math.pow(retention, 1 / DECAY) - 1);
  if (!Number.isFinite(raw)) return raw > 0 ? maxInterval : 1;
  return clamp(Math.round(raw), 1, maxInterval);
}

/**
 * Maps a binary correctness outcome and optional confidence level to an FSRS
 * rating:
 *   !correct                      -> AGAIN (1)
 *   correct && confidence==='low' -> HARD  (2)
 *   correct && confidence==='high'-> EASY  (4)
 *   otherwise                     -> GOOD  (3)
 */
export function ratingFromOutcome(correct, confidence = null) {
  if (!correct) return FSRS_RATINGS.AGAIN;
  const c = typeof confidence === 'string' ? confidence.trim().toLowerCase() : null;
  if (c === 'low') return FSRS_RATINGS.HARD;
  if (c === 'high') return FSRS_RATINGS.EASY;
  return FSRS_RATINGS.GOOD;
}

/** Deterministic, shared card identifier used by reducers and event replay. */
export function fsrsCardId({ concept_id = null, quiz_id = null, lecture_id = null, proposition_id = null } = {}) {
  const q = typeof quiz_id === 'string' && quiz_id ? quiz_id : 'item';
  const isBaseLecture = typeof lecture_id === 'string' && /^L[0-9]{2}$/.test(lecture_id);
  const isSupLecture = typeof lecture_id === 'string' && lecture_id.startsWith('SUP-');
  if (typeof proposition_id === 'string' && proposition_id) {
    return (isBaseLecture || isSupLecture) ? `prop:${lecture_id}:${proposition_id}:${q}` : `prop:${proposition_id}:${q}`;
  }
  if (isSupLecture) return `${lecture_id}:${q}`;
  if (typeof concept_id === 'string' && concept_id) {
    return isBaseLecture ? `${lecture_id}:${concept_id}:${q}` : `${concept_id}:${q}`;
  }
  return isBaseLecture ? `${lecture_id}:quiz:${q}` : `quiz:${q}`;
}

/** Creates a fresh, unscheduled card in state `'new'`. */
export function newCard(cardId, meta = {}) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const card = {
    card_id: String(cardId),
    concept_id: typeof m.concept_id === 'string' && m.concept_id ? m.concept_id : null,
    quiz_id: typeof m.quiz_id === 'string' && m.quiz_id ? m.quiz_id : null,
    stability: 0,
    difficulty: 0,
    due_at: null,
    last_reviewed_at: null,
    reps: 0,
    lapses: 0,
    state: 'new',
  };
  if (typeof m.proposition_id === 'string' && m.proposition_id) card.proposition_id = m.proposition_id;
  if (typeof m.lecture_id === 'string' && m.lecture_id) card.lecture_id = m.lecture_id;
  return card;
}

/**
 * Applies one FSRS review and returns a new card snapshot (does not mutate
 * `card`). Throws `RangeError` if `rating` is not in `{1, 2, 3, 4}` or `nowMs`
 * is not a finite timestamp.
 */
export function reviewCard(card, rating, nowMs, params = DEFAULT_FSRS_PARAMS) {
  if (!Number.isInteger(rating) || rating < FSRS_RATINGS.AGAIN || rating > FSRS_RATINGS.EASY) {
    throw new RangeError(`invalid_fsrs_rating:${rating}`);
  }
  const ms = toMs(nowMs);
  if (!Number.isFinite(ms)) throw new RangeError('invalid_fsrs_timestamp');
  const p = resolveParams(params);
  const { w, request_retention: retention, maximum_interval: maxInterval } = p;

  const base = card && typeof card === 'object' ? card : newCard('card');
  const prevState = FSRS_STATES.includes(base.state) ? base.state : 'new';
  const prevReps = Number.isInteger(base.reps) && base.reps >= 0 ? base.reps : 0;
  const prevLapses = Number.isInteger(base.lapses) && base.lapses >= 0 ? base.lapses : 0;
  const prevS = typeof base.stability === 'number' && Number.isFinite(base.stability) && base.stability > 0
    ? base.stability
    : 0;
  const prevD = typeof base.difficulty === 'number' && Number.isFinite(base.difficulty) && base.difficulty >= 1
    ? clamp(base.difficulty, 1, 10)
    : 0;
  const lastMs = base.last_reviewed_at !== null && base.last_reviewed_at !== undefined ? toMs(base.last_reviewed_at) : NaN;
  const elapsedDays = Number.isFinite(lastMs) ? Math.max(0, (ms - lastMs) / MS_PER_DAY) : 0;

  let stability;
  let difficulty;
  let state;
  let lapses = prevLapses;
  let delayMs;

  if (prevState === 'new' || prevReps === 0 || prevS <= 0 || prevD <= 0) {
    stability = initStability(w, rating);
    difficulty = initDifficulty(w, rating);
    const goodDays = intervalDays(initStability(w, FSRS_RATINGS.GOOD), retention, maxInterval);
    const easyDays = Math.max(goodDays + 1, intervalDays(initStability(w, FSRS_RATINGS.EASY), retention, maxInterval));
    if (rating === FSRS_RATINGS.AGAIN) {
      state = 'learning';
      delayMs = 1 * MS_PER_MIN;
    } else if (rating === FSRS_RATINGS.HARD) {
      state = 'learning';
      delayMs = 10 * MS_PER_MIN;
    } else if (rating === FSRS_RATINGS.GOOD) {
      state = 'review';
      delayMs = goodDays * MS_PER_DAY;
    } else {
      state = 'review';
      delayMs = Math.min(maxInterval, easyDays) * MS_PER_DAY;
    }
  } else if (prevState === 'learning' || prevState === 'relearning') {
    const sNext = elapsedDays < 1
      ? shortTermStability(w, prevS, rating)
      : (rating === FSRS_RATINGS.AGAIN
        ? nextForgetStability(w, prevD, prevS, retrievability(elapsedDays, prevS))
        : nextRecallStability(w, prevD, prevS, retrievability(elapsedDays, prevS), rating));
    stability = clamp(sNext, MIN_STABILITY, maxInterval);
    difficulty = nextDifficulty(w, prevD, rating);
    const sGood = elapsedDays < 1
      ? shortTermStability(w, prevS, FSRS_RATINGS.GOOD)
      : nextRecallStability(w, prevD, prevS, retrievability(elapsedDays, prevS), FSRS_RATINGS.GOOD);
    const goodDays = intervalDays(sGood, retention, maxInterval);
    if (rating === FSRS_RATINGS.AGAIN) {
      state = prevState;
      delayMs = (prevState === 'relearning' ? 10 : 1) * MS_PER_MIN;
    } else if (rating === FSRS_RATINGS.HARD) {
      state = prevState;
      delayMs = (prevState === 'relearning' ? 15 : 10) * MS_PER_MIN;
    } else if (rating === FSRS_RATINGS.GOOD) {
      state = 'review';
      delayMs = goodDays * MS_PER_DAY;
    } else {
      state = 'review';
      const easyDays = Math.min(maxInterval, Math.max(goodDays + 1, intervalDays(stability, retention, maxInterval)));
      delayMs = easyDays * MS_PER_DAY;
    }
  } else {
    // Review state
    const r = retrievability(elapsedDays, prevS);
    difficulty = nextDifficulty(w, prevD, rating);
    if (rating === FSRS_RATINGS.AGAIN) {
      stability = clamp(
        elapsedDays < 1 ? Math.min(prevS, shortTermStability(w, prevS, rating)) : nextForgetStability(w, prevD, prevS, r),
        MIN_STABILITY,
        maxInterval,
      );
      state = 'relearning';
      lapses += 1;
      delayMs = 10 * MS_PER_MIN;
    } else {
      const sHard = elapsedDays < 1
        ? shortTermStability(w, prevS, FSRS_RATINGS.HARD)
        : nextRecallStability(w, prevD, prevS, r, FSRS_RATINGS.HARD);
      const sGood = elapsedDays < 1
        ? shortTermStability(w, prevS, FSRS_RATINGS.GOOD)
        : nextRecallStability(w, prevD, prevS, r, FSRS_RATINGS.GOOD);
      const sEasy = elapsedDays < 1
        ? shortTermStability(w, prevS, FSRS_RATINGS.EASY)
        : nextRecallStability(w, prevD, prevS, r, FSRS_RATINGS.EASY);

      let hardDays = intervalDays(sHard, retention, maxInterval);
      let goodDays = intervalDays(sGood, retention, maxInterval);
      let easyDays = intervalDays(sEasy, retention, maxInterval);
      if (hardDays >= goodDays && goodDays < maxInterval) goodDays = Math.min(maxInterval, hardDays + 1);
      if (easyDays <= goodDays && goodDays < maxInterval) easyDays = Math.min(maxInterval, goodDays + 1);

      state = 'review';
      if (rating === FSRS_RATINGS.HARD) {
        stability = clamp(sHard, MIN_STABILITY, maxInterval);
        delayMs = hardDays * MS_PER_DAY;
      } else if (rating === FSRS_RATINGS.GOOD) {
        stability = clamp(sGood, MIN_STABILITY, maxInterval);
        delayMs = goodDays * MS_PER_DAY;
      } else {
        stability = clamp(sEasy, MIN_STABILITY, maxInterval);
        delayMs = easyDays * MS_PER_DAY;
      }
    }
  }

  const out = {
    card_id: String(base.card_id ?? ''),
    concept_id: typeof base.concept_id === 'string' && base.concept_id ? base.concept_id : null,
    quiz_id: typeof base.quiz_id === 'string' && base.quiz_id ? base.quiz_id : null,
    stability: round4(clamp(stability, MIN_STABILITY, maxInterval)),
    difficulty: round4(clamp(difficulty, 1, 10)),
    due_at: iso(ms + delayMs),
    last_reviewed_at: iso(ms),
    reps: prevReps + 1,
    lapses,
    state,
  };
  if (typeof base.proposition_id === 'string' && base.proposition_id) out.proposition_id = base.proposition_id;
  if (typeof base.lecture_id === 'string' && base.lecture_id) out.lecture_id = base.lecture_id;
  return out;
}

/** Returns true when `card` is due at or before `nowMs` (or unscheduled). */
export function isDue(card, nowMs) {
  if (!card || typeof card !== 'object') return false;
  const ms = toMs(nowMs);
  if (!Number.isFinite(ms)) return false;
  if (card.due_at === null || card.due_at === undefined) return true;
  const due = toMs(card.due_at);
  return Number.isFinite(due) && due <= ms;
}

/**
 * Returns due cards from a plain-object map, `Map`, or array, ordered
 * deterministically (earliest `due_at` first, then lower stability, then ID).
 */
export function dueCards(cardsMap, nowMs, limit = Infinity) {
  if (!cardsMap) return [];
  const cap = limit === undefined || limit === null ? Infinity : Number(limit);
  if (!Number.isFinite(cap) && cap !== Infinity) return [];
  if (cap <= 0) return [];
  const list = cardsMap instanceof Map
    ? [...cardsMap.values()]
    : Array.isArray(cardsMap)
      ? cardsMap
      : typeof cardsMap === 'object'
        ? Object.values(cardsMap)
        : [];
  const due = list.filter((c) => isDue(c, nowMs));
  due.sort((a, b) => {
    const da = a.due_at === null || a.due_at === undefined ? 0 : toMs(a.due_at);
    const db = b.due_at === null || b.due_at === undefined ? 0 : toMs(b.due_at);
    if (da !== db) return da - db;
    const sa = Number.isFinite(a.stability) ? a.stability : 0;
    const sb = Number.isFinite(b.stability) ? b.stability : 0;
    if (sa !== sb) return sa - sb;
    const idA = String(a.card_id || '');
    const idB = String(b.card_id || '');
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
  return Number.isFinite(cap) ? due.slice(0, Math.floor(cap)) : due;
}

/**
 * Deterministically rebuilds the `fsrs_cards` map from journal events
 * (`quiz_answered`). Does not mutate `events`.
 */
export function replayFsrsFromEvents(events, nowMs = Date.now(), params = DEFAULT_FSRS_PARAMS) {
  const cards = {};
  if (!Array.isArray(events) || !events.length) return cards;
  const fallbackMs = toMs(nowMs);
  const indexed = events.map((e, idx) => ({ e, idx }));
  if (indexed.some(({ e }) => e && Number.isInteger(e.seq))) {
    indexed.sort((a, b) => {
      const sa = Number.isInteger(a.e?.seq) ? a.e.seq : Number.MAX_SAFE_INTEGER;
      const sb = Number.isInteger(b.e?.seq) ? b.e.seq : Number.MAX_SAFE_INTEGER;
      return (sa - sb) || (a.idx - b.idx);
    });
  }
  for (const { e } of indexed) {
    if (!e || typeof e !== 'object') continue;
    if (e.type !== 'quiz_answered') continue;
    if (e.fsrs_skipped === true) continue;
    if (typeof e.correct !== 'boolean') continue;
    const quizId = typeof e.quiz_id === 'string' && e.quiz_id ? e.quiz_id : null;
    if (!quizId && typeof e.card_id !== 'string') continue;
    const conceptId = typeof e.concept_id === 'string' && e.concept_id
      ? e.concept_id
      : (Array.isArray(e.concept_ids) && typeof e.concept_ids[0] === 'string' ? e.concept_ids[0] : null);
    const lectureId = typeof e.lecture_id === 'string' && e.lecture_id ? e.lecture_id : null;
    const propositionId = typeof e.proposition_id === 'string' && e.proposition_id ? e.proposition_id : null;
    let cardId = typeof e.card_id === 'string' && e.card_id
      ? e.card_id
      : fsrsCardId({ concept_id: conceptId, quiz_id: quizId, lecture_id: lectureId, proposition_id: propositionId });
    // Migrate legacy un-prefixed base and proposition card IDs when `lecture_id` is known.
    const hasScopedLecture = typeof lectureId === 'string' && (/^L[0-9]{2}$/.test(lectureId) || lectureId.startsWith('SUP-'));
    if (typeof e.card_id === 'string' && hasScopedLecture) {
      if (propositionId && !e.card_id.startsWith(`prop:${lectureId}:`)) {
        const legacyPropId = fsrsCardId({ concept_id: conceptId, quiz_id: quizId, lecture_id: null, proposition_id: propositionId });
        if (e.card_id === legacyPropId) {
          const migrated = fsrsCardId({ concept_id: conceptId, quiz_id: quizId, lecture_id: lectureId, proposition_id: propositionId });
          if (Object.prototype.hasOwnProperty.call(cards, legacyPropId) && !Object.prototype.hasOwnProperty.call(cards, migrated)) {
            cards[migrated] = { ...cards[legacyPropId], card_id: migrated, lecture_id: lectureId };
            delete cards[legacyPropId];
          }
          cardId = migrated;
        }
      } else if (!propositionId && /^L[0-9]{2}$/.test(lectureId) && !e.card_id.startsWith(`${lectureId}:`)) {
        const legacyId = fsrsCardId({ concept_id: conceptId, quiz_id: quizId, lecture_id: null, proposition_id: null });
        if (e.card_id === legacyId) {
          const migrated = fsrsCardId({ concept_id: conceptId, quiz_id: quizId, lecture_id: lectureId, proposition_id: null });
          if (Object.prototype.hasOwnProperty.call(cards, legacyId) && !Object.prototype.hasOwnProperty.call(cards, migrated)) {
            cards[migrated] = { ...cards[legacyId], card_id: migrated, lecture_id: lectureId };
            delete cards[legacyId];
          }
          cardId = migrated;
        }
      }
    }
    if (UNSAFE_KEYS.has(cardId)) continue;
    const hasExisting = Object.prototype.hasOwnProperty.call(cards, cardId);
    if (e.counted === false && hasExisting) continue;
    const eventMs = toMs(e.ts ?? e.at ?? fallbackMs);
    if (!Number.isFinite(eventMs)) continue;
    const rating = Number.isInteger(e.rating) && e.rating >= 1 && e.rating <= 4
      ? e.rating
      : ratingFromOutcome(e.correct, e.confidence);
    const current = hasExisting
      ? cards[cardId]
      : newCard(cardId, { concept_id: conceptId, proposition_id: propositionId, quiz_id: quizId, lecture_id: lectureId });
    cards[cardId] = reviewCard(current, rating, eventMs, params);
  }
  return cards;
}
