import { useEffect, useState } from "react";
import { shorten } from "../../../shared/names";
import type { PendingPermission, SessionState } from "../../../shared/types";
import { SESSION_COLORS } from "../engine/sprites";
import { decidePermission, releasePermission } from "../useOffice";

interface Props {
  managerName: string;
  /** Waiting requests, oldest first. */
  permissions: PendingPermission[];
  sessions: SessionState[];
  nicknames: Record<string, string>;
  onClose: () => void;
}

/** Allow or deny what Claude Code would ask you about (PermissionRequest), at the Manager's desk. */
export function PermissionsDialog({
  managerName,
  permissions,
  sessions,
  nicknames,
  onClose,
}: Props) {
  const current = permissions[0];
  const [reason, setReason] = useState("");
  const [state, setState] = useState<{
    kind: "idle" | "sending" | "error";
    msg?: string;
  }>({ kind: "idle" });

  useEffect(() => {
    setReason("");
    setState({ kind: "idle" });
  }, [current?.id]);

  if (!current) {
    return (
      <div
        className="talk questions"
        role="dialog"
        aria-label="Permission requests"
      >
        <p className="empty">
          Nothing waiting for your OK. {managerName} will let you know.
        </p>
        <div className="talk-actions">
          <button className="primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    );
  }

  const session = sessions.find((s) => s.id === current.sessionId);
  const name = shorten(nicknames[current.sessionId] ?? current.name, 40);
  const color = session
    ? SESSION_COLORS[session.color % SESSION_COLORS.length]
    : "var(--muted)";

  /** Claude Code asks this one in its terminal; it can only be answered there. */
  const readOnly = current.inTerminal === true;

  const decide = async (behavior: "allow" | "deny", always = false) => {
    if (readOnly || state.kind === "sending") return;
    setState({ kind: "sending" });
    const err = await decidePermission(current.id, behavior, {
      always,
      message: behavior === "deny" ? reason : undefined,
    });
    setState(err ? { kind: "error", msg: err } : { kind: "idle" });
    if (!err && permissions.length <= 1) onClose();
  };

  const toTerminal = async () => {
    const err = await releasePermission(current.id);
    if (err) setState({ kind: "error", msg: err });
    else if (permissions.length <= 1) onClose();
  };

  return (
    <div
      className="talk questions permissions"
      role="dialog"
      aria-label={`Permission request from ${name}`}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void decide("allow");
        }
      }}
    >
      <div className="talk-head">
        <span className="swatch" style={{ background: color }} />
        <div>
          <div className="talk-name">
            🔐 {current.by ? `${current.by} (for ${name})` : name} asks
            permission
            {permissions.length > 1 && (
              <span className="of"> · 1 of {permissions.length} waiting</span>
            )}
          </div>
          <div className="talk-doing">
            {current.project} ·{" "}
            {readOnly
              ? "waiting for your answer in the terminal"
              : `waiting at ${managerName}'s desk`}
          </div>
        </div>
        <button className="close" onClick={onClose} aria-label="Close">
          ×
        </button>
      </div>

      <div className="permission-body">
        <div className="permission-tool">
          <span className="question-chip">{current.tool}</span>
          <code>{current.summary}</code>
        </div>
        {current.detail && current.detail.trim() !== current.summary.trim() && (
          <pre className="permission-detail">{current.detail}</pre>
        )}
        {current.always && !readOnly && (
          <p className="talk-note">
            <b>Always allow</b> adds the rule Claude Code suggests:{" "}
            <code>{current.always}</code>
          </p>
        )}
        {!readOnly && (
          <input
            className="question-other"
            type="text"
            maxLength={1000}
            value={reason}
            placeholder="Why not? (optional, Claude sees it when you deny)"
            onChange={(e) => setReason(e.target.value)}
          />
        )}
      </div>

      {readOnly ? (
        <div className="talk-actions">
          <span className="talk-note">
            Allow or deny it in the terminal; it disappears here once you have.
          </span>
          <button className="primary" onClick={onClose}>
            Close
          </button>
        </div>
      ) : (
        <div className="talk-actions">
          {state.kind === "error" && (
            <span className="talk-error">{state.msg}</span>
          )}
          <button
            onClick={() => void toTerminal()}
            title="Claude Code asks in its terminal right away"
          >
            Answer in terminal
          </button>
          <button
            className="danger"
            onClick={() => void decide("deny")}
            disabled={state.kind === "sending"}
          >
            Deny
          </button>
          {current.always && (
            <button
              onClick={() => void decide("allow", true)}
              disabled={state.kind === "sending"}
              title={current.always}
            >
              Always allow
            </button>
          )}
          <button
            className="primary"
            onClick={() => void decide("allow")}
            disabled={state.kind === "sending"}
          >
            {state.kind === "sending" ? "Sending…" : "Allow  ⌘↵"}
          </button>
        </div>
      )}
    </div>
  );
}
