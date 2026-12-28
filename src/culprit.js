import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stripAnsi } from './failures.js';
import { DAY, dayString, daysBetween, startOfDay } from './dates.js';

const MAX_FILE = 2_000_000;
const TEXT = /\.([cm]?[jt]sx?|py|json|jsonc|ya?ml|toml|txt|snap|csv|xml|html|pem|crt|cer|cert|jwt|env|ini|cfg|md|http|har)$/i;
const FIXTURES = /^(__)?(fixtures?|testdata|test-data|data|mocks?|certs?|keys|resources|snapshots)(__)?$/i;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/**
 * Every date written in a text, with the moment it stands for.
 * @returns {{ms:number, end:number, text:string, line:number, kind:string}[]}
 */
export function findDates(text) {
  const out = [];
  let lineStarts = null;
  const lineOf = (index) => {
    if (!lineStarts) {
      lineStarts = [0];
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lineStarts.push(i + 1);
    }
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const push = (index, raw, ms, kind, span = 0) => {
    const year = new Date(ms).getUTCFullYear();
    if (Number.isFinite(ms) && year >= 2000 && year < 2150) out.push({ ms, end: ms + span, text: stripAnsi(raw), line: lineOf(index), kind });
  };
  const each = (re, fn) => {
    for (const m of text.matchAll(re)) fn(m);
  };

  each(/(?<![\d.-])(20\d{2}|21[0-4]\d)([-/])(\d{1,2})\2(\d{1,2})(?!\d|[-/]\d)(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g, (m) => {
    if (+m[3] < 1 || +m[3] > 12 || +m[4] < 1 || +m[4] > 31) return;
    const timed = /\d:\d/.test(m[0]);
    const ms = timed ? Date.parse(m[0].replace(' ', 'T')) : new Date(+m[1], m[3] - 1, +m[4]).getTime();
    push(m.index, m[0], ms, 'date', timed ? 0 : DAY);
  });
  each(/\bnew Date\(\s*(20\d{2}|21[0-4]\d)\s*,\s*(\d{1,2})\s*(?:,\s*(\d{1,2})[^)]{0,200})?\)|\bDate\.UTC\(\s*(20\d{2}|21[0-4]\d)\s*,\s*(\d{1,2})\s*(?:,\s*(\d{1,2})[^)]{0,200})?\)/g, (m) => {
    push(m.index, m[0], new Date(+(m[1] || m[4]), +(m[2] || m[5]), +(m[3] || m[6] || 1)).getTime(), 'date', DAY);
  });
  each(/\bdate(?:time)?\(\s*(20\d{2}|21[0-4]\d)\s*,\s*(\d{1,2})\s*,\s*(\d{1,2})[^)]{0,200}\)/g, (m) => {
    push(m.index, m[0], new Date(+m[1], m[2] - 1, +m[3]).getTime(), 'date', DAY);
  });
  each(/\b(\d{1,2})[ -](Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?,?[ -](20\d{2}|21[0-4]\d)\b(?: \d{2}:\d{2}:\d{2} (?:GMT|UTC|Z))?/gi, (m) => {
    push(m.index, m[0], new Date(+m[3], MONTHS[m[2].toLowerCase()], +m[1]).getTime(), 'date', DAY);
  });
  each(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (20\d{2}|21[0-4]\d)\b/gi, (m) => {
    push(m.index, m[0], new Date(+m[3], MONTHS[m[1].toLowerCase()], +m[2]).getTime(), 'date', DAY);
  });
  each(/(?<![\w.-])([12]\d{9})(\d{3})?(?![\w.-]|\.\d)/g, (m) => push(m.index, m[0], +m[1] * 1000, m[2] ? 'epoch milliseconds' : 'epoch seconds'));
  each(/(?<![\w-])eyJ[\w-]{8,4000}\.(eyJ[\w-]{8,8000})\.[\w-]*/g, (m) => {
    try {
      const { exp } = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
      if (typeof exp === 'number') push(m.index, `${m[0].slice(0, 12)}...`, exp * 1000, 'JWT exp');
    } catch {}
  });
  each(/-----BEGIN CERTIFICATE-----[^-]{1,20000}-----END CERTIFICATE-----/g, (m) => {
    try {
      const pem = m[0].replace(/\\r?\\n|\\n/g, '\n').replace(/^[ \t'"+]+/gm, '');
      const cert = new X509Certificate(pem);
      push(m.index, (cert.subject || 'certificate').split('\n').pop(), Date.parse(cert.validTo), 'certificate notAfter');
    } catch {}
  });
  each(/(?<![\w./:-])(20[2-9]\d)(?![\w/:-]|\.\d)/g, (m) => push(m.index, m[0], new Date(+m[1], 0, 1).getTime(), 'year', 366 * DAY));
  return out;
}

function readText(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE) return null;
    const text = fs.readFileSync(file, 'utf8');
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

/** Files worth reading for one failure: the test, the stack, what the test names or imports, fixtures beside it. */
export function relatedFiles(failure, cwd, output = '') {
  const files = new Map();
  const add = (file, rank) => {
    const full = path.resolve(cwd, file);
    if (/[\\/]node_modules[\\/]|[\\/]site-packages[\\/]/.test(full)) return;
    if (!files.has(full) || files.get(full) > rank) files.set(full, rank);
  };
  if (failure.file) add(failure.file, 0);
  if (failure.frame) add(failure.frame.file, 0);
  const test = failure.file && path.resolve(cwd, failure.file);
  const text = test && readText(test);
  if (text) {
    const names = [...text.matchAll(/['"`]([^'"`\n]{2,200}?)['"`]/g)].map((m) => m[1]).filter((s) => /^[.\w@/\\ -]+$/.test(s));
    for (const name of names.slice(0, 500)) {
      for (const base of [path.dirname(test), cwd]) {
        const file = path.resolve(base, name);
        const hit = [file, `${file}.js`, `${file}.ts`, `${file}.tsx`, `${file}.json`, file.replace(/\.js$/, '.ts')].find((f) => {
          try {
            return fs.statSync(f).isFile();
          } catch {
            return false;
          }
        });
        if (hit && TEXT.test(hit)) {
          add(hit, 1);
          break;
        }
      }
    }
    let dir = path.dirname(test);
    for (let up = 0; up < 3 && dir.startsWith(path.resolve(cwd)); up++, dir = path.dirname(dir)) {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {}
      for (const e of entries) {
        if (e.isDirectory() && FIXTURES.test(e.name)) for (const f of walk(path.join(dir, e.name), 200)) add(f, 2);
        else if (e.isFile() && /\.(pem|crt|cer|jwt)$/i.test(e.name)) add(path.join(dir, e.name), 2);
      }
    }
  }
  return [...files].slice(0, 400).map(([file, rank]) => ({ file, rank }));
}

function walk(dir, limit, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {}
  for (const e of entries) {
    if (out.length >= limit) break;
    const full = path.join(dir, e.name);
    if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') walk(full, limit, out);
    else if (e.isFile() && TEXT.test(e.name)) out.push(full);
  }
  return out;
}

const datesCache = new Map();
/** All dates in the files around a failure. */
export function datesAround(failure, cwd) {
  const all = [];
  for (const { file, rank } of relatedFiles(failure, cwd)) {
    if (!datesCache.has(file)) {
      const text = readText(file);
      datesCache.set(file, text ? { dates: findDates(text), lines: text.split(/\r?\n/) } : { dates: [], lines: [] });
    }
    const { dates, lines } = datesCache.get(file);
    const shown = path.relative(cwd, file).replace(/\\/g, '/');
    for (const d of dates) all.push({ ...d, file: shown, rank, code: stripAnsi(lines[d.line - 1] || '').trim().slice(0, 160) });
  }
  return all;
}

const ROUND = [7, 14, 30, 31, 60, 90, 100, 180, 365, 366, 730, 731, 1826, 1827, 3652, 3653];

/** The literal that most likely caused a first failure on the day of `firstFail`. */
export function findCulprit(failure, cwd, firstFail) {
  const day = startOfDay(firstFail);
  const scored = [];
  for (const d of datesAround(failure, cwd)) {
    let score = null;
    let why;
    const start = daysBetween(day, d.ms);
    if (d.kind === 'year') {
      // A bare year only explains a bomb around New Year.
      const year = Number(d.text);
      const bomb = new Date(day);
      if (bomb.getMonth() === 0 && bomb.getDate() <= 2 && (bomb.getFullYear() === year + 1 || bomb.getFullYear() === year)) score = 40;
    } else if (start === 0 || start === -1) score = start === 0 ? 0 : 2;
    else if (start === 1) score = 8;
    else if (ROUND.includes(-start)) {
      score = 60;
      why = `${-start} days before`;
    }
    if (score === null) continue;
    const near = failure.line && d.file === failure.file ? Math.min(Math.abs(failure.line - d.line), 200) / 40 : 5;
    scored.push({ ...d, why, score: score + d.rank * 3 + near });
  }
  scored.sort((a, b) => a.score - b.score);
  const best = scored[0];
  if (!best) return null;
  const { file, line, text, kind, code, why } = best;
  return { file, line, text, kind, code, date: dayString(best.ms), sure: best.score < 30, ...(why && { why }) };
}

/** Days worth probing first: a wrong guess costs one run, a right one saves many. */
export function hintDays(failures, cwd, from, to) {
  const days = new Map();
  for (const failure of failures) {
    for (const d of datesAround(failure, cwd)) {
      if (d.kind === 'year') continue;
      const day = startOfDay(d.ms);
      if (day < from || day > to) continue;
      const near = failure.line && d.file === failure.file ? Math.abs(failure.line - d.line) : 500 + d.rank * 500;
      if (!days.has(day) || days.get(day) > near) days.set(day, near);
    }
  }
  return [...days].sort((a, b) => a[1] - b[1]).map(([day]) => day);
}
