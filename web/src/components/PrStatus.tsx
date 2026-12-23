// The task header's PR chip, and the PR's details in the task's ⓘ. The chip is a link to the PR on GitHub (a new tab),
// and carries the one thing to know before following it (lib/prDetails.ts prSignal: conflicts, failing checks, checks
// running, all passing...) as a glyph beside "PR #76", or after "#76" when the header folds it to its glyph and number.
// The details (ⓘ) say the rest: checks (failing ones link to their logs), whether it merges cleanly, the review and
// files changed, and the tasks that worked on it; ⓘ's Merge PR sits with its other actions.
import type { ReactNode } from "react"
import { CircleCheck, CircleDashed, CircleMinus, CircleX, FileDiff, GitMerge, MessageSquare, TriangleAlert, type LucideIcon } from "lucide-react"
import type { PrCheck, PrDetails } from "../../../shared/prDetails"
import type { Task } from "../../../shared/types"
import { PR_COMMENTS_RULE, prCommentsLabel } from "../../../shared/prComments"
import { MERGE_CHIP_LABEL } from "../lib/mergePr"
import { checksLine, filesText, mergeLine, prSignal, reviewLine, usePrDetails, type PrLine, type PrSignal, type PrTone } from "../lib/prDetails"
import { prLabel, prNewCommentsOf, prNumber, prStateOf, prTooltip } from "../lib/prState"
import { PENDING_TITLE, StateIcon, useMergeButton, type MergeableTask } from "./MergePr"
import { Loading } from "./Loading"
import { PrAgents } from "./PrAgents"
import { Button, HEADER_CHIP, HEADER_FOLD, LineIcon, NewTabLink, PR_STYLE, PrChip, PrComments, TimeAgo, cx } from "./ui"

export type PrStatusTask = MergeableTask & Pick<Task, "prMergedAt" | "prMergedBy" | "prNewComments">

const TONE_TEXT: Record<PrTone, string> = { good: "text-emerald-400", wait: "text-amber-300", bad: "text-red-400", quiet: "text-zinc-500" }
const TONE_ICON: Record<PrTone, LucideIcon> = { good: CircleCheck, wait: CircleDashed, bad: CircleX, quiet: CircleMinus }
const signalIcon = (s: PrSignal): LucideIcon => (s.kind === "conflicts" ? TriangleAlert : TONE_ICON[s.tone])

/** The PR chip: a link to the PR on GitHub, in a new tab, with its signal; ⓘ has the details and Merge PR. */
export function PrStatusChip({ task }: { task: PrStatusTask }) {
  const state = prStateOf(task)
  const live = state === "open" || state === "draft"
  const query = usePrDetails(task, live)
  const merge = useMergeButton(task)
  if (!state || !task.prUrl) return null
  const style = PR_STYLE[state]
  const Icon = style.icon
  const signal = live ? prSignal(query.data?.details) : null
  const SignalIcon = signal ? signalIcon(signal) : null
  const activity = merge.state === "hidden" || merge.state === "ready" ? null : merge.state
  const label = prLabel(task) ?? ""
  const number = prNumber(task.prUrl)
  // "PR #76" is its word and its number: a folded chip keeps the number.
  const word = number && label.endsWith(`#${number}`) ? label.slice(0, -`#${number}`.length) : null
  const title = [activity && PENDING_TITLE[activity], signal && `${label}: ${signal.label}`, prTooltip(task), "Opens on GitHub; ⓘ has its checks, review, files and Merge PR"].filter(Boolean).join("\n")
  return (
    <NewTabLink
      href={task.prUrl}
      mark="end"
      markClassName={HEADER_FOLD.label}
      data-pr-state={state}
      data-pr-signal={signal?.kind}
      title={title}
      className={cx(HEADER_CHIP, "border", style.chip, HEADER_FOLD.chip)}
    >
      {activity ? <StateIcon state={activity} className="h-3 w-3 shrink-0" /> : <Icon className={cx("h-3 w-3 shrink-0", HEADER_FOLD.icon)} aria-hidden />}
      {word === null ? (
        <span className={HEADER_FOLD.label}>{label}</span>
      ) : (
        // Folded, "#76" stays beside the glyph, and its signal after it ("#76 ✓"): which PR, not just that there is one.
        <span className="tabular-nums @max-[36rem]/head:ml-0.5">
          <span className={HEADER_FOLD.label}>{word}</span>#{number}
        </span>
      )}
      {activity ? (
        <span className={cx("font-normal", HEADER_FOLD.label)}>· {MERGE_CHIP_LABEL[activity]}</span>
      ) : (
        SignalIcon && <SignalIcon aria-hidden data-testid="pr-signal" className={cx("h-3.5 w-3.5 shrink-0", TONE_TEXT[signal!.tone])} />
      )}
      {signal && !activity && <span className="sr-only">, {signal.label}</span>}
      {/* Comments written since the PR was last opened from Box Yard; following this link reads them. */}
      <PrComments task={task} />
    </NewTabLink>
  )
}

/** A link to another site that sits in a row of text: sky with ↗, 44px to a finger. */
const ROW_LINK = "inline-flex min-h-7 min-w-0 items-center gap-1.5 text-sky-300 hover:underline pointer-coarse:min-h-11"

/**
 * The PR in the task's details (ⓘ): its link, title and branches, then its checks, merge, review, comments and files
 * from GitHub (asked while ⓘ is open), and the tasks that worked on it. `onOpenTask`: a "Worked on by" row was picked
 * (close ⓘ, then go to that task).
 */
export function PrDetailsSection({ task, onOpenTask }: { task: PrStatusTask; onOpenTask: (taskId: string) => void }) {
  const query = usePrDetails(task, true)
  if (!prStateOf(task) || !task.prUrl) return null
  const answer = query.data
  const d = answer?.details ?? null
  const error = answer?.error ?? (query.isError ? (query.error as Error).message : null)
  return (
    <section aria-label="Pull request" data-testid="task-details-pr" className="mb-5 space-y-3 border-t border-zinc-800/80 pt-3">
      <div className="min-w-0">
        <h3 className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm font-medium text-zinc-100">
          Pull request
          <PrChip task={d ? { ...task, prUrl: d.url, prState: d.state } : task} variant="link" className="text-sm font-normal pointer-coarse:min-h-11" />
        </h3>
        <p className="mt-1 leading-snug wrap-anywhere text-zinc-200" data-testid="pr-title">
          {d?.title || task.title}
        </p>
        {d?.head && d.base && <p className="mt-0.5 font-mono text-xs wrap-anywhere text-zinc-500">{d.head} → {d.base}</p>}
      </div>
      {query.isPending ? (
        <Loading kind="rows" count={3} label="Reading checks, review and files from GitHub" />
      ) : !d ? (
        <div className="space-y-2 text-sm text-zinc-400" data-testid="pr-error">
          <p>Can't show its checks, review or files: {error ?? "GitHub didn't say."}</p>
          <Button size="sm" onClick={() => void query.refetch()} loading={query.isFetching}>
            Try again
          </Button>
        </div>
      ) : (
        <PrFacts d={d} newComments={prNewCommentsOf(task)} />
      )}
      {answer?.checkedAt && (
        // Short enough for one line on a phone: ⓘ gives its time a 44px tap height, so a wrapped line spreads out.
        <p className="text-xs text-zinc-500">
          From GitHub <TimeAgo ts={answer.checkedAt} /> · refreshes every minute
        </p>
      )}
      <PrAgents prUrl={task.prUrl} onOpenTask={onOpenTask} currentTaskId={task.id} />
    </section>
  )
}

/**
 * "5 new comments since you last opened this PR", or that there are none. `count`: the task's own count, which the
 * event stream keeps current (opening the PR zeroes it at once); `viewed`: whether it was ever opened from Box Yard,
 * from GitHub's answer.
 */
function CommentsLine({ count, viewed }: { count: number; viewed: boolean }) {
  const text = count ? prCommentsLabel(count, viewed) : viewed ? "No new comments since you last opened this PR" : "No comments to read"
  return (
    <span className="block" data-count={count}>
      <Line icon={MessageSquare} className={count ? "text-amber-300" : "text-zinc-500"} text={text} />
      <span className="mt-0.5 block pl-5.5 text-xs leading-snug text-zinc-500">
        {count ? "Opening the PR reads them. " : ""}
        {PR_COMMENTS_RULE}
      </span>
    </span>
  )
}

function PrFacts({ d, newComments }: { d: PrDetails; newComments: number }) {
  const live = d.state === "open" || d.state === "draft"
  const checks = checksLine(d.checks)
  const listed = d.checks.list.filter((c) => c.state === "failed" || c.state === "pending").slice(0, 6)
  return (
    <dl className="grid grid-cols-[3.75rem_minmax(0,1fr)] gap-x-3 gap-y-3 text-sm" data-testid="pr-facts">
      {d.state === "merged" && (
        <Fact label="Merged">
          <Line icon={GitMerge} className={PR_STYLE.merged.link} text={`Into ${d.base}${d.mergedBy ? ` by ${d.mergedBy}` : ""}`}>
            {d.mergedAt && <span className="text-zinc-500"> · <TimeAgo ts={d.mergedAt} /></span>}
          </Line>
        </Fact>
      )}
      {d.state === "closed" && (
        <Fact label="Closed">
          <Line icon={PR_STYLE.closed.icon} className={PR_STYLE.closed.link} text="Closed without merging" />
        </Fact>
      )}
      <Fact label="Checks" testId="pr-checks">
        <ToneLine line={checks} />
        {listed.length > 0 && (
          <ul className="mt-0.5">
            {listed.map((c, i) => (
              <li key={`${c.name}-${i}`}>
                <CheckLink check={c} />
              </li>
            ))}
          </ul>
        )}
        {d.checks.state !== "none" && (
          <NewTabLink href={`${d.url}/checks`} mark="end" className={cx(ROW_LINK, "text-xs")}>
            All checks on GitHub
          </NewTabLink>
        )}
      </Fact>
      {live && (
        <Fact label="Merge" testId="pr-merge">
          <ToneLine line={mergeLine(d)} icon={d.merge === "conflicts" ? TriangleAlert : undefined} />
        </Fact>
      )}
      <Fact label="Review" testId="pr-review">
        <ToneLine line={reviewLine(d.review)} />
      </Fact>
      {live && d.comments && (
        <Fact label="Comments" testId="pr-comments">
          <CommentsLine count={newComments} viewed={d.comments.viewedAt !== null} />
        </Fact>
      )}
      <Fact label="Files" testId="pr-files">
        <span className="flex min-w-0 flex-wrap items-start gap-x-2 leading-5">
          <Line icon={FileDiff} className="text-zinc-400" text={filesText(d.files)} />
          <span className="font-mono text-xs leading-5 tabular-nums">
            <span className="text-emerald-400">+{d.files.additions}</span> <span className="text-red-400">−{d.files.deletions}</span>
          </span>
        </span>
        <NewTabLink href={`${d.url}/files`} mark="end" className={cx(ROW_LINK, "text-xs")}>
          Files on GitHub
        </NewTabLink>
      </Fact>
    </dl>
  )
}

function Fact({ label, testId, children }: { label: string; testId?: string; children: ReactNode }) {
  return (
    <>
      <dt className="pt-px text-xs leading-5 text-zinc-500">{label}</dt>
      <dd className="min-w-0" data-testid={testId}>
        {children}
      </dd>
    </>
  )
}

function Line({ icon, className, text, children }: { icon: LucideIcon; className: string; text: string; children?: ReactNode }) {
  return (
    <span className="flex min-w-0 items-start gap-1.5 leading-5">
      <LineIcon icon={icon} className={cx("h-4 w-4", className)} />
      <span className="min-w-0 wrap-anywhere text-zinc-100">
        {text}
        {children}
      </span>
    </span>
  )
}

function ToneLine({ line, icon }: { line: PrLine; icon?: LucideIcon }) {
  return (
    <span className="block" data-tone={line.tone}>
      <Line icon={icon ?? TONE_ICON[line.tone]} className={TONE_TEXT[line.tone]} text={line.text} />
      {line.hint && <span className="mt-0.5 block pl-5.5 text-xs leading-snug text-zinc-500">{line.hint}</span>}
    </span>
  )
}

/** A failing or running check, linked to its log. */
function CheckLink({ check }: { check: PrCheck }) {
  const tone: PrTone = check.state === "failed" ? "bad" : "wait"
  const Icon = TONE_ICON[tone]
  const body = (
    <>
      <Icon className={cx("h-3.5 w-3.5 shrink-0", TONE_TEXT[tone])} aria-label={check.state === "failed" ? "Failing" : "Running"} />
      <span className="min-w-0 truncate">{check.name}</span>
    </>
  )
  return check.url ? (
    <NewTabLink href={check.url} mark="end" className={cx(ROW_LINK, "max-w-full pl-5.5 text-xs")}>
      {body}
    </NewTabLink>
  ) : (
    <span className="flex min-h-7 items-center gap-1.5 pl-5.5 text-xs text-zinc-300 pointer-coarse:min-h-11">{body}</span>
  )
}
