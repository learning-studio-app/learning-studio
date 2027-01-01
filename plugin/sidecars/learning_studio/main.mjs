/**
 * @fileoverview Learning Studio sidecar entry point.
 *
 * Primary path: the host
 * launches `node main.mjs`, supplies the Sidecar SDK and environment, and this
 * file registers the Learning Studio routes on a `SidecarApp`.
 *
 * Preview path (`node main.mjs --standalone`): no host and no SDK. A small
 * loopback preview host serves the same routes over synthetic, disposable
 * learner data so the UI can be developed and inspected in a browser. It is
 * explicit and token-protected; a missing host never silently falls back to it.
 *
 *   node main.mjs --standalone [--port=4173] [--data-dir=/abs/dir] [--simulate-tutor[=ms]]
 *                 [--no-git] [--curriculum-dir=dir --media-dir=dir --series-id=slug]
 *                 [--remote-catalog-file=catalog.json]
 *
 * The parent course catalog (`catalog/catalog.json`) ships beside this file as
 * an offline snapshot; a learner may point the Studio at a remote HTTPS copy.
 * In the preview, `--remote-catalog-file` answers any configured remote
 * catalog URL from a local file, so that flow can be tried without a network.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { POST_ROUTES, registerRoutes } from './lib/routes.mjs';
import { loopbackRequest, readWriterEndpoint, removeWriterEndpoint, writeWriterEndpoint } from './lib/storage.mjs';
import { Workspace, labFolders } from './lib/workspace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(HERE, 'public');
// Default local mount slug when a bundled course series is present.
const BUNDLED_SERIES_ID = 'llm-research-engineer-2027';

const VALUE_FLAGS = new Set([
  'port', 'host', 'data-dir', 'curriculum-dir', 'media-dir', 'series-id', 'remote-catalog-file',
]);

const log = (line) => console.log(line);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const m = a.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!m) continue;
    const [, key, inlineVal] = m;
    if (inlineVal !== undefined) {
      out[key] = inlineVal;
    } else if (VALUE_FLAGS.has(key) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
      out[key] = argv[i + 1];
      i += 1;
    } else if (key === 'simulate-tutor' && argv[i + 1] !== undefined && /^\d+$/.test(argv[i + 1])) {
      out[key] = argv[i + 1];
      i += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

/** Optional note written by install.sh: where the companion lab lives. */
function readLabInfo() {
  try {
    const info = JSON.parse(readFileSync(join(HERE, 'install_info.json'), 'utf8'));
    const valid = (path) => typeof path === 'string' && isAbsolute(path) && path.length < 400;
    const dir = valid(info.lab_dir) && basename(info.lab_dir) === 'lecture_01' ? info.lab_dir : null;
    const root = valid(info.lab_root) ? info.lab_root : dir && dirname(dir);
    if (root) return {
      lab_root: root, lab_dir: dir, installed_at: typeof info.installed_at === 'string' ? info.installed_at : null,
    };
  } catch { /* not installed through install.sh */ }
  return null;
}

/** The lab ships beside the plugin: `<plugin>/labs` when installed, `../labs` in a source tree. */
function findLabsDir() {
  for (const dir of [join(HERE, '..', '..', 'labs'), join(HERE, '..', '..', '..', 'labs')]) {
    if (labFolders(dir).length) return dir;
  }
  return null;
}

function createWorkspace({ dataRoot, mode, curriculumDir, mediaDir, seriesId, useGit = true, catalog }) {
  const defaultCurDir = join(HERE, 'curriculum');
  const hasBundled = Boolean(curriculumDir) || existsSync(join(defaultCurDir, 'course.json'));
  const bundle = hasBundled ? {
    seriesId: seriesId || BUNDLED_SERIES_ID,
    curriculumDir: curriculumDir || defaultCurDir,
    mediaDir: mediaDir || (curriculumDir ? join(curriculumDir, 'media') : join(HERE, 'media')),
    labsDir: curriculumDir ? null : findLabsDir(),
  } : null;
  const workspace = new Workspace({
    dataRoot, mode, log, useGit, catalog,
    bundle,
    lab: curriculumDir || !hasBundled ? null : readLabInfo(),
  });
  const d = workspace.diagnostics;
  log(`[learning-studio] mode=${d.mode} series=${d.series_id || 'none'} curriculum=${d.curriculum} storage=${d.storage} git=${d.git} lectures=${d.lectures} concepts=${d.concepts}`);
  const shutdown = () => { workspace.close(); process.exit(0); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  process.once('exit', () => workspace.close());
  return workspace;
}

function attachManagedRoutes({ app, Response, wsOpts, dataRoot, live = false, getBaseUrl, getToken, canPublish = () => true }) {
  let activeWorkspace = createWorkspace(wsOpts);
  const localDir = join(dataRoot, 'local');
  let isProxy = !activeWorkspace.hasWriterLock && activeWorkspace.bootError === 'locked_by_other_writer';
  let endpointPublished = false;
  let reelecting = null;
  const provider = {
    studio: () => activeWorkspace.studio(),
    get repo() { return activeWorkspace.repo; },
    get catalog() { return activeWorkspace.catalog; },
    get settings() { return activeWorkspace.settings; },
    get author() { return activeWorkspace.author; },
    get prompts() { return activeWorkspace.prompts; },
    get notes() { return activeWorkspace.notes; },
    get papers() { return activeWorkspace.papers; },
    get activity() { return activeWorkspace.activity; },
    get knowledge() { return activeWorkspace.knowledge; },
    get standalonePropositions() { return activeWorkspace.standalonePropositions; },
    get inboxDir() { return activeWorkspace.inboxDir; },
    ensureInboxDir: () => activeWorkspace.ensureInboxDir(),
    reconcileArtifactInbox: () => activeWorkspace.reconcileArtifactInbox(),
    bundledMedia: (d) => activeWorkspace.bundledMedia(d),
    emptyHostInfo: () => activeWorkspace.emptyHostInfo(),
    learnerContext: () => activeWorkspace.learnerContext(),
    effectivePersonaFragment: (r) => activeWorkspace.effectivePersonaFragment(r),
  };
  const publishEndpoint = () => {
    if (endpointPublished || !activeWorkspace.hasWriterLock || !canPublish()) return;
    const base_url = getBaseUrl();
    const token = getToken();
    if (!base_url || !token) return;
    try {
      writeWriterEndpoint(localDir, { pid: process.pid, base_url, token });
      endpointPublished = true;
      const clearEp = () => removeWriterEndpoint(localDir, { pid: process.pid, token });
      process.once('SIGTERM', clearEp);
      process.once('SIGINT', clearEp);
      process.once('exit', clearEp);
    } catch { /* best effort endpoint publication */ }
  };
  const localHandlers = new Map();
  const routeShim = {
    page: (path, handler) => app.page(path, handler),
    api: (path, handler, method = 'POST') => {
      const m = method.toUpperCase();
      if (m === 'POST' || path === '/api/media' || path === '/api/papers/pdf-view') {
        localHandlers.set(`${m}:${path}`, handler);
      } else {
        app.api(path, handler, m);
      }
    },
  };
  registerRoutes(routeShim, provider, { Response, publicDir: PUBLIC_DIR, live, log });
  const resolveEndpoint = async (attempts = 30) => {
    for (let i = 0; i < attempts; i += 1) {
      const ep = readWriterEndpoint(localDir);
      if (ep) return ep;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  };
  const tryReelect = async () => {
    if (!isProxy) return 'promoted';
    if (reelecting) return reelecting;
    reelecting = (async () => {
      try {
        try { activeWorkspace.close(); } catch { /* ignore */ }
        const fresh = createWorkspace(wsOpts);
        activeWorkspace = fresh;
        if (fresh.hasWriterLock) {
          isProxy = false;
          publishEndpoint();
          log('[learning-studio] promoted proxy to active writer');
          return 'promoted';
        }
        const ep = await resolveEndpoint(10);
        return ep ? 'reconnected' : 'unavailable';
      } finally {
        reelecting = null;
      }
    })();
    return reelecting;
  };
  const invoke = async (path, method, data) => {
    if (!isProxy) return localHandlers.get(`${method}:${path}`)(data);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const ep = await resolveEndpoint(attempt === 0 ? 10 : 5);
      if (ep) {
        try {
          const url = method === 'GET' && path === '/api/media' && data && typeof data.file === 'string'
            ? `${ep.base_url}${path}?file=${encodeURIComponent(data.file)}`
            : method === 'GET' && path === '/api/papers/pdf-view' && data && typeof data.ticket === 'string'
              ? `${ep.base_url}${path}?ticket=${encodeURIComponent(data.ticket)}`
              : `${ep.base_url}${path}`;
          const res = await loopbackRequest(url, {
            method,
            headers: {
              'X-Sidecar-Token': ep.token,
              ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
            },
            body: method === 'POST' ? JSON.stringify(data || {}) : null,
          });
          return new Response(res.buffer, {
            status: res.status,
            contentType: res.headers['content-type'] || 'application/octet-stream',
            headers: {
              'Cache-Control': res.headers['cache-control'] || 'no-store',
              ...(res.headers['x-content-type-options']
                ? { 'X-Content-Type-Options': res.headers['x-content-type-options'] }
                : {}),
              ...(res.headers['content-disposition']
                ? { 'Content-Disposition': res.headers['content-disposition'] }
                : {}),
              ...(res.headers['referrer-policy']
                ? { 'Referrer-Policy': res.headers['referrer-policy'] }
                : {}),
            },
          });
        } catch {
          /* writer unreachable; fall through to re-election */
        }
      }
      const outcome = await tryReelect();
      if (outcome === 'promoted') return localHandlers.get(`${method}:${path}`)(data);
      if (outcome !== 'reconnected') break;
    }
    return new Response(
      JSON.stringify({
        error: 'storage_unavailable',
        detail: 'writer_exited_restart_required',
        hint: 'The previous writer process exited and no active writer responded. Restart Learning Studio.',
      }),
      { status: 503, contentType: 'application/json; charset=utf-8' },
    );
  };
  for (const route of POST_ROUTES) {
    app.api(route, (data) => invoke(route, 'POST', data), 'POST');
  }
  app.api('/api/media', (data) => invoke('/api/media', 'GET', data), 'GET');
  app.api('/api/papers/pdf-view', (data) => invoke('/api/papers/pdf-view', 'GET', data), 'GET');
  return { getWorkspace: () => activeWorkspace, isProxy: () => isProxy, publishEndpoint };
}

async function runHosted() {
  // Without a UI token the SDK would accept unauthenticated writes: refuse.
  if (!process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN) {
    throw new Error('ANTIGRAVITY_SIDECAR_UI_TOKEN is not set; refusing to serve learner data without authentication.');
  }
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();
  // Private storage must be the host-provided plugin data directory; a
  // missing one surfaces as a storage-unavailable diagnostic, never as a
  // fallback to the working directory or HOME.
  const dataRoot = process.env.PLUGIN_DATA || process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || null;
  if (!dataRoot) {
    const workspace = createWorkspace({ dataRoot: null, mode: 'host' });
    registerRoutes(app, workspace, { Response, publicDir: PUBLIC_DIR, log });
    await app.run();
    return;
  }
  const managed = attachManagedRoutes({
    app,
    Response,
    wsOpts: { dataRoot, mode: 'host' },
    dataRoot,
    live: false,
    getToken: () => process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN,
    getBaseUrl: () => {
      const p = (typeof app.getPort === 'function' ? app.getPort() : null)
        || (typeof app.getHttpServer === 'function' ? app.getHttpServer()?.address()?.port : null)
        || Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
      return Number.isInteger(p) && p > 0 ? `http://127.0.0.1:${p}` : null;
    },
  });
  await app.run();
  managed.publishEndpoint();
}

async function runStandalone(args) {
  const { DevHost, Response } = await import('./lib/dev_host.mjs');
  const { simulateTutor } = await import('./lib/preview_tutor.mjs');
  let dataRoot = typeof args['data-dir'] === 'string' ? args['data-dir'] : null;
  if (dataRoot && !isAbsolute(dataRoot)) throw new Error('--data-dir must be an absolute path');
  if (!dataRoot) dataRoot = mkdtempSync(join(tmpdir(), 'learning-studio-preview-'));
  const dir = (v) => (typeof v === 'string' ? resolve(v) : undefined);
  // Preview only: serve one local file as "the remote catalog" (no network).
  let catalog;
  if (typeof args['remote-catalog-file'] === 'string') {
    const file = resolve(args['remote-catalog-file']);
    catalog = {
      fetchImpl: async () => {
        const body = readFileSync(file, 'utf8');
        return { status: 200, headers: { get: () => null }, text: async () => body };
      },
    };
  }
  const wsOpts = {
    dataRoot, mode: 'preview', curriculumDir: dir(args['curriculum-dir']), mediaDir: dir(args['media-dir']),
    seriesId: typeof args['series-id'] === 'string' ? args['series-id'] : (args['curriculum-dir'] ? 'preview-series' : undefined),
    useGit: !args['no-git'], catalog,
  };
  const token = randomBytes(24).toString('hex');
  const simulate = args['simulate-tutor'];
  const delayMs = typeof simulate === 'string' && Number.isFinite(Number(simulate)) ? Number(simulate) : 2500;
  const bindHost = typeof args.host === 'string' ? args.host : '127.0.0.1';
  let managed = null;
  const host = new DevHost({
    token,
    port: Number.isFinite(Number(args.port)) ? Number(args.port) : 0,
    host: bindHost,
    onAgentMessage: simulate
      ? (entry) => {
        const active = managed?.getWorkspace();
        if (managed && !managed.isProxy() && active?.studio()) {
          simulateTutor({ studio: active.studio(), message: entry.message, delayMs, log });
        }
      }
      : null,
  });
  managed = attachManagedRoutes({
    app: host,
    Response,
    wsOpts,
    dataRoot,
    live: true,
    canPublish: () => bindHost === '127.0.0.1' || bindHost === 'localhost',
    getBaseUrl: () => `http://127.0.0.1:${host.port}`,
    getToken: () => token,
  });
  await host.run();
  managed.publishEndpoint();
  const dataKind = typeof args['data-dir'] === 'string' ? 'persistent' : 'synthetic';
  log(`[learning-studio] standalone ${managed.isProxy() ? 'proxy — forwarding to active writer' : `— ${dataKind} learner data${simulate ? ', simulated tutor enabled' : ''}`}`);
  log(`[learning-studio] data dir: ${dataRoot}`);
  log(`[learning-studio] Studio:    http://127.0.0.1:${host.port}/?token=${token}`);
  log(`[learning-studio] Companion: http://127.0.0.1:${host.port}/companion?token=${token}`);
  log(`[learning-studio] Dark theme: append &theme=dark${simulate ? '' : ' · add --simulate-tutor to see tutor proposals arrive'}`);
}

const args = parseArgs(process.argv.slice(2));
try {
  if (args.standalone) {
    await runStandalone(args);
  } else if (!process.env.ANTIGRAVITY_LS_ADDRESS) {
    throw new Error(
      'No host detected (ANTIGRAVITY_LS_ADDRESS is not set). ' +
      'This sidecar is started by the host; for a local preview run: node main.mjs --standalone');
  } else {
    await runHosted();
  }
} catch (e) {
  console.error(`[learning-studio] startup failed: ${e && e.message ? e.message : 'unknown error'}`);
  if (!existsSync(PUBLIC_DIR)) console.error('[learning-studio] the public/ directory is missing from this bundle');
  process.exit(1);
}
