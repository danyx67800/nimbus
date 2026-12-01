import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Client, createRuntime, createUser, makeAdmin, type TestRuntime } from './helpers.js';

interface RpcToolResult {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function challengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

async function rpc(
  base: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function callTool(
  base: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const response = await rpc(base, token, 'tools/call', { name, arguments: args });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const result = response.body.result as RpcToolResult;
  assert.equal(result.isError, false, result.content?.[0]?.text);
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe('MCP board server with OAuth', () => {
  let context: TestRuntime;
  let admin: Client;
  let redirectUri: string;
  let verifier: string;
  let clientId: string;
  let accessToken: string;
  let refreshToken: string;
  let cardId: string;
  let columnId: string;
  let projectId: string;
  let secondBoardId: string;
  let personalFileId: string;
  let bobToken: string;

  async function authorizeCode(session: Client = admin): Promise<string> {
    const challenge = challengeFor(verifier);
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'state-123',
      scope: 'board files',
    });
    const page = await session.request(`/oauth/authorize?${query.toString()}`);
    assert.equal(page.status, 200);
    assert.match(page.text, /Autorizzare/);
    const decision = await session.request('/oauth/authorize/decision', {
      method: 'POST',
      raw: Buffer.from(
        new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'state-123',
          scope: 'board files',
          csrf: session.csrf,
          decision: 'allow',
        }).toString(),
      ),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(decision.status, 303, decision.text);
    // Chrome and Safari check the redirect to the client against form-action.
    assert.ok(
      (decision.headers.get('content-security-policy') ?? '').includes(`form-action 'self' ${context.base}`),
      decision.headers.get('content-security-policy') ?? '',
    );
    const location = new URL(decision.headers.get('location') ?? '');
    assert.equal(location.origin + location.pathname, redirectUri);
    assert.equal(location.searchParams.get('state'), 'state-123');
    const code = location.searchParams.get('code');
    assert.ok(code);
    return code;
  }

  before(async () => {
    context = await createRuntime();
    admin = await makeAdmin(context.base);
    verifier = 'v'.repeat(48);
    redirectUri = `${context.base}/callback`;
    const registration = await admin.request<{
      client_id?: string;
      redirect_uris?: string[];
      token_endpoint_auth_method?: string;
    }>('/oauth/register', {
      method: 'POST',
      body: { client_name: 'Claude Test', redirect_uris: [redirectUri] },
      csrf: false,
    });
    assert.equal(registration.status, 201, registration.text);
    assert.ok(registration.body.client_id);
    assert.equal(registration.body.token_endpoint_auth_method, 'none');
    clientId = registration.body.client_id;

    const code = await authorizeCode();
    const token = await admin.request<{
      access_token?: string;
      refresh_token?: string;
      token_type?: string;
      scope?: string;
      error?: string;
    }>('/oauth/token', {
      method: 'POST',
      body: {
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      },
      csrf: false,
    });
    assert.equal(token.status, 200, token.text);
    assert.equal(token.body.token_type, 'Bearer');
    assert.equal(token.body.scope, 'board files');
    accessToken = token.body.access_token ?? '';
    refreshToken = token.body.refresh_token ?? '';
    assert.ok(accessToken);
    assert.ok(refreshToken);
  });

  after(async () => {
    await context.close();
  });

  it('advertises OAuth discovery and challenges unauthenticated MCP calls', async () => {
    const metadata = await admin.request<Record<string, unknown>>('/.well-known/oauth-authorization-server');
    assert.equal(metadata.status, 200);
    assert.equal(metadata.body.issuer, context.base);
    assert.equal(metadata.body.registration_endpoint, `${context.base}/oauth/register`);
    assert.deepEqual(metadata.body.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(metadata.body.scopes_supported, ['board', 'files']);

    const resource = await admin.request<Record<string, unknown>>('/.well-known/oauth-protected-resource');
    assert.equal(resource.status, 200);
    assert.equal(resource.body.resource, `${context.base}/mcp`);

    const unauthorized = await fetch(`${context.base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get('www-authenticate') ?? '', /resource_metadata=/);

    const loginPage = await new Client(context.base).request(
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challengeFor(verifier)}&code_challenge_method=S256`,
    );
    assert.equal(loginPage.status, 302);
    assert.match(loginPage.headers.get('location') ?? '', /^\/login\?next=/);
  });

  it('accepts native MCP callbacks and keeps the public OAuth origin behind a TLS tunnel', async () => {
    const forwarded = await admin.request<Record<string, unknown>>('/.well-known/oauth-authorization-server', {
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'nimbus.example.test' },
    });
    assert.equal(forwarded.status, 200);
    assert.equal(forwarded.body.issuer, 'https://nimbus.example.test');
    assert.equal(forwarded.body.authorization_endpoint, 'https://nimbus.example.test/oauth/authorize');

    const registration = await admin.request<{ client_id?: string }>('/oauth/register', {
      method: 'POST',
      body: {
        client_name: 'Cursor Test',
        redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback', 'http://127.0.0.1/callback'],
      },
      csrf: false,
    });
    assert.equal(registration.status, 201, registration.text);
    const nativeClientId = registration.body.client_id ?? '';
    assert.ok(nativeClientId);

    const query = new URLSearchParams({
      response_type: 'code',
      client_id: nativeClientId,
      redirect_uri: 'http://127.0.0.1:49812/callback',
      code_challenge: challengeFor(verifier),
      code_challenge_method: 'S256',
      state: 'native-state',
      scope: 'board',
    });
    const page = await admin.request(`/oauth/authorize?${query.toString()}`);
    assert.equal(page.status, 200, page.text);
    assert.match(page.text, /Autorizzare/);
    // Browsers enforce form-action of the consent document over the POST and the
    // redirects it triggers, so the page itself must allow the client callback.
    assert.ok(
      (page.headers.get('content-security-policy') ?? '').includes("form-action 'self' http://127.0.0.1:49812"),
      page.headers.get('content-security-policy') ?? '',
    );

    // The consent form posts from the public HTTPS origin while the request
    // reaches the app over HTTP behind the tunnel.
    const decision = await admin.request('/oauth/authorize/decision', {
      method: 'POST',
      raw: Buffer.from(
        new URLSearchParams({
          response_type: 'code',
          client_id: nativeClientId,
          redirect_uri: 'http://127.0.0.1:49812/callback',
          code_challenge: challengeFor(verifier),
          code_challenge_method: 'S256',
          state: 'native-state',
          scope: 'board',
          csrf: admin.csrf,
          decision: 'allow',
        }).toString(),
      ),
      origin: 'https://nimbus.example.test',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'nimbus.example.test',
      },
    });
    assert.equal(decision.status, 303, decision.text);
    assert.match(decision.headers.get('location') ?? '', /^http:\/\/127\.0\.0\.1:49812\/callback\?code=/);
    assert.ok(
      (decision.headers.get('content-security-policy') ?? '').includes("form-action 'self' http://127.0.0.1:49812"),
      decision.headers.get('content-security-policy') ?? '',
    );

    // The form itself carries the CSRF token, so a missing one is rejected even
    // though the Origin check no longer applies to the consent endpoint.
    const withoutCsrf = await admin.request('/oauth/authorize/decision', {
      method: 'POST',
      raw: Buffer.from(
        new URLSearchParams({
          response_type: 'code',
          client_id: nativeClientId,
          redirect_uri: 'http://127.0.0.1:49812/callback',
          code_challenge: challengeFor(verifier),
          code_challenge_method: 'S256',
          scope: 'board',
          decision: 'allow',
        }).toString(),
      ),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(withoutCsrf.status, 403, withoutCsrf.text);
  });

  it('initializes the session, lists the board tools and exposes the board', async () => {
    const initialized = await rpc(context.base, accessToken, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    assert.equal(initialized.status, 200);
    const initResult = initialized.body.result as Record<string, unknown>;
    assert.equal(initResult.protocolVersion, '2025-06-18');

    const listed = await rpc(context.base, accessToken, 'tools/list');
    const tools = (listed.body.result as { tools: Array<{ name: string }> }).tools;
    assert.ok(tools.some((tool) => tool.name === 'board_get'));
    assert.ok(tools.some((tool) => tool.name === 'board_create_card'));
    assert.ok(tools.some((tool) => tool.name === 'board_update_card'));
    assert.ok(tools.some((tool) => tool.name === 'board_list_boards'));
    assert.ok(tools.some((tool) => tool.name === 'board_create_board'));
    assert.ok(tools.some((tool) => tool.name === 'board_list_notes'));
    assert.ok(tools.some((tool) => tool.name === 'board_list_activities'));
    assert.ok(tools.some((tool) => tool.name === 'board_attach_file'));
    assert.ok(tools.some((tool) => tool.name === 'files_list'));
    assert.ok(tools.some((tool) => tool.name === 'files_read'));
    assert.ok(tools.some((tool) => tool.name === 'files_write'));

    const board = await callTool(context.base, accessToken, 'board_get');
    const project = board.project as { id: string; name: string; creator: { displayName: string } };
    const selectedBoard = board.board as {
      id: string;
      creator: { displayName: string };
      columnCount: number;
    };
    const columns = board.columns as Array<{ id: string; cards: unknown[]; creator: { displayName: string } }>;
    assert.ok(project.id);
    assert.equal(project.name, 'Bacheca');
    assert.equal(project.creator.displayName, 'Admin');
    assert.equal(selectedBoard.creator.displayName, 'Admin');
    assert.equal(selectedBoard.columnCount, 3);
    assert.ok(columns.length >= 3);
    assert.equal(columns[0]?.creator.displayName, 'Admin');
    projectId = project.id;
    columnId = columns[0]!.id;
  });

  it('exposes multiple boards, notes and aggregated activities with their authors', async () => {
    const createdBoard = await callTool(context.base, accessToken, 'board_create_board', {
      projectId,
      name: 'Bacheca secondaria',
      description: 'Verifica MCP',
    });
    const board = createdBoard.board as { id: string; name: string; creator: { displayName: string } };
    secondBoardId = board.id;
    assert.equal(board.name, 'Bacheca secondaria');
    assert.equal(board.creator.displayName, 'Admin');

    const listed = await callTool(context.base, accessToken, 'board_list_boards', { projectId });
    const boards = listed.boards as Array<{ id: string; name: string }>;
    assert.ok(boards.some((entry) => entry.id === secondBoardId && entry.name === 'Bacheca secondaria'));

    const second = await callTool(context.base, accessToken, 'board_get', { projectId, boardId: secondBoardId });
    assert.equal((second.board as { id: string }).id, secondBoardId);
    assert.equal((second.columns as unknown[]).length, 3);

    const note = await callTool(context.base, accessToken, 'board_create_note', {
      projectId,
      title: 'Decisioni MCP',
      body: 'Contenuto della nota.',
    });
    const noteId = (note.note as { id: string }).id;
    const notes = await callTool(context.base, accessToken, 'board_list_notes', { projectId });
    assert.ok(
      (notes.notes as Array<{ id: string; creator: { displayName: string } }>).some((entry) => entry.id === noteId),
    );
    const noteDetail = await callTool(context.base, accessToken, 'board_get_note', { noteId });
    assert.equal((noteDetail.note as { body: string }).body, 'Contenuto della nota.');
    await callTool(context.base, accessToken, 'board_update_note', { noteId, body: 'Nota aggiornata.' });
    const updated = await callTool(context.base, accessToken, 'board_get_note', { noteId });
    assert.equal((updated.note as { body: string }).body, 'Nota aggiornata.');

    const activities = await callTool(context.base, accessToken, 'board_list_activities', { projectId });
    assert.ok(Array.isArray(activities.activities));

    const renamed = await callTool(context.base, accessToken, 'board_update_board', {
      boardId: secondBoardId,
      name: 'Bacheca rinominata',
    });
    assert.equal((renamed.board as { name: string }).name, 'Bacheca rinominata');
    await callTool(context.base, accessToken, 'board_delete_board', { boardId: secondBoardId });
    const afterDelete = await callTool(context.base, accessToken, 'board_list_boards', { projectId });
    assert.ok(!(afterDelete.boards as Array<{ id: string }>).some((entry) => entry.id === secondBoardId));

    await callTool(context.base, accessToken, 'board_delete_note', { noteId });
  });

  it('creates, moves, annotates and reads cards through MCP', async () => {
    const created = await callTool(context.base, accessToken, 'board_create_card', {
      columnId,
      title: 'Preparare il lancio',
      description: 'Bozza creata dall’AI',
      dueAt: '2030-01-02T10:00:00.000Z',
      labels: [],
    });
    const card = created.card as { id: string; status: string; dueAt: string };
    cardId = card.id;
    assert.equal(card.status, 'todo');
    assert.equal(card.dueAt, '2030-01-02T10:00:00.000Z');

    const task = await callTool(context.base, accessToken, 'board_add_task', {
      cardId,
      title: 'Scrivere l’annuncio',
    });
    const taskId = (task.task as { id: string }).id;
    await callTool(context.base, accessToken, 'board_update_task', { cardId, taskId, done: true });

    await callTool(context.base, accessToken, 'board_add_comment', { cardId, body: 'Creato via MCP' });
    const moved = await callTool(context.base, accessToken, 'board_update_card', { cardId, status: 'done' });
    const movedCard = moved.card as { status: string; tasks: Array<{ done: boolean }> };
    assert.equal(movedCard.status, 'done');
    assert.equal(movedCard.tasks[0]?.done, true);

    const detail = await callTool(context.base, accessToken, 'board_get_card', { cardId });
    const detailCard = detail.card as {
      comments: Array<{ body: string }>;
      creator: { displayName: string };
    };
    assert.equal(detailCard.comments.length, 1);
    assert.equal(detailCard.comments[0]?.body, 'Creato via MCP');
    assert.equal(detailCard.creator.displayName, 'Admin');

    const search = await callTool(context.base, accessToken, 'board_search', { query: 'lancio' });
    const results = search.results as Array<{ cardId: string; projectId: string }>;
    assert.ok(results.some((row) => row.cardId === cardId && row.projectId === projectId));
  });

  it('rejects a wrong PKCE verifier and rotates refresh tokens', async () => {
    const code = await authorizeCode();
    const wrong = await admin.request<{ error?: string }>('/oauth/token', {
      method: 'POST',
      body: {
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: 'x'.repeat(48),
      },
      csrf: false,
    });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, 'invalid_grant');

    const previous = refreshToken;
    const refreshed = await admin.request<{ access_token?: string; refresh_token?: string }>('/oauth/token', {
      method: 'POST',
      body: { grant_type: 'refresh_token', client_id: clientId, refresh_token: previous },
      csrf: false,
    });
    assert.equal(refreshed.status, 200, refreshed.text);
    assert.ok(refreshed.body.access_token);
    assert.notEqual(refreshed.body.refresh_token, previous);
    accessToken = refreshed.body.access_token ?? '';
    refreshToken = refreshed.body.refresh_token ?? '';

    const replay = await admin.request('/oauth/token', {
      method: 'POST',
      body: { grant_type: 'refresh_token', client_id: clientId, refresh_token: previous },
      csrf: false,
    });
    assert.equal(replay.status, 400);
  });

  it('keeps other users’ boards isolated and accepts form-encoded token requests', async () => {
    const bob = await createUser(admin, 'bob', 'BlueMountain88!');
    const code = await authorizeCode(bob);
    const exchanged = await bob.request<{ access_token?: string }>('/oauth/token', {
      method: 'POST',
      raw: Buffer.from(
        new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }).toString(),
      ),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(exchanged.status, 200, exchanged.text);
    bobToken = exchanged.body.access_token ?? '';
    assert.ok(bobToken);

    const bobBoard = await callTool(context.base, bobToken, 'board_get');
    assert.notEqual((bobBoard.project as { id: string }).id, projectId);

    const denied = await rpc(context.base, bobToken, 'tools/call', {
      name: 'board_get_card',
      arguments: { cardId },
    });
    assert.equal(denied.status, 200);
    assert.equal((denied.body.result as RpcToolResult).isError, true);
  });

  it('manages and reads personal files through MCP', async () => {
    const folder = await callTool(context.base, accessToken, 'files_create_folder', { name: 'Documenti MCP' });
    const folderId = (folder.item as { id: string }).id;

    const written = await callTool(context.base, accessToken, 'files_write', {
      name: 'nota.txt',
      parentId: folderId,
      content: 'Ciao dal test MCP',
      mime: 'text/plain',
    });
    const item = written.item as { id: string; owner: { displayName: string }; contentTool: string };
    personalFileId = item.id;
    assert.equal(item.owner.displayName, 'Admin');
    assert.equal(item.contentTool, 'files_read');

    const listed = await callTool(context.base, accessToken, 'files_list', { parentId: folderId });
    const items = listed.items as Array<{ id: string; name: string }>;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.name, 'nota.txt');

    const read = await callTool(context.base, accessToken, 'files_read', { fileId: personalFileId });
    assert.equal(read.encoding, 'utf8');
    assert.equal(read.content, 'Ciao dal test MCP');
    assert.equal(read.truncated, false);

    const partial = await callTool(context.base, accessToken, 'files_read', {
      fileId: personalFileId,
      maxBytes: 4,
    });
    assert.equal(partial.content, 'Ciao');
    assert.equal(partial.truncated, true);
    assert.equal(partial.nextOffset, 4);

    await callTool(context.base, accessToken, 'files_update', {
      fileId: personalFileId,
      name: 'nota-rinominata.txt',
      favorite: true,
    });
    const favorites = await callTool(context.base, accessToken, 'files_list', { view: 'favorites' });
    assert.ok(
      (favorites.items as Array<{ id: string; favorite: boolean; name: string }>).some(
        (entry) => entry.id === personalFileId && entry.favorite && entry.name === 'nota-rinominata.txt',
      ),
    );

    const attached = await callTool(context.base, accessToken, 'board_attach_file', {
      cardId,
      fileId: personalFileId,
    });
    const attachment = attached.attachment as { id: string; creator: { displayName: string } };
    assert.equal(attachment.creator.displayName, 'Admin');
    const cardDetail = await callTool(context.base, accessToken, 'board_get_card', { cardId });
    assert.ok(
      (
        cardDetail.card as { attachments: Array<{ fileId: string; creator: { displayName: string } }> }
      ).attachments.some((entry) => entry.fileId === personalFileId && entry.creator.displayName === 'Admin'),
    );
    await callTool(context.base, accessToken, 'board_remove_attachment', {
      cardId,
      attachmentId: attachment.id,
    });

    const denied = await rpc(context.base, bobToken, 'tools/call', {
      name: 'files_read',
      arguments: { fileId: personalFileId },
    });
    assert.equal(denied.status, 200);
    assert.equal((denied.body.result as RpcToolResult).isError, true);

    await callTool(context.base, accessToken, 'files_delete', { fileId: personalFileId });
    const trash = await callTool(context.base, accessToken, 'files_list', { view: 'trash' });
    assert.ok((trash.items as Array<{ id: string }>).some((entry) => entry.id === personalFileId));
    await callTool(context.base, accessToken, 'files_restore', { fileId: personalFileId });
    const restored = await callTool(context.base, accessToken, 'files_read', { fileId: personalFileId });
    assert.equal(restored.content, 'Ciao dal test MCP');
    await callTool(context.base, accessToken, 'files_delete', { fileId: personalFileId });
    await callTool(context.base, accessToken, 'files_delete', { fileId: personalFileId, permanent: true });
    const gone = await rpc(context.base, accessToken, 'tools/call', {
      name: 'files_read',
      arguments: { fileId: personalFileId },
    });
    assert.equal(gone.status, 200);
    assert.equal((gone.body.result as RpcToolResult).isError, true);
  });

  it('issues personal CLI tokens that authenticate MCP requests', async () => {
    const created = await admin.request<{ token?: string; id?: string; name?: string }>('/api/mcp/tokens', {
      method: 'POST',
      body: { name: 'Claude Code' },
      csrf: true,
    });
    assert.equal(created.status, 200, created.text);
    assert.match(created.body.token ?? '', /^nmb_/);
    assert.equal(created.body.name, 'Claude Code');
    const token = created.body.token ?? '';

    const initialized = await rpc(context.base, token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'claude-code', version: '1.0.0' },
    });
    assert.equal(initialized.status, 200);
    assert.equal((initialized.body.result as { protocolVersion: string }).protocolVersion, '2025-06-18');

    const tools = await rpc(context.base, token, 'tools/list');
    const personalTools = (tools.body.result as { tools: Array<{ name: string }> }).tools;
    assert.ok(personalTools.some((tool) => tool.name === 'board_get'));
    assert.ok(personalTools.some((tool) => tool.name === 'files_list'));
    assert.ok(personalTools.some((tool) => tool.name === 'files_read'));

    const tokenFile = await callTool(context.base, token, 'files_write', {
      name: 'token-test.txt',
      content: 'Letto con token personale',
    });
    const tokenFileId = (tokenFile.item as { id: string }).id;
    const tokenRead = await callTool(context.base, token, 'files_read', { fileId: tokenFileId });
    assert.equal(tokenRead.content, 'Letto con token personale');
    await callTool(context.base, token, 'files_delete', { fileId: tokenFileId });
    await callTool(context.base, token, 'files_delete', { fileId: tokenFileId, permanent: true });

    const listed = await admin.request<{ tokens: Array<{ id: string; name: string }> }>('/api/mcp/tokens');
    assert.equal(listed.status, 200);
    assert.ok(listed.body.tokens.some((entry) => entry.id === created.body.id && entry.name === 'Claude Code'));

    const revoked = await admin.request(`/api/mcp/tokens/${encodeURIComponent(created.body.id ?? '')}`, {
      method: 'DELETE',
      csrf: true,
    });
    assert.equal(revoked.status, 200);
    const denied = await fetch(`${context.base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    assert.equal(denied.status, 401);
  });

  it('lists and revokes connected apps from the Nimbus session API', async () => {
    const list = await admin.request<{ clients: Array<{ id: string; name: string }> }>('/api/mcp/clients');
    assert.equal(list.status, 200);
    assert.ok(list.body.clients.some((client) => client.id === clientId && client.name === 'Claude Test'));

    const revoked = await admin.request(`/api/mcp/clients/${encodeURIComponent(clientId)}`, {
      method: 'DELETE',
      csrf: true,
    });
    assert.equal(revoked.status, 200);

    const denied = await fetch(`${context.base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    assert.equal(denied.status, 401);
  });
});
