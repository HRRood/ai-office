import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { displayName, shorten } from '../../shared/names';
import type { RoomId } from '../../shared/rooms.config';
import type { CostSummary } from '../../shared/types';
import { OfficeCanvas, type OfficeApi } from './components/OfficeCanvas';
import { LaunchDialog } from './components/LaunchDialog';
import { PromptDialog } from './components/PromptDialog';
// The bigger dialogs load on first open: they stay out of the main bundle.
const ReportsDialog = lazy(() => import('./components/ReportsDialog').then((m) => ({ default: m.ReportsDialog })));
const SettingsDialog = lazy(() => import('./components/SettingsDialog').then((m) => ({ default: m.SettingsDialog })));
const BilliardsDialog = lazy(() => import('./components/BilliardsDialog').then((m) => ({ default: m.BilliardsDialog })));
import { QuestionsDialog } from './components/QuestionsDialog';
import { PermissionsDialog } from './components/PermissionsDialog';
import { CommandCenterDialog } from './components/CommandCenterDialog';
import { ManagerDialog } from './components/ManagerDialog';
import { SidePanel } from './components/SidePanel';
import type { CameraState, Pick, Selection } from './engine/renderer';
import { useOffice } from './useOffice';
import { useNicknames } from './nicknames';
import { HOLIDAY_INFO, currentHoliday } from './engine/holidays';
import { LAYOUTS, readLayout, writeLayout, type LayoutId } from './engine/map';

/** Pick which ship the office is laid out in; remembered per browser. */
function LayoutPicker({ value, onChange }: { value: LayoutId; onChange: (id: LayoutId) => void }) {
  return (
    <label className="layout-pick" title="Office layout">
      <span>Layout</span>
      <select value={value} onChange={(e) => onChange(e.target.value as LayoutId)}>
        {(Object.keys(LAYOUTS) as LayoutId[]).map((id) => (
          <option key={id} value={id}>
            {LAYOUTS[id].label}
          </option>
        ))}
      </select>
    </label>
  );
}

function ShiftClock() {
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(id);
  }, []);
  const override = new URLSearchParams(location.search).get('hour'); // same test hook as the renderer
  const h = override !== null && !Number.isNaN(Number(override)) ? Number(override) : now.getHours();
  const shift = h >= 8 && h < 18 ? 'day shift' : h >= 21 || h < 5 ? 'night shift' : h >= 18 ? 'evening shift' : 'early shift';
  return (
    <span className="clock">
      {now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · {shift}
    </span>
  );
}

function HolidayBadge({ api }: { api: React.MutableRefObject<OfficeApi | null> }) {
  const h = currentHoliday();
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem('claude-office.visitors') !== '0';
    } catch {
      return true;
    }
  });
  if (!h) return null;
  return (
    <>
      <span className={`holiday ${h}`}>{HOLIDAY_INFO[h].badge}</span>
      {h === 'sinterklaas' && (
        <button
          className={`visitors ${on ? 'on' : ''}`}
          aria-pressed={on}
          title={on ? 'Send Sinterklaas and the pieten home' : 'Invite Sinterklaas and the pieten back'}
          onClick={() => {
            api.current?.setVisitors(!on);
            setOn(!on);
          }}
        >
          Visitors {on ? 'on' : 'off'}
        </button>
      )}
    </>
  );
}

/** Model ids like claude-opus-5-5 -> "Opus 5.5". */
const modelName = (id: string) =>
  id
    .replace(/^claude-/, '')
    .replace(/-(\d+)-(\d+).*$/, ' $1.$2')
    .replace(/-(\d+)$/, ' $1')
    .replace(/^\w/, (c) => c.toUpperCase());

/** Today's spend so far, ticking up live; hover for the split per model. */
function CostCounter({ cost }: { cost: CostSummary }) {
  const usd = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);
  const split = Object.entries(cost.byModel)
    .sort((a, b) => b[1] - a[1])
    .map(([m, v]) => `${modelName(m)}: ${usd(v)}`)
    .join('\n');
  const title =
    `Claude usage today at API list prices (${cost.responses} responses)` +
    (split ? `\n${split}` : '') +
    (cost.unpriced.length ? `\nNot counted (no price known): ${cost.unpriced.join(', ')}` : '') +
    '\nOn a Pro/Max subscription you are not billed per token; this is the API-equivalent cost.';
  return (
    <span className="cost-counter" title={title} aria-label={`Spent today: ${usd(cost.usd)}`}>
      💲{usd(cost.usd)} <span className="cost-label">today</span>
    </span>
  );
}

const NONE: Selection = { sessionId: null, workerId: null, roomId: null };

export function App() {
  const { connected, conn, sessions, log, reports, questions, permissions, cost, usage } = useOffice();
  /** Permission requests are open at the Manager's desk. */
  const [approving, setApproving] = useState(false);
  useEffect(() => {
    if (!permissions.length) setApproving(false);
  }, [permissions.length]);
  /** The bridge's command screens are open. */
  const [commandOpen, setCommandOpen] = useState(false);
  /** The Manager's reports inbox is open. */
  const [readingReports, setReadingReports] = useState(false);
  /** The Archive's settings terminal is open. */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Which ship the office is laid out in. */
  const [layout, setLayout] = useState<LayoutId>(readLayout);
  const changeLayout = (id: LayoutId) => {
    writeLayout(id);
    setLayout(id);
  };
  /** The lounge's billiards table is open. */
  const [billiards, setBilliards] = useState(false);
  const unreadReports = reports.filter((r) => !r.read).length;
  /** Claude's questions are open at the Manager's desk. */
  const [answering, setAnswering] = useState(false);
  /** The session whose questions / permission requests go first (you talked to its crew member). */
  const [askedBy, setAskedBy] = useState<string | null>(null);
  const firstFor = <T extends { sessionId: string }>(list: T[]) =>
    askedBy ? [...list.filter((q) => q.sessionId === askedBy), ...list.filter((q) => q.sessionId !== askedBy)] : list;
  // Close the questions dialog once nothing is waiting (answered in the terminal, say).
  useEffect(() => {
    if (!questions.length) {
      setAnswering(false);
      setAskedBy(null);
    }
  }, [questions.length]);
  /** The Manager's desk menu is open (optionally straight on waking someone). */
  const [desk, setDesk] = useState<{ wakeId: string | null } | null>(null);
  const closeDesk = () => {
    setReadingReports(false);
    setAnswering(false);
    setDesk(null);
  };
  const [selection, setSelection] = useState<Selection>(NONE);
  /** Who the camera follows. Only this part of the camera lives here: zoom ticks must not re-render App. */
  const [following, setFollowing] = useState<string | null>(null);
  const onCamera = useCallback((c: CameraState) => setFollowing(c.following), []);
  const api = useRef<OfficeApi | null>(null);
  /** Worker you're talking to (prompt dialog open). */
  const [talkTo, setTalkTo] = useState<string | null>(null);
  const [nicknames, rename] = useNicknames();
  const [launching, setLaunching] = useState(false);

  const selectPerson = useCallback((workerId: string) => {
    // characters that aren't sessions (you, the manager, holiday visitors) have ids like 'npc:sint'
    const sessionId = workerId.startsWith('npc:') ? workerId : workerId.split(':')[0];
    setSelection({ sessionId, workerId, roomId: null });
  }, []);
  const selectRoom = useCallback((roomId: RoomId | null) => setSelection({ ...NONE, roomId }), []);
  const clear = useCallback(() => setSelection(NONE), []);
  // stable side-panel callbacks (SidePanel is memoised, so new closures every render would defeat it)
  const panelSelectPerson = useCallback(
    (id: string, focus: boolean) => {
      selectPerson(id);
      api.current?.poke(id);
      if (focus) api.current?.focusWorker(id);
    },
    [selectPerson],
  );
  const panelSelectRoom = useCallback(
    (id: RoomId | null, focus: boolean) => {
      selectRoom(id);
      if (id && focus) api.current?.focusRoom(id);
    },
    [selectRoom],
  );
  const panelFollow = useCallback((id: string | null) => api.current?.follow(id), []);
  const panelZoomTo = useCallback((id: string) => api.current?.focusWorker(id), []);

  const onPick = useCallback(
    (p: Pick) => {
      if (!p) clear();
      else if (p.kind === 'worker') selectPerson(p.workerId);
      else selectRoom(p.roomId);
    },
    [clear, selectPerson, selectRoom],
  );

  // Drop a selected person when they leave.
  useEffect(() => {
    const { sessionId, workerId } = selection;
    if (!sessionId || sessionId.startsWith('npc:')) return;
    const s = sessions.find((x) => x.id === sessionId);
    const gone = !s || (workerId !== sessionId && !s.subagents.some((a) => `${s.id}:${a.id}` === workerId));
    if (gone) setSelection(s ? { sessionId: s.id, workerId: s.id, roomId: null } : NONE);
  }, [sessions, selection]);

  // Esc clears the selection.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setTalkTo(null);
      setLaunching(false);
      closeDesk();
      clear();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [clear]);

  const waiting = Math.max(sessions.filter((s) => s.status === 'waiting').length, questions.length);
  useEffect(() => {
    document.title = waiting ? `(${waiting}!) Claude Office` : 'Claude Office';
  }, [waiting]);

  const names = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of sessions) {
      const name = shorten(nicknames[s.id] ?? displayName(s), 32);
      m.set(s.id, name);
      for (const a of s.subagents) m.set(`${s.id}:${a.id}`, `${nicknames[`${s.id}:${a.id}`] ?? a.agentType} (${name})`);
    }
    return m;
  }, [sessions, nicknames]);

  return (
    <div className="app">
      <header>
        <h1>Claude Office</h1>
        <span className={`conn ${conn === 'live' ? 'on' : conn}`} title={conn === 'offline' ? 'Start it with: npm run dev' : undefined}>
          {conn === 'live' ? 'live' : conn === 'offline' ? 'server offline — is npm run dev running?' : 'connecting…'}
        </span>
        <span className="spacer" />
        {permissions.length > 0 && (
          <button
            className="reports-btn approval"
            title="Claude is waiting for your OK at the Manager's desk"
            onClick={() => {
              setTalkTo(null);
              setLaunching(false);
              setReadingReports(false);
              setAnswering(false);
              setApproving((v) => !v);
            }}
          >
            🔐 Approvals ({permissions.length})
          </button>
        )}
        {questions.length > 0 && (
          <button
            className="reports-btn question"
            title="Claude is waiting for your answer"
            onClick={() => {
              setTalkTo(null);
              setLaunching(false);
              setReadingReports(false);
              setAnswering((v) => !v);
            }}
          >
            ❓ Questions ({questions.length})
          </button>
        )}
        <button
          className={`reports-btn ${unreadReports ? 'unread' : ''}`}
          title="Reports workers handed to the Manager"
          onClick={() => {
            setTalkTo(null);
            setLaunching(false);
            setAnswering(false);
            setReadingReports((v) => !v);
          }}
        >
          📄 Reports{unreadReports ? ` (${unreadReports})` : ''}
        </button>
        <button
          className="reports-btn"
          title="The Archive: your Claude Code settings (user and per project)"
          onClick={() => {
            setTalkTo(null);
            setReadingReports(false);
            setSettingsOpen((v) => !v);
          }}
        >
          🗄️ Settings
        </button>
        <button
          className="reports-btn"
          title="The bridge's command screens: every session at a glance, spend and usage limits (or press E at a bridge console)"
          onClick={() => {
            setTalkTo(null);
            setSettingsOpen(false);
            setReadingReports(false);
            setCommandOpen((v) => !v);
          }}
        >
          🛰 Command
        </button>
        <LayoutPicker value={layout} onChange={changeLayout} />
        {cost && <CostCounter cost={cost} />}
        <HolidayBadge api={api} />
        <ShiftClock />
      </header>
      <main>
        <OfficeCanvas
          key={layout}
          layout={layout}
          sessions={sessions}
          ready={connected}
          selection={selection}
          onPick={onPick}
          apiRef={api}
          onCamera={onCamera}
          workerName={(id) => names.get(id)}
          nicknames={nicknames}
          unreadReports={unreadReports}
          openQuestions={questions.length}
          onManager={() => {
            setTalkTo(null);
            // Permission requests and questions waiting on you go first. With reports or sleepers around
            // he opens his desk; otherwise he takes a new assignment.
            if (permissions.length) setApproving(true);
            else if (questions.length) setAnswering(true);
            else if (reports.length || sessions.some((s) => s.asleep)) setDesk({ wakeId: null });
            else setLaunching(true);
          }}
          onTalk={(id) => {
            setLaunching(false);
            closeDesk();
            selectPerson(id);
            // Someone waiting on you for a permission or an answer: talking to them opens that (their
            // request first), not the message box.
            const sid = id.split(':')[0];
            if (permissions.some((p) => p.sessionId === sid)) {
              setAskedBy(sid);
              setApproving(true);
            } else if (questions.some((q) => q.sessionId === sid)) {
              setAskedBy(sid);
              setAnswering(true);
            } else setTalkTo(id);
          }}
          onArchive={() => {
            setTalkTo(null);
            setReadingReports(false);
            setBilliards(false);
            setSettingsOpen(true);
          }}
          onBilliards={() => {
            setTalkTo(null);
            setReadingReports(false);
            setSettingsOpen(false);
            setBilliards(true);
          }}
          onConsole={() => {
            setTalkTo(null);
            setSettingsOpen(false);
            setReadingReports(false);
            setCommandOpen(true);
          }}
          openApprovals={permissions.length}
        />
        {commandOpen && (
          <CommandCenterDialog
            sessions={sessions}
            questions={questions}
            permissions={permissions}
            reports={reports}
            cost={cost}
            usage={usage}
            nicknames={nicknames}
            onFocus={(id) => {
              setCommandOpen(false);
              selectPerson(id);
              api.current?.focusWorker(id);
            }}
            onOpenPermissions={() => {
              setCommandOpen(false);
              setApproving(true);
            }}
            onOpenQuestions={() => {
              setCommandOpen(false);
              setAnswering(true);
            }}
            onOpenReports={() => {
              setCommandOpen(false);
              setReadingReports(true);
            }}
            onClose={() => setCommandOpen(false)}
          />
        )}
        {approving && !launching && (
          <PermissionsDialog
            managerName={nicknames['npc:boss'] ?? 'The Manager'}
            permissions={firstFor(permissions)}
            sessions={sessions}
            nicknames={nicknames}
            onClose={() => {
              setApproving(false);
              setAskedBy(null);
            }}
          />
        )}
        <Suspense fallback={null}>
          {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
          {billiards && <BilliardsDialog onClose={() => setBilliards(false)} />}
        </Suspense>
        {desk && !launching && !answering && !readingReports && (
          <ManagerDialog
            managerName={nicknames['npc:boss'] ?? 'The Manager'}
            sessions={sessions}
            nicknames={nicknames}
            unreadReports={unreadReports}
            totalReports={reports.length}
            questions={questions.length}
            wakeId={desk.wakeId}
            onQuestions={() => {
              setDesk(null);
              setAnswering(true);
            }}
            onReports={() => {
              setDesk(null);
              setReadingReports(true);
            }}
            onLaunch={() => {
              setDesk(null);
              setLaunching(true);
            }}
            onClose={() => setDesk(null)}
          />
        )}
        {answering && !launching && !approving && (
          <QuestionsDialog
            managerName={nicknames['npc:boss'] ?? 'The Manager'}
            questions={firstFor(questions)}
            sessions={sessions}
            nicknames={nicknames}
            onClose={() => {
              setAnswering(false);
              setAskedBy(null);
            }}
          />
        )}
        {readingReports && !launching && !answering && (
          <Suspense fallback={null}>
            <ReportsDialog
              managerName={nicknames['npc:boss'] ?? 'The Manager'}
              reports={reports}
              sessions={sessions}
              nicknames={nicknames}
              onLaunch={() => {
                setReadingReports(false);
                setLaunching(true);
              }}
              onClose={() => setReadingReports(false)}
            />
          </Suspense>
        )}
        {launching && <LaunchDialog managerName={nicknames['npc:boss'] ?? 'The Manager'} onClose={() => setLaunching(false)} />}
        {talkTo && (
          <PromptDialog
            workerId={talkTo}
            sessions={sessions}
            nicknames={nicknames}
            onClose={() => setTalkTo(null)}
            onWake={(id) => {
              setTalkTo(null);
              closeDesk();
              setLaunching(false);
              setDesk({ wakeId: id });
            }}
          />
        )}
        <SidePanel
          sessions={sessions}
          log={log}
          selection={selection}
          following={following}
          onSelectPerson={panelSelectPerson}
          onSelectRoom={panelSelectRoom}
          onClear={clear}
          onFollow={panelFollow}
          onZoomTo={panelZoomTo}
          nicknames={nicknames}
          onRename={rename}
        />
      </main>
    </div>
  );
}
