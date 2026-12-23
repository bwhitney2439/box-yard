// Settings › MCP servers (docs/connectors.md; "connectors" in the code): external MCP servers some sessions get, one card
// per server. Every edit is a draft that the dialog's Save writes, Add and Remove included. Test acts at once, on what's
// saved. Tokens and secret env vars go in through write-only fields and never come back: the cards show fingerprints.
import { useState, type ReactNode } from "react"
import { useRunners } from "../lib/plugins"
import { Check, KeyRound, Pencil, Play, Plus, Trash2, Undo2, X } from "lucide-react"
import { connectorApi, useConnectors, useIdentities, useProjects, useTestConnector } from "../lib/queries"
import { useDraft } from "../lib/settingsDraft"
import { SettingsField, SearchHighlight, useSettingsSearching } from "../lib/settingsSearch"
import {
  CONNECTOR_SESSIONS,
  CONNECTOR_SESSION_LABEL,
  DEFAULT_CONNECTOR_SCOPE,
  type Connector,
  type ConnectorAuth,
  type ConnectorInput,
  type ConnectorKind,
  type ConnectorSession,
  type ConnectorStatus,
} from "../../../shared/connectors"
import { RUNNERS, RUNNER_LABEL, type Runner } from "../../../shared/runner"
import type { Project } from "../../../shared/types"
import { Panel } from "./SettingsBlocks"
import { Button, NewTabLink, Select, TimeAgo, cx, inputClass } from "./ui"
import { Loading } from "./Loading"
import { NO_AUTOFILL, SecretInput } from "./SecretInput"

// ------------------------------------------------------------------ drafts

/** A connector's fields as the form edits them (lists as lines), so a draft compares cleanly with what's saved. */
export interface ConnectorForm {
  label: string
  name: string
  kind: ConnectorKind
  url: string
  command: string
  /** One per line. */
  args: string
  /** NAME=value per line: the env vars that aren't secret. */
  env: string
  auth: ConnectorAuth
  headerName: string
  headerPrefix: string
  tokenEnv: string
  sessions: ConnectorSession[]
  projects: string[] | null
  runners: Runner[]
  enabled: boolean
}

/** What a card's draft changes. A key is there only while it differs from what's saved. */
export interface ConnectorEdit {
  form?: ConnectorForm
  token?: string
  removeToken?: true
  /** A secret env var to add or replace. */
  envSecret?: { name: string; value: string }
  removeEnv?: string[]
  /** Remove it on Save. */
  remove?: true
}

/** How to add Gmail as an MCP server with secret env vars (docs/gmail-mcp.md). */
const GMAIL_GUIDE = "https://github.com/AgentSystemLabs/box-yard/blob/main/docs/gmail-mcp.md"

const NO_EDIT: ConnectorEdit = {}
const NO_NEW: NewConnector[] = []

interface NewConnector {
  key: string
  edit: ConnectorEdit & { form: ConnectorForm }
}

const pairText = (o: Record<string, string>) =>
  Object.entries(o)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n")

export function formOf(c: Connector | null): ConnectorForm {
  return {
    label: c?.label ?? "",
    name: c?.name ?? "",
    kind: c?.kind ?? "http",
    url: c?.url ?? "",
    command: c?.command ?? "",
    args: (c?.args ?? []).join("\n"),
    env: pairText(c?.env ?? {}),
    auth: c?.auth ?? "token",
    headerName: c?.header.name ?? "Authorization",
    headerPrefix: c?.header.prefix ?? "Bearer ",
    tokenEnv: c?.tokenEnv ?? "",
    sessions: c?.scope.sessions ?? DEFAULT_CONNECTOR_SCOPE.sessions,
    projects: c?.scope.projects ?? null,
    runners: c?.scope.runners ?? DEFAULT_CONNECTOR_SCOPE.runners,
    enabled: c?.enabled ?? true,
  }
}

const lines = (t: string) =>
  t
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)

function pairs(t: string, what: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const l of lines(t)) {
    const at = l.indexOf("=")
    if (at < 1) throw new Error(`${what}: each line is NAME=value ("${l.slice(0, 40)}" isn't).`)
    out[l.slice(0, at).trim()] = l.slice(at + 1)
  }
  return out
}

/** The POST body for a form: only the fields its kind and sign-in use. */
export function inputOf(f: ConnectorForm): ConnectorInput {
  const remote = f.kind !== "stdio"
  const name = f.name.trim().toLowerCase()
  const input: ConnectorInput = {
    name,
    label: f.label.trim() || name,
    kind: f.kind,
    auth: f.auth,
    scope: { sessions: f.sessions, projects: f.projects, runners: f.runners },
    enabled: f.enabled,
  }
  if (remote) {
    input.url = f.url.trim()
    if (f.auth === "token") input.header = { name: f.headerName.trim() || "Authorization", prefix: f.headerPrefix }
  } else {
    input.command = f.command.trim()
    input.args = lines(f.args)
    input.env = pairs(f.env, "Env vars")
    input.tokenEnv = f.auth === "token" ? f.tokenEnv.trim() || null : null
  }
  return input
}

/** The PATCH body: the fields that differ from what's saved. */
export function patchOf(saved: ConnectorForm, draft: ConnectorForm): ConnectorInput {
  const a = inputOf(saved) as Record<string, unknown>
  const b = inputOf(draft) as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out[k] = b[k]
  return out as ConnectorInput
}

/** How many form fields differ, for "N unsaved changes". */
const formChanges = (saved: ConnectorForm, draft: ConnectorForm) => (Object.keys(draft) as (keyof ConnectorForm)[]).filter((k) => JSON.stringify(draft[k]) !== JSON.stringify(saved[k])).length

export const editCount = (e: ConnectorEdit, c: Connector | null) =>
  Object.entries(e).reduce((n, [k, v]) => (v === undefined ? n : n + (k === "form" ? (c ? formChanges(formOf(c), v as ConnectorForm) : 1) : k === "removeEnv" ? (v as string[]).length : 1)), 0)

/** Set one part of a draft; an empty value drops it, and a form back at the saved one drops out (the card is clean). */
function put<K extends keyof ConnectorEdit>(edit: ConnectorEdit, k: K, v: ConnectorEdit[K], c: Connector | null): ConnectorEdit {
  const { [k]: _old, ...rest } = edit
  if (v === undefined) return rest
  if (k === "form" && c && JSON.stringify(v) === JSON.stringify(formOf(c))) return rest
  return { ...rest, [k]: v }
}

const named = (name: string, err: unknown) => new Error(`${name}: ${err instanceof Error ? err.message : String(err)}`)

/** Write a draft's secrets (fields first, so an edit that moves the connector doesn't then drop them). */
async function writeSecrets(id: string, e: ConnectorEdit, done: (k: keyof ConnectorEdit) => void): Promise<boolean> {
  let saved = false
  if (e.removeToken) {
    await connectorApi.removeToken(id)
    done("removeToken")
  }
  if (e.token?.trim()) {
    await connectorApi.saveToken(id, e.token.trim())
    done("token")
    saved = true
  }
  for (const n of e.removeEnv ?? []) await connectorApi.removeEnv(id, n)
  if (e.removeEnv) done("removeEnv")
  if (e.envSecret && (e.envSecret.name.trim() || e.envSecret.value.trim())) {
    const name = e.envSecret.name.trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) throw new Error("A secret env var's name is letters, digits and _ (not starting with a digit).")
    if (!e.envSecret.value.trim()) throw new Error(`Give ${name} a value.`)
    await connectorApi.saveEnv(id, name, e.envSecret.value.trim())
    done("envSecret")
    saved = true
  }
  return saved
}

/** Save one card's draft (the dialog's Save). A new token or secret env var is tested right after. */
async function persistEdit(c: Connector, e: ConnectorEdit, setEdit: (fn: (prev: ConnectorEdit) => ConnectorEdit) => void): Promise<void> {
  const done = (k: keyof ConnectorEdit) => setEdit((prev) => put(prev, k, undefined, null))
  try {
    if (e.remove) {
      await connectorApi.remove(c.id)
      return
    }
    if (e.form) {
      const patch = patchOf(formOf(c), e.form)
      if (Object.keys(patch).length) await connectorApi.update(c.id, patch)
      done("form")
    }
    if ((await writeSecrets(c.id, e, done)) && c.enabled) void connectorApi.test(c.id).catch(() => {})
  } catch (err) {
    throw named(c.label || c.name, err)
  }
}

// ------------------------------------------------------------------ the panel

/** Projects whose identity shows the Coordinator status only: a connector the Coordinator uses never reaches them. */
function useStatusOnly(): Set<string> {
  const identities = useIdentities()
  const projects = useProjects()
  const sealed = new Set((identities.data ?? []).filter((i) => i.coordinatorSees === "status").map((i) => i.id))
  return new Set((projects.data ?? []).filter((p) => p.identityId && sealed.has(p.identityId)).map((p) => p.id))
}

export function ConnectorsPanel({ fid }: { fid: (k: string) => string }) {
  const connectors = useConnectors()
  const projects = useProjects()
  const statusOnly = useStatusOnly()
  const [news, setNews] = useDraft<NewConnector[]>(
    "connectors-new",
    "connectors",
    NO_NEW,
    async (list) => {
      for (const n of list) {
        const label = n.edit.form.label.trim() || n.edit.form.name.trim() || "New MCP server"
        let made: Connector
        try {
          made = await connectorApi.create(inputOf(n.edit.form))
        } catch (err) {
          throw named(label, err)
        }
        try {
          const { form: _f, ...secrets } = n.edit
          if (await writeSecrets(made.id, secrets, () => {})) void connectorApi.test(made.id).catch(() => {})
        } catch (err) {
          // Nothing half-made: the connector goes again, and the draft stays for another try.
          await connectorApi.remove(made.id).catch(() => {})
          throw named(label, err)
        }
        setNews((prev) => prev.filter((x) => x.key !== n.key))
      }
    },
    (list) => list.length,
  )
  const list = connectors.data ?? []
  const add = (form: ConnectorForm = formOf(null)) => setNews((prev) => [...prev, { key: crypto.randomUUID(), edit: { form } }])

  return (
    <Panel section="connectors">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button type="button" size="sm" onClick={() => add()} data-testid="connector-add">
          <Plus className="h-3.5 w-3.5" /> Add MCP server
        </Button>
        <NewTabLink href={GMAIL_GUIDE} mark="end" className="text-xs" data-testid="connector-gmail-guide">
          Set up Gmail
        </NewTabLink>
      </div>
      <div className="mt-5 space-y-3">
        {news.map((n) => (
          <NewConnectorCard
            key={n.key}
            fid={(k) => fid(`new-${n.key}-${k}`)}
            edit={n.edit}
            projects={projects.data ?? []}
            statusOnly={statusOnly}
            onEdit={(fn) => setNews((prev) => prev.map((x) => (x.key === n.key ? { ...x, edit: fn(x.edit) as NewConnector["edit"] } : x)))}
            onDrop={() => setNews((prev) => prev.filter((x) => x.key !== n.key))}
          />
        ))}
        {!connectors.data ? (
          <Loading count={2} label="Loading MCP servers" />
        ) : list.length || news.length ? (
          list.map((c) => <ConnectorCard key={c.id} connector={c} projects={projects.data ?? []} statusOnly={statusOnly} fid={(k) => fid(`${c.id}-${k}`)} />)
        ) : (
          <p className="text-sm text-zinc-500" data-connectors-empty>
            No MCP servers yet. Add one to give the Coordinator (and, if you choose, Captains and agents) its tools.
          </p>
        )}
      </div>
    </Panel>
  )
}

// ------------------------------------------------------------------ one connector

const STATUS_LOOK: Record<ConnectorStatus, { label: string; className: string }> = {
  connected: { label: "Connected", className: "bg-emerald-500/15 text-emerald-300" },
  needs_auth: { label: "Needs a token", className: "bg-amber-500/15 text-amber-300" },
  error: { label: "Error", className: "bg-red-500/15 text-red-300" },
  untested: { label: "Not tested", className: "bg-zinc-800 text-zinc-400" },
}

function StatusChip({ c }: { c: Connector }) {
  if (!c.enabled) return <span className="rounded bg-zinc-800 px-1.5 py-px text-[11px] text-zinc-400">Off</span>
  const look = STATUS_LOOK[c.status]
  return (
    <span className={cx("rounded px-1.5 py-px text-[11px]", look.className)} data-connector-status={c.status}>
      {look.label}
    </span>
  )
}

/** Why Test waits: it works on what's saved. */
const unsavedWhy = "Save your changes first: it works with what's saved."

function ConnectorCard({ connector: c, projects, statusOnly, fid }: { connector: Connector; projects: Project[]; statusOnly: Set<string>; fid: (k: string) => string }) {
  const [edit, setEdit, dirty] = useDraft<ConnectorEdit>(`connector-${c.id}`, "connectors", NO_EDIT, (e): Promise<void> => persistEdit(c, e, setEdit), (e) => editCount(e, c))
  const [open, setOpen] = useState(false)
  const searching = useSettingsSearching()
  const test = useTestConnector()
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id

  return (
    <article className={cx("@container rounded-xl border bg-zinc-900/40 p-4", edit.remove ? "border-red-500/40" : dirty ? "border-amber-500/40" : "border-zinc-800")} data-connector-card={c.name}>
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h4 className="text-sm font-semibold text-zinc-100">{c.label || c.name}</h4>
        <code className="font-mono text-xs text-zinc-500">mcp__{c.name}</code>
        <StatusChip c={c} />
        {dirty && !edit.remove && <span className="rounded bg-amber-500/15 px-1.5 py-px text-[11px] text-amber-300">unsaved</span>}
        <span className="ml-auto flex flex-wrap gap-1">
          {!edit.remove && (
            <Button type="button" size="sm" variant="ghost" loading={test.isPending} disabled={dirty} title={dirty ? unsavedWhy : "Connect the way a session would and list its tools"} onClick={() => test.mutate(c.id)} data-testid="connector-test">
              <Play className="h-3.5 w-3.5" /> Test
            </Button>
          )}
          {!edit.remove && (
            <Button type="button" size="sm" variant={open ? "subtle" : "ghost"} onClick={() => setOpen(!open)} aria-expanded={open} data-testid="connector-edit">
              <Pencil className="h-3.5 w-3.5" /> {open ? "Done" : "Edit"}
            </Button>
          )}
        </span>
      </header>

      {c.statusDetail && c.status !== "connected" && !edit.remove && <p className="mt-2 text-xs text-amber-200/90 wrap-anywhere">{c.statusDetail}</p>}

      {edit.remove ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200" data-connector-removing>
          <span className="flex-1">Removed when you save, with its secrets. No session gets it after that.</span>
          <Button type="button" size="sm" variant="ghost" onClick={() => setEdit((e) => put(e, "remove", undefined, c))}>
            <Undo2 className="h-3.5 w-3.5" /> Keep it
          </Button>
        </div>
      ) : open || searching ? (
        <ConnectorFormFields fid={fid} connector={c} edit={edit} onEdit={setEdit} projects={projects} statusOnly={statusOnly} />
      ) : (
        <Summary c={c} projectName={projectName} />
      )}
      {test.error && <p className="mt-2 text-xs text-red-300">{test.error.message}</p>}
    </article>
  )
}

function Summary({ c, projectName }: { c: Connector; projectName: (id: string) => string }) {
  const secrets = c.secrets
  return (
    <dl className="mt-3 grid grid-cols-1 gap-x-3 gap-y-1 text-xs @min-[26rem]:grid-cols-[7rem_minmax(0,1fr)]">
      <Fact label={c.kind === "stdio" ? "Command" : "Server"}>
        {c.kind === "stdio" ? (
          <code className="font-mono text-zinc-300">{[c.command, ...c.args].join(" ")}</code>
        ) : (
          <>
            <code className="font-mono text-zinc-300">{c.url}</code>
            {c.kind === "sse" && <Muted> · SSE</Muted>}
          </>
        )}
      </Fact>
      <Fact label="Sign-in">
        <AuthLine c={c} />
      </Fact>
      {secrets.length > 0 && (
        <Fact label="Secrets">
          {secrets.map((s) => (
            <span key={s.name} className="block">
              {secretLabel(s.name)} · <code className="font-mono text-zinc-500">{s.fingerprint}</code>
              {!s.readable && <span className="text-red-300"> · can't be read: save it again</span>}
            </span>
          ))}
        </Fact>
      )}
      <Fact label="Who gets it">
        <ScopeLine c={c} projectName={projectName} />
      </Fact>
      <Fact label="Last test">
        <TestLine c={c} />
      </Fact>
    </dl>
  )
}

const secretLabel = (name: string) => (name === "token" ? "Token" : name.startsWith("env:") ? name.slice(4) : name)

function AuthLine({ c }: { c: Connector }) {
  if (c.auth === "none") return <Muted>none</Muted>
  if (c.auth === "env") return <>secret env vars</>
  return <>{c.secrets.some((s) => s.name === "token") ? "a token" : <span className="text-amber-300">no token yet</span>}</>
}

function ScopeLine({ c, projectName }: { c: Connector; projectName: (id: string) => string }) {
  const s = c.scope
  if (!c.enabled) return <Muted>no one: it's off</Muted>
  if (!s.sessions.length) return <Muted>no one</Muted>
  const projectWide = s.sessions.some((x) => x !== "coordinator")
  return (
    <>
      {s.sessions.map((x) => CONNECTOR_SESSION_LABEL[x]).join(", ")}
      {projectWide && <> · {s.projects ? s.projects.map(projectName).join(", ") || "no project" : "every project"}</>}
      {s.sessions.includes("agent") && <> · agents on {s.runners.map((r) => RUNNER_LABEL[r]).join(", ")}</>}
      {c.sealedSkipped.length > 0 && <span className="block text-amber-300">Not {c.sealedSkipped.map(projectName).join(", ")}: {c.sealedSkipped.length === 1 ? "it shows" : "they show"} the Coordinator status only.</span>}
    </>
  )
}

function TestLine({ c }: { c: Connector }) {
  const t = c.lastTest
  if (!t) return <Muted>not yet</Muted>
  if (!t.ok)
    return (
      <span className="text-red-300 wrap-anywhere">
        failed <TimeAgo ts={t.at} />: {t.error}
      </span>
    )
  return (
    <>
      <span className="text-emerald-300">
        <Check className="inline h-3 w-3" /> worked
      </span>{" "}
      <TimeAgo ts={t.at} /> · {t.tools.length} tool{t.tools.length === 1 ? "" : "s"}
      {t.tools.length > 0 && (
        <span className="mt-1 flex flex-wrap gap-1">
          {t.tools.map((tool) => (
            <code key={tool.name} title={tool.description} className="rounded bg-zinc-800 px-1.5 py-px font-mono text-[11px] text-zinc-300">
              {tool.name}
            </code>
          ))}
        </span>
      )}
    </>
  )
}

// ------------------------------------------------------------------ new connector

function NewConnectorCard({
  fid,
  edit,
  projects,
  statusOnly,
  onEdit,
  onDrop,
}: {
  fid: (k: string) => string
  edit: ConnectorEdit & { form: ConnectorForm }
  projects: Project[]
  statusOnly: Set<string>
  onEdit: (fn: (prev: ConnectorEdit) => ConnectorEdit) => void
  onDrop: () => void
}) {
  return (
    <article className="@container rounded-xl border border-amber-500/40 bg-zinc-900/40 p-4" data-connector-card="new">
      <header className="flex items-center gap-2">
        <h4 className="text-sm font-semibold text-zinc-100">{edit.form.label.trim() || edit.form.name.trim() || "New MCP server"}</h4>
        <span className="rounded bg-amber-500/15 px-1.5 py-px text-[11px] text-amber-300">added when you save</span>
        <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={onDrop} aria-label="Don't add it">
          <X className="h-3.5 w-3.5" />
        </Button>
      </header>
      <ConnectorFormFields fid={fid} connector={null} edit={edit} onEdit={onEdit} projects={projects} statusOnly={statusOnly} />
    </article>
  )
}

// ------------------------------------------------------------------ the form (a connector's draft)

/** A name from a label: "My Notion" → my-notion. */
const slug = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+$/, "")
    .slice(0, 32)

function ConnectorFormFields({
  fid,
  connector: c,
  edit,
  onEdit,
  projects,
  statusOnly,
}: {
  fid: (k: string) => string
  connector: Connector | null
  edit: ConnectorEdit
  onEdit: (fn: (prev: ConnectorEdit) => ConnectorEdit) => void
  projects: Project[]
  statusOnly: Set<string>
}) {
  const f = edit.form ?? formOf(c)
  const set = <K extends keyof ConnectorEdit>(k: K, v: ConnectorEdit[K]) => onEdit((prev) => put(prev, k, v, c))
  const setForm = (patch: Partial<ConnectorForm>) =>
    onEdit((prev) => {
      const base = prev.form ?? formOf(c)
      const next = { ...base, ...patch }
      // A new connector's name follows its label until it's typed.
      if (!c && patch.label !== undefined && (base.name === "" || base.name === slug(base.label))) next.name = slug(patch.label)
      return put(prev, "form", next, c)
    })
  const remote = f.kind !== "stdio"
  const auths: ConnectorAuth[] = remote ? ["token", "none"] : ["none", "env", "token"]
  const has = (name: string) => c?.secrets.some((s) => s.name === name) ?? false
  const moved = c && edit.form && (edit.form.kind !== c.kind || edit.form.auth !== c.auth || (remote ? edit.form.url.trim() !== (c.url ?? "") : edit.form.command.trim() !== (c.command ?? "") || edit.form.args !== c.args.join("\n")))

  return (
    <div className="mt-3 space-y-3">
      <div className="grid gap-3 @min-[30rem]:grid-cols-2">
        <FormField id={fid("label")} label="Label" hint="What Settings shows.">
          <input id={fid("label")} className={inputClass} value={f.label} onChange={(e) => setForm({ label: e.target.value })} placeholder="Notion" maxLength={60} data-testid="connector-label" />
        </FormField>
        <FormField id={fid("name")} label="Name" hint="Its tools are mcp__<name>__…: lowercase letters, digits, - and _.">
          <input id={fid("name")} className={cx(inputClass, "font-mono")} value={f.name} onChange={(e) => setForm({ name: e.target.value.toLowerCase() })} placeholder="notion" maxLength={32} spellCheck={false} autoCapitalize="off" data-testid="connector-name" />
        </FormField>
      </div>

      <FormField id={fid("kind")} label="Kind">
        <Select id={fid("kind")} className="w-full @min-[30rem]:w-72" value={f.kind} onChange={(e) => {
          const kind = e.target.value as ConnectorKind
          setForm({ kind, auth: kind !== "stdio" && f.auth === "env" ? "token" : f.auth })
        }} data-testid="connector-kind">
          <option value="http">Remote server (Streamable HTTP)</option>
          <option value="sse">Remote server (older HTTP + SSE)</option>
          <option value="stdio">Command on this computer (stdio)</option>
        </Select>
      </FormField>

      {remote ? (
        <FormField id={fid("url")} label="Server address" hint="https, or plain http to this computer only. Never put a key in it: use the token below.">
          <input id={fid("url")} className={cx(inputClass, "font-mono")} type="url" value={f.url} onChange={(e) => setForm({ url: e.target.value })} placeholder="https://mcp.example.com/mcp" spellCheck={false} autoCapitalize="off" data-testid="connector-url" />
        </FormField>
      ) : (
        <>
          <FormField id={fid("command")} label="Command" hint="It runs next to each session that gets it (on an agent's runner too), with only the basics of the environment plus the vars below.">
            <input id={fid("command")} className={cx(inputClass, "font-mono")} value={f.command} onChange={(e) => setForm({ command: e.target.value })} placeholder="npx" spellCheck={false} autoCapitalize="off" data-testid="connector-command" />
          </FormField>
          <div className="grid gap-3 @min-[30rem]:grid-cols-2">
            <FormField id={fid("args")} label="Arguments" hint="One per line.">
              <textarea id={fid("args")} className={cx(inputClass, "min-h-20 font-mono")} value={f.args} onChange={(e) => setForm({ args: e.target.value })} placeholder={"-y\n@example/mcp-server"} spellCheck={false} autoCapitalize="off" />
            </FormField>
            <FormField id={fid("env")} label="Env vars" hint="NAME=value per line, for values that aren't secret. Secret ones go below.">
              <textarea id={fid("env")} className={cx(inputClass, "min-h-20 font-mono")} value={f.env} onChange={(e) => setForm({ env: e.target.value })} placeholder="LOG_LEVEL=warn" spellCheck={false} autoCapitalize="off" />
            </FormField>
          </div>
        </>
      )}

      <FormField id={fid("auth")} label="Signs in with">
        <Select id={fid("auth")} className="w-full @min-[30rem]:w-72" value={f.auth} onChange={(e) => setForm({ auth: e.target.value as ConnectorAuth })} data-testid="connector-auth">
          {auths.map((a) => (
            <option key={a} value={a}>
              {a === "token" ? (remote ? "A token or API key (header)" : "A token or API key (env var)") : a === "env" ? "Secret env vars only" : "Nothing"}
            </option>
          ))}
        </Select>
      </FormField>
      {remote && f.auth === "token" && <p className="text-xs text-zinc-500">Box Yard doesn't run OAuth sign-ins: paste an API key or a token the server's own site gives you.</p>}
      {moved && (c?.secrets.length ?? 0) > 0 && <p className="text-xs text-amber-300">This change sends it somewhere else, so Save forgets its saved secrets: add them again.</p>}

      {!remote && f.auth === "token" && (
        <FormField id={fid("tokenEnv")} label="Token env var" hint="The env var the command reads its token from.">
          <input id={fid("tokenEnv")} className={cx(inputClass, "font-mono")} value={f.tokenEnv} onChange={(e) => setForm({ tokenEnv: e.target.value })} placeholder="API_TOKEN" spellCheck={false} autoCapitalize="characters" />
        </FormField>
      )}
      {remote && f.auth === "token" && (
        <div className="grid gap-3 @min-[30rem]:grid-cols-2">
          <FormField id={fid("headerName")} label="Header">
            <input id={fid("headerName")} className={cx(inputClass, "font-mono")} value={f.headerName} onChange={(e) => setForm({ headerName: e.target.value })} spellCheck={false} />
          </FormField>
          <FormField id={fid("headerPrefix")} label="Before the token" hint={'"Bearer " for most servers; empty for a bare key.'}>
            <input id={fid("headerPrefix")} className={cx(inputClass, "font-mono")} value={f.headerPrefix} onChange={(e) => setForm({ headerPrefix: e.target.value })} spellCheck={false} />
          </FormField>
        </div>
      )}
      {f.auth === "token" && (
        <SecretField
          id={fid("token")}
          label="Token"
          hint="Saved encrypted on this server. It never comes back to the browser: only its fingerprint shows."
          saved={c?.secrets.find((s) => s.name === "token") ?? null}
          removing={!!edit.removeToken}
          onRemove={(on) => set("removeToken", on ? true : undefined)}
          value={edit.token ?? ""}
          onChange={(v) => set("token", v.trim() ? v : undefined)}
          placeholder={has("token") ? "Paste a token to replace it" : "Paste the token or API key"}
          testId="connector-token"
        />
      )}
      {!remote && <EnvSecretFields fid={fid} c={c} edit={edit} onEdit={onEdit} />}

      <ScopeFields fid={fid} f={f} setForm={setForm} projects={projects} statusOnly={statusOnly} />

      <SettingsField label="On" keywords="enabled disable connector">
        <label className="flex min-h-11 items-center gap-2 text-sm text-zinc-300">
          <input type="checkbox" checked={f.enabled} onChange={(e) => setForm({ enabled: e.target.checked })} data-testid="connector-enabled" />
          On: the sessions above get it (off keeps its secrets, but no session gets it)
        </label>
      </SettingsField>

      {c && (
        <div className="flex flex-wrap gap-2 border-t border-zinc-800/80 pt-3">
          <Button type="button" size="sm" variant="danger" onClick={() => onEdit(() => ({ remove: true }))} data-testid="connector-remove">
            <Trash2 className="h-3.5 w-3.5" /> Remove server
          </Button>
        </div>
      )}
    </div>
  )
}

function EnvSecretFields({ fid, c, edit, onEdit }: { fid: (k: string) => string; c: Connector | null; edit: ConnectorEdit; onEdit: (fn: (prev: ConnectorEdit) => ConnectorEdit) => void }) {
  const saved = c?.secrets.filter((s) => s.name.startsWith("env:")) ?? []
  const removing = edit.removeEnv ?? []
  const toggle = (name: string) =>
    onEdit((prev) => {
      const list = prev.removeEnv ?? []
      const next = list.includes(name) ? list.filter((n) => n !== name) : [...list, name]
      return put(prev, "removeEnv", next.length ? next : undefined, null)
    })
  const setPair = (p: { name: string; value: string }) => onEdit((prev) => put(prev, "envSecret", p.name.trim() || p.value.trim() ? p : undefined, null))
  return (
    <FormField id={fid("envSecret")} label="Secret env vars" hint="An API key the command reads from its env. Saved encrypted; sessions get it as a reference, never in a file.">
      {saved.map((s) => {
        const name = s.name.slice(4)
        return (
          <div key={s.name} className={cx("flex min-h-11 items-center gap-2 rounded-lg border px-3 text-xs sm:min-h-9", removing.includes(name) ? "border-red-500/30 bg-red-500/10 text-red-200 line-through" : "border-zinc-800 bg-zinc-900 text-zinc-300")}>
            <KeyRound className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
            <span className="min-w-0 flex-1 truncate">
              <code className="font-mono">{name}</code> · <code className="font-mono text-zinc-500">{s.fingerprint}</code>
              {!s.readable && <span className="text-red-300"> · can't be read: save it again</span>}
            </span>
            <Button type="button" size="sm" variant="ghost" onClick={() => toggle(name)}>
              {removing.includes(name) ? "Keep" : "Remove"}
            </Button>
          </div>
        )
      })}
      <div className="grid gap-2 @min-[30rem]:grid-cols-[12rem_minmax(0,1fr)]">
        <input className={cx(inputClass, "font-mono")} value={edit.envSecret?.name ?? ""} onChange={(e) => setPair({ name: e.target.value, value: edit.envSecret?.value ?? "" })} placeholder="API_KEY" aria-label="Secret env var name" spellCheck={false} autoCapitalize="characters" {...NO_AUTOFILL} data-testid="connector-env-name" />
        <SecretInput
          id={fid("envSecret")}
          className={cx(inputClass, "font-mono")}
          value={edit.envSecret?.value ?? ""}
          onChange={(e) => setPair({ name: edit.envSecret?.name ?? "", value: e.target.value })}
          placeholder={saved.length ? "Add or replace one" : "Its value"}
          aria-label="Secret env var value"
          data-testid="connector-env-value"
        />
      </div>
    </FormField>
  )
}

function SecretField({
  id,
  label,
  hint,
  saved,
  removing,
  onRemove,
  value,
  onChange,
  placeholder,
  testId,
}: {
  id: string
  label: string
  hint: string
  saved: { fingerprint: string; readable: boolean } | null
  removing: boolean
  onRemove: (on: boolean) => void
  value: string
  onChange: (v: string) => void
  placeholder: string
  testId: string
}) {
  return (
    <FormField id={id} label={label} hint={hint}>
      {saved && (
        <div className={cx("flex min-h-11 items-center gap-2 rounded-lg border px-3 text-xs sm:min-h-9", removing ? "border-red-500/30 bg-red-500/10 text-red-200 line-through" : "border-zinc-800 bg-zinc-900 text-zinc-300")}>
          <KeyRound className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
          <span className="min-w-0 flex-1 truncate">
            saved · <code className="font-mono">{saved.fingerprint}</code>
            {!saved.readable && <span className="text-red-300"> · can't be read: save it again</span>}
          </span>
          <Button type="button" size="sm" variant="ghost" onClick={() => onRemove(!removing)}>
            {removing ? "Keep" : "Remove"}
          </Button>
        </div>
      )}
      {!removing && <SecretInput id={id} className={cx(inputClass, "font-mono")} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={label} data-testid={testId} />}
    </FormField>
  )
}

const SESSION_HELP: Record<ConnectorSession, string> = {
  coordinator: "the chat that runs the yard: no shell, on this computer",
  captain: "each project's Captain",
  agent: "agents' turns on the runners below",
}

function ScopeFields({
  fid,
  f,
  setForm,
  projects,
  statusOnly,
}: {
  fid: (k: string) => string
  f: ConnectorForm
  setForm: (patch: Partial<ConnectorForm>) => void
  projects: Project[]
  statusOnly: Set<string>
}) {
  const projectWide = f.sessions.some((s) => s !== "coordinator")
  const sealedBlocked = f.sessions.includes("coordinator") && projectWide
  const remoteRunners = f.sessions.includes("agent") && f.runners.some((r) => r !== "local")
  // Only the runners the owner added (Settings › Plugins), plus any already ticked.
  const shownRunners = useRunners(...f.runners)
  return (
    <FormField id={fid("sessions")} label="Who gets it" hint="Start small: the Coordinator only. Captains, agents, other projects and remote runners are each a choice you make.">
      <div id={fid("sessions")} className="flex flex-col gap-1">
        {CONNECTOR_SESSIONS.map((s) => (
          <label key={s} className="flex min-h-11 items-start gap-2 text-sm text-zinc-300">
            <input
              type="checkbox"
              className="mt-1"
              checked={f.sessions.includes(s)}
              onChange={(e) => setForm({ sessions: CONNECTOR_SESSIONS.filter((x) => (x === s ? e.target.checked : f.sessions.includes(x))) })}
              data-testid={`connector-session-${s}`}
            />
            <span>
              {CONNECTOR_SESSION_LABEL[s]} <span className="text-xs text-zinc-500">· {SESSION_HELP[s]}</span>
            </span>
          </label>
        ))}
      </div>
      {projectWide && (
        <div className="mt-2 space-y-1 rounded-lg border border-zinc-800 p-3">
          <p className="text-xs font-medium text-zinc-400">Projects (their Captains and agents)</p>
          <label className="flex min-h-11 items-center gap-2 text-sm text-zinc-300">
            <input type="radio" name={fid("projects-mode")} checked={f.projects === null} onChange={() => setForm({ projects: null })} />
            Every project
          </label>
          <label className="flex min-h-11 items-center gap-2 text-sm text-zinc-300">
            <input type="radio" name={fid("projects-mode")} checked={f.projects !== null} onChange={() => setForm({ projects: f.projects ?? [] })} data-testid="connector-projects-chosen" />
            Chosen projects
          </label>
          {f.projects !== null && (
            <div className="grid grid-cols-1 gap-x-4 pl-6 @min-[30rem]:grid-cols-2">
              {projects.map((p) => {
                const sealed = sealedBlocked && statusOnly.has(p.id)
                return (
                  <label key={p.id} className={cx("flex min-h-11 items-center gap-2 text-sm", sealed ? "text-zinc-500" : "text-zinc-300")} title={sealed ? "It shows the Coordinator status only, and the Coordinator gets this server too" : undefined}>
                    <input
                      type="checkbox"
                      disabled={sealed && !f.projects?.includes(p.id)}
                      checked={f.projects?.includes(p.id) ?? false}
                      onChange={(e) => setForm({ projects: e.target.checked ? [...(f.projects ?? []), p.id] : (f.projects ?? []).filter((x) => x !== p.id) })}
                    />
                    <span className="min-w-0 truncate">{p.name}</span>
                    {sealed && <span className="text-[11px] text-zinc-500">status only</span>}
                  </label>
                )
              })}
              {!projects.length && <p className="text-xs text-zinc-500">No projects yet.</p>}
            </div>
          )}
          {sealedBlocked && statusOnly.size > 0 && <p className="text-xs text-zinc-500">Projects that show the Coordinator status only never get an MCP server the Coordinator uses: it would carry their content to it.</p>}
        </div>
      )}
      {f.sessions.includes("agent") && (
        <div className="mt-2 space-y-1 rounded-lg border border-zinc-800 p-3">
          <p className="text-xs font-medium text-zinc-400">Agents on</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {shownRunners.map((r) => (
              <label key={r} className="flex min-h-11 items-center gap-2 text-sm text-zinc-300">
                <input
                  type="checkbox"
                  checked={f.runners.includes(r)}
                  onChange={(e) => setForm({ runners: RUNNERS.filter((x) => (x === r ? e.target.checked : f.runners.includes(x))) })}
                  data-testid={`connector-runner-${r}`}
                />
                {RUNNER_LABEL[r]}
              </label>
            ))}
          </div>
          {remoteRunners && <p className="text-xs text-amber-300/90">Elsewhere than this computer, a turn's token sits in its task folder, where any agent on that machine can read it. On Upstash boxes, projects with these servers get boxes of their own.</p>}
        </div>
      )}
    </FormField>
  )
}

// ------------------------------------------------------------------ bits

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-zinc-500">{label}</dt>
      <dd className="min-w-0 text-zinc-300 wrap-anywhere">{children}</dd>
    </>
  )
}

const Muted = ({ children }: { children: ReactNode }) => <span className="text-zinc-500">{children}</span>

function FormField({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <SettingsField label={label} className="space-y-1.5">
      <label htmlFor={id} className="block text-xs font-medium tracking-wide text-zinc-400 uppercase">
        <SearchHighlight text={label} />
      </label>
      {children}
      {hint && (
        <p className="text-xs leading-relaxed text-zinc-500">
          <SearchHighlight text={hint} />
        </p>
      )}
    </SettingsField>
  )
}
