import { CODEX_MODELS, isClaudeModel } from "../../../shared/agentCli"
import { EFFORT_LABEL } from "../../../shared/models"
import { useCodexModels } from "../lib/queries"
import { Select } from "./ui"

/** The server's installed Codex catalog, retaining the saved choice even if it isn't listed. */
export function CodexModelSelect({ id, value, onChange, testId, defaultLabel }: { id: string; value: string; onChange: (v: string) => void; testId: string; defaultLabel?: string }) {
  const catalog = useCodexModels()
  const models = catalog.data?.models ?? CODEX_MODELS
  const cliDefault = models.find((m) => m.isDefault)
  const picked = value ? models.find((m) => m.id === value) : cliDefault
  const unlisted = value !== "" && !picked
  return <div className="min-w-0 space-y-1.5">
    <Select id={id} className="w-full" value={value} onChange={(e) => onChange(e.target.value)} data-testid={testId} aria-describedby={unlisted ? `${id}-warning` : undefined}>
      <option value="">{defaultLabel ?? (cliDefault ? `Codex CLI default (${cliDefault.label})` : "Codex CLI default")}</option>
      {unlisted && <option value={value}>{value} (saved, unverified)</option>}
      {models.map((m) => <option key={m.id} value={m.id}>{m.label} · {m.id}</option>)}
    </Select>
    {!defaultLabel && picked?.defaultEffort && <p className="text-xs text-zinc-400">Codex recommends {EFFORT_LABEL[picked.defaultEffort]} effort for this model.</p>}
    {!defaultLabel && (catalog.data?.source === "fallback" || catalog.isError) && <p className="text-xs text-zinc-400">Couldn’t read the installed Codex catalog. Showing the built-in list.</p>}
    {unlisted && <p id={`${id}-warning`} role="status" className="text-xs leading-relaxed text-amber-300">
      {isClaudeModel(value) ? "This saved Claude model cannot run on Codex. Select a Codex model to replace it." : "This saved model is outside the verified Codex catalog. It is kept until you choose a replacement; check availability with your Codex account."}
    </p>}
  </div>
}
