// Reusable harness → model → effort choices for typed tags and button drill-downs. The harness's value stays
// its CLI; the token carries the optional choices. Cursor's full live model id already includes its effort.
import { CODEX_MODELS, type AgentCli, type CodexModel, type CursorModel } from "./agentCli.js"
import { BUILTIN_MODELS, EFFORT_LABEL, MODEL_GROUP_LABEL, type ClaudeModel } from "./models.js"
import type { HarnessDefaults } from "./harnessDefaults.js"
import type { RunTarget } from "./runTargets.js"
import type { Effort } from "./types.js"

export interface HarnessPickSources {
  defaults: HarnessDefaults
  claude?: readonly ClaudeModel[]
  codex?: readonly CodexModel[]
  cursor: readonly CursorModel[]
}

/** Keep ordinary model ids readable; escape punctuation that otherwise separates a token or an effort. */
export const modelToken = (id: string) => encodeURIComponent(id).replace(/%5B/gi, "[").replace(/%5D/gi, "]").toLowerCase()

export function harnessModelTargets(harnesses: RunTarget[], sources: HarnessPickSources): RunTarget[] {
  return harnesses.flatMap((h): RunTarget[] => {
    const cli = h.value as AgentCli
    const saved = sources.defaults[cli]
    const effortWords = saved.effort === "orchestrator" ? "Automatic effort" : saved.effort ? `${EFFORT_LABEL[saved.effort]} effort` : null
    const unlisted = { id: saved.model, label: saved.model, efforts: [] as Effort[] }
    const codex = sources.codex ?? CODEX_MODELS
    const models = cli === "opencode" ? (saved.model ? [unlisted] : [])
      : cli === "codex" ? (saved.model && !codex.some((m) => m.id === saved.model) ? [...codex, unlisted] : codex)
      : cli === "cursor" ? sources.cursor.map((m) => ({ ...m, efforts: [] as Effort[] })) : sources.claude ?? BUILTIN_MODELS
    // The saved model by its catalog name ("Opus 5.5"), as its row below says it; an id the catalog lacks as it is.
    const savedName = saved.model ? models.find((m) => m.id === saved.model)?.label ?? saved.model : "CLI default"
    const defaultDetail = [savedName, effortWords].filter(Boolean).join(" · ")
    const root = { ...h, defaultLabel: "Settings default", detail: defaultDetail }
    return [root, ...models.flatMap((m): RunTarget[] => {
      const token = `${h.token}:${modelToken(m.id)}`
      const { group, note }: Partial<ClaudeModel> = m
      const model: RunTarget = {
        ...h, token, under: h.token, model: m.id, label: `${h.label} · ${m.label}`, menuLabel: m.label,
        defaultLabel: "Default effort",
        ...(group ? { group: MODEL_GROUP_LABEL[group] } : {}), ...(note ? { hint: note } : {}),
        detail: cli === "cursor" ? "Effort is included in the model ID" : cli === "codex" || m.efforts.length ? effortWords ?? "Settings effort" : "No effort level",
      }
      return [model, ...m.efforts.map((effort): RunTarget => ({
        ...model, token: `${token}:${effort}`, under: token, effort,
        label: `${h.label} · ${m.label} · ${EFFORT_LABEL[effort]}`,
        menuLabel: EFFORT_LABEL[effort],
        detail: `${EFFORT_LABEL[effort]} effort`, defaultLabel: undefined,
      }))]
    })]
  })
}
