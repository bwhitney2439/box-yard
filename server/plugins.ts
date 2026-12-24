// The owner's plugins (shared/plugins.ts): which harnesses and runners Box Yard shows and runs. One kv entry, read on
// every check (it's tiny). Fresh installs start with none until onboarding; an install from before plugins starts with
// what it already uses (carryOver), so nothing that runs today stops.
import { BadRequestError, type Store } from "./store.js"
import {
  NO_PLUGINS,
  PLUGIN_INFO,
  RUNNER_PLUGINS,
  isPluginId,
  normalizePlugins,
  notAddedMessage,
  pluginChoiceProblem,
  runnerAdded,
  runnerPluginOf,
  has,
  type PluginId,
  type PluginState,
  type RunnerPlugin,
} from "../shared/plugins.js"
import { isAgentCli, type AgentCli } from "../shared/agentCli.js"
import { isGpuProvider, type GpuProvider } from "../shared/gpu.js"
import { normalizeRunner, type Runner } from "../shared/runner.js"

const KEY = "plugins"

export interface PluginUse {
  /** The harnesses Settings runs things on now (agentCli, orchestratorCli, captainCli). */
  harnesses: () => AgentCli[]
  /** Settings' Default GPU cloud, for GPU projects without their own. */
  gpuDefault: () => GpuProvider
  /** The setup choice of where new projects run, or null before one. */
  defaultProvider: () => string | null
  /** How many SSH machines are set up. */
  machines: () => number
}

export class PluginStore {
  constructor(private readonly store: Store) {}

  state(): PluginState {
    const raw = this.store.getKv(KEY)
    if (!raw) return NO_PLUGINS
    try {
      const v = JSON.parse(raw) as { enabled?: unknown; chosen?: unknown }
      return { enabled: normalizePlugins(Array.isArray(v.enabled) ? v.enabled : []), chosen: v.chosen === true }
    } catch {
      return NO_PLUGINS
    }
  }

  /** Whether the install has a plugin entry at all (false only before the first start that knew about plugins). */
  saved(): boolean {
    return this.store.getKv(KEY) !== null
  }

  /** Save the whole set. It must leave the Coordinator a harness and agents somewhere to run. */
  set(ids: readonly unknown[]): PluginState {
    const bad = ids.find((id) => !isPluginId(id))
    if (bad !== undefined) throw new BadRequestError(`Unknown plugin: ${String(bad)}`)
    const enabled = normalizePlugins(ids)
    const problem = pluginChoiceProblem(enabled)
    if (problem) throw new BadRequestError(problem)
    return this.write({ enabled, chosen: true })
  }

  private write(s: PluginState): PluginState {
    this.store.setKv(KEY, JSON.stringify(s))
    return s
  }

  has(id: PluginId): boolean {
    return has(this.state(), id)
  }

  /** Throws the "add it in Settings › Plugins" refusal unless `cli` is added. */
  requireHarness(cli: AgentCli) {
    if (!this.has(cli)) throw new BadRequestError(notAddedMessage(cli))
  }

  /** Why `runner` (on `gpu`'s cloud) can't be used because it isn't added, or null. */
  runnerProblem(runner: Runner, gpu?: GpuProvider | null): string | null {
    if (runnerAdded(this.state(), runner, gpu)) return null
    return notAddedMessage(runnerPluginOf(runner, gpu))
  }

  requireRunner(runner: Runner, gpu?: GpuProvider | null) {
    const problem = this.runnerProblem(runner, gpu)
    if (problem) throw new BadRequestError(problem)
  }

  /**
   * The first start that knows about plugins, on an install from before them: add what it already uses (the harnesses
   * Settings runs on, every project's and unfinished task's harness and runner, threads' harnesses,
   * SSH machines, the setup choice), so nothing that ran yesterday is refused today. A key saved for a
   * provider nobody uses doesn't add it. A fresh install gets nothing: onboarding asks.
   */
  carryOver(fresh: boolean, use: PluginUse): PluginState | null {
    if (this.saved()) return null
    if (fresh) return this.write(NO_PLUGINS)
    const ids = new Set<PluginId>(use.harnesses())
    const db = this.store.db
    const rows = <T>(sql: string): T[] => {
      try {
        return db.prepare(sql).all() as T[]
      } catch {
        return []
      }
    }
    const runner = (r: unknown, gpu: unknown) => {
      const p = runnerPluginOf(normalizeRunner(r), isGpuProvider(gpu) ? gpu : use.gpuDefault())
      if (p !== "gpu") ids.add(p)
    }
    for (const r of rows<{ agent_cli: string | null }>("SELECT DISTINCT agent_cli FROM projects UNION SELECT DISTINCT agent_cli FROM tasks WHERE status != 'done'")) {
      if (isAgentCli(r.agent_cli)) ids.add(r.agent_cli)
    }
    for (const r of rows<{ harness: string | null }>("SELECT DISTINCT harness FROM side_threads")) if (isAgentCli(r.harness)) ids.add(r.harness)
    for (const r of rows<{ runner: string | null; gpu_provider: string | null }>("SELECT DISTINCT runner, gpu_provider FROM projects")) runner(r.runner, r.gpu_provider)
    for (const r of rows<{ runs_on: string | null; gpu_provider: string | null }>("SELECT DISTINCT runs_on, gpu_provider FROM tasks WHERE status != 'done' AND runs_on IS NOT NULL")) runner(r.runs_on, r.gpu_provider)
    for (const r of rows<{ environment_type: string | null }>("SELECT DISTINCT environment_type FROM tasks WHERE status != 'done' AND environment_type IS NOT NULL")) {
      if ((RUNNER_PLUGINS as readonly string[]).includes(r.environment_type ?? "")) ids.add(r.environment_type as RunnerPlugin)
    }
    const provider = use.defaultProvider()
    if (provider) ids.add(provider === "box" ? "upstash" : (provider as RunnerPlugin))
    if (use.machines() > 0) ids.add("ssh")
    // Settings' harnesses always include the Coordinator's (Claude Code unless set), so it keeps one to run on.
    return this.write({ enabled: normalizePlugins([...ids]), chosen: true })
  }

  /** Names for a log line. */
  static names(s: PluginState): string {
    return s.enabled.map((id) => PLUGIN_INFO[id].name).join(", ") || "none"
  }
}
