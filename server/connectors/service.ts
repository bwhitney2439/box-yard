import type { Connector } from "../../shared/connectors.js"
import type { DB } from "../db.js"
import type { SecretBox } from "../identity/secretBox.js"
import { BadRequestError } from "../store.js"
import { Connectors, type SessionRef } from "./connectors.js"
import { probeConnector, type ConnectorCreds } from "./probe.js"
import { NO_SESSION_CONNECTORS, sessionConnectors, type SessionConnectors } from "./sessions.js"

/**
 * MCP servers (docs/connectors.md), put together: the store and Test. The routes and the session builders use this;
 * only creds() hands out a secret, and only to code that puts it in a connection.
 */
export class ConnectorService {
  readonly store: Connectors
  private readonly redact: (text: string) => string
  private readonly testing = new Map<string, Promise<Connector>>()

  constructor(d: {
    db: DB
    secrets: SecretBox
    statusOnly: (projectId: string) => boolean
    projectExists: (projectId: string) => boolean
    projectName: (projectId: string) => string | null
    /** Every secret Box Yard knows (connectors' included) out of a text. */
    redact: (text: string) => string
  }) {
    this.redact = d.redact
    this.store = new Connectors({ db: d.db, secrets: d.secrets, statusOnly: d.statusOnly, projectExists: d.projectExists, projectName: d.projectName })
  }

  /**
   * What a connection to this connector signs in with. null when it needs a token or a secret env var it doesn't have
   * (then it's left out).
   */
  creds(c: Connector): ConnectorCreds | null {
    const env = c.kind === "stdio" ? this.store.secretEnv(c.id) : {}
    if (c.kind === "stdio" && Object.keys(env).length !== this.store.secretEnvNames(c.id).length) return null
    if (c.auth === "token") {
      const token = this.store.secret(c.id, "token")
      return token ? { token, env } : null
    }
    return { token: null, env }
  }

  /**
   * The connectors a session starting now gets (docs/connectors.md › Sessions): those its scope reaches. One without its
   * token or secret env vars is left out, and says why in `skipped`. The servers name their secrets as ${VAR}; `env`
   * holds the values, for the session's process env only.
   */
  async session(ref: SessionRef): Promise<SessionConnectors> {
    const reach = this.store.forSession(ref)
    if (!reach.length) return NO_SESSION_CONNECTORS
    const entries = reach.map((c) => {
      try {
        const creds = this.creds(c)
        return { c, creds, why: creds ? undefined : this.whyNot(c) }
      } catch (err) {
        return { c, creds: null, why: `its secrets couldn't be read: ${this.redact(err instanceof Error ? err.message : String(err)).slice(0, 200)}` }
      }
    })
    return sessionConnectors(entries)
  }

  /** Why creds() gave nothing: what Cody does in Settings › MCP servers. */
  private whyNot(c: Connector): string {
    const env = c.kind === "stdio" ? this.store.secretEnvNames(c.id) : []
    if (env.length && Object.keys(this.store.secretEnv(c.id)).length !== env.length) return "a secret env var can't be read with this server's secret key"
    return "it has no token"
  }

  /** Settings' Test: connect and list its tools, and set its status from the answer. One test per connector at a time. */
  test(id: string): Promise<Connector> {
    const running = this.testing.get(id)
    if (running) return running
    const p = this.runTest(id).finally(() => this.testing.delete(id))
    this.testing.set(id, p)
    return p
  }

  private async runTest(id: string): Promise<Connector> {
    const c = this.store.require(id)
    const creds = this.creds(c)
    if (!creds) {
      const missing = this.store.secretEnvNames(c.id).length && c.kind === "stdio" && Object.keys(this.store.secretEnv(c.id)).length !== this.store.secretEnvNames(c.id).length
      const why = missing ? "A secret env var can't be read with this server's secret key: save it again." : "No token saved yet."
      this.store.setTest(id, { at: Date.now(), ok: false, tools: [], error: why })
      this.store.setStatus(id, missing ? "error" : "needs_auth", why)
      return this.store.require(id)
    }
    const latest = this.store.require(id)
    const { test, unauthorized } = await probeConnector(latest, creds, { redact: this.redact })
    this.store.setTest(id, test)
    if (test.ok) this.store.setStatus(id, "connected", null)
    else if (unauthorized && c.auth === "token") this.store.setStatus(id, "needs_auth", `The server turned the token down: ${test.error}`)
    else this.store.setStatus(id, "error", test.error)
    return this.store.require(id)
  }

  /** Save the token or a secret env var Cody typed in Settings. */
  saveSecret(id: string, which: "token" | { env: string }, value: unknown): Connector {
    const name = typeof which === "string" ? which : `env:${which.env}`
    if (typeof which !== "string" && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(which.env)) throw new BadRequestError("An env var name is letters, digits and _ (not starting with a digit).")
    this.store.saveSecret(id, name, value)
    return this.store.require(id)
  }
}
