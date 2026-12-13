import type { Store, TaskRow } from "./store.js"
import type { BoxProvider } from "./providers/types.js"
import { providerOf, q } from "./providers/types.js"
import { errorMessage } from "./util/retry.js"
import type { TaskStatus } from "../shared/types.js"
import { formatBytes, type DiskSpace } from "../shared/disk.js"
import { cleanOutput, pushedCheck, pushedVerdict, strippedEvent } from "./janitor.js"

// Task folders on Cody's own computers: this one (the local runner) and his SSH machines. Neither is a `boxes` row,
// so the box janitor's sweeps (routine build cleanup, low-disk, idle box deletion, retention parking) never see them
// (shared/runner.ts, shared/machines.ts). This cleans them with Settings of their own, since a laptop's disk isn't a
// throwaway box: a done task's build output goes once its work is pushed, the oldest done folders leave past Task
// folders kept, and a low disk frees build output and then the oldest done folders. A task that isn't done keeps its
// folder until it has rested for Park idle task folders (days), when it's parked in its archive; before that only a
// low disk may take its build output. A folder with anything uncommitted, stashed or unpushed, or one a
// live process uses (a dev server left up after the turn, an editor, a shell), is never touched, and one leaves only
// with a fresh archive (or, done with a merged PR, with GitHub holding all of it). Whatever goes is written to the
// task's own log. Repo mirrors are never touched here, so objects task clones borrow (gitShare.ts) stay.

/** How often maintain() looks at each computer. */
export const OWN_UPKEEP_MS = 2 * 60_000
/** After a low-disk run that couldn't get back above the floor, don't run another for this long. */
export const OWN_LOW_DISK_COOLDOWN_MS = 10 * 60_000
/** A folder whose work wasn't all pushed is checked again after this long (or as soon as the task is active again). */
export const OWN_RECHECK_MS = 30 * 60_000
const GB = 1024 ** 3
const DAY_MS = 24 * 60 * 60_000

/**
 * Statuses whose build output a low disk may free. Never running, starting or queued ones, and never one waiting for
 * an answer (needs_input, waiting): those are mid-work. Only done ones lose it routinely, or their whole folder.
 */
export const OWN_CLEANUP_STATUSES: TaskStatus[] = ["done", "idle", "pr_ready", "failed"]

export interface OwnCleanupSettings {
  /** Task folders kept per computer. 0 = no limit. */
  foldersKept: number
  buildCleanup: boolean
  /** 0 = off. */
  minFreeGb: number
  /** Park the folder of a resting task that isn't done after this many days without activity. 0 = never. */
  idleParkDays: number
}

/** A task's live previews (a dev server in its folder): only a done one's build output and folder may go then. */
const hasPreviews = (r: TaskRow) => r.previews_json !== "[]" && r.previews_json !== ""

/**
 * Folders on `boxId` that may be cleaned, done ones first, then least recently active: resting in OWN_CLEANUP_STATUSES,
 * no turn, nothing queued (`wantsTurn`), and no live preview unless done.
 */
export function ownCleanupOrder(rows: TaskRow[], boxId: string, wantsTurn: (r: TaskRow) => boolean): TaskRow[] {
  return rows
    .filter((r) => r.box_id === boxId && cleanable(r, wantsTurn))
    .sort((a, b) => Number(b.status === "done") - Number(a.status === "done") || a.last_active_at - b.last_active_at)
}

function cleanable(r: TaskRow, wantsTurn: (r: TaskRow) => boolean): boolean {
  return !r.current_turn_id && OWN_CLEANUP_STATUSES.includes(r.status) && !wantsTurn(r) && (r.status === "done" || !hasPreviews(r))
}

/**
 * Done folders that may leave (Task folders kept, low disk), least recently active first. A task that isn't done keeps
 * its folder: Cody may come back to it, or have its dev server running from it.
 */
export function folderOrder(rows: TaskRow[], boxId: string, wantsTurn: (r: TaskRow) => boolean): TaskRow[] {
  return ownCleanupOrder(rows, boxId, wantsTurn).filter((r) => r.status === "done")
}

/**
 * Folders of tasks that rest without being done (idle, pr_ready, failed) and haven't been active for `days`, least
 * recently active first: the ones Park idle task folders takes off the computer. Never one with a live preview.
 */
export function idleParkDue(rows: TaskRow[], boxId: string, wantsTurn: (r: TaskRow) => boolean, days: number, now: number): TaskRow[] {
  if (days <= 0) return []
  return ownCleanupOrder(rows, boxId, wantsTurn).filter((r) => r.status !== "done" && now - r.last_active_at >= days * DAY_MS)
}

/** Whose build output routine cleanup frees: only done tasks'. Another resting task's goes only on a low disk. */
export function buildsDue(rows: TaskRow[], boxId: string, wantsTurn: (r: TaskRow) => boolean): TaskRow[] {
  return folderOrder(rows, boxId, wantsTurn)
}

/** What the cleanup needs from the task manager. */
export interface OwnCleanupHost {
  store: Store
  provider: BoxProvider
  settings(): OwnCleanupSettings
  stopped(): boolean
  /** df where the box's task folders are (fresh), or null if it can't tell. */
  probe(boxId: string): Promise<DiskSpace | null>
  taskDir(boxId: string, taskId: string): string
  installRunner(boxId: string): Promise<string>
  wantsTurn(row: TaskRow): boolean
  /** A turn-end archive or a box cleanup is working on this task right now. */
  occupied(taskId: string): boolean
  /** Archive the task's folder (on this computer too, which keeps none otherwise). */
  archive(taskId: string): Promise<void>
  hasFreshArchive(row: TaskRow): boolean
  park(taskId: string, boxId: string, note: string): Promise<void>
  dropPushed(taskId: string, boxId: string): Promise<void>
  /** "this computer", "SSH machine tower". */
  where(boxId: string): string
  /** Processes using the task's work folder ("<pid> <command>"); a check that fails counts as one. */
  inUse(boxId: string, taskId: string): Promise<string[]>
  /** Write an event to the task's own log, so Cody sees what cleanup did to its folder. */
  taskEvent(taskId: string, text: string): void
}

export class OwnCleanup {
  /** Tasks whose folder a step is working in right now; they don't start a turn until it's done. */
  private busy = new Set<string>()
  private running = new Set<string>()
  private lowDiskAt = new Map<string, number>()
  /** Per task: the last_active_at its build output was looked at, and when to look again (Infinity: it's done). */
  private looked = new Map<string, { activeAt: number; until: number }>()
  /** Per idle task: the last_active_at its folder couldn't be parked at, and when to try again. */
  private parkTried = new Map<string, { activeAt: number; until: number }>()

  constructor(private readonly host: OwnCleanupHost) {}

  isBusy(taskId: string) {
    return this.busy.has(taskId)
  }

  /** One pass on a computer: build output that's due, Task folders kept, idle folders to park, then the low-disk floor. */
  async upkeep(boxId: string, now = Date.now()): Promise<void> {
    if (this.running.has(boxId)) return
    this.running.add(boxId)
    try {
      const s = this.host.settings()
      if (s.buildCleanup) {
        const rows = this.host.store.listTaskRows({ boxId })
        for (const r of buildsDue(rows, boxId, (x) => this.host.wantsTurn(x))) {
          if (this.host.stopped()) return
          const seen = this.looked.get(r.id)
          if (seen && seen.activeAt === r.last_active_at && now < seen.until) continue
          await this.stripBuilds(boxId, r.id, `on ${this.host.where(boxId)} once the task was done and all its work pushed`, now)
        }
      }
      if (s.foldersKept > 0) await this.trimFolders(boxId, s.foldersKept)
      if (s.idleParkDays > 0) await this.parkIdle(boxId, s.idleParkDays, now)
      if (s.minFreeGb > 0) await this.lowDisk(boxId, s.minFreeGb * GB, now)
    } catch (err) {
      console.warn(`[box-yard] cleanup on ${this.host.where(boxId)}: ${errorMessage(err)}`)
    } finally {
      this.running.delete(boxId)
    }
  }

  /** Re-read under the busy mark: still on this computer, resting and wanting nothing (and done, for `folder`). */
  private stillCleanable(boxId: string, taskId: string, folder: false | "done" | "resting" = false): TaskRow | null {
    const row = this.host.store.getTaskRow(taskId)
    if (!row || row.box_id !== boxId || !cleanable(row, (x) => this.host.wantsTurn(x)) || this.host.occupied(taskId)) return null
    return folder === "done" && row.status !== "done" ? null : row
  }

  private async withBusy<T>(taskId: string, fn: () => Promise<T>): Promise<T | null> {
    if (this.busy.has(taskId) || this.host.occupied(taskId)) return null
    this.busy.add(taskId)
    try {
      return await fn()
    } finally {
      this.busy.delete(taskId)
    }
  }

  private async exec(boxId: string, cmd: string) {
    const res = await providerOf(this.host.provider, boxId).exec(boxId, cmd)
    if (res.exitCode !== 0) throw new Error((res.stderr || res.stdout).trim().slice(-300) || `exit ${res.exitCode}`)
    return res.stdout
  }

  /** "yes", or why its folder holds work GitHub doesn't have. */
  private async pushed(boxId: string, taskId: string) {
    return pushedVerdict(await this.exec(boxId, pushedCheck(`${this.host.taskDir(boxId, taskId)}/work`, taskId)).catch((err) => `no check failed: ${errorMessage(err)}`))
  }

  /**
   * Remove a task's git-ignored dependency and build output (`clean <dir> builds`) once everything in it is pushed and
   * no process uses the folder (the runner checks right before it deletes), and say so in the task's log (`why`).
   * Returns the dirs removed, or null when it was left alone.
   */
  async stripBuilds(boxId: string, taskId: string, why: string, now = Date.now()): Promise<string[] | null> {
    return this.withBusy(taskId, async () => {
      const row = this.stillCleanable(boxId, taskId)
      if (!row) return null
      const verdict = await this.pushed(boxId, taskId)
      if (verdict !== "yes") {
        this.looked.set(taskId, { activeAt: row.last_active_at, until: now + OWN_RECHECK_MS })
        return null
      }
      const provider = providerOf(this.host.provider, boxId)
      const runner = await this.host.installRunner(boxId)
      const dir = this.host.taskDir(boxId, taskId)
      const { dirs, live } = cleanOutput(await this.exec(boxId, `[ -d ${q(dir + "/work")} ] || exit 0; ${q(provider.nodeBin)} ${q(runner)} clean ${q(dir)} builds`))
      if (live.length) {
        console.log(`[box-yard] kept build output of ${taskId} on ${this.host.where(boxId)}: in use by ${live.join("; ")}`)
        this.looked.set(taskId, { activeAt: row.last_active_at, until: now + OWN_RECHECK_MS })
        return null
      }
      this.looked.set(taskId, { activeAt: row.last_active_at, until: Infinity })
      if (dirs.length) {
        console.log(`[box-yard] freed build output of ${taskId} on ${this.host.where(boxId)}: ${dirs.join(", ")}`)
        this.host.taskEvent(taskId, strippedEvent(dirs, why))
      }
      return dirs
    })
  }

  /**
   * Take a done folder off the computer, only when everything in it is pushed and no process uses it (checked before
   * and again right before it goes). It's archived first, so its next message restores it with its session; a done
   * task with a merged PR whose archive can't be made leaves without one (GitHub has it all; it resumes from a recap).
   * `which` "resting" takes a task that isn't done too (Park idle task folders): that one leaves only with an archive.
   */
  async removeFolder(boxId: string, taskId: string, why: string, which: "done" | "resting" = "done"): Promise<boolean> {
    const done = await this.withBusy(taskId, async () => {
      if (!this.stillCleanable(boxId, taskId, which)) return false
      if ((await this.pushed(boxId, taskId)) !== "yes" || !(await this.idle(boxId, taskId))) return false
      const before = this.host.store.getTaskRow(taskId)
      if (before && !this.host.hasFreshArchive(before)) await this.host.archive(taskId).catch(() => {})
      if (this.host.stopped()) return false
      const row = this.stillCleanable(boxId, taskId, which)
      if (!row || (await this.pushed(boxId, taskId)) !== "yes" || !(await this.idle(boxId, taskId))) return false
      if (this.host.hasFreshArchive(row)) {
        await this.host.park(taskId, boxId, `Workspace parked in the archive ${why}. It comes back on the next message.`)
        return true
      }
      if (row.status === "done" && row.pr_state === "merged") {
        await this.host.dropPushed(taskId, boxId)
        return true
      }
      return false
    })
    if (done) {
      this.looked.delete(taskId)
      this.parkTried.delete(taskId)
      console.log(`[box-yard] removed the folder of ${taskId} from ${this.host.where(boxId)} ${why}`)
    }
    return Boolean(done)
  }

  /** No process uses the task's work folder; otherwise it says which in the server log. */
  private async idle(boxId: string, taskId: string): Promise<boolean> {
    const live = await this.host.inUse(boxId, taskId)
    if (live.length) console.log(`[box-yard] kept the folder of ${taskId} on ${this.host.where(boxId)}: in use by ${live.join("; ")}`)
    return !live.length
  }

  /** More folders than Task folders kept: the oldest done ones leave until it fits (or nothing else may go). */
  private async trimFolders(boxId: string, kept: number) {
    const rows = this.host.store.listTaskRows({ boxId })
    let excess = rows.length - kept
    if (excess <= 0) return
    for (const r of folderOrder(rows, boxId, (x) => this.host.wantsTurn(x))) {
      if (excess <= 0 || this.host.stopped()) return
      if (await this.removeFolder(boxId, r.id, `to keep at most ${kept} task folders on ${this.host.where(boxId)}`)) excess--
    }
  }

  /**
   * Park idle task folders: a task that rests without being done and hasn't been active for `days` has its folder
   * archived and removed, like a done one past Task folders kept, and comes back on its next message. One that can't
   * go (unpushed work, a process using it, no archive) is tried again after OWN_RECHECK_MS, or once it's been active.
   */
  private async parkIdle(boxId: string, days: number, now: number) {
    const rows = this.host.store.listTaskRows({ boxId })
    const why = `after ${days} ${days === 1 ? "day" : "days"} idle on ${this.host.where(boxId)}`
    for (const r of idleParkDue(rows, boxId, (x) => this.host.wantsTurn(x), days, now)) {
      if (this.host.stopped()) return
      const tried = this.parkTried.get(r.id)
      if (tried && tried.activeAt === r.last_active_at && now < tried.until) continue
      if (!(await this.removeFolder(boxId, r.id, why, "resting"))) this.parkTried.set(r.id, { activeAt: r.last_active_at, until: now + OWN_RECHECK_MS })
    }
  }

  /**
   * Below the floor: free the build output of every resting folder no process uses (done ones first, then the least
   * recently active), then remove the oldest done folders, re-measuring after each, until there is `need` free again.
   */
  private async lowDisk(boxId: string, need: number, now: number) {
    if (now - (this.lowDiskAt.get(boxId) ?? 0) < OWN_LOW_DISK_COOLDOWN_MS) return
    let space = await this.host.probe(boxId)
    if (!space || space.freeBytes >= need) return
    this.lowDiskAt.set(boxId, now)
    const where = this.host.where(boxId)
    console.log(`[box-yard] ${where} is low on disk: ${formatBytes(space.freeBytes)} free, under the ${formatBytes(need)} Settings keeps free`)
    const enough = async () => {
      space = (await this.host.probe(boxId)) ?? space
      return Boolean(space && space.freeBytes >= need)
    }
    const why = `to free disk on ${where}: ${formatBytes(space.freeBytes)} was free, under the ${formatBytes(need)} Settings › Low-disk cleanup keeps free`
    const rows = () => this.host.store.listTaskRows({ boxId })
    for (const r of ownCleanupOrder(rows(), boxId, (x) => this.host.wantsTurn(x))) {
      if (this.host.stopped()) return
      const seen = this.looked.get(r.id)
      if (seen?.activeAt === r.last_active_at && seen.until === Infinity) continue
      if ((await this.stripBuilds(boxId, r.id, why, now))?.length && (await enough())) {
        this.lowDiskAt.delete(boxId)
        return
      }
    }
    for (const r of folderOrder(rows(), boxId, (x) => this.host.wantsTurn(x))) {
      if (this.host.stopped()) return
      if ((await this.removeFolder(boxId, r.id, `to free disk on ${where}`)) && (await enough())) {
        this.lowDiskAt.delete(boxId)
        return
      }
    }
    console.warn(`[box-yard] ${where} is still low on disk (${formatBytes(space?.freeBytes ?? 0)} free): no other task folder may be cleaned safely`)
  }
}
