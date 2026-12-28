# datebomb

[![ci](https://github.com/Maliplt/datebomb/actions/workflows/ci.yml/badge.svg)](https://github.com/Maliplt/datebomb/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/datebomb.svg)](https://www.npmjs.com/package/datebomb)

The exact day your tests will break.

```sh
npx datebomb npm test
```

![datebomb finds a test in dateparser that starts failing on 1 January 2026](assets/demo.svg)

A real run on [dateparser](https://github.com/scrapinghub/dateparser) at commit [`cbe2979`](https://github.com/scrapinghub/dateparser/commit/cbe2979), with "today" set to 10 December 2025. The tests were green that day. The maintainers fixed this one on 8 January 2026, in the [next commit](https://github.com/scrapinghub/dateparser/commit/6b23348).

## Why

`expires: '2026-12-31'` looked far away when someone wrote it. Then one morning CI is red, nobody changed anything, and every open pull request is blocked until somebody finds out why.

datebomb runs your existing test command with a shifted clock. You change nothing in your code. It tells you which test will break, on which day, and which date in which file is the likely reason.

## How it works

1. **Today.** Runs your command once with the clock replaced but not moved. If that is red, it stops.
2. **Ahead.** Runs it 30 and 90 days, 1, 2 and 5 years ahead, and on the next 31 December. `--until 2030-01-01` or `--days 30,60` change that.
3. **Search.** When something fails, it runs that day again to rule out a flaky test. Then it searches for the first failing day. Dates found in the test and its fixtures are tried first, so it often needs only a few runs.
4. **Cross-check.** It tries other days around the result. A test that fails only on weekends, at month end or on New Year's Eve gets no date. It is reported as "fails only on some days", with the days it saw.
5. **The culprit.** It looks for a date near that day in the failing test, the files it names and the fixtures next to it: `'2026-12-31'`, `new Date(2026, 11, 31)`, epoch seconds and milliseconds, the `exp` inside a JWT, `notAfter` in a PEM certificate, or a plain year when the day is 1 January. Guesses are marked `maybe`.

It also checks itself. Every test process leaves a small note that says which time it saw. When no test process did, you get this instead of a false "all good":

```text
datebomb: your test command never saw the shifted clock
```

## What it covers

| | |
|---|---|
| Node.js | `Date`, `Intl.DateTimeFormat`, `Temporal.Now`, `performance.timeOrigin`. ESM and CommonJS, child processes, worker threads and vm contexts |
| Python (CPython) | `time.time()`, `datetime.now()`, `date.today()` and friends. Works next to freezegun and time-machine |
| Anything else that asks libc for the time | `--faketime`, on Linux and macOS, with [libfaketime](https://github.com/wolfcw/libfaketime) installed |

Time keeps running from the shifted start. Timers, `performance.now()` and `time.monotonic()` are untouched. Fake timers from Jest, vitest and sinon keep working.

Test names are read from Jest, vitest, mocha, `node:test`, pytest and unittest. With any other runner you still get the day, for the command as a whole.

## Options

```text
npx datebomb npx vitest run test/auth.test.ts    one file is much faster
npx datebomb --until 2030-01-01 npm test
npx datebomb python -m pytest -q
npx datebomb "npm run build && npm test"         quotes for a shell line
npx datebomb --at 2027-01-01 npm test            one run on that day, live output

--days <list>     days ahead to try
--until <date>    look ahead up to this date
--from <date>     pretend today is this date, for example to try an old commit
--hour            also find the hour
--at <date>       only run once at this date, or 2027-01-01T13:30
--jobs <n>        runs at the same time (default 1; your tests must allow it)
--timeout <s>     limit for one run (default 600)
--max-runs <n>    stop searching after this many runs (default 60)
--faketime        use libfaketime
--json            machine-readable result
--github          also print GitHub annotations
```

`--at` is what you want while you fix the test.

Exit codes: 0 no time bomb found, 1 a test breaks later or on some days, 2 could not check (red today, clock never seen, wrong usage).

There is a small API too: `import { scan } from 'datebomb'`, see [index.d.ts](index.d.ts).

## A warning before the day

```sh
npx datebomb ci > .github/workflows/datebomb.yml
```

`datebomb ci` prints a weekly GitHub workflow. (Windows PowerShell 5 writes UTF-16 with `>`, which GitHub can't read. Use `cmd`, PowerShell 7 or save it as UTF-8.) It looks 14, 30 and 90 days ahead and opens one issue when a test is going to break, or updates the one it opened before. It uses `gh` with the built-in `GITHUB_TOKEN` and nothing else. Read it before you commit it.

## How is this different from...

- **[jetlagged](https://github.com/OmShiv/jetlag)** is the closest one, and it is good. It runs your tests in other time zones, languages and on tricky dates such as leap day, a DST change and 2038, and covers Ruby too. If your question is "does my date code work in Kathmandu", use jetlagged. It will notice an expired fixture, since its dates lie in the future, but it reports which destinations failed. datebomb answers the other question: from which day, and because of which line.
- **[@codest0411/timebomb](https://github.com/codest0411/timebomb)** reads files and lists certificates, tokens and dates that will expire. That is fast, and it covers files your tests never touch. It does not run your tests, so it can't say which of those dates break one, and it can't see a bomb with no expiry date in it, like `getFullYear() === 2026`.
- **[timebomb-night](https://github.com/ToukoUrsin/timebomb-night)** documents AI agents that did this hunt across 39 open source repos with libfaketime, and fixed what they found.
- **[libfaketime](https://github.com/wolfcw/libfaketime)** moves the clock. The search is up to you. datebomb can use it.

## Tried on real projects

- **dateparser** before [`6b23348`](https://github.com/scrapinghub/dateparser/commit/6b23348): the run above. Before [`95a8470`](https://github.com/scrapinghub/dateparser/commit/95a8470): a second one that would go off on 2027-01-01. The commit message names the same day.
- **react-datepicker** before [`04dc46f`](https://github.com/Hacker0x01/react-datepicker/commit/04dc46f): a calendar test starts failing on 2024-12-01, the day the fix was written.
- **Luxon** before [`42a4699`](https://github.com/moment/luxon/commit/42a4699): a test fails only on New Year's Eve. The current version passed on every day tried.
- **dateutil** on 24 December 2026: one parser test (`"7-4-76"`) starts failing on 2027-01-01. Two-digit years move with the current year.

## Limits

- A runner that stops at the first failure (`--bail`, `-x`) or `lint && test` hides what comes after it. Run datebomb again after a fix.
- It checks a handful of days, not all of them. A test that breaks only on one odd day, like 29 February, can slip through.
- It needs many runs of your tests, often 10 to 25 when there is a bomb. For a slow suite, pass one test file or fewer `--days`.
- Only the clock of the test processes moves. File times, databases, other servers and OpenSSL keep the real time. So an expired certificate in a TLS connection goes unnoticed without `--faketime`; datebomb lists certificate files that expire in the period instead. A test that compares the clock with one of these fails as soon as the clock moves by minutes, and is reported as that and not as a bomb.
- `Date` headers written by Node's own http server show the real time.
- A Python program that starts another one with its own `env` leaves the clock behind in the child.
- Files your tests write may carry future dates.
- The line `clock moved in node (vitest)` names what was reached. If your test runner is not in it, don't trust a green result.
- Go, Rust, Java, Bun, Deno and tests in a real browser are not covered. `--faketime` may help with some of them, but datebomb can't verify that and says so.
- Days are in your time zone. A bomb at midnight UTC can show up a day earlier or later than in the file. Set `TZ=UTC` to match your CI.
- `culprit` is a search result, not a proof.
- Tested on Linux, and under Wine with the Windows build of Node.js (without Python). Not tested on real Windows or on macOS.

## License

[MIT](LICENSE)
