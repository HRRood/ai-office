import type { RoomId } from './rooms.config';

/** What the hook POSTs to /event. Metadata only. */
export interface OfficeEvent {
  v?: number;
  session_id: string;
  event: string;
  ts?: number;
  project?: string;
  tool?: string;
  file?: string;
  cmd?: string;
  subagent_type?: string;
  agent_id?: string;
  agent_type?: string;
  source?: string;
  reason?: string;
  notification_type?: string;
  error?: string;
  interrupted?: boolean;
  /** Claude Code's session title, when it has one. */
  title?: string;
  /** Stop: Claude's final message of the turn, handed to the Manager as a report. */
  report?: string;
  /** Working directory (full path; stays on the local server, used to wake a sleeping session). */
  cwd?: string;
}

/** One question from Claude's AskUserQuestion tool. */
export interface AskedQuestion {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string }>;
}

/** An AskUserQuestion call waiting for your answer at the Manager. Kept in server memory only. */
export interface PendingQuestion {
  id: string;
  sessionId: string;
  /** Session name when it asked. */
  name: string;
  project: string;
  /** Asked by a helper (subagent type), if it wasn't the session itself. */
  by?: string;
  ts: number;
  questions: AskedQuestion[];
  /** Claude Code shows it in its terminal and is answered there; the office only shows it. */
  inTerminal?: boolean;
}

/** A permission Claude Code would ask you for, waiting for your decision at the Manager's desk. */
export interface PendingPermission {
  id: string;
  sessionId: string;
  /** Session name when it asked. */
  name: string;
  project: string;
  /** Asked for by a helper (subagent type), if it wasn't the session itself. */
  by?: string;
  ts: number;
  /** Claude Code asks in its terminal and is answered there; the office only shows it. */
  inTerminal?: boolean;
  tool: string;
  /** One line: what it wants to do ("npm test", "Edit src/app.ts"). */
  summary: string;
  /** More of the input (the full command, the file and the change, ...), trimmed. */
  detail?: string;
  /** The rule "always allow" would add, in words ("Bash(npm test:*) in this project"), if Claude Code offered one. */
  always?: string;
}

/** Usage as the statusline sees it (only when the office's statusline bridge is installed). */
export interface UsageInfo {
  /** When it was last updated (ms). */
  ts: number;
  /** Plan limits (Pro/Max): percent used and when each window resets (ms). */
  fiveHour?: { usedPct: number; resetsAt?: number };
  sevenDay?: { usedPct: number; resetsAt?: number };
  /** Per session: how full the context window is, and the session's cost so far. */
  sessions: Record<string, { contextPct?: number; costUsd?: number; model?: string }>;
}

/** What a worker says while walking their report over to the Manager. */
export const REPORT_ACTION = '📄 Handing in my report';

/** A finished turn's final message, delivered to the Manager. Kept in server memory only. */
export interface Report {
  id: number;
  sessionId: string;
  /** Session name when the report was handed in (the worker may have left since). */
  name: string;
  project: string;
  ts: number;
  text: string;
  read: boolean;
}

/**
 * working: actively using tools
 * waiting: blocked on the user's permission / answer
 * resting: turn finished, in the lounge
 * idle:    no events for a while
 */
export type WorkerStatus = 'working' | 'waiting' | 'resting' | 'idle';

export interface WorkerState {
  id: string;
  room: RoomId;
  action: string;
  status: WorkerStatus;
  lastSeen: number;
}

export interface SubagentState extends WorkerState {
  agentType: string;
  startedAt: number;
}

export interface ActionEntry {
  ts: number;
  action: string;
  room: RoomId;
  /** Subagent type if a subagent did it. */
  by?: string;
}

export interface SessionState extends WorkerState {
  project: string;
  /** Claude Code's session title (as in /resume), once it has one. */
  title?: string;
  /** Stable palette index, distinct among live sessions. */
  color: number;
  startedAt: number;
  subagents: SubagentState[];
  recent: ActionEntry[];
  /** Prompts you sent from the office that are waiting to be delivered to this session. */
  mailbox: number;
  /** Started by the office in the background (claude -p); follow-ups resume it. */
  headless?: boolean;
  /** Idle for a long time: sleeping in the Sleeping Quarters until the guard fetches them. */
  asleep?: boolean;
  /** The guard is on the way to wake them. */
  waking?: boolean;
}

export interface LogEntry {
  id: number;
  ts: number;
  sessionId: string;
  project: string;
  agentId?: string;
  agentType?: string;
  event: string;
  action: string;
  room: RoomId;
}

/** What today's Claude usage would cost at API list prices (see server/costs.ts). */
export interface CostSummary {
  /** Local midnight the figure counts from (ms). */
  day: number;
  usd: number;
  /** Responses counted. */
  responses: number;
  /** Dollars per model id. */
  byModel: Record<string, number>;
  /** Models seen today that have no price yet (their tokens aren't counted). */
  unpriced: string[];
}

export type ServerMessage =
  /** `token` authorises POST /prompt; only sent to (localhost-only) WebSocket clients. */
  /** `reports` is only sent to WebSocket clients (not the /state debug endpoint). */
  | { type: 'snapshot'; sessions: SessionState[]; log: LogEntry[]; token?: string; reports?: Report[]; questions?: PendingQuestion[]; permissions?: PendingPermission[]; cost?: CostSummary; usage?: UsageInfo }
  /** The questions waiting at the Manager changed (all of them, oldest first). */
  | { type: 'questions'; questions: PendingQuestion[] }
  /** The permission requests waiting at the Manager changed (all of them, oldest first). */
  | { type: 'permissions'; permissions: PendingPermission[] }
  /** Usage from the statusline bridge changed. */
  | { type: 'usage'; usage: UsageInfo }
  /** A new report arrived, or one changed (marked read). */
  | { type: 'report'; report: Report }
  /** The whole report list changed at once (all marked read, or read ones cleared). Newest first. */
  | { type: 'reports'; reports: Report[] }
  /** Today's spend changed (worked out from Claude Code's transcripts). */
  | { type: 'cost'; cost: CostSummary }
  | { type: 'session'; session: SessionState }
  | { type: 'remove'; id: string }
  | { type: 'log'; entry: LogEntry }
  /** Heartbeat every 15 s so the page can tell a quiet office from a dead connection. */
  | { type: 'ping' };
