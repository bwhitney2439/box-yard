// Pickers show only the harnesses and runners the owner added (shared/plugins.ts, Settings › Plugins). A value that's
// already set to one that isn't added stays listed, so a picker never shows something else than what's saved.
import { AGENT_CLIS, MANAGER_CLIS, type AgentCli, type ManagerCli } from "../../../shared/agentCli"
import { RUNNERS, type Runner } from "../../../shared/runner"
import { GPU_PROVIDERS, type GpuProvider } from "../../../shared/gpu"
import { has, runnerAdded } from "../../../shared/plugins"
import { usePlugins } from "./queries"

const keep = <T,>(all: readonly T[], ok: (v: T) => boolean, current: readonly (T | null | undefined)[]) => all.filter((v) => ok(v) || current.includes(v))

/** The task harnesses to offer, plus `current` when it's set. */
export function useHarnesses(...current: (AgentCli | null | undefined)[]): AgentCli[] {
  const plugins = usePlugins()
  return keep(AGENT_CLIS, (c) => has(plugins, c), current)
}

/** The Coordinator's and Captains' harnesses to offer (Claude Code, Codex), plus `current`. */
export function useManagers(...current: (ManagerCli | null | undefined)[]): ManagerCli[] {
  const plugins = usePlugins()
  return keep(MANAGER_CLIS, (c) => has(plugins, c), current)
}

/** The runners to offer ("gpu" when any GPU cloud is added), plus `current`. */
export function useRunners(...current: (Runner | null | undefined)[]): Runner[] {
  const plugins = usePlugins()
  return keep(RUNNERS, (r) => runnerAdded(plugins, r), current)
}

/** The GPU clouds to offer, plus `current`. */
export function useGpuClouds(...current: (GpuProvider | null | undefined)[]): GpuProvider[] {
  const plugins = usePlugins()
  return keep(GPU_PROVIDERS, (g) => has(plugins, g), current)
}
