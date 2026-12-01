import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';

const workflow = readFileSync(new URL('../../workflows/multi-tenant-platform-quality.yml', import.meta.url), 'utf8');
const checkout = readFileSync(new URL('../platform-checkout/action.yml', import.meta.url), 'utf8');
const tokenHelper = readFileSync(new URL('../source-token.sh', import.meta.url), 'utf8');
const setup = readFileSync(new URL('../platform-setup/action.yml', import.meta.url), 'utf8');

test('the platform workflow matches the Bot run-name, dispatch inputs and check names', () => {
  assert.match(workflow, /^run-name: multi-tenant-platform-quality:.*inputs\.request_id/mu);
  assert.deepEqual(
    [...workflow.slice(0, workflow.indexOf('\npermissions:')).matchAll(/^      ([a-z_]+):$/gmu)].map((m) => m[1]),
    ['request_id', 'event_name', 'head_sha', 'base_sha', 'target_branch', 'pr_number', 'skip_label'],
  );
  assert.deepEqual(
    [...workflow.matchAll(/^          - name: (.+)$/gmu)].map((m) => m[1]),
    ['Lint', 'Typecheck', 'Client tests'],
  );
  // Node tests is the aggregate of two shards: the Bot grants each shard by its exact job name and reports `Node tests`.
  assert.match(workflow, /  node-test-shards:\n    name: Node shard \$\{\{ matrix\.index \}\}\/2\n/u);
  assert.match(workflow, /      fail-fast: false\n      matrix:\n        index: \[1, 2\]/u);
  assert.match(workflow, /          job: Node shard \$\{\{ matrix\.index \}\}\/2\n/u);
  assert.match(workflow, /  node-tests:\n    name: Node tests\n    needs: node-test-shards\n    if: \$\{\{ always\(\) \}\}/u);
  assert.match(workflow, /  build:\n    name: Build\n    needs: \[quality, node-tests\]/u);
  assert.match(workflow, /  pr-description:\n    name: PR description\n    if: \$\{\{ inputs\.event_name == 'pull_request' \}\}/u);
  assert.doesNotMatch(workflow, /pull_request_target|^  push:|^  pull_request:/mu);
});

test('checks the exact head with a fixed application-and-Pro OIDC token revoked before application installation', () => {
  assert.match(checkout, /repository: nocobase\/multi-tenant-platform-app/u);
  assert.match(checkout, /ref: \$\{\{ inputs\.head-sha \}\}/u);
  assert.match(checkout, /MERGE_PULL_REQUEST: 'false'/u);
  assert.match(checkout, /SUBMODULES: 'false'/u);
  assert.match(tokenHelper, /audience=nocobase-bot/u);
  assert.match(tokenHelper, /multi-tenant-platform-source-token/u);
  assert.ok(checkout.includes('SOURCE_TOKEN_KIND=platform bash "$GITHUB_ACTION_PATH/../source-token.sh"'));
  assert.doesNotMatch(checkout, /secrets\.|studio-source-token|private-key|create-github-app-token/u);
  assert.match(checkout, /if: \$\{\{ always\(\) && steps\.source-token\.outputs\.token != '' \}\}/u);
  assert.match(checkout, /https:\/\/api.github.com\/installation\/token/u);
  assert.match(checkout, /persist-credentials: false\n        fetch-depth: 0\n        submodules: false/u);
  const revoke = checkout.indexOf('- name: Revoke the source token');
  const framework = checkout.indexOf('- name: Check out the pinned framework');
  assert.ok(framework >= 0 && revoke > framework);
  assert.doesNotMatch(checkout, /continue-on-error|--recursive/u);
  assert.match(checkout.slice(framework), /working-directory: platform[\s\S]*platform-framework\.mjs/u);
  const pinnedCheckout = checkout.slice(framework, checkout.indexOf('- name:', framework + 1));
  assert.match(pinnedCheckout, /PLATFORM_PRO_SOURCE_TOKEN: \$\{\{ steps\.source-token\.outputs\.token \}\}/u);
  // Only an explicit framework: 'false' skips it; a failure never does.
  assert.deepEqual(pinnedCheckout.match(/if: .*/gu), ["if: ${{ inputs.framework != 'false' }}"]);
  assert.doesNotMatch(pinnedCheckout, /continue-on-error/u);
  assert.doesNotMatch(setup, /SOURCE_TOKEN|source-token/u);
  assert.equal((workflow.match(/uses: \.\/\.github\/nocobase3\/platform-checkout/gu) ?? []).length, 4);
  assert.equal((workflow.match(/id-token: write/gu) ?? []).length, 4);
  assert.ok(
    workflow.indexOf('uses: ./.github/nocobase3/platform-checkout') <
      workflow.indexOf('uses: ./.github/nocobase3/platform-setup'),
  );
});

test('retains the platform checks, frozen install, Linux target and credential cleanup', () => {
  for (const command of [
    'pnpm lint && pnpm format:check',
    'pnpm typecheck',
    'pnpm exec vitest run --project node --maxWorkers=1 --passWithNoTests=false --shard="$SHARD"',
    'pnpm exec vitest run --project client --maxWorkers=2 --passWithNoTests=false',
    'pnpm build --target linux-x64 --node-version 24 --tar',
  ])
    assert.ok(workflow.includes(command), command);
  assert.match(setup, /pnpm install --frozen-lockfile/u);
  assert.match(setup, /umask 077/u);
  assert.match(setup, /package_json_file: platform\/package.json/u);
  assert.match(setup, /node-version: 24/u);
  assert.match(workflow, /pnpm check:packages\n/u);
  assert.equal((workflow.match(/rm -f "\$RUNNER_TEMP\/platform-npmrc"/gu) ?? []).length, 3);
  assert.doesNotMatch(workflow, /secrets\.(?!PRO_NPM_TOKEN)|upload-artifact|actions\/cache|NB_STUDIO_API_KEY/u);
});

test('PR description saves the description with the token, skips Pro and checks it without a token', () => {
  const job = workflow.slice(workflow.indexOf('  pr-description:'), workflow.indexOf('\n  quality:'));
  assert.match(job, /framework: 'false'/u);
  assert.match(job, /pull-request-body: \$\{\{ runner\.temp \}\}\/pull-request\.json/u);
  assert.match(job, /node "\$tools\/check-pr-body\.mjs" "\$RUNNER_TEMP\/pull-request\.json"/u);
  assert.match(job, /refs\/remotes\/origin\/\$TARGET_BRANCH/u);
  assert.doesNotMatch(job, /secrets\.|platform-setup|pnpm /u);
  const save = checkout.indexOf('- name: Save the pull request description');
  const revoke = checkout.indexOf('- name: Revoke the source token');
  assert.ok(save >= 0 && save < revoke);
  assert.match(checkout.slice(save, revoke), /if: \$\{\{ inputs\.pull-request-body != '' && inputs\.event-name == 'pull_request' \}\}/u);
  assert.match(checkout.slice(save, revoke), /repos\/nocobase\/multi-tenant-platform-app\/pulls\/\$PR_NUMBER/u);
});

test('the PR description fallback skips when no branch has the script and uses the target branch copy otherwise', () => {
  const job = workflow.slice(workflow.indexOf('  pr-description:'), workflow.indexOf('\n  quality:'));
  const lines = job.split('\n');
  const start = lines.findIndex((line) => line.trim() === 'run: |');
  const indent = lines[start].search(/\S/u) + 2;
  const script = lines.slice(start + 1).map((line) => line.slice(indent)).join('\n');
  const run = (setupRepository) => {
    const root = mkdtempSync(path.join(tmpdir(), 'platform-pr-description-'));
    const platform = path.join(root, 'platform');
    const temp = path.join(root, 'temp');
    mkdirSync(platform);
    mkdirSync(temp);
    writeFileSync(path.join(temp, 'pull-request.json'), '{}');
    const git = (...args) => execFileSync('git', args, { cwd: platform, stdio: 'ignore' });
    git('init', '-q', '-b', 'feature');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
    setupRepository(platform, git);
    return spawnSync('bash', ['-c', script], {
      cwd: platform,
      encoding: 'utf8',
      env: { ...process.env, RUNNER_TEMP: temp, TARGET_BRANCH: 'main' },
    });
  };
  const none = run(() => {});
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /::notice::Neither this pull request nor main has/u);
  const target = run((platform, git) => {
    mkdirSync(path.join(platform, 'scripts/release'), { recursive: true });
    writeFileSync(path.join(platform, 'scripts/release/check-pr-body.mjs'), 'console.log("target script ran"); process.exitCode = 1;');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'script');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('reset', '-q', '--hard', 'HEAD~1');
  });
  assert.equal(target.status, 1);
  assert.match(target.stdout, /predates the platform PR template/u);
  assert.match(target.stdout, /target script ran/u);
});

test('the composite shell scripts parse without running them', () => {
  for (const content of [checkout, setup]) {
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim().startsWith('run: |')) continue;
      const indent = lines[i].search(/\S/u);
      const body = [];
      for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/u) > indent); j++)
        body.push(lines[j].slice(indent + 2));
      const result = spawnSync('bash', ['-n'], { input: body.join('\n'), encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
  }
});

test('Node 24 is selected before the declared pnpm version is installed', () => {
  assert.ok(setup.indexOf('uses: actions/setup-node@v4') < setup.indexOf('uses: pnpm/action-setup@v4'));
});
