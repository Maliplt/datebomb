import { inDays, weekday } from './dates.js';

export function painter(stream) {
  const env = process.env;
  const on = env.NO_COLOR ? false : env.FORCE_COLOR !== undefined ? env.FORCE_COLOR !== '0' : Boolean(stream.isTTY);
  const wrap = (a, b) => (s) => (on ? `\x1b[${a}m${s}\x1b[${b}m` : String(s));
  return { red: wrap(31, 39), green: wrap(32, 39), yellow: wrap(33, 39), dim: wrap(2, 22), bold: wrap(1, 22) };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const ahead = (day) => (day === 0 ? 'today' : `+${plural(day, 'day')}`);

export function clockLine(clock) {
  if (!clock.seen.length) return `moved by ${clock.via}, not verified inside your command`;
  const parts = clock.seen.map((s) => (s.programs.length ? `${s.runtime} (${s.programs.join(', ')})` : s.runtime));
  return `moved in ${parts.join(' and ')}, ${plural(clock.processes, 'process').replace('processs', 'processes')}${clock.via === 'libfaketime' ? ', libfaketime' : ''}`;
}

/** Bombs in the same file on the same day are one thing to fix. */
export function groupBombs(bombs) {
  const groups = new Map();
  for (const b of bombs) {
    const key = `${b.file}|${b.date || `${b.after}..${b.before}`}`;
    if (!groups.has(key)) groups.set(key, { ...b, tests: [] });
    const g = groups.get(key);
    g.tests.push(b.test);
    g.culprit ||= b.culprit;
  }
  return [...groups.values()];
}

export function headline(b) {
  const what = b.file || b.test;
  if (!b.date) return `${what} starts failing between ${b.after} and ${b.before}`;
  return `${what} starts failing on ${b.date} (${inDays(b.inDays)})`;
}

const list = (tests, max = 3) => (tests.length <= max ? tests : [...tests.slice(0, max), `and ${tests.length - max} more`]);

export function renderText(result, c) {
  const out = [];
  const field = (name, value) => out.push(`    ${c.dim(name.padEnd(8))} ${value}`);
  const groups = groupBombs(result.bombs);
  for (const b of groups) {
    out.push(`  ${c.red(c.bold(headline(b)))}`);
    if (b.file) list(b.tests).forEach((t, i) => field(i ? '' : 'test', t));
    if (b.message) field('says', b.message);
    if (b.hour) field('hour', `after ${local(b.hour.after)}, by ${local(b.hour.before)}`);
    if (b.culprit) {
      const { file, line, text, kind, code, sure, why, date } = b.culprit;
      const note = why ? ` (${why})` : kind === 'date' || kind === 'year' ? '' : ` (${kind}, ${date})`;
      field(sure ? 'culprit' : 'maybe', `${file}:${line}  ${c.yellow(text)}${note}`);
      if (code && code !== text && !kind.startsWith('cert') && !kind.startsWith('JWT')) field('', c.dim(code));
    }
    if (b.date) field('see it', `npx datebomb ${result.clock.via === 'libfaketime' ? '--faketime ' : ''}--at ${b.date}${b.hour ? 'T' + local(b.hour.before).slice(11) : b.late ? 'T23:55' : ''} ${result.command}`);
    out.push('');
  }
  for (const s of result.someDays) {
    out.push(`  ${c.yellow(c.bold(`${s.file || s.test} fails only on some days${s.pattern ? `: ${s.pattern}` : ''}`))}`);
    if (s.file) field('test', s.test);
    if (s.message) field('says', s.message);
    const day = (d) => `${weekday(new Date(`${d}T12:00`).getTime())} ${d}`;
    field('failed', list(s.failedOn.map(day), 6).join(', '));
    field('passed', list(s.passedOn.map(day), 6).join(', '));
    field('', c.dim('No single first day, so no date is given.'));
    out.push('');
  }
  for (const s of result.skewed) {
    out.push(`  ${c.yellow(`${s.file || s.test} fails when the clock moves by 5 minutes, so this is not about a date`)}`);
    if (s.file) field('test', s.test);
    if (s.message) field('says', s.message);
    field('', c.dim('It probably compares the clock with something datebomb leaves alone: file times, a server, OpenSSL.'));
    out.push('');
  }
  if (result.flaky.length) out.push(c.dim(`  Failed once and passed on the second try, so left out: ${list(result.flaky).join('; ')}`), '');
  if (result.certificates.length) {
    const soon = list(result.certificates.map((x) => `${x.file} (${x.date})`)).join(', ');
    out.push(c.dim(`  Certificates that expire in this period: ${soon}`));
    out.push(c.dim('  TLS checks use the real clock, so the runs above can miss these. --faketime can catch them.'), '');
  }
  const found = groups.length;
  const other = result.someDays.length;
  if (found) out.push(`${c.red(plural(found, 'time bomb'))}${other ? ` and ${plural(other, 'test')} that fail${other === 1 ? 's' : ''} only on some days` : ''} up to ${result.until}. ${result.runs} runs.`);
  else if (other) out.push(`${c.yellow(`No time bomb, but ${plural(other, 'test')} that fail${other === 1 ? 's' : ''} only on some days.`)} ${result.runs} runs.`);
  else if (!result.clock.verified) out.push(`${c.yellow(`Every run passed up to ${result.until}, but datebomb could not verify that your tests saw the shifted clock.`)}`);
  else {
    const n = result.horizons.length;
    out.push(`${c.green(`No time bomb found up to ${result.until}.`)} Checked ${n === 1 ? 'one day' : `${n} days`}, not every day in between.`);
  }
  if (!result.complete && result.bombs.some((b) => !b.date)) out.push(c.yellow('Stopped at --max-runs; a higher limit narrows the ranges down.'));
  return out.join('\n');
}

const local = (iso) => {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

const data = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const prop = (s) => data(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** Workflow commands: warnings on the line that causes the bomb. */
export function renderGithub(result) {
  const out = [];
  const emit = (title, text, file, line) => {
    const place = [file && `file=${prop(file)}`, line && `line=${line}`, `title=${prop(title)}`].filter(Boolean).join(',');
    out.push(`::warning ${place}::${data(text)}`);
  };
  for (const b of groupBombs(result.bombs)) {
    const at = b.culprit?.sure ? b.culprit : b;
    emit(b.date ? `Tests break on ${b.date}` : 'Time bomb', `${headline(b)}: ${b.tests.join('; ')}. ${b.message || ''}`, at.file, at.line);
  }
  for (const s of result.someDays) emit('Fails only on some days', `${s.test} ${s.pattern || `failed on ${s.failedOn.join(', ')}`}. ${s.message || ''}`, s.file, s.line);
  return out.join('\n');
}
