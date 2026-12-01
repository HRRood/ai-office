#!/usr/bin/env node
/*
 * Claude Office statusline bridge (optional: `npm run install-hooks -- --statusline`).
 *
 * Claude Code runs the statusline command after each assistant message (and on a few other triggers),
 * with session data on stdin: the model, the context window, the session's cost and, for Pro/Max plans,
 * the 5-hour and 7-day usage limits. No hook carries those limits, so this bridge forwards that input
 * to the office (POST /statusline) for the gauges on the bridge's command screens.
 *
 * Then it prints a status line: your own statusline command's output when you had one (the installer
 * passes it here as the first argument, and it gets the same input), or a compact line of its own.
 *
 * Contract: never blocks Claude Code for long (the office gets 300 ms), always exits 0.
 */
'use strict';

const http = require('http');
const { spawn } = require('child_process');

const PORT = Number(process.env.OFFICE_PORT) || 4317;
const original = process.argv[2];

const done = () => process.exit(0);
process.on('uncaughtException', done);

function forward(raw) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: '/statusline', method: 'POST', timeout: 300, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } },
      (res) => {
        res.resume();
        res.on('end', resolve);
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', resolve);
    req.end(raw);
  });
}

function ownLine(raw) {
  let j = {};
  try {
    j = JSON.parse(raw);
  } catch {
    return '';
  }
  const parts = [];
  if (j.model && j.model.display_name) parts.push(j.model.display_name);
  const ctx = j.context_window && j.context_window.used_percentage;
  if (typeof ctx === 'number') parts.push(`ctx ${Math.round(ctx)}%`);
  const cost = j.cost && j.cost.total_cost_usd;
  if (typeof cost === 'number') parts.push(`$${cost.toFixed(2)}`);
  const five = j.rate_limits && j.rate_limits.five_hour && j.rate_limits.five_hour.used_percentage;
  if (typeof five === 'number') parts.push(`5h ${Math.round(five)}%`);
  const week = j.rate_limits && j.rate_limits.seven_day && j.rate_limits.seven_day.used_percentage;
  if (typeof week === 'number') parts.push(`7d ${Math.round(week)}%`);
  return `🛰 ${parts.join(' · ')}`;
}

function runOriginal(raw) {
  return new Promise((resolve) => {
    const child = spawn(original, { shell: true, stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('error', resolve);
    child.on('exit', resolve);
    child.stdin.on('error', () => {});
    child.stdin.end(raw);
  });
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  raw += c;
  if (raw.length > 1024 * 1024) done();
});
process.stdin.on('end', async () => {
  await forward(raw);
  if (original) await runOriginal(raw);
  else process.stdout.write(ownLine(raw));
  done();
});
process.stdin.on('error', done);
