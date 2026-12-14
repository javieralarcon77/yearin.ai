import { Worker } from "node:worker_threads";
import { availableParallelism, cpus } from "node:os";
import { Collector, merge, emptyData, type Data } from "./collector.ts";
import { NOTES, type FileTask } from "./fsutil.ts";
import type { FileCache } from "./cache.ts";
import type { Provider } from "./providers/types.ts";
import { claude } from "./providers/claude.ts";
import { codex } from "./providers/codex.ts";
import { opencode, kilo } from "./providers/opencode.ts";
import { amp, antigravity, cline, copilot, cursor, droid, gemini, goose, grok, junie, kiloExt, kimi, kiro, openclaw, pi, qwen, roo } from "./providers/more.ts";

export const PROVIDERS: Provider[] = [claude, codex, antigravity, gemini, opencode, copilot, cursor, junie, grok, amp, droid, qwen, kimi, pi, goose, cline, roo, kilo, kiloExt, openclaw, kiro];
export const AGENT_NAMES: Record<string, string> = Object.fromEntries(PROVIDERS.map((p) => [p.id, p.name]));
const byId = new Map(PROVIDERS.map((p) => [p.id, p]));

/** Parses files one by one (inside a worker or inline): one result per file, so each can be cached. */
export function parseFiles(tasks: { provider: string; path: string; size?: number }[], from: number, to: number, onBytes?: (n: number) => void): [string, Data][] {
  const out: [string, Data][] = [];
  const states = new Map<string, any>();
  let pending = 0;
  for (const t of tasks) {
    const p = byId.get(t.provider);
    if (!p?.parse) continue;
    let st = states.get(p.id);
    if (st === undefined) states.set(p.id, (st = p.state?.() ?? null));
    const c = new Collector(from, to);
    try {
      p.parse(t.path, c, st);
    } catch {}
    out.push([t.path, c.finish()]);
    pending += t.size || 0;
    if (onBytes && pending > 24e6) {
      onBytes(pending);
      pending = 0;
    }
  }
  if (onBytes && pending) onBytes(pending);
  return out;
}

export interface Detected {
  id: string;
  name: string;
  files: number;
  bytes: number;
}

/** Which agents have history on this machine (log files found, or their database exists). */
export function discover(from: number): { tasks: FileTask[]; agents: Detected[] } {
  const tasks: FileTask[] = [];
  const agents: Detected[] = [];
  for (const p of PROVIDERS) {
    let files = 0, bytes = 0;
    if (p.discover) {
      try {
        const found = p.discover(from);
        tasks.push(...found);
        files = found.length;
        bytes = found.reduce((a, t) => a + t.size, 0);
      } catch {}
    }
    let has = files > 0;
    if (!has && p.detect) {
      try {
        has = p.detect();
      } catch {}
    }
    if (has) agents.push({ id: p.id, name: p.name, files, bytes });
  }
  return { tasks, agents };
}

export interface CollectOptions {
  /** reuse the result of discover() */
  tasks?: FileTask[];
  /** only these agents */
  only?: Set<string>;
  /** bytes read so far, out of the total */
  onProgress?: (done: number, total: number) => void;
}

export interface CollectInfo {
  files: number;
  bytes: number;
  workers: number;
  ms: number;
  cached: number;
}

const DEBUG = !!process.env.YEARIN_AI_DEBUG;
const mark = (label: string, t0: number) => DEBUG && console.error(`  ${label.padEnd(22)} ${(performance.now() - t0).toFixed(0)}ms`);

export async function collect(from: number, to: number, workerURL: URL | null, cache: FileCache | null = null, opts: CollectOptions = {}): Promise<{ data: Data; info: CollectInfo }> {
  const start = performance.now();
  const keep = (id: string) => !opts.only || opts.only.has(id);
  const all: FileTask[] = (opts.tasks ?? discover(from).tasks).filter((t) => keep(t.provider));
  mark("discover", start);
  // unchanged files come from the cache; only new or grown logs are read
  const data = emptyData();
  const tasks: FileTask[] = [];
  for (const t of all) {
    const hit = cache?.get(t.path, t.size, t.mtime);
    if (hit) merge(data, hit);
    else tasks.push(t);
  }
  const meta = cache && new Map(tasks.map((t) => [t.path, t]));
  const take = (results: [string, Data][]) => {
    for (const [path, d] of results) {
      merge(data, d);
      const t = meta?.get(path);
      if (t && cache) cache.set(path, t.size, t.mtime, d);
    }
  };
  mark(`cache (${all.length - tasks.length} hits)`, start);
  const groups = new Map<string, { tasks: FileTask[]; size: number }>();
  for (const t of tasks) {
    let g = groups.get(t.group);
    if (!g) groups.set(t.group, (g = { tasks: [], size: 0 }));
    g.tasks.push(t);
    g.size += t.size;
  }
  const bytes = tasks.reduce((a, t) => a + t.size, 0);
  let done = 0;
  const progress = (n: number) => {
    done += n;
    opts.onProgress?.(done, bytes);
  };
  opts.onProgress?.(0, bytes);
  const cores = typeof availableParallelism === "function" ? availableParallelism() : cpus().length;
  // Worker startup and copying results dominate small inputs. Scale with uncached bytes.
  const limit = Number(process.env.YEARIN_AI_WORKERS);
  const max = Number.isSafeInteger(limit) && limit > 0 ? limit : Math.min(8, Math.ceil(bytes / 48e6));
  const n = workerURL && bytes > 48e6 ? Math.max(1, Math.min(cores - 1, max, groups.size)) : 0;

  const jobs: Promise<void>[] = [];
  if (n === 0) {
    take(parseFiles(tasks, from, to, progress));
  } else {
    // largest groups first into the lightest bin
    const bins = Array.from({ length: n }, () => ({ tasks: [] as FileTask[], size: 0 }));
    for (const g of [...groups.values()].sort((a, b) => b.size - a.size)) {
      const bin = bins.reduce((a, b) => (b.size < a.size ? b : a));
      bin.tasks.push(...g.tasks);
      bin.size += g.size;
    }
    for (const bin of bins) {
      if (!bin.tasks.length) continue;
      const files = bin.tasks.map((t) => ({ provider: t.provider, path: t.path, size: t.size }));
      jobs.push(
        new Promise<void>((resolve) => {
          // a small young generation keeps each worker's heap tight: it only holds counters between lines
          const young = Number(process.env.YEARIN_AI_YOUNG) || 4;
          const w = new Worker(workerURL!, { workerData: { yearin: true, files, from, to }, ...(young ? { resourceLimits: { maxYoungGenerationSizeMb: young } } : {}) });
          const t0 = performance.now();
          let settled = false;
          const fallback = () => {
            if (settled) return;
            settled = true;
            take(parseFiles(files, from, to, progress));
            resolve();
          };
          w.on("message", (m: { progress?: number; results?: [string, Data][] }) => {
            if (m.progress) return progress(m.progress);
            if (settled) return;
            settled = true;
            mark(`worker ${(bin.size / 1e6).toFixed(0)}MB`, t0);
            take(m.results || []);
            resolve();
            w.terminate();
          });
          w.once("error", fallback);
          w.once("exit", (code) => {
            if (code !== 0) fallback();
          });
        }),
      );
    }
  }
  // SQLite / small stores on the main thread while workers chew through logs
  const direct = new Collector(from, to);
  for (const p of PROVIDERS) {
    if (!p.direct || !keep(p.id)) continue;
    const t0 = performance.now();
    try {
      await p.direct(direct);
    } catch {}
    mark("direct " + p.id, t0);
  }
  await Promise.all(jobs);
  merge(data, direct.finish());
  const post = new Collector(from, to);
  for (const p of PROVIDERS) {
    if (!p.post || !keep(p.id)) continue;
    const t0 = performance.now();
    try {
      await p.post(post, data);
    } catch {}
    mark("post " + p.id, t0);
  }
  merge(data, post.finish());
  data.notes.push(...NOTES);
  const allBytes = all.reduce((a, t) => a + t.size, 0);
  return { data, info: { files: all.length, bytes: allBytes, workers: n, ms: performance.now() - start, cached: all.length - tasks.length } };
}
