import type { SqliteDatabase } from './sqlite'

interface Migration {
  version: number
  name: string
  up(db: SqliteDatabase): void
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          guild_id TEXT NOT NULL,
          msg_id TEXT NOT NULL,
          message_seq INTEGER,
          channel_id TEXT NOT NULL,
          self_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          segments_json TEXT NOT NULL,
          plain_text TEXT NOT NULL,
          reply_to_msg_id TEXT,
          reply_to_user_id TEXT,
          reply_snapshot_json TEXT,
          has_media INTEGER NOT NULL DEFAULT 0,
          has_link INTEGER NOT NULL DEFAULT 0,
          has_forward INTEGER NOT NULL DEFAULT 0,
          has_file INTEGER NOT NULL DEFAULT 0,
          is_bot INTEGER NOT NULL DEFAULT 0,
          recalled INTEGER NOT NULL DEFAULT 0,
          recalled_at INTEGER,
          recalled_by TEXT,
          UNIQUE(guild_id, msg_id)
        );

        CREATE TABLE IF NOT EXISTS message_mentions (
          msg_seq INTEGER NOT NULL,
          guild_id TEXT NOT NULL,
          target_user_id TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS message_links (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          msg_seq INTEGER NOT NULL,
          guild_id TEXT NOT NULL,
          url TEXT NOT NULL,
          domain TEXT NOT NULL,
          title TEXT,
          desc TEXT,
          kind TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS forward_nodes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          root_msg_seq INTEGER NOT NULL,
          parent_node_id INTEGER,
          forward_id TEXT NOT NULL,
          depth INTEGER NOT NULL,
          node_index INTEGER NOT NULL,
          sender_id TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          reply_to_msg_id TEXT,
          segments_json TEXT NOT NULL,
          plain_text TEXT NOT NULL,
          timestamp INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS media_assets (
          sha256 TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          kind TEXT NOT NULL,
          mime TEXT,
          local_path TEXT,
          file_status TEXT NOT NULL,
          size_bytes INTEGER,
          width INTEGER,
          height INTEGER,
          duration_ms INTEGER,
          vision_summary TEXT,
          vision_status TEXT NOT NULL DEFAULT 'none',
          transcript_text TEXT,
          asr_status TEXT NOT NULL DEFAULT 'none',
          ocr_text TEXT,
          ocr_status TEXT NOT NULL DEFAULT 'none',
          created_at INTEGER NOT NULL,
          last_used_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS message_media (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          msg_seq INTEGER,
          forward_node_id INTEGER,
          sha256 TEXT,
          idx INTEGER NOT NULL,
          link_status TEXT NOT NULL,
          source_url TEXT,
          file_name TEXT,
          size_bytes INTEGER,
          sub_type TEXT,
          summary_hint TEXT
        );

        CREATE TABLE IF NOT EXISTS reactions_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          guild_id TEXT NOT NULL,
          msg_id TEXT NOT NULL,
          msg_seq INTEGER,
          emoji_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          action TEXT NOT NULL,
          timestamp INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS reaction_counts (
          guild_id TEXT NOT NULL,
          msg_id TEXT NOT NULL,
          emoji_id TEXT NOT NULL,
          count INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(guild_id, msg_id, emoji_id)
        );

        CREATE TABLE IF NOT EXISTS member_identities (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          guild_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          nickname TEXT NOT NULL,
          card TEXT NOT NULL,
          role TEXT NOT NULL,
          title TEXT NOT NULL,
          first_seen INTEGER NOT NULL,
          last_seen INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS guild_names (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          guild_id TEXT NOT NULL,
          name TEXT NOT NULL,
          first_seen INTEGER NOT NULL,
          last_seen INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS avatar_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          first_seen INTEGER NOT NULL,
          last_seen INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS group_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          guild_id TEXT NOT NULL,
          type TEXT NOT NULL,
          operator_id TEXT,
          target_id TEXT,
          payload_json TEXT NOT NULL,
          timestamp INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          priority INTEGER NOT NULL DEFAULT 0,
          type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          run_after INTEGER NOT NULL DEFAULT 0,
          last_error TEXT
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
          plain_text,
          forward_text,
          links_text,
          file_names,
          tokenize='trigram'
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS media_fts USING fts5(
          sha256 UNINDEXED,
          vision_summary,
          transcript_text,
          ocr_text,
          tokenize='trigram'
        );

        CREATE INDEX IF NOT EXISTS idx_messages_guild_ts ON messages(guild_id, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_guild_mseq ON messages(guild_id, message_seq);
        CREATE INDEX IF NOT EXISTS idx_messages_guild_user_ts ON messages(guild_id, user_id, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages(reply_to_msg_id);

        CREATE INDEX IF NOT EXISTS idx_mentions_guild_target ON message_mentions(guild_id, target_user_id, msg_seq);
        CREATE INDEX IF NOT EXISTS idx_mentions_msg_seq ON message_mentions(msg_seq);

        CREATE INDEX IF NOT EXISTS idx_links_guild_domain ON message_links(guild_id, domain, msg_seq);
        CREATE INDEX IF NOT EXISTS idx_links_msg_seq ON message_links(msg_seq);

        CREATE INDEX IF NOT EXISTS idx_forward_root_parent_idx ON forward_nodes(root_msg_seq, parent_node_id, node_index);

        CREATE INDEX IF NOT EXISTS idx_msg_media_msg_seq ON message_media(msg_seq);
        CREATE INDEX IF NOT EXISTS idx_msg_media_fwd_node ON message_media(forward_node_id);
        CREATE INDEX IF NOT EXISTS idx_msg_media_sha256 ON message_media(sha256);

        CREATE INDEX IF NOT EXISTS idx_media_assets_cat_status_used ON media_assets(category, file_status, last_used_at);

        CREATE INDEX IF NOT EXISTS idx_reactions_log_guild_msg_ts ON reactions_log(guild_id, msg_id, timestamp DESC);

        CREATE INDEX IF NOT EXISTS idx_member_identities_lookup ON member_identities(guild_id, user_id, first_seen DESC);
        CREATE INDEX IF NOT EXISTS idx_guild_names_lookup ON guild_names(guild_id, first_seen DESC);
        CREATE INDEX IF NOT EXISTS idx_avatar_history_lookup ON avatar_history(entity_type, entity_id, first_seen DESC);

        CREATE INDEX IF NOT EXISTS idx_group_events_guild_ts ON group_events(guild_id, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_jobs_poll ON jobs(status, priority DESC, run_after ASC);
      `)
    },
  },
]

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

export function getUserVersion(db: SqliteDatabase): number {
  const rows = db.pragma('user_version') as Array<{ user_version?: number }>
  const value = rows[0]?.user_version
  return typeof value === 'number' ? value : 0
}

export function runMigrations(db: SqliteDatabase): number {
  const currentVersion = getUserVersion(db)
  let version = currentVersion

  for (const migration of MIGRATIONS) {
    if (migration.version <= version) continue
    db.transaction(() => {
      migration.up(db)
      db.pragma(`user_version = ${migration.version}`)
    })()
    version = migration.version
  }

  return version
}
