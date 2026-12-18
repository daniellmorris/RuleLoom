import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { dump, load } from 'js-yaml';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
const contract = JSON.parse(await readFile(new URL('./expected/orchestrator.json', import.meta.url), 'utf8'));

const original = (name) => fileURLToPath(new URL(`../../tests/integration/configs/${name}.yaml`, import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'ruleloom-orchestrator-'));
const fixture = (name) => join(directory, `${name}.yaml`);
async function stage(name) {
  const source = original(name);
  const cfg = load(await readFile(source, 'utf8'));
  for (const plugin of cfg.plugins ?? []) plugin.path = resolve(dirname(source), plugin.path);
  for (const input of cfg.inputs ?? []) if (input.type === 'http') input.config = { ...input.config, port: 0 };
  for (const runner of cfg.runners ?? []) runner.config = join(directory, basename(runner.config));
  if (name === 'scheduler') {
    const job = cfg.inputs.find((input) => input.type === 'scheduler').triggers[0];
    job.interval = '60s';
    job.timeout = '100ms';
  }
  await writeFile(fixture(name), dump(cfg));
}
const origin = (port) => `http://127.0.0.1:${port}`;
async function call(port, path, method = 'GET', body, token) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body) headers['content-type'] = 'application/json';
  const response = await fetch(origin(port) + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await response.text();
  return { status: response.status, body: response.headers.get('content-type')?.includes('application/json') && text ? JSON.parse(text) : null, isolation: [
    response.headers.get('cross-origin-opener-policy'), response.headers.get('cross-origin-embedder-policy'),
  ] };
}

async function uiAssets(port) {
  const digest = async (path, method = 'GET', headers = undefined) => {
    const response = await fetch(origin(port) + path, { method, headers });
    const body = Buffer.from(await response.arrayBuffer());
    const type = response.headers.get('content-type')?.split(';')[0];
    return [response.status, type?.replace(/^application\/javascript$/, 'text/javascript'),
      createHash('sha256').update(body).digest('hex'), body.toString()];
  };
  const [status, type, hash, html] = await digest('/');
  const script = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  if (!script) throw new Error('Built editor script was not found in the served HTML.');
  const [scriptStatus, scriptType, scriptHash] = await digest(script);
  const [headStatus, headType, headHash] = await digest(script, 'HEAD');
  const [rangeStatus, rangeType, rangeHash] = await digest(script, 'GET', { range: 'bytes=0-15' });
  const [adminStatus, adminType, adminHash] = await digest('/admin/');
  const [adminNestedStatus, adminNestedType, adminNestedHash] = await digest('/admin/runner/example');
  return { status, type, hash, scriptStatus, scriptType, scriptHash, headStatus, headType, headHash,
    rangeStatus, rangeType, rangeHash, adminStatus, adminType, adminHash, adminNestedStatus, adminNestedType, adminNestedHash };
}

async function scheduledRunner(port) {
  const created = await call(port, '/api/runners', 'POST', {
    id: 'scheduler-test', configPath: fixture('scheduler'), basePath: '/scheduled',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const counter = /ruleloom_scheduler_job_runs_total\{[^}]*status="(started|completed)"[^}]*\} (\d+)/g;
  let runs;
  for (let attempts = 0; attempts < 100; attempts += 1) {
    const response = await fetch(origin(port) + '/metrics');
    runs = Object.fromEntries(Array.from((await response.text()).matchAll(counter), (match) => [match[1], Number(match[2])]));
    if (runs.completed) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(runs, { started: 1, completed: 1 });
  const jobs = await call(port, '/api/runners/scheduler-test/jobs');
  const health = await call(port, '/api/runners/scheduler-test/health');
  for (const state of [...jobs.body.states, ...health.body.scheduler.jobs]) {
    assert.ok(Number.isFinite(Date.parse(state.lastRun)));
    delete state.lastRun;
  }
  const endpoint = await call(port, '/scheduled/status');
  const deleted = await call(port, '/api/runners/scheduler-test', 'DELETE');
  assert.equal(deleted.status, 204);
  return { jobs, health, endpoint, runs };
}

const admin = {
  username: 'test-admin',
  password: 'test-orchestrator-password',
  key: 'test-orchestrator-jwt-signing-secret',
};

function checkSkillLogin(port) {
  const script = fileURLToPath(new URL('../../.agents/plugins/ruleloom/skills/ruleloom-connect/scripts/connection.py', import.meta.url));
  const test = spawnSync('python3', ['-c', `
import json, runpy, sys
from urllib.error import HTTPError

helper = runpy.run_path(sys.argv[1])
connection = {"url": sys.argv[2]}
credentials = json.load(sys.stdin)
try:
    helper["sign_in"](connection, credentials["username"], "wrong-password")
    raise AssertionError("Invalid password was accepted")
except HTTPError as error:
    assert error.code == 401
helper["sign_in"](connection, **credentials)
assert set(connection) == {"url", "session"}
path = helper["connection_path"]()
helper["save"](path, connection)
assert path.stat().st_mode & 0o777 == 0o600
assert credentials["password"] not in path.read_text()
status = helper["dispatch"]("tools/call", {"name": "connection_status"})
assert json.loads(status["content"][0]["text"])["connected"]
invalid = helper["dispatch"]("tools/call", {
    "name": "validate_runner_yaml", "arguments": {"yaml": "flows: ["},
})
assert json.loads(invalid["content"][0]["text"])["valid"] is False
`, script, origin(port)], {
    input: JSON.stringify({ username: admin.username, password: admin.password }),
    encoding: 'utf8',
    env: { ...process.env, XDG_CONFIG_HOME: join(directory, 'skill') },
  });
  assert.equal(test.status, 0, test.error?.message ?? test.stderr);
}

const scenarios = [
  ['orchestrator-root', async (port) => ({
    health: await call(port, '/__ruleloom/health'),
    assets: await uiAssets(port),
  })],
  ['orchestrator', (port) => Promise.all([
    call(port, '/branch/orders', 'POST', { items: ['A'] }),
    call(port, '/func/items', 'POST', { items: ['alpha', 'beta'] }),
  ])],
  ['orchestrator-auth', async (port) => {
    checkSkillLogin(port);
    const login = await fetch(origin(port) + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: admin.username, password: admin.password }),
    });
    assert.equal(login.status, 200);
    const allowed = login.headers.get('set-cookie').split(';', 1)[0].split('=', 2)[1];
    assert.equal((await call(port, '/api/runners', 'GET', undefined, 'test-orchestrator-token')).status, 401);
    const responses = await Promise.all([
      call(port, '/api/health'), call(port, '/metrics'), call(port, '/api/health', 'GET', undefined, allowed),
      call(port, '/api/meta', 'GET', undefined, allowed),
    ]);
    return [responses[0].status, responses[1].status, responses[2], responses[3]];
  }],
  ['orchestrator-empty', async (port) => {
    const multiInputSource = original('browser/multi-input-branch');
    const multiInput = load(await readFile(multiInputSource, 'utf8'));
    for (const plugin of multiInput.plugins) plugin.path = resolve(dirname(multiInputSource), plugin.path);
    const multi = await call(port, '/api/runners', 'POST', {
      id: 'multi-input', configContent: dump(multiInput), basePath: '/multi',
    });
    assert.equal(multi.status, 201, JSON.stringify(multi.body));
    const multiRoutes = await call(port, '/api/runners/multi-input/routes');
    assert.deepEqual(multiRoutes.body.routes, [
      { method: 'get', path: '/classify', flow: 'multi-input-branch', inputId: 'public' },
      { method: 'get', path: '/status', flow: 'heartbeat', inputId: 'public' },
      { method: 'get', path: '/partner/classify', flow: 'multi-input-branch', inputId: 'partner' },
    ]);
    for (const [path, tier, category, input] of [
      ['/classify', 'gold', 'premium', 'public'],
      ['/partner/classify', 'silver', 'standard', 'partner'],
      ['/partner/classify', 'bronze', 'visitor', 'partner'],
    ]) {
      const reply = await call(port, `/multi${path}?tier=${tier}`);
      assert.deepEqual([reply.status, reply.body], [200, { category, input }]);
    }
    assert.deepEqual((await call(port, '/multi/status')).body, { up: true });
    multiInput.flows[0].steps[0].otherwise[0].closure = 'missing.branch-action';
    const invalidBranch = await call(port, '/api/runners/multi-input', 'PUT', { configContent: dump(multiInput) });
    assert.equal(invalidBranch.status, 400);
    assert.equal(invalidBranch.body.errors[0].path, 'flows[multi-input-branch].steps[0].otherwise[0]');
    assert.match(invalidBranch.body.errors[0].message, /missing.branch-action.*not registered/);
    assert.deepEqual((await call(port, '/multi/partner/classify?tier=bronze')).body,
      { category: 'visitor', input: 'partner' });
    assert.equal((await call(port, '/api/runners/multi-input', 'DELETE')).status, 204);

    const created = await call(port, '/api/runners', 'POST', {
      id: 'revision-test', configPath: fixture('branching'), basePath: '/dynamic',
    });
    const snapshot = await call(port, '/api/runners/revision-test/config');
    const routes = await call(port, '/api/runners/revision-test/routes');
    const live = await call(port, '/dynamic/orders', 'POST', { items: ['A'] });
    const updated = await call(port, '/api/runners/revision-test', 'PUT', {
      basePath: '/renamed', revision: created.body.revision,
    });
    const stale = await call(port, '/api/runners/revision-test', 'PUT', {
      basePath: '/stale', revision: created.body.revision,
    });
    const rejected = await call(port, '/api/runners/revision-test', 'PUT', {
      configPath: fixture('invalid-missing-param'),
    });
    const invalidConfig = fixture('invalid-missing-param');
    const invalidCreate = await call(port, '/api/runners', 'POST', { configPath: invalidConfig });
    const invalidValidation = await call(port, '/api/runners/validate', 'POST', { configPath: invalidConfig });
    const invalidFlows = load(await readFile(invalidConfig, 'utf8'));
    invalidFlows.flows.push({ name: 'also-invalid', steps: [{
      closure: 'core.assign', parameters: { extra: true },
      when: [{ closure: 'missing-condition' }],
    }] });
    const multipleIssues = await call(port, '/api/runners/validate', 'POST', { configContent: dump(invalidFlows) });
    assert.equal(invalidCreate.status, 400);
    assert.equal(rejected.status, 400);
    assert.deepEqual(invalidValidation.body, { valid: false, issues: rejected.body.errors });
    assert.equal(multipleIssues.body.issues.length, 4);
    const retained = await call(port, '/renamed/orders', 'POST', { items: ['A', 'B'] });
    const removed = await call(port, '/api/runners/revision-test', 'DELETE');
    const missingRunner = await call(port, '/api/runners/revision-test');
    const absent = await call(port, '/renamed/orders', 'POST', { items: ['A'] });
    return {
      created: [created.status, created.body.revision], snapshot, routes, live,
      updated: [updated.status, updated.body.revision], stale,
      rejected, invalidCreate, invalidValidation, multipleIssues, missingRunner, retained, removed: removed.status, absent: absent.status, scheduler: await scheduledRunner(port),
    };
  }],
];

async function rust(config, scenario, env = {}) {
  const child = spawn(process.argv[2], ['orchestrate', config, '0'], {
    stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env },
  });
  const exiting = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(output, 'line'),
      exiting.then(([code]) => { throw new Error(`Rust orchestrator exited with ${code}`); }),
    ]);
    const match = line.match(/Orchestrator listening on .*:(\d+)$/);
    if (!match) throw new Error(`Missing listening address: ${line}`);
    return await scenario(Number(match[1]));
  } finally {
    child.kill('SIGINT');
    await exiting;
    output.close();
  }
}

async function storageRoundTrip(driver) {
  const config = join(directory, `storage-${driver}.yaml`);
  const workspace = join(directory, 'workspace');
  const databaseUrl = `file:${join(directory, 'runner.db')}`;
  if (driver === 'sqlite') process.env.RULE_LOOM_DATABASE_URL = databaseUrl;
  await writeFile(config, dump({ storage: driver === 'file' ? { driver, directory: workspace } : { driver, databaseUrl } }));
  const content = await readFile(fixture('branching'), 'utf8');
  const created = await rust(config, (port) => call(port, '/api/runners', 'POST', {
    id: 'portable', basePath: '/original', configContent: content,
  }));
  if (created.status !== 201) throw new Error(JSON.stringify(created));
  const rustWritten = await rust(config, async (port) => {
    const before = await call(port, '/original/orders', 'POST', { items: [1] });
    const snapshot = await call(port, '/api/runners/portable/config');
    const updated = await call(port, '/api/runners/portable', 'PUT', { basePath: '/updated', revision: snapshot.body.revision });
    if (updated.status !== 200) throw new Error(JSON.stringify(updated));
    return { before, updated: updated.body.revision };
  });
  const reread = await rust(config, async (port) => {
    const response = await call(port, '/updated/orders', 'POST', { items: ['A'] });
    const snapshot = await call(port, '/api/runners/portable/config');
    const deleted = await call(port, '/api/runners/portable', 'DELETE');
    return { before: response, updated: snapshot.body.revision, deleted: deleted.status };
  });
  const after = await rust(config, (port) => call(port, '/__ruleloom/health'));
  assert.deepEqual({ ...reread, runners: after.body.runners }, { ...rustWritten, deleted: 204, runners: 0 }, driver);
  if (driver === 'sqlite') delete process.env.RULE_LOOM_DATABASE_URL;
}

try {
  for (const name of ['branching', 'functional', 'invalid-missing-param', 'scheduler', ...scenarios.map(([name]) => name)]) {
    await stage(name);
  }
  for (const [name, scenario] of scenarios) {
    const config = fixture(name);
    const actual = await rust(config, scenario, name === 'orchestrator-auth' ? {
      RULE_LOOM_ADMIN_USERNAME: admin.username,
      RULE_LOOM_ADMIN_PASSWORD: admin.password,
      RULE_LOOM_JWT_SECRET: admin.key,
    } : {});
    if (name === 'orchestrator-root') {
      const assets = actual.assets;
      assert.equal(assets.status, 200);
      assert.equal(assets.type, 'text/html');
      assert.equal(assets.scriptStatus, 200);
      assert.equal(assets.scriptType, 'text/javascript');
      assert.equal(assets.headStatus, 200);
      assert.equal(assets.rangeStatus, 206);
      assert.equal(assets.adminStatus, 200);
      assert.equal(assets.adminNestedStatus, 200);
      assert.equal(assets.adminNestedHash, assets.hash);
      assert.equal(assets.adminHash, assets.hash);
      const html = await readFile(new URL('../../packages/rule-loom-editor/dist/index.html', import.meta.url));
      assert.equal(assets.hash, createHash('sha256').update(html).digest('hex'));
      delete actual.assets;
    }
    if (name === 'orchestrator-empty') {
      assert.match(actual.created[1], /^[0-9a-f]{64}$/);
      assert.notEqual(actual.created[1], actual.updated[1]);
      assert.equal(actual.snapshot.body.revision, actual.created[1]);
      assert.equal(actual.snapshot.body.config, await readFile(fixture('branching'), 'utf8'));
      actual.created = actual.created[0];
      actual.updated = actual.updated[0];
      delete actual.snapshot.body.revision;
      delete actual.snapshot.body.config;
    }
    assert.deepEqual(actual, contract[name], name);
  }
  await storageRoundTrip('file');
  await storageRoundTrip('sqlite');
} finally {
  await rm(directory, { recursive: true, force: true });
}
