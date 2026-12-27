/**
 * The MCP endpoint over a real socket and a seeded archive: who it refuses, and
 * what the tools return.
 *
 *   npm run check:mcp
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadAttachments } from '../src/main/attach.ts';
import * as db from '../src/main/db.ts';
import { readMcpConfig, startMcpServer, writeMcpConfig } from '../src/main/mcpServer.ts';

const PORT = 39765;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-mcp-'));
db.initDb(dir);
db.seedDevData();

let failures = 0;
function check(what: string, got: unknown, want: unknown): void {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`, ok ? '' : `got ${JSON.stringify(got)}`);
}

const fresh = readMcpConfig(dir);
check('off until switched on', fresh.enabled, false);
check('a second read gives the same token', readMcpConfig(dir).token, fresh.token);
writeMcpConfig(dir, { ...fresh, enabled: true });
check('setting and token survive a restart', readMcpConfig(dir), { ...fresh, enabled: true });

const asked: unknown[] = [];
const server = await startMcpServer(fresh.token, PORT, async (prompt, chatId, files) => {
  asked.push([prompt, chatId ?? null, files]);
  return { chat_id: chatId ?? 7 };
});

const send = (body: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: '/mcp',
        method: 'POST',
        headers: { Authorization: `Bearer ${fresh.token}`, ...headers },
      },
      (response) => {
        let text = '';
        response.on('data', (chunk) => {
          text += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
      },
    );
    request.on('error', reject);
    request.end(body);
  });

const rpc = async (method: string, params: unknown = {}) =>
  JSON.parse((await send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))).body);
const call = async (name: string, args: unknown = {}) =>
  JSON.parse((await rpc('tools/call', { name, arguments: args })).result.content[0].text);

check('wrong token refused', (await send('{}', { Authorization: 'Bearer nope' })).status, 401);
check('browser origin refused', (await send('{}', { Origin: 'https://x.invalid' })).status, 403);
check('rebound host refused', (await send('{}', { Host: 'x.invalid' })).status, 403);
check(
  'notification accepted',
  (await send('{"jsonrpc":"2.0","method":"notifications/initialized"}')).status,
  202,
);
check(
  'initialize',
  (await rpc('initialize', { protocolVersion: '2025-03-26' })).result.protocolVersion,
  '2025-03-26',
);
check(
  'tools',
  (await rpc('tools/list')).result.tools.map((t: { name: string }) => t.name),
  ['list_folders', 'list_chats', 'search_chats', 'get_chat', 'list_images', 'get_image', 'ask'],
);
check('folders', (await call('list_folders')).length, 4);
check('paging', (await call('list_chats', { limit: 2 })).chats.length, 2);

const found = await call('search_chats', { query: 'RIBEYE' });
check('search ignores case', found.length, 1);
check('turns of a hit', (await call('get_chat', { id: found[0].id })).messages.length, 2);
check('% is not a wildcard', (await call('search_chats', { query: '%%%' })).length, 0);

db.replaceTurns(found[0].id, [{ seq: 0, role: 'user', text: 'Привет', html: null }], []);
check(
  'search ignores case outside ASCII',
  (await call('search_chats', { query: 'ПРИВЕТ' })).length,
  1,
);
check(
  'bad argument is a tool error',
  (await rpc('tools/call', { name: 'get_chat', arguments: { id: 'x' } })).result.isError,
  true,
);

const chatId = found[0].id;
const messageId = db.getChat(chatId)?.messages[0].id ?? 0;
const png = Buffer.from('not really a png');
const inside = path.join(db.getAssetsDir(), 'a.png');
const outside = path.join(dir, 'secret.png');
fs.mkdirSync(db.getAssetsDir(), { recursive: true });
fs.writeFileSync(inside, png);
fs.writeFileSync(outside, png);
for (const [sha256, localPath] of [
  ['in', inside],
  ['out', outside],
]) {
  const asset = { sha256, mime: 'image/png', localPath, bytes: png.length };
  db.addAssetForMessage(chatId, messageId, asset, 'generated');
}

const images = await call('list_images', { chat_id: chatId });
check('images listed with their turn', [images.length, images[0].turn], [2, 0]);
const got = (await rpc('tools/call', { name: 'get_image', arguments: { id: images[0].id } })).result;
check('image bytes returned', got.content[1], {
  type: 'image',
  data: png.toString('base64'),
  mimeType: 'image/png',
});
const refused = await rpc('tools/call', { name: 'get_image', arguments: { id: images[1].id } });
check('a path outside the image store is refused', refused.result.isError, true);

check('a new conversation', await call('ask', { prompt: ' hi ' }), { chat_id: 7 });
await call('ask', { prompt: 'more', chat_id: 7 });
check('prompt and chat id passed on', asked, [
  ['hi', null, []],
  ['more', 7, []],
]);
const empty = await rpc('tools/call', { name: 'ask', arguments: { prompt: ' ' } });
check('an empty prompt is refused', empty.result.isError, true);

const [attached] = loadAttachments([inside]);
check('a file is read for upload', attached, {
  name: 'a.png',
  mime: 'image/png',
  data: png.toString('base64'),
});
let refusedRelative = false;
try {
  loadAttachments(['secret.png']);
} catch {
  refusedRelative = true;
}
check('a relative path is refused', refusedRelative, true);

server.close();
fs.rmSync(dir, { recursive: true, force: true });
if (failures > 0) process.exit(1);
