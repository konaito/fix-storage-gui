/**
 * The whole flow as separate steps, as a small pure state machine (unit-tested in test/steps.test.ts).
 * 1 スキャン対象を選ぶ → 2 スキャン中 → 3 一覧を確認 → 4 AI 判定（任意）→ 5 ゴミ箱へ移動の確認 → 6 完了
 * ChatGPT プランを使うユーザーは AI 判定が先で、3 AI 判定 → 4 一覧を確認 の順になる（#12）。
 */

export type StepId = "target" | "scanning" | "review" | "ai" | "trash" | "done";
export type Busy = "scan" | "ai" | "trash" | null;

export interface StepDef {
  id: StepId;
  n: number;
  label: string;
  /** Compact label for the header stepper at narrow widths. The full `label` stays in the step's top bar. */
  shortLabel: string;
}

const BASE_STEPS: StepDef[] = [
  { id: "target", n: 1, label: "スキャン対象を選ぶ", shortLabel: "対象選択" },
  { id: "scanning", n: 2, label: "スキャン中", shortLabel: "スキャン" },
  { id: "review", n: 3, label: "一覧を確認", shortLabel: "一覧" },
  { id: "ai", n: 4, label: "AI 判定", shortLabel: "AI判定" },
  { id: "trash", n: 5, label: "ゴミ箱へ移動の確認", shortLabel: "ゴミ箱へ" },
  { id: "done", n: 6, label: "完了", shortLabel: "完了" },
];

/** Steps in the order the user goes through them. With `aiFirst` the AI step comes before the list. */
export function stepsFor(aiFirst: boolean): StepDef[] {
  if (!aiFirst) return BASE_STEPS;
  const order: StepId[] = ["target", "scanning", "ai", "review", "trash", "done"];
  return order.map((id, i) => ({ ...BASE_STEPS.find((s) => s.id === id)!, n: i + 1 }));
}

export function stepNo(aiFirst: boolean, id: StepId): number {
  return stepsFor(aiFirst).find((s) => s.id === id)!.n;
}

export interface FlowState {
  step: StepId;
  busy: Busy;
  /** A scan has finished at least once, so there is a list to go back to. */
  hasScan: boolean;
  /** AI judgement finished for the current list (at least partly). */
  aiDone: boolean;
  /** Where "戻る" from the trash step goes. */
  trashFrom: "review" | "ai";
  /** The user uses AI judgement: the AI step comes before the list, and the list opens only after it (#12). */
  aiFirst: boolean;
  /** With aiFirst: an AI run has ended for the current list (even a failed one), or there was nothing to send. */
  aiSettled: boolean;
  /**
   * With aiFirst: the current list shows the rules' verdict for items the AI has not judged, instead of "未判定" (#26).
   * Set when the AI is unavailable (no models, a run ended in an error) or the user skips it for this list. A new scan clears it.
   */
  ruleOnly: boolean;
  /** The model list could not be loaded (failed or empty), so no AI run can start. */
  noModels: boolean;
}

export const initialFlow: FlowState = {
  step: "target",
  busy: null,
  hasScan: false,
  aiDone: false,
  trashFrom: "review",
  aiFirst: false,
  aiSettled: false,
  ruleOnly: false,
  noModels: false,
};

export type FlowEvent =
  | { type: "scanStart" }
  /**
   * `aiTargets`: how many items of the new list can still be sent to the AI (unprotected, not judged yet).
   * `aiJudged`: how many already carry an AI verdict, kept from the previous list (#100).
   */
  | { type: "scanEnd"; ok: boolean; aiTargets?: number; aiJudged?: number }
  /** The last scan's result was loaded at launch: open its list right away (#100). Ignored once a scan has run. */
  | { type: "restore"; aiJudged: number; ruleOnly: boolean }
  /** Whether the user uses AI judgement changed (sign-in, plan consent, sign-out). */
  | { type: "mode"; aiFirst: boolean; aiTargets: number }
  | { type: "go"; to: StepId; selected: number }
  | { type: "back"; selected: number }
  | { type: "aiStart" }
  /** `error`: the run ended in an error (usage limit, sign-in, every batch failed), not a stop by the user. */
  | { type: "aiEnd"; ok: boolean; error?: boolean }
  /** Whether a model list is available (false: loading it failed or it came back empty). */
  | { type: "models"; available: boolean }
  /** "AI なしで一覧へ": open this list with the rules' verdict, without (more) AI judgement. */
  | { type: "skipAi" }
  | { type: "trashStart" }
  | { type: "trashEnd" }
  | { type: "reset" };

const index = (s: FlowState, id: StepId) => stepsFor(s.aiFirst).findIndex((d) => d.id === id);

/** Whether the user may jump to `to` (stepper click / buttons). Never while something is running. */
export function canGo(s: FlowState, to: StepId, selected: number): boolean {
  if (s.busy) return false;
  switch (to) {
    case "target":
      return true;
    case "review":
      return s.hasScan && (!s.aiFirst || s.aiSettled);
    case "ai":
      return s.hasScan;
    case "trash":
      return s.hasScan && selected > 0;
    // Only reachable by running a scan / finishing the trash move.
    case "scanning":
    case "done":
      return false;
  }
}

/** The step "戻る" leads to, or null when there is none (or something is running). */
export function backTarget(s: FlowState): StepId | null {
  if (s.busy) return null;
  switch (s.step) {
    case "scanning":
      return "target";
    case "review":
      return s.aiFirst ? "ai" : "target";
    case "ai":
      return s.aiFirst ? "target" : "review";
    case "trash":
      return s.trashFrom;
    case "done":
      return "review";
    default:
      return null;
  }
}

export function flowReducer(s: FlowState, e: FlowEvent): FlowState {
  switch (e.type) {
    case "scanStart":
      if (s.busy) return s;
      return { ...s, step: "scanning", busy: "scan" };
    case "scanEnd": {
      if (s.busy !== "scan") return s;
      // A failed scan goes back to the previous list if there is one, otherwise to the target step (the error is shown there).
      if (e.ok) {
        const needsAi = s.aiFirst && (e.aiTargets ?? 0) > 0;
        // Without models the AI step still opens (it says why), but the list is not locked behind it (#26).
        const ruleOnly = needsAi && s.noModels;
        const aiDone = (e.aiJudged ?? 0) > 0;
        return { ...s, step: needsAi ? "ai" : "review", busy: null, hasScan: true, aiDone, aiSettled: !needsAi || ruleOnly, ruleOnly };
      }
      return { ...s, step: s.hasScan ? (canGo({ ...s, busy: null }, "review", 0) ? "review" : "ai") : "target", busy: null };
    }
    case "restore":
      // The cached list opens even with items the AI has not judged ("未判定" until an AI run).
      if (s.busy || s.hasScan) return s;
      return { ...s, step: "review", hasScan: true, aiDone: e.aiJudged > 0, aiSettled: true, ruleOnly: e.ruleOnly };
    case "mode": {
      if (s.aiFirst === e.aiFirst) return s;
      if (!e.aiFirst) return { ...s, aiFirst: false };
      // A list already opened with the rules' verdict stays open (#26).
      const aiSettled = s.aiDone || e.aiTargets === 0 || s.ruleOnly;
      const step = s.step === "review" && s.hasScan && !aiSettled && !s.busy ? "ai" : s.step;
      return { ...s, aiFirst: true, aiSettled, step };
    }
    case "go": {
      if (s.step === e.to || !canGo(s, e.to, e.selected)) return s;
      const trashFrom = e.to === "trash" ? (s.step === "ai" ? "ai" : "review") : s.trashFrom;
      return { ...s, step: e.to, trashFrom };
    }
    case "back": {
      const to = backTarget(s);
      if (!to) return s;
      if (to === "ai" || to === "review") return s.hasScan ? { ...s, step: to } : { ...s, step: "target" };
      return { ...s, step: to };
    }
    case "aiStart":
      if (s.busy || !s.hasScan) return s;
      return { ...s, step: "ai", busy: "ai" };
    case "aiEnd":
      if (s.busy !== "ai") return s;
      return { ...s, busy: null, aiDone: s.aiDone || e.ok, aiSettled: true, ruleOnly: s.ruleOnly || !!e.error };
    case "models": {
      const noModels = !e.available;
      if (noModels === s.noModels) return s;
      if (noModels && s.aiFirst && s.hasScan && !s.aiSettled && !s.busy) return { ...s, noModels, aiSettled: true, ruleOnly: true };
      return { ...s, noModels };
    }
    case "skipAi":
      if (s.busy || !s.hasScan) return s;
      return { ...s, step: "review", aiSettled: true, ruleOnly: true };
    case "trashStart":
      if (s.busy || s.step !== "trash") return s;
      return { ...s, busy: "trash" };
    case "trashEnd":
      if (s.busy !== "trash") return s;
      return { ...s, step: "done", busy: null };
    case "reset":
      return s.busy ? s : { ...initialFlow, aiFirst: s.aiFirst, noModels: s.noModels };
  }
}

export type StepStatus = "done" | "current" | "upcoming" | "skipped";

/**
 * How a step looks in the progress indicator. Without aiFirst the AI step is optional and shows as skipped when passed over.
 * With aiFirst it shows as skipped when the list was opened with the rules' verdict and the AI judged nothing (#81).
 */
export function stepStatus(s: FlowState, id: StepId): StepStatus {
  const cur = index(s, s.step);
  const i = index(s, id);
  if (i === cur) return "current";
  if (id === "ai" && s.aiDone) return "done";
  if (i < cur) return id === "ai" && !s.aiDone && (!s.aiFirst || s.ruleOnly) ? "skipped" : "done";
  // Going back to review after a finished trash keeps earlier work visible as done.
  if (id === "scanning" && s.hasScan) return "done";
  return "upcoming";
}
