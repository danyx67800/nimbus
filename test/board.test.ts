import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { getMeta, openDatabase, setMeta } from '../src/db.js';
import { type Client, createRuntime, createUser, makeAdmin, type TestRuntime } from './helpers.js';

interface Project {
  id: string;
  name: string;
  role: 'owner' | 'member';
  chatRoomId: string | null;
  memberCount: number;
}

interface Card {
  id: string;
  title: string;
  dueAt: number | null;
  dueComplete: boolean;
  coverFileId: string | null;
  labels: Array<{ id: string; name: string }>;
  assignees: Array<{ id: string }>;
  commentCount: number;
  attachmentCount: number;
  comments?: Array<{ id: string; body: string; author: { id: string } }>;
  attachments?: Array<{
    id: string;
    fileId: string;
    isImage: boolean;
    creator?: { id: string; displayName: string } | null;
  }>;
}

describe('shared projects, rich cards and project chat', () => {
  let context: TestRuntime;
  let admin: Client;
  let alice: Client;
  let bob: Client;
  let charlie: Client;

  before(async () => {
    context = await createRuntime();
    admin = await makeAdmin(context.base);
    alice = await createUser(admin, 'alice', 'RainbowUnicorn42!');
    bob = await createUser(admin, 'bob', 'BlueMountain88!');
    charlie = await createUser(admin, 'charlie', 'GreenForest77!');
  });

  after(async () => {
    await context.close();
  });

  it('creates a shared project, syncs its chat and protects it from outsiders', async () => {
    const personal = await alice.request<{
      personal: boolean;
      project: null;
      board: { id: string };
      boards: Array<{ id: string }>;
      columns: Array<{ id: string; cards: Array<{ id: string }> }>;
    }>('/api/board');
    assert.equal(personal.status, 200);
    assert.equal(personal.body.personal, true);
    assert.equal(personal.body.project, null);
    assert.equal(personal.body.boards.length, 1);
    assert.equal(personal.body.columns.length, 3);

    const personalCard = await alice.request<{ card: { id: string } }>('/api/board/cards', {
      method: 'POST',
      body: { columnId: personal.body.columns[0]!.id, title: 'Promemoria personale' },
      csrf: true,
    });
    assert.equal(personalCard.status, 200);
    const personalWithCard = await alice.request<{
      columns: Array<{ cards: Array<{ id: string }> }>;
    }>('/api/board');
    assert.ok(
      personalWithCard.body.columns.some((column) =>
        column.cards.some((card) => card.id === personalCard.body.card.id),
      ),
    );

    const projects = await alice.request<{ projects: Project[] }>('/api/projects');
    assert.equal(projects.status, 200);
    assert.ok(!projects.body.projects.some((project) => project.name === 'Bacheca personale'));

    const created = await alice.request<{ project: Project }>('/api/projects', {
      method: 'POST',
      body: { name: 'Lancio sito', description: 'Foto, commenti e scadenze' },
      csrf: true,
    });
    assert.equal(created.status, 200);
    const project = created.body.project;
    assert.ok(project.id);
    assert.ok(project.chatRoomId);

    const projectBoard = await alice.request<{ project: Project; board: { id: string } }>(
      `/api/board?project=${project.id}`,
    );
    assert.equal(projectBoard.status, 200);
    assert.equal(projectBoard.body.project.id, project.id);
    assert.notEqual(projectBoard.body.board.id, personal.body.board.id);

    const personalAgain = await alice.request<{ personal: boolean; board: { id: string } }>('/api/board');
    assert.equal(personalAgain.status, 200);
    assert.equal(personalAgain.body.personal, true);
    assert.equal(personalAgain.body.board.id, personal.body.board.id);

    const personalBoard = await alice.request<{ board: { id: string } }>('/api/board/boards', {
      method: 'POST',
      body: { name: 'Note personali' },
      csrf: true,
    });
    assert.equal(personalBoard.status, 200);
    const personalList = await alice.request<{ boards: Array<{ id: string }> }>('/api/board');
    assert.ok(personalList.body.boards.some((board) => board.id === personalBoard.body.board.id));
    assert.ok(!personalList.body.boards.some((board) => board.id === projectBoard.body.board.id));
    assert.equal((await alice.request(`/api/board?board=${projectBoard.body.board.id}`)).status, 404);

    const bobPersonal = await bob.request<{ board: { id: string } }>('/api/board');
    assert.equal(bobPersonal.status, 200);
    assert.notEqual(bobPersonal.body.board.id, personal.body.board.id);
    assert.equal((await bob.request(`/api/board?board=${personalBoard.body.board.id}`)).status, 404);

    const bobId = context.runtime.ctx.db.prepare('SELECT id FROM users WHERE username = ?').get('bob') as {
      id: string;
    };
    const added = await alice.request<{ members: Array<{ id: string }> }>(`/api/projects/${project.id}/members`, {
      method: 'POST',
      body: { userId: bobId.id },
      csrf: true,
    });
    assert.equal(added.status, 200);
    assert.equal(added.body.members.length, 2);

    const bobBoard = await bob.request<{ project: Project; members: unknown[] }>(`/api/board?project=${project.id}`);
    assert.equal(bobBoard.status, 200);
    assert.equal(bobBoard.body.project.role, 'member');
    assert.equal(bobBoard.body.project.chatRoomId, project.chatRoomId);
    assert.equal(bobBoard.body.members.length, 2);

    const outsider = await charlie.request(`/api/board?project=${project.id}`);
    assert.equal(outsider.status, 404);

    const roomMembers = context.runtime.ctx.db
      .prepare('SELECT user_id, role FROM chat_members WHERE room_id = ? ORDER BY role DESC')
      .all(project.chatRoomId) as Array<{ user_id: string; role: string }>;
    assert.equal(roomMembers.length, 2);
    assert.equal(roomMembers[0]?.role, 'owner');

    const bobMessage = await bob.request<{ message: { body: string } }>(
      `/api/chat/rooms/${project.chatRoomId}/messages`,
      { method: 'POST', body: { body: 'Ciao dal progetto' }, csrf: true },
    );
    assert.equal(bobMessage.status, 200);
    assert.equal(bobMessage.body.message.body, 'Ciao dal progetto');
  });

  it('stores labels, assignees, due dates, photos, comments and makes them searchable', async () => {
    const created = await alice.request<{ project: Project }>('/api/projects', {
      method: 'POST',
      body: { name: 'Foto e commenti' },
      csrf: true,
    });
    const project = created.body.project;
    const bobId = context.runtime.ctx.db.prepare('SELECT id FROM users WHERE username = ?').get('bob') as {
      id: string;
    };
    const memberAdded = await alice.request(`/api/projects/${project.id}/members`, {
      method: 'POST',
      body: { userId: bobId.id },
      csrf: true,
    });
    assert.equal(memberAdded.status, 200);

    const column = await alice.request<{ column: { id: string } }>('/api/board/columns', {
      method: 'POST',
      body: { projectId: project.id, title: 'Da fare' },
      csrf: true,
    });
    assert.equal(column.status, 200);

    const label = await alice.request<{ label: { id: string } }>(`/api/projects/${project.id}/labels`, {
      method: 'POST',
      body: { name: 'Design', color: '#8f6cf5' },
      csrf: true,
    });
    assert.equal(label.status, 200);

    const card = await alice.request<{ card: Card }>('/api/board/cards', {
      method: 'POST',
      body: { columnId: column.body.column.id, title: 'Foto del lancio', description: 'Scegliere la copertina' },
      csrf: true,
    });
    assert.equal(card.status, 200);
    const cardId = card.body.card.id;
    const dueAt = Date.now() + 86_400_000;

    const due = await alice.request<{ card: Card }>(`/api/board/cards/${cardId}`, {
      method: 'PATCH',
      body: { dueAt, dueComplete: false },
      csrf: true,
    });
    assert.equal(due.status, 200);
    assert.equal(due.body.card.dueAt, dueAt);

    const labelAttached = await alice.request<{ labels: Array<{ id: string }> }>(`/api/board/cards/${cardId}/labels`, {
      method: 'POST',
      body: { labelId: label.body.label.id },
      csrf: true,
    });
    assert.equal(labelAttached.status, 200);
    assert.ok(labelAttached.body.labels.some((entry) => entry.id === label.body.label.id));

    const assigned = await alice.request<{ assignees: Array<{ id: string }> }>(`/api/board/cards/${cardId}/members`, {
      method: 'POST',
      body: { userId: bobId.id },
      csrf: true,
    });
    assert.equal(assigned.status, 200);
    assert.ok(assigned.body.assignees.some((entry) => entry.id === bobId.id));

    const photo = await alice.upload(
      'copertina.png',
      Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'),
    );
    assert.equal(photo.status, 200);
    const attachment = await alice.request<{
      attachment: { id: string; isImage: boolean; creator: { displayName: string } };
    }>(`/api/board/cards/${cardId}/attachments`, {
      method: 'POST',
      body: { fileId: photo.body.item.id },
      csrf: true,
    });
    assert.equal(attachment.status, 200);
    assert.equal(attachment.body.attachment.isImage, true);
    assert.equal(attachment.body.attachment.creator.displayName, 'alice');

    const cover = await alice.request<{ card: Card }>(`/api/board/cards/${cardId}`, {
      method: 'PATCH',
      body: { coverFileId: photo.body.item.id },
      csrf: true,
    });
    assert.equal(cover.status, 200);
    assert.equal(cover.body.card.coverFileId, photo.body.item.id);

    const bobDownload = await bob.download(photo.body.item.id);
    assert.equal(bobDownload.status, 200);

    const bobComment = await bob.request<{ comment: { id: string; body: string } }>(
      `/api/board/cards/${cardId}/comments`,
      { method: 'POST', body: { body: 'La foto mi piace!' }, csrf: true },
    );
    assert.equal(bobComment.status, 200);
    assert.equal(bobComment.body.comment.body, 'La foto mi piace!');

    const detail = await alice.request<{ card: Card }>(`/api/board/cards/${cardId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.card.commentCount, 1);
    assert.equal(detail.body.card.attachmentCount, 1);
    assert.equal(detail.body.card.comments?.[0]?.body, 'La foto mi piace!');
    assert.equal(detail.body.card.attachments?.[0]?.fileId, photo.body.item.id);
    assert.equal(detail.body.card.attachments?.[0]?.creator?.displayName, 'alice');

    const search = await bob.request<{ board: Array<{ cardId: string; projectId: string }> }>(
      '/api/search?q=Foto%20del%20lancio',
    );
    assert.equal(search.status, 200);
    assert.ok(search.body.board.some((item) => item.cardId === cardId && item.projectId === project.id));

    const removed = await alice.request(`/api/projects/${project.id}/members/${bobId.id}`, {
      method: 'DELETE',
      csrf: true,
    });
    assert.equal(removed.status, 200);
    assert.equal((await bob.request(`/api/board?project=${project.id}`)).status, 404);
    assert.equal((await bob.download(photo.body.item.id)).status, 404);
    const left = context.runtime.ctx.db
      .prepare('SELECT COUNT(*) AS n FROM chat_members WHERE room_id = ? AND user_id = ?')
      .get(project.chatRoomId, bobId.id) as { n: number };
    assert.equal(Number(left.n), 0);
  });
});

describe('schema v5 to v11 migration', () => {
  it('assigns existing board columns to the personal Bacheca, keeping their cards', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nimbus-migration-'));
    const dbPath = path.join(dir, 'old.db');
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE board_columns (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE board_cards (
        id TEXT PRIMARY KEY,
        column_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO meta (key, value) VALUES ('schema_version', '5');
      INSERT INTO users (id) VALUES ('u1');
      INSERT INTO board_columns (id, owner_id, title, position, created_at, updated_at)
        VALUES ('c1', 'u1', 'Da fare', 0, 1, 1);
      INSERT INTO board_cards (id, column_id, owner_id, title, position, created_at, updated_at)
        VALUES ('card1', 'c1', 'u1', 'Scheda esistente', 0, 1, 1);
    `);
    old.close();

    const migrated = openDatabase({ dbPath } as never);
    assert.equal(getMeta(migrated, 'schema_version'), '11');
    const project = migrated.prepare("SELECT id, name, is_personal FROM projects WHERE owner_id = 'u1'").get() as {
      id: string;
      name: string;
      is_personal: number;
    };
    assert.ok(project.id);
    assert.equal(project.name, 'Bacheca');
    assert.equal(project.is_personal, 1);
    const column = migrated
      .prepare("SELECT project_id, board_id, created_by FROM board_columns WHERE id = 'c1'")
      .get() as {
      project_id: string;
      board_id: string;
      created_by: string;
    };
    assert.equal(column.project_id, project.id);
    assert.equal(column.created_by, 'u1');
    const board = migrated
      .prepare('SELECT id, project_id, created_by FROM project_boards WHERE id = ?')
      .get(column.board_id) as {
      id: string;
      project_id: string;
      created_by: string;
    };
    assert.equal(board.project_id, project.id);
    assert.equal(board.created_by, 'u1');
    const card = migrated.prepare("SELECT title FROM board_cards WHERE id = 'card1'").get() as { title: string };
    assert.equal(card.title, 'Scheda esistente');
    const member = migrated
      .prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = 'u1'")
      .get(project.id) as { role: string };
    assert.equal(member.role, 'owner');
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('merges the empty personal workspace created by 1.5 into the historical Bacheca', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nimbus-migration-'));
    const dbPath = path.join(dir, 'old.db');
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE board_columns (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE board_cards (
        id TEXT PRIMARY KEY,
        column_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO meta (key, value) VALUES ('schema_version', '5');
      INSERT INTO users (id) VALUES ('u1');
      INSERT INTO board_columns (id, owner_id, title, position, created_at, updated_at)
        VALUES ('c1', 'u1', 'Da fare', 0, 1, 1);
    `);
    old.close();

    const upgraded = openDatabase({ dbPath } as never);
    const legacy = upgraded.prepare("SELECT id, created_at FROM projects WHERE owner_id = 'u1'").get() as {
      id: string;
      created_at: number;
    };
    // Simulate a 1.5.0 database: the historical project is regular again and an
    // empty personal workspace was created later while opening the Bacheca.
    setMeta(upgraded, 'schema_version', '9');
    upgraded.prepare('UPDATE projects SET is_personal = 0 WHERE id = ?').run(legacy.id);
    upgraded
      .prepare(
        "INSERT INTO projects (id, owner_id, name, description, is_personal, created_at, updated_at) VALUES ('p1', 'u1', 'Bacheca personale', '', 1, ?, ?)",
      )
      .run(legacy.created_at + 1, legacy.created_at + 1);
    upgraded
      .prepare("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('p1', 'u1', 'owner', ?)")
      .run(legacy.created_at + 1);
    upgraded
      .prepare(
        "INSERT INTO project_boards (id, project_id, name, description, position, created_at, updated_at) VALUES ('b-p', 'p1', 'Bacheca', '', 0, ?, ?)",
      )
      .run(legacy.created_at + 1, legacy.created_at + 1);
    upgraded
      .prepare(
        "INSERT INTO board_columns (id, owner_id, project_id, board_id, title, position, created_at, updated_at) VALUES ('col-p', 'u1', 'p1', 'b-p', 'Da fare', 0, ?, ?)",
      )
      .run(legacy.created_at + 1, legacy.created_at + 1);
    upgraded
      .prepare(
        "INSERT INTO board_cards (id, column_id, owner_id, title, position, created_at, updated_at) VALUES ('card-p', 'col-p', 'u1', 'Scheda recente', 0, ?, ?)",
      )
      .run(legacy.created_at + 1, legacy.created_at + 1);
    upgraded.close();

    const migrated = openDatabase({ dbPath } as never);
    assert.equal(getMeta(migrated, 'schema_version'), '11');
    const project = migrated.prepare('SELECT id, is_personal FROM projects WHERE id = ?').get(legacy.id) as {
      id: string;
      is_personal: number;
    };
    assert.equal(project.is_personal, 1);
    assert.equal((migrated.prepare("SELECT COUNT(*) AS n FROM projects WHERE id = 'p1'").get() as { n: number }).n, 0);
    const boards = migrated
      .prepare('SELECT id, project_id FROM project_boards WHERE project_id = ? ORDER BY position')
      .all(legacy.id) as Array<{ id: string; project_id: string }>;
    assert.equal(boards.length, 2);
    assert.equal(boards[1]?.id, 'b-p');
    const card = migrated.prepare("SELECT title FROM board_cards WHERE id = 'card-p'").get() as { title: string };
    assert.equal(card.title, 'Scheda recente');
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('adopts the project 1.4 showed in the Bacheca, not merely the one named Bacheca', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nimbus-migration-'));
    const dbPath = path.join(dir, 'old.db');
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE board_columns (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE board_cards (
        id TEXT PRIMARY KEY,
        column_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO meta (key, value) VALUES ('schema_version', '5');
      INSERT INTO users (id) VALUES ('u1');
      INSERT INTO board_columns (id, owner_id, title, position, created_at, updated_at)
        VALUES ('c1', 'u1', 'Da fare', 0, 1, 1);
    `);
    old.close();

    const upgraded = openDatabase({ dbPath } as never);
    const first = upgraded.prepare("SELECT id, created_at FROM projects WHERE owner_id = 'u1'").get() as {
      id: string;
      created_at: number;
    };
    // Simulate a 1.5.0 database: the old default project is stale, the project
    // actually shown in the 1.4 Bacheca is "Casa", and an empty personal
    // workspace was created while opening the Bacheca.
    setMeta(upgraded, 'schema_version', '9');
    upgraded
      .prepare("UPDATE projects SET is_personal = 0, name = 'Bacheca', updated_at = ? WHERE id = ?")
      .run(first.created_at, first.id);
    upgraded
      .prepare(
        "INSERT INTO projects (id, owner_id, name, description, is_personal, created_at, updated_at) VALUES ('casa', 'u1', 'Casa', '', 0, ?, ?)",
      )
      .run(first.created_at + 1, first.created_at + 2);
    upgraded
      .prepare("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('casa', 'u1', 'owner', ?)")
      .run(first.created_at + 1);
    upgraded
      .prepare(
        "INSERT INTO project_boards (id, project_id, name, description, position, created_at, updated_at) VALUES ('b-casa', 'casa', 'Bacheca', '', 0, ?, ?)",
      )
      .run(first.created_at + 1, first.created_at + 1);
    upgraded
      .prepare(
        "INSERT INTO board_columns (id, owner_id, project_id, board_id, title, position, created_at, updated_at) VALUES ('col-casa', 'u1', 'casa', 'b-casa', 'Da fare', 0, ?, ?)",
      )
      .run(first.created_at + 1, first.created_at + 1);
    upgraded
      .prepare(
        "INSERT INTO board_cards (id, column_id, owner_id, title, position, created_at, updated_at) VALUES ('card-casa', 'col-casa', 'u1', 'Scheda di Casa', 0, ?, ?)",
      )
      .run(first.created_at + 1, first.created_at + 1);
    upgraded
      .prepare(
        "INSERT INTO projects (id, owner_id, name, description, is_personal, created_at, updated_at) VALUES ('p1', 'u1', 'Bacheca personale', '', 1, ?, ?)",
      )
      .run(first.created_at + 3, first.created_at + 3);
    upgraded
      .prepare("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('p1', 'u1', 'owner', ?)")
      .run(first.created_at + 3);
    upgraded
      .prepare(
        "INSERT INTO project_boards (id, project_id, name, description, position, created_at, updated_at) VALUES ('b-p', 'p1', 'Bacheca', '', 0, ?, ?)",
      )
      .run(first.created_at + 3, first.created_at + 3);
    upgraded
      .prepare(
        "INSERT INTO board_columns (id, owner_id, project_id, board_id, title, position, created_at, updated_at) VALUES ('col-p', 'u1', 'p1', 'b-p', 'Da fare', 0, ?, ?)",
      )
      .run(first.created_at + 3, first.created_at + 3);
    upgraded.close();

    const migrated = openDatabase({ dbPath } as never);
    assert.equal(getMeta(migrated, 'schema_version'), '11');
    const casa = migrated.prepare("SELECT is_personal FROM projects WHERE id = 'casa'").get() as {
      is_personal: number;
    };
    assert.equal(casa.is_personal, 1);
    const stale = migrated.prepare('SELECT is_personal FROM projects WHERE id = ?').get(first.id) as {
      is_personal: number;
    };
    assert.equal(stale.is_personal, 0);
    assert.equal((migrated.prepare("SELECT COUNT(*) AS n FROM projects WHERE id = 'p1'").get() as { n: number }).n, 0);
    const card = migrated.prepare("SELECT title FROM board_cards WHERE id = 'card-casa'").get() as { title: string };
    assert.equal(card.title, 'Scheda di Casa');
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('recovers a historical project whose name changed after the 1.5.1 update', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nimbus-migration-'));
    const dbPath = path.join(dir, 'old.db');
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE board_columns (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE board_cards (
        id TEXT PRIMARY KEY,
        column_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO meta (key, value) VALUES ('schema_version', '5');
      INSERT INTO users (id) VALUES ('u1');
      INSERT INTO board_columns (id, owner_id, title, position, created_at, updated_at)
        VALUES ('c1', 'u1', 'Da fare', 0, 1, 1);
    `);
    old.close();

    const upgraded = openDatabase({ dbPath } as never);
    const legacy = upgraded.prepare("SELECT id, created_at FROM projects WHERE owner_id = 'u1'").get() as {
      id: string;
      created_at: number;
    };
    // Simulate a 1.5.1 database: v10 adopted the workspace, then the project was
    // renamed and a fresh personal workspace exists from 1.5.0.
    setMeta(upgraded, 'schema_version', '10');
    upgraded
      .prepare("UPDATE projects SET is_personal = 0, name = 'Casa', updated_at = ? WHERE id = ?")
      .run(legacy.created_at + 2, legacy.id);
    upgraded
      .prepare(
        "INSERT INTO projects (id, owner_id, name, description, is_personal, created_at, updated_at) VALUES ('p1', 'u1', 'Bacheca personale', '', 1, ?, ?)",
      )
      .run(legacy.created_at + 3, legacy.created_at + 3);
    upgraded
      .prepare("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('p1', 'u1', 'owner', ?)")
      .run(legacy.created_at + 3);
    upgraded
      .prepare(
        "INSERT INTO project_boards (id, project_id, name, description, position, created_at, updated_at) VALUES ('b-p', 'p1', 'Bacheca', '', 0, ?, ?)",
      )
      .run(legacy.created_at + 3, legacy.created_at + 3);
    upgraded
      .prepare(
        "INSERT INTO board_columns (id, owner_id, project_id, board_id, title, position, created_at, updated_at) VALUES ('col-p', 'u1', 'p1', 'b-p', 'Da fare', 0, ?, ?)",
      )
      .run(legacy.created_at + 3, legacy.created_at + 3);
    upgraded
      .prepare(
        "INSERT INTO board_cards (id, column_id, owner_id, title, position, created_at, updated_at) VALUES ('card-p', 'col-p', 'u1', 'Scheda personale', 0, ?, ?)",
      )
      .run(legacy.created_at + 3, legacy.created_at + 3);
    upgraded.close();

    const migrated = openDatabase({ dbPath } as never);
    assert.equal(getMeta(migrated, 'schema_version'), '11');
    const project = migrated.prepare('SELECT name, is_personal FROM projects WHERE id = ?').get(legacy.id) as {
      name: string;
      is_personal: number;
    };
    assert.equal(project.name, 'Casa');
    assert.equal(project.is_personal, 1);
    assert.equal((migrated.prepare("SELECT COUNT(*) AS n FROM projects WHERE id = 'p1'").get() as { n: number }).n, 0);
    const card = migrated.prepare("SELECT title FROM board_cards WHERE id = 'card-p'").get() as { title: string };
    assert.equal(card.title, 'Scheda personale');
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

interface WorkspaceProject {
  id: string;
  name: string;
  usedBytes: number;
  quotaBytes: number;
}

interface WorkspaceBoard {
  id: string;
  name: string;
  creator?: { id: string; displayName: string } | null;
  columnCount?: number;
  cardCount?: number;
}

interface WorkspaceDetail {
  project: WorkspaceProject;
  boards: WorkspaceBoard[];
  members: Array<{ id: string }>;
  stats: { boards: number; files: number; usedBytes: number; notes: number; cards: number };
  recentNotes: Array<{ id: string; title: string; author: { id: string } }>;
}

interface WorkspaceBoardResponse {
  board: { id: string; name: string };
  boards: WorkspaceBoard[];
  columns: Array<{ id: string; title: string; cards: Array<{ id: string; title: string }> }>;
}

interface WorkspaceNote {
  id: string;
  title: string;
  body: string;
  author: { id: string; displayName: string };
}

describe('project workspace: boards, activities, notes and shared storage', () => {
  let context: TestRuntime;
  let admin: Client;
  let alice: Client;
  let bob: Client;
  let charlie: Client;

  before(async () => {
    context = await createRuntime();
    admin = await makeAdmin(context.base);
    alice = await createUser(admin, 'alice', 'RainbowUnicorn42!');
    bob = await createUser(admin, 'bob', 'BlueMountain88!', 1);
    charlie = await createUser(admin, 'charlie', 'GreenForest77!');
  });

  after(async () => {
    await context.close();
  });

  async function newProject(name: string): Promise<string> {
    const created = await alice.request<{ project: { id: string } }>('/api/projects', {
      method: 'POST',
      body: { name },
      csrf: true,
    });
    assert.equal(created.status, 200);
    const projectId = created.body.project.id;
    const bobId = context.runtime.ctx.db.prepare('SELECT id FROM users WHERE username = ?').get('bob') as {
      id: string;
    };
    const added = await alice.request(`/api/projects/${projectId}/members`, {
      method: 'POST',
      body: { userId: bobId.id },
      csrf: true,
    });
    assert.equal(added.status, 200);
    return projectId;
  }

  it('creates a ready-to-use workspace with a board, columns and a starter note', async () => {
    const projectId = await newProject('Workspace pronto');
    const detail = await alice.request<WorkspaceDetail>(`/api/projects/${projectId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.boards.length, 1);
    assert.equal(detail.body.boards[0]?.creator?.displayName, 'alice');
    assert.equal(detail.body.stats.boards, 1);
    assert.equal(detail.body.recentNotes.length, 1);
    assert.ok(detail.body.recentNotes[0]?.title);

    const board = await bob.request<WorkspaceBoardResponse>(`/api/board?project=${projectId}`);
    assert.equal(board.status, 200);
    assert.equal(board.body.boards.length, 1);
    assert.equal(board.body.columns.length, 3);
    assert.equal(board.body.columns[0]?.title, 'Da fare');
    assert.equal((await charlie.request(`/api/projects/${projectId}`)).status, 404);
  });

  it('keeps multiple boards independent inside the same project', async () => {
    const projectId = await newProject('Due bacheche');
    const first = await bob.request<WorkspaceBoardResponse>(`/api/board?project=${projectId}`);
    assert.equal(first.status, 200);
    const firstBoard = first.body.board.id;

    const created = await bob.request<{ board: WorkspaceBoard }>(`/api/projects/${projectId}/boards`, {
      method: 'POST',
      body: { name: 'Sprint 2' },
      csrf: true,
    });
    assert.equal(created.status, 200);
    const secondBoard = created.body.board.id;

    const second = await alice.request<WorkspaceBoardResponse>(`/api/board?project=${projectId}&board=${secondBoard}`);
    assert.equal(second.status, 200);
    assert.equal(second.body.board.name, 'Sprint 2');
    assert.equal(second.body.boards.find((entry) => entry.id === secondBoard)?.creator?.displayName, 'bob');
    assert.equal(second.body.columns.length, 3);

    const card = await bob.request<{ card: { id: string; creator: { displayName: string } } }>('/api/board/cards', {
      method: 'POST',
      body: { columnId: first.body.columns[0]!.id, title: 'Solo prima bacheca' },
      csrf: true,
    });
    assert.equal(card.status, 200);
    assert.equal(card.body.card.creator.displayName, 'bob');

    const moved = await alice.request(`/api/board/cards/${card.body.card.id}`, {
      method: 'PATCH',
      body: { columnId: second.body.columns[0]!.id },
      csrf: true,
    });
    assert.equal(moved.status, 403);

    const activities = await bob.request<{ tasks: Array<{ id: string; boardName: string }> }>(
      `/api/projects/${projectId}/tasks`,
    );
    assert.equal(activities.status, 200);
    assert.ok(activities.body.tasks.some((task) => task.id === card.body.card.id && task.boardName === 'Bacheca'));

    const otherBoardCard = await alice.request<{ card: { id: string } }>('/api/board/cards', {
      method: 'POST',
      body: { columnId: second.body.columns[1]!.id, title: 'Solo seconda bacheca' },
      csrf: true,
    });
    assert.equal(otherBoardCard.status, 200);

    assert.equal((await bob.request(`/api/board/boards/${secondBoard}`, { method: 'DELETE', csrf: true })).status, 403);
    const removed = await alice.request(`/api/board/boards/${secondBoard}`, { method: 'DELETE', csrf: true });
    assert.equal(removed.status, 200);
    assert.equal((await alice.request(`/api/board?project=${projectId}&board=${secondBoard}`)).status, 404);
    assert.equal((await alice.request(`/api/board?project=${projectId}&board=${firstBoard}`)).status, 200);
  });

  it('shares project files with members independently from personal FDrive quotas', async () => {
    const projectId = await newProject('File condivisi');
    const aliceFile = await alice.upload('brief.txt', Buffer.from('Brief condiviso del progetto'), null, projectId);
    assert.equal(aliceFile.status, 200);
    const fileId = aliceFile.body.item!.id;

    const personal = await alice.request<{ items: Array<{ id: string }> }>('/api/files');
    assert.equal(personal.status, 200);
    assert.ok(!personal.body.items.some((item) => item.id === fileId));

    const listed = await bob.request<{ items: Array<{ id: string; name: string }>; storage: { usedBytes: number } }>(
      `/api/projects/${projectId}/files`,
    );
    assert.equal(listed.status, 200);
    assert.ok(listed.body.items.some((item) => item.id === fileId));
    assert.ok(listed.body.storage.usedBytes >= 25);

    const downloaded = await bob.download(fileId);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.data.toString('utf8'), 'Brief condiviso del progetto');

    const bobFile = await bob.upload('da-bob.txt', Buffer.from('Bob collabora'), null, projectId);
    assert.equal(bobFile.status, 200);

    const folder = await alice.request<{ item: { id: string } }>(`/api/projects/${projectId}/folders`, {
      method: 'POST',
      body: { name: 'Documenti' },
      csrf: true,
    });
    assert.equal(folder.status, 200);
    const nested = await bob.upload(
      'nested.txt',
      Buffer.from('File dentro una cartella'),
      folder.body.item.id,
      projectId,
    );
    assert.equal(nested.status, 200);
    const allFiles = await bob.request<{ items: Array<{ name: string }> }>(`/api/projects/${projectId}/files?all=1`);
    assert.ok(allFiles.body.items.some((item) => item.name === 'nested.txt'));
    const aliceListing = await alice.request<{ items: Array<{ id: string; name: string }> }>(
      `/api/projects/${projectId}/files`,
    );
    assert.ok(aliceListing.body.items.some((item) => item.name === 'da-bob.txt'));

    assert.equal((await bob.request(`/api/files/${fileId}`, { method: 'DELETE', csrf: true })).status, 403);
    const removed = await alice.request(`/api/files/${fileId}`, { method: 'DELETE', csrf: true });
    assert.equal(removed.status, 200);
    assert.equal((await bob.download(fileId)).status, 404);
    assert.equal((await charlie.request(`/api/projects/${projectId}/files`)).status, 404);

    const bobBlob = context.runtime.ctx.db
      .prepare('SELECT storage_path FROM files WHERE id = ?')
      .get(bobFile.body.item!.id) as { storage_path: string };
    assert.ok(fs.existsSync(bobBlob.storage_path));
    const deletedProject = await alice.request(`/api/projects/${projectId}`, { method: 'DELETE', csrf: true });
    assert.equal(deletedProject.status, 200);
    assert.equal((await alice.request(`/api/projects/${projectId}`)).status, 404);
    assert.equal(fs.existsSync(bobBlob.storage_path), false);
  });

  it('stores shared documentation and exposes project activities to every member', async () => {
    const projectId = await newProject('Documentazione');
    const note = await bob.request<{ note: WorkspaceNote }>(`/api/projects/${projectId}/notes`, {
      method: 'POST',
      body: { title: 'Verbale', body: 'Decisioni della riunione' },
      csrf: true,
    });
    assert.equal(note.status, 200);
    assert.equal(note.body.note.author.id, (await bob.request<{ user: { id: string } }>('/api/auth/me')).body.user.id);

    const notes = await alice.request<{ notes: WorkspaceNote[] }>(`/api/projects/${projectId}/notes`);
    assert.equal(notes.status, 200);
    assert.equal(notes.body.notes.length, 2);
    const edited = await alice.request<{ note: WorkspaceNote }>(
      `/api/projects/${projectId}/notes/${note.body.note.id}`,
      { method: 'PATCH', body: { body: 'Decisioni aggiornate' }, csrf: true },
    );
    assert.equal(edited.status, 200);
    assert.equal(edited.body.note.body, 'Decisioni aggiornate');
    assert.equal((await charlie.request(`/api/projects/${projectId}/notes`)).status, 404);

    const removed = await alice.request(`/api/projects/${projectId}/notes/${note.body.note.id}`, {
      method: 'DELETE',
      csrf: true,
    });
    assert.equal(removed.status, 200);
    const remaining = await alice.request<{ notes: WorkspaceNote[] }>(`/api/projects/${projectId}/notes`);
    assert.equal(remaining.body.notes.length, 1);
  });
});

describe('moving workspaces between Bacheca and projects', () => {
  let context: TestRuntime;
  let admin: Client;
  let user: Client;

  before(async () => {
    context = await createRuntime();
    admin = await makeAdmin(context.base);
    user = await createUser(admin, 'mover', 'MovingBoards42!');
  });

  after(async () => {
    await context.close();
  });

  it('moves a project with its boards into the Bacheca and back', async () => {
    const initial = await user.request<{ board: { id: string }; bachecaId: string }>('/api/board');
    assert.equal(initial.status, 200);
    const initialBoard = initial.body.board.id;
    const initialBachecaId = initial.body.bachecaId;
    assert.ok(initialBachecaId);

    const created = await user.request<{ project: { id: string } }>('/api/projects', {
      method: 'POST',
      body: { name: 'Archivio' },
      csrf: true,
    });
    assert.equal(created.status, 200);
    const projectId = created.body.project.id;

    const projectBoard = await user.request<WorkspaceBoardResponse>(`/api/board?project=${projectId}`);
    assert.equal(projectBoard.status, 200);
    const card = await user.request<{ card: { id: string } }>('/api/board/cards', {
      method: 'POST',
      body: { columnId: projectBoard.body.columns[0]!.id, title: 'Scheda archivio' },
      csrf: true,
    });
    assert.equal(card.status, 200);
    const extra = await user.request<{ board: WorkspaceBoard }>(`/api/projects/${projectId}/boards`, {
      method: 'POST',
      body: { name: 'Idee' },
      csrf: true,
    });
    assert.equal(extra.status, 200);

    const moved = await user.request<{ personalBacheca: boolean }>(`/api/projects/${projectId}/to-personal`, {
      method: 'POST',
      csrf: true,
    });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.personalBacheca, true);

    const projects = await user.request<{ projects: Array<{ id: string }> }>('/api/projects');
    assert.ok(!projects.body.projects.some((project) => project.id === projectId));

    const bachecas = await user.request<{
      bachecas: Array<{ id: string; default: boolean; shared: boolean; boardCount: number }>;
    }>('/api/board/bachecas');
    assert.equal(bachecas.status, 200);
    const defaultBacheca = bachecas.body.bachecas.find((entry) => entry.id === initialBachecaId);
    assert.ok(defaultBacheca);
    assert.equal(defaultBacheca.default, true);
    const movedBacheca = bachecas.body.bachecas.find((entry) => entry.id === projectId);
    assert.ok(movedBacheca);
    assert.equal(movedBacheca.default, false);
    assert.equal(movedBacheca.shared, false);
    assert.equal(movedBacheca.boardCount, 2);

    const personal = await user.request<WorkspaceBoardResponse & { personal: boolean; bachecaId: string }>(
      `/api/board?bacheca=${initialBachecaId}`,
    );
    assert.equal(personal.status, 200);
    assert.equal(personal.body.personal, true);
    assert.equal(personal.body.bachecaId, initialBachecaId);
    assert.equal(personal.body.board.id, initialBoard);
    assert.ok(!personal.body.boards.some((board) => board.id === projectBoard.body.board.id));
    assert.equal((await admin.request(`/api/board?bacheca=${initialBachecaId}`)).status, 404);
    assert.equal(
      (
        await user.request(`/api/projects/${initialBachecaId}/boards`, {
          method: 'POST',
          body: { name: 'Personale extra' },
          csrf: true,
        })
      ).status,
      200,
    );

    const opened = await user.request<
      WorkspaceBoardResponse & {
        personal: boolean;
        bachecaId: string;
        personalBacheca: boolean;
        sharedWorkspace: boolean;
      }
    >(`/api/board?bacheca=${projectId}`);
    assert.equal(opened.status, 200);
    assert.equal(opened.body.personal, true);
    assert.equal(opened.body.bachecaId, projectId);
    assert.equal(opened.body.personalBacheca, true);
    assert.equal(opened.body.sharedWorkspace, false);
    assert.ok(opened.body.boards.some((board) => board.name === 'Idee'));
    assert.ok(opened.body.columns.some((column) => column.cards.some((entry) => entry.title === 'Scheda archivio')));

    const back = await user.request<{ project: { id: string } }>(`/api/projects/${projectId}/to-project`, {
      method: 'POST',
      csrf: true,
    });
    assert.equal(back.status, 200);
    assert.equal(back.body.project.id, projectId);

    const projectsAgain = await user.request<{ projects: Array<{ id: string; boardCount: number }> }>('/api/projects');
    const converted = projectsAgain.body.projects.find((project) => project.id === projectId);
    assert.ok(converted);
    assert.equal(converted.boardCount, 2);

    const fresh = await user.request<{ board: { id: string }; bachecaId: string }>('/api/board');
    assert.equal(fresh.body.board.id, initialBoard);
    assert.equal(fresh.body.bachecaId, initialBachecaId);
    const listedAgain = await user.request<{ bachecas: Array<{ id: string }> }>('/api/board/bachecas');
    assert.ok(!listedAgain.body.bachecas.some((entry) => entry.id === projectId));
    const reopened = await user.request<WorkspaceBoardResponse>(`/api/board?project=${projectId}`);
    assert.ok(reopened.body.boards.some((board) => board.name === 'Idee'));
    assert.ok(reopened.body.columns.some((column) => column.cards.some((entry) => entry.title === 'Scheda archivio')));
  });

  it('creates a separate Bacheca for every moved project', async () => {
    const defaultState = await user.request<{ bachecaId: string; board: { id: string } }>('/api/board');
    const defaultBachecaId = defaultState.body.bachecaId;
    const first = await user.request<{ project: { id: string } }>('/api/projects', {
      method: 'POST',
      body: { name: 'Primo archivio' },
      csrf: true,
    });
    const second = await user.request<{ project: { id: string } }>('/api/projects', {
      method: 'POST',
      body: { name: 'Secondo archivio' },
      csrf: true,
    });
    const firstId = first.body.project.id;
    const secondId = second.body.project.id;
    const firstBoard = await user.request<WorkspaceBoardResponse>(`/api/board?project=${firstId}`);
    const secondBoard = await user.request<WorkspaceBoardResponse>(`/api/board?project=${secondId}`);
    await user.request(`/api/projects/${firstId}/boards`, {
      method: 'POST',
      body: { name: 'Solo primo' },
      csrf: true,
    });
    await user.request(`/api/projects/${secondId}/boards`, {
      method: 'POST',
      body: { name: 'Solo secondo' },
      csrf: true,
    });

    assert.equal(
      (await user.request(`/api/projects/${firstId}/to-personal`, { method: 'POST', csrf: true })).status,
      200,
    );
    assert.equal(
      (await user.request(`/api/projects/${secondId}/to-personal`, { method: 'POST', csrf: true })).status,
      200,
    );

    const personal = await user.request<WorkspaceBoardResponse>(`/api/board?bacheca=${defaultBachecaId}`);
    assert.ok(!personal.body.boards.some((board) => board.id === firstBoard.body.board.id));
    assert.ok(!personal.body.boards.some((board) => board.id === secondBoard.body.board.id));
    const bachecas = await user.request<{
      bachecas: Array<{ id: string; default: boolean; shared: boolean; boardCount: number }>;
    }>('/api/board/bachecas');
    const moved = bachecas.body.bachecas.filter((entry) => entry.id === firstId || entry.id === secondId);
    assert.equal(moved.length, 2);
    for (const entry of moved) {
      assert.equal(entry.default, false);
      assert.equal(entry.shared, false);
      assert.equal(entry.boardCount, 2);
    }

    const openedFirst = await user.request<WorkspaceBoardResponse & { personalBacheca: boolean }>(
      `/api/board?bacheca=${firstId}`,
    );
    const openedSecond = await user.request<WorkspaceBoardResponse & { personalBacheca: boolean }>(
      `/api/board?bacheca=${secondId}`,
    );
    assert.equal(openedFirst.body.personalBacheca, true);
    assert.equal(openedSecond.body.personalBacheca, true);
    assert.equal(
      (
        await user.request(`/api/projects/${firstId}/boards`, {
          method: 'POST',
          body: { name: 'Aggiunta dopo lo spostamento' },
          csrf: true,
        })
      ).status,
      200,
    );
    assert.notEqual(openedFirst.body.board.id, openedSecond.body.board.id);
    assert.ok(openedFirst.body.boards.some((board) => board.name === 'Solo primo'));
    assert.ok(!openedFirst.body.boards.some((board) => board.name === 'Solo secondo'));
    assert.ok(openedSecond.body.boards.some((board) => board.name === 'Solo secondo'));
    assert.ok(!openedSecond.body.boards.some((board) => board.name === 'Solo primo'));

    assert.equal(
      (await user.request(`/api/projects/${firstId}/to-project`, { method: 'POST', csrf: true })).status,
      200,
    );
    const after = await user.request<{ bachecas: Array<{ id: string }> }>('/api/board/bachecas');
    assert.ok(!after.body.bachecas.some((entry) => entry.id === firstId));
    assert.ok(after.body.bachecas.some((entry) => entry.id === secondId));
  });

  it('moves a shared project into a shared Bacheca and keeps every member', async () => {
    const created = await user.request<{ project: { id: string } }>('/api/projects', {
      method: 'POST',
      body: { name: 'Condiviso' },
      csrf: true,
    });
    const projectId = created.body.project.id;
    const adminMe = await admin.request<{ user: { id: string } }>('/api/auth/me');
    const added = await user.request(`/api/projects/${projectId}/members`, {
      method: 'POST',
      body: { userId: adminMe.body.user.id },
      csrf: true,
    });
    assert.equal(added.status, 200);

    // A regular member can migrate the shared project, not only the owner.
    const moved = await admin.request<{ shared: boolean; personalBacheca: boolean }>(
      `/api/projects/${projectId}/to-personal`,
      {
        method: 'POST',
        csrf: true,
      },
    );
    assert.equal(moved.status, 200);
    assert.equal(moved.body.shared, true);
    assert.equal(moved.body.personalBacheca, false);

    const userProjects = await user.request<{ projects: Array<{ id: string }> }>('/api/projects');
    assert.ok(!userProjects.body.projects.some((project) => project.id === projectId));
    const adminProjects = await admin.request<{ projects: Array<{ id: string }> }>('/api/projects');
    assert.ok(!adminProjects.body.projects.some((project) => project.id === projectId));

    const adminBoard = await admin.request<{
      bachecas: Array<{ id: string; default: boolean; shared: boolean; memberCount: number }>;
    }>('/api/board/bachecas');
    assert.equal(adminBoard.status, 200);
    const shared = adminBoard.body.bachecas.find((entry) => entry.id === projectId);
    assert.ok(shared);
    assert.equal(shared.default, false);
    assert.equal(shared.shared, true);
    assert.equal(shared.memberCount, 2);

    const ownerBoard = await user.request<{ bachecas: Array<{ id: string }> }>('/api/board/bachecas');
    assert.ok(ownerBoard.body.bachecas.some((entry) => entry.id === projectId));

    const opened = await admin.request<{ sharedWorkspace: boolean; members: Array<{ id: string }> }>(
      `/api/board?project=${projectId}`,
    );
    assert.equal(opened.status, 200);
    assert.equal(opened.body.sharedWorkspace, true);
    assert.equal(opened.body.members.length, 2);
    const outsider = await createUser(admin, 'outsider', 'OutsideUser42!');
    assert.equal((await outsider.request(`/api/board?project=${projectId}`)).status, 404);

    // Any member can bring it back to Projects for the whole team.
    const back = await admin.request(`/api/projects/${projectId}/to-project`, { method: 'POST', csrf: true });
    assert.equal(back.status, 200);
    const adminProjectsAgain = await admin.request<{ projects: Array<{ id: string }> }>('/api/projects');
    assert.ok(adminProjectsAgain.body.projects.some((project) => project.id === projectId));
    const userProjectsAgain = await user.request<{ projects: Array<{ id: string }> }>('/api/projects');
    assert.ok(userProjectsAgain.body.projects.some((project) => project.id === projectId));
    const adminBoardAgain = await admin.request<{ bachecas: Array<{ id: string }> }>('/api/board/bachecas');
    assert.ok(!adminBoardAgain.body.bachecas.some((entry) => entry.id === projectId));
  });
});
