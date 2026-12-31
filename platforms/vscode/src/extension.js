'use strict';

/**
 * Learning Studio VS Code extension (zero npm dependencies).
 *
 * - Launches the bundled loopback-only Learning Studio HTTP server lazily.
 * - Renders the full Studio and Study Companion inside Activity Bar webview
 *   views and full-editor webview panels.
 * - Registers the bundled stdio MCP server definition provider so VS Code
 *   Copilot / MCP-capable agents can call Learning Studio tools natively.
 * - Exposes the `@learning-studio` chat participant (when the host supports
 *   `vscode.chat`).
 */

const vscode = require('vscode');
const { spawn } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let serverState = null; // { child, port, token, dataDir }
let serverStarting = null;
let outputChannel = null;
const panels = new Map();

function log(line) {
  if (!outputChannel) outputChannel = vscode.window.createOutputChannel('Learning Studio');
  outputChannel.appendLine(line);
}

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('learningStudio');
  const rawDir = String(cfg.get('dataDir', '') || '').trim();
  const dataDir = rawDir && path.isAbsolute(rawDir)
    ? rawDir
    : path.join(os.homedir(), '.learning-studio');
  const nodePath = String(cfg.get('nodePath', 'node') || 'node').trim() || 'node';
  const rawWorkers = Number(cfg.get('parallelWorkers', 3));
  const parallelWorkers = Number.isInteger(rawWorkers) ? Math.min(8, Math.max(1, rawWorkers)) : 3;
  return { dataDir, nodePath, parallelWorkers };
}

function resolveEngineMain(extensionPath) {
  const candidates = [
    path.join(extensionPath, 'engine', 'main.mjs'),
    path.join(extensionPath, 'sidecars', 'learning_studio', 'main.mjs'),
    path.join(extensionPath, '..', '..', 'plugin', 'sidecars', 'learning_studio', 'main.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveMcpServer(extensionPath) {
  const candidates = [
    path.join(extensionPath, 'mcp', 'server.mjs'),
    path.join(extensionPath, '..', '..', 'core', 'mcp', 'server.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function stopServer() {
  if (serverState && serverState.child && !serverState.child.killed) {
    try { serverState.child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  serverState = null;
  serverStarting = null;
}

async function readLiveWriterEndpoint(dataDir) {
  const file = path.join(dataDir, 'local', '.writer.endpoint');
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > 4096) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    if (!Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    const m = typeof raw.base_url === 'string' && raw.base_url.match(/^http:\/\/127\.0\.0\.1:(\d{1,5})$/);
    if (!m || typeof raw.token !== 'string' || raw.token.length < 16) return null;
    try { process.kill(raw.pid, 0); } catch (e) { if (e && e.code === 'ESRCH') return null; }
    const res = await fetch(`${raw.base_url}/api/state/version`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': raw.token },
      body: '{}',
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return { child: null, port: Number(m[1]), token: raw.token, dataDir };
  } catch {
    return null;
  }
}

function ensureServer(extensionPath) {
  if (serverState && serverState.child && serverState.child.exitCode === null) {
    return Promise.resolve(serverState);
  }
  if (serverState && !serverState.child) {
    const { dataDir } = getConfig();
    if (serverState.dataDir === dataDir) return Promise.resolve(serverState);
    serverState = null;
  }
  if (serverStarting) return serverStarting;

  serverStarting = (async () => {
    const { dataDir, nodePath } = getConfig();
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const existing = await readLiveWriterEndpoint(dataDir);
    if (existing) {
      serverState = existing;
      serverStarting = null;
      log(`[learning-studio] reusing active writer endpoint on 127.0.0.1:${existing.port}`);
      return serverState;
    }

    const mainPath = resolveEngineMain(extensionPath);
    if (!mainPath) {
      serverStarting = null;
      throw new Error('Learning Studio engine (engine/main.mjs) is missing from this extension bundle.');
    }
    const args = [mainPath, '--standalone', '--port=0', `--data-dir=${dataDir}`];
    log(`[learning-studio] starting local server using ${path.basename(nodePath)}`);

    return new Promise((resolve, reject) => {
      const child = spawn(nodePath, args, {
        cwd: path.dirname(mainPath),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, LEARNING_STUDIO_DATA_DIR: dataDir },
      });

      let settled = false;
      let buf = '';
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        serverStarting = null;
        reject(new Error('Timed out waiting for Learning Studio server to start.'));
      }, 30000);

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        serverStarting = null;
        if (err) reject(err);
        else resolve(value);
      };

      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          const match = line.match(/Studio:\s+http:\/\/127\.0\.0\.1:(\d+)\/\?token=([a-f0-9]+)/i);
          if (match) {
            serverState = {
              child,
              port: Number(match[1]),
              token: match[2],
              dataDir,
            };
            log(`[learning-studio] listening on 127.0.0.1:${serverState.port}`);
            finish(null, serverState);
            continue;
          }
          // Never log lines carrying the UI token or learner prompts.
          if (!line.includes('token=')) log(line);
        }
      });

      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim();
        if (text && !text.includes('token=')) log(`[stderr] ${text}`);
      });

      child.once('error', (err) => finish(err));
      child.once('exit', (code) => {
        if (serverState && serverState.child === child) serverState = null;
        if (!settled) finish(new Error(`Learning Studio server exited prematurely (code ${code}).`));
      });
    });
  })();

  return serverStarting;
}

async function apiPost(extensionPath, route, body = {}, retried = false) {
  const srv = await ensureServer(extensionPath);
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${srv.port}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': srv.token,
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (!retried && srv && !srv.child) {
      serverState = null;
      return apiPost(extensionPath, route, body, true);
    }
    throw err;
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* plain text */ }
  if (!res.ok) {
    const code = (json && json.error) || `http_${res.status}`;
    throw new Error(code);
  }
  return json;
}

async function syncParallelWorkersSetting(extensionPath) {
  try {
    const { parallelWorkers } = getConfig();
    const cur = await apiPost(extensionPath, '/api/settings/get', {});
    if (cur && cur.settings && cur.settings.authoring &&
        cur.settings.authoring.parallel_workers !== parallelWorkers) {
      await apiPost(extensionPath, '/api/settings/update', {
        settings: {
          ...cur.settings,
          authoring: { ...cur.settings.authoring, parallel_workers: parallelWorkers },
        },
      });
    }
  } catch {
    // Settings endpoint is optional in older engine builds.
  }
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isDarkTheme() {
  const kind = vscode.window.activeColorTheme.kind;
  return kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast;
}

async function buildFrameHtml(srv, viewPath) {
  const target = vscode.Uri.parse(`http://127.0.0.1:${srv.port}${viewPath}`);
  const external = await vscode.env.asExternalUri(target);
  const theme = isDarkTheme() ? '&theme=dark' : '';
  const src = `${external.toString(true)}?token=${encodeURIComponent(srv.token)}${theme}`;
  const origin = `${external.scheme}://${external.authority}`;
  const nonce = randomBytes(12).toString('hex');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${escapeAttr(origin)} http://127.0.0.1:* http://localhost:*; style-src 'nonce-${nonce}';">
  <style nonce="${nonce}">
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--vscode-editor-background); display: flex; flex-direction: column; font-family: var(--vscode-font-family); }
    iframe { flex: 1 1 auto; width: 100%; border: 0; }
    .pdf-note { flex: 0 0 auto; font-size: 11px; color: var(--vscode-descriptionForeground); background: var(--vscode-statusBar-background, transparent); padding: 2px 8px; border-top: 1px solid var(--vscode-panel-border, transparent); }
    .pdf-note a { color: var(--vscode-textLink-foreground); text-decoration: none; }
    .pdf-note a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <iframe src="${escapeAttr(src)}" allow="clipboard-read; clipboard-write" title="Learning Studio"></iframe>
  <div class="pdf-note">Uploaded PDFs blocked in the VS Code webview? <a href="${escapeAttr(src)}" target="_blank" rel="noopener noreferrer">Open in external browser</a> or download the PDF from the Paper Reader.</div>
</body>
</html>`;
}

function buildErrorHtml(message) {
  const nonce = randomBytes(12).toString('hex');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}';">
  <style nonce="${nonce}">
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; }
    code { background: var(--vscode-textCodeBlock-background); padding: 2px 4px; border-radius: 3px; }
  </style>
</head>
<body>
  <h3>Learning Studio failed to start</h3>
  <p>${escapeAttr(message)}</p>
  <p>Ensure Node.js 22.21+ is installed or set <code>learningStudio.nodePath</code> in VS Code Settings.</p>
</body>
</html>`;
}

class StudioViewProvider {
  constructor(extensionPath, viewPath) {
    this.extensionPath = extensionPath;
    this.viewPath = viewPath;
  }

  async resolveWebviewView(webviewView) {
    webviewView.webview.options = { enableScripts: true };
    try {
      const srv = await ensureServer(this.extensionPath);
      webviewView.webview.options = {
        enableScripts: true,
        portMapping: [{ webviewPort: srv.port, extensionHostPort: srv.port }],
      };
      webviewView.webview.html = await buildFrameHtml(srv, this.viewPath);
    } catch (err) {
      webviewView.webview.html = buildErrorHtml(err && err.message ? err.message : 'Unknown error');
    }
  }
}

async function openPanel(extensionPath, key, title, viewPath, column, toastHint) {
  const existing = panels.get(key);
  if (existing) {
    existing.reveal(column);
    if (toastHint) vscode.window.showInformationMessage(toastHint);
    return;
  }
  const srv = await ensureServer(extensionPath);
  const panel = vscode.window.createWebviewPanel(
    `learningStudio.${key}`,
    title,
    column,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      portMapping: [{ webviewPort: srv.port, extensionHostPort: srv.port }],
    },
  );
  panel.webview.html = await buildFrameHtml(srv, viewPath);
  panel.onDidDispose(() => panels.delete(key));
  panels.set(key, panel);
  if (toastHint) vscode.window.showInformationMessage(toastHint);
}

function registerMcpProvider(context) {
  if (!vscode.lm || typeof vscode.lm.registerMcpServerDefinitionProvider !== 'function') return;
  const mcpPath = resolveMcpServer(context.extensionPath);
  if (!mcpPath) return;

  const emitter = new vscode.EventEmitter();
  context.subscriptions.push(emitter);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('learningStudio')) emitter.fire();
    }),
  );

  const provider = {
    onDidChangeMcpServerDefinitions: emitter.event,
    provideMcpServerDefinitions() {
      const { dataDir, nodePath } = getConfig();
      const args = [mcpPath, `--data-dir=${dataDir}`];
      if (typeof vscode.McpStdioServerDefinition === 'function') {
        return [
          new vscode.McpStdioServerDefinition(
            'Learning Studio',
            nodePath,
            args,
            { LEARNING_STUDIO_DATA_DIR: dataDir },
            '1.0.0',
          ),
        ];
      }
      return [{ label: 'Learning Studio', command: nodePath, args, env: { LEARNING_STUDIO_DATA_DIR: dataDir } }];
    },
  };

  context.subscriptions.push(
    vscode.lm.registerMcpServerDefinitionProvider('learningStudio.mcp', provider),
  );
}

function registerChatParticipant(context) {
  if (!vscode.chat || typeof vscode.chat.createChatParticipant !== 'function') return;

  const participant = vscode.chat.createChatParticipant('learning-studio.tutor', async (request, _chatContext, stream) => {
    const extPath = context.extensionPath;
    const cmd = request.command || '';
    const prompt = (request.prompt || '').trim();

    try {
      if (cmd === 'open') {
        await openPanel(extPath, 'studio', 'Learning Studio', '/', vscode.ViewColumn.One);
        stream.markdown('Opened **Learning Studio** in a webview panel.');
        return;
      }

      if (cmd === 'create') {
        await openPanel(extPath, 'studio', 'Learning Studio', '/', vscode.ViewColumn.One);
        stream.markdown(
          'Opened **Learning Studio**. Click **Explore → + Create Course** (or invoke the `create_course_draft` MCP tool with the `course-author` skill) to build a new course' +
          (prompt ? ` for: *${prompt}*.` : '.'),
        );
        return;
      }

      if (cmd === 'evolve') {
        await openPanel(extPath, 'studio', 'Learning Studio', '/', vscode.ViewColumn.One);
        stream.markdown(
          'Opened **Learning Studio**. Use **Update / Evolve Course** (or invoke the `evolve_course` MCP tool with the `course-evolve` skill) to create a local contribution branch' +
          (prompt ? ` for: *${prompt}*.` : '.'),
        );
        return;
      }

      const course = await apiPost(extPath, '/api/course', {});
      if (course && course.no_course_mounted) {
        if (cmd === 'status' || (!cmd && !prompt)) {
          stream.markdown([
            '### Learning Studio — No course mounted',
            '- **Series:** none (standalone workspace)',
            '- You can still read papers, take study notes, and track standalone propositions, or mount/create a course from the Studio UI.',
            '',
            'Use `@learning-studio /open` to open Learning Studio or `@learning-studio /create` to author a new course.',
          ].join('\n'));
        } else {
          stream.markdown(
            'No course is currently mounted, so `@learning-studio /ask` cannot pin a question to a lecture yet. ' +
            'Open Learning Studio to mount or create a course first, or use the Paper Reader / Study Notes tools in standalone mode.',
          );
        }
        stream.button({ command: 'learningStudio.openStudio', title: 'Open Studio' });
        stream.button({ command: 'learningStudio.openCompanion', title: 'Open Companion' });
        return;
      }

      const state = course.learner_state || {};
      const activeLecture = (state.current && state.current.lecture_id) || 'L01';
      const activeSegment = (state.current && state.current.segment_id) || null;
      const openGaps = (state.gaps || []).filter((g) => g.status === 'open');

      if (cmd === 'status' || (!cmd && !prompt)) {
        stream.markdown([
          `### Learning Studio — ${course.course ? course.course.title : course.series_id}`,
          `- **Series:** \`${course.series_id}\``,
          `- **Current place:** \`${activeLecture}\`${activeSegment ? ` · \`${activeSegment}\`` : ''}`,
          `- **Open prerequisite gaps:** ${openGaps.length}`,
          `- **Supplemental lessons:** ${(course.supplemental_lessons || []).length}`,
          '',
          'Use `@learning-studio /ask <question>` to record a pinned question, or `@learning-studio /open` to open the full UI.',
        ].join('\n'));
        stream.button({ command: 'learningStudio.openStudio', title: 'Open Studio' });
        stream.button({ command: 'learningStudio.openCompanion', title: 'Open Companion' });
        return;
      }

      // Default or /ask: record question pinned to current lecture & segment.
      const asked = await apiPost(extPath, '/api/ask', {
        request_id: randomUUID(),
        lecture_id: activeLecture,
        question_text: prompt,
        pin: { segment_id: activeSegment },
        series_id: course.series_id,
      });
      const local = asked.local || {};
      stream.markdown([
        `Recorded question \`${asked.question_id}\` on \`${activeLecture}\`${activeSegment ? ` (${activeSegment})` : ''}.`,
        `- **Local contrast check:** ${local.severity || 'tangent'}${local.concept_title ? ` (${local.concept_title})` : ''}`,
        local.summary ? `- **Summary:** ${local.summary}` : '',
        '',
        'Answer using the `learning-tutor` skill and call the `submit_remediation_proposal` MCP tool with the matching `question_id`.',
      ].filter(Boolean).join('\n'));
      stream.button({ command: 'learningStudio.openStudio', title: 'Open Studio' });
    } catch (err) {
      stream.markdown(`Learning Studio could not complete the request: \`${err && err.message ? err.message : 'unknown_error'}\`.`);
    }
  });

  context.subscriptions.push(participant);
}

function activate(context) {
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('learningStudio.studio', new StudioViewProvider(context.extensionPath, '/')),
    vscode.window.registerWebviewViewProvider('learningStudio.companion', new StudioViewProvider(context.extensionPath, '/companion')),
    vscode.commands.registerCommand('learningStudio.openStudio', async () => {
      try {
        await openPanel(context.extensionPath, 'studio', 'Learning Studio', '/', vscode.ViewColumn.One);
        await syncParallelWorkersSetting(context.extensionPath);
      } catch (err) {
        vscode.window.showErrorMessage(`Learning Studio: ${err.message}`);
      }
    }),
    vscode.commands.registerCommand('learningStudio.openCompanion', async () => {
      try {
        await openPanel(context.extensionPath, 'companion', 'Study Companion', '/companion', vscode.ViewColumn.Beside);
      } catch (err) {
        vscode.window.showErrorMessage(`Learning Studio: ${err.message}`);
      }
    }),
    vscode.commands.registerCommand('learningStudio.createCourse', async () => {
      try {
        await openPanel(
          context.extensionPath,
          'studio',
          'Learning Studio',
          '/',
          vscode.ViewColumn.One,
          'In Learning Studio, open Explore → + Create Course to start a new course draft.',
        );
      } catch (err) {
        vscode.window.showErrorMessage(`Learning Studio: ${err.message}`);
      }
    }),
    vscode.commands.registerCommand('learningStudio.openSettings', async () => {
      try {
        await openPanel(
          context.extensionPath,
          'studio',
          'Learning Studio',
          '/',
          vscode.ViewColumn.One,
          'In Learning Studio, click Settings in the top bar (or edit learningStudio.* in VS Code Settings).',
        );
      } catch (err) {
        vscode.window.showErrorMessage(`Learning Studio: ${err.message}`);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('learningStudio.dataDir') || e.affectsConfiguration('learningStudio.nodePath')) {
        stopServer();
      } else if (e.affectsConfiguration('learningStudio.parallelWorkers') && serverState) {
        syncParallelWorkersSetting(context.extensionPath);
      }
    }),
  );

  registerMcpProvider(context);
  registerChatParticipant(context);
}

function deactivate() {
  stopServer();
  if (outputChannel) {
    outputChannel.dispose();
    outputChannel = null;
  }
}

module.exports = { activate, deactivate };
