/**
 * @fileoverview The files only this host knows how to merge, when both sides of
 * a sync changed one: the course's records (state, journal, overlays),
 * conversations, older notes and paper records. The app's `sync/merge.rs`, over
 * this plugin's engine: the course's mastery and review cards are rebuilt by
 * replaying both devices' answers, oldest first. The core merges everything else.
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { fsrsCardId, isDue, newCard, ratingFromOutcome, reviewCard } from './fsrs.mjs';
import { confidenceAdjustedAlpha } from './gap_engine.mjs';
import { replayConcept, syncBudget } from './inbox_reducer.mjs';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : null);
/** `a > b` where a missing value comes first, as Rust compares options. */
const after = (a, b) => a !== null && (b === null || a > b);
const time = (r) => {
  const ms = Date.parse(str(r?.ts) ?? str(r?.created_at) ?? '');
  return Number.isFinite(ms) ? ms : 0;
};
const own = (o, k) => (isObject(o) && Object.hasOwn(o, k) ? o[k] : undefined);

const canonical = (v) => JSON.stringify(v, (k, value) => (isObject(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value));
const textOf = (tree, path) => Buffer.from(tree.get(path) ?? []).toString('utf8');
const jsonOf = (tree, path) => {
  try { return JSON.parse(textOf(tree, path)); } catch { return null; }
};
const linesOf = (tree, path) => textOf(tree, path).split('\n').flatMap((line) => {
  try { return line.trim() ? [JSON.parse(line)] : []; } catch { return []; }
});
const written = (values) => Buffer.from(values.map((v) => `${JSON.stringify(v)}\n`).join(''));
const pretty = (value) => Buffer.from(`${JSON.stringify(value, null, 1)}\n`);

const stable = (v) => JSON.stringify(v, (_, x) => (isObject(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));

/** What an entry of a list is known by: its id in the lists that have one, else all of it. */
const NAMED = { ops: ['op_id'], op_refs: ['lecture_id', 'op_id', 'slot'], pins: ['pin_id'], lessons: ['lesson_id'] };
function identity(list, item) {
  const id = (NAMED[list] || []).map((k) => str(item?.[k])).filter((v) => v !== null);
  return id.length ? id.join('|') : stable(item);
}

/** Whether theirs was changed later, where the records say. */
function newer(ours, theirs, otherwise) {
  for (const key of ['updated_at', 'answered_at', 'reconciled_at']) {
    const t = str(theirs[key]);
    if (t !== null) return after(t, str(ours[key]));
  }
  return otherwise;
}

/**
 * A three-way merge of JSON. What one side alone changed is that side's; what
 * both changed is merged member by member, and a single value from the side
 * changed last. `undefined` is "not there".
 */
function three(name, base, ours, theirs, late) {
  if (isDeepStrictEqual(ours, theirs) || isDeepStrictEqual(base, theirs)) return ours;
  if (isDeepStrictEqual(base, ours)) return theirs;
  if (isObject(ours) && isObject(theirs)) {
    const later = newer(ours, theirs, late);
    const out = {};
    for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
      const was = own(base, key);
      const o = own(ours, key);
      const t = own(theirs, key);
      let kept;
      if (o !== undefined && t !== undefined) kept = three(key, was, o, t, later);
      // Removed on one side, unchanged on the other: removed.
      else if (!isDeepStrictEqual(was, o ?? t)) kept = o ?? t;
      if (kept !== undefined) out[key] = kept;
    }
    return out;
  }
  if (Array.isArray(ours) && Array.isArray(theirs)) {
    const keyed = (all) => new Map(all.map((v) => [identity(name, v), v]));
    const was = Array.isArray(base) ? keyed(base) : new Map();
    const mine = keyed(ours);
    const others = keyed(theirs);
    const out = [];
    for (const item of ours) {
      const id = identity(name, item);
      if (others.has(id)) out.push(three(name, was.get(id), item, others.get(id), late));
      else if (!isDeepStrictEqual(was.get(id), item)) out.push(item);
    }
    for (const item of theirs) {
      const id = identity(name, item);
      if (!mine.has(id) && !isDeepStrictEqual(was.get(id), item)) out.push(item);
    }
    return out;
  }
  return late ? theirs : ours;
}

/** Two logs in time order, each keeping its own order, without repeating what both have. */
function interleave(ours, theirs, id) {
  const key = (v) => str(v?.[id]) ?? stable(v);
  const have = new Set(ours.map(key));
  const out = [...ours];
  let from = 0;
  for (const item of theirs.filter((v) => !have.has(key(v)))) {
    const at = time(item);
    let place = out.findIndex((v, i) => i >= from && time(v) > at);
    if (place < 0) place = out.length;
    out.splice(place, 0, item);
    from = place + 1;
  }
  return out;
}

/** Both devices' journals as one, numbered again. */
function journal(c, path) {
  const all = interleave(linesOf(c.ours, path), linesOf(c.theirs, path), 'event_id');
  return all.map((e, n) => (e && e.seq !== undefined ? { ...e, seq: n + 1 } : e));
}

/** What the devices saw of the learner since the two last agreed, oldest first. */
function newEvidence(c, series, base) {
  const path = `state/${series}/gap_journal.jsonl`;
  const known = new Set(linesOf(c.base, path).map((e) => str(e?.event_id)).filter((x) => x !== null));
  const all = new Map();
  for (const [theirs, tree] of [[false, c.ours], [true, c.theirs]]) {
    for (const event of linesOf(tree, path)) {
      const id = str(event?.event_id);
      if (id === null || event.type !== 'quiz_answered' || known.has(id)) continue;
      const seen = all.get(id);
      if (seen) seen.theirs ||= theirs;
      else all.set(id, { at: time(event), id, theirs, answer: event });
    }
    const side = jsonOf(tree, `state/${series}/learner_state.json`);
    for (const [id, q] of Object.entries(side?.questions || {})) {
      const concept = str(q?.evidence?.concept_id);
      if (concept === null || own(base?.questions, id) !== undefined || all.has(id)) continue;
      const weight = q.local?.record?.probe_weight;
      all.set(id, {
        at: Date.parse(q.asked_at) || 0, id, theirs, concept,
        weight: typeof weight === 'number' ? weight : 1,
      });
    }
  }
  return [...all.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const iso = (ms) => new Date(ms).toISOString();

/**
 * Where both devices answered on a concept or a card: rebuilt from what they
 * shared, with every answer since, in the order given.
 */
function replay(merged, base, sides, seen, { cur, version, nowMs }) {
  const concepts = new Map();
  const cards = new Map();
  const solved = new Set();
  let seq = version;
  const note = (concept, observation, theirs) => {
    const entry = concepts.get(concept) || { log: [], by: [false, false] };
    concepts.set(concept, entry);
    entry.log.push({ ...observation, seq: (seq += 1) });
    entry.by[Number(theirs)] = true;
  };
  for (const event of seen) {
    if (event.concept !== undefined) {
      note(event.concept, { question_id: event.id, at: iso(event.at), target: 0, weight: event.weight }, event.theirs);
      continue;
    }
    const answer = event.answer;
    if (answer.counted !== true) continue;
    const lecture = str(answer.lecture_id) ?? '';
    const quiz = str(answer.quiz_id) ?? '';
    const named = (Array.isArray(answer.concept_ids) ? answer.concept_ids : []).filter((x) => typeof x === 'string');
    const first = named[0] ?? null;
    const cardId = fsrsCardId({ concept_id: first, quiz_id: quiz, lecture_id: lecture });
    const correct = answer.correct === true;
    const confidence = str(answer.confidence);
    if (!cards.has(cardId)) {
      const shared = own(base?.fsrs_cards, cardId);
      cards.set(cardId, {
        card: shared ?? newCard(cardId, { concept_id: first, quiz_id: quiz, lecture_id: lecture }),
        by: [false, false],
      });
    }
    const held = cards.get(cardId);
    const record = own(own(base?.lecture_progress, lecture)?.quizzes, quiz);
    // As in one app: a solved check counts again only when its card is due.
    if ((solved.has(cardId) || record?.correct === true) && !isDue(held.card, event.at)) continue;
    held.card = reviewCard(held.card, ratingFromOutcome(correct, confidence), event.at);
    held.by[Number(event.theirs)] = true;
    if (correct) solved.add(cardId);
    for (const concept of named) {
      const observation = { at: iso(event.at), target: correct ? 1 : 0, weight: 1 };
      if (confidence !== null) {
        observation.alpha = confidenceAdjustedAlpha(cur.policy.mastery_update.alpha, correct, confidence);
      }
      note(concept, observation, event.theirs);
    }
  }
  for (const [id, { card, by }] of cards) {
    if (by[0] && by[1]) (merged.fsrs_cards ??= {})[id] = card;
  }
  for (const [concept, { log, by }] of concepts) {
    const [ours, theirs] = sides.map((s) => own(s.concept_mastery, concept));
    if (!by[0] || !by[1] || isDeepStrictEqual(ours, theirs) || !cur.graph.has(concept)) continue;
    replayConcept(cur, merged, concept, own(base?.concept_mastery, concept), log, iso(nowMs));
  }
}

const rank = (status) => ({ completed: 2, in_progress: 1 }[status] ?? 0);

/** Lecture progress that both devices moved: the further of each, and every step done. */
function progress(merged, base, ours, theirs, cur) {
  for (const [id, entry] of Object.entries(merged.lecture_progress || {})) {
    const was = own(base?.lecture_progress, id);
    const o = own(ours.lecture_progress, id);
    const t = own(theirs.lecture_progress, id);
    if (isDeepStrictEqual(o, t) || isDeepStrictEqual(o, was) || isDeepStrictEqual(t, was)) continue;
    const status = rank(t?.status) > rank(o?.status) ? t?.status : o?.status;
    if (typeof status === 'string') entry.status = status;
    const lecture = cur?.lecture(id);
    if (lecture) {
      const done = new Set(entry.segments_done || []);
      const ordered = lecture.segments.map((s) => s.segment_id).filter((s) => done.has(s));
      if (ordered.length === lecture.segments.length && ordered.length) entry.status = 'completed';
      entry.segments_done = ordered;
    }
    for (const quiz of Object.keys(entry.quizzes || {})) {
      const [w, a, b] = [was, o, t].map((side) => own(side?.quizzes, quiz));
      if (a === undefined || b === undefined || isDeepStrictEqual(a, w) || isDeepStrictEqual(b, w)) continue;
      const count = (v) => (Number.isInteger(v?.attempts) ? v.attempts : 0);
      const record = entry.quizzes[quiz];
      record.attempts = count(a) + count(b) - count(w);
      if (a.correct === true || b.correct === true) record.correct = true;
      const first = !after(str(a.answered_at), str(b.answered_at)) ? a : b;
      const firstTry = typeof w?.first_try === 'boolean' ? w.first_try : first.first_try;
      if (typeof firstTry === 'boolean') record.first_try = firstTry;
    }
  }
}

/** The further of two places in the course. */
function furthest(ours, theirs, cur) {
  const place = (v) => {
    const lecture = str(v?.lecture_id) ?? '';
    const step = str(v?.segment_id) ?? '';
    const at = cur ? cur.indexOf(lecture) : -1;
    const on = cur?.lecture(lecture)?.segments.findIndex((s) => s.segment_id === step) ?? -1;
    return [at, lecture, on, step];
  };
  const [a, b] = [place(ours), place(theirs)];
  const i = a.findIndex((x, n) => x !== b[n]);
  return i >= 0 && b[i] > a[i] ? theirs : ours;
}

function state(c, series, course, nowMs) {
  const [base, ours, theirs] = [c.base, c.ours, c.theirs].map((t) => jsonOf(t, c.path));
  // Unreadable is never merged over: theirs is set aside.
  if (!isObject(ours) || !isObject(theirs)) return null;
  const late = after(str(theirs.updated_at), str(ours.updated_at));
  const merged = structuredClone(three('', base ?? undefined, ours, theirs, late));
  progress(merged, base, ours, theirs, course);
  if (!isDeepStrictEqual(ours.current, base?.current) && !isDeepStrictEqual(theirs.current, base?.current)) {
    merged.current = structuredClone(furthest(ours.current, theirs.current, course));
  }
  for (const key of Object.keys(merged.counters || {})) {
    const of = (side) => (Number.isInteger(side.counters?.[key]) ? side.counters[key] : 0);
    merged.counters[key] = Math.max(of(ours), of(theirs));
  }
  const events = journal(c, `state/${series}/gap_journal.jsonl`).length;
  (merged.counters ??= {}).next_event_seq = events + 1;
  const version = (side) => (Number.isInteger(side.version) ? side.version : 0);
  let next = Math.max(version(ours), version(theirs)) + 1;
  if (course) {
    const seen = newEvidence(c, series, base);
    replay(merged, base, [ours, theirs], seen, { cur: course, version: next, nowMs });
    next += seen.length;
  }
  merged.version = next;
  const at = after(str(theirs.updated_at), str(ours.updated_at)) ? theirs.updated_at : ours.updated_at;
  if (typeof at === 'string') merged.updated_at = at;
  return pretty(merged);
}

function overlay(c, course) {
  const [base, ours, theirs] = [c.base, c.ours, c.theirs].map((t) => jsonOf(t, c.path));
  if (!isObject(ours) || !isObject(theirs)) return null;
  const late = after(str(theirs.updated_at), str(ours.updated_at));
  const merged = structuredClone(three('', base ?? undefined, ours, theirs, late));
  // A step finished or turned down on either device stays so.
  const status = (side, id) => str(side?.ops?.find((o) => o.op_id === id)?.status);
  const settled = (s) => s === 'dismissed' || s === 'completed';
  for (const op of merged.ops || []) {
    const found = [status(ours, op.op_id), status(theirs, op.op_id)].find(settled);
    if (found && !settled(status(base, op.op_id))) op.status = found;
  }
  const revision = (side) => (Number.isFinite(side.revision) ? side.revision : 0);
  merged.revision = Math.max(revision(ours), revision(theirs)) + 1;
  // The course overlay is a list of lessons, without ops or a budget.
  if (course && Array.isArray(merged.ops)) syncBudget(course, merged);
  return pretty(merged);
}

/**
 * `notes/<series>.jsonl` as the app merges it (`older_notes`): by note id; a
 * note both sides changed is kept twice, theirs under a second id; a note
 * removed on one side and left alone on the other stays removed. Lines keep
 * their bytes.
 */
function notes(c) {
  const byId = (tree) => {
    const out = new Map();
    for (const line of textOf(tree, c.path).split('\n')) {
      if (!line.trim()) continue;
      let value = null;
      try { value = JSON.parse(line); } catch { /* kept as it is */ }
      const id = str(value?.note_id) ?? `line:${createHash('sha256').update(line).digest('hex')}`;
      out.set(id, { line, value, same: value === null ? line : canonical(value) });
    }
    return out;
  };
  const [base, ours, theirs] = [c.base, c.ours, c.theirs].map(byId);
  const out = [];
  for (const id of [...new Set([...ours.keys(), ...theirs.keys()])].sort()) {
    const [was, o, t] = [base.get(id)?.same, ours.get(id), theirs.get(id)];
    if (o && t) {
      if (o.same === t.same || was === t.same) out.push(o);
      else if (was === o.same) out.push(t);
      else {
        const title = str(t.value.title) ?? '';
        const copy = {
          ...t.value,
          note_id: `N-${id.split('-')[1] ?? ''}-${createHash('sha256').update(JSON.stringify(t.value)).digest('hex').slice(0, 8)}`,
          title: `${title} (from another device)`.trim(),
        };
        out.push(o, { line: JSON.stringify(copy), value: copy });
      }
    } else if ((o || t).same !== was) {
      out.push(o || t);
    }
  }
  out.sort((a, b) => time(a.value) - time(b.value));
  return Buffer.from(out.map((n) => `${n.line}\n`).join(''));
}

/**
 * The `resolve` of the core's tree merge.
 * @param {{courseOf: function(string): ?Object, nowMs: number}} host `courseOf`
 *     gives the loaded curriculum of a series, if it is here.
 */
export function resolver({ courseOf, nowMs }) {
  const union = (c, id) => written(interleave(linesOf(c.ours, c.path), linesOf(c.theirs, c.path), id));
  return (c) => {
    const parts = c.path.split('/');
    const [top, series] = parts;
    if (top === 'state' && parts.length === 3) {
      if (parts[2] === 'learner_state.json') return state(c, series, courseOf(series), nowMs);
      if (parts[2] === 'gap_journal.jsonl') return written(journal(c, c.path));
      if (parts[2] === 'propositions.jsonl') return union(c, 'proposition_id');
    }
    if (top === 'overlays' && parts.length === 3) return overlay(c, courseOf(series));
    if (top === 'conversations' && parts.length === 3) return union(c, 'msg_id');
    if (top === 'propositions' && parts.length === 2) return union(c, 'proposition_id');
    if (top === 'notes' && parts.length === 2) return notes(c);
    if (top === 'papers' && parts.length === 3 && parts[2] === 'paper.json') {
      const [base, ours, theirs] = [c.base, c.ours, c.theirs].map((t) => jsonOf(t, c.path));
      if (isObject(ours) && isObject(theirs)) return pretty(three('', base ?? undefined, ours, theirs, false));
    }
    return null;
  };
}
