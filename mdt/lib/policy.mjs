// Agent permission policy.
//
// The policy lives in a fenced ```mdt-policy block in AGENTS.md (defaults,
// committed) and optionally AGENTS.local.md (this clone only, git-ignored,
// wins). It is enforced in two places:
//   - mdt/agent/policy-hook.mjs: Claude Code PreToolUse hook (allow/ask/deny per tool call)
//   - mdt itself: refuses blocked actions when run non-interactively (any agent)
import fs from 'node:fs';
import path from 'node:path';
import {ROOT} from './util.mjs';

export const POLICY_FILES = [path.join(ROOT, 'AGENTS.md'), path.join(ROOT, 'AGENTS.local.md')];

// Manage parts with their own import override key manage-import-<part>, named after Maximo's
// tables. A new part is one entry here.
export const MANAGE_PARTS = ['autoscript', 'maxgroup', 'groupuser', 'maxdomain', 'persongroup', 'persongroupteam', 'crontaskdef', 'maxintobject', 'oslcquery', 'query'];

const IMPORT_LEVELS = ['never', 'ask', 'auto'];

export const LEVELS = {
  // communicators: move data to and from an environment
  device: ['off', 'read-only', 'ask', 'auto'], // push/deploy/reload/restore/restart on the device
  'device-ui': ['off', 'read-only', 'ask', 'auto'], // driving the app on the device: tap, type, key, eval
  'device-data': ['ask', 'auto'], // saving/submitting/syncing records while driving the device (agent behavior)
  browser: ['off', 'read-only', 'ask', 'auto'], // start/deploy/reload/stop local browser preview
  'browser-ui': ['off', 'read-only', 'ask', 'auto'], // driving the app in the browser: tap, type, key, eval
  'browser-data': ['ask', 'auto'], // saving/submitting records while driving the browser (agent behavior)
  rest: ['off', 'read-only', 'ask', 'auto'], // Maximo REST: GET = read, anything else = write
  // configuration parts: folders in git
  'mobile-framework': ['read-only', 'ask', 'auto'], // edits under Mobile/Framework/CUSTOMIZED
  'mobile-apps': ['read-only', 'ask', 'auto'], // edits under Mobile/Apps/CUSTOMIZED
  'mobile-publish': ['never', 'ask'], // mdt mobile upload/publish, registry pushes
  manage: ['read-only', 'ask', 'auto'], // edits under Manage/
  'manage-import': IMPORT_LEVELS, // writing any Manage part to a server
  ...Object.fromEntries(MANAGE_PARTS.map(p => [`manage-import-${p}`, IMPORT_LEVELS])) // optional; unset = manage-import
};

/** keys that may stay unset (they fall back to another key) */
export const OPTIONAL = Object.fromEntries(MANAGE_PARTS.map(p => [`manage-import-${p}`, 'manage-import']));

/** old key names, still read; `mdt policy set` writes the new ones */
export const ALIASES = {framework: 'mobile-framework', apps: 'mobile-apps', uploads: 'mobile-publish', 'manage-import-scripts': 'manage-import-autoscript'};

export const DEFAULTS = {
  device: 'ask',
  'device-ui': 'ask',
  'device-data': 'ask',
  browser: 'ask',
  'browser-ui': 'ask',
  'browser-data': 'ask',
  rest: 'read-only',
  'mobile-framework': 'ask',
  'mobile-apps': 'auto',
  'mobile-publish': 'ask',
  manage: 'auto',
  'manage-import': 'ask'
};

/** the mdt-policy block of a file: {key: level} with new key names. aliasesUsed collects old names found. */
export function parseBlock(text, aliasesUsed = []) {
  const m = String(text).match(/```mdt-policy\s*\n([\s\S]*?)```/);
  if (!m) return null;
  const out = {};
  const viaAlias = {};
  for (const line of m[1].split(/\r?\n/)) {
    const l = line.replace(/#.*/, '').trim();
    const kv = l.match(/^([a-z-]+)\s*:\s*([a-z-]+)$/);
    if (!kv) continue;
    const key = ALIASES[kv[1]] || kv[1];
    if (!LEVELS[key] || !LEVELS[key].includes(kv[2])) continue;
    if (ALIASES[kv[1]]) {
      viaAlias[key] = kv[2];
      aliasesUsed.push(kv[1]);
    } else out[key] = kv[2];
  }
  return {...viaAlias, ...out}; // the new name wins over an old one in the same file
}

export function loadPolicy() {
  const policy = {...DEFAULTS};
  const sources = {};
  const aliases = [];
  for (const k of Object.keys(policy)) sources[k] = 'default';
  for (const f of POLICY_FILES) {
    if (!fs.existsSync(f)) continue;
    const used = [];
    const b = parseBlock(fs.readFileSync(f, 'utf8'), used) || {};
    for (const old of used) aliases.push({file: path.basename(f), old, key: ALIASES[old]});
    for (const [k, v] of Object.entries(b)) {
      policy[k] = v;
      sources[k] = path.basename(f);
    }
  }
  for (const [base, ui] of [
    ['device', 'device-ui'],
    ['browser', 'browser-ui']
  ]) {
    const cap = policy[base] === 'off' ? 'off' : policy[base] === 'read-only' && ['ask', 'auto'].includes(policy[ui]) ? 'read-only' : null;
    if (cap && policy[ui] !== cap) {
      policy[ui] = cap;
      sources[ui] = `capped by ${base}: ${policy[base]}`;
    }
  }
  return {policy, sources, aliases};
}

/** changes: {key: level | null}; null removes the key from AGENTS.local.md. Old key names there are rewritten. */
export function writeLocalPolicy(changes) {
  const file = POLICY_FILES[1];
  const current = fs.existsSync(file) ? parseBlock(fs.readFileSync(file, 'utf8')) || {} : {};
  const next = {...current, ...changes};
  for (const [k, v] of Object.entries(next)) if (v === null) delete next[k];
  const body = Object.entries(next)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
  fs.writeFileSync(
    file,
    `# Agent policy for this clone (overrides AGENTS.md, git-ignored)\n\nChange with \`mdt policy set key=value\` in your own terminal, or edit here.\n\n\`\`\`mdt-policy\n${body}\n\`\`\`\n`
  );
  return next;
}

// ---------------------------------------------------------------- classification

// `mdt <namespace> <command>` -> category. The old top-level forms (mdt push, mdt tap,
// ...) only print "moved: use mdt ..." and are not classified.
const MDT_CLASSES = {
  'device status': 'device-read',
  'device backup': 'device-read',
  'device ui': 'device-read',
  'device wait': 'device-read',
  'device scroll': 'device-read',
  'device state': 'device-read',
  'device console': 'device-read',
  'device logcat': 'device-read',
  'device screenshot': 'device-read',
  'device push': 'device-write',
  'device deploy': 'device-write',
  'device restore': 'device-write',
  'device reload': 'device-write',
  'device tap': 'device-ui',
  'device type': 'device-ui',
  'device key': 'device-ui',
  'device eval': 'device-ui',
  'browser status': 'browser-read',
  'browser ui': 'browser-read',
  'browser wait': 'browser-read',
  'browser scroll': 'browser-read',
  'browser state': 'browser-read',
  'browser console': 'browser-read',
  'browser screenshot': 'browser-read',
  'browser network': 'browser-read',
  'browser start': 'browser-write',
  'browser deploy': 'browser-write',
  'browser reload': 'browser-write',
  'browser stop': 'browser-write',
  'browser tap': 'browser-ui',
  'browser type': 'browser-ui',
  'browser key': 'browser-ui',
  'browser eval': 'browser-ui',
  'mobile upload': 'mobile-publish',
  'mobile publish': 'mobile-publish',
  'mobile ootb': 'ootb-write',
  'mobile upgrade': 'upgrade',
  'manage export': 'manage-export',
  'manage diff': 'rest-read'
};

// mdt options that take a value (as mdt parses them), so `--serial X device tap` still finds `device tap`
const VALUE_OPT = /^--(packages|name|tag|save|out|target|release|serial|as|to|base|app|selector|text|nth|xy|seconds|timeout|lines|grep|limit|text-limit|id|os|channel|data|action|properties|via|viewport|profile|path|browser)$/;

/** the words of an mdt command line without its options (and their values) */
function positionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (!a.startsWith('--')) out.push(a);
    else if (!a.includes('=') && VALUE_OPT.test(a) && args[i + 1] !== undefined && !String(args[i + 1]).startsWith('--')) i++;
  }
  return out;
}

/** mdt rest: GET = read; any other method, or --action, = write */
function classifyRest(args) {
  const method = positionals(args)[1];
  if (!method) return null; // usage only
  const action = args.some(a => /^--action(=|$)/.test(String(a)));
  return method.toUpperCase() === 'GET' && !action ? 'rest-read' : 'rest-write';
}

/** Category of one mdt invocation: args = everything after `mdt`. */
export function classifyMdt(args) {
  const [ns, cmd, sub] = positionals(args).map(s => s.toLowerCase());
  const dry = args.includes('--dry-run');
  if (ns === 'rest') return dry ? null : classifyRest(args);
  if (ns === 'policy' && cmd === 'set') return 'policy-change';
  if (ns === 'mobile' && cmd === 'app') return sub === 'import' ? 'device-read' : null;
  if (ns === 'mobile' && cmd === 'env') return sub === 'detect' ? 'device-read' : null;
  if (ns === 'mobile' && cmd === 'upgrade' && dry) return null;
  if (ns === 'device' && cmd === 'console' && args.includes('--reload')) return 'device-write';
  if (ns === 'browser' && cmd === 'console' && args.includes('--reload')) return 'browser-write';
  // a dry run reads the server only
  if (ns === 'manage' && cmd === 'import') return dry ? 'rest-read' : `manage-import:${sub || ''}`;
  const cls = MDT_CLASSES[`${ns} ${cmd}`];
  if (!cls) return null;
  if (dry && cls === 'device-write') return 'device-read';
  if (dry && cls === 'browser-write') return 'browser-read';
  if (dry && cls === 'mobile-publish') return null;
  return cls;
}

/** the stricter of two decisions (the first one on a tie) */
const strictest = (a, b) => (RANK[b.decision] > RANK[a.decision] ? b : a);

/** What the policy says about a category: {key, level, decision: allow|ask|deny|null} */
export function decide(policy, cls) {
  const how = (key, map) => {
    const level = policy[key];
    const decision = map[level];
    return {key, level, decision};
  };
  const write = {'read-only': 'deny', ask: 'ask', auto: 'allow'};
  if (String(cls).startsWith('manage-import')) {
    // writing a Manage part to a server needs both: the part (manage-import-<part>, else
    // manage-import) and the communicator (rest). The stricter one decides.
    const part = String(cls).split(':')[1];
    const key = part && policy[`manage-import-${part}`] ? `manage-import-${part}` : 'manage-import';
    return strictest(how(key, {never: 'deny', ask: 'ask', auto: 'allow'}), decide(policy, 'rest-write'));
  }
  switch (cls) {
    case 'device-read':
      return how('device', {off: 'deny', 'read-only': 'allow', ask: 'allow', auto: 'allow'});
    case 'device-write':
      return how('device', {off: 'deny', 'read-only': 'deny', ask: 'ask', auto: 'allow'});
    case 'device-ui':
      return how('device-ui', {off: 'deny', 'read-only': 'deny', ask: 'ask', auto: 'allow'});
    case 'browser-read':
      return how('browser', {off: 'deny', 'read-only': 'allow', ask: 'allow', auto: 'allow'});
    case 'browser-write':
      return how('browser', {off: 'deny', 'read-only': 'deny', ask: 'ask', auto: 'allow'});
    case 'browser-ui':
      return how('browser-ui', {off: 'deny', 'read-only': 'deny', ask: 'ask', auto: 'allow'});
    case 'mobile-framework-write':
      return how('mobile-framework', write);
    case 'mobile-apps-write':
      return how('mobile-apps', write);
    case 'manage-write':
      return how('manage', write);
    case 'mobile-publish':
    case 'registry-push':
      return how('mobile-publish', {never: 'deny', ask: 'ask'});
    case 'rest-read':
      return how('rest', {off: 'deny', 'read-only': 'allow', ask: 'allow', auto: 'allow'});
    case 'rest-write':
      return how('rest', {off: 'deny', 'read-only': 'deny', ask: 'ask', auto: 'allow'});
    case 'manage-export':
      // reads Maximo (rest), writes Manage/ (manage)
      return strictest(decide(policy, 'rest-read'), decide(policy, 'manage-write'));
    case 'policy-change':
      return {key: 'policy', level: 'user-only', decision: 'ask'};
    case 'ootb-write':
      return {key: 'ootb', level: 'pristine', decision: 'ask'};
    case 'upgrade':
      // writes Mobile/Framework/CUSTOMIZED and Mobile/Apps/CUSTOMIZED
      return strictest(decide(policy, 'mobile-framework-write'), decide(policy, 'mobile-apps-write'));
    case 'adb-risky':
      return how('device', {off: 'deny', 'read-only': 'deny', ask: 'ask', auto: 'ask'});
    default:
      return {decision: null};
  }
}

// ---------------------------------------------------------------- tool calls (hook)

const norm = p => path.resolve(p).replace(/\\/g, '/').toLowerCase();
const ROOT_N = norm(ROOT);
const PROTECTED = ['AGENTS.md', 'AGENTS.local.md', '.claude/settings.json', '.claude/settings.local.json', 'mdt/agent/policy-hook.mjs', 'mdt/lib/policy.mjs'].map(
  f => `${ROOT_N}/${f.toLowerCase()}`
);

/** every category a path touches: the file, a protected folder itself, or a parent of one */
export function classifyPathAll(file, cwd = ROOT) {
  if (!file || typeof file !== 'string') return [];
  file = file.replace(/^\/([a-z])\//i, '$1:/'); // Git Bash /c/Users -> c:/Users
  const p = norm(path.isAbsolute(file) ? file : path.join(cwd, file)).replace(/\/+$/, '');
  if (PROTECTED.includes(p)) return ['policy-change'];
  const within = base => p === `${ROOT_N}/${base}` || p.startsWith(`${ROOT_N}/${base}/`);
  if (within('mobile/framework/ootb') || p === `${ROOT_N}/mobile/framework/ootb.json` || within('mobile/apps/ootb')) return ['ootb-write'];
  if (within('mobile/framework/customized')) return ['mobile-framework-write'];
  if (within('mobile/apps/customized')) return ['mobile-apps-write'];
  if (within('manage')) return ['manage-write'];
  if (p === `${ROOT_N}/mobile/framework`) return ['ootb-write', 'mobile-framework-write'];
  if (p === `${ROOT_N}/mobile/apps`) return ['ootb-write', 'mobile-apps-write'];
  if (p === `${ROOT_N}/mobile`) return ['ootb-write', 'mobile-framework-write', 'mobile-apps-write'];
  return [];
}

export function classifyPath(file, cwd = ROOT) {
  return classifyPathAll(file, cwd)[0] || null;
}

// ---------------------------------------------------------------- shell commands
// Only real writes count: reading (cat, grep, diff, ls, Get-Content, ...) is never
// gated, whatever the policy. A path is "written" when it is a redirect target or
// an argument of a command that writes (for copies: the destination only).

/** Split a command line into segments of tokens. Quotes are respected; `>`/`>>` become {redirect} markers. */
export function parseShell(cmd) {
  const segs = [];
  let tokens = [];
  let cur = '';
  let has = false;
  let q = null;
  const push = () => {
    if (has) tokens.push(cur);
    cur = '';
    has = false;
  };
  const end = () => {
    push();
    if (tokens.length) segs.push(tokens);
    tokens = [];
  };
  const s = String(cmd);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === q) q = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      has = true;
    } else if (ch === '\n' || ch === ';') end();
    else if (/\s/.test(ch)) push();
    else if (ch === '&' && s[i + 1] === '&') {
      end();
      i++;
    } else if (ch === '|') {
      if (s[i + 1] === '|') i++;
      end();
    } else if (ch === '>') {
      if (/^(\d+|&|\*)$/.test(cur)) {
        cur = ''; // 2> &> *>
        has = false;
      } else push();
      if (s[i + 1] === '>') i++;
      if (s[i + 1] === '&') {
        i++; // 2>&1, >&2: duplicates a stream, writes no file
        while (/[\d-]/.test(s[i + 1] || '')) i++;
      } else tokens.push({redirect: true});
    } else if (ch === '<') push();
    else {
      cur += ch;
      has = true;
    }
  }
  end();
  return segs;
}

const NULL_TARGETS = /^(\/dev\/null|\$null|nul|null)$/i;
const PREFIXES = new Set(['sudo', 'command', 'time', 'nohup', 'env', 'exec', '&', 'call', 'start']);
const CD = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir']);
const WRITES_ALL_ARGS = new Set([
  'rm', 'rmdir', 'mkdir', 'touch', 'truncate', 'chmod', 'chown', 'tee', 'patch', 'del', 'erase', 'rd', 'md', 'unlink', 'shred',
  'mv', 'move', 'ren', 'rename', 'remove-item', 'ri', 'new-item', 'ni', 'set-content', 'sc', 'add-content', 'ac', 'clear-content',
  'clc', 'out-file', 'move-item', 'mi', 'rename-item', 'rni'
]);
const WRITES_DEST = new Set(['cp', 'copy', 'copy-item', 'cpi', 'install', 'rsync', 'ln', 'xcopy', 'robocopy', 'scp']);
const GIT_WRITES = new Set(['apply', 'checkout', 'restore', 'rm', 'mv', 'clean', 'stash', 'reset', 'am', 'merge', 'pull', 'cherry-pick', 'revert', 'rebase', 'switch']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'cmd', 'powershell', 'pwsh']);
const SCRIPTS = new Set(['node', 'python', 'python3', 'py', 'perl', 'ruby', 'deno', 'bun']);
const SCRIPT_WRITE = /writeFile|appendFile|rmSync|rmdirSync|unlinkSync|renameSync|cpSync|copyFileSync|mkdirSync|createWriteStream|open\([^)]*['"][wax+]|write_text|write_bytes|shutil\.|os\.(remove|rename|unlink|makedirs)|Set-Content|Out-File|Remove-Item|Copy-Item|Move-Item/;

// Raw adb is classified like the mdt command that does the same thing, so it follows
// `device` / `device-ui`. Commands that can lose data (AGENTS.md "Never": uninstall,
// clear app data, delete files, change settings) always ask.
const ADB_READ = /^(devices|version|get-state|get-serialno|logcat\s+-d|forward\s+--list|exec-out\s+screencap|shell\s+(getprop|dumpsys|pm\s+list|pidof|cat\s+\/proc|wm\s+size|ps))\b/i;
const ADB_UI = /^shell\s+input\s/i;
const ADB_RISKY =
  /^(uninstall|reboot|root|unroot|remount|disable-verity|enable-verity|sideload|(shell|exec-out)\s+(.*[\s;&|'"])?(pm\s+(clear|uninstall|disable|reset-permissions)|cmd\s+package\s+(clear|uninstall)|rm|rmdir|mv|settings\s+(put|delete|reset)|svc|reboot|wipe)\b)/i;
// commands that only filter the output of a device command
const READ_FILTERS = new Set([
  'grep', 'egrep', 'fgrep', 'head', 'tail', 'sort', 'uniq', 'wc', 'cut', 'tr', 'findstr', 'select-string', 'sls', 'select-object',
  'select', 'where-object', 'out-string', 'measure-object', 'format-table', 'ft', 'format-list', 'fl'
]);

/** Category of one raw adb call: args = everything after `adb`. */
export function classifyAdb(args) {
  const a = [...args];
  // global options: -s/-t/-H/-P/-L take a value; -d/-e/-a don't
  while (a.length && /^-[a-zA-Z]$/.test(a[0])) a.splice(0, /^-[stHPL]$/.test(a[0]) ? 2 : 1);
  const rest = a.join(' ');
  if (ADB_RISKY.test(rest)) return 'adb-risky';
  if (ADB_READ.test(rest) && !/[;&|`$<>]/.test(rest)) return 'device-read';
  if (ADB_UI.test(rest)) return 'device-ui';
  return 'device-write';
}

const cmdName = t => path.basename(String(t).replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
const isStr = t => typeof t === 'string';

/** {cmd, args, redirects} of one segment (leading env assignments and sudo-like prefixes skipped). */
function commandOf(tokens) {
  const redirects = [];
  const words = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!isStr(tokens[i])) {
      if (isStr(tokens[i + 1])) redirects.push(tokens[++i]);
      continue;
    }
    words.push(tokens[i]);
  }
  let k = 0;
  while (k < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]) || PREFIXES.has(cmdName(words[k])))) k++;
  return {cmd: words[k] ? cmdName(words[k]) : '', raw: words[k] || '', args: words.slice(k + 1), redirects};
}

/** Paths a segment writes to (null = it writes, but the targets are unknown, e.g. via xargs). */
function writtenPaths({cmd, args}) {
  const pos = args.filter(a => !a.startsWith('-'));
  if (cmd === 'xargs') {
    // targets come from stdin: unknown
    const inner = cmdName(args.find(a => !a.startsWith('-')) || '');
    const writes = WRITES_ALL_ARGS.has(inner) || WRITES_DEST.has(inner) || ((inner === 'sed' || inner === 'perl') && args.some(a => /^-[a-z]*i/i.test(a)));
    return writes ? null : [];
  }
  if (WRITES_ALL_ARGS.has(cmd)) return pos;
  if (WRITES_DEST.has(cmd)) return pos.slice(-1);
  if ((cmd === 'sed' || cmd === 'perl') && args.some(a => /^-[a-z]*i/i.test(a) || a === '--in-place')) return pos;
  if (cmd === 'git' && GIT_WRITES.has(args.find(a => !a.startsWith('-')))) return pos.slice(1);
  if (cmd === 'find' && args.some(a => a === '-delete' || a === '-exec' || a === '-execdir')) {
    const execAt = args.findIndex(a => a === '-exec' || a === '-execdir');
    const writes = args.includes('-delete') || (execAt >= 0 && (WRITES_ALL_ARGS.has(cmdName(args[execAt + 1])) || WRITES_DEST.has(cmdName(args[execAt + 1])) || cmdName(args[execAt + 1]) === 'sed'));
    return writes ? args.slice(0, args.findIndex(a => a.startsWith('-')) < 0 ? args.length : args.findIndex(a => a.startsWith('-'))) : [];
  }
  if (cmd === 'tar' && args.some(a => /^-?[a-z]*x/.test(a) || a === '--extract')) {
    const c = args.findIndex(a => a === '-C' || a === '--directory');
    return [c >= 0 ? args[c + 1] : '.'];
  }
  if (cmd === 'unzip' || cmd === 'expand-archive') {
    const d = args.findIndex(a => a === '-d' || /^-destinationpath$/i.test(a));
    return [d >= 0 ? args[d + 1] : '.'];
  }
  if (cmd === 'curl' || cmd === 'wget' || cmd === 'invoke-webrequest' || cmd === 'iwr') {
    const o = args.findIndex(a => a === '-o' || a === '-O' || a === '--output' || /^-outfile$/i.test(a));
    return o >= 0 ? [args[o + 1]] : [];
  }
  if (cmd === 'dd') return args.filter(a => a.startsWith('of=')).map(a => a.slice(3));
  return [];
}

function mdtArgsOf({cmd, args}) {
  if (cmd === 'mdt' || cmd === 'mdt.cmd' || cmd === 'mdt.sh') return args;
  if (cmd === 'node' && args[0] && /mdt\.mjs$/i.test(args[0])) return args.slice(1);
  return null;
}

/** Categories found in a shell command, plus whether it is one simple mdt call. */
export function classifyCommand(cmdline, cwd = ROOT, depth = 0) {
  const classes = new Set();
  const text = String(cmdline);
  // command substitutions run too: classify them as well
  const subs = [...text.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)].map(m => m[1] ?? m[2]);
  const segs = parseShell(text);
  let dir = cwd;
  const addPath = p => {
    for (const c of classifyPathAll(p, dir)) classes.add(c);
  };
  for (const tokens of segs) {
    const seg = commandOf(tokens);
    for (const r of seg.redirects) if (!NULL_TARGETS.test(r)) addPath(r);
    if (!seg.cmd) continue;
    if (CD.has(seg.cmd)) {
      const to = seg.args.find(a => !a.startsWith('-'));
      if (to) dir = path.resolve(dir, to.replace(/^\/([a-z])(\/|$)/i, '$1:/')); // Git Bash /c/Users -> c:/Users, /c -> c:/
      continue;
    }
    const margs = mdtArgsOf(seg);
    if (margs) {
      const cls = classifyMdt(margs);
      if (cls) classes.add(cls);
      continue;
    }
    if (seg.cmd === 'adb') {
      classes.add(classifyAdb(seg.args));
      continue;
    }
    if (['podman', 'docker', 'skopeo'].includes(seg.cmd) && ['push', 'copy'].includes(seg.args.find(a => !a.startsWith('-')))) {
      classes.add('registry-push');
      continue;
    }
    if (SHELLS.has(seg.cmd) && depth < 3) {
      const ci = seg.args.findIndex(a => /^(-c|\/c|-command|-c[a-z]*)$/i.test(a));
      if (ci >= 0 && seg.args[ci + 1]) for (const c of classifyCommand(seg.args.slice(ci + 1).join(' '), dir, depth + 1).classes) classes.add(c);
      continue;
    }
    if (SCRIPTS.has(seg.cmd)) {
      // inline scripts: count as a write only if they use a write API on a protected path
      if (seg.args.some(a => SCRIPT_WRITE.test(a))) for (const a of seg.args) for (const m of a.match(/[\w./\\:-]+/g) || []) addPath(m);
      continue;
    }
    const w = writtenPaths(seg);
    if (w === null) for (const t of segs.flat().filter(isStr)) addPath(t);
    else for (const p of w) if (p) addPath(p);
  }
  for (const s of subs) if (depth < 3) for (const c of classifyCommand(s, dir, depth + 1).classes) classes.add(c);
  // simple: mdt/adb calls, cd, and filters of their output; no file redirects, no $(...)
  const parsed = segs.map(commandOf);
  const isDeviceCall = s => !!mdtArgsOf(s) || s.cmd === 'adb';
  const simple =
    !subs.length &&
    parsed.some(isDeviceCall) &&
    parsed.every(s => (isDeviceCall(s) || CD.has(s.cmd) || READ_FILTERS.has(s.cmd)) && s.redirects.every(r => NULL_TARGETS.test(r)));
  return {classes: [...classes], simple};
}

const RANK = {deny: 3, ask: 2, allow: 1};
const advice = 'The user decides this in AGENTS.local.md (`mdt policy set ...` in their own terminal).';

/** Combined decision for a Claude Code tool call. */
export function decideToolCall(toolName, input, policy) {
  let classes = [];
  let simple = false;
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(toolName)) {
    const c = classifyPath(input.file_path || input.notebook_path || input.path, input.cwd);
    if (c) classes = [c];
    simple = true;
  } else if (/^(Bash|PowerShell)$/.test(toolName)) {
    const r = classifyCommand(input.command || '', input.cwd || ROOT);
    classes = r.classes;
    simple = r.simple;
  }
  if (!classes.length) return null;
  let best = null;
  for (const cls of classes) {
    const d = decide(policy, cls);
    if (!d.decision) continue;
    if (!best || RANK[d.decision] > RANK[best.decision]) best = {...d, cls};
  }
  if (!best) return null;
  // only plain mdt/adb calls (or a direct file edit) may be auto-allowed
  if (best.decision === 'allow' && !simple) return null;
  const what = {
    'device-read': 'reading from the device',
    'device-write': 'installing/reloading on the device',
    'device-ui': 'driving the app UI on the device',
    'browser-read': 'reading from the browser preview',
    'browser-write': 'starting/reloading/stopping the browser preview',
    'browser-ui': 'driving the app UI in the browser',
    'adb-risky': 'a raw adb command that can lose device data (uninstall, pm clear, rm, settings, reboot)',
    'mobile-framework-write': 'changing framework sources (Mobile/Framework/CUSTOMIZED)',
    'mobile-apps-write': 'changing app sources (Mobile/Apps/CUSTOMIZED)',
    'manage-write': 'changing Manage configuration files (Manage/)',
    'ootb-write': "changing IBM's pristine sources (OOTB: only via mdt mobile ootb during an upgrade)",
    upgrade: 'merging a new IBM release into CUSTOMIZED',
    'mobile-publish': 'uploading an app to a Maximo server',
    'rest-read': 'reading from Maximo over REST',
    'rest-write': 'writing to Maximo over REST',
    'manage-export': 'exporting from Maximo into Manage/',
    'registry-push': 'pushing an image to a registry',
    'policy-change': "changing the agent policy or its enforcement (user's call)"
  }[best.cls] || (String(best.cls).startsWith('manage-import') ? `writing Manage ${String(best.cls).split(':')[1] || 'configuration'} to Maximo` : best.cls);
  const reason =
    best.decision === 'deny'
      ? `mdt policy: ${what} is blocked (${best.key}: ${best.level}). ${advice}`
      : best.decision === 'ask'
        ? `mdt policy: ${what} needs your approval (${best.key}: ${best.level}).`
        : `mdt policy: ${what} allowed (${best.key}: ${best.level}).`;
  return {decision: best.decision, reason, cls: best.cls};
}
