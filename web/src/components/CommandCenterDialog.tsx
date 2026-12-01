import { displayName, shorten } from '../../../shared/names';
import { ROOM_LABELS } from '../../../shared/rooms.config';
import type { CostSummary, PendingPermission, PendingQuestion, Report, SessionState, UsageInfo } from '../../../shared/types';
import { SESSION_COLORS } from '../engine/sprites';

interface Props {
  sessions: SessionState[];
  questions: PendingQuestion[];
  permissions: PendingPermission[];
  reports: Report[];
  cost?: CostSummary;
  usage?: UsageInfo;
  nicknames: Record<string, string>;
  /** Jump the camera to a worker (and select them). */
  onFocus: (workerId: string) => void;
  onOpenPermissions: () => void;
  onOpenQuestions: () => void;
  onOpenReports: () => void;
  onClose: () => void;
}

function ago(ts: number) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ${m % 60}m ago`;
}

function untilText(ts?: number) {
  if (!ts) return '';
  const m = Math.max(0, Math.round((ts - Date.now()) / 60_000));
  return m < 60 ? `resets in ${m}m` : m < 48 * 60 ? `resets in ${Math.floor(m / 60)}h ${m % 60}m` : `resets in ${Math.round(m / 1440)}d`;
}

/** A labelled bar 0..100 (red when nearly full). */
function Gauge({ label, pct, note }: { label: string; pct: number; note?: string }) {
  const p = Math.max(0, Math.min(100, pct));
  return (
    <div className="cc-gauge">
      <div className="cc-gauge-head">
        <span>{label}</span>
        <b>{Math.round(pct)}%</b>
      </div>
      <div className="cc-bar">
        <div className={`cc-fill ${p >= 85 ? 'hot' : p >= 60 ? 'warm' : ''}`} style={{ width: `${p}%` }} />
      </div>
      {note && <div className="cc-note">{note}</div>}
    </div>
  );
}

/**
 * The bridge's command screens: every session at a glance (what needs you, who's working, who's done),
 * today's spend and, with the statusline bridge installed, the plan's usage limits and each session's
 * context window. Opened with E at a bridge console, or from the header.
 */
export function CommandCenterDialog(p: Props) {
  const { sessions, questions, permissions, reports, cost, usage, nicknames } = p;
  const nameOf = (s: SessionState) => shorten(nicknames[s.id] ?? displayName(s), 32);
  const colorOf = (s?: SessionState) => (s ? SESSION_COLORS[s.color % SESSION_COLORS.length] : 'var(--muted)');
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const asked = new Set([...questions.map((q) => q.sessionId), ...permissions.map((x) => x.sessionId)]);
  const waiting = sessions.filter((s) => s.status === 'waiting' && !asked.has(s.id));
  const working = sessions.filter((s) => s.status === 'working');
  const resting = sessions.filter((s) => s.status !== 'working' && s.status !== 'waiting' && !asked.has(s.id));
  const unread = reports.filter((r) => !r.read);
  const needCount = permissions.length + questions.length + waiting.length + (unread.length ? 1 : 0);
  const ctx = (id: string) => usage?.sessions[id]?.contextPct;
  const sessCost = (id: string) => usage?.sessions[id]?.costUsd;
  const models = cost ? Object.entries(cost.byModel).sort((a, b) => b[1] - a[1]).slice(0, 4) : [];

  const Card = ({ s, line, onClick, badge }: { s?: SessionState; line: string; onClick: () => void; badge?: string }) => (
    <button className="cc-card" onClick={onClick}>
      <span className="swatch" style={{ background: colorOf(s) }} />
      <span className="cc-card-text">
        <span className="cc-card-name">
          {badge && <span className="cc-badge">{badge}</span>}
          {s ? nameOf(s) : 'A session'}
          {s && <span className="cc-project">{s.project}</span>}
        </span>
        <span className="cc-card-line">{line}</span>
        {s && ctx(s.id) !== undefined && (
          <span className="cc-mini">
            <span className="cc-mini-bar">
              <span style={{ width: `${Math.min(100, ctx(s.id)!)}%` }} />
            </span>
            context {Math.round(ctx(s.id)!)}%{sessCost(s.id) !== undefined ? ` · $${sessCost(s.id)!.toFixed(2)}` : ''}
          </span>
        )}
      </span>
    </button>
  );

  return (
    <div
      className="talk command-center"
      role="dialog"
      aria-label="Command screens"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          p.onClose();
        }
      }}
    >
      <div className="talk-head">
        <div>
          <div className="talk-name">🛰 Command screens</div>
          <div className="talk-doing">
            {sessions.length} aboard · {working.length} working · {needCount} need you
          </div>
        </div>
        <button className="close" onClick={p.onClose} aria-label="Close">
          ×
        </button>
      </div>

      <div className="cc-gauges">
        <div className="cc-gauge cc-spend">
          <div className="cc-gauge-head">
            <span>Today's spend (API list prices)</span>
            <b>{cost ? `$${cost.usd.toFixed(2)}` : '…'}</b>
          </div>
          {models.map(([m, usd]) => (
            <div key={m} className="cc-model">
              <span>{m.replace(/^claude-/, '')}</span>
              <span>${usd.toFixed(2)}</span>
            </div>
          ))}
          {cost && <div className="cc-note">{cost.responses} responses</div>}
        </div>
        {usage?.fiveHour ? (
          <Gauge label="5-hour limit" pct={usage.fiveHour.usedPct} note={untilText(usage.fiveHour.resetsAt)} />
        ) : null}
        {usage?.sevenDay ? <Gauge label="7-day limit" pct={usage.sevenDay.usedPct} note={untilText(usage.sevenDay.resetsAt)} /> : null}
        {!usage?.fiveHour && !usage?.sevenDay && (
          <div className="cc-gauge cc-hint">
            Plan limits show here with the statusline bridge: <code>npm run install-hooks -- --statusline</code> (Pro / Max plans;
            your own statusline keeps working).
          </div>
        )}
      </div>

      <div className="cc-columns">
        <section className="cc-col needs">
          <h3>Needs you {needCount ? <span className="count">{needCount}</span> : null}</h3>
          {permissions.map((x) => (
            <Card key={x.id} s={byId.get(x.sessionId)} badge="🔐" line={`${x.tool}: ${x.summary}`} onClick={p.onOpenPermissions} />
          ))}
          {questions.map((q) => (
            <Card key={q.id} s={byId.get(q.sessionId)} badge="❓" line={q.questions[0]?.question ?? 'A question'} onClick={p.onOpenQuestions} />
          ))}
          {waiting.map((s) => (
            <Card key={s.id} s={s} badge="⏳" line={s.action || 'Waiting for you'} onClick={() => p.onFocus(s.id)} />
          ))}
          {unread.length > 0 && (
            <button className="cc-card" onClick={p.onOpenReports}>
              <span className="swatch" style={{ background: 'var(--accent)' }} />
              <span className="cc-card-text">
                <span className="cc-card-name">📄 {unread.length} unread report{unread.length > 1 ? 's' : ''}</span>
                <span className="cc-card-line">{shorten(unread[0].text.replace(/\s+/g, ' '), 80)}</span>
              </span>
            </button>
          )}
          {!needCount && <p className="empty">Nothing needs you. All quiet on the bridge.</p>}
        </section>

        <section className="cc-col working">
          <h3>Working {working.length ? <span className="count">{working.length}</span> : null}</h3>
          {working.map((s) => (
            <Card
              key={s.id}
              s={s}
              line={`${ROOM_LABELS[s.room] ?? s.room} · ${s.action}${s.subagents.length ? ` · +${s.subagents.length} helper${s.subagents.length > 1 ? 's' : ''}` : ''}`}
              onClick={() => p.onFocus(s.id)}
            />
          ))}
          {!working.length && <p className="empty">Nobody is working right now.</p>}
        </section>

        <section className="cc-col done">
          <h3>Done / resting</h3>
          {resting.map((s) => (
            <Card key={s.id} s={s} line={`${s.asleep ? 'Asleep' : s.action || 'Resting'} · ${ago(s.lastSeen)}`} onClick={() => p.onFocus(s.id)} />
          ))}
          {reports.slice(0, 4).map((r) => (
            <button key={r.id} className="cc-card" onClick={p.onOpenReports}>
              <span className="swatch" style={{ background: colorOf(byId.get(r.sessionId)) }} />
              <span className="cc-card-text">
                <span className="cc-card-name">
                  📄 {shorten(nicknames[r.sessionId] ?? r.name, 28)}
                  <span className="cc-project">{ago(r.ts)}</span>
                </span>
                <span className="cc-card-line">{shorten(r.text.replace(/\s+/g, ' '), 80)}</span>
              </span>
            </button>
          ))}
          {!resting.length && !reports.length && <p className="empty">No finished work yet.</p>}
        </section>
      </div>
    </div>
  );
}
