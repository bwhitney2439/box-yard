// The task page's composer, and the two thread lines for a message sent from it to the project's Captain (with the >
// send-to picker): "→ Captain" and the Captain's reply.
import type { ChatRunsScope } from "./ChatRuns"
import { memo, useCallback, useMemo, useRef, type ComponentProps, type RefObject } from "react"
import { flushSync } from "react-dom"
import { ListPlus, MessageCircleQuestion } from "lucide-react"
import { COMPOSER_FOOTER, Composer } from "./Composer"
import { ComposerMenuItem, useCloseMore, useToolFold, useToolLabel } from "./ComposerMenu"
import { TaskComposerIcon } from "./ChatIcons"
import { captainIconFor } from "./CaptainIcon"
import { WORKING_PULSE, projectColorStyle } from "./TaskIcon"
import { useProjectColor } from "../lib/taskTiles"
import { captainHref } from "./ChatSwitcher"
import { MESSAGE_BLOCK, MessageActions } from "./MessageActions"
import { AttachmentList } from "./Attachments"
import { AppLink, LineIcon, Markdown, TimeAgo, cx } from "./ui"
import { useStopTask } from "../lib/queries"
import type { SpendScope } from "./SpendBreakdown"
import { useComposerFocus } from "../lib/chatSwitch"
import { inMenu, labelFrom, onRow } from "../lib/composerRow"
import type { Attachment, Project, Task, TaskMessage } from "../../../shared/types"

/** How many of the row's 44px buttons the Thread chip takes with its label, at text-xs to a finger (76px, rounded up). */
const THREAD_LABELLED = 76 / 44

const CHIP =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-xs whitespace-nowrap focus-visible:ring-2 focus-visible:ring-yard-500/40 focus-visible:outline-none pointer-coarse:h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5"

const queuedLabel = (n: number) => (n === 1 ? "1 queued message" : `${n} queued messages`)

/** The task's threads (TaskSession.tsx): the box's Thread starts one beside the task, answered by the Captain. */
export interface TaskThreadsTarget {
  /** Open a new thread about the task, its box focused. */
  start: () => void
  /** A thread shows beside the task. */
  open: boolean
  /** A thread that isn't showing has an answer on its way, or one not read yet: a dot on the button. */
  busy: boolean
  unread: boolean
}

/**
 * The task page's box, to the task's agent. Another destination (the project's Captain, the Coordinator, another task)
 * is the Composer's > send-to picker. With `threads`, a "Thread" chip opens a new thread about the task beside it (the
 * Captain answers it, read-only), and the box goes on messaging the agent.
 * While the agent's turn runs, Stop before Send ends it, as the header's Stop does.
 */
export const TaskComposer = memo(function TaskComposer({
  task,
  project,
  panelRef,
  onSubmit,
  threads,
  className,
}: {
  task: Task
  project: Project | undefined
  panelRef: RefObject<HTMLElement | null>
  threads?: TaskThreadsTarget
  /** The footer's column (`chat-column overflow-hidden`, as the Captain's DockComposer). */
  className?: string
  /** To the task's agent (queued while it's busy). */
  onSubmit: (text: string, attachments: Attachment[]) => Promise<unknown>
}) {
  // A question card's Answer (NoticeNow.tsx) opens the task and asks for its box.
  const box = useRef<HTMLTextAreaElement>(null)
  useComposerFocus(task.id, box)
  const captain = `${project?.name ?? "project"} Captain`
  const running = task.status === "working" || task.status === "starting"
  const { mutate: stopTask } = useStopTask()
  const stop = useMemo(() => (running ? { label: "Stop the agent's turn", onStop: () => stopTask(task.id) } : null), [running, stopTask, task.id])
  // The task's running cost on the row (SessionCost.tsx), the same query as ⓘ's Cost breakdown: its version is what the
  // task's spend says, which moves as each run is recorded.
  const cost = useMemo<SpendScope>(
    () => ({ kind: "task", id: task.id, title: task.title, version: `${task.claudeCostUsd}:${task.claudeTokens}`, costUsd: task.claudeCostUsd }),
    [task.id, task.title, task.claudeCostUsd, task.claudeTokens],
  )
  // What its agent runs on next, before the cost (ChatRuns.tsx): a press changes it for this task.
  const runs = useMemo<ChatRunsScope>(() => ({ kind: "task", task }), [task])
  // Thread gives way when the row is too narrow for it (lib/composerRow.ts): it loses its label, then folds into the
  // box's More menu.
  const chips = useMemo(() => (threads ? [{ slots: 1, labelled: THREAD_LABELLED }] : []), [threads])
  // Thread: the new thread's box takes the caret in the press's own commit (its view focuses as it mounts), so a
  // phone's keyboard comes up with it.
  const startThread = threads?.start
  const pressThread = useCallback(() => {
    if (startThread) flushSync(startThread)
  }, [startThread])
  const answer = threads && (threads.busy || threads.unread) ? (threads.busy ? "An answer is on its way in a thread" : "A new answer in a thread") : null

  return (
    <Composer
      textareaRef={box}
      className={cx(COMPOSER_FOOTER, "mt-3 @container/composer", className)}
      onSubmit={onSubmit}
      panelRef={panelRef}
      historyKey={`task:${task.id}`}
      draftKey={`task:${task.id}`}
      githubProject={task.projectId}
      stop={stop}
      cost={cost}
      runs={runs}
      // While the agent works, a message to it waits for the turn's end.
      sendLabel={running ? "Queue message" : undefined}
      sendIcon={running ? ListPlus : undefined}
      icon={<TaskComposerIcon task={task} />}
      tools={
        threads && (
          <RowChip
            tool={0}
            data-testid="task-thread-start"
            onClick={pressThread}
            title={`Ask the ${captain} about this task in a thread beside it. Read-only: the agent isn't interrupted`}
            className={cx(CHIP, "relative text-zinc-500 hover:text-zinc-200")}
          >
            <MessageCircleQuestion className="h-3.5 w-3.5 text-yard-400" aria-hidden />
            <ChipLabel tool={0}>Thread</ChipLabel>
            {answer && (
              <span
                data-testid="task-thread-dot"
                role="img"
                aria-label={answer}
                className={cx("absolute top-1 right-1 h-1.5 w-1.5 rounded-full pointer-coarse:top-2.5 pointer-coarse:right-1.5", threads.busy ? cx(WORKING_PULSE, "bg-sky-400") : "bg-yard-400")}
              />
            )}
          </RowChip>
        )
      }
      toolsMenu={
        threads && (
          <ChipLine
            tool={0}
            data-testid="more-task-thread"
            icon={MessageCircleQuestion}
            label="Thread"
            detail={answer ?? `Ask the ${captain} beside the task`}
            onToggle={pressThread}
          />
        )
      }
      toolSlots={chips}
      toolsDot={answer ? { label: answer, className: threads?.busy ? "bg-sky-400" : "bg-yard-400" } : null}
      placeholder={task.status === "needs_input" ? "Answer the agent…" : running ? "Queue a message…" : "Send feedback or a follow-up…"}
      label="Message this task"
    />
  )
})

/** A chip on the box's row (`tool`: which one, in the row's order), gone below the width where its ChipLine takes over. */
function RowChip({ tool, className, ...button }: ComponentProps<"button"> & { tool: number }) {
  return <button type="button" {...button} className={cx(className, onRow(useToolFold(tool)))} />
}

/** A RowChip's text, gone (but for a screen reader) below the width where the row has no room for it. */
function ChipLabel({ tool, children }: { tool: number; children: string }) {
  return <span className={labelFrom(useToolLabel(tool))}>{children}</span>
}

/** A chip's line in the box's More menu, where it goes when the row is too narrow: it acts, then closes the menu. */
function ChipLine({ tool, onToggle, ...line }: Omit<ComponentProps<typeof ComposerMenuItem>, "onClick"> & { tool: number; onToggle: () => void }) {
  const close = useCloseMore()
  const fold = useToolFold(tool)
  return (
    <ComposerMenuItem
      {...line}
      className={inMenu(fold)}
      onClick={() => {
        close()
        // Thread's press focuses a box of its own.
        onToggle()
      }}
    />
  )
}

/**
 * "You → box-yard Captain": Cody's message sent from this chat to the Captain (TaskManager.forwardToCaptain), "You" as
 * in the Captain's own chat. The task's queued messages are named only when some went with it.
 */
export const ToCaptainLine = memo(function ToCaptainLine({ m }: { m: TaskMessage }) {
  const name = typeof m.meta?.captainName === "string" ? `${m.meta.captainName} Captain` : "Captain"
  const queued = typeof m.meta?.queued === "number" ? m.meta.queued : 0
  const pid = typeof m.meta?.captainProjectId === "string" ? m.meta.captainProjectId : null
  return (
    <div data-testid="to-captain" className={cx(MESSAGE_BLOCK, "rounded-lg border-l-2 border-dashed border-yard-500/70 bg-yard-500/5 px-3 py-2")}>
      {/* The time keeps the first line's end, whatever wraps before it. */}
      <div className="mb-0.5 flex min-w-0 items-baseline gap-x-1 text-[11px] font-semibold text-yard-400">
        <span className="min-w-0 wrap-anywhere">
          You → {pid ? <AppLink href={captainHref(pid)} className="hover:underline">{name}</AppLink> : name}
          {queued > 0 && <span className="font-normal text-zinc-500"> · with {queuedLabel(queued)}</span>}
        </span>
        <span className="ml-auto shrink-0 pl-2 text-[10px] font-normal whitespace-nowrap text-zinc-600">
          <TimeAgo ts={m.createdAt} />
        </span>
      </div>
      {m.content && <div className="text-sm whitespace-pre-wrap wrap-anywhere text-zinc-200">{m.content}</div>}
      <AttachmentList files={m.meta?.attachments as Attachment[] | undefined} />
      {!m.meta?.pending && <MessageActions text={m.content} />}
    </div>
  )
})

/** The Captain's reply to a message sent from this chat (TaskManager.captainAnsweredForwards). */
export const CaptainAnswerLine = memo(function CaptainAnswerLine({ m }: { m: TaskMessage }) {
  const name = typeof m.meta?.captainName === "string" ? `${m.meta.captainName} Captain` : "Captain"
  const pid = typeof m.meta?.captainProjectId === "string" ? m.meta.captainProjectId : null
  // The Captain's icon in its project's colour, as everywhere a Captain shows.
  const color = useProjectColor(pid)
  return (
    <div data-testid="captain-answer" style={projectColorStyle(color)} className={cx(MESSAGE_BLOCK, "flex min-w-0 items-start gap-2 rounded-lg bg-yard-500/5 px-3 py-2 text-sm leading-relaxed")}>
      <LineIcon icon={captainIconFor(pid)} className={cx("h-4 w-4", color ? "text-(--pc)" : "text-zinc-300")} />
      <div className="min-w-0 flex-1 text-zinc-200 [&>.prose-chat>:first-child]:mt-0!">
        {/* The time ends the first line, as in ToCaptainLine. */}
        <div className="mb-0.5 flex min-w-0 items-baseline gap-x-1 text-[11px] leading-5 font-semibold text-yard-400">
          <span className="min-w-0 wrap-anywhere">
            {pid ? <AppLink href={captainHref(pid)} className="hover:underline">{name}</AppLink> : name}
            <span className="font-normal text-zinc-500"> · replied</span>
          </span>
          <span className="ml-auto shrink-0 pl-2 text-[10px] font-normal whitespace-nowrap text-zinc-600">
            <TimeAgo ts={m.createdAt} />
          </span>
        </div>
        <Markdown>{m.content}</Markdown>
      </div>
      <MessageActions text={m.content} />
    </div>
  )
})
