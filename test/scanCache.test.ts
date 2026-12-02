import { describe, expect, it } from "vitest";
import type { ScanItem } from "../src/lib/api";
import { isoDateTime } from "../src/lib/format";
import { toRow, withAi } from "../src/lib/rows";
import { CACHE_VERSION, carryAi, fromCache, toCache, type ScanCache } from "../src/lib/scanCache";
import { selectable } from "../src/safety/merge";

function item(over: Partial<ScanItem> = {}): ScanItem {
  return {
    path: "/Users/a/Downloads/Foo.dmg",
    name: "Foo.dmg",
    size: 100,
    dir: false,
    category: "documents",
    modifiedMs: null,
    lastUsedMs: null,
    blocked: null,
    shared: false,
    ...over,
  };
}

const snapshot = (rows: ReturnType<typeof toRow>[]) => ({
  scannedAtMs: Date.parse("2026-12-02T09:30:00Z"),
  target: { kind: "mac" } as const,
  minSize: 100e6,
  rows,
  denied: ["/Users/a/Library/Mail"],
  disk: { total: 1000, available: 10 },
  ruleOnly: false,
});

describe("scan cache (#100)", () => {
  it("stores the scan's metadata and the AI verdict only", () => {
    const judged = toRow(item(), { id: "i3", verdict: "safe", reason: "インストーラー" });
    const c = toCache(snapshot([judged, toRow(item({ path: "/Users/a/Movies/x.mov", name: "x.mov", category: "movies" }))]));
    expect(c.version).toBe(CACHE_VERSION);
    expect(c.items[0]).toEqual({ ...item(), ai: { verdict: "safe", reason: "インストーラー" } });
    expect(c.items[1].ai).toBeNull();
    // The rules' label, the merged verdict and the batch id are recomputed / not needed.
    expect(Object.keys(c.items[0]).sort()).toEqual(
      ["ai", "blocked", "category", "dir", "lastUsedMs", "modifiedMs", "name", "path", "shared", "size"].sort(),
    );
    expect(JSON.parse(JSON.stringify(c))).toEqual(c);
  });

  it("restores rows with today's rules and the stored AI verdicts", () => {
    const rows = [toRow(item(), { id: "i0", verdict: "safe", reason: "r" }), toRow(item({ path: "/Users/a/Downloads/b.zip", name: "b.zip" }))];
    const back = fromCache(JSON.parse(JSON.stringify(toCache(snapshot(rows)))) as ScanCache);
    expect(back.map((r) => r.path)).toEqual(rows.map((r) => r.path));
    expect(back[0].ai).toMatchObject({ verdict: "safe", reason: "r" });
    expect(back[0].final).toEqual(rows[0].final);
    expect(back[1].ai).toBeUndefined();
    expect(back[1].final).toEqual(rows[1].final);
  });

  it("an item Rust marked as gone or blocked can't be selected, whatever the AI said", () => {
    const c = toCache(snapshot([toRow(item(), { id: "i0", verdict: "safe", reason: "r" })]));
    c.items[0].blocked = "前回のスキャンのあとで見つからなくなりました（移動・削除された可能性）";
    const [row] = fromCache(c);
    expect(row.final.locked).toBe(true);
    expect(selectable(row.final)).toBe(false);
  });

  it("a new scan keeps verdicts for the same path and kind only", () => {
    const prev = [
      toRow(item(), { id: "i0", verdict: "safe", reason: "old" }),
      toRow(item({ path: "/Users/a/Downloads/dir", name: "dir" }), { id: "i1", verdict: "keep", reason: "k" }),
    ];
    const next = carryAi(
      [toRow(item({ size: 200 })), toRow(item({ path: "/Users/a/Downloads/dir", name: "dir", dir: true })), toRow(item({ path: "/Users/a/new.iso", name: "new.iso" }))],
      prev,
    );
    expect(next[0].ai?.reason).toBe("old");
    expect(next[0].size).toBe(200);
    expect(next[0].final).toEqual(withAi(toRow(item({ size: 200 })), prev[0].ai).final);
    expect(next[1].ai).toBeUndefined();
    expect(next[2].ai).toBeUndefined();
  });

  it("shows the scan time as local date and time", () => {
    const ms = new Date(2026, 11, 2, 9, 5).getTime();
    expect(isoDateTime(ms)).toBe("2026-12-02 09:05");
    expect(isoDateTime(null)).toBeNull();
  });
});
