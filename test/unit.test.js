import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { workflow } from '../src/ci.js';
import { parseArgs } from '../src/cli.js';
import { findCulprit, findDates } from '../src/culprit.js';
import { addDays, dayString, daysBetween, parseWhen } from '../src/dates.js';
import { parseFailures } from '../src/failures.js';
import { renderGithub } from '../src/report.js';
import { showCommand } from '../src/run.js';
import { defaultDays, describePattern } from '../src/scan.js';
import { project, remove } from './helpers.js';

const local = (s) => parseWhen(s).ms;

test('calendar days, not 24 hour steps', () => {
  const now = local('2026-03-01T02:30');
  for (const n of [1, 30, 365, 1826]) {
    assert.equal(daysBetween(now, addDays(now, n)), n);
  }
  assert.equal(dayString(addDays(local('2026-12-24T10:00'), 8)), '2027-01-01');
  assert.equal(parseWhen('2027-02-30'), null);
  assert.equal(parseWhen('tomorrow'), null);
});

test('default days include the next 31 December', () => {
  assert.deepEqual(defaultDays(local('2026-12-24T10:00')), [30, 90, 365, 730, 1826, 7]);
  assert.deepEqual(defaultDays(local('2026-12-31T10:00')), [30, 90, 365, 730, 1826]);
});

test('finds dates in many spellings', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'x', exp: 1893456000 })}.c2lnbmF0dXJl`;
  const cases = {
    "'2026-12-31'": ['2026-12-31', 'date'],
    "'2026-12-31T00:00:00Z'": ['2026-12-31T00:00:00Z', 'date'],
    '2026/12/31': ['2026/12/31', 'date'],
    'new Date(2026, 11, 31)': ['new Date(2026, 11, 31)', 'date'],
    'datetime.date(2026, 12, 31)': ['date(2026, 12, 31)', 'date'],
    'expires=Thu, 31 Dec 2026 10:00:00 GMT': ['31 Dec 2026 10:00:00 GMT', 'date'],
    'December 31, 2026': ['December 31, 2026', 'date'],
    '"exp": 1798675200': ['1798675200', 'epoch seconds'],
    '1798675200000': ['1798675200000', 'epoch milliseconds'],
    [jwt]: [`${jwt.slice(0, 12)}...`, 'JWT exp'],
    'Copyright 2026 x': ['2026', 'year'],
  };
  for (const [text, [found, kind]] of Object.entries(cases)) {
    const hit = findDates(`line one\n${text}\n`)[0];
    assert.ok(hit, text);
    assert.deepEqual([hit.text, hit.kind, hit.line], [found, kind, 2], text);
  }
  for (const text of ['v1.2026.12', '555-2026-12-319', '12345678901234567', '2026-13-45', 'id-1798675200-x', '']) {
    assert.deepEqual(findDates(text).filter((d) => d.kind !== 'year'), [], text);
  }
});

test('huge minified input stays fast', () => {
  const started = Date.now();
  findDates('eyJ'.repeat(200_000));
  findDates('2026-'.repeat(200_000));
  findDates('-----BEGIN CERTIFICATE-----'.repeat(3000));
  assert.ok(Date.now() - started < 5000);
});

test('culprit: nearest literal at the day wins, also in fixtures and Turkish paths', () => {
  const dir = project({
    'ışık klasörü/a.test.js': "const old = '2020-01-01';\r\nload('./fixtures/kullanıcı.json');\r\n",
    'ışık klasörü/fixtures/kullanıcı.json': '{\r\n "until": "2026-12-31"\r\n}',
    'round.test.js': "const start = '2026-12-02';\n",
    'year.test.js': 'x\n(c) 2026\n',
    'none.test.js': 'nothing',
  });
  const at = (file, day) => findCulprit({ file, line: 1 }, dir, local(day));
  assert.deepEqual(at('ışık klasörü/a.test.js', '2027-01-01'), {
    file: 'ışık klasörü/fixtures/kullanıcı.json', line: 2, text: '2026-12-31', kind: 'date', code: '"until": "2026-12-31"', date: '2026-12-31', sure: true,
  });
  assert.equal(at('round.test.js', '2027-01-01').why, '30 days before');
  assert.equal(at('round.test.js', '2027-01-01').sure, false);
  assert.equal(at('year.test.js', '2027-01-01').line, 2);
  assert.equal(at('year.test.js', '2027-05-05'), null);
  assert.equal(at('none.test.js', '2027-01-01'), null);
  remove(dir);
});

test('patterns need every probe to agree', () => {
  const d = (...list) => list.map((s) => local(`${s}T10:00`));
  assert.equal(describePattern(d('2027-01-16', '2027-01-17'), d('2027-01-15', '2027-01-18')), 'on weekends');
  assert.equal(describePattern(d('2027-12-31', '2028-12-31'), d('2027-01-31', '2028-12-30')), "on New Year's Eve");
  assert.equal(describePattern(d('2027-01-31', '2027-02-28'), d('2027-01-30', '2027-02-27')), 'on Sundays, or on the last day of the month');
  assert.equal(describePattern(d('2027-01-31', '2027-03-31'), d('2027-01-24', '2027-03-30')), 'on the last day of the month');
  assert.equal(describePattern(d('2028-02-29'), d('2028-02-28', '2028-03-01')), 'on 29 February');
  assert.equal(describePattern(d('2027-01-16'), d('2027-01-15')), null);
  assert.equal(describePattern(d('2027-01-16', '2027-01-20'), d('2027-01-18')), null);
});

const read = (text) => parseFailures(text, '/p').map(({ file, name, message, line }) => ({ file, name, message, line }));

test('reads Jest', () => {
  assert.deepEqual(read(`PASS test/b.test.js
FAIL test/a.test.js (5.1 s)
  ● Console

    console.log

  ● auth › keeps session

    expect(received).toBe(expected) // Object.is equality

    Expected: "a"
    Received: "b"

      1 | x
    > 2 | y

      at Object.toBe (/p/node_modules/x/y.js:1:1)
      at Object.<anonymous> (test/a.test.js:12:7)

FAIL test/c.test.js
  ● Test suite failed to run

    Cannot find module 'x'

Test Suites: 2 failed`), [
    { file: 'test/a.test.js', name: 'auth > keeps session', message: 'expect(received).toBe(expected) // Object.is equality | Expected: "a" | Received: "b"', line: 12 },
    { file: 'test/c.test.js', name: '(file failed to load)', message: "Cannot find module 'x'", line: null },
  ]);
});

test('reads vitest, with colours and projects', () => {
  assert.deepEqual(read(`\x1b[31m⎯⎯ Failed Tests 1 ⎯⎯\x1b[39m
\x1b[41m FAIL \x1b[49m |unit| test/a.test.ts > auth > works
AssertionError: expected 1 to be 2 // Object.is equality
 ❯ test/a.test.ts:7:20
⎯⎯⎯⎯[1/1]⎯`), [{ file: 'test/a.test.ts', name: 'auth > works', message: 'AssertionError: expected 1 to be 2 // Object.is equality', line: 7 }]);
});

test('reads mocha', () => {
  assert.deepEqual(read(`  1 passing (5ms)
  1 failing

  1) coupon
       is not expired:
     AssertionError [ERR_ASSERTION]: coupon expired
      at Context.<anonymous> (test/a.spec.js:3:60)
      at process.processImmediate (node:internal/timers:483:21)
`), [{ file: 'test/a.spec.js', name: 'coupon > is not expired', message: 'AssertionError [ERR_ASSERTION]: coupon expired', line: 3 }]);
});

test('reads pytest and unittest', () => {
  assert.deepEqual(read(`=== FAILURES ===
_________ TestA.test_x[1] _________

>       assert a == b
E       AssertionError

tests/test_a.py:11: AssertionError
=== short test summary info ===
FAILED tests/test_a.py::TestA::test_x[1] - AssertionError
ERROR tests/test_b.py - ImportError: no x`), [
    { file: 'tests/test_a.py', name: 'TestA > test_x[1]', message: 'AssertionError: assert a == b', line: 11 },
    { file: 'tests/test_b.py', name: '(file failed to load)', message: 'ImportError: no x', line: null },
  ]);
  assert.deepEqual(read(`======================================================================
FAIL: test_u (tests.test_u.U.test_u)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/p/tests/test_u.py", line 4, in test_u
    self.assertLess(a, b)
AssertionError: 2 not less than 1

----------------------------------------------------------------------
Ran 1 test in 0.001s`), [{ file: 'tests/test_u.py', name: 'U > test_u', message: 'AssertionError: 2 not less than 1', line: 4 }]);
});

test('reads node:test, TAP and spec', () => {
  const failure = { file: 'test/a.test.js', name: 'inner', message: 'gone', line: null };
  assert.deepEqual(read(`# Subtest: outer
    # Subtest: inner
    not ok 1 - inner
      ---
      duration_ms: 1.2
      location: '/p/test/a.test.js:3:5'
      failureType: 'testCodeFailure'
      error: 'gone'
      ...
    1..1
not ok 1 - outer
  ---
  location: '/p/test/a.test.js:1:1'
  failureType: 'subtestsFailed'
  error: '1 subtest failed'
  ...`), [failure]);
  assert.deepEqual(read(`✖ failing tests:

test at test/a.test.js:3:5
✖ inner (1.1ms)
  Error: gone
      at TestContext.<anonymous> (/p/test/a.test.js:4:9)`), [{ ...failure, message: 'Error: gone', line: 4 }]);
});

test('control characters in names and messages never reach the terminal', () => {
  const [f] = read('FAIL  a.test.js > \x1b]8;;http://x\x1b\\li\x9b2Jnk\x1b]8;;\x1b\\ \x08\x1b]0;title\x07works 5ms\nError: \x1bPq\x1b\\bad\x7f');
  assert.equal(f.name, 'li2Jnk works');
  assert.equal(f.message, 'Error: bad');
  const dir = project({ 'a.test.js': "x('2027-01-01') // \x1b]0;hi\x07\x1b[31m" });
  assert.equal(findCulprit({ file: 'a.test.js', line: 1 }, dir, local('2027-01-01')).code, "x('2027-01-01') //");
  remove(dir);
});

test('hostile long lines and unclosed literals stay fast', () => {
  const started = Date.now();
  for (const piece of ['\x1b]', ' ', '(', 'not ok 1 - ', '_ ', 'FAIL a.js ']) read(`FAIL  a.test.js > ${piece.repeat(400_000)}`);
  for (const piece of ['new Date(2026,1,1 ', '-----BEGIN CERTIFICATE-----', 'eyJaaaaaaaaaa-', 'eyJaaaaaaaaaa.', 'date(2026,1,1 ', ' ']) findDates(piece.repeat(1_900_000 / piece.length));
  assert.ok(Date.now() - started < 15_000, `${Date.now() - started} ms`);
});

test('empty and foreign output gives nothing', () => {
  assert.deepEqual(read(''), []);
  assert.deepEqual(read('\0\uFFFD FAIL\nmake: *** Error 1'), []);
});

test('arguments', () => {
  const o = parseArgs(['--days=30, 90', '--jobs', '2', '--until', '2030-01-01', '--', 'npm', 'test', '--', '--json']);
  assert.deepEqual(o.days, [30, 90]);
  assert.equal(o.jobs, 2);
  assert.equal(o.json, false);
  assert.equal(parseArgs(['--timeout', '9999999', 'x']).timeoutMs, 2 ** 31 - 1);
  assert.deepEqual(o.command, ['npm', 'test', '--', '--json']);
  assert.throws(() => parseArgs(['--nope', 'x']), /unknown option/);
  assert.throws(() => parseArgs(['--until', '2030-02-31', 'x']), /needs a date/);
  assert.throws(() => parseArgs(['--jobs', '0', 'x']), /whole number/);
  for (const bad of ['2027-01-01T10:75', '2027-01-01T24:00', '0026-01-01']) assert.throws(() => parseArgs(['--at', bad, 'x']), /needs a date/, bad);
  assert.equal(showCommand(['npx', 'jest', 'my file.js']), 'npx jest "my file.js"');
  if (process.platform !== 'win32') assert.equal(showCommand(['pytest', '-k', 'a\\d', '$x']), 'pytest -k "a\\\\d" "\\$x"');
});

test('the workflow fits the project', () => {
  const dir = project({ 'package.json': '{}', 'pnpm-lock.yaml': '' });
  const pnpm = workflow(dir, null);
  assert.match(pnpm, /pnpm install --frozen-lockfile/);
  assert.match(pnpm, /action-setup@v4\n +with:\n +version: latest\n/);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"packageManager":"pnpm@10.0.0"}');
  assert.doesNotMatch(workflow(dir, null), /version: latest/);
  assert.match(pnpm, /datebomb@0 --days 14,30,90 --github pnpm test/);
  assert.match(pnpm, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(workflow(dir, 'npx vitest run'), /--github npx vitest run >/);
  remove(dir);
  const py = project({ 'pyproject.toml': '' });
  assert.match(workflow(py, null), /setup-python[\s\S]*python -m pytest/);
  remove(py);
});

test('annotations are escaped', () => {
  const text = renderGithub({ bombs: [{ file: 'a,b:c.js', line: 3, test: 'x', message: '50%\nmore', date: '2027-01-01', inDays: 8, culprit: null }], someDays: [] });
  assert.equal(text, '::warning file=a%2Cb%3Ac.js,line=3,title=Tests break on 2027-01-01::a,b:c.js starts failing on 2027-01-01 (in 8 days): x. 50%25%0Amore');
});
