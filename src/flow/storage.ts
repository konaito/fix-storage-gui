import { CATEGORIES, type CategoryId } from "../cli-core/categories";

/**
 * Totals for the storage view (#101), modelled on System Settings > General > Storage:
 * one bar for the disk, then one line per category of fix-storage (the original CLI).
 * Rows never overlap (the scan measures nested roots on their own), so summing them counts nothing twice.
 */

export interface CategoryTotal {
  id: CategoryId;
  size: number;
  count: number;
}

/** Categories that have at least one row, in fix-storage's order (the order of its bar and legend). */
export function categoryTotals<T extends { category: CategoryId; size: number }>(rows: T[]): CategoryTotal[] {
  const by = new Map<CategoryId, CategoryTotal>();
  for (const r of rows) {
    const t = by.get(r.category) ?? { id: r.category, size: 0, count: 0 };
    t.size += Math.max(0, r.size);
    t.count++;
    by.set(r.category, t);
  }
  return CATEGORIES.filter((c) => by.has(c.id)).map((c) => by.get(c.id)!);
}

/** Rows of each category, keeping the order they came in (the list's sort order). */
export function rowsByCategory<T extends { category: CategoryId }>(rows: T[]): Map<CategoryId, T[]> {
  const out = new Map<CategoryId, T[]>();
  for (const r of rows) {
    const list = out.get(r.category);
    if (list) list.push(r);
    else out.set(r.category, [r]);
  }
  return out;
}

export type SegmentKey = CategoryId | "other" | "free";

export interface DiskSegment {
  key: SegmentKey;
  /** Bytes this segment stands for (for "other": used space the list does not account for). */
  size: number;
  /** Width in the bar, 0..1. All segments add up to 1 (or less when nothing is known). */
  fraction: number;
}

export interface DiskBar {
  /** Bytes the whole bar stands for: the disk's size, or the rows' sum without disk info. */
  total: number;
  /** Used space on the disk, or the rows' sum without disk info. */
  used: number;
  /** Free space, or null without disk info. */
  free: number | null;
  /** What the rows add up to. */
  listed: number;
  segments: DiskSegment[];
}

/**
 * The disk bar: one segment per category, then the used space the list does not show ("other": items below
 * the minimum size, folders the scan does not look at, the system), then free space.
 * The rows can add up to more than the used space (du counts hard-linked blocks in every item, #34);
 * then the category segments are scaled down to fill exactly the used part and "other" is empty.
 */
export function diskBar(totals: CategoryTotal[], disk: { total: number; available: number } | null): DiskBar {
  const listed = totals.reduce((s, t) => s + t.size, 0);
  if (!disk || !(disk.total > 0)) {
    const segments = totals.map((t) => ({ key: t.id, size: t.size, fraction: listed > 0 ? t.size / listed : 0 }));
    return { total: listed, used: listed, free: null, listed, segments };
  }
  const free = Math.min(disk.total, Math.max(0, disk.available));
  const used = disk.total - free;
  const scale = listed > used ? used / listed : 1;
  const segments: DiskSegment[] = totals.map((t) => ({ key: t.id, size: t.size, fraction: (t.size * scale) / disk.total }));
  const other = Math.max(0, used - listed);
  segments.push({ key: "other", size: other, fraction: other / disk.total });
  segments.push({ key: "free", size: free, fraction: free / disk.total });
  return { total: disk.total, used, free, listed, segments };
}
