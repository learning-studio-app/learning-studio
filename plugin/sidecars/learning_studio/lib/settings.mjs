/**
 * @fileoverview Machine-local user settings persisted atomically to
 * `${dataRoot}/settings.json` (outside the private learner Git repository, so
 * settings are never committed or pushed). Strict schema validation; zero
 * secrets.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { ApiError } from './inbox_reducer.mjs';

export const AGENT_ID_RE = /^[a-zA-Z0-9._:@/-]*$/;
export const REMOTE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
export const MAX_AGENT_ID_LEN = 64;
export const MAX_AGENT_LABEL_LEN = 80;
export const MAX_AGENTS = 12;
export const MIN_PARALLEL_WORKERS = 1;
export const MAX_PARALLEL_WORKERS = 8;

export const DEFAULT_AGENTS = Object.freeze([
  Object.freeze({ id: '', label: 'Host default' }),
  Object.freeze({ id: 'flash', label: 'Fast (Flash)' }),
  Object.freeze({ id: 'pro', label: 'Deep reasoning (Pro)' }),
  Object.freeze({ id: 'opus', label: 'Opus' }),
]);

export const DEFAULT_SETTINGS = Object.freeze({
  authoring: Object.freeze({ parallel_workers: 3, default_agent: '', auto_commit: true }),
  ask: Object.freeze({ default_agent: '', agents: DEFAULT_AGENTS }),
  git: Object.freeze({ default_fork_remote: 'fork' }),
});

const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const field = (d, k) => (own(d, k) ? d[k] : undefined);

function strictKeys(data, allowed, code = 'unknown_field') {
  if (!isPlain(data)) throw new ApiError(400, 'invalid_settings');
  for (const k of Object.keys(data)) {
    if (!allowed.includes(k)) throw new ApiError(400, code);
  }
}

function insideOrEqual(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function fsyncDir(dir) {
  let fd;
  try {
    fd = openSync(dir, constants.O_RDONLY | (constants.O_DIRECTORY || 0));
    fsyncSync(fd);
  } catch (e) {
    if (!['EINVAL', 'EBADF', 'EPERM', 'EROFS', 'EISDIR', 'ENOSYS'].includes(e?.code)) throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function atomicWrite(path, data) {
  const tmp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    renamed = true;
    fsyncDir(dirname(path));
  } finally {
    if (!renamed) {
      try { unlinkSync(tmp); } catch { /* already removed */ }
    }
  }
}

/** Returns a fresh, mutable copy of the default settings object. */
export function defaultSettings() {
  return {
    authoring: { ...DEFAULT_SETTINGS.authoring },
    ask: {
      default_agent: DEFAULT_SETTINGS.ask.default_agent,
      agents: DEFAULT_AGENTS.map((a) => ({ id: a.id, label: a.label })),
    },
    git: { ...DEFAULT_SETTINGS.git },
  };
}

/**
 * Validates and trims an agent/model identifier. Empty string selects the host
 * default. Rejects whitespace, control characters and overly long strings.
 */
export function validateAgentId(raw, { code = 'invalid_agent', optional = true } = {}) {
  if (raw === undefined || raw === null) {
    if (optional) return '';
    throw new ApiError(400, code);
  }
  if (typeof raw !== 'string') throw new ApiError(400, code);
  const trimmed = raw.trim();
  if (trimmed.length > MAX_AGENT_ID_LEN || !AGENT_ID_RE.test(trimmed)) {
    throw new ApiError(400, code);
  }
  return trimmed;
}

function sanitizeLabel(raw) {
  if (typeof raw !== 'string') throw new ApiError(400, 'invalid_agent_label');
  // eslint-disable-next-line no-control-regex
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length < 1 || clean.length > MAX_AGENT_LABEL_LEN) {
    throw new ApiError(400, 'invalid_agent_label');
  }
  return clean;
}

function sanitizeAgents(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_AGENTS) {
    throw new ApiError(400, 'invalid_agents');
  }
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!isPlain(entry)) throw new ApiError(400, 'invalid_agents');
    strictKeys(entry, ['id', 'label'], 'invalid_agents');
    const id = validateAgentId(field(entry, 'id'), { optional: false });
    const label = sanitizeLabel(field(entry, 'label'));
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
  }
  return out;
}

function validateRemoteName(raw) {
  if (typeof raw !== 'string') throw new ApiError(400, 'invalid_remote_name');
  const trimmed = raw.trim();
  if (!REMOTE_NAME_RE.test(trimmed) || trimmed.includes('..')) {
    throw new ApiError(400, 'invalid_remote_name');
  }
  return trimmed;
}

/**
 * Validates an incoming settings object (full or partial patch merged onto
 * `base`, defaulting to `defaultSettings()`). Unknown keys are rejected so
 * secrets or arbitrary configuration cannot be stored here.
 */
export function validateSettings(raw, base = defaultSettings()) {
  strictKeys(raw, ['authoring', 'ask', 'git']);
  const next = {
    authoring: { ...base.authoring },
    ask: {
      default_agent: base.ask.default_agent,
      agents: base.ask.agents.map((a) => ({ id: a.id, label: a.label })),
    },
    git: { ...base.git },
  };

  if (own(raw, 'authoring')) {
    const a = raw.authoring;
    if (!isPlain(a)) throw new ApiError(400, 'invalid_settings');
    strictKeys(a, ['parallel_workers', 'default_agent', 'auto_commit']);
    if (own(a, 'parallel_workers')) {
      const n = a.parallel_workers;
      if (!Number.isInteger(n) || n < MIN_PARALLEL_WORKERS || n > MAX_PARALLEL_WORKERS) {
        throw new ApiError(400, 'invalid_parallel_workers');
      }
      next.authoring.parallel_workers = n;
    }
    if (own(a, 'default_agent')) {
      next.authoring.default_agent = validateAgentId(a.default_agent, { optional: false });
    }
    if (own(a, 'auto_commit')) {
      if (typeof a.auto_commit !== 'boolean') throw new ApiError(400, 'invalid_auto_commit');
      next.authoring.auto_commit = a.auto_commit;
    }
  }

  if (own(raw, 'ask')) {
    const ask = raw.ask;
    if (!isPlain(ask)) throw new ApiError(400, 'invalid_settings');
    strictKeys(ask, ['default_agent', 'agents']);
    if (own(ask, 'default_agent')) {
      next.ask.default_agent = validateAgentId(ask.default_agent, { optional: false });
    }
    if (own(ask, 'agents')) {
      next.ask.agents = sanitizeAgents(ask.agents);
    }
  }

  if (own(raw, 'git')) {
    const g = raw.git;
    if (!isPlain(g)) throw new ApiError(400, 'invalid_settings');
    strictKeys(g, ['default_fork_remote']);
    if (own(g, 'default_fork_remote')) {
      next.git.default_fork_remote = validateRemoteName(g.default_fork_remote);
    }
  }

  return next;
}

function checkNoSymlink(root, file) {
  let realRoot;
  try { realRoot = realpathSync(root); } catch { return; }
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
  }
  if (!insideOrEqual(realRoot, realpathSync(file))) {
    throw new ApiError(503, 'storage_unavailable', { detail: 'symlink_escape' });
  }
}

export class SettingsStore {
  #root;
  #lock;

  /** @param {{dataRoot: ?string, lock?: ?Object}} options */
  constructor({ dataRoot, lock = null } = {}) {
    this.#root = typeof dataRoot === 'string' && dataRoot && isAbsolute(dataRoot) ? resolve(dataRoot) : null;
    this.#lock = lock;
  }

  get path() { return this.#root ? join(this.#root, 'settings.json') : null; }

  /** Reads validated settings from disk, returning defaults when absent or corrupt. */
  read() {
    if (!this.#root) return defaultSettings();
    const file = this.path;
    checkNoSymlink(this.#root, file);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return defaultSettings();
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return validateSettings(parsed, defaultSettings());
    } catch {
      return defaultSettings();
    }
  }

  /** `POST /api/settings/get` */
  get(data = {}) {
    strictKeys(data, []);
    return { ok: true, settings: this.read() };
  }

  /** `POST /api/settings/update` (`{ settings }`) */
  update(data) {
    strictKeys(data, ['settings']);
    if (!this.#root) throw new ApiError(503, 'storage_unavailable', { detail: 'data_root_missing' });
    if (this.#lock && !this.#lock.held) throw new ApiError(503, 'storage_unavailable', { detail: 'not_writer' });
    const incoming = field(data, 'settings');
    if (!isPlain(incoming)) throw new ApiError(400, 'invalid_settings');
    const current = this.read();
    const next = validateSettings(incoming, current);
    const file = this.path;
    try {
      mkdirSync(this.#root, { recursive: true, mode: 0o700 });
      checkNoSymlink(this.#root, file);
      atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(503, 'storage_unavailable', { detail: 'settings_not_writable' });
    }
    return { ok: true, settings: next };
  }
}

export { SettingsStore as Settings };

export function readSettings(dataRoot) {
  return new SettingsStore({ dataRoot }).read();
}

export function updateSettings(dataRoot, settings, { lock = null } = {}) {
  return new SettingsStore({ dataRoot, lock }).update({ settings });
}
