// What a thread runs on: its harness, model and effort, a chip on its box's row (ThreadView in SideThread.tsx). The
// chip names the model and effort the next answer runs on, each part its own press: the harness's icon, the model, the
// effort. A press opens the picker every chat shares (RunsPanel.tsx) aimed at that part: Default (Settings › Quick
// questions), the harnesses as tabs, and each model with its efforts beside it. A thread not started yet keeps the
// pick on its draft; a started one saves it (POST /api/threads/:id/picks), and its next answer runs there, with what
// was said so far. Only the harnesses a chat can run on (Claude Code, Codex) that are installed and logged in on Box
// Yard's computer are offered.
import { type Ref } from "react"
import { Asterisk, MousePointer2, SquareTerminal, type LucideIcon } from "lucide-react"
import { ComposerMenuItem, useCloseMore, useToolFold, useToolLabel } from "./ComposerMenu"
import { cx } from "./ui"
import { useModels } from "../lib/queries"
import { useThreadDefaults, type ThreadChat } from "../lib/threads"
import { AGENT_CLI_SHORT, CODEX_MODELS, type AgentCli } from "../../../shared/agentCli"
import { EFFORT_LABEL, claudeIdLabel, findModel } from "../../../shared/models"
import { inMenu, labelFrom, onRow } from "../lib/composerRow"
import type { RunsAim } from "./RunsPanel"
import type { Effort, ThreadPicks, ThreadRuns } from "../../../shared/types"

/** Each harness's glyph, as the composer's pickers draw it (RunTargetMenu.tsx). */
export const HARNESS_ICON: Record<AgentCli, LucideIcon> = { claude: Asterisk, codex: SquareTerminal, cursor: MousePointer2, opencode: SquareTerminal }
const ICON = HARNESS_ICON

/** How wide the chip is on the row, in its 44px slots: its icon alone, or with "Haiku 4.5 · Low" (three presses). */
export const PICKER_SLOTS = { slots: 1, labelled: 140 / 44 }

const CHIP =
  "relative inline-flex h-8 max-w-36 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-xs whitespace-nowrap text-zinc-400 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-yard-500/40 focus-visible:outline-none pointer-coarse:h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5"

/** A model's short name: "Haiku 4.5", "GPT-5.5", or the id itself (Cursor's and OpenCode's ids are their names). */
export function useModelName() {
  const claude = useModels()
  return (cli: AgentCli, id: string | null) => {
    if (!id) return "Default"
    if (cli === "codex") return CODEX_MODELS.find((m) => m.id === id)?.label ?? id
    if (cli !== "claude") return id
    return findModel(claude, id)?.label ?? claudeIdLabel(id) ?? id
  }
}

/** A harness, model and effort, as a thread's, a chat's or a task's next turn runs. */
export type RunsOn = { harness: AgentCli; model: string | null; effort: string }
/** Picks of any harness: a thread's and a chat's are Claude Code or Codex, a task's any of them. */
export type AnyPicks = { harness?: AgentCli | null; model?: string | null; effort?: Effort | null }

/** What the chip says: the model and effort the next answer runs on. */
export function runsWords(runs: RunsOn, name: (cli: AgentCli, id: string | null) => string) {
  const effort = EFFORT_LABEL[runs.effort as Effort]
  return [name(runs.harness, runs.model), effort].filter(Boolean).join(" · ")
}

/** What it runs on, picked or not: the thread's own (`runs`, the server's word), else what the picks and defaults say. */
function effective(picks: ThreadPicks, defaults: ThreadRuns | undefined, runs: ThreadRuns | undefined): ThreadRuns | null {
  if (runs) return runs
  if (!defaults) return null
  const harness = picks.harness ?? defaults.harness
  const same = harness === defaults.harness
  return { harness, model: picks.model ?? (same ? defaults.model : null), effort: picks.effort ?? (same ? defaults.effort : "") }
}

/**
 * The chip on the thread's box (`tool`: its place in the row's tools): the harness's icon, the model and the effort,
 * each its own press that opens the picker aimed at it (`onOpen`, RunsPanel, which the thread shows). `runs`: what the
 * started thread's next answer runs on (SideThread.runs).
 */
export function ThreadPicker({ chat, tool, picks, runs, onOpen, buttonRef }: { chat: ThreadChat; tool: number; picks: ThreadPicks; runs?: ThreadRuns; onOpen: (aim: RunsAim, from: HTMLElement) => void; buttonRef?: Ref<HTMLButtonElement> }) {
  const defaults = useThreadDefaults(chat).data
  const name = useModelName()
  const now = effective(picks, defaults, runs)
  const words = now ? runsWords(now, name) : "Default"
  const cli = now?.harness ?? "claude"
  const Icon = ICON[cli]
  const fold = useToolFold(tool)
  const label = useToolLabel(tool)
  const picked = isPicked(picks)
  const tone = picked ? "text-yard-200" : "text-zinc-400"
  const from = picked ? "" : " (Settings › Quick questions)"
  const effort = now ? EFFORT_LABEL[now.effort as Effort] : undefined
  return (
    <span data-testid="thread-picker" className={cx("inline-flex shrink-0 items-center", onRow(fold))}>
      <button
        ref={buttonRef}
        type="button"
        onClick={(e) => onOpen("harness", e.currentTarget)}
        aria-haspopup="dialog"
        aria-label={`Harness: ${AGENT_CLI_SHORT[cli]}${from}. Change it`}
        title={`Runs on ${AGENT_CLI_SHORT[cli]}${now ? `, ${words}` : ""}${from}. Change the harness`}
        className={cx(CHIP, "min-w-8 px-1.5", tone)}
      >
        <Icon className={cx("h-3.5 w-3.5 shrink-0", picked ? "text-yard-400" : "text-zinc-500")} aria-hidden />
      </button>
      <span className={cx("inline-flex min-w-0 items-center", labelFrom(label))}>
        <button type="button" onClick={(e) => onOpen("model", e.currentTarget)} aria-haspopup="dialog" aria-label={`Model: ${now ? name(now.harness, now.model) : "Default"}. Change it`} title="Change the model" className={cx(CHIP, "min-w-0 px-1", tone)}>
          <span className="min-w-0 truncate">{now ? name(now.harness, now.model) : "Default"}</span>
        </button>
        {effort && (
          <>
            <span aria-hidden className="text-xs text-zinc-600">·</span>
            <button type="button" onClick={(e) => onOpen("effort", e.currentTarget)} aria-haspopup="dialog" aria-label={`Effort: ${effort}. Change it`} title="Change the effort" className={cx(CHIP, "px-1", tone)}>
              {effort}
            </button>
          </>
        )}
      </span>
    </span>
  )
}

export const isPicked = (picks: AnyPicks) => Boolean(picks.harness || picks.model || picks.effort)

/** What the sheet shows as now: the thread's picks over the chat's defaults. */
export function useThreadRuns(chat: ThreadChat, picks: ThreadPicks, runs?: ThreadRuns) {
  return effective(picks, useThreadDefaults(chat).data, runs)
}

/** The chip's line in the box's More menu, while the row is too narrow for it. */
export function ThreadPickerLine({ chat, tool, picks, runs, onOpen }: { chat: ThreadChat; tool: number; picks: ThreadPicks; runs?: ThreadRuns; onOpen: () => void }) {
  const close = useCloseMore()
  const defaults = useThreadDefaults(chat).data
  const name = useModelName()
  const now = effective(picks, defaults, runs)
  return (
    <ComposerMenuItem
      data-testid="more-thread-picker"
      className={inMenu(useToolFold(tool))}
      icon={ICON[now?.harness ?? "claude"]}
      label="Harness, model and effort"
      detail={now ? `${AGENT_CLI_SHORT[now.harness]} · ${runsWords(now, name)}` : undefined}
      onClick={() => {
        close()
        onOpen()
      }}
    />
  )
}
