import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dump, load } from 'js-yaml';
import init, { simulate } from '../../packages/rule-loom-editor/generated/wasm/ruleloom.js';
import { prepareBrowserSimulation } from '../../packages/rule-loom-editor/src/utils/simulationConfig';
import { githubCommits, githubPlugin, startGithubFixture } from './helpers/github-fixture.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixture = (name: string) => new URL(`./configs/browser/${name}.yaml`, import.meta.url);
const upstream = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ value: 'loopback plugin response' }));
});
let backend: ChildProcess | undefined;
let github: Awaited<ReturnType<typeof startGithubFixture>>;
let origin: string;

beforeAll(async () => {
  github = await startGithubFixture();
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Missing upstream TCP address');

  const binary = fileURLToPath(new URL(`../../rust-backend/target/debug/rule-loom-backend${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));
  backend = spawn(binary, ['orchestrate', 'tests/integration/configs/orchestrator-empty.yaml', '0'], {
    cwd: root,
    env: { ...process.env, ...github.env, RULE_LOOM_STORAGE_DRIVER: 'memory', RULELOOM_TEST_UPSTREAM: `http://127.0.0.1:${address.port}/` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const processHandle = backend;
  origin = await new Promise<string>((resolve, reject) => {
    const reader = createInterface({ input: processHandle.stdout! });
    const timeout = setTimeout(() => fail(new Error('Rust server did not listen within 10 seconds')), 10_000);
    let stderr = '';
    const done = () => {
      clearTimeout(timeout);
      reader.close();
      processHandle.off('exit', exited);
      processHandle.off('error', fail);
    };
    const fail = (error: Error) => { done(); reject(error); };
    const exited = (code: number | null) => fail(new Error(`Rust server exited with ${code}: ${stderr}`));
    processHandle.stderr?.on('data', (chunk) => { stderr += chunk; });
    processHandle.once('exit', exited);
    processHandle.once('error', fail);
    reader.on('line', (line) => {
      const port = line.match(/Orchestrator listening on .*:(\d+)$/)?.[1];
      if (port) { done(); resolve(`http://127.0.0.1:${port}`); }
    });
  });
});

afterAll(async () => {
  if (backend && backend.exitCode === null && backend.signalCode === null && backend.pid) {
    const exited = once(backend, 'exit');
    backend.kill();
    await exited;
  }
  if (upstream.listening) await new Promise<void>((resolve) => upstream.close(() => resolve()));
  if (github) await github.close();
});

async function call(path: string, method = 'GET', payload?: unknown) {
  const response = await fetch(origin + path, {
    method,
    headers: payload ? { 'content-type': 'application/json' } : undefined,
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(5_000),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

describe('runner admin workflow contracts', () => {
  it('mounts reusable, native HTTP, and file YAML plugin closures from the same config', async () => {
    const yaml = await readFile(fixture('reusable-closures'), 'utf8');
    const config = load(yaml) as { plugins: unknown[]; inputs: Array<{ triggers: unknown[] }>; flows: unknown[] };
    config.plugins.push({ source: 'config', path: fileURLToPath(fixture('catalog-closures')) });
    config.inputs[0].triggers.push({ method: 'get', path: '/catalog', flow: 'shared' });
    config.flows.push({ name: 'shared', steps: [{ closure: 'catalog-label' }] });
    const configContent = dump(config);
    const created = await call('/api/runners', 'POST', { id: 'reusable', basePath: '/reusable', configContent });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await call('/api/runners/reusable/config')).body.config).toBe(configContent);
    expect(await call('/reusable/hello?name=Ada')).toEqual({ status: 200, body: { message: 'Hello Ada' } });
    expect(await call('/reusable/plugin')).toEqual({ status: 200, body: { value: 'loopback plugin response' } });
    expect(await call('/reusable/catalog?label=review')).toEqual({ status: 200, body: { source: 'shared-yaml', label: 'review' } });
  });

  it('reports every mounted input and rejects an invalid nested edit without replacing the live flow', async () => {
    const yaml = await readFile(fixture('multi-input-branch'), 'utf8');
    const configContent = yaml.replaceAll('../../../../plugins/', './plugins/');
    const created = await call('/api/runners', 'POST', { id: 'branches', basePath: '/branches', configContent });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await call('/api/runners/branches/routes')).body.routes).toEqual([
      { method: 'get', path: '/classify', flow: 'multi-input-branch', inputId: 'public' },
      { method: 'get', path: '/status', flow: 'heartbeat', inputId: 'public' },
      { method: 'get', path: '/partner/classify', flow: 'multi-input-branch', inputId: 'partner' },
    ]);
    const rejected = await call('/api/runners/branches', 'PUT', {
      configContent: configContent.replace('closure: core.assign, parameters: { target: category, value: visitor }',
        'closure: missing.action, parameters: { target: category, value: visitor }'),
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.errors[0]).toMatchObject({
      path: 'flows[multi-input-branch].steps[0].otherwise[0]',
      message: 'Closure "missing.action" is not registered.',
    });
    expect(await call('/branches/partner/classify?tier=other')).toEqual({ status: 200, body: { category: 'visitor', input: 'partner' } });
    expect(await call('/branches/status')).toEqual({ status: 200, body: { up: true } });
  });

  it('refreshes a GitHub ref and preserves the active runner on an integrity mismatch', async () => {
    const config = (plugin: typeof githubPlugin & { integrity?: string }) => dump({
      plugins: [{ source: 'file', path: './plugins/rule-loom-plugin-http' }, plugin],
      inputs: [{ type: 'http', triggers: [{ method: 'get', path: '/version', flow: 'version' }] }],
      flows: [{ name: 'version', steps: [{ closure: 'catalog-greeting' }] }],
    });
    const created = await call('/api/runners', 'POST', {
      id: 'github', basePath: '/github', configContent: config(githubPlugin),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await call('/github/version')).body).toEqual({ version: 'first' });
    const detail = await call('/api/runners/github');
    expect(detail.body).toMatchObject({ hasGithubPlugins: true, revision: created.body.revision });
    const refresh = () => call('/api/runners/github', 'PUT', {
      basePath: detail.body.basePath, revision: detail.body.revision,
    });
    const archiveCount = () => github.requests.filter((path: string) => path.startsWith('/github-archives/')).length;
    const initialDownloads = archiveCount();
    expect((await refresh()).status).toBe(200);
    expect(archiveCount()).toBe(initialDownloads);
    github.advance();
    expect((await refresh()).status).toBe(200);
    expect(archiveCount()).toBe(initialDownloads + 1);
    expect((await call('/github/version')).body).toEqual({ version: 'second' });

    const mismatched = await call('/api/runners/github', 'PUT', {
      configContent: config({ ...githubPlugin, integrity: github.integrity }),
    });
    expect(mismatched.status).toBe(400);
    expect(mismatched.body.message).toMatch(/Integrity mismatch/);
    expect((await call('/github/version')).body).toEqual({ version: 'second' });

    const binary = await readFile(new URL('../../packages/rule-loom-editor/generated/wasm/ruleloom_bg.wasm', import.meta.url));
    await init({ module_or_path: binary });
    const preview = (plugin: typeof githubPlugin & { integrity?: string }) => prepareBrowserSimulation({
      config: config(plugin), flow: 'version', state: {}, apiBase: origin + '/api',
    });
    const simulation = await preview(githubPlugin);
    expect(JSON.parse(simulate(simulation.config, simulation.flow, '{}')).result.state.response.body)
      .toEqual({ version: 'second' });
    await expect(preview({ ...githubPlugin, integrity: github.integrity })).rejects.toThrow('Integrity mismatch');
    const pinned = { ...githubPlugin, ref: githubCommits.first, integrity: github.integrity };
    expect((await call('/api/runners/github', 'PUT', { configContent: config(pinned) })).status).toBe(200);
    expect((await call('/github/version')).body).toEqual({ version: 'first' });
    const pinnedPreview = await preview(pinned);
    expect(JSON.parse(simulate(pinnedPreview.config, pinnedPreview.flow, '{}')).result.state.response.body)
      .toEqual({ version: 'first' });
  });

});
