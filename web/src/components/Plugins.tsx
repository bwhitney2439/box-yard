// Plugins (shared/plugins.ts): the harnesses and box providers Box Yard shows. Onboarding's first step and Settings ›
// Plugins pick them with the same cards; nothing that isn't added appears in a picker, a Settings page or a setup step.
import { useState } from "react"
import { Bot, Check, Cloud, Container, Cpu, Laptop, Plus, Server, type LucideIcon } from "lucide-react"
import { usePlugins, useSavePlugins, useSetup } from "../lib/queries"
import { useDraft, useInSettingsDraft } from "../lib/settingsDraft"
import { PLUGINS, normalizePlugins, pluginChoiceProblem, type PluginId, type PluginInfo, type PluginKind } from "../../../shared/plugins"
import { Panel, Row } from "./SettingsBlocks"
import { Loading } from "./Loading"
import { SearchHighlight } from "../lib/settingsSearch"
import { Button, LineIcon, cx } from "./ui"

const ICON: Record<PluginId, LucideIcon> = {
  claude: Bot,
  codex: Bot,
  cursor: Bot,
  opencode: Bot,
  local: Laptop,
  upstash: Cloud,
  docker: Container,
  ssh: Server,
  runpod: Cpu,
  vast: Cpu,
  daytona: Cpu,
}

const KIND_TITLE: Record<PluginKind, string> = { harness: "Harnesses", runner: "Where agents run" }
const KIND_HELP: Record<PluginKind, string> = {
  harness: "The coding agents your tasks run on. The Coordinator and Captains need Claude Code or Codex.",
  runner: "Box providers: where each task's agent works. Projects pick among the ones you add.",
}

const toggle = (ids: readonly PluginId[], id: PluginId): PluginId[] => normalizePlugins(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id])

/** Two groups of add cards, harnesses then runners. Pressed cards are added. */
export function PluginPicker({ value, onChange, disabled }: { value: readonly PluginId[]; onChange: (next: PluginId[]) => void; disabled?: boolean }) {
  return (
    <div className="space-y-4" data-testid="plugin-picker">
      {(["harness", "runner"] as const).map((kind) => (
        <section key={kind} className="space-y-2" aria-label={KIND_TITLE[kind]}>
          <div>
            <h4 className="text-xs font-semibold text-zinc-300">{KIND_TITLE[kind]}</h4>
            <p className="text-xs leading-relaxed text-zinc-500">{KIND_HELP[kind]}</p>
          </div>
          <div className="@container">
            <div className="grid gap-2 @md:grid-cols-2">
              {PLUGINS.filter((p) => p.kind === kind).map((p) => (
                <PluginCard key={p.id} p={p} on={value.includes(p.id)} disabled={disabled} onClick={() => onChange(toggle(value, p.id))} />
              ))}
            </div>
          </div>
        </section>
      ))}
    </div>
  )
}

function PluginCard({ p, on, disabled, onClick }: { p: PluginInfo; on: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      data-plugin={p.id}
      onClick={onClick}
      className={cx(
        "flex min-h-11 items-start gap-3 rounded-lg border p-3 text-left transition disabled:opacity-60",
        on ? "border-yard-500/60 bg-yard-500/10" : "border-zinc-800 bg-zinc-900 hover:border-zinc-700",
      )}
    >
      <LineIcon icon={ICON[p.id]} className={cx("h-4 w-4", on ? "text-yard-300" : "text-zinc-400")} />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-zinc-100">
          <SearchHighlight text={p.name} />
          {p.gpu && <span className="rounded bg-zinc-800 px-1.5 py-px text-[11px] font-normal text-zinc-400">GPU</span>}
        </span>
        <span className="block text-xs leading-relaxed text-zinc-400">
          <SearchHighlight text={p.blurb} />
        </span>
      </span>
      <span
        aria-hidden
        className={cx("grid h-6 w-6 shrink-0 place-items-center rounded-full border", on ? "border-yard-500/60 bg-yard-500/20 text-yard-200" : "border-zinc-700 text-zinc-500")}
      >
        {on ? <Check className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
      </span>
    </button>
  )
}

/** Names of the added plugins of one kind, for a one-line summary. */
export const pluginNames = (ids: readonly PluginId[], kind: PluginKind) =>
  PLUGINS.filter((p) => p.kind === kind && ids.includes(p.id))
    .map((p) => p.name)
    .join(", ")

/**
 * Onboarding's first step: pick, then Continue saves the whole set. Once chosen it folds to a summary with Change.
 * Nothing is preselected: Box Yard shows only what the owner adds.
 */
export function OnboardingPlugins() {
  const plugins = usePlugins()
  const save = useSavePlugins()
  const [editing, setEditing] = useState(false)
  const [picked, setPicked] = useState<PluginId[] | null>(null)
  if (!plugins) return <Loading kind="rows" count={2} label="Loading harnesses and providers" />
  const value = picked ?? plugins.enabled
  const problem = pluginChoiceProblem(value)
  if (plugins.chosen && !editing)
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400" data-testid="plugin-summary">
        <span className="min-w-0 flex-1 leading-relaxed">
          <span className="text-zinc-200">{pluginNames(plugins.enabled, "harness")}</span> on{" "}
          <span className="text-zinc-200">{pluginNames(plugins.enabled, "runner")}</span>
        </span>
        <Button type="button" size="sm" variant="ghost" onClick={() => (setPicked(plugins.enabled), setEditing(true))}>
          Change
        </Button>
      </div>
    )
  const submit = () =>
    save.mutate(value, {
      onSuccess: () => {
        setEditing(false)
        setPicked(null)
      },
    })
  return (
    <div className="space-y-3">
      <PluginPicker value={value} onChange={setPicked} disabled={save.isPending} />
      {save.error && (
        <p className="text-xs text-red-300" role="alert">
          {save.error.message}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" size="sm" variant="primary" disabled={Boolean(problem)} loading={save.isPending} onClick={submit} data-testid="plugins-continue">
          {plugins.chosen ? "Save" : "Continue"}
        </Button>
        {editing && (
          <Button type="button" size="sm" variant="ghost" onClick={() => (setEditing(false), setPicked(null))}>
            Cancel
          </Button>
        )}
        {problem && <span className="text-xs text-zinc-500">{problem}.</span>}
      </div>
    </div>
  )
}

/** Settings › Plugins: the same cards, a draft until the dialog's Save. */
export function PluginsPanel({ fid }: { fid: (k: string) => string }) {
  const { data: status } = useSetup()
  const save = useSavePlugins()
  const drafted = useInSettingsDraft()
  const saved = status?.plugins.enabled ?? []
  const [value, set] = useDraft<PluginId[]>(
    "plugins",
    "plugins",
    saved,
    (v) => save.mutateAsync(v),
    (a, b) => PLUGINS.filter((p) => a.includes(p.id) !== b.includes(p.id)).length,
    (v) => {
      const problem = pluginChoiceProblem(v)
      if (problem) throw new Error(problem)
    },
  )
  const problem = status ? pluginChoiceProblem(value) : null
  return (
    <Panel section="plugins">
      <Row
        id={fid("plugins")}
        wide
        label="Harnesses and box providers"
        help="Box Yard shows only what you add here: pickers, Settings pages and setup steps for the rest stay hidden, and new tasks can't use them. Projects and tasks already set to one you remove keep that setting, but new tasks there are refused until you add it back."
      >
        {!status ? <Loading kind="rows" count={2} label="Loading plugins" /> : <PluginPicker value={value} onChange={(v) => set(v)} disabled={!drafted && save.isPending} />}
        {problem && <p className="mt-2 text-xs text-amber-200">{problem}.</p>}
        {save.error && (
          <p className="mt-2 text-xs text-red-300" role="alert">
            {save.error.message}
          </p>
        )}
      </Row>
    </Panel>
  )
}
