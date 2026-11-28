import { SYNCED_TABLES, UUID_SQL } from '../sync/tables.ts'
import type { DbLike } from './db-like.ts'

/**
 * A migration: its SQL, plus (for migrations that were first written on parallel review branches)
 * a check for whether its schema is already there. See migrate().
 */
interface Migration {
  sql: string
  /** True if this migration's tables/columns already exist in the database. */
  present?: (db: DbLike) => boolean
}

const hasTable = (db: DbLike, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined

const hasColumn = (db: DbLike, table: string, column: string): boolean =>
  db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column) !== undefined

// Append-only list of migrations. PRAGMA user_version records how many have run.
// Never edit a migration once it has shipped — add a new one.

/** Synced tables (sync/tables.ts) that migration 24 gives a uid. */
const SYNC_UID_TABLES = SYNCED_TABLES.map((t) => t.name)

const MIGRATIONS: (string | Migration)[] = [
  `
  CREATE TABLE tasks (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id     INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
    level         TEXT NOT NULL CHECK (level IN ('vision','project','milestone','task','microtask')),
    title         TEXT NOT NULL,
    description   TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','blocked','done')),
    deadline      TEXT,
    priority      TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
    sort_order    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    completed_at  TEXT
  );
  CREATE INDEX idx_tasks_parent   ON tasks(parent_id, sort_order);
  CREATE INDEX idx_tasks_deadline ON tasks(deadline) WHERE deadline IS NOT NULL;
  `,
  // 2: recurring tasks + completion log for their occurrences
  `
  ALTER TABLE tasks ADD COLUMN recurrence TEXT
    CHECK (recurrence IS NULL OR recurrence IN ('daily','weekdays','weekly'));
  CREATE TABLE task_completions (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id          INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    occurrence_date  TEXT,
    completed_at     TEXT NOT NULL
  );
  CREATE INDEX idx_completions_task ON task_completions(task_id, completed_at);
    `,
  // 3: assignee + 'review' status + append-only notes.
  // SQLite can't alter a CHECK constraint, so tasks is rebuilt (foreign keys are off while
  // migrations run — see migrate() — so dropping the old table doesn't cascade).
  `
  CREATE TABLE tasks_new (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id     INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
    level         TEXT NOT NULL CHECK (level IN ('vision','project','milestone','task','microtask')),
    title         TEXT NOT NULL,
    description   TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'todo'
                  CHECK (status IN ('todo','in_progress','blocked','review','done')),
    deadline      TEXT,
    priority      TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
    sort_order    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    completed_at  TEXT,
    recurrence    TEXT CHECK (recurrence IS NULL OR recurrence IN ('daily','weekdays','weekly')),
    assignee      TEXT NOT NULL DEFAULT 'me' CHECK (assignee IN ('me','claude-code','claude'))
  );
  INSERT INTO tasks_new (id, parent_id, level, title, description, status, deadline, priority,
                         sort_order, created_at, updated_at, completed_at, recurrence)
    SELECT id, parent_id, level, title, description, status, deadline, priority,
           sort_order, created_at, updated_at, completed_at, recurrence FROM tasks;
  DROP TABLE tasks;
  ALTER TABLE tasks_new RENAME TO tasks;
  CREATE INDEX idx_tasks_parent   ON tasks(parent_id, sort_order);
  CREATE INDEX idx_tasks_deadline ON tasks(deadline) WHERE deadline IS NOT NULL;
  CREATE INDEX idx_tasks_assignee ON tasks(assignee, status);

  CREATE TABLE task_notes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id     INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL,
    author      TEXT NOT NULL CHECK (author IN ('me','claude-code','claude')),
    text        TEXT NOT NULL CHECK (length(trim(text)) > 0)
  );
  CREATE INDEX idx_notes_task ON task_notes(task_id, id);
  -- Append-only: no edits; deletes only via the cascade when the item itself is deleted.
  CREATE TRIGGER task_notes_no_update BEFORE UPDATE ON task_notes
  BEGIN SELECT RAISE(ABORT, 'Notes are append-only'); END;
  CREATE TRIGGER task_notes_no_delete BEFORE DELETE ON task_notes
  WHEN EXISTS (SELECT 1 FROM tasks WHERE id = OLD.task_id)
  BEGIN SELECT RAISE(ABORT, 'Notes are append-only'); END;
  `,
  // 4: local git repo of a project, so /next-task can find "this repo's" work.
  `
  ALTER TABLE tasks ADD COLUMN repo_path TEXT;
  `,
  // 5: state of the /work-queue runner (a single row, id = 1).
  `
  CREATE TABLE queue_state (
    id               INTEGER PRIMARY KEY CHECK (id = 1),
    status           TEXT NOT NULL DEFAULT 'stopped'
                     CHECK (status IN ('running','idle','paused','stopped')),
    paused           INTEGER NOT NULL DEFAULT 0,
    current_task_id  INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    started_at       TEXT,
    ends_at          TEXT,
    heartbeat_at     TEXT,
    stopped_reason   TEXT,
    blocked_streak   INTEGER NOT NULL DEFAULT 0,
    updated_at       TEXT
  );
  INSERT INTO queue_state (id) VALUES (1);
  `,
  // Migrations 6, 7 and 8 were each written as "migration 6" on separate review branches (daily
  // minimums #142, AI asset library #63, Watch List #144) and renumbered when they were combined.
  // A database opened with one of those branches has user_version 6 and only that branch's schema,
  // so each of them is detected by its tables/columns (present) rather than by the version number.
  //
  // 6: daily-minimum goals on milestones/tasks ("Today's N").
  {
    present: (db) => hasColumn(db, 'tasks', 'daily_minimum') && hasColumn(db, 'tasks', 'finish_by'),
    sql: `
  ALTER TABLE tasks ADD COLUMN daily_minimum INTEGER
    CHECK (daily_minimum IS NULL OR daily_minimum > 0);
  ALTER TABLE tasks ADD COLUMN finish_by TEXT;
  `
  },
  // 7: AI asset library — scan roots, indexed media files, their tags, and small app settings.
  // Metadata lives here only; the asset files themselves are never written.
  {
    present: (db) => ['app_settings', 'asset_roots', 'assets', 'asset_tags'].every((n) => hasTable(db, n)),
    sql: `
  CREATE TABLE app_settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
  );
  CREATE TABLE asset_roots (
    path        TEXT PRIMARY KEY,
    created_at  TEXT NOT NULL
  );
  CREATE TABLE assets (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    path           TEXT NOT NULL UNIQUE,
    path_key       TEXT NOT NULL UNIQUE,
    root           TEXT NOT NULL,
    dir            TEXT NOT NULL,
    dir_key        TEXT NOT NULL,
    name           TEXT NOT NULL,
    ext            TEXT NOT NULL,
    kind           TEXT NOT NULL CHECK (kind IN ('image','video','audio')),
    size           INTEGER NOT NULL,
    mtime_ms       INTEGER NOT NULL,
    modified_at    TEXT NOT NULL,
    modified_date  TEXT NOT NULL,
    width          INTEGER,
    height         INTEGER,
    duration       REAL,
    prompt         TEXT NOT NULL DEFAULT '',
    prompt_source  TEXT CHECK (prompt_source IS NULL OR prompt_source IN ('manual','import')),
    imported_from  TEXT,
    tool           TEXT NOT NULL DEFAULT '',
    project_id     INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    notes          TEXT NOT NULL DEFAULT '',
    missing        INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );
  CREATE INDEX idx_assets_dir      ON assets(dir_key);
  CREATE INDEX idx_assets_modified ON assets(missing, mtime_ms);
  CREATE INDEX idx_assets_project  ON assets(project_id) WHERE project_id IS NOT NULL;
  CREATE TABLE asset_tags (
    asset_id  INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    tag       TEXT NOT NULL,
    PRIMARY KEY (asset_id, tag)
  ) WITHOUT ROWID;
  CREATE INDEX idx_asset_tags_tag ON asset_tags(tag);
  `
  },
  // 8: Watch List — followed YouTube channels and the videos seen in their feeds.
  // Seeds Based Camp (Malcolm & Simone Collins). added_at = now, so its existing videos count as
  // already seen on the first check and only newer ones show up.
  {
    present: (db) => hasTable(db, 'watch_channels') && hasTable(db, 'watch_videos'),
    sql: `
  CREATE TABLE watch_channels (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id       TEXT NOT NULL UNIQUE,
    title            TEXT NOT NULL,
    url              TEXT NOT NULL,
    hide_shorts      INTEGER NOT NULL DEFAULT 1,
    added_at         TEXT NOT NULL,
    last_checked_at  TEXT,
    last_error       TEXT
  );
  CREATE TABLE watch_videos (
    video_id       TEXT PRIMARY KEY,
    channel_id     TEXT NOT NULL REFERENCES watch_channels(channel_id) ON DELETE CASCADE,
    title          TEXT NOT NULL,
    description    TEXT NOT NULL DEFAULT '',
    url            TEXT NOT NULL,
    thumbnail_url  TEXT,
    published_at   TEXT NOT NULL,
    is_short       INTEGER NOT NULL DEFAULT 0,
    status         TEXT NOT NULL CHECK (status IN ('seen','unwatched','watched')),
    first_seen_at  TEXT NOT NULL,
    watched_at     TEXT
  );
  CREATE INDEX idx_watch_videos_status ON watch_videos(status, published_at);
  CREATE INDEX idx_watch_videos_channel ON watch_videos(channel_id);
  INSERT INTO watch_channels (channel_id, title, url, hide_shorts, added_at)
    VALUES ('UCKl1rNF6tE8waTadKDiYKmg', 'Based Camp with Simone & Malcolm Collins',
            'https://www.youtube.com/@SimoneandMalcolm', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  `
  },
  // Migrations 9-14 were written on parallel review branches as "migration 9" (#147 email, #151
  // Patreon, #163 countdowns, #164 Idea Vault, #165 time tracking) or 9 + 10 (#166 = Patreon +
  // summaries) and renumbered here by the second integration branch (Forge #170). Each has a
  // present() check, so a DB opened with any one of those branches upgrades cleanly (see migrate()).
  // 9: Email page — local cache of recent Gmail headers (no bodies, no credentials).
  {
    present: (db) => hasTable(db, 'email_messages') && hasTable(db, 'email_sync'),
    sql: `
  CREATE TABLE email_messages (
    msg_id           TEXT PRIMARY KEY,
    uid              INTEGER NOT NULL,
    thread_id        TEXT NOT NULL,
    from_name        TEXT NOT NULL DEFAULT '',
    from_address     TEXT NOT NULL DEFAULT '',
    subject          TEXT NOT NULL DEFAULT '',
    preview          TEXT NOT NULL DEFAULT '',
    date             TEXT NOT NULL,
    unread           INTEGER NOT NULL DEFAULT 0,
    starred          INTEGER NOT NULL DEFAULT 0,
    important        INTEGER NOT NULL DEFAULT 0,
    has_attachments  INTEGER NOT NULL DEFAULT 0,
    fetched_at       TEXT NOT NULL
  );
  CREATE INDEX idx_email_messages_date ON email_messages(date);
  CREATE TABLE email_category_messages (
    category  TEXT NOT NULL,
    msg_id    TEXT NOT NULL REFERENCES email_messages(msg_id) ON DELETE CASCADE,
    PRIMARY KEY (category, msg_id)
  ) WITHOUT ROWID;
  CREATE INDEX idx_email_category_messages_msg ON email_category_messages(msg_id);
  CREATE TABLE email_categories (
    category   TEXT PRIMARY KEY,
    unread     INTEGER NOT NULL DEFAULT 0,
    total      INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE email_sync (
    id               INTEGER PRIMARY KEY CHECK (id = 1),
    account_key      TEXT,
    mailbox          TEXT,
    uid_validity     TEXT,
    last_sync_at     TEXT,
    last_attempt_at  TEXT,
    last_error       TEXT
  );
  INSERT INTO email_sync (id) VALUES (1);
  `
  },
  // 10: Watch List — a Patreon feed per channel (the private RSS link itself is NOT stored here, only
  // in watch-secrets.json next to the DB) and Patreon episodes, matched to their YouTube versions.
  {
    present: (db) => hasColumn(db, 'watch_channels', 'patreon_added_at') && hasColumn(db, 'watch_videos', 'source'),
    sql: `
  ALTER TABLE watch_channels ADD COLUMN patreon_added_at TEXT;
  ALTER TABLE watch_channels ADD COLUMN patreon_last_checked_at TEXT;
  ALTER TABLE watch_channels ADD COLUMN patreon_last_error TEXT;
  ALTER TABLE watch_videos ADD COLUMN source TEXT NOT NULL DEFAULT 'youtube'
    CHECK (source IN ('youtube','patreon'));
  ALTER TABLE watch_videos ADD COLUMN media TEXT;
  ALTER TABLE watch_videos ADD COLUMN match_video_id TEXT;
  ALTER TABLE watch_videos ADD COLUMN match_sure INTEGER NOT NULL DEFAULT 0;
  `
  },
  // 11: Countdowns — launch trackers over one item of the tree, with an optional target date.
  // Seeds one for the "Go Public" project if there is one. Written while other branches are open,
  // so it carries a present() check too.
  {
    present: (db) => hasTable(db, 'countdowns'),
    sql: `
  CREATE TABLE countdowns (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    title        TEXT NOT NULL,
    root_id      INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    target_date  TEXT,
    sort_order   INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );
  CREATE INDEX idx_countdowns_root ON countdowns(root_id);
  INSERT INTO countdowns (title, root_id, target_date, sort_order, created_at, updated_at)
    SELECT 'Go Public', id, NULL, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM tasks WHERE level = 'project' AND lower(title) = 'go public' ORDER BY id LIMIT 1;
  `
  },
  // 12: Idea Vault — ideas that aren't tasks yet, their tags and images (stored as BLOBs).
  // Written while other review branches were open, so it is detected by its tables too.
  {
    present: (db) => ['ideas', 'idea_tags', 'idea_images'].every((n) => hasTable(db, n)),
    sql: `
  CREATE TABLE ideas (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    title       TEXT NOT NULL CHECK (length(trim(title)) > 0),
    body        TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'raw' CHECK (status IN ('raw','exploring','approved','parked')),
    project_id  INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    inbox       INTEGER NOT NULL DEFAULT 1,
    task_id     INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    added_by    TEXT NOT NULL DEFAULT 'me' CHECK (added_by IN ('me','claude-code','claude')),
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE INDEX idx_ideas_inbox   ON ideas(inbox, created_at);
  CREATE INDEX idx_ideas_project ON ideas(project_id) WHERE project_id IS NOT NULL;
  CREATE TABLE idea_tags (
    idea_id  INTEGER NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
    tag      TEXT NOT NULL,
    PRIMARY KEY (idea_id, tag)
  ) WITHOUT ROWID;
  CREATE INDEX idx_idea_tags_tag ON idea_tags(tag);
  CREATE TABLE idea_images (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    idea_id     INTEGER NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    mime        TEXT NOT NULL,
    data        BLOB NOT NULL,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX idx_idea_images_idea ON idea_images(idea_id, id);
  `
  },
  // 13: time tracking — timer runs, manual entries and imported Clockify history.
  // ended_at NULL = the running timer (at most one, enforced by the partial unique index).
  // task_id is SET NULL when the item is deleted so the hours stay in reports. import_* keep the
  // Clockify labels; import_key makes re-importing the same export a no-op.
  {
    present: (db) => hasTable(db, 'time_entries'),
    sql: `
  CREATE TABLE time_entries (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id         INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    started_at      TEXT NOT NULL,
    ended_at        TEXT,
    note            TEXT NOT NULL DEFAULT '',
    source          TEXT NOT NULL DEFAULT 'timer' CHECK (source IN ('timer','manual','clockify')),
    import_project  TEXT,
    import_client   TEXT,
    import_task     TEXT,
    import_key      TEXT UNIQUE,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    CHECK (ended_at IS NULL OR ended_at >= started_at)
  );
  CREATE INDEX idx_time_task    ON time_entries(task_id);
  CREATE INDEX idx_time_started ON time_entries(started_at);
  CREATE UNIQUE INDEX idx_time_running ON time_entries((ended_at IS NULL)) WHERE ended_at IS NULL;
  `
  },
  // 14: Watch List "Summarize" channels (Forge #166): a mode per channel, a summary per video, and
  // a log of every Anthropic API call's cost (kept even when the video/channel goes, for the
  // monthly cap). The API key itself is never stored here (Windows Credential Manager only).
  {
    present: (db) =>
      hasColumn(db, 'watch_channels', 'mode') && hasTable(db, 'watch_summaries') && hasTable(db, 'watch_api_usage'),
    sql: `
  ALTER TABLE watch_channels ADD COLUMN mode TEXT NOT NULL DEFAULT 'watch' CHECK (mode IN ('watch','summarize'));
  CREATE TABLE watch_summaries (
    video_id           TEXT PRIMARY KEY REFERENCES watch_videos(video_id) ON DELETE CASCADE,
    status             TEXT NOT NULL CHECK (status IN ('pending','done','no_transcript','failed')),
    attempts           INTEGER NOT NULL DEFAULT 0,
    next_attempt_at    TEXT,
    last_error         TEXT,
    tldr               TEXT,
    key_points         TEXT,
    moments            TEXT,
    duration_seconds   INTEGER,
    transcript_source  TEXT,
    model              TEXT,
    cost_usd           REAL NOT NULL DEFAULT 0,
    queued_at          TEXT NOT NULL,
    summarized_at      TEXT
  );
  CREATE INDEX idx_watch_summaries_status ON watch_summaries(status, next_attempt_at);
  CREATE TABLE watch_api_usage (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    at             TEXT NOT NULL,
    video_id       TEXT,
    model          TEXT NOT NULL,
    input_tokens   INTEGER NOT NULL,
    output_tokens  INTEGER NOT NULL,
    cost_usd       REAL NOT NULL
  );
  CREATE INDEX idx_watch_api_usage_at ON watch_api_usage(at);
  `
  },
  // 15: work types (Forge #178): an editable list (Clockify-style tags for the kind of work), a
  // default per item (projects set it for everything under them; milestones/tasks can override) and
  // an optional override per time entry. Deleting a work type clears it everywhere (SET NULL).
  {
    present: (db) =>
      hasTable(db, 'work_types') && hasColumn(db, 'tasks', 'work_type_id') && hasColumn(db, 'time_entries', 'work_type_id'),
    sql: `
  CREATE TABLE work_types (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) > 0),
    color       TEXT NOT NULL DEFAULT '#8b8d98',
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
  );
  INSERT INTO work_types (name, color, sort_order, created_at) VALUES
    ('Video editing', '#e5484d', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ('Website development', '#3e8ef7', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ('Game development', '#46a758', 2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ('Writing', '#f5a524', 3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ('Art/AI generation', '#a35bd6', 4, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ('Admin', '#8b8d98', 5, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ('Planning', '#12a594', 6, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  ALTER TABLE tasks ADD COLUMN work_type_id INTEGER REFERENCES work_types(id) ON DELETE SET NULL;
  ALTER TABLE time_entries ADD COLUMN work_type_id INTEGER REFERENCES work_types(id) ON DELETE SET NULL;
  `
  },
  // 16: time categories (Forge #182): Clockify client › project pairs (and ones typed into a
  // free-text timer) kept as categories instead of board tasks, optionally linked to an item so their
  // time rolls up there. Entries get a category, Clockify tags and the billable flag. Existing
  // Clockify entries get the category of their import_client / import_project.
  {
    present: (db) =>
      hasTable(db, 'time_categories') && hasColumn(db, 'time_entries', 'category_id') && hasColumn(db, 'time_entries', 'billable'),
    sql: `
  CREATE TABLE time_categories (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    client      TEXT NOT NULL DEFAULT '' COLLATE NOCASE,
    name        TEXT NOT NULL COLLATE NOCASE CHECK (length(trim(name)) > 0),
    task_id     INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    source      TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('clockify','manual')),
    created_at  TEXT NOT NULL,
    UNIQUE (client, name)
  );
  CREATE INDEX idx_time_categories_task ON time_categories(task_id);
  ALTER TABLE time_entries ADD COLUMN category_id INTEGER REFERENCES time_categories(id) ON DELETE SET NULL;
  ALTER TABLE time_entries ADD COLUMN tags TEXT NOT NULL DEFAULT '';
  ALTER TABLE time_entries ADD COLUMN billable INTEGER;
  CREATE INDEX idx_time_category ON time_entries(category_id);
  INSERT OR IGNORE INTO time_categories (client, name, source, created_at)
    SELECT DISTINCT trim(COALESCE(import_client, '')), trim(import_project), 'clockify', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM time_entries WHERE import_project IS NOT NULL AND length(trim(import_project)) > 0;
  UPDATE time_entries SET category_id = (
    SELECT c.id FROM time_categories c
    WHERE c.client = trim(COALESCE(time_entries.import_client, '')) AND c.name = trim(time_entries.import_project)
  ) WHERE import_project IS NOT NULL;
  `
  },
  // 17: Video Stats (Forge #180): YouTube videos with their public stats (YouTube Data API v3),
  // linked to a time category and/or an item for "time spent vs views", notes per video, and one
  // stats snapshot per video per local day for growth over time.
  {
    present: (db) => hasTable(db, 'video_stats') && hasTable(db, 'video_stats_history'),
    sql: `
  CREATE TABLE video_stats (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id          TEXT NOT NULL UNIQUE,
    title             TEXT NOT NULL DEFAULT '',
    channel_id        TEXT,
    channel_title     TEXT NOT NULL DEFAULT '',
    thumbnail_url     TEXT,
    published_at      TEXT,
    duration_seconds  INTEGER,
    views             INTEGER,
    likes             INTEGER,
    comments          INTEGER,
    stats_updated_at  TEXT,
    last_error        TEXT,
    category_id       INTEGER REFERENCES time_categories(id) ON DELETE SET NULL,
    task_id           INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    concept           TEXT NOT NULL DEFAULT '',
    thumbnail_idea    TEXT NOT NULL DEFAULT '',
    notes             TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  );
  CREATE INDEX idx_video_stats_category ON video_stats(category_id);
  CREATE INDEX idx_video_stats_task ON video_stats(task_id);
  CREATE TABLE video_stats_history (
    video_id    INTEGER NOT NULL REFERENCES video_stats(id) ON DELETE CASCADE,
    day         TEXT NOT NULL,
    fetched_at  TEXT NOT NULL,
    views       INTEGER,
    likes       INTEGER,
    comments    INTEGER,
    PRIMARY KEY (video_id, day)
  );
  `
  },
  // 18: Up Next (Forge #176; its branch's "migration 15"): a short, ordered focus list; position 0 = "Now".
  {
    present: (db) => hasTable(db, 'up_next'),
    sql: `
  CREATE TABLE up_next (
    task_id   INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    position  INTEGER NOT NULL,
    added_at  TEXT NOT NULL
  );
  `
  },
  // 19: /work-queue "shut down the PC when done" (Forge #183; its branch's "migration 15"): the switch, when the shutdown was
  // scheduled (null = not scheduled), and the last task the runner handled (for the note).
  // Written while other review branches are open, so it carries a present() check too.
  {
    present: (db) => hasColumn(db, 'queue_state', 'shutdown_when_done'),
    sql: `
  ALTER TABLE queue_state ADD COLUMN shutdown_when_done INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE queue_state ADD COLUMN shutdown_at TEXT;
  ALTER TABLE queue_state ADD COLUMN last_task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL;
  `
  },
  // 20: Watch List channels are removed softly (Forge #199): removed_at set = no longer followed, but
  // the channel row stays so its watched / read history (watch_videos rows, cascade) is kept.
  // Written while other review branches are open, so it carries a present() check too.
  {
    present: (db) => hasColumn(db, 'watch_channels', 'removed_at'),
    sql: `
  ALTER TABLE watch_channels ADD COLUMN removed_at TEXT;
  `
  },
  // 21: Watch List "Hot topics" (Forge #200): recent videos grouped into topics (one topic per
  // video at most), a topic's research briefing, and what each Anthropic API call was for.
  // Written while other review branches are open, so it carries a present() check too.
  {
    present: (db) =>
      hasTable(db, 'watch_topics') && hasTable(db, 'watch_topic_videos') && hasColumn(db, 'watch_api_usage', 'purpose'),
    sql: `
  CREATE TABLE watch_topics (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    title             TEXT NOT NULL,
    gist              TEXT NOT NULL DEFAULT '',
    kind              TEXT CHECK (kind IN ('world','fun')),
    status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','dismissed','muted')),
    hot_at            TEXT,
    research_status   TEXT NOT NULL DEFAULT 'none' CHECK (research_status IN ('none','pending','done','failed')),
    briefing          TEXT,
    sources           TEXT NOT NULL DEFAULT '[]',
    research_cost_usd REAL NOT NULL DEFAULT 0,
    research_error    TEXT,
    researched_at     TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    status_at         TEXT
  );
  CREATE INDEX idx_watch_topics_hot ON watch_topics(hot_at) WHERE hot_at IS NOT NULL;
  CREATE TABLE watch_topic_videos (
    video_id   TEXT PRIMARY KEY REFERENCES watch_videos(video_id) ON DELETE CASCADE,
    topic_id   INTEGER NOT NULL REFERENCES watch_topics(id) ON DELETE CASCADE,
    added_at   TEXT NOT NULL
  );
  CREATE INDEX idx_watch_topic_videos_topic ON watch_topic_videos(topic_id);
  ALTER TABLE watch_api_usage ADD COLUMN purpose TEXT NOT NULL DEFAULT 'summary';
  ALTER TABLE watch_api_usage ADD COLUMN topic_id INTEGER;
  ALTER TABLE watch_api_usage ADD COLUMN web_searches INTEGER NOT NULL DEFAULT 0;
  `
  },
  // 22: Health autopilot (Forge #202): exercises, routines, workout log, foods (+ USDA cache), recipes,
  // weekly menus, meal exceptions, weigh-ins, measurements. Seed data is inserted by HealthRepository.
  // Written while other review branches are open, so it carries a present() check.
  {
    present: (db) => hasTable(db, 'health_exercises'),
    sql: `
  CREATE TABLE health_exercises (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT NOT NULL UNIQUE COLLATE NOCASE,
    primary_muscles TEXT NOT NULL DEFAULT '',
    secondary_muscles TEXT NOT NULL DEFAULT '',
    heavy_compound  INTEGER NOT NULL DEFAULT 0,
    bodyweight      INTEGER NOT NULL DEFAULT 0,
    notes           TEXT NOT NULL DEFAULT '',
    created_at      TEXT NOT NULL
  );
  CREATE TABLE health_routines (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT NOT NULL UNIQUE COLLATE NOCASE,
    focus           TEXT NOT NULL DEFAULT '',
    muscles         TEXT NOT NULL DEFAULT '',
    region          TEXT NOT NULL DEFAULT 'full' CHECK (region IN ('upper','lower','full','core')),
    rotation_order  INTEGER,
    notes           TEXT NOT NULL DEFAULT '',
    created_at      TEXT NOT NULL
  );
  CREATE TABLE health_routine_exercises (
    routine_id   INTEGER NOT NULL REFERENCES health_routines(id) ON DELETE CASCADE,
    position     INTEGER NOT NULL,
    exercise_id  INTEGER NOT NULL REFERENCES health_exercises(id) ON DELETE CASCADE,
    scheme       TEXT NOT NULL CHECK (scheme IN ('rpt','rest_pause','straight','pyramid','timed')),
    ranges       TEXT NOT NULL,
    increment    REAL NOT NULL DEFAULT 5,
    notes        TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (routine_id, position)
  );
  CREATE TABLE health_workouts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    day         TEXT NOT NULL UNIQUE,
    routine_id  INTEGER REFERENCES health_routines(id) ON DELETE SET NULL,
    status      TEXT NOT NULL CHECK (status IN ('done','skipped')),
    note        TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE TABLE health_workout_sets (
    workout_id   INTEGER NOT NULL REFERENCES health_workouts(id) ON DELETE CASCADE,
    exercise_id  INTEGER NOT NULL REFERENCES health_exercises(id) ON DELETE CASCADE,
    sets         TEXT NOT NULL,
    PRIMARY KEY (workout_id, exercise_id)
  );
  CREATE TABLE health_foods (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
    aisle         TEXT NOT NULL DEFAULT 'other',
    unit_qty      REAL NOT NULL DEFAULT 1,
    unit          TEXT NOT NULL DEFAULT 'serving',
    grams         REAL,
    purchase_unit TEXT NOT NULL DEFAULT 'pack',
    servings_per_purchase REAL NOT NULL DEFAULT 1,
    pantry        INTEGER NOT NULL DEFAULT 0,
    nutrients     TEXT NOT NULL DEFAULT '{}',
    allergens     TEXT NOT NULL DEFAULT '',
    fdc_id        INTEGER,
    source        TEXT NOT NULL DEFAULT 'estimate' CHECK (source IN ('estimate','usda','manual')),
    updated_at    TEXT NOT NULL
  );
  CREATE TABLE health_usda_cache (
    key         TEXT PRIMARY KEY,
    json        TEXT NOT NULL,
    fetched_at  TEXT NOT NULL
  );
  CREATE TABLE health_recipes (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT NOT NULL UNIQUE COLLATE NOCASE,
    slot            TEXT NOT NULL CHECK (slot IN ('breakfast','lunch','dinner','snack')),
    prep            TEXT NOT NULL DEFAULT 'fresh' CHECK (prep IN ('batch','fresh')),
    ingredients     TEXT NOT NULL DEFAULT '[]',
    status          TEXT NOT NULL DEFAULT 'mine' CHECK (status IN ('mine','suggested','rejected')),
    tested          INTEGER NOT NULL DEFAULT 0,
    packable        INTEGER NOT NULL DEFAULT 1,
    active_minutes  INTEGER NOT NULL DEFAULT 0,
    total_minutes   INTEGER NOT NULL DEFAULT 0,
    fridge_days     INTEGER NOT NULL DEFAULT 4,
    freezer_ok      INTEGER NOT NULL DEFAULT 1,
    tips            TEXT NOT NULL DEFAULT '',
    created_at      TEXT NOT NULL
  );
  CREATE TABLE health_menus (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
    slots       TEXT NOT NULL,
    active      INTEGER NOT NULL DEFAULT 1,
    sort_order  INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE health_menu_weeks (
    week_start  TEXT PRIMARY KEY,
    menu_id     INTEGER REFERENCES health_menus(id) ON DELETE SET NULL,
    chosen_at   TEXT NOT NULL,
    reason      TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE health_meal_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    day         TEXT NOT NULL,
    slot        TEXT CHECK (slot IS NULL OR slot IN ('breakfast','snack1','lunch','snack2','dinner')),
    description TEXT NOT NULL,
    nutrients   TEXT NOT NULL DEFAULT '{}',
    created_at  TEXT NOT NULL
  );
  CREATE INDEX idx_health_meal_log_day ON health_meal_log(day);
  CREATE TABLE health_weighins (
    day         TEXT PRIMARY KEY,
    lb          REAL NOT NULL,
    source      TEXT NOT NULL DEFAULT 'app',
    created_at  TEXT NOT NULL
  );
  CREATE TABLE health_measurements (
    day         TEXT PRIMARY KEY,
    waist       REAL,
    chest       REAL,
    shoulders   REAL,
    arms        REAL,
    created_at  TEXT NOT NULL
  );
  `
  },
  // 23: Video Stats follows whole channels (Forge #209): followed channels (uploads imported, new ones
  // picked up daily), and per video whether it is a Short (NULL = unknown) and how it was added.
  // Written while other review branches may be open, so it carries a present() check.
  {
    present: (db) => hasTable(db, 'video_channels') && hasColumn(db, 'video_stats', 'is_short'),
    sql: `
  CREATE TABLE video_channels (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id           TEXT NOT NULL UNIQUE,
    title                TEXT NOT NULL DEFAULT '',
    group_name           TEXT NOT NULL DEFAULT '',
    url                  TEXT NOT NULL DEFAULT '',
    uploads_playlist_id  TEXT NOT NULL,
    hide_shorts          INTEGER NOT NULL DEFAULT 0,
    added_at             TEXT NOT NULL,
    last_synced_at       TEXT,
    last_error           TEXT
  );
  ALTER TABLE video_stats ADD COLUMN is_short INTEGER;
  ALTER TABLE video_stats ADD COLUMN source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','channel'));
  CREATE INDEX idx_video_stats_channel ON video_stats(channel_id);
  `
  },
  // 24: sync groundwork (Forge #299, docs/SYNC_PLAN.md): a uid on every synced table (tables.ts),
  // backfilled with random UUIDs; the outbox the triggers write to, the single sync_state row and the
  // conflicts log. The triggers themselves are installed by openDatabase() (sync/triggers.ts). Notes
  // stay append-only, except the one-time fill of a missing uid. Carries a present() check because
  // other review branches may be open.
  {
    present: (db) => hasTable(db, 'sync_outbox') && hasColumn(db, 'tasks', 'uid'),
    sql: `
${SYNC_UID_TABLES.map((t) => `  ALTER TABLE ${t} ADD COLUMN uid TEXT;`).join('\n')}
  DROP TRIGGER IF EXISTS task_notes_no_update;
  CREATE TRIGGER task_notes_no_update BEFORE UPDATE ON task_notes
  WHEN NOT (OLD.uid IS NULL AND NEW.uid IS NOT NULL AND OLD.id IS NEW.id AND OLD.task_id IS NEW.task_id
            AND OLD.created_at IS NEW.created_at AND OLD.author IS NEW.author AND OLD.text IS NEW.text)
  BEGIN SELECT RAISE(ABORT, 'Notes are append-only'); END;
${SYNC_UID_TABLES.map((t) => `  UPDATE ${t} SET uid = ${UUID_SQL} WHERE uid IS NULL;\n  CREATE UNIQUE INDEX idx_${t}_uid ON ${t}(uid);`).join('\n')}
  CREATE TABLE sync_outbox (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    table_name  TEXT NOT NULL,
    uid         TEXT NOT NULL,
    op          TEXT NOT NULL CHECK (op IN ('insert','update','delete')),
    columns     TEXT,
    hlc         TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );
  CREATE TABLE sync_state (
    id                     INTEGER PRIMARY KEY CHECK (id = 1),
    enabled                INTEGER NOT NULL DEFAULT 0,
    applying               INTEGER NOT NULL DEFAULT 0,
    device_id              TEXT NOT NULL,
    last_pull_seq          INTEGER NOT NULL DEFAULT 0,
    hlc_last               TEXT,
    lease_holder           TEXT,
    lease_until            TEXT,
    last_push_at           TEXT,
    last_pull_at           TEXT,
    last_error             TEXT,
    server_schema_version  INTEGER,
    triggers_version       TEXT
  );
  INSERT INTO sync_state (id, device_id) VALUES (1, ${UUID_SQL});
  CREATE TABLE sync_conflicts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    at          TEXT NOT NULL,
    table_name  TEXT NOT NULL,
    uid         TEXT NOT NULL,
    kind        TEXT NOT NULL,
    lost        TEXT,
    note        TEXT
  );
  `
  },
  // 25: notes stay append-only, except while the sync engine applies pulled changes (Forge #301): it
  // must be able to move a note with its item when the item gets its #number from the PC (re-key).
  // sync_state.applying is only ever 1 inside the engine's own write transaction.
  {
    present: (db) =>
      /applying/.test(
        (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'task_notes_no_update'").get() as { sql: string } | undefined)?.sql ?? ''
      ),
    sql: `
  DROP TRIGGER IF EXISTS task_notes_no_update;
  CREATE TRIGGER task_notes_no_update BEFORE UPDATE ON task_notes
  WHEN NOT (OLD.uid IS NULL AND NEW.uid IS NOT NULL AND OLD.id IS NEW.id AND OLD.task_id IS NEW.task_id
            AND OLD.created_at IS NEW.created_at AND OLD.author IS NEW.author AND OLD.text IS NEW.text)
   AND NOT ((SELECT applying FROM sync_state WHERE id = 1) = 1 AND OLD.uid IS NEW.uid AND OLD.created_at IS NEW.created_at
            AND OLD.author IS NEW.author AND OLD.text IS NEW.text)
  BEGIN SELECT RAISE(ABORT, 'Notes are append-only'); END;
  `
  },
  // 26: sync conflicts can be resolved (Forge #301): a row that failed to apply is retried on later
  // syncs and marked resolved once it applies or a newer version replaces it.
  {
    present: (db) => hasColumn(db, 'sync_conflicts', 'resolved_at'),
    sql: `
  ALTER TABLE sync_conflicts ADD COLUMN resolved_at TEXT;
  `
  },
  // 27: work-queue lanes (Forge #310): one row per project lane (a runner that only takes that
  // project's tasks; the main lane stays the queue_state row), and a runner id on both. Carries a
  // present() check because other review branches may be open.
  {
    present: (db) => hasTable(db, 'queue_lanes') && hasColumn(db, 'queue_state', 'runner_id'),
    sql: `
  CREATE TABLE queue_lanes (
    project_id          INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    status              TEXT NOT NULL DEFAULT 'stopped'
                        CHECK (status IN ('running','idle','paused','stopped')),
    paused              INTEGER NOT NULL DEFAULT 0,
    current_task_id     INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    started_at          TEXT,
    ends_at             TEXT,
    heartbeat_at        TEXT,
    stopped_reason      TEXT,
    blocked_streak      INTEGER NOT NULL DEFAULT 0,
    shutdown_when_done  INTEGER NOT NULL DEFAULT 0,
    shutdown_at         TEXT,
    last_task_id        INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    runner_id           TEXT,
    updated_at          TEXT
  );
  ALTER TABLE queue_state ADD COLUMN runner_id TEXT;
  `
  },
  // 28: AI News (Forge #326): followed feeds, their articles, and the stories (cards) articles are
  // grouped into. Local only. Carries a present() check because other review branches may be open.
  {
    present: (db) => hasTable(db, 'ai_news_feeds') && hasTable(db, 'ai_news_items') && hasTable(db, 'ai_news_topics'),
    sql: `
  CREATE TABLE ai_news_feeds (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    url              TEXT NOT NULL UNIQUE,
    title            TEXT NOT NULL DEFAULT '',
    added_at         TEXT NOT NULL,
    last_checked_at  TEXT,
    last_error       TEXT
  );
  CREATE TABLE ai_news_topics (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    title            TEXT NOT NULL,
    summary          TEXT,
    why              TEXT,
    tags             TEXT NOT NULL DEFAULT '[]',
    status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived','muted')),
    saved            INTEGER NOT NULL DEFAULT 0,
    idea_id          INTEGER REFERENCES ideas(id) ON DELETE SET NULL,
    last_item_at     TEXT NOT NULL,
    summarized_at    TEXT,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
  );
  CREATE TABLE ai_news_items (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    feed_id          INTEGER NOT NULL REFERENCES ai_news_feeds(id) ON DELETE CASCADE,
    guid             TEXT NOT NULL,
    title            TEXT NOT NULL,
    url              TEXT NOT NULL,
    snippet          TEXT NOT NULL DEFAULT '',
    published_at     TEXT NOT NULL,
    first_seen_at    TEXT NOT NULL,
    topic_id         INTEGER REFERENCES ai_news_topics(id) ON DELETE SET NULL,
    UNIQUE (feed_id, guid)
  );
  CREATE INDEX idx_ai_news_items_topic ON ai_news_items(topic_id);
  `
  }
]

const sqlOf = (m: string | Migration): string => (typeof m === 'string' ? m : m.sql)
const isPresent = (db: DbLike, m: string | Migration): boolean | undefined =>
  typeof m === 'string' || !m.present ? undefined : m.present(db)

/**
 * The next migration to run, given the stored user_version, or null if none.
 * - A migration with a present() check runs whenever its schema is missing, even below user_version
 *   (a DB at version 6 from the asset-library branch still needs daily minimums and the Watch List).
 * - At or above user_version it is skipped (user_version moves past it) when its schema is already
 *   there.
 * - Migrations without a check (1-5, all shipped in order on main) trust user_version.
 * - Migrations 9-14 (renumbered from parallel branches' "migration 9"/"10") have checks too, and so
 *   do 15-19 (renumbered from the Nov 20 branches' "migration 15"/"16"/"17"; Forge #188).
 */
function nextMigration(db: DbLike, version: number): { index: number; skip: boolean } | null {
  for (let i = 0; i < MIGRATIONS.length; i++) {
    const present = isPresent(db, MIGRATIONS[i])
    if (i < version) {
      if (present === false) return { index: i, skip: false }
    } else {
      return { index: i, skip: present === true }
    }
  }
  return null
}

/**
 * Runs pending migrations, each in its own transaction. Foreign keys are switched off while
 * they run (the PRAGMA is a no-op inside a transaction, so it's set outside) so a migration can
 * rebuild a table, and each one must pass foreign_key_check before it commits. Which migrations are
 * pending is decided by nextMigration(): user_version, plus a schema check for migrations 6-21.
 */
export function migrate(db: DbLike): void {
  const userVersion = (): number =>
    (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  if (nextMigration(db, userVersion()) === null) return
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    for (;;) {
      db.exec('BEGIN IMMEDIATE')
      try {
        // Re-read under the write lock: the app and the MCP server may start together.
        const version = userVersion()
        const next = nextMigration(db, version)
        if (next === null) {
          db.exec('COMMIT')
          break
        }
        if (!next.skip) {
          db.exec(sqlOf(MIGRATIONS[next.index]))
          const broken = db.prepare('PRAGMA foreign_key_check').all()
          if (broken.length) {
            throw new Error(`Migration ${next.index + 1} broke foreign keys: ${JSON.stringify(broken)}`)
          }
        }
        db.exec(`PRAGMA user_version = ${Math.max(version, next.index + 1)}`)
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

export const SCHEMA_VERSION = MIGRATIONS.length

/** SQL of migration n (1-based). For tests that build old database shapes. */
export function migrationSql(n: number): string {
  const m = MIGRATIONS[n - 1]
  if (!m) throw new Error(`No migration ${n}`)
  return sqlOf(m)
}
