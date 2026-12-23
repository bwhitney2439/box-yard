import { AppLink } from "./ui"
// Hooks: automations on task events, or at set times (the "time" trigger). One panel serves a project's Hooks tab (the Captain's hooks) and the
// global section in Settings (the Coordinator's). A list with on/off switches and a "Recent runs" view as
// tabs, the templates not added yet below the list, and a centered editor Modal with a live preview of the prompt.
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { useSearchParams } from "wouter"
import { ChevronDown, ChevronRight, Clock, GitMerge, History, Pencil, Plus, Trash2, Webhook } from "lucide-react"
import {
  useCreateHook,
  useDeleteHook,
  useHookFromTemplate,
  useHookRuns,
  useHookTemplates,
  useHooks,
  useOwnerName,
  useProjects,
  useSettings,
  useTasks,
  useToggleHook,
  useUpdateHook,
} from "../lib/queries"
import {
  CRON_PRESETS,
  HOOK_LIST_FILTERS,
  RUN_FILTERS,
  actionHint,
  actionsFor,
  draftFromHook,
  draftFromTemplate,
  draftProblems,
  draftToInput,
  draftWarnings,
  emptyDraft,
  filterChips,
  filterHooks,
  filterRuns,
  filtersSummary,
  insertVariable,
  limitsSummary,
  parseRunFilter,
  previewVars,
  runCounts,
  templateHint,
  triggerHint,
  upcomingRuns,
  variableHint,
  withTrigger,
  type HookDraft,
  type HookListFilter,
} from "../lib/hookForm"
import {
  ACTION_INFO,
  HOOK_ACTIONS,
  HOOK_SOURCES,
  HOOK_TRIGGERS,
  HOOK_VARIABLES,
  TRIGGER_INFO,
  VARIABLE_INFO,
  cronProblem,
  hookSummary,
  renderHookTemplate,
  shortSha,
  sourceLabel,
  type Hook,
  type HookRun,
  type HookRunStatus,
  type HookTemplateView,
  type HookVariable,
  type HookWithLastRun,
} from "../../../shared/hooks"
import { Button, Chip, Empty, Field, FieldGroup, FormNote, Select, TOUCH_FIELD, TOUCH_SIZE, TimeAgo, cx, inputClass, useMinuteClock } from "./ui"
import { cronWhen, nextRunText } from "../lib/timeText"
import { Loading } from "./Loading"
import { Modal } from "./Modal"
import { SettingsField, SearchHighlight, useSettingsSearching } from "../lib/settingsSearch"
import { useDraft } from "../lib/settingsDraft"
import { confirmDialog } from "../lib/confirm"
import { toast } from "../lib/toast"

/**
 * The param a link opens the panel's view with: `?hooks=runs` for Recent runs. The view itself is the panel's own
 * state: the app's home keeps only the params it knows (appHref in lib/navigation.ts), so one written here is dropped.
 */
const VIEW_PARAM = "hooks"

/** A project's hooks (projectId), or the global ones (null). `intro: false` when the page already explains them (Settings). */
export function HooksPanel({ projectId, intro = true }: { projectId: string | null; intro?: boolean }) {
  const searching = useSettingsSearching()
  const scope = projectId ?? "global"
  const hooks = useHooks(scope)
  const runs = useHookRuns(scope)
  const templates = useHookTemplates()
  const fromTemplate = useHookFromTemplate()
  const [params] = useSearchParams()
  const [picked, setView] = useState<"list" | "runs">(() => (params.get(VIEW_PARAM) === "runs" ? "runs" : "list"))
  const [listFilter, setListFilter] = useState<HookListFilter>("all")
  const [editing, setEditing] = useState<{ hook: Hook | null; draft: HookDraft } | null>(null)
  const list = hooks.data ?? []
  // No hooks and no runs: there is nothing to switch between, so the tabs wait until there is.
  const tabbed = list.length > 0 || Boolean(runs.data?.length)
  const view = searching || (!tabbed && !hooks.isLoading && !runs.isLoading) ? "list" : picked
  // A handful of hooks needs no All/On/Off filter: the switches already show which are on.
  const filterable = list.length >= FILTER_FROM
  const shown = searching || !filterable ? list : filterHooks(list, listFilter)
  const toggle = useToggleHook(scope)
  // On/off switches: in Settings a draft until its Save; on a project's Hooks tab they save at once.
  const savedOn = Object.fromEntries(list.map((h) => [h.id, h.enabled]))
  const [on, setOn] = useDraft<Record<string, boolean>>(`hooks-${scope}`, "hooks", savedOn, async (draft) => {
    const saved = Object.fromEntries((hooks.data ?? []).map((h) => [h.id, h.enabled]))
    await Promise.all(Object.entries(draft).filter(([id, v]) => id in saved && saved[id] !== v).map(([id, enabled]) => toggle.mutateAsync({ id, enabled })))
  })
  const tabsId = useId()

  const addTemplate = (t: HookTemplateView) =>
    fromTemplate.mutate(
      { projectId, template: t.key },
      {
        onSuccess: (hook) => {
          toast.info(`Added "${hook.name}"`, "It's off until you switch it on.")
          setEditing({ hook, draft: draftFromHook(hook) })
        },
      },
    )

  // Only the templates not added yet: an added one is a row in the list, with its own Edit.
  const unused = hooks.isLoading ? [] : (templates.data ?? []).filter((t) => !list.some((h) => h.template === t.key))
  const templateCards = (
    <>
      {templates.isLoading && <Loading count={1} label="Loading hook templates" />}
      {unused.map((t) => (
        <SettingsField key={t.key} label={t.name} keywords="template automation"><TemplateCard template={t} busy={fromTemplate.isPending} onAdd={() => addTemplate(t)} /></SettingsField>
      ))}
    </>
  )

  // Without an intro beside it, New hook would have a row to itself: once there is a list it shares the tabs' row
  // (still a full-width first line on a phone).
  const besideTabs = !intro && list.length > 0
  const newHook = (className?: string) => (
    <SettingsField label="New hook" keywords="automations events triggers" className={className}><Button type="button" variant="primary" className={cx(TOUCH_SIZE, "w-full @lg:w-auto")} onClick={() => setEditing({ hook: null, draft: emptyDraft() })}>
      <Plus className="h-4 w-4" /> New hook
    </Button></SettingsField>
  )

  return (
    <section className="@container space-y-4" data-testid="hooks-panel">
      {!besideTabs && (
        <div className="flex flex-col gap-3 @lg:flex-row @lg:items-start @lg:justify-end">
          {intro && (
            <p className="min-w-0 flex-1 text-sm text-zinc-500">
              {projectId
                ? "Automations on this project's task events, run by its Captain. A hook sends a prompt to the task, the Captain or the Coordinator, or starts a task, when a task finishes, opens a PR, fails, needs you, or its PR merges, or at set times for recurring work."
                : "Global hooks run on every project's task events, or at set times. Project hooks are on each project's Hooks tab."}
            </p>
          )}
          {newHook()}
        </div>
      )}

      {/* No hooks yet: the templates are the way in, so they lead. With hooks, the list leads and they follow it. */}
      {!hooks.isLoading && list.length === 0 && templateCards}

      {tabbed && <div className="flex flex-wrap items-center gap-2">
        <Segmented
          label="Hooks views"
          id={tabsId}
          value={view}
          onChange={setView}
          options={[
            { key: "list", label: "Hooks", count: list.length, icon: Webhook },
            { key: "runs", label: "Recent runs", count: runs.data?.length, icon: History },
          ]}
        />
        {view === "list" && filterable && (
          <Segmented
            kind="filter"
            label="Show hooks"
            size="sm"
            value={listFilter}
            onChange={setListFilter}
            options={HOOK_LIST_FILTERS.map((f) => ({ key: f.key, label: f.label, count: filterHooks(list, f.key).length }))}
          />
        )}
        {besideTabs && newHook("order-first w-full @lg:order-none @lg:ml-auto @lg:w-auto")}
      </div>}

      {/* The tab's panel: the list with the templates left to add, or the runs. */}
      <div role={tabbed ? "tabpanel" : undefined} id={`${tabsId}-panel-${view}`} aria-labelledby={tabbed ? `${tabsId}-tab-${view}` : undefined} className="space-y-4">
      {view === "list" ? (
        hooks.isLoading ? <Loading count={2} label="Loading hooks" /> : list.length === 0 ? (
          <Empty icon={<Webhook className="h-8 w-8" />} title="No hooks yet">
            Add the merge template above, or a hook of your own. You can also ask the {projectId ? "Captain" : "Coordinator"}: "when a PR is ready, ask the agent to merge it", or "every weekday at 9, summarize the open PRs".
          </Empty>
        ) : shown.length === 0 ? (
          <p className="text-sm text-zinc-500">No hooks are {listFilter === "on" ? "on" : "off"}.</p>
        ) : (
          <ul className="space-y-3">
            {shown.map((h) => (
              <SettingsField as="li" key={h.id} label={h.name} keywords={`${h.trigger} ${h.action} automation`}><HookRow
                hook={h}
                enabled={on[h.id] ?? h.enabled}
                onEnabled={(enabled) => setOn((o) => ({ ...o, [h.id]: enabled }))}
                // The editor opens with the row's switch as it shows, saved or not.
                onEdit={() => setEditing({ hook: h, draft: draftFromHook({ ...h, enabled: on[h.id] ?? h.enabled }) })}
              /></SettingsField>
            ))}
          </ul>
        )
      ) : (
        <RunsView runs={runs.data ?? []} hooks={list} loading={runs.isLoading} />
      )}

      {view === "list" && list.length > 0 && templateCards}
      </div>

      {editing && <HookEditor projectId={projectId} hook={editing.hook} initial={editing.draft} templates={templates.data ?? []} onDone={() => setEditing(null)} />}
    </section>
  )
}

/** The All/On/Off filter shows from this many hooks. */
const FILTER_FROM = 5

/**
 * Small pills. "tabs" switch the view below them (Hooks, Recent runs). "filter" narrows a list, so it's a group of
 * pressed buttons, not tabs. They're buttons, not links: the panel can live inside the Settings dialog.
 *
 * Tabs are one stop in the Tab order: ← and → (Home, End) move between them, and the view follows. `id` names them
 * (`<id>-tab-<key>`) and the panel the selected one controls (`<id>-panel-<key>`), which the caller renders with
 * role="tabpanel". Only that panel is in the page, so only its tab points at one.
 */
function Segmented<K extends string>({
  label,
  value,
  onChange,
  options,
  size = "md",
  kind = "tabs",
  id,
}: {
  label: string
  value: K
  onChange: (k: K) => void
  options: { key: K; label: string; count?: number; icon?: typeof Webhook }[]
  size?: "sm" | "md"
  kind?: "tabs" | "filter"
  id?: string
}) {
  const tabs = kind === "tabs"
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = options.findIndex((o) => o.key === value)
    const to = e.key === "ArrowRight" ? (at + 1) % options.length : e.key === "ArrowLeft" ? (at - 1 + options.length) % options.length : e.key === "Home" ? 0 : e.key === "End" ? options.length - 1 : -1
    if (to < 0) return
    e.preventDefault()
    onChange(options[to]!.key)
    e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus()
  }
  return (
    <div role={tabs ? "tablist" : "group"} aria-label={label} onKeyDown={tabs ? onKeyDown : undefined} className="flex flex-wrap gap-1 rounded-lg bg-zinc-900/70 p-1">
      {options.map((o) => {
        const on = o.key === value
        const Icon = o.icon
        return (
          <button
            key={o.key}
            type="button"
            role={tabs ? "tab" : undefined}
            id={tabs && id ? `${id}-tab-${o.key}` : undefined}
            aria-controls={tabs && id && on ? `${id}-panel-${o.key}` : undefined}
            tabIndex={tabs && !on ? -1 : undefined}
            aria-selected={tabs ? on : undefined}
            aria-pressed={tabs ? undefined : on}
            onClick={() => onChange(o.key)}
            className={cx(
              "inline-flex min-h-11 items-center gap-1.5 rounded-md px-3 font-medium whitespace-nowrap transition pointer-fine:@lg:min-h-0",
              size === "sm" ? "py-1 text-xs" : "py-1.5 text-sm",
              on ? "bg-zinc-800 text-zinc-50 shadow-sm" : "text-zinc-400 hover:text-zinc-200",
            )}
          >
            {Icon && <Icon className="h-3.5 w-3.5" />}
            {o.label}
            {o.count !== undefined && <span className={cx("rounded-full px-1.5 text-[11px] tabular-nums", on ? "bg-yard-500/20 text-yard-300" : "bg-zinc-800 text-zinc-500")}>{o.count}</span>}
          </button>
        )
      })}
    </div>
  )
}

/** An on/off switch with a 44px touch target; compact only for a mouse in a wide `@container`. `label` is its accessible name. */
export function Switch({ checked, onChange, label, title = label, disabled }: { checked: boolean; onChange: (on: boolean) => void; label: string; title?: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="group grid h-11 w-12 shrink-0 place-items-center rounded-lg disabled:opacity-50 pointer-fine:@lg:h-7 pointer-fine:@lg:w-10"
    >
      <span className={cx("relative h-5 w-9 rounded-full transition", checked ? "bg-action" : "border border-control bg-zinc-800 group-hover:bg-zinc-700")}>
        <span className={cx("absolute top-0.5 h-4 w-4 rounded-full shadow transition-all", checked ? "left-[1.125rem] bg-on-action" : "left-0.5 bg-zinc-100")} />
      </span>
    </button>
  )
}

/** A template that isn't a hook yet. Adding it makes the hook, off, and opens it to edit. */
function TemplateCard({ template: t, busy, onAdd }: { template: HookTemplateView; busy: boolean; onAdd: () => void }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-merged/30 bg-merged/5 p-3 @lg:flex-row @lg:items-center @lg:p-4" data-testid="hook-template">
      <GitMerge className="hidden h-5 w-5 shrink-0 text-merged-fg @lg:block" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-zinc-100"><SearchHighlight text={t.name} /></span>
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-zinc-400 uppercase">Template</span>
        </div>
        <p className="mt-0.5 text-xs text-zinc-400"><SearchHighlight text={templateHint(t)} /></p>
      </div>
      <Button type="button" size="sm" variant="subtle" loading={busy} onClick={onAdd} title="Adds the hook switched off, and opens it to edit" className={cx(TOUCH_SIZE, "w-full @lg:w-auto")}>
        <Plus className="h-3.5 w-3.5" /> Add template
      </Button>
    </div>
  )
}

function HookRow({ hook: h, enabled, onEnabled, onEdit }: { hook: HookWithLastRun; enabled: boolean; onEnabled: (on: boolean) => void; onEdit: () => void }) {
  const remove = useDeleteHook()
  const projects = useProjects()
  const ownerName = useOwnerName()
  const projectName = (id: string) => projects.data?.find((p) => p.id === id)?.name
  const chips = filterChips(h.filters, projectName, ownerName)
  const last = h.lastRun
  return (
    // Row 1: switch, name, Edit and Delete. Everything else gets the card's full width below (beside the switch once there's room).
    <div
      id={h.id}
      className={cx("grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 rounded-xl border bg-zinc-900/40 p-3 @lg:gap-x-3 @lg:p-4", enabled ? "border-zinc-800/80" : "border-zinc-900")}
      data-testid="hook-row"
    >
      <div className="-ml-1">
        <Switch checked={enabled} onChange={onEnabled} label={enabled ? `Turn off ${h.name}` : `Turn on ${h.name}`} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <button
          type="button"
          onClick={onEdit}
          className={cx("line-clamp-2 min-w-0 text-left font-medium break-words hover:underline", enabled ? "text-zinc-100" : "text-zinc-400")}
        >
          <SearchHighlight text={h.name} />
        </button>
        {enabled !== h.enabled && <span className="rounded bg-amber-500/15 px-1.5 py-px text-[11px] whitespace-nowrap text-amber-300">Save to apply</span>}
      </div>
      <div className="-mr-1 flex shrink-0 items-center">
        <Button type="button" size="sm" variant="ghost" className={TOUCH_SIZE} onClick={onEdit} title="Edit hook" aria-label={`Edit ${h.name}`}>
          <Pencil className="h-3.5 w-3.5" />
          <span className="hidden @lg:inline">Edit</span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={TOUCH_SIZE}
          title="Delete hook"
          aria-label={`Delete ${h.name}`}
          onClick={() =>
            void confirmDialog({ title: "Delete hook?", body: `Delete "${h.name}"? Its past runs stay in Recent runs.`, confirmLabel: "Delete hook", danger: true }).then((ok) => ok && remove.mutate(h.id))
          }
        >
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
      </div>
      <div className="col-span-full mt-1 min-w-0 @lg:col-span-2 @lg:col-start-2 @lg:mt-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-400">
          <span className="text-zinc-300"><SearchHighlight text={hookSummary(h)} /></span>
          {h.action === "create_task" && h.taskTitle && <span className="text-zinc-500">“{h.taskTitle}”</span>}
        </div>
        {chips.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {chips.map((c) => (
              <span key={c} className="max-w-full truncate rounded-md bg-zinc-800/80 px-1.5 py-0.5 text-[11px] text-zinc-400">
                {c}
              </span>
            ))}
          </div>
        )}
        {h.trigger === "time" && h.cron && <TimeLine hook={h} enabled={enabled} />}
        <p className="mt-1.5 line-clamp-2 text-xs wrap-anywhere text-zinc-500"><SearchHighlight text={h.prompt} /></p>
        <div className="mt-1.5 text-[11px] text-zinc-500">
          {last ? (
            <>
              <RunPill status={last.status} /> <TimeAgo ts={last.createdAt} />
              {last.taskId && (
                <>
                  {" "}on{" "}
                  <AppLink href={`/tasks/${last.taskId}`} className="text-sky-400 hover:underline">
                    {last.taskTitle ?? last.taskId}
                  </AppLink>
                </>
              )}
            </>
          ) : (
            <span>Hasn't fired yet · by {h.createdBy}</span>
          )}
        </div>
      </div>
    </div>
  )
}

const RUN_TONE: Record<HookRunStatus, string> = {
  fired: "bg-emerald-500/15 text-emerald-300",
  skipped: "bg-amber-500/15 text-amber-300",
  failed: "bg-red-500/15 text-red-300",
}

const RUN_LABEL: Record<HookRunStatus, string> = { fired: "Fired", skipped: "Skipped", failed: "Failed" }

function RunPill({ status }: { status: HookRunStatus }) {
  return <span className={cx("rounded px-1.5 py-0.5 text-[11px] font-medium", RUN_TONE[status])}>{RUN_LABEL[status]}</span>
}

function RunsView({ runs, hooks, loading }: { runs: HookRun[]; hooks: Hook[]; loading: boolean }) {
  const [params] = useSearchParams()
  const [status, setStatus] = useState(() => parseRunFilter(params.get("runs")))
  const [hookId, setHookId] = useState(() => params.get("hook"))
  const counts = runCounts(runs, hookId)
  const shown = filterRuns(runs, status, hookId)
  // Hooks that ran here, deleted ones included (by the name they had).
  const names = useMemo(() => {
    const m = new Map<string, string>()
    for (const r of runs) if (r.hookId) m.set(r.hookId, r.hookName)
    for (const h of hooks) m.set(h.id, h.name)
    return [...m]
  }, [runs, hooks])
  if (loading) return <Loading count={2} label="Loading recent runs" />
  if (!runs.length)
    return (
      <Empty icon={<History className="h-8 w-8" />} title="No runs yet">
        Each time a hook matches a task event or its time comes, it's logged here: what it sent, and whether it fired, was held back by a guard, or failed.
      </Empty>
    )
  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2 @lg:flex-row @lg:flex-wrap @lg:items-center">
        <Segmented
          kind="filter"
          label="Run status"
          size="sm"
          value={status}
          onChange={setStatus}
          options={RUN_FILTERS.map((f) => ({ key: f.key, label: f.label, count: counts[f.key] }))}
        />
        {names.length > 1 && (
          <Select size="sm" className={cx(TOUCH_FIELD, "w-full @lg:w-56")} value={hookId ?? ""} onChange={(e) => setHookId(e.target.value || null)} aria-label="Filter by hook">
            <option value="">Every hook</option>
            {names.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </Select>
        )}
      </div>
      {shown.length === 0 ? (
        <p className="text-sm text-zinc-500">No runs match.</p>
      ) : (
        <ul className="divide-y divide-zinc-900 rounded-xl border border-zinc-800/80">
          {shown.slice(0, 100).map((r) => (
            <RunRow key={r.id} run={r} />
          ))}
        </ul>
      )}
    </div>
  )
}

function RunRow({ run: r }: { run: HookRun }) {
  const [open, setOpen] = useState(false)
  return (
    <li className="px-3 py-2.5" data-testid="hook-run">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <RunPill status={r.status} />
        <span className="min-w-0 truncate font-medium text-zinc-200">{r.hookName}</span>
        <span className="text-xs text-zinc-500">{TRIGGER_INFO[r.event]?.label ?? r.event}</span>
        <span className="ml-auto text-xs text-zinc-500">
          <TimeAgo ts={r.createdAt} />
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        {r.taskId && (
          <AppLink href={`/tasks/${r.taskId}`} className="min-w-0 truncate text-sky-400 hover:underline">
            {r.taskTitle ?? r.taskId}
          </AppLink>
        )}
        {r.headSha && <code className="rounded bg-zinc-800/80 px-1 text-[11px] text-zinc-400">{shortSha(r.headSha)}</code>}
        {r.targetTaskId && r.targetTaskId !== r.taskId && (
          <AppLink href={`/tasks/${r.targetTaskId}`} className="text-sky-400 hover:underline">
            → new task
          </AppLink>
        )}
      </div>
      <p className={cx("mt-1 text-xs wrap-anywhere", r.status === "failed" ? "text-red-300/90" : r.status === "skipped" ? "text-amber-200/80" : "text-zinc-400")}>{r.result}</p>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="mt-1 flex min-h-11 items-center gap-1 text-xs text-zinc-500 hover:text-zinc-300 pointer-fine:@lg:min-h-0">
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        {open ? "Hide" : "Show"} the prompt it {r.status === "fired" ? "sent" : "rendered"}
      </button>
      {open && <div className="mt-1 rounded-lg bg-zinc-950/60 px-3 py-2 text-xs whitespace-pre-wrap wrap-anywhere text-zinc-300">{r.prompt}</div>}
    </li>
  )
}

// ------------------------------------------------------------------ editor

/** The editor is wide from here (Tailwind's `@lg`): Preview and limits opens with it. */
const WIDE_EDITOR_REM = 32

function HookEditor({
  projectId,
  hook,
  initial,
  templates,
  onDone,
}: {
  projectId: string | null
  hook: Hook | null
  initial: HookDraft
  templates: HookTemplateView[]
  onDone: () => void
}) {
  const projects = useProjects()
  const tasks = useTasks()
  const ownerName = useOwnerName()
  const settings = useSettings()
  const defaultTz = settings.data?.defaultTimezone ?? "UTC"
  const create = useCreateHook()
  const update = useUpdateHook()
  const [d, setD] = useState(initial)
  const [filtersOpen, setFiltersOpen] = useState(() => draftToInput(initial, projectId).filters !== undefined && Object.keys(draftToInput(initial, projectId).filters).length > 0)
  const [sampleTask, setSampleTask] = useState("")
  const promptRef = useRef<HTMLTextAreaElement>(null)
  // Until the prompt has had the focus its cursor is at 0, which isn't where anyone put it: a variable goes at the end.
  const promptTouched = useRef(false)
  // Preview and limits: open where there's room, a closed row on a phone. A limit that stops the save keeps it open.
  const editorRef = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState(false)
  useLayoutEffect(() => {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    if ((editorRef.current?.clientWidth ?? 0) >= WIDE_EDITOR_REM * rem) setMore(true)
  }, [])
  // The variable whose chip has the focus or was tapped last: the line under the chips says what it stands for.
  const [hintVar, setHintVar] = useState<HookVariable | null>(null)
  // Nothing nags on open: the reason by the button is a quiet hint until a field was changed or left.
  const [blurred, setBlurred] = useState(false)
  const reasonId = useId()
  const nameId = useId()
  const set = <K extends keyof HookDraft>(key: K, value: HookDraft[K]) => setD((x) => ({ ...x, [key]: value }))
  const timed = d.trigger === "time"
  const problems = draftProblems(d, projectId)
  const warnings = draftWarnings(d)
  const failure = (create.error ?? update.error) as Error | null
  const dirty = JSON.stringify(d) !== JSON.stringify(initial)
  const project = projects.data?.find((p) => p.id === projectId)
  const input = draftToInput(d, projectId)
  const filterCount = Object.keys(input.filters).length
  const limitStops = draftProblems({ ...d, maxFiresPerTask: "1" }, projectId).length < problems.length
  const moreOpen = more || limitStops

  // Real tasks to preview with: this project's (or any, for a global hook), PRs first.
  const candidates = useMemo(
    () =>
      (tasks.data ?? [])
        .filter((t) => !projectId || t.projectId === projectId)
        .sort((a, b) => Number(Boolean(b.prUrl)) - Number(Boolean(a.prUrl)) || b.updatedAt - a.updatedAt)
        .slice(0, 30),
    [tasks.data, projectId],
  )
  const previewTask = timed ? null : (candidates.find((t) => t.id === sampleTask) ?? null)
  // A time hook fills in only {project}: its own, or the one its filter picks.
  const timeProject = projects.data?.find((p) => p.id === (projectId ?? d.projectFilter))?.name ?? ""
  const vars = timed ? { project: timeProject } : previewVars(previewTask, projects.data?.find((p) => p.id === previewTask?.projectId)?.name)
  const variables = timed ? HOOK_VARIABLES.filter((v) => v === "project") : HOOK_VARIABLES
  const timeTz = d.timezone.trim() || defaultTz
  const now = useMinuteClock()
  const nextTime = timed ? upcomingRuns(d.cron, timeTz, now, 1)[0] : undefined
  const rendered = renderHookTemplate(d.prompt, vars)

  const addVariable = (name: string) => {
    const el = promptRef.current
    const at = promptTouched.current ? el : null
    const { text, cursor } = insertVariable(d.prompt, name, at?.selectionStart ?? d.prompt.length, at?.selectionEnd ?? d.prompt.length)
    set("prompt", text)
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(cursor, cursor)
    })
  }

  const submit = () => {
    if (problems.length) return
    if (hook) update.mutate({ id: hook.id, ...input, projectId: undefined }, { onSuccess: onDone })
    else create.mutate(input, { onSuccess: onDone })
  }

  return (
    <Modal
      size="lg"
      title={hook ? "Edit hook" : "New hook"}
      description={projectId ? `For tasks in ${project?.name ?? "this project"}. The ${project?.name ?? "project"} Captain owns it.` : "Global: every project's tasks. The Coordinator owns it."}
      dirty={dirty}
      onClose={onDone}
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
      footer={
        <>
          <Button type="button" variant="ghost" className={TOUCH_SIZE} onClick={onDone}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" className={TOUCH_SIZE} disabled={problems.length > 0} loading={create.isPending || update.isPending} aria-describedby={problems.length ? reasonId : undefined}>
            {hook ? "Save hook" : "Create hook"}
          </Button>
          <FormNote
            id={reasonId}
            reason={problems[0]}
            quiet={!dirty && !blurred}
            failure={failure && `${hook ? "Couldn't save the hook" : "Couldn't create the hook"}: ${failure.message}`}
          />
        </>
      }
    >
      <div ref={editorRef} data-testid="hook-editor" className="@container space-y-5" onBlur={() => setBlurred(true)}>
        {!hook && templates.length > 0 && (
          <FieldGroup label="Start from">
            <div className="flex flex-wrap gap-1.5">
              <Chip on={d.template === null} onClick={() => setD(emptyDraft())}>
                Blank
              </Chip>
              {templates.map((t) => (
                <Chip key={t.key} on={d.template === t.key} onClick={() => setD(draftFromTemplate(t))}>
                  <GitMerge className="h-3.5 w-3.5" /> {t.name}
                </Chip>
              ))}
            </div>
          </FieldGroup>
        )}

        {d.template === "pr_merge" && (
          <p className="rounded-lg border border-merged/30 bg-merged/5 px-3 py-2 text-xs text-zinc-300">
            The Merge PR button's request: it goes out the button's way, so it's skipped while another merge of the PR is pending, and the Captain and Coordinator are told who asked. Edit the prompt to make it your own.
          </p>
        )}

        {/* The name and the switch share a row. Not Field: its <label> would take the switch in too. */}
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5">
          <label htmlFor={nameId} className="col-span-full block text-xs font-medium tracking-wide whitespace-nowrap text-zinc-400 uppercase">
            Name
          </label>
          <input id={nameId} autoFocus={!hook} className={cx(inputClass, TOUCH_FIELD)} value={d.name} onChange={(e) => set("name", e.target.value)} placeholder="Merge when ready" />
          {/* The switch names itself; the words beside it are the same ones, shorter on a 320px phone. */}
          <div className="flex items-center gap-1 text-sm whitespace-nowrap text-zinc-300">
            <Switch checked={d.enabled} onChange={(v) => set("enabled", v)} label={d.enabled ? "Hook is on" : "Hook is off"} title={d.enabled ? "Turn the hook off" : "Turn the hook on"} />
            <span aria-hidden className="@xs:hidden">
              {d.enabled ? "On" : "Off"}
            </span>
            <span aria-hidden className="hidden @xs:inline">
              {d.enabled ? "Hook is on" : "Hook is off"}
            </span>
          </div>
        </div>

        <div className="grid gap-4 @lg:grid-cols-2">
          <Field label="When" hint={triggerHint(d.trigger)}>
            <Select className={cx(TOUCH_FIELD, "w-full")} value={d.trigger} onChange={(e) => setD((x) => withTrigger(x, e.target.value as HookDraft["trigger"], projectId))}>
              {HOOK_TRIGGERS.map((t) => (
                <option key={t} value={t}>
                  {TRIGGER_INFO[t].label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Then" hint={actionHint(d.action)}>
            <Select className={cx(TOUCH_FIELD, "w-full")} value={d.action} onChange={(e) => set("action", e.target.value as HookDraft["action"])}>
              {actionsFor(d.trigger, HOOK_ACTIONS).map((a) => (
                <option key={a} value={a}>
                  {ACTION_INFO[a].label}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {timed && (
          <TimeFields
            d={d}
            set={set}
            now={now}
            defaultTz={defaultTz}
            projects={!projectId && (d.action === "message_captain" || d.action === "create_task") ? (projects.data ?? []) : null}
          />
        )}

        {!timed && <div className="rounded-xl border border-zinc-800/80">
          <button type="button" onClick={() => setFiltersOpen((v) => !v)} className="flex min-h-11 w-full flex-wrap items-center gap-x-2 px-3 py-2 text-left text-sm text-zinc-300 pointer-fine:@lg:min-h-0" aria-expanded={filtersOpen}>
            {filtersOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            Filters
            <span className="text-xs text-zinc-500">{filtersSummary(d, filterCount)}</span>
          </button>
          {filtersOpen && (
            <div className="space-y-4 border-t border-zinc-800/80 p-3">
              {!projectId && (
                <Field label="Project">
                  <Select className={cx(TOUCH_FIELD, "w-full")} value={d.projectFilter} onChange={(e) => set("projectFilter", e.target.value)}>
                    <option value="">Every project</option>
                    {projects.data?.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
              <div className="grid gap-4 @lg:grid-cols-2">
                <Field label="Title matches" hint="A regular expression, ignoring case.">
                  <input className={cx(inputClass, TOUCH_FIELD, "font-mono")} value={d.titleRegex} onChange={(e) => set("titleRegex", e.target.value)} placeholder="^(fix|feat)" />
                </Field>
                <Field label="Prompt matches">
                  <input className={cx(inputClass, TOUCH_FIELD, "font-mono")} value={d.promptRegex} onChange={(e) => set("promptRegex", e.target.value)} placeholder="deploy|release" />
                </Field>
              </div>
              <FieldGroup label="Started by" hint="None picked: anyone.">
                <div className="flex flex-wrap gap-1.5">
                  {HOOK_SOURCES.map((s) => (
                    <Chip key={s} on={d.sources.includes(s)} onClick={() => set("sources", d.sources.includes(s) ? d.sources.filter((x) => x !== s) : [...d.sources, s])}>
                      {sourceLabel(s, ownerName)}
                    </Chip>
                  ))}
                </div>
              </FieldGroup>
              <div className="grid gap-4 @lg:grid-cols-2">
                <Field label="PR has a label" hint="Any of these, comma-separated.">
                  <input className={cx(inputClass, TOUCH_FIELD)} value={d.labels} onChange={(e) => set("labels", e.target.value)} placeholder="automerge" />
                </Field>
                <Field label="Skip PRs labelled">
                  <input className={cx(inputClass, TOUCH_FIELD)} value={d.excludeLabels} onChange={(e) => set("excludeLabels", e.target.value)} placeholder="no-automerge" />
                </Field>
              </div>
              <div className="flex flex-col gap-2 text-sm text-zinc-300 @lg:flex-row @lg:flex-wrap @lg:gap-x-5">
                <Check checked={d.includeDrafts} onChange={(v) => set("includeDrafts", v)}>
                  Include draft PRs
                </Check>
                {d.trigger === "task.finished" && (
                  <Check checked={d.includeAgentWakes} onChange={(v) => set("includeAgentWakes", v)}>
                    Include turns another agent woke
                  </Check>
                )}
              </div>
            </div>
          )}
        </div>}

        {d.action === "create_task" && (
          <Field label="New task's title" hint={timed ? "Each run's task adds the time it was due." : "Variables work here too."}>
            <input className={cx(inputClass, TOUCH_FIELD)} value={d.taskTitle} onChange={(e) => set("taskTitle", e.target.value)} placeholder={timed ? "Nightly test run" : "Review {task_title}"} />
          </Field>
        )}

        {/* Focus going from a chip to the prompt keeps the chip's hint; leaving both, or typing, brings the general one back. */}
        <div className="space-y-1.5" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setHintVar(null)}>
          <span className="block text-xs font-medium tracking-wide whitespace-nowrap text-zinc-400 uppercase">Prompt</span>
          <div role="group" aria-label="Insert a variable" className="flex flex-wrap gap-1">
            {variables.map((v) => (
              <button
                key={v}
                type="button"
                title={VARIABLE_INFO[v]}
                aria-label={`Insert {${v}}`}
                onFocus={() => setHintVar(v)}
                onClick={() => {
                  setHintVar(v)
                  addVariable(v)
                }}
                className="min-h-11 rounded-md bg-zinc-800/80 px-2 font-mono text-[11px] text-zinc-300 hover:bg-zinc-700 pointer-fine:@lg:min-h-0 pointer-fine:@lg:px-1.5 pointer-fine:@lg:py-0.5"
              >
                {`{${v}}`}
              </button>
            ))}
          </div>
          <span aria-live="polite" className="block text-xs text-zinc-500">
            {hintVar ? variableHint(hintVar) : timed ? "Tap to insert. A time hook has no task, so only {project} is filled in." : "Tap to insert. PR variables are empty for tasks without a PR."}
          </span>
          <textarea
            ref={promptRef}
            aria-label="Prompt"
            onFocus={() => {
              promptTouched.current = true
            }}
            className={cx(inputClass, "min-h-32 font-mono text-[13px] leading-relaxed @lg:text-xs pointer-coarse:text-base")}
            rows={6}
            value={d.prompt}
            onChange={(e) => {
              setHintVar(null)
              set("prompt", e.target.value)
            }}
            placeholder={timed ? "Summarize the open PRs and anything waiting on me." : "Please merge {pr_url} once the checks pass."}
          />
          {warnings.map((w) => (
            <span key={w} className="block text-xs text-amber-300/90">
              {w}
            </span>
          ))}
        </div>

        <div className="rounded-xl border border-zinc-800/80">
          <button type="button" onClick={() => setMore(limitStops || !more)} className="flex min-h-11 w-full flex-wrap items-center gap-x-2 px-3 py-2 text-left text-sm text-zinc-300 pointer-fine:@lg:min-h-0" aria-expanded={moreOpen}>
            {moreOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            {timed ? "Preview" : "Preview and limits"}
            <span className="text-xs text-zinc-500">{timed ? (nextTime ? `next ${nextRunText(nextTime, timeTz, now)}` : "") : limitsSummary(d)}</span>
          </button>
          {moreOpen && (
            <div className="space-y-4 border-t border-zinc-800/80 p-3">
              <div className="space-y-2 rounded-lg bg-zinc-950/50 p-3" data-testid="hook-preview">
                <div className="flex flex-col gap-2 @lg:flex-row @lg:items-center">
                  <span className="text-xs font-medium tracking-wide text-zinc-400 uppercase">Preview</span>
                  {!timed && <Select size="sm" className={cx(TOUCH_FIELD, "w-full @lg:ml-auto @lg:w-64")} value={sampleTask} onChange={(e) => setSampleTask(e.target.value)} aria-label="Preview with">
                    <option value="">Sample values</option>
                    {candidates.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.prUrl ? "PR · " : ""}
                        {t.title}
                      </option>
                    ))}
                  </Select>}
                </div>
                {d.action === "create_task" && <div className="text-xs text-zinc-400">Task: <span className="text-zinc-200">{renderHookTemplate(d.taskTitle, vars) || "(no title)"}{timed && nextTime ? ` · ${new Date(nextTime).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: timeTz })}` : ""}</span></div>}
                <div className="text-[11px] font-semibold text-yard-400">Hook: {d.name.trim() || "(unnamed)"}</div>
                <div className="max-h-56 overflow-y-auto text-sm whitespace-pre-wrap wrap-anywhere text-zinc-200">{rendered || <span className="text-zinc-600">The prompt shows here with its variables filled in.</span>}</div>
                <p className="text-[11px] text-zinc-500">
                  {d.action === "send_to_task"
                    ? `The agent gets it as a message from the hook (not from ${ownerName}); its transcript labels it like this.`
                    : d.action === "create_task"
                      ? timed
                        ? "Each run starts a new task with this prompt, skipped while the last one is still going. A run with nothing to do can finish quietly."
                        : "The new task starts with this prompt."
                      : `The ${d.action === "message_captain" ? "Captain" : "Coordinator"} gets it as a message from the hook${timed ? " at each time" : ""}.`}{" "}
                  Every fire also goes to the Captain and the Coordinator as an update.
                </p>
              </div>

              {!timed && <div className="flex flex-col gap-3 text-sm text-zinc-300 @lg:flex-row @lg:flex-wrap @lg:items-center @lg:gap-x-6">
                <label className="flex items-center gap-2 whitespace-nowrap">
                  At most
                  <input type="number" min={1} max={50} className={cx(inputClass, TOUCH_FIELD, "max-w-20")} value={d.maxFiresPerTask} onChange={(e) => set("maxFiresPerTask", e.target.value)} />
                  fires per task
                </label>
                <Check checked={d.allowSelfTrigger} onChange={(v) => set("allowSelfTrigger", v)}>
                  Fire on its own turns too
                </Check>
              </div>}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="flex min-h-11 items-center gap-2 pointer-fine:@lg:min-h-0">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  )
}

/** Every IANA zone the browser knows, for the time zone field's suggestions. */
const TIME_ZONES: string[] = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? []

/**
 * A time hook's when: its cron (with one-click presets) and time zone, the cron in words and its next three runs.
 * `projects`: a global hook that messages a Captain or creates a task picks its project here (null: it needs none).
 */
function TimeFields({
  d,
  set,
  now,
  defaultTz,
  projects,
}: {
  d: HookDraft
  set: <K extends keyof HookDraft>(key: K, value: HookDraft[K]) => void
  now: number
  defaultTz: string
  projects: { id: string; name: string }[] | null
}) {
  const zonesId = useId()
  const tz = d.timezone.trim() || defaultTz
  const problem = cronProblem(d.cron)
  const runs = problem ? [] : upcomingRuns(d.cron, tz, now)
  return (
    <div className="space-y-3 rounded-xl border border-zinc-800/80 p-3" data-testid="hook-time">
      <div className="grid gap-4 @lg:grid-cols-2">
        <Field label="Cron" hint="Minute, hour, day of month, month, weekday.">
          <input className={cx(inputClass, TOUCH_FIELD, "font-mono")} value={d.cron} onChange={(e) => set("cron", e.target.value)} placeholder="0 9 * * 1-5" spellCheck={false} autoCapitalize="off" />
        </Field>
        <Field label="Time zone" hint={d.timezone.trim() ? undefined : `Box Yard's default: ${defaultTz}.`}>
          <input list={zonesId} className={cx(inputClass, TOUCH_FIELD)} value={d.timezone} onChange={(e) => set("timezone", e.target.value)} placeholder={defaultTz} spellCheck={false} autoCapitalize="off" />
          <datalist id={zonesId}>
            {TIME_ZONES.map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
        </Field>
      </div>
      <div role="group" aria-label="Common times" className="flex flex-wrap gap-1.5">
        {CRON_PRESETS.map((p) => (
          <Chip key={p.cron} on={d.cron.trim() === p.cron} onClick={() => set("cron", p.cron)}>
            {p.label}
          </Chip>
        ))}
      </div>
      <div aria-live="polite" className="rounded-lg bg-zinc-950/50 px-3 py-2 text-xs" data-testid="hook-next-runs">
        {problem ? (
          <span className="text-amber-300/90">{problem}</span>
        ) : (
          <>
            <div className="flex items-center gap-1.5 text-zinc-200">
              <Clock className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              {cronWhen(d.cron, tz)}
            </div>
            <ul className="mt-1.5 space-y-0.5 pl-5 text-zinc-400">
              {runs.map((ts) => (
                <li key={ts}>{nextRunText(ts, tz, now)}</li>
              ))}
            </ul>
          </>
        )}
      </div>
      {projects && (
        <Field label="Project" hint="The project whose Captain it messages, or where it starts the task.">
          <Select className={cx(TOUCH_FIELD, "w-full")} value={d.projectFilter} onChange={(e) => set("projectFilter", e.target.value)}>
            <option value="">Pick a project</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
    </div>
  )
}

/** A time hook's row line: "Every weekday at 9:00 AM Chicago · next Tomorrow 9:00 AM · in 7h", or "paused" when off. */
function TimeLine({ hook: h, enabled }: { hook: Hook; enabled: boolean }) {
  const settings = useSettings()
  const now = useMinuteClock()
  const tz = h.timezone ?? settings.data?.defaultTimezone ?? "UTC"
  const next = enabled ? (h.nextRunAt ?? upcomingRuns(h.cron ?? "", tz, now, 1)[0]) : undefined
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-zinc-400" data-testid="hook-time-line">
      <Clock className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
      <span className="text-zinc-300">{cronWhen(h.cron ?? "", tz)}</span>
      <span className="text-zinc-500">· {next ? `next ${nextRunText(next, tz, now)}` : "paused"}</span>
    </div>
  )
}
