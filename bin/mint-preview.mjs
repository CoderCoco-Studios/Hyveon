#!/usr/bin/env node
// Local preview of mintlify/ with `mint dev`.
//
// mintlify/docs.json holds navigation only, because the parent CoderCoco Studios
// site (codercoco-studios/docs) supplies theme, name, colours and logo when it
// aggregates this repo. `mint dev` refuses a docs.json without `theme` and `name`,
// so this script mirrors mintlify/ into a temp directory, adds those site-level
// fields to the copy, keeps the copy in sync while you edit, and runs `mint dev`
// there. Extra arguments are passed through to `mint dev` (e.g. `--port 3333`).

import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'mintlify');
const target = mkdtempSync(join(tmpdir(), 'hyveon-mint-'));

// Mirrors the parent site's docs.base.json so the preview looks like production.
const siteSettings = {
  theme: 'mint',
  name: 'Hyveon',
  colors: { primary: '#16A34A', light: '#07C983', dark: '#15803D' },
};

function sync() {
  cpSync(source, target, { recursive: true, force: true });
  const nav = JSON.parse(readFileSync(join(source, 'docs.json'), 'utf8'));
  writeFileSync(join(target, 'docs.json'), JSON.stringify({ ...nav, ...siteSettings }, null, 2));
}

sync();
console.log(`Previewing ${source} from ${target}`);

let pending;
const watcher = watch(source, { recursive: true }, () => {
  clearTimeout(pending);
  pending = setTimeout(() => {
    try {
      sync();
    } catch (err) {
      console.error(`mint-preview: sync failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, 100);
});

const child = spawn('npx', ['-y', 'mint@latest', 'dev', ...process.argv.slice(2)], {
  cwd: target,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

function cleanup() {
  watcher.close();
  rmSync(target, { recursive: true, force: true });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code) => {
  cleanup();
  process.exit(code ?? 0);
});
