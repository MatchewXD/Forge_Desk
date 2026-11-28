// What syncs to Supabase and what stays on this PC (docs/SYNC_PLAN.md section 4; Forge #299).
// Pure module (no Node imports). Deny by default: the sync engine only ever reads the tables and
// columns listed here, and `npm run test:sync` fails if a column of a synced table is in neither the
// synced list nor the local-only list, or if a table is in neither SYNCED_TABLES nor LOCAL_TABLES.
//
// Rule for new migrations (CLAUDE.md › Conventions): a new column or table must be classified here.
// A synced one also needs a supabase/migrations change and a higher SYNC_SCHEMA_VERSION.

/** Bump when the synced tables/columns change (compared with the server's sync_meta version). */
export const SYNC_SCHEMA_VERSION = 1

/** A synced column. `ref` = it holds a local integer id of that table; it travels as `as` (a uid). */
export interface SyncColumn {
  name: string
  ref?: string
  as?: string
}

export interface SyncTable {
  name: string
  /** Columns that identify a row locally, for the triggers (`rowid` for normal tables). */
  key: string[]
  /** Synced columns (besides `uid`, which every synced table has). */
  columns: SyncColumn[]
  /** Columns that never leave this device. */
  localOnly: string[]
  /** Rows are never updated (notes, completion log): the server enforces it too. */
  appendOnly?: boolean
  /**
   * The table's own unique key on a device (besides uid). Two devices can each have a row with the
   * same key (e.g. the seeded work types): the sync engine then adopts the server's row by re-keying
   * the local one to the server's uid instead of failing on the UNIQUE constraint.
   */
  natural?: string[]
}

const col = (name: string, ref?: string, as?: string): SyncColumn => (ref ? { name, ref, as } : { name })

/** Parents before children: the order changes are pushed and applied in. */
export const SYNCED_TABLES: readonly SyncTable[] = [
  { name: 'work_types', key: ['rowid'], columns: ['name', 'color', 'sort_order', 'created_at'].map((c) => col(c)), localOnly: ['id'], natural: ['name'] },
  {
    name: 'tasks',
    key: ['rowid'],
    columns: [
      col('parent_id', 'tasks', 'parent_uid'),
      ...['level', 'title', 'description', 'status', 'deadline', 'priority', 'recurrence', 'assignee', 'daily_minimum', 'finish_by'].map(
        (c) => col(c)
      ),
      col('work_type_id', 'work_types', 'work_type_uid'),
      ...['sort_order', 'created_at', 'updated_at', 'completed_at'].map((c) => col(c))
    ],
    // id: the server keeps it as `number` (the PC is the number authority); repo_path is a path on this PC.
    localOnly: ['id', 'repo_path']
  },
  {
    name: 'task_completions',
    key: ['rowid'],
    columns: [col('task_id', 'tasks', 'task_uid'), col('occurrence_date'), col('completed_at')],
    localOnly: ['id'],
    appendOnly: true
  },
  {
    name: 'task_notes',
    key: ['rowid'],
    columns: [col('task_id', 'tasks', 'task_uid'), col('created_at'), col('author'), col('text')],
    localOnly: ['id'],
    appendOnly: true
  },
  {
    name: 'time_categories',
    key: ['rowid'],
    columns: [col('client'), col('name'), col('task_id', 'tasks', 'task_uid'), col('source'), col('created_at')],
    localOnly: ['id'],
    natural: ['client', 'name']
  },
  {
    name: 'time_entries',
    key: ['rowid'],
    columns: [
      col('task_id', 'tasks', 'task_uid'),
      ...['started_at', 'ended_at', 'note', 'source'].map((c) => col(c)),
      col('work_type_id', 'work_types', 'work_type_uid'),
      col('category_id', 'time_categories', 'category_uid'),
      ...['tags', 'billable', 'import_project', 'import_client', 'import_task', 'import_key', 'created_at', 'updated_at'].map((c) => col(c))
    ],
    localOnly: ['id'],
    natural: ['import_key']
  },
  { name: 'up_next', key: ['rowid'], columns: [col('task_id', 'tasks', 'task_uid'), col('position'), col('added_at')], localOnly: [], natural: ['task_id'] },
  {
    name: 'countdowns',
    key: ['rowid'],
    columns: [col('title'), col('root_id', 'tasks', 'root_uid'), ...['target_date', 'sort_order', 'created_at', 'updated_at'].map((c) => col(c))],
    localOnly: ['id']
  },
  {
    name: 'ideas',
    key: ['rowid'],
    columns: [
      col('title'),
      col('body'),
      col('status'),
      col('project_id', 'tasks', 'project_uid'),
      col('inbox'),
      col('task_id', 'tasks', 'task_uid'),
      col('added_by'),
      col('created_at'),
      col('updated_at')
    ],
    localOnly: ['id']
  },
  // WITHOUT ROWID: identified by (idea_id, tag).
  { name: 'idea_tags', key: ['idea_id', 'tag'], columns: [col('idea_id', 'ideas', 'idea_uid'), col('tag')], localOnly: [], natural: ['idea_id', 'tag'] }
]

/**
 * Tables that never sync (section 4 "Never synced", plus everything added since the plan). The sync
 * engine never reads them. `sync_*` tables are the engine's own bookkeeping.
 */
export const LOCAL_TABLES: readonly string[] = [
  'app_settings',
  'queue_state',
  'queue_lanes',
  'ai_news_feeds',
  'ai_news_items',
  'ai_news_topics',
  'assets',
  'asset_roots',
  'asset_tags',
  'email_messages',
  'email_category_messages',
  'email_categories',
  'email_sync',
  'watch_channels',
  'watch_videos',
  'watch_summaries',
  'watch_api_usage',
  'watch_topics',
  'watch_topic_videos',
  'video_stats',
  'video_stats_history',
  'video_channels',
  'idea_images',
  'health_exercises',
  'health_routines',
  'health_routine_exercises',
  'health_workouts',
  'health_workout_sets',
  'health_foods',
  'health_usda_cache',
  'health_recipes',
  'health_menus',
  'health_menu_weeks',
  'health_meal_log',
  'health_weighins',
  'health_measurements',
  'sync_outbox',
  'sync_state',
  'sync_conflicts'
]

export function syncTable(name: string): SyncTable | null {
  return SYNCED_TABLES.find((t) => t.name === name) ?? null
}

/** Every synced column name of a table, `uid` first. */
export function syncedColumnNames(t: SyncTable): string[] {
  return ['uid', ...t.columns.map((c) => c.name)]
}

/**
 * A random version-4 UUID in plain SQL (works in node:sqlite and sqlite-wasm alike), evaluated per
 * row: used by migration 24's backfill and by the insert triggers.
 */
export const UUID_SQL =
  "(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || " +
  "substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))"

/**
 * The mirror table's data columns on the server (supabase/migrations): references travel as uids
 * (`parent_id` -> `parent_uid`), and tasks also carry `number` (the PC's local id). Besides these each
 * mirror table has uid, workspace_id, field_clocks, server_seq, deleted_at and updated_by.
 */
export function serverColumnNames(t: SyncTable): string[] {
  return [...(t.name === 'tasks' ? ['number'] : []), ...t.columns.map((c) => c.as ?? c.name)]
}

/** Server-side bookkeeping columns every mirror table has. */
export const SERVER_META_COLUMNS: readonly string[] = ['uid', 'workspace_id', 'field_clocks', 'server_seq', 'deleted_at', 'updated_by']
