#!/usr/bin/env node
/*
 * Claude Office permission hook.
 *
 * Registered on `PermissionRequest` (synchronous): it runs when Claude Code is about to ask you for
 * permission to use a tool (and in headless `claude -p` runs, where nobody could answer and the call
 * would be denied). It hands the request to the office: the worker rides up to the Manager's desk on the
 * bridge and you allow or deny it there. Your decision goes back to Claude Code as the documented
 * PermissionRequest output:
 *   { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' | 'deny', ... } } }
 * "Always allow" adds the rule Claude Code itself suggested for this request (its permission_suggestions)
 * as `updatedPermissions`.
 *
 * In a terminal session the hook only tells the office about the request and exits at once, so Claude
 * Code shows its own prompt straight away and you answer it there; the office shows the request
 * (read-only) until the tool runs or the session moves on.
 *
 * Background runs the office starts (CLAUDE_OFFICE_HEADLESS=1) have no terminal: there, and with
 * OFFICE_PERMISSIONS=wait, the request waits for your decision at the Manager while the office page is
 * open. Otherwise, or when you press "Answer in terminal", or after the wait runs out, the hook exits
 * silently and Claude Code asks as usual.
 *
 * Contract:
 *   - prints to stdout only to deliver your decision (one JSON object)
 *   - always exits 0
 *   - plain Node, no dependencies
 *
 * Env: OFFICE_PERMISSIONS=0 turns it off, OFFICE_PERMISSIONS=wait always waits for the office; OFFICE_PERMISSION_WAIT_S sets how long to wait (default 300).
 */
'use strict';

const http = require('http');
const path = require('path');

const PORT = Number(process.env.OFFICE_PORT) || 4317;
const POLL_MS = 1000;
const WAIT_MS = (Number(process.env.OFFICE_PERMISSION_WAIT_S) || 300) * 1000; // hook timeout is 600 s
const MAX_FAILURES = 15;
/** Wait for a decision from the office instead of leaving the request to the terminal. */
const WAIT = process.env.CLAUDE_OFFICE_HEADLESS === '1' || process.env.OFFICE_PERMISSIONS === 'wait';

const quit = () => process.exit(0);
process.on('uncaughtException', quit);
process.on('unhandledRejection', quit);

function request(method, p, body, timeout = 3000) {
  return new Promise((resolve) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: p,
        method,
        timeout,
        headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          text += c;
          if (text.length > 256 * 1024) req.destroy();
        });
        res.on('end', () => {
          let json;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ status: 0 }));
    req.end(data);
  });
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const str = (v) => (typeof v === 'string' ? v : '');

/** A path as you'd say it: relative to the session's folder when it's inside it. */
function rel(file, cwd) {
  if (!file) return '';
  if (cwd && path.isAbsolute(file)) {
    const r = path.relative(cwd, file);
    if (r && !r.startsWith('..')) return r;
  }
  return file;
}

/** One line for what it wants to do, and more detail to look at before you decide. */
function describe(tool, input, cwd) {
  const i = input && typeof input === 'object' ? input : {};
  switch (tool) {
    case 'Bash':
    case 'PowerShell': {
      const cmd = str(i.command);
      return { summary: cut(cmd.split('\n')[0] || tool, 200), detail: [str(i.description), cmd].filter(Boolean).join('\n\n') };
    }
    case 'Edit':
    case 'MultiEdit': {
      const file = rel(str(i.file_path), cwd);
      const edits = Array.isArray(i.edits) ? i.edits : [i];
      const detail = edits
        .slice(0, 4)
        .map((e) => `- ${cut(str(e && e.old_string), 600)}\n+ ${cut(str(e && e.new_string), 600)}`)
        .join('\n\n');
      return { summary: `Edit ${file}`, detail };
    }
    case 'Write':
      return { summary: `Write ${rel(str(i.file_path), cwd)}`, detail: cut(str(i.content), 2000) };
    case 'NotebookEdit':
      return { summary: `Edit notebook ${rel(str(i.notebook_path), cwd)}`, detail: cut(str(i.new_source), 2000) };
    case 'WebFetch':
      return { summary: `Fetch ${cut(str(i.url), 200)}`, detail: str(i.prompt) };
    case 'WebSearch':
      return { summary: `Search the web: ${cut(str(i.query), 180)}` };
    case 'Read':
      return { summary: `Read ${rel(str(i.file_path), cwd)}` };
    default: {
      let json = '';
      try {
        json = JSON.stringify(i, null, 2);
      } catch {
        json = '';
      }
      const name = tool.startsWith('mcp__') ? tool.slice(5).replace('__', ' → ') : tool;
      return { summary: cut(name, 200), detail: cut(json, 4000) };
    }
  }
}

/** The first rule Claude Code suggests allowing for this request, and how to say it. */
function alwaysRule(suggestions) {
  if (!Array.isArray(suggestions)) return undefined;
  const where = { session: 'for this session', localSettings: 'in this project (just you)', projectSettings: 'in this project', userSettings: 'everywhere' };
  for (const sg of suggestions) {
    if (!sg || sg.type !== 'addRules' || sg.behavior !== 'allow' || !Array.isArray(sg.rules) || !sg.rules.length) continue;
    const rules = sg.rules
      .filter((r) => r && typeof r.toolName === 'string')
      .map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName));
    if (!rules.length) continue;
    return { suggestion: sg, text: cut(`${rules.join(', ')} ${where[sg.destination] || ''}`.trim(), 300) };
  }
  return undefined;
}

function decide(d, always) {
  const decision =
    d.behavior === 'allow'
      ? { behavior: 'allow', ...(d.always && always ? { updatedPermissions: [always.suggestion] } : {}) }
      : { behavior: 'deny', message: d.message || 'Denied from the Claude Office bridge.' };
  const out = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
  process.stdout.write(JSON.stringify(out), quit);
}

async function main(h) {
  if (process.env.OFFICE_PERMISSIONS === '0') return quit();
  if (typeof h.session_id !== 'string' || typeof h.tool_name !== 'string') return quit();
  // questions have their own hook (office-question.js)
  if (h.tool_name === 'AskUserQuestion') return quit();
  const { summary, detail } = describe(h.tool_name, h.tool_input, typeof h.cwd === 'string' ? h.cwd : '');
  const always = alwaysRule(h.permission_suggestions);

  const reg = await request('POST', '/permission', {
    session_id: h.session_id,
    agent_id: typeof h.agent_id === 'string' ? h.agent_id : undefined,
    tool: h.tool_name,
    summary,
    detail: detail ? cut(detail, 8000) : undefined,
    always: always ? always.text : undefined,
    in_terminal: !WAIT,
  });
  if (!WAIT) return quit(); // the terminal asks now; the office only shows it too
  // 204: nobody has the office open, so Claude Code asks in the terminal as usual.
  if (reg.status !== 201 || typeof reg.json?.id !== 'string') return quit();
  const id = reg.json.id;

  const deadline = Date.now() + WAIT_MS;
  let failures = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const res = await request('GET', `/permission/poll?id=${encodeURIComponent(id)}`);
    const d = res.json && res.json.decision;
    if (res.status === 200 && d && (d.behavior === 'allow' || d.behavior === 'deny')) return decide(d, always);
    if (res.status === 410) return quit(); // sent to the terminal, or the session moved on
    if (res.status === 0 && ++failures >= MAX_FAILURES) return quit(); // server went away
    if (res.status !== 0) failures = 0;
  }
  await request('POST', '/permission/expire', { id }, 1000); // let the office know it's back in the terminal
  quit();
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  raw += c;
  if (raw.length > 5 * 1024 * 1024) quit();
});
process.stdin.on('end', () => {
  try {
    main(JSON.parse(raw));
  } catch {
    quit();
  }
});
process.stdin.on('error', quit);
