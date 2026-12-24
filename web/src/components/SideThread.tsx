// Threads in a chat: Reply to a message in the Coordinator's (or a Captain's) chat, and the replies stay out of
// the chat, which shows "↰ N replies" under the message, and open in a panel on the right (Slack's and Claude's
// threads). The chat's agent routes each reply: it answers a question there, or sends it on to the task's agent or into
// its own chat, and a line under the reply says where it went (ThreadRoute.tsx).
//
// "Ask" on a highlighted passage (SelectionToTask.tsx) opens a thread about it the same way: the passage on top, and
// the chat's agent answers the questions there, read-only. Text in a thread can be highlighted too, with the same Ask
// and Create task: a question asked there is a thread nested under this one, to any depth. A nested thread says which
// thread it was asked in and goes back to it (the row under its header, a sheet's Back, Esc), and a thread lists the
// ones asked from inside it above its box. A thread sees the chat up to its message, and a nested one its parent too
// (server/sideThreads.ts), but shows only the message or highlight and the replies. Each thread picks its own harness,
// model and effort on its box's row (ThreadPicker.tsx).
//
// A task's threads (the box's Thread, or Ask on its transcript) are its project's Captain's, and open the same view
// beside the task in its panel (TaskSession.tsx, `place` "task").
//
// The panel lives inside the chat's section, which is a `coord` container: from 35.5rem wide (a 125%-zoomed laptop; a 560px phone stays a sheet) it's a column beside the
// chat (the Coordinator's dock widens to make room, App.tsx), below that a full-height sheet over it.
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { useQueryClient } from "@tanstack/react-query"
import {
  AlertTriangle,
  Bot,
  CircleCheck,
  CircleDollarSign,
  CornerLeftUp,
  Forward,
  ListPlus,
  Loader2,
  Maximize2,
  MessageCircle,
  Minimize2,
  MoreHorizontal,
  Reply,
  Search,
  Square,
  TextSearch,
  Trash2,
  Undo2,
} from "lucide-react"
import { ThreadPicker, ThreadPickerLine, PICKER_SLOTS, useThreadRuns } from "./ThreadPicker"
import { RunsPanel, type RunsAim } from "./RunsPanel"
import { COMPOSER_FOOTER, Composer } from "./Composer"
import { ComposerIcon } from "./ChatIcons"
import { RouteLine, routerName } from "./ThreadRoute"
import { StickyScroll, type StickyScrollHandle } from "./StickyScroll"
import { DismissButton } from "./Modal"
import { MessageMenu, type MenuItem } from "./MessageActions"
import { SpendSheet, type SpendScope } from "./SpendBreakdown"
import { LineIcon, Markdown, TAP_AREA, cx } from "./ui"
import { NewTaskPopover, quotePreview } from "./NewTask"
import { captainIconFor } from "./CaptainIcon"
import { Helm } from "./ShipIcons"
import { confirmDialog } from "../lib/confirm"
import { revealChatMessage } from "../lib/reveal"
import { focusComposer } from "../lib/chatSwitch"
import { openChat } from "../lib/navigation"
import { newTaskDraftKey } from "../lib/newTask"
import { followUpText, prefillFollowUp } from "../lib/threadFollowUp"
import { newClientId, useProjects } from "../lib/queries"
import {
  COORDINATOR_CHAT,
  closeThread,
  leaveThread,
  openReply,
  openThread,
  setDraftPicks,
  threadDraftKey,
  toggleExpanded,
  useAskThread,
  useChildThreads,
  useMessageThreads,
  useOpenThread,
  useSendThreadMessage,
  useThread,
  useThreadChat,
  useThreadControl,
  useThreadMessages,
  useThreadPicks,
  useThreadStream,
  type OpenThread,
  type ThreadChat,
  type ThreadSlot,
} from "../lib/threads"
import { SelectionToTask, type SelectionAsk } from "./SelectionToTask"
import type { SelectionTaskSource } from "../lib/selectionTask"
import { caretAt, findQuoteRange, setOpenHighlight, setThreadRange, threadRange } from "../lib/threadHighlight"
import { ResizeHandle, useElementWidth, useResizable } from "../lib/resize"
import { THREAD_MAX, THREAD_MIN, THREAD_ROOM, stripWidthCss, threadLimit, threadWidthCss } from "../lib/layout"
import { useChatRoom, usePanelWidths } from "../lib/panelWidths"
import { useColumnLayout } from "../lib/columns"
import type { ChatMessage, SideThread, SideThreadMessage, ThreadPicks } from "../../../shared/types"

export { ThreadChatProvider, useThreadChat } from "../lib/threads"

/**
 * Reply to a whole message in its reply thread (MessageActions' Reply). Null where the chat has no threads. Call it
 * from the press: the panel mounts and its box takes the caret before the handler returns, which is what brings up a
 * phone's keyboard.
 */
export function useReplyTo(): ((anchorId: string, text: string) => void) | null {
  const chat = useThreadChat()
  const qc = useQueryClient()
  const reply = useCallback((anchorId: string, text: string) => chat && flushSync(() => openReply(qc, chat, anchorId, text)), [qc, chat])
  return chat ? reply : null
}

// ---------------------------------------------------------------- the panel

/**
 * The chat's open thread: a column on the right, or a sheet over the chat in a narrow panel (or when expanded).
 * `headerClassName` sizes its header like the chat's, so the two line up side by side. It has no slide or fade: it's
 * there in full the moment it opens and gone the moment it closes.
 */
export function SideThreadPane({ chat, headerClassName = "min-h-12", panel }: { chat: ThreadChat; headerClassName?: string; panel?: ReactNode }) {
  const cur = useOpenThread(chat)
  const qc = useQueryClient()
  const id = panel ? "panel-conversation" : cur?.id ?? null
  const expanded = !panel && Boolean(cur?.expanded)
  // A column's left edge drags (one width for every chat's panel); the chat it sits in caps the drag.
  const [aside, setAside] = useState<HTMLElement | null>(null)
  const container = useElementWidth(aside?.parentElement)
  const size = useResizable({ key: "box-yard:thread-width", defaultWidth: THREAD_ROOM, min: THREAD_MIN, max: THREAD_MAX, limit: container && threadLimit(container), edge: "left" })
  // The conversation panels (OverlayHost): as wide as the panels together and the levels' strips, as far as the
  // chat's room allows, then they scroll. Each panel has its own width; the borders drag there.
  const layout = useColumnLayout()
  const strip = usePanelWidths(panel ? layout.panels.length : 0)
  const strips = panel ? layout.strips.length : 0
  const chatRoom = useChatRoom()
  // The chat hidden (lib/columns.ts): the panels cover the whole chat. The chat stays laid out under them, so it
  // shows again as it was (its scroll, its box), but Tab and screen readers skip it.
  const covering = Boolean(panel) && layout.chat !== "open"
  useLayoutEffect(() => {
    const chat = covering ? aside?.previousElementSibling : null
    if (!chat) return
    chat.setAttribute("inert", "")
    return () => chat.removeAttribute("inert")
  }, [covering, aside])

  useEffect(() => {
    if (!id || panel) return
    setOpenHighlight(id, true)
    return () => setOpenHighlight(id, false)
  }, [id, Boolean(panel)])

  if (!id || (!panel && !cur)) return null
  return (
    <aside
      data-testid="side-thread"
      data-expanded={expanded || undefined}
      data-conversation={panel ? true : undefined}
      data-covering={covering || undefined}
      aria-label={panel ? "Conversation panel" : "Thread"}
      onKeyDown={(e) => {
        if (panel || e.key !== "Escape" || e.defaultPrevented) return
        e.stopPropagation()
        // A nested thread goes back to the one it was asked in first.
        leaveThread(qc, chat)
      }}
      ref={setAside}
      style={{ "--thread-w": panel ? stripWidthCss(strip, chatRoom, strips) : threadWidthCss(size.width) } as React.CSSProperties}
      className={cx(
        // A sheet over the chat...
        "absolute inset-0 z-30 flex flex-col bg-zinc-950 shadow-2xl shadow-black/60",
        // ...or, in a wide panel, a column beside it at its saved width. Expanded, or with the chat collapsed or
        // closed, it stays over the whole chat.
        !expanded &&
          !covering &&
          "@min-[35.5rem]/coord:relative @min-[35.5rem]/coord:w-(--thread-w) @min-[35.5rem]/coord:shrink-0 @min-[35.5rem]/coord:overflow-hidden @min-[35.5rem]/coord:shadow-none",
        // The panels draw their own left borders.
        !expanded && !panel && "@min-[35.5rem]/coord:border-l @min-[35.5rem]/coord:border-zinc-800",
      )}
    >
      {/* Inside the column, which clips. A sheet has no edge to drag; the panels each have their own. */}
      {!expanded && !panel && <ResizeHandle {...size.handle} inside className="@min-[35.5rem]/coord:block" />}
      <div className="flex h-full min-h-0 w-full flex-col">
        {panel ?? <PaneBody id={id} chat={chat} open={cur!} headerClassName={headerClassName} />}
      </div>
    </aside>
  )
}

/**
 * Another view in the thread's place beside a Captain's chat (its Pull requests, PullRequests.tsx): the same column at
 * the threads' saved width from 35.5rem of the `coord` container, a full-height sheet over the chat below it, with no
 * slide or fade. `onEscape` steps out of it (a level first, then the view).
 */
export function ChatSideColumn({ label, testId, onEscape, children }: { label: string; testId: string; onEscape: () => void; children: ReactNode }) {
  const [aside, setAside] = useState<HTMLElement | null>(null)
  const container = useElementWidth(aside?.parentElement)
  const size = useResizable({ key: "box-yard:thread-width", defaultWidth: THREAD_ROOM, min: THREAD_MIN, max: THREAD_MAX, limit: container && threadLimit(container), edge: "left" })
  return (
    <aside
      data-testid={testId}
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return
        e.stopPropagation()
        onEscape()
      }}
      ref={setAside}
      style={{ "--thread-w": threadWidthCss(size.width) } as React.CSSProperties}
      className={cx(
        "absolute inset-0 z-30 flex flex-col bg-zinc-950 shadow-2xl shadow-black/60",
        "@min-[35.5rem]/coord:relative @min-[35.5rem]/coord:w-(--thread-w) @min-[35.5rem]/coord:shrink-0 @min-[35.5rem]/coord:overflow-hidden @min-[35.5rem]/coord:shadow-none",
        "@min-[35.5rem]/coord:border-l @min-[35.5rem]/coord:border-zinc-800",
      )}
    >
      <ResizeHandle {...size.handle} inside className="@min-[35.5rem]/coord:block" />
      <div className="flex h-full min-h-0 w-full flex-col">{children}</div>
    </aside>
  )
}

/** The thread. Memoized: dragging the panel's edge re-renders the pane on every move. */
const PaneBody = memo(function PaneBody({ id, chat, open, headerClassName }: { id: string; chat: ThreadChat; open: OpenThread; headerClassName: string }) {
  return <ThreadView key={id} chat={chat} open={open} headerClassName={headerClassName} />
})

const NO_MESSAGES: SideThreadMessage[] = []
/** The thread box's row: the picker chip, labelled while there's room. */
const THREAD_TOOLS = [PICKER_SLOTS]

/**
 * A message's first line as a title, at most a line: a link is its text and bold loses its marks. Nothing else is
 * taken out, so a name keeps its underscores ("task_demo01", "test_related").
 */
export function threadTitle(text: string) {
  const line = text.split(/\r?\n/).find((l) => l.trim()) ?? ""
  return quotePreview(
    line
      .replace(/^\s*(?:#+|>|[-*+]|\d+\.)\s+/, "")
      .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/(^|[^\w])__(.+?)__(?!\w)/g, "$1$2"),
    140,
  )
}

export const repliesLabel = (n: number) => `${n} ${n === 1 ? "reply" : "replies"}`

/** Under a thread that started after its chat was compacted: what it was given to read. */
const SUMMARY_NOTE = "Earlier messages were summarized, so this thread starts from that summary and the messages up to the one you picked."

/** The panel header's icon buttons: 44px for a finger, 32px for a mouse. */
const PANEL_ICON =
  "grid h-11 w-11 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 aria-expanded:bg-zinc-800 aria-pressed:text-yard-300 [@media(pointer:fine)]:h-8 [@media(pointer:fine)]:w-8"
/**
 * Where a thread shows: the chat's panel (its section is the `coord` container), or beside a task in the task's panel
 * (`taskp`, TaskSession.tsx). Each is a column from its width, a sheet below it. Whole class names, for Tailwind.
 */
export type ThreadPlace = "coord" | "task"
/** A header button only for the column: a sheet has ‹ instead. */
const PANEL_WIDE: Record<ThreadPlace, string> = { coord: "hidden @min-[35.5rem]/coord:grid", task: "hidden @min-[35rem]/taskp:grid" }
/** ‹ only on a sheet. */
const BACK_ON_SHEET: Record<ThreadPlace, string> = { coord: "@min-[35.5rem]/coord:hidden", task: "@min-[35rem]/taskp:hidden" }
export const TITLE_PAD: Record<ThreadPlace, string> = { coord: "@min-[35.5rem]/coord:pl-2", task: "@min-[35rem]/taskp:pl-2" }
/** Follow up and Resolve say their names where the panel's header has the room (its container); narrower, the icon alone. */
const LABEL_ROOM = "@min-[24rem]/thread:flex @min-[24rem]/thread:w-auto! @min-[24rem]/thread:items-center @min-[24rem]/thread:gap-1.5 @min-[24rem]/thread:px-2.5"

/**
 * The panel's header: ‹ on a sheet, its heading (`title`), its own buttons (`children`), and × in a column. `step`: a
 * level inside the panel (a pull request's detail), whose Back takes the place of both, sheet or column (docs/dismiss.md).
 */
export function PanelHeader({
  expanded = false,
  place,
  className,
  title,
  onBack,
  backLabel,
  onClose,
  closeLabel,
  closeTitle,
  step,
  children,
}: {
  expanded?: boolean
  place: ThreadPlace
  className: string
  title: ReactNode
  onBack: () => void
  backLabel: string
  onClose: () => void
  closeLabel: string
  closeTitle: string
  step?: { back: () => void; label: string } | null
  children?: ReactNode
}) {
  return (
    <header className={cx(className, "@container/thread flex shrink-0 items-center gap-1 border-b border-zinc-900 pt-[env(safe-area-inset-top)] pr-[max(0.5rem,env(safe-area-inset-right))] pl-2")}>
      {/* A sheet goes back (to the chat, or the thread this one was asked in); a column closes with the × on the right. */}
      {step ? (
        <DismissButton kind="back" onClick={step.back} label={step.label} />
      ) : (
        <DismissButton kind="back" onClick={onBack} label={backLabel} className={expanded ? "hidden" : BACK_ON_SHEET[place]} />
      )}
      {title}
      <div className="flex shrink-0 items-center gap-0.5">
        {children}
        {!step && <DismissButton kind="close" onClick={onClose} label={closeLabel} title={closeTitle} className={expanded ? undefined : PANEL_WIDE[place]} />}
      </div>
    </header>
  )
}

/** A thread's highlighted passage, on top of it. */
const QUOTE_CARD = "block rounded-lg border border-zinc-800 border-l-2 border-l-yard-500/70 bg-zinc-900/60 px-3 py-2 text-xs leading-5 wrap-anywhere whitespace-pre-wrap text-zinc-300"

/** The last Reply whose caret was placed (OpenThread.focus), so showing the panel again leaves the focus be. */
let caretPlaced = 0

/**
 * A thread, open: its header, what it's about, its messages and its box. `slot`: where it shows, when that isn't the
 * chat's own panel. `place` "task": beside a task in its panel (TaskSession.tsx), which has no Expand. `source`: where
 * its lines are for the selection's Create task, when that isn't the chat (a task).
 */
export function ThreadView({
  chat,
  slot = chat,
  open,
  headerClassName,
  place = "coord",
  backLabel = "Back to the chat",
  source,
}: {
  chat: ThreadChat
  slot?: ThreadSlot
  open: OpenThread
  headerClassName: string
  place?: ThreadPlace
  backLabel?: string
  source?: SelectionTaskSource | null
}) {
  const id = open.id
  const draft = open.draft ?? null
  const thread = useThread(chat, id)
  const messages = useThreadMessages(id, Boolean(thread)).data ?? NO_MESSAGES
  const send = useSendThreadMessage(chat, id)
  const start = useAskThread(chat, { slot })
  const control = useThreadControl(chat, slot)
  const qc = useQueryClient()
  // The thread this one was asked in (a passage of its messages), and the ones asked from inside this one.
  const parentId = thread?.parentId ?? draft?.parentId ?? null
  const parent = useThread(chat, parentId)
  const nested = useChildThreads(chat, thread ? id : null)
  const projects = useProjects()
  const pane = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const list = useRef<StickyScrollHandle>(null)
  const [menu, setMenu] = useState(false)
  const [spend, setSpend] = useState(false)
  const busy = Boolean(thread?.busy)
  const reply = thread ? thread.kind === "reply" : draft !== null && (draft.kind ?? "reply") === "reply"
  const anchorId = thread?.anchorId ?? draft?.anchorId ?? null
  const original = thread?.quote ?? draft?.text ?? ""
  const resolved = thread?.resolvedAt != null
  const onTask = place === "task"
  // A passage on top: an ask about highlighted text. The task box's Thread (and a side question from before threads
  // were the Captain's, kind "task") has none: its first message names it.
  const quoted = !reply && thread?.kind !== "task" && original.trim() !== ""
  const heading = reply ? threadTitle(original) : !quoted && thread?.title ? threadTitle(thread.title) : null
  const router = routerName(chat)
  // What it runs on: picked on its draft before the first message, and saved on the thread after.
  const picks = useMemo<ThreadPicks>(
    () => (thread ? { harness: thread.harness ?? null, model: thread.model ?? null, effort: thread.effort ?? null } : (draft?.picks ?? {})),
    [thread?.harness, thread?.model, thread?.effort, draft?.picks], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const configure = useThreadPicks(chat, id)
  const runs = useThreadRuns(chat, picks, thread?.runs)
  // Open, aimed at the part of the chip that was pressed (undefined: the More menu's line).
  const [picking, setPicking] = useState<RunsAim | undefined | false>(false)
  const pickerChip = useRef<HTMLButtonElement>(null)
  // The chip's part that was pressed (null: the More menu's line): the picker opens beside it.
  const pickedFrom = useRef<HTMLElement | null>(null)
  const openPicker = (aim: RunsAim | undefined, from: HTMLElement | null) => {
    // A press on the part that opened it closes it.
    const again = from !== null && picking === aim && pickedFrom.current === from
    pickedFrom.current = from
    setPicking(again ? false : aim)
  }
  const pick = (next: ThreadPicks) => {
    setPicking(false)
    if (thread) configure.mutate(next)
    else setDraftPicks(slot, next)
  }
  // In the chat's own panel, on a message of that chat: "Show in the chat" finds it. Not for a task's transcript.
  const inChat = slot === chat

  // The selection's actions on this thread's own lines: Ask nests a thread under this one (under the same parent,
  // while this one isn't started), and Create task goes to this chat's agent, or the task's Captain.
  const projectName = chat === COORDINATOR_CHAT ? null : (projects.data?.find((p) => p.id === chat)?.name ?? null)
  const selectionSource = useMemo<SelectionTaskSource | null>(
    () => (source !== undefined ? source : chat === COORDINATOR_CHAT ? { kind: "orchestrator" } : projectName ? { kind: "captain", project: { id: chat, name: projectName } } : null),
    [source, chat, projectName],
  )
  const started = Boolean(thread)
  const askParent = started ? id : draft?.parentId
  const askOn = useMemo<SelectionAsk | null>(() => (anchorId ? { chat, slot, anchorId, parentId: askParent } : null), [chat, slot, anchorId, askParent])
  const inThread = useMemo(() => (started ? { id, quote: original } : null), [started, id, original])

  // Opened from Reply or the selection's Ask: straight to the composer, the caret after anything in it, once, not on
  // every mount. In the commit the press makes (useReplyTo, SelectionToTask), so a phone's keyboard comes up with it.
  const focus = open.focus
  useLayoutEffect(() => {
    const el = input.current
    if (!focus || focus <= caretPlaced || !el) return
    caretPlaced = focus
    el.focus({ preventScroll: true })
    el.setSelectionRange(el.value.length, el.value.length)
  }, [focus])
  // Moving between threads inside the panel (up to the one this was asked in, down to one asked from here) replaces
  // this view, and the control that was pressed with it. The focus stays in the panel, so Esc and Tab go on from here.
  useLayoutEffect(() => {
    const at = document.activeElement
    if (!at || at === document.body || !at.isConnected) pane.current?.focus({ preventScroll: true })
  }, [])

  // Cody's messages an answer (or an error) came after: a message from before routing has only that.
  const answered = useMemo(() => {
    const ids = new Set<string>()
    let waiting: string[] = []
    for (const m of messages) {
      if (m.role === "user") waiting.push(m.id)
      else if (m.role === "assistant" || m.role === "error") {
        for (const w of waiting) ids.add(w)
        waiting = []
      }
    }
    return ids
  }, [messages])

  // Open: what it says is read (now, and as answers arrive).
  const unread = Boolean(thread?.unread)
  useEffect(() => {
    if (unread) control.seen(id)
  }, [unread, id]) // eslint-disable-line react-hooks/exhaustive-deps

  const submit = (text: string) => {
    const content = text.trim()
    if (!content) return
    list.current?.scrollToEnd()
    if (!thread && draft) return start.mutateAsync({ id, messageId: newClientId("thm"), anchorId: draft.anchorId, quote: draft.text, question: content, kind: draft.kind ?? "reply", parentId: draft.parentId, picks: draft.picks })
    return send.mutateAsync({ id: newClientId("thm"), content })
  }
  const remove = async () => {
    const under = nested.length ? ` The ${nested.length === 1 ? "thread" : "threads"} asked from inside it ${nested.length === 1 ? "goes" : "go"} too.` : ""
    const ok = await confirmDialog({
      title: "Delete this thread?",
      body: `${reply ? "Its replies are deleted." : quoted ? "Its question and replies are deleted, and the highlight goes." : "Its questions and replies are deleted."}${under} ${onTask ? "The task isn't affected." : "The main chat isn't affected."}`,
      confirmLabel: "Delete",
      danger: true,
    })
    if (ok) await control.remove(id)
  }
  const reveal = () => {
    if (!anchorId) return
    if (chat === "coordinator") return revealChatMessage(anchorId)
    document.querySelector(`[data-chat-id="${CSS.escape(anchorId)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" })
  }
  const back = () => leaveThread(qc, chat, slot)
  // Its own runs' spend, on its box's row and behind ⋯'s Cost breakdown (one query for both): refetched as a turn ends
  // (busy goes), which is when the CLI reports a run's cost. A draft has none yet.
  const spendTitle = `Thread · ${threadTitle(original || thread?.title || "")}`
  const updatedAt = thread?.updatedAt ?? 0
  const cost = useMemo<SpendScope | null>(
    () => (started ? { kind: "thread", id, title: spendTitle, version: `${updatedAt}:${busy}` } : null),
    [started, id, spendTitle, updatedAt, busy],
  )

  // Follow up: what was learned here, as a draft in the box it goes to (the task's agent, the project's Captain, the
  // Coordinator, or a new task), the caret after it for Cody's own words. Nothing is sent from here.
  const followTask = source?.kind === "task" ? source.task : null
  const followProject = chat === COORDINATOR_CHAT ? null : chat
  const followButton = useRef<HTMLButtonElement>(null)
  const [following, setFollowing] = useState(false)
  const [newTask, setNewTask] = useState(false)
  const followUp = (inTask: boolean) => followUpText({ about: inTask ? null : (followTask?.title ?? null), quote: quoted || reply ? original : "", messages })
  const followTo = (key: string, chatId: string, inTask = false) => {
    prefillFollowUp(key, followUp(inTask))
    focusComposer(chatId, { end: true })
  }
  const newTaskScope = `follow-up:${id}`
  const followItems: MenuItem[] = [
    ...(followTask
      ? [{
          icon: Bot,
          label: "To this task's agent",
          run: () => {
            // A thread over the task (a narrow panel) steps aside for its box; one beside it stays.
            if (pane.current?.parentElement && getComputedStyle(pane.current.parentElement).position === "absolute") closeThread(slot)
            followTo(`task:${followTask.id}`, followTask.id, true)
          },
        }]
      : []),
    ...(followProject
      ? [{ icon: captainIconFor(followProject), label: `To the ${projectName ?? "project"} Captain`, run: () => { openChat(followProject); followTo(`captain:${followProject}`, followProject) } }]
      : []),
    { icon: Helm, label: "To the Coordinator", run: () => { openChat(null); followTo(COORDINATOR_CHAT, COORDINATOR_CHAT) } },
    { icon: ListPlus, label: "Start a new task", run: () => { prefillFollowUp(newTaskDraftKey(newTaskScope), followUp(false)); setNewTask(true) } },
  ]
  // Over the whole chat: the messages and the box keep a readable column.
  const column = open.expanded && "mx-auto w-full max-w-3xl"
  const items: MenuItem[] = [
    ...(inChat ? [{ icon: TextSearch, label: "Show in the chat", run: reveal }] : []),
    ...(thread && busy ? [{ icon: Square, label: "Stop answering", run: () => control.stop(id) }] : []),
    ...(cost ? [{ icon: CircleDollarSign, label: "Cost breakdown", run: () => setSpend(true) }] : []),
    ...(thread ? [{ icon: Trash2, label: "Delete thread", run: () => void remove() }] : []),
  ]

  return (
    <div ref={pane} tabIndex={-1} className="relative flex h-full min-h-0 flex-col outline-none">
      <PanelHeader
        expanded={open.expanded}
        place={place}
        className={headerClassName}
        onBack={back}
        backLabel={parentId ? "Back to the thread this was asked in" : backLabel}
        onClose={() => closeThread(slot)}
        closeLabel="Close thread"
        closeTitle={onTask ? "Close (Esc). It stays above the task's box." : "Close (Esc). It stays under the message."}
        title={
          // A heading, not a trail: there's no list of threads to go back to. A highlight's passage is the card under
          // it; a reply's message scrolls with the thread, so its first line stays here.
          <h2 title={quotePreview(original || thread?.title || "", 400)} className={cx("min-w-0 flex-1 truncate text-sm font-semibold text-zinc-100", TITLE_PAD[place])}>
            Thread
            {heading && (
              <>
                <span aria-hidden className="ml-2 font-normal text-zinc-600">
                  ·
                </span>
                <span data-testid="side-thread-title" className="ml-2 font-normal text-zinc-400">
                  {heading}
                </span>
              </>
            )}
          </h2>
        }
      >
        {thread && (
          <button
            ref={followButton}
            type="button"
            data-testid="side-thread-follow-up"
            onClick={() => setFollowing(!following)}
            aria-haspopup="menu"
            aria-expanded={following}
            aria-label="Follow up"
            title="Follow up: take this to the task, the Captain, the Coordinator or a new task, as a draft you can edit"
            className={cx(PANEL_ICON, LABEL_ROOM)}
          >
            <Forward className="h-4 w-4 shrink-0" />
            <span className="hidden text-xs font-medium @min-[24rem]/thread:inline">Follow up</span>
          </button>
        )}
        {following && <MessageMenu trigger={followButton} items={followItems} label="Follow up" onClose={() => setFollowing(false)} />}
        {newTask && (
          <NewTaskPopover
            id={`${id}-new-task`}
            trigger={followButton}
            projectId={followProject ?? undefined}
            scope={newTaskScope}
            onClose={(refocus) => {
              setNewTask(false)
              if (refocus) followButton.current?.focus()
            }}
          />
        )}
        {thread && (
          <button
            type="button"
            data-testid="side-thread-resolve"
            onClick={() => void control.resolve(id, !resolved)}
            aria-pressed={resolved}
            aria-label={resolved ? "Reopen thread" : "Resolve thread"}
            title={resolved ? "Resolved. Reopen it" : onTask ? "Resolve: fold it away" : "Resolve: fold it away under the message"}
            className={cx(PANEL_ICON, LABEL_ROOM)}
          >
            {resolved ? <Undo2 className="h-4 w-4 shrink-0" /> : <CircleCheck className="h-4 w-4 shrink-0" />}
            <span className="hidden text-xs font-medium @min-[24rem]/thread:inline">{resolved ? "Reopen" : "Resolve"}</span>
          </button>
        )}
        {items.length > 0 && (
          <button ref={more} type="button" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu} aria-label="More thread actions" title="More" className={PANEL_ICON}>
            <MoreHorizontal className="h-4 w-4" />
          </button>
        )}
        {menu && <MessageMenu trigger={more} items={items} onClose={() => setMenu(false)} />}
        {spend && cost && <SpendSheet scope={cost} onClose={() => setSpend(false)} />}
        {!onTask && (
          <button
            type="button"
            data-testid="side-thread-expand"
            onClick={() => toggleExpanded(slot)}
            aria-pressed={Boolean(open.expanded)}
            aria-label={open.expanded ? "Back beside the chat" : "Expand over the chat"}
            title={open.expanded ? "Back beside the chat" : "Expand over the chat"}
            className={cx(PANEL_ICON, PANEL_WIDE[place])}
          >
            {open.expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>
        )}
      </PanelHeader>
      {parentId && (
        // Where this one was asked, and the way back to it at any width (a column's × closes the whole panel).
        <button
          type="button"
          data-testid="side-thread-parent"
          onClick={() => openThread(slot, parentId)}
          title="Back to the thread this was asked in"
          className="block w-full shrink-0 border-b border-zinc-900 text-left text-xs text-zinc-400 hover:bg-zinc-900/70 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-yard-500/50 focus-visible:outline-none focus-visible:ring-inset"
        >
          <span className={cx("flex min-h-11 items-center gap-1.5 px-3 [@media(pointer:fine)]:min-h-9", column)}>
            <CornerLeftUp className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="shrink-0">Asked in</span>
            <span className="min-w-0 truncate text-zinc-200">{parent ? `“${threadTitle(parent.quote)}”` : "another thread"}</span>
          </span>
        </button>
      )}
      {quoted && (thread || draft) && (
        <div className="shrink-0 border-b border-zinc-900 py-2.5">
          <div className={cx("px-3", column)}>
          {inChat && !parentId ? (
            <button type="button" onClick={reveal} title="Show it in the chat" data-testid="side-thread-quote" className={cx(QUOTE_CARD, "block w-full text-left hover:border-zinc-700")}>
              <span className="line-clamp-4">{original}</span>
            </button>
          ) : (
            <blockquote data-testid="side-thread-quote" className={QUOTE_CARD}>
              <span className="line-clamp-4">{original}</span>
            </blockquote>
          )}
          {thread?.context === "summary" && (
            <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">{SUMMARY_NOTE}</p>
          )}
          </div>
        </div>
      )}
      <SelectionToTask source={selectionSource} askOn={askOn} thread={inThread}>
      <StickyScroll handle={list} count={messages.length} resetKey={id} className={cx("px-3 py-3", column)} contentClassName="space-y-3">
        {reply && (
          <div data-testid="side-thread-original" className="space-y-2.5">
            <div className="text-sm text-zinc-200">
              <Markdown>{original}</Markdown>
            </div>
            <div className="flex items-center gap-2 text-[11px] text-zinc-400">
              <span className="shrink-0">{thread?.replies ? repliesLabel(thread.replies) : "No replies yet"}</span>
              <span className="h-px flex-1 bg-zinc-800" />
            </div>
            {thread?.context === "summary" && <p className="text-[11px] leading-4 text-zinc-400">{SUMMARY_NOTE}</p>}
          </div>
        )}
        {messages.map((m) =>
          reply && thread && m.role === "user" ? (
            <Fragment key={m.id}>
              <ThreadLine m={m} />
              <RouteLine m={m} chat={chat} thread={thread} answered={answered.has(m.id)} />
            </Fragment>
          ) : (
            <ThreadLine key={m.id} m={m} />
          ),
        )}
        {!reply && !thread && draft && (
          <p data-testid="side-thread-ask-hint" className="text-[11px] leading-4 text-zinc-400">
            Read-only: the {onTask ? "agent" : "chat"} isn&apos;t interrupted.
          </p>
        )}
        <ThreadStreaming id={id} busy={busy} />
      </StickyScroll>
      </SelectionToTask>
      {nested.length > 0 && (
        // The questions asked from inside this thread: each opens in this panel, and leads back here.
        <div data-testid="side-thread-children" role="group" aria-label="Threads asked from here" className={cx("flex max-h-28 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-t border-zinc-900 px-3 py-2 pointer-coarse:gap-y-5 pointer-coarse:py-3", column)}>
          <span className="shrink-0 text-[11px] text-zinc-400">Asked from here</span>
          {nested.map((t) => (
            <ThreadChip key={t.id} t={t} active={false} onOpen={() => openThread(slot, t.id)} />
          ))}
        </div>
      )}
      <Composer
        onSubmit={submit}
        draftKey={threadDraftKey(id)}
        githubProject={chat === "coordinator" ? null : chat}
        files={false}
        textareaRef={input}
        cost={cost}
        stop={thread && busy ? { label: `Stop the ${router}'s answer`, onStop: () => control.stop(id) } : null}
        icon={<ComposerIcon kind="side-question" label={`Thread with the ${router}`} />}
        placeholder={reply ? (busy ? "Queue another reply…" : "Reply…") : busy ? "Queue a follow-up…" : thread ? "Reply in this thread…" : quoted ? "Ask about the highlighted text…" : "Ask about this task…"}
        label={thread || reply ? "Reply in this thread" : quoted ? "Ask about the highlighted text" : "Ask about this task"}
        panelRef={pane}
        className={cx(COMPOSER_FOOTER, "px-3", column)}
        tools={<ThreadPicker chat={chat} tool={0} picks={picks} runs={thread?.runs} onOpen={openPicker} buttonRef={pickerChip} />}
        toolsMenu={<ThreadPickerLine chat={chat} tool={0} picks={picks} runs={thread?.runs} onOpen={() => openPicker(undefined, null)} />}
        toolSlots={THREAD_TOOLS}
      />
      {picking !== false && <RunsPanel key={picking ?? "menu"} aim={picking} anchor={() => pickedFrom.current} picks={picks} now={runs} onPick={(p) => pick(p as ThreadPicks)} onClose={() => setPicking(false)} returnFocus={() => ((pickedFrom.current ?? pickerChip.current)?.checkVisibility?.() ?? true ? (pickedFrom.current ?? pickerChip.current) : input.current)} />}
    </div>
  )
}

/** A thread's message: Cody's on the right, the answer as Markdown, a lookup it used, or an error. */
export const ThreadLine = memo(function ThreadLine({ m }: { m: SideThreadMessage }) {
  if (m.role === "user")
    return (
      <div className="flex justify-end">
        <div className={cx("max-w-[85%] min-w-0 rounded-2xl rounded-br-md bg-yard-500/15 px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere text-zinc-100")}>{m.content}</div>
      </div>
    )
  if (m.role === "tool")
    return (
      <div className="flex items-start gap-1.5 pl-1 text-xs text-zinc-500">
        <LineIcon icon={Search} className="h-3.5 w-3.5" />
        <span className="min-w-0 wrap-anywhere">
          Used <span className="font-mono text-zinc-400">{m.content}</span>
        </span>
      </div>
    )
  if (m.role === "error")
    return (
      <div className="flex items-start gap-2 rounded-lg border border-red-900/50 bg-red-950/30 px-3 py-2 text-xs text-red-300">
        <LineIcon icon={AlertTriangle} className="h-3.5 w-3.5" />
        <div className="min-w-0 whitespace-pre-wrap wrap-anywhere">{m.content}</div>
      </div>
    )
  return (
    <div data-testid="side-thread-reply" className="text-sm text-zinc-200">
      <Markdown>{m.content}</Markdown>
    </div>
  )
})

/** The answer as it streams in, or "Claude is working" until its first words. */
export function ThreadStreaming({ id, busy }: { id: string; busy: boolean }) {
  const stream = useThreadStream(id).data
  if (stream)
    return (
      <div className="text-sm text-zinc-200">
        <Markdown live>{stream}</Markdown>
      </div>
    )
  if (!busy) return null
  return <p data-testid="side-thread-working" role="status" className="py-2 text-xs text-zinc-400">Working on this thread…</p>
}

// ---------------------------------------------------------------- markers on the chat

/**
 * Under a message with threads: "↰ N replies" for its reply thread, a chip per question about a highlight, and the
 * highlighted passages tinted in the text (a click on one opens its thread too). Nothing for a message without threads.
 */
export const ThreadMarkers = memo(function ThreadMarkers({ m }: { m: ChatMessage }) {
  const chat = useThreadChat()
  if (!chat) return null
  return <Markers chat={chat} m={m} />
})

function Markers({ chat, m }: { chat: ThreadChat; m: ChatMessage }) {
  const threads = useMessageThreads(chat, m.id)
  const open = useOpenThread(chat)
  const row = useRef<HTMLDivElement>(null)
  const asks = useMemo(() => threads.filter((t) => t.kind !== "reply"), [threads])
  const replies = threads.find((t) => t.kind === "reply") ?? null
  const quotes = useMemo(() => asks.map((t) => [t.id, t.quote] as const), [asks])

  // Tint each question's passage. After the text renders, and again when it changes.
  useLayoutEffect(() => {
    const root = row.current?.closest("[data-chat-id]")
    if (!root) return
    for (const [id, quote] of quotes) setThreadRange(id, findQuoteRange(root, quote))
    return () => {
      for (const [id] of quotes) setThreadRange(id, null)
    }
  }, [quotes, m.content])

  // A click (not a drag that selects) on a tinted passage opens its thread.
  useEffect(() => {
    const root = row.current?.closest("[data-chat-id]")
    if (!root || !quotes.length) return
    const click = (e: Event) => {
      const ev = e as MouseEvent
      if (!window.getSelection()?.isCollapsed || (ev.target as Element | null)?.closest?.("a, button")) return
      const at = caretAt(ev.clientX, ev.clientY)
      if (!at) return
      const hit = quotes.find(([id]) => {
        const r = threadRange(id)
        try {
          return r && r.isPointInRange(at.node, at.offset)
        } catch {
          return false
        }
      })
      if (hit) openThread(chat, hit[0])
    }
    root.addEventListener("click", click)
    return () => root.removeEventListener("click", click)
  }, [chat, quotes])

  if (!threads.length) return null
  const right = m.role === "user"
  const isOpen = (t: SideThread) => open?.id === t.id
  const toggle = (t: SideThread) => (isOpen(t) ? closeThread(chat) : openThread(chat, t.id))
  return (
    // On touch the row is as tall as its buttons' tap areas (TAP_AREA), and wrapped rows keep them apart.
    <div ref={row} data-thread-markers className={cx("mt-1.5 flex flex-wrap items-center gap-1.5 pointer-coarse:min-h-11 pointer-coarse:gap-y-5", right && "justify-end")}>
      {replies && <RepliesButton t={replies} active={isOpen(replies)} onOpen={() => toggle(replies)} />}
      {asks.map((t) => (
        <ThreadChip key={t.id} t={t} active={isOpen(t)} onOpen={() => toggle(t)} />
      ))}
    </div>
  )
}

/** "↰ 2 replies" under a message: opens its reply thread. It says when an answer is coming, unread or resolved. */
function RepliesButton({ t, active, onOpen }: { t: SideThread; active: boolean; onOpen: () => void }) {
  const resolved = t.resolvedAt != null
  const state = t.busy ? "answering" : t.unread ? "unread" : resolved ? "resolved" : null
  return (
    <button
      type="button"
      data-testid="thread-replies"
      data-unread={(t.unread && !t.busy) || undefined}
      data-resolved={resolved || undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onOpen}
      aria-pressed={active}
      aria-label={`${repliesLabel(t.replies)}${state ? `, ${state}` : ""}`}
      title={`${active ? "Close the replies" : "Open the replies"}${state ? ` (${state})` : ""}`}
      className={cx(
        TAP_AREA,
        "-ml-1.5 inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-xs",
        active ? "bg-yard-500/15 text-yard-100" : resolved && !t.unread && !t.busy ? "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-300" : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100",
      )}
    >
      <Reply className="h-3.5 w-3.5 shrink-0" />
      <span className="whitespace-nowrap">{repliesLabel(t.replies)}</span>
      {t.busy ? (
        <Loader2 className="h-3 w-3 shrink-0 animate-spin text-yard-300" aria-hidden />
      ) : t.unread ? (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-yard-400" aria-hidden />
      ) : resolved ? (
        <CircleCheck className="h-3 w-3 shrink-0" aria-hidden />
      ) : null}
    </button>
  )
}

/** A thread asked about a highlight, under its message (or its thread, or a task's box): the passage (a task's own thread: its first message), how many replies it has, and the same marks as "N replies". */
export function ThreadChip({ t, active, onOpen }: { t: SideThread; active: boolean; onOpen: () => void }) {
  const resolved = t.resolvedAt != null
  const state = t.busy ? "answering" : t.unread ? "unread" : resolved ? "resolved" : null
  // A passage asked about, in quotes; a thread on the task itself, by its first message.
  const quoted = t.kind !== "task" && t.quote.trim() !== ""
  const name = quoted ? `“${quotePreview(t.quote, 48)}”` : quotePreview(t.title || "Thread", 48)
  return (
    <button
      type="button"
      data-testid="thread-marker"
      data-unread={(t.unread && !t.busy) || undefined}
      data-resolved={resolved || undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onOpen}
      aria-pressed={active}
      aria-label={`Thread${quoted ? " on " : ": "}${name}${t.replies ? `, ${repliesLabel(t.replies)}` : ""}${state ? `, ${state}` : ""}`}
      // The dot and the tick are drawn only; the name and the tooltip say them.
      title={`${active ? "Close this thread" : "Open this thread"}${t.replies ? `: ${repliesLabel(t.replies)}` : ""}${state ? `${t.replies ? "," : ":"} ${state}` : ""}`}
      className={cx(
        TAP_AREA,
        "inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border px-2.5 text-xs",
        active ? "border-yard-400/60 bg-yard-500/15 text-yard-100" : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200",
      )}
    >
      {t.busy ? <Loader2 className="h-3 w-3 shrink-0 animate-spin" /> : <MessageCircle className="h-3 w-3 shrink-0" />}
      <span className="min-w-0 truncate">{name}</span>
      {t.replies > 0 && <span className="shrink-0 whitespace-nowrap">· {repliesLabel(t.replies)}</span>}
      {t.busy ? null : t.unread ? (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-yard-400" aria-hidden />
      ) : resolved ? (
        <CircleCheck className="h-3 w-3 shrink-0" aria-hidden />
      ) : null}
    </button>
  )
}
