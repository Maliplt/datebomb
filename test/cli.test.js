import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, describe } from 'node:test';
import { BIN, cli, project, remove } from './helpers.js';

const WINDOWS = process.platform === 'win32';
const FROM = ['--from', '2026-12-24T10:00'];
const dirs = [];
const make = (...a) => (dirs.push(project(...a)), dirs.at(-1));
after(() => dirs.forEach(remove));

const nodeTest = (body) => `const test = require('node:test');\nconst assert = require('node:assert');\n${body}\n`;
const json = async (args, cwd, env) => {
  const run = await cli(['--json', ...FROM, ...args], { cwd, env });
  return { ...run, result: JSON.parse(run.out) };
};

describe('datebomb', { concurrency: 2 }, () => {
  test('finds the day, the test and the literal', async () => {
    const cwd = make({
      'ışık klasörü/auth.test.js': nodeTest("const user = require('./fixtures/user.json');\ntest('keeps session', () => assert.ok(new Date() < new Date(user.until), 'expired'));\ntest('fine', () => {});"),
      'ışık klasörü/fixtures/user.json': '{\r\n  "until": "2027-01-01"\r\n}',
    });
    const { code, result, err } = await json(['--days', '30,90', 'node', '--test', 'ışık klasörü/auth.test.js'], cwd);
    assert.equal(code, 1, err);
    assert.equal(result.bombs.length, 1);
    const [bomb] = result.bombs;
    assert.equal(bomb.date, '2027-01-01');
    assert.equal(bomb.inDays, 8);
    assert.equal(bomb.file, 'ışık klasörü/auth.test.js');
    assert.equal(bomb.test, 'keeps session');
    assert.match(bomb.message, /expired/);
    assert.equal(bomb.culprit.file, 'ışık klasörü/fixtures/user.json');
    assert.equal(bomb.culprit.line, 2);
    assert.equal(result.clock.verified, true);
  });

  test('a project in a folder called npm is not taken for npm itself', async () => {
    const cwd = make({ 'npm/app/bin/check.js': "if (new Date().getFullYear() > 2026) { console.log('old'); process.exit(1); }" });
    const { code, result, err } = await json(['--days', '30', 'node', 'npm/app/bin/check.js'], cwd);
    assert.equal(code, 1, err);
    assert.equal(result.bombs[0].date, '2027-01-01');
  });

  test('tests that differ only by a date in the name keep their own day', async () => {
    const cwd = make({ 'a.test.js': nodeTest("for (const d of ['2027-02-10', '2027-01-06']) test(`until ${d}`, () => assert.ok(new Date() < new Date(d)));") });
    const { result } = await json(['--days', '20,60', 'node', '--test', 'a.test.js'], cwd);
    assert.deepEqual(result.bombs.map((b) => [b.test, b.date]), [['until 2027-01-06', '2027-01-06'], ['until 2027-02-10', '2027-02-10']]);
  });

  test('a server left running does not break the next run', { skip: WINDOWS && 'process groups are POSIX' }, async () => {
    const cwd = make({
      'server.js': "require('net').createServer().listen('./s.sock'); setTimeout(() => process.exit(), 20000);",
      'a.js': "const fs = require('fs'); if (fs.existsSync('./s.sock')) { const s = require('net').connect('./s.sock'); s.on('connect', () => { console.log('in use'); process.exit(1); }); s.on('error', () => { fs.unlinkSync('./s.sock'); go(); }); } else go();\nfunction go() { require('child_process').spawn(process.execPath, ['server.js'], { stdio: 'ignore' }); setTimeout(() => process.exit(0), 400); }",
    });
    const { code, result, err } = await json(['--days', '3', 'node', 'a.js'], cwd);
    assert.equal(code, 0, err);
    assert.deepEqual(result.skewed, []);
  });

  test('a closed pipe is no crash', { skip: WINDOWS && 'POSIX shell syntax' }, async () => {
    const cwd = make({ 'a.js': '' });
    fs.mkdirSync(path.join(cwd, 'tmp'));
    const run = spawnSync('sh', ['-c', `"${process.execPath}" "${BIN}" --days 1 node a.js | head -1`], { cwd, encoding: 'utf8', env: { ...process.env, TMPDIR: path.join(cwd, 'tmp') } });
    assert.equal(run.stderr, '');
    assert.deepEqual(fs.readdirSync(path.join(cwd, 'tmp')).filter((f) => f.startsWith('datebomb-')), []);
  });

  test('two bombs in one run, and the hour', async () => {
    const cwd = make({
      'a.js': `const bad = [];
if (Date.now() >= Date.UTC(2027, 1, 3, 15, 20)) bad.push('one');
if (new Date().getFullYear() > 2026) bad.push('two');
console.log(bad.map((n) => \`FAIL test/\${n}.test.js > \${n} works\\nError: \${n} broke\`).join('\\n'));
process.exit(bad.length ? 1 : 0);`,
    });
    const { result } = await json(['--days', '30,60', '--hour', '--jobs', '2', 'node', 'a.js'], cwd);
    assert.deepEqual(result.bombs.map((b) => [b.test, b.date]), [['two works', '2027-01-01'], ['one works', '2027-02-03']]);
    const { after: lo, before: hi } = result.bombs[1].hour;
    assert.ok(Date.parse(lo) < Date.UTC(2027, 1, 3, 15, 20) && Date.parse(hi) >= Date.UTC(2027, 1, 3, 15, 20), `${lo} ${hi}`);
    assert.ok(Date.parse(hi) - Date.parse(lo) <= 3_600_000);
  });

  test('a bomb later in the day than now is dated right', async () => {
    const cwd = make({ 'a.js': "if (Date.now() >= Date.UTC(2027, 0, 10, 18)) { console.log('late'); process.exit(1); }" });
    const { result } = await json(['--days', '30', 'node', 'a.js'], cwd);
    assert.equal(result.bombs[0].date, '2027-01-10');
    assert.equal(result.bombs[0].late, true);
    const at = await cli(['--at', '2027-01-10T23:55', 'node', 'a.js'], { cwd });
    assert.equal(at.code, 1);
    assert.equal((await cli(['--at', '2027-01-10T17:00', 'node', 'a.js'], { cwd })).code, 0);
  });

  test('weekday failures get no date', async () => {
    const cwd = make({ 'a.js': 'if ([0, 6].includes(new Date().getDay())) process.exit(1);' });
    const { code, result } = await json(['--days', '30,90', 'node', 'a.js'], cwd);
    assert.equal(code, 1);
    assert.equal(result.bombs.length, 0);
    assert.equal(result.someDays[0].pattern, 'on weekends');
  });

  test("New Year's Eve is found with the default days", async () => {
    const cwd = make({ 'a.js': 'const d = new Date(); if (d.getMonth() === 11 && d.getDate() === 31) process.exit(1);' });
    const { result } = await json(['node', 'a.js'], cwd);
    assert.equal(result.bombs.length, 0);
    assert.equal(result.someDays[0].pattern, "on New Year's Eve");
  });

  test('two clocks that disagree are not a date', async () => {
    const cwd = make({
      'a.js': "const fs = require('fs'); fs.writeFileSync('x', ''); if (Math.abs(fs.statSync('x').mtimeMs - Date.now()) > 60000 && process.env.DATEBOMB_OFFSET_MS > 1e5) process.exit(1);",
    });
    // No --from: file times are real, so today has to be real as well.
    const { code, out } = await cli(['--json', '--days', '20', 'node', 'a.js'], { cwd });
    assert.equal(code, 0);
    assert.equal(JSON.parse(out).skewed.length, 1);
  });

  test('flaky tests are left out', async () => {
    const cwd = make({
      'a.js': "const fs = require('fs'); const n = fs.existsSync('n') ? +fs.readFileSync('n') : 0; fs.writeFileSync('n', String(n + 1)); if (n === 1) { console.log('FAIL test/f.test.js > wobbles'); process.exit(1); }",
    });
    const { code, result } = await json(['--days', '30,90', 'node', 'a.js'], cwd);
    assert.equal(code, 0);
    assert.deepEqual(result.flaky, ['test/f.test.js > wobbles']);
  });

  test('says when the clock was never seen', async () => {
    const cwd = make({ 'package.json': '{"scripts":{"test":"echo ok"}}' });
    const run = await cli([WINDOWS ? 'echo ok' : 'true'], { cwd });
    assert.equal(run.code, 2);
    assert.match(run.err, /never saw the shifted clock/);
    // npm itself is Node.js, but it is not a test.
    const npm = await cli(['npm', 'test'], { cwd });
    assert.equal(npm.code, 2, npm.out + npm.err);
    assert.match(npm.err, /never saw the shifted clock/);
  });

  test('red today, missing command, bad arguments', async () => {
    const cwd = make({ 'a.js': "console.log('boom'); process.exit(1)", 'slow.js': 'setInterval(() => {}, 1000)' });
    const red = await cli(['node', 'a.js'], { cwd });
    assert.equal(red.code, 2);
    assert.match(red.err, /already fail today[\s\S]*boom/);
    const picky = await cli(['node', '-e', 'process.exit(process.env.DATEBOMB_BEACON ? 1 : 0)'], { cwd });
    assert.equal(picky.code, 2);
    assert.match(picky.err, /pass on their own/);
    const missing = await cli(['no-such-command-here', 'x'], { cwd });
    assert.equal(missing.code, 2);
    if (!WINDOWS) assert.match(missing.err, /could not start/);
    const slow = await cli(['--timeout', '1', 'node', 'slow.js'], { cwd });
    assert.equal(slow.code, 2);
    assert.match(slow.err, /did not finish/);
    for (const args of [[], ['--nope'], ['--until', 'x', 'node', 'a.js'], ['--until', '2020-01-01', 'node', 'a.js']]) {
      const run = await cli(args, { cwd });
      assert.equal(run.code, 2, args.join(' '));
      assert.doesNotMatch(run.err, /\n\s+at /);
    }
    assert.equal((await cli(['--help'], { cwd })).code, 0);
  });

  test('text output, green', async () => {
    const cwd = make({ 'a.js': '' });
    const run = await cli([...FROM, '--until', '2027-02-01', 'node', 'a.js'], { cwd });
    assert.equal(run.code, 0);
    assert.match(run.out, /No time bomb found up to 2027-02-01/);
  });

  test('scripts that replace NODE_OPTIONS still get the clock', { skip: WINDOWS && 'POSIX shell syntax' }, async () => {
    const cwd = make({ 'package.json': '{"scripts":{"test":"NODE_OPTIONS=--no-warnings node a.js"}}', 'a.js': 'if (new Date().getFullYear() > 2026) process.exit(1)' });
    const { result } = await json(['--days', '30', '--jobs', '3', 'npm', 'test'], cwd);
    assert.equal(result.bombs[0].date, '2027-01-01');
  });

  test('the clock inside Node.js', async () => {
    const cwd = make({
      'a.js': `
const assert = require('assert');
const vm = require('vm');
const { execFileSync, spawn } = require('child_process');
const { Worker } = require('worker_threads');
const year = 2031;
class Mine extends Date { hi() { return 1; } }
const t0 = process.hrtime.bigint();
assert.equal(new Date().getFullYear(), year);
assert.ok(Date().includes(year));
assert.equal(new Date().constructor, Date);
assert.ok(new Date() instanceof Date && Object.prototype.toString.call(new Date()) === '[object Date]');
assert.equal(new Mine().hi(), 1);
assert.equal(new Mine().getFullYear(), year);
assert.equal(new Mine(0).getTime(), 0);
assert.ok(Number.isNaN(+new Date(undefined)));
assert.equal(+new Date(2020, 1), +new Date(2020, 1, 1));
assert.equal(Date.length, 7); assert.equal(Date.name, 'Date'); assert.equal(Date.UTC(2020, 0), 1577836800000);
assert.deepEqual(Object.keys(Date), []);
const f = new Intl.DateTimeFormat('en', { year: 'numeric' });
assert.equal(f.format(), String(year)); assert.equal(f.format, f.format); assert.equal(f.format(0), '1970');
assert.equal(f.formatToParts()[0].value, String(year));
assert.ok(Math.abs(performance.timeOrigin + performance.now() - Date.now()) < 5000);
assert.equal(vm.runInNewContext('new Date().getFullYear()'), year);
assert.equal(new vm.Script('new Date().getFullYear() + x').runInNewContext({ x: 1 }), year + 1);
assert.equal(vm.runInContext('Date.now() > 19e11', vm.createContext({})), true);
assert.equal(+execFileSync(process.execPath, ['-p', 'new Date().getFullYear()'], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || '' } }), year);
spawn(process.execPath, ['-p', 'new Date().getFullYear()'], { env: { SystemRoot: process.env.SystemRoot || '' } }).stdout.on('data', (d) => assert.equal(+d, year));
new Worker("require('worker_threads').parentPort.postMessage(new Date().getFullYear())", { eval: true }).on('message', (y) => assert.equal(y, year));
new Worker("require('worker_threads').parentPort.postMessage(new Date().getFullYear())", { eval: true, env: { A: '1' } }).on('message', (y) => assert.equal(y, year, 'worker with its own env'));
const a = Date.now(); setTimeout(() => { const d = Date.now() - a; assert.ok(d >= 45 && d < 5000, String(d)); assert.ok(process.hrtime.bigint() - t0 < 60_000_000_000n); }, 50);
import('./b.mjs');
`,
      'b.mjs': "import assert from 'node:assert'; import vm from 'node:vm'; import { runInNewContext } from 'node:vm'; assert.equal(new Date().getFullYear(), 2031); assert.equal(runInNewContext('new Date().getFullYear()'), 2031);",
    });
    const run = await cli(['--at', '2031-06-01', 'node', 'a.js'], { cwd });
    assert.equal(run.code, 0, run.err);
  });

  const python = ['python3', 'python'].find((p) => spawnSync(p, ['--version'], { shell: WINDOWS }).status === 0);
  test('the clock inside Python', { skip: !python && 'no Python here' }, async () => {
    const cwd = make({
      'test_a.py': `import datetime as dt, pickle, time, unittest
class A(unittest.TestCase):
    def test_clock(self):
        now = dt.datetime.now()
        assert type(now) is dt.datetime and pickle.loads(pickle.dumps(now)) == now
        assert abs(time.time() - now.timestamp()) < 5 and abs(time.time_ns() / 1e9 - time.time()) < 5
        assert dt.date.today() == now.date() == dt.datetime.today().date()
        assert dt.datetime.now(dt.timezone.utc).tzinfo is not None and time.localtime().tm_year == now.year
        assert dt.datetime.utcnow().tzinfo is None and time.strftime("%Y") == str(now.year)
        assert time.localtime(0).tm_year <= 1970
    def test_licence(self):
        self.assertLess(dt.date.today(), dt.date(2027, 1, 5))
`,
      'sitecustomize.py': 'import os; os.environ["CHAINED"] = "1"',
    });
    const { result, err } = await json(['--days', '30', python, '-W', 'ignore', '-m', 'unittest', 'test_a.py'], cwd, { PYTHONPATH: cwd });
    assert.ok(result.bombs, err);
    assert.deepEqual(result.bombs.map((b) => [b.date, b.test, b.culprit.line]), [['2027-01-05', 'A > test_licence', 12]]);
    assert.ok(!fs.existsSync(path.join(cwd, '__pycache__')));
  });
});
