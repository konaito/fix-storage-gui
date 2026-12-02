/**
 * The last scan's result, kept in the app data folder so the list shows right after launch (#100).
 * Stored on the Rust side (src-tauri/src/scan_cache.rs): metadata only, 0600, hard blocks checked again on load.
 */
import type { AiJudgement, AiVerdict } from "../ai/provider";
import type { Target } from "../components/steps/TargetStep";
import type { ScanItem } from "./api";
import { toRow, withAi, type Row } from "./rows";

export const CACHE_VERSION = 1;

export interface CachedItem extends ScanItem {
  ai: { verdict: AiVerdict; reason: string } | null;
}


export interface ScanCache {
  version: number;
  /** When the scan finished. AI runs and Trash moves later keep it. */
  scannedAtMs: number;
  target: Target;
  minSize: number;
  items: CachedItem[];
  denied: string[];
  disk: { total: number; available: number } | null;
  ruleOnly: boolean;
}

export interface LoadedCache {
  cache: ScanCache;
  /** Items gone since the cached scan. Rust marks them as blocked, so they can't be selected. */
  missing: number;
}

export interface CacheSnapshot {
  scannedAtMs: number;
  target: Target;
  minSize: number;
  rows: Row[];
  denied: string[];
  disk: { total: number; available: number } | null;
  ruleOnly: boolean;
}

/** Only the scan's own fields: the rules' label, the final verdict and `missing` are recomputed on load. */
function scanItem(r: ScanItem): ScanItem {
  return {
    path: r.path,
    name: r.name,
    size: r.size,
    dir: r.dir,
    category: r.category,
    modifiedMs: r.modifiedMs,
    lastUsedMs: r.lastUsedMs,
    blocked: r.blocked,
    shared: r.shared,
  };
}

export function toCache(s: CacheSnapshot): ScanCache {
  return {
    version: CACHE_VERSION,
    scannedAtMs: s.scannedAtMs,
    target: s.target.kind === "folder" ? { kind: "folder", path: s.target.path } : { kind: "mac" },
    minSize: s.minSize,
    items: s.rows.map((r) => ({ ...scanItem(r), ai: r.ai ? { verdict: r.ai.verdict, reason: r.ai.reason } : null })),
    denied: s.denied,
    disk: s.disk,
    ruleOnly: s.ruleOnly,
  };
}

const judgement = (ai: CachedItem["ai"]): AiJudgement | undefined => (ai ? { id: "cache", verdict: ai.verdict, reason: ai.reason } : undefined);

/** Rows for the cached list, with today's rules and the stored AI verdicts merged again. */
export function fromCache(c: ScanCache): Row[] {
  return c.items.map((i) => toRow({ ...scanItem(i), missing: !!i.missing }, judgement(i.ai)));
}

/**
 * A new scan keeps the AI's verdict for items it already judged (same path, same file/folder kind),
 * so the next AI run only sends what is new (src/lib/rows.ts aiSendTargets).
 */
export function carryAi(next: Row[], prev: Row[]): Row[] {
  const judged = new Map(prev.filter((r) => r.ai).map((r) => [r.path, r]));
  return next.map((r) => {
    const old = judged.get(r.path);
    return old && old.dir === r.dir && !r.ai ? withAi(r, old.ai) : r;
  });
}

/**
 * Saves one cache at a time, and only the newest one waiting: AI batches can finish close together,
 * and an older snapshot must not be written after a newer one.
 */
export function latestOnly<T>(save: (v: T) => Promise<void>, onError: (e: unknown) => void = () => {}): (v: T) => Promise<void> {
  let pending: { v: T } | null = null;
  let running: Promise<void> | null = null;
  return (v: T) => {
    pending = { v };
    if (!running) {
      running = (async () => {
        while (pending) {
          const next = pending.v;
          pending = null;
          try {
            await save(next);
          } catch (e) {
            onError(e);
          }
        }
        running = null;
      })();
    }
    return running;
  };
}
