# Contributing

A wrong date or a missed bomb is the most useful report. Please include the test, its runner and the output of `npx datebomb --json ...`.

```sh
npm test
```

No dependencies to install. The Python test is skipped when there is no Python.

Where things are:

- `preload/node.cjs` and `preload/python/sitecustomize.py` move the clock inside the test processes and leave a small file that proves it.
- `src/run.js` starts one run. `src/scan.js` decides which days to run and what the answers mean.
- `src/failures.js` reads test names out of runner output. A new runner needs a sample in `test/unit.test.js`.
- `src/culprit.js` finds dates in files.

Jest, vitest and mocha are not installed here. Before a release, try the preload with them in a temp folder, including Jest with jsdom and fake timers, and `vitest --pool threads|forks|vmThreads|vmForks`.

`assets/demo.svg` was made from the real output of the run in the README, with `FORCE_COLOR=1`.
