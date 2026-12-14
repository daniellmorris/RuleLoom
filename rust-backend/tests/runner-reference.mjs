import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { dump, load } from 'js-yaml';
import assert from 'node:assert/strict';

const contract = JSON.parse(await readFile(new URL('./expected/runner.json', import.meta.url), 'utf8'));

const fixtures = new Map([
  ['branching.yaml', [
    ['/orders', { items: ['A', 'B'] }],
    ['/orders', { items: [] }],
    ['/missing', {}],
  ]],
  ['functional.yaml', [['/items', { items: ['x', 'y', 'z'] }]]],
  ['flow-closure.yaml', [['/flow', { id: 'USER-1', total: 123 }]]],
  ['flow-closure-params.yaml', [['/flow-params', { message: 'hi-from-test' }]]],
]);

async function cases(port, requests) {
  return Promise.all(requests.map(async ([path, body]) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }));
}

async function rustServer(path, callback) {
  const child = spawn(process.argv[2], ['serve', path], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(output, 'line'),
      exited.then(([code]) => { throw new Error(`Rust runner exited with ${code}`); }),
    ]);
    const match = line.match(/HTTP input listening on .*:(\d+)$/);
    if (!match) throw new Error(`Missing listening address: ${line}`);
    return await callback(Number(match[1]));
  } finally {
    child.kill('SIGINT');
    await exited;
    output.close();
  }
}

async function stage(directory, name) {
  const source = fileURLToPath(new URL(`../../tests/integration/configs/${name}`, import.meta.url));
  const config = load(await readFile(source, 'utf8'));
  for (const plugin of config.plugins) plugin.path = resolve(dirname(source), plugin.path);
  for (const input of config.inputs ?? []) {
    if (input.type === 'http') input.config = { ...input.config, port: 0 };
  }
  const path = join(directory, name);
  await writeFile(path, dump(config));
  return path;
}

async function checkChaining(directory) {
  const upstream = await stage(directory, 'runner-chain-upstream.yaml');
  const downstream = await stage(directory, 'runner-chain-downstream.yaml');
  const request = (port) => ({ runnerHost: `http://127.0.0.1:${port}`, message: 'hello-chain' });
  const response = ({ state }) => ({
    response: state.response,
    trace: state.downstreamResult.trace.map(({ timestamp, durationMs, ...event }) => event),
  });
  const gates = async (port) => {
    const url = `http://127.0.0.1:${port}/__ruleloom/run`;
    const results = [];
    for (const [flow, token] of [['downstream-flow', null], ['not-allowed', 'test-runner-token']]) {
      const headers = { 'content-type': 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      const result = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ flow }) });
      results.push([result.status, await result.json()]);
    }
    return results;
  };
  const actual = await rustServer(downstream, async (port) => {
    const { stdout } = await promisify(execFile)(process.argv[2], ['run', upstream, 'upstream-flow', JSON.stringify(request(port))]);
    return { ...response(JSON.parse(stdout)), gates: await gates(port) };
  });
  assert.deepEqual(actual, contract['runner chaining']);
}

async function checkHttpParsing(directory) {
  const path = join(directory, 'routing.yaml');
  const plugins = ['core', 'plugin-http'].map((name) => ({
    source: 'file', path: fileURLToPath(new URL(`../../plugins/rule-loom-${name}`, import.meta.url)),
  }));
  const configured = {
    plugins, namespace: 'sample', metadata: { department: 'test' },
    inputs: [{ type: 'http', id: 'primary', config: {
      port: 0, basePath: '/v1', corsOrigins: ['https://fixture.example'], corsMethods: ['POST', 'OPTIONS'],
    }, triggers: [
      { path: '/orders/:id', flow: 'receive' },
      { path: '/reports/:year(\\d{4})/:month?', flow: 'receive' },
      { path: '/assets/*', flow: 'receive' },
      { path: '/files/:name.:ext?', flow: 'receive' },
    ] }],
    flows: [{ name: 'receive', steps: [{ closure: 'core.respond', parameters: {
      status: 202, body: {
        query: '${state.request.query}', form: '${state.request.body}', params: '${state.request.params}',
        path: '${state.request.path}', id: '${runtime.inputId}', requestId: '${runtime.requestId}',
        metadata: '${runtime.configMetadata}',
      },
    } }] }],
  };
  await writeFile(path, dump(configured));
  async function observe(port) {
    const uri = `http://127.0.0.1:${port}/sample/v1/orders/order%201?search[term]=hello&search[tags][]=a&search[tags][]=b&depth[a][b][c][d][e][f][g]=query&indexed[50]=query`;
    const preflight = await fetch(uri, { method: 'OPTIONS', headers: {
      origin: 'https://fixture.example', 'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    } });
    const response = await fetch(uri, { method: 'POST', headers: {
      origin: 'https://fixture.example', 'x-request-id': 'fixture-request',
      'content-type': 'application/x-www-form-urlencoded',
    }, body: 'order[details][city]=London&order[details][codes][]=one&order[details][codes][]=two&depth[a][b][c][d][e][f][g]=form&indexed[50]=form' });
    const headers = (response) => ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers', 'vary']
      .map((header) => response.headers.get(header));
    const routes = {};
    for (const path of ['/reports/2026', '/REPORTS/2026/12/', '/reports/abc', '/assets/folder/a%20b', '/files/report.csv', '/files/report']) {
      const result = await fetch(`http://127.0.0.1:${port}/sample/v1${path}`, {
        method: 'POST', headers: { 'x-request-id': 'fixture-request' },
      });
      routes[path] = [result.status, result.ok ? (await result.json()).params : null];
    }
    const invalidFormStatuses = [];
    for (const body of [`deep${'[x]'.repeat(33)}=value`, 'x=1&'.repeat(1000) + 'x=2']) {
      const invalid = await fetch(uri, { method: 'POST', body,
        headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      invalidFormStatuses.push(invalid.status);
      await invalid.text();
    }
    const blocked = await fetch(uri, { method: 'OPTIONS', headers: { origin: 'https://unlisted.example' } });
    return { preflight: [preflight.status, headers(preflight)], invalidFormStatuses, blocked: [blocked.status, headers(blocked)], response: [response.status, headers(response), await response.json()], routes };
  }
  const actual = await rustServer(path, observe);
  assert.deepEqual(actual, contract['HTTP route, form, and CORS parsing']);
}

const directory = await mkdtemp(join(tmpdir(), 'ruleloom-rust-parity-'));
try {
  for (const [name, requests] of fixtures) {
    const path = await stage(directory, name);
    const actual = await rustServer(path, (port) => cases(port, requests));
    assert.deepEqual(actual, contract[name], name);
  }
  await checkChaining(directory);
  await checkHttpParsing(directory);
} finally {
  await rm(directory, { recursive: true, force: true });
}
