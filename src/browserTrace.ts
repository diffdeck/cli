import type {SourceGraph, TraceResult} from "./turbosnap";
// Each worker reuses a page. Associate every resource requested in a chunk with
// every story in that chunk: modules and fonts can stay in memory across switches.
import {createHash} from "node:crypto";
import {createReadStream, existsSync, promises as fs} from "node:fs";
import path from "node:path";

export interface Group { ids: string[]; paths: string[]; external: boolean }
export interface SourceSnapshot { graph: SourceGraph; stories: {id: string; importPath: string}[] }
export interface Snapshot { source?: SourceSnapshot; version: 1; settings: string; groups: Group[]; hashes: Record<string, string> }
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export function matchingSnapshot(value: any, settings: string): value is Snapshot {
    const strings = (items: unknown) => Array.isArray(items) && items.every(item => typeof item === "string");
    const source = value?.source;
    if (source !== undefined && (!source?.graph?.importers || typeof source.graph.importers !== "object" ||
        !Object.values(source.graph.importers).every(strings) || !Array.isArray(source.stories) ||
        !source.stories.every((s: any) => s && typeof s.id === "string" && typeof s.importPath === "string"))) return false;
    return value?.version === 1 && value.settings === settings && value.hashes && typeof value.hashes === "object" &&
        Array.isArray(value.groups) && value.groups.every((g: Group) => g && strings(g.ids) && strings(g.paths) &&
            typeof g.external === "boolean" && g.paths.every(p => Object.hasOwn(value.hashes, p) && typeof value.hashes[p] === "string"));
}

// Changed files a bundle graph cannot see: removed non-source files, public or
// static assets, stylesheets and fonts, and anything matching --build-input (a
// config the build bakes into the bundle, for example). Only a comparison of the
// files each story requested can scope them.
export function unseenInputs(changed: string[], buildInputs: RegExp[] = [], exists: (f: string) => boolean = existsSync): string[] {
    return changed.filter(f => buildInputs.some(re => re.test(f)) ||
        (!exists(f) && !/\.[cm]?[jt]sx?$/i.test(f)) || /(^|\/)(public|static)\//.test(f) ||
        /\.(png|jpe?g|webp|avif|svg|gif|ico|woff2?|ttf|otf|css)$/i.test(f));
}

export const cacheFile = (dir: string, host: string, id: string) => path.join(dir, digest(host + "\n" + id) + ".json");

// Build metadata that never feeds a rendered story. Storybook stamps project.json
// with a build time (generatedAt), and preview-stats.json is the Webpack graph.
const NOT_INPUTS = new Set(["project.json", "preview-stats.json"]);

export function recordRequest(url: string, origin: string, paths: Set<string>): boolean {
    try {
        const u = new URL(url);
        if (u.protocol === "data:" || u.protocol === "blob:") return true;
        if (u.origin !== origin) return false;
        const resource = decodeURIComponent(u.pathname).replace(/^\/+/, "") || "index.html";
        if (resource.split(/[\\/]/).includes("..") || resource.includes("\\")) return false;
        if (!NOT_INPUTS.has(resource)) paths.add(resource);
        return true;
    } catch { return false; }
}

export class AssetHashes {
    readonly values: Record<string, string> = Object.create(null);
    private bytes = 0;
    constructor(private root: string) {}
    async get(name: string): Promise<string> {
        if (Object.hasOwn(this.values, name)) return this.values[name];
        if (path.isAbsolute(name) || name.includes("\\") || name.split("/").includes("..")) throw Error("invalid asset path");
        const file = path.join(this.root, name);
        try {
            const stat = await fs.stat(file);
            this.bytes += stat.size;
            if (this.bytes > 512 * 1024 * 1024) throw Error("asset comparison exceeded 512 MiB");
            const hash = createHash("sha256");
            for await (const bytes of createReadStream(file)) hash.update(bytes);
            this.values[name] = hash.digest("hex");
        } catch (e: any) {
            if (!["ENOENT", "ENOTDIR", "EISDIR"].includes(e.code)) throw e;
            this.values[name] = "missing";
        }
        return this.values[name];
    }
}

// A story must have complete observations for all capture lanes. Writers only
// save snapshots after the whole render and upload succeeded. Hashing every
// observed file is cheap next to rendering, so this always returns the full list
// of affected stories; only the 512 MiB hashing budget makes it throw.
export async function compare(snapshot: Snapshot, settings: string, ids: string[], assets: AssetHashes) {
    if (snapshot.version !== 1 || snapshot.settings !== settings) throw Error("capture settings changed");
    const covered = new Set<string>();
    const affected = new Set<string>();
    const wanted = new Set(ids);
    for (const group of snapshot.groups) {
        const present = group.ids.filter(id => wanted.has(id));
        if (!present.length) continue;
        let changed = group.external || !group.paths.includes("iframe.html");
        for (const p of group.paths) {
            if (changed) break;
            changed = snapshot.hashes[p] !== await assets.get(p);
        }
        for (const id of present) {
            covered.add(id);
            if (changed) affected.add(id);
        }
    }
    return ids.filter(id => !covered.has(id) || affected.has(id));
}

// True when the baseline observed exactly these stories and every file it recorded
// is byte-identical now: the build would render the same pixels, so nothing needs
// a capture. External or incomplete observations never count as unchanged.
export async function unchangedBuild(snapshot: Snapshot, settings: string, ids: string[], assets: AssetHashes) {
    if (snapshot.version !== 1 || snapshot.settings !== settings) return false;
    const observed = new Set(snapshot.groups.flatMap(g => g.ids));
    const wanted = new Set(ids);
    if (observed.size !== wanted.size || [...wanted].some(id => !observed.has(id))) return false;
    if (snapshot.groups.some(g => g.external || !g.paths.includes("iframe.html"))) return false;
    // Group paths are a subset of the recorded hashes. Check the shared entry
    // page first: any changed chunk renames a script it loads.
    const paths = Object.keys(snapshot.hashes).sort((a, b) => Number(b === "iframe.html") - Number(a === "iframe.html"));
    for (const p of paths) {
        if (await assets.get(p) !== snapshot.hashes[p]) return false;
    }
    return true;
}

// The source graph cannot tell a visual edit from one the build erases, so a
// graph-only full render (shared preview import, most stories reached, untrusted
// graph) still asks the baseline browser trace which stories saw different files.
// A global file rule is never relaxed here, and any comparison failure keeps the
// full render.
export async function scopeFullRender(trace: TraceResult, previous: Snapshot, settings: string, ids: string[], assets: AssetHashes): Promise<TraceResult> {
    if (!trace.full || !trace.fromGraph) return trace;
    try {
        const affected = await compare(previous, settings, ids, assets);
        return {full: false, affectedStoryIds: affected,
            reason: `Source trace: full (${trace.reason}); browser trace: ${affected.length}/${ids.length} stories with changed or unknown inputs`};
    } catch (e: any) {
        return {...trace, reason: `${trace.reason}; browser trace: ${e.code || e.message}`};
    }
}

// Retain observations for stories that the source graph carried forward. If a
// freshly observed file conflicts with an old observation, discard every lane
// for that story so a later browser comparison must recapture it.
export function carryGroups(previous: Snapshot, skipped: Set<string>, hashes: Record<string, string>): Group[] {
    for (const group of previous.groups) {
        if (group.paths.some(p => Object.hasOwn(hashes, p) && hashes[p] !== previous.hashes[p])) {
            for (const id of group.ids) skipped.delete(id);
        }
    }
    const kept: Group[] = [];
    for (const group of previous.groups) {
        const ids = group.ids.filter(id => skipped.has(id));
        if (!ids.length) continue;
        for (const p of group.paths) hashes[p] = previous.hashes[p];
        kept.push({...group, ids});
    }
    return kept;
}
