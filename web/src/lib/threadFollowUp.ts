// A thread's Follow up (SideThread.tsx): what it puts in the box it goes to (the task's, its Captain's, the
// Coordinator's, or a new task's), for Cody to finish and send. Short: the passage the thread is about, the last
// question and its answer, each cut to a few lines' worth. The thread itself stays where it is.
import { readDraft, setDraftText } from "./composerDraft"
import type { SideThreadMessage } from "../../../shared/types"

const MAX_QUOTE = 600
const MAX_QUESTION = 400
const MAX_ANSWER = 1500

const cut = (text: string, max: number) => {
  const t = text.trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

const quoted = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n")

/** The thread's last question and the answer to it (an unanswered last question: that alone). */
export function lastExchange(messages: readonly SideThreadMessage[]): { question: string | null; answer: string | null } {
  let answer: string | null = null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === "assistant" && answer === null) answer = m.content
    else if (m.role === "user") return { question: m.content, answer }
  }
  return { question: null, answer }
}

/**
 * The follow-up's text. `about`: what the thread is on, named for a box elsewhere (a task's title), null where the box
 * is that task's own. `quote`: the highlighted passage, or the message a reply thread is under.
 */
export function followUpText({ about, quote, messages }: { about: string | null; quote: string; messages: readonly SideThreadMessage[] }): string {
  const { question, answer } = lastExchange(messages)
  const parts = [about ? `Following up on a thread about the task “${about}”:` : "Following up on a thread:"]
  if (quote.trim()) parts.push(quoted(cut(quote, MAX_QUOTE)))
  if (question) parts.push(`**Asked:** ${cut(question, MAX_QUESTION).replace(/\s*\n\s*/g, " ")}`)
  if (answer) parts.push(`**Answer:**\n${quoted(cut(answer, MAX_ANSWER))}`)
  return parts.join("\n\n")
}

/**
 * Put `text` in `key`'s draft, ahead of anything there, with an empty line after it for Cody's own words. Pressed
 * again, it isn't added twice.
 */
export function prefillFollowUp(key: string, text: string) {
  const now = readDraft(key).text
  if (now.includes(text)) return
  setDraftText(key, now.trim() ? `${text}\n\n${now}` : `${text}\n\n`)
}
