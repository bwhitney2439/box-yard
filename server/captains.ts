import { CompactionIndex, compactionIndexPrompt } from "./compactionIndex.js"
import { spawn, type ChildProcess } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { Config } from "./config.js"
import type { Hub } from "./hub.js"
import type { CaptainNoticeEntry, Store } from "./store.js"
import { BadRequestError, ConflictError, queuedChatError, type QueuedChatChange } from "./store.js"
import { compactThreshold, noteBudgetOf, type SettingsStore } from "./settings.js"
import { contextTokens, contextWindowOf, formatTokens, parseContextReport, resultUsageObject, sessionUsageOf } from "./usage.js"
import { routingInstructions } from "./routing.js"
import { updatesBlock } from "./noticeBatch.js"
import { NAMED_TASKS_HEADING, namedState, type PrLookup } from "./handoff.js"
import { projectDefaultsLine, type ProjectDefaults } from "./projectDefaults.js"
import { uploadsDir } from "./uploads.js"
import { captainPrompt } from "./prompts.js"
import { DEFAULT_LOOP_GUARD, WakeLoopGuard, type LoopGuardOptions } from "./loopGuard.js"
import { attachmentNote } from "./orchestrator.js"
import { DEFAULT_OWNER_NAME, withOwner } from "../shared/owner.js"
import { NEXT_STEPS_META_KEY, parseNextSteps } from "../shared/nextSteps.js"
import { sessionLineMeta, type ThreadHost } from "./sideThreads.js"
import { agentCaptainLabel, captainSourceOf, forwardedFromTask } from "../shared/captain.js"
import { budgetLine, budgetNotes, noteLine, pruneAdvice, shortTokens } from "../shared/notes.js"
import {
  RESET_LEAD,
  SUMMARY_PROMPT,
  afterCompactBlock,
  captainCompactionsDir,
  cleanSummary,
  compactCommand,
  findCompactionRecord,
  finishCompaction,
  lastCompaction,
  listCompactions,
  readCompactionFile,
  readCompactionInfo,
  readCompactionRecords,
  recapBlock,
  resetPrompt,
  summaryBody,
  summaryLooksValid,
  summaryPrompt,
  writeCompaction,
} from "./compactions.js"
import { compactionTaskSnapshots, liveTaskLines, mentionedTaskIds } from "./compactionTasks.js"
import { serverClaudeEnv } from "./turnCredentials.js"
import { NO_SESSION_CONNECTORS, mcpConfigJson, type SessionConnectors } from "./connectors/sessions.js"
import type { SessionRef } from "./connectors/connectors.js"
import { retryOnNextLogin, rotationLoginRef, type AgentLogins, type PickedLogin } from "./agentLogins.js"
import { isCredentialsLogin } from "../shared/agentLogins.js"
import { MISSING_SESSION, codexErrorText } from "./codex.js"
import { CAPTAIN_TOOLS, CHAT_ALLOWED_TOOLS, attachedImages, chatClaudeLogin, codexAttachmentNote, codexChatLaunch, codexManagerNote, type ChatLaunch, type OwnClaudeLogin } from "./chatAgent.js"
import { limitsOf, recordLimits } from "./loginLimits.js"
import type { ManagerCli } from "../shared/agentCli.js"
import { chatRun, chatRuns, readChatPicks, settingsModel, writeChatPicks, type ChatRun } from "./chatRuns.js"
import { checkPicks } from "./sideThreads.js"
import { notAddedMessage } from "../shared/plugins.js"
import { TurnClock, turnTiming, type McpHandshakes } from "./turnTimings.js"
import { perfMark } from "./perfTrace.js"
import { captainReplyWakes, takeFyiMarker } from "./captainWake.js"
import { takeOwnerQuestionMarker } from "../shared/ownerQuestions.js"
import { WarmClaude, warmKey } from "./warmClaude.js"
import { CaptainStreamer } from "../shared/captainStream.js"
import { NO_PICKS, turnPicks, type TurnPicks } from "../shared/runTargets.js"
import { pickNotes } from "./runTargets.js"
import { CAPTAIN_STOPPED_REPLY, STOPPED_LINE, STOPPED_META, STOPPED_NOTE } from "./stoppedTurn.js"
import { CaptainRepo, DEFAULT_REPO_TUNING, ago, captainsWithClones, cloneDenyRules, hasLeftoverClone, reposToRemove, type GitAuth, type RepoTuning } from "./captainRepo.js"
import { CAPTAIN_WARM_IDLE_MINUTES, type Attachment, type CaptainCompaction, type CaptainMessage, type CaptainSource, type CaptainState, type ChatRuns, type Effort, type ThreadPicks, type CompactionRecord, type CompactionTaskSnapshot, type ContextUsage, type Project, type Task } from "../shared/types.js"

const TURN_TIMEOUT_MS = 15 * 60_000
const NO_UPDATE = "(no update)"
/** ask_captain/wait_for_captain never hold the Coordinator's turn longer than this: the reply is pushed anyway. */
export const CAPTAIN_WAIT_MAX_SECONDS = 60
export const CAPTAIN_WAIT_DEFAULT_SECONDS = 30
/** ask/wait_for_captain's word on a status-only project's Captain, in place of its chat. */
export const STATUS_ONLY_CAPTAIN = "Status only: you get this Captain's replies to you, not the rest of its chat (task updates and its other conversations)."
/** What the Coordinator hears when a status-only project's Captain answers it with a question for Cody. */
export const STATUS_ONLY_OWNER_QUESTION = "I asked Cody a question. It's in Cody's Inbox, and the answer comes straight back to me (this project shows you its status only)."
const MAX_THRESHOLD_SHARE = 0.95

type RunKind = "turn" | "summary" | "compact" | "context"
/** What asked for a run, for its timing row (shared/turnTimings.ts). */
interface RunAsk {
  trigger?: string | null
  replySource?: CaptainSource
  requestedAt?: number | null
  /** The turn's `result` line came without an error: its reply is final, though the CLI takes a while longer to exit. */
  onResult?: (reply: { text: string; fyi: boolean; ownerQuestion: boolean }) => void
  /** Images attached to the messages it answers: a Codex run gets them with the prompt (Claude Code opens them with Read). */
  images?: string[]
}
/** Which sender a turn counts as started by when it answers several: the highest-ranked. */
const TRIGGER_RANK: CaptainSource[] = ["cody", "coordinator", "agent", "hook"]
interface RunResult {
  ok: boolean
  error: string
  text: string
  raw: string
  sessionId: string | null
  /** The Captain marked its reply FYI (captainWake.ts): the Coordinator needn't act on it. */
  fyi?: boolean
  /** The reply holds a question for Cody (shared/ownerQuestions.ts): it goes to Cody's Inbox, never as an FYI. */
  ownerQuestion?: boolean
  /** The login it ran on (docs/logins.md), when it was handed one. */
  login?: PickedLogin | null
  /** Cody stopped it (Captain.stopTurn): not an error. */
  stopped?: boolean
}
/** A turn's reply, as it goes up to the Coordinator. */
type TurnReply = Pick<RunResult, "ok" | "error" | "text" | "fyi" | "ownerQuestion" | "stopped">

const sessionKey = (projectId: string) => `captain_session:${projectId}`
const startedKey = (projectId: string) => `captain_session_started:${projectId}`
/** The CLI the session belongs to (null: Claude Code, from before Codex). Another CLI can't resume it. */
const sessionCliKey = (projectId: string) => `captain_session_cli:${projectId}`
const usageKey = (projectId: string) => `captain_usage:${projectId}`
/** A hash of the notes this Captain's session last saw, so an unchanged list isn't repeated every turn. */
const notesSeenKey = (projectId: string) => `captain_notes_seen:${projectId}`
/** The summary file this Captain's next turn starts with (see Orchestrator RECAP_KEY). */
const recapKey = (projectId: string) => `captain_recap:${projectId}`
/** Messages up to this moment were taken by a turn; later ones are unanswered (see Captain.unansweredUserMessages). */
const lastTurnKey = (projectId: string) => `captain_last_turn_at:${projectId}`
/**
 * Set while a turn answers messages, to where lastTurnKey stood before the turn took them, and cleared at its reply.
 * Still set on startup: Box Yard stopped (a restart, an upgrade) mid-turn and killed it before it replied, so
 * Captain.resume puts its messages back for a turn of their own.
 */
const openTurnKey = (projectId: string) => `captain_open_turn:${projectId}`
/** Set when Cody stopped a turn: the next turn starts with STOPPED_NOTE, and clears it once it has finished. */
const stoppedKey = (projectId: string) => `captain_stopped:${projectId}`

/** The first lines of a turn retrying messages a stop cut off. */
const RETRY_NOTE =
  "(Box Yard restarted while you were answering the messages below, before your reply, so they are still unanswered: answer them now. " +
  "You may have started on them already (a task created, a message sent): check with list_tasks before you redo anything.)"

/** An agent's message the loop guard holds back for now (Captain.fromAgent). */
const heldNow = (m: CaptainMessage) => typeof m.meta?.heldUntil === "number" && m.meta.heldUntil > Date.now()

/** The summary prompt for one project: its "Projects and repos" section is about that project only. */
function captainSummaryPrompt(project: Project, ownerName?: string) {
  return withOwner(SUMMARY_PROMPT, ownerName)
    .replace("Your context", `Your Captain context for project "${project.name}"`)
    .replace("Each project with its repo (owner/name) and what it is for.", "This project: its repo (owner/name), what it is for, and how its work is split up.")
}

export interface CaptainSendOptions {
  /** Client-chosen message id (the Captain tab sends one for optimistic updates). */
  id?: string
  attachments?: Attachment[]
  /** Who sent it. Stored as meta.source so the transcript can label it; defaults to the Coordinator. */
  source?: CaptainSource
  /** The Coordinator tool that sent it (send_to_captain or ask_captain). */
  tool?: string
  /** Extra meta to keep on the message (a hook's id and name). */
  meta?: Record<string, unknown>
  /** The Coordinator acts on the reply itself (send_to_captain's act_on_reply), so the reply always wakes it. */
  actOnReply?: boolean
}

const SOURCE_LABEL: Record<CaptainSource, string> = {
  cody: "From Cody",
  coordinator: "From the Coordinator",
  hook: "From a hook",
  agent: "From an agent",
}

/** "[From Cody]", the hook's name for a hook's message, or the task for an agent's. Only Box Yard's own words get the owner name. */
function sourceLabel(m: CaptainMessage, ownerName: string) {
  const source = captainSourceOf(m)
  if (source === "hook" && typeof m.meta?.hookName === "string") return `From the hook "${m.meta.hookName}" ${withOwner("(an automation, not a new message from Cody)", ownerName)}`
  if (source === "agent") return `${agentCaptainLabel(m.meta)}${withOwner(agentLabelTail(m), ownerName)}`
  const via = source === "cody" ? forwardedFromTask(m.meta) : null
  if (via)
    return `${withOwner("From Cody", ownerName)}, sent from the chat of task "${via.taskTitle}" (${via.taskId}) to you instead of its busy agent: task management for you to act on. Your reply shows in that task's chat`
  return withOwner(SOURCE_LABEL[source], ownerName)
}

/** The task's queue under a message Cody forwarded from its chat, so the Captain can split, edit or cancel them by id. */
function forwardedQueueNote(m: CaptainMessage): string {
  const via = forwardedFromTask(m.meta)
  if (!via) return ""
  if (!via.queue.length) return `\n\n(Task ${via.taskId} had no queued messages.)`
  const items = via.queue.map((q) => `- ${q.id} (${q.sender}): ${q.text.replace(/\s+/g, " ").slice(0, 600)}`)
  return `\n\nTask ${via.taskId}'s queued messages, oldest first (edit_queued_message and cancel_queued_message take these ids):\n${items.join("\n")}`
}

/** What the Captain should do about an agent's message_captain: answer fast when it is waiting. */
function agentLabelTail(m: CaptainMessage) {
  const taskId = typeof m.meta?.taskId === "string" ? m.meta.taskId : "?"
  const wait = typeof m.meta?.waitSeconds === "number" ? m.meta.waitSeconds : 0
  const held = typeof m.meta?.heldUntil === "number" ? " Your loop guard held it back for a while, so the agent stopped waiting." : ""
  const how =
    wait > 0 && !held
      ? ` It is waiting up to ${wait} s for your answer mid-turn: reply first, with reply_to_agent (task ${taskId}), before anything slow.`
      : ` It kept working. If it needs an answer, use reply_to_agent (task ${taskId}); it gets the reply as its next message.`
  return `, an agent in this project, via message_captain. Not a message from Cody.${held}${how}`
}

/** An agent's message_captain, as the server hands it to its project's Captain. */
export interface AgentCaptainMessage {
  taskId: string
  taskTitle: string
  message: string
  /** The runner's id for this message; the reply file and the wait use it. */
  agentMessageId: string
  /** How long the agent waits for the reply mid-turn; 0 for fire-and-forget. */
  waitSeconds: number
  /** Explicit informational note from a task agent; never a turn input. */
  fyi?: boolean
}

/** Up to this much of a Captain's reply is kept on the Coordinator's tool line. */
const TOOL_REPLY_MAX = 20_000

/** What a Captain tells the Coordinator, and why: an automatic report, or the reply to a Coordinator message. */
export interface CaptainReport {
  /** The Coordinator messages (send_to_captain) this reply answers; absent for automatic reports. */
  replyTo?: string[]
  /** Only for Cody's information: it shows on the Coordinator chat without waking the Coordinator (captainWake.ts). */
  fyi?: boolean
  /** It holds a question for Cody (the owner-question line): it always wakes the Coordinator, and waits for an Inbox item. */
  ownerQuestion?: boolean
}

/** An ask_captain/wait_for_captain call waiting for a reply. */
interface ReplyWaiter {
  /** The Coordinator messages it waits on; null (wait_for_captain) takes the next reply to any of them. */
  ids: string[] | null
  done: () => void
}

function briefTask(t: Task, ownerName?: string) {
  const by = t.mergeRequest?.requestedBy ?? `${ownerName?.trim() || DEFAULT_OWNER_NAME} with the Merge button`
  const merge = t.mergeRequest ? ` (merge requested by ${by}: pending, don't start another merge of this PR)` : ""
  return `- ${t.id} "${t.title}" ${t.status}${t.pendingCount ? ` (+${t.pendingCount} queued messages)` : ""}${t.prUrl ? ` PR ${t.prUrl}` : ""}${merge}`
}

/** A task whose turn is on its way or running: its update isn't final yet. */
const BUSY_TASK: ReadonlySet<string> = new Set(["queued", "starting", "working"])

export interface CaptainTuning {
  /** The wait before a wake-up while other tasks of the project still run: their updates are likely to follow, and share the turn. */
  wakeDebounceMs: number
  /** The wait when no task of the project is running: nothing else is expected, so only the update's own burst is gathered. */
  wakeQuietMs: number
  loopGuard: LoopGuardOptions
  /** Its read-only clone of the project's repo (server/captainRepo.ts). */
  repo: RepoTuning
  /** One minute of Settings › Warm process idle time, read live (tests shorten it). */
  warmMinuteMs: number
}

/** How often disk cleanup looks at the Captains' clones (CaptainManager.sweepRepos). */
const REPO_SWEEP_MS = 30 * 60_000
const GB = 1024 ** 3

export class CaptainManager {
  private readonly captains = new Map<string, Captain>()
  /** Each Captain's own MCP bearer token, so the MCP server can scope it to its project. */
  private readonly tokens = new Map<string, string>()
  onReport: ((projectId: string, content: string, report: CaptainReport) => void) | null = null
  /**
   * A Captain's question for Cody that reaches no Coordinator notice: a status-only project's (straight to the Inbox),
   * or one the Coordinator got in an ask/wait_for_captain result. app.ts files it (OwnerQuestions.captainAsked); one
   * that does reach a notice comes through onReport with ownerQuestion.
   */
  onOwnerQuestion: ((projectId: string, content: string) => void) | null = null
  /**
   * A Captain turn that read these agent messages (message_captain) ended; `reply` is what the turn said.
   * An agent still waiting on one without a reply_to_agent/send_to_task hears that, so it stops waiting.
   */
  onAgentMessagesHandled: ((projectId: string, messages: CaptainMessage[], reply: string) => void) | null = null
  /** A Captain turn read these messages Cody sent from a task's chat; `reply` (what it said) goes back to that chat. */
  onForwardsHandled: ((projectId: string, messages: CaptainMessage[], reply: string) => void) | null = null
  /** A Captain turn that read these notices ended; the notes retro settles the suggestions its retros held. */
  onNoticesHandled: ((projectId: string, notices: CaptainNoticeEntry[], ok: boolean) => void) | null = null
  /** The Claude login a project's Captain runs on when the project has one of its own: its env vars', else its identity's (app.ts: projectClaudeLogin). */
  claudeLogin: ((projectId: string) => OwnClaudeLogin | null) | null = null
  /** Whether a project's identity shows the Coordinator its status only (app.ts: Identities.statusOnly). */
  statusOnly: ((projectId: string) => boolean) | null = null
  /** Which harnesses the owner has added (Settings › Plugins), set by app.ts: a chat pick on a removed one is dropped. */
  harnessAllowed: (cli: ManagerCli) => boolean = () => true
  /** The Coordinator turn running now (Orchestrator.turnKey): messages it sends carry it, so a fan-out is known by it. */
  coordinatorTurn: (() => string | null) | null = null
  /** The Coordinator turn's "@" and "!" picks (Orchestrator.turnPicks): messages it sends carry them, so the Captain applies them too. */
  coordinatorPicks: (() => TurnPicks) | null = null
  /** GitHub's PR states for the named-tasks block in front of a message (app.ts: TaskManager.prs). */
  prs: PrLookup | null = null
  /** The Claude and Codex logins Captain runs rotate over (docs/logins.md); app.ts wires them in. */
  logins: AgentLogins | null = null
  /** How Box Yard's git on this computer reaches a project's repo, for its Captain's clone (app.ts: TaskManager.localGitAuth). */
  gitAuth: ((projectId: string) => GitAuth) | null = null
  /** The external MCP connectors a session gets (docs/connectors.md › Sessions); app.ts wires them in. */
  connectors: ((ref: SessionRef) => Promise<SessionConnectors>) | null = null
  /** A project's live defaults for new tasks, for its [Project now] (app.ts: TaskManager.projectDefaults). */
  projectDefaults: ((projectId: string) => ProjectDefaults | null) | null = null
  /** Read when a Captain is created; tests shorten these. */
  readonly tuning: CaptainTuning = { wakeDebounceMs: 3000, wakeQuietMs: 250, loopGuard: { ...DEFAULT_LOOP_GUARD }, repo: { ...DEFAULT_REPO_TUNING }, warmMinuteMs: 60_000 }
  private sweepTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly c: Config,
    private readonly store: Store,
    private readonly hub: Hub,
    private readonly mcp: { url: string; token: string; handshakes?: McpHandshakes },
    private readonly settings: SettingsStore,
  ) {}

  get(projectId: string) {
    if (this.store.projectDeletionPending(projectId)) throw new ConflictError("This project is being deleted; wait for deletion to finish.")
    const project = this.store.getProject(projectId)
    if (!project) throw new BadRequestError(`No project ${projectId}`)
    let captain = this.captains.get(project.id)
    if (!captain) {
      const mcp = { url: this.mcp.url, token: this.tokenFor(project.id), handshakes: this.mcp.handshakes }
      captain = new Captain(
        this.c,
        this.store,
        this.hub,
        mcp,
        this.settings,
        project,
        (text, report = {}) => this.onReport?.(project.id, text, report),
        this.tuning,
        (notices, ok) => this.onNoticesHandled?.(project.id, notices, ok),
        (messages, reply) => this.onAgentMessagesHandled?.(project.id, messages, reply),
        () => this.claudeLogin?.(project.id) ?? null,
        () => this.statusOnly?.(project.id) ?? false,
        () => this.prs,
        (messages, reply) => this.onForwardsHandled?.(project.id, messages, reply),
        () => this.logins,
        () => this.gitAuth?.(project.id) ?? null,
        () => (this.connectors ? this.connectors({ kind: "captain", projectId: project.id }) : Promise.resolve(NO_SESSION_CONNECTORS)),
        () => this.projectDefaults?.(project.id) ?? null,
        (cli) => this.harnessAllowed(cli),
        (text) => this.onOwnerQuestion?.(project.id, text),
      )
      this.captains.set(project.id, captain)
    }
    return captain
  }

  /** The MCP token a project's Captain connects with. The Coordinator's token is never handed out. */
  tokenFor(projectId: string) {
    let token = this.tokens.get(projectId)
    if (!token) {
      token = `cpt_${randomBytes(24).toString("hex")}`
      this.tokens.set(projectId, token)
    }
    return token
  }

  /** What a side thread on a project's Captain chat forks. */
  threadHost(projectId: string): ThreadHost {
    return this.get(projectId).threadHost()
  }

  /** Which project a Captain MCP token belongs to, or null for any other token. */
  projectForToken(token: string): string | null {
    for (const [projectId, t] of this.tokens) if (t === token) return projectId
    return null
  }

  find(ref: string) {
    const project = this.store.findProject(ref)
    if (!project) throw new BadRequestError(`No project "${ref}". Use list_projects.`)
    return this.get(project.id)
  }

  state(projectId: string) {
    return this.get(projectId).state()
  }

  send(projectRef: string, content: string, opts: CaptainSendOptions = {}) {
    return this.find(projectRef).send(content, { ...opts, meta: this.coordinatorMeta(opts) })
  }

  /** What a Coordinator message carries for the wake on its reply (captainWake.ts): its turn, and act_on_reply. */
  private coordinatorMeta(opts: CaptainSendOptions): Record<string, unknown> | undefined {
    if ((opts.source ?? "coordinator") !== "coordinator") return opts.meta
    const turn = this.coordinatorTurn?.() ?? null
    const picks = this.coordinatorPicks?.() ?? NO_PICKS
    const runsOn = opts.meta?.runsOn ? null : picks.runsOn
    const agent = opts.meta?.agent ? null : picks.agent
    return { ...opts.meta, ...(turn ? { coordinatorTurn: turn } : {}), ...(runsOn ? { runsOn } : {}), ...(agent ? { agent } : {}), ...(opts.actOnReply ? { actOnReply: true } : {}) }
  }

  /** The "@" and "!" picks of the turn a project's Captain is running now (none: no Captain, no turn, no pick). */
  turnPicks(projectId: string): TurnPicks {
    return this.captains.get(projectId)?.turnPicks ?? NO_PICKS
  }

  /** An agent's message_captain, to the Captain of the agent's own project (the server picks it, never the agent). */
  fromAgent(projectId: string, input: AgentCaptainMessage) {
    return this.get(projectId).fromAgent(input)
  }

  /**
   * Send a question and wait (bounded) for the turn that answers it. If the wait runs out, the Captain keeps
   * working and its reply reaches the Coordinator as a pushed update instead.
   */
  async ask(projectRef: string, content: string, timeoutSeconds = CAPTAIN_WAIT_DEFAULT_SECONDS) {
    const captain = this.find(projectRef)
    // It wanted the answer now: if the wait runs out, the reply still wakes it.
    const opts: CaptainSendOptions = { source: "coordinator", tool: "ask_captain", actOnReply: true }
    const sent = captain.send(content, { ...opts, meta: this.coordinatorMeta(opts) })
    const answered = await captain.waitForReply([sent.id], waitMs(timeoutSeconds))
    const messages = this.store.listCaptainMessages(captain.projectId, 60)
    // Only what the Captain said after this question, not an older reply.
    const after = messages.filter((m) => m.createdAt >= sent.createdAt && m.id !== sent.id && (m.role === "assistant" || m.role === "error"))
    const sealed = captain.lastCoordinatorReply
    return {
      ...this.waitResult(captain, messages, answered),
      messageId: sent.id,
      reply: this.statusOnly?.(captain.projectId)
        ? (sealed?.ids.includes(sent.id) && sealed.text) || null
        : after.length
          ? after.map((m) => m.content).join("\n\n").slice(0, TOOL_REPLY_MAX)
          : null,
    }
  }

  /** Wait (bounded) until the Captain's next reply to the Coordinator lands, or it goes idle. */
  async wait(projectRef: string, timeoutSeconds = CAPTAIN_WAIT_DEFAULT_SECONDS) {
    const captain = this.find(projectRef)
    const answered = await captain.waitForReply(null, waitMs(timeoutSeconds))
    return this.waitResult(captain, this.store.listCaptainMessages(captain.projectId, 30), answered)
  }

  private waitResult(captain: Captain, messages: CaptainMessage[], answered: boolean) {
    // A status-only project's Captain chat holds its tasks' content (notices, Cody's and agents' messages, replies to
    // them): the Coordinator gets only the Captain's replies to the Coordinator.
    const sealed = this.statusOnly?.(captain.projectId) ?? false
    const last = [...messages].reverse().find((m) => m.role === "assistant" || m.role === "error")
    return {
      projectId: captain.projectId,
      // A waiter that got its reply runs while that turn wraps up: only queued work means it isn't finished.
      allFinished: answered ? !captain.queued : !captain.active,
      state: captain.state(),
      ...(sealed
        ? { lastReply: captain.lastCoordinatorReply?.text || null, statusOnly: STATUS_ONLY_CAPTAIN }
        : { lastReply: last?.content ?? null, messages: messages.slice(-8) }),
      ...(answered ? {} : { note: "Stopped waiting; the Captain is still working. Its reply will reach you as a Box Yard update when it's done, so don't wait again." }),
    }
  }

  editQueued(projectId: string, id: string, content: string) {
    return this.get(projectId).editQueued(id, content)
  }

  cancelQueued(projectId: string, id: string) {
    return this.get(projectId).cancelQueued(id)
  }

  restoreQueued(projectId: string, id: string) {
    return this.get(projectId).restoreQueued(id)
  }

  requestCompact(projectId: string) {
    return this.get(projectId).requestCompact("button")
  }

  /** Cody's Stop on this project's Captain (Captain.stopTurn). A Captain that never started has no turn to stop. */
  stopTurn(projectId: string): boolean {
    return this.captains.get(projectId)?.stopTurn() ?? false
  }

  messages(projectId: string, limit = 500) {
    return this.store.listCaptainMessages(projectId, limit)
  }

  compactions(projectId: string): CaptainCompaction[] {
    const dir = captainCompactionsDir(this.c.dataDir, projectId)
    return listCompactions(dir).flatMap((name) => {
      const file = path.join(dir, name)
      const info = readCompactionInfo(file)
      return info ? [{ ...info, content: readCompactionFile(file) }] : []
    })
  }

  /** This project's compactions as records, newest first; `taskId` keeps those linked to that task. */
  compactionRecords(projectId: string, filter: { taskId?: string; limit?: number; before?: number } = {}): CompactionRecord[] {
    return readCompactionRecords(captainCompactionsDir(this.c.dataDir, projectId), filter)
  }

  compactionIndex(projectId: string): CompactionIndex {
    return new CompactionIndex(this.store, `captain:${projectId}`, captainCompactionsDir(this.c.dataDir, projectId))
  }

  compactionRecord(projectId: string, id: string): CompactionRecord | null {
    return findCompactionRecord(captainCompactionsDir(this.c.dataDir, projectId), id)
  }

  /** Route a task notice to its project's Captain. Returns true when handled. `wake: false` waits for the Captain's next turn. */
  notice(content: string, meta: Record<string, unknown> | null = null, { wake = true }: { wake?: boolean } = {}): boolean {
    // A box notice (e.g. a resize) goes to the Captain of every project on the box, and the Coordinator still
    // reads it: only the Captain that started it is woken; the others see it with their next update.
    if (Array.isArray(meta?.projectIds) && !meta.taskId) {
      for (const projectId of meta.projectIds as unknown[]) {
        if (typeof projectId !== "string" || !this.store.getProject(projectId)) continue
        const msg = this.store.addCaptainMessage(projectId, "notice", content, meta)
        this.hub.broadcast({ type: "captain.message", message: msg })
        if (wake && meta.captainProjectId === projectId) this.get(projectId).nudge()
      }
      return false
    }
    const taskId = typeof meta?.taskId === "string" ? meta.taskId : null
    const task = taskId ? this.store.getTask(taskId) : null
    if (!task) return false
    const msg = this.store.addCaptainMessage(task.projectId, "notice", content, meta)
    this.hub.broadcast({ type: "captain.message", message: msg })
    if (wake) this.get(task.projectId).nudge()
    return true
  }

  /**
   * A project-level notice for its Captain (a notes retro, the notes-over-budget signal), not about one task.
   * With `wake` the Captain gets it in an automatic wake-up, which its WakeLoopGuard may hold back (never drop).
   */
  projectNotice(projectId: string, content: string, meta: Record<string, unknown> = {}, { wake = true }: { wake?: boolean } = {}) {
    if (!this.store.getProject(projectId)) return null
    const msg = this.store.addCaptainMessage(projectId, "notice", content, meta)
    this.hub.broadcast({ type: "captain.message", message: msg })
    if (wake) this.get(projectId).nudge()
    return msg
  }

  stop() {
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    this.sweepTimer = null
    for (const c of this.captains.values()) c.stop()
  }

  /**
   * The owner opened or is typing in a project's Captain composer: with Settings › Warm Claude process on, its claude
   * process starts now, so the message's turn skips Claude Code's start-up.
   */
  ownerActive(projectId: string) {
    this.get(projectId).ownerActive(true)
  }

  /** Settings were saved: every Captain's warm process follows them (Captain.settingsChanged). */
  settingsChanged() {
    for (const c of this.captains.values()) c.settingsChanged()
  }

  /** The warm claude processes running now, by project. */
  warmProcesses(): { projectId: string; pid: number | null; turns: number; startedAt: number; usedAt: number; busy: boolean }[] {
    return [...this.captains.values()].flatMap((c) => {
      const w = c.warmProcess()
      return w ? [{ projectId: c.projectId, ...w }] : []
    })
  }

  /** A project's Captain's read-only clone of its repo (server/captainRepo.ts): the repo_clone tool opens it. */
  repo(projectId: string): CaptainRepo {
    return this.get(projectId).repo
  }

  /** Reserve the Captain and all project tasks in the same synchronous admission check. */
  reserveRestingDeletion(projectId: string): () => void {
    const captain = this.captains.get(projectId)
    if (captain?.active) throw new ConflictError("Stop the Captain and its queued work before deleting this project.")
    const release = this.store.reserveRestingDeletion({ projectId })
    return () => {
      release()
      // A scheduled wake may have reached drain while reserved. Resume it if deletion failed and the project stays.
      if (this.store.getProject(projectId)) captain?.nudge()
    }
  }

  /** Its project was deleted: its Captain's warm process and clone go (its compactions stay in the folder). */
  async projectDeleted(projectId: string) {
    this.captains.get(projectId)?.dropWarm(true)
    await (this.captains.get(projectId)?.repo ?? this.detachedRepo(projectId)).remove()
  }

  /** Disk cleanup of the Captains' clones every REPO_SWEEP_MS (app.ts start()). */
  startUpkeep() {
    if (this.sweepTimer) return
    this.sweepTimer = setInterval(() => void this.sweepRepos().catch((err) => console.warn(`[box-yard] Captain clone cleanup: ${(err as Error).message}`)), REPO_SWEEP_MS)
    this.sweepTimer.unref?.()
  }

  /**
   * Disk cleanup of the Captains' clones (reposToRemove): a deleted project's, one cut off half-made, one unused for
   * tuning.repo.keepMs, and on a low disk (under Settings › Low-disk cleanup's floor for this computer) one unused for
   * lowDiskKeepMs. A clone being made or fetched stays. The next repo_clone makes a removed one again.
   */
  async sweepRepos(now = Date.now()): Promise<{ projectId: string; why: string }[]> {
    const root = path.join(this.c.dataDir, "captains")
    const entries = captainsWithClones(root).map((projectId) => {
      const live = Boolean(this.store.getProject(projectId))
      const repo = this.captains.get(projectId)?.repo ?? this.detachedRepo(projectId)
      return { projectId, live, busy: repo.busy, usedAt: repo.usedAt(), leftover: hasLeftoverClone(path.join(root, projectId)), repo }
    })
    if (!entries.length) return []
    const removing = reposToRemove(entries, { now, lowDisk: this.dataDiskLow(), tuning: this.tuning.repo })
    for (const r of removing) {
      await entries.find((e) => e.projectId === r.projectId)!.repo.remove()
      console.log(`[box-yard] removed the Captain's clone of project ${r.projectId}: ${r.why}`)
    }
    return removing
  }

  /** The data folder's disk is under Settings › Low-disk cleanup's floor for this computer (0: off). */
  private dataDiskLow(): boolean {
    const floor = this.settings.get().localDiskMinFreeGb * GB
    if (floor <= 0) return false
    try {
      const s = fs.statfsSync(this.c.dataDir)
      return s.bavail * s.bsize < floor
    } catch {
      return false
    }
  }

  /** A clone with no Captain object (a deleted project's, or one this run hasn't started), for disk cleanup only. */
  private detachedRepo(projectId: string): CaptainRepo {
    return new CaptainRepo({ home: path.join(this.c.dataDir, "captains", projectId), project: () => null, auth: () => null, tuning: this.tuning.repo })
  }

  /**
   * On startup, like Orchestrator.resumeQueued: a Captain whose turn the last stop cut off before it replied, or
   * with messages queued for a turn that never came, answers them now.
   */
  resume() {
    const queued = new Set(this.store.queuedCaptainProjectIds())
    for (const p of this.store.listProjects()) {
      if (queued.has(p.id) || this.store.getKv(openTurnKey(p.id)) !== null) this.get(p.id).resume()
    }
  }

  anyBusy() {
    return [...this.captains.values()].some((c) => c.active)
  }
}

const waitMs = (seconds: number) => Math.max(5, Math.min(seconds, CAPTAIN_WAIT_MAX_SECONDS)) * 1000

class Captain {
  private running = false
  private pending = false
  /** The next turn answers messages a stop cut off (resume): its prompt says so. */
  private retrying = false
  private wakeWanted = false
  private wakeTimer: NodeJS.Timeout | null = null
  private throttleTimer: NodeJS.Timeout | null = null
  /** Unattended wake-ups since Cody or the Coordinator last wrote. */
  private autoTurns = 0
  /** Set by stop(): the database closes right after, so a turn still winding down must not touch it. */
  private stopped = false
  private readonly loopGuard: WakeLoopGuard
  /** Ends the run in progress (its process, or the warm one it runs in). */
  private killRun: (() => void) | null = null
  /** What the run in progress is: only a turn can be stopped. */
  private childKind: RunKind | null = null
  /** Its warm claude process (Settings › Coordinator › Warm Claude process), between turns or running one. */
  private warm: WarmClaude | null = null
  /** A warm process being started ahead of a turn (prewarm): a turn waits for it rather than start another. */
  private warming: Promise<void> | null = null
  private warmTimer: NodeJS.Timeout | null = null
  /** When the owner last chatted with this Captain: sent it a message, or opened or typed in its composer. */
  private ownerActiveAt = 0
  /** Set by stopTurn() until the turn it stopped has ended, which is then recorded as stopped. */
  private stopping = false
  /** From a Stop until the next turn in this drain: the chats show the Captain idle while the stopped turn ends. */
  private stopShown = false
  private compactWanted: "button" | "auto" | null = null
  private compacting = false
  /**
   * The system prompt of the turn before a compaction, kept for its summary and /compact passes: writing the
   * summary file changes the file list in it, which would cost /compact the prompt cache.
   */
  private compactionSystemPrompt: string | null = null
  private lastError: string | null = null
  /** The Captain's last reply to the Coordinator and the messages it answered: all a status-only project's ask/wait_for_captain return. */
  lastCoordinatorReply: { ids: string[]; text: string } | null = null
  /** The "@" and "!" picks of the messages this turn answers (shared/runTargets.ts turnPicks), while it runs: the task tools take them. */
  turnPicks: TurnPicks = NO_PICKS
  private readonly waiters = new Set<ReplyWaiter>()
  private readonly workdir: string
  private readonly mcpConfigPath: string
  private readonly mcp: { url: string; token: string }
  private readonly handshakes: McpHandshakes | null
  readonly compactionsDir: string
  /** Its read-only clone of the project's repo, made on first use (server/captainRepo.ts). */
  readonly repo: CaptainRepo

  /** What it runs on now: its chat's own picks (server/chatRuns.ts) over Settings › Coordinator › Captains. */
  private runsOn(): ChatRun {
    return chatRun(this.settings.get(), true, readChatPicks(this.store, this.project.id), this.harnessAllowed)
  }

  /** The CLI it runs on now. */
  private cli(): ManagerCli {
    return this.runsOn().cli
  }

  /** Its model: the chat's pick, else Settings' Captain model for its CLI (null: Codex's default). */
  private model(): string | null {
    return this.runsOn().model
  }

  /** Its effort: the chat's pick, else Settings' Captain effort. */
  private effort(): Effort {
    return this.runsOn().effort
  }

  /** What its chat runs on, with its own picks (CaptainState.runs). */
  chatRuns(): ChatRuns {
    return chatRuns(this.settings.get(), true, readChatPicks(this.store, this.project.id), this.harnessAllowed)
  }

  /** Pick what its chat runs on (null: Settings'); its next turn runs there. Settings and other Captains stay as they are. */
  setChatPicks(picks: ThreadPicks): ChatRuns {
    const checked = checkPicks(picks)
    if (checked.harness && !this.harnessAllowed(checked.harness)) throw new BadRequestError(notAddedMessage(checked.harness))
    writeChatPicks(this.store, this.project.id, checked)
    // A warm process on the old model or harness is dropped or restarted, as after a Settings change.
    this.settingsChanged()
    return this.chatRuns()
  }

  constructor(
    private readonly c: Config,
    private readonly store: Store,
    private readonly hub: Hub,
    mcp: { url: string; token: string; handshakes?: McpHandshakes },
    private readonly settings: SettingsStore,
    private readonly project: Project,
    private readonly report: (content: string, report?: CaptainReport) => void,
    private readonly tuning: CaptainTuning,
    private readonly noticesHandled: (notices: CaptainNoticeEntry[], ok: boolean) => void = () => {},
    private readonly agentMessagesHandled: (messages: CaptainMessage[], reply: string) => void = () => {},
    /** Its project's own Claude login (projectClaudeLogin: its env vars', else its identity's), or null for the rotation's or the global one. */
    private readonly claudeLogin: () => OwnClaudeLogin | null = () => null,
    /** Its identity shows the Coordinator status only, so its replies to the Coordinator report state, not content. */
    private readonly statusOnly: () => boolean = () => false,
    private readonly prs: () => PrLookup | null = () => null,
    private readonly forwardsHandled: (messages: CaptainMessage[], reply: string) => void = () => {},
    private readonly logins: () => AgentLogins | null = () => null,
    gitAuth: () => GitAuth | null = () => null,
    /** The connectors its sessions get: its project's Captain's (docs/connectors.md › Scope). */
    private readonly connectors: () => Promise<SessionConnectors> = () => Promise.resolve(NO_SESSION_CONNECTORS),
    /** Its project's live defaults for new tasks (TaskManager.projectDefaults), the last line of [Project now]. */
    private readonly defaults: () => ProjectDefaults | null = () => null,
    /** Which harnesses the owner has added (Settings › Plugins): a chat pick on a removed one is dropped. */
    private readonly harnessAllowed: (cli: ManagerCli) => boolean = () => true,
    /** A question for Cody to wait for an Inbox item without a Coordinator notice (status only, or a tool result had it). */
    private readonly ownerAsked: (text: string) => void = () => {},
  ) {
    this.loopGuard = new WakeLoopGuard(tuning.loopGuard)
    this.mcp = mcp
    this.handshakes = mcp.handshakes ?? null
    this.workdir = path.join(c.dataDir, "captains", project.id)
    this.compactionsDir = captainCompactionsDir(c.dataDir, project.id)
    fs.mkdirSync(this.workdir, { recursive: true })
    fs.mkdirSync(this.compactionsDir, { recursive: true })
    this.mcpConfigPath = path.join(this.workdir, "mcp.json")
    this.repo = new CaptainRepo({ home: this.workdir, project: () => store.getProject(project.id), auth: gitAuth, tuning: tuning.repo })
  }

  get projectId() {
    return this.project.id
  }

  get active() {
    return this.running || this.queued
  }

  /** Work waiting for the next turn: a message, a wake-up or a compaction. */
  get queued() {
    return this.pending || this.wakeWanted || this.compactWanted !== null
  }

  /** Written before every run. Its connectors name their secrets as ${VAR}: the values are in the run's env only. */
  private writeMcpConfig(connectors: SessionConnectors) {
    fs.writeFileSync(this.mcpConfigPath, mcpConfigJson({ type: "http", url: this.mcp.url, headers: { Authorization: `Bearer ${this.mcp.token}` } }, connectors), { mode: 0o600 })
  }

  /**
   * The connectors this run gets, with their tokens and secret env vars. Every kind of run
   * gets the same, so a summary or /compact keeps the turn's tools (and its prompt cache); only a turn may call them
   * (claudeArgs). Codex runs get none yet.
   */
  private async sessionConnectors(): Promise<SessionConnectors> {
    if (this.cli() !== "claude") return NO_SESSION_CONNECTORS
    try {
      return await this.connectors()
    } catch (err) {
      console.error(`[captain ${this.project.id}] couldn't put its connectors together:`, (err as Error).message)
      return NO_SESSION_CONNECTORS
    }
  }

  send(content: string, { id, attachments = [], source = "coordinator", tool, meta: extra }: CaptainSendOptions = {}): CaptainMessage {
    this.assertNotDeleting()
    // Mid-turn it waits for the next turn: queued (see Store.deliverQueued).
    const meta = { ...extra, source, ...(tool ? { tool } : {}), ...(attachments.length ? { attachments } : {}), ...(this.running ? { queued: true } : {}) }
    const msg = this.store.addCaptainMessage(this.project.id, "user", content.trim(), meta, id)
    this.hub.broadcast({ type: "captain.message", message: msg })
    // The owner writing here (not from a task's chat) is chatting with this Captain: its turn starts a warm process.
    if (source === "cody" && !extra?.viaTask) this.ownerActiveAt = Date.now()
    this.pending = true
    // A hook is an automation, not Cody or the Coordinator stepping in: the loop guard keeps counting.
    if (source !== "hook") {
      this.autoTurns = 0
      this.loopGuard.reset()
      this.clearThrottleTimer()
    }
    this.publishState()
    void this.drain()
    return msg
  }

  /** Edit a message still queued for the next turn. Refused once that turn has taken it. */
  editQueued(id: string, content: string): CaptainMessage {
    return this.queuedChanged(this.store.editQueuedChat("captain_messages", id, this.project.id, content.trim()))
  }

  /** Delete a queued message before a turn reads it. Undo with restoreQueued. */
  cancelQueued(id: string): CaptainMessage {
    return this.queuedChanged(this.store.cancelQueuedChat("captain_messages", id, this.project.id))
  }

  restoreQueued(id: string): CaptainMessage {
    this.assertNotDeleting()
    const since = Number(this.store.getKv(lastTurnKey(this.project.id)) ?? 0)
    const msg = this.queuedChanged(
      this.store.restoreQueuedChat("captain_messages", id, this.project.id, { queued: this.running, at: Math.max(Date.now(), since) }),
    )
    this.pending = true
    this.publishState()
    void this.drain()
    return msg
  }

  private queuedChanged(change: QueuedChatChange): CaptainMessage {
    if (!change.ok) throw queuedChatError(change.reason, "the Captain")
    const msg: CaptainMessage = { role: "user", projectId: this.project.id, ...change.row }
    this.hub.broadcast({ type: "captain.message", message: msg })
    return msg
  }

  /**
   * An agent's message_captain. Like a hook's message it's an automation, so it doesn't reset the loop guard (#58);
   * the guard also sees it, and an agent repeating the same message is held (kept, never dropped) until the
   * throttle ends or something new arrives. `heldUntil` says when, so the server can tell the agent.
   */
  fromAgent(input: AgentCaptainMessage): { message: CaptainMessage; heldUntil: number | null } {
    this.assertNotDeleting()
    const meta: Record<string, unknown> = {
      source: "agent",
      tool: "message_captain",
      taskId: input.taskId,
      taskTitle: input.taskTitle,
      agentMessageId: input.agentMessageId,
      waitSeconds: input.waitSeconds,
    }
    // Only this task-agent entry point can create an FYI. Cody, Coordinator and Captain send paths are unchanged.
    if (input.fyi === true && !input.waitSeconds) {
      const msg = this.store.addCaptainMessage(this.project.id, "user", input.message.trim(), { ...meta, fyi: true })
      this.hub.broadcast({ type: "captain.message", message: msg })
      return { message: msg, heldUntil: null }
    }
    const key = `agent ${input.taskId}: ${input.message}`
    const decision = this.loopGuard.check([key])
    if (!decision.wake) meta.heldUntil = decision.until
    // Mid-turn it waits for the next turn, like send(): queued (see Store.deliverQueued).
    if (this.running) meta.queued = true
    const msg = this.store.addCaptainMessage(this.project.id, "user", input.message.trim(), meta)
    this.hub.broadcast({ type: "captain.message", message: msg })
    if (!decision.wake) {
      this.holdUntil(decision.until)
      if (decision.started) {
        const minutes = Math.max(1, Math.round((decision.until - Date.now()) / 60_000))
        this.report(
          `Loop guard: task ${input.taskId} ("${input.taskTitle}") keeps sending me the same message, so my automatic turns are paused for ${minutes} min. ` +
            `Its messages are kept, not dropped; I'll read them then, or sooner when something new arrives.`,
        )
      }
      this.publishState()
      return { message: msg, heldUntil: decision.until }
    }
    this.loopGuard.record([key])
    this.clearThrottleTimer()
    this.pending = true
    this.publishState()
    void this.drain()
    return { message: msg, heldUntil: null }
  }

  /**
   * Resolves true when a turn answering one of `ids` (null: any Coordinator message) ends, or the Captain goes
   * idle; false after `timeoutMs`. While a waiter holds a reply, it isn't pushed to the Coordinator as well.
   */
  waitForReply(ids: string[] | null, timeoutMs: number): Promise<boolean> {
    if (!this.active) return Promise.resolve(true)
    return new Promise((resolve) => {
      const waiter: ReplyWaiter = {
        ids,
        done: () => {
          clearTimeout(timer)
          this.waiters.delete(waiter)
          resolve(true)
        },
      }
      const timer = setTimeout(() => {
        this.waiters.delete(waiter)
        resolve(false)
      }, timeoutMs)
      timer.unref?.()
      this.waiters.add(waiter)
    })
  }

  nudge() {
    perfMark(`captain:${this.project.id}`, "nudge")
    if (this.wakeTimer) return
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null
      const ready = this.store.unseenCaptainNoticeTasks(this.project.id).some((id) => !id || !BUSY_TASK.has(this.store.getTask(id)?.status ?? "idle"))
      if (!ready) return
      this.wakeWanted = true
      void this.drain()
    }, this.wakeDelay())
    this.wakeTimer.unref?.()
  }

  /**
   * How long a wake-up waits for more updates to share its turn. While another task of the project runs, the full
   * debounce: its update may be seconds away. With none running (the usual end of "start a task, tell me when it's
   * done"), nothing else is coming, and the owner is waiting on this answer.
   */
  private wakeDelay(): number {
    const { wakeDebounceMs, wakeQuietMs } = this.tuning
    if (wakeQuietMs >= wakeDebounceMs) return wakeDebounceMs
    return this.store.hasBusyTask(this.project.id) ? wakeDebounceMs : wakeQuietMs
  }

  stop() {
    this.stopped = true
    this.repo.stop()
    if (this.wakeTimer) clearTimeout(this.wakeTimer)
    this.wakeTimer = null
    this.clearThrottleTimer()
    this.killRun?.()
    this.dropWarm(true)
  }

  /**
   * Cody's Stop: end the turn running now, like Orchestrator.stopTurn. The session is kept, the chat says it was
   * stopped, and whoever waits on the reply (the Coordinator, an agent, a forward's task) hears that Cody stopped it.
   * Its messages count as answered; ones queued meanwhile still get their turn. False when no turn is running.
   */
  stopTurn(): boolean {
    if (!this.running || this.compacting || this.stopped) return false
    this.stopping = true
    this.wakeWanted = false
    if (this.childKind === "turn") this.killRun?.()
    // Every open chat shows it stopped at once, not when the process has ended.
    this.stopShown = true
    this.publishState()
    return true
  }

  private clearThrottleTimer() {
    if (this.throttleTimer) clearTimeout(this.throttleTimer)
    this.throttleTimer = null
  }

  // ---------- its warm claude process (Settings › Coordinator › Warm Claude process, server/warmClaude.ts) ----------

  /**
   * The owner is chatting with this Captain: they sent it a message, or opened or typed in its composer
   * (`prewarm`: then a warm process starts now, so their message's turn needn't wait for Claude Code to start).
   */
  ownerActive(prewarm = false) {
    this.ownerActiveAt = Date.now()
    this.armWarmTimer()
    if (prewarm) void this.prewarm()
  }

  /** Settings were saved: off ends its warm process, a new idle time applies to it now, and one for old settings starts again. */
  settingsChanged() {
    // What its chat runs on may have changed with them.
    this.publishState()
    if (!this.warmOn()) return this.dropWarm()
    this.armWarmTimer()
    if (this.warm && !this.warm.busy) void this.prewarm()
  }

  /** Its warm process now, if any (the bench and the tests read it). */
  warmProcess(): { pid: number | null; turns: number; startedAt: number; usedAt: number; busy: boolean } | null {
    const w = this.warm
    return w?.alive ? { pid: w.pid ?? null, turns: w.turns, startedAt: w.startedAt, usedAt: w.usedAt, busy: w.busy } : null
  }

  /** Settings › Warm Claude process is on for it: Claude Code Captains only (Codex has no stream-json input). */
  private warmOn(): boolean {
    return this.settings.get().captainWarmProcess && this.cli() === "claude" && !this.stopped
  }

  /** How long a warm process may wait for the owner: Settings › Warm Claude process › Idle time, read live. */
  private warmIdleMs(): number {
    const minutes = this.settings.get().captainWarmIdleMinutes
    const m = Number.isFinite(minutes) ? Math.min(CAPTAIN_WARM_IDLE_MINUTES.max, Math.max(CAPTAIN_WARM_IDLE_MINUTES.min, minutes)) : CAPTAIN_WARM_IDLE_MINUTES.default
    return m * this.tuning.warmMinuteMs
  }

  /** Its warm process may run now: the setting is on and the owner chatted with it within the idle time. */
  private warmWanted(): boolean {
    return this.warmOn() && Date.now() < this.ownerActiveAt + this.warmIdleMs()
  }

  /** A warm process may start now: no run is going (it would change the session under it) and no compaction. */
  private mayStartWarm(): boolean {
    return this.warmWanted() && !this.killRun && !this.compacting && !this.store.projectDeletionPending(this.project.id) && Boolean(this.store.getProject(this.project.id))
  }

  /** What a warm process must have been started with to run this launch: warmKey, with the MCP config it names. */
  private launchKey(launch: ChatLaunch): string {
    let mcp = ""
    try {
      mcp = fs.readFileSync(this.mcpConfigPath, "utf8")
    } catch {}
    return warmKey({ bin: launch.bin, args: launch.args, env: launch.env, cwd: this.workdir }, mcp)
  }

  /** `w` can run a turn of this launch on this session: same key, same session, and resumed only if the session has started. */
  private fits(w: WarmClaude, key: string, sessionId: string, resume: boolean): boolean {
    return w.alive && !w.busy && w.key === key && w.sessionId === sessionId && (w.turns > 0 || w.resumed === resume)
  }

  /**
   * The warm process a run goes to, or null for a new process. Only a turn runs warm, in a process started for exactly
   * this launch and session; a stale one goes, and a new one starts for the turn while the owner chats with this
   * Captain. Any other run (a summary, /compact, /context, a cold turn) ends it: it changes the session on disk, which a
   * process started before it wouldn't know.
   */
  private warmFor(kind: RunKind, launch: ChatLaunch, sessionId: string, resume: boolean): WarmClaude | null {
    if (kind !== "turn" || launch.cli !== "claude" || !this.warmWanted()) {
      this.dropWarm()
      return null
    }
    const key = this.launchKey(launch)
    if (this.warm && this.fits(this.warm, key, sessionId, resume)) return this.warm
    this.dropWarm()
    return this.startWarm(launch, key, sessionId, resume)
  }

  private startWarm(launch: ChatLaunch, key: string, sessionId: string, resume: boolean): WarmClaude | null {
    let w: WarmClaude
    try {
      w = new WarmClaude({ bin: launch.bin, args: launch.args, env: launch.env, cwd: this.workdir }, key, sessionId, resume)
    } catch (err) {
      console.warn(`[captain ${this.project.id}] couldn't start a warm Claude process: ${(err as Error).message}`)
      return null
    }
    this.warm = w
    void w.exited().then(() => {
      if (this.warm === w) this.dropWarm()
    })
    this.armWarmTimer()
    return w
  }

  /**
   * Start a warm process for the next turn now (the owner opened its composer, or settings changed), unless one for
   * that launch is already running. The login is the one the turn will most likely pick (heldBy); if it picks another,
   * the turn starts a new one.
   */
  private prewarm(): Promise<void> {
    if (this.warming) return this.warming
    if (!this.mayStartWarm()) return Promise.resolve()
    const warming = (async () => {
      const connectors = await this.sessionConnectors()
      if (!this.mayStartWarm()) return
      const s = this.session()
      // A session Codex started can't be resumed: the turn starts over (runPrompt), with no warm process yet.
      if (s.started && (this.store.getKv(sessionCliKey(this.project.id)) ?? "claude") !== "claude") return
      const login = this.claudeLogin() ? null : (this.logins()?.heldBy(this.loginHolder, "claude") ?? null)
      const launch = this.launch("turn", s.id, s.started, [], login, connectors)
      const key = this.launchKey(launch)
      if (this.warm && this.fits(this.warm, key, s.id, s.started)) return
      this.dropWarm()
      perfMark(`captain:${this.project.id}`, "warm.prestart")
      this.startWarm(launch, key, s.id, s.started)
    })()
      .catch((err) => console.warn(`[captain ${this.project.id}] couldn't prepare a warm Claude process: ${(err as Error).message}`))
      .finally(() => {
        if (this.warming === warming) this.warming = null
      })
    this.warming = warming
    return warming
  }

  /** Its warm process goes when the owner's idle time is up (read live, so a new Settings value applies to it too). */
  private armWarmTimer() {
    if (this.warmTimer) clearTimeout(this.warmTimer)
    this.warmTimer = null
    const w = this.warm
    if (!w) return
    const left = this.warmOn() ? this.ownerActiveAt + this.warmIdleMs() - Date.now() : 0
    if (left <= 0) {
      // A turn running in it ends first; its finish arms this again.
      if (!w.busy) this.dropWarm()
      return
    }
    this.warmTimer = setTimeout(() => this.armWarmTimer(), Math.min(left + 50, 2 ** 31 - 1))
    this.warmTimer.unref?.()
  }

  /** End its warm process: after the turn it's running, or at once (`now`: Box Yard stops, the project goes). */
  dropWarm(now = false) {
    if (this.warmTimer) clearTimeout(this.warmTimer)
    this.warmTimer = null
    const w = this.warm
    if (!w) return
    this.warm = null
    if (now) w.kill()
    else w.close()
  }

  usage(): ContextUsage {
    try {
      const u = JSON.parse(this.store.getKv(usageKey(this.project.id)) ?? "null")
      if (u) return { tokens: u.tokens ?? null, window: u.window ?? null, updatedAt: u.updatedAt ?? null }
    } catch {}
    return { tokens: null, window: null, updatedAt: null }
  }

  private setUsage(tokens: number | null, window?: number | null) {
    const prev = this.usage()
    this.store.setKv(usageKey(this.project.id), JSON.stringify({ tokens, window: window ?? prev.window, updatedAt: Date.now() }))
    this.publishState()
  }

  state(): CaptainState {
    return {
      projectId: this.project.id,
      busy: this.running && !this.stopShown,
      usage: this.usage(),
      compacting: this.compacting,
      compactQueued: this.compactWanted !== null && !this.compacting,
      lastCompaction: lastCompaction(this.compactionsDir),
      compactionsDir: this.compactionsDir,
      error: this.lastError,
      autoTurns: this.autoTurns,
      throttledUntil: this.loopGuard.throttledUntil,
      runs: this.chatRuns(),
    }
  }

  private publishState() {
    try {
      this.hub.broadcast({ type: "captain.state", state: this.state() })
    } catch {}
  }

  requestCompact(trigger: "button" | "auto" = "button") {
    this.assertNotDeleting()
    if (!this.session().started) throw new BadRequestError("This Captain hasn't started a conversation yet, so there is nothing to compact.")
    if (this.compacting || this.compactWanted) return this.state()
    this.compactWanted = trigger
    this.lastError = null
    this.publishState()
    void this.drain()
    return this.state()
  }

  /** What a side thread on this Captain's chat forks (server/sideThreads.ts). Reading it never changes the session. */
  threadHost(): ThreadHost {
    const id = this.project.id
    return {
      cwd: this.workdir,
      session: () => ({ id: this.store.getKv(sessionKey(id)) ?? "", started: this.store.getKv(startedKey(id)) === "1" }),
      systemPrompt: () => this.systemPrompt(),
      readRules: () => this.readRules(),
      tools: CAPTAIN_TOOLS,
      denyRules: () => cloneDenyRules(this.repo.dir),
      cli: () => this.cli(),
      model: () => this.model(),
      effort: () => this.effort(),
      compactionsDir: this.compactionsDir,
      caller: { kind: "captain", projectId: id },
      claudeLogin: () => this.claudeLogin(),
      modelFor: (cli) => settingsModel(this.settings.get(), true, cli),
      login: (cli = this.cli()) => (cli === "claude" && this.claudeLogin() ? null : (this.logins()?.heldBy(this.loginHolder, cli) ?? null)),
      usage: { source: "captain", projectId: id },
    }
  }

  private session() {
    let id = this.store.getKv(sessionKey(this.project.id))
    if (!id) {
      id = randomUUID()
      this.store.setKv(sessionKey(this.project.id), id)
      this.store.setKv(startedKey(this.project.id), null)
    }
    return { id, started: this.store.getKv(startedKey(this.project.id)) === "1" }
  }

  private assertNotDeleting() {
    if (this.store.projectDeletionPending(this.project.id)) throw new ConflictError("This project is being deleted; wait for deletion to finish.")
  }

  private async drain() {
    if (this.running || this.stopped || this.store.projectDeletionPending(this.project.id) || !this.store.getProject(this.project.id)) return
    this.running = true
    this.publishState()
    try {
      while (!this.stopped && (this.pending || this.wakeWanted || this.compactWanted)) {
        // A turn after a stopped one (for a message queued meanwhile): the chats showed idle from the Stop.
        if (this.stopShown) {
          this.stopShown = false
          this.publishState()
        }
        if (this.compactWanted) await this.doCompact()
        else if (this.pending) {
          this.pending = false
          this.wakeWanted = false
          await this.turn()
        } else {
          this.wakeWanted = false
          // A message no turn has answered yet gets that turn, never a wake-up telling the Captain no one wrote.
          if (this.unansweredUserMessages().some((m) => !heldNow(m))) await this.turn()
          else await this.autoTurn()
        }
      }
    } catch (err) {
      // stop() killed the turn and closed the database under it: nothing left to record.
      if (!this.stopped) throw err
    } finally {
      this.running = false
      this.stopping = false
      this.stopShown = false
      this.publishState()
      for (const w of [...this.waiters]) w.done()
    }
  }

  private owner(): string {
    return this.settings.get().ownerName
  }

  private unansweredUserMessages(): CaptainMessage[] {
    const since = Number(this.store.getKv(lastTurnKey(this.project.id)) ?? 0)
    return this.store.captainTurnInputs(this.project.id, since)
  }

  /**
   * On startup (CaptainManager.resume). A turn that Box Yard's stop cut off before it replied (its openTurnKey is
   * still set) gets its messages back, and they and any queued meanwhile get a turn of their own, triggered by
   * whoever sent them. Without this they counted as answered, and the next wake-up told the Captain no one had written.
   */
  resume() {
    const open = this.store.getKv(openTurnKey(this.project.id))
    if (open !== null) {
      this.store.setKv(lastTurnKey(this.project.id), open)
      this.store.setKv(openTurnKey(this.project.id), null)
      this.retrying = true
    }
    if (!this.unansweredUserMessages().length) {
      this.retrying = false
      return
    }
    this.pending = true
    this.publishState()
    void this.drain()
  }

  private async turn() {
    const answering = this.unansweredUserMessages()
    const codex = this.cli() === "codex"
    const note = codex ? codexAttachmentNote : attachmentNote
    const messages = answering
      .map((m) => `[${sourceLabel(m, this.owner())}]\n${m.content}${forwardedQueueNote(m)}${note(m.meta?.attachments, this.owner())}${pickNotes(m.meta, this.owner(), false)}`)
      .filter((text) => text.trim())
    const retry = this.retrying
    this.retrying = false
    if (!messages.length) return
    // Codex sees attached images with the message itself; Claude Code opens them with Read.
    const images = codex ? answering.flatMap((m) => attachedImages(m.meta?.attachments)) : []
    // Messages sent during the last turn move to now, right before this turn's reply.
    const moved = this.store.deliverQueued("captain_messages", answering.map((m) => m.id), this.project.id)
    for (const d of moved) {
      const m = answering.find((x) => x.id === d.id)!
      this.hub.broadcast({ type: "captain.message", message: { ...m, createdAt: d.createdAt, meta: d.meta } })
    }
    // Until the turn replies, a stop can still cut it off: remember where it took its messages from (see resume).
    this.store.setKv(openTurnKey(this.project.id), this.store.getKv(lastTurnKey(this.project.id)) ?? "0")
    this.store.setKv(lastTurnKey(this.project.id), String(Math.max(Date.now(), ...moved.map((d) => d.createdAt)) + 1))
    const entries = this.store.takeUnseenCaptainNoticeEntries(this.project.id)
    const notices = entries.map((n) => n.content)
    const named = await namedState(
      answering.map((m) => m.content).join("\n\n"),
      { tasks: this.store.listTasks({ projectId: this.project.id }) },
      { store: this.store, prs: this.prs() },
      NAMED_TASKS_HEADING,
    )
    const prompt = [updatesBlock("Project updates since your last turn", notices), named, retry ? RETRY_NOTE : null, messages.join("\n\n")]
      .filter(Boolean)
      .join("\n\n")
    const sources = new Set(answering.map(captainSourceOf))
    const ask: RunAsk = {
      trigger: TRIGGER_RANK.find((s) => sources.has(s)) ?? null,
      replySource: sources.has("coordinator") ? "coordinator" : undefined,
      requestedAt: Math.min(...answering.map((m) => m.createdAt)),
      images,
    }
    this.turnPicks = turnPicks(answering.map((m) => m.meta))
    let result: RunResult
    try {
      result = await this.runPrompt(prompt, false, ask, (reply) => {
        // Replied (or failed with an error shown in the chat): the messages are answered. A stop that killed the
        // turn before its reply leaves the mark for resume.
        if (reply.ok || !this.stopped) this.store.setKv(openTurnKey(this.project.id), null)
        this.replyUpward(answering, reply)
      })
    } finally {
      this.turnPicks = NO_PICKS
    }
    this.handled(entries, result.ok)
    const said = result.ok
      ? result.text.trim()
      : result.stopped
        ? withOwner(CAPTAIN_STOPPED_REPLY, this.owner())
        : `The Captain hit an error: ${result.error.slice(0, 500)}`
    const fromAgents = answering.filter((m) => captainSourceOf(m) === "agent")
    if (fromAgents.length) {
      try {
        this.agentMessagesHandled(fromAgents, said)
      } catch (err) {
        console.error(`[captain ${this.project.id}] after-turn agent message handling failed:`, err)
      }
    }
    const forwards = answering.filter((m) => captainSourceOf(m) === "cody" && forwardedFromTask(m.meta))
    if (forwards.length) {
      try {
        this.forwardsHandled(forwards, said === NO_UPDATE ? "" : said)
      } catch (err) {
        console.error(`[captain ${this.project.id}] after-turn forward handling failed:`, err)
      }
    }
  }

  /**
   * The Coordinator hears the Captain's reply to its messages as a pushed update, like a task notice, so
   * send_to_captain needs no blocking wait. An ask/wait_for_captain still waiting gets it in its tool result instead.
   */
  private replyUpward(answered: CaptainMessage[], result: TurnReply) {
    const fromCoordinator = answered.filter((m) => captainSourceOf(m) === "coordinator")
    const asked = fromCoordinator.map((m) => m.id)
    if (!asked.length) return
    const said = result.ok ? result.text.trim() : result.stopped ? withOwner(CAPTAIN_STOPPED_REPLY, this.owner()) : `I hit an error: ${result.error.slice(0, 500)}`
    const question = this.ownerQuestionOf(result)
    // A status-only project's question goes to Cody's Inbox: the Coordinator hears only that it went there.
    const sealed = question !== null && this.statusOnly()
    const text = sealed ? withOwner(STATUS_ONLY_OWNER_QUESTION, this.owner()) : said
    this.lastCoordinatorReply = { ids: asked, text: text === NO_UPDATE ? "" : text.slice(0, TOOL_REPLY_MAX) }
    const takers = [...this.waiters].filter((w) => !w.ids || w.ids.some((id) => asked.includes(id)))
    const taken = new Set(takers.flatMap((w) => w.ids ?? asked))
    for (const w of takers) w.done()
    const replyTo = asked.filter((id) => !taken.has(id))
    // The Coordinator got it in its tool result (or, status only, mustn't see it): it still waits for an Inbox item.
    if (question !== null && (sealed || !replyTo.length)) this.ownerAsked(question)
    if (!replyTo.length) return
    if (!text || text === NO_UPDATE) return
    // Stopped by Cody: an FYI, unless the Coordinator was waiting on the reply to act on it. A question for Cody is
    // never one: it wakes the Coordinator, which files it (in a status-only project the stand-in line is an FYI).
    const { wake } = captainReplyWakes({
      ok: result.ok || Boolean(result.stopped),
      text,
      fyi: sealed || (question === null && Boolean(result.fyi || result.stopped)),
      coordinatorWaits: this.coordinatorWaits(fromCoordinator.filter((m) => replyTo.includes(m.id))),
      ownerName: this.owner(),
    })
    const filed = question !== null && !sealed ? { ownerQuestion: true } : {}
    this.report(text.slice(0, TOOL_REPLY_MAX), { replyTo, ...(wake ? {} : { fyi: true }), ...filed })
  }

  /**
   * The Coordinator acts on the reply to these messages itself: it said so (act_on_reply), or it sent the same turn's
   * request to other Captains too, a fan-out whose answers it combines.
   */
  private coordinatorWaits(messages: CaptainMessage[]): boolean {
    return messages.some((m) => {
      if (m.meta?.actOnReply === true) return true
      const turn = m.meta?.coordinatorTurn
      return typeof turn === "string" && this.store.coordinatorTurnProjects(turn, m.createdAt).length > 1
    })
  }

  /** An automatic wake-up's report to the Coordinator, unless the Captain had nothing to say. */
  private reportAuto(reply: TurnReply) {
    const text = reply.text.trim()
    if (!reply.ok || !text || text === NO_UPDATE) return
    if (this.ownerQuestionOf(reply) !== null) return this.askOwner(text)
    const { wake } = captainReplyWakes({ ok: true, text, fyi: Boolean(reply.fyi), ownerName: this.owner() })
    this.report(text, wake ? {} : { fyi: true })
  }

  /** The question for Cody a reply holds (it ended with the owner-question line, shared/ownerQuestions.ts), or null. */
  private ownerQuestionOf(reply: TurnReply): string | null {
    const text = reply.ok && reply.ownerQuestion ? reply.text.trim() : ""
    return text && text !== NO_UPDATE ? text : null
  }

  /**
   * A question for Cody that no Coordinator message asked for (an automatic wake-up, Cody's own chat, an agent): it
   * goes up like an automatic report and always wakes the Coordinator, which files it in Cody's Inbox. A status-only
   * project's goes straight to the Inbox, and the Coordinator never sees it.
   */
  private askOwner(text: string) {
    if (this.statusOnly()) return this.ownerAsked(text)
    this.report(text.slice(0, TOOL_REPLY_MAX), { ownerQuestion: true })
  }

  /** Tell the manager which notices this turn covered (a notes retro's leftovers are settled then). */
  private handled(entries: CaptainNoticeEntry[], ok: boolean) {
    if (!entries.length) return
    try {
      this.noticesHandled(entries, ok)
    } catch (err) {
      console.error(`[captain ${this.project.id}] after-turn notice handling failed:`, err)
    }
  }

  private async autoTurn() {
    const queued = this.store.peekUnseenCaptainNoticeEntries(this.project.id)
    if (!queued.length) return
    const decision = this.loopGuard.check(queued.map((n) => n.loopKey))
    if (!decision.wake) {
      // Throttled, never dropped: the updates stay queued and go out with the next wake.
      this.holdUntil(decision.until)
      if (decision.started) {
        const minutes = Math.max(1, Math.round((decision.until - Date.now()) / 60_000))
        this.report(
          `Loop guard: the same task update${queued.length === 1 ? "" : "s"} kept waking me with nothing new, so my automatic wake-ups are paused for ${minutes} min. ` +
            `${queued.length} update${queued.length === 1 ? " is" : "s are"} queued, not dropped. I'll handle them then, or sooner when a new task event or a message arrives.`,
        )
      }
      this.publishState()
      return
    }
    this.clearThrottleTimer()
    const entries = this.store.takeUnseenCaptainNoticeEntries(this.project.id)
    if (!entries.length) return
    this.loopGuard.record(entries.map((n) => n.loopKey))
    this.autoTurns++
    const notices = entries.map((n) => n.content)
    const result = await this.runPrompt(
      [
        updatesBlock("Project updates since your last turn", notices),
        withOwner(
          `(Automatic wake-up: there is no new message from Cody or the Coordinator. Decide whether a project-local next step is needed. If Cody or the Coordinator should hear about it, say so in a line or two. If nothing needs reporting, reply with exactly ${NO_UPDATE} and nothing else.)`,
          this.owner(),
        ),
      ].join("\n\n"),
      true,
      { trigger: "updates", requestedAt: Math.min(...entries.map((n) => n.createdAt)) },
    )
    this.handled(entries, result.ok)
    if (!result.ok && !result.stopped) this.report(`Captain for ${this.project.name} hit an error: ${result.error.slice(0, 500)}`)
  }

  /** Wake up again when the throttle ends, to deliver whatever queued up meanwhile. */
  private holdUntil(until: number) {
    if (this.throttleTimer) return
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null
      // Agent messages the guard held are answered in a turn of their own; task updates wait for the next wake.
      if (this.unansweredUserMessages().length) {
        this.pending = true
        void this.drain()
      } else this.nudge()
    }, Math.max(0, until - Date.now()))
    this.throttleTimer.unref?.()
  }

  /**
   * The project as it stands, right before every Captain prompt's messages. The notes (exactly what agents get) are
   * listed when they changed since this session last saw them; otherwise one line says they're unchanged. It ends
   * with the live defaults for new tasks: last, next to the messages, so they beat a saved summary read earlier.
   */
  private projectNow(): { text: string; notesHash: string } {
    const tasks = this.store
      .listTasks({ projectId: this.project.id })
      .filter((t) => t.status !== "done")
      .map((t) => briefTask(t, this.owner()))
    const notes = this.notesNow()
    const defaults = this.defaults()
    return {
      text: [
        `[Project now: ${this.project.name}]`,
        this.project.repo ? `Repo: ${this.project.repo} (${this.project.baseBranch})${this.cloneLine()}` : "No repo.",
        notes.text,
        tasks.length ? `Open tasks:\n${tasks.join("\n")}` : "No open tasks.",
        defaults ? projectDefaultsLine(defaults) : null,
      ]
        .filter(Boolean)
        .join("\n"),
      notesHash: notes.hash,
    }
  }

  /** How fresh its read-only clone is, after the [Project now] repo line (Claude Code only: Codex has no file tools). */
  private cloneLine(): string {
    if (this.cli() !== "claude") return ""
    const c = this.repo.brief()
    if (!c) return ". Your read-only clone isn't made yet: repo_clone makes it."
    const failed = c.error ? `; its last fetch failed (${c.error})` : ""
    return `. Your read-only clone: synced ${ago(Date.now() - c.syncedAt)}${c.commit ? ` at ${c.commit}` : ""}${failed}.`
  }

  private notesNow(): { text: string; hash: string } {
    const r = budgetNotes(this.store.listNotes(this.project.id), noteBudgetOf(this.settings.get(), this.store.getProject(this.project.id)))
    const listed = r.shown.map(noteLine)
    const hash = createHash("sha1").update(`${budgetLine(r)}\n${listed.join("\n")}`).digest("hex").slice(0, 16)
    const lines: string[] = []
    if (!r.count) lines.push(`Notes: none yet (budget: ${r.maxNotes} notes, ~${shortTokens(r.maxTokens)} tokens).`)
    else if (this.store.getKv(notesSeenKey(this.project.id)) === hash) lines.push(`Notes: unchanged since you last saw them (${budgetLine(r)}). list_notes shows them with ids.`)
    else lines.push(`Notes, as agents get them (${budgetLine(r)}; list_notes shows ids):`, ...listed)
    if (r.over) lines.push(withOwner(pruneAdvice(r), this.owner()))
    return { text: lines.join("\n"), hash }
  }

  /**
   * Run a turn. Its reply goes up once, as soon as it's final: an automatic wake-up's report to the Coordinator, or
   * `upward` for a turn answering messages.
   */
  private async runPrompt(body: string, auto = false, ask: RunAsk = {}, upward?: (reply: TurnReply) => void): Promise<RunResult> {
    this.lastError = null
    this.publishState()
    let relayed = false
    const relay = (reply: TurnReply) => {
      if (relayed) return
      relayed = true
      if (auto) this.reportAuto(reply)
      else upward?.(reply)
      // A question for Cody goes up even when the turn answered Cody (who may have left) or an agent. A turn that
      // answered the Coordinator already took it up (replyUpward).
      const question = auto || ask.replySource === "coordinator" ? null : this.ownerQuestionOf(reply)
      if (question !== null) this.askOwner(question)
    }
    ask = { ...ask, onResult: (r) => relay({ ok: true, error: "", ...r }) }
    let now = this.projectNow()
    const stoppedNote = this.store.getKv(stoppedKey(this.project.id)) ? withOwner(STOPPED_NOTE, this.owner()) : null
    if (stoppedNote) body = `${stoppedNote}\n\n${body}`
    const recapFile = this.store.getKv(recapKey(this.project.id))
    const s = this.session()
    // A /compact keeps the session; Codex's compaction starts a new one, which gets the whole summary.
    const compacted = recapFile ? this.recap(recapFile, { compacted: s.started }) : null
    // A session the other CLI started can't be resumed: start over the same way as when it's gone.
    const switched = s.started && (this.store.getKv(sessionCliKey(this.project.id)) ?? "claude") !== this.cli()
    let result: RunResult = switched
      ? { ok: false, error: "session not found: it belongs to the other CLI", text: "", raw: "", sessionId: null }
      : await this.run([compacted, now.text, body].filter(Boolean).join("\n\n"), s.id, s.started, "turn", ask)
    // Its login hit its usage limit or was refused: once more on the next one (a Codex thread another login's home
    // doesn't have starts over below, like any missing session). A turn Cody stopped stays stopped.
    if (!result.stopped)
      result = await retryOnNextLogin(this.logins(), result, () => {
        const again = this.session()
        return this.run([compacted, now.text, body].filter(Boolean).join("\n\n"), again.id, again.started, "turn", ask)
      })
    if (!result.ok && !result.stopped && s.started && MISSING_SESSION.test(result.error)) {
      const fresh = randomUUID()
      this.store.setKv(sessionKey(this.project.id), fresh)
      // A new session hasn't seen the notes.
      this.store.setKv(notesSeenKey(this.project.id), null)
      now = this.projectNow()
      const recap = this.store
        .listCaptainMessages(this.project.id, 30)
        .filter((m) => (m.role === "user" || m.role === "assistant") && m.meta?.cancelled !== true)
        .map((m) => `[${m.role}] ${m.content.slice(0, 800)}`)
        .join("\n")
      const last = recapFile ? { file: recapFile } : lastCompaction(this.compactionsDir)
      const saved = last ? this.recap(last.file, { lead: RESET_LEAD }) : null
      // The history first and labelled as such; [Project now] (ending with the live defaults) and the messages last.
      result = await this.run(resetPrompt(saved, "Earlier Captain conversation", recap, `${now.text}\n\n${body}`), fresh, false, "turn", ask)
    }
    if (result.ok) this.store.setKv(notesSeenKey(this.project.id), now.notesHash)
    if (result.ok && recapFile) this.store.setKv(recapKey(this.project.id), null)
    this.stopping = false
    this.lastError = !result.ok && !result.stopped ? result.error.slice(0, 1500) : null
    this.publishState()
    if (result.ok && stoppedNote) this.store.setKv(stoppedKey(this.project.id), null)
    if (result.stopped) {
      this.store.setKv(stoppedKey(this.project.id), "1")
      const msg = this.store.addCaptainMessage(this.project.id, "error", withOwner(STOPPED_LINE, this.owner()), { ...STOPPED_META })
      this.hub.broadcast({ type: "captain.message", message: msg })
    } else if (!result.ok) {
      const msg = this.store.addCaptainMessage(this.project.id, "error", `The Captain hit an error: ${result.error.slice(0, 1500)}`)
      this.hub.broadcast({ type: "captain.message", message: msg })
    }
    relay(result)
    this.checkAutoCompact()
    return result
  }

  private checkAutoCompact() {
    if (this.compactWanted || this.compacting) return
    const { orchestratorAutoCompact: ac } = this.settings.get()
    const u = this.usage()
    const threshold = compactThreshold(ac, u.window)
    if (threshold === null || u.tokens === null) return
    const cap = u.window ? Math.floor(u.window * MAX_THRESHOLD_SHARE) : Infinity
    if (u.tokens >= Math.min(threshold, cap)) {
      this.compactWanted = "auto"
      this.publishState()
    }
  }

  /** This project's tasks updated or mentioned since the previous compaction, so the tools can find it by task. */
  private compactionTaskSnapshots(): CompactionTaskSnapshot[] {
    const previous = lastCompaction(this.compactionsDir)?.at ?? 0
    return compactionTaskSnapshots(this.store, this.store.listTasks({ projectId: this.project.id }), previous, this.mentionedSince(previous))
  }

  private mentionedSince(at: number): Set<string> {
    const messages = this.store.listCaptainMessages(this.project.id, 1000).filter((m) => m.createdAt >= at)
    return mentionedTaskIds(messages.flatMap((m) => [m.content, m.meta]))
  }

  /**
   * The summary prompt, with the previous summary to carry forward and the project's tasks in play as they are
   * now: busy ones, and those updated or mentioned since the previous compaction.
   */
  private summaryPrompt(): string {
    const last = lastCompaction(this.compactionsDir)
    let previous: { at: number; markdown: string } | null = null
    try {
      if (last) previous = { at: last.at, markdown: readCompactionFile(last.file) }
    } catch {}
    const since = last?.at ?? 0
    const ids = new Set([
      ...this.store
        .listTasks({ projectId: this.project.id })
        .filter((t) => t.updatedAt >= since)
        .map((t) => t.id),
      ...this.mentionedSince(since),
    ])
    const liveTasks = liveTaskLines(this.store, ids, { projectId: this.project.id, busy: true })
    return summaryPrompt(captainSummaryPrompt(this.project, this.owner()), { previous, liveTasks })
  }

  /**
   * A saved summary as a prompt block, with the current state of the project's tasks it names. Right after a
   * /compact (`compacted`) only that state: the CLI's own summary carries the rest.
   */
  private recap(file: string, opts: { lead?: string; compacted?: boolean } = {}): string | null {
    let markdown: string
    try {
      markdown = readCompactionFile(file)
    } catch {
      return null
    }
    const live = liveTaskLines(this.store, mentionedTaskIds([summaryBody(markdown)]), { projectId: this.project.id })
    return opts.compacted ? afterCompactBlock(file, markdown, live, this.owner()) : recapBlock(file, markdown, live, opts.lead, this.owner())
  }

  private async doCompact() {
    const trigger = this.compactWanted ?? "button"
    this.compactWanted = null
    this.compacting = true
    this.lastError = null
    this.publishState()
    try {
      const s = this.session()
      const before = this.usage().tokens
      const cli = this.cli()
      const model = this.model() ?? "codex"
      this.compactionSystemPrompt = this.systemPrompt()
      const summary = await this.run(this.summaryPrompt(), s.id, true, "summary")
      const text = cleanSummary(summary.text)
      if (!summary.ok || !summaryLooksValid(text)) {
        throw new Error(`couldn't write the summary first (${summary.error || "empty or malformed reply"}), so the context was not compacted`)
      }
      const meta = { at: Date.now(), sessionId: s.id, model, trigger, tokensBefore: before, heading: `Captain compaction summary: ${this.project.name}` }
      const { markdownFile: file } = writeCompaction(this.compactionsDir, meta, text, this.compactionTaskSnapshots())
      let after: { tokens: number; window: number } | null = null
      if (cli === "codex") {
        // Codex has no /compact to run headless: the next turn starts a new session from this summary (recapKey).
        this.store.setKv(sessionKey(this.project.id), randomUUID())
        this.store.setKv(startedKey(this.project.id), null)
        this.compactionSystemPrompt = null
        this.setUsage(null)
      } else {
        const compact = await this.run(compactCommand(this.owner()), s.id, true, "compact")
        if (!compact.ok) throw new Error(`/compact failed: ${compact.error}`)
        let id = s.id
        if (compact.sessionId && compact.sessionId !== s.id) {
          id = compact.sessionId
          this.store.setKv(sessionKey(this.project.id), id)
        }
        this.compactionSystemPrompt = null
        const report = await this.run("/context", id, true, "context")
        after = report.ok ? parseContextReport(report.raw) : null
        this.setUsage(after?.tokens ?? null, after?.window)
      }
      finishCompaction(file, after?.tokens ?? null)
      // The summary may not carry every note: list them again on the next turn, after the summary itself.
      this.store.setKv(notesSeenKey(this.project.id), null)
      this.store.setKv(recapKey(this.project.id), file)
      const msg = this.store.addCaptainMessage(
        this.project.id,
        "notice",
        `Context compacted${before ? ` from ${formatTokens(before)}` : ""}${after ? ` to ${formatTokens(after.tokens)} tokens` : ""} (${trigger === "auto" ? "automatic" : "button"}). Summary saved to ${file}.`,
        { kind: "compaction" },
      )
      this.hub.broadcast({ type: "captain.message", message: msg })
      // Only this line: queued task updates still go to the Captain on its next wake.
      this.store.markCaptainMessageSeen(msg.id)
    } catch (err) {
      this.lastError = `Compaction skipped: ${(err as Error).message}`
      const m = this.store.addCaptainMessage(this.project.id, "error", this.lastError)
      this.hub.broadcast({ type: "captain.message", message: m })
    } finally {
      this.compacting = false
      this.compactionSystemPrompt = null
      this.publishState()
    }
  }

  private claudeArgs(kind: RunKind, sessionId: string, resume: boolean, connectors: SessionConnectors = NO_SESSION_CONNECTORS): string[] {
    const st = this.settings.get()
    const session = resume ? ["--resume", sessionId] : ["--session-id", sessionId]
    const model = ["--model", this.model() ?? st.captainModel]
    // Same tools, system prompt and effort on every kind of run, so the summary and /compact passes hit the
    // turn's prompt cache (see Orchestrator.claudeArgs).
    return [
      "-p",
      ...(kind === "context" ? [] : ["--output-format", "stream-json", "--verbose"]),
      "--strict-mcp-config",
      "--mcp-config",
      this.mcpConfigPath,
      "--tools",
      CAPTAIN_TOOLS,
      // Only a turn may use them: with no allow rules, dontAsk denies every call.
      ...(kind === "turn" ? ["--allowedTools", ["mcp__boxyard", ...connectors.allowed, ...CHAT_ALLOWED_TOOLS, ...this.readRules()].join(",")] : []),
      // Its reply shows in the chat as it's written (Settings › Coordinator › Stream Captain replies).
      ...(kind === "turn" && st.captainStreamReplies ? ["--include-partial-messages"] : []),
      // Its clone is read-only whatever tools it has: no edit there.
      "--disallowedTools",
      cloneDenyRules(this.repo.dir).join(","),
      "--permission-mode",
      "dontAsk",
      "--append-system-prompt",
      (kind === "summary" || kind === "compact" ? this.compactionSystemPrompt : null) ?? this.systemPrompt(),
      ...session,
      ...model,
      "--effort",
      this.effort(),
    ]
  }

  /** Box Yard's part of the system prompt. Settings are read here, so changes apply from the next run. */
  private systemPrompt(): string {
    const st = this.settings.get()
    const clone = this.cli() === "claude" ? this.repo.dir : null
    const project = this.store.getProject(this.project.id)
    const cursor = ((project ?? this.project).agentCli ?? st.agentCli) === "cursor"
    const base = `${captainPrompt(this.project, st.ownerName, noteBudgetOf(st, project), this.statusOnly(), clone)}\n\n${routingInstructions(st, { compact: true, cursor })}\n\n${compactionIndexPrompt(new CompactionIndex(this.store, `captain:${this.project.id}`, this.compactionsDir))}`
    return this.cli() === "codex" ? `${base}\n\n${codexManagerNote(st.ownerName)}` : base
  }

  private readRules(): string[] {
    return [`Read(/${this.compactionsDir}/**)`, `Read(/${uploadsDir(this.c.dataDir)}/**)`, `Read(/${this.repo.dir}/**)`]
  }

  private get loginHolder() {
    return `captain:${this.project.id}`
  }

  /**
   * The login this run takes from the rotation (docs/logins.md), or null for the usual one: the project's own Claude
   * login (its env vars', else its identity's) wins. A summary, compaction or /context continues the turn's session, so it keeps the turn's login.
   */
  private pickLogin(kind: RunKind, resume: boolean): PickedLogin | null {
    const cli = this.cli()
    if (cli === "claude" && this.claudeLogin()) return null
    return this.logins()?.pick({ harness: cli, holder: this.loginHolder, resume: resume || kind !== "turn" }) ?? null
  }

  /** How this run starts: Claude Code with its flags, or Codex (which has no /compact or /context: see doCompact). */
  private launch(kind: RunKind, sessionId: string, resume: boolean, images: string[], login: PickedLogin | null, connectors: SessionConnectors = NO_SESSION_CONNECTORS): ChatLaunch {
    const logins = this.logins()
    if (this.cli() === "codex") {
      // Codex logs in with the rotation's login, else Settings › Credentials' Codex login: project identities have no
      // Codex login of their own.
      return codexChatLaunch({
        c: this.c,
        credentials: login && logins ? logins.codexCredentials(login) : this.settings.credentials,
        loginId: login?.id ?? null,
        loginRef: rotationLoginRef(login),
        mcp: this.mcp,
        resume: resume ? sessionId : null,
        model: this.model(),
        effort: this.effort(),
        instructions: (kind === "summary" ? this.compactionSystemPrompt : null) ?? this.systemPrompt(),
        images,
      })
    }
    this.writeMcpConfig(connectors)
    const [bin, ...pre] = this.c.claudeBin.split(" ")
    // Its project's own Claude login (its env vars', else its identity's), else the rotation's (docs/logins.md), else
    // the server's env vars or Settings › Credentials, read on every run so a saved token works without a restart.
    const own = this.claudeLogin()
    const added = !own && login && !isCredentialsLogin(login.id) ? login : null
    const env = serverClaudeEnv(own?.env ?? added?.env ?? null, this.settings.credentials.claudeEnv(), this.settings.get().claudeTelemetry)
    const loginRef = rotationLoginRef(added) ?? chatClaudeLogin(env, own)
    // The connectors' values: only this process's env holds them (its MCP config names them as ${VAR}).
    Object.assign(env, connectors.env)
    return { cli: "claude", bin: bin!, args: [...pre, ...this.claudeArgs(kind, sessionId, resume, connectors)], env, translate: null, after() {}, login: loginRef }
  }

  /** One run of the CLI, with the connectors it gets put together first. */
  private async run(prompt: string, sessionId: string, resume: boolean, kind: RunKind = "turn", ask: RunAsk = {}): Promise<RunResult> {
    const connectors = await this.sessionConnectors()
    // A warm process being started for the next turn (prewarm): this run takes it, or drops it, once it's there.
    if (this.warming) await this.warming
    return this.spawnRun(prompt, sessionId, resume, kind, ask, connectors)
  }

  /**
   * One run: a turn in its warm process when it has one for this launch (warmFor), else a new process. A warm process
   * that ends before it has started the turn hands it to a new process (`cold`), with the login it already picked.
   */
  private spawnRun(
    prompt: string,
    sessionId: string,
    resume: boolean,
    kind: RunKind,
    ask: RunAsk,
    connectors: SessionConnectors,
    retry: { cold: true; login: PickedLogin | null } | null = null,
  ): Promise<RunResult> {
    return new Promise((resolve) => {
      // Codex compacts on its own and has no /context: doCompact starts a fresh session from the summary instead.
      if (this.cli() === "codex" && (kind === "compact" || kind === "context")) return resolve({ ok: true, error: "", text: "", raw: "", sessionId: null })
      // Stopped while it was still setting up: nothing to start.
      if (kind === "turn" && this.stopping) return resolve({ ok: false, stopped: true, error: withOwner(STOPPED_LINE, this.owner()), text: "", raw: "", sessionId: null })
      const login = retry ? retry.login : this.pickLogin(kind, resume)
      const launch = this.launch(kind, sessionId, resume, ask.images ?? [], login, connectors)
      const cliName = launch.cli === "codex" ? `codex (${this.c.codexBin})` : `claude (${this.c.claudeBin})`
      const effort = this.effort()
      const warm = retry ? (this.dropWarm(), null) : this.warmFor(kind, launch, sessionId, resume)
      // Its reply into the chat as it's written, without what the chat never shows (shared/captainStream.ts).
      const streamer = kind === "turn" && launch.cli === "claude" && this.settings.get().captainStreamReplies ? new CaptainStreamer() : null
      const clock = new TurnClock()

      let child: ChildProcess | null = null
      perfMark(`captain:${this.project.id}`, `${warm ? "warm" : "spawn"}.${kind}`)
      if (!warm) {
        try {
          child = spawn(launch.bin, launch.args, { cwd: this.workdir, env: launch.env, stdio: ["pipe", "pipe", "pipe"] })
        } catch (err) {
          resolve({ ok: false, error: `Couldn't start ${launch.cli}: ${(err as Error).message}`, text: "", raw: "", sessionId: null, login })
          return
        }
      }
      const cold = child
      const kill = warm ? () => warm.kill() : () => void cold!.kill("SIGTERM")
      this.killRun = kill
      this.childKind = kind
      let stderr = ""
      let buf = ""
      let raw = ""
      let said = ""
      let fyi = false
      let ownerQuestion = false
      let sawResult = false
      let resultError: string | null = null
      let settled = false
      let seenSession: string | null = null
      let resultUsage: ReturnType<typeof resultUsageObject> = null
      let resultSessionUsage: ReturnType<typeof sessionUsageOf> = null
      let resultCostUsd: number | null = null
      let resultDurationMs: number | null = null
      let resultModel: string | null = null
      const startedAt = Date.now()
      const quiet = kind !== "turn"
      const timer = setTimeout(kill, TURN_TIMEOUT_MS)
      /** The turn's last reply, where the chat's timing chip goes. */
      let reply: CaptainMessage | null = null

      const onLine = (line: string) => {
        if (launch.translate) {
          for (const m of launch.translate(line)) onMsg(m)
          return
        }
        let msg: any
        try {
          msg = JSON.parse(line)
        } catch {
          return
        }
        onMsg(msg)
      }
      const onMsg = (msg: any) => {
        // stop() closed the database; the run's last lines have nowhere to go.
        if (this.stopped) return
        if (typeof msg.session_id === "string") seenSession = msg.session_id
        clock.line(msg)
        if (msg.type === "rate_limit_event") return void recordLimits(this.store, this.hub, launch.login, limitsOf(msg), typeof msg.at === "number" ? msg.at : Date.now())
        if (msg.type === "stream_event") {
          if (!streamer || msg.parent_tool_use_id) return
          const ev = msg.event
          if (ev?.type === "content_block_start" && ev.content_block?.type === "text") streamer.reset()
          else if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta.text === "string") {
            const chunk = streamer.push(ev.delta.text)
            if (chunk) this.hub.broadcast({ type: "captain.delta", projectId: this.project.id, text: chunk.text, ...(chunk.reset ? { reset: true } : {}) })
          }
          return
        }
        if (msg.type === "system" && msg.subtype === "init") {
          if (kind === "turn") {
            // Codex names its own thread: that's the session the next turn resumes.
            if (launch.cli === "codex" && seenSession) this.store.setKv(sessionKey(this.project.id), seenSession)
            this.store.setKv(startedKey(this.project.id), "1")
            this.store.setKv(sessionCliKey(this.project.id), launch.cli)
          }
          return
        }
        if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
          const tokens = msg.message.model === "<synthetic>" || kind !== "turn" ? null : contextTokens(msg.message.usage)
          if (tokens) this.setUsage(tokens)
          // The hidden FYI line says whether the Coordinator must wake for this reply; nobody sees it.
          const marked = takeFyiMarker(
            msg.message.content
              .filter((b: any) => b.type === "text")
              .map((b: any) => b.text)
              .join("")
              .trim(),
          )
          if (marked.fyi) fyi = true
          // The hidden owner-question line: the reply holds a question for Cody (shared/ownerQuestions.ts).
          const question = takeOwnerQuestionMarker(marked.text)
          if (question.asked) ownerQuestion = true
          // The hidden next-step block becomes chips under the reply; reports upward don't carry it.
          const parsed = parseNextSteps(question.text)
          const text = parsed.content.trim()
          if (text) said = said ? `${said}\n\n${text}` : text
          streamer?.reset()
          if (quiet) return
          if (text && text !== NO_UPDATE) {
            // The session line it came from: a side thread on this message forks the session there.
            const meta = { turnSource: ask.replySource ?? ask.trigger ?? null, ...(parsed.nextSteps.length ? { [NEXT_STEPS_META_KEY]: parsed.nextSteps } : {}), ...sessionLineMeta(msg, sessionId) }
            const m = this.store.addCaptainMessage(this.project.id, "assistant", text, Object.keys(meta).length ? meta : null)
            this.hub.broadcast({ type: "captain.message", message: m })
            reply = msg.message.phase === "commentary" ? null : m
          }
          if (text === NO_UPDATE) reply = null
          for (const b of msg.message.content) {
            if (b.type !== "tool_use") continue
            reply = null
            const name = String(b.name).replace(/^mcp__boxyard__/, "")
            const m = this.store.addCaptainMessage(this.project.id, "tool", name, { input: b.input })
            this.hub.broadcast({ type: "captain.message", message: m })
          }
          return
        }
        if (msg.type === "result") {
          sawResult = true
          resultUsage = resultUsageObject(msg.usage)
          resultSessionUsage = sessionUsageOf(msg.modelUsage)
          resultCostUsd = typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : null
          resultDurationMs = typeof msg.duration_ms === "number" ? msg.duration_ms : null
          resultModel = typeof msg.model === "string" ? msg.model : null
          if (kind === "turn") {
            this.store.setKv(startedKey(this.project.id), "1")
            const window = contextWindowOf(msg.modelUsage)
            if (window) this.setUsage(this.usage().tokens, window)
          }
          if (msg.is_error) resultError = String(msg.result ?? msg.subtype ?? "error")
          // The reply is final at the result line; the CLI takes another 0.4–1 s to exit, so it goes up now.
          else if (kind === "turn") {
            try {
              ask.onResult?.({ text: said, fyi, ownerQuestion })
            } catch (err) {
              console.error(`[captain ${this.project.id}] couldn't relay the reply at its result:`, err)
            }
          }
        }
      }

      const finish = (code: number | null, err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (buf.trim()) onLine(buf)
        if (warm) {
          if (!warm.alive && this.warm === warm) this.warm = null
          stderr = warm.stderr
        }
        this.killRun = null
        this.childKind = null
        launch.after()
        // A turn the owner asked for: they're reading its reply now, so the idle time starts over.
        if (kind === "turn" && ask.trigger === "cody") this.ownerActiveAt = Math.max(this.ownerActiveAt, Date.now())
        this.armWarmTimer()
        if (this.stopped) return resolve({ text: said, raw, sessionId: seenSession, ok: false, error: "Box Yard stopped." })
        // Captain runs get their own usage line and count toward the project's totals.
        if (resultUsage || resultSessionUsage || typeof resultCostUsd === "number" || typeof resultDurationMs === "number") {
          this.store.recordClaudeUsage({
            source: "captain",
            runKind: kind,
            projectId: this.project.id,
            sessionId: seenSession ?? sessionId,
            model: resultModel ?? this.model() ?? "codex",
            startedAt,
            endedAt: Date.now(),
            durationMs: resultDurationMs,
            usage: resultUsage,
            sessionUsage: resultSessionUsage,
            costUsd: resultCostUsd,
            resumed: resume,
            loginId: login?.id ?? null,
            harness: launch.cli,
          })
        }
        const ok = !err && code === 0 && !resultError && (sawResult || launch.cli === "claude")
        if (kind !== "context") this.recordTiming(clock, { kind, sessionId: seenSession ?? sessionId, model: resultModel, effort, resume, ask, ok, reply, loginId: login?.id ?? null })
        if (login) this.logins()?.ran(login, this.loginHolder, ok)
        const base = { text: said, raw, sessionId: seenSession, fyi, ownerQuestion, login }
        // A Stop that came after the reply's result line ended a turn that had already finished.
        if (kind === "turn" && this.stopping) return resolve(sawResult && !resultError ? { ...base, ok: true, error: "" } : { ...base, ok: false, stopped: true, error: withOwner(STOPPED_LINE, this.owner()) })
        if (err) return resolve({ ...base, ok: false, error: `Couldn't run ${cliName}: ${err.message}` })
        if (code === 0 && !resultError && (sawResult || launch.cli === "claude")) return resolve({ ...base, ok: true, error: "" })
        resolve({ ...base, ok: false, error: resultError ?? ((launch.cli === "codex" ? codexErrorText(stderr) : stderr.trim()) || `${launch.cli} exited with code ${code}${sawResult ? "" : " before answering"}`) })
      }
      if (warm) {
        void warm.run(prompt, onLine).then((end) => {
          if (end.result) return finish(0)
          // It ended before it started the turn (it crashed, or had exited unnoticed): a new process runs the turn.
          if (!end.output && !settled && !this.stopping && !this.stopped) {
            settled = true
            clearTimeout(timer)
            this.killRun = null
            this.childKind = null
            if (this.warm === warm) this.warm = null
            console.warn(`[captain ${this.project.id}] its warm Claude process ended before the turn (${end.error?.message ?? `exit ${end.code}`}${warm.stderr.trim() ? `: ${warm.stderr.trim().slice(-300)}` : ""}); running it in a new one.`)
            return resolve(this.spawnRun(prompt, sessionId, resume, kind, ask, connectors, { cold: true, login }))
          }
          finish(end.code, end.error)
        })
        return
      }
      const c = cold!
      c.stdout!.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8")
        const lines = buf.split("\n")
        buf = lines.pop() ?? ""
        if (kind === "context") raw += chunk.toString("utf8")
        for (const line of lines) if (line.trim()) onLine(line)
      })
      c.stderr!.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-6000)
      })
      c.on("error", (err) => finish(null, err))
      c.on("close", (code) => finish(code))
      c.stdin!.on("error", () => {})
      c.stdin!.end(prompt)
    })
  }

  /** The run's timings into turn_timings, and their id on the turn's reply (see Orchestrator.recordTiming). */
  private recordTiming(
    clock: TurnClock,
    r: { kind: RunKind; sessionId: string; model: string | null; effort: string; resume: boolean; ask: RunAsk; ok: boolean; reply: CaptainMessage | null; loginId: string | null },
  ) {
    try {
      const reading = clock.finish(r.ok)
      const id = `tim_${randomUUID().slice(0, 12)}`
      const timing = turnTiming(reading, {
        id,
        role: "captain",
        kind: r.kind,
        projectId: this.project.id,
        sessionId: r.sessionId,
        model: r.model ?? this.model() ?? "codex",
        effort: r.effort,
        trigger: r.kind === "turn" ? (r.ask.trigger ?? null) : "compaction",
        resumed: r.resume,
        requestedAt: r.ask.requestedAt ?? null,
        handshake: this.handshakes?.since(`captain:${this.project.id}`, reading.startedAt, clock.ready ?? reading.endedAt) ?? null,
        loginId: r.loginId,
      })
      this.store.recordTurnTiming(timing)
      if (r.kind === "turn" && r.reply) {
        const updated = this.store.setCaptainMessageTiming(r.reply.id, id, timing.totalMs, r.ok)
        if (updated) this.hub.broadcast({ type: "captain.message", message: updated })
      }
    } catch (err) {
      console.error(`[captain ${this.project.id}] couldn't record the turn's timings:`, err)
    }
  }
}
