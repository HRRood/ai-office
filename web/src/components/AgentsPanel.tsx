import { useEffect, useMemo, useState } from 'react';
import { deleteAgentFile, listAgentFiles, loadAgentFile, saveAgentFile, type AgentDirInfo, type AgentFileInfo } from '../useOffice';

/** The fields the form edits; anything else in the frontmatter is kept as written. */
interface Front {
  description: string;
  tools: string;
  model: string;
  color: string;
  /** other `key: value` lines, in order */
  extra: Array<[string, string]>;
}

const MODELS = ['', 'inherit', 'opus', 'sonnet', 'haiku', 'fable'];
const COLORS = ['', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink'];
const KNOWN = new Set(['name', 'description', 'tools', 'model', 'color']);

/** Split a file into frontmatter fields and body. `complex` when the frontmatter isn't plain `key: value` lines. */
function parse(text: string): { front: Front; body: string; complex: boolean } {
  const front: Front = { description: '', tools: '', model: '', color: '', extra: [] };
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { front, body: text, complex: true };
  let complex = false;
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    const kv = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/);
    if (!kv) {
      complex = true;
      continue;
    }
    const [, k, raw] = kv;
    const v = raw.replace(/^"(.*)"$/, (_, s: string) => s.replace(/\\"/g, '"').replace(/\\\\/g, '\\')).replace(/^'(.*)'$/, (_, s: string) => s.replace(/''/g, "'"));
    if (k === 'description') front.description = v;
    else if (k === 'tools') front.tools = v;
    else if (k === 'model') front.model = v;
    else if (k === 'color') front.color = v;
    else if (k !== 'name') front.extra.push([k, raw]);
  }
  return { front, body: m[2].replace(/^\r?\n/, ''), complex };
}

/** YAML-safe single-line value. */
const yaml = (v: string) => (/^[\w./@()*, -]*$/.test(v) && !/^[-?]/.test(v) && !/:\s/.test(v) ? v : `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);

function build(name: string, f: Front, body: string): string {
  const lines = [`name: ${name}`, `description: ${yaml(f.description.replace(/\s*\n\s*/g, ' ').trim())}`];
  if (f.tools.trim()) lines.push(`tools: ${yaml(f.tools.trim())}`);
  if (f.model.trim()) lines.push(`model: ${yaml(f.model.trim())}`);
  if (f.color.trim()) lines.push(`color: ${yaml(f.color.trim())}`);
  for (const [k, raw] of f.extra) if (!KNOWN.has(k)) lines.push(`${k}: ${raw}`);
  return `---\n${lines.join('\n')}\n---\n\n${body.replace(/^\n+/, '')}`;
}

const BLANK_BODY = 'You are a … Describe what this agent does, how it works, and what it returns.\n';

/** The Archive's sub-agents: list, create, edit, rename and delete agent definitions. */
export function AgentsPanel() {
  const [dirs, setDirs] = useState<AgentDirInfo[]>([]);
  const [files, setFiles] = useState<AgentFileInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** what's open: an existing file, or a new one in a folder */
  const [open, setOpen] = useState<{ id?: string; dirId: string; mtime?: number; path?: string } | null>(null);
  const [name, setName] = useState('');
  const [front, setFront] = useState<Front>({ description: '', tools: '', model: '', color: '', extra: [] });
  const [body, setBody] = useState('');
  const [raw, setRaw] = useState<string | null>(null); // raw mode when not null
  const [original, setOriginal] = useState('');
  const [complex, setComplex] = useState(false);
  const [status, setStatus] = useState<{ kind: 'idle' | 'saving' | 'saved' | 'error'; msg?: string; conflict?: boolean }>({ kind: 'idle' });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newDir, setNewDir] = useState('user');

  const refresh = async () => {
    const r = await listAgentFiles();
    if ('error' in r) setError(r.error);
    else {
      setDirs(r.dirs);
      setFiles(r.files);
      setError(null);
    }
  };
  useEffect(() => {
    void refresh();
  }, []);

  const text = raw ?? build(name, front, body);
  const dirty = open !== null && text !== original;

  const openFile = async (f: AgentFileInfo) => {
    setStatus({ kind: 'idle' });
    setConfirmDelete(false);
    const r = await loadAgentFile(f.id);
    if ('error' in r) {
      setStatus({ kind: 'error', msg: r.error });
      return;
    }
    const p = parse(r.text);
    setOpen({ id: r.id, dirId: r.dirId, mtime: r.mtime, path: r.path });
    setName(r.name);
    setFront(p.front);
    setBody(p.body);
    setComplex(p.complex);
    setRaw(p.complex ? r.text : null);
    setOriginal(p.complex ? r.text : build(r.name, p.front, p.body));
  };

  const newAgent = () => {
    setStatus({ kind: 'idle' });
    setConfirmDelete(false);
    const f: Front = { description: 'Use this agent when … (Claude reads this to decide when to delegate)', tools: '', model: '', color: '', extra: [] };
    setOpen({ dirId: newDir });
    setName('my-agent');
    setFront(f);
    setBody(BLANK_BODY);
    setComplex(false);
    setRaw(null);
    setOriginal('');
  };

  const save = async () => {
    if (!open) return;
    setStatus({ kind: 'saving' });
    const fileName = raw !== null ? (raw.match(/^name\s*:\s*["']?([a-z0-9-]+)/m)?.[1] ?? name) : name;
    const r = await saveAgentFile({ id: open.id, dirId: open.dirId, name: fileName, text, mtime: open.mtime });
    if ('error' in r) {
      setStatus({ kind: 'error', msg: r.error, conflict: r.conflict });
      return;
    }
    await refresh();
    const r2 = await loadAgentFile(r.id);
    if (!('error' in r2)) {
      setOpen({ id: r2.id, dirId: r2.dirId, mtime: r2.mtime, path: r2.path });
      setOriginal(raw ?? build(r2.name, front, body));
      setName(r2.name);
    }
    setStatus({ kind: 'saved', msg: 'Saved. New sessions see it; running ones after a restart.' });
  };

  const remove = async () => {
    if (!open?.id) return;
    const err = await deleteAgentFile(open.id);
    if (err) {
      setStatus({ kind: 'error', msg: err });
      return;
    }
    setOpen(null);
    setConfirmDelete(false);
    await refresh();
  };

  const groups = useMemo(() => dirs.map((d) => ({ dir: d, files: files.filter((f) => f.dirId === d.id) })), [dirs, files]);
  const dirOf = (id: string) => dirs.find((d) => d.id === id);

  if (error) return <p className="talk-error">{error}</p>;

  return (
    <div className="settings-body agents">
      {!open ? (
        <>
          <p className="talk-note">
            Sub-agents are helpers Claude can hand work to. It reads each one's <em>description</em> to decide when to delegate.
            Yours work in every project; a project's live in its <code>.claude/agents</code> folder.
          </p>
          {groups.map(({ dir, files: list }) => (
            <div key={dir.id} className="settings-list">
              <div className="talk-label">
                {dir.label} <span className="count">{list.length}</span>
              </div>
              {list.length === 0 && <div className="talk-note agents-empty">none yet</div>}
              {list.map((f) => (
                <button key={f.id} className="agent-item" onClick={() => void openFile(f)}>
                  <strong>{f.name}</strong>
                  <span>{f.description || 'no description'}</span>
                </button>
              ))}
            </div>
          ))}
          <div className="settings-row add agents-new">
            <select value={newDir} onChange={(e) => setNewDir(e.target.value)} aria-label="Where to create the agent">
              {dirs.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.label}
                </option>
              ))}
            </select>
            <button className="primary" onClick={newAgent}>
              New sub-agent
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="settings-path">
            {dirOf(open.dirId)?.label} · {open.path ?? `${dirOf(open.dirId)?.path}/${name}.md (new)`}
          </div>
          {raw === null ? (
            <>
              <label className="talk-label" htmlFor="ag-name">
                Name (file name)
              </label>
              <input id="ag-name" value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} />
              <label className="talk-label" htmlFor="ag-desc">
                Description: when should Claude use it?
              </label>
              <textarea id="ag-desc" rows={3} value={front.description} onChange={(e) => setFront({ ...front, description: e.target.value })} />
              <label className="talk-label" htmlFor="ag-tools">
                Tools (comma separated; empty = all of the session's tools)
              </label>
              <input id="ag-tools" value={front.tools} placeholder="e.g. Read, Grep, Glob, Bash" onChange={(e) => setFront({ ...front, tools: e.target.value })} />
              <div className="agents-pair">
                <div>
                  <label className="talk-label" htmlFor="ag-model">
                    Model
                  </label>
                  <select id="ag-model" value={MODELS.includes(front.model) ? front.model : 'custom'} onChange={(e) => setFront({ ...front, model: e.target.value === 'custom' ? front.model : e.target.value })}>
                    {MODELS.map((m) => (
                      <option key={m} value={m}>
                        {m || '(not set: same as the session)'}
                      </option>
                    ))}
                    {!MODELS.includes(front.model) && <option value="custom">{front.model}</option>}
                  </select>
                </div>
                <div>
                  <label className="talk-label" htmlFor="ag-color">
                    Colour
                  </label>
                  <select id="ag-color" value={COLORS.includes(front.color) ? front.color : ''} onChange={(e) => setFront({ ...front, color: e.target.value })}>
                    {COLORS.map((c) => (
                      <option key={c} value={c}>
                        {c || '(none)'}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <label className="talk-label" htmlFor="ag-body">
                Instructions (its system prompt)
              </label>
              <textarea id="ag-body" className="settings-raw" rows={10} value={body} onChange={(e) => setBody(e.target.value)} />
              <button className="link" onClick={() => setRaw(text)}>
                Edit the whole file as text
              </button>
            </>
          ) : (
            <>
              {complex && <p className="talk-note">This file's frontmatter has more than simple fields, so it opens as text.</p>}
              <textarea className="settings-raw" rows={18} spellCheck={false} value={raw} onChange={(e) => setRaw(e.target.value)} />
              {!complex && (
                <button
                  className="link"
                  onClick={() => {
                    const p = parse(raw);
                    if (p.complex) return;
                    setFront(p.front);
                    setBody(p.body);
                    setRaw(null);
                  }}
                >
                  Back to the form
                </button>
              )}
            </>
          )}
          <div className="talk-actions">
            {status.kind === 'error' && <span className="talk-error">{status.msg}</span>}
            {status.kind === 'saved' && <span className="talk-ok">✓ {status.msg}</span>}
            {status.conflict && open.id && (
              <button onClick={() => void openFile({ id: open.id!, dirId: open.dirId, name, path: open.path ?? '', description: '' })}>Reload</button>
            )}
            <button
              onClick={() => {
                setOpen(null);
                setConfirmDelete(false);
              }}
            >
              ← All agents
            </button>
            {open.id &&
              (confirmDelete ? (
                <button className="danger" onClick={() => void remove()}>
                  Really delete {name}?
                </button>
              ) : (
                <button onClick={() => setConfirmDelete(true)}>Delete</button>
              ))}
            <button className="primary" disabled={!dirty || status.kind === 'saving'} onClick={() => void save()}>
              {status.kind === 'saving' ? 'Saving…' : open.id ? 'Save' : 'Create'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
