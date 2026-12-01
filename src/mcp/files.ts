import { Readable } from 'node:stream';
import type { AppContext } from '../context.js';
import { decryptRange, encryptStreamToFile, generateFileKey, unwrapKey, wrapKey } from '../crypto.js';
import { withTransaction } from '../db.js';
import { badRequest, conflict, HttpError, notFound, payloadTooLarge } from '../errors.js';
import { descendantFiles, type FileRow, fileJson, folderPath, getFile, isDescendant } from '../files/access.js';
import { sniffContent } from '../sniff.js';
import { blobPath, ensureUserDir, removeBlobIfExists } from '../storage.js';
import { newId, nowMs, sanitizeFileName } from '../util.js';
import type { McpUser } from './oauth.js';
import {
  destructive,
  idArg,
  type McpTool,
  objectSchema,
  optionalBool,
  optionalId,
  optionalNum,
  optionalStr,
  readOnly,
  str,
  text,
} from './tools.js';

const MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_READ_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 128 * 1024;
const MAX_LIST_ITEMS = 1000;
const DEFAULT_LIST_ITEMS = 200;

const TEXT_MIME =
  /^(text\/|application\/(json|xml|xhtml\+xml|javascript|ecmascript|sql|x-yaml|yaml|x-sh|x-httpd-php|rtf)|image\/svg\+xml)/i;

function personalFile(
  ctx: AppContext,
  fileId: string,
  userId: string,
  options: { includeDeleted?: boolean } = {},
): FileRow {
  const file = getFile(ctx.db, fileId);
  if (!file || file.project_id !== null || file.owner_id !== userId) throw notFound('File personale non trovato');
  if (!options.includeDeleted && file.deleted_at !== null) throw notFound('File personale non trovato');
  return file;
}

function personalParent(ctx: AppContext, parentId: string | null, userId: string): FileRow | null {
  if (!parentId) return null;
  const folder = personalFile(ctx, parentId, userId);
  if (folder.kind !== 'folder') throw notFound('Cartella non trovata');
  return folder;
}

function nameTaken(
  db: AppContext['db'],
  userId: string,
  parentId: string | null,
  name: string,
  excludeId?: string,
): boolean {
  const row = db
    .prepare(
      `SELECT id FROM files
       WHERE owner_id = ? AND IFNULL(parent_id, '') = ? AND name = ? COLLATE NOCASE
         AND deleted_at IS NULL AND (? IS NULL OR id != ?)`,
    )
    .get(userId, parentId ?? '', name, excludeId ?? null, excludeId ?? null);
  return Boolean(row);
}

function uniqueName(db: AppContext['db'], userId: string, parentId: string | null, desired: string): string {
  const base = sanitizeFileName(desired).slice(0, 160);
  let candidate = base;
  let counter = 2;
  while (nameTaken(db, userId, parentId, candidate)) {
    candidate = `${base.slice(0, 150)} (${counter})`;
    counter += 1;
  }
  return candidate;
}

function userStorage(ctx: AppContext, userId: string): { usedBytes: number; quotaBytes: number } {
  const row = ctx.db.prepare('SELECT used_bytes, quota_bytes FROM users WHERE id = ?').get(userId) as
    | { used_bytes: number; quota_bytes: number }
    | undefined;
  if (!row) throw notFound('Utente non trovato');
  return { usedBytes: Number(row.used_bytes), quotaBytes: Number(row.quota_bytes) };
}

function fileView(ctx: AppContext, row: FileRow, user: McpUser): Record<string, unknown> {
  return {
    ...fileJson(ctx.db, row, user.id),
    ownerId: row.owner_id,
    owner: { id: user.id, username: user.username, displayName: user.display_name },
    contentTool: row.kind === 'file' ? 'files_read' : null,
  };
}

function normalizeLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_LIST_ITEMS;
  return Math.max(1, Math.min(value, MAX_LIST_ITEMS));
}

function searchPattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

async function createPersonalFile(
  ctx: AppContext,
  user: McpUser,
  input: { name: string; parentId: string | null; content: Buffer; mime?: string },
): Promise<FileRow> {
  const userRow = ctx.db.prepare('SELECT quota_bytes, used_bytes FROM users WHERE id = ?').get(user.id) as
    | { quota_bytes: number; used_bytes: number }
    | undefined;
  if (!userRow) throw notFound('Utente non trovato');
  if (input.content.length > MAX_WRITE_BYTES) {
    throw payloadTooLarge(`Un file creato via MCP può essere al massimo ${MAX_WRITE_BYTES} byte`);
  }
  if (input.content.length > ctx.config.maxUploadBytes) {
    throw payloadTooLarge('File oltre il limite consentito');
  }
  if (
    Number(userRow.quota_bytes) > 0 &&
    Number(userRow.used_bytes) + input.content.length > Number(userRow.quota_bytes)
  ) {
    throw payloadTooLarge('Quota di spazio esaurita');
  }
  const name = sanitizeFileName(input.name);
  if (nameTaken(ctx.db, user.id, input.parentId, name)) {
    throw conflict('Esiste già un elemento con questo nome', 'name_taken');
  }
  if (ctx.scanner.enabled) {
    const scan = await ctx.scanner.scanBuffer(input.content, `mcp:${user.id}`);
    if (!scan.clean) {
      throw new HttpError(422, 'malware_detected', 'Il file è stato bloccato dalla scansione antivirus.');
    }
  }
  const sniff = sniffContent(input.content.subarray(0, 8192));
  const providedMime = input.mime?.trim();
  const mime =
    providedMime && /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(providedMime) && providedMime.length <= 120
      ? providedMime
      : sniff.mime;
  const id = newId();
  const key = generateFileKey();
  const wrapped = wrapKey(ctx.secrets.masterKey, key, `file:${id}:1`);
  const destination = blobPath(ctx.config, user.id, id, 1);
  ensureUserDir(ctx.config, user.id);
  const encrypted = await encryptStreamToFile({
    source: Readable.from([input.content]),
    destination,
    fileKey: key,
    fileId: id,
    version: 1,
    size: input.content.length,
  });
  try {
    withTransaction(ctx.db, () => {
      const current = ctx.db.prepare('SELECT quota_bytes, used_bytes FROM users WHERE id = ?').get(user.id) as {
        quota_bytes: number;
        used_bytes: number;
      };
      if (
        Number(current.quota_bytes) > 0 &&
        Number(current.used_bytes) + input.content.length > Number(current.quota_bytes)
      ) {
        throw payloadTooLarge('Quota di spazio esaurita');
      }
      ctx.db
        .prepare(
          `INSERT INTO files (id, owner_id, parent_id, project_id, name, kind, size, mime, wrapped_key, storage_path,
            checksum, version, scan_status, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, 'file', ?, ?, ?, ?, ?, 1, 'clean', ?, ?)`,
        )
        .run(
          id,
          user.id,
          input.parentId,
          name,
          input.content.length,
          mime,
          wrapped,
          destination,
          encrypted.sha256,
          nowMs(),
          nowMs(),
        );
      ctx.db
        .prepare('UPDATE users SET used_bytes = used_bytes + ?, updated_at = ? WHERE id = ?')
        .run(input.content.length, nowMs(), user.id);
    });
  } catch (error) {
    await removeBlobIfExists(destination);
    throw error;
  }
  const created = getFile(ctx.db, id);
  if (!created) throw new Error('Creazione file non riuscita');
  return created;
}

export const fileTools: McpTool[] = [
  {
    name: 'files_list',
    title: 'Elenca i file personali',
    description:
      'Elenca cartelle e file dello spazio personale dell’utente. Supporta una cartella (parentId), la ricerca per nome, i preferiti e il cestino. Restituisce anche lo spazio usato e la quota.',
    scope: 'files',
    inputSchema: objectSchema({
      parentId: text('ID della cartella. Ometti per la radice.'),
      search: text('Cerca nel nome dei file personali.', 200),
      view: {
        type: 'string',
        enum: ['files', 'favorites', 'trash'],
        description: 'Vista da elencare. Default: files.',
      },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_ITEMS, description: 'Numero massimo di elementi.' },
    }),
    annotations: readOnly,
    run: (ctx, user, args) => {
      const view = optionalStr(args, 'view', 20) ?? 'files';
      if (!['files', 'favorites', 'trash'].includes(view)) throw badRequest('Vista non valida');
      const limit = normalizeLimit(optionalNum(args, 'limit'));
      const search = optionalStr(args, 'search', 200)?.trim();
      const parentId = optionalId(args, 'parentId');
      const parent = personalParent(ctx, parentId ?? null, user.id);
      let rows: FileRow[];
      if (view === 'trash') {
        rows = ctx.db
          .prepare(
            `SELECT f.* FROM files f LEFT JOIN files p ON p.id = f.parent_id
             WHERE f.owner_id = ? AND f.project_id IS NULL AND f.deleted_at IS NOT NULL
               AND (f.parent_id IS NULL OR p.deleted_at IS NULL)
             ORDER BY f.deleted_at DESC LIMIT ?`,
          )
          .all(user.id, limit) as unknown as FileRow[];
      } else if (search) {
        rows = ctx.db
          .prepare(
            `SELECT * FROM files
             WHERE owner_id = ? AND project_id IS NULL AND deleted_at IS NULL
               AND name LIKE ? ESCAPE '\\'
             ORDER BY kind DESC, name COLLATE NOCASE LIMIT ?`,
          )
          .all(user.id, searchPattern(search), limit) as unknown as FileRow[];
      } else if (view === 'favorites') {
        rows = ctx.db
          .prepare(
            `SELECT * FROM files
             WHERE owner_id = ? AND project_id IS NULL AND favorite = 1 AND deleted_at IS NULL
             ORDER BY kind DESC, name COLLATE NOCASE LIMIT ?`,
          )
          .all(user.id, limit) as unknown as FileRow[];
      } else {
        rows = (parent
          ? ctx.db
              .prepare(
                `SELECT * FROM files WHERE owner_id = ? AND parent_id = ? AND project_id IS NULL
                     AND deleted_at IS NULL ORDER BY kind DESC, name COLLATE NOCASE LIMIT ?`,
              )
              .all(user.id, parent.id, limit)
          : ctx.db
              .prepare(
                `SELECT * FROM files WHERE owner_id = ? AND parent_id IS NULL AND project_id IS NULL
                     AND deleted_at IS NULL ORDER BY kind DESC, name COLLATE NOCASE LIMIT ?`,
              )
              .all(user.id, limit)) as unknown as FileRow[];
      }
      return {
        view,
        parentId: parent?.id ?? null,
        breadcrumb: folderPath(ctx.db, parent?.id ?? null, user.id),
        items: rows.map((row) => fileView(ctx, row, user)),
        storage: userStorage(ctx, user.id),
      };
    },
  },
  {
    name: 'files_get',
    title: 'Leggi i dettagli di un file personale',
    description: 'Restituisce metadati, percorso e permessi di un file o di una cartella personale.',
    scope: 'files',
    inputSchema: objectSchema({ fileId: text('ID del file o della cartella.') }, ['fileId']),
    annotations: readOnly,
    run: (ctx, user, args) => {
      const file = personalFile(ctx, idArg(args, 'fileId'), user.id, { includeDeleted: true });
      return {
        item: fileView(ctx, file, user),
        breadcrumb: folderPath(ctx.db, file.parent_id, user.id),
      };
    },
  },
  {
    name: 'files_read',
    title: 'Leggi il contenuto di un file personale',
    description:
      'Legge il contenuto decifrato di un file personale. I file di testo sono restituiti in UTF-8, gli altri in base64. Supporta offset e maxBytes per i file grandi; il massimo è 1 MiB per chiamata.',
    scope: 'files',
    inputSchema: objectSchema(
      {
        fileId: text('ID del file.'),
        offset: { type: 'integer', minimum: 0, description: 'Byte da cui iniziare. Default 0.' },
        maxBytes: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_READ_BYTES,
          description: 'Byte massimi da leggere. Default 262144.',
        },
      },
      ['fileId'],
    ),
    annotations: readOnly,
    run: async (ctx, user, args) => {
      const file = personalFile(ctx, idArg(args, 'fileId'), user.id);
      if (file.kind !== 'file') throw badRequest('La cartella non ha un contenuto da leggere');
      if (file.scan_status === 'infected') throw new HttpError(410, 'file_quarantined', 'File in quarantena');
      if (file.scan_status === 'error') throw new HttpError(423, 'file_unavailable', 'File non disponibile');
      if (!file.wrapped_key || !file.storage_path) throw notFound('File non trovato');
      const size = Number(file.size);
      const offset = Math.max(0, optionalNum(args, 'offset') ?? 0);
      const maxBytes = Math.max(1, Math.min(optionalNum(args, 'maxBytes') ?? DEFAULT_READ_BYTES, MAX_READ_BYTES));
      const start = Math.min(offset, size);
      const end = Math.min(size - 1, start + maxBytes - 1);
      let buffer = Buffer.alloc(0);
      if (size > 0 && start < size) {
        const key = unwrapKey(ctx.secrets.masterKey, file.wrapped_key, `file:${file.id}:${file.version}`);
        const chunks: Buffer[] = [];
        for await (const chunk of decryptRange({
          path: file.storage_path,
          fileKey: key,
          fileId: file.id,
          version: file.version,
          start,
          end,
        })) {
          chunks.push(chunk);
        }
        buffer = Buffer.concat(chunks);
      }
      const textMode = TEXT_MIME.test(file.mime);
      const nextOffset = start + buffer.length;
      return {
        item: fileView(ctx, file, user),
        offset: start,
        bytesRead: buffer.length,
        truncated: nextOffset < size,
        nextOffset: nextOffset < size ? nextOffset : null,
        encoding: textMode ? 'utf8' : 'base64',
        content: textMode ? buffer.toString('utf8') : buffer.toString('base64'),
      };
    },
  },
  {
    name: 'files_create_folder',
    title: 'Crea una cartella personale',
    description: 'Crea una cartella nello spazio personale, nella radice o dentro un’altra cartella.',
    scope: 'files',
    inputSchema: objectSchema(
      {
        name: text('Nome della cartella.', 200),
        parentId: text('ID della cartella in cui crearla. Ometti per la radice.'),
      },
      ['name'],
    ),
    run: (ctx, user, args) => {
      const parent = personalParent(ctx, optionalId(args, 'parentId') ?? null, user.id);
      const name = sanitizeFileName(str(args, 'name', 200));
      if (nameTaken(ctx.db, user.id, parent?.id ?? null, name)) {
        throw conflict('Esiste già un elemento con questo nome', 'name_taken');
      }
      const id = newId();
      ctx.db
        .prepare(
          `INSERT INTO files (id, owner_id, parent_id, project_id, name, kind, size, mime, version, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, 'folder', 0, 'inode/directory', 1, ?, ?)`,
        )
        .run(id, user.id, parent?.id ?? null, name, nowMs(), nowMs());
      const created = getFile(ctx.db, id);
      if (!created) throw new Error('Creazione cartella non riuscita');
      return { item: fileView(ctx, created, user) };
    },
  },
  {
    name: 'files_write',
    title: 'Crea un file personale',
    description:
      'Crea un file nello spazio personale con contenuto UTF-8 o base64 (massimo 128 KiB). Il tipo viene riconosciuto dal contenuto; puoi passare un mime esplicito.',
    scope: 'files',
    inputSchema: objectSchema(
      {
        name: text('Nome del file.', 200),
        content: text('Contenuto del file. Testo UTF-8 oppure base64.', 200000),
        encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'Codifica del contenuto. Default utf8.' },
        mime: text('MIME esplicito, es. text/markdown o application/json.', 120),
        parentId: text('ID della cartella di destinazione. Ometti per la radice.'),
      },
      ['name', 'content'],
    ),
    run: async (ctx, user, args) => {
      const encoding = optionalStr(args, 'encoding', 10) ?? 'utf8';
      if (encoding !== 'utf8' && encoding !== 'base64') throw badRequest('Encoding non supportato');
      const raw = optionalStr(args, 'content', 200000) ?? '';
      const content = encoding === 'base64' ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8');
      const parent = personalParent(ctx, optionalId(args, 'parentId') ?? null, user.id);
      const created = await createPersonalFile(ctx, user, {
        name: str(args, 'name', 200),
        parentId: parent?.id ?? null,
        content,
        mime: optionalStr(args, 'mime', 120),
      });
      return { item: fileView(ctx, created, user) };
    },
  },
  {
    name: 'files_update',
    title: 'Rinomina, sposta o aggiungi ai preferiti',
    description: 'Aggiorna nome, cartella o stato preferito di un file personale.',
    scope: 'files',
    inputSchema: objectSchema(
      {
        fileId: text('ID del file o della cartella.'),
        name: text('Nuovo nome.', 200),
        parentId: { type: ['string', 'null'], description: 'Nuova cartella, null per la radice.' },
        favorite: { type: 'boolean', description: 'Aggiungi o rimuovi dai preferiti.' },
      },
      ['fileId'],
    ),
    run: (ctx, user, args) => {
      const file = personalFile(ctx, idArg(args, 'fileId'), user.id);
      const name = optionalStr(args, 'name', 200);
      const favorite = optionalBool(args, 'favorite');
      const parentId = Object.hasOwn(args, 'parentId')
        ? args.parentId === null
          ? null
          : idArg(args, 'parentId')
        : undefined;
      if (name === undefined && favorite === undefined && parentId === undefined) {
        throw badRequest('Nessuna modifica richiesta');
      }
      const newName = name === undefined ? file.name : sanitizeFileName(name);
      let destinationParent = file.parent_id;
      if (parentId !== undefined) {
        if (parentId !== null) {
          const parent = personalParent(ctx, parentId, user.id);
          if (!parent) throw notFound('Cartella non trovata');
          if (file.kind === 'folder' && (file.id === parent.id || isDescendant(ctx.db, file.id, parent.id))) {
            throw badRequest('Non puoi spostare una cartella dentro se stessa');
          }
          destinationParent = parent.id;
        } else {
          destinationParent = null;
        }
      }
      if (
        (newName !== file.name || destinationParent !== file.parent_id) &&
        nameTaken(ctx.db, user.id, destinationParent, newName, file.id)
      ) {
        throw conflict('Esiste già un elemento con questo nome nella cartella');
      }
      const now = nowMs();
      ctx.db
        .prepare('UPDATE files SET name = ?, parent_id = ?, favorite = ?, updated_at = ? WHERE id = ?')
        .run(newName, destinationParent, favorite === undefined ? file.favorite : favorite ? 1 : 0, now, file.id);
      const updated = getFile(ctx.db, file.id);
      if (!updated) throw notFound('File non trovato');
      return { item: fileView(ctx, updated, user) };
    },
  },
  {
    name: 'files_delete',
    title: 'Sposta nel cestino o elimina definitivamente',
    description:
      'Sposta un file o una cartella personale nel cestino. Con permanent=true elimina definitivamente solo un elemento già nel cestino, comprese le versioni e i contenuti cifrati.',
    scope: 'files',
    inputSchema: objectSchema(
      {
        fileId: text('ID del file o della cartella.'),
        permanent: { type: 'boolean', description: 'true per eliminare definitivamente dal cestino.' },
      },
      ['fileId'],
    ),
    annotations: destructive,
    run: async (ctx, user, args) => {
      const permanent = optionalBool(args, 'permanent') ?? false;
      const file = personalFile(ctx, idArg(args, 'fileId'), user.id, { includeDeleted: true });
      if (!permanent) {
        if (file.deleted_at !== null) throw badRequest('Elemento già nel cestino');
        const now = nowMs();
        const rows = descendantFiles(ctx.db, file.id);
        withTransaction(ctx.db, () => {
          for (const row of rows) {
            ctx.db.prepare('UPDATE files SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now, now, row.id);
          }
        });
        return { deleted: true, permanent: false, fileId: file.id, items: rows.length };
      }
      if (file.deleted_at === null) throw badRequest('Sposta prima l’elemento nel cestino');
      const rows = descendantFiles(ctx.db, file.id);
      const perOwner = new Map<string, number>();
      for (const row of rows) {
        const versions = ctx.db
          .prepare('SELECT storage_path, size FROM file_versions WHERE file_id = ?')
          .all(row.id) as Array<{ storage_path: string; size: number }>;
        for (const version of versions) {
          await removeBlobIfExists(version.storage_path);
          perOwner.set(row.owner_id, (perOwner.get(row.owner_id) ?? 0) + Number(version.size));
        }
        if (row.kind === 'file' && row.storage_path) {
          await removeBlobIfExists(row.storage_path);
          perOwner.set(row.owner_id, (perOwner.get(row.owner_id) ?? 0) + Number(row.size));
        }
      }
      withTransaction(ctx.db, () => {
        ctx.db.prepare('DELETE FROM files WHERE id = ?').run(file.id);
        for (const [ownerId, size] of perOwner) {
          ctx.db
            .prepare('UPDATE users SET used_bytes = MAX(0, used_bytes - ?), updated_at = ? WHERE id = ?')
            .run(size, nowMs(), ownerId);
        }
      });
      return { deleted: true, permanent: true, fileId: file.id, items: rows.length };
    },
  },
  {
    name: 'files_restore',
    title: 'Ripristina dal cestino',
    description: 'Ripristina un file o una cartella personale dal cestino. Se il nome è occupato viene rinominato.',
    scope: 'files',
    inputSchema: objectSchema({ fileId: text('ID del file o della cartella.') }, ['fileId']),
    run: (ctx, user, args) => {
      const file = personalFile(ctx, idArg(args, 'fileId'), user.id, { includeDeleted: true });
      if (file.deleted_at === null) throw badRequest('Elemento non nel cestino');
      const parent = file.parent_id ? getFile(ctx.db, file.parent_id) : null;
      const canRestoreToParent =
        parent &&
        parent.deleted_at === null &&
        parent.project_id === null &&
        parent.owner_id === user.id &&
        parent.kind === 'folder';
      const destinationParent = canRestoreToParent ? parent.id : null;
      const rootName = nameTaken(ctx.db, user.id, destinationParent, file.name, file.id)
        ? uniqueName(ctx.db, user.id, destinationParent, file.name)
        : file.name;
      const now = nowMs();
      withTransaction(ctx.db, () => {
        ctx.db
          .prepare('UPDATE files SET parent_id = ?, name = ?, deleted_at = NULL, updated_at = ? WHERE id = ?')
          .run(destinationParent, rootName, now, file.id);
        for (const row of descendantFiles(ctx.db, file.id)) {
          if (row.id === file.id) continue;
          const restoredName = nameTaken(ctx.db, user.id, row.parent_id, row.name, row.id)
            ? uniqueName(ctx.db, user.id, row.parent_id, row.name)
            : row.name;
          ctx.db
            .prepare('UPDATE files SET name = ?, deleted_at = NULL, updated_at = ? WHERE id = ?')
            .run(restoredName, now, row.id);
        }
      });
      const restored = getFile(ctx.db, file.id);
      if (!restored) throw notFound('File non trovato');
      return { item: fileView(ctx, restored, user) };
    },
  },
];
