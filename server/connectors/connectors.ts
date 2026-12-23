import { z } from "zod"
import type { DB } from "../db.js"
import { BadRequestError, ConflictError, NotFoundError, newId } from "../store.js"
import { RUNNERS, type Runner } from "../../shared/runner.js"
import {
  CONNECTOR_AUTHS,
  CONNECTOR_KINDS,
  CONNECTOR_NAME_RE,
  CONNECTOR_SESSIONS,
  CONNECTOR_STATUSES,
  DEFAULT_CONNECTOR_SCOPE,
  RESERVED_CONNECTOR_NAMES,
  connectorVar,
  type Connector,
  type ConnectorAuth,
  type ConnectorKind,
  type ConnectorScope,
  type ConnectorSecretView,
  type ConnectorSession,
  type ConnectorStatus,
  type ConnectorTest,
} from "../../shared/connectors.js"
import { tokenFingerprint, type SecretBox } from "../identity/secretBox.js"

interface ConnectorRow {
  id: string
  name: string
  label: string
  /** Unused: from the Gmail preset, removed with Box Yard's OAuth sign-in. */
  preset: string | null
  kind: string
  url: string | null
  command: string | null
  args_json: string
  env_json: string
  auth: string
  header_name: string | null
  header_prefix: string | null
  token_env: string | null
  /** Unused: Box Yard's OAuth sign-in is gone. */
  oauth_json: string | null
  scope_json: string
  enabled: number
  status: string
  status_detail: string | null
  test_json: string | null
  created_at: number
  updated_at: number
}

interface SecretRow {
  connector_id: string
  name: string
  ciphertext: string
  fingerprint: string
  expires_at: number | null
  created_at: number
}

/** A session asking which connectors it gets. */
export type SessionRef = { kind: "coordinator" } | { kind: "captain"; projectId: string } | { kind: "agent"; projectId: string; runner: Runner }

const json = <T>(s: string | null, fallback: T): T => {
  if (!s) return fallback
  try {
    return JSON.parse(s) as T
  } catch {
    return fallback
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])
export const isLoopbackHost = (host: string) => LOOPBACK.has(host.toLowerCase()) || /^127\.\d+\.\d+\.\d+$/.test(host)

/** A remote server's address: https, or http only to this computer (a token never crosses a network in the clear). */
export function checkServerUrl(raw: string, what = "The server address"): URL {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new BadRequestError(`${what} isn't a URL.`)
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) throw new BadRequestError(`${what} must be https (plain http only to this computer).`)
  if (u.username || u.password) throw new BadRequestError(`${what} can't hold a user name or password: put a token in its token field.`)
  return u
}

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "An env var name is letters, digits and _ (not starting with a digit)")
const headerName = z.string().trim().regex(/^[A-Za-z0-9-]{1,64}$/, "A header name is letters, digits and -")
const scopeInput = z
  .object({
    sessions: z.array(z.enum(CONNECTOR_SESSIONS)).max(CONNECTOR_SESSIONS.length),
    projects: z.array(z.string().trim().min(1)).max(500).nullable(),
    runners: z.array(z.enum(RUNNERS)).max(RUNNERS.length),
  })
  .strict()
/** POST /api/connectors. */
export const connectorCreate = z
  .object({
    name: z.string().trim().toLowerCase(),
    label: z.string().trim().min(1).max(60).optional(),
    kind: z.enum(CONNECTOR_KINDS),
    url: z.string().trim().max(2000).nullable().optional(),
    command: z.string().trim().min(1).max(500).nullable().optional(),
    args: z.array(z.string().max(2000)).max(50).optional(),
    env: z.record(envName, z.string().max(4000)).optional(),
    auth: z.enum(CONNECTOR_AUTHS).optional(),
    header: z.object({ name: headerName, prefix: z.string().max(40) }).strict().optional(),
    tokenEnv: envName.nullable().optional(),
    scope: scopeInput.optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

/** PATCH /api/connectors/:id. */
export const connectorPatch = connectorCreate.partial().strict()

/** A secret typed into Settings: a token or an env value. Not trimmed inside, but no line breaks. */
export const secretValue = z
  .string()
  .trim()
  .min(1, "It's empty")
  .max(8000, "That's too long to be a key or token")
  .regex(/^[^\r\n]+$/, "Keys and tokens are one line")

const SECRET_NAME = /^(token|env:[A-Za-z_][A-Za-z0-9_]{0,63})$/

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input)
  if (!r.success) throw new BadRequestError(r.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; "))
  return r.data
}

/** The secrets a connector of this shape uses; any other is dropped when its shape changes. */
function secretsFor(kind: ConnectorKind, auth: ConnectorAuth): (name: string) => boolean {
  return (name) => {
    if (name.startsWith("env:")) return kind === "stdio"
    if (name === "token") return auth === "token"
    return false
  }
}

/**
 * MCP servers (docs/connectors.md), "connectors" in the code: the rows, their encrypted secrets, and who gets each one. Every value
 * goes in through here (saveSecret) and comes out only to build a session's MCP config (secret()) or for redaction
 * (secretValues()). list() and get() never carry one.
 */
export class Connectors {
  private readonly listeners = new Set<() => void>()
  private secretCache: string[] | null = null
  private scopeCache: { id: string; enabled: boolean; scope: ConnectorScope }[] | null = null
  /** Values replaced or removed in this process: a transcript that printed one before it changed still gets it redacted. */
  private readonly retired: string[] = []

  constructor(
    private readonly d: {
      db: DB
      secrets: SecretBox
      /** Projects whose identity shows the Coordinator status only (docs/identities.md). */
      statusOnly: (projectId: string) => boolean
      projectExists: (projectId: string) => boolean
      projectName: (projectId: string) => string | null
    },
  ) {}

  // ---------- reading ----------

  list(): Connector[] {
    const rows = this.d.db.prepare("SELECT * FROM connectors ORDER BY label COLLATE NOCASE, name").all() as ConnectorRow[]
    return rows.map((r) => this.view(r))
  }

  get(id: string): Connector | null {
    const row = this.row(id)
    return row ? this.view(row) : null
  }

  require(id: string): Connector {
    const c = this.get(id)
    if (!c) throw new NotFoundError(`Connector ${id} not found`)
    return c
  }

  /** By id or name, for the MCP tool. */
  find(ref: string): Connector | null {
    const row = this.row(ref) ?? (this.d.db.prepare("SELECT * FROM connectors WHERE name = ?").get(ref.trim().toLowerCase()) as ConnectorRow | undefined)
    return row ? this.view(row) : null
  }

  private row(id: string): ConnectorRow | undefined {
    return this.d.db.prepare("SELECT * FROM connectors WHERE id = ?").get(id) as ConnectorRow | undefined
  }

  private secretRows(id: string): SecretRow[] {
    return this.d.db.prepare("SELECT * FROM connector_secrets WHERE connector_id = ? ORDER BY name").all(id) as SecretRow[]
  }

  private view(r: ConnectorRow): Connector {
    const secrets: ConnectorSecretView[] = this.secretRows(r.id).map((s) => ({
      name: s.name,
      fingerprint: s.fingerprint,
      readable: this.d.secrets.open(s.ciphertext) !== null,
      savedAt: s.created_at,
    }))
    const scope = this.scopeOf(r)
    return {
      id: r.id,
      name: r.name,
      label: r.label,
      kind: r.kind as ConnectorKind,
      url: r.url,
      command: r.command,
      args: json<string[]>(r.args_json, []),
      env: json<Record<string, string>>(r.env_json, {}),
      auth: r.auth as ConnectorAuth,
      header: { name: r.header_name ?? "Authorization", prefix: r.header_prefix ?? "Bearer " },
      tokenEnv: r.token_env,
      secrets,
      scope,
      enabled: r.enabled === 1,
      status: (CONNECTOR_STATUSES as readonly string[]).includes(r.status) ? (r.status as ConnectorStatus) : "untested",
      statusDetail: r.status_detail,
      lastTest: json<ConnectorTest | null>(r.test_json, null),
      sealedSkipped: this.sealedSkipped(scope),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  private scopeOf(r: ConnectorRow): ConnectorScope {
    const s = json<Partial<ConnectorScope>>(r.scope_json, {})
    return {
      sessions: (s.sessions ?? DEFAULT_CONNECTOR_SCOPE.sessions).filter((x) => (CONNECTOR_SESSIONS as readonly string[]).includes(x)),
      projects: Array.isArray(s.projects) ? s.projects : null,
      runners: (s.runners ?? DEFAULT_CONNECTOR_SCOPE.runners).filter((x) => (RUNNERS as readonly string[]).includes(x)),
    }
  }

  /** Status-only projects a Coordinator connector's "every project" covers, which don't get it. */
  private sealedSkipped(scope: ConnectorScope): string[] {
    if (!scope.sessions.includes("coordinator") || !scope.sessions.some((s) => s !== "coordinator")) return []
    const ids = scope.projects ?? (this.d.db.prepare("SELECT id FROM projects ORDER BY name COLLATE NOCASE").all() as { id: string }[]).map((p) => p.id)
    return ids.filter((id) => this.d.statusOnly(id))
  }

  // ---------- who gets what ----------

  /** Whether a connector reaches a session: its scope covers it, and it isn't a status-only project's while the Coordinator uses it too. */
  reaches(c: Pick<Connector, "enabled" | "scope">, s: SessionRef): boolean {
    if (!c.enabled || !c.scope.sessions.includes(s.kind)) return false
    if (s.kind === "coordinator") return true
    if (c.scope.projects && !c.scope.projects.includes(s.projectId)) return false
    if (s.kind === "agent" && !c.scope.runners.includes(s.runner)) return false
    // A connector the Coordinator uses would carry a sealed project's content to it (docs/connectors.md).
    if (c.scope.sessions.includes("coordinator") && this.d.statusOnly(s.projectId)) return false
    return true
  }

  /** The connectors a session gets, by scope alone (whether each can sign in is the session builder's question). */
  forSession(s: SessionRef): Connector[] {
    return this.list().filter((c) => this.reaches(c, s))
  }

  /**
   * The connectors that reach a project's agents on Upstash boxes, as a key for the box wall: tasks of two projects
   * share a pool box only when this is the same (an agent can read everything on its box). "" when there are none.
   * The scheduler asks on every pass, so it reads scopes only (cached until a connector changes), never a secret.
   */
  boxKey(projectId: string): string {
    const ref: SessionRef = { kind: "agent", projectId, runner: "box" }
    const ids = this.scopes()
      .filter((c) => this.reaches(c, ref))
      .map((c) => c.id)
    return ids.length ? tokenFingerprint(ids.sort().join(",")) : ""
  }

  /** Every connector's id, switch and scope, without views or secrets: cheap enough for the scheduler. */
  private scopes(): { id: string; enabled: boolean; scope: ConnectorScope }[] {
    if (!this.scopeCache) {
      const rows = this.d.db.prepare("SELECT * FROM connectors").all() as ConnectorRow[]
      this.scopeCache = rows.map((r) => ({ id: r.id, enabled: r.enabled === 1, scope: this.scopeOf(r) }))
    }
    return this.scopeCache
  }

  // ---------- writing ----------

  create(input: unknown): Connector {
    const body = parse(connectorCreate, input)
    const shape = this.checkShape({
      name: body.name,
      kind: body.kind,
      url: body.url ?? null,
      command: body.command ?? null,
      auth: body.auth ?? "none",
      tokenEnv: body.tokenEnv ?? null,
    })
    this.requireFreeName(shape.name)
    const scope = this.checkScope(body.scope ?? DEFAULT_CONNECTOR_SCOPE)
    const id = newId("con")
    const now = Date.now()
    this.d.db
      .prepare(
        `INSERT INTO connectors (id, name, label, kind, url, command, args_json, env_json, auth, header_name, header_prefix, token_env, scope_json, enabled, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        shape.name,
        body.label ?? shape.name,
        shape.kind,
        shape.url,
        shape.command,
        JSON.stringify(shape.kind === "stdio" ? (body.args ?? []) : []),
        JSON.stringify(shape.kind === "stdio" ? (body.env ?? {}) : {}),
        shape.auth,
        body.header?.name ?? null,
        body.header?.prefix ?? null,
        shape.tokenEnv,
        JSON.stringify(scope),
        body.enabled === false ? 0 : 1,
        shape.auth === "token" ? "needs_auth" : "untested",
        now,
        now,
      )
    this.changed()
    return this.require(id)
  }

  update(id: string, input: unknown): Connector {
    const current = this.require(id)
    const body = parse(connectorPatch, input)
    const shape = this.checkShape({
      name: body.name ?? current.name,
      kind: body.kind ?? current.kind,
      url: body.url !== undefined ? body.url : current.url,
      command: body.command !== undefined ? body.command : current.command,
      auth: body.auth ?? current.auth,
      tokenEnv: body.tokenEnv !== undefined ? body.tokenEnv : current.tokenEnv,
    })
    if (shape.name !== current.name) this.requireFreeName(shape.name, id)
    const scope = body.scope ? this.checkScope(body.scope) : null
    // A secret belongs to the server or program it was given for: another address, command, kind or auth forgets the
    // saved values, so an edit never sends one to a new host or program.
    const moved =
      shape.kind !== current.kind ||
      shape.auth !== current.auth ||
      shape.url !== current.url ||
      shape.command !== current.command ||
      (shape.kind === "stdio" && body.args !== undefined && JSON.stringify(body.args) !== JSON.stringify(current.args))
    const sets: string[] = []
    const args: unknown[] = []
    const set = (col: string, v: unknown) => (sets.push(`${col} = ?`), args.push(v))
    if (shape.name !== current.name) set("name", shape.name)
    if (body.label !== undefined) set("label", body.label)
    set("kind", shape.kind)
    set("url", shape.url)
    set("command", shape.command)
    if (body.args !== undefined || shape.kind !== "stdio") set("args_json", JSON.stringify(shape.kind === "stdio" ? (body.args ?? current.args) : []))
    if (body.env !== undefined || shape.kind !== "stdio") set("env_json", JSON.stringify(shape.kind === "stdio" ? (body.env ?? current.env) : {}))
    set("auth", shape.auth)
    if (body.header !== undefined) {
      set("header_name", body.header.name)
      set("header_prefix", body.header.prefix)
    }
    set("token_env", shape.tokenEnv)
    if (scope) set("scope_json", JSON.stringify(scope))
    if (body.enabled !== undefined) set("enabled", body.enabled ? 1 : 0)
    set("updated_at", Date.now())
    const keep = secretsFor(shape.kind, shape.auth)
    this.d.db.transaction(() => {
      this.d.db.prepare(`UPDATE connectors SET ${sets.join(", ")} WHERE id = ?`).run(...args, id)
      for (const s of this.secretRows(id)) if (!keep(s.name) || moved) this.dropSecret(id, s.name)
      if (moved) this.d.db.prepare("UPDATE connectors SET status = ?, status_detail = NULL, test_json = NULL WHERE id = ?").run(shape.auth === "token" ? "needs_auth" : "untested", id)
    })()
    this.changed()
    return this.require(id)
  }

  /** A deleted project leaves every connector's chosen projects. */
  projectDeleted(projectId: string) {
    let changed = false
    for (const r of this.d.db.prepare("SELECT * FROM connectors").all() as ConnectorRow[]) {
      const scope = this.scopeOf(r)
      if (!scope.projects?.includes(projectId)) continue
      this.d.db.prepare("UPDATE connectors SET scope_json = ? WHERE id = ?").run(JSON.stringify({ ...scope, projects: scope.projects.filter((p) => p !== projectId) }), r.id)
      changed = true
    }
    if (changed) this.changed()
  }

  delete(id: string) {
    this.require(id)
    for (const s of this.secretRows(id)) this.retire(s)
    this.d.db.prepare("DELETE FROM connectors WHERE id = ?").run(id)
    this.changed()
  }

  /**
   * Remove the connectors that signed in with Box Yard's own OAuth, which is gone, and their secrets: they'd
   * reach no session any more. Returns their labels, for one notice. Runs at start; a no-op once they're gone.
   */
  removeOAuthConnectors(): string[] {
    const rows = this.d.db.prepare("SELECT * FROM connectors WHERE auth NOT IN ('none', 'token', 'env')").all() as ConnectorRow[]
    if (!rows.length) return []
    this.d.db.transaction(() => {
      for (const r of rows) {
        for (const s of this.secretRows(r.id)) this.retire(s)
        this.d.db.prepare("DELETE FROM connector_secrets WHERE connector_id = ?").run(r.id)
        this.d.db.prepare("DELETE FROM connectors WHERE id = ?").run(r.id)
      }
    })()
    this.changed()
    return rows.map((r) => r.label)
  }

  /** Save a secret (a token or an env value). */
  saveSecret(id: string, name: string, value: unknown) {
    const c = this.require(id)
    if (!SECRET_NAME.test(name)) throw new BadRequestError(`${name} isn't a secret a connector keeps.`)
    if (!secretsFor(c.kind, c.auth)(name)) throw new BadRequestError(`This connector doesn't use ${name.startsWith("env:") ? `a secret env var (it isn't a command)` : `a ${name.replace(/_/g, " ")}`}.`)
    const v = parse(secretValue, value)
    if (name.startsWith("env:") && name.slice(4) in c.env) throw new BadRequestError(`${name.slice(4)} is one of its plain env vars: remove it there first.`)
    this.putSecret(id, name, v)
    if (name === "token") this.setStatus(id, "untested", null)
    this.changed()
  }

  removeSecret(id: string, name: string) {
    this.require(id)
    this.dropSecret(id, name)
    this.changed()
  }

  /** A secret's value, server-side only: for a session's MCP config or a test. null when absent or unreadable. */
  secret(id: string, name: string): string | null {
    const row = this.d.db.prepare("SELECT ciphertext FROM connector_secrets WHERE connector_id = ? AND name = ?").get(id, name) as { ciphertext: string } | undefined
    return row ? this.d.secrets.open(row.ciphertext) : null
  }

  /** A connector's secret env vars, by name. */
  secretEnv(id: string): Record<string, string> {
    const out: Record<string, string> = {}
    for (const s of this.secretRows(id)) {
      if (!s.name.startsWith("env:")) continue
      const v = this.d.secrets.open(s.ciphertext)
      if (v !== null) out[s.name.slice(4)] = v
    }
    return out
  }

  /** The secret env vars a connector has saved, readable or not (a session leaves out a command missing one). */
  secretEnvNames(id: string): string[] {
    return this.secretRows(id)
      .filter((s) => s.name.startsWith("env:"))
      .map((s) => s.name.slice(4))
  }

  setStatus(id: string, status: ConnectorStatus, detail: string | null) {
    const r = this.row(id)
    if (!r || (r.status === status && r.status_detail === detail)) return
    this.d.db.prepare("UPDATE connectors SET status = ?, status_detail = ? WHERE id = ?").run(status, detail, id)
    this.changed()
  }

  setTest(id: string, test: ConnectorTest) {
    if (!this.row(id)) return
    this.d.db.prepare("UPDATE connectors SET test_json = ? WHERE id = ?").run(JSON.stringify(test), id)
    this.changed()
  }

  /** Every connector secret in effect (and values this process replaced), for redaction; cached until one changes. */
  secretValues(): string[] {
    if (this.secretCache) return this.secretCache
    const rows = this.d.db.prepare("SELECT ciphertext FROM connector_secrets").all() as { ciphertext: string }[]
    this.secretCache = [...rows.map((r) => this.d.secrets.open(r.ciphertext) ?? "").filter(Boolean), ...this.retired]
    return this.secretCache
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  // ---------- helpers ----------

  private putSecret(id: string, name: string, value: string) {
    const old = this.d.db.prepare("SELECT * FROM connector_secrets WHERE connector_id = ? AND name = ?").get(id, name) as SecretRow | undefined
    if (old) this.retire(old)
    this.d.db
      .prepare(
        `INSERT INTO connector_secrets (connector_id, name, ciphertext, fingerprint, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (connector_id, name) DO UPDATE SET ciphertext = excluded.ciphertext, fingerprint = excluded.fingerprint, expires_at = excluded.expires_at, created_at = excluded.created_at`,
      )
      .run(id, name, this.d.secrets.seal(value), tokenFingerprint(value), null, Date.now())
    this.d.db.prepare("UPDATE connectors SET updated_at = ? WHERE id = ?").run(Date.now(), id)
    this.secretCache = null
  }

  private dropSecret(id: string, name: string) {
    const old = this.d.db.prepare("SELECT * FROM connector_secrets WHERE connector_id = ? AND name = ?").get(id, name) as SecretRow | undefined
    if (!old) return
    this.retire(old)
    this.d.db.prepare("DELETE FROM connector_secrets WHERE connector_id = ? AND name = ?").run(id, name)
    this.secretCache = null
  }

  /** A replaced or removed value stays on the redaction list for this process's life (the newest 50). */
  private retire(row: SecretRow) {
    const v = this.d.secrets.open(row.ciphertext)
    if (!v) return
    this.retired.push(v)
    if (this.retired.length > 50) this.retired.shift()
    this.secretCache = null
  }

  private changed() {
    this.secretCache = null
    this.scopeCache = null
    for (const fn of this.listeners) fn()
  }

  /** No other connector has the name, or one that differs only in - and _ (they'd share their env var names, connectorVar). */
  private requireFreeName(name: string, except?: string) {
    const rows = this.d.db.prepare("SELECT name FROM connectors WHERE id != ?").all(except ?? "") as { name: string }[]
    const taken = rows.find((r) => connectorVar(r.name) === connectorVar(name))
    if (taken?.name === name) throw new ConflictError(`There's a connector named ${name} already: pick another name.`)
    if (taken) throw new ConflictError(`${name} is too like ${taken.name}, another connector's name (only - and _ differ): pick another name.`)
  }

  /** The fields that must fit together: a remote server has an https address, a command has a command, and so on. */
  private checkShape(s: {
    name: string
    kind: ConnectorKind
    url: string | null
    command: string | null
    auth: ConnectorAuth
    tokenEnv: string | null
  }) {
    const name = s.name.trim().toLowerCase()
    if (!CONNECTOR_NAME_RE.test(name)) throw new BadRequestError("A connector's name is lowercase letters, digits, - and _, starting with a letter (it becomes its tools' prefix, like mcp__gmail__search).")
    // mcp__a__b would read as server a's tool b in a permission rule.
    if (name.includes("__")) throw new BadRequestError("A connector's name can't hold __ (its tools are mcp__<name>__<tool>).")
    if ((RESERVED_CONNECTOR_NAMES as readonly string[]).includes(name)) throw new BadRequestError(`${name} is Box Yard's own MCP server: pick another name.`)
    if (s.kind === "stdio") {
      if (!s.command) throw new BadRequestError("A command connector needs its command (like npx).")
      if (s.auth === "token" && !s.tokenEnv) throw new BadRequestError("Name the env var its token goes in (tokenEnv), like API_KEY.")
    } else {
      if (!s.url) throw new BadRequestError("A remote connector needs its server's address.")
      checkServerUrl(s.url)
      if (s.auth === "env") throw new BadRequestError("Secret env vars are for command connectors; a remote server takes a token.")
    }
    return { name, kind: s.kind, url: s.kind === "stdio" ? null : s.url, command: s.kind === "stdio" ? s.command : null, auth: s.auth, tokenEnv: s.kind === "stdio" ? s.tokenEnv : null }
  }

  private checkScope(scope: ConnectorScope): ConnectorScope {
    const sessions = CONNECTOR_SESSIONS.filter((x) => scope.sessions.includes(x))
    const runners = RUNNERS.filter((x) => scope.runners.includes(x))
    const projects = scope.projects ? [...new Set(scope.projects)] : null
    for (const p of projects ?? []) if (!this.d.projectExists(p)) throw new BadRequestError(`There's no project ${p}.`)
    if (sessions.includes("agent") && !runners.length) throw new BadRequestError("Pick at least one runner its agents may be on.")
    // A connector the Coordinator uses would carry a sealed project's content to it (docs/connectors.md).
    if (sessions.includes("coordinator") && sessions.some((x) => x !== "coordinator") && projects) {
      const sealed = projects.filter((p) => this.d.statusOnly(p))
      if (sealed.length) {
        const names = sealed.map((p) => this.d.projectName(p) ?? p).join(", ")
        throw new BadRequestError(`${names} ${sealed.length === 1 ? "shows" : "show"} the Coordinator status only, so a connector the Coordinator uses can't reach ${sealed.length === 1 ? "it" : "them"}: it'd carry their content to the Coordinator. Untick the Coordinator, or leave ${sealed.length === 1 ? "it" : "them"} out.`)
      }
    }
    return { sessions, projects, runners }
  }
}

/** One line on where a connector reaches, for the MCP tool and errors. */
export function scopeLine(scope: ConnectorScope, projectName: (id: string) => string | null): string {
  const who = scope.sessions.length ? scope.sessions.map((s: ConnectorSession) => (s === "coordinator" ? "the Coordinator" : s === "captain" ? "Captains" : "agents")).join(", ") : "nobody"
  const projects = scope.sessions.some((s) => s !== "coordinator") ? (scope.projects ? ` of ${scope.projects.map((p) => projectName(p) ?? p).join(", ")}` : " of every project") : ""
  const runners = scope.sessions.includes("agent") ? ` (agents on ${scope.runners.join(", ")})` : ""
  return `${who}${projects}${runners}`
}
