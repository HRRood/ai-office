// Which project a session works in, from its working folder, so every session of a project gets the
// same name and with it the same deck, whatever subfolder or worktree it happens to be in:
//   1. a folder listed in office.projects.json (or anything inside it) is that project, by its name there;
//   2. otherwise the top of the git repository the folder is in, named after its folder; a git worktree
//      (its `.git` is a file pointing into the main repository's `.git/worktrees/`) counts as the main
//      repository, and is matched against office.projects.json again by that path;
//   3. otherwise a Claude Code worktree folder (.claude/worktrees/<name>) is the project above it;
//   4. otherwise the folder itself.
import fs from 'node:fs';
import path from 'node:path';

type ProjectPath = { name: string; path: string };

/** The git repository a folder belongs to (the main repository's folder for a worktree), cached. */
const roots = new Map<string, string | null>();

function repoRoot(dir: string): string | null {
  if (roots.has(dir)) return roots.get(dir)!;
  let found: string | null = null;
  for (let d = dir, i = 0; i < 64; i++) {
    const git = path.join(d, '.git');
    try {
      const st = fs.statSync(git);
      if (st.isDirectory()) found = d;
      else {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(git, 'utf8'));
        const gd = m ? path.resolve(d, m[1].trim()) : '';
        const wt = gd.lastIndexOf(`${path.sep}.git${path.sep}worktrees${path.sep}`);
        found = wt >= 0 ? gd.slice(0, wt) : d;
      }
      break;
    } catch {
      /* no .git here: look further up */
    }
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  if (roots.size > 500) roots.clear();
  roots.set(dir, found);
  return found;
}

const inside = (dir: string, root: string) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The configured project a folder is in (the deepest match, so nested project folders work). */
function configured(dir: string, projects: ProjectPath[]): string | undefined {
  let best: ProjectPath | undefined;
  for (const p of projects) {
    const root = path.resolve(p.path);
    if (inside(dir, root) && (!best || root.length > path.resolve(best.path).length)) best = p;
  }
  return best?.name;
}

export function projectOf(cwd: string, projects: ProjectPath[]): string {
  const dir = path.resolve(cwd);
  const named = configured(dir, projects);
  if (named) return named;
  const root = repoRoot(dir);
  if (root) return configured(root, projects) ?? path.basename(root);
  const wt = dir.indexOf(`${path.sep}.claude${path.sep}worktrees${path.sep}`);
  return path.basename(wt >= 0 ? dir.slice(0, wt) : dir) || dir;
}
