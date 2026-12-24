import { navigateApp, taskSessionHref } from "../lib/navigation"
// One Coordinator-style chat message: user bubbles, markdown replies with next-step chips,
// tool calls (ToolLine) and notices. Shared by the Coordinator panel and the project Captain tab.
import { memo, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { useLocation } from "wouter"
import { AlarmClock, AlertTriangle, ChevronDown, ChevronRight, Loader2, Square, Webhook, Wrench } from "lucide-react"
import { AppLink, InRepo, LineIcon, Markdown, TAP_AREA, cx } from "./ui"
import { useEntityIndex } from "../lib/entities"
import { useTaskTile } from "../lib/taskTiles"
import { githubRef, routes, splitGithubRefs, toolMentions, type GithubRef } from "../lib/linkify"
import { CAPTAIN_TOOLS, captainToolView, isLongMessage, splitNotice, type NoticeKind } from "../lib/captainTranscript"
import { NOTICE_ICON } from "./noticeIcons"
import { NoticeNowRow, noticeRowPr, useNoticeNow } from "./NoticeNow"
import { AttachmentList } from "./Attachments"
import { PickChips } from "./RunTargetMenu"
import { QueuedChatMessage } from "./QueuedMessages"
import { ProjectDot, TaskTile } from "./TaskIcon"
import { CaptainIcon } from "./CaptainIcon"
import { RecommendedNextSteps, nextStepsFromMeta } from "./RecommendedNextSteps"
import { MESSAGE_BLOCK, MessageActions, StandingActions } from "./MessageActions"
import { ThreadMarkers } from "./SideThread"
import { ReplySources } from "./ReplySources"
import { TurnTimingChip, timingOf } from "./TurnTimingChip"
import { isSent, noticeText, type UpdateSource } from "../lib/chatUpdates"
import type { ChatMessage } from "../../../shared/types"

/** Markdown that folds behind "Show more" when it's long. */
export function CollapsibleMarkdown({ children, className }: { children: string; className?: string }) {
  const long = isLongMessage(children)
  const [open, setOpen] = useState(false)
  return (
    <div className={className}>
      <div className={cx(long && !open && "max-h-48 overflow-hidden")}>
        <Markdown>{children}</Markdown>
      </div>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          // 44px to a finger; its margins leave that room, so the area never covers the text above it.
          className={cx(TAP_AREA, "mt-1 inline-flex items-center gap-1 text-xs font-medium text-zinc-400 hover:text-zinc-200 pointer-coarse:my-3.5")}
        >
          <ChevronDown className={cx("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  )
}

/**
 * A collapsed tool line's parts, in the order they give way on a narrow row: the preview first (flex-1 from a zero
 * basis, so it only ever takes the room that's left), then the target; the tool name never shrinks.
 */
const TOOL_NAME = "max-w-full shrink-0 truncate font-mono"
const TOOL_TARGET = "min-w-0 truncate"
const TOOL_PREVIEW = "min-w-0 flex-1 truncate"

/**
 * A send_to_captain / ask_captain / wait_for_captain call: links that project's Captain tab and
 * expands on click to the message the Coordinator sent. Captain replies are always visible.
 */
const CaptainToolLine = memo(function CaptainToolLine({ m }: { m: ChatMessage }) {
  const index = useEntityIndex()
  const [open, setOpen] = useState(false)
  const v = captainToolView(m.content, m.meta, index)
  const projectRef = typeof (m.meta?.input as Record<string, unknown> | undefined)?.project === "string" ? String((m.meta!.input as Record<string, unknown>).project) : null
  const toggle = (e: MouseEvent | KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("a")) return
    if ("key" in e && e.key !== "Enter" && e.key !== " ") return
    e.preventDefault()
    setOpen((o) => !o)
  }
  // ask/wait give up after at most 4 minutes; an older line without a result never got one.
  const pending = v.waits && !m.meta?.captain && Date.now() - m.createdAt < 5 * 60_000
  return (
    <div data-testid="captain-tool" className="pl-1 text-xs text-zinc-500">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={toggle}
        className="-mx-1 flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 hover:bg-zinc-900/70 focus-visible:ring-2 focus-visible:ring-yard-500/40 focus-visible:outline-none"
      >
        <Wrench className="h-3 w-3 shrink-0" />
        <span data-testid="tool-name" className={TOOL_NAME}>
          {m.content}
        </span>
        <span className="shrink-0 text-zinc-600">·</span>
        {v.href ? (
          <AppLink href={v.href} className={cx(TOOL_TARGET, "text-zinc-400 hover:text-zinc-200 hover:underline")}>
            {v.project!.label} Captain
          </AppLink>
        ) : (
          <span data-testid="tool-target" className={TOOL_TARGET}>
            {projectRef ?? "project"} Captain
          </span>
        )}
        {!open && v.message && (
          <span data-testid="tool-preview" className={cx(TOOL_PREVIEW, "text-zinc-600")}>
            · {v.message.replace(/\s+/g, " ")}
          </span>
        )}
        {pending && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-zinc-600" aria-label="Waiting for the Captain" />}
        <ChevronRight className={cx("ml-auto h-3.5 w-3.5 shrink-0 transition-transform", open && "rotate-90")} />
      </div>
      {open && v.message && (
        <div className="mt-1.5 mb-1 ml-1.5 space-y-2.5 border-l border-zinc-800 pl-3">
          <div>
            <div className="mb-0.5 text-[11px] font-semibold tracking-wide text-sky-400/90 uppercase">Sent to the Captain</div>
            <InRepo projectId={v.project?.id}>
              <CollapsibleMarkdown className="text-sm text-zinc-300">{v.message}</CollapsibleMarkdown>
            </InRepo>
          </div>
        </div>
      )}
      {v.waits && (
        <div className="mt-1.5 mb-1 ml-1.5 space-y-2.5 border-l border-zinc-800 pl-3">
            <div>
              <div className="mb-0.5 text-[11px] font-semibold tracking-wide text-yard-400/90 uppercase">
                Captain replied{v.finished === false ? " (still working)" : ""}
              </div>
              {v.reply ? (
                <InRepo projectId={v.project?.id}>
                  <div className="text-sm text-zinc-300"><Markdown>{v.reply}</Markdown></div>
                </InRepo>
              ) : (
                <div className="text-zinc-500">{pending ? "Waiting for the Captain…" : "No reply yet. The Captain reports back when it's done."}</div>
              )}
            </div>
        </div>
      )}
    </div>
  )
})

/** A tool call, with the tasks or projects it's about linked by title. */
export const ToolLine = memo(function ToolLine({ m }: { m: ChatMessage }) {
  if (CAPTAIN_TOOLS.has(m.content)) return <CaptainToolLine m={m} />
  return <PlainToolLine m={m} />
})

const PlainToolLine = memo(function PlainToolLine({ m }: { m: ChatMessage }) {
  const index = useEntityIndex()
  const input = (m.meta?.input ?? {}) as Record<string, unknown>
  const resultId = typeof m.meta?.resultId === "string" ? m.meta.resultId : null
  const mentions = toolMentions(m.content, input, resultId, index)
  const detail = mentions.length ? null : ((input.title ?? input.name ?? input.task ?? input.project ?? "") as string)
  return (
    <div className="flex min-w-0 items-center gap-1.5 pl-1 text-xs text-zinc-500">
      <Wrench className="h-3 w-3 shrink-0" />
      <span data-testid="tool-name" className={TOOL_NAME}>
        {m.content}
      </span>
      {mentions.length > 0 && (
        <span data-testid="tool-target" className={cx(TOOL_TARGET, "text-zinc-600")}>
          ·{" "}
          {mentions.map((t, i) => (
            <span key={i}>
              {i > 0 && ", "}
              {t.ref ? (
                <AppLink href={t.ref.href} className="text-zinc-400 hover:text-zinc-200 hover:underline">
                  {t.ref.kind === "task" && <TaskTile id={t.ref.id} bare className="mr-0.5 align-[-2px]" />}
                  {t.ref.kind === "project" && <ProjectDot projectId={t.ref.id} className="mr-1 align-[1px]" />}
                  {t.text.slice(0, 60)}
                </AppLink>
              ) : (
                t.text.slice(0, 60)
              )}
            </span>
          ))}
        </span>
      )}
      {detail && (
        <span data-testid="tool-target" className={cx(TOOL_TARGET, "text-zinc-600")}>
          · {String(detail).slice(0, 60)}
        </span>
      )}
    </div>
  )
})

export const NOTICE_CLASS = "rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-3 py-1.5 text-xs text-zinc-400"

/**
 * The task's project and a link to its Captain, as a quiet pair of links that starts a notice's meta line (with a
 * trailing "·" before the event; `end` when nothing follows). The project comes from the notice's meta or, for
 * notices that don't carry it, from the task; with neither known there's no pair.
 * `captain` false: the project alone, which is the way to its Captain too (a card, where the pair cost a phone a line).
 */
export function NoticeProject({ taskId, projectId, end = false, captain = true }: { taskId: string; projectId?: string | null; end?: boolean; captain?: boolean }) {
  const index = useEntityIndex()
  const id = projectId ?? index.byId.get(taskId)?.projectId
  const project = id ? index.byId.get(id) : undefined
  if (!id || project?.kind !== "project") return null
  // Under a finger each link is 44px tall: it reaches 6px up (more would take taps from the title over it), 20px down
  // (about 12px into the room its line keeps under it, NOTICE_META, and 8px over the body's leading) and 12px to the
  // right, over the "·" after it. Padding with the
  // same margin back, so nothing moves.
  const link =
    "rounded-sm text-zinc-500 hover:text-zinc-200 hover:underline focus-visible:ring-2 focus-visible:ring-yard-500/40 focus-visible:outline-none pointer-coarse:-mt-1.5 pointer-coarse:-mr-3 pointer-coarse:-mb-5 pointer-coarse:pt-1.5 pointer-coarse:pr-3 pointer-coarse:pb-5"
  // The link under it takes its taps.
  const dot = (
    <span aria-hidden className="pointer-events-none text-zinc-700">
      ·
    </span>
  )
  return (
    // One line box high and top-aligned, so it sits on the meta line's first line like text.
    <span data-testid="notice-project" className="mr-1 inline-flex h-lh max-w-full items-center gap-1 align-top whitespace-nowrap">
      {/* It starts the line, so it reaches left too, into the card's own padding. */}
      <AppLink href={routes.project(id)} title={`Project: ${project.label}`} className={cx("min-w-0 truncate pointer-coarse:-ml-3 pointer-coarse:pl-3", link)}>
        {project.label}
      </AppLink>
      {captain && (
        <>
          {dot}
          <AppLink href={`${routes.project(id)}?tab=captain`} title={`${project.label} Captain`} className={cx("inline-flex shrink-0 items-center gap-0.5", link)}>
            <CaptainIcon projectId={id} className="h-3 w-3" />
            Captain
          </AppLink>
        </>
      )}
      {!end && dot}
    </span>
  )
}

/**
 * A line that starts with a NoticeProject: under a finger it's at least 32px tall, room its links reach down into
 * without leaving a hole in the card (the last few px of their 44px overlap the body's leading).
 * Child-scoped `:has()`, so a line whose task has no known project stays its own height.
 */
export const NOTICE_META = "pointer-coarse:has-[>[data-testid=notice-project]]:min-h-8"

/** No standing underline: the title has a row of its own, and its whole card opens the task. */
export const NOTICE_TITLE_LINK = "font-semibold text-yard-400 decoration-yard-400/60 underline-offset-2 hover:underline"

/**
 * Every notice card's layout, at every width (Cody's rule): the icon and the task title on a row of their own, so a
 * narrow panel never squeezes the title; under it a muted meta line (the project, then what happened);
 * then the card's own sections, like a file list with its Show all / Hide toggle in that list's header.
 * The column is the card's `@container`, so sections switch on the card's width, not the window's (the panel resizes).
 */
export function NoticeLayout({
  kind,
  title,
  taskId,
  project,
  meta,
  titleClassName = NOTICE_TITLE_LINK,
  muted = false,
  children,
}: {
  kind: NoticeKind
  title: string | null
  /** Links the title to the task. */
  taskId?: string | null
  /** The NoticeProject pair, at the start of the meta line. */
  project?: ReactNode
  meta?: ReactNode
  /** The title link's look; the Captain tab's slim rows pass theirs. */
  titleClassName?: string
  /** Its icon in gray: a question or failure whose task has moved on (NoticeNow.tsx). */
  muted?: boolean
  children?: ReactNode
}) {
  const { icon, className, label } = NOTICE_ICON[kind]
  return (
    <div className="flex min-w-0 items-start gap-2 leading-relaxed">
      <LineIcon icon={icon} className={cx("h-3.5 w-3.5", muted ? "text-zinc-500" : className)} label={label} />
      <div data-testid="notice-body" className="@container min-w-0 flex-1">
        {title && (
          <div data-testid="notice-title" className="wrap-anywhere">
            {taskId ? (
              <AppLink href={`/tasks/${taskId}`} className={titleClassName}>
                {title}
              </AppLink>
            ) : (
              <span className="font-semibold text-zinc-200">{title}</span>
            )}
          </div>
        )}
        {(project || meta) && (
          <div data-testid="notice-meta" className={cx("wrap-anywhere text-zinc-400", NOTICE_META)}>
            {project}
            {meta}
          </div>
        )}
        {children}
      </div>
    </div>
  )
}

/**
 * A notice's event text, still markdown (a PR link, code), flowing inline after the project pair like one sentence.
 * Only its first paragraph is inline; a longer one (a list in a notes retro) continues as blocks below.
 */
const NoticeEvent = memo(function NoticeEvent({ children }: { children: string }) {
  if (!children) return null
  return (
    <div className="inline [&>.prose-chat]:inline [&>.prose-chat>p:first-child]:inline">
      <Markdown>{children}</Markdown>
    </div>
  )
})

/**
 * Where a shortened notice's text goes on: the task's page, which has the agent's whole reply. Stands in for the
 * server's "[truncated: … call get_task]" marker, which is meant for the model (splitNotice drops it).
 */
export function FullReplyLink({ taskId }: { taskId: string }) {
  return (
    <>
      {" "}
      <AppLink href={routes.task(taskId)} className="font-medium whitespace-nowrap text-zinc-300 hover:text-zinc-100 hover:underline">
        Read the full reply
      </AppLink>
    </>
  )
}

/**
 * A task notice: clicking it opens the task (Cmd/Ctrl or middle click in a new tab). Not an <a>: the notice's
 * own links (a PR, a preview) would nest inside it and the outer link would swallow their clicks. Its own links
 * and buttons (a "Show all" toggle) keep their clicks.
 */
export function NoticeCard({ taskId, className, children }: { taskId: string; className?: string; children: ReactNode }) {
  const [, navigate] = useLocation()
  const href = taskSessionHref(taskId)
  const open = (e: MouseEvent | KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("a, button")) return
    if ("key" in e) {
      if (e.key !== "Enter") return
    } else if (e.button > 1) return
    e.preventDefault()
    if ("button" in e && (e.button === 1 || e.metaKey || e.ctrlKey)) window.open(href, "_blank", "noopener")
    else navigate(href)
  }
  return (
    <div
      role="link"
      tabIndex={0}
      data-href={href}
      onClick={open}
      onAuxClick={open}
      onKeyDown={open}
      className={cx(NOTICE_CLASS, "cursor-pointer hover:bg-zinc-800/40 focus-visible:ring-2 focus-visible:ring-yard-500/40 focus-visible:outline-none", className)}
    >
      {children}
    </div>
  )
}

/**
 * Notices that wait on Cody or went wrong get a coloured edge: the Coordinator chat never folds them into a chip
 * (lib/chatUpdates.ts ATTENTION_KINDS), and the colour keeps them apart from the quiet chips around them. In the plain
 * transcript a question, PR or failure keeps it only while it still waits on Cody (NoticeNow.tsx); then it's gray.
 */
const NOTICE_ACCENT: Partial<Record<NoticeKind, string>> = {
  // `!`: NOTICE_CLASS sets the same properties.
  needs_input: "border-amber-500/40! bg-amber-500/5!",
  // Green like an open PR; purple stays the merged state's.
  pr: "border-emerald-500/40! bg-emerald-500/5!",
  failed: "border-red-500/40! bg-red-950/20!",
  merge: "border-merged-fg/40! bg-merged/5!",
}

const sameRef = (a: GithubRef, b: GithubRef | null) =>
  Boolean(b && a.kind === b.kind && a.number === b.number && `${a.owner}/${a.repo}`.toLowerCase() === `${b.owner}/${b.repo}`.toLowerCase())

/**
 * A PR notice's sentence without the pull request `pr`, which the card's own line links: "opened a pull request:
 * <url>", "opened [PR #12](url)" or any other wording. With nothing else to say it is "opened a PR".
 */
function withoutPr(event: string, pr: string | null): string {
  const chip = pr ? githubRef(pr) : null
  if (!chip) return event
  const linked = event.replace(/\[[^\]]*\]\((\S+?)\)/g, (link, url: string) => (sameRef(chip, githubRef(url)) ? "" : link))
  const rest = splitGithubRefs(linked, null)
    .filter((s) => !(s.url && sameRef(chip, githubRef(s.url))))
    .map((s) => s.text)
    .join("")
    .replace(/\s+/g, " ")
    .replace(/[\s:·,–—-]+$/, "")
  return !rest || /^opened(?: an?)?(?: pull request| PR)?$/i.test(rest) ? "opened a PR" : rest
}

// A question's or failure's verb, which its card's icon and colour already say; the detail gets a line of its own.
const ASK_VERB = /^(needs you|asks|failed):\s+(?=\S)/

/** A notice in the Coordinator chat: a NoticeLayout, in a NoticeCard when it's about a task. */
const NoticeLine = memo(function NoticeLine({ m }: { m: ChatMessage }) {
  const taskId = typeof m.meta?.taskId === "string" ? m.meta.taskId : null
  const projectId = typeof m.meta?.projectId === "string" ? m.meta.projectId : null
  const n = useMemo(() => splitNotice(m.content, m.meta), [m.content, m.meta])
  // A question, PR or failure says what its task needs now, or where it is once it has moved on.
  const live = useNoticeNow(n.kind, taskId, m.id)
  const past = live?.now.live === false
  // The card's line links the PR (its number, GitHub's state), so the sentence above it doesn't name it again.
  const chipPr = live ? noticeRowPr(live.now, live.task) : null
  const event = useMemo(() => (n.kind === "pr" ? withoutPr(n.event, chipPr) : n.event), [n.kind, n.event, chipPr])
  // What a question asks or how a failure went is the card's content, so it reads larger than where it came from.
  const verb = n.kind === "needs_input" || n.kind === "failed" ? event.match(ASK_VERB) : null
  const text = (
    <>
      <NoticeEvent>{verb ? event.slice(verb[0].length) : event}</NoticeEvent>
      {n.truncated && taskId && <FullReplyLink taskId={taskId} />}
    </>
  )
  const body = (
    <NoticeLayout
      kind={n.kind}
      title={n.title}
      taskId={taskId}
      muted={past}
      project={taskId && <NoticeProject taskId={taskId} projectId={projectId} end={Boolean(verb)} captain={false} />}
      meta={verb ? undefined : text}
    >
      {verb && (
        <div data-testid="notice-detail" className={cx("wrap-anywhere text-sm", past ? "text-zinc-300" : "text-zinc-100")}>
          {text}
        </div>
      )}
      {live && taskId && <NoticeNowRow now={live.now} task={live.task} taskId={taskId} title={n.title} />}
    </NoticeLayout>
  )
  const attention = NOTICE_ACCENT[n.kind] ? n.kind : undefined
  const accent = past ? undefined : NOTICE_ACCENT[n.kind]
  return (
    <div id={`chat-${m.id}`} data-testid="notice-card" data-attention={attention} data-now={live ? (past ? "past" : "live") : undefined} className={MESSAGE_BLOCK}>
      <InRepo taskId={taskId} projectId={projectId}>
        {taskId ? (
          <NoticeCard taskId={taskId} className={accent}>
            {body}
          </NoticeCard>
        ) : (
          <div className={cx(NOTICE_CLASS, accent)}>{body}</div>
        )}
      </InRepo>
      <MessageActions text={m.content} anchorId={m.id} />
    </div>
  )
})

/**
 * A chat message. Its root names the message (`data-chat-id`): a selection in it can start a side thread on it, and
 * the threads it has show as markers under it (SideThread.tsx; nothing outside a chat with threads).
 * `sources`: on a Coordinator reply, the updates it read (lib/chatUpdates.ts), named in a "from:" line under it.
 * `next`: whether its suggested next steps show (the Coordinator chat shows only the newest reply's).
 * `standing`: a reply that ends with Reply and Copy standing under it on touch (the Coordinator chat's newest, while
 * it's the last word).
 */
export const ChatLine = memo(function ChatLine({
  m,
  onFollowUp,
  sources,
  next = true,
  standing = false,
}: {
  m: ChatMessage
  onFollowUp: (message: string) => void
  sources?: UpdateSource[] | null
  next?: boolean
  standing?: boolean
}) {
  return (
    <div data-chat-id={m.id}>
      <ChatLineBody m={m} onFollowUp={onFollowUp} sources={sources} next={next} standing={standing} />
      {m.role !== "tool" && <ThreadMarkers m={m} />}
    </div>
  )
})

export const USER_BUBBLE = "max-w-[85%] min-w-0 rounded-2xl rounded-br-md bg-yard-500/15 px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere text-zinc-100"
/** Over Cody's bubble: where it went. */
const SENT_LABEL = "flex max-w-[85%] min-w-0 items-center gap-1 text-[11px] text-zinc-400"

/** Over a message Cody sent to a task from its card in the chat: the task, and the way to its conversation. */
function SentFrom({ taskId }: { taskId: string }) {
  const tile = useTaskTile(taskId)
  return (
    <div data-testid="sent-from" className={SENT_LABEL}>
      <span className="shrink-0">to</span>
      <TaskTile id={taskId} bare />
      <span className="min-w-0 truncate text-zinc-400">{tile?.title ?? "a task"}</span>
      <span aria-hidden className="text-zinc-700">
        ·
      </span>
      <button
        type="button"
        onClick={() => navigateApp(taskSessionHref(taskId))}
        className="shrink-0 rounded-sm font-medium text-yard-400 hover:text-yard-300 focus-visible:ring-2 focus-visible:ring-yard-500/40 focus-visible:outline-none pointer-coarse:min-h-11"
      >
        Open task ›
      </button>
    </div>
  )
}

/**
 * Cody's message to a task from its card in the chat (a sent notice, TaskManager.sentFromChat; the chat had task cards
 * then): Cody's bubble, saying where it went.
 */
const SentLine = memo(function SentLine({ m }: { m: ChatMessage }) {
  const taskId = typeof m.meta?.taskId === "string" ? m.meta.taskId : null
  const text = useMemo(() => noticeText(m).text, [m])
  return (
    <div id={`chat-${m.id}`} data-testid="sent-message" className="flex flex-col items-end gap-1">
      {taskId && <SentFrom taskId={taskId} />}
      <div className={cx(MESSAGE_BLOCK, USER_BUBBLE)}>
        {text}
        <AttachmentList files={m.meta?.attachments} />
        <MessageActions text={text} anchorId={m.id} />
      </div>
    </div>
  )
})

/** Under a reply: the updates it read ("from: …") and its turn's time. */
function ReplyFooter({ m, sources }: { m: ChatMessage; sources?: UpdateSource[] | null }) {
  const timing = timingOf(m.meta)
  if (!timing) return sources ? <ReplySources sources={sources} /> : null
  return (
    <div className="mt-1 flex min-w-0 items-center gap-3">
      {sources && <ReplySources sources={sources} />}
      <TurnTimingChip id={timing.id} ms={timing.ms} className={sources ? "mt-1" : undefined} />
    </div>
  )
}

function ChatLineBody({
  m,
  onFollowUp,
  sources,
  next,
  standing,
}: {
  m: ChatMessage
  onFollowUp: (message: string) => void
  sources?: UpdateSource[] | null
  next: boolean
  standing: boolean
}) {
  if (m.role === "user" && m.meta?.scheduleId) {
    // A prompt a Coordinator schedule injected (old chats: Schedules are gone, time hooks replaced them), not typed by Cody.
    return (
      <div id={`chat-${m.id}`} className="flex justify-end">
        <div className={cx(MESSAGE_BLOCK, "max-w-[85%] min-w-0 rounded-2xl rounded-br-md border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere text-zinc-100")}>
          <div className="mb-1 flex items-center gap-1 text-[10px] font-semibold tracking-wide text-sky-300 uppercase">
            <AlarmClock className="h-3 w-3" /> Scheduled
          </div>
          {m.content}
          <MessageActions text={m.content} anchorId={m.id} />
        </div>
      </div>
    )
  }
  if (m.role === "user" && m.meta?.source === "hook") {
    // A hook's message_coordinator action (server/hooks.ts), not typed by Cody.
    const bubble = (
      <div className={cx(MESSAGE_BLOCK, "max-w-[85%] min-w-0 rounded-2xl rounded-br-md border border-teal-500/30 bg-teal-500/10 px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere text-zinc-100")}>
        <div className="mb-1 flex items-center gap-1 text-[10px] font-semibold tracking-wide text-teal-300 uppercase">
          <Webhook className="h-3 w-3" /> Hook: {String(m.meta.hookName ?? "")}
        </div>
        {m.content}
        {m.meta.queued !== true && <MessageActions text={m.content} anchorId={m.id} />}
      </div>
    )
    return (
      <div id={`chat-${m.id}`} className="flex flex-col items-end gap-1">
        {m.meta.queued === true ? (
          <QueuedChatMessage m={m} projectId={null} who="the Coordinator">
            {bubble}
          </QueuedChatMessage>
        ) : (
          bubble
        )}
      </div>
    )
  }
  if (m.role === "user") {
    const bubble = (
      <div className={cx(MESSAGE_BLOCK, USER_BUBBLE)} aria-busy={m.meta?.pending === true || undefined}>
        {m.content}
        <AttachmentList files={m.meta?.attachments} />
        <PickChips meta={m.meta} />
        {!m.meta?.pending && m.meta?.queued !== true && <MessageActions text={m.content} anchorId={m.id} />}
      </div>
    )
    return (
      <div id={`chat-${m.id}`} className="flex flex-col items-end gap-1">
        {m.meta?.queued === true ? (
          <QueuedChatMessage m={m} projectId={null} who="the Coordinator">
            {bubble}
          </QueuedChatMessage>
        ) : (
          bubble
        )}
      </div>
    )
  }
  if (m.role === "tool") return <ToolLine m={m} />
  if (isSent(m)) return <SentLine m={m} />
  if (m.role === "notice") return <NoticeLine m={m} />
  // Cody's Stop (server/stoppedTurn.ts): an error row so it ends the turn, drawn as a quiet line, not a red one.
  if (m.role === "error" && m.meta?.stopped === true) {
    return (
      <div data-testid="chat-stopped" className={cx(MESSAGE_BLOCK, "flex items-start gap-2 px-1 text-xs text-zinc-500")}>
        <LineIcon icon={Square} className="h-2.5 w-2.5 fill-current" />
        <div className="min-w-0 wrap-anywhere">{m.content}</div>
      </div>
    )
  }
  if (m.role === "error") {
    return (
      <div className={cx(MESSAGE_BLOCK, "flex items-start gap-2 rounded-lg border border-red-900/50 bg-red-950/30 px-3 py-2 text-xs text-red-300")}>
        <LineIcon icon={AlertTriangle} className="h-3.5 w-3.5" />
        <div className="min-w-0 whitespace-pre-wrap wrap-anywhere">{m.content}</div>
        <MessageActions text={m.content} anchorId={m.id} />
      </div>
    )
  }
  const steps = next ? nextStepsFromMeta(m.meta) : []
  return (
    <div id={`chat-${m.id}`} data-testid="chat-reply" className={cx(MESSAGE_BLOCK, "text-sm text-zinc-200")}>
      <Markdown>{m.content}</Markdown>
      <ReplyFooter m={m} sources={sources} />
      <MessageActions text={m.content} anchorId={m.id} standing={standing} />
      {standing ? (
        // On touch its Reply and Copy stand here in a row of their own, and its next steps follow under a rule.
        <StandingActions text={m.content} anchorId={m.id}>
          {steps.length > 0 && <RecommendedNextSteps steps={steps} onPick={onFollowUp} />}
        </StandingActions>
      ) : (
        <RecommendedNextSteps steps={steps} onPick={onFollowUp} />
      )}
    </div>
  )
}
