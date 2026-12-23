import { spawn } from "node:child_process"
import os from "node:os"
import { z } from "zod"
import { CODEX_EFFORTS, CODEX_MODELS, type CodexModel, type CodexModelCatalog } from "../shared/agentCli.js"

export const CODEX_MODEL_TTL_MS = 60 * 60_000
export const CODEX_MODEL_RETRY_MS = 60_000
const PROBE_TIMEOUT_MS = 5_000
const MAX_OUTPUT_BYTES = 512_000
const MAX_PAGES = 10
const effort = z.enum(CODEX_EFFORTS)
const page = z.object({
  data: z.array(z.unknown()),
  nextCursor: z.string().max(1000).nullish(),
})
const row = z.object({
  model: z.string().min(1).max(100).regex(/^[A-Za-z0-9._:#\[\]/-]+$/),
  displayName: z.string().trim().min(1).max(200).optional(),
  hidden: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  defaultReasoningEffort: z.string().optional(),
  supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
})

/** Ask the installed Codex for picker-visible models. No thread, turn, or credentials read by Box Yard. */
export function probeCodexModels(codexBin: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<CodexModel[]> {
  const [bin, ...pre] = codexBin.split(" ")
  return new Promise((resolve, reject) => {
    const child = spawn(bin!, [...pre, "app-server", "--listen", "stdio://"], { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "ignore"] })
    const models = new Map<string, CodexModel>()
    const seenCursors = new Set<string>()
    let request = 0
    let settled = false
    let output = ""
    let bytes = 0
    const finish = (ok = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdin.destroy()
      child.kill("SIGKILL")
      if (ok && models.size) resolve([...models.values()])
      else reject(new Error("Codex app-server did not return a usable model list"))
    }
    const timer = setTimeout(finish, timeoutMs)
    const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + "\n")
    const list = (cursor?: string) => send({
      id: ++request,
      method: "model/list",
      params: { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) },
    })
    child.on("error", () => finish())
    child.on("close", () => finish())
    child.stdin.on("error", () => finish())
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (settled) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > MAX_OUTPUT_BYTES) return finish()
      output += chunk
      let nl: number
      while (!settled && (nl = output.indexOf("\n")) >= 0) {
        const line = output.slice(0, nl)
        output = output.slice(nl + 1)
        let msg: { id?: number; result?: unknown; error?: unknown } | null
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg?.id !== request) continue
        if (msg.error || !msg.result) return finish()
        if (request === 0) {
          send({ method: "initialized", params: {} })
          list()
          continue
        }
        const parsed = page.safeParse(msg.result)
        if (!parsed.success) return finish()
        for (const item of parsed.data.data) {
          const checked = row.safeParse(item)
          if (!checked.success || checked.data.hidden || models.has(checked.data.model)) continue
          const m = checked.data
          const defaultEffort = effort.safeParse(m.defaultReasoningEffort)
          models.set(m.model, {
            id: m.model,
            label: m.displayName ?? m.model,
            efforts: [...new Set(m.supportedReasoningEfforts.flatMap(({ reasoningEffort }) => {
              const level = effort.safeParse(reasoningEffort)
              return level.success ? [level.data] : []
            }))],
            defaultEffort: defaultEffort.data,
            isDefault: m.isDefault === true,
          })
        }
        const next = parsed.data.nextCursor
        if (!next) return finish(true)
        if (seenCursors.has(next) || request >= MAX_PAGES) return finish()
        seenCursors.add(next)
        list(next)
      }
    })
    send({ id: request, method: "initialize", params: { clientInfo: { name: "box_yard", version: "1" } } })
  })
}

/** Shared across API reads and model routing. Failed probes use the snapshot and retry sooner. */
export class CodexModels {
  private catalog: CodexModelCatalog = { models: CODEX_MODELS, source: "fallback", fetchedAt: null }
  private nextAt = -Infinity
  private inflight: Promise<CodexModelCatalog> | null = null

  constructor(private readonly opts: { bin: string; probe?: typeof probeCodexModels; now?: () => number }) {}

  peek(): CodexModelCatalog {
    return this.catalog
  }

  get(): Promise<CodexModelCatalog> {
    if (this.now() < this.nextAt) return Promise.resolve(this.catalog)
    return (this.inflight ??= this.load().finally(() => (this.inflight = null)))
  }

  private now(): number {
    return (this.opts.now ?? Date.now)()
  }

  private async load(): Promise<CodexModelCatalog> {
    try {
      const models = await (this.opts.probe ?? probeCodexModels)(this.opts.bin)
      if (!models.length) throw new Error("Empty catalog")
      const now = this.now()
      this.nextAt = now + CODEX_MODEL_TTL_MS
      return (this.catalog = { models, source: "cli", fetchedAt: now })
    } catch {
      this.nextAt = this.now() + CODEX_MODEL_RETRY_MS
      return (this.catalog = { models: CODEX_MODELS, source: "fallback", fetchedAt: null })
    }
  }
}
