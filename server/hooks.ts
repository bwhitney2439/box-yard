import type { Hub } from "./hub.js"
import type { Store, TaskRow } from "./store.js"
import type { TaskEvent, TaskManager } from "./tasks.js"
import type { HookInput, HookPatch, HookStore } from "./hookStore.js"
import { hookTemplate, hookTemplates } from "./hookTemplates.js"
import { BadRequestError, ConflictError, NotFoundError } from "./store.js"
import { prNumber } from "./prs.js"
import { preview } from "./replies.js"
import { withOwner } from "../shared/owner.js"
import { describeCron, nextRun } from "../shared/cron.js"
import { errorMessage } from "./util/retry.js"
import {
  ACTION_INFO,
  TRIGGER_INFO,
  hookMismatch,
  renderHookTemplate,
  shortSha,
  type Hook,
  type HookGuard,
  type HookRun,
  type HookSubject,
  type HookFields,
  type HookFilters,
  type HookTemplateView,
  type HookWithLastRun,
  normalizeFilters,
  taskHookVars,
  type HookVars,
  type TaskSource,
} from "../shared/hooks.js"
import type { Project, Task, TaskStatus } from "../shared/types.js"

/**
 * The hook engine. It listens on the task event bus (TaskManager.subscribe, the same events that become
 * Captain and Coordinator notices) and runs every enabled hook whose trigger and filters match.
 *
 * Guards, in order:
 * - Fire once: a hook fires once per (hook, task, event, key), where the key is the PR's head commit for
 *   task.pr_ready, raised by any turn that ends with an open PR (a new push fires again, the same commit never does), the PR for pr.merged, and the
 *   turn that ended for the other events.
 * - Loop guard: a hook doesn't fire on a turn its own prompt started, or on a task it created (directly or
 *   down a chain of hook-made tasks), unless the hook allows it (allowSelfTrigger).
 * - Caps: each hook fires at most maxFiresPerTask times per task, and all hooks together at most
 *   `taskCap.max` times per task per window.
 * - Rate limit: at most `rateLimit.max` fires across the yard per window.
 * A guarded fire is logged as skipped (once per key and reason) and noted on the task's transcript.
 *
 * Time hooks (trigger "time") aren't task events: a timer (tick) fires each one when its cron comes round, through
 * fireTime. Only the yard-wide rate limit applies to them (there's no task to cap or loop on). Each due time is
 * claimed by compare-and-set on next_run_at, so it fires once; after downtime a hook catches up once, not once per
 * missed time; and a create_task time hook skips a time while the task it created last is still going.
 *
 * Every fire goes through the normal paths (TaskManager.sendInput/createTask, CaptainManager.send, the
 * Coordinator's queue), so box slots and Upstash limits apply as usual. Each one shows on the task's
 * transcript (labelled "Hook: <name>") and as a notice to both the project's Captain and the Coordinator,
 * so neither starts the same work in parallel.
 */
export interface HookTuning {
  rateLimit: { max: number; windowMs: number }
  taskCap: { max: number; windowMs: number }
}

export const DEFAULT_HOOK_TUNING: HookTuning = {
  rateLimit: { max: 30, windowMs: 10 * 60_000 },
  taskCap: { max: 10, windowMs: 24 * 60 * 60_000 },
}

export interface HookEngineDeps {
  store: Store
  hooks: HookStore
  tasks: TaskManager
  hub: Hub
  /** Send a hook's prompt to a project's Captain. */
  messageCaptain: (projectId: string, content: string, meta: HookMeta) => void
  /** Send a hook's prompt to the Coordinator chat. */
  messageCoordinator: (content: string, meta: HookMeta) => void
  /** What Box Yard calls its human (Settings.ownerName). */
  ownerName?: () => string | undefined
  /**
   * Projects whose identity lets the Coordinator see their status only: a message_coordinator prompt gets no
   * {summary}, and the notices the Coordinator reads carry no prompt.
   */
  statusOnly?: (projectId: string) => boolean
  /** The time zone a time hook gets when none is given (BOXYARD_TIMEZONE). */
  defaultTimezone?: () => string
  /** How often the timer looks for due time hooks; 0 runs no timer (tests call tick). */
  tickMs?: number
  now?: () => number
}

/** A task still going: a time hook's next time is skipped while the task it created last is one of these. */
const ACTIVE: TaskStatus[] = ["queued", "starting", "working", "waiting"]

/** How late a due time can fire and still count as on time, not a catch-up after downtime. */
const GRACE_MS = 2 * 60_000

/** {summary} in a message_coordinator prompt, for a status-only project. */
export const SUMMARY_WITHHELD = "(status only: ask the project's Captain)"

/** What a hook's message carries, so every transcript can label it "Hook: <name>". */
export interface HookMeta {
  source: "hook"
  hookId: string
  hookName: string
  trigger: Hook["trigger"]
  /** The task whose event fired it; a time hook has none (the task it created, for create_task). */
  taskId?: string
  [key: string]: unknown
}

/** A task's own source column, as the hook filters name it. */
export function taskSource(row: Pick<TaskRow, "source">): TaskSource | null {
  const s = row.source
  if (!s) return null
  if (s === "cody") return "cody"
  if (s === "orchestrator") return "coordinator"
  if (s.startsWith("captain:")) return "captain"
  if (s.startsWith("hook:")) return "hook"
  return null
}

export function prLabels(row: Pick<TaskRow, "pr_labels_json">): string[] {
  try {
    const v = JSON.parse(row.pr_labels_json ?? "[]")
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
  } catch {
    return []
  }
}

/**
 * What makes one fire of a hook on a task distinct, or null when the event can't be told apart from one
 * already handled (a pr_ready with no known head commit and no push this turn) or has no open PR.
 */
export function fireKey(event: TaskEvent, row: Pick<TaskRow, "pr_head_sha" | "pr_url" | "pr_state">): string | null {
  if (event.type === "task.pr_ready") {
    // Only an open (or draft) PR is ready; a merged or closed one has nothing left to act on.
    if (!row.pr_url || row.pr_state === "merged" || row.pr_state === "closed") return null
    if (row.pr_head_sha) return `sha:${row.pr_head_sha}`
    return event.sawPr && event.turnId ? `turn:${event.turnId}` : null
  }
  if (event.type === "pr.merged") return `merged:${row.pr_url ?? ""}`
  return `turn:${event.turnId ?? "none"}`
}

/** How a hook names itself to the agent, Captain or Coordinator it messages. */
export function hookLabel(hook: Pick<Hook, "name" | "trigger" | "createdBy">, ownerName?: string) {
  return `Message from the Box Yard hook "${hook.name}" (an automation that runs on "${TRIGGER_INFO[hook.trigger].label}", set up by ${hook.createdBy}; ${withOwner("not a new message from Cody", ownerName)})`
}

export class HookEngine {
  readonly tuning: HookTuning = structuredClone(DEFAULT_HOOK_TUNING)
  private unsubscribe: (() => void) | null = null
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private readonly now: () => number

  constructor(private readonly deps: HookEngineDeps) {
    this.now = deps.now ?? Date.now
  }

  start() {
    this.unsubscribe ??= this.deps.tasks.subscribe((event) => void this.handle(event))
    const tickMs = this.deps.tickMs ?? 30_000
    if (tickMs > 0 && !this.timer) {
      this.tick()
      this.timer = setInterval(() => this.tick(), tickMs)
      this.timer.unref?.()
    }
  }

  stop() {
    this.unsubscribe?.()
    this.unsubscribe = null
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  // ---------------------------------------------------------------- management (REST and MCP)

  /** Global hooks (projectId null), one project's, or every hook (undefined), with each one's newest run. */
  list(filter: { projectId?: string | null } = {}): HookWithLastRun[] {
    const list = this.deps.hooks.list(filter)
    const last = this.deps.hooks.lastRuns(list.map((h) => h.id))
    return list.map((h) => ({ ...h, lastRun: last.get(h.id) ?? null }))
  }

  /** By id, or by name among global hooks (null), one project's, or all (undefined). */
  find(ref: string, scope?: string | null): Hook | null {
    return this.deps.hooks.find(ref, scope)
  }

  get(id: string): Hook {
    const hook = this.deps.hooks.get(id)
    if (!hook) throw new NotFoundError(`Hook ${id} not found`)
    return hook
  }

  create(input: HookInput): Hook {
    this.checkScope(input.projectId, input.filters?.projectId)
    const hook = this.deps.hooks.create(input.trigger === "time" ? { ...input, timezone: input.timezone?.trim() || this.defaultTimezone() } : input)
    this.deps.hub.broadcast({ type: "hook", hook })
    return hook
  }

  update(id: string, patch: HookPatch): Hook {
    const before = this.get(id)
    if (patch.filters) this.checkScope(before.projectId, patch.filters.projectId)
    // A hook that becomes a time hook gets the server's time zone unless one is given.
    const zone = (patch.trigger ?? before.trigger) === "time" && !(patch.timezone?.trim() || before.timezone) ? { timezone: this.defaultTimezone() } : {}
    const hook = this.deps.hooks.update(id, { ...patch, ...zone })
    this.deps.hub.broadcast({ type: "hook", hook })
    return hook
  }

  remove(id: string) {
    this.get(id)
    this.deps.hooks.delete(id)
    this.deps.hub.broadcast({ type: "hook.deleted", hookId: id })
  }

  runs(filter: Parameters<HookStore["listRuns"]>[0] = {}): HookRun[] {
    return this.deps.hooks.listRuns(filter)
  }

  templates(): HookTemplateView[] {
    return hookTemplates().map((t) => ({
      key: t.key,
      description: t.description,
      name: t.draft.name,
      trigger: t.draft.trigger,
      action: t.draft.action,
      filters: t.draft.filters ?? {},
      prompt: t.draft.prompt,
      maxFiresPerTask: t.draft.maxFiresPerTask ?? 3,
    }))
  }

  /**
   * Create a hook from a built-in template, with any overrides applied before it's saved (one create, so a bad
   * override saves nothing). It starts off unless `enabled` says otherwise. Filters given here are added to the
   * template's (so pr_merge keeps skipping no-automerge PRs unless excludeLabels is given).
   */
  fromTemplate(
    key: string,
    scope: { projectId: string | null; createdBy: string } & Partial<Omit<HookFields, "projectId" | "template">>,
  ): Hook {
    const t = hookTemplate(key)
    if (!t) throw new BadRequestError(`No hook template "${key}". Templates: ${hookTemplates().map((x) => x.key).join(", ")}.`)
    const { projectId, createdBy, filters, ...overrides } = scope
    const given = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined && v !== null && v !== ""))
    const extra = Object.fromEntries(Object.entries(filters ?? {}).filter(([, v]) => v !== undefined && v !== null)) as HookFilters
    return this.create({
      ...t.draft,
      enabled: false,
      ...given,
      filters: normalizeFilters({ ...t.draft.filters, ...extra }),
      projectId,
      createdBy,
      template: t.key,
    })
  }

  /** Whether a time hook created this task (the quiet no-op rule, shared/quiet.ts). */
  createdByTimeHook(taskId: string): boolean {
    return this.deps.hooks.createdByTimeHook(taskId)
  }

  /** Whether an enabled time hook fires at or before `at`, so a pausing box stays up for it (server/backup.ts). */
  timeHookDueBy(at: number): boolean {
    return this.deps.hooks.timeHookDueBy(at)
  }

  private defaultTimezone(): string {
    return this.deps.defaultTimezone?.() || "UTC"
  }

  /** Project hooks belong to an existing project; a project filter only makes sense on a global hook. */
  private checkScope(projectId: string | null, filterProject: string | null | undefined) {
    if (projectId && !this.deps.store.getProject(projectId)) throw new NotFoundError(`Project ${projectId} not found`)
    if (filterProject && !this.deps.store.getProject(filterProject)) throw new NotFoundError(`Project ${filterProject} not found`)
    if (projectId && filterProject && filterProject !== projectId) throw new BadRequestError("A project hook only sees its own project's tasks; leave the project filter empty.")
  }

  // ---------------------------------------------------------------- firing

  /** Run every matching hook for one task event. Returns the runs it logged (fired, skipped or failed). */
  handle(event: TaskEvent): HookRun[] {
    const { store, hooks } = this.deps
    const row = store.getTaskRow(event.taskId)
    if (!row) return []
    const candidates = hooks.listFor(row.project_id)
    if (!candidates.length) return []
    const task = store.taskFromRow(row)
    const project = store.getProject(row.project_id)
    const subject: HookSubject = {
      trigger: event.type,
      projectId: row.project_id,
      title: row.title,
      prompt: row.prompt,
      source: taskSource(row),
      status: row.status,
      prUrl: row.pr_url,
      prState: row.pr_state,
      prLabels: prLabels(row),
      agentWake: Boolean(event.agentWake),
    }
    const key = fireKey(event, row)
    if (!key) return []
    const matching = candidates.filter((hook) => !hookMismatch(hook, subject))
    if (!matching.length) return []
    // Worked out once per event: the variables, who started this work, and the counts the caps look at.
    const vars = taskHookVars(task, project?.name, row.pr_head_sha)
    const origin = new Set([...event.originHookIds, ...hooks.lineage(row.id)])
    const now = this.now()
    const counts = { task: hooks.taskFiresSince(row.id, now - this.tuning.taskCap.windowMs), yard: hooks.firesSince(now - this.tuning.rateLimit.windowMs) }
    const runs: HookRun[] = []
    for (const hook of matching) {
      // Fire once: anything but a guard's skip settles this event for this hook.
      const prior = hooks.runFor(hook.id, row.id, event.type, key)
      if (prior.some((r) => r.status !== "skipped" || !r.guard)) continue
      const prompt = renderHookTemplate(hook.prompt, hook.action === "message_coordinator" && this.statusOnly(task) ? { ...vars, summary: SUMMARY_WITHHELD } : vars)
      const blocked = this.blocked(hook, row.id, origin, counts)
      if (blocked) {
        // The same guard again for the same event isn't logged twice.
        if (prior.some((r) => r.guard === blocked.guard)) continue
        runs.push(this.skip(hook, task, row, event, key, prompt, blocked))
        continue
      }
      const run = this.fire(hook, task, row, project, event, key, prompt, vars)
      if (run.status !== "skipped") {
        counts.task++
        counts.yard++
      }
      runs.push(run)
    }
    return runs
  }

  /** Which guard stops this fire and why, or null. */
  private blocked(hook: Hook, taskId: string, origin: Set<string>, counts: { task: number; yard: number }): { guard: HookGuard; reason: string } | null {
    const { hooks } = this.deps
    if (origin.has(hook.id) && !hook.allowSelfTrigger) return { guard: "loop", reason: "Skipped by the loop guard: this hook's own prompt started this work." }
    if (hooks.firesFor(hook.id, taskId) >= hook.maxFiresPerTask) {
      return { guard: "hook_cap", reason: `Skipped: this hook already fired ${hook.maxFiresPerTask} time${hook.maxFiresPerTask === 1 ? "" : "s"} for this task, its limit.` }
    }
    const cap = this.tuning.taskCap
    if (counts.task >= cap.max) {
      return { guard: "task_cap", reason: `Skipped: hooks already fired ${cap.max} times for this task in ${windowLabel(cap.windowMs)}.` }
    }
    const rate = this.tuning.rateLimit
    if (counts.yard >= rate.max) {
      return { guard: "rate_limit", reason: `Skipped by the rate limit: hooks fired ${rate.max} times across the yard in ${windowLabel(rate.windowMs)}.` }
    }
    return null
  }

  private base(hook: Hook, task: Task, row: TaskRow, event: TaskEvent, key: string, prompt: string) {
    return {
      hookId: hook.id,
      hookName: hook.name,
      hookProjectId: hook.projectId,
      projectId: task.projectId,
      taskId: task.id,
      taskTitle: task.title,
      event: event.type,
      fireKey: key,
      headSha: row.pr_head_sha,
      action: hook.action,
      prompt,
      targetTaskId: null as string | null,
    }
  }

  private skip(hook: Hook, task: Task, row: TaskRow, event: TaskEvent, key: string, prompt: string, blocked: { guard: HookGuard; reason: string }): HookRun {
    const run = this.deps.hooks.addRun({ ...this.base(hook, task, row, event, key, prompt), status: "skipped", guard: blocked.guard, result: blocked.reason })
    this.transcript(task.id, `Hook "${hook.name}" (${TRIGGER_INFO[hook.trigger].label}) didn't fire. ${blocked.reason}`, hook, run)
    this.deps.hub.broadcast({ type: "hook.run", run })
    return run
  }

  private fire(hook: Hook, task: Task, row: TaskRow, project: Project | null, event: TaskEvent, key: string, prompt: string, vars: HookVars): HookRun {
    const { hooks, tasks, hub } = this.deps
    // Logged before acting, so the fire counts toward the caps even if the action throws.
    let run = hooks.addRun({ ...this.base(hook, task, row, event, key, prompt), status: "fired", result: "Firing…" })
    const meta: HookMeta = { source: "hook", hookId: hook.id, hookName: hook.name, trigger: hook.trigger, taskId: task.id, hookRunId: run.id }
    const prefix = `${hookLabel(hook, this.deps.ownerName?.())}:\n\n`
    const pr = task.prUrl ? ` (PR #${prNumber(task.prUrl) ?? "?"}${row.pr_head_sha ? ` at ${shortSha(row.pr_head_sha)}` : ""})` : ""
    try {
      let result: string
      let target: string | null = null
      if (hook.action === "send_to_task" && row.status === "done") {
        // Done (marked done, or its PR merged): a hook doesn't reopen it, by a prompt or a merge request; only Cody,
        // its Captain or the Coordinator do.
        const why = "the task is done, and a hook doesn't reopen a done task."
        run = hooks.updateRun(run.id, { status: "skipped", result: `Skipped: ${why}` })
        this.transcript(task.id, `Hook "${hook.name}" (${TRIGGER_INFO[hook.trigger].label}) didn't send its prompt: ${why}`, hook, run)
        hub.broadcast({ type: "hook.run", run })
        return run
      }
      if (hook.action === "send_to_task" && hook.template === "pr_merge") {
        // The merge template takes the Merge PR button's path: its pending guard, merge_requested event and 🚢 notices.
        const by = { source: `hook:${hook.id}` as const, who: `hook "${hook.name}"`, prompt, hook: { prefix, meta } }
        try {
          tasks.requestMerge(task.id, by)
        } catch (err) {
          if (!(err instanceof ConflictError || err instanceof BadRequestError)) throw err
          run = hooks.updateRun(run.id, { status: "skipped", result: `Skipped: ${err.message}` })
          this.transcript(task.id, `Hook "${hook.name}" (${TRIGGER_INFO[hook.trigger].label}) didn't ask for a merge: ${err.message}`, hook, run)
          hub.broadcast({ type: "hook.run", run })
          return run
        }
        target = task.id
        result = `Asked the agent to merge${pr}.`
      } else if (hook.action === "send_to_task") {
        // Like send_to_task: queued while the agent is busy, resumed (from its archive if needed) when it rests.
        tasks.sendInput(task.id, prompt, `hook:${hook.id}`, [], null, { prefix, meta })
        target = task.id
        result = `Sent to the task's agent${pr}.`
        this.notice(hook, task, `sent to the agent${pr}${this.peek(task, prompt, 240, "see the task transcript")}`, meta)
      } else if (hook.action === "message_captain") {
        this.deps.messageCaptain(task.projectId, prompt, meta)
        result = `Sent to the ${project?.name ?? "project"} Captain.`
        this.transcript(task.id, `Hook "${hook.name}" (${TRIGGER_INFO[hook.trigger].label}) messaged the ${project?.name ?? "project"} Captain: ${preview(prompt, 400, "see the Captain tab")}`, hook, run)
        this.notice(hook, task, `messaged the Captain${pr}${this.peek(task, prompt, 240, "see the Captain tab")}`, meta)
      } else if (hook.action === "message_coordinator") {
        this.deps.messageCoordinator(prompt, meta)
        result = "Sent to the Coordinator."
        this.transcript(task.id, `Hook "${hook.name}" (${TRIGGER_INFO[hook.trigger].label}) messaged the Coordinator: ${preview(prompt, 400, "see the Coordinator chat")}`, hook, run)
        this.notice(hook, task, `messaged the Coordinator${pr}${this.peek(task, prompt, 240, "see the Coordinator chat")}`, meta)
      } else {
        // A title is status the Coordinator sees, so a status-only task's {summary} stays out of it (the prompt keeps it).
        const title = renderHookTemplate(hook.taskTitle ?? hook.name, this.statusOnly(task) ? { ...vars, summary: SUMMARY_WITHHELD } : vars).slice(0, 120).trim() || hook.name
        const created = tasks.createTask({ projectId: task.projectId, title, prompt, source: `hook:${hook.id}` })
        target = created.id
        result = `Started task "${created.title}" (${created.id}).`
        this.transcript(task.id, `Hook "${hook.name}" (${TRIGGER_INFO[hook.trigger].label}) started [${created.title}](/tasks/${created.id}).`, hook, run)
        this.notice(hook, task, `started a new task [${created.title}](/tasks/${created.id})${this.peek(task, prompt, 200, "see the new task")}`, meta)
      }
      run = hooks.updateRun(run.id, { result, targetTaskId: target })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      run = hooks.updateRun(run.id, { status: "failed", result: `Failed: ${message}` })
      this.transcript(task.id, `Hook "${hook.name}" (${TRIGGER_INFO[hook.trigger].label}) failed to ${ACTION_INFO[hook.action].label.toLowerCase()}: ${message}`, hook, run)
    }
    hub.broadcast({ type: "hook.run", run })
    return run
  }

  // ---------------------------------------------------------------- time hooks

  /** Fire every time hook that's due. Safe to call any time; the timer calls it. Returns the runs it logged. */
  tick(): HookRun[] {
    if (this.ticking) return []
    this.ticking = true
    const runs: HookRun[] = []
    try {
      const { hooks } = this.deps
      const now = this.now()
      // An enabled time hook with no next run (its cron stopped coming round, say) is planned again.
      for (const h of hooks.unplannedTimeHooks()) hooks.claimTimeRun(h.id, null, this.nextTime(h, now))
      for (const hook of hooks.dueTimeHooks(now)) {
        const dueAt = hook.nextRunAt!
        // Planned from now, not from the due time: after downtime the missed times collapse into one catch-up fire.
        if (!hooks.claimTimeRun(hook.id, dueAt, this.nextTime(hook, Math.max(now, dueAt)))) continue
        try {
          runs.push(this.fireTime(hook, dueAt, now - dueAt > GRACE_MS))
        } catch (err) {
          console.error(`[hooks] time hook ${hook.id} failed: ${errorMessage(err)}`)
        }
      }
    } finally {
      this.ticking = false
    }
    return runs
  }

  private nextTime(hook: Hook, after: number): number | null {
    try {
      return nextRun(hook.cron ?? "", after, hook.timezone ?? "UTC")
    } catch {
      return null
    }
  }

  /** One due time of a time hook: the yard rate limit and the no-overlap rule, then its action. */
  private fireTime(hook: Hook, dueAt: number, late: boolean): HookRun {
    const { store, hooks, tasks, hub } = this.deps
    const tz = hook.timezone ?? "UTC"
    const projectId = hook.projectId ?? hook.filters.projectId ?? null
    const project = projectId ? store.getProject(projectId) : null
    const prompt = renderHookTemplate(hook.prompt, { project: project?.name ?? "" })
    const when = `${describeCron(hook.cron ?? "").toLowerCase()}, ${tz}`
    const base = {
      hookId: hook.id,
      hookName: hook.name,
      hookProjectId: hook.projectId,
      projectId,
      taskId: null,
      taskTitle: null,
      event: "time" as const,
      fireKey: `time:${dueAt}`,
      headSha: null,
      action: hook.action,
      prompt,
      targetTaskId: null as string | null,
    }
    const logged = (run: HookRun) => (hub.broadcast({ type: "hook.run", run }), run)
    const rate = this.tuning.rateLimit
    if (hooks.firesSince(this.now() - rate.windowMs) >= rate.max) {
      const result = `Skipped the ${fmtTime(dueAt, tz)} run by the rate limit: hooks fired ${rate.max} times across the yard in ${windowLabel(rate.windowMs)}.`
      return logged(hooks.addRun({ ...base, status: "skipped", guard: "rate_limit", result }))
    }
    if (hook.action === "create_task") {
      const last = hooks.lastCreatedTask(hook.id)
      const lastTask = last ? store.getTask(last) : null
      if (lastTask && ACTIVE.includes(lastTask.status)) {
        return logged(hooks.addRun({ ...base, status: "skipped", result: `Skipped the ${fmtTime(dueAt, tz)} run: the task it started last time, ${lastTask.id}, is still going.` }))
      }
    }
    let run = hooks.addRun({ ...base, status: "fired", result: "Firing…" })
    const meta: HookMeta = { source: "hook", hookId: hook.id, hookName: hook.name, trigger: hook.trigger, hookRunId: run.id }
    const catchUp = late ? ` Box Yard was off at the planned time (${fmtTime(dueAt, tz)}), so this one run catches up.` : ""
    // Like an event hook's message: the Captain and the Coordinator label it with the hook's name (meta).
    const message = late ? `${prompt}\n\n(${catchUp.trim()})` : prompt
    try {
      let result: string
      let target: string | null = null
      if (!projectId && hook.action !== "message_coordinator") throw new Error("a global time hook needs a project filter to message a Captain or create a task")
      if (projectId && !project) throw new Error(`project ${projectId} is gone`)
      if (hook.action === "message_coordinator") {
        this.deps.messageCoordinator(message, meta)
        result = "Sent to the Coordinator."
      } else if (hook.action === "message_captain") {
        this.deps.messageCaptain(projectId!, message, meta)
        result = `Sent to the ${project!.name} Captain.`
        this.timeNotice(hook, `messaged the ${project!.name} Captain${this.statusOnlyProject(projectId!) ? "" : `: ${preview(prompt, 240, "see the Captain tab")}`}`, meta)
      } else if (hook.action === "create_task") {
        const owned = (text: string) => withOwner(text, this.deps.ownerName?.())
        const lines = [
          prompt,
          "",
          "---",
          `Box Yard's time hook "${hook.name}" (${when}) started this task for ${fmtTime(dueAt, tz)}.${catchUp}`,
          "Do this run's work, then call finish with a short summary.",
          owned(
            'If it found nothing to do and changed nothing (no commits, pull request, artifact, preview or question for Cody), call finish with outcome "noop" and a one-line summary, e.g. "No open PRs, nothing to merge". ' +
              "Box Yard then files it as a quiet run and doesn't notify anyone. Don't use noop if anything failed or needs Cody.",
          ),
        ]
        const title = `${renderHookTemplate(hook.taskTitle ?? hook.name, { project: project!.name }).trim() || hook.name} · ${fmtTime(dueAt, tz, true)}`.slice(0, 120)
        const created = tasks.createTask({ projectId: projectId!, title, prompt: lines.join("\n"), source: `hook:${hook.id}` })
        target = created.id
        result = `Started task "${created.title}" (${created.id}).`
        // The new task's id routes the notice to its Captain too; a quiet run drops it (Store.dropTaskNotices).
        this.timeNotice(hook, `started a new task [${created.title}](/tasks/${created.id})`, { ...meta, taskId: created.id })
      } else {
        throw new Error(`a time hook can't ${ACTION_INFO[hook.action].label.toLowerCase()}`)
      }
      run = hooks.updateRun(run.id, { result, targetTaskId: target })
    } catch (err) {
      run = hooks.updateRun(run.id, { status: "failed", result: `Failed: ${errorMessage(err)}` })
    }
    return logged(run)
  }

  private statusOnlyProject(projectId: string): boolean {
    return this.deps.statusOnly?.(projectId) ?? false
  }

  /** "[Box Yard updates]" for the Coordinator (and the Captain, when it's about a task); it wakes neither. */
  private timeNotice(hook: Hook, what: string, meta: HookMeta) {
    this.deps.tasks.notice(`🪝 **${hook.name}** time hook (${describeCron(hook.cron ?? "").toLowerCase()}) ${what}`, { ...meta, kind: "hook" }, { coordinator: true, wake: false })
  }

  private transcript(taskId: string, content: string, hook: Hook, run: HookRun) {
    if (!this.deps.store.getTaskRow(taskId)) return
    const msg = this.deps.store.addTaskMessage(taskId, "event", content, { kind: "hook", hookId: hook.id, hookName: hook.name, hookRunId: run.id, status: run.status })
    this.deps.hub.broadcast({ type: "task.message", message: msg })
  }

  private statusOnly(task: Task): boolean {
    return this.deps.statusOnly?.(task.projectId) ?? false
  }

  /** ": <the prompt's start>" for a notice, or nothing for a status-only project: the Coordinator reads these too. */
  private peek(task: Task, prompt: string, max: number, more: string): string {
    return this.statusOnly(task) ? "" : `: ${preview(prompt, max, more)}`
  }

  /** "[Box Yard updates]" for both the Captain and the Coordinator. It doesn't wake either: they read it on their next turn. */
  private notice(hook: Hook, task: Task, what: string, meta: HookMeta) {
    this.deps.tasks.notice(`🪝 **${task.title}** hook "${hook.name}" (${TRIGGER_INFO[hook.trigger].label}) ${what}`, { ...meta, kind: "hook" }, { coordinator: true, wake: false })
  }
}

/** "Dec 5, 2026, 09:00 CET", or "Dec 5, 09:00" for a task title. */
function fmtTime(ts: number, tz: string, short = false) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    ...(short ? {} : { year: "numeric", timeZoneName: "short" }),
  }).format(ts)
}

function windowLabel(ms: number) {
  const min = Math.round(ms / 60_000)
  if (min < 1) return `${Math.max(1, Math.round(ms / 1000))} s`
  if (min < 90) return `${min} min`
  const h = Math.round(min / 60)
  return h % 24 === 0 ? `${h / 24 === 1 ? "a day" : `${h / 24} days`}` : `${h} h`
}
