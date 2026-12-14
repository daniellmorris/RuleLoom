import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { dump } from 'js-yaml';
import { githubCommits, githubPlugin, startGithubFixture } from './helpers/github-fixture.mjs';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const binary = fileURLToPath(new URL(`../../rust-backend/target/debug/rule-loom-backend${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));

it.each(['file', 'sqlite'])('previews, persists and rolls back a GitHub plugin release in %s storage', async (driver) => {
  const fixture = await startGithubFixture();
  const folder = await mkdtemp(join(tmpdir(), 'ruleloom-releases-'));
  const configPath = join(folder, 'orchestrator.yaml');
  await writeFile(configPath, dump({ storage: { driver, directory: './store', databaseUrl: 'file:./releases.db' } }));
  let child: ChildProcess | undefined;
  let origin = '';
  async function start() {
    const env: NodeJS.ProcessEnv = { ...process.env, ...fixture.env, RULE_LOOM_STORAGE_DRIVER: driver,
      RULE_LOOM_STORAGE_DIR: join(folder, 'store'), RULE_LOOM_DATABASE_URL: `file:${join(folder, 'releases.db')}` };
    const processHandle = child = spawn(binary, ['orchestrate', configPath, '0'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const reader = createInterface({ input: processHandle.stdout! });
    try {
      const [line] = await Promise.race([
        once(reader, 'line', { signal: AbortSignal.timeout(8000) }),
        once(processHandle, 'exit', { signal: AbortSignal.timeout(8000) }).then(([code]) => { throw new Error(`Runner exited: ${code}`); }),
      ]);
      const port = String(line).match(/:(\d+)$/)?.[1];
      if (!port) throw new Error(`Invalid listening address: ${line}`);
      origin = `http://127.0.0.1:${port}`;
    } finally {
      reader.close();
    }
  }
  async function stop() {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(8000) });
    child.kill();
    await exited;
  }
  async function request(path: string, method = 'GET', data?: unknown) {
    const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(5000),
      headers: data ? { 'Content-Type': 'application/json' } : undefined,
      body: data ? JSON.stringify(data) : undefined });
    return { status: response.status, body: await response.json() };
  }
  const runner = '/api/runners/release-test';
  const live = () => request('/qa/plugin');
  const list = () => request(runner + '/releases');
  const proposal = async (change: Record<string, unknown>) => {
    const reply = await request(runner + '/preview', 'POST', change);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return reply.body;
  };
  const apply = (change: Record<string, unknown>, preview: { active: string; candidate: string }) =>
    request(runner, 'PUT', { ...change, expectedRelease: preview.active, candidate: preview.candidate });
  const yaml = dump({
    plugins: [{ source: 'file', path: './plugins/rule-loom-plugin-http' }, githubPlugin],
    inputs: [{ type: 'http', triggers: [{ method: 'get', path: '/plugin', flow: 'serve' }] }],
    flows: [{ name: 'serve', steps: [{ closure: 'catalog-greeting' }] }],
  });
  try {
    await start();
    const created = await request('/api/runners', 'POST', { id: 'release-test', basePath: '/qa', configContent: yaml });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await live()).body.version).toBe('first');
    const first = (await list()).body.active;
    const refresh = { basePath: '/qa' };
    const oldPreview = await proposal(refresh);
    expect(oldPreview.plugins[0].commit).toBe(githubCommits.first);
    fixture.advance();
    expect((await apply(refresh, oldPreview)).status).toBe(409);
    expect((await live()).body.version).toBe('first');

    const malformed = await request(runner + '/preview', 'POST', { configContent: yaml.replace('closure: catalog-greeting', 'closure: bogus.missing') });
    expect(malformed.status).toBe(400);
    expect(malformed.body.errors[0].path).toBe('flows[serve].steps[0]');
    const tampered = await request(runner + '/preview', 'POST', {
      configContent: yaml.replace('ref: feature/demo', `ref: feature/demo\n    integrity: sha256-${'0'.repeat(64)}`),
    });
    expect(tampered.status).toBe(400);
    expect(tampered.body.message).toMatch(/Integrity mismatch/);

    const edited = { configContent: yaml + '\n# reviewed YAML change\n' };
    const second = await proposal(edited);
    expect(second.after).toContain('# reviewed YAML change');
    expect(second.plugins[0].commit).toBe(githubCommits.second);
    expect((await apply(edited, second)).status).toBe(200);
    expect((await live()).body.version).toBe('second');
    expect((await apply(edited, second)).status).toBe(409);
    await stop();
    await start();
    expect((await live()).body.version).toBe('second');

    const rollback = { rollbackTo: first };
    const preview = await proposal(rollback);
    expect(preview.plugins[0].commit).toBe(githubCommits.first);
    expect(preview.after).toBe(yaml);
    expect((await apply(rollback, preview)).status).toBe(200);
    expect((await live()).body.version).toBe('first');
    await stop();
    await start();
    expect((await live()).body.version).toBe('first');
    const releases = (await list()).body;
    expect(releases.releases.map((release: { plugins: Array<{ commit: string }> }) => release.plugins[0].commit))
      .toEqual([githubCommits.first, githubCommits.second, githubCommits.first]);
    expect(releases.active).not.toBe(first);
    expect((await request(runner + '/config')).body.source).toBe('inline');
  } finally {
    await stop();
    await fixture.close();
    await rm(folder, { recursive: true, force: true });
  }
});
