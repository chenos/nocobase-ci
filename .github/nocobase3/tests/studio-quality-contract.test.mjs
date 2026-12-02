import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const workflow = readFileSync(path.join(root, '.github/workflows/studio-quality.yml'), 'utf8');
const checkout = readFileSync(path.join(root, '.github/nocobase3/studio-checkout/action.yml'), 'utf8');

// The check names nocobase-bot mirrors onto nocobase/studio from this workflow (STUDIO_POOLED_CHECK_NAMES there).
const expectedJobs = ['Submodule pointer', 'PR description', 'Lint', 'Typecheck', 'API document', 'CLI reference', 'Test', 'Studio e2e', 'Installer smoke'];
// The jobs `Test` and `Studio e2e` summarize (STUDIO_TEST_PART_JOB_NAMES and STUDIO_E2E_SHARD_JOB_NAMES there): each
// checks Studio out with a token nocobase-bot hands it under this exact name, and none is a check of its own.
const testParts = ['Test (1/4)', 'Test (2/4)', 'Test (3/4)', 'Test (4/4)', 'Test (builds and PostgreSQL)'];
const e2eShards = ['Studio e2e (1/4)', 'Studio e2e (2/4)', 'Studio e2e (3/4)', 'Studio e2e (4/4)'];

function job(id) {
  const start = workflow.indexOf(`\n  ${id}:\n`);
  assert.notEqual(start, -1, `job ${id}`);
  // A job ends where the next one's header comment, if any, begins.
  const next = workflow.slice(start + 1).search(/\n(?:  #[^\n]*\n)*  [a-z][a-z0-9-]*:\n/u);
  return next === -1 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
}

function matrixNames(id) {
  return [...job(id).matchAll(/^          - name: (.+)$/gmu)].map((match) => match[1]);
}

function jobNames() {
  return [...workflow.matchAll(/^  ([a-z][a-z0-9-]*):\n    name: (.+)$/gmu)].flatMap(([, id, name]) => {
    if (name === '${{ matrix.name }}') return matrixNames(id);
    if (name === 'Test (${{ matrix.name }})') {
      const parts = job(id).match(/^        name: \[(.+)\]$/mu)?.[1].split(', ') ?? [];
      return parts.map((part) => `Test (${part})`);
    }
    if (name === 'Studio e2e (${{ matrix.shard }}/4)') {
      const shards = job(id).match(/^        shard: \[(.+)\]$/mu)?.[1].split(', ') ?? [];
      return shards.map((shard) => `Studio e2e (${shard}/4)`);
    }
    return name;
  });
}

test('names its runs as nocobase-bot finds them, and takes the forwarded inputs with the head branch', () => {
  assert.match(
    workflow,
    /^run-name: studio-quality:\$\{\{ inputs\.event_name == 'pull_request' && format\('PR-\{0\}', inputs\.pr_number\) \|\| inputs\.target_branch \}\}:\$\{\{ inputs\.request_id \}\}$/mu,
  );
  for (const input of ['request_id', 'event_name', 'head_sha', 'base_sha', 'target_branch', 'pr_number', 'skip_label', 'head_ref']) {
    assert.match(workflow, new RegExp(`^      ${input}:\\n`, 'mu'), input);
  }
});

test('keeps the check job names, with PR description, Studio e2e and Installer smoke for pull requests only', () => {
  // `Framework build cache` is not a check: nocobase-bot mirrors only the names it expects.
  assert.deepEqual([...jobNames()].sort(), [...expectedJobs, ...testParts, ...e2eShards, 'Framework build cache'].sort());
  for (const id of ['pr-description', 'e2e-shard', 'installer-smoke']) {
    assert.match(job(id), /if: \$\{\{ inputs\.event_name == 'pull_request' \}\}/u, id);
  }
  assert.match(job('e2e'), /if: \$\{\{ always\(\) && inputs\.event_name == 'pull_request' \}\}/u);
  assert.doesNotMatch(workflow, /name: (Preview|Dist)\n/u);
});

test('holds no secret, and checks Studio out with a token each job asks nocobase-bot for under its own name', () => {
  assert.doesNotMatch(workflow, /secrets\.(?!PRO_NPM_TOKEN)|vars\./u);
  assert.doesNotMatch(checkout, /secrets\.|vars\.|private-key|create-github-app-token/u);
  assert.match(workflow, /^permissions:\n  contents: read\n/mu);
  const jobs = {
    submodule: 'Submodule pointer',
    'pr-description': 'PR description',
    check: '${{ matrix.name }}',
    'test-part': 'Test (${{ matrix.name }})',
    'e2e-shard': 'Studio e2e (${{ matrix.shard }}/4)',
    'installer-smoke': 'Installer smoke',
  };
  for (const [id, name] of Object.entries(jobs)) {
    const source = job(id);
    assert.match(source, /    permissions:\n      contents: read\n      id-token: write\n/u, id);
    const helpers = source.indexOf('sparse-checkout: .github/nocobase3\n');
    const studio = source.indexOf(`uses: ./.github/nocobase3/studio-checkout\n        with:\n          path: studio\n          job: ${name}\n`);
    assert.ok(helpers !== -1 && studio !== -1 && helpers < studio, id);
    // The helpers come from this repository, at the commit the run was dispatched from.
    assert.doesNotMatch(source.slice(0, studio), /repository:/u, id);
  }
  assert.equal([...workflow.matchAll(/uses: \.\/\.github\/nocobase3\/studio-checkout\n/gu)].length, 6);
});

test('revokes the source token after checking out, before any step of the workflow runs Studio code', () => {
  assert.match(checkout, /"\$BOT_URL\/api\/ci\/studio-source-token"/u);
  assert.match(checkout, /audience=nocobase-bot/u);
  assert.match(checkout, /--arg job "\$JOB" '\{request_id: \$request_id, job: \$job\}'/u);
  assert.match(checkout, /echo "::add-mask::\$token"\n {8}echo "token=\$token" >> "\$GITHUB_OUTPUT"/u);
  const order = ['- name: Validate dispatch inputs', '- name: Get a read-only source token', '- name: Check out the immutable source head', '- name: Prepare the immutable source snapshot', '- name: Save the pull request description', '- name: Revoke the source token'];
  const at = order.map((line) => checkout.indexOf(line));
  assert.ok(at.every((index) => index !== -1));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.match(checkout, /if: \$\{\{ always\(\) && steps\.source-token\.outputs\.token != '' \}\}/u);
  assert.match(checkout, /persist-credentials: false/u);
});

test("gates the framework half before the pull request's own script, which gets no token", () => {
  const source = job('submodule');
  const gate = source.indexOf('uses: ./.github/nocobase3/studio-framework-gate\n');
  const script = source.indexOf('run: node scripts/check-submodule.mjs\n');
  assert.ok(gate !== -1 && script !== -1 && gate < script);
  assert.doesNotMatch(source.slice(script), /token/u);
  for (const id of ['check', 'test-part', 'e2e-shard']) {
    const choose = job(id).indexOf('uses: ./.github/nocobase3/studio-framework\n');
    assert.ok(choose !== -1 && choose < job(id).indexOf('run: pnpm install "$INSTALL_FLAG"'), id);
  }
});

test('caches only the framework build, written by a job that runs no Studio code, and uploads only failed e2e results', () => {
  const restore = /uses: actions\/cache\/restore@v4\n/gu;
  const save = /uses: actions\/cache\/save@v4\n/gu;
  // Studio e2e only restores, and does so before installing, so the pull request's code cannot have chosen the key.
  const e2e = job('e2e-shard');
  assert.equal([...e2e.matchAll(restore)].length, 1);
  assert.doesNotMatch(e2e, /actions\/cache\/save|actions\/cache@|^\s+cache:/mu);
  const restored = e2e.indexOf('- name: Restore the framework build');
  assert.ok(e2e.indexOf('- name: Name the framework build') < restored);
  assert.ok(restored !== -1 && restored < e2e.indexOf('- name: Install dependencies'));
  // The only writer never checks Studio out and never asks nocobase-bot for a token.
  const cache = job('framework-cache');
  assert.equal([...workflow.matchAll(save)].length, 1);
  assert.equal([...cache.matchAll(save)].length, 1);
  assert.doesNotMatch(cache, /nocobase3\/studio-checkout|nocobase3\/studio-framework\n|id-token|secrets\.|github-token|SOURCE_TOKEN/u);
  assert.match(cache, /    needs: e2e-shard\n/u);
  assert.doesNotMatch(cache, /needs\.e2e\.outputs/u);
  assert.match(cache, /https:\/\/github\.com\/nocobase\/nocobase\.git "\$FRAMEWORK_SHA"/u);
  for (const source of [e2e, cache]) assert.match(source, /path: studio\/vendor\/nocobase3\/packages\/\*\/\*\/dist\n/u);
  // No other job caches anything.
  assert.equal([...workflow.matchAll(/uses: actions\/cache/gu)].length, 3);
  assert.doesNotMatch(workflow, /^\s+cache:/mu);
  const uploads = [...workflow.matchAll(/uses: actions\/upload-artifact@v4/gu)];
  assert.equal(uploads.length, 1);
  assert.match(e2e, /if: \$\{\{ failure\(\) \}\}\n        uses: actions\/upload-artifact@v4\n        with:\n          name: studio-e2e-results-\$\{\{ matrix\.shard \}\}\n          path: studio\/test-results\n          if-no-files-found: ignore\n          retention-days: 3\n/u);
});

test('saves the pull request description with the source token, and checks it from the checkout with no token or install', () => {
  const save = checkout.slice(checkout.indexOf('- name: Save the pull request description'), checkout.indexOf('- name: Revoke the source token'));
  assert.match(save, /if: \$\{\{ inputs\.pull-request-body != '' && inputs\.event-name == 'pull_request' \}\}/u);
  assert.match(save, /SOURCE_TOKEN: \$\{\{ steps\.source-token\.outputs\.token \}\}/u);
  assert.match(save, /"https:\/\/api\.github\.com\/repos\/nocobase\/studio\/pulls\/\$PR_NUMBER"/u);
  assert.match(save, /jq '\{title: \(\.title \/\/ ""\), body: \(\.body \/\/ ""\)\}'/u);
  // Only a full framework comes with the checkout; a shallow one is fetched at the pointer by prepare-snapshot.mjs.
  assert.match(checkout, /submodules: \$\{\{ inputs\.submodules == 'true' && 'recursive' \|\| 'false' \}\}/u);

  const source = job('pr-description');
  assert.match(source, /          submodules: 'false'\n          pull-request-body: \$\{\{ runner\.temp \}\}\/pull-request\.json\n/u);
  assert.match(source, /timeout-minutes: 10\n/u);
  assert.doesNotMatch(source, /pnpm|install|^\s+(github-)?token:|studio-framework/mu);
  const run = source.indexOf('node "$tools/check-pr-body.mjs" "$RUNNER_TEMP/pull-request.json"');
  assert.ok(run !== -1 && source.indexOf('working-directory: studio') < run);
  // A base without the script is checked with the target branch's scripts/release, never skipped.
  assert.match(source, /git archive "refs\/remotes\/origin\/\$TARGET_BRANCH" scripts\/release/u);
  assert.match(source, /echo "::error::Neither this pull request nor \$TARGET_BRANCH has/u);
  assert.doesNotMatch(source, /the pull request description is not checked/u);
  // `Submodule pointer` checks the framework's history; the checks and e2e need only the committed pointer.
  assert.doesNotMatch(job('submodule'), /submodules:|pull-request-body:/u);
  for (const id of ['check', 'test-part', 'e2e-shard']) {
    assert.match(job(id), /\n          submodules: shallow\n/u, id);
    assert.doesNotMatch(job(id), /pull-request-body:/u, id);
  }
});

test('Test runs Vitest in four shards, and the edition build tests and PostgreSQL query check the branch has', () => {
  const source = job('test-part');
  assert.match(source, /\n        name: \[1\/4, 2\/4, 3\/4, 4\/4, builds and PostgreSQL\]\n/u);
  assert.match(source, /PART: \$\{\{ matrix\.name \}\}\n/u);
  // A shard runs Studio's own Vitest runner, or Vitest itself on a branch from before it.
  assert.match(source, /\*\/4\)\n {14}if \[ -f scripts\/test-vitest\.mjs \]; then\n {16}node scripts\/test-vitest\.mjs "--shard=\$PART"\n {14}else\n {16}pnpm exec vitest run "--shard=\$PART"\n/u);
  assert.match(source, /for script in test:editions:build test:releases:postgres; do/u);
  assert.match(source, /pnpm "\$script"\n {16}else\n {18}echo "No \$script script; not checked\."\n/u);
  assert.match(source, /set -euo pipefail/u);
  assert.match(source, /fail-fast: false/u);
  // Nothing runs Vitest unsharded any more, which would repeat every shard's work.
  assert.doesNotMatch(workflow, /run: pnpm test(?: &&|\n)/u);
});

test('Studio e2e runs the flows in four shards, each building Studio itself', () => {
  const source = job('e2e-shard');
  assert.match(source, /\n        shard: \[1, 2, 3, 4\]\n/u);
  assert.match(source, /fail-fast: false/u);
  assert.match(source, /SHARD: \$\{\{ matrix\.shard \}\}\/4\n        run: \.\.\/\.github\/nocobase3\/run-studio-browser\.sh "\$PWD" pnpm test:e2e "--shard=\$SHARD"\n/u);
  assert.match(source, /- name: Build Studio\n/u);
  assert.doesNotMatch(source, /download-artifact|^    needs:/mu);
});

test('Test and Studio e2e pass only when every one of their parts did, and need no source token', () => {
  for (const [id, parts] of [['test', 'test-part'], ['e2e', 'e2e-shard']]) {
    const source = job(id);
    assert.match(source, new RegExp(`    needs: ${parts}\\n    if: \\$\\{\\{ always\\(\\)`, 'u'), id);
    assert.match(source, new RegExp(`RESULT: \\$\\{\\{ needs\\.${parts}\\.result \\}\\}`, 'u'), id);
    assert.match(source, /if \[ "\$RESULT" != success \]; then\n {12}echo "::error::[^\n]+\n {12}exit 1\n/u, id);
    assert.doesNotMatch(source, /studio-checkout|id-token|secrets\.|actions\/checkout/u, id);
  }
});

test('checks Chromium before building and runs flows in the same browser container', () => {
  const e2e = job('e2e-shard');
  const cache = job('framework-cache');
  for (const source of [e2e, cache]) {
    assert.match(source, /runs-on: ubuntu-24\.04/u);
    assert.doesNotMatch(source, /container:|playwright install|apt-get/u);
  }
  const install = e2e.indexOf('- name: Install dependencies');
  const browser = e2e.indexOf('- name: Verify Chromium');
  const build = e2e.indexOf('- name: Build Studio');
  assert.ok(install >= 0 && install < browser && browser < build);
  assert.match(e2e, /run-studio-browser\.sh "\$PWD" node/u);
  assert.match(e2e, /run-studio-browser\.sh "\$PWD" pnpm test:e2e/u);
  assert.match(e2e, /await chromium\.launch\(\)/u);
  assert.match(e2e, /await browser\.close\(\)/u);
  assert.match(cache, /studio-framework-dist-v2-noble-x64-node/u);
  const key = readFileSync(new URL('../framework-packages.mjs', import.meta.url), 'utf8');
  assert.match(key, /studio-framework-dist-v2-noble-x64-node/u);
});

test("Installer smoke installs the pull request's own Studio CE build with its own installer, beside the other jobs", () => {
  const source = job('installer-smoke');
  // Its own job, waiting for none, so it runs in parallel with Test and Studio e2e.
  assert.doesNotMatch(source, /^    needs:/mu);
  assert.match(source, /\n          submodules: 'false'\n/u);
  assert.match(source, /run: pnpm build:image --edition studio-ce --target linux-x64 --source-ref HEAD --out "\$RUNNER_TEMP\/studio-image"\n/u);
  assert.match(source, /load: true\n          tags: studio-ce-smoke:pr-\$\{\{ inputs\.pr_number \}\}\n/u);
  assert.match(source, /STUDIO_IMAGE: studio-ce-smoke:pr-\$\{\{ inputs\.pr_number \}\}\n        run: node scripts\/get-studio\/smoke\.mjs\n/u);
  // It builds and runs locally: no registry, no push, no upload, no cache.
  assert.doesNotMatch(source, /docker\/login-action|push: true|^\s+outputs:|upload-artifact|actions\/cache/mu);
  const gate = source.indexOf('      - name: Decide whether to run the smoke test\n');
  assert.ok(source.indexOf('uses: ./.github/nocobase3/studio-checkout') < gate);
  assert.ok(gate < source.indexOf('      - name: Configure private npm read access\n'));
});
