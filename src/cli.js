import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workflow } from './ci.js';
import { addDays, dayString, daysBetween, minuteString, parseWhen, weekday } from './dates.js';
import { ahead, clockLine, painter, renderGithub, renderText } from './report.js';
import { createSession, findFaketime, killAll, runShifted, showCommand } from './run.js';
import { DatebombError, DEFAULT_DAYS, defaultDays, scan } from './scan.js';

const HELP = `datebomb: the exact day your tests will break

Usage
  npx datebomb [options] <test command>
  npx datebomb --at <date> <test command>
  npx datebomb ci [test command]

Runs your test command with a shifted clock: today, then 30 days, 90 days,
1, 2 and 5 years ahead, and on the next 31 December. When a test fails out there, it searches for the first
day it fails. Your code and tests are not changed.

Examples
  npx datebomb npm test
  npx datebomb npx vitest run test/auth.test.ts    one file is much faster
  npx datebomb --until 2030-01-01 npm test
  npx datebomb python -m pytest -q
  npx datebomb "npm run build && npm test"         quotes for a shell line
  npx datebomb --at 2027-01-01 npm test            one run on that day, live output
  npx datebomb ci > .github/workflows/datebomb.yml weekly check on GitHub

Options (before the command)
  --days <list>     days ahead to try (default ${DEFAULT_DAYS.join(',')}
                    and the next 31 December)
  --until <date>    look ahead up to this date
  --from <date>     pretend today is this date, for example to try an old commit
  --hour            also find the hour
  --at <date>       only run once at this date, or 2027-01-01T13:30
  --jobs <n>        runs at the same time (default 1; your tests must allow it)
  --timeout <s>     limit for one run (default 600)
  --max-runs <n>    stop searching after this many runs (default 60)
  --faketime        move the clock with libfaketime, for programs other than
                    Node.js and Python (Linux, macOS; must be installed)
  --json            machine-readable result on stdout
  --github          also print GitHub annotations
  -h, --help        this text
  -v, --version     version number

Dates are in your time zone. Set TZ to use another one: TZ=UTC npx datebomb ...

Exit codes
  0  no time bomb found
  1  at least one test breaks on a later date, or only on some days
  2  could not check: tests fail today, the clock was never seen, wrong usage
     (--at passes on the exit code of your command)
`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const o = { days: null, until: null, from: null, at: null, hour: false, jobs: 1, timeoutMs: 600_000, maxRuns: 60, faketime: false, json: false, github: false, help: false, version: false, ci: false, command: [] };
  let i = 0;
  const value = (flag, inline) => {
    const v = inline ?? argv[++i];
    if (v === undefined || v === '') throw new UsageError(`${flag} needs a value`);
    return v;
  };
  const count = (flag, inline) => {
    const v = value(flag, inline);
    if (!/^\d+$/.test(v) || Number(v) < 1) throw new UsageError(`${flag} needs a whole number above 0, got "${v}"`);
    return Number(v);
  };
  const date = (flag, inline) => {
    const v = value(flag, inline);
    const parsed = parseWhen(v);
    if (!parsed) throw new UsageError(`${flag} needs a date like 2027-01-01, got "${v}"`);
    return parsed;
  };
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      i++;
      break;
    }
    if (!arg.startsWith('-')) break;
    const [flag, inline] = /^--[^=]+=/.test(arg) ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg];
    if (flag === '-h' || flag === '--help') o.help = true;
    else if (flag === '-v' || flag === '--version') o.version = true;
    else if (flag === '--hour') o.hour = true;
    else if (flag === '--json') o.json = true;
    else if (flag === '--github') o.github = true;
    else if (flag === '--faketime') o.faketime = true;
    else if (flag === '--jobs' || flag === '-j') o.jobs = count(flag, inline);
    else if (flag === '--timeout') o.timeoutMs = Math.min(count(flag, inline) * 1000, 2 ** 31 - 1); // the longest a timer can wait
    else if (flag === '--max-runs') o.maxRuns = count(flag, inline);
    else if (flag === '--until') o.until = date(flag, inline).ms;
    else if (flag === '--from') o.from = date(flag, inline);
    else if (flag === '--at') o.at = date(flag, inline);
    else if (flag === '--days') {
      o.days = value(flag, inline).split(',').map((d) => {
        if (!/^\d+$/.test(d.trim()) || Number(d) < 1 || Number(d) > 36525) throw new UsageError(`--days needs numbers like 30,90,365, got "${d}"`);
        return Number(d);
      });
    } else throw new UsageError(`unknown option ${flag}`);
  }
  o.command = argv.slice(i);
  if (o.command[0] === 'ci' && i === 0) {
    o.ci = true;
    o.command = o.command.slice(o.command[1] === '--' ? 2 : 1);
  }
  return o;
}

export async function main(argv = process.argv.slice(2)) {
  const c = painter(process.stdout);
  const fail = (message, details = []) => {
    const e = painter(process.stderr);
    process.stderr.write(`${e.red('datebomb:')} ${message}\n${details.map((d) => `  ${d}\n`).join('')}`);
    return 2;
  };
  let o;
  try {
    o = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) return fail(error.message, ['Try: npx datebomb --help']);
    throw error;
  }
  if (o.help) return process.stdout.write(HELP), 0;
  if (o.version) {
    const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return process.stdout.write(`${version}\n`), 0;
  }
  // `datebomb ... | head`
  process.stdout.on('error', (error) => {
    if (error.code !== 'EPIPE') throw error;
    killAll();
    process.exit(2);
  });
  const cwd = process.cwd();
  if (o.ci) return process.stdout.write(workflow(cwd, o.command.length ? showCommand(o.command) : null)), 0;
  if (!o.command.length) return fail('which command runs your tests?', ['For example: npx datebomb npm test']);

  let faketime = null;
  if (o.faketime) {
    faketime = findFaketime();
    if (!faketime) {
      return fail(
        process.platform === 'win32' ? 'libfaketime does not exist for Windows' : 'libfaketime was not found',
        process.platform === 'win32' ? ['Node.js and Python tests work without it.'] : ['Install it (apt install faketime, brew install libfaketime) or set DATEBOMB_LIBFAKETIME to the library file.'],
      );
    }
  }
  const quit = (signal) => {
    killAll();
    process.exit(128 + os.constants.signals[signal]);
  };
  process.once('SIGINT', quit).once('SIGTERM', quit);

  // A bare date keeps the present time of day.
  const moment = ({ ms, hasTime }) => {
    const now = new Date();
    return hasTime ? ms : new Date(ms).setHours(now.getHours(), now.getMinutes(), now.getSeconds());
  };
  if (o.at) {
    const when = moment(o.at);
    process.stderr.write(c.dim(`datebomb: running at ${minuteString(when)}\n`));
    const session = createSession();
    try {
      const run = await runShifted(session, o.command, { offsetMs: when - Date.now(), cwd, inherit: true, faketime });
      if (run.missing) return fail(`could not start: ${showCommand(o.command)}`);
      if (!run.seen.length && !faketime) process.stderr.write(`${c.yellow('datebomb: your test command never saw the shifted clock, so this ran at the real date')}\n`);
      return run.code;
    } finally {
      session.dispose();
    }
  }

  const from = o.from && moment(o.from);
  if (o.until !== null && daysBetween(from ?? Date.now(), o.until) < 1) return fail('--until has to be a day after today');
  const quiet = o.json;
  const live = !quiet && process.stdout.isTTY;
  const say = (line) => quiet || process.stdout.write(`${line}\n`);
  const status = (text) => live && process.stdout.write(`\r\x1b[2K${text}`);
  let searching = false;
  let count = 0;

  say(`${c.bold('datebomb')}  ${showCommand(o.command)}\n`);
  const onEvent = (e) => {
    const label = `${ahead(e.day).padEnd(11)} ${dayString(e.ms)} ${weekday(e.ms)}`;
    if (e.type === 'start') {
      count++;
      return status(c.dim(`  ${label}  running (run ${count})`));
    }
    status('');
    const bad = e.result.failures.size;
    const seconds = `${(e.result.duration / 1000).toFixed(1)} s`;
    if (e.kind === 'control' || e.kind === 'horizon') {
      say(`  ${label}  ${bad ? c.red(e.result.failures.has('(the command)') ? 'failed' : `${bad} failed`) : c.green('pass')}  ${c.dim(seconds)}`);
    } else {
      if (!searching) say(c.dim('\n  searching for the first day'));
      searching = true;
      say(c.dim(`  ${label}  `) + (bad ? c.red('fail') : c.green('pass')) + c.dim(e.kind === 'again' ? '  same day again, to rule out a flaky test' : e.kind === 'check' ? '  cross-check' : ''));
    }
  };

  let result;
  try {
    result = await scan(o.command, {
      cwd,
      days: o.days || defaultDays(from ?? Date.now(), o.until !== null ? [...DEFAULT_DAYS, 3652, 7305] : DEFAULT_DAYS),
      until: o.until,
      from,
      hour: o.hour,
      jobs: o.jobs,
      timeoutMs: o.timeoutMs,
      maxRuns: o.maxRuns,
      faketime,
      onEvent,
    });
  } catch (error) {
    if (!(error instanceof DatebombError)) throw error;
    status('');
    if (o.json) process.stdout.write(`${JSON.stringify({ error: error.code, message: error.message, details: error.details }, null, 2)}\n`);
    return fail(error.message, error.details);
  }
  if (o.json) process.stdout.write(`${JSON.stringify({ ...result, now: new Date(result.now).toISOString() }, null, 2)}\n`);
  else say(`\n  ${c.dim(`clock ${clockLine(result.clock)}. Time zone ${result.timezone}.`)}\n\n${renderText(result, c)}`);
  if (o.github) {
    const annotations = renderGithub(result);
    if (annotations) (o.json ? process.stderr : process.stdout).write(`${annotations}\n`);
  }
  return result.bombs.length || result.someDays.length ? 1 : 0;
}
