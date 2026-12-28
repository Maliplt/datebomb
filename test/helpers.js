import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BIN = fileURLToPath(new URL('../bin/datebomb.js', import.meta.url));

export function project(files, name = 'datebomb-test-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return dir;
}
export const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });

export function cli(args, { cwd, env = {} } = {}) {
  // node --test marks its children; a nested `node --test` would then print a binary report.
  const { NODE_TEST_CONTEXT, NODE_OPTIONS, FORCE_COLOR, ...clean } = process.env;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...clean, TZ: 'UTC', NO_COLOR: '1', ...env } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}
