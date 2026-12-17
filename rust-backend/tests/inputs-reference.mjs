import { createServer } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { dump, load } from 'js-yaml';
import { WebSocketServer } from 'ws';
import assert from 'node:assert/strict';

const deliveries = [];
const received = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    deliveries.push(JSON.parse(Buffer.concat(chunks)));
    res.end('ok');
  } catch {
    res.writeHead(400);
    res.end();
  }
});
received.listen(0, '127.0.0.1');
await once(received, 'listening');
const deliveryUrl = `http://127.0.0.1:${received.address().port}/delivery`;
const root = await mkdtemp(join(tmpdir(), 'ruleloom-async-inputs-'));
const names = ['http', 'core'];
const plugin = (name) => ({
  source: 'file', path: fileURLToPath(new URL(`../../plugins/rule-loom-${name === 'core' ? name : `plugin-${name}`}`, import.meta.url)),
});
const ready = { type: 'http', config: { port: 0 }, triggers: [{ path: '/ready', flow: 'ready' }] };
const readyFlow = { name: 'ready', steps: [{ closure: 'core.truthy', parameters: { value: true } }] };

async function withRust(config, call, orchestrated) {
  const command = orchestrated ? ['orchestrate', config, '0'] : ['serve', config];
  const process = spawn(processArg(), command, { stdio: ['ignore', 'pipe', 'inherit'] });
  const finished = once(process, 'exit');
  const output = createInterface({ input: process.stdout });
  try {
    const [line] = await Promise.race([
      once(output, 'line'),
      finished.then(([code]) => { throw new Error(`Rust runner exited with ${code}`); }),
    ]);
    const match = line.match(/(?:HTTP input|Orchestrator) listening on .*:(\d+)$/);
    if (!match) throw new Error(`Missing listening address: ${line}`);
    return await call(Number(match[1]));
  } finally {
    process.kill('SIGINT');
    await finished;
    output.close();
  }
}
function processArg() { return process.argv[2]; }

async function checkInput(name, path, observe, expected) {
  for (const orchestrated of [false, true]) {
    deliveries.length = 0;
    let config = path;
    if (orchestrated) {
      config = join(root, `${name}-orchestrator.yaml`);
      await writeFile(config, dump({ storage: { driver: 'memory' }, runners: [{ name, config: path, basePath: '/' }] }));
    }
    const actual = await withRust(config, observe, orchestrated);
    assert.deepEqual(actual, expected, orchestrated ? `mounted ${name}` : name);
  }
}

async function untilDelivery(publish) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (deliveries.length) return deliveries.shift();
    if (publish) await publish();
    await delay(100);
  }
  throw new Error('Input did not dispatch a flow');
}

function deliveryFlow(kind, params) {
  return { name: 'consume', steps: [
    { closure: 'http.request', parameters: { url: deliveryUrl, method: 'post', body: { kind, ...params } } },
  ] };
}

async function websocket() {
  const socket = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(socket, 'listening');
  const messages = [];
  socket.on('connection', (peer, request) => {
    peer.on('message', (message) => {
      messages.push({ first: JSON.parse(message.toString()), fixture: request.headers['x-fixture'] });
      peer.send('{"name":"demo"}');
    });
  });
  const path = join(root, 'websocket.yaml');
  const url = `ws://127.0.0.1:${socket.address().port}`;
  await writeFile(path, dump({
    plugins: [...names, 'websocket'].map(plugin),
    inputs: [ready, { type: 'websocket', config: {
      url, reconnect: false, headers: { 'x-fixture': 'connect' }, connectMessages: [{ hello: 'world' }],
    }, triggers: [{ flow: 'consume', json: true }] }],
    flows: [readyFlow, deliveryFlow('ws', { message: '${state.websocket.message}', raw: '${state.websocket.raw}', json: '${state.websocket.json}', url: '${runtime.websocket.url}' })],
  }));
  try {
    await checkInput('websocket', path, async () => ({
      delivery: await untilDelivery(), handshake: messages.shift(),
    }), {
      delivery: { kind: 'ws', message: { name: 'demo' }, raw: '{"name":"demo"}', json: { name: 'demo' }, url },
      handshake: { first: { hello: 'world' }, fixture: 'connect' },
    });
  } finally {
    for (const peer of socket.clients) peer.terminate();
    await new Promise((resolve) => socket.close(resolve));
  }
}

async function mqtt(url) {
  const path = join(root, 'mqtt.yaml');
  const topic = `ruleloom-parity/${process.pid}`;
  await writeFile(path, dump({
    plugins: [...names, 'mqtt'].map(plugin),
    inputs: [{
      ...ready, triggers: [...ready.triggers, { path: '/send', flow: 'publish' }],
    }, { type: 'mqtt', config: { url }, triggers: [{ flow: 'consume', topic, json: true, qos: 1 }] }],
    flows: [readyFlow,
      deliveryFlow('mqtt', { topic: '${runtime.mqtt.topic}', payload: '${runtime.mqtt.payload}' }),
      { name: 'publish', steps: [{ closure: 'mqtt.publish', parameters: { url, topic, payload: '{"name":"demo"}', qos: 1 } }] },
    ],
  }));
  async function measure(port) {
    const response = await fetch(`http://127.0.0.1:${port}/send`, { method: 'POST' });
    const publication = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(publication));
    return publication;
  }
  await checkInput('mqtt', path, async (port) => {
    let publication;
    const delivery = await untilDelivery(async () => { publication = await measure(port); });
    return { publication, delivery };
  }, {
    publication: { published: true, topic },
    delivery: { kind: 'mqtt', topic, payload: { name: 'demo' } },
  });
}

async function scheduler() {
  const existing = fileURLToPath(new URL('../../tests/integration/configs/scheduler.yaml', import.meta.url));
  const cfg = load(await readFile(existing, 'utf8'));
  for (const plugin of cfg.plugins) plugin.path = resolve(dirname(existing), plugin.path);
  cfg.inputs[0].config.port = 0;
  cfg.flows.find((flow) => flow.name === 'heartbeat-flow').steps.push(
    deliveryFlow('scheduler', { job: '${runtime.scheduler.job}', runtime: '${runtime.info}' }).steps[0],
  );
  const path = join(root, 'scheduler.yaml');
  await writeFile(path, dump(cfg));
  await checkInput('scheduler', path, () => untilDelivery(), { kind: 'scheduler', job: 'heartbeat', runtime: 'from scheduler' });
}

try {
  await websocket();
  await scheduler();
  if (process.env.RULELOOM_TEST_MQTT) await mqtt(process.env.RULELOOM_TEST_MQTT);
} finally {
  received.close();
  await rm(root, { recursive: true, force: true });
}
