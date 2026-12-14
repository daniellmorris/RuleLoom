import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { dump } from 'js-yaml';
const contract = JSON.parse(await readFile(new URL('./expected/services.json', import.meta.url), 'utf8'));

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const token = 'local-fixture-token';
const serviceAccount = {
  client_email: 'fixture@example.test',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
};
const requests = [];
const server = http.createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const path = new URL(request.url, 'http://localhost').pathname;
    const query = Object.fromEntries(new URL(request.url, 'http://localhost').searchParams);
    const form = request.headers['content-type']?.startsWith('application/x-www-form-urlencoded');
    let body = form ? Object.fromEntries(new URLSearchParams(raw))
      : path === '/upload-session' || query.uploadType === 'media' ? raw : raw ? JSON.parse(raw) : null;
    if (path === '/oauth2/v4/token') {
      const [header, claims, signature] = body.assertion.split('.');
      const { iat, exp, ...stable } = JSON.parse(Buffer.from(claims, 'base64url'));
      assert.equal(exp - iat, 3600);
      assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'RS256');
      assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')));
      body = { grantType: body.grant_type, claims: stable };
    }
    if (body?.blocks) body.blocks = JSON.parse(body.blocks);
    requests.push({
      method: request.method, path: decodeURI(path), query, body,
      auth: request.headers.authorization ?? null,
      uploadContentType: request.headers['x-upload-content-type'] ?? null,
      contentRange: request.headers['content-range'] ?? null,
      uploadChecksum: request.headers['x-goog-hash'] ?? null,
      notionVersion: request.headers['notion-version'] ?? null,
    });
    response.setHeader('content-type', 'application/json');
    if (path === '/oauth2/v4/token') {
      response.end(JSON.stringify({ access_token: token, expires_in: 3600, token_type: 'Bearer' }));
    } else if (path === '/api/chat.postMessage') {
      if (body.channel === 'missing') response.end(JSON.stringify({ ok: false, error: 'channel_not_found' }));
      else {
        response.setHeader('x-oauth-scopes', 'chat:write, chat:write.public');
        response.setHeader('x-accepted-oauth-scopes', 'chat:write');
        response.end(JSON.stringify({ ok: true, channel: body.channel, ts: '123.45' }));
      }
    } else if (path.startsWith('/v1/databases/missing/')) {
      response.writeHead(404);
      response.end(JSON.stringify({ code: 'object_not_found', message: 'Database not found' }));
    } else if (path === '/v1/pages') {
      response.end(JSON.stringify({ object: 'page', id: 'fixture-page' }));
    } else if (path === '/v1/databases/database/query') {
      response.end(JSON.stringify({ object: 'list', results: [], has_more: false }));
    } else if (path.startsWith('/v4/spreadsheets/')) {
      if (path.startsWith('/v4/spreadsheets/missing/')) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: { code: 404, message: 'Spreadsheet not found' } }));
      } else response.end(JSON.stringify({ updates: { updatedRows: 1 } }));
    } else if (path.startsWith('/upload/storage/v1/b/')) {
      response.setHeader('location', `${local}/upload-session`);
      response.end('{}');
    } else if (path === '/upload-session') {
      response.end(JSON.stringify({ size: '9', crc32c: '4waSgw==' }));
    } else if (path.startsWith('/gmail/v1/users/')) {
      response.end(JSON.stringify({ id: 'fixture-email' }));
    } else {
      response.writeHead(404);
      response.end('{}');
    }
  } catch (error) {
    response.writeHead(400);
    response.end(JSON.stringify({ error: { message: error.message } }));
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const local = `http://127.0.0.1:${server.address().port}`;
const directory = await mkdtemp(join(tmpdir(), 'ruleloom-provider-parity-'));
const slack = { channel: 'channel', token, text: 'Build & deploy', thread_ts: '123.4',
  blocks: [{ type: 'section', text: { type: 'plain_text', text: 'Build' } }] };
const notion = { token, databaseId: 'database' };
const sheets = { serviceAccount, spreadsheetId: 'sheet', range: "'Build Queue'!A1:B2", values: [[7, 'build']] };
const cases = [
  ['slack', 'slack.postMessage', slack],
  ['slack-error', 'slack.postMessage', { ...slack, channel: 'missing' }, 'An API error occurred: channel_not_found'],
  ['notion-create', 'notion.createPage', { ...notion, properties: { Name: { title: [{ text: { content: 'Build' } }] } } }],
  ['notion-query', 'notion.queryDatabase', { ...notion, filter: { property: 'Done', checkbox: { equals: true } }, sorts: [{ property: 'Name', direction: 'ascending' }] }],
  ['notion-error', 'notion.queryDatabase', { ...notion, databaseId: 'missing' }, 'Database not found'],
  ['sheets', 'google.sheets.append', sheets],
  ['sheets-error', 'google.sheets.append', { ...sheets, spreadsheetId: 'missing' }, 'Spreadsheet not found'],
  ['gcs', 'google.drive.upload', { serviceAccount, bucket: 'fixture-bucket', filename: 'folder/log space.txt', contentType: 'text/plain', buffer: { type: 'Buffer', data: [49, 50, 51, 52, 53, 54, 55, 56, 57] } }],
  ['gmail', 'google.gmail.send', { serviceAccount, user: 'sender@example.test', to: 'recipient@example.test', subject: 'Build complete', body: 'All checks passed ✓' }],
];

function signedUpload({ result, error }) {
  assert.ok(result, error);
  const url = new URL(result.url);
  const expires = url.searchParams.get('Expires');
  const now = Math.floor(Date.now() / 1000);
  assert.ok(Number(expires) >= now + 3590 && Number(expires) <= now + 3600);
  const payload = `GET\n\n\n${expires}\n${url.pathname}`;
  assert.ok(verify('RSA-SHA256', Buffer.from(payload), publicKey,
    Buffer.from(url.searchParams.get('Signature'), 'base64')));
  return { bucket: result.bucket, filename: result.filename, origin: url.origin,
    path: url.pathname, identity: url.searchParams.get('GoogleAccessId') };
}

const config = join(directory, 'services.yaml');
try {
  await writeFile(config, dump({
    version: 1,
    plugins: ['slack', 'notion', 'google'].map((name) => ({
      source: 'file',
      path: fileURLToPath(new URL(`../../plugins/rule-loom-plugin-${name}`, import.meta.url)),
    })),
    flows: cases.map(([name, closure, parameters]) => ({ name, steps: [{ closure, parameters }] })),
  }));
  for (const [name] of cases) {
    let response;
    try {
      const { stdout } = await promisify(execFile)(process.argv[2], ['run', config, name], {
        env: { ...process.env, RULELOOM_TEST_PROVIDER_ORIGIN: local },
        timeout: 10_000,
      });
      response = { result: JSON.parse(stdout).lastResult };
    } catch (error) {
      response = { error: error.stderr?.trim() || error.message };
    }
    assert.deepEqual(requests.splice(0), contract[name].requests, `${name} requests`);
    assert.deepEqual(name === 'gcs' ? signedUpload(response) : response, contract[name].response, `${name} response`);
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
