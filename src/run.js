import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PRELOAD_DIR = fileURLToPath(new URL('../preload', import.meta.url));
const MAX_OUTPUT = 4_000_000;
const WINDOWS = process.platform === 'win32';
const running = new Set();

/** Quote one argument for cmd.exe. */
function winQuote(arg) {
  if (arg !== '' && !/[\s"&|<>^()%!;,=]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** The command as a person would type it. */
export function showCommand(command) {
  const plain = WINDOWS ? /^[\w@+=:,./\\-]+$/ : /^[\w@%+=:,./-]+$/;
  return command.map((a) => (plain.test(a) ? a : `"${a.replace(WINDOWS ? /(")/g : /(["$`\\])/g, '\\$1')}"`)).join(' ');
}

/** Temp folder with a `node` wrapper, so scripts that set NODE_OPTIONS themselves still get the clock. */
export function createSession() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'datebomb-'));
  let shims = null;
  if (!WINDOWS) {
    const node = which('node');
    if (node) {
      shims = path.join(dir, 'bin');
      fs.mkdirSync(shims);
      const flag = nodeFlag();
      const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
      fs.writeFileSync(
        path.join(shims, 'node'),
        `#!/bin/sh\ncase "$NODE_OPTIONS" in\n  *${quote(PRELOAD_DIR.replace(/\\/g, '/') + '/node.cjs')}*) ;;\n  *) NODE_OPTIONS="$NODE_OPTIONS "${quote(flag)}; export NODE_OPTIONS ;;\nesac\nexec ${quote(node)} "$@"\n`,
        { mode: 0o755 },
      );
    }
  }
  const remove = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  process.once('exit', remove); // Ctrl+C and closed pipes leave through process.exit()
  return {
    dir,
    shims,
    count: 0,
    dispose() {
      process.off('exit', remove);
      remove();
    },
  };
}

function which(name) {
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const file = path.join(entry || '.', name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return path.resolve(file);
    } catch {}
  }
  return null;
}

function nodeFlag() {
  // Forward slashes: NODE_OPTIONS treats a backslash in quotes as an escape.
  return `--require ${JSON.stringify(path.join(PRELOAD_DIR, 'node.cjs').replace(/\\/g, '/'))}`;
}

function buildEnv(session, offsetMs, beacon, faketime) {
  const env = { ...process.env };
  env.DATEBOMB_OFFSET_MS = String(faketime ? 0 : offsetMs);
  env.DATEBOMB_BEACON = beacon;
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ? env.NODE_OPTIONS + ' ' : ''}${nodeFlag()}`;
  env.PYTHONPATH = [path.join(PRELOAD_DIR, 'python'), env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  env.PYTHONDONTWRITEBYTECODE ??= '1';
  env.npm_config_update_notifier = 'false';
  if (session.shims) env.PATH = `${session.shims}${path.delimiter}${env.PATH || ''}`;
  if (faketime) {
    const key = process.platform === 'darwin' ? 'DYLD_INSERT_LIBRARIES' : 'LD_PRELOAD';
    env[key] = [faketime, env[key]].filter(Boolean).join(process.platform === 'darwin' ? ':' : ' ');
    if (process.platform === 'darwin') env.DYLD_FORCE_FLAT_NAMESPACE = '1';
    env.FAKETIME = `${offsetMs < 0 ? '-' : '+'}${Math.abs(Math.round(offsetMs / 1000))}`;
    env.DONT_FAKE_MONOTONIC = '1';
    env.FAKETIME_DONT_RESET = '1';
    env.NO_FAKE_STAT = '1';
  }
  return env;
}

/**
 * Run the command once with the clock moved by `offsetMs`.
 * @returns {Promise<{code:number, output:string, duration:number, timedOut:boolean, missing:boolean, seen:object[]}>}
 */
export function runShifted(session, command, { offsetMs, cwd, timeoutMs, inherit = false, faketime = null, plain = false }) {
  const beacon = path.join(session.dir, `run-${++session.count}`);
  fs.mkdirSync(beacon);
  const env = plain ? { ...process.env } : buildEnv(session, offsetMs, beacon, faketime);
  // One argument means a whole shell line: datebomb "npm test && npm run e2e".
  const useShell = WINDOWS || command.length === 1;
  const started = Date.now();
  const options = {
    cwd,
    env,
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    detached: !WINDOWS && !inherit,
    windowsHide: true,
    shell: useShell,
  };
  return new Promise((resolve) => {
    const child =
      WINDOWS && command.length > 1
        ? spawn(command.map(winQuote).join(' '), options)
        : useShell
          ? spawn(command[0], options)
          : spawn(command[0], command.slice(1), options);
    running.add(child);
    const chunks = [];
    let size = 0;
    const collect = (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      while (size > MAX_OUTPUT && chunks.length > 1) size -= chunks.shift().length;
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    let timedOut = false;
    const timer = timeoutMs && setTimeout(() => ((timedOut = true), kill(child)), timeoutMs);
    let done = false;
    const finish = (code, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      running.delete(child);
      // What a run leaves behind (a server, say) would hold its port and fail the next run.
      if (!WINDOWS && !inherit && child.pid) kill(child);
      const output = Buffer.concat(chunks).toString('utf8');
      const missing = error?.code === 'ENOENT' || code === 127 || (WINDOWS && code === 9009);
      resolve({ code: code ?? 1, output, duration: Date.now() - started, timedOut, missing, seen: readBeacons(beacon) });
      fs.rm(beacon, { recursive: true, force: true }, () => {});
    };
    child.on('error', (error) => finish(127, error));
    child.on('close', (code) => finish(code));
    // A grandchild that keeps the pipe open must not hang the run.
    child.on('exit', (code) => setTimeout(() => finish(code), 3000).unref());
  });
}

function readBeacons(dir) {
  const seen = [];
  for (const name of fs.readdirSync(dir)) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (!info.launcher) seen.push(info);
    } catch {}
  }
  return seen;
}

function kill(child) {
  try {
    if (WINDOWS) spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

export function killAll() {
  for (const child of running) kill(child);
}

/** Full path of libfaketime, or null. */
export function findFaketime() {
  if (WINDOWS) return null;
  const given = process.env.DATEBOMB_LIBFAKETIME;
  if (given) return fs.existsSync(given) ? given : null;
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch] || process.arch;
  const candidates =
    process.platform === 'darwin'
      ? ['/opt/homebrew/lib/faketime/libfaketime.1.dylib', '/usr/local/lib/faketime/libfaketime.1.dylib']
      : [`/usr/lib/${arch}-linux-gnu/faketime/libfaketimeMT.so.1`, '/usr/lib64/faketime/libfaketimeMT.so.1', '/usr/lib/faketime/libfaketimeMT.so.1', '/usr/local/lib/faketime/libfaketimeMT.so.1'];
  return candidates.find((f) => fs.existsSync(f)) || null;
}
