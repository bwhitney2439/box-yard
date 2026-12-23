// Plugins: the harnesses (coding agent CLIs) and runners (where agents run) the owner added. Box Yard shows and runs
// only those: one that isn't added is in no picker, no Settings page and no onboarding step, and the server refuses a
// task or setting that names it. Fresh installs start with none; onboarding's first step adds them, and
// Settings › Plugins adds and removes them later. An install from before plugins keeps what it already uses
// (server/plugins.ts carryOver).
import { AGENT_CLIS, MANAGER_CLIS, type AgentCli, type ManagerCli } from "./agentCli.js"
import type { GpuProvider } from "./gpu.js"
import type { DefaultProvider, Runner } from "./runner.js"

export const HARNESS_PLUGINS = AGENT_CLIS
export type HarnessPlugin = AgentCli

/** Runner plugins are the physical environments a task runs in (server/taskEnvironment.ts ENVIRONMENT_TYPES). */
export const RUNNER_PLUGINS = ["local", "upstash", "docker", "ssh", "runpod", "vast", "daytona"] as const
export type RunnerPlugin = (typeof RUNNER_PLUGINS)[number]

export const PLUGIN_IDS = [...HARNESS_PLUGINS, ...RUNNER_PLUGINS] as const
export type PluginId = HarnessPlugin | RunnerPlugin
export type PluginKind = "harness" | "runner"

export const isPluginId = (v: unknown): v is PluginId => typeof v === "string" && (PLUGIN_IDS as readonly string[]).includes(v)
export const isHarnessPlugin = (v: unknown): v is HarnessPlugin => typeof v === "string" && (HARNESS_PLUGINS as readonly string[]).includes(v)
export const isRunnerPlugin = (v: unknown): v is RunnerPlugin => typeof v === "string" && (RUNNER_PLUGINS as readonly string[]).includes(v)

export interface PluginInfo {
  id: PluginId
  kind: PluginKind
  name: string
  /** One line for the add cards. */
  blurb: string
  /** Harnesses: can run the Coordinator and Captains too (MANAGER_CLIS). Runners: has GPUs. */
  manager?: boolean
  gpu?: boolean
}

export const PLUGINS: readonly PluginInfo[] = [
  { id: "claude", kind: "harness", name: "Claude Code", blurb: "Anthropic's coding agent. Runs tasks, the Coordinator and Captains.", manager: true },
  { id: "codex", kind: "harness", name: "Codex", blurb: "OpenAI's coding agent. Runs tasks, the Coordinator and Captains.", manager: true },
  { id: "cursor", kind: "harness", name: "Cursor", blurb: "Cursor's CLI agent (cursor-agent). Runs tasks only." },
  { id: "opencode", kind: "harness", name: "OpenCode", blurb: "The open-source OpenCode agent. Runs tasks only." },
  { id: "local", kind: "runner", name: "This computer", blurb: "Agents run in folders on the computer that runs Box Yard. Not sandboxed." },
  { id: "upstash", kind: "runner", name: "Upstash boxes", blurb: "Cloud sandboxes from Upstash Box. Needs an Upstash Box API key." },
  { id: "docker", kind: "runner", name: "Docker", blurb: "A container per project on this computer. Needs Docker running." },
  { id: "ssh", kind: "runner", name: "SSH machines", blurb: "Your own computers, reached over SSH." },
  { id: "runpod", kind: "runner", name: "RunPod", blurb: "GPU pods per project. Needs a RunPod API key.", gpu: true },
  { id: "vast", kind: "runner", name: "Vast.ai", blurb: "GPU instances per project. Needs a Vast.ai API key.", gpu: true },
  { id: "daytona", kind: "runner", name: "Daytona", blurb: "Sandboxes per project, CPU or GPU. Needs a Daytona API key.", gpu: true },
]

export const PLUGIN_INFO = Object.fromEntries(PLUGINS.map((p) => [p.id, p])) as Record<PluginId, PluginInfo>

/** What the owner added, in catalog order. `chosen` is false until onboarding (or Settings) saved a choice. */
export interface PluginState {
  enabled: PluginId[]
  chosen: boolean
}

export const NO_PLUGINS: PluginState = { enabled: [], chosen: false }

/** The catalog order, without duplicates or unknown ids. */
export const normalizePlugins = (ids: readonly unknown[]): PluginId[] => PLUGIN_IDS.filter((id) => ids.includes(id))

export const has = (s: PluginState | null | undefined, id: PluginId) => Boolean(s?.enabled.includes(id))

export const enabledHarnesses = (s: PluginState | null | undefined): AgentCli[] => AGENT_CLIS.filter((c) => has(s, c))
export const enabledManagers = (s: PluginState | null | undefined): ManagerCli[] => MANAGER_CLIS.filter((c) => has(s, c))
export const enabledRunnerPlugins = (s: PluginState | null | undefined): RunnerPlugin[] => RUNNER_PLUGINS.filter((r) => has(s, r))
export const enabledGpuClouds = (s: PluginState | null | undefined): GpuProvider[] => (["runpod", "vast", "daytona"] as const).filter((g) => has(s, g))

/** The runner plugin behind a runner; "gpu" is its cloud's (or any GPU cloud's when `gpu` is null: the first added one). */
export function runnerPluginOf(runner: Runner, gpu?: GpuProvider | null): RunnerPlugin | "gpu" {
  if (runner === "box") return "upstash"
  if (runner === "gpu") return gpu ?? "gpu"
  return runner
}

/** Whether a runner can be used: "gpu" needs its cloud, or any GPU cloud when none is named. */
export function runnerAdded(s: PluginState | null | undefined, runner: Runner, gpu?: GpuProvider | null): boolean {
  const p = runnerPluginOf(runner, gpu)
  return p === "gpu" ? enabledGpuClouds(s).length > 0 : has(s, p)
}

/** Whether a default provider (Settings › Box providers' "default for new projects") is added. */
export const defaultProviderAdded = (s: PluginState | null | undefined, p: DefaultProvider) => has(s, p === "box" ? "upstash" : p)

/** The plugin a default provider is. */
export const defaultProviderPlugin = (p: DefaultProvider): RunnerPlugin => (p === "box" ? "upstash" : p)

/** "Add Cursor in Settings › Plugins": the refusal every surface gives for a plugin that isn't added. */
export const notAddedMessage = (id: PluginId | "gpu") =>
  id === "gpu"
    ? "No GPU cloud is added: add RunPod, Vast.ai or Daytona in Settings › Plugins first"
    : `${PLUGIN_INFO[id].name} isn't added: add it in Settings › Plugins first`

/** What onboarding needs before it's done: a harness the Coordinator can run on, and somewhere agents run. */
export function pluginChoiceProblem(ids: readonly PluginId[]): string | null {
  const s: PluginState = { enabled: [...ids], chosen: true }
  if (!enabledManagers(s).length) return "Add Claude Code or Codex: the Coordinator and Captains run on one of them"
  if (!enabledRunnerPlugins(s).length) return "Add at least one place agents run"
  return null
}
