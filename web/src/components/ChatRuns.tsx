// What a chat runs on, on its composer's row: its harness, model and effort ("Claude · Opus 5.5 · High"), always there,
// before the running cost. Each part is its own press, and opens the picker every chat shares (RunsPanel.tsx) aimed at
// that part, so a mouse changes any of them in two clicks. A pick there is for that chat only:
// - the Coordinator's and a Captain's chat keep their own picks over Settings › Coordinator (server/chatRuns.ts);
//   Default goes back to Settings'. Their next turn runs there.
// - a task (or sub-task) pins its model and effort for its next turns on the harness it has; Default clears the pins,
//   so the project's or Settings' choice and routing apply again. Another harness continues the task there (its
//   Continue with another agent: same task, a new CLI session with a recap), only between turns.
// The words shorten as the box narrows (lib/composerRow.ts `runs`): the harness's name goes first, then the effort,
// then the model, down to the harness's icon; their titles and names always say all of it.
import { useCallback, useMemo, useRef, useState, type MouseEvent } from "react"
import { AGENT_CLI_LABEL, AGENT_CLI_SHORT, CODEX_EFFORTS, type AgentCli } from "../../../shared/agentCli"
import { EFFORT_LABEL } from "../../../shared/models"
import { modelName } from "../../../shared/modelName"
import { harnessDefaults } from "../../../shared/harnessDefaults"
import type { RunTarget } from "../../../shared/runTargets"
import type { Effort, Task, ThreadPicks } from "../../../shared/types"
import { useAgentSettings, useCaptainState, useChatPicks, useContinueTask, useCursorModels, useModels, useOrchestratorState, useTaskPins } from "../lib/queries"
import { useHarnesses, useManagers } from "../lib/plugins"
import { confirmDialog } from "../lib/confirm"
import { onRow } from "../lib/composerRow"
import { HARNESS_ICON, isPicked, type AnyPicks, type RunsOn } from "./ThreadPicker"
import { RunsPanel, type PickerOptions, type RunsAim } from "./RunsPanel"
import { cx } from "./ui"

/** Whose readout: the Coordinator's chat, a project's Captain's, or a task's. */
export type ChatRunsScope = { kind: "coordinator" } | { kind: "captain"; projectId: string } | { kind: "task"; task: Task }

/** A part of the readout, each its own press. */
type Part = "harness" | "model" | "effort"

export interface ChatRunsView {
  harness: AgentCli
  /** Each part's words: "Claude", "Opus 5.5", "High" (no effort: null; no model of its own: null, the harness names it). */
  words: { harness: string; model: string | null; effort: string | null }
  /** Its forms, shortest first: [model], [model, effort], [harness, model, effort]. One to three: a form that says no
   *  more than the one before (Cursor has no effort; Codex's default model is named by the harness) is left out. */
  forms: Part[][]
  /** What each form adds to the one before (its icon first), in the row's 44px buttons (lib/composerRow.ts `runs`). */
  slots: number[]
  /** Its tooltip and name: all of it, and where it comes from. */
  title: string
  /** The chat (or task) has a pick of its own, rather than its Default. */
  picked: boolean
}

/** A task rests between turns: only then can it move to another harness (TaskManager.continueTask). */
const RESTING: readonly string[] = ["idle", "failed", "pr_ready"]

/**
 * About how wide 12px Inter draws `text`, in px: narrow letters, wide ones and the rest. A little generous, so a form
 * that's said to fit does (the box's Chromium rounds glyph advances differently from a Mac's).
 */
function textPx(text: string): number {
  let px = 0
  for (const c of text) px += /[ilI.,:;'|!·\s1tfrj()]/.test(c) ? 3.6 : /[mwMWOGQDHN@%]/.test(c) ? 9.6 : /[A-Z0-9]/.test(c) ? 7.8 : 6.6
  return px
}

/** The icon's press (44px under a finger, as a lone button is), each word's press padding, a "·" between two words. */
const ICON_PX = 44
const PART_PX = 8
const DOT_PX = 8
/** An effort's press is 44px under a finger, however short its word. */
const EFFORT_MIN_PX = 44
const toSlots = (px: number) => Math.ceil(px / 44 / 0.25) * 0.25

function formPx(form: Part[], w: ChatRunsView["words"]): number {
  let px = ICON_PX
  if (form.includes("harness")) px += 4 + textPx(w.harness) + (form.includes("model") ? DOT_PX : 0)
  if (form.includes("model") && w.model) px += PART_PX + textPx(w.model)
  if (form.includes("effort") && w.effort) px += DOT_PX + Math.max(EFFORT_MIN_PX, PART_PX + textPx(w.effort))
  return px
}

function view(now: RunsOn, picked: boolean, from: string, name: (cli: AgentCli, id: string | null) => string): ChatRunsView {
  const model = now.model ? name(now.harness, now.model) : null
  const effort = EFFORT_LABEL[now.effort as Effort] ?? null
  const words = { harness: AGENT_CLI_SHORT[now.harness], model, effort }
  // No model of its own (Codex's default): the harness names it, once.
  const short: Part[] = model ? ["model"] : ["harness"]
  const mid: Part[] = effort ? [...short, "effort"] : short
  const full: Part[] = model ? ["harness", ...mid] : mid
  const forms = [short, mid, full].filter((f, i, all) => i === 0 || f.join() !== all[i - 1]!.join())
  const widths = forms.map((f) => Math.max(1, toSlots(formPx(f, words))))
  // Each longer form takes a little room more, even where two round alike: a step of none would never fold.
  const slots = widths.map((w, i) => (i === 0 ? Math.max(0, w - 1) : Math.max(0.25, w - widths[i - 1]!)))
  const all = [AGENT_CLI_LABEL[now.harness], model ?? "its default model", effort && `${effort} effort`].filter(Boolean).join(" · ")
  return { harness: now.harness, words, forms, slots, title: `Runs on ${all} (${from})`, picked }
}

/** A model's name for the readout: "Opus 5.5", "GPT-5.6 Sol", "its default model" when the harness picks its own. */
function useNamer() {
  const claude = useModels()
  const cursor = useCursorModels(false).data?.models
  return useCallback((cli: AgentCli, id: string | null) => (id ? modelName(id, cli, { claude, cursor }) : "its default model"), [claude, cursor])
}

/** What a task runs on next: its pins, else what its latest turn ran (or its first will ask for). */
function taskNow(task: Task): RunsOn {
  const turn = task.turnModel
  return { harness: task.agentCli, model: task.model ?? turn?.model ?? null, effort: task.effort ?? turn?.effort ?? "" }
}

function taskFrom(task: Task): string {
  if (task.model || task.effort) return task.routingRule ? `routed: ${task.routingRule}` : "picked for this task"
  return "Default: the project's or Settings' choice"
}

/** The readout's words for a scope, or null until what it runs on has loaded. */
export function useChatRunsView(scope: ChatRunsScope | null): ChatRunsView | null {
  const coordinator = useOrchestratorState({ enabled: scope?.kind === "coordinator" }).data?.runs
  const captain = useCaptainState(scope?.kind === "captain" ? scope.projectId : "", { enabled: scope?.kind === "captain" }).data?.runs
  const name = useNamer()
  const task = scope?.kind === "task" ? scope.task : null
  const taskKey = task ? `${task.agentCli}|${task.model}|${task.effort}|${task.turnModel?.model}|${task.turnModel?.effort}|${task.routingRule}` : ""
  return useMemo(() => {
    if (!scope) return null
    if (task) return view(taskNow(task), Boolean(task.model || task.effort), taskFrom(task), name)
    const runs = scope.kind === "coordinator" ? coordinator : captain
    if (!runs) return null
    const picked = isPicked(runs.picks)
    return view(runs.runs, picked, picked ? "picked for this chat" : `Default: Settings › ${scope.kind === "coordinator" ? "Coordinator" : "Captains"}`, name)
    // The task's other fields change all the time; only these say what it runs on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope?.kind, taskKey, coordinator, captain, name])
}

/** A part's press: 44px tall under a finger; 32px with a mouse. */
const PART =
  "inline-flex h-11 shrink-0 items-center justify-center gap-1 rounded-md text-xs whitespace-nowrap hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-yard-500/60 focus-visible:outline-none " +
  "pointer-fine:h-8"

/**
 * The readout on the composer's row. `widths`: from which box width each form shows (lib/composerRow.ts's plan).
 * Its icon (with the harness's name, when there's room), its model and its effort are each a press that opens the
 * picker aimed at that part. Until it has loaded it holds one button's space, so the row doesn't shift when it comes.
 */
export function ChatRunsButton({ scope, view, widths }: { scope: ChatRunsScope; view: ChatRunsView | null; widths: readonly number[] }) {
  const [aim, setAim] = useState<RunsAim | null>(null)
  const icon = useRef<HTMLButtonElement>(null)
  // The part that was pressed: the picker opens beside it, and the focus goes back to it.
  const opener = useRef<HTMLElement | null>(null)
  const anchor = useCallback(() => opener.current, [])
  const returnFocus = useCallback(() => ((opener.current?.checkVisibility?.() ?? true) ? opener.current : icon.current), [])
  const close = useCallback(() => setAim(null), [])
  if (!view) return <span aria-hidden data-testid="chat-runs-pending" className="h-11 w-11 shrink-0 pointer-fine:h-8 pointer-fine:w-8" />
  const Icon = HARNESS_ICON[view.harness]
  // From which width a part shows: the first form that has it.
  const from = (part: Part) => {
    const i = view.forms.findIndex((f) => f.includes(part))
    return i < 0 ? null : (widths[i] ?? null)
  }
  const tone = view.picked ? "text-yard-200" : "text-zinc-400"
  const { harness, model, effort } = view.words
  const dot = <span aria-hidden className="text-xs text-zinc-600">·</span>
  // A press on the part that opened the picker closes it (a press anywhere else closes it on its own).
  const open = (part: RunsAim) => (e: MouseEvent<HTMLButtonElement>) => {
    const again = aim === part && opener.current === e.currentTarget
    opener.current = e.currentTarget
    setAim(again ? null : part)
  }
  return (
    <>
      <span data-testid="chat-runs" title={view.title} className="inline-flex shrink-0 items-center pointer-fine:mr-1">
        <button
          ref={icon}
          type="button"
          data-testid="chat-runs-harness"
          aria-label={`${view.title}. Change the harness, model or effort`}
          aria-haspopup="dialog"
          aria-expanded={aim === "harness"}
          onClick={open("harness")}
          className={cx(PART, "min-w-11 px-1.5 pointer-fine:min-w-8", tone)}
        >
          <Icon className={cx("h-3.5 w-3.5 shrink-0", view.picked ? "text-yard-400" : "text-zinc-500")} aria-hidden />
          <span aria-hidden className={onRow(from("harness"))}>{harness}</span>
        </button>
        {model && (
          <span className={cx("inline-flex items-center", onRow(from("model")))}>
            {from("harness") !== null && <span className={onRow(from("harness"))}>{dot}</span>}
            <button type="button" data-testid="chat-runs-model" aria-label={`Model: ${model}. Change it`} aria-haspopup="dialog" aria-expanded={aim === "model"} onClick={open("model")} className={cx(PART, "px-1", tone)}>
              {model}
            </button>
          </span>
        )}
        {effort && (
          <span className={cx("inline-flex items-center", onRow(from("effort")))}>
            {dot}
            <button type="button" data-testid="chat-runs-effort" aria-label={`Effort: ${effort}. Change it`} aria-haspopup="dialog" aria-expanded={aim === "effort"} onClick={open("effort")} className={cx(PART, "px-1 pointer-coarse:min-w-11", tone)}>
              {effort}
            </button>
          </span>
        )}
      </span>
      {aim && <ChatRunsSheet key={aim} scope={scope} aim={aim} onClose={close} returnFocus={returnFocus} anchor={anchor} />}
    </>
  )
}

type SheetProps = { aim: RunsAim; onClose: () => void; returnFocus: () => HTMLElement | null; anchor: () => HTMLElement | null }

function ChatRunsSheet({ scope, ...rest }: { scope: ChatRunsScope } & SheetProps) {
  return scope.kind === "task" ? <TaskRunsSheet task={scope.task} {...rest} /> : <ManagerRunsSheet projectId={scope.kind === "captain" ? scope.projectId : null} {...rest} />
}

/** The Coordinator's (`projectId` null) or a Captain's: Default is Settings › Coordinator's. */
function ManagerRunsSheet({ projectId, aim, onClose, returnFocus, anchor }: { projectId: string | null } & SheetProps) {
  const coordinator = useOrchestratorState({ enabled: projectId === null }).data?.runs
  const captain = useCaptainState(projectId ?? "", { enabled: projectId !== null }).data?.runs
  const runs = projectId === null ? coordinator : captain
  const save = useChatPicks(projectId)
  const name = useNamer()
  const clis = useManagers(runs?.picks.harness)
  const who = projectId === null ? "Coordinator" : "Captain"
  const defaults = runs?.defaults
  const options = useMemo<PickerOptions>(
    () => ({
      clis,
      heading: `${who} runs on`,
      defaultDetail: `Settings › ${projectId === null ? "Coordinator" : "Captains"}${defaults ? `: ${AGENT_CLI_SHORT[defaults.harness]} · ${name(defaults.harness, defaults.model)}${defaults.effort ? ` · ${EFFORT_LABEL[defaults.effort as Effort] ?? defaults.effort}` : ""}` : ""}`,
    }),
    [clis, who, projectId, defaults, name],
  )
  return (
    <RunsPanel
      aim={aim}
      anchor={anchor}
      picks={runs?.picks ?? {}}
      now={runs?.runs ?? null}
      options={options}
      onClose={onClose}
      returnFocus={returnFocus}
      onPick={(p) => {
        onClose()
        save.mutate({ harness: p.harness ?? null, model: p.model ?? null, effort: p.effort ?? null } as ThreadPicks)
      }}
    />
  )
}

/**
 * A task's: its own harness's models and efforts pin its next turns; Default clears them. Another harness continues
 * the task there after a confirm, only while it rests between turns.
 */
function TaskRunsSheet({ task, aim, onClose, returnFocus, anchor }: { task: Task } & SheetProps) {
  const pins = useTaskPins()
  const continuation = useContinueTask()
  const clis = useHarnesses(task.agentCli)
  const settings = useAgentSettings().data?.settings
  const saved = useMemo(() => harnessDefaults(settings), [settings])
  const resting = RESTING.includes(task.status)
  const blocked = useCallback(
    (t: RunTarget) => (t.value === task.agentCli || resting ? null : task.status === "done" ? "Reopen the task to continue it on another harness" : "Another harness only between turns: wait for this one to end"),
    [task.agentCli, task.status, resting],
  )
  const options = useMemo<PickerOptions>(
    () => ({ clis, heading: "Task runs on", defaultDetail: `The project's or Settings' choice, on ${AGENT_CLI_SHORT[task.agentCli]}`, where: { projectId: task.projectId, runsOn: task.runsOn }, defaults: saved, blocked, efforts: CODEX_EFFORTS }),
    [clis, task.agentCli, task.projectId, task.runsOn, saved, blocked],
  )
  const picks: AnyPicks = task.model || task.effort ? { harness: task.agentCli, model: task.model, effort: task.effort } : {}
  const pick = async (p: AnyPicks) => {
    onClose()
    const harness = p.harness ?? task.agentCli
    if (harness === task.agentCli) return pins.mutate({ taskId: task.id, model: p.model ?? null, effort: p.effort ?? null })
    const ok = await confirmDialog({
      title: `Continue on ${AGENT_CLI_LABEL[harness]}?`,
      body: `It keeps this task's branch, workspace, runner and conversation, and starts a turn now in a new ${AGENT_CLI_LABEL[harness]} session with a recap of the task. Its model and effort pins on ${AGENT_CLI_LABEL[task.agentCli]} are cleared.`,
      confirmLabel: "Continue task",
    })
    if (ok) continuation.mutate({ taskId: task.id, agent: harness, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}) })
  }
  return <RunsPanel aim={aim} anchor={anchor} picks={picks} now={taskNow(task)} options={options} onClose={onClose} returnFocus={returnFocus} onPick={(p) => void pick(p)} />
}
