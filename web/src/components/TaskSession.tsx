// A task's panel: its full history in TaskView's memoized, paged transcript (TaskThread), without the task page.
// Threads about the task are its project's Captain's: the box's Thread starts one about the task, and Ask on text
// highlighted in the transcript one about that passage (SelectionToTask.tsx, which has Create task too). The open one
// shows beside the task, in a column of its own that widens the panel (lib/panelWidths.ts' extra), so the transcript
// stays in view; in a panel too narrow for both it covers the task, with Back. The threads so far are chips above the
// box (TaskThreads), and each has its own harness, model and effort (ThreadPicker.tsx). They're read-only: the task's
// agent never sees them.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useArtifacts, useProjects, useSendTaskMessage, useTask } from "../lib/queries"
import { taskContext, type SelectionTaskSource } from "../lib/selectionTask"
import type { SelectionAsk } from "./SelectionToTask"
import { ThreadChip, ThreadView } from "./SideThread"
import { Button, InRepo, TAP_AREA, cx } from "./ui"
import { TaskThread, workingLabel } from "./TaskView"
import { CHAT_COLUMN, TaskHeader } from "./TaskHeader"
import { TaskComposer, type TaskThreadsTarget } from "./CaptainForward"
import { leaveThread, openTaskThread, openThread, taskSlot, useOpenThread, useTaskThreads, type OpenThread } from "../lib/threads"
import type { StickyScrollHandle } from "./StickyScroll"
import { WaitFixButton, WaitReason } from "./WaitReason"
import { TaskFailure } from "./TaskFailure"
import { DismissButton, useModalStep } from "./Modal"
import { TaskStatusAnnouncer } from "./TaskStatusAnnouncer"
import { Loading } from "./Loading"
import { runningSince } from "../lib/runningTasks"
import { PanelControls } from "./ColumnControls"
import { usePanelPlace } from "../lib/panelStack"
import { setPanelExtra } from "../lib/panelWidths"
import { ResizeHandle, useElementWidth, useResizable } from "../lib/resize"
import { THREAD_MAX, THREAD_MIN, THREAD_ROOM } from "../lib/layout"
import { SIDEBAR_INLINE, useMinWidth } from "../lib/sidebar"
import { SidebarMenuButton } from "./Sidebar"
import type { Task } from "../../../shared/types"

/**
 * Beside the chat a panel is a column (ColumnControls.tsx) and its crumbs lead up, so Back is for the sheet. A thread
 * that covers the task (a narrow panel) has its own Back, so the header never has both Back and × (docs/dismiss.md).
 */
const BACK_ON_SHEET = "@min-[35.5rem]/coord:hidden"

/** The panel's width (its `taskp` container, 35rem) from which the open thread sits beside the task, not over it. */
const BESIDE = 560
/** The task's least width beside an open thread; past that the thread gives way. */
const TASK_ROOM = "18rem"

/** Its agent is on a turn (or setting one up): the thread says so, and for how long. */
const onTurn = (t: Task) => t.status === "working" || t.status === "starting"

export function TaskSession({ id, onClose, backLabel, scrollKey }: { id: string; onClose: () => void; backLabel?: string; scrollKey: string }) {
  const query = useTask(id)
  const projects = useProjects()
  const artifacts = useArtifacts()
  const files = useMemo(() => (artifacts.data ?? []).filter((a) => a.taskId === id), [artifacts.data, id])
  const task = query.data
  const project = projects.data?.find((p) => p.id === task?.projectId)
  const handle = useRef<StickyScrollHandle>(null)
  const panel = useRef<HTMLDivElement>(null)
  const send = useSendTaskMessage(id)
  const submit = useCallback((content: string, attachments: Parameters<typeof send.mutateAsync>[0]["attachments"]) => {
    const sending = send.mutateAsync({ content, attachments })
    handle.current?.scrollToEnd()
    return sending
  }, [send.mutateAsync])
  const followUp = useCallback((content: string) => { void submit(content, []).catch(() => {}) }, [submit])
  const scrollToEnd = useCallback(() => handle.current?.scrollToEnd(), [])
  // Highlighted text: Ask is a thread of the project's Captain chat on this task, shown beside it; Create task goes to
  // that Captain. Stable, so the transcript (memo'd) doesn't re-render with the header.
  const slot = taskSlot(id)
  const projectId = project?.id
  const projectName = project?.name
  const selectionAsk = useMemo<SelectionAsk | null>(() => (projectId ? { chat: projectId, slot, anchorId: id } : null), [projectId, slot, id])
  const taskRef = taskContext(task)
  const selectionSource = useMemo<SelectionTaskSource | null>(
    () => (projectId && projectName && taskRef ? { kind: "task", project: { id: projectId, name: projectName }, task: taskRef } : null),
    [projectId, projectName, taskRef?.id, taskRef?.title, taskRef?.branch, taskRef?.prUrl], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const open = useOpenThread(slot)
  // The thread open beside the task (or one of the Coordinator's old side questions about it, in its own chat).
  const shown = open && projectId ? open : null
  const qc = useQueryClient()
  const leave = useCallback(() => projectId && leaveThread(qc, open?.chat ?? projectId, slot), [qc, open?.chat, projectId, slot])
  // A level inside the panel: Esc goes back to the thread it was asked in, then closes it, before the panel.
  useModalStep(Boolean(shown), leave, "Back to the task")
  const threads = useTaskThreads(projectId ?? null, id)
  const threadsTarget = useMemo<TaskThreadsTarget | undefined>(
    () => (projectId ? {
      start: () => openTaskThread(id),
      open: Boolean(shown),
      busy: threads.some(({ t }) => t.busy && t.id !== shown?.id),
      unread: threads.some(({ t }) => t.unread && t.id !== shown?.id),
    } : undefined),
    [projectId, id, shown, threads],
  )
  // The thread's column: its own width (dragged at its left edge), which the panel widens by.
  const place = usePanelPlace()
  const inPanel = Boolean(place)
  const size = useResizable({ key: "box-yard:task-thread-width", defaultWidth: THREAD_ROOM, min: THREAD_MIN, max: THREAD_MAX, edge: "left" })
  const index = place?.index
  useLayoutEffect(() => {
    if (index === undefined) return
    setPanelExtra(index, shown ? size.width : 0)
  }, [index, Boolean(shown), size.width]) // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => () => {
    if (index !== undefined) setPanelExtra(index, 0)
  }, [index])
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  const rootWidth = useElementWidth(root)
  // Too narrow for both: the thread covers the task, which is out of Tab's reach meanwhile.
  const covered = Boolean(shown) && rootWidth !== undefined && rootWidth < BESIDE
  const sidebarInline = useMinWidth(SIDEBAR_INLINE)
  const controls = useMemo(() => (inPanel ? <PanelControls name={task?.title ?? "Task"} className="-my-1.5" pin={false} /> : undefined), [inPanel, task?.title])
  // The task header supplies Back, title and actions inside the shared conversation panel. Every row lays out in the
  // Captain chat's column (`.chat-column`): the transcript (TaskThread `bare`) and the box as the Captain's do, the other
  // rows as its header (CHAT_COLUMN), so a task is as wide as the Captain at any width.
  return (
    <>
      {!task ? (
        <>
          <header className={cx(CHAT_COLUMN, "flex shrink-0 items-center gap-1.5 border-b border-zinc-800/70 py-1.5")}>
            {/* On a phone the sidebar's ☰ leads every header, as in the task's own (TaskHeader). */}
            {!sidebarInline && <SidebarMenuButton />}
            <DismissButton kind="back" onClick={onClose} label={backLabel} className={cx(sidebarInline ? "-ml-2 pointer-coarse:-ml-3" : "-ml-1", inPanel && BACK_ON_SHEET)} />
            <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-zinc-50">Task conversation</h2>
            {controls}
          </header>
          <div className={cx(CHAT_COLUMN, "py-3 text-sm text-zinc-400")}>
            {query.isLoading ? <Loading kind="chat" label="Loading the task" /> : query.isError ? (
              <div role="alert" className="space-y-2"><p>Couldn't load this task.</p><Button onClick={() => void query.refetch()}>Retry</Button></div>
            ) : <p>Task not found. It may have been deleted.</p>}
          </div>
        </>
      ) : (
        <InRepo taskId={id}>
          <div ref={setRoot} className="@container/taskp relative flex min-h-0 flex-1">
          <div ref={panel} inert={covered || undefined} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <TaskHeader task={task} project={project} files={files} onBack={onClose} backLabel={backLabel} backClassName={inPanel ? BACK_ON_SHEET : undefined} controls={controls} tree />
            <TaskStatusAnnouncer task={task} />
            {/* pb-0.5: the column clips from sm, and the button's focus ring stays inside it. */}
            {task.status === "queued" && task.waitReason && <div role="status" className={cx(CHAT_COLUMN, "flex shrink-0 flex-wrap items-center gap-2 pt-2 pb-0.5 text-sm text-amber-200")}><WaitReason task={task} /><WaitFixButton task={task} /></div>}
            {/* At most half the panel, and it scrolls: with Details open on a small phone the box and Send stay on screen.
                Beside the chat it is the transcript's column, which starts past its day rail (ChatHistory, w-11); a
                phone's sheet gives it the whole width. */}
            {task.status === "failed" && task.error && (
              <div className="mt-2 flex max-h-[50%] min-h-0 shrink-0 flex-col @min-[35.5rem]/coord:pl-11">
                <div className="chat-column min-h-0 overflow-y-auto"><TaskFailure task={task} project={project} /></div>
              </div>
            )}
            <div className="flex min-h-0 flex-1 flex-col">
              <TaskThread handle={handle} id={id} bare scrollKey={scrollKey}
                working={onTurn(task) ? workingLabel(task.status) : null}
                workingSince={onTurn(task) ? runningSince(task) : null}
                ask={task.status === "needs_input" ? task.question : null}
                questions={task.status === "needs_input" ? (task.questions ?? null) : null}
                selectionSource={selectionSource} selectionAsk={selectionAsk} onFollowUp={followUp}
              />
            </div>
            {projectId && <TaskThreads taskId={id} projectId={projectId} openId={shown?.id ?? null} />}
            <div className="shrink-0">
              <TaskComposer task={task} project={project} panelRef={panel} onSubmit={submit} threads={threadsTarget} className="chat-column overflow-hidden" />
            </div>
          </div>
          {shown && projectId && (
            <ThreadColumn key={shown.id} chat={shown.chat ?? projectId} slot={slot} open={shown} source={selectionSource} width={size.width} handle={size.handle} />
          )}
          </div>
        </InRepo>
      )}
    </>
  )
}

/**
 * The open thread, beside the task: a column at its own width (its left edge drags), never leaving the task under
 * TASK_ROOM; in a panel under 35rem it covers the task, and its header's Back (or Esc) returns to it.
 */
const ThreadColumn = memo(function ThreadColumn({ chat, slot, open, source, width, handle }: {
  chat: string
  slot: string
  open: OpenThread
  source: SelectionTaskSource | null
  width: number
  handle: ReturnType<typeof useResizable>["handle"]
}) {
  // The panel widens by the thread (setPanelExtra), and panels that don't fit scroll sideways: bring the thread into
  // view once it's laid out, like a panel that opens (OverlayHost).
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    const frame = requestAnimationFrame(() => ref.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" }))
    return () => cancelAnimationFrame(frame)
  }, [])
  return (
    <section
      ref={ref}
      data-testid="task-thread"
      aria-label="Thread"
      style={{ "--tt-w": `max(${THREAD_MIN}px, min(${width}px, calc(100cqw - ${TASK_ROOM})))` } as CSSProperties}
      className="absolute inset-0 z-30 flex flex-col bg-zinc-950 @min-[35rem]/taskp:relative @min-[35rem]/taskp:inset-auto @min-[35rem]/taskp:z-auto @min-[35rem]/taskp:w-(--tt-w) @min-[35rem]/taskp:shrink-0 @min-[35rem]/taskp:border-l @min-[35rem]/taskp:border-zinc-800"
    >
      <ResizeHandle {...handle} inside label="Width of the thread" className="@min-[35rem]/taskp:block" />
      <ThreadView chat={chat} slot={slot} open={open} place="task" headerClassName="min-h-14" backLabel="Back to the task" source={source} />
    </section>
  )
})

/**
 * The task's threads, as chips above its box: each opens its thread beside the task again. Resolved ones fold into a
 * count, which shows them.
 */
function TaskThreads({ taskId, projectId, openId }: { taskId: string; projectId: string; openId: string | null }) {
  const threads = useTaskThreads(projectId, taskId)
  const [all, setAll] = useState(false)
  if (!threads.length) return null
  const folded = threads.filter(({ t }) => t.resolvedAt != null && !t.unread && !t.busy && t.id !== openId)
  const listed = all ? threads : threads.filter((x) => !folded.includes(x))
  return (
    <div data-testid="task-questions" role="group" aria-label="Threads about this task" className="chat-column flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto pt-1.5 pb-1 pointer-coarse:gap-y-5 pointer-coarse:py-3">
      <span className="shrink-0 text-[11px] text-zinc-400">Threads</span>
      {listed.map(({ t, chat }) => (
        <ThreadChip key={t.id} t={t} active={openId === t.id} onOpen={() => openThread(taskSlot(taskId), t.id, chat === projectId ? undefined : chat)} />
      ))}
      {folded.length > 0 && (
        <button type="button" onClick={() => setAll(!all)} aria-expanded={all} className={cx(TAP_AREA, "inline-flex h-6 shrink-0 items-center rounded-full px-2 text-xs text-zinc-400 hover:text-zinc-100")}>
          {all ? "Hide resolved" : `${folded.length} resolved`}
        </button>
      )}
    </div>
  )
}
