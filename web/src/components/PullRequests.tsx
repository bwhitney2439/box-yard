// A project's pull requests beside its Captain's chat: the header's PR button (its open PRs' count) opens them in the
// thread's place (ChatSideColumn, SideThread.tsx), a column on the right where the chat is wide and a full-height sheet
// over it where it isn't, so the Captain stays in view to be told to merge or fix one. Open work and history, a PR's
// tasks and their summaries, and Merge. An open PR with failing checks or comments since it was last opened from Box
// Yard (the PR chip's count, zeroed by opening it) stands out. All context comes from the existing task queries, and
// each open PR's checks from its task's PR details (lib/prDetails.ts) while the list shows.
import { forwardRef, useEffect, useMemo, useRef, useState } from "react"
import { ArrowRight, CircleX, GitPullRequest, Globe, TriangleAlert } from "lucide-react"
import { useOpenPullRequests, useTasks } from "../lib/queries"
import { comparePullRequests, isPrHistory, taskPullRequests, type TaskPullRequest } from "../lib/taskPullRequests"
import { useStableOrder } from "../lib/useStableOrder"
import { navigateApp, taskSessionHref } from "../lib/navigation"
import { prSignal, usePrDetails } from "../lib/prDetails"
import { prNewCommentsOf, prNumber } from "../lib/prState"
import { MergePrCardButton } from "./MergePr"
import { PrAgents } from "./PrAgents"
import { ResortPill } from "./ResortPill"
import { ChatSideColumn, PanelHeader, TITLE_PAD } from "./SideThread"
import { Button, InRepo, Markdown, NewTabLink, PrChip, cx } from "./ui"

const NO_TASKS: never[] = []
const TOUCH = "min-h-11! min-w-11!"

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/**
 * The Captain header's PR button, just left of ⋯: a PR glyph and how many of the project's PRs are open ("⎇ 3"), amber
 * while one has new comments. It opens and closes the Pull requests column.
 */
export const PullRequestsButton = forwardRef<HTMLButtonElement, { projectId: string; open: boolean; onToggle: () => void }>(function PullRequestsButton(
  { projectId, open, onToggle },
  ref,
) {
  const counts = useOpenPullRequests(projectId)
  const count = counts?.open ?? 0
  const commented = counts?.commented ?? 0
  const label = `Pull requests: ${count} open${commented ? `, ${commented} with new comments` : ""}`
  return (
    <button
      ref={ref}
      type="button"
      data-testid="captain-prs"
      data-count={count}
      aria-label={label}
      title={label}
      aria-expanded={open}
      onClick={onToggle}
      className={cx(
        "inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1 rounded-lg px-1.5 text-xs font-medium tabular-nums transition hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-yard-500 focus-visible:outline-none aria-expanded:bg-zinc-800",
        commented ? "text-amber-300" : "text-zinc-400",
      )}
    >
      <GitPullRequest className="h-4 w-4 shrink-0" aria-hidden />
      {count > 0 && <span aria-hidden>{count > 99 ? "99+" : count}</span>}
    </button>
  )
})

/**
 * The project's task-linked PRs, in the thread's place beside its Captain's chat: open work and history, a PR's tasks
 * and their summaries. A PR's detail is a level inside it: its Back replaces the header's ‹ or ×, and Esc leaves it
 * first. `headerClassName` sizes its header like the chat's, so the two line up.
 */
export function PullRequestsPane({ projectId, onClose, headerClassName = "min-h-12" }: { projectId: string; onClose: () => void; headerClassName?: string }) {
  const tasks = useTasks()
  const prs = useMemo(() => taskPullRequests(tasks.data ?? NO_TASKS, projectId), [tasks.data, projectId])
  const [history, setHistory] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [limit, setLimit] = useState(40)
  const pane = useRef<HTMLDivElement>(null)
  const detail = useRef<HTMLHeadingElement>(null)
  const lastPick = useRef<HTMLButtonElement | null>(null)
  // Opened: the pane takes focus, so Esc closes it; a project switched in the header starts at its list.
  useEffect(() => {
    setSelected(null)
    setHistory(false)
    pane.current?.focus({ preventScroll: true })
  }, [projectId])
  useEffect(() => {
    // Without scrolling: the PR's state and who worked on it stay in view above.
    if (selected) detail.current?.focus({ preventScroll: true })
    else lastPick.current?.focus({ preventScroll: true })
  }, [selected])
  const stable = useStableOrder(prs, {
    key: (pr) => pr.url,
    compare: comparePullRequests,
    include: (pr) => isPrHistory(pr) === history,
    resetKey: `${projectId}:${history}`,
  })
  const pr = prs.find((pr) => pr.url === selected)
  const activeCount = prs.filter((p) => !isPrHistory(p)).length
  const historyCount = prs.length - activeCount
  const openTask = (id: string) => navigateApp(taskSessionHref(id))
  const back = () => setSelected(null)
  return (
    <ChatSideColumn label="Pull requests" testId="pull-requests" onEscape={() => (selected ? back() : onClose())}>
      <div ref={pane} tabIndex={-1} className="flex h-full min-h-0 flex-col outline-none">
        <PanelHeader
          place="coord"
          className={headerClassName}
          onBack={onClose}
          backLabel="Back to the chat"
          onClose={onClose}
          closeLabel="Close pull requests"
          closeTitle="Close (Esc)"
          step={selected ? { back, label: "Back to pull requests" } : null}
          title={
            <h2 className={cx("min-w-0 flex-1 truncate text-sm font-semibold text-zinc-100", !selected && TITLE_PAD.coord)}>
              Pull requests
              {pr && (
                <>
                  <span aria-hidden className="ml-2 font-normal text-zinc-600">·</span>
                  <span className="ml-2 font-normal text-zinc-400">#{prNumber(pr.url)}</span>
                </>
              )}
            </h2>
          }
        />
        {/* Keep the list mounted, so its scroll position survives opening a PR and returning. */}
        <div hidden={selected !== null} className="@container scroll-thin min-h-0 flex-1 overflow-y-auto p-3 [&_button]:min-h-11">
          <div role="group" aria-label="Pull request filter" className="mb-3 flex flex-wrap gap-2">
            <Button variant={history ? "ghost" : "subtle"} aria-label="Open work" aria-pressed={!history} onClick={() => { setHistory(false); setLimit(40) }}>Open work <span className="text-zinc-300">{activeCount}</span></Button>
            <Button variant={history ? "subtle" : "ghost"} aria-label="History" aria-pressed={history} onClick={() => { setHistory(true); setLimit(40) }}>History <span className="text-zinc-300">{historyCount}</span></Button>
          </div>
          <p className="mb-3 text-xs text-zinc-500">Task-linked PRs · last reported state. Check GitHub for current reviews and checks.</p>
          {tasks.isLoading ? <p role="status">Loading pull requests…</p> : tasks.isError ? (
            <div role="alert"><p>Couldn't load pull requests.</p><Button onClick={() => void tasks.refetch()}>Retry</Button></div>
          ) : (
            <div ref={stable.listRef} className="space-y-2">
              <ResortPill newCount={stable.newCount} changedCount={stable.changedCount} onResort={stable.resort} />
              {stable.entries.slice(0, limit).map(({ item, stale }) => (
                <PrRow key={item.url} pr={item} stale={stale} onPick={(button) => { lastPick.current = button; setSelected(item.url) }} />
              ))}
              {stable.entries.length === 0 && <p className="py-6 text-sm text-zinc-400">{history ? "No merged or closed pull requests." : "No open work here. Pull requests linked to tasks appear here; merged and closed work is in History."}</p>}
              {stable.entries.length > limit && <Button className="w-full" onClick={() => setLimit((n) => n + 40)}>Show more pull requests</Button>}
            </div>
          )}
        </div>
        {selected && <div className="scroll-thin min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
          {!pr ? <p>This pull request is no longer linked to a task in this project.</p> : <>
            <div className="flex flex-wrap items-center gap-3 text-sm"><PrState pr={pr} />
              {/* Unknown/draft/conflicting states never inherit prStateOf's open fallback. */}
              {pr.state === "open" && <MergePrCardButton task={pr.tasks.find((task) => task.mergeRequest) ?? pr.tasks[0]!} />}
            </div>
            <PrAgents prUrl={pr.url} onOpenTask={openTask} />
            <h2 ref={detail} tabIndex={-1} className="text-sm font-medium text-zinc-200 focus:outline-none">Task summaries</h2>
            <p className="text-xs text-zinc-500">Last reported state. See GitHub for the PR description, reviews and checks.</p>
            <NewTabLink href={pr.url} mark="end" className="inline-flex min-h-11 items-center gap-1 text-sm text-sky-400">Review on GitHub</NewTabLink>
            {pr.tasks.map((task) => <section key={task.id} className="space-y-3 rounded-xl border border-zinc-800 p-3">
              <h3 className="text-sm font-medium text-zinc-100 wrap-anywhere">{task.title}</h3>
              <InRepo taskId={task.id}><div className="text-sm text-zinc-300 wrap-anywhere">{task.summary ? <Markdown>{task.summary}</Markdown> : <p className="text-zinc-500">No task summary yet. Open the conversation for the latest update.</p>}</div></InRepo>
              <div className="flex flex-wrap gap-2">
                <Button className={TOUCH} aria-label={`Open task conversation: ${task.title}`} onClick={() => openTask(task.id)}>Task conversation <ArrowRight className="h-4 w-4" /></Button>
                {task.previews.map((preview) => <NewTabLink key={preview.port} href={preview.url} mark="end" className="inline-flex min-h-11 min-w-0 items-center gap-1.5 rounded-lg border border-zinc-700 px-3 text-sm text-sky-400"><Globe className="h-4 w-4 shrink-0" /><span className="min-w-0 wrap-anywhere">{preview.label || `Preview :${preview.port}`}</span></NewTabLink>)}
              </div>
            </section>)}
          </>}
        </div>}
      </div>
    </ChatSideColumn>
  )
}

/**
 * A PR's card: its newest task's title (the card's whole width; it opens the PR's detail), then its state chip (with the
 * new comments' count), its tasks and, for an open one, its checks. Failing checks or a conflict draw a red edge, new
 * comments an amber one.
 */
function PrRow({ pr, stale, onPick }: { pr: TaskPullRequest; stale: boolean; onPick: (button: HTMLButtonElement) => void }) {
  const task = pr.tasks[0]!
  const live = !isPrHistory(pr)
  const details = usePrDetails({ ...task, prUrl: task.prUrl ?? pr.url }, live)
  const signal = live ? prSignal(details.data?.details) : null
  const failing = signal?.kind === "failing" || signal?.kind === "conflicts"
  const comments = live ? prNewCommentsOf({ ...task, prUrl: pr.url }) : 0
  return (
    <article
      data-stable-key={pr.url}
      data-testid="pr-row"
      data-attention={failing ? "failing" : comments ? "comments" : undefined}
      className={cx(
        "rounded-xl border border-zinc-800 bg-zinc-900/40 p-3",
        failing ? "border-l-2 border-l-red-500/80" : comments ? "border-l-2 border-l-amber-400/80" : undefined,
        stale && "border-dashed bg-zinc-900/20",
      )}
    >
      <button type="button" aria-label={`View pull request: ${task.title}`} onClick={(e) => onPick(e.currentTarget)} className="flex w-full min-w-0 items-start gap-2 rounded-md text-left text-sm font-medium text-zinc-100 focus-visible:outline-2 focus-visible:outline-yard-500">
        <span className="min-w-0 flex-1 wrap-anywhere">{task.title}</span><ArrowRight aria-hidden className="h-4 w-4 shrink-0 self-center text-zinc-500" />
      </button>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400">
        <PrState pr={pr} />
        <span>{plural(pr.tasks.length, "task")}</span>
        {failing && signal && (
          <span data-testid="pr-row-signal" className="inline-flex items-center gap-1 text-red-400">
            {signal.kind === "conflicts" ? <TriangleAlert aria-hidden className="h-3.5 w-3.5 shrink-0" /> : <CircleX aria-hidden className="h-3.5 w-3.5 shrink-0" />}
            {signal.label}
          </span>
        )}
      </div>
    </article>
  )
}

function PrState({ pr }: { pr: TaskPullRequest }) {
  return pr.state ? <PrChip task={{ ...pr.tasks[0]!, prUrl: pr.url, prState: pr.state }} className="min-h-11!" /> : (
    <span className="inline-flex flex-wrap items-center gap-2 text-xs text-zinc-500"><NewTabLink href={pr.url} mark="end" className="inline-flex min-h-11 items-center gap-1 text-sky-400"><GitPullRequest className="h-3.5 w-3.5" />PR #{prNumber(pr.url)}</NewTabLink><span>Status unconfirmed</span></span>
  )
}
