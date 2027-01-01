/**
 * @fileoverview What the teacher knows about the learner: the pinned
 * `learning-studio-core` (../vendor/core) over the learner folder.
 *
 * Every rule is the core's. This host supplies files, the clock and the
 * learner's time zone, makes events from the course records the way the app
 * does (same topic ids and event ids, so the two can share a learner
 * repository), words the core's lines and arranges its screens. The course
 * records are read, never written.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { createCore, nodeFiles } from '../vendor/core/index.mjs';
import { ApiError } from './inbox_reducer.mjs';
import { dayWords, lineText, shownReason, timeWords } from './knowledge_lines.mjs';

const CLIENT_VERSION = '1.0.0';
const ABOUT_ME = 'about-me';
const CONVERTED = 'local/converted.json';
const SETTINGS = 'local/knowledge.json';
const DEVICE = 'local/device_id';
const RUNS = 'local/refresher_runs.json';
const MAX_PAGE = 200_000;
const LIVE_MS = 60_000;
const DIGITS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const LEVELS = Object.freeze({
  unsaid: 'FLUENCY_UNSPECIFIED', new: 'FLUENCY_NEW', some: 'FLUENCY_SOME', working: 'FLUENCY_WORKING', fluent: 'FLUENCY_FLUENT',
});
const LEVEL_NAMES = Object.fromEntries(Object.entries(LEVELS).map(([k, v]) => [v, k]));
const CONFIDENCE = Object.freeze({ low: 'CONFIDENCE_LOW', medium: 'CONFIDENCE_MEDIUM', high: 'CONFIDENCE_HIGH' });
const NUDGE_KINDS = ['default', 'feedback', 'check_certainty', 'plan', 'fewer_choices', 'what_it_buys'];
const RESPONSES = ['taken', 'declined', 'ignored'];
const ERASED_NOTE = 'Erased from the current files. Your answers and progress stay in the course records, ' +
  'and earlier copies remain in the learner repository\'s Git history. ' +
  'The teacher\'s lines in past conversations that said what it had worked out about you are removed too; ' +
  'your messages and the lesson talk stay.';
const LOCAL_ZONE = () => Intl.DateTimeFormat().resolvedOptions().timeZone || '';

const sha = (text, n = 16) => createHash('sha256').update(text).digest('hex').slice(0, n);
const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);

/** Crockford base32 of the time and a hash of the record, so ids sort by time. As in the app. */
export function eventId(at, key) {
  let time = '';
  for (let i = 9; i >= 0; i -= 1) time += DIGITS[Number((BigInt(Math.max(0, at)) >> BigInt(5 * i)) & 31n)];
  return time + sha(key);
}

const areaOf = (conceptId) => (conceptId.includes('.') ? conceptId.slice(0, conceptId.indexOf('.')) : '');
const unique = (list) => [...new Set(list.filter(Boolean))];

function check(data, allowed, required = []) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ApiError(400, 'invalid_request');
  const common = ['series_id', 'utc_offset_minutes', 'time_zone'];
  for (const k of Object.keys(data)) {
    if (!allowed.includes(k) && !common.includes(k)) throw new ApiError(400, 'unknown_field');
  }
  for (const k of required) {
    if (typeof data[k] !== 'string' || !data[k]) throw new ApiError(400, 'invalid_request', { detail: `missing ${k}` });
  }
}

function stringList(v) {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new ApiError(400, 'invalid_request');
  return v;
}

function text(v, max) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' || v.length > max) throw new ApiError(400, 'invalid_request');
  return v;
}

export class Knowledge {
  #root;
  #now;
  #log;
  #activeSeries;
  #courseOf;
  #onWritten;
  #files;
  #core;
  #written = new Set();
  #zone = null;
  #order = 0;

  /**
   * @param {{dataRoot: string, now?: function(): number, log?: function(string): void,
   *          activeSeries: function(): ?string,
   *          courseOf: function(string): ?{curriculum: Object, dir: string, commit: string},
   *          onWritten?: function(Array<string>): void}} options
   */
  constructor({ dataRoot, now = Date.now, log = () => {}, activeSeries, courseOf, onWritten = () => {} }) {
    this.#root = dataRoot;
    this.#now = now;
    this.#log = log;
    this.#activeSeries = activeSeries;
    this.#courseOf = courseOf;
    this.#onWritten = onWritten;
    const files = nodeFiles(dataRoot);
    const note = (path) => { if (path.startsWith('learner_repo/')) this.#written.add(join(dataRoot, path)); };
    this.#files = {
      read: files.read,
      list: files.list,
      write: (path, body) => { files.write(path, body); note(path); },
      append: (path, lines) => { files.append(path, lines); note(path); },
      remove: (path) => { files.remove(path); note(path); },
    };
    this.#core = createCore(this.#files);
  }

  close() { this.#core.close(); }

  // -- host facts -------------------------------------------------------------

  #json(path) {
    try { return JSON.parse(this.#files.read(path) ?? 'null') || {}; } catch { return {}; }
  }

  #settings() {
    const v = this.#json(SETTINGS);
    return { paused: v.paused === true, suggestions: v.suggestions !== false };
  }

  /** The learner's zone: what the last request said, else this machine's. */
  #offset(at = this.#now()) {
    return this.#zone?.offset ?? -new Date(at).getTimezoneOffset();
  }

  #zoneName() {
    return this.#zone ? this.#zone.name : LOCAL_ZONE();
  }

  #heard(data) {
    const offset = data.utc_offset_minutes;
    if (offset === undefined) return;
    if (!Number.isInteger(offset) || Math.abs(offset) > 14 * 60) throw new ApiError(400, 'invalid_utc_offset');
    this.#zone = { offset, name: text(data.time_zone, 80) };
  }

  #deviceId() {
    let id = (this.#files.read(DEVICE) ?? '').trim();
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) {
      id = randomUUID();
      this.#files.write(DEVICE, id);
    }
    return id;
  }

  #source() {
    return { deviceId: this.#deviceId(), client: 'plugin', clientVersion: CLIENT_VERSION };
  }

  /** The id, time and source of an event made now. */
  #envelope() {
    const now = this.#now();
    const order = String(this.#order++ % 1_000_000).padStart(6, '0');
    return {
      eventId: `${eventId(now, '').slice(0, 10)}${order}${randomBytes(5).toString('hex')}`,
      at: new Date(now).toISOString(),
      source: this.#source(),
      utcOffsetMinutes: this.#offset(now),
      timeZone: this.#zoneName(),
    };
  }

  #write(what, context, topicIds = []) {
    const event = { ...this.#envelope(), context, topicIds, ...what };
    this.#core.appendEvent(event);
    return event;
  }

  /** Reports the files changed since the last call, for the learner repository. */
  takeWritten() {
    const paths = [...this.#written];
    this.#written.clear();
    return paths;
  }

  #flush() {
    const paths = this.takeWritten();
    if (paths.length) this.#onWritten(paths);
  }

  /** One request: brings the events up to date, runs, and reports what was written. */
  #run(data, allowed, required, work) {
    check(data, allowed, required);
    if (data.series_id !== undefined && data.series_id !== null && data.series_id !== this.#activeSeries()) {
      throw new ApiError(409, 'series_changed', { series_id: this.#activeSeries() });
    }
    this.#heard(data);
    try {
      this.convert();
      return work();
    } catch (e) {
      if (e?.code === 'refused') throw new ApiError(400, 'refused', { detail: e.message });
      throw e;
    } finally {
      this.#flush();
    }
  }

  // -- courses and topics -----------------------------------------------------

  /** Series with learner records here and a course to read them against. */
  #seriesWithRecords() {
    let names = [];
    try { names = readdirSync(join(this.#root, 'learner_repo', 'state')); } catch { /* none yet */ }
    const active = this.#activeSeries();
    return unique([...names.sort(), active]).filter((id) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) && this.#courseOf(id));
  }

  #areaTitles() {
    const out = new Map();
    for (const series of this.#seriesWithRecords()) {
      const { curriculum, dir } = this.#courseOf(series);
      const file = curriculum.course.files?.areas;
      if (typeof file !== 'string' || file.includes('..')) continue;
      try {
        for (const a of JSON.parse(readFileSync(join(dir, file), 'utf8')).areas || []) {
          if (a.area_id && a.title) out.set(a.area_id, a.title);
        }
      } catch { /* the area id stands in */ }
    }
    return out;
  }

  #readTopics() { return this.#core.readTopics().items; }

  #validTopicId(id) {
    try { this.#core.loadPage(id); return true; } catch { return false; }
  }

  /** R30.1: each concept of the course gets a topic, or a link to the one with its id. */
  #courseTopics(series) {
    const known = new Map(this.#readTopics().map((t) => [t.topicId, t]));
    const ids = new Map();
    for (const t of known.values()) {
      for (const c of t.concepts || []) if (c.courseId === series && c.confirmed) ids.set(c.conceptId, t.topicId);
    }
    const fresh = this.#courseOf(series).curriculum.graph.list.filter((c) => !ids.has(c.concept_id));
    for (const concept of fresh) {
      const plain = [...concept.concept_id.toLowerCase().replace(/[^\p{L}\p{N}_.-]/gu, '-')].slice(0, 100).join('');
      ids.set(concept.concept_id, this.#validTopicId(plain) ? plain : `t-${sha(concept.concept_id, 12)}`);
    }
    for (const concept of fresh) {
      const id = ids.get(concept.concept_id);
      const link = { courseId: series, conceptId: concept.concept_id, confirmed: true };
      const there = known.get(id);
      this.#core.putTopic(there ? { ...there, concepts: [...(there.concepts || []), link] } : {
        topicId: id,
        name: concept.title,
        areaId: areaOf(concept.concept_id),
        concepts: [link],
        prerequisites: concept.prerequisites.map((p) => ids.get(p)).filter(Boolean),
      });
    }
    return ids;
  }

  // -- events from the course records ----------------------------------------

  /** Makes events of what the course journals hold and the events don't yet. */
  convert() {
    for (const series of this.#seriesWithRecords()) {
      try { this.#convertSeries(series); } catch (e) {
        // The records are saved; the next call tries again.
        this.#log(`[learning-studio] learning events of ${series} were not written: ${e?.code || e?.name || 'error'}`);
      }
    }
  }

  #journal(series, after) {
    const raw = this.#files.read(`learner_repo/state/${series}/gap_journal.jsonl`) ?? '';
    const values = raw.split('\n').flatMap((line) => {
      try { return line ? [JSON.parse(line)] : []; } catch { return []; }
    });
    const last = values.reduce((n, v) => (Number.isInteger(v.seq) && v.seq > n ? v.seq : n), 0);
    // A journal that starts over, after a reset or an import, is read from the start.
    const from = last < after ? 0 : after;
    const records = values.filter((v) => !Number.isInteger(v.seq) || v.seq > from)
      .map((value) => ({ value, at: Date.parse(value.ts) }))
      .filter((r) => typeof r.value.event_id === 'string' && Number.isFinite(r.at) && r.at >= 0);
    return { records: records.sort((a, b) => a.at - b.at), last };
  }

  #convertSeries(series) {
    const converted = this.#json(CONVERTED);
    const seq = converted[series]?.seq || 0;
    const { records, last } = this.#journal(series, seq);
    const live = [];
    if (records.length) {
      const ids = this.#courseTopics(series);
      const state = this.#json(`learner_repo/state/${series}/learner_state.json`);
      const known = this.#core.readEvents().items;
      const have = new Set(known.map((e) => e.eventId));
      const source = this.#source();
      const added = [];
      for (const { value, at } of records) {
        const justNow = Math.abs(this.#now() - at) <= LIVE_MS;
        const stored = /([+-])(\d\d):(\d\d)$/.exec(value.ts);
        const offset = stored ? (stored[1] === '-' ? -1 : 1) * (Number(stored[2]) * 60 + Number(stored[3]))
          : justNow ? this.#offset(at) : undefined;
        const parts = this.#eventsOf({ series, value, at, offset, ids, state, known });
        parts.forEach(({ what, context, topicIds }, n) => {
          const id = eventId(at, `${series}|${value.event_id}|${at}|${n}`);
          if (have.has(id)) return;
          have.add(id);
          if (justNow) context.courseCommit = this.#courseOf(series).commit;
          if (justNow && what.answer && topicIds.length) {
            const guess = this.#core.expectedRecall(topicIds[0], at);
            if (typeof guess === 'number') what.answer.expectedRecall = guess;
          }
          const event = {
            eventId: id,
            at: new Date(at).toISOString(),
            source,
            context,
            topicIds,
            ...(offset === undefined ? {} : { utcOffsetMinutes: offset }),
            // Where an older record was made is not known.
            ...(justNow ? { timeZone: this.#zoneName() } : {}),
            ...what,
          };
          known.push(event);
          added.push(event);
          if (justNow && what.answer) live.push(event);
        });
      }
      if (added.length) this.#core.appendEvents(added);
    }
    if (seq !== last) this.#files.write(CONVERTED, JSON.stringify({ ...converted, [series]: { seq: last } }));
    // The app's sentences about a return, a mix-up, what helped and what settled.
    for (const event of live) this.#keepPages(series, event);
  }

  /** The events one journal record stands for. */
  #eventsOf({ series, value: v, at, offset, ids, state, known }) {
    const { curriculum } = this.#courseOf(series);
    const lectureId = v.lecture_id || '';
    const lecture = curriculum.lecture(lectureId);
    const topics = (concepts) => unique(concepts.map((c) => ids.get(c)));
    const context = (lec, step = '') => ({ courseId: series, lectureId: lec, stepId: step });
    const stepShowing = (id) => lecture?.segments.find((s) => s.content?.exercise_id === id ||
      ['quiz_ids', 'exercise_ids'].some((k) => s.content?.[k]?.includes?.(id)))?.segment_id || '';
    const day = (ms, off) => Math.floor((ms + (off || 0) * 60_000) / 86_400_000);

    if (v.type === 'quiz_answered') {
      // A first try is the first of that check on the learner's day.
      const before = known.filter((e) => e.answer?.checkId === v.quiz_id &&
        e.context?.courseId === series && e.context?.lectureId === lectureId &&
        day(Date.parse(e.at), e.utcOffsetMinutes) === day(at, offset)).length;
      const answer = {
        checkId: v.quiz_id,
        correct: v.correct === true,
        ...(CONFIDENCE[v.confidence] ? { confidence: CONFIDENCE[v.confidence] } : {}),
        reasoning: v.reasoning_md || '',
        attempt: before + 1,
        cued: this.#cued(series, lectureId, v.op_id),
      };
      return [{ what: { answer }, context: context(lectureId, stepShowing(v.quiz_id)), topicIds: topics(v.concept_ids || []) }];
    }
    if (v.type === 'question_asked') {
      const here = context(lectureId, v.segment_id || '');
      const topicIds = topics([v.primary_concept_id]);
      const out = [{ what: { question: { text: v.question_text || '' } }, context: here, topicIds }];
      if (state.questions?.[v.question_id]?.origin === 'lost_me') {
        out.push({ what: { help: { kind: 'stepping_back' } }, context: { ...here }, topicIds });
      }
      return out;
    }
    // Reading a bridge or detour the plan offered.
    if (v.type === 'op_completed' && v.evidence === 'self_report') {
      const target = v.target_lecture_id || '';
      const type = this.#op(series, target, v.op_id)?.op.type;
      // Going further is not help.
      if (type === 'insert_stretch_card') return [];
      const kind = type === 'insert_bridge_card' ? 'short_bridge' : type === 'add_warmup_review' ? 'warm_up' : 'detour';
      return [{ what: { help: { kind } }, context: context(target), topicIds: topics([state.gaps?.[v.gap_id]?.concept_id]) }];
    }
    if (v.type === 'exercise_updated') {
      const concepts = lecture?.exercises.find((e) => e.exercise_id === v.exercise_id)?.concept_ids || [];
      const exercise = { exerciseId: v.exercise_id, status: v.status || '' };
      return [{ what: { exercise }, context: context(lectureId, stepShowing(v.exercise_id)), topicIds: topics(concepts) }];
    }
    return [];
  }

  /** A step the plan put into a lecture. */
  #op(series, lectureId, opId) {
    if (!/^L\d{2}$/.test(lectureId) || !opId) return null;
    const overlay = this.#json(`learner_repo/overlays/${series}/${lectureId}.overlay.json`);
    const op = (overlay.ops || []).find((o) => o.op_id === opId);
    return op ? { op, overlay } : null;
  }

  /** R30: cued when the explanation was put right in front of the check, as in the app. */
  #cued(series, lectureId, opId) {
    const found = this.#op(series, lectureId, opId);
    if (!found) return false;
    const { op, overlay } = found;
    if (op.type === 'add_warmup_review') return true;
    return op.type === 'insert_pop_question' && op.payload?.diagnostic !== true &&
      overlay.ops.some((o) => o.type === 'insert_bridge_card' && o.payload?.concept_id === op.payload?.concept_id);
  }

  // -- a lesson ---------------------------------------------------------------

  #current(series) {
    return this.#json(`learner_repo/state/${series}/learner_state.json`).current || {};
  }

  #lectureTopics(series, ids, lectureId) {
    const lecture = this.#courseOf(series).curriculum.lecture(lectureId);
    if (!lecture) return [];
    const concepts = [...lecture.teaches, ...lecture.segments.flatMap((s) => s.concept_ids)];
    return unique(concepts.map((c) => ids.get(c)));
  }

  /** The active series and one lecture of it, by default the one the learner is in. */
  #lesson(lectureId, stepId) {
    const series = this.#activeSeries();
    const course = series && this.#courseOf(series);
    if (!course) throw new ApiError(409, 'no_course_mounted');
    const { curriculum } = course;
    const here = this.#current(series);
    const id = lectureId || here.lecture_id || curriculum.lectureIds[0];
    const lecture = curriculum.lecture(id);
    if (!lecture) throw new ApiError(404, 'unknown_lecture');
    const segmentId = stepId || (here.lecture_id === id ? here.segment_id : null) || '';
    const segment = lecture.segments.find((s) => s.segment_id === segmentId) || null;
    if (stepId && !segment) throw new ApiError(400, 'unknown_segment');
    const ids = this.#courseTopics(series);
    const { paused, suggestions } = this.#settings();
    const context = { courseId: series, lectureId: id };
    return {
      series, curriculum, lecture, segment, ids, paused, lectureId: id, stepId: segment?.segment_id || '',
      context,
      at: { ...context, courseCommit: course.commit, stepId: segment?.segment_id || '' },
      lessonTopics: this.#lectureTopics(series, ids, id),
      stepTopics: unique((segment?.concept_ids || []).map((c) => ids.get(c))),
      moment: {
        lesson: context,
        lessonTopics: this.#lectureTopics(series, ids, id),
        now: this.#now(),
        utcOffsetMinutes: this.#offset(),
        nudges: suggestions,
        paused,
      },
    };
  }

  /** The course's title for a subject, else the core's name for it; never the id. */
  #subject(areaId, titles = this.#areaTitles()) {
    return areaId ? this.#core.subjectName(areaId, titles.get(areaId)) : '';
  }

  #names(lesson) {
    const topics = new Map(this.#readTopics().map((t) => [t.topicId, t]));
    const areas = this.#areaTitles();
    return {
      topic: (id) => topics.get(id)?.name || id || '',
      area: (id) => this.#subject(id, areas),
      lesson: lesson?.lectureId || '',
      concept: (id) => {
        const link = topics.get(id)?.concepts?.find((c) => c.confirmed && c.courseId === lesson?.series);
        return link ? lesson.curriculum.graph.get(link.conceptId) : null;
      },
    };
  }

  #words(line, names) {
    return {
      id: line.id,
      text: lineText(line, { topic: names.topic(line.topicId), area: names.area(line.areaId), lesson: names.lesson }),
      ...(line.topicId ? { topic_id: line.topicId } : {}),
      ...(line.areaId ? { area_id: line.areaId } : {}),
    };
  }

  /** Words a line and records that it was told, once a day in a lesson. */
  #tell(line, context, names) {
    const day = (ms, off) => Math.floor((ms + off * 60_000) / 86_400_000);
    const today = day(this.#now(), this.#offset());
    const topic = line.topicId || undefined;
    const told = this.#core.readEvents().items.some((e) => e.told?.lineId === line.id &&
      (e.told.areaId || '') === (line.areaId || '') && !e.told.choice && e.topicIds?.[0] === topic &&
      e.context?.lectureId === context.lectureId && day(Date.parse(e.at), e.utcOffsetMinutes || 0) === today);
    if (!told) {
      this.#write({ told: { lineId: line.id, ...(line.areaId ? { areaId: line.areaId } : {}) } }, context,
        topic ? [topic] : []);
    }
    return this.#words(line, names);
  }

  /** R30.7: every refresher the core proposes goes into the backlog as planned. */
  #propose(lesson) {
    if (lesson.paused) return;
    for (const p of this.#core.proposeRefreshers(lesson.lessonTopics, this.#now())) {
      this.#write({
        refresher: {
          refresherId: `r-${randomUUID()}`,
          topicId: p.topicId,
          reason: p.reason,
          note: p.reasons[0]?.text || '',
          minutes: p.minutes,
          due: new Date(this.#now()).toISOString(),
          status: 'REFRESHER_STATUS_PLANNED',
        },
      }, lesson.context, [p.topicId]);
    }
  }

  #mark(refresher, status, context) {
    this.#write({ refresher: { ...refresher, status } }, context, [refresher.topicId]);
  }

  #refresherById(id) {
    const found = this.#core.backlog().find((r) => r.refresherId === id);
    if (!found) throw new ApiError(404, 'unknown_refresher');
    return found;
  }

  /** The course's record of a lecture's checks. */
  #answered(series, lectureId) {
    const state = this.#json(`learner_repo/state/${series}/learner_state.json`);
    const quizzes = state.lecture_progress?.[lectureId]?.quizzes || {};
    return (quizId) => Boolean(own(quizzes, quizId) && quizzes[quizId].attempts);
  }

  /**
   * The check to try before a step is explained: the first of the next step that
   * has checks, if not yet answered. Never past a step with a prediction.
   */
  #firstCheck({ series, lecture, segment, lectureId }) {
    const from = lecture.segments.indexOf(segment);
    if (from < 0) return null;
    for (const s of lecture.segments.slice(from)) {
      if (s.prediction) return null;
      const quizzes = (s.content?.quiz_ids || []).map((id) => lecture.quizzes.find((q) => q.quiz_id === id)).filter(Boolean);
      if (!quizzes.length) continue;
      const answered = this.#answered(series, lectureId);
      const q = quizzes.find((x) => !answered(x.quiz_id));
      return q ? { quiz_id: q.quiz_id, type: q.type, prompt: q.prompt, ...(q.choices ? { choices: q.choices } : {}) } : null;
    }
    return null;
  }

  /**
   * The checks on a topic in the core's order: pop questions, and the course's
   * checks the learner has already answered. An unanswered one belongs to its
   * lecture: asked here, its key would show before an attempt. Never with keys.
   */
  #checks(lesson, topicId) {
    const concept = this.#names(lesson).concept(topicId);
    if (!concept) return [];
    const { curriculum } = lesson;
    const until = curriculum.indexOf(lesson.lectureId);
    const found = new Map();
    for (const q of concept.remedial_pop_questions) found.set(q.quiz_id, q);
    for (const id of curriculum.lectureIds.slice(0, until + 1)) {
      const answered = this.#answered(lesson.series, id);
      for (const q of curriculum.lecture(id).quizzes) {
        if (q.concept_ids.includes(concept.concept_id) && answered(q.quiz_id)) found.set(q.quiz_id, q);
      }
    }
    const mcq = [...found.values()].filter((q) => q.type !== 'numeric');
    return this.#core.teach.checkOrder({ checks: mcq.map((q) => q.quiz_id) }).map((id) => {
      const q = found.get(id);
      return { quiz_id: id, topic_id: topicId, prompt: q.prompt, choices: q.choices };
    });
  }

  /** The page of a topic, made if there is none; says whether it was. */
  #ensurePage(topicId) {
    if (this.#core.loadPage(topicId)) return false;
    const topic = this.#readTopics().find((t) => t.topicId === topicId);
    if (!topic) throw new ApiError(404, 'unknown_topic');
    this.#core.createPage(topicId, topic.name, topic.areaId || '');
    return true;
  }

  /** R30.6: brings the pages of an answer's topics up to date, with the edits the core asks for. */
  #keepPages(series, event, refresherLine = null, topicIds = event?.topicIds || [], moreChecks = false) {
    try {
      const lesson = this.#lesson(event.context.lectureId);
      if (lesson.series !== series) return;
      const line = refresherLine || (event.answer
        ? this.#core.teach.afterAnswer({ ...lesson.moment, answerEventId: event.eventId, moreChecks }).line : null);
      for (const topicId of topicIds) {
        const changes = this.#core.teach.pageChanges({ ...lesson.moment, topicId, line });
        if (!changes.length) continue;
        this.#ensurePage(topicId);
        for (const c of changes) {
          this.#core.editPage({
            id: topicId, section: c.section, oldText: c.oldText, newText: c.newText, evidence: c.evidence,
            event: { ...this.#envelope(), context: lesson.context },
          });
        }
        this.#core.writeIndex();
      }
    } catch (e) {
      // Never fails the answer.
      this.#log(`[learning-studio] a topic page was not brought up to date: ${e?.code || e?.name || 'error'}`);
    }
  }

  /** The context a model is given for a step, or for the whole lesson at its end. */
  context(data = {}) {
    return this.#run(data, ['lecture_id', 'segment_id', 'closing'], [], () => {
      const lesson = this.#lesson(data.lecture_id, data.segment_id);
      if (lesson.paused) {
        return { paused: true, note: 'The learner has paused this. Teach as you would for anyone and say nothing about them.' };
      }
      this.#propose(lesson);
      const closing = data.closing === true;
      const found = this.#core.context({
        lesson: lesson.at,
        topicIds: closing || !lesson.stepTopics.length ? lesson.lessonTopics : lesson.stepTopics,
        share: 'everything',
        nudges: this.#settings().suggestions,
        pageWriting: closing,
        now: this.#now(),
        utcOffsetMinutes: this.#offset(),
      });
      const evidence = ['answer', 'help', 'question', 'prediction', 'explanation', 'exercise'];
      return {
        paused: false,
        lecture_id: lesson.lectureId,
        segment_id: lesson.stepId || null,
        context: found.text,
        refresher: found.refresher,
        nudge: found.nudge,
        // What a page sentence may cite, and the pages it may go on.
        ...(closing ? {
          page_topics: lesson.lessonTopics,
          citable: this.#core.readEvents().items.flatMap((e) => {
            const kind = evidence.find((k) => own(e, k));
            const here = e.context?.courseId === lesson.series && e.context?.lectureId === lesson.lectureId;
            return here && kind && e.topicIds?.length ? [{ event_id: e.eventId, topic_ids: e.topicIds, kind, at: e.at }] : [];
          }),
        } : {}),
      };
    });
  }

  /** What is done differently for this learner at one moment of a lesson (UX §8.9), and records it. */
  lines(data = {}) {
    const moments = ['today', 'opening', 'step', 'before_reveal', 'after_answer', 'lost_me', 'recap', 'refresher'];
    return this.#run(data, ['moment', 'lecture_id', 'segment_id', 'quiz_id', 'confidence', 'tried_first', 'refresher_id'], ['moment'], () => {
      const { moment } = data;
      if (!moments.includes(moment)) throw new ApiError(400, 'invalid_moment');
      const lesson = this.#lesson(data.lecture_id, data.segment_id);
      if (lesson.paused) return { paused: true, lines: [] };
      this.#propose(lesson);
      const names = this.#names(lesson);
      const say = (line) => this.#tell(line, lesson.at, names);
      const teach = this.#core.teach;
      const card = (item) => item && { refresher_id: item.refresherId, topic_id: item.topicId, topic: item.topic, minutes: item.minutes };
      const ask = (topicId) => (topicId ? this.#checks(lesson, topicId)[0] || null : null);

      if (moment === 'today') {
        const plan = teach.today({ ...lesson.moment, alsoWaiting: this.#dueCount(lesson.series) });
        const nudge = { A1: 'default', NOne: 'fewer_choices' }[plan.line?.id] || null;
        return {
          paused: false, lines: plan.line ? [say(plan.line)] : [], refresher: card(plan.refresher),
          refresher_first: plan.leads, waiting: plan.waiting, nudge_kind: nudge,
        };
      }
      if (moment === 'opening') {
        const plan = teach.opening(lesson.moment);
        const lines = plan.lines.map(say);
        if (plan.refresher) {
          this.#mark(this.#refresherById(plan.refresher.refresherId), 'REFRESHER_STATUS_OFFERED', lesson.at);
        }
        return { paused: false, lines, refresher: card(plan.refresher), fluency: plan.fluency ? say(plan.fluency) : null };
      }
      if (moment === 'step') {
        const found = this.#firstCheck(lesson);
        const plan = teach.step({ ...lesson.moment, stepTopics: lesson.stepTopics, hasCheck: Boolean(found) });
        const returnCheck = ask(plan.returnCheck);
        const oneMore = ask(plan.oneMoreCheck);
        const check = plan.checkFirst ? found : null;
        // A line that offers something is said only with the thing to offer.
        const offered = !(plan.line?.id === 'S3' && !oneMore) && !(plan.line?.id === 'S4' && !returnCheck);
        const lines = plan.line && offered ? [say(plan.line)] : [];
        // One line a message: "Before this:" waits when another is said.
        const before = !lines.length && plan.beforeThis && names.concept(plan.beforeThis);
        if (before) this.#tell({ id: 'BeforeThis', topicId: plan.beforeThis }, lesson.at, names);
        return {
          paused: false,
          lines,
          depth: LEVEL_NAMES[plan.depth] || 'unsaid',
          check_first: Boolean(check),
          check,
          return_check: returnCheck,
          one_more_check: oneMore,
          before_this: before ? { topic_id: plan.beforeThis, title: before.title, body_md: before.remedial_bridge_summary } : null,
        };
      }
      if (moment === 'before_reveal') {
        const confidence = CONFIDENCE[data.confidence];
        const concepts = lesson.curriculum.quizKey(lesson.lectureId, data.quiz_id)?.concept_ids ||
          [lesson.curriculum.graph.remedialQuestion(data.quiz_id)?.concept_id];
        const line = confidence && teach.beforeReveal({
          ...lesson.moment, topics: unique(concepts.map((c) => lesson.ids.get(c))), confidence,
        });
        return { paused: false, lines: line ? [say(line)] : [], nudge_kind: line ? 'check_certainty' : null };
      }
      if (moment === 'after_answer') {
        const last = this.#core.readEvents().items
          .filter((e) => e.answer?.checkId === data.quiz_id && e.context?.courseId === lesson.series &&
            e.context?.lectureId === lesson.lectureId)
          .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.eventId < b.eventId ? -1 : 1)).at(-1);
        if (!last) return { paused: false, lines: [] };
        return { paused: false, ...this.#afterAnswer(lesson, last, data.tried_first === true) };
      }
      if (moment === 'lost_me') {
        const help = teach.lostMe(lesson.moment);
        return { paused: false, lines: help ? [say(help.line)] : [], help_kind: help?.kind || null };
      }
      if (moment === 'recap') {
        const line = teach.recap(lesson.moment);
        return { paused: false, lines: line ? [say(line)] : [], nudge_kind: line ? 'plan' : null };
      }
      // A refresher run: the bridge, then one to three checks.
      const refresher = this.#refresherById(data.refresher_id);
      const concept = names.concept(refresher.topicId);
      if (!concept) throw new ApiError(404, 'unknown_topic', { detail: 'this topic is not in the course' });
      return {
        paused: false, lines: [], refresher: card({ ...refresher, topic: names.topic(refresher.topicId) }),
        bridge_md: concept.remedial_bridge_summary,
        checks: this.#checks(lesson, refresher.topicId).slice(0, 3),
      };
    });
  }

  #dueCount(series) {
    const cards = this.#json(`learner_repo/state/${series}/learner_state.json`).fsrs_cards || {};
    return Object.values(cards).filter((c) => Date.parse(c.due_at) <= this.#now()).length;
  }

  /** `moreChecks`: others of the same run follow, and the verdict is said when it closes. */
  #afterAnswer(lesson, event, triedFirst, moreChecks = false) {
    const names = this.#names(lesson);
    const note = this.#core.teach.afterAnswer({
      ...lesson.moment, answerEventId: event.eventId, triedFirst, moreChecks,
    });
    // Asking again means another check, never the one just answered.
    const again = note.askAgain ? (event.topicIds || [])
      .flatMap((t) => this.#checks(lesson, t)).find((q) => q.quiz_id !== event.answer.checkId) : null;
    const lines = note.line ? [this.#tell(note.line, lesson.at, names)] : [];
    const bridge = note.showBridge
      ? (event.topicIds || []).map((t) => names.concept(t)?.remedial_bridge_summary).find(Boolean) : null;
    return {
      lines,
      fold_explanation: note.foldExplanation,
      drop_one_more_check: note.dropOneMoreCheck,
      bridge_md: bridge || null,
      ask_again: Boolean(again),
      ...(again ? { again } : {}),
    };
  }

  /**
   * Answers a check on a topic (a quick check, one more, or a refresher's). It is
   * recorded for the teacher only; the course's records are not touched.
   */
  answerCheck(data = {}) {
    const allowed = ['lecture_id', 'segment_id', 'quiz_id', 'topic_id', 'answer_index', 'confidence', 'refresher_id'];
    return this.#run(data, allowed, ['quiz_id', 'topic_id'], () => {
      const run = Boolean(data.refresher_id);
      if (run) this.#refresherById(data.refresher_id);
      const lesson = this.#lesson(data.lecture_id, data.segment_id);
      const check = this.#checks(lesson, data.topic_id).find((q) => q.quiz_id === data.quiz_id);
      if (!check) throw new ApiError(404, 'unknown_quiz');
      const key = lesson.curriculum.graph.remedialQuestion(data.quiz_id)?.question ||
        lesson.curriculum.lectureIds.map((id) => lesson.curriculum.quizKey(id, data.quiz_id)).find(Boolean);
      const index = data.answer_index;
      if (!Number.isInteger(index) || index < 0 || index >= check.choices.length) throw new ApiError(400, 'invalid_answer');
      if (data.confidence !== undefined && !CONFIDENCE[data.confidence]) throw new ApiError(400, 'invalid_confidence');
      const day = (ms, off) => Math.floor((ms + off * 60_000) / 86_400_000);
      const before = this.#core.readEvents().items.filter((e) => e.answer?.checkId === data.quiz_id &&
        day(Date.parse(e.at), e.utcOffsetMinutes || 0) === day(this.#now(), this.#offset())).length;
      const guess = this.#core.expectedRecall(data.topic_id, this.#now());
      const correct = index === key.answer_index;
      const event = this.#write({
        answer: {
          checkId: data.quiz_id,
          correct,
          ...(data.confidence ? { confidence: CONFIDENCE[data.confidence] } : {}),
          attempt: before + 1,
          // The bridge a run opens with does not make its checks warm; the same
          // check again that day is, since its answer was shown.
          cued: before > 0,
          ...(typeof guess === 'number' ? { expectedRecall: guess } : {}),
        },
      }, lesson.at, [data.topic_id]);
      const out = { correct, correct_index: key.answer_index, explanation: key.explanation || '' };
      if (lesson.paused) return { ...out, lines: [] };
      this.#propose(lesson);
      Object.assign(out, this.#afterAnswer(lesson, event, false, run));
      this.#keepPages(lesson.series, event, null, event.topicIds, run);
      return out;
    });
  }

  nudge(data = {}) {
    return this.#run(data, ['lecture_id', 'kind', 'response', 'text'], ['kind', 'response'], () => {
      if (!NUDGE_KINDS.includes(data.kind) || !RESPONSES.includes(data.response)) throw new ApiError(400, 'invalid_nudge');
      const lesson = this.#lesson(data.lecture_id);
      // One nudge is recorded for a lesson.
      const done = lesson.paused || this.#core.readEvents().items.some((e) => e.nudge &&
        e.context?.courseId === lesson.series && e.context?.lectureId === lesson.lectureId);
      if (!done) {
        this.#write({
          nudge: {
            kind: `NUDGE_KIND_${data.kind.toUpperCase()}`,
            text: text(data.text, 500),
            response: `NUDGE_RESPONSE_${data.response.toUpperCase()}`,
          },
        }, lesson.context);
      }
      return { recorded: !done };
    });
  }

  /** `keep_explaining` is the learner's reply to M1 or M2, and holds for the lesson. */
  declare(data = {}) {
    return this.#run(data, ['area_id', 'level', 'keep_explaining', 'lecture_id'], ['area_id'], () => {
      const context = data.lecture_id ? this.#lesson(data.lecture_id).context : {};
      if (data.keep_explaining === true) {
        this.#write({ told: { lineId: 'M2', areaId: data.area_id, choice: 'keep_explaining' } }, context);
        return { line: null };
      }
      const level = LEVELS[data.level];
      if (!level) throw new ApiError(400, 'invalid_level');
      this.#write({ declared: { areaId: data.area_id, level } }, context);
      const id = this.#core.teach.fluencyReply({ now: this.#now(), level });
      return { line: id ? { id, text: lineText({ id }, {}) } : null };
    });
  }

  refresher(data = {}) {
    return this.#run(data, ['refresher_id', 'action', 'lecture_id'], ['refresher_id', 'action'], () => {
      const status = { done: 'DONE', later: 'SNOOZED', dismiss: 'DISMISSED' }[data.action];
      if (!status) throw new ApiError(400, 'invalid_action');
      const refresher = this.#refresherById(data.refresher_id);
      const lesson = this.#lesson(data.lecture_id);
      if (refresher.status !== `REFRESHER_STATUS_${status}`) {
        this.#mark(refresher, `REFRESHER_STATUS_${status}`, lesson.context);
      }
      if (data.action !== 'done' || lesson.paused) return { lines: [] };
      this.#propose(lesson);
      const line = this.#core.teach.closing({ ...lesson.moment, topicId: refresher.topicId });
      if (!line) return { lines: [] };
      this.#keepPages(lesson.series, { context: lesson.context }, line, [refresher.topicId]);
      return { lines: [this.#tell(line, lesson.context, this.#names(lesson))] };
    });
  }

  /** A note was taken: records it and gives the topics of its place, for the anchor. */
  noteTaken({ record, noteId, anchorId }) {
    const a = record.anchor || {};
    const series = a.series_id || record.scope;
    const course = this.#courseOf(series);
    const segment = course?.curriculum.lecture(a.lecture_id)?.segments.find((s) => s.segment_id === a.segment_id);
    const concepts = unique([...(segment?.concept_ids || []), a.concept_id]);
    const ids = course ? this.#courseTopics(series) : new Map();
    const topicIds = unique(concepts.map((c) => ids.get(c)));
    const context = course && a.lecture_id
      ? { courseId: series, courseCommit: course.commit, lectureId: a.lecture_id, stepId: segment?.segment_id || '' }
      : {};
    this.#write({ noteTaken: { noteId, anchorId } }, context, topicIds);
    this.#flush();
    return topicIds;
  }

  // -- your topics ------------------------------------------------------------

  #courseTitles(topic) {
    return unique((topic?.concepts || []).filter((c) => c.confirmed)
      .map((c) => this.#courseOf(c.courseId)?.curriculum.course.title));
  }

  /** Every topic with evidence, in the words both app and plugin use. */
  #rows(beliefs) {
    const offset = this.#offset();
    const topics = new Map(this.#readTopics().map((t) => [t.topicId, t]));
    const byId = new Map(beliefs.topics.map((b) => [b.topicId, b]));
    const mixUps = new Set(beliefs.mixUps.map((m) => m.topicId));
    const today = Math.floor((this.#now() + offset * 60_000) / 86_400_000);
    const corrected = new Set(this.#core.readEvents().items
      .filter((e) => e.correction && Math.floor((Date.parse(e.at) + (e.utcOffsetMinutes || 0) * 60_000) / 86_400_000) === today)
      .flatMap((e) => e.topicIds || []));
    return this.#core.overview(this.#now(), offset).map((s) => {
      const courses = this.#courseTitles(topics.get(s.topicId));
      const expected = Date.parse(byId.get(s.topicId)?.fading?.expectedBy ?? '');
      return {
        area_id: s.areaId,
        topic_id: s.topicId,
        name: s.name,
        state_words: s.weak ? 'has gone wrong lately' : s.words,
        weak: s.weak,
        mix_up: mixUps.has(s.topicId),
        corrected_today: corrected.has(s.topicId),
        last_used: s.lastUsed,
        expected_text: Number.isFinite(expected)
          ? `refresher around ${expected <= this.#now() ? 'now' : dayWords(expected, offset)}` : null,
        courses: courses.length > 1 ? courses : [],
      };
    });
  }

  #nextTopics() {
    const series = this.#activeSeries();
    if (!series || !this.#courseOf(series)) return [];
    return this.#lesson().lessonTopics;
  }

  /** The waiting refreshers in their three groups, and those done lately. */
  #refreshers() {
    if (this.#settings().paused) return { before_next: [], worth_another_look: [], rest: [], done_lately: [] };
    const list = this.#core.refresherList(this.#nextTopics(), this.#now(), this.#offset());
    const events = this.#core.readEvents().items.filter((e) => e.refresher);
    const cards = (items) => items.map((i) => {
      const last = events.filter((e) => e.refresher.refresherId === i.refresherId)
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.eventId < b.eventId ? -1 : 1)).at(-1);
      return {
        refresher_id: i.refresherId,
        topic_id: i.topicId,
        title: i.topic,
        minutes: Math.max(1, i.minutes || 0),
        note: last?.refresher.note || '',
        last_used: i.lastUsed,
        done_at: last?.refresher.status === 'REFRESHER_STATUS_DONE' ? last.at : null,
      };
    });
    return {
      before_next: cards(list.beforeNext),
      worth_another_look: cards(list.worthAnotherLook),
      rest: cards(list.rest),
      done_lately: cards(list.doneLately),
    };
  }

  refreshers(data = {}) {
    return this.#run(data, [], [], () => {
      if (this.#activeSeries() && this.#courseOf(this.#activeSeries())) this.#propose(this.#lesson());
      return this.#refreshers();
    });
  }

  overview(data = {}) {
    return this.#run(data, [], [], () => {
      const series = this.#activeSeries();
      const lesson = series && this.#courseOf(series) ? this.#lesson() : null;
      if (lesson) this.#propose(lesson);
      const beliefs = this.#core.beliefs(this.#now());
      const titles = this.#areaTitles();
      const subjects = new Map();
      // A subject with a declared level is listed before it has a topic to show.
      for (const a of beliefs.areas) if (a.declared && a.declared !== 'FLUENCY_UNSPECIFIED') subjects.set(a.areaId, []);
      const rows = this.#rows(beliefs);
      for (const { area_id: area, ...row } of rows) {
        if (!subjects.has(area)) subjects.set(area, []);
        subjects.get(area).push(row);
      }
      const seen = new Set(rows.map((r) => r.topic_id));
      const mine = new Set(lesson ? lesson.ids.values() : []);
      const groups = this.#refreshers();
      const waiting = [...groups.before_next, ...groups.worth_another_look, ...groups.rest];
      const about = this.#core.loadPage(ABOUT_ME);
      const words = about?.text.replace(/^---\n[\s\S]*?\n---\n/, '').split('\n')
        .map((l) => l.trim()).find((l) => l && !l.startsWith('#') && !l.startsWith('<!--'));
      return {
        ...this.#settings(),
        about_me: words ? words.slice(0, 160) : null,
        refreshers: { waiting: waiting.length, next: waiting[0]?.title || null },
        subjects: [...subjects.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([areaId, topics]) => {
          const area = beliefs.areas.find((a) => a.areaId === areaId);
          return {
            area_id: areaId,
            title: this.#subject(areaId, titles),
            declared: LEVEL_NAMES[area?.declared] || 'unsaid',
            shown: LEVEL_NAMES[area?.shown] || 'unsaid',
            shown_reason: area ? shownReason(area) : null,
            pace_text: typeof area?.lastingDays === 'number'
              ? `In this subject, what you learn has been lasting about ${timeWords(Math.round(area.lastingDays))}` : null,
            topics,
          };
        }),
        not_started: this.#readTopics().filter((t) => mine.has(t.topicId) && !seen.has(t.topicId))
          .map((t) => ({ topic_id: t.topicId, name: t.name }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    });
  }

  /** What an event was, for "why". */
  #evidence(event) {
    const context = event.context || {};
    const curriculum = context.courseId ? this.#courseOf(context.courseId)?.curriculum : null;
    const kind = ['answer', 'question', 'prediction', 'help', 'exercise', 'declared', 'correction']
      .find((k) => own(event, k)) || 'other';
    const a = event.answer;
    const words = {
      answer: () => curriculum?.lecture(context.lectureId)?.quizzes.find((q) => q.quiz_id === a.checkId)?.prompt ||
        curriculum?.graph.remedialQuestion(a.checkId)?.question.prompt || '',
      question: () => event.question.text,
      prediction: () => event.prediction.text,
      help: () => event.help.kind,
      exercise: () => event.exercise.status,
      declared: () => this.#subject(event.declared.areaId),
      correction: () => event.correction.claim,
    }[kind];
    return {
      event_id: event.eventId,
      at: event.at,
      kind,
      course_id: context.courseId || '',
      lecture_id: context.lectureId || '',
      text: words ? words() || '' : '',
      ...(a ? {
        correct: a.correct === true,
        confidence: a.confidence?.replace('CONFIDENCE_', '').toLowerCase() || null,
        reasoning: a.reasoning || null,
      } : {}),
    };
  }

  /** The page as the screen draws it: the learner's Markdown in runs, and the teacher's sentences with their sources. */
  #blocks(page, title, events) {
    const lines = page.text.replace(/^---\n[\s\S]*?\n---\n/, '').split('\n');
    const notes = new Map();
    for (const line of lines) {
      const m = /^\[\^([^\]]+)\]: event (.+)$/.exec(line.trim());
      if (m) notes.set(m[1], m[2].split(',').map((s) => s.trim()));
    }
    const teachers = this.#core.pageSentences(page.id).filter((s) => s.teacher);
    const blocks = [];
    let run = [];
    let section = '';
    let number = 0;
    let titled = false;
    const flush = () => {
      const markdown = run.join('\n').replace(/^\n+|\n+$/g, '');
      if (markdown.trim()) blocks.push({ kind: 'markdown', markdown });
      run = [];
    };
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^\[\^[^\]]+\]: event /.test(trimmed)) continue;
      if (trimmed.startsWith('<!--')) {
        if (trimmed.includes('both kept')) { flush(); blocks.push({ kind: 'both_kept' }); }
        continue;
      }
      const heading = /^(#+)\s*(.*)$/.exec(trimmed);
      if (heading) {
        section = heading[2];
        // The screen's own title says it.
        if (heading[1] === '#' && !titled && section === title) { titled = true; continue; }
        run.push(line);
        continue;
      }
      let words = trimmed.replace(/^([-*+]|\d+[.)])\s+/, '');
      const labels = [];
      for (let m; (m = /\[\^([^\]]+)\]$/.exec(words));) {
        labels.unshift(m[1]);
        words = words.slice(0, m.index).trimEnd();
      }
      words = words.split(/\s+/).join(' ');
      const at = labels.length ? teachers.findIndex((s) => s.text === words && s.section === section) : -1;
      if (at < 0) { run.push(line); continue; }
      teachers.splice(at, 1);
      flush();
      number += 1;
      const evidence = labels.flatMap((l) => notes.get(l) || []).map((id) => events.get(id)).filter(Boolean)
        .map((e) => this.#evidence(e));
      blocks.push({ kind: 'teacher', sentence: { section, text: words, number, evidence } });
    }
    flush();
    return blocks;
  }

  /** What an editor opens when there is no page yet: as the core would start it. */
  #blankPage(topicId, topic) {
    const held = new Map();
    const erased = this.#files.read('learner_repo/knowledge/erased.jsonl');
    if (erased) held.set('learner_repo/knowledge/erased.jsonl', erased);
    const scratch = createCore({
      read: (p) => held.get(p) ?? null,
      write: (p, body) => held.set(p, body),
      append: (p, more) => held.set(p, (held.get(p) ?? '') + more),
      remove: (p) => held.delete(p),
      list: (folder) => [...held.keys()].filter((p) => p.startsWith(`${folder}/`)),
    });
    try { return scratch.createPage(topicId, topic.name, topic.areaId || ''); } finally { scratch.close(); }
  }

  #topicView(topicId) {
    const about = topicId === ABOUT_ME;
    const topic = this.#readTopics().find((t) => t.topicId === topicId);
    if (!about && !topic) throw new ApiError(404, 'unknown_topic');
    const saved = this.#core.loadPage(topicId);
    const page = saved || (about ? { id: topicId, text: `---\nid: ${ABOUT_ME}\n---\n\n` } : this.#blankPage(topicId, topic));
    const title = about ? 'About you' : topic.name;
    const events = new Map(this.#core.readEvents().items.map((e) => [e.eventId, e]));
    const beliefs = this.#core.beliefs(this.#now());
    const row = about ? null : this.#rows(beliefs).find((r) => r.topic_id === topicId);
    const why = (beliefs.topics.find((b) => b.topicId === topicId)?.reasons || []).map((r) => ({
      text: r.text,
      evidence: (r.eventIds || []).map((id) => events.get(id)).filter(Boolean).map((e) => this.#evidence(e)),
    }));
    const groups = this.#refreshers();
    return {
      topic_id: topicId,
      title,
      area_title: topic ? this.#subject(topic.areaId) : '',
      courses: this.#courseTitles(topic),
      state_words: about ? '' : row?.state_words || 'new here',
      mix_up: row?.mix_up || false,
      last_used: row?.last_used || null,
      expected_text: row?.expected_text || null,
      why,
      refresher: [...groups.before_next, ...groups.worth_another_look, ...groups.rest]
        .find((c) => c.topic_id === topicId) || null,
      exists: Boolean(saved),
      blocks: saved ? this.#blocks(saved, title, events) : [],
      text: page.text,
    };
  }

  topic(data = {}) {
    return this.#run(data, ['topic_id'], ['topic_id'], () => this.#topicView(data.topic_id));
  }

  /** Saves the learner's own edit. `base` is the text the editor opened. */
  savePage(data = {}) {
    return this.#run(data, ['topic_id', 'base', 'text'], ['topic_id', 'text'], () => {
      const { topic_id: id } = data;
      if (id !== ABOUT_ME && !this.#readTopics().some((t) => t.topicId === id)) throw new ApiError(404, 'unknown_topic');
      const base = text(data.base, MAX_PAGE);
      let body = text(data.text, MAX_PAGE);
      // What the editor opened may have been erased since: none of it comes back.
      if (this.#core.mergePages(base, base, base, id) === null || this.#core.mergePages(base, body, body, id) === null) {
        throw new ApiError(409, 'page_erased', { detail: 'this page was erased after you opened it; open it again' });
      }
      const header = /^---\n([\s\S]*?)\n---\n/.exec(body)?.[1].split('\n').map((l) => l.trim()) || [];
      if (!header.includes(`id: ${id}`)) throw new ApiError(400, 'refused', { detail: `the page's id must stay ${id}` });
      const path = `learner_repo/knowledge/wiki/${id === ABOUT_ME ? '' : 'topics/'}${id}.md`;
      const current = this.#files.read(path);
      if (current !== null && current !== base) body = this.#core.mergePages(base, body, current, id) ?? body;
      this.#files.write(path, body);
      this.#core.writeIndex();
      return this.#topicView(id);
    });
  }

  removeSentence(data = {}) {
    return this.#run(data, ['topic_id', 'section', 'text'], ['topic_id', 'text'], () => {
      const page = this.#core.loadPage(data.topic_id);
      if (!page) throw new ApiError(404, 'unknown_page');
      const events = this.#core.readEvents().items;
      const blocks = this.#blocks(page, '', new Map(events.map((e) => [e.eventId, e])));
      let evidence = blocks.find((b) => b.sentence?.text === data.text)?.sentence.evidence.map((e) => e.event_id) || [];
      // The events it came from may be gone; the removal still needs one to cite.
      if (!evidence.length && events.length) evidence = [events.at(-1).eventId];
      this.#core.editPage({
        id: data.topic_id, section: data.section || '', oldText: data.text, newText: '', evidence,
        event: this.#envelope(),
      });
      this.#core.writeIndex();
      return this.#topicView(data.topic_id);
    });
  }

  deletePage(data = {}) {
    return this.#run(data, ['topic_id'], ['topic_id'], () => {
      const id = data.topic_id;
      // Refuses an id that is not a page's.
      this.#core.loadPage(id);
      this.#files.remove(`learner_repo/knowledge/wiki/${id === ABOUT_ME ? '' : 'topics/'}${id}.md`);
      this.#core.writeIndex();
      return { deleted: true };
    });
  }

  /** A sentence a model proposes for one of the lesson's topic pages. The core checks it. */
  proposeSentence(data = {}) {
    return this.#run(data, ['topic_id', 'lecture_id', 'new_text', 'old_text', 'section', 'evidence'], ['topic_id', 'new_text'], () => {
      const lesson = this.#lesson(data.lecture_id);
      if (lesson.paused) throw new ApiError(409, 'paused');
      const evidence = stringList(data.evidence);
      const made = this.#ensurePage(data.topic_id);
      try {
        const event = this.#core.proposeEdit({
          ...lesson.moment,
          id: data.topic_id,
          change: {
            ...(data.section ? { section: text(data.section, 200) } : {}),
            oldText: text(data.old_text, 2000), newText: text(data.new_text, 2000), evidence,
          },
          event: this.#envelope(),
        });
        this.#core.writeIndex();
        return { saved: true, event_id: event.eventId };
      } catch (e) {
        if (made) this.#files.remove(`learner_repo/knowledge/wiki/topics/${data.topic_id}.md`);
        throw e;
      }
    });
  }

  /** "That's not right": the topic starts fresh. */
  correct(data = {}) {
    return this.#run(data, ['topic_id'], ['topic_id'], () => {
      if (!this.#readTopics().some((t) => t.topicId === data.topic_id)) throw new ApiError(404, 'unknown_topic');
      const series = this.#activeSeries();
      this.#write({ correction: { claim: 'start fresh' } }, series ? { courseId: series } : {}, [data.topic_id]);
      return this.#topicView(data.topic_id);
    });
  }

  /** A topic, or everything. Notes, highlights and ink stay. */
  erase(data = {}) {
    return this.#run(data, ['topic_id', 'everything'], [], () => {
      const all = data.everything === true;
      if (all === Boolean(data.topic_id)) throw new ApiError(400, 'invalid_request', { detail: 'give topic_id or everything' });
      const erased = all ? this.#core.eraseAll(this.#now()) : this.#core.eraseTopic(data.topic_id, this.#now());
      if (all) this.#files.remove(RUNS);
      for (const path of [...erased.removedFiles, ...erased.changedFiles]) {
        if (path.startsWith('learner_repo/')) this.#written.add(join(this.#root, path));
      }
      return { erased: true, notes_left: erased.notesLeft.length, history_note: ERASED_NOTE };
    });
  }

  settings(data = {}) {
    return this.#run(data, ['paused', 'suggestions'], [], () => {
      const now = this.#settings();
      for (const k of ['paused', 'suggestions']) {
        if (data[k] === undefined) continue;
        if (typeof data[k] !== 'boolean') throw new ApiError(400, 'invalid_request');
        now[k] = data[k];
      }
      this.#files.write(SETTINGS, JSON.stringify(now));
      return now;
    });
  }

  /**
   * After a sync: journals were merged and numbered again, so they are read
   * from the start (the ids are deterministic), and erased lines that came
   * back are taken off the disk.
   */
  journalsChanged() {
    this.#files.remove(CONVERTED);
    this.sweep();
    this.convert();
    this.#flush();
  }

  /** After a pull: erased lines that came back are taken off the disk. */
  sweep() {
    if (!existsSync(join(this.#root, 'learner_repo', 'knowledge', 'erased.jsonl'))) return;
    const erased = this.#core.sweepErased();
    for (const path of [...erased.removedFiles, ...erased.changedFiles]) {
      if (path.startsWith('learner_repo/')) this.#written.add(join(this.#root, path));
    }
    this.#flush();
  }
}
