// The harness, model and effort picker that every chat's readout (ChatRuns.tsx) and every thread's chip
// (ThreadPicker.tsx) opens. Everything is on one screen, so a mouse gets anything in one click:
// - the harnesses are tabs along the top, and the open tab is the one the chat runs on;
// - each model is a row with its efforts as chips beside it. A chip picks that model at that effort, and the model's
//   name picks it at its default effort;
// - Default, at the top, clears the picks, so the chat follows Settings again.
// The readout's parts each open the panel aimed at what was pressed (`aim`): the harness tab, the model's row, or
// the effort chip that's on now. The focus starts there and it has a static ring. A long list (Cursor's) gets a
// filter field; the others don't need typing. Claude Code's older models and aliases wait behind one "More models"
// press, so its latest ones (and the one on now) fit without scrolling. A pick closes the panel.
// Opened from a part (`anchor`), it's a popover beside that part, with what was pressed lined up over it, so the mouse
// barely moves. A phone, a part with no room around it, and the More menu's line get the sheet instead.
// The arrow keys move through it as a grid: ←/→ along a row (the tabs, a model's name and its chips), ↑/↓ between rows.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { Check, ChevronDown, Search, Undo2 } from "lucide-react"
import { DismissButton, Modal } from "./Modal"
import { Popover } from "./Popover"
import { Loading } from "./Loading"
import { cx } from "./ui"
import { HARNESS_ICON, isPicked, runsWords, useModelName, type AnyPicks, type RunsOn } from "./ThreadPicker"
import { useCodexModels, useCursorModels, useHarnessTargets, useModelCatalog } from "../lib/queries"
import { useManagers } from "../lib/plugins"
import { harnessModelTargets } from "../../../shared/harnessPicks"
import { searchWords } from "../../../shared/runTargetSearch"
import { AGENT_CLI_LABEL, AGENT_CLI_SHORT, isManagerCli, type AgentCli } from "../../../shared/agentCli"
import { EFFORT_LABEL, MODEL_GROUP_LABEL } from "../../../shared/models"
import { THIS_COMPUTER } from "../../../shared/machines"
import { EFFORTS, type Effort } from "../../../shared/types"
import type { HarnessDefaults } from "../../../shared/harnessDefaults"
import type { RunTarget } from "../../../shared/runTargets"

/** Which part of the readout was pressed: the panel opens aimed at it. */
export type RunsAim = "harness" | "model" | "effort"

/** What else the panel can be for than a thread's picks (a chat's own, a task's): ChatRuns.tsx. */
export interface PickerOptions {
  /** The harnesses it lists, already filtered to the ones the owner added (lib/plugins.ts). Default: a chat's (useManagers). */
  clis?: readonly AgentCli[]
  /** Its title: "Thread runs on". */
  heading?: string
  /** What its Default row follows: "Settings › Quick questions". */
  defaultDetail?: string
  /** Where the harnesses' availability is checked: Box Yard's own computer by default. */
  where?: { projectId: string | null; runsOn: string | null }
  /** Settings' saved model and effort per harness, said under each harness's Default model row; none by default. */
  defaults?: HarnessDefaults
  /** Why a harness can't be picked now (a task mid-turn can't move to another harness), or null. */
  blocked?: (t: RunTarget) => string | null
  /** The efforts a pick may name. Threads and the managers take the five; a task's Codex takes Ultra too. */
  efforts?: readonly Effort[]
}

const NO_DEFAULTS: HarnessDefaults = {
  claude: { model: "", effort: null },
  codex: { model: "", effort: null },
  cursor: { model: "", effort: null },
  opencode: { model: "", effort: null },
}

/** A chip's word; its title says the whole of it ("Extra high effort"). */
const EFFORT_CHIP: Record<Effort, string> = { low: "Low", medium: "Med", high: "High", xhigh: "XHigh", max: "Max", ultra: "Ultra" }

/** Past this many models a tab gets a filter field: Cursor's list (dozens, effort in each id), or any very long one. */
const FILTER_FROM = 9
const FILTER_ANY_FROM = 21

interface ModelRow {
  /** null: the harness's own default (Settings' model for it). */
  model: string | null
  label: string
  note: string | null
  group: string | null
  efforts: Effort[]
}

const ROW_BUTTON =
  "flex min-h-11 items-center gap-2 rounded-md px-2 text-left text-sm focus-visible:ring-2 focus-visible:ring-yard-500/60 focus-visible:outline-none pointer-fine:min-h-9"
const CHIP =
  "inline-flex h-11 min-w-11 items-center justify-center rounded-md border px-2 text-xs whitespace-nowrap focus-visible:ring-2 focus-visible:ring-yard-500/60 focus-visible:outline-none pointer-fine:h-7 pointer-fine:min-w-10"
const AIMED = "ring-1 ring-yard-500/70"

/** A popover needs this much room above or below its part, and a screen this wide; else it's the sheet. */
const POPOVER_ROOM = 300
const POPOVER_FROM_WIDTH = 480

/** Whether the panel can be a popover beside `el`: it's on screen, on a screen wide enough, with room around it. */
function popoverFits(el: HTMLElement | null | undefined): boolean {
  if (!el || !el.isConnected || !(el.checkVisibility?.() ?? true)) return false
  const r = el.getBoundingClientRect()
  const vw = document.documentElement.clientWidth || window.innerWidth
  return vw >= POPOVER_FROM_WIDTH && Math.max(r.top, window.innerHeight - r.bottom) - 12 >= POPOVER_ROOM
}

/** The presses along one row of the grid (`data-nav`): a row's buttons, or the row itself when it's one. */
const navItems = (row: Element): HTMLElement[] =>
  row.matches("button") ? (row.matches(":disabled") ? [] : [row as HTMLElement]) : [...row.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)")]

export function RunsPanel({
  picks,
  now,
  onPick,
  onClose,
  returnFocus,
  anchor,
  aim,
  options: o = {},
}: {
  picks: AnyPicks
  now: RunsOn | null
  onPick: (picks: AnyPicks) => void
  onClose: () => void
  returnFocus: () => HTMLElement | null
  /** The part that was pressed: the panel opens beside it, if there's room. */
  anchor?: () => HTMLElement | null
  aim?: RunsAim
  options?: PickerOptions
}) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  // Decided once, as it opens: a popover by the part, or the sheet.
  const [popover] = useState(() => popoverFits(anchor?.()))
  // A popover can't take the focus until it's placed; the sheet can at once.
  const [shown, setShown] = useState(!popover)
  // Where the aimed press sits in the popover, from its left edge: it goes over the part that was pressed.
  const aimX = useRef<{ x: number; centre: boolean } | null>(null)
  // A thread's and a chat's: Claude Code and Codex, as far as the owner added them (Settings › Plugins).
  const managers = useManagers(isManagerCli(picks.harness) ? picks.harness : null)
  const clisKey = (o.clis ?? managers).join()
  const clis = useMemo(() => clisKey.split(",").filter(Boolean) as AgentCli[], [clisKey])
  const harnesses = useHarnessTargets(o.where?.projectId ?? null, o.where ? o.where.runsOn : THIS_COMPUTER, true, "focus")
  const claude = useModelCatalog()
  const codex = useCodexModels()
  const cursor = useCursorModels(clis.includes("cursor"))
  const name = useModelName()
  const saved = o.defaults
  const allowed = o.efforts ?? EFFORTS
  const allowedKey = allowed.join()

  // Per harness: its tab (and why it can't be picked now), and its models with their efforts.
  const tabs = useMemo(() => {
    const available = harnesses.data?.filter((h) => clis.includes(h.value as AgentCli))
    if (!available) return null
    const all = harnessModelTargets(available, { defaults: saved ?? NO_DEFAULTS, claude: claude.data?.models, codex: codex.data?.models, cursor: cursor.data?.models ?? [] })
    const ok = (e: Effort) => allowedKey.split(",").includes(e)
    return all
      .filter((t) => !t.under)
      .map((root) => {
        const cli = root.value as AgentCli
        const models: ModelRow[] = all
          .filter((t) => t.under === root.token && !t.effort)
          .map((m) => ({ model: m.model ?? null, label: m.menuLabel ?? m.label, note: m.hint ?? null, group: m.group ?? null, efforts: all.filter((e) => e.under === m.token && e.effort).map((e) => e.effort!).filter(ok) }))
        // The harness's own default takes the efforts of the model it stands for (Settings' one, else its first).
        const stands = models.find((m) => m.model === (saved?.[cli].model || null)) ?? models[0]
        const own: ModelRow = { model: null, label: "Default model", note: saved ? root.detail : null, group: null, efforts: stands?.efforts ?? [] }
        return { cli, label: root.label, why: root.disabled ?? o.blocked?.(root) ?? null, models: [own, ...models] }
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [harnesses.data, clis, saved, o.blocked, allowedKey, claude.data?.models, codex.data?.models, cursor.data?.models])

  const [tab, setTab] = useState<AgentCli | null>(now?.harness ?? null)
  const open = tabs?.find((t) => t.cli === tab) ?? tabs?.find((t) => t.cli === now?.harness) ?? tabs?.[0]
  const [query, setQuery] = useState("")
  const words = useMemo(() => searchWords(query), [query])
  const [more, setMore] = useState(false)
  // The first rows: the harness's default, its latest models (all of them, where it has no groups), and the one on now.
  const nowModel = open && now && open.cli === now.harness ? (now.model ?? null) : undefined
  const first = useMemo(() => {
    if (!open) return []
    const grouped = open.models.some((m) => m.group)
    return open.models.filter((m) => !grouped || m.model === null || m.group === MODEL_GROUP_LABEL.latest || m.model === nowModel)
  }, [open, nowModel])
  const hidden = (open?.models.length ?? 0) - first.length
  const long = more || hidden === 0 ? (open?.models.length ?? 0) : first.length
  const filters = long >= FILTER_ANY_FROM || (long >= FILTER_FROM && (open?.cli === "cursor" || open?.cli === "opencode"))
  const rows = useMemo(() => {
    if (!open) return []
    if (words.length) return open.models.filter((m) => m.model !== null && words.every((w) => `${m.label} ${m.model}`.toLowerCase().includes(w)))
    return more ? open.models : first
  }, [open, words, more, first])

  // What's on now, on the open tab: its model's row and its effort's chip.
  const onHere = open && now && open.cli === now.harness
  const isNowRow = (m: ModelRow) => Boolean(onHere && (m.model ?? null) === (now!.model ?? null))
  const nowRowIndex = rows.findIndex(isNowRow)
  const [aimed, setAimed] = useState<RunsAim | null>(aim ?? null)

  // Aimed: the focus starts on what was pressed, once the lists are in (a static ring marks it for a mouse).
  const aimedOnce = useRef(false)
  const [, setLinedUp] = useState(false)
  useEffect(() => {
    if (aimedOnce.current || !tabs || !shown) return
    aimedOnce.current = true
    const target = panel.current?.querySelector<HTMLElement>(`[data-aim="${aim ?? "model"}"]`) ?? panel.current?.querySelector<HTMLElement>('[data-aim="model"]')
    const card = panel.current?.parentElement
    if (popover && target && card) {
      // An effort chip goes centred over the effort pressed; a tab or a model's name starts where its part starts.
      const t = target.getBoundingClientRect()
      const c = card.getBoundingClientRect()
      const centre = aim === "effort" && target.dataset.aim === "effort"
      aimX.current = { x: (centre ? t.left + t.width / 2 : t.left) - c.left, centre }
      setLinedUp(true)
    }
    target?.focus({ preventScroll: true })
    target?.scrollIntoView?.({ block: "nearest" })
  }, [tabs, aim, shown, popover])

  const blocked = open?.why ?? null
  const pick = (m: ModelRow, effort: Effort | null) => {
    if (!open || blocked) return
    onPick({ harness: open.cli, model: m.model, effort })
  }
  const reset = () => onPick({ harness: null, model: null, effort: null })

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && query) {
      e.preventDefault()
      e.stopPropagation()
      setQuery("")
      return
    }
    if (!e.key.startsWith("Arrow") || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
    const at = e.target as HTMLElement
    const row = at.closest("[data-nav]")
    if (!row || !panel.current?.contains(row)) return
    // In the filter field ←/→ move the caret.
    if (at.tagName === "INPUT" && e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    const items = navItems(row)
    const i = items.indexOf(at)
    let next: HTMLElement | undefined
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") next = items[i + (e.key === "ArrowLeft" ? -1 : 1)]
    else {
      // The row above or below that has a press, at the same place along it (or its last).
      const rows = [...panel.current.querySelectorAll("[data-nav]")].filter((r) => navItems(r).length)
      const there = rows[rows.indexOf(row) + (e.key === "ArrowUp" ? -1 : 1)]
      const along = there ? navItems(there) : []
      next = along[Math.min(Math.max(i, 0), along.length - 1)]
    }
    if (!next) return
    e.preventDefault()
    next.focus()
    next.scrollIntoView?.({ block: "nearest" })
  }

  const heading = o.heading ?? "Thread runs on"
  let lastGroup: string | null = null
  const body = (
    <div ref={panel} data-testid="runs-panel" data-popover={popover || undefined} className={cx("flex min-h-0 flex-1 flex-col", popover && "max-h-[36rem]")}>
      <div className="flex min-h-11 shrink-0 items-center gap-1 pr-1.5 pl-3.5">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium text-zinc-100">{heading}</h2>
        <DismissButton kind="close" onClick={onClose} />
      </div>
      <div data-nav className="shrink-0 px-2 pb-2">
        <button
          type="button"
          data-testid="runs-default"
          onClick={reset}
          className={cx(ROW_BUTTON, "w-full", isPicked(picks) ? "text-zinc-200 hover:bg-zinc-800" : "bg-zinc-800/70 text-yard-200")}
        >
          <Undo2 className={cx("h-4 w-4 shrink-0", isPicked(picks) ? "text-zinc-500" : "text-yard-400")} aria-hidden />
          <span className="flex min-w-0 flex-1 flex-col py-1">
            <span>Default</span>
            <span className="min-w-0 truncate text-xs text-zinc-500">{o.defaultDetail ?? "Settings › Quick questions"}</span>
          </span>
          {!isPicked(picks) && <Check className="h-4 w-4 shrink-0 text-yard-400" aria-label="(on now)" />}
        </button>
      </div>
      {!tabs ? (
        harnesses.isError ? (
          <p role="alert" className="px-4 py-3 text-sm text-amber-300">Couldn't check which harnesses are logged in.</p>
        ) : (
          <Loading kind="rows" label="Checking the harnesses" className="px-3 py-3" />
        )
      ) : (
        <>
          {tabs.length > 1 && (
            <div role="tablist" aria-label="Harness" data-nav className="flex shrink-0 gap-1 overflow-x-auto border-t border-zinc-800/80 px-2 pt-2">
              {tabs.map((t) => {
                const Icon = HARNESS_ICON[t.cli]
                const on = t.cli === open?.cli
                const current = t.cli === now?.harness
                return (
                  <button
                    key={t.cli}
                    type="button"
                    role="tab"
                    id={`${id}-tab-${t.cli}`}
                    aria-selected={on}
                    aria-controls={`${id}-models`}
                    data-aim={current ? "harness" : undefined}
                    title={t.why ? `${t.label}: ${t.why}` : current ? `${t.label} (on now)` : t.label}
                    onClick={() => {
                      setTab(t.cli)
                      setQuery("")
                      setMore(false)
                      setAimed(null)
                    }}
                    className={cx(
                      "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-t-md border-b-2 px-3 text-sm whitespace-nowrap focus-visible:ring-2 focus-visible:ring-yard-500/60 focus-visible:outline-none pointer-fine:min-h-9",
                      on ? "border-yard-400 text-zinc-50" : "border-transparent text-zinc-400 hover:text-zinc-100",
                      t.why && "opacity-60",
                      current && aimed === "harness" && AIMED,
                    )}
                  >
                    <Icon className={cx("h-4 w-4 shrink-0", current ? "text-yard-400" : "text-zinc-500")} aria-hidden />
                    {AGENT_CLI_SHORT[t.cli]}
                    {current && <span className="sr-only"> (on now)</span>}
                  </button>
                )
              })}
            </div>
          )}
          {blocked && <p className="shrink-0 px-4 pt-2 text-xs text-amber-300/80">{blocked}</p>}
          {filters && (
            <label data-nav className="mx-2 mt-2 flex min-h-11 shrink-0 items-center gap-2 rounded-lg border border-control bg-zinc-900 px-2.5 focus-within:border-yard-500 focus-within:ring-1 focus-within:ring-yard-500 pointer-fine:min-h-9">
              <Search className="h-4 w-4 shrink-0 text-zinc-500" aria-hidden />
              <input
                type="text"
                aria-label={`Filter ${open?.label ?? ""} models`}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={`Filter ${open?.label ?? ""} models`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="min-w-0 flex-1 bg-transparent py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-none! sm:text-sm"
              />
            </label>
          )}
          <div
            id={`${id}-models`}
            role={tabs.length > 1 ? "tabpanel" : undefined}
            aria-labelledby={tabs.length > 1 && open ? `${id}-tab-${open.cli}` : undefined}
            className={cx("scroll-thin min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 py-1.5", tabs.length < 2 && "border-t border-zinc-800/80")}
          >
            {!rows.length && <p role="status" className="px-3 py-2 text-sm text-zinc-400">No models match “{query.trim()}”.</p>}
            {rows.map((m, i) => {
              const here = isNowRow(m)
              const heading = m.group && m.group !== lastGroup ? m.group : null
              lastGroup = m.group ?? lastGroup
              const nowEffort = here ? (now!.effort as Effort) : null
              const modelAimed = here && aimed === "model"
              return (
                <div key={m.model ?? "default"}>
                  {heading && <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{heading}</div>}
                  <div
                    role="group"
                    aria-label={m.label}
                    data-testid="runs-model"
                    data-model={m.model ?? ""}
                    data-nav
                    className={cx("flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-1 py-0.5", here && "bg-zinc-800/70")}
                  >
                    <button
                      type="button"
                      data-aim={here ? "model" : i === 0 && nowRowIndex < 0 ? "model" : undefined}
                      disabled={Boolean(blocked)}
                      onClick={() => pick(m, null)}
                      title={`${m.label}${m.efforts.length ? ", its default effort" : ""}`}
                      className={cx(ROW_BUTTON, "min-w-0 flex-1 basis-40 disabled:cursor-not-allowed disabled:opacity-50", here ? "text-yard-200" : "text-zinc-200 hover:bg-zinc-800", modelAimed && AIMED)}
                    >
                      <span className="flex min-w-0 flex-1 flex-col py-1">
                        <span className="min-w-0 truncate">{m.label}</span>
                        {m.note && <span className="min-w-0 truncate text-xs text-zinc-500">{m.note}</span>}
                      </span>
                      {here && <Check className="h-4 w-4 shrink-0 text-yard-400" aria-label="(on now)" />}
                    </button>
                    {m.efforts.length > 0 && (
                      <div role="group" aria-label={`${m.label} efforts`} className="flex shrink-0 flex-wrap gap-1 pr-1">
                        {m.efforts.map((e) => {
                          const on = nowEffort === e
                          return (
                            <button
                              key={e}
                              type="button"
                              data-aim={on ? "effort" : undefined}
                              aria-pressed={on}
                              aria-label={`${m.label}, ${EFFORT_LABEL[e]} effort`}
                              title={`${m.label} · ${EFFORT_LABEL[e]} effort`}
                              disabled={Boolean(blocked)}
                              onClick={() => pick(m, e)}
                              className={cx(
                                CHIP,
                                "disabled:cursor-not-allowed disabled:opacity-50",
                                on ? "border-yard-500/70 bg-yard-500/15 text-yard-200" : "border-zinc-700/80 text-zinc-400 hover:border-zinc-500 hover:text-zinc-100",
                                on && aimed === "effort" && AIMED,
                              )}
                            >
                              {EFFORT_CHIP[e]}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
            {hidden > 0 && !more && !words.length && (
              <button
                type="button"
                data-nav
                data-testid="runs-more"
                onClick={() => setMore(true)}
                className={cx(ROW_BUTTON, "mt-1 w-full text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100")}
              >
                <ChevronDown className="h-4 w-4 shrink-0" aria-hidden />
                More models ({hidden})
              </button>
            )}
          </div>
        </>
      )}
      <div className="flex min-h-8 shrink-0 items-center gap-3 border-t border-zinc-800/80 px-4 py-1.5 text-[11px] text-zinc-500">
        <span className="min-w-0 flex-1 truncate">{now ? `Now: ${AGENT_CLI_LABEL[now.harness]} · ${runsWords(now, name)}` : null}</span>
        <span aria-hidden className="shrink-0 pointer-coarse:hidden">A model, or one of its efforts · esc {query ? "clear" : "close"}</span>
      </div>
    </div>
  )
  if (popover && anchor)
    return (
      <Popover
        anchor={anchor}
        label={heading}
        onClose={onClose}
        returnFocus={returnFocus}
        onShown={() => setShown(true)}
        onKeyDown={onKeyDown}
        want={POPOVER_ROOM}
        // Until the aimed press is found, the panel's left edge (past its padding) goes under the part's.
        left={(a) => (aimX.current ? (aimX.current.centre ? a.left + a.width / 2 : a.left) - aimX.current.x : a.left - 8)}
        className="@container/picker flex w-[min(32rem,calc(100vw-1rem))] flex-col overflow-hidden"
      >
        {body}
      </Popover>
    )
  return (
    <Modal
      label={heading}
      placement="picker"
      size="md"
      onClose={onClose}
      returnFocus={returnFocus}
      className="@container/picker max-h-[min(36rem,88dvh,100%)]! max-w-lg! max-sm:h-[min(36rem,88dvh)] [&_[data-dismiss]]:transition-none"
      bodyClassName="flex min-h-0 flex-1 flex-col"
      onKeyDown={onKeyDown}
    >
      {body}
    </Modal>
  )
}
