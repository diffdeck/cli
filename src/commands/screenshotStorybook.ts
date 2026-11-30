/**
 * `diffdeck screenshot-storybook` — render every story in a built Storybook to
 * PNGs in CI (where a browser is available) and upload them, together with the
 * build tarball, to the DiffDeck builds ingest route. The server does NO
 * rendering; it only hosts the build for browsing and diffs the screenshots.
 *
 * For each story we capture six variants — two colour schemes (light/dark, via
 * `prefers-color-scheme` emulation) × three device viewports (phone/tablet/
 * desktop). A render-check runs alongside: if any story fails to render (a thrown
 * error, a console error, or Storybook's `#sb-errordisplay` overlay) the command
 * exits non-zero with a clear report and uploads nothing — so a broken story fails
 * the CI build.
 *
 * Playwright is required at runtime and resolved from the consumer's project
 * (`process.cwd()`), so the CLI stays dependency-light. The consumer must have
 * `playwright` installed with its browsers (`npx playwright install chromium`).
 *
 * Target: POST <host>/api/products/ui-review/builds
 * Fields: build (tarball), branch, commitSha, commitMessage, screenshots (JSON
 *         manifest), plus one PNG form field per screenshot (shot0, shot1, …).
 */
import http from "node:http";
import os from "node:os";
import {promises as fsp, readFileSync, existsSync} from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {createRequire} from "node:module";
import {boolOption, ParsedArgs, productOption, stringOption} from "../args";
import {AUTH_HEADER, buildUrl, DEFAULT_HOST, errorMessage, uploadMultipart, UploadFile} from "../http";
import {createTarGz, countFiles} from "../tar";
import {AssetHashes, cacheFile, carryGroups, compare, Group, matchingSnapshot, recordRequest, scopeFullRender, Snapshot, unchangedBuild, unseenInputs} from "../browserTrace";
import {metadataOnly} from "../npmMetadata";
import {readSourceGraph, traceAffectedStories} from "../turbosnap";

export const BUILDS_PATH = "/api/products/ui-review/builds";
export const BASELINE_PATH = "/api/products/ui-review/builds/baseline";

// The six-variant matrix — must match the server/product constants
// (src/shared/products/ui-review/constants.ts).
const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];
const DEVICE_VIEWPORTS: Record<string, {width: number; height: number}> = {
    phone: {width: 390, height: 844},
    tablet: {width: 820, height: 1180},
    desktop: {width: 1440, height: 900},
};
const DEVICES = Object.keys(DEVICE_VIEWPORTS);

const NAV_TIMEOUT_MS = 30_000;
// Freeze animations/transitions and hide carets so screenshots are deterministic.
const STABILIZE_CSS =
    "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}";

// A failed data fetch to /api/* (a static Storybook host has no backend) logs a
// console.error but the component still renders its empty/error state — that is
// NOT a render failure. Only thrown errors / the error overlay count.
const BENIGN_CONSOLE =
    /Failed to fetch|API error|WebSocket|initial fetch failed|net::ERR|Not Found|is not valid JSON|status of 404|Failed to load resource|favicon/i;

export const SCREENSHOT_HELP = `diffdeck screenshot-storybook — render + upload Storybook screenshots for visual review

Usage:
  diffdeck screenshot-storybook --dir <storybook-static> [options]

Options:
  --dir <path>          Directory of the built Storybook (e.g. storybook-static). Required.
  --branch <name>       Git branch name. Defaults to the repo's default branch server-side.
  --commit <sha>        Git commit SHA. Required.
  --message <text>      Git commit message (optional).
  --default-branch <b>  Repository default branch (from CI). Persisted server-side so
                        PR baselines resolve against it.
  --pr-number <n>       Pull request number (from CI). Persisted server-side so the
                        build deep-links straight to the exact PR.
  --product <key>       Monorepo product key (e.g. "web-app"). Splits one repo into
                        independently reviewed products — each has its own baselines,
                        build numbers and GitHub check. Defaults to $DIFFDECK_PRODUCT,
                        else the repo's default product.
  --concurrency <n>     Parallel render workers (default: ~3× CPU count, capped 4–16). Alias: --jobs/-j.
  --locale <tag>        Browser locale (default: en-US). Fixes Intl throwing in locale-less CI.
  --timezone <tz>       Browser timezone (default: UTC). Alias: --tz.
  --settle <ms>         Wait after render before screenshot (default: 500).
  --token <token>       Project token. Defaults to $DIFFDECK_TOKEN.
  --host <url>          DiffDeck host. Defaults to $DIFFDECK_HOST or ${DEFAULT_HOST}.
  --full                Force a full render (skip incremental/TurboSnap scoping).
  --stats <path>        Webpack stats for incremental scoping (default: <dir>/preview-stats.json).
  --trace-cache <dir>   Cache browser request traces by successful DiffDeck build ID.
                        Reuse this directory between builds for lockfile comparisons.
  --global <res>        Comma-separated regexes of extra paths that force a full render
                        (in addition to the built-in globals: lockfiles, .storybook/, …).
  --global-exclude <res> Comma-separated regexes of paths to EXEMPT from the global rule,
                        so they're scoped via the module graph instead. Use for story
                        fixtures/mocks under .storybook/ that only specific stories use
                        (e.g. '(^|/)\\.storybook/mocks/'). A file excused this way that
                        isn't found in the bundle graph still triggers a full render.
  --build-input <res>   Comma-separated regexes of build inputs the module graph can't
                        see (e.g. a config file baked into the bundle at build time).
                        A change compares every story's recorded browser inputs against
                        the baseline (needs --trace-cache), else renders everything.
  --help                Show this help.

Incremental rendering (TurboSnap):
  When the built Storybook includes preview-stats.json (build with
  \`storybook build --webpack-stats-json\`) and the repo has a baseline build,
  only stories affected by files changed since the baseline are rendered; the
  server carries the rest forward from the baseline. Falls back to a full render
  when there's no baseline, no stats, no git history, or a global file changed.
  Recommended: schedule a periodic --full run to bound any drift.

Requires Playwright (with browsers) installed in the current project:
  npm i -D playwright && npx playwright install chromium

Environment:
  DIFFDECK_TOKEN        Project token (X-UI-Review-Token).
  DIFFDECK_HOST         DiffDeck host URL.
  DIFFDECK_PRODUCT      Monorepo product key.`;

interface Story {
    id: string;
    title: string;
    name: string;
    /** Source module path from index.json (e.g. "./stories/Foo.stories.tsx"). Empty if unknown. */
    importPath: string;
}

interface Shot {
    story: Story;
    theme: Theme;
    device: string;
    width: number;
    height: number;
    png: Buffer;
}

interface RenderFailure {
    id: string;
    variant: string;
    errors: string[];
}

function readJsonSafe(file: string): any {
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    } catch {
        return null;
    }
}

function fromEntries(map: Record<string, any> | undefined): Story[] {
    if (!map) return [];
    return Object.values(map)
        .filter((e: any) => (e?.type ? e.type === "story" : true))
        .map((e: any) => ({
            id: String(e.id),
            title: String(e.title ?? e.kind ?? ""),
            name: String(e.name ?? e.story ?? ""),
            importPath: String(e.importPath ?? e.parameters?.fileName ?? ""),
        }))
        .filter((e) => e.id);
}

/** Storybook 7+ writes index.json ({entries}); Storybook 6 writes stories.json ({stories}). */
function enumerateStories(dir: string): Story[] {
    const index = readJsonSafe(path.join(dir, "index.json"));
    const fromIndex = fromEntries(index?.entries);
    if (fromIndex.length) return fromIndex;
    const legacy = readJsonSafe(path.join(dir, "stories.json"));
    return fromEntries(legacy?.stories);
}

const MIME: Record<string, string> = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".json": "application/json",
    ".css": "text/css",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".map": "application/json",
};

/** Minimal static file server rooted at `dir`, bound to a random loopback port. */
function serveDir(dir: string): Promise<{origin: string; close: () => Promise<void>}> {
    const root = path.resolve(dir);
    const server = http.createServer((req, res) => {
        const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
        const rel = urlPath === "/" ? "/index.html" : urlPath;
        const filePath = path.join(root, path.normalize(rel));
        if (!filePath.startsWith(root)) {
            res.writeHead(403).end();
            return;
        }
        fsp.readFile(filePath).then(
            (data) => {
                res.writeHead(200, {"content-type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream"});
                res.end(data);
            },
            () => res.writeHead(404).end("Not found"),
        );
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const {port} = server.address() as {port: number};
            resolve({
                origin: `http://127.0.0.1:${port}`,
                close: () => new Promise<void>((r) => server.close(() => r())),
            });
        });
    });
}

/** Resolve Playwright's chromium from the consumer's project (not the CLI's). */
function resolveChromium(): any | null {
    try {
        const req = createRequire(path.join(process.cwd(), "diffdeck-cli-resolver.js"));
        return req("playwright").chromium;
    } catch {
        return null;
    }
}

/**
 * Wait for Storybook's preview channel and install listeners that record the
 * outcome of the most recent render on `window.__dd`. Lets a worker switch
 * stories in-page (no bundle reload per story). Returns false if the channel
 * isn't available (SB version mismatch) so the caller can fall back to navigation.
 */
async function installStoryChannel(page: any): Promise<boolean> {
    try {
        await page.waitForFunction(
            () => {
                const g = globalThis as any;
                return !!((g.__STORYBOOK_PREVIEW__ && g.__STORYBOOK_PREVIEW__.channel) || g.__STORYBOOK_ADDONS_CHANNEL__);
            },
            undefined,
            {timeout: 10_000},
        );
    } catch {
        return false;
    }
    return await page.evaluate(() => {
        const g = globalThis as any;
        const channel = (g.__STORYBOOK_PREVIEW__ && g.__STORYBOOK_PREVIEW__.channel) || g.__STORYBOOK_ADDONS_CHANNEL__;
        if (!channel || typeof channel.emit !== "function" || typeof channel.on !== "function") return false;
        if (g.__dd && g.__dd.installed) return true;
        g.__dd = {channel, result: null, installed: true};
        const ok = (id: any) => {
            g.__dd.result = {status: "ok", id: typeof id === "string" ? id : (id && id.storyId) || null};
        };
        channel.on("storyRendered", ok);
        channel.on("docsRendered", ok);
        channel.on("storyMissing", () => (g.__dd.result = {status: "error", reason: "storyMissing"}));
        channel.on("storyThrewException", (e: any) => (g.__dd.result = {status: "error", reason: "threw: " + String((e && e.message) || e).slice(0, 200)}));
        channel.on("storyErrored", (e: any) => (g.__dd.result = {status: "error", reason: "errored: " + String((e && (e.description || e.message)) || e).slice(0, 200)}));
        channel.on("playFunctionThrewException", (e: any) => (g.__dd.result = {status: "error", reason: "play: " + String((e && e.message) || e).slice(0, 200)}));
        return true;
    });
}

/**
 * Switch the already-loaded preview to `storyId` in-page and wait for it to
 * render. Returns an error string on failure/timeout, else null.
 */
async function switchStory(page: any, storyId: string): Promise<string | null> {
    await page.evaluate((id: string) => {
        const g = globalThis as any;
        g.__dd.result = null;
        g.__dd.channel.emit("setCurrentStory", {storyId: id, viewMode: "story"});
    }, storyId);
    try {
        const handle = await page.waitForFunction(() => (globalThis as any).__dd.result, undefined, {timeout: NAV_TIMEOUT_MS});
        const r = await handle.jsonValue();
        return r && r.status === "error" ? r.reason || "story error" : null;
    } catch {
        return "render timeout";
    }
}

interface Baseline {
    buildId: string;
    number: number | null;
    commitSha: string;
    branch: string;
}

/**
 * Ask the server which build the new one would diff against (the resolved
 * baseline) so we can `git diff <baselineSha>..HEAD`. Returns null on any
 * failure — the caller then falls back to a full render.
 */
async function fetchBaseline(host: string, token: string, branch?: string, product?: string): Promise<Baseline | null> {
    try {
        const params = new URLSearchParams();
        if (branch) params.set("branch", branch);
        if (product) params.set("product", product);
        const qs = params.toString() ? `?${params.toString()}` : "";
        const res = await fetch(buildUrl(host, BASELINE_PATH) + qs, {headers: {[AUTH_HEADER]: token}});
        if (!res.ok) {
            console.error(`  (baseline lookup returned HTTP ${res.status}; rendering everything)`);
            return null;
        }
        const body: any = await res.json().catch(() => null);
        const b = body?.baseline;
        if (!b?.commitSha) return null;
        return {buildId: String(b.buildId), number: b.number ?? null, commitSha: String(b.commitSha), branch: String(b.branch ?? "")};
    } catch (e: any) {
        console.error(`  (baseline lookup failed: ${e?.message ?? e}; rendering everything)`);
        return null;
    }
}

/**
 * Files changed between the baseline commit and HEAD, as repo-relative POSIX
 * paths. Returns null if git can't answer (not a repo, unknown SHA, shallow
 * clone missing the baseline) so the caller full-renders.
 */
function gitChangedFiles(baselineSha: string): string[] | null {
    const run = (args: string[]): string | null => {
        try {
            return execFileSync("git", args, {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]});
        } catch {
            return null;
        }
    };
    const hasCommit = () => run(["cat-file", "-e", `${baselineSha}^{commit}`]) !== null;
    // Confirm the baseline commit is present (a shallow CI clone may not have it).
    // GitHub's actions/checkout defaults to fetch-depth: 1, so the baseline commit
    // is usually absent. Try to fetch just that commit before giving up — GitHub
    // allows fetching a specific SHA, and `git diff A..HEAD` only needs both
    // endpoint trees (not the connecting history), so a depth-1 fetch is enough.
    if (!hasCommit()) {
        run(["fetch", "--depth=1", "origin", baselineSha]);
        if (!hasCommit()) return null;
    }
    const out = run(["diff", "--no-renames", "--name-only", "-z", `${baselineSha}..HEAD`]);
    if (out === null) return null;
    return out
        .split("\0")
        .filter(Boolean);
}

export async function runScreenshotStorybook(parsed: ParsedArgs): Promise<number> {
    if (boolOption(parsed.options, ["help", "h"])) {
        console.log(SCREENSHOT_HELP);
        return 0;
    }

    const dir = stringOption(parsed.options, ["dir", "d"]);
    const token = stringOption(parsed.options, ["token", "t"], "DIFFDECK_TOKEN");
    const host = stringOption(parsed.options, ["host"], "DIFFDECK_HOST", DEFAULT_HOST)!;
    const branch = stringOption(parsed.options, ["branch", "b"]);
    const commitSha = stringOption(parsed.options, ["commit", "commit-sha", "commitSha", "c"]);
    const commitMessage = stringOption(parsed.options, ["message", "commit-message", "m"]);
    const defaultBranch = stringOption(parsed.options, ["default-branch", "defaultBranch"]);
    const prNumber = stringOption(parsed.options, ["pr-number", "prNumber"]);
    const product = productOption(parsed.options);
    // Rendering is largely idle-wait (navigation + settle), so we oversubscribe
    // cores: concurrent pages far exceed the core count profitably.
    const cpuCount = os.cpus()?.length || 4;
    const defaultConcurrency = Math.max(4, Math.min(cpuCount * 3, 16));
    const concurrencyRaw = Number(stringOption(parsed.options, ["concurrency", "jobs", "j"]));
    const concurrency = Number.isFinite(concurrencyRaw) && concurrencyRaw > 0 ? Math.floor(concurrencyRaw) : defaultConcurrency;
    // Headless Chromium in a CI sandbox with no system locale (LC_CTYPE=POSIX)
    // otherwise resolves Intl's default to the invalid tag "en-US@posix", making
    // every Intl/toLocale* call throw — a pageerror on every story. Pin both.
    const locale = stringOption(parsed.options, ["locale"]) || "en-US";
    const timezone = stringOption(parsed.options, ["timezone", "tz"]) || "UTC";
    const settleRaw = Number(stringOption(parsed.options, ["settle", "settle-ms"]));
    const settleMs = Number.isFinite(settleRaw) && settleRaw >= 0 ? Math.floor(settleRaw) : 500;
    const forceFull = boolOption(parsed.options, ["full", "no-incremental"]);
    const statsPathOpt = stringOption(parsed.options, ["stats", "stats-json"]);
    const baseShaOpt = stringOption(parsed.options, ["base-sha", "baseline-sha"]);
    // Configurable TurboSnap scoping. `--global` adds paths that force a full
    // render; `--global-exclude` excuses paths from the (built-in + extra) global
    // rules so they're traced through the module graph instead — e.g. story
    // fixtures under `.storybook/`. Both take a comma-separated list of JS regexes
    // (matched against repo-relative POSIX paths). An invalid regex is warned and
    // skipped rather than aborting the run.
    const parsePatterns = (raw: string | undefined, label: string): RegExp[] =>
        (raw ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => {
                try {
                    return new RegExp(s);
                } catch (e: any) {
                    console.error(`  (ignoring invalid ${label} pattern ${JSON.stringify(s)}: ${e?.message ?? e})`);
                    return null;
                }
            })
            .filter((re): re is RegExp => re !== null);
    const extraGlobalPatterns = parsePatterns(stringOption(parsed.options, ["global", "global-pattern"]), "--global");
    const globalExcludePatterns = parsePatterns(stringOption(parsed.options, ["global-exclude", "not-global"]), "--global-exclude");
    // `--build-input` names files the build reads but the module graph never
    // shows (e.g. a config baked into process.env). A change to one compares every
    // story's browser inputs instead of trusting the graph's "not in the bundle".
    const buildInputPatterns = parsePatterns(stringOption(parsed.options, ["build-input"]), "--build-input");

    if (!dir) {
        console.error("Error: --dir <storybook-static> is required.");
        return 2;
    }
    if (!token) {
        console.error("Error: a project token is required (--token or $DIFFDECK_TOKEN).");
        return 2;
    }
    if (!commitSha) {
        console.error("Error: --commit <sha> is required.");
        return 2;
    }
    if (product.error) {
        console.error(`Error: ${product.error}`);
        return 2;
    }

    const stories = enumerateStories(dir);
    console.error(`Found ${stories.length} story(ies) in ${dir}.`);

    const chromium = resolveChromium();
    if (!chromium) {
        console.error(
            "Error: Playwright is required for screenshot-storybook but could not be resolved from this project.\n" +
                "Install it in your project first:  npm i -D playwright && npx playwright install chromium",
        );
        return 2;
    }

    const cache = stringOption(parsed.options, ["trace-cache"]);
    const assets = new AssetHashes(dir);
    const groups: Group[] = [];
    let previous: Snapshot | undefined;
    const settings = cache ? JSON.stringify([locale, timezone, settleMs, DEVICE_VIEWPORTS, THEMES,
        process.platform, process.arch, chromium.executablePath(),
        createRequire(path.resolve("package.json"))("playwright/package.json").version, require("../../package.json").version]) : "";
    // Incremental (TurboSnap) scoping: figure out which stories to actually render.
    // Falls back to rendering everything whenever we can't safely scope.
    let renderStories = stories;
    let incremental = false;
    const statsPath = statsPathOpt || path.join(dir, "preview-stats.json");
    const graph = cache ? readSourceGraph(statsPath) : undefined;
    if (forceFull) {
        console.error("Full render: --full requested.");
    } else {
        if (!existsSync(statsPath)) {
            console.error(
                `Full render: no ${path.basename(statsPath)} ` +
                    "(build Storybook with --webpack-stats-json to enable incremental rendering).",
            );
        } else {
            let baseSha = baseShaOpt || "";
            let baseNum: number | null = null;
            let baselineId: string | undefined;
            if (!baseSha) {
                const baseline = await fetchBaseline(host, token!, branch, product.key);
                if (baseline?.commitSha) {
                    baseSha = baseline.commitSha;
                    baselineId = baseline.buildId;
                    baseNum = baseline.number ?? null;
                }
            }
            if (!baseSha) {
                console.error("Full render: no baseline build to diff against yet.");
            } else {
                const changed = gitChangedFiles(baseSha);
                if (!changed) {
                    console.error(
                        `Full render: couldn't git-diff from baseline ${baseSha.slice(0, 8)} ` +
                            "(commit not fetchable — check out with fetch-depth: 0 to enable incremental rendering).",
                    );
                } else {
                    const traceOptions = {
                        metadataPaths: cache ? metadataOnly(baseSha, changed) : undefined,
                        graph, statsPath,
                        changedFiles: changed,
                        stories: stories.map((s) => ({id: s.id, importPath: s.importPath})),
                        extraGlobalPatterns,
                        globalExcludePatterns,
                    };
                    let trace = traceAffectedStories(traceOptions);
                    // A bundle graph cannot see build-time transforms, removed modules or
                    // fetches of static assets. Compare the baseline browser inputs as well.
                    const lockPath = /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml)$/;
                    const removedSource = changed.filter(f => !existsSync(f) && /\.[cm]?[jt]sx?$/i.test(f));
                    const unseen = unseenInputs(changed, buildInputPatterns);
                    const unknownInput = unseen.length > 0;
                    const lockFallback = trace.full && changed.some(f =>
                        lockPath.test(f) && trace.reason === `global file changed: ${f}`);
                    // An explicit --global rule always forces a full render.
                    const explicitGlobal = changed.some(f => extraGlobalPatterns.some(re => re.test(f)));
                    const ids = stories.map(s => s.id);
                    if (cache && baselineId) {
                        try {
                            const data: Snapshot = JSON.parse(await fsp.readFile(cacheFile(cache, host, baselineId), "utf8"));
                            if (matchingSnapshot(data, settings)) previous = data;
                        } catch { /* New, evicted or legacy build. */ }
                    }
                    // Every file the baseline recorded is byte-identical and the story set
                    // is the same: whatever the source diff says, nothing can render
                    // differently, so carry everything forward. It hashes with its own
                    // budget so a large build cannot starve the comparisons below; a
                    // changed build usually stops at its first differing file.
                    let buildUnchanged = false;
                    if (previous && !explicitGlobal) {
                        try {
                            buildUnchanged = await unchangedBuild(previous, settings, ids, new AssetHashes(dir));
                        } catch { /* Over budget or unreadable: decide below. */ }
                    }
                    let browserScoped = false;
                    if (cache && !previous) {
                        trace = {full: true, affectedStoryIds: [], reason: "no matching baseline browser trace"};
                    } else if (buildUnchanged) {
                        trace = {full: false, affectedStoryIds: [], reason: "build unchanged since baseline"};
                    } else if (previous && (lockFallback || unknownInput || (removedSource.length > 0 && !previous.source)) && !explicitGlobal) {
                        const start = Date.now();
                        try {
                            if (lockFallback) {
                                trace = traceAffectedStories({...traceOptions, metadataPaths: new Set(changed.filter(f => lockPath.test(f)))});
                            }
                            const affected = await compare(previous, settings, ids, assets);
                            if (!trace.full) {
                                const selected = new Set([...affected, ...trace.affectedStoryIds]);
                                trace = {full: false, affectedStoryIds: [...selected], reason: "browser resource trace"};
                            }
                            console.error(`Browser trace: ${affected.length}/${ids.length} stories with changed or unknown inputs (${Date.now() - start}ms).`);
                        } catch (e: any) {
                            trace = {full: true, affectedStoryIds: [], reason: `browser trace: ${e.code || e.message}`};
                        }
                    }
                    // Without a baseline browser trace nothing can scope a --build-input
                    // change: the graph would carry every story forward unseen.
                    const buildInputHit = changed.find(f => buildInputPatterns.some(re => re.test(f)));
                    if (buildInputHit && !previous && !trace.full) {
                        trace = {full: true, affectedStoryIds: [], reason: `build input changed without a baseline browser trace: ${buildInputHit}`};
                    }
                    const baselineSource = previous?.source;
                    if (!trace.full && !buildUnchanged && baselineSource) {
                        const oldTrace = traceAffectedStories({...traceOptions, graph: baselineSource.graph,
                            stories: baselineSource.stories,
                            // Lockfile/config decisions already ran against the current build. Trace
                            // actual code paths on both sides, including deleted and renamed inputs.
                            changedFiles: changed.filter(f => /\.[cm]?[jt]sx?$/i.test(f) || Object.hasOwn(baselineSource.graph.importers, f)),
                        });
                        if (oldTrace.full) trace = oldTrace;
                        else trace.affectedStoryIds.push(...oldTrace.affectedStoryIds);
                    }
                    // The source graph gave up on scoping (shared preview import, most
                    // stories reached, untrusted graph): compare every story's observed
                    // browser inputs instead. Global file rules stay full.
                    if (previous && trace.full && trace.fromGraph && !explicitGlobal) {
                        const start = Date.now();
                        trace = await scopeFullRender(trace, previous, settings, ids, assets);
                        browserScoped = !trace.full;
                        if (browserScoped) console.error(`${trace.reason} (${Date.now() - start}ms).`);
                    }
                    // A production build may erase an edit (types, comments, unused
                    // code). Check only the candidate stories, and keep them all if
                    // their baseline inputs cannot be compared within budget.
                    if (previous && !trace.full && !buildUnchanged && !browserScoped && !lockFallback && !unknownInput && trace.affectedStoryIds.length) {
                        const candidates = [...new Set(trace.affectedStoryIds)];
                        try {
                            trace.affectedStoryIds = await compare(previous, settings, candidates, assets);
                            console.error(`Source trace: ${candidates.length} candidate stories, ${trace.affectedStoryIds.length} with changed or unknown browser inputs.`);
                        } catch (e: any) {
                            console.error(`Keeping source trace candidates: ${e.message}.`);
                        }
                    }
                    if (trace.full) {
                        console.error(`Full render: ${trace.reason}.`);
                    } else if (buildUnchanged) {
                        renderStories = [];
                        incremental = true;
                        const at = baseNum != null ? ` #${baseNum}` : "";
                        console.error(
                            `Incremental: build unchanged since baseline${at} — rendering 0/${stories.length}, ` +
                                `carrying ${stories.length} forward.`,
                        );
                    } else {
                        const affected = new Set(trace.affectedStoryIds);
                        // Stories with no importPath can't be traced — render them to be safe.
                        const observed = previous && new Set(previous.groups.flatMap(g => g.ids));
                        renderStories = stories.filter(s => affected.has(s.id) || !s.importPath || (observed && !observed.has(s.id)));
                        incremental = true;
                        const at = baseNum != null ? ` baseline #${baseNum},` : "";
                        console.error(
                            `Incremental:${at} ${changed.length} file(s) changed → ` +
                                `rendering ${renderStories.length}/${stories.length} story(ies), ` +
                                `carrying ${stories.length - renderStories.length} forward.`,
                        );
                    }
                }
            }
        }
    }

    const shots: Shot[] = [];
    const failures: RenderFailure[] = [];

    // Persistent workers with in-page story switching. A worker is pinned to one
    // (theme, device) lane, so it loads Storybook ONCE and then switches stories
    // via the preview channel — no per-story bundle reload, which is the dominant
    // cost. Each lane is split into chunks so ~`concurrency` pages run at once;
    // total Storybook boots ≈ number of chunks, not number of variants.
    const lanes: {theme: Theme; device: string}[] = [];
    for (const theme of THEMES) for (const device of DEVICES) lanes.push({theme, device});
    const chunksPerLane = Math.max(1, Math.round(concurrency / lanes.length));
    const chunkSize = Math.max(1, Math.ceil(renderStories.length / chunksPerLane));
    const chunks: {theme: Theme; device: string; stories: Story[]}[] = [];
    for (const lane of lanes)
        for (let i = 0; i < renderStories.length; i += chunkSize)
            chunks.push({theme: lane.theme, device: lane.device, stories: renderStories.slice(i, i + chunkSize)});

    const total = renderStories.length * lanes.length;
    const t0 = Date.now();
    const workerCount = Math.min(concurrency, chunks.length);
    console.error(
        `Rendering ${total} variant(s) — ${renderStories.length} story(ies) × ${THEMES.length} theme(s) × ${DEVICES.length} device(s) — ` +
            `with ${workerCount} parallel worker(s), in-page switching...`,
    );

    let done = 0;
    let lastBeat = Date.now();
    const logProgress = (ok: boolean, theme: string, device: string, id: string) => {
        done++;
        const elapsed = (Date.now() - t0) / 1000;
        const rate = done / Math.max(elapsed, 0.001);
        const eta = rate > 0 ? (total - done) / rate : 0;
        const beat = done === total || Date.now() - lastBeat > 2000;
        console.error(
            `  [${String(done).padStart(String(total).length)}/${total}] ${ok ? "✓" : "✗"} ${theme}/${device} ${id}` +
                (beat ? `  (${elapsed.toFixed(0)}s, ~${eta.toFixed(0)}s left)` : ""),
        );
        if (beat) lastBeat = Date.now();
    };

    // Only a VISIBLE #sb-errordisplay counts — Storybook keeps a hidden copy in the DOM.
    const readOverlay = (page: any): Promise<string | null> =>
        page.evaluate(() => {
            const g = globalThis as any;
            const d = g.document;
            const el = d.querySelector("#sb-errordisplay, .sb-errordisplay");
            if (!el) return null;
            const visible = el.offsetParent !== null || g.getComputedStyle(el).display !== "none";
            if (!visible) return null;
            const m = d.querySelector("#error-message, .sb-errordisplay_emphasize");
            return String(m?.textContent || el.textContent || "story error").trim().slice(0, 300);
        });

    const site = await serveDir(dir);
    let browser: any;
    try {
        if (chunks.length) browser = await chromium.launch({headless: true});
        let nextChunk = 0;
        const worker = async (): Promise<void> => {
            for (;;) {
                const ci = nextChunk++;
                if (ci >= chunks.length) break;
                const chunk = chunks[ci];
                const viewport = DEVICE_VIEWPORTS[chunk.device];
                // Lane-fixed colour scheme (via context) + viewport, set once.
                const context = await browser.newContext({
                    deviceScaleFactor: 1,
                    locale,
                    timezoneId: timezone,
                    colorScheme: chunk.theme,
                });
                let currentErrors: string[] = [];
                const resources = new Set<string>();
                let external = false;
                if (cache) context.on("request", (req: any) => {
                    if (!recordRequest(req.url(), site.origin, resources)) external = true;
                });
                const page = await context.newPage();
                page.on("pageerror", (e: any) => currentErrors.push("pageerror: " + String(e?.message || e).split("\n")[0]));
                page.on("console", (m: any) => {
                    if (m.type() === "error") {
                        const t = m.text();
                        if (!BENIGN_CONSOLE.test(t)) currentErrors.push("console.error: " + t.split("\n")[0].slice(0, 300));
                    }
                });
                let channelReady = false;
                try {
                    await page.setViewportSize(viewport);
                    for (let idx = 0; idx < chunk.stories.length; idx++) {
                        const story = chunk.stories[idx];
                        currentErrors = [];
                        let chanErr: string | null = null;
                        try {
                            if (idx === 0) {
                                // First story: full navigation (loads the bundle once).
                                const url = `${site.origin}/iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story`;
                                await page.goto(url, {waitUntil: "load", timeout: NAV_TIMEOUT_MS});
                                await page.waitForSelector("#storybook-root, #root", {timeout: NAV_TIMEOUT_MS}).catch(() => {});
                                await page.addStyleTag({content: STABILIZE_CSS}).catch(() => {});
                                channelReady = await installStoryChannel(page);
                            } else if (channelReady) {
                                // Subsequent stories: switch in-page via the channel.
                                chanErr = await switchStory(page, story.id);
                            } else {
                                // Fallback (no channel): navigate per story, reusing the page.
                                const url = `${site.origin}/iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story`;
                                await page.goto(url, {waitUntil: "load", timeout: NAV_TIMEOUT_MS});
                                await page.waitForSelector("#storybook-root, #root", {timeout: NAV_TIMEOUT_MS}).catch(() => {});
                            }
                            await page.waitForTimeout(settleMs);
                            const overlay = await readOverlay(page);
                            const errs = [...currentErrors];
                            if (chanErr) errs.push(chanErr);
                            if (overlay) errs.push("sb-errordisplay: " + overlay);
                            if (errs.length === 0) {
                                const png = (await page.screenshot({type: "png", fullPage: false})) as Buffer;
                                shots.push({story, theme: chunk.theme, device: chunk.device, width: viewport.width, height: viewport.height, png});
                                logProgress(true, chunk.theme, chunk.device, story.id);
                            } else {
                                failures.push({id: story.id, variant: `${chunk.theme}/${chunk.device}`, errors: [...new Set(errs)]});
                                logProgress(false, chunk.theme, chunk.device, story.id);
                            }
                        } catch (err: any) {
                            failures.push({
                                id: story.id,
                                variant: `${chunk.theme}/${chunk.device}`,
                                errors: ["render: " + String(err?.message || err).split("\n")[0]],
                            });
                            logProgress(false, chunk.theme, chunk.device, story.id);
                        }
                    }
                } finally {
                    await context.close().catch(() => {});
                    if (cache) groups.push({ids: chunk.stories.map(s => s.id), paths: [...resources], external});
                }
            }
        };
        await Promise.all(Array.from({length: workerCount}, () => worker()));
    } finally {
        if (browser) await browser.close().catch(() => {});
        await site.close();
    }

    // Render-check: any story that failed to render completely fails the build.
    if (failures.length) {
        console.error(`\n✗ ${failures.length} story variant(s) failed to render — not uploading:\n`);
        for (const f of failures) {
            console.error(`  ✗ ${f.id} [${f.variant}]`);
            for (const e of f.errors) console.error(`      ${e}`);
        }
        console.error("\nFix the failing stories above, then re-run.");
        return 1;
    }

    console.error(
        `Rendered ${shots.length} screenshot(s) across ${renderStories.length} story(ies) in ${((Date.now() - t0) / 1000).toFixed(1)}s.`,
    );

    // Pack the build (for hosted browsing) + attach one PNG per screenshot.
    let tarball: Buffer;
    try {
        const fileCount = await countFiles(dir);
        console.error(`Packing ${fileCount} file(s) from ${dir} ...`);
        tarball = await createTarGz(dir);
    } catch (e: any) {
        console.error(`Error: failed to pack ${dir}: ${e?.message ?? e}`);
        return 1;
    }

    const files: UploadFile[] = [
        {field: "build", data: tarball, filename: "storybook-build.tar.gz", contentType: "application/gzip"},
    ];
    const manifest = shots.map((s, i) => {
        const field = `shot${i}`;
        files.push({field, data: s.png, filename: `${field}.png`, contentType: "image/png"});
        return {
            field,
            storyId: s.story.id,
            storyTitle: s.story.title,
            storyName: s.story.name,
            theme: s.theme,
            device: s.device,
            width: s.width,
            height: s.height,
        };
    });

    const totalMb = files.reduce((n, f) => n + f.data.length, 0) / 1024 / 1024;
    console.error(`Uploading build + ${shots.length} screenshot(s) (${totalMb.toFixed(2)} MB) to ${host} ...`);

    const result = await uploadMultipart({
        host,
        pathname: BUILDS_PATH,
        token,
        fields: {
            branch,
            commitSha,
            commitMessage,
            defaultBranch,
            prNumber,
            product: product.key,
            screenshots: JSON.stringify(manifest),
            // Incremental: tell the server the full story set so it can carry the
            // unrendered ones forward from the baseline by reference.
            ...(incremental ? {incremental: "true", allStoryIds: JSON.stringify(stories.map((s) => s.id))} : {}),
        },
        files,
    });

    if (!result.ok) {
        console.error(`Error: build upload failed (HTTP ${result.status}): ${errorMessage(result)}`);
        return 1;
    }

    const {buildId, number, url} = result.json ?? {};
    console.log(`Build uploaded${number != null ? ` (#${number})` : ""}.`);
    if (buildId) console.log(`  buildId: ${buildId}`);
    if (url) console.log(`  view:    ${url}`);
    if (cache && buildId) {
        try {
            for (const group of groups) for (const resource of group.paths) await assets.get(resource);
            if (previous && incremental) {
                const skipped = new Set(stories.map(s => s.id));
                for (const s of renderStories) skipped.delete(s.id);
                groups.push(...carryGroups(previous, skipped, assets.values));
            }
            const source = graph && !("full" in graph) ? {graph, stories: stories.map(({id, importPath}) => ({id, importPath}))} : undefined;
            const snapshot: Snapshot = {version: 1, source, settings, groups, hashes: assets.values};
            await fsp.mkdir(cache, {recursive: true});
            const file = cacheFile(cache, host, String(buildId));
            const temp = file + "." + process.pid;
            await fsp.writeFile(temp, JSON.stringify(snapshot));
            await fsp.rename(temp, file);
        } catch (e: any) {
            console.error(`Browser trace cache write skipped: ${e.message}`);
        }
    }
    return 0;
}
