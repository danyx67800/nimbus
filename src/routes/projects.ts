import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit.js';
import type { AppContext } from '../context.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { type FileRow, fileJson, folderPath, requireFolderWrite } from '../files/access.js';
import { enforceRate, parseBody } from '../http/helpers.js';
import { requireAuth } from '../http/security.js';
import { projectBoards } from '../projects/service.js';
import { assertUuid, newId, nowMs, sanitizeFileName, sanitizePlainText } from '../util.js';

type ProjectRow = {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  chat_room_id: string | null;
  used_bytes: number;
  quota_bytes: number;
  created_at: number;
  updated_at: number;
};

type ProjectAccessRow = ProjectRow & { role: 'owner' | 'member' };

type MemberRow = {
  user_id: string;
  role: 'owner' | 'member';
  username: string;
  display_name: string;
  presence: string;
};

type NoteRow = {
  id: string;
  project_id: string;
  title: string;
  body: string;
  created_by: string;
  created_at: number;
  updated_at: number;
  username: string;
  display_name: string;
};

type ActivityRow = {
  id: string;
  column_id: string;
  title: string;
  description: string;
  status: 'todo' | 'doing' | 'done';
  due_at: number | null;
  due_complete: number;
  updated_at: number;
  column_title: string;
  board_id: string;
  board_name: string;
  task_total: number;
  task_done: number;
  comment_count: number;
  attachment_count: number;
};

type AssigneeRow = {
  card_id: string;
  user_id: string;
  username: string;
  display_name: string;
  role: 'owner' | 'member';
};

const MAX_NOTES = 200;
const MAX_NOTE_TITLE = 160;
const MAX_NOTE_BODY = 50_000;
const PROJECT_FILE_LIMIT = 2000;

function requireProject(db: AppContext['db'], projectId: string, userId: string): ProjectAccessRow {
  const row = db
    .prepare(
      `SELECT p.*, pm.role FROM projects p
       JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
       WHERE p.id = ? AND p.is_personal != 1`,
    )
    .get(userId, projectId) as ProjectAccessRow | undefined;
  if (!row) throw notFound('Progetto non trovato');
  return row;
}

function projectMembers(db: AppContext['db'], projectId: string): MemberRow[] {
  return db
    .prepare(
      `SELECT pm.user_id, pm.role, u.username, u.display_name, u.presence
       FROM project_members pm JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = ? ORDER BY pm.role DESC, u.display_name COLLATE NOCASE`,
    )
    .all(projectId) as unknown as MemberRow[];
}

function memberJson(ctx: AppContext, row: MemberRow): Record<string, unknown> {
  return {
    id: row.user_id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: ctx.hub.isOnline(row.user_id) && row.presence !== 'hidden' ? row.presence : 'offline',
  };
}

function noteJson(row: NoteRow): Record<string, unknown> {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    author: { id: row.created_by, username: row.username, displayName: row.display_name },
  };
}

function projectStats(db: AppContext['db'], projectId: string): Record<string, number> {
  const cards = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN c.status = 'done' THEN 1 ELSE 0 END) AS done,
              SUM(CASE WHEN c.status != 'done' THEN 1 ELSE 0 END) AS open
       FROM board_cards c JOIN board_columns col ON col.id = c.column_id
       WHERE col.project_id = ?`,
    )
    .get(projectId) as { total: number; done: number | null; open: number | null };
  const files = db
    .prepare(
      'SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM files WHERE project_id = ? AND deleted_at IS NULL',
    )
    .get(projectId) as { n: number; bytes: number };
  const notes = db.prepare('SELECT COUNT(*) AS n FROM project_notes WHERE project_id = ?').get(projectId) as {
    n: number;
  };
  return {
    boards: projectBoards(db, projectId).length,
    members: projectMembers(db, projectId).length,
    cards: Number(cards.total),
    openCards: Number(cards.open ?? 0),
    doneCards: Number(cards.done ?? 0),
    files: Number(files.n),
    usedBytes: Number(files.bytes),
    notes: Number(notes.n),
  };
}

export function registerProjectRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db } = ctx;

  app.get('/api/projects/:id', async (req) => {
    const { user } = requireAuth(req);
    const id = assertUuid((req.params as { id?: string }).id, 'project');
    const project = requireProject(db, id, user.id);
    const members = projectMembers(db, id);
    const notes = db
      .prepare(
        `SELECT n.*, u.username, u.display_name FROM project_notes n
         JOIN users u ON u.id = n.created_by
         WHERE n.project_id = ? ORDER BY n.updated_at DESC LIMIT 8`,
      )
      .all(id) as unknown as NoteRow[];
    return {
      project: {
        id: project.id,
        ownerId: project.owner_id,
        name: project.name,
        description: project.description,
        role: project.role,
        chatRoomId: project.chat_room_id,
        usedBytes: Number(project.used_bytes),
        quotaBytes: Number(project.quota_bytes),
        createdAt: Number(project.created_at),
        updatedAt: Number(project.updated_at),
      },
      members: members.map((member) => memberJson(ctx, member)),
      boards: (
        db
          .prepare(
            `SELECT b.*, u.username AS creator_username, u.display_name AS creator_display_name,
                    (SELECT COUNT(*) FROM board_columns col WHERE col.board_id = b.id) AS column_count,
                    (SELECT COUNT(*) FROM board_cards c JOIN board_columns col ON col.id = c.column_id
                     WHERE col.board_id = b.id) AS card_count
             FROM project_boards b LEFT JOIN users u ON u.id = b.created_by
             WHERE b.project_id = ? ORDER BY b.position ASC, b.created_at ASC`,
          )
          .all(id) as Array<{
          id: string;
          name: string;
          description: string;
          position: number;
          created_by: string | null;
          creator_username: string | null;
          creator_display_name: string | null;
          updated_at: number;
          column_count: number;
          card_count: number;
        }>
      ).map((board) => ({
        id: board.id,
        name: board.name,
        description: board.description,
        position: Number(board.position),
        createdBy: board.created_by,
        creator:
          board.created_by && board.creator_username
            ? {
                id: board.created_by,
                username: board.creator_username,
                displayName: board.creator_display_name || board.creator_username,
              }
            : null,
        columnCount: Number(board.column_count),
        cardCount: Number(board.card_count),
        updatedAt: Number(board.updated_at),
      })),
      stats: projectStats(db, id),
      recentNotes: notes.map(noteJson),
    };
  });

  app.get('/api/projects/:id/tasks', async (req) => {
    const { user } = requireAuth(req);
    const id = assertUuid((req.params as { id?: string }).id, 'project');
    requireProject(db, id, user.id);
    const rows = db
      .prepare(
        `SELECT c.id, c.column_id, c.title, c.description, c.status, c.due_at, c.due_complete, c.updated_at,
                col.title AS column_title, b.id AS board_id, b.name AS board_name,
                (SELECT COUNT(*) FROM board_card_tasks t WHERE t.card_id = c.id) AS task_total,
                (SELECT COUNT(*) FROM board_card_tasks t WHERE t.card_id = c.id AND t.status = 'done') AS task_done,
                (SELECT COUNT(*) FROM board_card_comments bc WHERE bc.card_id = c.id) AS comment_count,
                (SELECT COUNT(*) FROM board_card_attachments a JOIN files f ON f.id = a.file_id
                 WHERE a.card_id = c.id AND f.deleted_at IS NULL) AS attachment_count
         FROM board_cards c
         JOIN board_columns col ON col.id = c.column_id
         JOIN project_boards b ON b.id = col.board_id
         WHERE col.project_id = ?
         ORDER BY CASE c.status WHEN 'doing' THEN 0 WHEN 'todo' THEN 1 ELSE 2 END,
                  COALESCE(c.due_at, 9223372036854775807) ASC, c.updated_at DESC
         LIMIT 1000`,
      )
      .all(id) as unknown as ActivityRow[];
    const assignees = db
      .prepare(
        `SELECT cm.card_id, cm.user_id, u.username, u.display_name, pm.role
         FROM board_card_members cm
         JOIN users u ON u.id = cm.user_id
         JOIN board_cards c ON c.id = cm.card_id
         JOIN board_columns col ON col.id = c.column_id
         JOIN project_members pm ON pm.project_id = col.project_id AND pm.user_id = cm.user_id
         WHERE col.project_id = ? ORDER BY u.display_name COLLATE NOCASE`,
      )
      .all(id) as unknown as AssigneeRow[];
    const assigneesByCard = new Map<string, AssigneeRow[]>();
    for (const row of assignees) {
      const list = assigneesByCard.get(row.card_id);
      if (list) list.push(row);
      else assigneesByCard.set(row.card_id, [row]);
    }
    return {
      tasks: rows.map((row) => ({
        id: row.id,
        title: row.title,
        description: row.description,
        status: row.status,
        dueAt: row.due_at === null ? null : Number(row.due_at),
        dueComplete: Boolean(row.due_complete),
        updatedAt: Number(row.updated_at),
        columnId: row.column_id,
        columnTitle: row.column_title,
        boardId: row.board_id,
        boardName: row.board_name,
        tasksDone: Number(row.task_done),
        tasksTotal: Number(row.task_total),
        commentCount: Number(row.comment_count),
        attachmentCount: Number(row.attachment_count),
        assignees: (assigneesByCard.get(row.id) ?? []).map((entry) => ({
          id: entry.user_id,
          username: entry.username,
          displayName: entry.display_name,
          role: entry.role,
        })),
      })),
    };
  });

  app.get('/api/projects/:id/notes', async (req) => {
    const { user } = requireAuth(req);
    const id = assertUuid((req.params as { id?: string }).id, 'project');
    requireProject(db, id, user.id);
    const rows = db
      .prepare(
        `SELECT n.*, u.username, u.display_name FROM project_notes n
         JOIN users u ON u.id = n.created_by
         WHERE n.project_id = ? ORDER BY n.updated_at DESC`,
      )
      .all(id) as unknown as NoteRow[];
    return { notes: rows.map(noteJson) };
  });

  app.post('/api/projects/:id/notes', async (req) => {
    const { user } = requireAuth(req);
    const id = assertUuid((req.params as { id?: string }).id, 'project');
    requireProject(db, id, user.id);
    enforceRate(ctx.limiter, `project-note:${user.id}`, 120, 60 * 60_000);
    const body = parseBody(
      z.object({
        title: z.string().trim().max(MAX_NOTE_TITLE).optional(),
        body: z.string().max(MAX_NOTE_BODY).optional(),
      }),
      req.body,
    );
    const count = db.prepare('SELECT COUNT(*) AS n FROM project_notes WHERE project_id = ?').get(id) as { n: number };
    if (Number(count.n) >= MAX_NOTES) throw conflict(`Un progetto può avere al massimo ${MAX_NOTES} note`);
    const noteId = newId();
    const now = nowMs();
    db.prepare(
      `INSERT INTO project_notes (id, project_id, title, body, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      noteId,
      id,
      sanitizePlainText(body.title ?? '', MAX_NOTE_TITLE),
      sanitizePlainText(body.body ?? '', MAX_NOTE_BODY),
      user.id,
      now,
      now,
    );
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, id);
    const row = db
      .prepare(
        `SELECT n.*, u.username, u.display_name FROM project_notes n
         JOIN users u ON u.id = n.created_by WHERE n.id = ?`,
      )
      .get(noteId) as NoteRow;
    audit(db, {
      actorId: user.id,
      action: 'project_note.created',
      targetType: 'project_note',
      targetId: noteId,
      meta: { projectId: id },
    });
    return { note: noteJson(row) };
  });

  app.patch('/api/projects/:id/notes/:noteId', async (req) => {
    const { user } = requireAuth(req);
    const params = req.params as { id?: string; noteId?: string };
    const id = assertUuid(params.id, 'project');
    const noteId = assertUuid(params.noteId, 'note');
    requireProject(db, id, user.id);
    const body = parseBody(
      z.object({
        title: z.string().trim().max(MAX_NOTE_TITLE).optional(),
        body: z.string().max(MAX_NOTE_BODY).optional(),
      }),
      req.body,
    );
    if (body.title === undefined && body.body === undefined) throw badRequest('Nessuna modifica richiesta');
    const note = db.prepare('SELECT * FROM project_notes WHERE id = ? AND project_id = ?').get(noteId, id) as
      | NoteRow
      | undefined;
    if (!note) throw notFound('Nota non trovata');
    const now = nowMs();
    if (body.title !== undefined) {
      db.prepare('UPDATE project_notes SET title = ?, updated_at = ? WHERE id = ?').run(
        sanitizePlainText(body.title, MAX_NOTE_TITLE),
        now,
        noteId,
      );
    }
    if (body.body !== undefined) {
      db.prepare('UPDATE project_notes SET body = ?, updated_at = ? WHERE id = ?').run(
        sanitizePlainText(body.body, MAX_NOTE_BODY),
        now,
        noteId,
      );
    }
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, id);
    const row = db
      .prepare(
        `SELECT n.*, u.username, u.display_name FROM project_notes n
         JOIN users u ON u.id = n.created_by WHERE n.id = ?`,
      )
      .get(noteId) as NoteRow;
    return { note: noteJson(row) };
  });

  app.delete('/api/projects/:id/notes/:noteId', async (req) => {
    const { user } = requireAuth(req);
    const params = req.params as { id?: string; noteId?: string };
    const id = assertUuid(params.id, 'project');
    const noteId = assertUuid(params.noteId, 'note');
    const project = requireProject(db, id, user.id);
    const note = db
      .prepare('SELECT id, created_by FROM project_notes WHERE id = ? AND project_id = ?')
      .get(noteId, id) as { id: string; created_by: string } | undefined;
    if (!note) throw notFound('Nota non trovata');
    if (note.created_by !== user.id && project.owner_id !== user.id) throw forbidden('Non puoi eliminare questa nota');
    db.prepare('DELETE FROM project_notes WHERE id = ?').run(noteId);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(nowMs(), id);
    return { ok: true };
  });

  app.get('/api/projects/:id/files', async (req) => {
    const { user } = requireAuth(req);
    const id = assertUuid((req.params as { id?: string }).id, 'project');
    const project = requireProject(db, id, user.id);
    const query = req.query as { parent?: string; search?: string; all?: string };
    if (query.all === '1') {
      const rows = db
        .prepare(
          `SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL
           ORDER BY kind DESC, name COLLATE NOCASE LIMIT 300`,
        )
        .all(id) as unknown as FileRow[];
      return {
        items: rows.map((file) => fileJson(db, file, user.id)),
        breadcrumb: [],
        parentId: null,
        storage: { usedBytes: Number(project.used_bytes), quotaBytes: Number(project.quota_bytes) },
      };
    }
    if (query.search !== undefined && query.search.trim() !== '') {
      const term = query.search
        .trim()
        .slice(0, 200)
        .replace(/[\\%_]/g, (char) => `\\${char}`);
      const rows = db
        .prepare(
          `SELECT * FROM files WHERE project_id = ? AND deleted_at IS NULL AND name LIKE ? ESCAPE '\\'
           ORDER BY kind DESC, name COLLATE NOCASE LIMIT 300`,
        )
        .all(id, `%${term}%`) as unknown as FileRow[];
      return {
        items: rows.map((file) => fileJson(db, file, user.id)),
        breadcrumb: [],
        parentId: null,
        storage: { usedBytes: Number(project.used_bytes), quotaBytes: Number(project.quota_bytes) },
      };
    }
    let parentId: string | null = null;
    if (query.parent) {
      parentId = assertUuid(query.parent, 'parent');
      const parent = db.prepare('SELECT * FROM files WHERE id = ? AND project_id = ?').get(parentId, id) as
        | FileRow
        | undefined;
      if (parent?.kind !== 'folder' || parent.deleted_at !== null) throw notFound('Cartella non trovata');
    }
    const rows = parentId
      ? (db
          .prepare(
            `SELECT * FROM files WHERE project_id = ? AND parent_id = ? AND deleted_at IS NULL
             ORDER BY kind DESC, name COLLATE NOCASE LIMIT ${PROJECT_FILE_LIMIT}`,
          )
          .all(id, parentId) as unknown as FileRow[])
      : (db
          .prepare(
            `SELECT * FROM files WHERE project_id = ? AND parent_id IS NULL AND deleted_at IS NULL
             ORDER BY kind DESC, name COLLATE NOCASE LIMIT ${PROJECT_FILE_LIMIT}`,
          )
          .all(id) as unknown as FileRow[]);
    return {
      items: rows.map((file) => fileJson(db, file, user.id)),
      breadcrumb: folderPath(db, parentId, user.id),
      parentId,
      storage: { usedBytes: Number(project.used_bytes), quotaBytes: Number(project.quota_bytes) },
    };
  });

  app.post('/api/projects/:id/folders', async (req) => {
    const { user } = requireAuth(req);
    const id = assertUuid((req.params as { id?: string }).id, 'project');
    const project = requireProject(db, id, user.id);
    enforceRate(ctx.limiter, `project-folder:${user.id}`, 120, 10 * 60_000);
    const body = parseBody(
      z.object({ name: z.string().min(1).max(200), parentId: z.string().uuid().nullable().optional() }),
      req.body,
    );
    const parentId = body.parentId ?? null;
    if (parentId) {
      const parent = requireFolderWrite(db, parentId, user.id);
      if (!parent || parent.project_id !== id) throw notFound('Cartella non trovata');
    }
    const name = sanitizeFileName(body.name);
    const duplicate = db
      .prepare(
        `SELECT id FROM files WHERE project_id = ? AND IFNULL(parent_id, '') = ? AND name = ? COLLATE NOCASE
         AND deleted_at IS NULL`,
      )
      .get(id, parentId ?? '', name);
    if (duplicate) throw conflict('Esiste già un elemento con questo nome', 'name_taken');
    const folderId = newId();
    const now = nowMs();
    db.prepare(
      `INSERT INTO files (id, owner_id, parent_id, project_id, name, kind, size, mime, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'folder', 0, 'inode/directory', 1, ?, ?)`,
    ).run(folderId, project.owner_id, parentId, id, name, now, now);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, id);
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(folderId) as unknown as FileRow;
    return { item: fileJson(db, file, user.id) };
  });
}
