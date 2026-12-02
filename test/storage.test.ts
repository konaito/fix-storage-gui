import { describe, expect, it } from "vitest";
import type { CategoryId } from "../src/cli-core/categories";
import { categoryTotals, diskBar, rowsByCategory } from "../src/flow/storage";
import { nameBreaks } from "../src/lib/format";

const GB = 1e9;
const row = (category: CategoryId, size: number, path = `/x/${category}/${size}`) => ({ category, size, path });

describe("categoryTotals", () => {
  it("sums size and count per category in fix-storage's order and leaves out empty ones", () => {
    const rows = [row("trash", 1 * GB), row("documents", 5 * GB), row("apps", 2 * GB), row("documents", 3 * GB)];
    expect(categoryTotals(rows)).toEqual([
      { id: "apps", size: 2 * GB, count: 1 },
      { id: "documents", size: 8 * GB, count: 2 },
      { id: "trash", size: 1 * GB, count: 1 },
    ]);
  });
  it("returns nothing for no rows", () => {
    expect(categoryTotals([])).toEqual([]);
  });
});

describe("rowsByCategory", () => {
  it("keeps the incoming order inside each category", () => {
    const rows = [row("caches", 1, "/a"), row("apps", 9, "/b"), row("caches", 5, "/c")];
    const by = rowsByCategory(rows);
    expect(by.get("caches")!.map((r) => r.path)).toEqual(["/a", "/c"]);
    expect(by.get("apps")!.map((r) => r.path)).toEqual(["/b"]);
    expect(by.has("music")).toBe(false);
  });
});

describe("diskBar", () => {
  it("fills the used part with the categories and what the list does not show, then free space", () => {
    const totals = categoryTotals([row("apps", 100 * GB), row("caches", 50 * GB)]);
    const bar = diskBar(totals, { total: 1000 * GB, available: 400 * GB });
    expect(bar.used).toBe(600 * GB);
    expect(bar.free).toBe(400 * GB);
    expect(bar.listed).toBe(150 * GB);
    expect(bar.segments.map((s) => [s.key, s.size])).toEqual([
      ["apps", 100 * GB],
      ["caches", 50 * GB],
      ["other", 450 * GB],
      ["free", 400 * GB],
    ]);
    expect(bar.segments.map((s) => s.fraction)).toEqual([0.1, 0.05, 0.45, 0.4]);
  });

  it("scales the categories into the used part when the rows add up to more (hard links, #34)", () => {
    const totals = categoryTotals([row("apps", 600 * GB), row("developer", 200 * GB)]);
    const bar = diskBar(totals, { total: 1000 * GB, available: 600 * GB });
    const f = Object.fromEntries(bar.segments.map((s) => [s.key, s.fraction]));
    expect(f.apps).toBeCloseTo(0.3);
    expect(f.developer).toBeCloseTo(0.1);
    expect(f.other).toBe(0);
    expect(f.free).toBeCloseTo(0.6);
    // The sizes stay what the list says; only the widths are scaled.
    expect(bar.segments[0].size).toBe(600 * GB);
    expect(bar.segments.reduce((s, x) => s + x.fraction, 0)).toBeCloseTo(1);
  });

  it("without disk info the bar is the rows alone", () => {
    const totals = categoryTotals([row("music", 3 * GB), row("photos", 1 * GB)]);
    const bar = diskBar(totals, null);
    expect(bar.free).toBeNull();
    expect(bar.total).toBe(4 * GB);
    expect(bar.segments.map((s) => [s.key, s.fraction])).toEqual([
      ["photos", 0.25],
      ["music", 0.75],
    ]);
  });

  it("clamps a reported free space larger than the disk", () => {
    const bar = diskBar([], { total: 100, available: 150 });
    expect(bar.used).toBe(0);
    expect(bar.free).toBe(100);
    expect(bar.segments.map((s) => [s.key, s.fraction])).toEqual([
      ["other", 0],
      ["free", 1],
    ]);
  });
});

describe("nameBreaks", () => {
  it("cuts a file name after each separator and keeps every character", () => {
    const name = "ubuntu-24.04-desktop-arm64.iso";
    const parts = nameBreaks(name);
    expect(parts).toEqual(["ubuntu-", "24.", "04-", "desktop-", "arm64.", "iso"]);
    expect(parts.join("")).toBe(name);
  });
  it("leaves a name without separators whole", () => {
    expect(nameBreaks("DerivedData")).toEqual(["DerivedData"]);
    expect(nameBreaks(".npm")).toEqual([".", "npm"]);
    expect(nameBreaks("my_file name.txt").join("")).toBe("my_file name.txt");
  });
});
