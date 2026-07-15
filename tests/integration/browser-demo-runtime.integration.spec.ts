import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let processHandle: ChildProcess | undefined;
let temporaryDirectory: string;
let baseUrl: string;

beforeAll(async () => {
  temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ruleloom-browser-demo-'));
  const outfile = path.join(temporaryDirectory, 'server.mjs');
  await build({
    entryPoints: [path.resolve('packages/ui-v2/demo-runtime/server.ts')],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    alias: {
      'rule-loom-engine': path.resolve('packages/rule-loom-engine/src/index.ts'),
      'rule-loom-lib': path.resolve('packages/rule-loom-lib/src/index.ts'),
    },
  });
  const port = await reservePort();
  baseUrl = `http://127.0.0.1:${port}`;
  processHandle = spawn(process.execPath, [outfile], {
    env: { ...process.env, PORT: String(port) },
    stdio: 'pipe',
  });
  await waitUntilHealthy(baseUrl);
});

afterAll(async () => {
  processHandle?.kill('SIGTERM');
  await fs.rm(temporaryDirectory, { recursive: true, force: true });
});

describe('WebContainer browser demo runtime', () => {
  it('simulates core closures and returns recorder events', async () => {
    const response = await simulate(`version: 1
flows:
  - name: review-order
    steps:
      - closure: core.assign
        parameters:
          target: order.total
          value: \${state.input.total}
      - closure: core.greater-than
        assign: reviewRequired
        parameters:
          left: \${state.order.total}
          right: 100
`, 'review-order', { input: { total: 125 } });

    expect(response.status).toBe(200);
    expect(response.body.result.state).toMatchObject({
      order: { total: 125 },
      reviewRequired: true,
    });
    expect(response.body.trace).toHaveLength(4);
    expect(response.body.trace.map((event: any) => event.kind)).toEqual(['enter', 'exit', 'enter', 'exit']);
  });

  it('fails closed for network-capable closures', async () => {
    const response = await simulate(`version: 1
flows:
  - name: unsafe
    steps:
      - closure: core.runner-call
        parameters:
          flow: downstream
          host: https://example.com
`, 'unsafe', {});

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Simulation blocked closure "core.runner-call"');
    expect(response.body.message).toContain('network');
  });

  it('rejects module closures that were not mounted into the browser runtime', async () => {
    const response = await simulate(`version: 1
closures:
  - type: module
    name: custom
    module: ./custom.mjs
flows:
  - name: custom-flow
    steps:
      - closure: custom
`, 'custom-flow', {});

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Module closures are not mounted: custom');
  });
});

async function simulate(config: string, flow: string, state: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}/simulate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config, flow, state }),
  });
  return { status: response.status, body: await response.json() as any };
}

async function waitUntilHealthy(url: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (processHandle?.exitCode !== null) {
      throw new Error(`Browser demo runtime exited before it became healthy (${processHandle?.exitCode}).`);
    }
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return;
    } catch {
      // The process is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Browser demo runtime did not become healthy.');
}

async function reservePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}
