import { DEFAULT_EFFORT, DEFAULT_MODEL, type Effort } from "../shared/types.js"
import type { SettingSource, Settings } from "../shared/types.js"
import { BUILTIN_MODELS } from "../shared/models.js"
import { withOwner } from "../shared/owner.js"
import { DEFAULT_CODEX_EFFORT, DEFAULT_CODEX_MODEL } from "../shared/agentCli.js"

/** Where a turn's model or effort came from, highest precedence first (see resolveAgentRoute). */
export const ROUTE_LAYERS = ["task", "settings", "builtin"] as const
export type RouteLayer = (typeof ROUTE_LAYERS)[number]

export interface AgentRoute {
  model: string
  effort: Effort
  /** Rule and reason saved on the task with its explicit model or effort (null for Settings and the built-in default). */
  rule: string | null
  reason: string | null
  modelFrom: RouteLayer
  effortFrom: RouteLayer
}

/**
 * The model and effort a task's next turn runs on. Model and effort are picked separately; the first layer
 * that sets one wins:
 *
 * 1. task: an explicit choice on the task (create_task / send_to_task / set_task_model params, stored on the task row)
 * 2. settings: Settings › Tasks and sub-tasks Model/Effort when saved in the UI, or WORKER_MODEL (not when left at the
 *    built-in default; effort "Let the Coordinator decide" sets none)
 * 3. builtin: DEFAULT_MODEL at DEFAULT_EFFORT (claude-opus-5-5, high)
 *
 * Only layer 1 is stored on the task; the rest are read every turn, so a Settings change reaches existing tasks from
 * their next turn on.
 */
export function resolveAgentRoute(input: {
  task: { model: string | null; effort: Effort | null; routingRule?: string | null; routingReason?: string | null }
  settings: Pick<Settings, "agentModel" | "agentEffort">
  sources: Partial<Record<"agentModel" | "agentEffort", SettingSource>>
  builtinEffort?: Effort
}): AgentRoute {
  const { task, settings, sources } = input
  const layers: { layer: RouteLayer; model?: string | null; effort?: Effort | null; rule: string | null; reason: string | null }[] = [
    { layer: "task", model: task.model, effort: task.effort, rule: task.routingRule ?? null, reason: task.routingReason ?? null },
    {
      layer: "settings",
      model: sources.agentModel && sources.agentModel !== "default" ? settings.agentModel : null,
      effort: sources.agentEffort && sources.agentEffort !== "default" && settings.agentEffort !== "orchestrator" ? settings.agentEffort : null,
      rule: null,
      reason: null,
    },
    { layer: "builtin", model: DEFAULT_MODEL, effort: input.builtinEffort ?? DEFAULT_EFFORT, rule: null, reason: null },
  ]
  const m = layers.find((l) => l.model)!
  const e = layers.find((l) => l.effort)!
  const top = ROUTE_LAYERS.indexOf(m.layer) <= ROUTE_LAYERS.indexOf(e.layer) ? m : e
  // A rule or reason saved on the task (set_task_model can set just those) labels whichever layer chose the route.
  const explicit = task.routingRule || task.routingReason
  return {
    model: m.model!,
    effort: e.effort!,
    rule: explicit ? (task.routingRule ?? null) : top.rule,
    reason: explicit ? (task.routingReason ?? null) : top.reason,
    modelFrom: m.layer,
    effortFrom: e.layer,
  }
}

/**
 * The routing and harness rules a Coordinator or Captain follows when it passes model, effort or agent.
 * `compact` (a Captain's) says the same rules in fewer words: it leaves out the routing order and how Box Yard infers a
 * task's harness from its model (Box Yard applies both, and the tools' replies say what a task got), and the Cursor
 * launch checks unless `cursor` (the project or Settings runs Cursor).
 */
export function routingInstructions(
  settings: Partial<Pick<Settings, "ownerName" | "agentModel" | "agentEffort" | "agentCli" | "agentCodexModel" | "agentCodexEffort" | "agentCursorModel" | "agentOpencodeModel">>,
  opts: { compact?: boolean; cursor?: boolean } = {},
): string {
  const owner = (text: string) => withOwner(text, settings.ownerName)
  const coordinatorEffort = settings.agentEffort === "orchestrator"
  const defaults = `${settings.agentCli ?? "claude"}${settings.agentCodexModel ? `, Codex model ${settings.agentCodexModel}` : ""}${settings.agentCursorModel ? `, Cursor model ${settings.agentCursorModel}` : ""}${settings.agentOpencodeModel ? `, OpenCode model ${settings.agentOpencodeModel}` : ""}`
  const latest = BUILTIN_MODELS.filter((m) => m.group === "latest").map((m) => m.id)
  const parts = opts.compact
    ? [
        owner(
          `Agent model/effort routing: Box Yard picks each turn's model and effort itself (the task's own pins first, then Settings), so omit model and effort unless Cody asks for a specific model or effort${coordinatorEffort ? " (and pass an effort, see below)" : ""}: anything you pass pins the task over Cody's Settings. When you pass one, add a short routing_reason. On send_to_task you may pass a new model or effort to escalate a task that failed, loops or outgrew a cheap route. Claude Code models: ${latest.join(", ")} or an alias (opus, sonnet, haiku, fable); Codex takes its own ids, OpenCode provider/model#variant, Cursor its exact catalog ids with the effort built in (e.g. claude-opus-5-5-high; never invent a suffix); pass no effort for Cursor or OpenCode.`,
        ),
      ]
    : [
        owner(`Agent model/effort routing:
- Box Yard picks every task turn's model and effort itself, in this order (first match wins, model and effort separately): the task's own model/effort (what you pass to create_task, create_tasks, send_to_task or set_task_model) > Settings › Tasks and sub-tasks (or WORKER_MODEL) > the built-in ${DEFAULT_MODEL} at ${DEFAULT_EFFORT} effort. It re-reads all of them every turn.
- So omit model and effort on create_task and create_tasks unless Cody asks for a specific model or effort${coordinatorEffort ? " (and pass an effort, see below)" : ""}: anything you pass pins the task and overrides Cody's Settings.
- When you do pass one, add a short, concrete routing_reason so Cody can see why the task is on that model.
- When you call send_to_task for a follow-up, you may pass a new model/effort for the next turn. Use this to escalate a task that failed, is looping, or outgrew its original cheap route; a resumed Claude session may use a different --model.`),
      ]
  if (coordinatorEffort) parts.push(owner("Settings › Tasks and sub-tasks › Effort is \"Let the Coordinator decide\": pass an effort on create_task (low for one-command chores, high for real coding). Without one, the built-in default applies."))
  parts.push(
    opts.compact
      ? owner(
          `Agent CLI: a task keeps its harness (Claude Code, Codex, Cursor or OpenCode). Pass agent "codex" only when Cody asks for Codex, GPT or OpenAI, "cursor" only for Cursor or Composer, and "opencode" only when asked or a provider/model id selects it. send_to_task never switches a harness: to continue a task on another one (after a usage limit, say), wait for its turn to end, then call continue_task with the SAME task and an explicit agent; never create a replacement task. Defaults (now ${defaults}) apply to new tasks only.`,
        )
      : `Agent CLI: a task runs on Claude Code, Codex, Cursor or OpenCode, and keeps its saved harness until explicitly changed with continue_task while idle/failed/PR ready. For usage or token limits, continue the SAME task with an explicit agent rather than creating a replacement; its workspace and branch stay with it. Changing project/Settings defaults affects new tasks only. It's the task's agent param on create_task/create_tasks, else what its model names (gpt-* and o* models are Codex's; auto, composer-* and other Cursor-only ids are Cursor's; provider/model IDs are OpenCode's), else its project's Agent (list_projects shows it), else Settings › Tasks and sub-tasks (now ${defaults}). A task's agent field (create_task's and create_tasks' replies, get_task, list_tasks) says which one it got. Pass agent "codex" only when ${owner("Cody")} asks for Codex, GPT or OpenAI, and "cursor" only when ${owner("Cody")} asks for Cursor or Composer, and "opencode" only when requested or selected by a provider/model ID; continue_task rejects known incompatible model pins and clears old model/effort/routing pins when switching harness. Cursor's model ids carry their effort (e.g. claude-opus-5-5-high), so effort doesn't apply to it, and Cursor agents can't be steered mid-turn or compacted. OpenCode uses provider/model#variant, with no generic effort or Box Yard compaction threshold, and cannot be steered mid-turn. Omit effort for Cursor and OpenCode even when the Coordinator chooses efforts for other harnesses.`,
  )
  const codexEffort = settings.agentCodexEffort ?? DEFAULT_CODEX_EFFORT
  const codexModel = (settings.agentCodexModel ?? DEFAULT_CODEX_MODEL) || "CLI default"
  parts.push(
    `For a task request like "use Codex" or "use Sol" without a version or effort, pass agent "codex" and omit model${codexEffort === "orchestrator" ? " (choose the effort as Settings asks)" : ` and effort so normal routing uses Settings › Tasks and sub-tasks › Codex defaults (${codexModel}, ${codexEffort} effort)`}. ` +
      `Only for an explicit "latest Sol" request, pass model "sol": Box Yard resolves it from the Codex catalog. Preserve exact model IDs and explicit efforts; don't guess an ID.`,
  )
  if (!opts.compact || opts.cursor)
    parts.push(
      `Cursor verification: use exact catalog IDs; never invent effort/context suffixes or substitute a model for an exact request. Explicit task model pins pass unchanged on first and resumed turns even when the server's discovery cache lacks the ID; the runner CLI accepts or rejects them. get_task's model is the saved request, not launch proof. Verify a launch from only that task's model-specific turn.json fields and the runner.log "Cursor launch" / "Cursor model" JSON lines (requested --model versus CLI-reported init label/context). Separate cursor-agent models current/default markers, global cli-config.json and agent self-identification do not prove the running session's model. Do not dump full argv/env/config/logs or change global Cursor config. Route cross-project evidence requests through the Coordinator and the owning Captain.`,
    )
  if (settings.agentModel || settings.agentEffort) parts.push(`Settings › Tasks and sub-tasks now: model ${settings.agentModel ?? DEFAULT_MODEL}, effort ${coordinatorEffort ? "chosen by you" : (settings.agentEffort ?? DEFAULT_EFFORT)}.`)
  return parts.join("\n\n")
}
