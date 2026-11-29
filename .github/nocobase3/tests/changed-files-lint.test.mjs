import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const workflow = readFileSync(new URL('../../workflows/nocobase3-quality.yml', import.meta.url), 'utf8');

function extractCheckChangedFilesScript() {
  const marker = '      - name: Check changed files\n';
  const start = workflow.indexOf(marker);
  assert.notEqual(start, -1, 'Check changed files step not found');
  const afterMarker = workflow.slice(start);
  const runStart = afterMarker.indexOf('        run: |\n');
  assert.notEqual(runStart, -1, 'run block not found');
  const lines = afterMarker.slice(runStart + '        run: |\n'.length).split('\n');
  const body = [];
  for (const line of lines) {
    if (line !== '' && !line.startsWith('          ')) break;
    body.push(line.replace(/^          /u, ''));
  }
  return body.join('\n');
}

function runChangedFilesFixture(t, { baseFiles, headFiles }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'nocobase3-changed-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repo = path.join(dir, 'repo');
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'pnpm-calls.log');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });

  const writeFiles = (files) => {
    for (const [relativePath, content] of Object.entries(files)) {
      const target = path.join(repo, relativePath);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  };

  const git = (...args) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  git('init', '-q');
  writeFiles({ 'package.json': JSON.stringify({ name: 'nocobase-v3' }), ...baseFiles });
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');

  writeFiles(headFiles);
  git('add', '-A');
  git('commit', '-q', '-m', 'head');

  const fakePnpm = path.join(bin, 'pnpm');
  writeFileSync(
    fakePnpm,
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
  );
  chmodSync(fakePnpm, 0o755);

  const script = extractCheckChangedFilesScript();
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      BASE_SHA: baseSha,
      PATH: `${bin}:${process.env.PATH}`,
    },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const calls = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { baseSha, calls };
}

test('lints root files with Oxlint, excludes self-linting directories, and triggers full lint on oxlint.config.ts', (t) => {
  const { calls } = runChangedFilesFixture(t, {
    baseFiles: { 'oxlint.config.ts': 'export default {};\n' },
    headFiles: {
      'oxlint.config.ts': 'export default { rules: {} };\n',
      'scripts/check.mjs': 'export const ok = true;\n',
      'tests/scripts/check.test.mjs': 'export const testOk = true;\n',
      'packages/libs/a/index.ts': 'export const a = 1;\n',
      'docs/src/page.ts': 'export const d = 1;\n',
      'ui-library/src/button.tsx': 'export const Button = () => null;\n',
      'dev/db/src/run.ts': 'export const db = 1;\n',
    },
  });

  assert.deepEqual(calls[0], [
    'exec',
    'oxlint',
    '--type-aware',
    '--deny-warnings',
    '--no-error-on-unmatched-pattern',
    '--',
    'oxlint.config.ts',
    'scripts/check.mjs',
    'tests/scripts/check.test.mjs',
  ]);
  assert.deepEqual(calls[1], ['lint']);
  assert.equal(calls[2][0], 'exec');
  assert.equal(calls[2][1], 'prettier');
});

test('keeps ESLint for legacy branches without oxlint.config.ts', (t) => {
  const { calls } = runChangedFilesFixture(t, {
    baseFiles: { 'eslint.config.js': 'export default [];\n' },
    headFiles: {
      'eslint.config.js': 'export default [{}];\n',
      'scripts/legacy.mjs': 'export const legacy = true;\n',
      'docs/src/page.ts': 'export const d = 1;\n',
      'ui-library/src/button.tsx': 'export const Button = () => null;\n',
      'dev/db/src/run.ts': 'export const db = 1;\n',
    },
  });

  assert.deepEqual(calls[0], [
    'exec',
    'eslint',
    '--no-warn-ignored',
    '--max-warnings',
    '0',
    '--',
    'eslint.config.js',
    'scripts/legacy.mjs',
  ]);
  assert.deepEqual(calls[1], ['lint']);
});

test('skips root linter and runs scoped package lint plus db:lint when only self-linting directories change', (t) => {
  const { baseSha, calls } = runChangedFilesFixture(t, {
    baseFiles: { 'oxlint.config.ts': 'export default {};\n' },
    headFiles: {
      'packages/libs/a/index.ts': 'export const a = 1;\n',
      'docs/src/page.ts': 'export const d = 1;\n',
      'ui-library/src/button.tsx': 'export const Button = () => null;\n',
      'dev/db/src/run.ts': 'export const db = 1;\n',
    },
  });

  assert.deepEqual(calls[0], [
    '--filter',
    `...[${baseSha}]`,
    '--filter',
    '!nocobase-v3',
    '--if-present',
    'lint',
  ]);
  assert.deepEqual(calls[1], ['db:lint']);
  assert.equal(calls[2][0], 'exec');
  assert.equal(calls[2][1], 'prettier');
});
