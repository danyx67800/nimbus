import type { AppContext } from '../context.js';
import { newId, nowMs } from '../util.js';

export const DEFAULT_BOARD_NAME = 'Bacheca';
export const DEFAULT_COLUMNS = ['Da fare', 'In corso', 'Completate'];

export interface BoardRow {
  id: string;
  project_id: string;
  name: string;
  description: string;
  position: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  creator_username?: string | null;
  creator_display_name?: string | null;
}

const BOARD_SELECT = `SELECT b.*, u.username AS creator_username, u.display_name AS creator_display_name
  FROM project_boards b LEFT JOIN users u ON u.id = b.created_by`;

export function projectBoards(db: AppContext['db'], projectId: string): BoardRow[] {
  return db
    .prepare(`${BOARD_SELECT} WHERE b.project_id = ? ORDER BY b.position ASC, b.created_at ASC`)
    .all(projectId) as unknown as BoardRow[];
}

export function getBoard(db: AppContext['db'], boardId: string): BoardRow | null {
  return (db.prepare(`${BOARD_SELECT} WHERE b.id = ?`).get(boardId) as BoardRow | undefined) ?? null;
}

export function nextBoardPosition(db: AppContext['db'], projectId: string): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM project_boards WHERE project_id = ?')
    .get(projectId) as { next: number };
  return Number(row.next);
}

export function createBoardRecord(
  db: AppContext['db'],
  projectId: string,
  createdBy: string,
  name: string,
  description = '',
): BoardRow {
  const id = newId();
  const now = nowMs();
  db.prepare(
    `INSERT INTO project_boards (id, project_id, name, description, position, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, projectId, name, description, nextBoardPosition(db, projectId), createdBy, now, now);
  for (const [position, title] of DEFAULT_COLUMNS.entries()) {
    db.prepare(
      'INSERT INTO board_columns (id, owner_id, project_id, board_id, title, position, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(newId(), createdBy, projectId, id, title, position, createdBy, now, now);
  }
  return db.prepare(`${BOARD_SELECT} WHERE b.id = ?`).get(id) as unknown as BoardRow;
}

/** Returns the project's first board, creating a default one when the project has none. */
export function ensureProjectBoard(
  db: AppContext['db'],
  projectId: string,
  ownerId: string,
  name = DEFAULT_BOARD_NAME,
): { board: BoardRow; created: boolean } {
  const existing = projectBoards(db, projectId)[0];
  if (existing) return { board: existing, created: false };
  return { board: createBoardRecord(db, projectId, ownerId, name), created: true };
}

/** Creates the default board, its columns and the starter documentation note for a new project. */
export function createProjectWorkspace(
  ctx: AppContext,
  projectId: string,
  ownerId: string,
  projectDescription = '',
): void {
  const { board } = ensureProjectBoard(ctx.db, projectId, ownerId);
  void board;
  const now = nowMs();
  ctx.db
    .prepare(
      `INSERT INTO project_notes (id, project_id, title, body, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      newId(),
      projectId,
      'Obiettivi del progetto',
      projectDescription.trim() ||
        'Descrivi qui obiettivi, requisiti e fasi del progetto. Puoi aggiungere altre note in qualsiasi momento.',
      ownerId,
      now,
      now,
    );
}
