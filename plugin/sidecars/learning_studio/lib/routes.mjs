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
  '/api/papers/delete', '/api/papers/pdf/delete',
  '/api/papers/update', '/api/papers/probe',
  '/api/papers/code/list', '/api/papers/code/read', '/api/papers/code/save', '/api/papers/code/delete', '/api/papers/code/scaffold',
  '/api/papers/copyright',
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

  post('/api/course', () => { reconcileArtifacts(); const s = studio(); return s ? s.course() : emptyCourse(); });
  post('/api/lecture', (d) => requireStudio().lecture(d));
  post('/api/ask', (d) => requireStudio().ask(d));
  post('/api/quiz/submit', (d) => requireStudio().quizSubmit(d));
  post('/api/exercise/update', (d) => requireStudio().exerciseUpdate(d));
  post('/api/progress/update', (d) => requireStudio().progressUpdate(d));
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
  post('/api/overlay/mutate', (d) => requireStudio().overlayMutate(d));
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
  post('/api/probe/start', (d) => requireStudio().probeStart(d));
  post('/api/probe/answer', (d) => requireStudio().probeAnswer(d));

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

  // Human-taken and LLM-directed study notes (see notes.mjs).
  const notes = () => {
    if (!provider.notes) {
      throw new ApiError(503, 'notes_unavailable', { detail: 'notes_not_configured' });
    }
    return provider.notes;
  };
  post('/api/notes/list', (d) => { reconcileArtifacts(); return notes().list(d); });
  post('/api/notes/create', (d) => notes().create(d, {
    context: learnerContext(),
    personaFragment: effectivePersona('study_notes'),
    agent: field(d, 'agent'),
    inboxDir: inboxDir(),
    ensureInboxDir,
  }));
  post('/api/notes/update', (d) => notes().update(d, {
    context: learnerContext(),
    personaFragment: effectivePersona('study_notes'),
    agent: field(d, 'agent'),
    inboxDir: inboxDir(),
    ensureInboxDir,
  }));
  post('/api/notes/delete', (d) => notes().delete(d));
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
  post('/api/papers/open', (d) => papers().open(d));
  post('/api/papers/upload', (d) => papers().uploadPdf(d));
  post('/api/papers/delete', (d) => papers().delete(d));
  post('/api/papers/pdf/delete', (d) => papers().deletePdf(d));
  app.api('/api/papers/pdf', (data) => {
    try {
      const d = data && typeof data === 'object' ? data : {};
      const hit = papers().readPdf(d);
      if (!hit) return json({ error: 'pdf_not_found' }, 404);
      return new Response(hit.buffer, {
        contentType: 'application/pdf',
        headers: { 'Content-Length': String(hit.buffer.length), ...NO_STORE },
      });
    } catch (e) {
      return failure('/api/papers/pdf', e);
    }
  }, 'POST');
  post('/api/papers/update', (d) => papers().update(d));
  post('/api/papers/probe', (d) => papers().probe(d, {
    learnerContext: learnerContext(),
    personaFragment: effectivePersona('paper_reader'),
    inboxDir: ensureInboxDir(),
  }));
  post('/api/papers/code/list', (d) => { reconcileArtifacts(); return papers().listCode(d); });
  post('/api/papers/code/read', (d) => papers().readCode(d));
  post('/api/papers/code/save', (d) => papers().saveCode(d));
  post('/api/papers/code/delete', (d) => papers().deleteCode(d));
  post('/api/papers/code/scaffold', (d) => papers().requestCodeScaffold(d, {
    learnerContext: learnerContext(),
    personaFragment: effectivePersona('paper_reader'),
    inboxDir: ensureInboxDir(),
  }));
  post('/api/papers/copyright', (d) => papers().copyrightEntry(d));
}
