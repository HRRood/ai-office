// Claude Code settings files, for the Archive room's terminal.
//
// Editable files: your user settings (~/.claude/settings.json, or $CLAUDE_CONFIG_DIR/settings.json) and,
// for every project the office knows (office.projects.json plus the folders of sessions in the office),
// <project>/.claude/settings.json (shared, usually committed) and settings.local.json (just you).
//
// Safety:
// - only these computed paths can be read or written; the page sends a file id, never a path
// - keys that make Claude Code run commands (hooks, status line, credential helpers) are read-only here:
//   on save they keep whatever is in the file, so the panel can't add, change or remove them
// - a save fails if the file changed since it was loaded (no silently lost edits); the previous version is
//   kept next to it as <file>.office-backup, and the new one is written to a temp file and renamed into place
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Settings that run commands on your machine: shown, never changed from the page. */
export const READ_ONLY_KEYS = ['hooks', 'statusLine', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper'] as const;

export interface SettingsFile {
  id: string;
  /** e.g. "User settings", "my-app: shared", "my-app: local" */
  label: string;
  scope: 'user' | 'project' | 'local';
  path: string;
  exists: boolean;
}

const MAX_BYTES = 256 * 1024;

const userDir = () => process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');

/** Every settings file the terminal can open, in display order. */
export function listSettingsFiles(projects: Array<{ name: string; path: string }>): SettingsFile[] {
  const out: SettingsFile[] = [];
  const add = (id: string, label: string, scope: SettingsFile['scope'], p: string) =>
    out.push({ id, label, scope, path: p, exists: fs.existsSync(p) });
  add('user', 'User settings (all projects)', 'user', path.join(userDir(), 'settings.json'));
  const seen = new Set<string>();
  for (const p of projects) {
    const dir = path.resolve(p.path);
    if (seen.has(dir) || dir === os.homedir()) continue;
    seen.add(dir);
    const key = Buffer.from(dir).toString('base64url');
    add(`p:${key}`, `${p.name}: shared`, 'project', path.join(dir, '.claude', 'settings.json'));
    add(`l:${key}`, `${p.name}: local (just you)`, 'local', path.join(dir, '.claude', 'settings.local.json'));
  }
  return out;
}

export function findSettingsFile(projects: Array<{ name: string; path: string }>, id: string): SettingsFile | undefined {
  return listSettingsFiles(projects).find((f) => f.id === id);
}

export interface LoadedSettings {
  settings: Record<string, unknown>;
  /** null when the file doesn't exist yet */
  mtime: number | null;
  /** the file exists but isn't valid JSON: the page shows the text and won't overwrite it */
  invalid?: string;
}

export function readSettings(f: SettingsFile): LoadedSettings {
  let text: string;
  let mtime: number;
  try {
    const st = fs.statSync(f.path);
    if (st.size > MAX_BYTES) return { settings: {}, mtime: st.mtimeMs, invalid: 'file is too large to edit here' };
    text = fs.readFileSync(f.path, 'utf8');
    mtime = st.mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { settings: {}, mtime: null };
    throw err;
  }
  if (!text.trim()) return { settings: {}, mtime };
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { settings: {}, mtime, invalid: 'not a JSON object' };
    return { settings: v as Record<string, unknown>, mtime };
  } catch (e) {
    return { settings: {}, mtime, invalid: (e as Error).message };
  }
}

/** Save `next` to the file. Read-only keys keep their current value. */
export function writeSettings(f: SettingsFile, next: unknown, expectedMtime: number | null): { ok: true; mtime: number } | { error: string; conflict?: boolean } {
  if (!next || typeof next !== 'object' || Array.isArray(next)) return { error: 'settings must be a JSON object' };
  const current = readSettings(f);
  if (current.invalid) return { error: `the file isn't valid JSON (${current.invalid}); fix it by hand first` };
  if (current.mtime !== expectedMtime) return { error: 'the file changed since you opened it; reload and try again', conflict: true };
  const out: Record<string, unknown> = { ...(next as Record<string, unknown>) };
  for (const k of READ_ONLY_KEYS) {
    if (k in current.settings) out[k] = current.settings[k];
    else delete out[k];
  }
  const text = JSON.stringify(out, null, 2) + '\n';
  if (Buffer.byteLength(text) > MAX_BYTES) return { error: 'settings are too large' };
  fs.mkdirSync(path.dirname(f.path), { recursive: true });
  if (current.mtime !== null) fs.copyFileSync(f.path, `${f.path}.office-backup`);
  const tmp = `${f.path}.office-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, f.path);
  return { ok: true, mtime: fs.statSync(f.path).mtimeMs };
}
