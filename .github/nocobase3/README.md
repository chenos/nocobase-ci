# NocoBase Studio quality helpers

`studio-quality.yml` runs the checks of the private `nocobase/studio` that need no deployment or publishing secret: `Submodule pointer`, `Lint`, `Typecheck`, `Test`, `API document` and `CLI reference` for every request, and `PR description` and `Studio e2e` for pull requests. `nocobase-bot` dispatches it to a repository of the CI repository pool with the same inputs as `2013xile/nocobase-ci`'s `studio-ci.yml` (`request_id`, `event_name`, `head_sha`, `base_sha`, `target_branch`, `pr_number`, `skip_label` and `head_ref`), finds the run by its title `studio-quality:PR-<n>:<request_id>` or `studio-quality:<branch>:<request_id>`, and mirrors each job as a check of the same name on `nocobase/studio`. `Preview` and `Dist`, which need that repository's secrets, stay in its `studio-ci.yml`.

`Test` and `Studio e2e` are each split over several runners, because one runner's four cores were their limit. `Test (1/4)` to `Test (4/4)` run Vitest's four shards and `Test (builds and PostgreSQL)` runs the edition build tests and the PostgreSQL release queries; `Studio e2e (1/4)` to `Studio e2e (4/4)` run Playwright's four shards, each building Studio itself, since this public repository never holds Studio's build. `nocobase-bot` hands each of them a source token under that exact name and reports only the `Test` and `Studio e2e` jobs, which pass when every one of their parts did. A name or a shard count is changed in `nocobase-bot` first (`STUDIO_TEST_PART_JOB_NAMES`, `STUDIO_E2E_SHARD_JOB_NAMES`), then here.

The helpers in this directory are checked out from this repository with a sparse checkout, never from the forwarded source:

- `studio-checkout` validates the dispatch (`validate-inputs.mjs`), asks `nocobase-bot` for a token with the job's OIDC token (`POST /api/ci/studio-source-token`, audience `nocobase-bot`, `{"request_id", "job"}`), checks the fixed commits out with their `vendor/nocobase3` submodule, merges a pull request into its base (`prepare-snapshot.mjs`), and revokes the token before any of Studio's code runs. `submodules: 'false'` skips the framework submodule for a job that reads only Studio's own files and `submodules: shallow` fetches only its committed pointer (the checks and `Studio e2e`; only `Submodule pointer` needs the framework's history), and `pull-request-body: <file>` saves the pull request's `{ "title", "body" }` from `GET /repos/nocobase/studio/pulls/<n>` with the token before it is revoked, failing the job when it cannot be read; `PR description` uses both and then runs Studio's own `scripts/release/check-pr-body.mjs` on that file, checking with the target branch's `scripts/release` (fetched by the checkout, after the token is revoked) when the pull request's base predates that script, so every pull request is checked and an outdated branch is told to merge the latest `dev`. nocobase-bot gives that job's token pull request read access as well. The bot answers only a run of this workflow on `main` that it dispatched, once per job and run attempt, with a token that can only read `nocobase/studio`, so this repository keeps no source checkout secret. A job that calls it needs `id-token: write`.
- `studio-framework` builds a pull request against `nocobase/nocobase`'s branch of the same name as its head while that is unmerged (`mirror-workspace.mjs` carries its workspace settings over), and `studio-framework-gate` fails `Submodule pointer` until the committed pointer contains the merged framework change. Both read the public repository with the run's own token.
- `framework-packages.mjs` names, from package.json files only, the framework packages Studio's build needs and the cache key of their `dist` for the chosen framework commit. `Studio e2e` runs it before any of Studio's code and only restores that cache, then builds Studio's own packages and skips the build's dependency step (`NOCOBASE_SKIP_WORKSPACE_DEPENDENCY_BUILD=1`); on a miss it builds as before. `Framework build cache`, which runs after it, checks the names and the key, builds those packages in a checkout of the public `nocobase/nocobase` at that commit with its own lockfile, and is the only job that saves the cache. It never checks Studio out and is not a check on `nocobase/studio`.

`validate-inputs.mjs`, `prepare-snapshot.mjs`, `mirror-workspace.mjs`, `studio-framework` and `studio-framework-gate` are copies of `2013xile/nocobase-ci`'s `.github/nocobase3/`, where `studio-ci.yml` uses them too; change both together. Like every workflow of this repository, a change reaches the pool when `main` is pushed to all of its repositories.

Quality jobs let `pnpm/action-setup` read the checked-out source's `packageManager`; do not add a second pnpm version pin to the workflow.

Run the tests with:

```bash
node --test .github/nocobase3/tests/*.test.mjs
```

## Studio E2E browser environment

`Studio e2e` and `Framework build cache` build on `ubuntu-24.04` with Node 24. Builds stay on the hosted runner, which includes the compiler needed by SQLite; the Playwright browser image does not include a C++ toolchain.

After installing workspace dependencies, `run-studio-browser.sh` reads the actual installed `@playwright/test` version and selects `mcr.microsoft.com/playwright:v<version>-noble`. A short Chromium launch check runs before building Studio, and `Flows` runs in the same image. No job installs browsers or system packages through apt. Only the checkout and the existing Node/pnpm installations are mounted; the container uses the host's UID and Node runtime, a temporary home, and only the explicit CI environment variables. The server and browser run together in the container, so localhost, screenshots and traces keep working without a remote-browser protocol.

Noble matches the host OS for native modules. The framework cache uses a new `v2-noble-x64` namespace so neither job reuses older Ubuntu host builds. When changing the OS or architecture, keep both build jobs, the browser image and the cache namespace aligned. A Playwright upgrade selects its matching image automatically and fails at the browser check if that release has no Noble image.

## Private package read access

Every repository in the CI pool must configure its own `PRO_NPM_TOKEN` Actions secret with read access to `https://pkg-v3.nocobase.com/`. Studio includes the private Kingbase driver. Only the install/check and e2e build jobs receive a temporary npmrc through `NPM_CONFIG_USERCONFIG`; cleanup runs even on failure, before e2e flows and artifact upload. The public framework cache and source-checkout jobs receive no package credential. Synchronize this workflow and its tests to every pool repository; GitHub does not synchronize repository secrets with Git pushes.

## Multi-tenant platform

See [the platform CI integration](platform-ci.md) for workflow ownership, credential boundaries, rollout and scoped verification. The child application is not part of this integration.
