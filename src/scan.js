import fs from 'node:fs';
import path from 'node:path';
import { findCulprit, findDates, hintDays } from './culprit.js';
import { addDays, dayString, daysBetween, startOfDay, weekday } from './dates.js';
import { parseFailures, stripAnsi, tail } from './failures.js';
import { createSession, runShifted, showCommand } from './run.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A problem to explain in one line, not a crash. */
export class DatebombError extends Error {
  constructor(message, code, details = []) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const DEFAULT_DAYS = [30, 90, 365, 730, 1826];

/** The default days plus the next 31 December, the one day of the year that breaks most date code. */
export function defaultDays(now = Date.now(), base = DEFAULT_DAYS) {
  const eve = daysBetween(now, new Date(new Date(now).getFullYear(), 11, 31).getTime());
  return eve > 0 ? [...base, eve] : base;
}
const WHOLE = '(the command)';

/** Dates inside a test name change with the clock; the test does not. */
const idOf = (f) => f.id.replace(/\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?/g, '<date>');

/**
 * @param {string[]} command
 * @param {object} [options]
 */
export async function scan(command, options = {}) {
  const {
    cwd = process.cwd(),
    days = null,
    until = null,
    from = null,
    hour = false,
    jobs = 1,
    timeoutMs = 10 * MINUTE,
    maxRuns = 60,
    faketime = null,
    onEvent = () => {},
  } = options;
  const session = createSession();
  // "today", which --from can move
  const now = from ?? Date.now();
  const at = (day) => addDays(now, day);
  const probes = new Map();
  let limit = timeoutMs;
  let runs = 0;

  // it.each(['2026-01-01', '2027-01-01']): there the date in the name tells tests apart.
  const listed = new Set();
  const keyOf = (f) => (listed.has(idOf(f)) ? f.id : idOf(f));
  const separate = (results) => {
    for (const { found } of results) {
      const ids = new Map();
      for (const f of found) {
        const id = idOf(f);
        if (ids.has(id) && ids.get(id) !== f.id) listed.add(id);
        ids.set(id, f.id);
      }
    }
    if (listed.size) for (const r of results) if (r.found.length) r.failures = new Map(r.found.map((f) => [keyOf(f), f]));
  };

  const execute = async (ms) => {
    runs++;
    const result = await runShifted(session, command, { offsetMs: Math.round(ms - Date.now()) || 1, cwd, timeoutMs: limit, faketime });
    const failures = new Map();
    const found = result.code !== 0 || result.timedOut ? parseFailures(result.output, cwd) : [];
    if (result.code !== 0 || result.timedOut) {
      for (const f of found) failures.set(keyOf(f), f);
      if (!failures.size) {
        const message = result.timedOut ? `timed out after ${Math.round(limit / 1000)} s` : tail(result.output, 1)[0] || `exit code ${result.code}`;
        failures.set(WHOLE, { id: WHOLE, file: null, name: WHOLE, message, line: null });
      }
    }
    return { ...result, failures, found };
  };

  /** Run at a moment, once; later callers get the same answer. */
  const probe = (ms, kind = 'search') => {
    if (!probes.has(ms)) {
      const run = async () => {
        onEvent({ type: 'start', kind, ms, day: daysBetween(now, ms) });
        const result = { ms, confirmed: new Set(), flaky: new Set(), ...(await execute(ms)) };
        onEvent({ type: 'end', kind, ms, day: daysBetween(now, ms), result });
        return result;
      };
      probes.set(ms, run());
    }
    return probes.get(ms);
  };
  const settled = async () => (await Promise.all(probes.values())).sort((a, b) => a.ms - b.ms);

  /** Run a failing moment again. What does not fail twice is flaky, not a bomb. */
  const confirm = async (result, ids) => {
    const open = ids.filter((id) => result.failures.has(id) && !result.confirmed.has(id));
    if (!open.length) return;
    onEvent({ type: 'start', kind: 'again', ms: result.ms, day: daysBetween(now, result.ms) });
    const again = await execute(result.ms);
    onEvent({ type: 'end', kind: 'again', ms: result.ms, day: daysBetween(now, result.ms), result: again });
    for (const id of [...result.failures.keys()]) {
      if (failsIn(again, id, result.failures.get(id))) result.confirmed.add(id);
      else {
        result.failures.delete(id);
        flaky.set(id, true);
      }
    }
  };
  const flaky = new Map();

  try {
    // 1. Today, with the clock replaced but not moved.
    onEvent({ type: 'start', kind: 'control', ms: now, day: 0 });
    const control = { ms: now, confirmed: new Set(), ...(await execute(now)) };
    onEvent({ type: 'end', kind: 'control', ms: now, day: 0, result: control });
    if (control.missing) throw new DatebombError(`could not start: ${showCommand(command)}`, 'missing', tail(control.output, 3));
    if (control.code !== 0 || control.timedOut) {
      const first = [...control.failures.values()][0];
      if (from === null && !control.timedOut) {
        // Is that the tests, or datebomb's own clock?
        const plain = await runShifted(session, command, { offsetMs: 0, cwd, timeoutMs: limit, plain: true });
        if (plain.code === 0) {
          throw new DatebombError("your tests pass on their own, but not with datebomb's clock in place, even at today's date", 'clock', [
            ...[...control.failures.values()].slice(0, 5).map((f) => `${f.id}: ${f.message}`),
            'Please report this. --faketime moves the clock in another way.',
          ]);
        }
      }
      throw new DatebombError(
        control.timedOut ? 'the test command did not finish today' : `your tests already fail ${from === null ? 'today' : `on ${dayString(now)}`}, so there is nothing to compare with`,
        'red',
        control.timedOut
          ? [`It was stopped after ${Math.round(limit / 1000)} s (--timeout). Does it end by itself without datebomb? Watch modes do not.`]
          : first && first.name !== WHOLE ? [...control.failures.values()].slice(0, 5).map((f) => f.id) : tail(control.output, 6),
      );
    }
    const clock = describeClock(tested(control.seen), now, faketime);
    if (!tested(control.seen).length && !faketime) {
      throw new DatebombError('your test command never saw the shifted clock', 'blind', blindHelp(cwd));
    }
    probes.set(now, Promise.resolve(control));
    limit = Math.min(timeoutMs, Math.max(2 * MINUTE, control.duration * 6));

    // 2. Look ahead.
    const last = until === null ? null : daysBetween(now, until);
    let horizons = [...new Set(days || defaultDays(now))].filter((d) => last === null || d < last).sort((a, b) => a - b);
    if (last !== null) horizons.push(last);
    await pool(horizons.map((d) => () => probe(at(d), 'horizon')), jobs);

    const horizonResults = [];
    for (const d of horizons) horizonResults.push({ day: d, result: await probe(at(d)) });
    // The clock has to have moved in these runs, not only in the control.
    const blindRun = horizonResults.find(({ result }) => !result.failures.size && !faketime && !movedClock(result));
    if (blindRun) throw new DatebombError('your test command never saw the shifted clock', 'blind', blindHelp(cwd));
    separate(horizonResults.map(({ result }) => result));
    const seenConfirmed = new Set();
    for (const { result } of horizonResults) {
      const fresh = [...result.failures.keys()].filter((id) => !seenConfirmed.has(id));
      if (fresh.length) await confirm(result, fresh);
      for (const id of result.confirmed) seenConfirmed.add(id);
    }

    // 3. Narrow every failing test down to its first day.
    const tests = new Map();
    for (const { result } of horizonResults) for (const [id, f] of result.failures) if (!tests.has(id)) tests.set(id, f);
    const evidence = async (id, failure) => {
      const passes = [];
      const fails = [];
      for (const r of await settled()) (failsIn(r, id, failure) ? fails : passes).push(r);
      return { passes, fails };
    };
    const hinted = new Set();
    const hintsLeft = new Map();
    const budget = () => runs < maxRuns;

    const narrow = async (id, failure) => {
      for (;;) {
        const { passes, fails } = await evidence(id, failure);
        if (!fails.length) return null; // flaky after all
        const hi = fails[0];
        const lo = passes.filter((p) => p.ms < hi.ms).pop() || control;
        const gap = daysBetween(lo.ms, hi.ms);
        if (gap <= 1 || !budget()) {
          if (budget() && !hi.confirmed.has(id)) {
            await confirm(hi, [id]);
            if (!hi.failures.has(id)) continue;
          }
          return { lo, hi, gap, passes, fails };
        }
        const from = daysBetween(now, lo.ms);
        const to = daysBetween(now, hi.ms);
        let points = [];
        if (!hintsLeft.has(id)) hintsLeft.set(id, 4);
        if (hintsLeft.get(id) > 0) {
          const hints = hintDays([failure], cwd, startOfDay(lo.ms), startOfDay(hi.ms));
          const newYear = new Date(new Date(lo.ms).getFullYear() + 1, 0, 1).getTime();
          if (newYear < hi.ms) hints.push(addDays(newYear, -1));
          for (const day of hints) {
            // The day of the literal and the day after are the usual suspects.
            const d = daysBetween(now, day);
            const fresh = [d + 1, d, d - 1].filter((x) => x > from && x < to && !hinted.has(`${id}|${x}`));
            if (!fresh.length) continue;
            hinted.add(`${id}|${fresh[0]}`);
            hintsLeft.set(id, hintsLeft.get(id) - 1);
            points = [fresh[0]];
            break;
          }
        }
        if (!points.length) {
          const n = Math.min(jobs, to - from - 1);
          for (let i = 1; i <= n; i++) points.push(from + Math.round(((to - from) * i) / (n + 1)));
        }
        await pool([...new Set(points)].map((d) => () => probe(at(d))), jobs);
      }
    };

    const bombs = [];
    const someDays = [];
    const skewed = [];
    for (const [id, failure] of tests) {
      let found = null;
      let mono = true;
      for (let round = 0; round < 4; round++) {
        const known = await evidence(id, failure);
        // Already passes again further ahead: there is no first day to search for.
        if (known.fails.length && known.passes.at(-1).ms > known.fails[0].ms) {
          found = { hi: known.fails[0], lo: known.passes.filter((p) => p.ms < known.fails[0].ms).pop() || control };
          mono = false;
          break;
        }
        found = await narrow(id, failure);
        if (!found) break;
        const isMono = async () => {
          const { passes, fails } = await evidence(id, failure);
          return !passes.length || !fails.length || passes.at(-1).ms < fails[0].ms;
        };
        mono = await isMono();
        if (!mono || !budget()) break;
        // Is it really "from this day on"? Try other weekdays and days of the month around it.
        const d = daysBetween(now, found.hi.ms);
        await pool([d + 1, d + 3, d + 10, d - 3].filter((x) => x > 0).map((x) => () => probe(at(x), 'check')), jobs);
        mono = await isMono();
        const { fails } = await evidence(id, failure);
        if (!mono || fails[0].ms === found.hi.ms) break;
      }
      if (!found) continue;
      const base = { id, file: failure.file, test: failure.name };

      // Fails as soon as the clock leaves the present: two clocks disagree, no date involved.
      if (daysBetween(now, found.hi.ms) <= 1 && budget()) {
        const soon = await probe(now + 5 * MINUTE, 'check');
        if (failsIn(soon, id, failure)) {
          skewed.push({ ...base, message: failure.message });
          continue;
        }
      }

      if (!mono) {
        const d = daysBetween(now, found.hi.ms);
        if (budget()) await pool([-3, -2, -1, 1, 2, 3].map((x) => d + x).filter((x) => x > 0).map((x) => () => probe(at(x), 'check')), jobs);
        // Month ends and New Year's Eve: look at the next ones too.
        const first = (await evidence(id, failure)).fails[0].ms;
        if (budget() && new Date(addDays(first, 1)).getDate() === 1) {
          const e = new Date(first);
          const time = [e.getHours(), e.getMinutes(), e.getSeconds(), e.getMilliseconds()];
          const more = [new Date(e.getFullYear(), e.getMonth() + 2, 0, ...time), new Date(e.getFullYear() + 1, e.getMonth() + 1, 0, ...time)];
          await pool(more.map((x) => () => probe(x.getTime(), 'check')), jobs);
        }
        const { passes, fails } = await evidence(id, failure);
        const failDays = fails.map((r) => r.ms);
        const passDays = passes.map((r) => r.ms);
        const shown = failureAt(fails[0], id) || failure;
        someDays.push({
          ...base,
          message: shown.message,
          line: shown.line,
          pattern: describePattern(failDays, passDays),
          failedOn: failDays.map(dayString),
          passedOn: passDays.filter((ms) => ms > now).map(dayString),
        });
        continue;
      }

      const shown = failureAt(found.hi, id) || failure;
      const bomb = { ...base, message: shown.message, line: shown.line, frame: shown.frame };
      if (found.gap > 1) {
        bombs.push({ ...bomb, date: null, after: dayString(found.lo.ms), before: dayString(found.hi.ms), inDays: daysBetween(now, found.lo.ms), firstFail: found.hi.ms, culprit: null });
        continue;
      }
      let firstFail = found.hi.ms;
      let from = null;
      if (hour) {
        let lo = found.lo.ms;
        let hi = found.hi.ms;
        while (hi - lo > HOUR && budget()) {
          const mid = lo + Math.max(HOUR, Math.round((hi - lo) / 2 / HOUR) * HOUR);
          if (mid >= hi) break;
          if (failsIn(await probe(mid), id, failure)) hi = mid;
          else lo = mid;
        }
        firstFail = hi;
        from = { after: lo, before: hi };
      } else if (budget()) {
        // Probes run at the present time of day. Did it go off earlier, on the day before?
        const midnight = startOfDay(found.hi.ms);
        const evening = midnight - 5 * MINUTE;
        if (midnight > found.lo.ms && failsIn(await probe(midnight + MINUTE / 2, 'check'), id, failure)) {
          if (evening > found.lo.ms && failsIn(await probe(evening, 'check'), id, failure)) firstFail = evening;
        }
      }
      bombs.push({
        ...bomb,
        date: dayString(firstFail),
        inDays: daysBetween(now, firstFail),
        ...(firstFail !== found.hi.ms && !hour && { late: true }),
        ...(from && { hour: { after: new Date(from.after).toISOString(), before: new Date(from.before).toISOString() } }),
        firstFail,
        culprit: findCulprit(shown.file ? shown : failure, cwd, firstFail),
      });
    }
    bombs.sort((a, b) => a.firstFail - b.firstFail || String(a.file).localeCompare(String(b.file)));

    const end = horizons.length ? at(horizons.at(-1)) : now;
    return {
      command: showCommand(command),
      cwd,
      now,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      clock,
      until: dayString(end),
      runs,
      horizons: horizonResults.map(({ day, result }) => ({ day, date: dayString(result.ms), ok: !result.failures.size, failed: result.failures.size })),
      bombs: bombs.map(({ firstFail, frame, id, ...b }) => b),
      someDays: someDays.map(({ id, ...b }) => b),
      skewed: skewed.map(({ id, ...b }) => b),
      flaky: [...flaky.keys()].filter((id) => !bombs.some((b) => b.id === id)),
      certificates: faketime ? [] : expiringCertificates(cwd, now, end),
      complete: budget(),
    };
  } finally {
    session.dispose();
  }
}

function failureAt(result, id) {
  return result.failures.get(id);
}

function failsIn(result, id, failure) {
  if (result.failures.has(id)) return true;
  if (!result.failures.size) return false;
  if (id === WHOLE || result.failures.has(WHOLE)) return true;
  // The whole file broke, so this test could not run.
  return [...result.failures.values()].some((f) => f.file && f.file === failure.file && f.name === '(file failed to load)');
}

/** Linters and build tools may run before a test program datebomb cannot reach. */
const tested = (seen) => seen.filter((s) => !/\/node_modules\/(eslint|prettier|typescript|rimraf|husky|lerna|nx|turbo|webpack(-cli)?|rollup|esbuild|tsup|standard|xo|concurrently|@biomejs\/biome)\//.test(s.main || ''));

function movedClock(result) {
  // Beacons carry the time each process saw when it started.
  return tested(result.seen).some((s) => Math.abs(s.now - result.ms) < 6 * HOUR);
}

/** "node (vitest)", from the processes that reported a moved clock. */
function describeClock(seen, now, faketime) {
  const names = new Map();
  for (const s of seen) {
    const m = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(s.main || '');
    const inner = /^(tinypool|jest-worker|jest-cli|vite-node|workerpool|@vitest\/.*|\.bin)$/;
    let name = /\/\.bin\/([^/]+)$/.exec(s.main || '')?.[1] || (m && !inner.test(m[1]) ? m[1] : null);
    if (!name && s.runtime === 'python') name = /-m[ ]?(\S+)/.exec(s.main || '')?.[1] || /(?:^|\/)(pytest|py\.test|unittest)\b/.exec(s.main || '')?.[1] || null;
    if (!names.has(s.runtime)) names.set(s.runtime, new Set());
    if (name) names.get(s.runtime).add(name);
  }
  return {
    seen: [...names].map(([runtime, set]) => ({ runtime, programs: [...set] })),
    processes: new Set(seen.map((s) => s.pid)).size,
    via: faketime ? 'libfaketime' : 'preload',
    verified: seen.length > 0,
  };
}

function blindHelp(cwd) {
  const lines = ['No Node.js or Python process of your tests picked up the preload, so a green result would mean nothing.'];
  try {
    const { scripts = {} } = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    const own = Object.entries(scripts).find(([, s]) => /NODE_OPTIONS=/.test(s));
    if (own && process.platform === 'win32') lines.push(`Script "${own[0]}" sets NODE_OPTIONS and may drop datebomb's preload. Call the test runner directly instead.`);
  } catch {}
  lines.push('Go, Rust, Java, Ruby, Bun, Deno and browsers are not covered. Programs that ask libc for the time can work with --faketime (Linux, macOS).');
  return lines;
}

/** A plain-words rule that fits every probe, or null. */
export function describePattern(fails, passes) {
  const dom = (ms) => new Date(ms).getDate();
  const month = (ms) => new Date(ms).getMonth();
  const names = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const lastDay = (ms) => dom(addDays(ms, 1)) === 1;
  const byWeek = [
    ['on weekends', (ms) => /S/.test(weekday(ms))],
    ['on weekdays', (ms) => !/S/.test(weekday(ms))],
    ...['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((w) => [`on ${{ Mon: 'Mondays', Tue: 'Tuesdays', Wed: 'Wednesdays', Thu: 'Thursdays', Fri: 'Fridays', Sat: 'Saturdays', Sun: 'Sundays' }[w]}`, (ms) => weekday(ms) === w]),
  ];
  const byDate = [
    ['on 29 February', (ms) => month(ms) === 1 && dom(ms) === 29],
    ["on New Year's Eve", (ms) => month(ms) === 11 && dom(ms) === 31],
    ['on the last day of the month', lastDay],
    ['on the 31st', (ms) => dom(ms) === 31],
    ['from the 29th to the end of the month', (ms) => dom(ms) >= 29],
    ['on the first day of the month', (ms) => dom(ms) === 1],
    ...names.map((n, i) => [`in ${n}`, (ms) => month(ms) === i]),
  ];
  // One sample on each side proves nothing.
  if (fails.length < 2 && !fails.every((ms) => month(ms) === 1 && dom(ms) === 29)) return null;
  const fits = ([, test]) => fails.every(test) && !passes.some(test);
  return [fails.length > 1 && byWeek.find(fits), byDate.find(fits)].filter(Boolean).map(([text]) => text).join(', or ') || null;
}

/** Certificates OpenSSL would judge by the real clock, which the preload cannot move. */
function expiringCertificates(cwd, now, end) {
  const out = [];
  const queue = [cwd];
  let visited = 0;
  while (queue.length && visited < 3000) {
    const dir = queue.shift();
    visited++;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {}
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!/^(node_modules|\.git|\.venv|venv|dist|build|\.tox|vendor)$/.test(e.name)) queue.push(full);
      } else if (/\.(pem|crt|cer|cert)$/i.test(e.name)) {
        try {
          const stat = fs.statSync(full);
          if (!stat.isFile() || stat.size > 500_000) continue;
          for (const d of findDates(fs.readFileSync(full, 'latin1'))) {
            if (d.kind === 'certificate notAfter' && d.ms > now && d.ms <= end) {
              out.push({ file: stripAnsi(path.relative(cwd, full)).replace(/\\/g, '/'), date: dayString(d.ms), inDays: daysBetween(now, d.ms) });
            }
          }
        } catch {}
      }
    }
  }
  const byFile = new Map();
  for (const c of out.sort((a, b) => a.inDays - b.inDays)) if (!byFile.has(c.file)) byFile.set(c.file, c);
  return [...byFile.values()];
}

async function pool(tasks, limit) {
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) await tasks[next++]();
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, worker));
}
