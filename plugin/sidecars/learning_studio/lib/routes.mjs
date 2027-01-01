/**
 * @fileoverview HTTP surface of Learning Studio, registered on any app that
 * offers the Sidecar SDK's `page(path, handler)` / `api(path, handler, method)`
 * interface (the real `SidecarApp`, or the preview host used by tests).
 *
 * GET serves only public package assets: the shell (`/`, `/companion`),
 * `/app.js`, `/styles.css` and allowlisted media when a course series is bundled.
 * Everything that reads or writes learner data, including media of a privately
 * mounted course series, is POST, which the SDK authenticates with the sidecar
 * UI token. Expected failures are mapped to small JSON bodies with stable
 * codes so exception text and incidental internal paths never reach the
 * browser (intentional user-facing paths returned on success or manual
 * recovery, such as `repo_path`, `manual_commands` and
 * `host.lab.{lab_root,lab_dir,course_labs_dir}`, are explicit API fields).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ApiError } from './inbox_reducer.mjs';
import { StorageError } from './storage.mjs';

const JSON_TYPE = 'application/json; charset=utf-8';
const NO_STORE = Object.freeze({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });

export const POST_ROUTES = Object.freeze([
  '/api/course', '/api/lecture', '/api/ask', '/api/quiz/submit', '/api/exercise/update',
  '/api/progress/update', '/api/gaps', '/api/overlay/mutate', '/api/state/version', '/api/media',
  '/api/repo/status', '/api/repo/series/add', '/api/repo/series/remove', '/api/repo/series/select', '/api/repo/series/update',
  '/api/repo/remote', '/api/repo/sync',
  '/api/catalog', '/api/catalog/source', '/api/catalog/graph', '/api/concept-graph',
  '/api/settings/get', '/api/settings/update',
  '/api/author/list', '/api/author/create', '/api/author/comment', '/api/author/approve',
  '/api/author/evolve', '/api/author/remotes', '/api/author/push',
  '/api/fsrs/due', '/api/probe/start', '/api/probe/answer',
  '/api/propositions/list', '/api/propositions/upsert',
  '/api/prompts/list', '/api/prompts/get', '/api/prompts/update', '/api/prompts/revert', '/api/prompts/reset',
  '/api/notes/list', '/api/notes/create', '/api/notes/update', '/api/notes/delete', '/api/notes/repair', '/api/notes/export',
  '/api/papers/list', '/api/papers/get', '/api/papers/open', '/api/papers/upload', '/api/papers/pdf',
  '/api/papers/pdf/ticket',
  '/api/papers/delete', '/api/papers/pdf/delete',
  '/api/papers/update', '/api/papers/probe',
  '/api/papers/code/list', '/api/papers/code/read', '/api/papers/code/save', '/api/papers/code/delete', '/api/papers/code/scaffold',
  '/api/papers/copyright',
  '/api/activity/stats', '/api/activity/ping', '/api/activity/log',
  '/api/knowledge/overview', '/api/knowledge/refreshers', '/api/knowledge/topic', '/api/knowledge/topic/save',
  '/api/knowledge/topic/remove_sentence', '/api/knowledge/topic/delete_page', '/api/knowledge/topic/correct',
  '/api/knowledge/topic/propose', '/api/knowledge/erase', '/api/knowledge/declare', '/api/knowledge/refresher',
  '/api/knowledge/settings', '/api/knowledge/context', '/api/knowledge/lines', '/api/knowledge/check',
  '/api/knowledge/nudge',
]);

const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const field = (d, k) => (own(d, k) ? d[k] : undefined);

function strictKeys(data, allowed) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ApiError(400, 'invalid_request');
  for (const k of Object.keys(data)) {
    if (!allowed.includes(k)) throw new ApiError(400, 'unknown_field');
  }
}

function formatPromptView(view) {
  if (!view || typeof view !== 'object') return view;
  return {
    ...view,
    customized: Boolean(view.is_custom),
    revision: view.current_revision,
  };
}

/**
 * @param {{page: Function, api: Function}} app SidecarApp-compatible router.
 * @param {{studio: function(): Object, repo?: ?Object, catalog?: ?Object,
 *          settings?: ?Object, author?: ?Object,
 *          bundledMedia?: function(Object): ?Object}} provider
 *     `studio()` returns the service of the active course series; `repo` is
 *     the optional Git workspace (see workspace.mjs), `catalog` the optional
 *     parent course catalog and concept-graph explorer (see catalog.mjs),
 *     `settings` the machine-local settings store (see settings.mjs), and
 *     `author` the local course authoring service (see course_author.mjs).
 * @param {{Response: Function, publicDir: string, live?: boolean,
 *          log?: function(string): void}} options `Response` is the response
 *     class of the hosting app (from `sidecar_sdk` in the real host).
 */
export function registerRoutes(app, provider, { Response, publicDir, live = false, log = () => {} }) {
  const cache = new Map();
  const asset = (name) => {
    if (live || !cache.has(name)) cache.set(name, readFileSync(join(publicDir, name), 'utf8'));
    return cache.get(name);
  };

  const json = (payload, status = 200) =>
    new Response(JSON.stringify(payload), { status, contentType: JSON_TYPE, headers: { ...NO_STORE } });

  const failure = (path, e) => {
    if (e instanceof ApiError) return json({ error: e.code, ...(e.extra || {}) }, e.status);
    if (e instanceof StorageError) return json({ error: 'storage_unavailable', detail: e.code }, 503);
    // Never echo exception text: it can contain paths or learner text.
    log(`[learning-studio] ${path} failed: ${e && e.name ? e.name : 'Error'}`);
    return json({ error: 'internal' }, 500);
  };

  const post = (path, handler) => {
    app.api(path, (data) => {
      try {
        const out = handler(data && typeof data === 'object' ? data : {});
        if (out && typeof out.then === 'function') return out.then((v) => json(v), (e) => failure(path, e));
        return json(out);
      } catch (e) {
        return failure(path, e);
      }
    }, 'POST');
  };

  // Both views share one shell; the variant is marked server-side because a
  // remote frame's `location` is not reliable.
  const shell = (view) => () => new Response(
    asset('index.html').replace('data-view="studio"', `data-view="${view}"`),
    { contentType: 'text/html; charset=utf-8', headers: { ...NO_STORE, 'Referrer-Policy': 'strict-origin-when-cross-origin' } });
  app.page('/', shell('studio'));
  app.page('/companion', shell('companion'));

  app.api('/app.js', () => new Response(asset('app.js'), {
    contentType: 'application/javascript; charset=utf-8', headers: { ...NO_STORE },
  }), 'GET');
  app.api('/styles.css', () => new Response(asset('styles.css'), {
    contentType: 'text/css; charset=utf-8', headers: { ...NO_STORE },
  }), 'GET');

  // Local HTTP relay for YouTube embeds when the Studio runs under a non-HTTP
  // opaque origin (e.g. desktop `plugin://` webviews) where Chromium omits the
  // HTTP Referer header and YouTube returns Error 153. Accepts only a validated
  // 11-char video ID and non-negative integer timestamps; serves zero learner
  // data and zero tokens.
  const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const parseSec = (raw) => {
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 86400) return null;
    return n;
  };
  app.api('/yt-embed', (data) => {
    const d = data && typeof data === 'object' ? data : {};
    const id = typeof d.v === 'string' && YT_ID_RE.test(d.v) ? d.v : null;
    if (!id) return new Response('Invalid video id', { status: 400, contentType: 'text/plain; charset=utf-8', headers: { ...NO_STORE } });
    const start = parseSec(d.start) ?? 0;
    const end = parseSec(d.end);
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="referrer" content="strict-origin-when-cross-origin">
  <style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;background:#000;overflow:hidden;display:block;}</style>
</head>
<body>
  <script>
    (() => {
      const YT = 'https://www.youtube-nocookie.com';
      const id = ${JSON.stringify(id)};
      const start = ${start};
      const end = ${end === null ? 'null' : end};
      const params = new URLSearchParams({ rel: '0', playsinline: '1', enablejsapi: '1', autoplay: '1', start: String(start) });
      if (end !== null) params.set('end', String(end));
      if (/^https?:/.test(window.location.origin)) params.set('origin', window.location.origin);
      const f = document.createElement('iframe');
      f.referrerPolicy = 'strict-origin-when-cross-origin';
      f.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      f.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
      f.allowFullscreen = true;
      f.title = 'YouTube video player';
      f.src = YT + '/embed/' + id + '?' + params.toString();
      f.addEventListener('load', () => {
        try { f.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), YT); } catch {}
      });
      window.addEventListener('message', (e) => {
        if (e.origin === YT && e.source === f.contentWindow) {
          let data = e.data;
          if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return; } }
          if (data && data.event === 'infoDelivery' && data.info) {
            try { window.parent.postMessage({ type: 'ls-yt-event', info: { currentTime: data.info.currentTime, playerState: data.info.playerState } }, '*'); } catch {}
          }
          return;
        }
        if (e.source === window.parent && e.data && e.data.type === 'ls-yt-cmd' && e.data.func === 'pauseVideo') {
          try { f.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'pauseVideo', args: [] }), YT); } catch {}
        }
      });
      document.body.appendChild(f);
    })();
  </script>
</body>
</html>`;
    return new Response(html, {
      contentType: 'text/html; charset=utf-8',
      headers: { ...NO_STORE, 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Content-Type-Options': 'nosniff' },
    });
  }, 'GET');

  // Small, allowlisted, fully buffered media. The SDK cannot stream byte
  // ranges, so the client seeks through a Blob URL instead.
  const notFound = () => json({ error: 'not_found' }, 404);
  const mediaResponse = (hit, cacheControl) => {
    if (!hit) return notFound();
    return new Response(hit.buffer, {
      contentType: hit.mime,
      headers: { 'Content-Length': String(hit.buffer.length), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': cacheControl },
    });
  };
  // Public GET: only the reviewed media that ships inside the plugin bundle.
  app.api('/api/media', (data) => {
    try {
      const d = data && typeof data === 'object' ? data : {};
      const hit = provider.bundledMedia ? provider.bundledMedia(d) : provider.studio().media(d);
      return mediaResponse(hit, 'private, max-age=3600');
    } catch {
      return notFound();
    }
  }, 'GET');
  // Authenticated POST: media of the active series (which may be a privately
  // mounted course), fetched by the client into a Blob URL.
  app.api('/api/media', (data) => {
    try {
      const d = data && typeof data === 'object' ? data : {};
      const studio = provider.studio();
      if (!studio) return notFound();
      const series = own(d, 'series_id') ? d.series_id : null;
      if (series !== null && series !== studio.seriesId) return notFound();
      return mediaResponse(studio.media(d), 'no-store');
    } catch {
      return notFound();
    }
  }, 'POST');

  const studio = () => provider.studio();
  const requireStudio = () => {
    const s = studio();
    if (!s) throw new ApiError(409, 'no_course_mounted');
    return s;
  };
  const emptyPropsSummary = () => {
    if (provider.standalonePropositions) {
      try { return provider.standalonePropositions.summary(); } catch { /* fall through */ }
    }
    return {
      total: 0,
      by_status: { verified: 0, tentative: 0, misconception: 0, mastered: 0 },
      misconceptions: 0,
      mastered: 0,
      with_citations: 0,
    };
  };
  const emptyCourse = () => ({
    series_id: null,
    no_course_mounted: true,
    course: null,
    roadmap: [],
    supplemental_lessons: [],
    learner_state: { version: 0, current: null, lecture_progress: {}, concept_mastery: {}, gaps: [], questions: [], attempts: [] },
    fsrs_due_count: 0,
    probe_recommended: false,
    propositions_summary: emptyPropsSummary(),
    host: typeof provider.emptyHostInfo === 'function'
      ? provider.emptyHostInfo()
      : { git: 'disabled', bundled_series_id: null, course_source: 'none', boot_error: null },
    version: 0,
  });
  const reconcileArtifacts = () => {
    if (typeof provider.reconcileArtifactInbox === 'function') {
      try { provider.reconcileArtifactInbox(); } catch { /* ignore */ }
    }
  };
  const inboxDir = () => provider.inboxDir || studio()?.inboxPathHint || null;
  const ensureInboxDir = () => (typeof provider.ensureInboxDir === 'function' ? provider.ensureInboxDir() : inboxDir());
  const activeSeriesId = () => studio()?.seriesId || null;
  const trackAction = (entry) => {
    try {
      if (provider.activity && typeof provider.activity.record === 'function') {
        provider.activity.record(entry);
      }
    } catch { /* never fail a primary API call due to activity logging */ }
  };

  post('/api/course', () => { reconcileArtifacts(); const s = studio(); return s ? s.course() : emptyCourse(); });
  post('/api/lecture', (d) => requireStudio().lecture(d));
  post('/api/ask', (d) => {
    const out = requireStudio().ask(d);
    trackAction({
      type: 'question_ask',
      series_id: activeSeriesId(),
      lecture_id: field(d, 'lecture_id') || null,
      segment_id: (field(d, 'pin') && typeof field(d, 'pin') === 'object' ? field(d, 'pin').segment_id : null) || null,
      label: typeof field(d, 'question_text') === 'string' ? field(d, 'question_text').slice(0, 140) : 'Asked tutor',
      meta: { question_id: out?.question_id || null },
    });
    return out;
  });
  post('/api/quiz/submit', (d) => {
    const out = requireStudio().quizSubmit(d);
    trackAction({
      type: 'quiz_submit',
      series_id: activeSeriesId(),
      lecture_id: field(d, 'lecture_id') || null,
      label: `${field(d, 'quiz_id') || 'Check'} · ${out?.correct ? 'correct' : 'needs review'}`,
      meta: { quiz_id: field(d, 'quiz_id') || null, correct: Boolean(out?.correct) },
    });
    return out;
  });
  post('/api/exercise/update', (d) => {
    const out = requireStudio().exerciseUpdate(d);
    trackAction({
      type: 'exercise_update',
      series_id: activeSeriesId(),
      lecture_id: field(d, 'lecture_id') || null,
      label: `${field(d, 'exercise_id') || 'Exercise'} → ${out?.status || field(d, 'status') || ''}`,
      meta: { exercise_id: field(d, 'exercise_id') || null, status: out?.status || null },
    });
    return out;
  });
  post('/api/progress/update', (d) => {
    const s = requireStudio();
    const lecId = field(d, 'lecture_id') || null;
    const segId = field(d, 'segment_id') || null;
    const prevCourseState = s.diagnostics;
    const out = s.progressUpdate(d);
    const toggledDone = typeof field(d, 'done') === 'boolean' && segId !== null;
    if (out && out.version !== prevCourseState?.version) {
      if (toggledDone) {
        trackAction({
          type: field(d, 'done') ? 'segment_done' : 'segment_undone',
          series_id: activeSeriesId(),
          lecture_id: lecId,
          segment_id: segId,
          label: field(d, 'done') ? `Completed ${segId}` : `Unmarked ${segId}`,
        });
        if (field(d, 'done') && out.status === 'completed') {
          trackAction({
            type: 'lecture_completed',
            series_id: activeSeriesId(),
            lecture_id: lecId,
            label: `Finished lecture ${lecId}`,
          });
        }
      } else if (segId) {
        trackAction({
          type: 'segment_visit',
          series_id: activeSeriesId(),
          lecture_id: lecId,
          segment_id: segId,
          label: `Visited ${segId}`,
        });
      }
    }
    return out;
  });
  post('/api/gaps', (d) => {
    const s = studio();
    if (s) return s.gaps(d);
    let propositions = [];
    if (provider.standalonePropositions) {
      try { propositions = provider.standalonePropositions.list(); } catch { propositions = []; }
    }
    return {
      series_id: null,
      no_course_mounted: true,
      gaps: [],
      roadmap: [],
      supplemental_lessons: [],
      audit: [],
      fsrs_due_count: 0,
      probe_recommended: false,
      propositions_summary: emptyPropsSummary(),
      propositions,
      version: 0,
    };
  });
  post('/api/overlay/mutate', (d) => {
    const out = requireStudio().overlayMutate(d);
    trackAction({
      type: 'overlay_mutate',
      series_id: activeSeriesId(),
      lecture_id: field(d, 'lecture_id') || null,
      label: `Study plan: ${field(d, 'action') || 'updated'}`,
      meta: { action: field(d, 'action') || null },
    });
    return out;
  });
  post('/api/state/version', (d) => {
    reconcileArtifacts();
    const s = studio();
    const base = s ? s.stateVersion(d) : { version: 0, series_id: null, no_course_mounted: true, changes: [], pending_questions: 0 };
    const papersRev = provider.papers ? provider.papers.rev : 0;
    const notesRev = provider.notes ? provider.notes.rev : 0;
    return { ...base, papers_rev: papersRev, notes_rev: notesRev };
  });

  // Git-native learner repository and course series (see workspace.mjs).
  const repo = () => {
    if (!provider.repo) throw new ApiError(503, 'repo_unavailable', { detail: 'git_layer_not_configured' });
    return provider.repo;
  };
  post('/api/repo/status', () => repo().status());
  post('/api/repo/series/add', (d) => repo().addSeries(d));
  post('/api/repo/series/remove', (d) => repo().removeSeries(d));
  post('/api/repo/series/select', (d) => repo().selectSeries(d));
  post('/api/repo/series/update', (d) => repo().updateSeries(d));
  post('/api/repo/remote', (d) => repo().setRemote(d));
  post('/api/repo/sync', (d) => repo().sync(d));

  // Parent course catalog (bundled snapshot or a learner-configured HTTPS
  // catalog.json) and the concept graph of any listed or installed series.
  const catalog = () => {
    if (!provider.catalog) throw new ApiError(503, 'catalog_unavailable', { detail: 'catalog_not_configured' });
    return provider.catalog;
  };
  post('/api/catalog', (d) => catalog().catalog(d));
  post('/api/catalog/source', (d) => catalog().setSource(d));
  const conceptGraph = async (d) => {
    const graph = await catalog().conceptGraph(d);
    if (graph && typeof graph === 'object') {
      const sid = own(d, 'series_id') && typeof d.series_id === 'string' ? d.series_id : graph.series_id;
      let authoring = null;
      if (provider.author) {
        try { authoring = provider.author.getDraft(sid) || null; } catch { authoring = null; }
      }
      return { ...graph, authoring };
    }
    return graph;
  };
  post('/api/concept-graph', conceptGraph);
  post('/api/catalog/graph', conceptGraph);

  // Machine-local user settings (see settings.mjs).
  const settings = () => {
    if (!provider.settings) throw new ApiError(503, 'settings_unavailable', { detail: 'settings_not_configured' });
    return provider.settings;
  };
  post('/api/settings/get', (d) => settings().get(d));
  post('/api/settings/update', (d) => settings().update(d));

  // Local course authoring, graph review, swarm build and evolution (see course_author.mjs).
  const author = () => {
    if (!provider.author) throw new ApiError(503, 'author_unavailable', { detail: 'authoring_not_configured' });
    return provider.author;
  };
  post('/api/author/list', (d) => author().list(d));
  post('/api/author/create', (d) => author().create(d));
  post('/api/author/comment', (d) => author().comment(d));
  post('/api/author/approve', (d) => author().approve(d));
  post('/api/author/evolve', (d) => author().evolve(d));
  post('/api/author/remotes', (d) => author().setRemotes(d));
  post('/api/author/push', (d) => author().push(d));

  // Spaced repetition (FSRS), adaptive diagnostic probe, and cited propositions.
  post('/api/fsrs/due', (d) => requireStudio().fsrsDue(d));
  post('/api/probe/start', (d) => {
    const out = requireStudio().probeStart(d);
    trackAction({
      type: 'probe_start',
      series_id: activeSeriesId(),
      label: 'Started diagnostic probe',
      meta: { session_id: out?.session_id || null },
    });
    return out;
  });
  post('/api/probe/answer', (d) => {
    const out = requireStudio().probeAnswer(d);
    trackAction({
      type: 'probe_answer',
      series_id: activeSeriesId(),
      label: 'Answered diagnostic probe',
      meta: { status: out?.status || null },
    });
    return out;
  });

  const standalonePropositions = () => {
    if (!provider.standalonePropositions) {
      throw new ApiError(503, 'propositions_unavailable', { detail: 'propositions_not_configured' });
    }
    return provider.standalonePropositions;
  };
  post('/api/propositions/list', (d) => {
    reconcileArtifacts();
    const s = studio();
    if (s) return s.listPropositions(d);
    const ledger = standalonePropositions();
    strictKeys(d, ['concept_id', 'status', 'paper_id', 'query', 'origin', 'kind', 'series_id']);
    if (own(d, 'series_id') && d.series_id !== undefined && d.series_id !== null) {
      throw new ApiError(409, 'no_course_mounted');
    }
    return {
      series_id: null,
      propositions: ledger.list({
        concept_id: field(d, 'concept_id'),
        status: field(d, 'status'),
        paper_id: field(d, 'paper_id'),
        query: field(d, 'query'),
        origin: field(d, 'origin'),
        kind: field(d, 'kind'),
      }),
      summary: ledger.summary(),
      version: 0,
    };
  });
  post('/api/propositions/upsert', (d) => {
    const s = studio();
    if (s) return s.upsertProposition(d);
    const ledger = standalonePropositions();
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw new ApiError(400, 'invalid_request');
    if (own(d, 'series_id') && d.series_id !== undefined && d.series_id !== null) {
      throw new ApiError(409, 'no_course_mounted');
    }
    let raw;
    let origin = null;
    if (own(d, 'proposition')) {
      strictKeys(d, ['proposition', 'origin', 'series_id']);
      raw = field(d, 'proposition');
      const o = field(d, 'origin');
      if (o !== undefined && o !== null) origin = o;
    } else {
      const copy = {};
      for (const k of Object.keys(d)) {
        if (k !== 'series_id') copy[k] = d[k];
      }
      raw = copy;
      const o = field(d, 'origin');
      if (o !== undefined && o !== null) origin = o;
    }
    return {
      series_id: null,
      proposition: ledger.upsert(raw, origin),
      summary: ledger.summary(),
      version: 0,
    };
  });

  // Machine-local prompt persona overrides (see prompt_overrides.mjs).
  const prompts = () => {
    if (!provider.prompts) {
      throw new ApiError(503, 'prompts_unavailable', { detail: 'prompts_not_configured' });
    }
    return provider.prompts;
  };
  const learnerContext = () => (typeof provider.learnerContext === 'function' ? provider.learnerContext() : null);
  const effectivePersona = (role) => {
    if (typeof provider.effectivePersonaFragment === 'function') return provider.effectivePersonaFragment(role);
    if (!provider.prompts) return '';
    try {
      const view = provider.prompts.get(role);
      return view && view.is_custom ? view.effective_text : '';
    } catch {
      return '';
    }
  };
  post('/api/prompts/list', (d) => {
    strictKeys(d, []);
    return { roles: prompts().list().map(formatPromptView) };
  });
  post('/api/prompts/get', (d) => {
    strictKeys(d, ['role']);
    return formatPromptView(prompts().get(field(d, 'role')));
  });
  post('/api/prompts/update', (d) => {
    strictKeys(d, ['role', 'text', 'note']);
    const body = { text: field(d, 'text'), ...(own(d, 'note') ? { note: field(d, 'note') } : {}) };
    return formatPromptView(prompts().update(field(d, 'role'), body));
  });
  post('/api/prompts/revert', (d) => {
    strictKeys(d, ['role', 'revision']);
    return formatPromptView(prompts().revert(field(d, 'role'), field(d, 'revision')));
  });
  post('/api/prompts/reset', (d) => {
    strictKeys(d, ['role']);
    return formatPromptView(prompts().reset(field(d, 'role')));
  });

  // What the teacher knows about the learner (see knowledge.mjs).
  const knowledge = (method) => (d) => {
    if (!provider.knowledge) throw new ApiError(503, 'knowledge_unavailable');
    return provider.knowledge[method](d);
  };
  for (const [path, method] of Object.entries({
    overview: 'overview', refreshers: 'refreshers', topic: 'topic', 'topic/save': 'savePage',
    'topic/remove_sentence': 'removeSentence', 'topic/delete_page': 'deletePage', 'topic/correct': 'correct',
    'topic/propose': 'proposeSentence', erase: 'erase', declare: 'declare', refresher: 'refresher',
    settings: 'settings', context: 'context', lines: 'lines', check: 'answerCheck', nudge: 'nudge',
  })) post(`/api/knowledge/${path}`, knowledge(method));

  // Human-taken and LLM-directed study notes (see notes.mjs).
  const notes = () => {
    if (!provider.notes) {
      throw new ApiError(503, 'notes_unavailable', { detail: 'notes_not_configured' });
    }
    return provider.notes;
  };
  post('/api/notes/list', (d) => { reconcileArtifacts(); return notes().list(d); });
  post('/api/notes/create', (d) => {
    const out = notes().create(d, {
      context: learnerContext(),
      personaFragment: effectivePersona('study_notes'),
      agent: field(d, 'agent'),
      inboxDir: inboxDir(),
      ensureInboxDir,
    });
    trackAction({
      type: 'note_create',
      series_id: activeSeriesId(),
      paper_id: out?.note?.paper_id || field(d, 'paper_id') || null,
      label: out?.note?.title || 'Created note',
      meta: { note_id: out?.note?.note_id || null },
    });
    return out;
  });
  post('/api/notes/update', (d) => {
    const out = notes().update(d, {
      context: learnerContext(),
      personaFragment: effectivePersona('study_notes'),
      agent: field(d, 'agent'),
      inboxDir: inboxDir(),
      ensureInboxDir,
    });
    trackAction({
      type: 'note_update',
      series_id: activeSeriesId(),
      paper_id: out?.note?.paper_id || null,
      label: out?.note?.title || 'Updated note',
      meta: { note_id: out?.note?.note_id || field(d, 'note_id') || null },
    });
    return out;
  });
  post('/api/notes/delete', (d) => {
    const out = notes().delete(d);
    trackAction({
      type: 'note_delete',
      series_id: activeSeriesId(),
      label: `Deleted note ${field(d, 'note_id') || ''}`.trim(),
      meta: { note_id: field(d, 'note_id') || null },
    });
    return out;
  });
  post('/api/notes/repair', (d) => notes().repair(d));
  post('/api/notes/export', (d) => notes().exportMarkdown(d));

  // Research paper reader & local PDF binary delivery (strictly authenticated POST).
  const papers = () => {
    if (!provider.papers) {
      throw new ApiError(503, 'papers_unavailable', { detail: 'papers_not_configured' });
    }
    return provider.papers;
  };
  post('/api/papers/list', (d) => { reconcileArtifacts(); return papers().list(d); });
  post('/api/papers/get', (d) => { reconcileArtifacts(); return papers().get(d); });
  post('/api/papers/open', async (d) => {
    const out = await papers().open(d);
    trackAction({
      type: field(d, 'fetch_pdf') === true && out?.fetch_status?.pdf === 'ok' ? 'paper_pdf_fetch' : 'paper_open',
      series_id: field(d, 'series_id') || activeSeriesId(),
      paper_id: out?.paper?.paper_id || null,
      label: out?.paper?.title || out?.paper?.paper_id || 'Opened paper',
      meta: { pdf_status: out?.fetch_status?.pdf || null, pdf_local: Boolean(out?.paper?.pdf_local) },
    });
    return out;
  });
  post('/api/papers/upload', (d) => {
    const out = papers().uploadPdf(d);
    trackAction({
      type: 'paper_pdf_upload',
      series_id: activeSeriesId(),
      paper_id: out?.paper?.paper_id || field(d, 'paper_id') || null,
      label: `Uploaded PDF · ${out?.paper?.title || field(d, 'filename') || 'paper'}`,
      meta: { pdf_bytes: out?.pdf_bytes || null },
    });
    return out;
  });
  post('/api/papers/delete', (d) => {
    const out = papers().delete(d);
    trackAction({
      type: 'paper_delete',
      series_id: activeSeriesId(),
      paper_id: field(d, 'paper_id') || null,
      label: `Deleted paper ${field(d, 'paper_id') || ''}`.trim(),
    });
    return out;
  });
  post('/api/papers/pdf/delete', (d) => {
    const out = papers().deletePdf(d);
    trackAction({
      type: 'paper_pdf_delete',
      series_id: activeSeriesId(),
      paper_id: field(d, 'paper_id') || null,
      label: `Deleted PDF ${field(d, 'paper_id') || ''}`.trim(),
    });
    return out;
  });
  post('/api/papers/pdf/ticket', (d) => papers().issuePdfTicket(d));
  app.api('/api/papers/pdf', (data) => {
    try {
      const d = data && typeof data === 'object' ? data : {};
      const hit = papers().readPdf(d);
      if (!hit) return json({ error: 'pdf_not_found' }, 404);
      return new Response(hit.buffer, {
        contentType: 'application/pdf',
        headers: {
          'Content-Length': String(hit.buffer.length),
          'Content-Disposition': `inline; filename="${hit.filename}"`,
          ...NO_STORE,
        },
      });
    } catch (e) {
      return failure('/api/papers/pdf', e);
    }
  }, 'POST');
  app.api('/api/papers/pdf-view', (data) => {
    try {
      const d = data && typeof data === 'object' ? data : {};
      const hit = papers().resolvePdfTicket(d.ticket);
      if (!hit) return json({ error: 'pdf_not_found' }, 404);
      return new Response(hit.buffer, {
        contentType: 'application/pdf',
        headers: {
          'Content-Length': String(hit.buffer.length),
          'Content-Disposition': `inline; filename="${hit.filename}"`,
          'Referrer-Policy': 'no-referrer',
          ...NO_STORE,
        },
      });
    } catch (e) {
      return failure('/api/papers/pdf-view', e);
    }
  }, 'GET');
  post('/api/papers/update', (d) => {
    const out = papers().update(d);
    if (field(d, 'reading_progress')) {
      const rp = field(d, 'reading_progress');
      trackAction({
        type: 'paper_progress',
        series_id: activeSeriesId(),
        paper_id: out?.paper?.paper_id || field(d, 'paper_id') || null,
        label: out?.paper?.title || 'Updated paper progress',
        meta: { status: rp?.status || null, page: rp?.current_page || null },
      });
    }
    return out;
  });
  post('/api/papers/probe', (d) => {
    const out = papers().probe(d, {
      learnerContext: learnerContext(),
      personaFragment: effectivePersona('paper_reader'),
      inboxDir: ensureInboxDir(),
    });
    trackAction({
      type: 'paper_probe',
      series_id: activeSeriesId(),
      paper_id: out?.paper?.paper_id || field(d, 'paper_id') || null,
      label: `Probed ${out?.paper?.title || field(d, 'paper_id') || 'paper'}`,
      meta: { focus: field(d, 'focus') || 'general' },
    });
    return out;
  });
  post('/api/papers/code/list', (d) => { reconcileArtifacts(); return papers().listCode(d); });
  post('/api/papers/code/read', (d) => papers().readCode(d));
  post('/api/papers/code/save', (d) => {
    const out = papers().saveCode(d);
    trackAction({
      type: 'paper_code_save',
      series_id: activeSeriesId(),
      paper_id: field(d, 'paper_id') || null,
      label: `Saved ${out?.filename || field(d, 'filename') || 'code snippet'}`,
    });
    return out;
  });
  post('/api/papers/code/delete', (d) => papers().deleteCode(d));
  post('/api/papers/code/scaffold', (d) => papers().requestCodeScaffold(d, {
    learnerContext: learnerContext(),
    personaFragment: effectivePersona('paper_reader'),
    inboxDir: ensureInboxDir(),
  }));
  post('/api/papers/copyright', (d) => papers().copyrightEntry(d));

  // Local study activity, time-spent tracking, and action log (see activity.mjs).
  const activity = () => {
    if (!provider.activity) {
      throw new ApiError(503, 'activity_unavailable', { detail: 'activity_not_configured' });
    }
    return provider.activity;
  };
  post('/api/activity/stats', (d) => activity().stats(d));
  post('/api/activity/ping', (d) => activity().ping(d));
  post('/api/activity/log', (d) => activity().log(d));
}
