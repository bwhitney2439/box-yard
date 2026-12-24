// Threads: a question about a highlighted passage in the Coordinator chat or a Captain's chat, a reply to a message,
// or a question about a task, answered in a panel on the right (server/sideThreads.ts). This keeps their queries, the
// live events that update them, and which thread each chat has open. A thread can be asked from inside another one
// (its parent, to any depth), and a Captain's chat keeps the threads about its project's tasks (the box's Thread, or a
// passage of the transcript), which show in the task's own panel (its slot, taskSlot). Each thread runs on a harness,
// model and effort of its own (ThreadPicker.tsx), Settings › Quick questions by default.
import { createContext, useContext, useMemo, useSyncExternalStore } from "react"
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { api } from "./api"
import { newClientId, upsert } from "./queries"
import { toast } from "./toast"
import type { SideThread, SideThreadKind, SideThreadMessage, ThreadPicks, ThreadRuns, UiEvent } from "../../../shared/types"
import type { RerouteTarget } from "../../../shared/threadRoutes"

/** Which chat a thread hangs off: "coordinator", or the project id of a Captain's chat. */
export type ThreadChat = string
export const COORDINATOR_CHAT: ThreadChat = "coordinator"
export const chatOf = (projectId: string | null): ThreadChat => projectId ?? COORDINATOR_CHAT
const projectOf = (chat: ThreadChat) => (chat === COORDINATOR_CHAT ? null : chat)

/**
 * Where an open thread shows: a chat's side panel (the chat itself is the slot), or a task's panel (taskSlot), whose
 * threads belong to its project's Captain chat.
 */
export type ThreadSlot = string
export const taskSlot = (taskId: string): ThreadSlot => `task:${taskId}`

const ThreadChatContext = createContext<ThreadChat | null>(null)
/** Turns on side threads for the chat lines inside (ChatLine's markers, the selection's Ask, Reply). */
export const ThreadChatProvider = ThreadChatContext.Provider
/** The chat whose lines these are, or null where there are no threads of a chat's own (a task's transcript). */
export const useThreadChat = () => useContext(ThreadChatContext)

export const threadKeys = {
  list: (chat: ThreadChat) => ["threads", chat] as const,
  messages: (id: string) => ["thread-messages", id] as const,
  stream: (id: string) => ["thread-stream", id] as const,
}

const NONE: SideThread[] = []

export function useThreads(chat: ThreadChat) {
  const projectId = projectOf(chat)
  return useQuery({
    queryKey: threadKeys.list(chat),
    queryFn: () => api<SideThread[]>(`/api/threads${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`),
    staleTime: Infinity,
  })
}

/** The threads on one message; a message row re-renders only when its own threads change. */
export function useMessageThreads(chat: ThreadChat, anchorId: string): SideThread[] {
  const q = useQuery({
    queryKey: threadKeys.list(chat),
    queryFn: () => api<SideThread[]>(`/api/threads${projectOf(chat) ? `?projectId=${encodeURIComponent(chat)}` : ""}`),
    staleTime: Infinity,
    // A thread asked inside another one shows in its parent's panel, not under the message again.
    select: (list: SideThread[]) => list.filter((t) => t.anchorId === anchorId && !t.parentId),
  })
  return q.data ?? NONE
}

export function useThread(chat: ThreadChat, id: string | null): SideThread | null {
  const q = useThreads(chat)
  return (id && q.data?.find((t) => t.id === id)) || null
}

const listQuery = (chat: ThreadChat) => ({
  queryKey: threadKeys.list(chat),
  queryFn: () => api<SideThread[]>(`/api/threads${projectOf(chat) ? `?projectId=${encodeURIComponent(chat)}` : ""}`),
  staleTime: Infinity,
})

/** The threads asked from inside this one, oldest first: its panel lists them. */
export function useChildThreads(chat: ThreadChat, parentId: string | null): SideThread[] {
  const q = useQuery({ ...listQuery(chat), select: (list: SideThread[]) => (parentId ? list.filter((t) => t.parentId === parentId) : NONE), enabled: Boolean(parentId) })
  return q.data ?? NONE
}

/**
 * A task's threads, oldest first, which its panel lists: the ones in its project's Captain chat (the box's Thread, and
 * asks about passages of its transcript), and the side questions the Coordinator answered about it before threads were
 * the Captain's (kind "task"), each with the chat it's in.
 */
export function useTaskThreads(projectId: string | null, taskId: string): { t: SideThread; chat: ThreadChat }[] {
  const asks = useQuery({ ...listQuery(projectId ?? ""), enabled: Boolean(projectId), select: (list: SideThread[]) => list.filter((t) => t.kind === "ask" && t.anchorId === taskId && !t.parentId) }).data ?? NONE
  const old = useQuery({ ...listQuery(COORDINATOR_CHAT), select: (list: SideThread[]) => list.filter((t) => t.kind === "task" && t.anchorId === taskId) }).data ?? NONE
  return useMemo(
    () => [...old.map((t) => ({ t, chat: COORDINATOR_CHAT })), ...(projectId ? asks.map((t) => ({ t, chat: projectId })) : [])].sort((a, b) => a.t.createdAt - b.t.createdAt),
    [asks, old, projectId],
  )
}

/** What a new thread in this chat runs on, before it picks its own (Settings › Quick questions over the chat's own). */
export function useThreadDefaults(chat: ThreadChat, enabled = true) {
  const projectId = projectOf(chat)
  return useQuery({
    queryKey: ["thread-defaults", chat],
    queryFn: () => api<ThreadRuns>(`/api/threads/defaults${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`),
    staleTime: 30_000,
    enabled,
  })
}

/** Change what a started thread runs on: its next answer runs there, with what was said so far. */
export function useThreadPicks(chat: ThreadChat, id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (picks: ThreadPicks) => api<SideThread>(`/api/threads/${id}/picks`, { body: picks }),
    onMutate: (picks) => {
      const before = qc.getQueryData<SideThread[]>(threadKeys.list(chat))?.find((t) => t.id === id)
      patch(qc, chat, id, () => ({ harness: picks.harness ?? null, model: picks.model ?? null, effort: picks.effort ?? null }))
      return { before }
    },
    onError: (err: Error, _picks, ctx) => {
      if (ctx?.before) qc.setQueryData<SideThread[]>(threadKeys.list(chat), (list) => (list ? upsert(list, ctx.before!) : list))
      toast.error("Couldn't change what the thread runs on", err.message)
    },
    onSuccess: (thread) => qc.setQueryData<SideThread[]>(threadKeys.list(chat), (list) => (list ? upsert(list, thread) : list)),
  })
}

/** `enabled` false: a draft reply thread, which has no messages on the server yet. */
export function useThreadMessages(id: string, enabled = true) {
  return useQuery({ queryKey: threadKeys.messages(id), queryFn: () => api<SideThreadMessage[]>(`/api/threads/${id}/messages`), staleTime: Infinity, enabled })
}

export function useThreadStream(id: string) {
  return useQuery({ queryKey: threadKeys.stream(id), queryFn: () => "", initialData: "", staleTime: Infinity })
}

const patch = (qc: QueryClient, chat: ThreadChat, id: string, change: (t: SideThread) => Partial<SideThread>) =>
  qc.setQueryData<SideThread[]>(threadKeys.list(chat), (list) => list?.map((t) => (t.id === id ? { ...t, ...change(t) } : t)))

const pendingMessage = (threadId: string, id: string, content: string): SideThreadMessage => ({ id, threadId, role: "user", content, meta: { pending: true }, createdAt: Date.now() })

/**
 * Start a thread on a message with its first message, and open it: a question about a highlighted passage, or (kind
 * "reply") a reply to the whole message, whose quote is the message. `parentId`: asked from inside that thread.
 * `reveal` false: the caller shows the thread itself (a task's side questions in its panel), so the chat's side panel
 * stays as it is. `slot`: where it opens, when that isn't the chat's own panel (a task's).
 */
export function useAskThread(chat: ThreadChat, { reveal = true, slot = chat }: { reveal?: boolean; slot?: ThreadSlot } = {}) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { id: string; messageId: string; anchorId: string; quote: string; question: string; kind?: SideThreadKind; parentId?: string; picks?: ThreadPicks }) =>
      api<{ thread: SideThread; message: SideThreadMessage }>("/api/threads", {
        body: { ...input, quote: input.kind === "reply" ? undefined : input.quote, projectId: projectOf(chat) },
      }),
    onMutate: (input) => {
      const now = Date.now()
      const thread: SideThread = {
        id: input.id,
        projectId: projectOf(chat),
        anchorId: input.anchorId,
        kind: input.kind ?? "ask",
        parentId: input.parentId ?? null,
        quote: input.quote.trim(),
        title: input.question.trim().slice(0, 200),
        harness: input.picks?.harness ?? null,
        model: input.picks?.model ?? null,
        effort: input.picks?.effort ?? null,
        context: null,
        busy: true,
        replies: 1,
        unread: false,
        resolvedAt: null,
        createdAt: now,
        updatedAt: now,
      }
      qc.setQueryData<SideThread[]>(threadKeys.list(chat), (list) => upsert(list ?? [], thread))
      qc.setQueryData<SideThreadMessage[]>(threadKeys.messages(input.id), [pendingMessage(input.id, input.messageId, input.question.trim())])
      if (reveal) openThread(slot, input.id)
    },
    onError: (err: Error, input) => {
      qc.setQueryData<SideThread[]>(threadKeys.list(chat), (list) => list?.filter((t) => t.id !== input.id))
      qc.removeQueries({ queryKey: threadKeys.messages(input.id) })
      // Back to the thread it was asked from, which is still there.
      if (openThreadId(slot) === input.id) input.parentId ? openThread(slot, input.parentId) : closeThread(slot)
      toast.error("Couldn't ask", err.message)
    },
    onSuccess: ({ thread, message }, input) => {
      // A reply to a message that already had a reply thread went to that one.
      if (thread.id !== input.id) {
        dropThread(qc, chat, input.id)
        if (openThreadId(slot) === input.id) openThread(slot, thread.id)
        qc.removeQueries({ queryKey: threadKeys.messages(thread.id) })
      } else qc.setQueryData<SideThreadMessage[]>(threadKeys.messages(thread.id), (list) => upsert(list ?? [], message))
      qc.setQueryData<SideThread[]>(threadKeys.list(chat), (list) => upsert(list ?? [], thread))
    },
  })
}

export function useSendThreadMessage(chat: ThreadChat, id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { id: string; content: string }) => api<SideThreadMessage>(`/api/threads/${id}/messages`, { body: input }),
    onMutate: (input) => {
      qc.setQueryData<SideThreadMessage[]>(threadKeys.messages(id), (list) => upsert(list ?? [], pendingMessage(id, input.id, input.content)))
      // Busy, and a new message reopens a resolved thread.
      patch(qc, chat, id, (t) => ({ busy: true, resolvedAt: null, replies: t.replies + 1 }))
    },
    onError: (err: Error, input) => {
      qc.setQueryData<SideThreadMessage[]>(threadKeys.messages(id), (list) => list?.filter((m) => m.id !== input.id))
      toast.error("Couldn't send", err.message)
    },
    onSuccess: (message) => qc.setQueryData<SideThreadMessage[]>(threadKeys.messages(id), (list) => upsert(list ?? [], message)),
  })
}

export const newThreadIds = () => ({ id: newClientId("thr"), messageId: newClientId("thm") })

/** `slot`: where the chat's threads show, when that isn't its own panel (a task's). */
export function useThreadControl(chat: ThreadChat, slot: ThreadSlot = chat) {
  const qc = useQueryClient()
  /** A thread that goes (resolved, deleted) while it shows: its parent shows again, or the panel closes. */
  const leave = (id: string) => {
    if (openThreadId(slot) === id) leaveThread(qc, chat, slot)
  }
  return {
    /** Resolve (fold it away under its message and close it) or reopen. */
    resolve: async (id: string, resolved: boolean) => {
      const before = qc.getQueryData<SideThread[]>(threadKeys.list(chat))?.find((t) => t.id === id)
      patch(qc, chat, id, () => ({ resolvedAt: resolved ? Date.now() : null }))
      if (resolved) leave(id)
      try {
        const thread = await api<SideThread>(`/api/threads/${id}/resolve`, { body: { resolved } })
        qc.setQueryData<SideThread[]>(threadKeys.list(chat), (list) => (list ? upsert(list, thread) : list))
      } catch (err) {
        if (before) patch(qc, chat, id, () => ({ resolvedAt: before.resolvedAt }))
        toast.error(resolved ? "Couldn't resolve the thread" : "Couldn't reopen the thread", (err as Error).message)
      }
    },
    /** The thread is open: its answers are read. */
    seen: (id: string) => {
      patch(qc, chat, id, () => ({ unread: false }))
      void api(`/api/threads/${id}/seen`, { body: {} }).catch(() => {})
    },
    stop: (id: string) => void api(`/api/threads/${id}/stop`, { body: {} }).catch((err: Error) => toast.error("Couldn't stop", err.message)),
    remove: async (id: string) => {
      try {
        await api(`/api/threads/${id}`, { method: "DELETE" })
        leave(id)
        dropThread(qc, chat, id)
      } catch (err) {
        toast.error("Couldn't delete the thread", (err as Error).message)
      }
    },
  }
}

/** A thread is gone, and with it the threads asked from inside it (the server deletes them together). */
function dropThread(qc: QueryClient, chat: ThreadChat, id: string) {
  const under = (qc.getQueryData<SideThread[]>(threadKeys.list(chat)) ?? []).filter((t) => t.parentId === id)
  qc.setQueryData<SideThread[]>(threadKeys.list(chat), (list) => list?.filter((t) => t.id !== id))
  qc.removeQueries({ queryKey: threadKeys.messages(id) })
  qc.removeQueries({ queryKey: threadKeys.stream(id) })
  for (const t of under) dropThread(qc, chat, t.id)
}

/** Live events (lib/stream.ts). Returns false for an event that isn't a thread's. */
export function applyThreadEvent(qc: QueryClient, ev: UiEvent): boolean {
  switch (ev.type) {
    case "thread":
      qc.setQueryData<SideThread[]>(threadKeys.list(chatOf(ev.thread.projectId)), (list) => (list ? upsert(list, ev.thread) : list))
      if (!ev.thread.busy) qc.setQueryData(threadKeys.stream(ev.thread.id), "")
      return true
    case "thread.message":
      qc.setQueryData<SideThreadMessage[]>(threadKeys.messages(ev.message.threadId), (list) => (list ? upsert(list, ev.message) : list))
      if (ev.message.role !== "user") qc.setQueryData(threadKeys.stream(ev.message.threadId), "")
      return true
    case "thread.delta":
      qc.setQueryData<string>(threadKeys.stream(ev.threadId), (prev) => (prev ?? "") + ev.text)
      return true
    case "thread.deleted":
      // Wherever it shows (the chat's panel, or a task's): back to the thread it was asked in, or closed.
      for (const [slot, shown] of open) if (shown.id === ev.threadId) leaveThread(qc, chatOf(ev.projectId), slot)
      dropThread(qc, chatOf(ev.projectId), ev.threadId)
      return true
    default:
      return false
  }
}

// ---------------------------------------------------------------- the open thread, per chat

/**
 * A slot's open thread. `draft`: a thread not started yet: the panel shows what it's about and a composer, and the
 * first message creates the thread with this id. `expanded`: the panel covers the whole chat.
 */
export interface OpenThread {
  id: string
  /** The chat it's in, when that isn't the slot's own (a task's panel showing one of the Coordinator's old side questions). */
  chat?: ThreadChat
  draft?: ThreadDraft
  expanded?: boolean
  /**
   * Opened from Reply or the selection's Ask: a new number puts the caret in the box, after anything in it, once.
   * Showing the panel again (another chat and back, a question restored) leaves the focus where it is.
   */
  focus?: number
}

/**
 * A thread not started yet. A reply (the default `kind`): Reply on a message with no replies, `text` the message. An
 * "ask": the selection's Ask, `text` the highlighted passage, `anchorId` the message it's in (or the task whose
 * transcript it's in), and `parentId` the thread it was highlighted in, if it was in one; or the task box's Thread,
 * `anchorId` the task and `text` empty. `picks`: what it'll run on, picked before its first message.
 */
export interface ThreadDraft {
  anchorId: string
  text: string
  kind?: "reply" | "ask"
  parentId?: string
  picks?: ThreadPicks
}

/** The draft store's key for a thread's box (lib/composerDraft.ts). */
export const threadDraftKey = (id: string) => `thread:${id}`

let open = new Map<ThreadSlot, OpenThread>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}
const set = (chat: ThreadSlot, value: OpenThread | null) => {
  const next = new Map(open)
  if (value) next.set(chat, value)
  else next.delete(chat)
  open = next
  emit()
}

export const openThreadId = (chat: ThreadSlot) => open.get(chat)?.id ?? null
/** What a chat's panel shows, to put it back later (App: a question that gave way to pinned panels). */
export const openThreadState = (chat: ThreadSlot) => open.get(chat) ?? null
export const restoreThread = (chat: ThreadSlot, value: OpenThread) => set(chat, value)
export const openThread = (chat: ThreadSlot, id: string, inChat?: ThreadChat) => set(chat, { id, expanded: open.get(chat)?.expanded, ...(inChat && { chat: inChat }) })
let replies = 0

/**
 * The selection's Ask: open a thread not started yet on the highlighted passage, with the caret in its box. Asking
 * again about the same passage keeps the draft that's open (and what's typed in it).
 */
export function openAsk(slot: ThreadSlot, ask: { anchorId: string; quote: string; parentId?: string }) {
  const cur = open.get(slot)
  const same = cur?.draft?.kind === "ask" && cur.draft.anchorId === ask.anchorId && cur.draft.text === ask.quote && cur.draft.parentId === ask.parentId
  set(slot, {
    id: same ? cur.id : newClientId("thr"),
    draft: { anchorId: ask.anchorId, text: ask.quote, kind: "ask", ...(ask.parentId && { parentId: ask.parentId }), ...(same && cur.draft!.picks && { picks: cur.draft!.picks }) },
    expanded: cur?.expanded,
    focus: ++replies,
  })
}

/**
 * The task box's Thread: a new thread about the task, not started yet, with the caret in its box. Pressed again while
 * one is still a draft, it keeps that one (and what's typed in it).
 */
export function openTaskThread(taskId: string) {
  const slot = taskSlot(taskId)
  const cur = open.get(slot)
  const same = cur?.draft?.kind === "ask" && cur.draft.anchorId === taskId && !cur.draft.text && !cur.draft.parentId
  set(slot, { id: same ? cur.id : newClientId("thr"), draft: same ? cur.draft! : { anchorId: taskId, text: "", kind: "ask" }, focus: ++replies })
}

/** A draft thread's picks, before its first message (ThreadPicker). */
export function setDraftPicks(slot: ThreadSlot, picks: ThreadPicks) {
  const cur = open.get(slot)
  if (cur?.draft) set(slot, { ...cur, draft: { ...cur.draft, picks } })
}

/**
 * Reply to a message: open its reply thread, or a draft of one when it has none yet, with the caret in its box (each
 * press, one already open too).
 */
export function openReply(qc: QueryClient, chat: ThreadChat, anchorId: string, text: string) {
  const existing = qc.getQueryData<SideThread[]>(threadKeys.list(chat))?.find((t) => t.kind === "reply" && t.anchorId === anchorId)
  const cur = open.get(chat)
  const drafted = !existing && cur?.draft?.anchorId === anchorId && (cur.draft.kind ?? "reply") === "reply" ? cur : null
  const id = existing?.id ?? drafted?.id ?? newClientId("thr")
  set(chat, { id, ...(!existing && { draft: drafted?.draft ?? { anchorId, text } }), expanded: cur?.expanded, focus: ++replies })
}

/**
 * Send one of Cody's messages in a reply thread the other way (shared/threadRoutes.ts): to the task's agent, into the
 * main chat, or back to be answered here. The live stream brings its new route; this shows it at once too.
 */
export function useRerouteThreadMessage(chat: ThreadChat, threadId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { messageId: string; to: RerouteTarget }) => api<SideThreadMessage>(`/api/threads/${threadId}/messages/${input.messageId}/route`, { body: { to: input.to } }),
    onSuccess: (message, input) => {
      qc.setQueryData<SideThreadMessage[]>(threadKeys.messages(threadId), (list) => upsert(list ?? [], message))
      if (input.to === "thread") patch(qc, chat, threadId, () => ({ busy: true }))
    },
    onError: (err: Error, input) => toast.error(input.to === "thread" ? "Couldn't ask it here" : input.to === "agent" ? "Couldn't send it to the agent" : "Couldn't send it to the chat", err.message),
  })
}
/** The open thread covers the whole chat, or goes back beside it. */
export const toggleExpanded = (chat: ThreadSlot) => {
  const cur = open.get(chat)
  if (cur) set(chat, { ...cur, expanded: !cur.expanded })
}
/** Close the panel: it's gone at once, with no slide out. */
export const closeThread = (chat: ThreadSlot) => {
  if (open.has(chat)) set(chat, null)
}

/**
 * Leave the open thread by one level: back to the thread it was asked in, or (a top-level one) close the panel. Esc
 * and a sheet's Back.
 */
export function leaveThread(qc: QueryClient, chat: ThreadChat, slot: ThreadSlot = chat) {
  const cur = open.get(slot)
  if (!cur) return
  const parent = cur.draft ? cur.draft.parentId : qc.getQueryData<SideThread[]>(threadKeys.list(chat))?.find((t) => t.id === cur.id)?.parentId
  if (parent) openThread(slot, parent)
  else closeThread(slot)
}

export function useOpenThread(chat: ThreadSlot): OpenThread | null {
  return useSyncExternalStore(
    subscribe,
    () => open.get(chat) ?? null,
    () => null,
  )
}

/** Whether a chat has a thread open: the Coordinator's dock makes room for it. */
export function useThreadShown(chat: ThreadChat): boolean {
  return useSyncExternalStore(
    subscribe,
    () => open.has(chat),
    () => false,
  )
}
