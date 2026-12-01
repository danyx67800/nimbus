import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.js';
import { newId, nowMs } from './util.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  quota_bytes INTEGER NOT NULL,
  used_bytes INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  presence TEXT NOT NULL DEFAULT 'online' CHECK (presence IN ('online', 'away', 'dnd', 'hidden')),
  read_receipts INTEGER NOT NULL DEFAULT 1,
  quick_share INTEGER NOT NULL DEFAULT 1,
  locale TEXT NOT NULL DEFAULT 'it',
  theme TEXT NOT NULL DEFAULT 'dark',
  password_changed_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_hash TEXT NOT NULL,
  ip TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS auth_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  kind TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS recovery_user ON recovery_codes(user_id);

CREATE TABLE IF NOT EXISTS webauthn_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  public_key BLOB NOT NULL,
  counter INTEGER NOT NULL,
  transports TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id TEXT,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'folder')),
  size INTEGER NOT NULL DEFAULT 0,
  mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  wrapped_key TEXT,
  storage_path TEXT,
  checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  favorite INTEGER NOT NULL DEFAULT 0,
  scan_status TEXT NOT NULL DEFAULT 'clean' CHECK (scan_status IN ('clean', 'pending', 'infected', 'error')),
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (parent_id) REFERENCES files(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS files_parent ON files(owner_id, parent_id);
CREATE INDEX IF NOT EXISTS files_trash ON files(owner_id, deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS files_unique_name
  ON files(owner_id, IFNULL(parent_id, ''), name COLLATE NOCASE)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS file_versions (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  checksum TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS versions_file ON file_versions(file_id, version DESC);

CREATE TABLE IF NOT EXISTS file_shares (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
  origin TEXT NOT NULL DEFAULT 'manual',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (file_id, user_id)
);
CREATE INDEX IF NOT EXISTS shares_user ON file_shares(user_id);
CREATE INDEX IF NOT EXISTS shares_file ON file_shares(file_id);

CREATE TABLE IF NOT EXISTS public_links (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  expires_at INTEGER,
  max_downloads INTEGER,
  downloads INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  parent_id TEXT,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  target_file_id TEXT NOT NULL,
  target_version INTEGER NOT NULL,
  received_bytes INTEGER NOT NULL DEFAULT 0,
  next_index INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'complete')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_rooms (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('dm', 'group', 'channel')),
  name TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_members (
  room_id TEXT NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  joined_at INTEGER NOT NULL,
  last_read_at INTEGER NOT NULL DEFAULT 0,
  read_receipts INTEGER NOT NULL DEFAULT 1,
  muted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, user_id)
);
CREATE INDEX IF NOT EXISTS chat_members_user ON chat_members(user_id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL DEFAULT '',
  reply_to_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id, created_at DESC);

CREATE TABLE IF NOT EXISTS message_attachments (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, file_id)
);

CREATE TABLE IF NOT EXISTS reactions (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS blocks (
  blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE IF NOT EXISTS transfers (
  id TEXT PRIMARY KEY,
  from_user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  message_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS transfers_users ON transfers(from_user, to_user);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  ip TEXT,
  user_agent TEXT,
  meta TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_time ON audit(created_at DESC);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_personal INTEGER NOT NULL DEFAULT 0,
  chat_room_id TEXT REFERENCES chat_rooms(id) ON DELETE SET NULL,
  used_bytes INTEGER NOT NULL DEFAULT 0,
  quota_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner_id, created_at);

CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS project_members_user ON project_members(user_id);

CREATE TABLE IF NOT EXISTS project_boards (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_notes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS board_columns (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  board_id TEXT REFERENCES project_boards(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  position INTEGER NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS board_columns_owner ON board_columns(owner_id, position);

CREATE TABLE IF NOT EXISTS board_cards (
  id TEXT PRIMARY KEY,
  column_id TEXT NOT NULL REFERENCES board_columns(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done')),
  due_at INTEGER,
  due_complete INTEGER NOT NULL DEFAULT 0,
  cover_file_id TEXT REFERENCES files(id) ON DELETE SET NULL,
  position INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS board_cards_column ON board_cards(column_id, position);
CREATE INDEX IF NOT EXISTS board_cards_owner ON board_cards(owner_id);

CREATE TABLE IF NOT EXISTS board_card_tasks (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES board_cards(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done')),
  done INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS board_card_tasks_card ON board_card_tasks(card_id, position);

CREATE TABLE IF NOT EXISTS board_labels (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS board_labels_project ON board_labels(project_id);

CREATE TABLE IF NOT EXISTS board_card_labels (
  card_id TEXT NOT NULL REFERENCES board_cards(id) ON DELETE CASCADE,
  label_id TEXT NOT NULL REFERENCES board_labels(id) ON DELETE CASCADE,
  PRIMARY KEY (card_id, label_id)
);

CREATE TABLE IF NOT EXISTS board_card_members (
  card_id TEXT NOT NULL REFERENCES board_cards(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (card_id, user_id)
);

CREATE TABLE IF NOT EXISTS board_card_comments (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES board_cards(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS board_card_comments_card ON board_card_comments(card_id, created_at);

CREATE TABLE IF NOT EXISTS board_card_attachments (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES board_cards(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  UNIQUE (card_id, file_id)
);

CREATE TABLE IF NOT EXISTS mcp_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS mcp_auth_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_auth_codes_user ON mcp_auth_codes(user_id);

CREATE TABLE IF NOT EXISTS mcp_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id TEXT NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_tokens_user ON mcp_tokens(user_id, client_id);

CREATE TABLE IF NOT EXISTS mcp_personal_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_personal_tokens_user ON mcp_personal_tokens(user_id, created_at);
`;

export type Db = DatabaseSync;

function hasColumn(db: Db, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

/** Moves the boards of the temporary personal workspace into the historical one, then removes it. */
function mergePersonalIntoLegacy(db: Db, legacyId: string, personalId: string): void {
  const boards = db.prepare('SELECT COUNT(*) AS n FROM project_boards WHERE project_id = ?').get(personalId) as {
    n: number;
  };
  const cards = db
    .prepare(
      `SELECT COUNT(*) AS n FROM board_cards c
       JOIN board_columns col ON col.id = c.column_id WHERE col.project_id = ?`,
    )
    .get(personalId) as { n: number };
  if (Number(boards.n) <= 1 && Number(cards.n) === 0) {
    // The auto-created personal workspace is still empty: drop it.
    db.prepare('DELETE FROM projects WHERE id = ?').run(personalId);
    return;
  }
  const position = db
    .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM project_boards WHERE project_id = ?')
    .get(legacyId) as { next: number };
  db.prepare('UPDATE project_boards SET project_id = ?, position = position + ? WHERE project_id = ?').run(
    legacyId,
    Number(position.next),
    personalId,
  );
  db.prepare('UPDATE board_columns SET project_id = ? WHERE project_id = ?').run(legacyId, personalId);
  db.prepare('UPDATE board_labels SET project_id = ? WHERE project_id = ?').run(legacyId, personalId);
  db.prepare('UPDATE project_notes SET project_id = ? WHERE project_id = ?').run(legacyId, personalId);
  db.prepare('DELETE FROM projects WHERE id = ?').run(personalId);
}

export function openDatabase(config: Config): Db {
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  const db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA secure_delete = ON;');
  db.exec(SCHEMA);
  db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('schema_version', '1');
  // Bloom is dark-first: accounts created under the old "system" default adopt the new theme.
  let version = Number.parseInt(getMeta(db, 'schema_version') ?? '1', 10) || 1;
  if (version < 2) {
    db.prepare("UPDATE users SET theme = 'dark' WHERE theme = 'system'").run();
    setMeta(db, 'schema_version', '2');
    version = 2;
  }
  if (version < 3) {
    db.prepare("UPDATE board_columns SET title = 'Completate' WHERE title = 'Fatto'").run();
    setMeta(db, 'schema_version', '3');
    version = 3;
  }
  if (version < 4) {
    if (!hasColumn(db, 'board_cards', 'status')) {
      db.exec("ALTER TABLE board_cards ADD COLUMN status TEXT NOT NULL DEFAULT 'todo'");
    }
    if (!hasColumn(db, 'board_card_tasks', 'status')) {
      db.exec("ALTER TABLE board_card_tasks ADD COLUMN status TEXT NOT NULL DEFAULT 'todo'");
    }
    db.exec(`UPDATE board_cards SET status = CASE
      WHEN column_id IN (SELECT id FROM board_columns WHERE lower(trim(title)) IN ('in corso', 'doing', 'in progress', 'in lavorazione')) THEN 'doing'
      WHEN column_id IN (SELECT id FROM board_columns WHERE lower(trim(title)) IN ('completate', 'completata', 'completato', 'fatto', 'fatta', 'fatte', 'done')) THEN 'done'
      ELSE 'todo' END`);
    db.exec("UPDATE board_card_tasks SET status = CASE WHEN done = 1 THEN 'done' ELSE 'todo' END");
    setMeta(db, 'schema_version', '4');
    version = 4;
  }
  if (version < 5) {
    if (!hasColumn(db, 'board_card_tasks', 'notes')) {
      db.exec("ALTER TABLE board_card_tasks ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
    }
    setMeta(db, 'schema_version', '5');
    version = 5;
  }
  if (version < 6) {
    if (!hasColumn(db, 'board_columns', 'project_id')) {
      db.exec('ALTER TABLE board_columns ADD COLUMN project_id TEXT');
    }
    if (!hasColumn(db, 'board_cards', 'due_at')) {
      db.exec('ALTER TABLE board_cards ADD COLUMN due_at INTEGER');
    }
    if (!hasColumn(db, 'board_cards', 'due_complete')) {
      db.exec('ALTER TABLE board_cards ADD COLUMN due_complete INTEGER NOT NULL DEFAULT 0');
    }
    if (!hasColumn(db, 'board_cards', 'cover_file_id')) {
      db.exec('ALTER TABLE board_cards ADD COLUMN cover_file_id TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS board_columns_project ON board_columns(project_id, position)');
    const owners = db.prepare('SELECT DISTINCT owner_id FROM board_columns').all() as Array<{ owner_id: string }>;
    for (const owner of owners) {
      const existing = db
        .prepare('SELECT id FROM projects WHERE owner_id = ? ORDER BY created_at ASC LIMIT 1')
        .get(owner.owner_id) as { id: string } | undefined;
      let projectId = existing?.id;
      const now = Date.now();
      if (!projectId) {
        projectId = crypto.randomUUID();
        db.prepare(
          'INSERT INTO projects (id, owner_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(projectId, owner.owner_id, 'Bacheca', '', now, now);
      }
      db.prepare(
        "INSERT OR IGNORE INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
      ).run(projectId, owner.owner_id, now);
      db.prepare('UPDATE board_columns SET project_id = ? WHERE owner_id = ? AND project_id IS NULL').run(
        projectId,
        owner.owner_id,
      );
    }
    setMeta(db, 'schema_version', '6');
    version = 6;
  }
  if (version < 7) {
    const columns: Array<[string, string, string]> = [
      ['files', 'project_id', 'TEXT REFERENCES projects(id) ON DELETE CASCADE'],
      ['uploads', 'project_id', 'TEXT REFERENCES projects(id) ON DELETE CASCADE'],
      ['projects', 'used_bytes', 'INTEGER NOT NULL DEFAULT 0'],
      ['projects', 'quota_bytes', 'INTEGER NOT NULL DEFAULT 0'],
      ['board_columns', 'board_id', 'TEXT REFERENCES project_boards(id) ON DELETE CASCADE'],
    ];
    for (const [table, column, definition] of columns) {
      if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
    db.exec('CREATE INDEX IF NOT EXISTS files_project ON files(project_id, parent_id)');
    db.exec('CREATE INDEX IF NOT EXISTS uploads_project ON uploads(project_id)');
    db.exec('CREATE INDEX IF NOT EXISTS board_columns_board ON board_columns(board_id, position)');
    db.exec('CREATE INDEX IF NOT EXISTS project_boards_project ON project_boards(project_id, position)');
    db.exec('CREATE INDEX IF NOT EXISTS project_notes_project ON project_notes(project_id, updated_at DESC)');
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS files_unique_project_name
       ON files(project_id, IFNULL(parent_id, ''), name COLLATE NOCASE)
       WHERE deleted_at IS NULL AND project_id IS NOT NULL`,
    );
    const projects = db.prepare('SELECT id, owner_id FROM projects').all() as Array<{
      id: string;
      owner_id: string;
    }>;
    for (const project of projects) {
      let board = db.prepare('SELECT id FROM project_boards WHERE project_id = ? LIMIT 1').get(project.id) as
        | { id: string }
        | undefined;
      if (!board) {
        const boardId = newId();
        const now = nowMs();
        db.prepare(
          'INSERT INTO project_boards (id, project_id, name, description, position, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
        ).run(boardId, project.id, 'Bacheca', '', now, now);
        board = { id: boardId };
      }
      db.prepare('UPDATE board_columns SET board_id = ? WHERE project_id = ? AND board_id IS NULL').run(
        board.id,
        project.id,
      );
    }
    setMeta(db, 'schema_version', '7');
    version = 7;
  }
  if (version < 8) {
    if (!hasColumn(db, 'project_boards', 'created_by')) {
      db.exec('ALTER TABLE project_boards ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE SET NULL');
    }
    if (!hasColumn(db, 'board_columns', 'created_by')) {
      db.exec('ALTER TABLE board_columns ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE SET NULL');
    }
    db.exec(`UPDATE project_boards SET created_by = (
      SELECT owner_id FROM projects WHERE projects.id = project_boards.project_id
    ) WHERE created_by IS NULL`);
    db.exec(`UPDATE board_columns SET created_by = COALESCE((
      SELECT owner_id FROM projects WHERE projects.id = board_columns.project_id
    ), owner_id) WHERE created_by IS NULL`);
    setMeta(db, 'schema_version', '8');
    version = 8;
  }
  if (version < 9) {
    if (!hasColumn(db, 'projects', 'is_personal')) {
      db.exec('ALTER TABLE projects ADD COLUMN is_personal INTEGER NOT NULL DEFAULT 0');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS projects_personal_owner ON projects(owner_id) WHERE is_personal = 1');
    setMeta(db, 'schema_version', '9');
    version = 9;
  }
  if (version < 10) {
    // Upgrading from 1.4 turned the old "Bacheca" container into a regular project,
    // while 1.5 also created an empty personal workspace. Adopt the historical
    // container back as the personal workspace and merge anything created in 1.5.
    if (!hasColumn(db, 'projects', 'is_personal')) {
      db.exec('ALTER TABLE projects ADD COLUMN is_personal INTEGER NOT NULL DEFAULT 0');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS projects_personal_owner ON projects(owner_id) WHERE is_personal = 1');
    const users = db.prepare('SELECT id FROM users').all() as Array<{ id: string }>;
    for (const user of users) {
      const personal = db
        .prepare('SELECT id, created_at FROM projects WHERE owner_id = ? AND is_personal = 1')
        .get(user.id) as { id: string; created_at: number } | undefined;
      // 1.4 showed the most recently updated project in the Bacheca, so that is
      // the workspace to adopt. It must predate the personal one created by 1.5.
      const legacy = db
        .prepare(
          `SELECT p.id, p.created_at FROM projects p
           WHERE p.owner_id = ? AND p.is_personal = 0
             AND (SELECT COUNT(*) FROM project_members m WHERE m.project_id = p.id) = 1
             AND EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = p.owner_id)
             AND EXISTS (SELECT 1 FROM project_boards b WHERE b.project_id = p.id)
             ${personal ? 'AND p.created_at < ?' : ''}
           ORDER BY p.updated_at DESC, p.created_at DESC LIMIT 1`,
        )
        .get(...(personal ? [user.id, personal.created_at] : [user.id])) as
        | { id: string; created_at: number }
        | undefined;
      if (!legacy) continue;
      // Only adopt workspaces that predate the personal one created by 1.5.
      if (personal && Number(personal.created_at) <= Number(legacy.created_at)) continue;
      withTransaction(db, () => {
        if (personal) mergePersonalIntoLegacy(db, legacy.id, personal.id);
        db.prepare('UPDATE projects SET is_personal = 1 WHERE id = ?').run(legacy.id);
      });
    }
    setMeta(db, 'schema_version', '10');
    version = 10;
  }
  if (version < 11) {
    // A renamed historical project could have been missed by v10. Reconsider the
    // project 1.4 showed in the Bacheca, or correct an empty wrong adoption.
    const users = db.prepare('SELECT id FROM users').all() as Array<{ id: string }>;
    for (const user of users) {
      const personal = db
        .prepare('SELECT id, name FROM projects WHERE owner_id = ? AND is_personal = 1')
        .get(user.id) as { id: string; name: string } | undefined;
      if (!personal) continue;
      const personalCards = db
        .prepare(
          `SELECT COUNT(*) AS n FROM board_cards c
           JOIN board_columns col ON col.id = c.column_id WHERE col.project_id = ?`,
        )
        .get(personal.id) as { n: number };
      const autoWorkspace = personal.name === 'Bacheca personale';
      if (!autoWorkspace && Number(personalCards.n) > 0) continue;
      const legacy = db
        .prepare(
          `SELECT p.id, p.created_at FROM projects p
           WHERE p.owner_id = ? AND p.is_personal = 0
             AND (SELECT COUNT(*) FROM project_members m WHERE m.project_id = p.id) = 1
             AND EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = p.owner_id)
             AND EXISTS (SELECT 1 FROM project_boards b WHERE b.project_id = p.id)
           ORDER BY p.updated_at DESC, p.created_at DESC LIMIT 1`,
        )
        .get(user.id) as { id: string; created_at: number } | undefined;
      if (!legacy) continue;
      if (!autoWorkspace) {
        const legacyCards = db
          .prepare(
            `SELECT COUNT(*) AS n FROM board_cards c
             JOIN board_columns col ON col.id = c.column_id WHERE col.project_id = ?`,
          )
          .get(legacy.id) as { n: number };
        // Do not replace an adopted workspace with another empty project.
        if (Number(legacyCards.n) === 0) continue;
      }
      withTransaction(db, () => {
        mergePersonalIntoLegacy(db, legacy.id, personal.id);
        db.prepare('UPDATE projects SET is_personal = 1 WHERE id = ?').run(legacy.id);
      });
    }
    setMeta(db, 'schema_version', '11');
  }
  return db;
}

export function withTransaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getMeta(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    value,
  );
}
