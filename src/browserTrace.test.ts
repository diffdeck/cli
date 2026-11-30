import {strict as assert} from "node:assert";
import {test} from "node:test";
import {mkdtemp, writeFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {recordRequest, AssetHashes, compare, scopeFullRender, Snapshot, unchangedBuild, unseenInputs} from "./browserTrace";

test("baseline browser assets scope generated output, missing assets and new stories", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "dd-assets"));
    t.after(() => rm(dir, {recursive: true, force: true}));
    await writeFile(path.join(dir, "iframe.html"), "base");
    const assets = new AssetHashes(dir);
    await assets.get("iframe.html");
    await assets.get("photo.png");
    const snapshot: Snapshot = {version: 1, settings: "chromium", hashes: assets.values, groups: [
        {ids: ["photo"], paths: ["iframe.html", "photo.png"], external: false},
        {ids: ["button"], paths: ["iframe.html"], external: false},
    ]};
    const ids = ["photo", "button", "new"];
    assert.deepEqual(await compare(snapshot, "chromium", ids, new AssetHashes(dir)), ["new"]);
    await writeFile(path.join(dir, "photo.png"), "now present");
    assert.deepEqual(await compare(snapshot, "chromium", ids, new AssetHashes(dir)), ["photo", "new"]);
    await writeFile(path.join(dir, "iframe.html"), "new preview");
    assert.deepEqual(await compare(snapshot, "chromium", ids, new AssetHashes(dir)), ids);
    await assert.rejects(compare(snapshot, "other", ids, assets), /settings changed/);
    // Comparing everything is cheap: no coverage threshold, just the affected list.
    const many = Array.from({length: 100}, (_, i) => String(i));
    assert.deepEqual(await compare({...snapshot, groups: [{ids: many, paths: [], external: true}]}, "chromium", many, assets), many);
});

async function baselineBuild(t: any) {
    const dir = await mkdtemp(path.join(tmpdir(), "dd-build"));
    t.after(() => rm(dir, {recursive: true, force: true}));
    await writeFile(path.join(dir, "iframe.html"), "<script src=main.1.js>");
    await writeFile(path.join(dir, "main.1.js"), "preview");
    await writeFile(path.join(dir, "a.1.js"), "a");
    await writeFile(path.join(dir, "b.1.js"), "b");
    const assets = new AssetHashes(dir);
    for (const p of ["iframe.html", "main.1.js", "a.1.js", "b.1.js"]) await assets.get(p);
    const ids = Array.from({length: 40}, (_, i) => (i < 20 ? "a" : "b") + i);
    const snapshot: Snapshot = {version: 1, settings: "chromium", hashes: {...assets.values}, groups: [
        {ids: ids.slice(0, 20), paths: ["iframe.html", "main.1.js", "a.1.js"], external: false},
        {ids: ids.slice(20), paths: ["iframe.html", "main.1.js", "b.1.js"], external: false},
    ]};
    return {dir, ids, snapshot};
}

test("a graph-only full render is scoped by the browser trace; global rules and failures stay full", async t => {
    const {dir, ids, snapshot} = await baselineBuild(t);
    await writeFile(path.join(dir, "b.1.js"), "b changed");
    const preview = {full: true, affectedStoryIds: [], reason: "shared preview dependency changed", fromGraph: true};
    const scoped = await scopeFullRender(preview, snapshot, "chromium", ids, new AssetHashes(dir));
    assert.equal(scoped.full, false);
    assert.deepEqual(scoped.affectedStoryIds, ids.slice(20));
    assert.match(scoped.reason, /^Source trace: full \(shared preview dependency changed\); browser trace: 20\/40 stories/);
    // New stories have no baseline observation, so they are always affected.
    assert.deepEqual((await scopeFullRender(preview, snapshot, "chromium", [...ids, "new"], new AssetHashes(dir))).affectedStoryIds,
        [...ids.slice(20), "new"]);
    const global = {full: true, affectedStoryIds: [], reason: "global file changed: package-lock.json"};
    assert.equal(await scopeFullRender(global, snapshot, "chromium", ids, new AssetHashes(dir)), global);
    const failed = await scopeFullRender(preview, snapshot, "other settings", ids, new AssetHashes(dir));
    assert.ok(failed.full);
    assert.match(failed.reason, /settings changed/);
});

test("a byte-identical build with the same stories renders nothing", async t => {
    const {dir, ids, snapshot} = await baselineBuild(t);
    assert.ok(await unchangedBuild(snapshot, "chromium", ids, new AssetHashes(dir)));
    assert.deepEqual(await compare(snapshot, "chromium", ids, new AssetHashes(dir)), []);
    assert.ok(!await unchangedBuild(snapshot, "other", ids, new AssetHashes(dir)));
    assert.ok(!await unchangedBuild(snapshot, "chromium", ids.slice(1), new AssetHashes(dir)));
    assert.ok(!await unchangedBuild(snapshot, "chromium", [...ids, "new"], new AssetHashes(dir)));
    const external = {...snapshot, groups: snapshot.groups.map((g, i) => ({...g, external: i === 0}))};
    assert.ok(!await unchangedBuild(external, "chromium", ids, new AssetHashes(dir)));
    // A recorded file outside every group still has to match.
    assert.ok(!await unchangedBuild({...snapshot, hashes: {...snapshot.hashes, "font.woff2": "old"}}, "chromium", ids, new AssetHashes(dir)));
    await writeFile(path.join(dir, "a.1.js"), "a changed");
    assert.ok(!await unchangedBuild(snapshot, "chromium", ids, new AssetHashes(dir)));
});

test("record only local request paths and mark external or untraceable input", () => {
    const paths = new Set<string>();
    assert.ok(recordRequest("http://localhost:345/a%20b.svg?v=1", "http://localhost:345", paths));
    assert.ok(!recordRequest("https://fonts.example/x", "http://localhost:345", paths));
    // Build metadata (project.json carries a build timestamp) is not a story input.
    assert.ok(recordRequest("http://localhost:345/project.json", "http://localhost:345", paths));
    assert.deepEqual([...paths], ["a b.svg"]);
});

test("a conflict in one capture lane invalidates all inherited lanes for that story", async () => {
    const {carryGroups, matchingSnapshot} = await import("./browserTrace");
    const prior: Snapshot = {version: 1, settings: "same", hashes: {font: "a", css: "b"}, groups: [
        {ids: ["a", "b"], paths: ["css"], external: false},
        {ids: ["a"], paths: ["font"], external: false},
    ]};
    assert.ok(matchingSnapshot(prior, "same"));
    assert.ok(!matchingSnapshot({...prior, hashes: {}}, "same"));
    const hashes = {font: "c"};
    assert.deepEqual(carryGroups(prior, new Set(["a", "b"]), hashes), [{ids: ["b"], paths: ["css"], external: false}]);
    assert.deepEqual(hashes, {font: "c", css: "b"});
});

test("--build-input marks graph-invisible build inputs for a browser comparison", () => {
    const exists = () => true;
    const changed = ["config/config.production.yaml", "src/Button.tsx", "docs/notes.md"];
    assert.deepEqual(unseenInputs(changed, [], exists), []);
    assert.deepEqual(unseenInputs(changed, [/^config\/.*\.ya?ml$/], exists), ["config/config.production.yaml"]);
    // Existing rules still apply: assets and removed non-source files.
    assert.deepEqual(unseenInputs(["public/logo.svg", "gone.json", "gone.ts"], [], f => !f.startsWith("gone")), ["public/logo.svg", "gone.json"]);
});
