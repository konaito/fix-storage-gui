import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { CategoryId } from "../../cli-core/categories";
import { bucketOf } from "../../flow/progress";
import { categoryTotals, diskBar, rowsByCategory, type SegmentKey } from "../../flow/storage";
import { formatBytes, isoDate } from "../../lib/format";
import { BUCKET_JA, CATEGORY_JA, verdictClass, whyNotSelectable } from "../../lib/labels";
import type { Row } from "../../lib/rows";
import { selectable } from "../../safety/merge";
import { InfoPanel } from "./InfoPanel";

interface Props {
  /** Rows of the current filter and sort; the category list and its items. */
  rows: Row[];
  /** Every row of the scan; the disk bar. */
  allRows: Row[];
  disk: { total: number; available: number } | null;
  /** The list (and the disk numbers) came from the last launch's cache (#100). */
  fromCache: boolean;
  focus: string | null;
  onFocus: (path: string) => void;
  selected: Set<string>;
  onToggle: (path: string) => void;
  onDrill: (path: string) => void;
  onReveal: (path: string) => void;
  home: string | null;
  height: number | null;
  layoutRef: RefObject<HTMLDivElement | null>;
}

const SEGMENT_JA: Record<"other" | "free", string> = { other: "そのほか（一覧にない分）", free: "空き" };
const segmentName = (k: SegmentKey) => (k === "other" || k === "free" ? SEGMENT_JA[k] : CATEGORY_JA[k]);

/**
 * The storage view (#101), modelled on System Settings > General > Storage: a disk bar with a legend,
 * then fix-storage's categories. Opening a category lists its items; selecting, the detail panel and
 * the Trash work as in the other views. Everything is plain table text, so Cmd+A → Cmd+C pastes
 * one line per row with tabs between the columns.
 */
export function StorageView(p: Props) {
  const [open, setOpen] = useState<Set<CategoryId>>(new Set());
  const textRef = useRef<HTMLDivElement>(null);
  const totals = useMemo(() => categoryTotals(p.rows), [p.rows]);
  const byCat = useMemo(() => rowsByCategory(p.rows), [p.rows]);
  const bar = useMemo(() => diskBar(categoryTotals(p.allRows), p.disk), [p.allRows, p.disk]);
  const focused = p.rows.find((r) => r.path === p.focus && open.has(r.category)) ?? null;

  function toggleCategory(id: CategoryId) {
    const opening = !open.has(id);
    setOpen((cur) => {
      const next = new Set(cur);
      if (opening) next.add(id);
      else next.delete(id);
      return next;
    });
    const first = byCat.get(id)?.[0];
    if (opening && first) p.onFocus(first.path);
  }

  // While this view is shown, Cmd+A selects its text only (the bar and the table), not the header,
  // the step bar or the detail panel. Text fields and dialogs keep their own Cmd+A.
  useEffect(() => {
    function onKeyDown(e: globalThis.KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "a") return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (t && ((t instanceof HTMLInputElement && t.type !== "checkbox" && t.type !== "radio") || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable)) return;
      if (t?.closest("[role=dialog]") || document.querySelector("[role=dialog]")) return;
      if (!textRef.current) return;
      e.preventDefault();
      window.getSelection()?.selectAllChildren(textRef.current);
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const diskLabel = p.disk
    ? `使用済み: ${formatBytes(bar.used)} / ${formatBytes(bar.total)}（空き ${formatBytes(bar.free ?? 0)}${p.fromCache ? "、前回のスキャン時点" : ""}）`
    : `見つかった項目の合計: ${formatBytes(bar.listed)}`;

  return (
    <div className="storage-layout" ref={p.layoutRef} style={p.height ? { height: p.height } : undefined}>
      <div className="storage-main" ref={textRef} tabIndex={-1} aria-label="ストレージ">
        <div className="storage-disk">
          <div className="storage-disk-head">
            <span className="storage-disk-name">起動ディスク</span>
            <span className="storage-disk-used">{diskLabel}</span>
          </div>
          <div className="storage-bar" role="img" aria-label={bar.segments.map((s) => `${segmentName(s.key)} ${formatBytes(s.size)}`).join("、")}>
            {bar.segments
              .filter((s) => s.fraction > 0)
              .map((s) => (
                <span key={s.key} className={`storage-seg seg-${s.key}`} style={{ width: `${s.fraction * 100}%` }} title={`${segmentName(s.key)} ${formatBytes(s.size)}`} />
              ))}
          </div>
          <ul className="storage-legend">
            {bar.segments
              .filter((s) => s.size > 0)
              .map((s) => (
                <li key={s.key}>
                  <span className={`storage-dot seg-${s.key}`} aria-hidden="true" />
                  {segmentName(s.key)}
                </li>
              ))}
          </ul>
        </div>

        <table className="storage-table">
          <thead>
            <tr>
              <th>名前</th>
              <th>場所</th>
              <th>最終使用</th>
              <th>判定</th>
              <th className="num">サイズ</th>
            </tr>
          </thead>
          {totals.map((t) => {
            const isOpen = open.has(t.id);
            const items = byCat.get(t.id) ?? [];
            return (
              <tbody key={t.id} className={isOpen ? "open" : undefined}>
                <tr
                  className="storage-cat"
                  tabIndex={0}
                  aria-expanded={isOpen}
                  onClick={() => toggleCategory(t.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      toggleCategory(t.id);
                    }
                  }}
                >
                  <td className="storage-cat-name">
                    <span className="storage-chevron" aria-hidden="true" />
                    <CategoryIcon id={t.id} />
                    {CATEGORY_JA[t.id]}
                  </td>
                  <td colSpan={3} className="muted">
                    {t.count} 件
                  </td>
                  <td className="num strong">{formatBytes(t.size)}</td>
                </tr>
                {isOpen &&
                  items.map((r) => {
                    const can = selectable(r.final);
                    const on = can && p.selected.has(r.path);
                    const used = isoDate(r.lastUsedMs);
                    return (
                      <tr
                        key={r.path}
                        className={`storage-item ${r.path === p.focus ? "focus" : ""} ${on ? "checked" : ""} ${r.final.locked ? "locked" : ""}`}
                        tabIndex={0}
                        aria-selected={r.path === p.focus}
                        onClick={() => p.onFocus(r.path)}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return;
                          if (e.key === "Enter") p.onFocus(r.path);
                          if (e.key === " " && can) {
                            e.preventDefault();
                            p.onToggle(r.path);
                          }
                        }}
                      >
                        <td className="storage-item-name" title={r.name}>
                          <input
                            type="checkbox"
                            aria-label={`${r.name} を選択`}
                            checked={on}
                            disabled={!can}
                            title={can ? undefined : (whyNotSelectable(r.final) ?? undefined)}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() => p.onToggle(r.path)}
                          />
                          {r.name}
                        </td>
                        <td className="storage-path" title={r.path}>
                          {r.path}
                        </td>
                        <td className="storage-date" title={used ? undefined : "Spotlight に記録なし"}>
                          {used ?? "—"}
                        </td>
                        <td className={`storage-verdict ${r.final.locked ? "locked" : verdictClass(r.final)}`} title={r.final.reason || undefined}>
                          {BUCKET_JA[bucketOf(r.final)]}
                        </td>
                        <td className="num">{formatBytes(r.size)}</td>
                      </tr>
                    );
                  })}
              </tbody>
            );
          })}
        </table>
        {totals.length === 0 && <p className="muted storage-none">この絞り込みに当てはまる項目はありません。</p>}
      </div>
      <InfoPanel
        row={focused}
        home={p.home}
        selected={!!focused && p.selected.has(focused.path)}
        onToggle={p.onToggle}
        onDrill={p.onDrill}
        onReveal={p.onReveal}
        emptyHint="カテゴリを開いて項目をクリックすると、ここに詳しい情報が出ます。"
      />
    </div>
  );
}

/** White glyphs on the category's colour, like the icons in System Settings' list. Drawn in SVG so no text is copied. */
function CategoryIcon({ id }: { id: CategoryId }) {
  const glyph: Record<CategoryId, ReactNode> = {
    apps: (
      <>
        <rect x="3" y="3" width="4" height="4" rx="1" />
        <rect x="9" y="3" width="4" height="4" rx="1" />
        <rect x="3" y="9" width="4" height="4" rx="1" />
        <rect x="9" y="9" width="4" height="4" rx="1" />
      </>
    ),
    developer: <path d="M6 4.5 2.5 8 6 11.5M10 4.5 13.5 8 10 11.5" fill="none" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />,
    photos: (
      <>
        <path d="M2.5 12.5 6 8l2.5 3 1.8-2 3.2 3.5z" />
        <circle cx="11" cy="5" r="1.5" />
      </>
    ),
    movies: <path d="M5.5 3.5v9l7-4.5z" />,
    documents: <path d="M4.5 2.5h4.5l3 3v8h-7.5z" />,
    music: (
      <>
        <path d="M6.5 11.5V4l6-1.5v7.5" fill="none" strokeWidth="1.4" />
        <circle cx="5" cy="11.5" r="1.8" />
        <circle cx="11" cy="10" r="1.8" />
      </>
    ),
    system: (
      <>
        <circle cx="8" cy="8" r="4.5" fill="none" strokeWidth="1.6" />
        <circle cx="8" cy="8" r="1.6" />
      </>
    ),
    caches: <path d="M9 1.5 3.5 9H7.5L6.5 14.5 12.5 7H8.5z" />,
    trash: (
      <>
        <path d="M4.5 5.5h7l-.8 8h-5.4z" />
        <path d="M3 4h10M6.5 4V2.5h3V4" fill="none" strokeWidth="1.3" strokeLinecap="round" />
      </>
    ),
  };
  return (
    <svg className={`storage-icon seg-${id}`} viewBox="0 0 16 16" width="20" height="20" aria-hidden="true">
      <g fill="currentColor" stroke="currentColor" strokeWidth={0}>
        {glyph[id]}
      </g>
    </svg>
  );
}
