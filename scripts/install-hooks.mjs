// Registers the Claude Office hook in the user-level Claude Code settings.
// Merges with existing hooks, backs up first, and is safe to run repeatedly.
import fs from 'node:fs';
import {
  EVENTS,
  HOOK_SCRIPT,
  MAILBOX_SCRIPT,
  PERMISSION_SCRIPT,
  QUESTION_SCRIPT,
  SETTINGS_PATH,
  backupSettings,
  installStatusline,
  readSettings,
  stripOurHooks,
  writeSettings,
} from './hooks-lib.mjs';

/** `--statusline`: also put in the statusline bridge (usage and plan limits for the bridge's command screens). */
const withStatusline = process.argv.includes('--statusline');

if (![HOOK_SCRIPT, MAILBOX_SCRIPT, QUESTION_SCRIPT, PERMISSION_SCRIPT].every((f) => fs.existsSync(f))) {
  console.error(`✖ Hook script not found at ${HOOK_SCRIPT}`);
  process.exit(1);
}

// `node` resolved on PATH by default. Override with OFFICE_NODE=/abs/path/to/node if Claude Code
// is launched from somewhere without node on PATH (e.g. some IDEs).
const nodeCmd = process.env.OFFICE_NODE || 'node';

const { settings } = readSettings();
const backup = backupSettings();

// Drop any previous copies of our entries (e.g. the repo moved), then add fresh ones.
const replaced = stripOurHooks(settings);
settings.hooks ??= {};

for (const event of EVENTS) {
  const groups = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
  groups.push({
    // No matcher = all tools / all sources.
    hooks: [
      {
        type: 'command',
        command: nodeCmd,
        args: [HOOK_SCRIPT],
        async: true, // never make Claude Code wait on us
        timeout: 5,
      },
    ],
  });
  settings.hooks[event] = groups;
}

// Mailbox: after each finished turn, wait in the background for a prompt sent from the office.
// asyncRewake wakes Claude (even when idle) when the hook exits 2 with the prompt on stderr.
settings.hooks.Stop.push({
  hooks: [
    {
      type: 'command',
      command: nodeCmd,
      args: [MAILBOX_SCRIPT],
      asyncRewake: true,
      timeout: 3600,
    },
  ],
});

// Questions: hand AskUserQuestion to the office so you can answer it at the Manager. Synchronous
// (it has to return the answers), but it exits at once unless the office page is open.
settings.hooks.PreToolUse.push({
  matcher: 'AskUserQuestion',
  hooks: [
    {
      type: 'command',
      command: nodeCmd,
      args: [QUESTION_SCRIPT],
      timeout: 900,
    },
  ],
});

// Permissions: hand permission requests to the office so you can allow or deny them at the Manager.
// Synchronous (it has to return the decision), but it exits at once unless the office page is open.
settings.hooks.PermissionRequest ??= [];
settings.hooks.PermissionRequest.push({
  hooks: [
    {
      type: 'command',
      command: nodeCmd,
      args: [PERMISSION_SCRIPT],
      timeout: 600,
    },
  ],
});

const statusNote = withStatusline ? installStatusline(settings, nodeCmd) : null;

writeSettings(settings);

console.log(`✔ Claude Office hooks installed in ${SETTINGS_PATH}`);
console.log(`  permissions (PermissionRequest): ${nodeCmd} ${PERMISSION_SCRIPT}`);
if (statusNote) console.log(`  ${statusNote}`);
else console.log('  (add --statusline to also show plan usage limits on the bridge)');
console.log(`  events: ${EVENTS.join(', ')}`);
console.log(`  hook:   ${nodeCmd} ${HOOK_SCRIPT}`);
console.log(`  mailbox (Stop, asyncRewake): ${nodeCmd} ${MAILBOX_SCRIPT}`);
console.log(`  questions (PreToolUse: AskUserQuestion): ${nodeCmd} ${QUESTION_SCRIPT}`);
if (backup) console.log(`  backup: ${backup}`);
if (replaced) console.log(`  (replaced ${replaced} existing Claude Office entries)`);
console.log('\nNew Claude Code sessions pick this up automatically. Already-running sessions may need a restart.');
