#!/usr/bin/env node
import { main } from '../src/cli.js';

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`datebomb: internal error, please report it: ${error.stack}\n`);
    process.exitCode = 2;
  },
);
