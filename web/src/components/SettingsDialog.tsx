import { useEffect, useMemo, useState } from 'react';
import { AgentsPanel } from './AgentsPanel';
import { listSettingsFiles, loadSettingsFile, saveSettingsFile, type LoadedSettingsFile, type SettingsFileInfo } from '../useOffice';

type Obj = Record<string, unknown>;

interface Props {
  onClose: () => void;
}

const MODES = ['', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
const MODE_HELP: Record<string, string> = {
  '': 'not set (Claude Code decides)',
  default: 'ask before edits and commands',
  acceptEdits: 'edit files without asking, ask for commands',
  plan: 'plan first, change nothing',
  auto: 'a classifier decides what needs asking',
  bypassPermissions: 'never ask (dangerous)',
};
const MODEL_HINTS = ['opus', 'sonnet', 'haiku', 'fable', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'];
const RULE_LISTS = [
  ['allow', 'Always allow', 'e.g. Bash(npm test:*), Read, WebFetch(domain:github.com)'],
  ['ask', 'Always ask', 'e.g. Bash(git push:*)'],
  ['deny', 'Always deny', 'e.g. Read(./.env), Bash(rm -rf:*)'],
] as const;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v ?? {}));

/** Flatten settings to path -> JSON text, for the change preview (arrays compare as a whole). */
function flatten(o: unknown, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  if (isObj(o)) {
    for (const [k, v] of Object.entries(o)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
    if (!Object.keys(o).length && prefix) out[prefix] = '{}';
  } else out[prefix] = JSON.stringify(o);
  return out;
}

interface Change {
  path: string;
  before?: string;
  after?: string;
}
function diff(a: Obj, b: Obj, readOnly: string[]): Change[] {
  const fa = flatten(a);
  const fb = flatten(b);
  const keys = [...new Set([...Object.keys(fa), ...Object.keys(fb)])].sort();
  return keys
    .filter((k) => fa[k] !== fb[k] && !readOnly.some((r) => k === r || k.startsWith(`${r}.`)))
    .map((k) => ({ path: k, before: fa[k], after: fb[k] }));
}

/** The Archive terminal: Claude Code settings, for you and per project. */
export function SettingsDialog({ onClose }: Props) {
  const [files, setFiles] = useState<SettingsFileInfo[]>([]);
  const [readOnly, setReadOnly] = useState<string[]>([]);
  const [fileId, setFileId] = useState('user');
  const [loaded, setLoaded] = useState<LoadedSettingsFile | null>(null);
  const [draft, setDraft] = useState<Obj>({});
  const [tab, setTab] = useState<'common' | 'raw'>('common');
  const [raw, setRaw] = useState('');
  const [rawError, setRawError] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: 'idle' | 'loading' | 'saving' | 'saved' | 'error'; msg?: string; conflict?: boolean }>({ kind: 'loading' });
  const [confirming, setConfirming] = useState(false);
  const [section, setSection] = useState<'settings' | 'agents'>('settings');

  useEffect(() => {
    void listSettingsFiles().then((r) => {
      if ('error' in r) setStatus({ kind: 'error', msg: r.error });
      else {
        setFiles(r.files);
        setReadOnly(r.readOnlyKeys);
      }
    });
  }, []);

  const load = async (id: string) => {
    setStatus({ kind: 'loading' });
    setConfirming(false);
    const r = await loadSettingsFile(id);
    if ('error' in r) {
      setStatus({ kind: 'error', msg: r.error });
      return;
    }
    setLoaded(r);
    setDraft(clone(r.settings));
    setRaw(JSON.stringify(r.settings, null, 2));
    setRawError(null);
    setStatus({ kind: 'idle' });
  };
  useEffect(() => {
    void load(fileId);
  }, [fileId]);

  const changes = useMemo(() => (loaded ? diff(loaded.settings, draft, readOnly) : []), [loaded, draft, readOnly]);
  const file = files.find((f) => f.id === fileId) ?? loaded?.file;

  // ---- editing helpers (they always work on a copy of the draft) ----
  const edit = (fn: (d: Obj) => void) => {
    const d = clone(draft);
    fn(d);
    setDraft(d);
    setRaw(JSON.stringify(d, null, 2));
    setStatus((s) => (s.kind === 'saved' ? { kind: 'idle' } : s));
  };
  const perms = (isObj(draft.permissions) ? draft.permissions : {}) as Obj;
  const env = (isObj(draft.env) ? draft.env : {}) as Record<string, string>;
  const setPerm = (key: string, value: unknown) =>
    edit((d) => {
      const p = (isObj(d.permissions) ? d.permissions : {}) as Obj;
      if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) delete p[key];
      else p[key] = value;
      if (Object.keys(p).length) d.permissions = p;
      else delete d.permissions;
    });
  const setTop = (key: string, value: unknown) =>
    edit((d) => {
      if (value === undefined || value === '') delete d[key];
      else d[key] = value;
    });

  const applyRaw = (text: string) => {
    setRaw(text);
    try {
      const v = JSON.parse(text || '{}');
      if (!isObj(v)) throw new Error('settings must be a JSON object');
      setDraft(v);
      setRawError(null);
    } catch (e) {
      setRawError((e as Error).message);
    }
  };

  const save = async () => {
    if (!loaded || rawError) return;
    setStatus({ kind: 'saving' });
    const r = await saveSettingsFile(fileId, draft, loaded.mtime);
    if ('error' in r) {
      setStatus({ kind: 'error', msg: r.error, conflict: r.conflict });
      return;
    }
    setConfirming(false);
    await load(fileId);
    setStatus({ kind: 'saved', msg: 'Saved. New Claude Code sessions pick it up; running ones on their next reload.' });
    void listSettingsFiles().then((x) => !('error' in x) && setFiles(x.files));
  };

  const presentReadOnly = readOnly.filter((k) => loaded && k in loaded.settings);

  return (
    <div
      className="talk settings"
      role="dialog"
      aria-label="Claude settings"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="talk-head">
        <div>
          <div className="talk-name">🗄️ The Archive</div>
          <div className="talk-doing">
            {section === 'agents'
              ? 'Sub-agents Claude can delegate to: yours, and per project.'
              : 'Your user settings apply everywhere; project settings override them in that folder.'}
          </div>
        </div>
        <button className="close" onClick={onClose} aria-label="Close">
          ×
        </button>
      </div>

      <div className="settings-tabs sections" role="tablist" aria-label="Archive section">
        <button role="tab" aria-selected={section === 'settings'} className={section === 'settings' ? 'on' : ''} onClick={() => setSection('settings')}>
          ⚙️ Settings
        </button>
        <button role="tab" aria-selected={section === 'agents'} className={section === 'agents' ? 'on' : ''} onClick={() => setSection('agents')}>
          🤖 Sub-agents
        </button>
      </div>

      {section === 'agents' ? (
        <AgentsPanel />
      ) : (
      <>
      <label className="talk-label" htmlFor="settings-file">
        Settings file
      </label>
      <select id="settings-file" className="settings-file" value={fileId} onChange={(e) => setFileId(e.target.value)}>
        {files.map((f) => (
          <option key={f.id} value={f.id}>
            {f.label}
            {f.exists ? '' : ' (new)'}
          </option>
        ))}
      </select>
      {file && <div className="settings-path">{file.path}</div>}

      {loaded?.invalid ? (
        <p className="talk-error">This file isn't valid JSON ({loaded.invalid}). Fix it by hand; the Archive won't overwrite it.</p>
      ) : (
        <>
          <div className="settings-tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'common'} className={tab === 'common' ? 'on' : ''} onClick={() => setTab('common')}>
              Common
            </button>
            <button role="tab" aria-selected={tab === 'raw'} className={tab === 'raw' ? 'on' : ''} onClick={() => setTab('raw')}>
              All settings (JSON)
            </button>
          </div>

          {tab === 'common' ? (
            <div className="settings-body">
              <label className="talk-label" htmlFor="set-model">
                Model
              </label>
              <input
                id="set-model"
                list="set-model-hints"
                value={typeof draft.model === 'string' ? draft.model : ''}
                placeholder="not set (Claude Code's default)"
                onChange={(e) => setTop('model', e.target.value.trim())}
              />
              <datalist id="set-model-hints">
                {MODEL_HINTS.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>

              <label className="talk-label" htmlFor="set-mode">
                Default permission mode
              </label>
              <select id="set-mode" value={typeof perms.defaultMode === 'string' ? perms.defaultMode : ''} onChange={(e) => setPerm('defaultMode', e.target.value)}>
                {MODES.map((m) => (
                  <option key={m} value={m}>
                    {m || '(not set)'}: {MODE_HELP[m]}
                  </option>
                ))}
              </select>

              {RULE_LISTS.map(([key, title, hint]) => (
                <RuleList
                  key={key}
                  title={title}
                  hint={hint}
                  rules={Array.isArray(perms[key]) ? (perms[key] as unknown[]).filter((r): r is string => typeof r === 'string') : []}
                  onChange={(list) => setPerm(key, list)}
                />
              ))}

              <EnvList env={env} onChange={(next) => setTop('env', Object.keys(next).length ? next : undefined)} />

              {presentReadOnly.length > 0 && (
                <p className="talk-note">
                  Read-only here because they run commands on your machine: {presentReadOnly.join(', ')}. Edit those in the file
                  itself (or with <code>/hooks</code> in Claude Code).
                </p>
              )}
            </div>
          ) : (
            <div className="settings-body">
              <textarea className="settings-raw" spellCheck={false} value={raw} onChange={(e) => applyRaw(e.target.value)} rows={16} />
              {rawError ? (
                <p className="talk-error">Not valid JSON yet: {rawError}</p>
              ) : (
                <p className="talk-note">
                  Everything in the file. Changes to {readOnly.join(', ')} are ignored on save.
                </p>
              )}
            </div>
          )}
        </>
      )}

      {confirming && changes.length > 0 && (
        <div className="settings-changes">
          <div className="talk-label">These changes will be saved:</div>
          <ul>
            {changes.map((c) => (
              <li key={c.path}>
                <code>{c.path}</code>{' '}
                {c.before === undefined ? (
                  <span className="add">added: {c.after}</span>
                ) : c.after === undefined ? (
                  <span className="del">removed (was {c.before})</span>
                ) : (
                  <>
                    <span className="del">{c.before}</span> → <span className="add">{c.after}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="talk-actions">
        {status.kind === 'error' && <span className="talk-error">{status.msg}</span>}
        {status.kind === 'saved' && <span className="talk-ok">✓ {status.msg}</span>}
        {status.kind === 'loading' && <span className="talk-note">Loading…</span>}
        {status.conflict && <button onClick={() => void load(fileId)}>Reload the file</button>}
        {changes.length > 0 && (
          <button
            onClick={() => {
              if (loaded) {
                setDraft(clone(loaded.settings));
                setRaw(JSON.stringify(loaded.settings, null, 2));
                setRawError(null);
                setConfirming(false);
              }
            }}
          >
            Discard changes
          </button>
        )}
        {!confirming ? (
          <button className="primary" disabled={!changes.length || !!rawError || !!loaded?.invalid} onClick={() => setConfirming(true)}>
            {changes.length ? `Review ${changes.length} change${changes.length > 1 ? 's' : ''}…` : 'No changes'}
          </button>
        ) : (
          <button className="primary" disabled={status.kind === 'saving'} onClick={() => void save()}>
            {status.kind === 'saving' ? 'Saving…' : 'Save to file'}
          </button>
        )}
      </div>
      </>
      )}
    </div>
  );
}

function RuleList({ title, hint, rules, onChange }: { title: string; hint: string; rules: string[]; onChange: (r: string[]) => void }) {
  const [next, setNext] = useState('');
  const add = () => {
    const r = next.trim();
    if (!r || rules.includes(r)) return;
    onChange([...rules, r]);
    setNext('');
  };
  return (
    <div className="settings-list">
      <div className="talk-label">
        {title} <span className="count">{rules.length}</span>
      </div>
      {rules.map((r, i) => (
        <div className="settings-row" key={`${r}-${i}`}>
          <code>{r}</code>
          <button className="x" aria-label={`Remove ${r}`} onClick={() => onChange(rules.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
      <div className="settings-row add">
        <input value={next} placeholder={hint} onChange={(e) => setNext(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
        <button onClick={add} disabled={!next.trim()}>
          Add
        </button>
      </div>
    </div>
  );
}

function EnvList({ env, onChange }: { env: Record<string, string>; onChange: (e: Record<string, string>) => void }) {
  const [k, setK] = useState('');
  const [v, setV] = useState('');
  const entries = Object.entries(env);
  return (
    <div className="settings-list">
      <div className="talk-label">
        Environment variables <span className="count">{entries.length}</span>
      </div>
      {entries.map(([key, val]) => (
        <div className="settings-row" key={key}>
          <code>{key}</code>
          <input
            value={String(val)}
            aria-label={`Value of ${key}`}
            onChange={(e) => onChange({ ...env, [key]: e.target.value })}
          />
          <button
            className="x"
            aria-label={`Remove ${key}`}
            onClick={() => {
              const n = { ...env };
              delete n[key];
              onChange(n);
            }}
          >
            ×
          </button>
        </div>
      ))}
      <div className="settings-row add">
        <input value={k} placeholder="NAME" onChange={(e) => setK(e.target.value.replace(/\s/g, ''))} />
        <input value={v} placeholder="value" onChange={(e) => setV(e.target.value)} />
        <button
          disabled={!k}
          onClick={() => {
            onChange({ ...env, [k]: v });
            setK('');
            setV('');
          }}
        >
          Add
        </button>
      </div>
    </div>
  );
}
