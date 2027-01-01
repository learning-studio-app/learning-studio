/**
 * @fileoverview Notes in the form the app writes (`rust/src/teach/notebook.rs`):
 * a Markdown file under `learner_repo/notes/<year>/` tied to its place by an
 * anchor in `notes/anchors/`. Read and written through the core, and shown in
 * the record shape `notes.mjs` uses. An anchor line `A-<note id, lower case>`,
 * even a removal, marks an older JSONL note as copied here.
 */

import { join } from 'node:path';

import { createCore, nodeFiles } from '../vendor/core/index.mjs';

const ANCHORS = 'learner_repo/notes/anchors';
const NOTE_ID = /^N-[0-9a-z]{6,12}-[0-9a-f]{8}$/;
/** The id of a note that has no `N-…` id: its file's name. */
export const FILE_NOTE_ID_RE = /^\d{4}-\d{2}-\d{2}-[A-Za-z0-9_-][A-Za-z0-9_.-]{0,100}$/;
const MAX_QUOTE = 200;
const AROUND = 40;

const anchorIdOf = (noteId) => `A-${noteId.toLowerCase()}`;

/** The id the screens use: the `N-…` id inside the file's name, else the name. */
function shownId(stem) {
  const rest = stem.slice(10);
  const id = rest.startsWith('-n-') ? `N-${rest.slice(3)}` : '';
  return NOTE_ID.test(id) ? id : stem;
}

/** The title is the first heading where the header says so. */
function readParts(labels, raw) {
  const body = raw.replace(/^[\r\n]+/, '').trimEnd();
  if (labels.titled?.[0] === 'yes') {
    const end = body.indexOf('\n');
    const first = (end < 0 ? body : body.slice(0, end)).replace(/\r$/, '');
    if (first.startsWith('# ')) {
      return [first.slice(2).trim(), end < 0 ? '' : body.slice(end + 1).replace(/^[\r\n]+/, '')];
    }
  }
  return ['', body];
}

const heading = (title, body) => `${title ? `# ${title}\n\n` : ''}${body}\n`;

/** Sets or removes header lines, leaving the rest of the header as it was. */
function relabel(header, labels) {
  const lines = header.split(/(?<=\n)/);
  const close = lines.findLastIndex((l) => l.replace(/[\r\n]+$/, '') === '---');
  if (close < 1) return header;
  const eol = header.includes('\r\n') ? '\r\n' : '\n';
  let inner = lines.slice(1, close);
  for (const [key, value] of Object.entries(labels)) {
    const out = [];
    let replacing = false;
    let done = false;
    for (const line of inner) {
      if (!/^[ \t-]/.test(line)) {
        replacing = line.slice(0, line.indexOf(':')).trim() === key;
        if (replacing && !done && value !== null) out.push(`${key}: ${value}${eol}`);
        done ||= replacing;
      }
      if (!replacing) out.push(line);
    }
    if (!done && value !== null) out.push(`${key}: ${value}${eol}`);
    inner = out;
  }
  return [lines[0], ...inner, ...lines.slice(close)].join('');
}

// -- where a step's words are --------------------------------------------------

function strings(value, key, out) {
  if (typeof value === 'string') {
    const body = key === 'body_md' || key === 'notes_md' || key === 'excerpt_md';
    if (body || key.endsWith('_md') || key === 'description' || key === 'caption') out.push([body ? 0 : 1, value]);
  } else if (Array.isArray(value)) {
    for (const v of value) strings(v, key, out);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) strings(v, k, out);
  }
}

/** The words that find a step again: its first line of text, else its title, with what is around them. */
function quoted(segment) {
  const found = [];
  strings(segment.content, '', found);
  found.sort((a, b) => a[0] - b[0]);
  const title = segment.title || '';
  const text = [title, ...found.map((f) => f[1])].join('\n');
  const line = text.slice(title.length).split('\n').map((l) => l.trim()).find((l) => [...l].length > 3) ?? title.trim();
  const quote = [...line].slice(0, MAX_QUOTE).join('');
  const at = Math.max(0, text.indexOf(quote));
  return {
    quote,
    before: [...text.slice(0, at)].slice(-AROUND).join(''),
    after: [...text.slice(at + quote.length)].slice(0, AROUND).join(''),
  };
}

// -- the plugin's own fields ---------------------------------------------------

/** What the anchor says, in the plugin's words. */
function placeOf(anchor) {
  const c = anchor?.context || {};
  if (c.paperId) {
    return { kind: 'paper', paper_id: c.paperId, ...(c.page ? { page: c.page } : {}), ...(anchor.quote ? { quote: anchor.quote } : {}) };
  }
  if (!c.lectureId) return { kind: 'general' };
  return {
    kind: c.stepId ? 'segment' : 'lecture',
    ...(c.courseId && c.courseId !== 'standalone' ? { series_id: c.courseId } : {}),
    lecture_id: c.lectureId,
    ...(c.stepId ? { segment_id: c.stepId } : {}),
  };
}

const same = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** The fields a Markdown note has no place of its own for, as one header line, or none. */
function extras(note, anchor, scope) {
  const out = {};
  if (note.author !== 'human') out.author = note.author;
  for (const key of ['tags', 'linked_proposition_ids', 'linked_gap_ids']) if (note[key]?.length) out[key] = note[key];
  if (note.directed_instruction) out.directed_instruction = note.directed_instruction;
  if (!same(note.anchor || { kind: 'general' }, placeOf(anchor))) out.anchor = note.anchor;
  if (scope !== (anchor?.context?.courseId || 'standalone')) out.scope = scope;
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

export class MarkdownNotes {
  #root;
  #now;
  #courseOf;
  #onTaken;
  #written = [];
  #core = null;
  #files;

  /**
   * @param {{dataRoot: string, now?: function(): number,
   *          courseOf?: function(string): ?{curriculum: Object, commit: string},
   *          onTaken?: function(Object): ?Array<string>}} options `onTaken` records that
   *     a note was taken and gives the topics of its place.
   */
  constructor({ dataRoot, now = Date.now, courseOf = () => null, onTaken = () => [] }) {
    this.#root = dataRoot;
    this.#now = now;
    this.#courseOf = courseOf;
    this.#onTaken = onTaken;
  }

  get core() {
    if (!this.#core) {
      const files = nodeFiles(this.#root);
      const note = (path) => this.#written.push(join(this.#root, path));
      this.#files = {
        read: files.read,
        list: files.list,
        write: (path, body) => { files.write(path, body); note(path); },
        append: (path, lines) => { files.append(path, lines); note(path); },
        remove: (path) => { files.remove(path); note(path); },
      };
      this.#core = createCore(this.#files);
    }
    return this.#core;
  }

  /** The files changed since the last call. */
  takeWritten() {
    return this.#written.splice(0);
  }

  /** Every anchor line's id, removals too, and the live anchors with their sources. */
  #anchors() {
    const core = this.core;
    const marked = new Set();
    const live = [];
    for (const path of this.#files.list(ANCHORS)) {
      const source = path.slice(ANCHORS.length + 1, -'.jsonl'.length);
      if (!path.endsWith('.jsonl') || source.includes('/')) continue;
      for (const line of (this.#files.read(path) ?? '').split('\n')) {
        try {
          const value = JSON.parse(line);
          const id = value.anchorId ?? value.anchor_id;
          if (typeof id === 'string') marked.add(id);
        } catch { /* not a record */ }
      }
      try {
        for (const anchor of core.readAnchors(source).items) live.push({ source, anchor });
      } catch { /* a name the core does not take */ }
    }
    return { marked, live };
  }

  /**
   * Every Markdown note as a record of `notes.mjs`, and `copied`: whether the
   * older line with an id is to be left out.
   */
  read() {
    let notes;
    let anchors;
    try {
      notes = this.core.listNotes();
      anchors = this.#anchors();
    } catch (e) {
      // A file that is not text, or a link out of the folder: the older notes still show.
      return { notes: [], copied: () => false, failed: e };
    }
    const byNote = new Map(anchors.live.filter((a) => a.anchor.noteId).map((a) => [a.anchor.noteId, a]));
    const out = notes.map((note) => this.#record(note, byNote.get(note.id)?.anchor));
    const ids = new Set(out.map((n) => n.note_id));
    return { notes: out, copied: (id) => ids.has(id) || anchors.marked.has(anchorIdOf(id)) };
  }

  #record(note, anchor) {
    const label = (key) => note.labels[key]?.join(', ') ?? null;
    let own = {};
    try { own = JSON.parse(label('plugin') || '{}') || {}; } catch { /* edited by hand */ }
    const [title, body] = readParts(note.labels, note.body);
    const created = label('created') || '';
    const iso = (at) => {
      const ms = Date.parse(at);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
    };
    const course = anchor?.context?.courseId;
    return {
      note_id: shownId(note.id),
      scope: own.scope || course || 'standalone',
      author: own.author || 'human',
      title,
      body_md: body,
      tags: own.tags || [],
      pinned: label('pinned') === 'yes',
      anchor: own.anchor || placeOf(anchor),
      linked_proposition_ids: own.linked_proposition_ids || [],
      linked_gap_ids: own.linked_gap_ids || [],
      directed_instruction: own.directed_instruction || null,
      created_at: iso(created),
      updated_at: iso(label('updated') || created),
    };
  }

  /** The anchor of a lesson, paper or general note, and the file it goes in. */
  #anchorFor(record, noteStem, when) {
    const a = record.anchor || {};
    const series = a.series_id || (record.scope === 'standalone' ? '' : record.scope);
    const anchor = { anchorId: anchorIdOf(record.note_id), noteId: noteStem, ...when };
    if (a.kind === 'paper' && a.paper_id) {
      anchor.context = { paperId: a.paper_id, ...(a.page ? { page: a.page } : {}) };
      if (a.quote) anchor.quote = a.quote;
      return { source: a.paper_id, anchor };
    }
    const lectureId = a.lecture_id || '';
    const course = series && lectureId ? this.#courseOf(series) : null;
    const segment = course?.curriculum.lecture(lectureId)?.segments.find((s) => s.segment_id === a.segment_id);
    anchor.context = {
      courseId: series || 'standalone',
      ...(course?.commit ? { courseCommit: course.commit } : {}),
      ...(lectureId ? { lectureId } : {}),
      ...(a.segment_id && lectureId ? { stepId: a.segment_id } : {}),
    };
    if (course?.commit) anchor.sourceVersion = course.commit;
    if (segment) Object.assign(anchor, quoted(segment));
    const source = anchor.context.courseId;
    return { source: lectureId ? `${source}.${lectureId}` : source, anchor };
  }

  #putAnchor(record, stem, when) {
    const { source, anchor } = this.#anchorFor(record, stem, when);
    try {
      this.core.putAnchor(source, anchor);
    } catch {
      // A lesson or paper id that can't name a file is filed with the series.
      this.core.putAnchor(record.scope, anchor);
    }
    return anchor;
  }

  /** Writes a new note: the file, its anchor, and that it was taken. */
  create(record) {
    // The clock was read once, for the record.
    const now = Date.parse(record.created_at);
    const offset = -new Date(now).getTimezoneOffset();
    const when = { created: new Date(now).toISOString(), utcOffsetMinutes: offset };
    const own = extras(record, this.#anchorFor(record, '', when).anchor, record.scope);
    const note = this.core.createNote({
      slug: record.note_id.toLowerCase(),
      labels: {
        titled: record.title ? 'yes' : 'no',
        updated: record.updated_at,
        ...(record.pinned ? { pinned: 'yes' } : {}),
        ...(own ? { plugin: own } : {}),
      },
      body: heading(record.title, record.body_md),
      now,
      utcOffsetMinutes: offset,
    });
    const { source, anchor } = this.#anchorFor(record, note.id, when);
    // A note was taken; it is never proof of skill. Its topics go on the anchor.
    const topicIds = this.#onTaken({ record, noteId: note.id, anchorId: anchor.anchorId }) || [];
    if (topicIds.length) anchor.topicIds = topicIds;
    try { this.core.putAnchor(source, anchor); } catch { this.core.putAnchor(record.scope, anchor); }
  }

  #find(noteId) {
    return this.core.listNotes().find((n) => shownId(n.id) === noteId) ?? null;
  }

  has(noteId) {
    try { return this.#find(noteId) !== null; } catch { return false; }
  }

  /** The learner's change to their note. Its anchor stays unless the place changed. */
  update(record, previous) {
    const note = this.#find(record.note_id);
    if (!note) return false;
    const held = this.#anchors().live.filter((a) => a.anchor.noteId === note.id);
    const moved = JSON.stringify(record.anchor) !== JSON.stringify(previous.anchor);
    let anchor = held[0]?.anchor;
    if (moved) {
      const when = anchor
        ? { created: anchor.created, utcOffsetMinutes: anchor.utcOffsetMinutes }
        : { created: new Date(this.#now()).toISOString(), utcOffsetMinutes: -new Date(this.#now()).getTimezoneOffset() };
      for (const a of held) this.core.removeAnchor(a.source, a.anchor.anchorId);
      const topicIds = anchor?.topicIds;
      anchor = this.#putAnchor({ ...record, anchor: record.anchor }, note.id, { ...when, ...(topicIds ? { topicIds } : {}) });
    }
    const header = note.text.slice(0, note.text.length - note.body.length);
    const labelled = relabel(header, {
      titled: record.title ? 'yes' : 'no',
      updated: record.updated_at,
      pinned: record.pinned ? 'yes' : null,
      plugin: extras(record, anchor, record.scope),
    });
    this.#files.write(note.path, `${labelled}\n${heading(record.title, record.body_md)}`);
    return true;
  }

  /** Removes the note and its anchors; the removals keep an older line marked. */
  remove(noteId) {
    const note = this.#find(noteId);
    if (!note) return false;
    for (const { source, anchor } of this.#anchors().live) {
      if (anchor.noteId === note.id) this.core.removeAnchor(source, anchor.anchorId);
    }
    this.#files.remove(note.path);
    return true;
  }
}
