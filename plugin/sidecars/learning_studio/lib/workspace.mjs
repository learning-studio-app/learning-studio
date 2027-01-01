/**
 * @fileoverview The Learning Studio workspace: one private Git learner
 * repository, the course series mounted into it as submodules, and the
 * `LearningStudio` service of whichever series is active.
 *
 * On first boot it initialises the learner repository, generates a local bare
 * seed from the course bundled with the plugin and mounts it as a submodule,
 * so everything works offline with no account and no server. Every learning
 * transaction is committed locally; nothing is ever pushed, fetched or pulled
 * unless the learner explicitly asks through the Repo & Series drawer.
 *
 * Without Git the Studio still runs: the bundled course is read in place
 * (clearly reported as a read-only fallback) and learner files are plain files
 * in the same layout, ready to be adopted once Git is available.
 */

import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import { ActivityStore } from './activity.mjs';
import { CatalogService } from './catalog.mjs';
import { CourseAuthor } from './course_author.mjs';
import { CurriculumError, loadCurriculum } from './curriculum_loader.mjs';
import { GitError, GitRepo, isLearnerPath, shellQuote, validateRemoteUrl, validateSeriesId } from './git_repo.mjs';
import { ApiError, validateArtifactProposal } from './inbox_reducer.mjs';
import { Knowledge } from './knowledge.mjs';
import { resolver } from './sync_merge.mjs';
import { NotesStore } from './notes.mjs';
import { PaperReaderStore } from './paper_reader.mjs';
import { PromptOverrideStore } from './prompt_overrides.mjs';
import { PropositionLedger } from './propositions.mjs';
import { SettingsStore } from './settings.mjs';
import {
  ARTIFACT_INBOX_ID_RE, LESSON_ID_RE, SERIES_ID_RE, StorageError, UNHELD_LOCK, WriterLock,
  readInboxFileNoFollow, replayAllPendingTransactions,
} from './storage.mjs';
import { LearningStudio, isValidSupplementalDoc } from './studio.mjs';

const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const field = (d, k) => (own(d, k) ? d[k] : undefined);

function strictKeys(data, allowed) {
  for (const k of Object.keys(data || {})) if (!allowed.includes(k)) throw new ApiError(400, 'unknown_field');
}

/** Only actual lecture directories, never symlinks, files or placeholders. */
export function labFolders(root) {
  if (!root) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^lecture_[0-9]{2}$/.test(entry.name))
        .map((entry) => entry.name).sort();
  } catch { return []; }
}

export class Workspace {
  #dataRoot;
  #bundle;
  #mode;
  #now;
  #lab;
  #log;
  #lock = null;
  #git = null;
  #gitState = 'disabled';
  #core = null;
  #activeId = null;
  #activeSource = 'none';
  #activeFingerprint = null;
  #bootError = null;
  #bundled = undefined;
  #busy = false;
  #catalogOptions;
  #catalog = null;
  #authorOptions;
  #papersOptions;
  #settings = null;
  #author = null;
  #prompts = null;
  #notes = null;
  #papers = null;
  #activity = null;
  #standalonePropositions = null;
  #knowledge = null;
  #courses = new Map();
  #artifactInboxSigs = new Map();

  /**
   * @param {{dataRoot: ?string, bundle?: ?{seriesId: string, curriculumDir: string, mediaDir?: string, labsDir?: string},
   *          mode?: string, now?: function(): number, lab?: ?Object, log?: function(string): void,
   *          useGit?: boolean, catalog?: {bundledFile?: string, fetchImpl?: Function, timeoutMs?: number},
   *          author?: {allowLocalRemotes?: boolean},
   *          papers?: {fetchImpl?: Function, lookupImpl?: ?Function, timeoutMs?: number, pdfTimeoutMs?: number}}} options
   *     `bundle` is optional: when omitted or absent on disk, the workspace
   *     boots with zero bundled courses and loads courses from Git submodules,
   *     a parent catalog, or local authored course drafts.
   */
  constructor({
    dataRoot, bundle = null, mode = 'host', now = Date.now, lab = null, log = () => {},
    useGit = true, catalog = {}, author = {}, papers = {},
  }) {
    this.#dataRoot = typeof dataRoot === 'string' && dataRoot && isAbsolute(dataRoot) ? dataRoot : null;
    this.#catalogOptions = catalog || {};
    this.#authorOptions = author || {};
    this.#papersOptions = papers || {};
    this.#bundle = bundle || null;
    this.#mode = mode;
    this.#now = now;
    this.#lab = lab;
    this.#log = log;
    this.#activeId = this.#hasBundledCourse() ? this.#bundle.seriesId : null;
    let bootError = null;
    if (this.#dataRoot) {
      try {
        mkdirSync(join(this.#dataRoot, 'local'), { recursive: true, mode: 0o700 });
        // One writer per data root: Git bootstrap and all commits happen under it.
        this.#lock = new WriterLock(join(this.#dataRoot, 'local')).acquire();
      } catch (e) {
        bootError = e instanceof StorageError ? e.code : 'unavailable';
        // Never pass `null` on lock failure; every store refuses writes via `{ held: false }`.
        this.#lock = UNHELD_LOCK;
      }
    }
    this.#bootError = bootError;
    if (this.#lock?.held && useGit) this.#bootstrapGit();
    // Replay every pending WAL (including inactive series) before opening or
    // letting recoverUncommitted() commit half-written files to Git.
    if (this.#lock?.held && this.#dataRoot) {
      const { failed } = replayAllPendingTransactions(this.#dataRoot, { lock: this.#lock, now: this.#now });
      for (const sid of failed) this.#log(`[learning-studio] pending txn replay failed: ${sid}`);
    }
    if (this.#lock?.held) this.#activeId = this.#readActive();
    if (this.#mode === 'host' && this.#dataRoot && !process.env.PLUGIN_DATA &&
        process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR && this.#dataRoot === process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
      this.#log('[learning-studio] PLUGIN_DATA is unset; using ANTIGRAVITY_EXECUTABLE_DATA_DIR (agent inbox grant targets ${PLUGIN_DATA})');
    }
    this.#open(this.#activeId, bootError);
    if (this.#gitState === 'ok') this.#git.recoverUncommitted();
  }

  #hasBundledCourse() {
    return Boolean(this.#bundle && this.#bundle.seriesId && this.#bundle.curriculumDir &&
      existsSync(join(this.#bundle.curriculumDir, 'course.json')));
  }

  #bootstrapGit() {
    this.#git = new GitRepo({ dataRoot: this.#dataRoot, log: this.#log, lock: this.#lock });
    if (!this.#git.version) { this.#gitState = 'git_unavailable'; return; }
    try {
      // Never initialise a repository through a symlink out of the data root.
      if (lstatSync(join(this.#dataRoot, 'learner_repo')).isSymbolicLink()) { this.#gitState = 'symlink_escape'; return; }
    } catch { /* does not exist yet */ }
    try {
      this.#git.ensureRepo();
      if (this.#hasBundledCourse()) {
        let version = null;
        try { version = JSON.parse(readFileSync(join(this.#bundle.curriculumDir, 'course.json'), 'utf8')).version; } catch { /* reported by the loader */ }
        this.#git.ensureSeed(this.#bundle.seriesId, { ...this.#bundle, version });
        this.#git.mountSeed(this.#bundle.seriesId);
      }
      this.#gitState = 'ok';
    } catch (e) {
      this.#gitState = e instanceof GitError ? e.code : 'git_failed';
      this.#log(`[learning-studio] git bootstrap: ${this.#gitState}`);
    }
  }

  #activeFile() { return join(this.#dataRoot, 'local', 'active_series.json'); }

  #readActive({ exclude = null } = {}) {
    try {
      const id = JSON.parse(readFileSync(this.#activeFile(), 'utf8')).series_id;
      if (id === null) return null;
      if (typeof id === 'string' && id !== exclude && SERIES_ID_RE.test(id) && this.#mounted(id)) return id;
    } catch { /* default below */ }
    if (this.#hasBundledCourse() && this.#bundle.seriesId !== exclude &&
        (this.#gitState !== 'ok' || this.#mounted(this.#bundle.seriesId))) {
      return this.#bundle.seriesId;
    }
    if (this.#gitState === 'ok') {
      const first = this.#git.seriesList().find((s) => s.committed && s.series_id !== exclude && this.#mounted(s.series_id));
      if (first) return first.series_id;
    }
    const authored = this.#authoredEntries().find((e) => Boolean(e.courseDir) && e.draft.series_id !== exclude);
    if (authored) return authored.draft.series_id;
    return null;
  }

  #authoredDir(id) {
    if (!this.#dataRoot || typeof id !== 'string' || !SERIES_ID_RE.test(id)) return null;
    try { return this.author.courseDir(id); } catch { return null; }
  }

  #authoredEntries() {
    if (!this.#dataRoot) return [];
    try { return this.author.entries(); } catch { return []; }
  }

  #authoredFingerprint(dir) {
    try {
      const c = statSync(join(dir, 'course.json'));
      const g = statSync(join(dir, 'concept_graph.json'));
      return `${c.mtimeMs}:${c.size}|${g.mtimeMs}:${g.size}`;
    } catch { return null; }
  }

  #mounted(id) {
    if (this.#authoredDir(id)) return true;
    return this.#gitState === 'ok' && this.#git.hasCheckout(id) && existsSync(join(this.#git.courseDir(id), 'course.json'));
  }

  #open(id, bootError = null) {
    if (!id) {
      this.#activeId = null;
      this.#activeSource = 'none';
      this.#activeFingerprint = null;
      this.#core = null;
      return null;
    }
    const authoredDir = this.#authoredDir(id);
    const submodule = !authoredDir && this.#gitState === 'ok' && this.#git.hasCheckout(id) &&
      existsSync(join(this.#git.courseDir(id), 'course.json'));
    const hasBundle = this.#hasBundledCourse();
    const fallback = !authoredDir && !submodule && hasBundle && id === this.#bundle.seriesId;
    const courseDir = authoredDir || (submodule ? this.#git.courseDir(id) : fallback ? this.#bundle.curriculumDir : null);
    const mediaDir = authoredDir || submodule ? join(courseDir, 'media') : (this.#bundle ? this.#bundle.mediaDir : null);
    const bundled = hasBundle && id === this.#bundle.seriesId;
    const editable = bundled ? this.#lab : null;
    const root = labFolders(editable?.lab_root).length ? editable.lab_root : null;
    const labDir = (authoredDir || submodule) && labFolders(join(courseDir, 'labs')).length ? join(courseDir, 'labs') :
      bundled ? this.#bundle.labsDir || null : null;
    const courseSource = authoredDir ? 'authored' : submodule ? this.#git.courseSource(id) : fallback ? 'bundled_read_only' : 'missing';
    this.#activeSource = authoredDir ? 'authored' : submodule ? 'submodule' : fallback ? 'bundled' : 'missing';
    this.#activeFingerprint = authoredDir ? this.#authoredFingerprint(authoredDir) : null;
    this.#core = new LearningStudio({
      dataRoot: this.#dataRoot, seriesId: id, curriculumDir: courseDir, mediaDir,
      now: this.#now, mode: this.#mode, lock: this.#lock, bootError,
      activity: this.activity,
      lab: {
        lab_root: root, lab_dir: root ? editable.lab_dir || null : null, course_labs_dir: labDir,
        installed_at: editable?.installed_at || null, available_labs: labFolders(root || labDir),
      },
      hostInfo: {
        git: this.#gitState, bundled_series_id: this.bundledSeriesId,
        course_source: courseSource,
        boot_error: bootError,
        ...(Number.isInteger(Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT)) &&
          Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) > 0
          ? { local_http_port: Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) } : {}),
        ...(this.#mode === 'host' && this.#dataRoot && !process.env.PLUGIN_DATA &&
          process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR && this.#dataRoot === process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
          ? { inbox_grant_mismatch: true } : {}),
      },
      onMaterialized: this.#onMaterialized,
      getPersonaFragment: (role) => this.effectivePersonaFragment(role),
    });
    this.#activeId = id;
    return this.#core;
  }

  /** Host metadata returned when no course series is mounted yet. */
  emptyHostInfo() {
    return {
      git: this.#gitState,
      bundled_series_id: this.bundledSeriesId,
      course_source: 'none',
      boot_error: this.#bootError,
      ...(Number.isInteger(Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT)) &&
        Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) > 0
        ? { local_http_port: Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) } : {}),
      ...(this.#mode === 'host' && this.#dataRoot && !process.env.PLUGIN_DATA &&
        process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR && this.#dataRoot === process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
        ? { inbox_grant_mismatch: true } : {}),
    };
  }

  /** The service of the active course series. */
  studio() {
    if (this.#activeSource === 'authored' && this.#core && (!this.#lock || this.#lock.held)) {
      const dir = this.#authoredDir(this.#activeId);
      const fp = dir ? this.#authoredFingerprint(dir) : null;
      if (dir && fp && fp !== this.#activeFingerprint) {
        try {
          loadCurriculum(dir, { mediaDir: join(dir, 'media') });
          this.#core.close();
          this.#open(this.#activeId);
        } catch { /* keep the last valid view while a draft is mid-edit */ }
      }
    }
    return this.#core;
  }

  get activeSeriesId() { return this.#activeId; }
  get gitState() { return this.#gitState; }
  get dataRoot() { return this.#dataRoot; }
  get mode() { return this.#mode; }
  get hasWriterLock() { return Boolean(this.#lock?.held); }
  get bootError() { return this.#bootError; }
  get inboxDir() { return this.#dataRoot ? join(this.#dataRoot, 'learner_repo', 'inbox') : null; }
  get bundledSeriesId() { return this.#hasBundledCourse() ? this.#bundle.seriesId : null; }

  /**
   * Lazily creates `learner_repo/inbox/` right before issuing a handoff
   * envelope (both course-free and mounted, with or without Git), without
   * touching empty repository bootstrap.
   */
  ensureInboxDir() {
    const dir = this.inboxDir;
    if (!dir || !this.#dataRoot) return dir;
    if (this.#lock && !this.#lock.held) return dir;
    try {
      mkdirSync(this.#dataRoot, { recursive: true, mode: 0o700 });
      const realRoot = realpathSync(this.#dataRoot);
      const repoDir = join(this.#dataRoot, 'learner_repo');
      const repoSt = lstatSync(repoDir, { throwIfNoEntry: false });
      if (repoSt) {
        if (repoSt.isSymbolicLink() || !repoSt.isDirectory()) return null;
      } else {
        mkdirSync(repoDir, { recursive: true, mode: 0o700 });
      }
      const inboxSt = lstatSync(dir, { throwIfNoEntry: false });
      if (inboxSt) {
        if (inboxSt.isSymbolicLink() || !inboxSt.isDirectory()) return null;
      } else {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const rel = relative(realRoot, realpathSync(dir));
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
      return dir;
    } catch {
      return dir;
    }
  }

  /**
   * Course series whose content is available on this machine, for the catalog
   * explorer: mounted submodules, or the bundled course when Git is absent.
   * Read-only; directories are never sent to the browser.
   */
  inventory() {
    let list;
    if (this.#gitState !== 'ok') {
      if (!this.#core || this.#core.diagnostics.curriculum !== 'ok' || !this.#hasBundledCourse()) list = [];
      else list = [{
        series_id: this.#activeId, active: true, mounted: false, source: 'bundled_read_only', sha: null,
        update_available: false, course_dir: this.#bundle.curriculumDir,
      }];
    } else {
      list = this.#git.seriesList().filter((s) => s.committed && this.#git.hasCheckout(s.series_id) &&
        existsSync(join(this.#git.courseDir(s.series_id), 'course.json'))).map((s) => ({
        series_id: s.series_id, active: s.series_id === this.#activeId, mounted: true, source: s.source, sha: s.sha,
        update_available: s.update_available, course_dir: this.#git.courseDir(s.series_id),
      }));
    }
    const authored = this.#authoredEntries();
    if (!authored.length) return list;
    const byId = new Map(list.map((e) => [e.series_id, e]));
    for (const { draft, courseDir, sha } of authored) {
      if (!courseDir) continue;
      byId.set(draft.series_id, {
        series_id: draft.series_id, active: draft.series_id === this.#activeId, mounted: true,
        source: 'authored', sha, update_available: false, course_dir: courseDir,
      });
    }
    return [...byId.values()];
  }

  /** What the teacher knows (see knowledge.mjs). Only the writer opens it. */
  get knowledge() {
    if (!this.#dataRoot || !this.#lock?.held) {
      throw new ApiError(503, 'storage_unavailable', { detail: this.#bootError || 'no_writer' });
    }
    this.#knowledge ??= new Knowledge({
      dataRoot: this.#dataRoot, now: this.#now, log: this.#log,
      activeSeries: () => this.#activeId,
      courseOf: (id) => this.#knowledgeCourse(id),
      onWritten: (paths) => { if (this.#gitState === 'ok') this.#git.commitPaths(paths, 'learner knowledge'); },
    });
    return this.#knowledge;
  }

  /** A mounted series' curriculum, for topics and events, without opening its learner service. */
  #knowledgeCourse(id) {
    const authored = this.#authoredDir(id);
    const submodule = !authored && this.#gitState === 'ok' && this.#git.hasCheckout(id) &&
      existsSync(join(this.#git.courseDir(id), 'course.json'));
    const bundled = !authored && !submodule && this.#hasBundledCourse() && id === this.#bundle.seriesId;
    const dir = authored || (submodule ? this.#git.courseDir(id) : bundled ? this.#bundle.curriculumDir : null);
    if (!dir) return null;
    let stamp;
    try { stamp = statSync(join(dir, 'course.json')).mtimeMs; } catch { return null; }
    const held = this.#courses.get(id);
    if (held && held.dir === dir && held.stamp === stamp) return held;
    let curriculum;
    try { curriculum = loadCurriculum(dir, { mediaDir: join(dir, 'media') }); } catch { return null; }
    let commit = '';
    if (submodule) { try { commit = this.#git.pinOf(id) || ''; } catch { /* unknown */ } }
    const course = { dir, stamp, curriculum, commit };
    this.#courses.set(id, course);
    return course;
  }

  #onMaterialized = (paths, meta) => {
    // A journal line is a record of learning: make its events and commit them with it.
    if (this.#lock?.held && paths.some((p) => p.endsWith('gap_journal.jsonl'))) {
      try {
        this.knowledge.convert();
        paths = [...paths, ...this.knowledge.takeWritten()];
      } catch { /* made on the next knowledge request */ }
    }
    if (this.#gitState !== 'ok') return;
    if (meta && meta.significant) this.#git.commitPaths(paths, meta.label || 'update');
    else this.#git.deferPaths(paths);
  };

  /** Machine-local versioned prompt persona overrides (outside learner_repo; never committed). */
  get prompts() {
    if (!this.#prompts) {
      this.#prompts = new PromptOverrideStore({ dataRoot: this.#dataRoot, lock: this.#lock, now: this.#now });
    }
    return this.#prompts;
  }

  /** Human-taken and LLM-directed study notes (see notes.mjs). */
  get notes() {
    if (!this.#notes) {
      this.#notes = new NotesStore({
        dataRoot: this.#dataRoot, lock: this.#lock, now: this.#now, onMaterialized: this.#onMaterialized,
        courseOf: (id) => this.#knowledgeCourse(id),
        onTaken: (taken) => {
          // The note is saved either way.
          try { return this.knowledge.noteTaken(taken); } catch { return []; }
        },
      });
    }
    return this.#notes;
  }

  /** Research paper reader store (see paper_reader.mjs). */
  get papers() {
    if (!this.#papers) {
      this.#papers = new PaperReaderStore({
        dataRoot: this.#dataRoot,
        lock: this.#lock,
        now: this.#now,
        onMaterialized: this.#onMaterialized,
        log: this.#log,
        ...(this.#papersOptions.fetchImpl ? { fetchImpl: this.#papersOptions.fetchImpl } : {}),
        ...(this.#papersOptions.lookupImpl !== undefined ? { lookupImpl: this.#papersOptions.lookupImpl } : {}),
        ...(this.#papersOptions.timeoutMs !== undefined ? { timeoutMs: this.#papersOptions.timeoutMs } : {}),
        ...(this.#papersOptions.pdfTimeoutMs !== undefined ? { pdfTimeoutMs: this.#papersOptions.pdfTimeoutMs } : {}),
      });
    }
    return this.#papers;
  }

  get activity() {
    if (!this.#activity && this.#dataRoot) {
      this.#activity = new ActivityStore({
        dataRoot: this.#dataRoot,
        lock: this.#lock,
        now: this.#now,
      });
    }
    return this.#activity;
  }

  /** Standalone (course-independent) proposition ledger (see propositions.mjs). */
  get standalonePropositions() {
    if (!this.#standalonePropositions) {
      this.#standalonePropositions = new PropositionLedger({
        dataRoot: this.#dataRoot, seriesId: null, lock: this.#lock, now: this.#now,
        onMaterialized: this.#onMaterialized,
      });
    }
    return this.#standalonePropositions;
  }

  /** Returns the learner's active custom persona override for `role`, or '' when using the default. */
  effectivePersonaFragment(role) {
    try {
      const rec = this.prompts.get(role);
      return rec && rec.is_custom ? rec.effective_text : '';
    } catch {
      return '';
    }
  }

  /**
   * Compact learner context snapshot shared across notes and paper-reader
   * prompts. Safe whether a course series is mounted or `no_course_mounted`.
   */
  learnerContext() {
    const s = this.studio();
    if (!s || s.diagnostics.curriculum !== 'ok' || s.diagnostics.storage !== 'ok') {
      let propositions = [];
      try { propositions = this.standalonePropositions.list(); } catch { propositions = []; }
      return {
        series_id: null,
        course_title: null,
        active_lecture_id: null,
        learning_tier: null,
        open_gaps: [],
        concept_mastery: {},
        propositions,
      };
    }
    try {
      const course = s.course();
      const state = course.learner_state || {};
      const activeLectureId = state.current?.lecture_id || null;
      let learningTier = null;
      if (activeLectureId && Array.isArray(course.roadmap)) {
        const hit = course.roadmap.find((l) => l.lecture_id === activeLectureId);
        if (hit && Number.isFinite(hit.expected_tier)) learningTier = hit.expected_tier;
      }
      if (learningTier === null && Array.isArray(course.roadmap) && course.roadmap.length) {
        const first = course.roadmap[0];
        if (first && Number.isFinite(first.expected_tier)) learningTier = first.expected_tier;
      }
      const openGaps = Array.isArray(state.gaps)
        ? state.gaps.filter((g) => g && (g.status === 'open' || g.status === 'remediating'))
        : [];
      let propositions = [];
      try { propositions = s.listPropositions({}).propositions || []; } catch { propositions = []; }
      return {
        series_id: course.series_id,
        course_title: course.course?.title || null,
        active_lecture_id: activeLectureId,
        learning_tier: learningTier,
        open_gaps: openGaps,
        concept_mastery: state.concept_mastery || {},
        propositions,
      };
    } catch {
      return {
        series_id: this.#activeId,
        course_title: null,
        active_lecture_id: null,
        learning_tier: null,
        open_gaps: [],
        concept_mastery: {},
        propositions: [],
      };
    }
  }

  /** Machine-local settings store (see settings.mjs). */
  get settings() {
    if (!this.#settings) {
      this.#settings = new SettingsStore({ dataRoot: this.#dataRoot, lock: this.#lock });
    }
    return this.#settings;
  }

  /** Local course authoring & evolution engine (see course_author.mjs). */
  get author() {
    if (!this.#author) {
      this.#author = new CourseAuthor({
        dataRoot: this.#dataRoot,
        settings: this.settings,
        lock: this.#lock,
        now: this.#now,
        mode: this.#mode,
        log: this.#log,
        allowLocalRemotes: this.#authorOptions.allowLocalRemotes === true,
        getPersonaFragment: (role) => this.effectivePersonaFragment(role),
        hasSeries: (id) => {
          if (this.#gitState === 'ok' && this.#git.seriesList().some((s) => s.series_id === id && s.committed)) return true;
          return this.#hasBundledCourse() && id === this.#bundle.seriesId && this.#gitState !== 'ok';
        },
        resolveBaseCourse: (id) => {
          if (this.#gitState === 'ok') {
            const entry = this.#git.seriesList().find((s) => s.series_id === id && s.committed);
            if (entry && this.#git.hasCheckout(id)) {
              return {
                courseDir: this.#git.courseDir(id),
                upstreamUrl: entry.source === 'remote' ? entry.git_url : null,
                hasGit: true,
              };
            }
          }
          if (this.#hasBundledCourse() && id === this.#bundle.seriesId) {
            return { courseDir: this.#bundle.curriculumDir, upstreamUrl: null, hasGit: false };
          }
          return null;
        },
        onRegistered: (id, { switchTo = false, reloadIfActive = false } = {}) => {
          if (switchTo) {
            this.#switchTo(id);
          } else if (reloadIfActive && this.#activeId === id && this.#core) {
            this.#core.close();
            this.#open(id);
          }
        },
      });
    }
    return this.#author;
  }

  /** The parent course catalog and concept-graph explorer (see catalog.mjs). */
  get catalog() {
    if (!this.#catalog) {
      this.#catalog = new CatalogService({ workspace: this, now: this.#now, log: this.#log, ...this.#catalogOptions });
    }
    return this.#catalog;
  }
  get diagnostics() {
    if (!this.#core) {
      return {
        mode: this.#mode,
        curriculum: 'no_course_mounted',
        storage: this.#lock?.held ? 'ok' : (this.#dataRoot ? 'unavailable' : 'memory'),
        git: this.#gitState,
        series_id: null,
        lectures: 0,
        concepts: 0,
        version: 0,
      };
    }
    return { ...this.#core.diagnostics, git: this.#gitState, series_id: this.#activeId };
  }

  /** Media that ships inside the plugin bundle (the only media public GET may serve). */
  bundledMedia(data) {
    if (!this.#hasBundledCourse()) return null;
    if (this.#bundled === undefined) {
      try { this.#bundled = loadCurriculum(this.#bundle.curriculumDir, { mediaDir: this.#bundle.mediaDir }); } catch { this.#bundled = null; }
    }
    const file = field(data, 'file');
    return this.#bundled && typeof file === 'string' ? this.#bundled.readMedia(file) : null;
  }

  close() {
    if (this.#core) this.#core.close();
    if (this.#git && this.#gitState === 'ok') this.#git.close();
    if (this.#lock?.held) this.#lock.release();
    this.#lock = this.#dataRoot ? UNHELD_LOCK : null;
  }

  #artifactDeliveryLedgerPath() {
    return this.#dataRoot ? join(this.#dataRoot, 'local', 'artifact_deliveries.json') : null;
  }

  #readArtifactDeliveries() {
    const file = this.#artifactDeliveryLedgerPath();
    if (!file) return {};
    try {
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) return {};
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  #writeArtifactDeliveries(map) {
    const file = this.#artifactDeliveryLedgerPath();
    if (!file || !this.#dataRoot || (this.#lock && !this.#lock.held)) return;
    try {
      const localDir = join(this.#dataRoot, 'local');
      mkdirSync(localDir, { recursive: true, mode: 0o700 });
      const keys = Object.keys(map);
      if (keys.length > 1000) {
        for (const k of keys.slice(0, keys.length - 1000)) delete map[k];
      }
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(map)}\n`, { mode: 0o600 });
      renameSync(tmp, file);
    } catch { /* best effort persistence */ }
  }

  /**
   * Reconciles inbox artifact proposals (`inbox/PP-*.json`, `inbox/PC-*.json`,
   * `inbox/N-*.json`) under the single writer lock, including when no course is
   * mounted. Preflight-validates every item before writing any item and
   * records processed delivery IDs for idempotency. Never deletes unknown or
   * invalid files.
   */
  reconcileArtifactInbox() {
    if (!this.#dataRoot || !this.#lock?.held) return 0;
    const inboxDir = this.inboxDir;
    let names;
    try {
      const st = lstatSync(inboxDir, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isDirectory()) return 0;
      names = readdirSync(inboxDir).sort();
    } catch {
      return 0;
    }
    let deliveries = null;
    const getDeliveries = () => (deliveries ??= this.#readArtifactDeliveries());
    let applied = 0;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!ARTIFACT_INBOX_ID_RE.test(id)) continue;
      const file = join(inboxDir, name);
      const r = readInboxFileNoFollow(file, { now: this.#now });
      if (r.status === 'absent' || r.status === 'incomplete') continue;
      if (this.#artifactInboxSigs.get(id) === r.sig) continue;

      const kind = id.startsWith('PP-') ? 'paper_probe' : id.startsWith('PC-') ? 'paper_code' : 'note';
      const hintPaperId = r.status === 'ok' && r.value && typeof r.value === 'object' ? r.value.paper_id : null;
      let targetPaperId = null;
      let targetNote = null;
      if (kind === 'paper_probe') {
        targetPaperId = this.papers.findProbePaper(id, hintPaperId);
        if (!targetPaperId) continue;
      } else if (kind === 'paper_code') {
        const req = this.papers.getScaffoldRequest(id);
        if (!req) continue;
        targetPaperId = req.paper_id;
        if (hintPaperId && hintPaperId !== targetPaperId) {
          this.#artifactInboxSigs.set(id, r.sig);
          continue;
        }
      } else {
        targetNote = this.notes.get(id);
        if (!targetNote) continue;
      }

      const fail = (errors) => {
        this.#artifactInboxSigs.set(id, r.sig);
        if (kind === 'paper_probe' && targetPaperId) {
          try {
            this.papers.setProbeDelivery(targetPaperId, id, { status: 'error', errors, sig: r.sig });
          } catch { /* ignore */ }
        }
      };

      if (r.status === 'invalid') {
        fail([{ code: r.error, path: '$' }]);
        continue;
      }
      const v = validateArtifactProposal(r.value, { kind, targetId: id });
      if (!v.ok) {
        fail(v.errors);
        continue;
      }
      const p = v.proposal;
      const paperId = targetPaperId || p.paper_id || null;
      if ((p.sections.length > 0 || p.code.length > 0) && !paperId) {
        fail([{ code: 'paper_id_required', path: '$.paper_id' }]);
        continue;
      }

      // Idempotent delivery dedupe: if this delivery ID (or inbox envelope ID
      // with the same payload / already-completed delivery) was already applied,
      // remove the duplicate file without re-applying mutations.
      const ledger = getDeliveries();
      const deliveryKey = p.delivery_id ? `delivery:${p.delivery_id}` : `envelope:${id}`;
      if (own(ledger, deliveryKey) || (p.delivery_id && own(ledger, `envelope:${id}`) && ledger[`envelope:${id}`].sig === r.sig)) {
        this.#artifactInboxSigs.delete(id);
        const fst = lstatSync(file, { throwIfNoEntry: false });
        if (fst && !fst.isSymbolicLink() && fst.isFile()) {
          try { unlinkSync(file); } catch { /* already gone */ }
        }
        continue;
      }

      try {
        // --- PREFLIGHT: validate EVERY item in the batch BEFORE writing ANY item ---
        let preparedSections = null;
        if (paperId && p.sections.length > 0) {
          preparedSections = this.papers.prepareUpdateSections(paperId, p.sections);
        }

        const preparedCode = [];
        if (paperId && p.code.length > 0) {
          const seenNewFiles = new Set();
          for (const item of p.code) {
            const payload = { ...item, paper_id: paperId };
            const res = this.papers.prepareSaveCode(payload, { pendingNewCount: seenNewFiles.size });
            if (!res.isOverwrite) seenNewFiles.add(res.filename);
            preparedCode.push(payload);
          }
        }

        const preparedNotes = [];
        const newCountByScope = new Map();
        for (const item of p.notes) {
          const notePayload = { ...item };
          delete notePayload.direct_to_llm;
          if (!notePayload.author) notePayload.author = 'llm';
          if (notePayload.note_id) {
            this.notes.prepareUpdate(notePayload, { preserveAuthor: true });
            preparedNotes.push({ mode: 'update', payload: notePayload });
          } else {
            if (!notePayload.scope) notePayload.scope = p.scope || targetNote?.scope || 'standalone';
            const pendingCount = newCountByScope.get(notePayload.scope) || 0;
            const { scope: resolvedScope } = this.notes.prepareCreate(notePayload, {}, { pendingCount });
            newCountByScope.set(resolvedScope, pendingCount + 1);
            preparedNotes.push({ mode: 'create', payload: notePayload });
          }
        }

        const activeStudio = this.studio();
        const useStudioLedger = Boolean(
          activeStudio && activeStudio.diagnostics.curriculum === 'ok' && activeStudio.diagnostics.storage === 'ok',
        );
        const defaultOrigin = kind === 'note' ? 'note' : 'paper';
        const preparedProps = [];
        for (const rawProp of p.propositions) {
          const propObj = { ...rawProp };
          if (paperId && (!propObj.provenance || !propObj.provenance.paper_id)) {
            propObj.provenance = { ...(propObj.provenance || {}), paper_id: paperId };
          }
          if (kind === 'note' && (!propObj.provenance || !propObj.provenance.note_id)) {
            propObj.provenance = { ...(propObj.provenance || {}), note_id: id };
          }
          const origin = propObj.origin || defaultOrigin;
          if (useStudioLedger) {
            activeStudio.prepareUpsertProposition({ proposition: propObj, origin });
            preparedProps.push({ target: 'studio', raw: propObj, origin });
          } else {
            this.standalonePropositions.prepareUpsert(propObj, origin);
            preparedProps.push({ target: 'standalone', raw: propObj, origin });
          }
        }

        // --- COMMIT: every item passed preflight validation ---
        let touchedPaper = false;
        let touchedNotes = false;

        if (preparedSections !== null) {
          this.papers.update({ paper_id: paperId, sections: preparedSections });
          touchedPaper = true;
        }

        for (const payload of preparedCode) {
          this.papers.saveCode(payload);
          touchedPaper = true;
        }

        for (const entry of preparedNotes) {
          if (entry.mode === 'update') {
            this.notes.update(entry.payload, { preserveAuthor: true });
          } else {
            this.notes.create(entry.payload);
          }
          touchedNotes = true;
        }

        for (const entry of preparedProps) {
          if (entry.target === 'studio') {
            activeStudio.upsertProposition({ proposition: entry.raw, origin: entry.origin });
          } else {
            this.standalonePropositions.upsert(entry.raw, entry.origin);
          }
        }

        if (kind === 'paper_probe' && targetPaperId) {
          this.papers.setProbeDelivery(targetPaperId, id, {
            status: 'applied',
            sig: r.sig,
            answerSummary: p.answer_summary,
          });
        } else if (kind === 'paper_code') {
          this.papers.completeScaffoldRequest(id);
          if (!touchedPaper) this.papers.bumpRevision();
        } else if (kind === 'note' && !touchedNotes) {
          this.notes.bumpRevision();
        }

        const stamp = new Date(this.#now()).toISOString();
        ledger[deliveryKey] = { sig: r.sig, applied_at: stamp };
        if (deliveryKey !== `envelope:${id}`) {
          ledger[`envelope:${id}`] = { sig: r.sig, applied_at: stamp };
        }
        this.#writeArtifactDeliveries(ledger);

        this.#artifactInboxSigs.delete(id);
        const fst = lstatSync(file, { throwIfNoEntry: false });
        if (fst && !fst.isSymbolicLink() && fst.isFile()) {
          try { unlinkSync(file); } catch { /* already gone */ }
        }
        applied += 1;
      } catch (e) {
        const errCode = e instanceof ApiError ? e.code : 'apply_failed';
        fail([{ code: errCode, path: '$' }]);
      }
    }
    return applied;
  }

  // -- Repo & Series API (all return Status) -----------------------------------

  /** The Git routes are exposed through this object by routes.mjs. */
  get repo() {
    return {
      status: () => this.status(),
      addSeries: (d) => this.#exclusive(() => this.#addSeries(d)),
      removeSeries: (d) => this.#exclusive(() => this.#removeSeries(d)),
      selectSeries: (d) => this.#selectSeries(d),
      updateSeries: (d) => this.#exclusive(() => this.#updateSeries(d)),
      setRemote: (d) => this.#setRemote(d),
      sync: (d) => this.#exclusive(() => this.#sync(d)),
    };
  }

  #mergeAuthoredSeries(series) {
    const authored = this.#authoredEntries();
    if (!authored.length) return series;
    const out = series.map((s) => ({ ...s }));
    for (const { draft, sha } of authored) {
      const idx = out.findIndex((s) => s.series_id === draft.series_id);
      if (idx >= 0) {
        const existing = out[idx];
        out[idx] = {
          ...existing,
          authored: true,
          source: 'authored',
          sha: sha || existing.sha,
          checkout_sha: sha || existing.checkout_sha,
          branch: draft.branch,
          authoring_mode: draft.mode,
          authoring_stage: draft.stage,
          remotes: { ...draft.remotes },
          base_source: existing.source,
          base_sha: existing.sha,
        };
      } else {
        out.push({
          series_id: draft.series_id,
          git_url: draft.remotes.origin || 'local authored draft',
          source: 'authored',
          authored: true,
          sha,
          checkout_sha: sha,
          committed: Boolean(sha),
          update_available: false,
          branch: draft.branch,
          authoring_mode: draft.mode,
          authoring_stage: draft.stage,
          remotes: { ...draft.remotes },
        });
      }
    }
    return out;
  }

  status(extra = {}) {
    if (this.#gitState !== 'ok') {
      const base = this.#hasBundledCourse() ? [{
        series_id: this.#bundle.seriesId, git_url: 'bundled (read-only fallback)', source: 'bundled', sha: null,
        checkout_sha: null, committed: false, update_available: false,
      }] : [];
      return {
        repo_path: null, branch: null, remote: null, active_series_id: this.#activeId,
        series: this.#mergeAuthoredSeries(base),
        commits: [], dirty: false,
        git: { available: Boolean(this.#git && this.#git.version), version: this.#git ? this.#git.version : null, state: this.#gitState },
        ...extra,
      };
    }
    const st = this.#git.status(this.#activeId);
    st.series = this.#mergeAuthoredSeries(st.series);
    st.git.state = 'ok';
    st.version = this.#core ? this.#core.diagnostics.version : 0;
    return { ...st, ...extra };
  }

  #requireGit() {
    if (!this.#lock?.held && this.#gitState === 'ok') throw new ApiError(503, 'storage_unavailable', { detail: 'not_writer' });
    if (this.#gitState === 'git_index_locked') {
      throw new ApiError(409, 'git_index_locked', {
        detail: 'Git index is locked (.git/index.lock). Wait for any external Git command to finish, or remove .git/index.lock manually if no Git process is running.',
      });
    }
    if (this.#gitState !== 'ok') throw new ApiError(503, this.#gitState === 'git_unavailable' ? 'git_unavailable' : 'repo_unavailable', { detail: this.#gitState });
  }

  async #exclusive(fn) {
    this.#requireGit();
    if (this.#busy) throw new ApiError(409, 'repo_busy');
    this.#busy = true;
    try {
      return await fn();
    } catch (e) {
      throw this.#mapError(e);
    } finally {
      this.#busy = false;
    }
  }

  /** Git and curriculum failures become structured, non-leaky API errors. */
  #mapError(e, operation = null, manual = null) {
    if (e instanceof ApiError) {
      if ((e.code === 'course_checkout_missing' || e.code === 'course_rollback_failed' || e.code === 'course_pin_unavailable') &&
          !e.extra?.manual_commands && manual) {
        return new ApiError(e.status, e.code, { ...(e.extra || {}), manual_commands: manual });
      }
      return e;
    }
    if (e instanceof CurriculumError) return new ApiError(422, 'invalid_course', { detail: e.code });
    if (e instanceof GitError) {
      const extra = { ...(operation ? { operation } : {}), ...(manual ? { manual_commands: manual } : {}) };
      if (e.code === 'merge_in_progress') return new ApiError(409, 'merge_in_progress', extra);
      if (e.code === 'git_index_locked') {
        return new ApiError(409, 'git_index_locked', { ...extra, ...(e.detail ? { detail: e.detail } : {}) });
      }
      if (e.kind === 'sandbox') return new ApiError(403, 'sandbox_network_blocked', extra);
      if (e.kind === 'network') {
        // Distinguish explicit sandbox denials from DNS/TLS/offline/connection
        // failures; in host mode note that the sandbox is one possible cause.
        return new ApiError(502, 'network_unavailable', {
          ...extra,
          ...(e.detail ? { detail: e.detail } : {}),
          ...(this.#mode === 'host' ? { may_be_sandbox: true } : {}),
        });
      }
      if (e.kind === 'auth') return new ApiError(401, 'auth_required', extra);
      if (e.kind === 'remote') return new ApiError(404, 'remote_not_found', extra);
      if (e.kind === 'conflict') return new ApiError(409, 'diverged', extra);
      if (e.code === 'git_unavailable') return new ApiError(503, 'git_unavailable');
      return new ApiError(500, 'git_failed', extra);
    }
    return e;
  }

  #validateCourse = (dir) => {
    loadCurriculum(dir, { mediaDir: join(dir, 'media') });
  };

  #switchTo(id) {
    if (this.#lock && !this.#lock.held) throw new ApiError(503, 'storage_unavailable', { detail: 'not_writer' });
    const previous = this.#activeId;
    if (this.#gitState === 'ok') this.#git.flush('Progress checkpoint');
    if (this.#core) this.#core.close();
    if (id === null) {
      this.#open(null);
      if (this.#dataRoot) {
        mkdirSync(join(this.#dataRoot, 'local'), { recursive: true, mode: 0o700 });
        writeFileSync(this.#activeFile(), JSON.stringify({ series_id: null }), { mode: 0o600 });
      }
      return;
    }
    this.#open(id);
    if (this.#core.diagnostics.curriculum !== 'ok') {
      const detail = this.#core.diagnostics.curriculum;
      this.#core.close();
      this.#open(previous);
      throw new ApiError(422, 'invalid_course', { detail });
    }
    // The selection is local runtime state, not part of the learner's history.
    if (this.#dataRoot) {
      mkdirSync(join(this.#dataRoot, 'local'), { recursive: true, mode: 0o700 });
      writeFileSync(this.#activeFile(), JSON.stringify({ series_id: id }), { mode: 0o600 });
    }
  }

  #selectSeries(data) {
    strictKeys(data, ['series_id']);
    const id = validateSeriesId(field(data, 'series_id'));
    const isAuthored = Boolean(this.#authoredDir(id));
    const isBundledSwitchBack = !isAuthored && this.#activeSource === 'authored' &&
      this.#gitState !== 'ok' && this.#hasBundledCourse() && id === this.#bundle.seriesId;
    if (!isAuthored && !isBundledSwitchBack) this.#requireGit();
    else if (this.#lock && !this.#lock.held) throw new ApiError(503, 'storage_unavailable', { detail: 'not_writer' });
    if (this.#busy) throw new ApiError(409, 'repo_busy');
    if (!isAuthored && !isBundledSwitchBack) {
      if (!this.#git.seriesList().some((s) => s.series_id === id && s.committed)) throw new ApiError(404, 'unknown_series');
      if (!this.#mounted(id)) {
        const mod = this.#git.seriesList().find((s) => s.series_id === id);
        throw new ApiError(409, 'course_checkout_missing', {
          manual_commands: this.#manualPinRecovery(id, mod?.sha || null),
        });
      }
    }
    if (id !== this.#activeId) this.#switchTo(id);
    return this.status();
  }

  #manualPinRecovery(id, sha = null) {
    const repo = `git -C ${shellQuote(this.#git.repoDir)}`;
    const rel = shellQuote(`courses/${id}`);
    const dir = shellQuote(this.#git.courseDir(id));
    return [
      '# Stop the sidecar before restoring the pinned course checkout.',
      `${repo} submodule update --init -- ${rel}`,
      ...(sha ? [`git -C ${dir} checkout --detach ${shellQuote(sha)}`] : []),
      `${repo} submodule status -- ${rel}`,
      '# Restart the sidecar once the checkout matches the recorded pin.',
    ];
  }

  #manualSeries(id, url = null) {
    const repo = `git -C ${shellQuote(this.#git.repoDir)}`;
    const path = shellQuote(`courses/${id}`);
    const dir = shellQuote(this.#git.courseDir(id));
    // Run the installed validators, not code from a downloaded course.
    const script = `import {inspectSeriesTree} from ${JSON.stringify(new URL('./git_repo.mjs', import.meta.url).href)}; ` +
      `import {loadCurriculum} from ${JSON.stringify(new URL('./curriculum_loader.mjs', import.meta.url).href)}; ` +
      `const dir = process.argv[1]; inspectSeriesTree(dir); loadCurriculum(dir, {mediaDir: dir + '/media'});`;
    return [
      '# Stop the sidecar first. Start only with a clean worktree; stop on any failure.',
      `${repo} status --short`,
      url ? `${repo} submodule add -- ${shellQuote(url)} ${path}` : `${repo} submodule update --remote --checkout -- ${path}`,
      `node --input-type=module -e ${shellQuote(script)} ${dir} && ${repo} add -- ${path} && ` +
        `${repo} commit --only -m ${shellQuote(`${url ? 'Mount' : 'Update'} course ${id}`)} -- ${url ? '.gitmodules ' : ''}${path}`,
      '# Check the pin with git submodule status. Restart the sidecar and select the course only after validation and commit.',
    ];
  }

  async #addSeries(data) {
    strictKeys(data, ['series_id', 'git_url', 'local_path']);
    const id = validateSeriesId(field(data, 'series_id'));
    const rawUrl = field(data, 'git_url');
    const rawLocal = field(data, 'local_path');
    const hasUrl = rawUrl !== undefined && rawUrl !== null && rawUrl !== '';
    const hasLocal = rawLocal !== undefined && rawLocal !== null && rawLocal !== '';
    if (hasUrl && hasLocal) throw new ApiError(400, 'invalid_request');
    if (hasLocal) {
      if (this.#mode === 'host') {
        throw new ApiError(403, 'local_path_standalone_only', {
          detail: 'Mounting a local directory is only enabled in standalone or MCP mode.',
        });
      }
      try {
        this.#git.addLocalSeries(id, rawLocal, this.#validateCourse);
      } catch (e) {
        throw this.#mapError(e, 'series_add');
      }
      this.#switchTo(id);
      return this.status();
    }
    const url = validateRemoteUrl(rawUrl);
    try {
      await this.#git.addSeries(id, url, this.#validateCourse);
    } catch (e) {
      throw this.#mapError(e, 'series_add', this.#manualSeries(id, url));
    }
    this.#switchTo(id);
    return this.status();
  }

  #removeSeries(data) {
    strictKeys(data, ['series_id']);
    const id = validateSeriesId(field(data, 'series_id'));
    const wasActive = id === this.#activeId;
    if (wasActive && this.#gitState === 'ok') this.#git.flush('Progress checkpoint');
    if (wasActive && this.#core) {
      this.#core.close();
      this.#core = null;
    }
    try {
      this.#git.removeSeries(id);
    } catch (e) {
      if (wasActive && this.#mounted(id)) this.#open(id);
      throw this.#mapError(e, 'series_remove');
    }
    if (wasActive) {
      const nextId = this.#readActive({ exclude: id });
      this.#switchTo(nextId);
    }
    return this.status({ removed_series_id: id });
  }

  async #updateSeries(data) {
    strictKeys(data, ['series_id']);
    const id = validateSeriesId(field(data, 'series_id'));
    let result;
    try {
      result = await this.#git.updateSeries(id, this.#validateCourse);
    } catch (e) {
      throw this.#mapError(e, 'series_update', this.#manualSeries(id));
    }
    if (result.changed && id === this.#activeId) {
      // Reopen on the new base; overlays re-anchor by segment id and mark
      // vanished anchors as orphaned instead of losing them.
      if (this.#core) this.#core.close();
      this.#open(id);
    }
    return this.status({ update: result });
  }

  #setRemote(data) {
    this.#requireGit();
    if (this.#busy) throw new ApiError(409, 'repo_busy');
    strictKeys(data, ['remote_url', 'replace']);
    const replace = field(data, 'replace');
    if (replace !== undefined && typeof replace !== 'boolean') throw new ApiError(400, 'invalid_replace');
    try {
      this.#git.setRemote(field(data, 'remote_url'), { replace: replace === true });
    } catch (e) {
      throw this.#mapError(e);
    }
    return this.status();
  }

  async #sync(data) {
    strictKeys(data, ['push']);
    const push = field(data, 'push');
    if (typeof push !== 'boolean') throw new ApiError(400, 'invalid_push');
    const repo = `git -C ${shellQuote(this.#git.repoDir)}`;
    const manual = [
      '# Stop the sidecar first. Start only with a clean main branch; stop on any error or conflict.',
      `${repo} status --short --branch`,
      `${repo} fetch --no-recurse-submodules --no-tags origin main && ${repo} diff --raw --no-renames HEAD FETCH_HEAD`,
      '# Continue only after verifying regular (100644) learner state/overlay files. Stop on unexpected paths, modes or pin changes.',
      `${repo} -c submodule.recurse=false merge --ff-only --no-edit FETCH_HEAD`,
    ];
    if (push) manual.push(`${repo} push --recurse-submodules=no origin main`);
    manual.push('# Verify the resulting state and restart the sidecar before making any further progress.');
    // Incoming commits may only carry learner files and course pins.
    const allowed = (name) =>
      (name.startsWith('conversations/') && isLearnerPath(name)) ||
      /^state\/[a-z0-9][a-z0-9_-]{0,63}\/(learner_state\.json|gap_journal\.jsonl|propositions\.jsonl)$/.test(name) ||
      /^overlays\/[a-z0-9][a-z0-9_-]{0,63}\/(L[0-9]{2}\.overlay\.json|course\.overlay\.json)$/.test(name) ||
      /^overlays\/[a-z0-9][a-z0-9_-]{0,63}\/lessons\/SUP-[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{8}\.json$/.test(name) ||
      ((name === 'propositions/standalone.jsonl' || name.startsWith('notes/') || name.startsWith('papers/') ||
        name.startsWith('knowledge/')) && isLearnerPath(name)) ||
      /^courses\/[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || name === '.gitmodules' || name === '.gitignore';
    const active = this.#activeId;
    let result;
    try {
      result = await this.#git.sync({
        push, allowed, validate: this.#validateCourse,
        resolve: resolver({ courseOf: (id) => this.#knowledgeCourse(id)?.curriculum ?? null, nowMs: this.#now() }),
        beforeMerge: () => { this.#requireGit(); if (this.#core) this.#core.close(); },
        validateState: () => {
          const stateRoot = join(this.#git.repoDir, 'state');
          if (!existsSync(stateRoot)) return;
          for (const entry of readdirSync(stateRoot, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.isSymbolicLink() || !SERIES_ID_RE.test(entry.name)) continue;
            const file = join(stateRoot, entry.name, 'learner_state.json');
            const st = lstatSync(file, { throwIfNoEntry: false });
            if (!st) continue;
            if (st.isSymbolicLink() || !st.isFile()) {
              throw new ApiError(409, 'remote_state_corrupt', { detail: 'rolled_back' });
            }
            try {
              const parsed = JSON.parse(readFileSync(file, 'utf8'));
              const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
              const optPlain = (v) => v === undefined || isPlainObj(v);
              const optArr = (v) => v === undefined || Array.isArray(v);
              const validQuestions = isPlainObj(parsed?.questions) || Array.isArray(parsed?.questions);
              if (!isPlainObj(parsed) ||
                  (parsed.schema_version !== undefined && parsed.schema_version !== 1) ||
                  !Number.isInteger(parsed.version) || parsed.version < 0 ||
                  !isPlainObj(parsed.lecture_progress) ||
                  !validQuestions ||
                  !optPlain(parsed.concept_mastery) ||
                  !optPlain(parsed.gaps) ||
                  (parsed.current !== undefined && parsed.current !== null && !isPlainObj(parsed.current)) ||
                  !optPlain(parsed.fsrs_cards) ||
                  !optPlain(parsed.proposition_mastery) ||
                  !optPlain(parsed.counters) ||
                  !optPlain(parsed.requests) ||
                  !optPlain(parsed.attempts) ||
                  !optArr(parsed.review_queue) ||
                  !optArr(parsed.probe_history) ||
                  !optArr(parsed.changes)) {
                throw new Error('shape');
              }
            } catch {
              throw new ApiError(409, 'remote_state_corrupt', { detail: 'rolled_back' });
            }
          }
        },
        afterMerge: (pulledFiles = []) => {
          this.#standalonePropositions = null;
          this.#open(active || this.#readActive());
          // Journals were merged and numbered again: read them from the start.
          try { this.knowledge.journalsChanged(); } catch { /* ignored lines stay ignored */ }
          if (Array.isArray(pulledFiles) && pulledFiles.length > 0) {
            if (pulledFiles.some((f) => f.startsWith('notes/'))) {
              try { this.notes.bumpRevision(); } catch { /* ignore */ }
            }
            if (pulledFiles.some((f) => f.startsWith('papers/'))) {
              try { this.papers.bumpRevision(); } catch { /* ignore */ }
            }
          }
        },
      });
    } catch (e) {
      throw this.#mapError(e, push ? 'pull_push' : 'pull', manual);
    }
    if (result.pulled) {
      const unavailable = this.#unavailableLessons();
      if (unavailable.length) result.unavailable_lessons = unavailable;
    }
    return this.status({ sync: result });
  }

  // Check inactive series too, without opening a second learner service or
  // reconciling its inbox. Only surface IDs; never return file contents.
  #unavailableLessons() {
    const missing = this.#core ? this.#core.unavailableLessons() : [];
    const root = join(this.#git.repoDir, 'overlays');
    if (!existsSync(root)) return missing;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SERIES_ID_RE.test(entry.name) || entry.name === this.#activeId) continue;
      const dir = join(root, entry.name);
      const index = join(dir, 'course.overlay.json');
      if (!existsSync(index)) continue;
      if (!lstatSync(index).isFile()) throw new StorageError('course_overlay_corrupt');
      let lessons;
      try { lessons = JSON.parse(readFileSync(index, 'utf8')).lessons; } catch { /* handled below */ }
      if (!Array.isArray(lessons)) throw new StorageError('course_overlay_corrupt');
      for (const lesson of lessons) {
        const id = lesson?.lesson_id;
        if (typeof id !== 'string' || !LESSON_ID_RE.test(id)) throw new StorageError('course_overlay_corrupt');
        const file = join(dir, 'lessons', `${id}.json`);
        try {
          if (lstatSync(join(dir, 'lessons')).isDirectory() && lstatSync(file).isFile() &&
              lesson.origin && typeof lesson.origin === 'object' && !Array.isArray(lesson.origin) &&
              typeof lesson.origin.stage === 'string' &&
              isValidSupplementalDoc(JSON.parse(readFileSync(file, 'utf8')), id)) continue;
        } catch { /* absent or unreadable */ }
        missing.push(id);
      }
    }
    return missing;
  }
}
