import { useEffect, useState } from 'react';
import type { CostSummary, LogEntry, PendingPermission, PendingQuestion, Report, ServerMessage, SessionState, UsageInfo } from '../../shared/types';

const PORT = Number(import.meta.env.VITE_OFFICE_PORT) || 4317;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
const API = `http://127.0.0.1:${PORT}`;

/** Secret from the server's snapshot; authorises sending prompts. */
let token = '';

/** Put a prompt in a session's mailbox. Resolves with an error message, or null when queued. */
export async function sendPrompt(sessionId: string, text: string): Promise<string | null> {
  if (!token) return 'not connected to the office server';
  try {
    const res = await fetch(`${API}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-office-token': token },
      body: JSON.stringify({ session_id: sessionId, text }),
    });
    if (res.ok) return null;
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return body.error ?? `server said ${res.status}`;
  } catch {
    return 'could not reach the office server';
  }
}

export type ConnState = 'live' | 'connecting' | 'offline';

async function postWithToken(path: string, body: unknown): Promise<string | null> {
  if (!token) return 'not connected to the office server';
  try {
    const res = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-office-token': token },
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    const b = (await res.json().catch(() => ({}))) as { error?: string };
    return b.error ?? `server said ${res.status}`;
  } catch {
    return 'could not reach the office server';
  }
}

/** Ask the Manager to send the guard to wake a sleeping session (with an optional first prompt). */
export function wakeSession(sessionId: string, text: string): Promise<string | null> {
  return postWithToken('/wake', { session_id: sessionId, text });
}

/** Answer a question Claude asked (question text -> chosen label(s) or your own text). */
export function answerQuestion(id: string, answers: Record<string, string>): Promise<string | null> {
  return postWithToken('/question/answer', { id, answers });
}

/** Hand a question back to the terminal: Claude Code shows its own dialog right away. */
export function releaseQuestion(id: string): Promise<string | null> {
  return postWithToken('/question/release', { id });
}

/** Allow (optionally always, with the rule Claude Code suggested) or deny a permission request. */
export function decidePermission(id: string, behavior: 'allow' | 'deny', opts: { always?: boolean; message?: string } = {}): Promise<string | null> {
  return postWithToken('/permission/decide', { id, behavior, always: opts.always === true, message: opts.message });
}

/** Hand a permission request back to the terminal: Claude Code asks there right away. */
export function releasePermission(id: string): Promise<string | null> {
  return postWithToken('/permission/release', { id });
}

// ---------- the Archive: Claude Code settings ----------

export interface SettingsFileInfo {
  id: string;
  label: string;
  scope: 'user' | 'project' | 'local';
  path: string;
  exists: boolean;
}
export interface LoadedSettingsFile {
  file: SettingsFileInfo;
  settings: Record<string, unknown>;
  mtime: number | null;
  invalid?: string;
}

async function getWithToken<T>(path: string): Promise<T | { error: string }> {
  if (!token) return { error: 'not connected to the office server' };
  try {
    const res = await fetch(`${API}${path}`, { headers: { 'x-office-token': token } });
    const body = (await res.json().catch(() => ({}))) as T & { error?: string };
    return res.ok ? body : { error: body.error ?? `server said ${res.status}` };
  } catch {
    return { error: 'could not reach the office server' };
  }
}

/** The settings files the Archive can open (user, and shared/local per project). */
export function listSettingsFiles() {
  return getWithToken<{ files: SettingsFileInfo[]; readOnlyKeys: string[] }>('/settings/files');
}

export function loadSettingsFile(id: string) {
  return getWithToken<LoadedSettingsFile>(`/settings/file?id=${encodeURIComponent(id)}`);
}

/** Save a settings file. Fails with `conflict` when it changed on disk since it was loaded. */
export async function saveSettingsFile(id: string, settings: Record<string, unknown>, mtime: number | null): Promise<{ mtime: number } | { error: string; conflict?: boolean }> {
  if (!token) return { error: 'not connected to the office server' };
  try {
    const res = await fetch(`${API}/settings/file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-office-token': token },
      body: JSON.stringify({ id, settings, mtime }),
    });
    const body = (await res.json().catch(() => ({}))) as { mtime?: number; error?: string };
    if (res.ok && typeof body.mtime === 'number') return { mtime: body.mtime };
    return { error: body.error ?? `server said ${res.status}`, conflict: res.status === 409 };
  } catch {
    return { error: 'could not reach the office server' };
  }
}

// ---------- the Archive: sub-agent definitions ----------

export interface AgentDirInfo {
  id: string;
  label: string;
  scope: 'user' | 'project';
  path: string;
}
export interface AgentFileInfo {
  id: string;
  dirId: string;
  name: string;
  path: string;
  description: string;
}

export function listAgentFiles() {
  return getWithToken<{ dirs: AgentDirInfo[]; files: AgentFileInfo[] }>('/agents/files');
}

export function loadAgentFile(id: string) {
  return getWithToken<{ id: string; name: string; dirId: string; path: string; text: string; mtime: number }>(`/agents/file?id=${encodeURIComponent(id)}`);
}

/** Create (`dirId` + `name`) or update (`id`, optionally renamed to `name`) a sub-agent file. */
export async function saveAgentFile(body: { id?: string; dirId?: string; name: string; text: string; mtime?: number }): Promise<{ id: string; mtime: number } | { error: string; conflict?: boolean }> {
  if (!token) return { error: 'not connected to the office server' };
  try {
    const res = await fetch(`${API}/agents/file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-office-token': token },
      body: JSON.stringify(body),
    });
    const b = (await res.json().catch(() => ({}))) as { id?: string; mtime?: number; error?: string };
    if (res.ok && b.id && typeof b.mtime === 'number') return { id: b.id, mtime: b.mtime };
    return { error: b.error ?? `server said ${res.status}`, conflict: res.status === 409 };
  } catch {
    return { error: 'could not reach the office server' };
  }
}

/** Remove a sub-agent (the server keeps it as <file>.office-deleted). */
export function deleteAgentFile(id: string): Promise<string | null> {
  return postWithToken('/agents/delete', { id });
}

/** Mark every report on the Manager's desk read. */
export function markAllReportsRead(): Promise<string | null> {
  return postWithToken('/reports/read-all', {});
}

/** Throw away the reports you have already read (unread ones stay). */
export function clearReadReports(): Promise<string | null> {
  return postWithToken('/reports/clear', {});
}

/** You opened a report: tell the server so the Manager's unread count drops. */
export async function markReportRead(id: number): Promise<void> {
  if (!token) return;
  try {
    await fetch(`${API}/reports/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-office-token': token },
      body: JSON.stringify({ id }),
    });
  } catch {
    // offline: it stays unread
  }
}

/** Send a worker home (and stop it, if it's a background session the office started). */
export async function dismissSession(sessionId: string): Promise<string | null> {
  if (!token) return 'not connected to the office server';
  try {
    const res = await fetch(`${API}/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-office-token': token },
      body: JSON.stringify({ session_id: sessionId }),
    });
    if (res.ok) return null;
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return body.error ?? `server said ${res.status}`;
  } catch {
    return 'could not reach the office server';
  }
}

export interface LaunchProject {
  id: number;
  name: string;
  folder: string;
}

/** Projects the Manager may start background sessions in (from office.projects.json). */
export async function listProjects(): Promise<{ projects: LaunchProject[]; permissionMode?: string; error?: string }> {
  if (!token) return { projects: [], error: 'not connected to the office server' };
  try {
    const res = await fetch(`${API}/projects`, { headers: { 'x-office-token': token } });
    return (await res.json()) as { projects: LaunchProject[]; permissionMode?: string; error?: string };
  } catch {
    return { projects: [], error: 'could not reach the office server' };
  }
}

/** Start a background session. Resolves with an error message, or null when started. */
export async function launchSession(project: number, prompt: string): Promise<string | null> {
  if (!token) return 'not connected to the office server';
  try {
    const res = await fetch(`${API}/launch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-office-token': token },
      body: JSON.stringify({ project, prompt }),
    });
    if (res.ok) return null;
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return body.error ?? `server said ${res.status}`;
  } catch {
    return 'could not reach the office server';
  }
}

export interface OfficeData {
  connected: boolean;
  /** live = snapshot received; connecting = (re)connecting; offline = several attempts failed in a row */
  conn: ConnState;
  sessions: SessionState[];
  log: LogEntry[];
  /** Reports handed to the Manager, newest first. */
  reports: Report[];
  /** Questions from Claude waiting for your answer at the Manager, oldest first. */
  questions: PendingQuestion[];
  /** Permission requests waiting for your decision at the Manager, oldest first. */
  permissions: PendingPermission[];
  /** Today's spend at API list prices (absent when the server has it turned off). */
  cost?: CostSummary;
  /** Usage from the statusline bridge (context, session cost, plan limits), when installed. */
  usage?: UsageInfo;
}

const CONNECT_TIMEOUT_MS = 4000; // give up on an attempt that hangs
const SILENCE_MS = 40_000; // the server sends a heartbeat every 15 s
const MAX_RETRY_MS = 3000;
const OFFLINE_AFTER = 4; // failed attempts before we say "offline"

/** Live office state from the server, reconnecting with backoff. */
export function useOffice(): OfficeData {
  const [data, setData] = useState<OfficeData>({ connected: false, conn: 'connecting', sessions: [], log: [], reports: [], questions: [], permissions: [] });

  useEffect(() => {
    let ws: WebSocket | undefined;
    let retry = 300;
    let failures = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let lastMessage = Date.now();
    let closed = false;

    const scheduleRetry = () => {
      if (closed || retryTimer) return;
      failures++;
      setData((d) => ({ ...d, connected: false, conn: failures >= OFFLINE_AFTER ? 'offline' : 'connecting' }));
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        connect();
      }, retry);
      retry = Math.min(retry * 2, MAX_RETRY_MS);
    };

    const connect = () => {
      if (closed) return;
      clearTimeout(connectTimer);
      const sock = new WebSocket(WS_URL);
      ws = sock;
      connectTimer = setTimeout(() => {
        if (sock.readyState === WebSocket.CONNECTING) sock.close(); // hung attempt: onclose retries
      }, CONNECT_TIMEOUT_MS);
      sock.onopen = () => {
        clearTimeout(connectTimer);
        retry = 300;
        failures = 0;
        lastMessage = Date.now();
      };
      sock.onmessage = (ev) => {
        lastMessage = Date.now();
        let msg: ServerMessage;
        try {
          msg = JSON.parse(ev.data) as ServerMessage;
        } catch {
          return;
        }
        if (msg.type === 'ping') return;
        setData((d) => reduce(d, msg));
      };
      sock.onclose = () => {
        clearTimeout(connectTimer);
        if (ws !== sock) return; // an older socket we already replaced
        scheduleRetry();
      };
    };

    // Reconnect right away when it makes sense instead of waiting for the backoff.
    const kick = () => {
      if (closed) return;
      const open = ws?.readyState === WebSocket.OPEN;
      const stale = open && Date.now() - lastMessage > SILENCE_MS;
      if (open && !stale) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      retry = 300;
      if (ws && ws.readyState !== WebSocket.CLOSED) {
        const old = ws;
        ws = undefined; // so its onclose doesn't schedule another retry
        old.close();
      }
      connect();
    };
    const watchdog = setInterval(() => {
      if (ws?.readyState === WebSocket.OPEN && Date.now() - lastMessage > SILENCE_MS) kick();
    }, 5000);
    const onVisible = () => document.visibilityState === 'visible' && kick();
    window.addEventListener('online', kick);
    window.addEventListener('focus', kick);
    document.addEventListener('visibilitychange', onVisible);

    connect();
    return () => {
      closed = true;
      clearTimeout(retryTimer);
      clearTimeout(connectTimer);
      clearInterval(watchdog);
      window.removeEventListener('online', kick);
      window.removeEventListener('focus', kick);
      document.removeEventListener('visibilitychange', onVisible);
      ws?.close();
    };
  }, []);

  return data;
}

function reduce(d: OfficeData, msg: ServerMessage): OfficeData {
  switch (msg.type) {
    case 'snapshot':
      if (msg.token) token = msg.token;
      return {
        connected: true,
        conn: 'live',
        sessions: msg.sessions,
        log: msg.log,
        reports: msg.reports ?? d.reports,
        questions: msg.questions ?? [],
        permissions: msg.permissions ?? [],
        cost: msg.cost ?? d.cost,
        usage: msg.usage && msg.usage.ts ? msg.usage : d.usage,
      };
    case 'cost':
      return { ...d, cost: msg.cost };
    case 'questions':
      return { ...d, questions: msg.questions };
    case 'permissions':
      return { ...d, permissions: msg.permissions };
    case 'usage':
      return { ...d, usage: msg.usage };
    case 'report': {
      const rest = d.reports.filter((r) => r.id !== msg.report.id);
      return { ...d, reports: [msg.report, ...rest].sort((a, b) => b.id - a.id).slice(0, 50) };
    }
    case 'reports':
      return { ...d, reports: msg.reports };
    case 'session': {
      const i = d.sessions.findIndex((s) => s.id === msg.session.id);
      const sessions = i < 0 ? [...d.sessions, msg.session] : d.sessions.map((s, j) => (j === i ? msg.session : s));
      return { ...d, sessions };
    }
    case 'remove':
      return { ...d, sessions: d.sessions.filter((s) => s.id !== msg.id) };
    case 'log':
      return { ...d, log: [msg.entry, ...d.log].slice(0, 50) };
    case 'ping':
      return d;
  }
}
