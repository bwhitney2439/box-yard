// Pure helpers for the Hooks UI (components/Hooks.tsx): the editor's draft and its checks, the live preview's
// variables, and the list and run filters. The matching rules themselves are in shared/hooks.ts.
import {
  ACTION_INFO,
  HOOK_VARIABLES,
  PR_TRIGGERS,
  SAMPLE_HOOK_VARS,
  TIME_ACTIONS,
  TRIGGER_INFO,
  VARIABLE_INFO,
  hookProblems,
  sourceLabel,
  normalizeFilters,
  taskHookVars,
  unknownVariables,
  type Hook,
  type HookAction,
  type HookFields,
  type HookFilters,
  type HookRun,
  type HookRunStatus,
  type HookSource,
  type HookTemplate,
  type HookTemplateView,
  type HookTrigger,
  type HookVariable,
  type HookVars,
} from "../../../shared/hooks"
import { nextRuns } from "../../../shared/cron"
import type { Task } from "../../../shared/types"

/**
 * The form's own wording for a trigger, an action and a template. The shared text is also what the agents' tools say,
 * so it stays as it is; a reader of the form gets these shorter lines. Anything not listed shows the shared text.
 */
export const TRIGGER_HINT: Partial<Record<HookTrigger, string>> = {
  "task.finished":
    "The agent finished a turn and stopped: idle, PR ready or done. Turns that only another agent's message started, and that changed nothing, are skipped unless you include them in Filters.",
  "task.pr_ready": "A turn ended with an open PR. Fires once per commit; merged and closed PRs are skipped.",
  "task.needs_input": "The agent asked you a question and is waiting for your answer.",
  time: "At the times a cron gives, in a time zone. It messages the Captain or the Coordinator, or starts a task, with no task event behind it.",
}
export const ACTION_HINT: Partial<Record<HookAction, string>> = {
  send_to_task: "Send the prompt to the same task. Its agent picks up where it left off.",
}
export const TEMPLATE_HINT: Partial<Record<HookTemplate, string>> = {
  pr_merge: "Asks the agent to merge its PR once a turn ends with one open. Skips drafts and PRs labelled no-automerge.",
}

export const triggerHint = (t: HookTrigger) => TRIGGER_HINT[t] ?? TRIGGER_INFO[t].description
export const actionHint = (a: HookAction) => ACTION_HINT[a] ?? ACTION_INFO[a].description
export const templateHint = (t: Pick<HookTemplateView, "key" | "description">) => TEMPLATE_HINT[t.key] ?? t.description

/** "{pr_url}: pull request URL": what a variable chip stands for, under the chips. */
export function variableHint(v: HookVariable): string {
  const info = VARIABLE_INFO[v]
  return `{${v}}: ${info.charAt(0).toLowerCase()}${info.slice(1)}`
}

/**
 * The closed Filters row in a line: "every task · skips draft PRs and turns other agents woke". A skip the draft
 * includes again drops out of the sentence.
 */
export function filtersSummary(d: Pick<HookDraft, "trigger" | "includeDrafts" | "includeAgentWakes">, filterCount: number): string {
  const skips: string[] = []
  if (!d.includeDrafts) skips.push("draft PRs")
  if (d.trigger === "task.finished" && !d.includeAgentWakes) skips.push("turns other agents woke")
  const scope = filterCount ? `${filterCount} set` : "every task"
  return skips.length ? `${scope} · skips ${skips.join(" and ")}` : scope
}

/** The closed "Preview and limits" row in a line: "at most 3 fires per task · fires on its own turns too". */
export function limitsSummary(d: Pick<HookDraft, "maxFiresPerTask" | "allowSelfTrigger">): string {
  const max = d.maxFiresPerTask.trim()
  const fires = max === "1" ? "at most 1 fire per task" : `at most ${max || "…"} fires per task`
  return d.allowSelfTrigger ? `${fires} · fires on its own turns too` : fires
}

/** What POST /api/hooks takes (always with filters, from the editor). */
export type HookInput = HookFields & { filters: HookFilters }

/** The editor's state. Labels are comma-separated text; fires per task is the input's text. */
export interface HookDraft {
  name: string
  trigger: HookTrigger
  /** A time hook's cron and time zone ("" for the server's default zone). */
  cron: string
  timezone: string
  action: HookAction
  taskTitle: string
  prompt: string
  enabled: boolean
  allowSelfTrigger: boolean
  maxFiresPerTask: string
  /** Global hooks only: "" for every project. */
  projectFilter: string
  titleRegex: string
  promptRegex: string
  sources: HookSource[]
  labels: string
  excludeLabels: string
  includeDrafts: boolean
  includeAgentWakes: boolean
  template: HookTemplate | null
}

export const emptyDraft = (): HookDraft => ({
  name: "",
  trigger: "task.finished",
  cron: DEFAULT_CRON,
  timezone: "",
  action: "send_to_task",
  taskTitle: "",
  prompt: "",
  enabled: true,
  allowSelfTrigger: false,
  maxFiresPerTask: "3",
  projectFilter: "",
  titleRegex: "",
  promptRegex: "",
  sources: [],
  labels: "",
  excludeLabels: "",
  includeDrafts: false,
  includeAgentWakes: false,
  template: null,
})

const fromFilters = (f: HookFilters) => ({
  projectFilter: f.projectId ?? "",
  titleRegex: f.titleRegex ?? "",
  promptRegex: f.promptRegex ?? "",
  sources: f.sources ?? [],
  labels: (f.labels ?? []).join(", "),
  excludeLabels: (f.excludeLabels ?? []).join(", "),
  includeDrafts: Boolean(f.includeDrafts),
  includeAgentWakes: Boolean(f.includeAgentWakes),
})

export const draftFromHook = (h: Hook): HookDraft => ({
  name: h.name,
  trigger: h.trigger,
  cron: h.cron ?? DEFAULT_CRON,
  timezone: h.timezone ?? "",
  action: h.action,
  taskTitle: h.taskTitle ?? "",
  prompt: h.prompt,
  enabled: h.enabled,
  allowSelfTrigger: h.allowSelfTrigger,
  maxFiresPerTask: String(h.maxFiresPerTask),
  ...fromFilters(h.filters),
  template: h.template,
})

/** A template as a new hook's starting point. Like the server's one-click version, it starts off. */
export const draftFromTemplate = (t: HookTemplateView): HookDraft => ({
  ...emptyDraft(),
  name: t.name,
  trigger: t.trigger,
  action: t.action,
  prompt: t.prompt,
  enabled: false,
  maxFiresPerTask: String(t.maxFiresPerTask),
  ...fromFilters(t.filters),
  template: t.key,
})

/** "a, b,, a" → ["a", "b"]. */
export const splitLabels = (text: string) => [...new Set(text.split(",").map((l) => l.trim()).filter(Boolean))]

export function draftFilters(d: HookDraft, projectScoped: boolean): HookFilters {
  // A time hook has no task to match: only a global one's project counts.
  if (d.trigger === "time") return normalizeFilters({ projectId: projectScoped ? null : d.projectFilter || null })
  return normalizeFilters({
    projectId: projectScoped ? null : d.projectFilter || null,
    titleRegex: d.titleRegex,
    promptRegex: d.promptRegex,
    sources: d.sources,
    labels: splitLabels(d.labels),
    excludeLabels: splitLabels(d.excludeLabels),
    includeDrafts: d.includeDrafts,
    includeAgentWakes: d.includeAgentWakes,
  })
}

export function draftToInput(d: HookDraft, projectId: string | null): HookInput {
  const timed = d.trigger === "time"
  return {
    projectId,
    name: d.name.trim(),
    trigger: d.trigger,
    cron: timed ? d.cron.trim() : null,
    timezone: timed ? d.timezone.trim() || null : null,
    filters: draftFilters(d, Boolean(projectId)),
    action: d.action,
    taskTitle: d.action === "create_task" ? d.taskTitle.trim() || null : null,
    prompt: d.prompt.trim(),
    enabled: d.enabled,
    allowSelfTrigger: d.allowSelfTrigger,
    maxFiresPerTask: Number(d.maxFiresPerTask),
    // Kept so a hook made from the merge template takes the Merge PR button's path.
    template: d.template,
  }
}

/** What stops the draft from saving, as sentences. `projectId`: the hook's project, null for a global hook. */
export function draftProblems(d: HookDraft, projectId: string | null = null): string[] {
  const max = Number(d.maxFiresPerTask)
  const timed = d.trigger === "time"
  return hookProblems({
    name: d.name,
    prompt: d.prompt,
    trigger: d.trigger,
    action: d.action,
    taskTitle: d.taskTitle,
    projectId,
    cron: timed ? d.cron : null,
    timezone: timed ? d.timezone.trim() || null : null,
    filters: timed ? { projectId: d.projectFilter || null } : { titleRegex: d.titleRegex, promptRegex: d.promptRegex },
    maxFiresPerTask: timed ? undefined : d.maxFiresPerTask.trim() === "" ? NaN : max,
  })
}

/** A new time hook's cron: weekdays at 9:00. */
export const DEFAULT_CRON = "0 9 * * 1-5"

/** One-click crons for the time field. */
export const CRON_PRESETS = [
  { label: "Weekdays 9:00", cron: "0 9 * * 1-5" },
  { label: "Every morning", cron: "0 8 * * *" },
  { label: "Mondays 9:00", cron: "0 9 * * 1" },
  { label: "Nightly 2:00", cron: "0 2 * * *" },
  { label: "Every hour", cron: "0 * * * *" },
] as const

/** The next `count` times a time hook's cron gives, in its zone; [] when the cron doesn't parse or never comes round. */
export function upcomingRuns(cron: string, timezone: string, now: number, count = 3): number[] {
  try {
    return nextRuns(cron, now, timezone, count)
  } catch {
    return []
  }
}

/**
 * The draft with a new trigger. Moving to "time" swaps an action it can't take (send to the task) for the
 * nearest one it can: the Captain for a project hook, the Coordinator for a global one.
 */
export function withTrigger(d: HookDraft, trigger: HookTrigger, projectId: string | null): HookDraft {
  const action = trigger === "time" && !TIME_ACTIONS.includes(d.action) ? (projectId ? "message_captain" : "message_coordinator") : d.action
  return { ...d, trigger, action }
}

/** The actions the editor offers for a trigger. */
export const actionsFor = (trigger: HookTrigger, all: readonly HookAction[]) => (trigger === "time" ? all.filter((a) => TIME_ACTIONS.includes(a)) : all)

const PR_VARS = ["pr_number", "pr_url", "head_sha"]

/** Things that probably aren't what was meant, but don't stop a save. */
export function draftWarnings(d: HookDraft): string[] {
  const out: string[] = []
  const text = `${d.prompt}\n${d.action === "create_task" ? d.taskTitle : ""}`
  for (const name of unknownVariables(text)) out.push(`{${name}} isn't a variable, so it's sent as written.`)
  if (d.trigger === "time") {
    const taskVars = HOOK_VARIABLES.filter((v) => v !== "project" && text.includes(`{${v}}`))
    if (taskVars.length) out.push(`A time hook has no task, so ${taskVars.map((v) => `{${v}}`).join(", ")} ${taskVars.length === 1 ? "is" : "are"} empty. Only {project} is filled in.`)
    return out
  }
  if (!PR_TRIGGERS.includes(d.trigger) && PR_VARS.some((v) => text.includes(`{${v}}`))) out.push("This trigger can fire for tasks without a PR; PR variables are empty then.")
  if (d.allowSelfTrigger) out.push("It can fire on turns its own prompt started. Keep fires per task low so it can't loop for long.")
  return out
}

/** The live preview's values: a real task's (the server alone knows its head commit, so that one is a sample), or the samples. */
export function previewVars(task: Task | null | undefined, projectName?: string): HookVars {
  if (!task) return SAMPLE_HOOK_VARS
  return taskHookVars(task, projectName, task.prUrl ? SAMPLE_HOOK_VARS.head_sha : null)
}

/** Insert `{name}` at the cursor (or the end), returning the new text and where the cursor goes. */
export function insertVariable(text: string, name: string, start = text.length, end = start): { text: string; cursor: number } {
  const token = `{${name}}`
  return { text: text.slice(0, start) + token + text.slice(end), cursor: start + token.length }
}

export const isVariable = (name: string) => (HOOK_VARIABLES as readonly string[]).includes(name)

/** Short chips that say what a hook's filters do, in a list row. */
export function filterChips(f: HookFilters, projectName: (id: string) => string | undefined = () => undefined, ownerName?: string): string[] {
  const out: string[] = []
  if (f.projectId) out.push(`Only ${projectName(f.projectId) ?? f.projectId}`)
  if (f.titleRegex) out.push(`Title ~ /${f.titleRegex}/`)
  if (f.promptRegex) out.push(`Prompt ~ /${f.promptRegex}/`)
  if (f.sources?.length) out.push(`Started by ${f.sources.map((s) => sourceLabel(s, ownerName)).join(" or ")}`)
  if (f.labels?.length) out.push(`Label ${f.labels.join(" or ")}`)
  if (f.excludeLabels?.length) out.push(`Not ${f.excludeLabels.join(", ")}`)
  if (f.includeDrafts) out.push("Drafts too")
  if (f.includeAgentWakes) out.push("Agent wakes too")
  return out
}

export const HOOK_LIST_FILTERS = [
  { key: "all", label: "All" },
  { key: "on", label: "On" },
  { key: "off", label: "Off" },
] as const
export type HookListFilter = (typeof HOOK_LIST_FILTERS)[number]["key"]

export const filterHooks = <T extends Pick<Hook, "enabled">>(hooks: T[], f: HookListFilter) => (f === "all" ? hooks : hooks.filter((h) => h.enabled === (f === "on")))

export const RUN_FILTERS = [
  { key: "all", label: "All" },
  { key: "fired", label: "Fired" },
  { key: "skipped", label: "Skipped" },
  { key: "failed", label: "Failed" },
] as const
export type RunFilter = (typeof RUN_FILTERS)[number]["key"]

export const parseRunFilter = (v: string | null): RunFilter => (RUN_FILTERS.some((f) => f.key === v) ? (v as RunFilter) : "all")

/** Runs for the Recent runs view, newest first as the server sends them. */
export function filterRuns(runs: HookRun[], status: RunFilter, hookId?: string | null): HookRun[] {
  return runs.filter((r) => (status === "all" || r.status === status) && (!hookId || r.hookId === hookId))
}

export function runCounts(runs: HookRun[], hookId?: string | null): Record<RunFilter, number> {
  const mine = hookId ? runs.filter((r) => r.hookId === hookId) : runs
  const count = (s: HookRunStatus) => mine.filter((r) => r.status === s).length
  return { all: mine.length, fired: count("fired"), skipped: count("skipped"), failed: count("failed") }
}
