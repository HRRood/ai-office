// Claude Code sub-agent definitions, for the Archive room.
//
// A sub-agent is a Markdown file with YAML frontmatter (name, description, tools, model, ...) followed by
// its instructions, in ~/.claude/agents/ (yours, every project) or <project>/.claude/agents/ (that
// project). Claude reads the descriptions and delegates to an agent when a task fits.
//
// Safety, like the settings: the page refers to folders and files by id (never by path); file names are
// limited to [a-z0-9-]; saves are refused when the file changed since it was loaded; the old version is
// kept as <file>.office-backup; writes go to a temp file that is renamed into place; "delete" renames the
// file to <file>.office-deleted so it can be recovered.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AgentDir {
  id: string;
  label: string;
  scope: 'user' | 'project';
  path: string;
}
export interface AgentFile {
  id: string;
  dirId: string;
  /** file name without .md */
  name: string;
  path: string;
  /** the frontmatter description, for the list */
  description: string;
}

const MAX_BYTES = 128 * 1024;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const enc = (s: string) => Buffer.from(s).toString('base64url');

const userDir = () => path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'agents');

export function agentDirs(projects: Array<{ name: string; path: string }>): AgentDir[] {
  const out: AgentDir[] = [{ id: 'user', label: 'Your agents (all projects)', scope: 'user', path: userDir() }];
  const seen = new Set<string>();
  for (const p of projects) {
    const dir = path.resolve(p.path);
    if (seen.has(dir) || dir === os.homedir()) continue;
    seen.add(dir);
    out.push({ id: `p:${enc(dir)}`, label: p.name, scope: 'project', path: path.join(dir, '.claude', 'agents') });
  }
  return out;
}

/** The value of `description:` in a file's frontmatter (single line), or ''. */
function descriptionOf(text: string): string {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const line = fm?.[1].split(/\r?\n/).find((l) => /^description\s*:/.test(l));
  return line ? line.replace(/^description\s*:\s*/, '').replace(/^["']|["']$/g, '').slice(0, 200) : '';
}

export function listAgents(projects: Array<{ name: string; path: string }>): { dirs: AgentDir[]; files: AgentFile[] } {
  const dirs = agentDirs(projects);
  const files: AgentFile[] = [];
  for (const d of dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(d.path).filter((f) => f.endsWith('.md'));
    } catch {
      continue;
    }
    for (const f of names.sort()) {
      const p = path.join(d.path, f);
      let description = '';
      try {
        if (fs.statSync(p).size <= MAX_BYTES) description = descriptionOf(fs.readFileSync(p, 'utf8'));
      } catch {
        continue;
      }
      files.push({ id: `${d.id}/${enc(f)}`, dirId: d.id, name: f.replace(/\.md$/, ''), path: p, description });
    }
  }
  return { dirs, files };
}

/** Resolve a file id to its folder and path, only within the known agent folders. */
export function resolveAgent(projects: Array<{ name: string; path: string }>, id: string): { dir: AgentDir; path: string; name: string } | undefined {
  const slash = id.lastIndexOf('/');
  if (slash < 0) return;
  const dir = agentDirs(projects).find((d) => d.id === id.slice(0, slash));
  if (!dir) return;
  const file = Buffer.from(id.slice(slash + 1), 'base64url').toString();
  const name = file.replace(/\.md$/, '');
  if (!file.endsWith('.md') || !NAME.test(name)) return;
  return { dir, path: path.join(dir.path, file), name };
}

export function readAgent(p: string): { text: string; mtime: number } {
  const st = fs.statSync(p);
  if (st.size > MAX_BYTES) throw new Error('file is too large to edit here');
  return { text: fs.readFileSync(p, 'utf8'), mtime: st.mtimeMs };
}

const mtimeOf = (p: string) => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
};

/**
 * Save an agent. `id` edits an existing file (optionally renamed to `name`); without it a new file
 * `name`.md is created in `dirId`.
 */
export function saveAgent(
  projects: Array<{ name: string; path: string }>,
  body: { id?: unknown; dirId?: unknown; name?: unknown; text?: unknown; mtime?: unknown },
): { ok: true; id: string; mtime: number } | { error: string; conflict?: boolean } {
  const text = typeof body.text === 'string' ? body.text : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!NAME.test(name)) return { error: 'name: lowercase letters, digits and dashes only (e.g. code-reviewer)' };
  if (!/^---\r?\n[\s\S]*?\r?\n---/.test(text)) return { error: 'the file must start with a --- frontmatter block' };
  if (Buffer.byteLength(text) > MAX_BYTES) return { error: 'the file is too large' };
  let dir: AgentDir | undefined;
  let oldPath: string | undefined;
  if (typeof body.id === 'string' && body.id) {
    const r = resolveAgent(projects, body.id);
    if (!r) return { error: 'unknown agent file' };
    dir = r.dir;
    oldPath = r.path;
    const expected = typeof body.mtime === 'number' ? body.mtime : null;
    if (mtimeOf(oldPath) !== expected) return { error: 'the file changed since you opened it; reload and try again', conflict: true };
  } else {
    dir = agentDirs(projects).find((d) => d.id === body.dirId);
    if (!dir) return { error: 'unknown agents folder' };
  }
  const target = path.join(dir.path, `${name}.md`);
  if (target !== oldPath && fs.existsSync(target)) return { error: `there is already an agent called ${name} there` };
  fs.mkdirSync(dir.path, { recursive: true });
  if (oldPath && fs.existsSync(oldPath)) fs.copyFileSync(oldPath, `${oldPath}.office-backup`);
  const tmp = `${target}.office-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text.endsWith('\n') ? text : `${text}\n`, { mode: 0o644 });
  fs.renameSync(tmp, target);
  if (oldPath && oldPath !== target) fs.rmSync(oldPath); // renamed: its backup stays under the old name
  return { ok: true, id: `${dir.id}/${enc(`${name}.md`)}`, mtime: fs.statSync(target).mtimeMs };
}

/** "Delete": rename to <file>.office-deleted (recoverable). */
export function deleteAgent(projects: Array<{ name: string; path: string }>, id: string): { ok: true } | { error: string } {
  const r = resolveAgent(projects, id);
  if (!r || !fs.existsSync(r.path)) return { error: 'unknown agent file' };
  fs.renameSync(r.path, `${r.path}.office-deleted`);
  return { ok: true };
}
