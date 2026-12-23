// The left sidebar (components/Sidebar.tsx): the Coordinator, then each project (its row opens
// its Captain) and its open tasks: live ones, and resting ones waiting for Cody's review until Cody marks them done.
// Which projects and rows it shows, in what order, each row's short meta, and which one row is drawn selected are pure,
// so they are unit tested. Whether it's a full column, a rail, or a drawer is kept here too, for the shell and the chat
// header to share.
import { useSyncExternalStore } from "react"
import type { Project, Task, TaskStatus } from "../../../shared/types"
import { isQuietRun } from "../../../shared/quiet"
import { prNumber } from "./prState"
import type { BarPins, PinState } from "./projectBar"

export interface SidebarRow {
  task: Task
  /** Resting (idle), ready for Cody's review: drawn dim, so live work stands out. */
  dim: boolean
  /** The row's PR, in short: "#253", "merged #253", or nothing. Never its state: the icon says that. */
  meta: string
  /** Its sub-tasks (server/subtasks.ts), nested under it in spawn order: never done ones. Only under a project. */
  kids?: SidebarRow[]
  /** Over every sub-task below it, nested ones too: how many are still on their way to a report, of how many. */
  tree?: TreeCount
}

export interface TreeCount {
  running: number
  total: number
  asks: number
}

export interface SidebarGroup {
  project: Project
  pin: PinState | null
  rows: SidebarRow[]
  /** Tasks asking Cody. */
  needs: number
  /** Tasks that failed. */
  failed: number
  /**
   * Its tasks running right now, sub-tasks at any depth (folded trees too): working, or starting (a turn being set
   * up), the ones whose icon wears the blue working dot (TaskIcon iconCue). A queued task is waiting for a slot and a
   * waiting one for another agent's reply, so neither runs; nor does one asking, failed or resting. The project row's
   * blue count (Sidebar RunningBadge).
   */
  running: number
  /**
   * Its recent done tasks (the "Done" list under its tasks, RecentDone in Sidebar.tsx): top-level ones only, never a
   * sub-task, newest done first, as many as `opts.doneShown` asks for it (none while that list is closed).
   */
  done: SidebarRow[]
  /** How many top-level done tasks it has: the "Done" row's count. */
  doneTotal: number
}

/** How many done tasks the "Done" list shows when it opens, and how many more each "Show more" adds. */
export const DONE_PAGE = 10

/**
 * When a task became done, near enough: its last activity (Mark done touches it, and the later updates of a done task
 * don't), or its PR's merge when that's later.
 */
const doneAt = (t: Task) => Math.max(t.updatedAt, t.prMergedAt ?? 0)

/** A runn as its badge draws it: up to 9, then "9+", so the badge stays a circle beside the name. */
export const runningFigure = (count: number) => (count > 9 ? "9+" : String(count))
/** A running count in words, for its tooltip and a screen reader: "1 task running", "12 tasks running". */
export const runningLabel = (count: number) => `${count} ${count === 1 ? "task" : "tasks"} running`

// Needs Cody first, then what broke, then what's moving, then what's waiting on review; resting ones last.
const ORDER: Record<TaskStatus, number> = { needs_input: 0, failed: 1, working: 2, starting: 2, waiting: 3, queued: 4, pr_ready: 5, idle: 6, done: 7 }
const LIVE: ReadonlySet<TaskStatus> = new Set(["needs_input", "failed", "working", "starting", "waiting", "queued", "pr_ready"])

const lastActive = (t: Task) => t.lastActiveAt ?? t.updatedAt

/**
 * What a row ends with: its PR, never its state. The row's icon says the state (TaskStatusIcon, and its name to a
 * screen reader), so a task that asks, waits, starts or is queued ends with nothing.
 */
export function rowMeta(t: Task): string {
  const pr = t.prUrl ? prNumber(t.prUrl) : null
  switch (t.status) {
    case "needs_input":
    case "failed":
    case "working":
    case "starting":
    case "queued":
    case "waiting":
      return ""
    case "pr_ready": return pr ? `#${pr}` : "PR"
    case "done": return t.prMergedAt ? (pr ? `merged #${pr}` : "merged") : ""
    default: return pr ? `#${pr}` : ""
  }
}

/** Most urgent first (`rank`: a task's place in ORDER), then newest. */
const byAttention = (rank: (t: Task) => number) => (a: Task, b: Task) => rank(a) - rank(b) || b.createdAt - a.createdAt

/** Cody gave it a place among its siblings (lib/sidebarOrder.ts). */
const placed = (t: Task) => typeof t.sortOrder === "number"
/**
 * A project's tasks: the ones Cody placed keep his order whatever their state, below the ones he hasn't, which stay in
 * the automatic order. So a list nobody rearranged is as it was, and a new task shows on top of one somebody did.
 */
const byPlace = (rank: (t: Task) => number) => {
  const attention = byAttention(rank)
  return (a: Task, b: Task) =>
    placed(a) && placed(b) ? a.sortOrder! - b.sortOrder! || b.createdAt - a.createdAt : placed(a) || placed(b) ? (placed(a) ? 1 : -1) : attention(a, b)
}
/** A task's sub-tasks: the ones Cody placed first, in his order, then the rest in spawn order, so a new one goes last. */
const bySpawn = (a: Task, b: Task) =>
  placed(a) && placed(b) ? a.sortOrder! - b.sortOrder! || a.createdAt - b.createdAt : placed(a) || placed(b) ? (placed(a) ? -1 : 1) : a.createdAt - b.createdAt

/** A sub-task on its way to a report (the server's LIVE_SUBTASK): the tree's "running" count. */
const SUBTASK_RUNNING: ReadonlySet<TaskStatus> = new Set(["queued", "starting", "working", "waiting"])

/**
 * The project list's sub-task trees: which tasks nest under a parent instead of being rows of their own, and each
 * shown task's row with its sub-tasks below it. A sub-task is never a row of its own while its parent is in the list:
 * it nests under it at any depth. A done task never shows, at the top or nested: once Cody marks a task or sub-task
 * done the entire branch leaves the tree. An open task shows with its open sub-tasks. A quiet run shows only as the container of open sub-tasks.
 */
function subtaskTrees(tasks: readonly Task[], open: (t: Task) => boolean) {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const parentOf = (t: Task) => (t.parentTaskId && t.parentTaskId !== t.id ? byId.get(t.parentTaskId) : undefined)
  const kidsOf = new Map<string, Task[]>()
  for (const t of tasks) {
    const parent = parentOf(t)
    if (!parent) continue
    const list = kidsOf.get(parent.id) ?? []
    list.push(t)
    kidsOf.set(parent.id, list)
  }
  for (const list of kidsOf.values()) list.sort(bySpawn)
  /** The most urgent open task below it (ORDER), or Infinity when nothing below it is open. Done branches don't count. */
  const urgentBelow = new Map<string, number>()
  const below = (id: string, seen = new Set<string>()): number => {
    const known = urgentBelow.get(id)
    if (known !== undefined) return known
    if (seen.has(id) || seen.size > 12) return Infinity
    seen.add(id)
    let rank = Infinity
    for (const k of kidsOf.get(id) ?? []) if (k.status !== "done") rank = Math.min(rank, open(k) ? ORDER[k.status] : Infinity, below(k.id, seen))
    seen.delete(id)
    urgentBelow.set(id, rank)
    return rank
  }
  /** Never done, nor under a done task; a quiet run only as a container, never on its own. */
  const visible = (t: Task, depth = 0): boolean => {
    if (t.status === "done" || (isQuietRun(t) && below(t.id) === Infinity)) return false
    const parent = parentOf(t)
    return !parent || (depth < 12 && visible(parent, depth + 1))
  }
  /** Shown, with no parent in the list to nest under. */
  const top = (t: Task) => !parentOf(t) && visible(t)
  /** Where a top task sorts among its project's: by its own state, or a container by its most urgent open sub-task. */
  const rank = (t: Task) => (open(t) ? ORDER[t.status] : Math.min(ORDER[t.status], below(t.id)))
  const row = (t: Task, depth: number, seen: Set<string>): SidebarRow => {
    const kids = depth < 12 ? (kidsOf.get(t.id) ?? []).filter((k) => !seen.has(k.id) && visible(k)) : []
    const base: SidebarRow = { task: t, dim: t.status === "idle", meta: rowMeta(t) }
    if (!kids.length) return base
    for (const k of kids) seen.add(k.id)
    const rows = kids.map((k) => row(k, depth + 1, seen))
    const tree: TreeCount = { running: 0, total: 0, asks: 0 }
    for (const r of rows) {
      tree.total += 1 + (r.tree?.total ?? 0)
      tree.running += (SUBTASK_RUNNING.has(r.task.status) ? 1 : 0) + (r.tree?.running ?? 0)
      tree.asks += (r.task.status === "needs_input" ? 1 : 0) + (r.tree?.asks ?? 0)
    }
    return { ...base, kids: rows, tree }
  }
  return { top, rank, row: (t: Task) => row(t, 0, new Set([t.id])) }
}

/**
 * The sidebar's projects. `shown`: the pinned ones, the ones with open tasks (unless Cody unpinned them) and `current`
 * (the Captain the chat is talking to), in the order the server lists projects, so a group never jumps as statuses
 * change. Each has its live tasks and its idle ones (dim): only Cody marks a task done, so a task its agent finished
 * stays here, ready for review, until Cody does. Done ones stay out of its rows: each project counts its top-level
 * ones (`doneTotal`) and lists the newest only while its "Done" list is open (`opts.doneShown`), else the palette (⌘K).
 * `others`: every other project, for the folded "More projects" list.
 */
export function sidebarGroups(
  projects: readonly Project[],
  tasks: readonly Task[],
  pins: BarPins,
  opts: { now?: number; current?: string | null; closing?: ReadonlySet<string>; doneShown?: Readonly<Record<string, number>> },
): { shown: SidebarGroup[]; others: SidebarGroup[] } {
  const groups = new Map<string, SidebarGroup>()
  for (const p of projects) groups.set(p.id, { project: p, pin: pins[p.id] ?? null, rows: [], needs: 0, failed: 0, running: 0, done: [], doneTotal: 0 })
  /** Each project's top-level done tasks, for its "Done" list: a sub-task is never a row of its own, so none show. */
  const doneOf = new Map<string, Task[]>()
  const byProject = new Map<string, Task[]>()
  const byId = new Map(tasks.map((t) => [t.id, t]))
  /** Being marked done here, or under a task that is: Mark done on a parent closes its tree, so it all leaves at once. */
  const closing = (t: Task | undefined, depth = 0): boolean =>
    Boolean(t && opts.closing?.size && depth < 12 && (opts.closing.has(t.id) || closing(t.parentTaskId ? byId.get(t.parentTaskId) : undefined, depth + 1)))
  // Quiet runs stay in the trees, so one can hold an open sub-task, but are never shown or counted on their own.
  const listed = tasks.filter((t) => groups.has(t.projectId) && !closing(t))
  const open = (t: Task) => (LIVE.has(t.status) || t.status === "idle") && !isQuietRun(t)
  const trees = subtaskTrees(listed, open)
  for (const t of listed) {
    const g = groups.get(t.projectId)!
    if (!isQuietRun(t)) {
      if (t.status === "needs_input") g.needs++
      if (t.status === "failed") g.failed++
      if (t.status === "working" || t.status === "starting") g.running++
      if (t.status === "done" && !t.parentTaskId) {
        g.doneTotal++
        if (opts.doneShown?.[t.projectId]) {
          const list = doneOf.get(t.projectId) ?? []
          list.push(t)
          doneOf.set(t.projectId, list)
        }
      }
    }
    if (!trees.top(t)) continue
    const list = byProject.get(t.projectId) ?? []
    list.push(t)
    byProject.set(t.projectId, list)
  }
  const shown: SidebarGroup[] = []
  const others: SidebarGroup[] = []
  for (const g of groups.values()) {
    g.rows = (byProject.get(g.project.id) ?? []).sort(byPlace(trees.rank)).map(trees.row)
    const done = doneOf.get(g.project.id)
    if (done) g.done = done.sort((a, b) => doneAt(b) - doneAt(a) || b.createdAt - a.createdAt).slice(0, opts.doneShown![g.project.id]).map((t) => ({ task: t, dim: true, meta: rowMeta(t) }))
    if (g.project.id === opts.current || g.pin === "pinned" || (g.pin === null && g.rows.length > 0)) shown.push(g)
    else others.push(g)
  }
  return { shown, others }
}

// --- Keeping what didn't change: a task update re-renders only its own row ------------------------------------------

/**
 * `next`, with every row that didn't change taken from `prev`: the same task object (the cache replaces only the task
 * an event names), dim and meta. The whole list is `prev` when nothing in it changed. The sidebar's rows are memo'd,
 * so with these one task's update re-renders one row, not all of them.
 */
export function keepRows(prev: readonly SidebarRow[] | undefined, next: SidebarRow[]): SidebarRow[] {
  if (!prev) return next
  const old = new Map(prev.map((r) => [r.task.id, r]))
  let same = prev.length === next.length
  const out = next.map((r, i) => {
    const o = old.get(r.task.id)
    // A tree's rows are kept the same way, so a sub-task's update re-renders its own row and its parents' counts.
    const kids = r.kids && o?.kids ? keepRows(o.kids, r.kids) : r.kids
    const sameTree = o?.kids === kids && sameCount(o?.tree, r.tree)
    const kept = o && o.task === r.task && o.dim === r.dim && o.meta === r.meta && sameTree ? o : kids === r.kids ? r : { ...r, kids }
    if (kept !== prev[i]) same = false
    return kept
  })
  return same ? (prev as SidebarRow[]) : out
}

const sameCount = (a: TreeCount | undefined, b: TreeCount | undefined) => a === b || (a !== undefined && b !== undefined && a.running === b.running && a.total === b.total && a.asks === b.asks)

/** `next`, with every group whose project, pin, counts and rows didn't change taken from `prev` (rows by keepRows). */
export function keepGroups(prev: readonly SidebarGroup[] | undefined, next: SidebarGroup[]): SidebarGroup[] {
  if (!prev) return next
  const old = new Map(prev.map((g) => [g.project.id, g]))
  let same = prev.length === next.length
  const out = next.map((g, i) => {
    const o = old.get(g.project.id)
    const rows = keepRows(o?.rows, g.rows)
    const done = keepRows(o?.done, g.done)
    const alike = o && o.project === g.project && o.pin === g.pin && o.needs === g.needs && o.failed === g.failed && o.running === g.running && o.doneTotal === g.doneTotal
    const kept = alike && o.rows === rows && o.done === done ? o : rows === g.rows && done === g.done ? g : { ...g, rows, done }
    if (kept !== prev[i]) same = false
    return kept
  })
  return same ? (prev as SidebarGroup[]) : out
}

/** `next`, or `prev` when it marks the same rows. */
export const keepSelection = (prev: Selection | undefined, next: Selection): Selection =>
  prev && prev.selected === next.selected && prev.behind === next.behind && prev.inside === next.inside ? prev : next

const letters = (text: string) => [...text].filter((c) => /[\p{L}\p{N}]/u.test(c))

/** A project's one or two letters: its first two words' first letters ("box-yard": BY), or its name's first two. */
export function projectInitials(name: string): string {
  const [a, b] = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const two = a && b ? [...letters(a).slice(0, 1), ...letters(b).slice(0, 1)] : letters(a ?? "").slice(0, 2)
  return two.join("").toUpperCase()
}

/**
 * Each project's letters on the folded sidebar's tiles, which must differ by more than their colour. Two projects that
 * would get the same ("recipes" and "research": RE) differ by their second letter: the later one by name takes the
 * next letter of its name that makes a pair nobody has (RS). The same for every project however the list is sorted
 * or pinned, so a tile's letters don't change as tasks come and go.
 */
export function railInitials(projects: readonly { id: string; name: string }[]): Map<string, string> {
  const taken = new Set<string>()
  const out = new Map<string, string>()
  for (const p of [...projects].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
    const first = projectInitials(p.name)
    const [head, ...rest] = letters(p.name)
    const pick = [first, ...rest.map((c) => `${head}${c}`.toUpperCase())].find((c) => c && !taken.has(c)) ?? first
    taken.add(pick)
    out.set(p.id, pick)
  }
  return out
}

// --- Selection: exactly one row looks selected ----------------------------------------------------------------------

export type RowSpot = "project" | "done"

/** A row's key: "coordinator", "captain:<projectId>", or "task:<taskId>@<spot>". */
export const coordinatorKey = "coordinator"
export const captainKey = (projectId: string) => `captain:${projectId}`
export const taskKey = (taskId: string, spot: RowSpot) => `task:${taskId}@${spot}`

export interface SelectionInput {
  /** The centre chat: null is the Coordinator, otherwise the project whose Captain it is. */
  centre: string | null
  /** The side panel's view (lib/overlays.ts), if one is open. */
  panel: { kind: string; id: string } | null
  /** Done task ids on screen in an open "Done" list (its project unfolded). */
  done?: ReadonlySet<string>
  /** Each listed task's project group, for the tasks under a project. */
  projectOf: ReadonlyMap<string, string>
  /** Folded project ids. */
  folds: Readonly<Record<string, true>>
  /** Sub-tasks hidden in a folded tree, each with the folded task row it's under (treeHidden). */
  hiddenIn?: ReadonlyMap<string, string>
}

export interface Selection {
  /** The one row drawn selected (fill and bar, aria-current="page"), or none. */
  selected: string | null
  /** The centre chat while a panel covers it: a small mark, no fill. */
  behind: string | null
  /** The folded project or parent task holding the selected task: a faint bar, so it isn't lost. */
  inside: string | null
}

/**
 * Which row looks selected: the open task while the panel shows one, a Captain opened in the panel, otherwise the
 * centre chat. Only one row ever gets the selected look; the chat behind a panel gets a mark instead.
 */
export function sidebarSelection(s: SelectionInput): Selection {
  const centre = s.centre ? captainKey(s.centre) : coordinatorKey
  if (!s.panel) return { selected: centre, behind: null, inside: null }
  if (s.panel.kind === "captain") {
    const key = captainKey(s.panel.id)
    return { selected: key, behind: key === centre ? null : centre, inside: null }
  }
  if (s.panel.kind !== "session") return { selected: null, behind: centre, inside: null }
  const id = s.panel.id
  const project = s.projectOf.get(id)
  const spot = project !== undefined && !s.folds[project] ? "project" : s.done?.has(id) ? "done" : null
  // A sub-task in a folded tree: the folded row it's under gets the faint bar.
  const under = spot === "project" ? s.hiddenIn?.get(id) : undefined
  if (under) return { selected: null, behind: centre, inside: taskKey(under, "project") }
  if (spot) return { selected: taskKey(id, spot), behind: centre, inside: null }
  return { selected: null, behind: centre, inside: project ?? null }
}

// --- Layout: full column, rail, or drawer ----------------------------------------------------------------------------

/** From this width the sidebar stays a full column beside an open panel; under it, a panel turns it into the rail. */
export const SIDEBAR_WIDE = 1280
/** Under this width there's no room for a column: the chat header's menu button opens it as a drawer. */
export const SIDEBAR_INLINE = 768

const COLLAPSED_KEY = "box-yard:sidebar-collapsed"
const FOLDS_KEY = "box-yard:sidebar-folds"

type Store<T> = { get: () => T; set: (v: T) => void; use: () => T }
function store<T>(initial: () => T, persist?: (v: T) => void): Store<T> {
  let value: T | undefined
  const listeners = new Set<() => void>()
  const get = () => (value === undefined ? (value = initial()) : value)
  const subscribe = (cb: () => void) => {
    listeners.add(cb)
    return () => listeners.delete(cb)
  }
  return {
    get,
    set(v) {
      if (Object.is(v, get())) return
      value = v
      persist?.(v)
      for (const l of listeners) l()
    },
    use: () => useSyncExternalStore(subscribe, get, get),
  }
}

const readJson = <T>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}
const writeJson = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {}
}

/** Cody folded the sidebar to its rail (this browser remembers). */
const collapsed = store<boolean>(() => readJson<unknown>(COLLAPSED_KEY, false) === true, (v) => writeJson(COLLAPSED_KEY, v))
export const useSidebarCollapsed = collapsed.use
export const setSidebarCollapsed = collapsed.set

/** The sidebar as a drawer over the chat: on a phone, or opened from the rail. */
const drawer = store(() => false)
export const useSidebarDrawer = drawer.use
export const openSidebarDrawer = () => drawer.set(true)
export const closeSidebarDrawer = () => drawer.set(false)

/** The task a click on its row just opened, until the next task opened takes it (takeRowClick). */
let clicked: string | null = null
export function setPickedRow(taskId: string) {
  clicked = taskId
}
/** The task a row click opened last, once: a task opened from its own row is in view already, so nothing scrolls to it. */
export function takeRowClick() {
  const id = clicked
  clicked = null
  return id
}

/**
 * Sub-task trees Cody folded, by the task they're under. In memory only: a reload shows every tree open again, and
 * nothing about them is stored in the browser.
 */
const treeFolds = store<Readonly<Record<string, true>>>(() => ({}))
export const useTreeFolds = treeFolds.use
export const toggleTreeFold = (taskId: string) => treeFolds.set(withFold(treeFolds.get(), taskId, !treeFolds.get()[taskId]))
export const setTreeFolds = treeFolds.set

/** Each sub-task hidden in a folded tree, with the outermost folded row it's under (the one on screen). */
export function treeHidden(groups: readonly Pick<SidebarGroup, "rows">[], folds: Readonly<Record<string, true>>): Map<string, string> {
  const out = new Map<string, string>()
  const hide = (rows: readonly SidebarRow[] | undefined, under: string | null) => {
    for (const r of rows ?? []) {
      if (under) out.set(r.task.id, under)
      hide(r.kids, under ?? (folds[r.task.id] ? r.task.id : null))
    }
  }
  for (const g of groups) hide(g.rows, null)
  return out
}

/**
 * Each project whose "Done" list is open, with how many of its done tasks it shows (DONE_PAGE, then a page more for
 * each "Show more"). Closed by default, and in memory only: a reload closes them all again.
 */
const doneLists = store<Readonly<Record<string, number>>>(() => ({}))
export const useDoneLists = doneLists.use
/** Open a project's "Done" list on its first page, or close it. */
export function toggleDoneList(projectId: string) {
  const { [projectId]: open, ...rest } = doneLists.get()
  doneLists.set(open ? rest : { ...rest, [projectId]: DONE_PAGE })
}
/** "Show more": another page of the project's done tasks. */
export const showMoreDone = (projectId: string) => doneLists.set({ ...doneLists.get(), [projectId]: (doneLists.get()[projectId] ?? 0) + DONE_PAGE })

/** Projects whose task list Cody folded (this browser remembers). */
const folds = store<Readonly<Record<string, true>>>(() => readJson(FOLDS_KEY, {}), (v) => writeJson(FOLDS_KEY, v))
export const useSidebarFolds = folds.use
/** Fold or unfold a project's task list. Only its chevron does this, never its name. */
export function toggleSidebarFold(key: string) {
  folds.set(withFold(folds.get(), key, !folds.get()[key]))
}
const unfoldSidebarGroup = (key: string) => folds.set(withFold(folds.get(), key, false))

/**
 * What the sidebar brings into view once it's a full list again: a group, unfolded, or a task's row with its sub-tasks.
 * A double click on a project's rail icon or a task's row requests it. `opened`: a task opened from anywhere but its own row
 * (a link, the palette, Back): its row, unfolded out of its project and the trees above it, as soon as the list shows
 * (the drawer opens on it). In memory only; a new object each time, so asking again scrolls again.
 */
export type SidebarReveal = { group: string } | { taskId: string } | { opened: string }
const reveal = store<SidebarReveal | null>(() => null)
export const useSidebarReveal = reveal.use
export function revealSidebarGroup(group: string) {
  unfoldSidebarGroup(group)
  reveal.set({ group })
}
export const revealSidebarTask = (taskId: string) => reveal.set({ taskId })
export const revealOpenedTask = (taskId: string) => reveal.set({ opened: taskId })
export const clearSidebarReveal = () => reveal.set(null)
/** The opened task's reveal, if it's still waiting for the list: another page opened since. */
export function dropOpenedReveal() {
  const r = reveal.get()
  if (r && "opened" in r) reveal.set(null)
}

/** Where a task's row sits under a project: the project, and the tasks it's nested under, outermost first. */
export function rowPath(groups: readonly Pick<SidebarGroup, "project" | "rows">[], taskId: string): { project: string; parents: string[] } | null {
  const find = (rows: readonly SidebarRow[] | undefined, parents: string[]): string[] | null => {
    for (const r of rows ?? []) {
      if (r.task.id === taskId) return parents
      const below = find(r.kids, [...parents, r.task.id])
      if (below) return below
    }
    return null
  }
  for (const g of groups) {
    const parents = find(g.rows, [])
    if (parents) return { project: g.project.id, parents }
  }
  return null
}

/** Unfold what hides a row at `path` (rowPath): its project's list and the sub-task trees above it. Whether any was folded. */
export function unfoldRowPath(path: { project: string; parents: readonly string[] }): boolean {
  const before = { groups: folds.get(), trees: treeFolds.get() }
  unfoldSidebarGroup(path.project)
  let trees = before.trees
  for (const id of path.parents) trees = withFold(trees, id, false)
  treeFolds.set(trees)
  return folds.get() !== before.groups || trees !== before.trees
}

/** Two taps on one row this close together are a double tap: a touch screen doesn't fire dblclick reliably. */
export const DOUBLE_TAP_MS = 350
/** The longest a double click usually takes (a desktop's default), for one whose first click took away what it clicked. */
export const DOUBLE_CLICK_MS = 500

/**
 * How far to scroll a list whose box is `list` so `item` is in view: none when it already is, enough to show all of it
 * when it fits, else to its top (its head, then as much of it as fits).
 */
export function revealScroll(list: { top: number; bottom: number }, item: { top: number; bottom: number }): number {
  if (item.top >= list.top && item.bottom <= list.bottom) return 0
  const fits = item.bottom - item.top <= list.bottom - list.top
  return item.top < list.top || !fits ? item.top - list.top : item.bottom - list.bottom
}

/** `folds` with `key` folded or not; the same object when nothing changes, so no one re-renders. */
export function withFold(folds: Readonly<Record<string, true>>, key: string, folded: boolean): Readonly<Record<string, true>> {
  if (Boolean(folds[key]) === folded) return folds
  const next = { ...folds }
  if (folded) next[key] = true
  else delete next[key]
  return next
}

/** The window is at least `px` wide, live. */
export function useMinWidth(px: number): boolean {
  const query = `(min-width: ${px}px)`
  return useSyncExternalStore(
    (cb) => {
      const m = matchMedia(query)
      m.addEventListener("change", cb)
      return () => m.removeEventListener("change", cb)
    },
    () => matchMedia(query).matches,
    () => true,
  )
}
