import Database from "better-sqlite3"
import fs from "node:fs"
import path from "node:path"

export type DB = Database.Database

/**
 * Migrations run in order, once each. Never edit a shipped migration; add a new one.
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    repo TEXT,
    base_branch TEXT NOT NULL DEFAULT 'main',
    env_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX projects_name ON projects(name COLLATE NOCASE);

  CREATE TABLE project_notes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    author TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX project_notes_project ON project_notes(project_id, created_at);

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL,
    box_id TEXT,
    session_id TEXT NOT NULL,
    session_started INTEGER NOT NULL DEFAULT 0,
    branch TEXT,
    pr_url TEXT,
    previews_json TEXT NOT NULL DEFAULT '[]',
    question TEXT,
    summary TEXT,
    error TEXT,
    turn_count INTEGER NOT NULL DEFAULT 0,
    port_base INTEGER,
    event_cursor TEXT,
    current_turn_id TEXT,
    turn_flags_json TEXT NOT NULL DEFAULT '{}',
    env_json TEXT NOT NULL DEFAULT '{}',
    archive_path TEXT,
    last_archived_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL
  );
  CREATE INDEX tasks_project ON tasks(project_id, created_at);
  CREATE INDEX tasks_status ON tasks(status);

  CREATE TABLE task_inputs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX task_inputs_task ON task_inputs(task_id, created_at);

  CREATE TABLE task_messages (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    meta_json TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX task_messages_task ON task_messages(task_id, created_at);

  CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    meta_json TEXT,
    seen_by_orchestrator INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX chat_messages_created ON chat_messages(created_at);

  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    path TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE boxes (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
  );

  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE schedules (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    cron TEXT NOT NULL,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    prompt TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    catch_up TEXT NOT NULL DEFAULT 'once',
    allow_overlap INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER,
    last_run_at INTEGER,
    last_task_id TEXT,
    last_skip_reason TEXT,
    run_count INTEGER NOT NULL DEFAULT 0,
    qstash_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX schedules_due ON schedules(enabled, next_run_at);

  ALTER TABLE tasks ADD COLUMN schedule_id TEXT;
  CREATE INDEX tasks_schedule ON tasks(schedule_id, created_at);
  `,
  // Files attached to a queued input, as a JSON array of upload ids.
  `
  ALTER TABLE task_inputs ADD COLUMN attachments TEXT;
  `,
  `
  -- Schedules can target the orchestrator chat instead of a project, so project_id becomes nullable.
  CREATE TABLE schedules_new (
    id TEXT PRIMARY KEY,
    target TEXT NOT NULL DEFAULT 'project',
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    cron TEXT NOT NULL,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    prompt TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    catch_up TEXT NOT NULL DEFAULT 'once',
    allow_overlap INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER,
    last_run_at INTEGER,
    last_task_id TEXT,
    last_skip_reason TEXT,
    run_count INTEGER NOT NULL DEFAULT 0,
    qstash_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  INSERT INTO schedules_new (id, target, project_id, name, cron, timezone, prompt, enabled, catch_up, allow_overlap, next_run_at, last_run_at, last_task_id, last_skip_reason, run_count, qstash_id, created_at, updated_at)
    SELECT id, 'project', project_id, name, cron, timezone, prompt, enabled, catch_up, allow_overlap, next_run_at, last_run_at, last_task_id, last_skip_reason, run_count, qstash_id, created_at, updated_at FROM schedules;
  DROP TABLE schedules;
  ALTER TABLE schedules_new RENAME TO schedules;
  CREATE INDEX schedules_due ON schedules(enabled, next_run_at);

  -- One row per orchestrator-schedule run: queued until the orchestrator is free, then running, then done or failed.
  CREATE TABLE schedule_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT 'scheduled',
    prompt TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    chat_message_id TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX schedule_runs_schedule ON schedule_runs(schedule_id, created_at);
  `,
  `
  ALTER TABLE tasks ADD COLUMN context_tokens INTEGER;
  ALTER TABLE tasks ADD COLUMN context_window INTEGER;
  ALTER TABLE tasks ADD COLUMN compact_pending INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN compacting INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN compact_prev_status TEXT;
  ALTER TABLE tasks ADD COLUMN effort TEXT;
  `,
  `
  -- Task finished / needs-you notifications for toasts and the sidebar's Recent list.
  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    project_name TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT,
    created_at INTEGER NOT NULL,
    read_at INTEGER
  );
  CREATE INDEX notifications_recent ON notifications(created_at);
  CREATE INDEX notifications_task ON notifications(task_id);
  `,
  `
  -- Live pull request state, polled from GitHub: open, draft, merged or closed (NULL until first checked).
  ALTER TABLE tasks ADD COLUMN pr_state TEXT;
  ALTER TABLE tasks ADD COLUMN pr_merged_at INTEGER;
  ALTER TABLE tasks ADD COLUMN pr_merged_by TEXT;
  `,
  `
  -- Per-task routing choice and per-turn ledger for cost attribution.
  ALTER TABLE tasks ADD COLUMN model TEXT;
  ALTER TABLE tasks ADD COLUMN routing_rule TEXT;
  ALTER TABLE tasks ADD COLUMN routing_reason TEXT;

  CREATE TABLE task_turns (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    turn_index INTEGER NOT NULL,
    model TEXT,
    effort TEXT,
    routing_rule TEXT,
    routing_reason TEXT,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    cost_usd REAL,
    error TEXT
  );
  CREATE INDEX task_turns_task ON task_turns(task_id, started_at);
  `,
  `
  -- Durable context snapshots written before orchestrator/task compactions.
  -- These rows intentionally do not cascade from tasks: compaction history must
  -- remain readable after a task or workspace archive is deleted.
  CREATE TABLE orchestrator_compactions (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    model TEXT NOT NULL,
    trigger TEXT NOT NULL,
    tokens_before INTEGER,
    tokens_after INTEGER,
    markdown_path TEXT NOT NULL,
    json_path TEXT NOT NULL,
    markdown TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX orchestrator_compactions_at ON orchestrator_compactions(at);

  CREATE TABLE orchestrator_compaction_tasks (
    compaction_id TEXT NOT NULL REFERENCES orchestrator_compactions(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    project_id TEXT NOT NULL,
    project_name TEXT NOT NULL,
    branch TEXT,
    pr_url TEXT,
    session_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    last_active_at INTEGER NOT NULL,
    PRIMARY KEY (compaction_id, task_id)
  );
  CREATE INDEX orchestrator_compaction_tasks_task ON orchestrator_compaction_tasks(task_id, compaction_id);

  CREATE TABLE task_compactions (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    status_before TEXT,
    status_after TEXT,
    tokens_before INTEGER,
    tokens_after INTEGER,
    summary TEXT NOT NULL,
    archive_path TEXT,
    archive_available INTEGER NOT NULL DEFAULT 0,
    archive_note TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX task_compactions_task ON task_compactions(task_id, at);
  CREATE INDEX task_compactions_session ON task_compactions(session_id, at);
  `,
  `
  -- Claude Code result usage and costs, one row per headless CLI run that reports usage.
  CREATE TABLE claude_usage (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    run_kind TEXT NOT NULL,
    task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    turn_id TEXT,
    session_id TEXT,
    model TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    raw_usage_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX claude_usage_task ON claude_usage(task_id, started_at);
  CREATE INDEX claude_usage_project ON claude_usage(project_id, started_at);
  CREATE INDEX claude_usage_started ON claude_usage(started_at);

  ALTER TABLE boxes ADD COLUMN size TEXT NOT NULL DEFAULT 'small';
  ALTER TABLE boxes ADD COLUMN keep_alive INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE boxes ADD COLUMN active_ms INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE boxes ADD COLUMN last_metered_at INTEGER;
  ALTER TABLE boxes ADD COLUMN disk_bytes INTEGER;
  ALTER TABLE boxes ADD COLUMN disk_updated_at INTEGER;
  ALTER TABLE boxes ADD COLUMN usage_source TEXT NOT NULL DEFAULT 'estimated';

  -- Periodic box cost ledger. It lets the Usage page answer today / 7d / 30d
  -- without trying to reconstruct historic active time from the current box row.
  CREATE TABLE box_usage_intervals (
    id TEXT PRIMARY KEY,
    box_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    size TEXT NOT NULL,
    keep_alive INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    active_ms INTEGER NOT NULL DEFAULT 0,
    uptime_ms INTEGER NOT NULL DEFAULT 0,
    disk_bytes INTEGER,
    source TEXT NOT NULL DEFAULT 'estimated'
  );
  CREATE INDEX box_usage_intervals_time ON box_usage_intervals(ended_at);
  CREATE INDEX box_usage_intervals_box ON box_usage_intervals(box_id, ended_at);
  `,
  `
  -- One durable transcript per project captain. Captains are lazily created from
  -- projects, so the table only stores their chat history and unread notices.
  CREATE TABLE captain_messages (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    meta_json TEXT,
    seen_by_captain INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX captain_messages_project ON captain_messages(project_id, created_at);
  CREATE INDEX captain_messages_unseen ON captain_messages(project_id, seen_by_captain);
  `,
  `
  -- The CLI's total_cost_usd is the session's running total: a resumed session starts
  -- from what its transcript saved, so summing it per run counted every earlier turn
  -- again. Keep what the CLI reported in reported_cost_usd and make cost_usd the
  -- run's own share (the step from the session's previous report).
  -- Spend also outlives its task or project now (ON DELETE SET NULL, not CASCADE).
  CREATE TABLE claude_usage_new (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    run_kind TEXT NOT NULL,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    turn_id TEXT,
    session_id TEXT,
    model TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    reported_cost_usd REAL NOT NULL DEFAULT 0,
    -- 1 when cost_usd is estimated from tokens: a resumed session's first logged run,
    -- whose report also carried spend from before Box Yard logged that session.
    cost_estimated INTEGER NOT NULL DEFAULT 0,
    raw_usage_json TEXT NOT NULL DEFAULT '{}'
  );
  INSERT INTO claude_usage_new
    (id, source, run_kind, task_id, project_id, turn_id, session_id, model, started_at, ended_at, duration_ms,
     input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens, total_tokens, cost_usd, reported_cost_usd, raw_usage_json)
    SELECT id, source, run_kind, task_id, project_id, turn_id, session_id, model, started_at, ended_at, duration_ms,
     input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens, total_tokens, cost_usd, cost_usd, raw_usage_json
    FROM claude_usage ORDER BY ended_at, rowid;
  DROP TABLE claude_usage;
  ALTER TABLE claude_usage_new RENAME TO claude_usage;
  CREATE INDEX claude_usage_task ON claude_usage(task_id, started_at);
  CREATE INDEX claude_usage_project ON claude_usage(project_id, started_at);
  CREATE INDEX claude_usage_started ON claude_usage(started_at);
  CREATE INDEX claude_usage_session ON claude_usage(session_id, ended_at);

  -- Older Captain rows were logged as orchestrator rows with a project id. Name them
  -- as Captain rows so they stay Captain spend if their project is deleted.
  UPDATE claude_usage SET source = 'captain' WHERE source = 'orchestrator' AND project_id IS NOT NULL;

  WITH steps AS (
    SELECT id, reported_cost_usd AS r,
      LAG(reported_cost_usd) OVER (PARTITION BY session_id ORDER BY ended_at, started_at, rowid) AS p
    FROM claude_usage WHERE session_id IS NOT NULL AND reported_cost_usd > 0
  )
  UPDATE claude_usage SET cost_usd = CASE WHEN steps.p IS NULL OR steps.r < steps.p THEN steps.r ELSE steps.r - steps.p END
  FROM steps WHERE steps.id = claude_usage.id;

  -- A session's first logged run still carries everything the session spent before
  -- usage was logged, when that run resumed an older session: the Coordinator's
  -- session, /compact and /context runs, and tasks that had turns before. Charge
  -- those runs their tokens at the model's rate from the exact rows instead.
  -- (Captain sessions started after usage logging, so their first runs are exact.)
  CREATE TEMP TABLE usage_firsts AS
    SELECT id FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY ended_at, started_at, rowid) AS n
      FROM claude_usage WHERE session_id IS NOT NULL AND reported_cost_usd > 0
    ) WHERE n = 1;
  CREATE TEMP TABLE usage_rates AS
    SELECT COALESCE(model, '') AS model, SUM(cost_usd) / SUM(total_tokens) AS rate
    FROM claude_usage WHERE total_tokens > 0 AND id NOT IN (SELECT id FROM usage_firsts)
    GROUP BY COALESCE(model, '') HAVING SUM(cost_usd) > 0;
  INSERT INTO usage_rates
    SELECT '*', SUM(cost_usd) / SUM(total_tokens) FROM claude_usage
    WHERE total_tokens > 0 AND id NOT IN (SELECT id FROM usage_firsts) HAVING SUM(cost_usd) > 0;
  UPDATE claude_usage SET cost_estimated = 1, cost_usd = MIN(cost_usd, total_tokens * COALESCE(
      (SELECT rate FROM usage_rates r WHERE r.model = COALESCE(claude_usage.model, '')),
      (SELECT rate FROM usage_rates r WHERE r.model = '*'), 0))
  WHERE id IN (SELECT id FROM usage_firsts)
    AND (run_kind != 'turn'
      OR (source = 'orchestrator' AND project_id IS NULL)
      OR (source = 'task' AND (SELECT COUNT(*) FROM task_turns tt WHERE tt.task_id = claude_usage.task_id AND tt.started_at < claude_usage.started_at) >= 2))
    AND (total_tokens = 0 OR EXISTS (SELECT 1 FROM usage_rates));
  DROP TABLE usage_firsts;
  DROP TABLE usage_rates;
  `,
  `
  -- What the agent reported about a run: 'noop' for a schedule run that found nothing to do (shared/quiet.ts).
  ALTER TABLE tasks ADD COLUMN outcome TEXT;
  `,
  `
  -- Low-disk handling: why a queued task is held back (e.g. waiting for disk cleanup on a box),
  -- and each box's free/total space from df, for placement and the Boxes page.
  ALTER TABLE tasks ADD COLUMN wait_reason TEXT;
  ALTER TABLE boxes ADD COLUMN disk_free_bytes INTEGER;
  ALTER TABLE boxes ADD COLUMN disk_total_bytes INTEGER;
  ALTER TABLE boxes ADD COLUMN disk_checked_at INTEGER;
  `,
  `
  -- "Merge PR" button: the pending merge request (JSON: prNumber, prUrl, requestedAt, deliveredAt, inputId).
  ALTER TABLE tasks ADD COLUMN merge_request_json TEXT;
  `,
  `
  -- Box resize: a project's preferred size for new boxes, and notifications about a box rather than a task
  -- (a resize the Coordinator or a Captain made), so task_id becomes optional.
  ALTER TABLE projects ADD COLUMN box_size TEXT;
  CREATE TABLE notifications_new (
    id TEXT PRIMARY KEY,
    task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    project_name TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT,
    created_at INTEGER NOT NULL,
    read_at INTEGER,
    box_id TEXT,
    href TEXT
  );
  INSERT INTO notifications_new (id, task_id, project_id, title, project_name, status, summary, created_at, read_at)
    SELECT id, task_id, project_id, title, project_name, status, summary, created_at, read_at FROM notifications;
  DROP TABLE notifications;
  ALTER TABLE notifications_new RENAME TO notifications;
  CREATE INDEX notifications_recent ON notifications(created_at);
  CREATE INDEX notifications_task ON notifications(task_id);
  `,
  `
  -- Hooks (shared/hooks.ts, server/hooks.ts): automations on task events. project_id NULL is a global
  -- (Coordinator) hook; otherwise the project's Captain owns it.
  CREATE TABLE hooks (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    trigger TEXT NOT NULL,
    filters_json TEXT NOT NULL DEFAULT '{}',
    action TEXT NOT NULL,
    task_title TEXT,
    prompt TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    allow_self_trigger INTEGER NOT NULL DEFAULT 0,
    max_fires_per_task INTEGER NOT NULL DEFAULT 3,
    template TEXT,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX hooks_project ON hooks(project_id, created_at);

  -- The audit log: every time a hook matched an event, what it sent and what happened. fire_key makes a
  -- fire happen once per (hook, task, event, head commit or turn).
  CREATE TABLE hook_runs (
    id TEXT PRIMARY KEY,
    hook_id TEXT REFERENCES hooks(id) ON DELETE SET NULL,
    hook_name TEXT NOT NULL,
    -- The hook's own scope when it ran (NULL: a global hook), so a Captain only reads its own hooks' runs.
    hook_project_id TEXT,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    task_title TEXT,
    event TEXT NOT NULL,
    fire_key TEXT NOT NULL,
    head_sha TEXT,
    action TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL,
    -- Set when a guard (loop, hook_cap, task_cap, rate_limit) held a fire back; a later event may still fire.
    guard TEXT,
    result TEXT NOT NULL,
    target_task_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX hook_runs_hook ON hook_runs(hook_id, task_id, event, fire_key);
  CREATE INDEX hook_runs_project ON hook_runs(project_id, created_at);
  CREATE INDEX hook_runs_created ON hook_runs(created_at);
  CREATE INDEX hook_runs_target ON hook_runs(target_task_id);

  -- Who started a task (cody, orchestrator, captain:<project>, schedule, hook:<hook>), for hook filters,
  -- and its PR's head commit and labels, for hook idempotency and label filters.
  ALTER TABLE tasks ADD COLUMN source TEXT;
  ALTER TABLE tasks ADD COLUMN pr_head_sha TEXT;
  ALTER TABLE tasks ADD COLUMN pr_labels_json TEXT;
  `,
  `
  -- Shared git objects: a project's own choice of partial-clone (blob:none) box mirrors. NULL uses Settings.
  ALTER TABLE projects ADD COLUMN partial_clone INTEGER;
  `,
  `
  -- Curated project notes (server/notes.ts): who last edited a note and when.
  ALTER TABLE project_notes ADD COLUMN updated_at INTEGER;
  ALTER TABLE project_notes ADD COLUMN updated_by TEXT;
  -- A project's own notes budget; NULL uses Settings' (notesMaxCount / notesMaxTokens).
  ALTER TABLE projects ADD COLUMN notes_max_count INTEGER;
  ALTER TABLE projects ADD COLUMN notes_max_tokens INTEGER;

  -- Notes agents suggest with suggest_note. They never reach a prompt by themselves: the project's Captain
  -- accepts one as a note, merges it into one, or rejects it in the notes retro after the task.
  CREATE TABLE note_suggestions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    task_title TEXT NOT NULL,
    content TEXT NOT NULL,
    why TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    note_id TEXT,
    resolved_by TEXT,
    reason TEXT,
    -- When a retro handed it to the Captain (each suggestion goes out once).
    retro_at INTEGER,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX note_suggestions_project ON note_suggestions(project_id, status, created_at);
  CREATE INDEX note_suggestions_task ON note_suggestions(task_id, status);
  `,
  `
  -- Git-first archives: a project's own choice of pushing at turn end (NULL uses Settings), each task's last push,
  -- and free space on a box's root disk (/tmp, HOME) when it isn't the workspace disk.
  ALTER TABLE projects ADD COLUMN push_at_turn_end INTEGER;
  ALTER TABLE tasks ADD COLUMN push_state_json TEXT;
  ALTER TABLE boxes ADD COLUMN root_free_bytes INTEGER;
  ALTER TABLE boxes ADD COLUMN root_total_bytes INTEGER;
  `,
  `
  -- The owner's project order (drag-to-reorder in the sidebar). Existing projects keep their creation order;
  -- new ones go last (Store.createProject).
  ALTER TABLE projects ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
  UPDATE projects SET sort_order = (
    SELECT COUNT(*) FROM projects AS p
    WHERE p.created_at < projects.created_at OR (p.created_at = projects.created_at AND p.rowid < projects.rowid)
  );
  `,  `
  -- Box history (server/boxHistory.ts): every box lifecycle event (created, resized, deleted, lost, cleanups, orphan
  -- sweeps) and who did it. Rows outlive the box they're about and are pruned by age and count, never backfilled.
  CREATE TABLE box_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    box_id TEXT NOT NULL,
    box_name TEXT,
    type TEXT NOT NULL,
    -- owner | coordinator | captain | scheduler | resize | resize-cleanup | janitor | orphan-sweep | provider
    actor TEXT NOT NULL,
    -- The Captain's project when actor = 'captain'.
    actor_project_id TEXT,
    reason TEXT,
    size TEXT,
    from_size TEXT,
    to_size TEXT,
    -- The other box of a resize migration: the new box on the old one's events, the old box on the new one's.
    related_box_id TEXT,
    resize_id TEXT,
    -- [{ "id", "name" }] of the projects on the box then, so names survive a deleted project.
    projects_json TEXT NOT NULL DEFAULT '[]',
    task_ids_json TEXT NOT NULL DEFAULT '[]',
    freed_bytes INTEGER,
    detail TEXT
  );
  CREATE INDEX box_events_at ON box_events(at);
  CREATE INDEX box_events_box ON box_events(box_id, at);
  `,
  `
  -- Memory-aware placement: each box's memory in use and load from its last probe (the df script), and a project's
  -- "heavy tasks" choice: NULL or 'off', 'one-per-box', 'whole-box'.
  ALTER TABLE boxes ADD COLUMN mem_used_bytes INTEGER;
  ALTER TABLE boxes ADD COLUMN mem_total_bytes INTEGER;
  ALTER TABLE boxes ADD COLUMN load_avg REAL;
  ALTER TABLE boxes ADD COLUMN cpu_count INTEGER;
  ALTER TABLE projects ADD COLUMN heavy_tasks TEXT;
  `,
  `
  -- Editable queued messages. status: queued (editable), delivering (claimed by the turn \`claim\` that is starting;
  -- locked), cancelled (deleted by the owner, kept a while for Undo). Edits, deletes and the delivery claim are
  -- compare-and-set on status (and version for edits). prefix goes before content in the agent's prompt only
  -- (a hook's label); message_json is the transcript line's meta, written when the message is delivered
  -- (NULL: no transcript line, e.g. agent and system messages).
  ALTER TABLE task_inputs ADD COLUMN status TEXT NOT NULL DEFAULT 'queued';
  ALTER TABLE task_inputs ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE task_inputs ADD COLUMN claim TEXT;
  ALTER TABLE task_inputs ADD COLUMN prefix TEXT NOT NULL DEFAULT '';
  ALTER TABLE task_inputs ADD COLUMN message_json TEXT;
  ALTER TABLE task_inputs ADD COLUMN updated_at INTEGER;
  `,
  `
  -- Size-aware placement: the box size a queued task waits for (its project's box size), shown with wait_reason.
  ALTER TABLE tasks ADD COLUMN wait_box_size TEXT;
  `,
  `
  -- A project's own choice of the box dependency cache (NULL uses Settings › Dependency cache).
  ALTER TABLE projects ADD COLUMN dep_cache INTEGER;
  `,
  `
  -- Where a project's agents run: NULL or 'box' in Upstash boxes, 'local' on the computer running Box Yard.
  ALTER TABLE projects ADD COLUMN runner TEXT;
  `,
  `
  -- A project's box snapshot (shared/snapshots.ts): new boxes for it start from this provider snapshot. NULL: cold.
  -- snapshot_size is the size of the box it was taken from; snapshot_provider the provider holding it.
  ALTER TABLE projects ADD COLUMN snapshot_id TEXT;
  ALTER TABLE projects ADD COLUMN snapshot_provider TEXT;
  ALTER TABLE projects ADD COLUMN snapshot_size TEXT;
  ALTER TABLE projects ADD COLUMN snapshot_box_id TEXT;
  ALTER TABLE projects ADD COLUMN snapshot_bytes INTEGER;
  ALTER TABLE projects ADD COLUMN snapshot_at INTEGER;
  `,
  `
  -- A task's own "Runs on" (shared/runner.ts): 'local' or 'box' wins over its project's runner for every turn. NULL: follow the project.
  ALTER TABLE tasks ADD COLUMN runs_on TEXT;
  `,
  `
  -- Per-project box settings, NULL to use the global one: agents_per_box (the most agents running at once on a box
  -- while one of this project's agents runs there, every project counted: the stricter of the box's limit and each
  -- running project's wins), tasks_per_box (the same for task folders on a box) and max_boxes (the most boxes its
  -- tasks use). agents_per_box replaces heavy_tasks: 'one-per-box' and 'whole-box' both become 1. heavy_tasks keeps
  -- its value (Store still reads it while agents_per_box is NULL) until the project's Agents per box is saved. Any
  -- other value (NULL, 'off', or one the app never wrote) read as 'off' before and stays NULL, the global one. The
  -- UPDATE only fills an unset agents_per_box, so running it again changes nothing.
  ALTER TABLE projects ADD COLUMN agents_per_box INTEGER;
  ALTER TABLE projects ADD COLUMN tasks_per_box INTEGER;
  ALTER TABLE projects ADD COLUMN max_boxes INTEGER;
  UPDATE projects SET agents_per_box = 1 WHERE heavy_tasks IN ('one-per-box', 'whole-box') AND agents_per_box IS NULL;
  `,
  `
  -- A GPU project's own cap on its RunPod pods together, $/hr (docs/runpod.md). NULL: Settings › RunPod GPU's
  -- per-project cap. 0: no per-project cap (the total cap still applies).
  ALTER TABLE projects ADD COLUMN gpu_max_hourly_usd REAL;
  `,
  `
  -- A GPU project's own machine for its new pods (docs/runpod.md): the GPU types to try in order (JSON array), the
  -- cloud ('SECURE' or 'COMMUNITY') and the least host RAM (GB) and vCPUs. NULL: Settings › RunPod GPU's.
  ALTER TABLE projects ADD COLUMN gpu_types_json TEXT;
  ALTER TABLE projects ADD COLUMN gpu_cloud TEXT;
  ALTER TABLE projects ADD COLUMN gpu_min_ram_gb INTEGER;
  ALTER TABLE projects ADD COLUMN gpu_min_vcpus INTEGER;
  `,
  `
  -- What started each turn (server/turnTrigger.ts): cody, coordinator, captain, hook, schedule, system or agent.
  -- An "agent" turn (only other agents' messages) is a quiet agent wake. NULL: turns from before this column.
  ALTER TABLE task_turns ADD COLUMN trigger TEXT;
  `,
  `
  -- Run alone on this computer (server/agentLimits.ts): 1 keeps every other agent off the local runner while one of
  -- the project's runs. Off (0) for every project, those with Agents per box 1 included: on this computer that limit
  -- now holds back only the project's own and other heavy agents.
  ALTER TABLE projects ADD COLUMN whole_machine INTEGER NOT NULL DEFAULT 0;
  -- The tasks a queued task's wait reason names as holding it back, [{"taskId","title"}] (Task.waitFor).
  ALTER TABLE tasks ADD COLUMN wait_for_json TEXT;
  `,
  `
  -- Where a task last ran once its box let it go (Task.placement.last): the place as JSON plus leftAt, so a resting,
  -- archived task still says "Upstash · pure-lobster · small · archived" after that box is gone.
  ALTER TABLE tasks ADD COLUMN last_place_json TEXT;
  `,
  `
  -- A Docker project's own image (Project.docker, shared/docker.ts): an image to run as it is, or a Dockerfile built
  -- on Box Yard's image. NULL: Settings › Docker's.
  ALTER TABLE projects ADD COLUMN docker_image TEXT;
  ALTER TABLE projects ADD COLUMN docker_dockerfile TEXT;
  `,
  `
  -- Box cost from measured CPU (Upstash bills active CPU core-hours, not wall-clock). The last cumulative counters
  -- read from the box's cgroup (cpu.stat usage_usec) and from the provider (Box.list total_cpu_ns and
  -- total_compute_cost_usd), and what they measured that isn't in box_usage_intervals yet. From here on
  -- box_usage_intervals.active_ms is CPU core-ms, and compute_usd is the provider's own figure for the interval.
  ALTER TABLE boxes ADD COLUMN cgroup_cpu_usec INTEGER;
  ALTER TABLE boxes ADD COLUMN provider_cpu_ns INTEGER;
  ALTER TABLE boxes ADD COLUMN provider_compute_usd REAL;
  ALTER TABLE boxes ADD COLUMN pending_cpu_ms REAL NOT NULL DEFAULT 0;
  ALTER TABLE boxes ADD COLUMN pending_compute_usd REAL NOT NULL DEFAULT 0;
  -- The part of active_ms whose price is fixed (intervals with compute_usd), and that price; the rest is priced with
  -- Settings' rates. Since the provider began pricing the box: its compute total, and the measured CPU's price.
  ALTER TABLE boxes ADD COLUMN priced_active_ms INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE boxes ADD COLUMN priced_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE boxes ADD COLUMN provider_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE boxes ADD COLUMN measured_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE box_usage_intervals ADD COLUMN compute_usd REAL;
  `,
  `
  -- The one-click fix a queued task's wait reason offers (Task.waitFix), e.g. raise-cloud-limit.
  ALTER TABLE tasks ADD COLUMN wait_fix TEXT;
  `,
  `
  -- How placement picked a task's box (Task.placement.now.how): a new box, another project's idle box reused, or a
  -- slot beside another project's tasks. Null for its project's own box; cleared when the task leaves the box.
  ALTER TABLE tasks ADD COLUMN placed_how TEXT;
  `,
  `
  -- Auto-sizing (shared/autoSize.ts): what each measured turn used on its Upstash box, read by the box probe while only
  -- its project's turns ran there, and whether the box's cgroup killed a process for memory meanwhile. 14 days kept.
  -- A deleted task's runs still count for its project.
  CREATE TABLE turn_peaks (
    turn_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    box_id TEXT NOT NULL,
    box_size TEXT NOT NULL,
    at INTEGER NOT NULL,
    mem_peak_bytes INTEGER,
    cpu_peak_cores REAL,
    cpu_busy_cores REAL,
    disk_peak_bytes INTEGER,
    oom INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX turn_peaks_project ON turn_peaks(project_id, at);
  `,
  `
  -- Side threads (server/sideThreads.ts): a question about a passage highlighted in the Coordinator chat (project_id
  -- NULL) or a project Captain's chat (that project). anchor_id is the chat message the passage is in; session_id the
  -- thread's own Claude session, forked from the chat's at that message (context 'fork') or started fresh from the
  -- last compaction summary (context 'summary'). started: that session exists, so later turns resume it.
  CREATE TABLE side_threads (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    anchor_id TEXT NOT NULL,
    quote TEXT NOT NULL,
    session_id TEXT NOT NULL,
    started INTEGER NOT NULL DEFAULT 0,
    context TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX side_threads_chat ON side_threads(project_id, created_at);
  CREATE TABLE side_thread_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES side_threads(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    meta_json TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX side_thread_messages_thread ON side_thread_messages(thread_id, created_at);
  `,
  `
  -- Project identities (shared/identities.ts, docs/identities.md): who acts for a project. The Default identity is
  -- Settings › Credentials, and every existing project starts on it, so nothing changes until Cody picks another.
  CREATE TABLE identities (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'slate',
    is_default INTEGER NOT NULL DEFAULT 0,
    github_login TEXT,
    github_id INTEGER,
    owners_json TEXT NOT NULL DEFAULT '[]',
    author_name TEXT,
    author_email TEXT,
    email_check TEXT,
    signing_json TEXT,
    claude_kind TEXT,
    runners_json TEXT,
    coordinator_sees TEXT NOT NULL DEFAULT 'everything',
    checked_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX identities_name ON identities(name COLLATE NOCASE);
  -- Its secrets, write-only: AES-256-GCM with a key that is never in this database (server/identity/secretBox.ts).
  -- kind: github_token (one per owner, '' for every owner), claude, signing_key.
  CREATE TABLE identity_secrets (
    identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    owner TEXT NOT NULL DEFAULT '',
    ciphertext TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    login TEXT,
    scopes_json TEXT,
    expires_at INTEGER,
    source TEXT NOT NULL DEFAULT 'pasted',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (identity_id, kind, owner)
  );
  INSERT INTO identities (id, name, color, is_default, created_at, updated_at)
    VALUES ('idn_default', 'Default', 'slate', 1, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
  ALTER TABLE projects ADD COLUMN identity_id TEXT NOT NULL DEFAULT 'idn_default';
  `,
  `
  -- Threaded replies (server/sideThreads.ts): kind 'reply' is a thread of replies to a whole chat message (one per
  -- message), shown as "N replies" under it; 'ask' is a question about a highlighted passage. resolved_at: Cody
  -- resolved it (folded away; a new message reopens it). seen_at: when Cody last had it open, so a later answer is unread.
  ALTER TABLE side_threads ADD COLUMN kind TEXT NOT NULL DEFAULT 'ask';
  ALTER TABLE side_threads ADD COLUMN resolved_at INTEGER;
  ALTER TABLE side_threads ADD COLUMN seen_at INTEGER;
  CREATE INDEX side_threads_anchor ON side_threads(anchor_id, kind);
  `,
  // External MCP connectors (docs/connectors.md): the connector rows hold no secret; tokens, keys and secret env vars
  // are in connector_secrets, encrypted with the secret key identities use (server/identity/secretBox.ts).
  `
  CREATE TABLE connectors (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    preset TEXT,
    kind TEXT NOT NULL,
    url TEXT,
    command TEXT,
    args_json TEXT NOT NULL DEFAULT '[]',
    env_json TEXT NOT NULL DEFAULT '{}',
    auth TEXT NOT NULL DEFAULT 'none',
    header_name TEXT,
    header_prefix TEXT,
    token_env TEXT,
    oauth_json TEXT,
    scope_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'untested',
    status_detail TEXT,
    test_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE connector_secrets (
    connector_id TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (connector_id, name)
  );
  `,
  `
  -- Per-turn timings (shared/turnTimings.ts): where each Coordinator, Captain and task run's time went, stage by
  -- stage, read off the CLI's stream-json plus server-side timestamps. 30 days kept. stages_json holds the reading's
  -- durations and token counts; steps_json each model step and tool call ([{k,name,at,ms}]).
  CREATE TABLE turn_timings (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    project_id TEXT,
    task_id TEXT,
    session_id TEXT,
    model TEXT,
    effort TEXT,
    trigger TEXT,
    resumed INTEGER NOT NULL DEFAULT 0,
    ok INTEGER NOT NULL DEFAULT 1,
    requested_at INTEGER,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    total_ms INTEGER NOT NULL,
    stages_json TEXT NOT NULL DEFAULT '{}',
    steps_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX turn_timings_ended ON turn_timings(ended_at);
  CREATE INDEX turn_timings_project ON turn_timings(project_id, ended_at);
  CREATE INDEX turn_timings_task ON turn_timings(task_id, ended_at);
  `,
  `
  -- Project colours and task icons (shared/projectColors.ts, shared/taskIcons.ts): NULL picks one from the
  -- project's name or the task's title.
  ALTER TABLE projects ADD COLUMN color TEXT;
  ALTER TABLE tasks ADD COLUMN icon TEXT;
  `,
  `
  -- The tasks one create_tasks call started share a batch id (TaskManager.createTasks), so the Coordinator's cards
  -- view can show a fan-out as one card. NULL: started on its own.
  ALTER TABLE tasks ADD COLUMN batch_id TEXT;
  `,
  `
  -- Task priority (shared/priority.ts): 'high' tasks are pulled from the queue before normal ones. NULL: normal.
  ALTER TABLE tasks ADD COLUMN priority TEXT;
  `,
  // Which CLI an agent runs on (shared/agentCli.ts, docs/codex.md): a project's choice for its new tasks (null:
  // Settings › Box agents), and the one each task started on (null on older rows: Claude Code).
  `
  ALTER TABLE projects ADD COLUMN agent_cli TEXT;
  ALTER TABLE tasks ADD COLUMN agent_cli TEXT;
  `,
  `
  -- Which GPU cloud a "Runs on: GPU" project's boxes come from (shared/gpu.ts): 'runpod' or 'vast'. NULL follows
  -- Settings › Vast.ai GPU › Use for GPU projects (RunPod unless that's on).
  ALTER TABLE projects ADD COLUMN gpu_provider TEXT;
  `,
  `
  -- SSH machines (shared/machines.ts, docs/machines.md): computers of the owner's that agents run on over SSH. The
  -- key is a reference (file:~/.ssh/<key>, agent, agent:<fingerprint>, default), never the key itself.
  CREATE TABLE machines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    host TEXT NOT NULL,
    user TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    key_ref TEXT NOT NULL,
    max_tasks INTEGER NOT NULL DEFAULT 1,
    labels_json TEXT NOT NULL DEFAULT '[]',
    dir TEXT NOT NULL DEFAULT '~/boxyard',
    enabled INTEGER NOT NULL DEFAULT 1,
    test_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- Which SSH machines a task (with its own runs_on) or a project (Runs on: SSH machine) runs on: a label or a
  -- machine's name. NULL: any machine.
  ALTER TABLE tasks ADD COLUMN machine_label TEXT;
  ALTER TABLE projects ADD COLUMN machine_label TEXT;
  `,
  `
  -- When a task's PR merges (server/mergeFollowUp.ts): a project's own "Close the issues it names" and "Done when its
  -- PR merges" (NULL: Settings), and a task that stays open when its PR merges (a long-running runner).
  ALTER TABLE projects ADD COLUMN close_issues_on_merge INTEGER;
  ALTER TABLE projects ADD COLUMN auto_done_on_merge INTEGER;
  ALTER TABLE tasks ADD COLUMN stay_open_on_merge INTEGER NOT NULL DEFAULT 0;
  -- Merged PRs whose named issues Box Yard still has to close; a row leaves once that's done (or given up), so a
  -- restart picks up where it stopped.
  CREATE TABLE pr_issue_closes (
    pr_url TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  `,
  `
  -- A project schedule can pin its own runner without changing its project's default.
  -- Existing schedules keep following their project.
  ALTER TABLE schedules ADD COLUMN runs_on TEXT CHECK (runs_on IN ('box', 'local', 'gpu', 'docker', 'ssh'));
  `,
  `
  -- Passive Coordinator FYIs from human direct messages. Keep only the latest bounded snippet per target;
  -- these rows never participate in the Coordinator's wake/queued-message queries.
  CREATE TABLE coordinator_direct_messages (
    target_key TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
    snippet TEXT CHECK (length(snippet) <= 200),
    message_count INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  -- A PR's details list the tasks that worked on it (server/prTasks.ts): its "Opened/Updated pull request" and Merge PR
  -- events, found without reading every transcript.
  CREATE INDEX task_messages_pr_events ON task_messages(created_at) WHERE role = 'event' AND json_extract(meta_json, '$.kind') IN ('pr', 'merge_requested');
  `,
  `
  -- A task's spend (Task.claudeCostUsd, claudeTokens) read from an index alone: the task list sums it for every task
  -- in one statement (Store.taskLookups). It extends claude_usage_task, so a task's runs still read in started_at order
  -- (a PR's last model, server/prTasks.ts).
  CREATE INDEX claude_usage_task_spend ON claude_usage(task_id, started_at, cost_usd, total_tokens);
  DROP INDEX claude_usage_task;
  `,
  `
  -- Box spend per box and 15-minute slot (Store.addBoxUsageSlots), so the Usage page and the cloud limits read a row
  -- a box per quarter hour instead of every 20-second meter interval. Each interval adds its share of every slot it
  -- overlaps: a box's cost is linear in time, so these are the parts boxCost prices (cpu_ms at Settings' rates,
  -- compute_usd as is, uptime_ms for keep-alive, disk_byte_ms for storage). started_at/ended_at are the part of the
  -- slot the intervals cover; disk_bytes is the latest nonzero disk size (at disk_at). Every UTC offset is a whole
  -- number of quarter hours, so local midnights and hours fall on slot edges.
  CREATE TABLE box_usage_slots (
    slot INTEGER NOT NULL,
    box_id TEXT NOT NULL,
    size TEXT NOT NULL,
    keep_alive INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    active_ms REAL NOT NULL,
    cpu_ms REAL NOT NULL,
    compute_usd REAL NOT NULL,
    uptime_ms REAL NOT NULL,
    disk_byte_ms REAL NOT NULL,
    max_disk_bytes INTEGER NOT NULL,
    disk_bytes INTEGER,
    disk_at INTEGER,
    source_rank INTEGER NOT NULL,
    PRIMARY KEY (slot, box_id, size, keep_alive)
  ) WITHOUT ROWID;
  -- The few intervals longer than a slot (a meter gap, e.g. while the server was down), for the ragged ends of a range.
  CREATE INDEX box_usage_intervals_long ON box_usage_intervals(ended_at) WHERE ended_at - started_at > 900000;

  WITH RECURSIVE piece(rid, slot, ended_at) AS (
    SELECT rowid, started_at - started_at % 900000, ended_at FROM box_usage_intervals WHERE ended_at > started_at
    UNION ALL
    SELECT rid, slot + 900000, ended_at FROM piece WHERE slot + 900000 < ended_at
  ),
  part AS (
    SELECT p.slot, i.box_id, i.size, i.keep_alive, i.active_ms, i.uptime_ms, i.disk_bytes, i.compute_usd, i.source,
      MAX(i.started_at, p.slot) AS s, MIN(i.ended_at, p.slot + 900000) AS e,
      (MIN(i.ended_at, p.slot + 900000) - MAX(i.started_at, p.slot)) * 1.0 / (i.ended_at - i.started_at) AS share
    FROM piece p JOIN box_usage_intervals i ON i.rowid = p.rid
  )
  INSERT INTO box_usage_slots (slot, box_id, size, keep_alive, started_at, ended_at, active_ms, cpu_ms, compute_usd, uptime_ms, disk_byte_ms, max_disk_bytes, source_rank)
  SELECT slot, box_id, size, keep_alive, MIN(s), MAX(e),
    TOTAL(active_ms * share),
    TOTAL(CASE WHEN compute_usd IS NULL THEN active_ms * share ELSE 0 END),
    TOTAL(COALESCE(compute_usd, 0) * share),
    TOTAL(uptime_ms * share),
    TOTAL(COALESCE(disk_bytes, 0) * 1.0 * uptime_ms * share),
    MAX(COALESCE(disk_bytes, 0)),
    MAX(CASE source WHEN 'actual' THEN 0 WHEN 'measured' THEN 1 ELSE 2 END)
  FROM part GROUP BY slot, box_id, size, keep_alive;

  WITH RECURSIVE piece(rid, slot, ended_at) AS (
    SELECT rowid, started_at - started_at % 900000, ended_at FROM box_usage_intervals WHERE ended_at > started_at AND disk_bytes > 0
    UNION ALL
    SELECT rid, slot + 900000, ended_at FROM piece WHERE slot + 900000 < ended_at
  ),
  latest AS (
    SELECT p.slot, i.box_id, i.size, i.keep_alive, MAX(MIN(i.ended_at, p.slot + 900000)) AS at, i.disk_bytes
    FROM piece p JOIN box_usage_intervals i ON i.rowid = p.rid GROUP BY p.slot, i.box_id, i.size, i.keep_alive
  )
  UPDATE box_usage_slots SET disk_bytes = latest.disk_bytes, disk_at = latest.at
  FROM latest WHERE latest.slot = box_usage_slots.slot AND latest.box_id = box_usage_slots.box_id
    AND latest.size = box_usage_slots.size AND latest.keep_alive = box_usage_slots.keep_alive;
  `,
  `
  -- Subscription limits per login (shared/loginLimits.ts): each window's last reading from a run's CLI output, kept
  -- per login (its id, never its value) and window. source, scope, kind, fingerprint and plan describe the login as of
  -- then; scope is where it's set: settings, identity:<id>, project:<id>, local or local:<machine>.
  CREATE TABLE login_limits (
    login_id TEXT NOT NULL,
    limit_window TEXT NOT NULL,
    harness TEXT NOT NULL CHECK (harness IN ('claude', 'codex')),
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    scope TEXT NOT NULL,
    fingerprint TEXT,
    plan TEXT,
    minutes INTEGER,
    used_pct REAL,
    resets_at INTEGER,
    status TEXT CHECK (status IN ('allowed', 'warning', 'rejected')),
    as_of INTEGER NOT NULL,
    PRIMARY KEY (login_id, limit_window)
  );
  `,
  `
  -- Agent logins (server/agentLogins.ts, docs/logins.md): the Claude and Codex subscription logins new work is spread
  -- across, round robin, after Settings › Credentials' own. The value is encrypted (SecretBox) and emptied when the
  -- login is removed; the row stays, so turns that ran on it still name it.
  CREATE TABLE agent_logins (
    id TEXT PRIMARY KEY,
    harness TEXT NOT NULL CHECK (harness IN ('claude', 'codex')),
    label TEXT NOT NULL,
    kind TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    last4 TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    removed_at INTEGER
  );
  CREATE UNIQUE INDEX agent_logins_account ON agent_logins(harness, fingerprint);
  -- Whether the rotation skips a login (signed out; at its limit until a time), its last Test, and what it was called
  -- when it was last used (Settings › Credentials' login has no row above).
  CREATE TABLE agent_login_status (
    login_id TEXT PRIMARY KEY,
    state TEXT NOT NULL DEFAULT 'ok',
    until INTEGER,
    reason TEXT,
    label TEXT,
    last4 TEXT,
    last_used_at INTEGER,
    check_json TEXT,
    updated_at INTEGER NOT NULL
  );
  -- Which login a task's (or the Coordinator's, or a Captain's) session runs on, so a resume can keep it.
  CREATE TABLE agent_login_holds (
    holder TEXT NOT NULL,
    harness TEXT NOT NULL,
    login_id TEXT NOT NULL,
    used_at INTEGER NOT NULL,
    PRIMARY KEY (holder, harness)
  );
  -- Which login a turn ran on (turn timings, usage by login).
  ALTER TABLE task_turns ADD COLUMN login_id TEXT;
  ALTER TABLE turn_timings ADD COLUMN login_id TEXT;
  ALTER TABLE claude_usage ADD COLUMN login_id TEXT;
  `,
  `
  -- Sub-tasks (server/subtasks.ts): a task an agent started with spawn_subtasks runs as a task of its own and reports back
  -- to the task that started it. root_task_id is the top of the tree (the task itself when it has no parent), depth is 0
  -- there; with_parent 1 runs it where its parent runs (runs_on "same"), sharing its parent's slot.
  ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
  ALTER TABLE tasks ADD COLUMN root_task_id TEXT;
  ALTER TABLE tasks ADD COLUMN subtask_depth INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN with_parent INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX tasks_parent ON tasks(parent_task_id) WHERE parent_task_id IS NOT NULL;
  `,
  `
  -- A project's own icon (server/projectIcons.ts): its file in <dataDir>/project-icons/<project id>/. NULL shows its
  -- coloured letter.
  ALTER TABLE projects ADD COLUMN icon TEXT;
  `,
  `
  -- Reopen (TaskManager.reopenTask): what a task was when Mark done closed it, to put it back. JSON {status, question,
  -- parent}: parent is the task it was closed with. NULL once it leaves done any other way (a message picks it up).
  ALTER TABLE tasks ADD COLUMN done_from_json TEXT;
  -- The merged PR a reopen kept open: Done when its PR merges doesn't move the task to done again for that same merge.
  ALTER TABLE tasks ADD COLUMN reopened_merged_pr TEXT;
  `,
  `
  -- What the task's workspace archive holds (TaskManager.archive): 'git' (git-first: its code is on origin), 'whole'
  -- (the whole folder, .git and all), 'partial' or 'thin'. A busy box's task moves off it with a fresh 'whole' one
  -- even when its turn-end push failed (moveBlock). NULL: from before this was kept.
  ALTER TABLE tasks ADD COLUMN archive_kind TEXT;
  `,
  `
  -- The icon its Captain shows (shared/captainIcons.ts): an id from the catalogue, never markup. NULL uses the default
  -- (the project's own image, then Settings › Captain icon).
  ALTER TABLE projects ADD COLUMN captain_icon TEXT;
  `,
  `
  -- A GPU task's own cloud and GPU ("@gpu:daytona:h100", shared/gpu.ts GpuPick), with its own runs_on 'gpu': the cloud
  -- ('runpod', 'vast' or 'daytona') over its project's and Settings' Default GPU cloud, and the GPU as that cloud
  -- spells it. NULL follows its project.
  ALTER TABLE tasks ADD COLUMN gpu_provider TEXT;
  ALTER TABLE tasks ADD COLUMN gpu_type TEXT;
  `,
  `
  -- The CLI's running token totals for the session (its result's modelUsage, summed over models), JSON
  -- {input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens}: what reported_cost_usd is to
  -- cost_usd. A run's tokens are the step from the session's previous report, so they count the compaction, subagent
  -- and sidechain calls its cost does. NULL: not reported, or logged before this was kept. Older rows can't be redone:
  -- they kept only the main loop's tokens.
  ALTER TABLE claude_usage ADD COLUMN reported_usage_json TEXT;
  `,
  `
  -- The box a task's turn ran on, so the Usage charts split each box's cost between the tasks it ran (server/usageLedger.ts).
  -- NULL for turns from before this column: those fall back to turn_peaks, then to the project a GPU or Docker box is named after.
  ALTER TABLE task_turns ADD COLUMN box_id TEXT;
  CREATE INDEX task_turns_box ON task_turns(box_id, started_at);
  `,
  `
  -- What changed under the Usage modal's ledger (server/usageLedgerCache.ts keeps each past day's part of it): every
  -- write to a table it reads, as the time span it touches, so only the days in that span are built again. 'run' is a
  -- Claude run (a: started_at, b: ended_at, ref: its session, whose other runs it may reprice); 'span' is box time or
  -- a turn's (b NULL: from a on). The cache reads and deletes them; maintain() trims them when nobody asks.
  CREATE TABLE usage_changes (
    -- Never reused once the log is emptied: the cache remembers the last id it read.
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    a INTEGER NOT NULL,
    b INTEGER,
    ref TEXT
  );
  CREATE TRIGGER usage_changes_run_insert AFTER INSERT ON claude_usage BEGIN
    INSERT INTO usage_changes (kind, a, b, ref) VALUES ('run', NEW.started_at, NEW.ended_at, NEW.session_id);
  END;
  CREATE TRIGGER usage_changes_run_update AFTER UPDATE ON claude_usage BEGIN
    INSERT INTO usage_changes (kind, a, b, ref) VALUES ('run', OLD.started_at, OLD.ended_at, OLD.session_id), ('run', NEW.started_at, NEW.ended_at, NEW.session_id);
  END;
  CREATE TRIGGER usage_changes_run_delete AFTER DELETE ON claude_usage BEGIN
    INSERT INTO usage_changes (kind, a, b, ref) VALUES ('run', OLD.started_at, OLD.ended_at, OLD.session_id);
  END;
  CREATE TRIGGER usage_changes_interval_insert AFTER INSERT ON box_usage_intervals BEGIN
    INSERT INTO usage_changes (kind, a, b) VALUES ('span', NEW.started_at, NEW.ended_at);
  END;
  CREATE TRIGGER usage_changes_interval_update AFTER UPDATE ON box_usage_intervals BEGIN
    INSERT INTO usage_changes (kind, a, b) VALUES ('span', OLD.started_at, OLD.ended_at), ('span', NEW.started_at, NEW.ended_at);
  END;
  CREATE TRIGGER usage_changes_interval_delete AFTER DELETE ON box_usage_intervals BEGIN
    INSERT INTO usage_changes (kind, a, b) VALUES ('span', OLD.started_at, OLD.ended_at);
  END;
  CREATE TRIGGER usage_changes_turn_insert AFTER INSERT ON task_turns BEGIN
    INSERT INTO usage_changes (kind, a, b) VALUES ('span', NEW.started_at, NEW.finished_at);
  END;
  CREATE TRIGGER usage_changes_turn_update AFTER UPDATE ON task_turns BEGIN
    INSERT INTO usage_changes (kind, a, b) VALUES ('span', OLD.started_at, OLD.finished_at), ('span', NEW.started_at, NEW.finished_at);
  END;
  CREATE TRIGGER usage_changes_turn_delete AFTER DELETE ON task_turns BEGIN
    INSERT INTO usage_changes (kind, a, b) VALUES ('span', OLD.started_at, OLD.finished_at);
  END;
  -- A turn's probe names its box only for turns that didn't record one.
  CREATE TRIGGER usage_changes_peak_insert AFTER INSERT ON turn_peaks BEGIN
    INSERT INTO usage_changes (kind, a, b) SELECT 'span', started_at, finished_at FROM task_turns WHERE id = NEW.turn_id AND box_id IS NULL;
  END;
  CREATE TRIGGER usage_changes_peak_update AFTER UPDATE ON turn_peaks BEGIN
    INSERT INTO usage_changes (kind, a, b) SELECT 'span', started_at, finished_at FROM task_turns WHERE id IN (OLD.turn_id, NEW.turn_id) AND box_id IS NULL;
  END;
  CREATE TRIGGER usage_changes_peak_delete AFTER DELETE ON turn_peaks BEGIN
    INSERT INTO usage_changes (kind, a, b) SELECT 'span', started_at, finished_at FROM task_turns WHERE id = OLD.turn_id AND box_id IS NULL;
  END;
  -- An unfinished turn runs to now while it's its task's current turn, and not at all after; a task's turns are its project's.
  CREATE TRIGGER usage_changes_task_update AFTER UPDATE OF current_turn_id, project_id ON tasks
  WHEN OLD.current_turn_id IS NOT NEW.current_turn_id OR OLD.project_id IS NOT NEW.project_id BEGIN
    INSERT INTO usage_changes (kind, a, b) SELECT 'span', started_at, NULL FROM task_turns
      WHERE id IN (OLD.current_turn_id, NEW.current_turn_id) AND finished_at IS NULL;
    INSERT INTO usage_changes (kind, a, b) SELECT 'span', MIN(started_at), NULL FROM task_turns
      WHERE task_id = NEW.id AND OLD.project_id IS NOT NEW.project_id HAVING COUNT(*) > 0;
  END;
  `,
  `
  -- Per-task machine choices from the @ picker. NULL follows project/provider settings.
  ALTER TABLE tasks ADD COLUMN box_size TEXT;
  ALTER TABLE tasks ADD COLUMN gpu_size TEXT;
  `,
  `
  -- Disposable, content-derived compaction excerpts. Originals stay in their existing tables/files.
  CREATE TABLE compaction_index (
    collection TEXT NOT NULL,
    ref TEXT NOT NULL,
    at INTEGER NOT NULL,
    ordinal INTEGER NOT NULL DEFAULT 0,
    backend TEXT NOT NULL,
    signature TEXT NOT NULL,
    date_source TEXT NOT NULL,
    title TEXT,
    description TEXT,
    summary TEXT,
    sampled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (collection, ref)
  );
  CREATE INDEX compaction_index_date ON compaction_index(collection, at DESC, ordinal DESC, ref DESC);
  CREATE TRIGGER compaction_index_coordinator_insert AFTER INSERT ON orchestrator_compactions BEGIN
    DELETE FROM compaction_index WHERE collection='coordinator' AND ref=NEW.id;
  END;
  CREATE TRIGGER compaction_index_task_insert AFTER INSERT ON task_compactions BEGIN
    DELETE FROM compaction_index WHERE collection='task:' || NEW.task_id AND ref=NEW.id;
  END;
  CREATE TRIGGER compaction_index_coordinator_update AFTER UPDATE OF markdown, at ON orchestrator_compactions BEGIN
    DELETE FROM compaction_index WHERE collection='coordinator' AND ref=OLD.id;
  END;
  CREATE TRIGGER compaction_index_task_update AFTER UPDATE OF summary, at, task_id ON task_compactions BEGIN
    DELETE FROM compaction_index WHERE collection='task:' || OLD.task_id AND ref=OLD.id;
  END;

  `,
  `
  -- Server-owned original physical environment, inherited by every descendant. Legacy rows are resolved
  -- conservatively from authoritative lineage/placement on use; NULL never grants a placement exemption.
  ALTER TABLE tasks ADD COLUMN environment_type TEXT CHECK (environment_type IN ('upstash', 'docker', 'local', 'ssh', 'runpod', 'vast', 'daytona'));
  CREATE TRIGGER tasks_environment_immutable BEFORE UPDATE OF environment_type ON tasks
  WHEN OLD.environment_type IS NOT NULL AND NEW.environment_type IS NOT OLD.environment_type BEGIN
    SELECT RAISE(ABORT, 'Task environment type is immutable');
  END;
  `,
  `
  -- Which agent CLI ran it (shared/agentCli.ts): a task can continue on another harness and a Captain can switch between
  -- Claude Code and Codex, so the cost breakdown (server/spendBreakdown.ts) names each run's own. NULL on older rows:
  -- read from the task's harness, or the model's name.
  ALTER TABLE claude_usage ADD COLUMN harness TEXT;
  `,
  `
  -- The owner's place for a task among its siblings in the sidebar (a project's tasks, or one task's sub-tasks), set by
  -- Store.orderTasks: lower is higher up. NULL (every older row, and every new task) is the automatic order.
  ALTER TABLE tasks ADD COLUMN sort_order INTEGER;
  `,
  `
  -- A Claude Code too old to know a task's model reports the 200k window it assumes for any unknown model, and the
  -- runner passed that on as the task's window. --autocompact is sized from the stored window (autocompactFlag), so a
  -- percent setting shrank to the 100k floor and a turn of screenshots and diffs compacted again and again. The runner
  -- no longer passes the guess on; forget the ones already stored, so the next turn isn't sized from one. A model whose
  -- window really is 200k reports it again at its next turn, and until then the flag is capped by the CLI at that window.
  UPDATE tasks SET context_window = NULL WHERE context_window = 200000 AND (agent_cli IS NULL OR agent_cli = 'claude');
  `,
  `
  -- A thread asked from inside another thread (a passage of the parent's messages, highlighted in its panel): the
  -- parent's id. It starts from the parent's conversation, the panel leads back to it, and it's deleted with it
  -- (SideThreads.delete). NULL on every thread asked from a chat or a task's transcript.
  ALTER TABLE side_threads ADD COLUMN parent_id TEXT;
  CREATE INDEX side_threads_parent ON side_threads(parent_id);
  `,
  `
  -- ask_user with several questions (shared/askQuestions.ts): JSON [{question, defaultAnswer, options}], the form the
  -- task page asks them with. It goes with the task's question (their text version) and is cleared with it
  -- (Store.updateTask). NULL: a plain question, or none.
  ALTER TABLE tasks ADD COLUMN questions_json TEXT;
  `,
  `
  -- New comments on a task's open PR since its owner last opened the PR from Box Yard (server/prComments.ts;
  -- shared/prComments.ts says what counts). pr_views: when each PR was last opened from a link in the app, by
  -- "owner/repo#number" in lower case (prViewKey), so every task and link of one PR shares it.
  -- tasks.pr_new_comments: the count as GitHub last answered; NULL until it has (or with the count turned off).
  CREATE TABLE pr_views (
    pr_key TEXT PRIMARY KEY,
    viewed_at INTEGER NOT NULL
  );
  ALTER TABLE tasks ADD COLUMN pr_new_comments INTEGER;
  `,
  // This fork's own, #78, for the Inbox questions feature it has since removed: nothing reads the table. It must stay,
  // here and unchanged: versions are positions in this list, and databases that ran it are numbered from it, so without
  // it (or with it moved) they would skip one of upstream's. New upstream migrations go at the end of the list.
  `
  -- Questions for Cody from a project's Captain (docs/specs/inbox-owner-questions.md, server/ownerQuestions.ts).
  -- state: waiting (a Captain asked, no Inbox item yet: the backup's clock runs, due_at), open (in the Inbox),
  -- answered, dismissed, grouped (a waiting row an ask_owner item took over: grouped_into), handled (a waiting row
  -- the Coordinator settled itself with send_to_captain or ask_captain).
  -- filed_by: coordinator (ask_owner), backup (Box Yard, after due_at), captain (a status-only project's Captain,
  -- filed straight away). NULL while waiting.
  -- questions_json: AskQuestion[] (shared/askQuestions.ts); NULL for a plain question (backup or captain filing),
  -- whose text is the Captain's own words.
  -- answers_json: {"answers": string[], "messageId": string | null}, the answer and the client's message id it came
  -- with (a retried send of the same answer gets the item back instead of a conflict).
  CREATE TABLE owner_questions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    state TEXT NOT NULL,
    filed_by TEXT,
    intro TEXT,
    questions_json TEXT,
    text TEXT NOT NULL,
    captain_text TEXT,
    captain_message_id TEXT,
    grouped_into TEXT,
    answers_json TEXT,
    due_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX owner_questions_open ON owner_questions(state, project_id);
  `,
  `
  -- The model a turn's CLI said it runs on (Claude Code's init line, Codex's thread, Cursor's init): the real model
  -- behind an alias ("opus" → "claude-opus-5-5") or a harness's own default. model stays what the turn asked for.
  -- NULL until the CLI says, and on every older turn (Task.turnModel then shows what it asked for).
  ALTER TABLE task_turns ADD COLUMN ran_model TEXT;
  `,
  `
  -- A turn on this computer that waits for its sub-tasks in wait_for_subtasks gives its slot to them meanwhile
  -- (TaskManager.parkForSubtasks), so a parent can't hold the slots its sub-tasks need. parked_turn_id: that turn
  -- while it waits (it holds no slot while it equals current_turn_id, so a value left from an ended turn never
  -- counts); park_wait_id: the runner's wait, named in the file that hands the slot back; parked_at: when it started
  -- waiting; park_resume 1: its wait is over and it asks for a slot back.
  ALTER TABLE tasks ADD COLUMN parked_turn_id TEXT;
  ALTER TABLE tasks ADD COLUMN park_wait_id TEXT;
  ALTER TABLE tasks ADD COLUMN parked_at INTEGER;
  ALTER TABLE tasks ADD COLUMN park_resume INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- The pull request a task reviews (shared/reviewPr.ts), never its own PR (pr_url): review_pr_url its canonical URL,
  -- review_pr_state its state as GitHub last said (NULL until asked), review_pr_head its head branch, which Box Yard
  -- never pushes to or takes the task's own PR from.
  ALTER TABLE tasks ADD COLUMN review_pr_url TEXT;
  ALTER TABLE tasks ADD COLUMN review_pr_state TEXT;
  ALTER TABLE tasks ADD COLUMN review_pr_head TEXT;
  `,
  `
  -- A thread's own harness, model and effort (server/sideThreads.ts threadPicks): NULL follows its chat (and Settings ›
  -- Quick questions). Changed in the thread's box, they apply from its next turn. session_cli: the CLI its session was
  -- made on, so a thread switched to another harness starts a new session (with its messages so far) instead of
  -- resuming one that CLI can't read. NULL on threads from before.
  ALTER TABLE side_threads ADD COLUMN harness TEXT;
  ALTER TABLE side_threads ADD COLUMN model TEXT;
  ALTER TABLE side_threads ADD COLUMN effort TEXT;
  ALTER TABLE side_threads ADD COLUMN session_cli TEXT;
  `,
  `
  -- Schedules are gone: recurring work is a hook with the "time" trigger (shared/hooks.ts). cron: its 5-field cron
  -- expression (shared/cron.ts), timezone: the IANA zone it's read in, next_run_at: when it fires next (NULL while it's
  -- off), moved forward by compare-and-set so a due time fires once. NULL on every other trigger.
  ALTER TABLE hooks ADD COLUMN cron TEXT;
  ALTER TABLE hooks ADD COLUMN timezone TEXT;
  ALTER TABLE hooks ADD COLUMN next_run_at INTEGER;
  CREATE INDEX hooks_due ON hooks(next_run_at) WHERE next_run_at IS NOT NULL;
  -- Hooks on the removed schedule.run_finished trigger, or that only watch tasks a schedule started, can't fire any
  -- more: they're turned off and renamed so their owner sees why (a schedule.run_finished one now reads task.finished).
  UPDATE hooks SET enabled = 0, trigger = 'task.finished', name = name || ' (schedule trigger removed)'
    WHERE trigger = 'schedule.run_finished';
  UPDATE hooks SET enabled = 0, name = name || ' (schedule filter removed)'
    WHERE EXISTS (SELECT 1 FROM json_each(hooks.filters_json, '$.sources') WHERE value = 'schedule');
  -- tasks.schedule_id stays (old tasks keep it), but nothing reads it.
  DROP TABLE IF EXISTS schedule_runs;
  DROP TABLE IF EXISTS schedules;
  `,
  `
  -- The side thread a run was for (server/sideThreads.ts): a thread's runs stay its chat's spend (source and project_id,
  -- so COORDINATOR_USAGE_WHERE / CAPTAIN_USAGE_WHERE are unchanged), and thread_id gives the thread its own breakdown
  -- (Store.threadSpend). Older thread runs are matched by their session: each thread's session is its own (a fork, a
  -- fresh one, or Codex's), though one switched to another harness had an earlier session that is no longer on its row.
  ALTER TABLE claude_usage ADD COLUMN thread_id TEXT;
  CREATE INDEX claude_usage_thread ON claude_usage(thread_id, started_at) WHERE thread_id IS NOT NULL;
  UPDATE claude_usage SET thread_id = (SELECT s.id FROM side_threads s WHERE s.session_id = claude_usage.session_id LIMIT 1)
    WHERE run_kind = 'thread' AND session_id IS NOT NULL;
  `,
]

export function openDb(dataDir: string, file = "box-yard.sqlite"): DB {
  fs.mkdirSync(dataDir, { recursive: true })
  const db = new Database(file === ":memory:" ? file : path.join(dataDir, file))
  db.pragma("journal_mode = WAL")
  db.pragma("synchronous = NORMAL")
  db.pragma("foreign_keys = ON")
  db.pragma("busy_timeout = 5000")
  migrate(db)
  return cacheStatements(db)
}

/** Compiled statements kept per connection; past this the least recently used goes (dynamic `IN (?, ?, …)` and `SET` lists). */
export const STATEMENT_CACHE_SIZE = 500

/** Statement methods that change it for good: on a shared statement they work on a fresh copy instead. */
const STATEMENT_MODES = ["pluck", "expand", "raw", "safeIntegers", "bind"] as const

/**
 * Make `db.prepare(sql)` hand back the statement it compiled for the same SQL before. better-sqlite3 compiles on every
 * prepare() and Store prepares on every call, so a busy server spent about a third of its event-loop time compiling
 * the same statements again (`SELECT * FROM tasks WHERE id = ?` takes ~40 µs to compile and ~7 µs to run).
 * A shared statement behaves like a fresh one: SQLite recompiles it after a schema change, one that is still being
 * iterated isn't handed out twice, and pluck/expand/raw/safeIntegers/bind return a fresh statement in that mode.
 */
export function cacheStatements(db: DB, max = STATEMENT_CACHE_SIZE): DB {
  const compile = db.prepare.bind(db)
  const cache = new Map<string, Database.Statement>()
  db.prepare = ((sql: string) => {
    const hit = cache.get(sql)
    if (hit && !hit.busy && db.open) {
      // Most recently used last, so eviction takes the coldest.
      cache.delete(sql)
      cache.set(sql, hit)
      return hit
    }
    const stmt = compile(sql)
    if (hit) return stmt // Busy: this caller gets its own.
    for (const mode of STATEMENT_MODES) {
      Object.defineProperty(stmt, mode, {
        value: (...args: unknown[]) => {
          const fresh = compile(sql) as unknown as Record<typeof mode, (...a: unknown[]) => unknown>
          return fresh[mode](...args)
        },
      })
    }
    cache.set(sql, stmt)
    if (cache.size > max) cache.delete(cache.keys().next().value!)
    return stmt
  }) as DB["prepare"]
  return db
}

/** Apply pending migrations, up to `upTo` of them (tests stop early to seed old-shaped rows). */
export function migrate(db: DB, upTo = MIGRATIONS.length) {
  db.exec("CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)")
  const row = db.prepare("SELECT MAX(version) AS v FROM _migrations").get() as { v: number | null }
  const current = row.v ?? 0
  for (let i = current; i < Math.min(upTo, MIGRATIONS.length); i++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[i]!)
      db.prepare("INSERT INTO _migrations (version, applied_at) VALUES (?, ?)").run(i + 1, Date.now())
    })()
  }
}

/** Flush the WAL into the main file so a disk snapshot captures everything. */
export function checkpoint(db: DB) {
  db.pragma("wal_checkpoint(TRUNCATE)")
}
