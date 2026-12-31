import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { expect, it } from 'vitest';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const binary = fileURLToPath(new URL(`../../rust-backend/target/debug/rule-loom-backend${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));

it('authorizes only explicitly enabled dashboard flows with a same-origin admin session', async () => {
  const credentials = { username: 'test-admin', password: 'test-dashboard-admin-password' };
  const child = spawn(binary, ['orchestrate', 'tests/integration/configs/orchestrator-empty.yaml', '0'], {
    cwd,
    env: {
      ...process.env,
      RULE_LOOM_STORAGE_DRIVER: 'memory',
      RULE_LOOM_BIND_HOST: '127.0.0.1',
      RULE_LOOM_ADMIN_USERNAME: credentials.username,
      RULE_LOOM_ADMIN_PASSWORD: credentials.password,
      RULE_LOOM_JWT_SECRET: 'test-dashboard-session-signing-secret',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const reader = createInterface({ input: child.stdout! });
  try {
    const [line] = await once(reader, 'line', { signal: AbortSignal.timeout(8000) });
    const port = String(line).match(/:(\d+)$/)?.[1];
    expect(port).toBeTruthy();
    expect(line).toBe(`Orchestrator listening on 127.0.0.1:${port}`);
    const origin = `http://127.0.0.1:${port}`;
    const post = (path: string, data: unknown, headers: Record<string, string> = {}) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(5000),
      });

    const login = await post('/api/auth/login', credentials);
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')?.split(';', 1)[0];
    expect(cookie).toBeTruthy();
    const auth = { Cookie: cookie! };
    const runner = (id: string, runnerEndpoint: Record<string, unknown>) => post('/api/runners', {
      id,
      basePath: '/' + id,
      configContent: dump({
        plugins: [{ source: 'store', name: 'rule-loom-core' }, { source: 'store', name: 'rule-loom-plugin-http' }],
        inputs: [{ type: 'http', config: { runnerEndpoint }, triggers: [{ path: '/health', method: 'get', flow: 'dashboard' }] }],
        flows: ['dashboard', 'maintenance'].map(name => ({
          name,
          steps: [{ closure: 'core.respond', parameters: { body: { name } } }],
        })),
      }),
    }, auth);

    const endpoint = { enabled: true, allowAdminSession: true, allowedFlows: ['dashboard'] };
    const missingAllowlist = await runner('invalid-allowlist', { ...endpoint, allowedFlows: [] });
    expect(missingAllowlist.status).toBe(400);
    expect((await missingAllowlist.json()).message).toMatch(/allowedFlows/);
    expect((await runner('invalid-anonymous', { ...endpoint, allowUnauthenticated: true })).status).toBe(400);
    expect((await runner('session', endpoint)).status).toBe(201);
    expect((await runner('legacy', { enabled: true, token: 'read-only-test-token', allowedFlows: ['dashboard'] })).status).toBe(201);
    expect((await runner('combined', { ...endpoint, token: 'read-only-test-token' })).status).toBe(201);

    const run = (id: string, headers?: Record<string, string>, flow = 'dashboard') =>
      post(`/${id}/__ruleloom/run`, { flow, trace: false }, headers);
    expect((await run('session')).status).toBe(401);
    expect((await run('session', { ...auth, 'Sec-Fetch-Site': 'same-site' })).status).toBe(401);
    expect((await run('session', { ...auth, Origin: 'https://another.example' })).status).toBe(401);
    expect((await run('session', { Cookie: cookie + 'invalid' })).status).toBe(401);
    const signedIn = await run('session', { ...auth, 'Sec-Fetch-Site': 'same-origin' });
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers.get('cache-control')).toBe('no-store');
    expect((await signedIn.json()).state.response.body).toEqual({ name: 'dashboard' });
    expect((await run('session', auth, 'maintenance')).status).toBe(403);
    const bearer = { Authorization: 'Bearer read-only-test-token' };
    expect((await run('legacy', auth)).status).toBe(401);
    expect((await run('legacy', bearer)).status).toBe(200);
    expect((await run('combined', auth)).status).toBe(200);
    expect((await run('combined', bearer)).status).toBe(200);
    expect((await run('combined', bearer, 'maintenance')).status).toBe(403);
  } finally {
    reader.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(8000) });
      child.kill();
      await exited;
    }
  }
}, 15_000);
