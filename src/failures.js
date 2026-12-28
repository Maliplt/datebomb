// Reads failing tests out of the output of common test runners.

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b\n]*(?:\x07|\x1b\\)?|\x1b[@-_]?/g;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
/** Without colours, links, titles and other control characters. Line ends stay. */
export const stripAnsi = (text) => text.replace(ANSI, '').replace(/\r\n/g, '\n').replace(CONTROL, '');
// No runner prints a longer line that matters, and patterns are slow on megabytes of one line.
const MAX_LINE = 4000;
const linesOf = (text) => stripAnsi(text.replace(/\r(?!\n)/g, '\n')).split('\n').map((l) => (l.length > MAX_LINE ? l.slice(0, MAX_LINE) : l));

const DURATION = /\s+\(?\d+(?:\.\d+)?\s?(?:ms|s|m)\)?$/;
const clean = (name) => name.replace(/\s+/g, ' ').replace(DURATION, '').trim();
const slash = (file) => file.replace(/\\/g, '/').replace(/^\.\//, '');
const NOISE = /node_modules|node:internal|\(node:|\(internal|\(<anonymous>\)|site-packages|\/lib\/python\d/;

/** `file:line` of the first stack frame that is project code. */
function frameIn(lines) {
  for (const line of lines) {
    if (NOISE.test(line)) continue;
    const m =
      /(?:\(|at |❯ |file:\/\/\/?)((?:[A-Za-z]:)?[^\s():]*[^\s():]\.[cm]?[jt]sx?):(\d+)(?::\d+)?/.exec(line) ||
      /^((?:[A-Za-z]:)?[^\s:]+\.py):(\d+): /.exec(line) ||
      /File "([^"]+\.py)", line (\d+)/.exec(line);
    if (m) return { file: m[1], line: Number(m[2]) };
  }
  return null;
}

/** First line of a failure block that says something. */
function messageIn(lines) {
  const skip = /^(at |❯|\d+\)|\||\d+\s*\||>|[-=~⎯^]+$|[+-] (Expected|actual|expected|Received)|\.\.\.|Failure:|Error Trace|async |code: |generatedMessage|stack:|location:|duration_ms|type: |failureType|---$|\{$|\}$)/;
  const useful = lines.map((l) => l.trim()).filter((l) => l && !skip.test(l));
  // pytest marks the lines that matter with "E".
  const e = useful.find((l) => /^E\s+\S/.test(l));
  if (e) {
    const text = e.replace(/^E\s+/, '');
    // A bare "AssertionError" says nothing, the asserted line does.
    const source = /^\w+$/.test(text) && lines.map((l) => l.trim()).filter((l) => /^>\s+\S/.test(l)).pop();
    return cut(source ? `${text}: ${source.replace(/^>\s+/, '')}` : text);
  }
  const error = useful.find((l) => /^(\w*(Error|Exception|Warning)\b.*?:|\[?ERR_|expect|Expected|TypeError|error: )/.test(l));
  if (!error) return cut(useful[0] || '');
  // Jest puts the values on the next lines.
  if (/^expect\(.*\)\S*$/.test(error) || /^expect\(/.test(error)) {
    const expected = useful.find((l) => /^Expected\b.*:/.test(l));
    const received = useful.find((l) => /^Received\b.*:/.test(l));
    if (expected || received) return cut([error, expected, received].filter(Boolean).join(' | ').replace(/\s+/g, ' '));
  }
  const text = error.replace(/^error: (['"])(.*)\1$/, 'error: $2').replace(/^error: [|>-]*/, '');
  const rest = useful.slice(useful.indexOf(error) + 1);
  const next = rest[0];
  if (text.endsWith(':') && /^[+-] /.test(next || '')) {
    const got = rest.find((l) => /^\+ /.test(l));
    const wanted = rest.find((l) => /^- /.test(l));
    return cut(`${text} ${[got && `got ${got.slice(2)}`, wanted && `expected ${wanted.slice(2)}`].filter(Boolean).join(', ')}`);
  }
  return cut(text.endsWith(':') && next ? `${text} ${next}` : text);
}
const cut = (text) => (text.length > 200 ? `${text.slice(0, 197)}...` : text);

/**
 * @param {string} output
 * @param {string} cwd
 * @returns {{id:string, file:string|null, name:string, message:string, line:number|null}[]}
 */
export function parseFailures(output, cwd = process.cwd()) {
  const lines = linesOf(output);
  const root = slash(cwd).replace(/\/$/, '') + '/';
  const relative = (file) => {
    let f = slash(file.replace(/^file:\/\//, ''));
    if (/^\/[A-Za-z]:\//.test(f)) f = f.slice(1);
    return f.toLowerCase().startsWith(root.toLowerCase()) ? f.slice(root.length) : f;
  };
  const found = new Map();
  const add = ({ file, name, body = [] }) => {
    const frame = frameIn(body);
    file = file ? relative(file) : frame ? relative(frame.file) : null;
    name = clean(name);
    if (!name) return;
    const id = `${file || ''} > ${name}`;
    const message = messageIn(body);
    const line = frame && file && relative(frame.file) === file ? frame.line : null;
    const old = found.get(id);
    if (!old) found.set(id, { id, file, name, message, line, frame: frame && { ...frame, file: relative(frame.file) } });
    else if (!old.message && message) Object.assign(old, { message, line: old.line ?? line });
  };
  const blockFrom = (start, end) => {
    const body = [];
    for (let i = start; i < lines.length && body.length < 80 && !end.test(lines[i]); i++) body.push(lines[i]);
    return body;
  };

  parsePytest(lines, add);
  if (!found.size) parseUnittest(lines, add);

  // Jest: "FAIL test/a.test.js" then "  ● suite › name". Vitest: "FAIL  test/a.test.ts > suite > name".
  let jestFile = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m = /^\s*(?:FAIL)\s+(?:\|[^|]+\|\s+|\[[^\]]+\]\s+)?(\S.*?\.[cm]?[jt]sx?)(?:\s+(?:>|\[)\s*(.*))?$/.exec(line);
    if (m) {
      if (m[2] !== undefined) {
        const body = blockFrom(i + 1, /^\s*(FAIL\s|⎯⎯⎯|Test Files\s)/);
        add({ file: m[1], name: line.includes(' > ') ? m[2] : '(file failed to load)', body });
      } else jestFile = m[1];
      continue;
    }
    m = /^\s*FAIL\s+(?:[^/\\.]+\s+)?(\S+\.[cm]?[jt]sx?) \(\d.*\)$/.exec(line);
    if (m) {
      jestFile = m[1];
      continue;
    }
    if (/^\s*(PASS)\s/.test(line)) jestFile = null;
    m = /^ {2}● (.+)$/.exec(line);
    if (m && jestFile && !/Console$/.test(m[1])) {
      const name = /^Test suite failed to run/.test(m[1]) ? '(file failed to load)' : m[1].replace(/ › /g, ' > ');
      add({ file: jestFile, name, body: blockFrom(i + 1, /^ {2}● |^\s*(PASS|FAIL)\s|^Test Suites:/) });
    }
  }
  if (!found.size) parseNodeTest(lines, add, blockFrom);
  if (!found.size) parseMocha(lines, add);
  return [...found.values()];
}

function parsePytest(lines, add) {
  const bodies = new Map();
  let current = null;
  for (const line of lines) {
    const head = /^_+ (\S.*?) _+$/.exec(line);
    if (head) bodies.set(head[1].replace(/^ERROR (?:at \w+ of|collecting) /, ''), (current = []));
    else if (/^={3,} /.test(line)) current = null;
    else if (current && current.length < 400) current.push(line);
  }
  for (const line of lines) {
    const m = /^(?:FAILED|ERROR) (\S+\.py)(?:::(.+?))?(?: - (.*))?$/.exec(line);
    if (!m) continue;
    const name = m[2] || '(file failed to load)';
    const body = bodies.get(m[2] ? m[2].replace(/::/g, '.') : m[1]) || [];
    add({ file: m[1], name: name.replace(/::/g, ' > '), body: body.length ? body : [m[3] || ''] });
  }
}

function parseUnittest(lines, add) {
  for (let i = 0; i < lines.length; i++) {
    const m = /^(?:FAIL|ERROR): (\S+) \((.+?)\)/.exec(lines[i]);
    if (!m || !/^-{20,}$/.test(lines.slice(i + 1, i + 5).find((l) => /^-{20,}$/.test(l)) || '')) continue;
    const body = [];
    let j = i + 1;
    while (j < lines.length && !/^={20,}$/.test(lines[j]) && !/^Ran \d+ tests? in/.test(lines[j])) body.push(lines[j++]);
    const last = body.filter((l) => /^\w[\w.]*(Error|Exception|Failure)?\b.*/.test(l) && !/^(Traceback|-)/.test(l)).pop();
    const where = m[2].endsWith(`.${m[1]}`) ? m[2].slice(0, -m[1].length - 1) : m[2];
    add({ name: `${where.split('.').pop()} > ${m[1]}`, body: last ? [last, ...body] : body });
  }
}

function parseNodeTest(lines, add, blockFrom) {
  // spec reporter, summary part: "test at test/a.test.js:3:1" then "✖ name (1ms)"
  for (let i = 0; i < lines.length; i++) {
    const at = /^test at (.+?):(\d+):\d+$/.exec(lines[i]);
    const name = at && /^\s*✖ (.+)$/.exec(lines[i + 1] || '');
    if (!name) continue;
    const body = blockFrom(i + 2, /^test at /);
    if (/^\s*'?\d+ subtests? failed/.test((body.find((l) => l.trim()) || ''))) continue;
    add({ file: at[1], name: name[1], body });
  }
  // TAP: leaf "not ok" lines with a location
  const isParent = (body) => body.some((l) => /subtestsFailed|subtests? failed/.test(l));
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)not ok \d+ - (.+?)(?:\s+#\s.*)?$/.exec(lines[i]);
    if (!m) continue;
    const body = blockFrom(i + 1, /^\s*\.\.\.$|^\s*(not )?ok \d+/);
    if (isParent(body)) continue;
    const at = /location: '?(.+?):(\d+):\d+'?$/.exec(body.find((l) => /location:/.test(l)) || '');
    add({ file: at ? at[1].replace(/\\\\/g, '\\') : null, name: m[2], body: body.map((l) => l.replace(/^\s*error: \|?-?/, 'error: ')) });
  }
}

function parseMocha(lines, add) {
  // Summary: "  1) suite" / "       name:" / blank / "      Error: ..." / stack
  const start = lines.findIndex((l) => /^\s*\d+ failing$/.test(l));
  if (start < 0) return;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^ {2}(\d+)\) (.+)$/.exec(lines[i]);
    if (!m) continue;
    const title = [m[2]];
    let j = i;
    while (!/:$/.test(lines[j]) && j < i + 12 && lines[j + 1]?.trim()) title.push(lines[++j].trim());
    const body = [];
    for (j++; j < lines.length && !/^ {2}\d+\) /.test(lines[j]) && body.length < 80; j++) body.push(lines[j]);
    add({ name: title.join(' > ').replace(/:$/, ''), body });
    i = j - 1;
  }
}

/** Last lines of output, for runs nothing could be read from. */
export function tail(output, count = 8) {
  return linesOf(output).map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-count);
}
