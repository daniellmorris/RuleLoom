import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { dump } from 'js-yaml';
const contract = JSON.parse(await readFile(new URL('./expected/notifications.json', import.meta.url), 'utf8'));

const requests = [];
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks).toString('utf8');
  const body = request.headers['content-type']?.startsWith('application/json')
    ? JSON.parse(rawBody)
    : rawBody;
  const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) =>
    name === 'authorization' || name === 'x-gotify-key' || name.startsWith('x-')));
  // The relay creates a fresh request ID in each runtime.
  if ('x-apprise-id' in headers) {
    assert.match(headers['x-apprise-id'], /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
    delete headers['x-apprise-id'];
  }
  requests.push({ method: request.method, path: request.url, body, headers });
  response.writeHead(request.url === '/fail' ? 503 : 200);
  response.end(request.url === '/send_group_msg' ? '{"status":"ok","retcode":0}' : '');
});
const directory = await mkdtemp(join(tmpdir(), 'ruleloom-notifications-'));
server.listen(0, '127.0.0.1');
await once(server, 'listening');

const exec = promisify(execFile);
const config = join(directory, 'config.yaml');
const { port } = server.address();
const json = (path) => `json://127.0.0.1:${port}/${path}`;
const form = (path) => `form://127.0.0.1:${port}/${path}`;
const destination = (scheme, suffix) => `${scheme}://127.0.0.1:${port}${suffix}`;
const unknownDestination = 'unknown-notifier://example.test';
const invalidAt = (index) => `Invalid notification URL at destination ${index}.`;
const invalid = invalidAt(2);
const cloudUrls = [
  'slack://T00000000/B00000000/abcdABCD1234567890abcdAB?image=no&blocks=yes',
  'discord://123456789012345678/ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789abcd?tts=yes&thread=123456789012345679',
  'pover://abcdefghijklmnopqrstuvwx000000@abcdefghijklmnopqrstuvwx111111/device?priority=1&sound=bike',
  `twilio://AC${"0".repeat(32)}:${"0".repeat(32)}@+12025550100/+12025550101`,
  'telegram://123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi/-1001234567890?silent=yes&preview=no&topic=42',
];
const failure = 'Notification delivery failed for destination(s): 1.';
const cases = [
  { name: 'fanout', urls: [json('first'), json('second')], title: 'Build', type: ' WARNING ', paths: ['/first', '/second'] },
  { name: 'defaults', urls: [json('default'), form('form')], paths: ['/default', '/form'] },
  { name: 'json-options', paths: ['/options?lang=en'], urls: [destination('json', '/options?method=PUT&%2BX-Fixture=hello%20world&-lang=en&%3Aid=42')] },
  { name: 'xml-default', paths: ['/xml-default'], urls: [destination('xml', '/xml-default')] },
  { name: 'xml-options', paths: ['/xml?format=full'], urls: [destination('xml', '/xml?method=PATCH&%2BX-Fixture=yes&-format=full&%3ASubject=Heading&%3AJob=nightly')], title: 'Build <check>' },
  { name: 'gotify-priority', paths: ['/nested/message'], urls: [destination('gotify', '/nested/fixture-token?priority=max')], title: 'Gotify' },
  { name: 'ntfy-options', paths: ['/'], urls: [destination('ntfy', '/builds?priority=high&tags=warning,build&delay=10m&click=https%3A%2F%2Fexample.test%2Fbuild')], title: 'ntfy' },
  { name: 'bark-options', paths: ['/push'], urls: [destination('bark', '/fixture-device?badge=3&group=builds&sound=bell.caf&level=active&call=yes&image=no')], title: 'Bark' },
  { name: 'mattermost-webhook', paths: ['/hooks/fixture-token'], urls: [destination('mmost', '/fixture-token?channel=builds&image=no')], title: 'Mattermost' },
  { name: 'signal-batch', paths: ['/v2/send'], urls: [destination('signal', '/%2B12025550100/%2B12025550101/%2B12025550102?batch=yes')], title: 'Signal' },
  { name: 'home-assistant', paths: ['/api/services/persistent_notification/create'], urls: [destination('hassio', '/fixture-token?nid=build-check')], title: 'Home Assistant' },
  { name: 'kodi', paths: ['/jsonrpc'], urls: [destination('kodi', '?duration=5&image=no')], title: 'Kodi' },
  { name: 'apprise-api', paths: ['/notify'], urls: [destination('apprise', '/fixture-token?tags=build')], title: 'Apprise API', type: 'success' },
  { name: 'form-options', paths: ['/form-options?region=us'], urls: [destination('form', '/form-options?method=PUT&%2BX-Fixture=yes&-region=us&%3Ajob=build')] },
  // The final invalid URL proves that every preceding URL was accepted
  // without contacting any provider's production endpoint.
  { name: 'cloud-url-validation', urls: [...cloudUrls, unknownDestination], error: invalidAt(cloudUrls.length + 1), paths: [] },
  { name: 'ntfy-basic-auth', unordered: true, urls: [
    `ntfy://fixture:sample%3Apass@127.0.0.1:${port}/first-topic/second-topic?auth=basic&image=no`,
  ], paths: ['/', '/'] },
  { name: 'json-basic-auth', urls: [
    `json://fixture:sample%3Apass@127.0.0.1:${port}/basic`,
  ], paths: ['/basic'] },
  { name: 'goalert', urls: [destination('goalert', '/nested/12345678-1234-4234-8234-123456789012?action=trigger&dedup=nightly&%2Bteam=ci')], title: 'GoAlert', paths: ['/nested/api/v2/generic/incoming'] },
  { name: 'onebot', urls: [`onebot://fixture-token@127.0.0.1:${port}/%2312345`], paths: ['/send_group_msg'] },
  { name: 'invalid', urls: [json('first'), unknownDestination], error: invalid, paths: [] },
  { name: 'invalid-type', urls: [json('first')], type: 'urgent', error: 'Notification type must be info, success, warning, or failure.', paths: [] },
  { name: 'failed', urls: [json('fail'), json('second')], error: failure, paths: ['/fail', '/second'] },
  { name: 'simulation', urls: [json('first')], simulate: true, paths: [] },
];

function sortByTopic(requests) {
  return requests.toSorted((left, right) => left.body.topic.localeCompare(right.body.topic));
}

async function capture(run) {
  try {
    return { result: (await run()).lastResult };
  } catch (error) {
    return { error: error.stderr?.trim() || error.message };
  }
}

try {
  const plugins = [{
    source: 'file',
    path: fileURLToPath(new URL('../../plugins/rule-loom-plugin-notify', import.meta.url)),
  }];
  const flows = cases.map(({ name, urls, title, type }) => ({
    name,
    steps: [{ closure: 'notify.send', parameters: {
      urls, body: 'The build completed ✓',
      ...(title === undefined ? {} : { title }),
      ...(type === undefined ? {} : { type }),
    } }],
  }));
  await writeFile(config, dump({ version: 1, plugins, flows }));
  for (const { name, paths, simulate, unordered } of cases) {
    const result = await capture(async () => {
      const { stdout } = await exec(process.argv[2], [simulate ? 'simulate' : 'run', config, name], { timeout: 20_000 });
      return JSON.parse(stdout);
    });
    const outgoing = requests.splice(0);
    assert.deepEqual(outgoing.map(({ path }) => path), paths, name);
    assert.deepEqual(unordered ? sortByTopic(outgoing) : outgoing, contract[name].requests, `${name} requests`);
    assert.deepEqual(result, contract[name].response, `${name} response`);
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
