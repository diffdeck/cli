# @diffdeckai/cli

The DiffDeck upload CLI — push Storybook builds and Playwright recordings to [DiffDeck](https://diffdeck.ai) from any CI.

It's a small, dependency-light Node/TypeScript CLI. It speaks only HTTP to the DiffDeck ingest API; there's no other runtime dependency (it uses Node's built-in `fetch`, `fs`, and `zlib`).

## Install

Requires **Node 18+**.

```bash
# one-off, no install
npx @diffdeckai/cli upload-storybook --help

# or add to your project
npm install --save-dev @diffdeckai/cli
```

The binary is `diffdeck`.

## Authentication & host

Every command needs a **project token**, sent as the `X-UI-Review-Token` header. Provide it with `--token` or the `DIFFDECK_TOKEN` environment variable.

The DiffDeck host defaults to `https://diffdeck.ai` and can be overridden with `--host` or the `DIFFDECK_HOST` environment variable (useful for self-hosted/enterprise instances).

```bash
export DIFFDECK_TOKEN=ddp_xxxxxxxxxxxxxxxx
export DIFFDECK_HOST=https://diffdeck.ai   # optional
```

## Monorepos: multiple products per repo

One repository can hold several independently reviewed DiffDeck **products** — e.g. a
`web-app` and an `admin` Storybook in the same monorepo. Pass a product key with
`--product <key>` (or `DIFFDECK_PRODUCT`) on every command. Each product gets its own
baselines, build numbers, capture settings and GitHub check
(`DiffDeck / Visual review (<key>)`); everything else works exactly as for a single-product
repo. The same project token covers all products in the repo.

- Keys are lowercase letters, digits, `.`, `_` and `-` (starting with a letter or digit,
  max 64 chars).
- Products are created automatically on their first upload — no setup in the UI.
- Omitting the key uses the repo's **default** product, so existing single-product setups
  keep working unchanged.

```bash
diffdeck screenshot-storybook --dir apps/web/storybook-static --product web-app --commit "$GITHUB_SHA"
diffdeck screenshot-storybook --dir apps/admin/storybook-static --product admin --commit "$GITHUB_SHA"
```

## Commands

### `upload-storybook`

Packs a built Storybook directory into a gzip tarball and uploads it for visual review (`POST <host>/api/products/ui-review/builds`).

```bash
diffdeck upload-storybook --dir storybook-static \
  --commit "$GITHUB_SHA" \
  --branch main \
  --message "Fix button padding"
```

| Flag | Description |
| --- | --- |
| `--dir <path>` | Directory of the built Storybook (e.g. `storybook-static`). **Required.** |
| `--commit <sha>` | Git commit SHA. **Required.** |
| `--branch <name>` | Git branch name. Defaults to the repo's default branch server-side. |
| `--message <text>` | Git commit message. Optional. |
| `--default-branch <b>` | Repository default branch (from CI). Persisted server-side so PR baselines resolve against it. Optional. |
| `--pr-number <n>` | Pull request number (from CI). Persisted server-side so the build deep-links straight to the exact PR. Optional. |
| `--product <key>` | Monorepo product key (see [Monorepos](#monorepos-multiple-products-per-repo)). Defaults to `$DIFFDECK_PRODUCT`, else the repo's default product. |
| `--token <token>` | Project token. Defaults to `$DIFFDECK_TOKEN`. |
| `--host <url>` | DiffDeck host. Defaults to `$DIFFDECK_HOST` or `https://diffdeck.ai`. |

Build your Storybook first (`npx storybook build` produces `storybook-static/`).

> `upload-storybook` uploads the build only; screenshots are then rendered server-side.
> Prefer **`screenshot-storybook`** below, which renders in CI (no server browser needed)
> and fails the build if a story can't render.

### `screenshot-storybook`

Renders every story in a built Storybook to PNGs **in CI** (six variants each: light/dark ×
phone/tablet/desktop), then uploads the screenshots together with the build
(`POST <host>/api/products/ui-review/builds`). The server does no rendering — it hosts the
build for browsing and diffs the screenshots against the baseline.

A **render-check** runs alongside: if any story fails to render (a thrown error, a non-benign
`console.error`, or Storybook's `#sb-errordisplay` overlay) the command prints a report, exits
non-zero, and uploads nothing — so a broken story fails the CI build.

```bash
npm i -D playwright && npx playwright install chromium   # once, in your project
diffdeck screenshot-storybook --dir storybook-static \
  --commit "$GITHUB_SHA" \
  --branch main \
  --message "Fix button padding"
```

| Flag | Description |
| --- | --- |
| `--dir <path>` | Directory of the built Storybook (e.g. `storybook-static`). **Required.** |
| `--trace-cache <directory>` | Persist dependency graphs and browser traces for incremental captures. See [browser tracing](#browser-tracing-for-dependency-changes). |
| `--build-input <res>` | Comma-separated regexes of build inputs the module graph can't see (e.g. a config baked into the bundle). A change compares every story's browser inputs with the baseline; without a baseline trace it renders everything. See [browser tracing](#browser-tracing-for-dependency-changes). |
| `--commit <sha>` | Git commit SHA. **Required.** |
| `--branch <name>` | Git branch name. Defaults to the repo's default branch server-side. |
| `--message <text>` | Git commit message. Optional. |
| `--default-branch <b>` | Repository default branch (from CI). Persisted server-side so PR baselines resolve against it. Optional. |
| `--pr-number <n>` | Pull request number (from CI). Persisted server-side so the build deep-links straight to the exact PR. Optional. |
| `--product <key>` | Monorepo product key (see [Monorepos](#monorepos-multiple-products-per-repo)). Defaults to `$DIFFDECK_PRODUCT`, else the repo's default product. |
| `--token <token>` | Project token. Defaults to `$DIFFDECK_TOKEN`. |
| `--host <url>` | DiffDeck host. Defaults to `$DIFFDECK_HOST` or `https://diffdeck.ai`. |

**Playwright** (with browsers) must be installed in the project — it's resolved from your
project, not bundled with the CLI, which keeps the CLI dependency-light.

### `upload-recording`

Uploads a single Playwright test recording (video + test metadata) (`POST <host>/api/products/ui-review/recordings`). Your CI runs Playwright itself; this command just uploads the resulting video.

```bash
diffdeck upload-recording --video test-results/home.webm \
  --test "Home page renders" \
  --file "tests/home.spec.ts" \
  --status passed \
  --duration 1840 \
  --retries 0 \
  --commit "$GITHUB_SHA" \
  --branch main
```

| Flag | Description |
| --- | --- |
| `--video <path>` | Recorded video file (`.webm`/`.mp4`/…). **Required.** |
| `--test <title>` | Test title. |
| `--file <path>` | Test file path. |
| `--test-id <id>` | Stable test identifier. |
| `--status <status>` | Test status (`passed`, `failed`, `skipped`, …). |
| `--duration <ms>` | Test duration in milliseconds. |
| `--retries <n>` | Number of retries. |
| `--metadata <json>` | Extra metadata as a JSON string. |
| `--branch <name>` | Git branch name. |
| `--commit <sha>` | Git commit SHA. |
| `--product <key>` | Monorepo product key — links the recording to that product's build. Defaults to `$DIFFDECK_PRODUCT`. |
| `--token <token>` | Project token. Defaults to `$DIFFDECK_TOKEN`. |
| `--host <url>` | DiffDeck host. Defaults to `$DIFFDECK_HOST` or `https://diffdeck.ai`. |

> Recordings are a separately-priced add-on. If they're not enabled for your repository, the upload is rejected with `HTTP 402` and the CLI prints a clear message.

Run `diffdeck <command> --help` for the full per-command help, and `diffdeck --version` for the version.

## CI examples

### GitHub Actions

```yaml
name: DiffDeck
on: [push]
jobs:
  storybook:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npm ci
      - run: npx storybook build -o storybook-static
      - run: npx @diffdeckai/cli upload-storybook
              --dir storybook-static
              --commit "$GITHUB_SHA"
              --branch "${GITHUB_REF_NAME}"
              --message "$(git log -1 --pretty=%s)"
        env:
          DIFFDECK_TOKEN: ${{ secrets.DIFFDECK_TOKEN }}
```

### GitLab CI

```yaml
diffdeck-storybook:
  image: node:20
  script:
    - npm ci
    - npx storybook build -o storybook-static
    - npx @diffdeckai/cli upload-storybook
        --dir storybook-static
        --commit "$CI_COMMIT_SHA"
        --branch "$CI_COMMIT_REF_NAME"
        --message "$CI_COMMIT_TITLE"
  variables:
    DIFFDECK_TOKEN: $DIFFDECK_TOKEN
```

### CircleCI

```yaml
version: 2.1
jobs:
  diffdeck:
    docker:
      - image: cimg/node:20.11
    steps:
      - checkout
      - run: npm ci
      - run: npx storybook build -o storybook-static
      - run: >
          npx @diffdeckai/cli upload-storybook
          --dir storybook-static
          --commit "$CIRCLE_SHA1"
          --branch "$CIRCLE_BRANCH"
workflows:
  build:
    jobs:
      - diffdeck:
          context: diffdeck   # provides DIFFDECK_TOKEN
```

### Uploading a recording from CI

```bash
# after Playwright runs and produced a video at test-results/home.webm
npx @diffdeckai/cli upload-recording \
  --video test-results/home.webm \
  --test "Home page renders" \
  --file "tests/home.spec.ts" \
  --status passed \
  --commit "$GITHUB_SHA" \
  --branch "$GITHUB_REF_NAME"
```

## Development

```bash
npm install
npm run build       # tsc → dist/
npm test            # build + node --test
node dist/cli.js --help
```

## Browser tracing for dependency changes

Pass `--trace-cache <directory>` to `screenshot-storybook` and persist that directory across CI runs. The CLI keys traces by DiffDeck host and successful build ID. The first run against a baseline without a matching trace renders every story. Cache entries can be evicted at any time.

For source edits the CLI caches each successful build’s Webpack importer graph and story paths. It traces the Git changes through both the baseline and current graphs, including dependencies that were deleted or renamed. A change outside both graphs can carry every story forward with zero screenshots. For candidate stories, identical observed browser inputs can also eliminate captures after compilation removes comments or types. For a dependency update, deleted input or changed public asset, it can also compare the actual local files Chromium requested in the baseline with the new build, including generated scripts, stylesheets, fonts and previously missing assets. Each render worker reuses a page, so every story in a worker chunk shares that chunk’s observed resources. An external resource makes the whole chunk eligible for capture during that comparison. Changing shared preview output can therefore still render the entire package.

When the source graph alone gives up on scoping (an edit reaches `.storybook/preview.*`, at least 90% of the stories in a package with 20 or more, a global-excluded file outside the graph, or stats that can't be trusted), the CLI still compares every story's observed browser inputs and renders only the stories whose files changed, plus new stories and stories without an import path. The log names both decisions, e.g. `Source trace: full (shared preview dependency changed); browser trace: 12/777 stories with changed or unknown inputs`. If every file the baseline recorded is byte-identical and the story set is unchanged, the CLI renders nothing and the server carries every story forward. Built-in global file rules (lockfiles, `.storybook/` config, …) still force a full render unless the whole build is byte-identical; explicit `--global` matches always force one. Pass `--build-input <res>` (comma-separated regexes, like `--global`) for files the build reads but the module graph never shows, such as a YAML config that `next.config.mjs` bakes into `process.env`. Without it such an edit traces as outside the bundle and renders nothing. With it, a matching change compares every story's recorded browser inputs (unioned with any source-trace candidates) like a changed public asset; it renders everything if there is no matching baseline browser trace or the comparison fails, and renders nothing if the whole build is byte-identical. Unlike `--global`, it never forces a full render by itself. Storybook's `project.json` (stamped with the build time) and `preview-stats.json` are not treated as story inputs.

With npm v3 lockfiles, changes limited to workspace dependency declarations and dev-only markers can use the source graph directly when the installed entries are identical. Explicit global rules still apply. The source graph walk stops after two million importer reasons, and a comparison stops after 512 MiB of resource reads per build; either falls back to a full render. Use `--full` to force a fresh capture.

### Persist traces on GitHub-hosted runners

Add these steps to the job that publishes your Storybook, after building it with `--webpack-stats-json` and installing Chromium. Pass the cache directory to your existing capture command, keeping any product and pull request options you already use.

```yaml
- name: Restore DiffDeck traces
  uses: actions/cache@v6
  with:
    path: ${{ runner.temp }}/diffdeck-traces
    key: diffdeck-traces-v1-${{ runner.os }}-${{ github.run_id }}-${{ github.run_attempt }}
    restore-keys: |
      diffdeck-traces-v1-${{ runner.os }}-

- name: Capture and publish Storybook
  env:
    DIFFDECK_TOKEN: ${{ secrets.DIFFDECK_TOKEN }}
    DIFFDECK_BRANCH: ${{ github.head_ref || github.ref_name }}
  run: |
    npx @diffdeckai/cli screenshot-storybook \
      --dir storybook-static --commit "$GITHUB_SHA" --branch "$DIFFDECK_BRANCH" \
      --trace-cache "$RUNNER_TEMP/diffdeck-traces"
```

The restore prefix picks up the latest accessible archive. Each run attempt gets a fresh key so GitHub can save new traces when the job succeeds, even if the lockfile stayed the same. For parallel matrix jobs, include the matrix product in both the key and restore prefix so each job saves its own archive. [GitHub Actions cache reference](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)

## License

[MIT](./LICENSE)
