// A chat's running cost on its composer's row (Composer `cost`): the task's, a Captain's, the Coordinator's or a side
// thread's spend so far, as quiet text before Send's group, always there. It's the Cost breakdown sheet's own total (the same query, so
// the two never disagree): each run's own step (claude_usage.cost_usd), never the CLI's running session totals summed.
// It moves when a run is recorded, at a turn's end (the CLI reports cost only in its result). A press opens the sheet.
import { useState } from "react"
import { money } from "../lib/usage"
import { formatTokens } from "./ContextMeter"
import { SpendSheet, useSpend, type SpendScope } from "./SpendBreakdown"
import { cx } from "./ui"
import { spendTokens, type SpendBreakdown } from "../../../shared/spendBreakdown"

export interface SessionCostView {
  /** What the row shows: "$1.24", "$1.24+" (some runs have no cost), or the tokens when no run has one. */
  text: string
  /** Its tooltip and name: what the figure is, exactly. */
  title: string
  /** How many 44px row buttons wide it is (lib/composerRow.ts), from its text. */
  slots: number
}

/** The row's text at 12px Inter with tabular figures, plus its 4px padding each side, in 44px row buttons. */
export function costSlots(text: string): number {
  // Figures, "$", "+" and letters about 0.62em; "." and "," about 0.3em.
  const px = [...text].reduce((w, c) => w + (c === "." || c === "," || c === " " ? 3.6 : 7.4), 0) + 8
  return Math.max(1, Math.ceil(px / 44 / 0.25) * 0.25)
}

const SCOPE_WORDS: Record<SpendScope["kind"], string> = {
  task: "Session cost so far",
  captain: "Captain's cost so far",
  coordinator: "Coordinator's cost so far",
  thread: "This thread's cost so far",
}
const scopeWords = (kind: SpendScope["kind"]) => SCOPE_WORDS[kind]

/**
 * What the row says for a breakdown. Until the first one loads, a task shows what its row's spend says
 * (Task.claudeCostUsd: the same runs, before a dip booking's repricing); a Captain, the Coordinator or a thread shows
 * nothing (null).
 */
export function sessionCostView(scope: SpendScope, data: SpendBreakdown | undefined): SessionCostView | null {
  const words = scopeWords(scope.kind)
  if (!data) {
    if (scope.kind !== "task" || scope.costUsd === undefined) return null
    const text = money(scope.costUsd)
    return { text, title: `${words}: ${text}. Opens the cost breakdown`, slots: costSlots(text) }
  }
  const t = data.total
  const parts: string[] = []
  let text: string
  if (t.runs > 0 && t.unpricedRuns === t.runs) {
    // Codex and Cursor report tokens but no cost: the tokens say what it has used.
    text = `${formatTokens(spendTokens(t))} tok`
    parts.push(`${words}: unknown, its agent CLI reported ${spendTokens(t).toLocaleString()} tokens but no cost`)
  } else {
    text = money(t.costUsd) + (t.unpricedRuns > 0 ? "+" : "")
    parts.push(`${words}: ${money(t.costUsd)}`)
    if (t.estimatedUsd > 0) parts.push(`≈${money(t.estimatedUsd)} of it estimated from tokens`)
    if (t.unpricedRuns > 0) parts.push(`plus ${t.unpricedRuns.toLocaleString()} ${t.unpricedRuns === 1 ? "run" : "runs"} with no cost reported`)
  }
  const sub = data.subtasks
  if (sub && sub.total.runs > 0) parts.push(`${money(t.costUsd + sub.total.costUsd)} with its subtasks`)
  return { text, title: `${parts.join(", ")}. Opens the cost breakdown`, slots: costSlots(text) }
}

/**
 * The figure on the row: 44px tall and at least as wide to a finger, as the row's buttons,
 * 32px to a mouse. Muted, tabular, no motion. Before anything has loaded it holds one button's space, so the row doesn't
 * shift when it comes.
 */
export function SessionCostButton({ scope, view }: { scope: SpendScope; view: SessionCostView | null }) {
  const [open, setOpen] = useState(false)
  if (!view) return <span aria-hidden data-testid="session-cost-pending" className="h-11 w-11 shrink-0 pointer-fine:h-8 pointer-fine:w-8" />
  return (
    <>
      <button
        type="button"
        data-testid="session-cost"
        title={view.title}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={cx(
          "inline-flex h-11 min-w-11 shrink-0 items-center justify-center rounded-lg px-1 text-xs whitespace-nowrap text-zinc-500 tabular-nums hover:bg-zinc-800 hover:text-zinc-200",
          // A mouse's smaller buttons keep their gap from it.
          "pointer-fine:mr-1 pointer-fine:h-8 pointer-fine:min-w-0 pointer-fine:px-1.5",
        )}
      >
        {view.text}
      </button>
      {open && <SpendSheet scope={scope} onClose={() => setOpen(false)} />}
    </>
  )
}

/** The scope's breakdown and what the row says for it. */
export function useSessionCost(scope: SpendScope | null): SessionCostView | null {
  const q = useSpend(scope)
  return scope ? sessionCostView(scope, q.data) : null
}
