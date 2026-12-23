// What the Coordinator's and each Captain's own chat runs on: its harness, model and effort, picked in the chat
// (the readout by its composer) over Settings › Coordinator. A pick is the chat's only: Settings stay as they are, and
// every field left out (null) follows them. One kv entry per chat; the managers read it on every run, so a change
// applies from the next turn. A harness change starts the chat's next turn in a new session of that CLI, as a change
// in Settings does (the managers' `switched`).
import type { Store } from "./store.js"
import { checkPicks } from "./sideThreads.js"
import { codexModel, isClaudeModel, isOpenAiModel, type ManagerCli } from "../shared/agentCli.js"
import type { ChatRuns, Effort, Settings, ThreadPicks, ThreadRuns } from "../shared/types.js"

/** Whose chat: the Coordinator's (null) or a project's Captain's. */
export const chatPicksKey = (projectId: string | null) => (projectId ? `chat_picks:captain:${projectId}` : "chat_picks:coordinator")

const NONE: ThreadPicks = { harness: null, model: null, effort: null }

/** The chat's own picks; nothing picked (or an unreadable entry) is all null. */
export function readChatPicks(store: Pick<Store, "getKv">, projectId: string | null): ThreadPicks {
  const raw = store.getKv(chatPicksKey(projectId))
  if (!raw) return NONE
  try {
    return checkPicks(JSON.parse(raw) as ThreadPicks)
  } catch {
    return NONE
  }
}

/** Save the chat's picks (checked as a thread's are); all null forgets them. */
export function writeChatPicks(store: Pick<Store, "setKv">, projectId: string | null, picks: ThreadPicks): ThreadPicks {
  const checked = checkPicks(picks)
  const empty = !checked.harness && !checked.model && !checked.effort
  store.setKv(chatPicksKey(projectId), empty ? null : JSON.stringify(checked))
  return checked
}

/** A chat's harness, model and effort as a run uses them. `model` null: Codex's own default. */
export interface ChatRun {
  cli: ManagerCli
  model: string | null
  effort: Effort
}

type ChatSettings = Pick<
  Settings,
  "orchestratorCli" | "orchestratorModel" | "orchestratorCodexModel" | "orchestratorEffort" | "captainCli" | "captainModel" | "captainCodexModel" | "captainEffort"
>

/** Settings' model for the Coordinator (`captain` false) or the Captains on `cli`. */
export function settingsModel(st: ChatSettings, captain: boolean, cli: ManagerCli): string | null {
  if (cli === "codex") return codexModel(null, captain ? st.captainCodexModel : st.orchestratorCodexModel)
  return captain ? st.captainModel : st.orchestratorModel
}

/** What Settings alone say the chat runs on. */
export function settingsRun(st: ChatSettings, captain: boolean): ChatRun {
  const cli = captain ? st.captainCli : st.orchestratorCli
  return { cli, model: settingsModel(st, captain, cli), effort: captain ? st.captainEffort : st.orchestratorEffort }
}

const fits = (cli: ManagerCli, model: string) => (cli === "codex" ? !isClaudeModel(model) : !isOpenAiModel(model))

/**
 * The chat's picks over Settings. A harness the owner has since removed (`allowed` says no) is dropped, so the chat
 * falls back to Settings' rather than a CLI Box Yard refuses; a model that doesn't run on the harness is too.
 */
export function chatRun(st: ChatSettings, captain: boolean, picks: ThreadPicks, allowed: (cli: ManagerCli) => boolean = () => true): ChatRun {
  const base = settingsRun(st, captain)
  const cli = picks.harness && allowed(picks.harness) ? picks.harness : base.cli
  const model = picks.model && fits(cli, picks.model) ? picks.model : settingsModel(st, captain, cli)
  return { cli, model, effort: picks.effort ?? base.effort }
}

const asRuns = (r: ChatRun): ThreadRuns => ({ harness: r.cli, model: r.model, effort: r.effort })

/** The chat's picks, what it runs on with them, and what it would with none (its picker's Default). */
export function chatRuns(st: ChatSettings, captain: boolean, picks: ThreadPicks, allowed?: (cli: ManagerCli) => boolean): ChatRuns {
  return { picks, runs: asRuns(chatRun(st, captain, picks, allowed)), defaults: asRuns(settingsRun(st, captain)) }
}
