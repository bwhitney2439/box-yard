// MCP servers (docs/connectors.md; "connectors" in the code): external MCP servers Box Yard passes into some of its
// Claude Code sessions, like Notion, Linear or Gmail. Each is a remote server (a URL) or a command, signs in with a token
// or secret env vars, and says who gets it: the Coordinator, Captains and/or agents, of all or chosen projects, on which
// runners.
// The browser, the API and the model only ever see what's here: never a token, key or secret env value.
import type { Runner } from "./runner.js"

/** `http`: Streamable HTTP; `sse`: the older HTTP+SSE transport; `stdio`: a command next to the session. */
export const CONNECTOR_KINDS = ["http", "sse", "stdio"] as const
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number]

/**
 * `token`: an API key or token sent as a header (or, for a command, in an env var); `env`: a command's secret env vars
 * only; `none`. A server that needs OAuth gets a token made outside Box Yard (docs/connectors.md › OAuth servers).
 */
export const CONNECTOR_AUTHS = ["none", "token", "env"] as const
export type ConnectorAuth = (typeof CONNECTOR_AUTHS)[number]

/** The kinds of session a connector can reach. Side threads never get one: they're read-only. */
export const CONNECTOR_SESSIONS = ["coordinator", "captain", "agent"] as const
export type ConnectorSession = (typeof CONNECTOR_SESSIONS)[number]

export const CONNECTOR_SESSION_LABEL: Record<ConnectorSession, string> = { coordinator: "Coordinator", captain: "Captains", agent: "Agents" }

/**
 * `connected`: its last test worked; `needs_auth`: it has no token yet, or the server turned its token down, so Cody
 * saves a new one; `error`: the last test failed for another reason (statusDetail says which); `untested`: saved, not
 * tried yet.
 */
export const CONNECTOR_STATUSES = ["connected", "needs_auth", "error", "untested"] as const
export type ConnectorStatus = (typeof CONNECTOR_STATUSES)[number]

/** Who gets a connector. */
export interface ConnectorScope {
  sessions: ConnectorSession[]
  /** Projects whose Captains and agents get it; null for every project. */
  projects: string[] | null
  /** Runners an agent's turn must be on to get it. The Coordinator and Captains run on this computer. */
  runners: Runner[]
}

/** The safest start: the Coordinator only (no shell, on this computer), and agents on this computer when ticked. */
export const DEFAULT_CONNECTOR_SCOPE: ConnectorScope = { sessions: ["coordinator"], projects: null, runners: ["local"] }

/** A stored secret, as anyone but the server sees it. */
export interface ConnectorSecretView {
  /** `token`, or `env:<NAME>`. */
  name: string
  /** sha256, first 12 hex. */
  fingerprint: string
  /** False when this server's secret key can't open it: it needs saving again. */
  readable: boolean
  savedAt: number
}

export interface ConnectorTool {
  name: string
  description: string
}

export interface ConnectorTest {
  at: number
  ok: boolean
  /** The tools it exposes, when it answered. */
  tools: ConnectorTool[]
  /** Why it failed; never a secret. */
  error: string | null
}

/** GET /api/connectors. */
export interface Connector {
  id: string
  /** The MCP server name sessions see (`gmail`): tools are mcp__<name>__<tool>. */
  name: string
  /** What Settings shows ("Gmail"). */
  label: string
  kind: ConnectorKind
  url: string | null
  command: string | null
  args: string[]
  /** A command's env vars that aren't secret. Secret ones are in `secrets` as env:<NAME>. */
  env: Record<string, string>
  auth: ConnectorAuth
  /** The header a token goes in, for a remote server. */
  header: { name: string; prefix: string }
  /** The env var a token goes in, for a command. */
  tokenEnv: string | null
  secrets: ConnectorSecretView[]
  scope: ConnectorScope
  enabled: boolean
  status: ConnectorStatus
  statusDetail: string | null
  lastTest: ConnectorTest | null
  /**
   * Status-only projects its scope covers that don't get it, because the Coordinator uses it too: it'd carry their
   * content to the Coordinator (docs/connectors.md › Status-only identities).
   */
  sealedSkipped: string[]
  createdAt: number
  updatedAt: number
}

/** POST /api/connectors, PATCH /api/connectors/:id. Secrets have routes of their own. */
export interface ConnectorInput {
  name?: string
  label?: string
  kind?: ConnectorKind
  url?: string | null
  command?: string | null
  args?: string[]
  env?: Record<string, string>
  auth?: ConnectorAuth
  header?: { name: string; prefix: string }
  tokenEnv?: string | null
  scope?: ConnectorScope
  enabled?: boolean
}

/** A connector name: the MCP server name sessions see. Lowercase, starts with a letter, never Box Yard's own. */
export const CONNECTOR_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/
export const RESERVED_CONNECTOR_NAMES = ["boxyard"] as const

/** The env var name a connector's secret reaches a session in (the MCP config only names it: ${VAR}). */
export const connectorVar = (name: string, part = "TOKEN") => `BOXYARD_CONNECTOR_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${part}`
