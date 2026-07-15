import http from 'node:http';
import readline from 'node:readline';
import * as yaml from 'js-yaml';
import RuleLoomEngine, { type RecorderEvent } from '../../rule-loom-engine/src/index.ts';
import { createCoreClosures } from '../../../plugins/rule-loom-core/src/closures.ts';
import { buildClosures } from '../../rule-loom-runner/src/closures.ts';
import { validateRunnerConfig } from '../../rule-loom-runner/src/validator.ts';

const MAX_REQUEST_BYTES = 1_000_000;
const PROTOCOL_PREFIX = 'RULELOOM_SIMULATOR:';
const port = Number(process.env.PORT ?? 3111);

type Compatibility = {
  supported: string[];
  warnings: string[];
  blocked: string[];
};

type SimulationRequest = {
  config: string;
  flow: string;
  state?: Record<string, unknown>;
};

const server = http.createServer(async (request, response) => {
  setCorsHeaders(response);
  if (request.method === 'OPTIONS') {
    response.writeHead(204).end();
    return;
  }

  if (request.method === 'GET' && request.url === '/health') {
    sendJson(response, 200, {
      status: 'ok',
      runtime: 'webcontainer',
      capabilities: baseCompatibility(),
    });
    return;
  }

  if (request.method === 'POST' && request.url === '/simulate') {
    try {
      const body = await readJsonBody<SimulationRequest>(request);
      sendJson(response, 200, await simulate(body));
    } catch (error) {
      sendJson(response, 400, {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  sendJson(response, 404, { message: 'Not found' });
});

if (process.env.RULE_LOOM_TRANSPORT === 'stdio') {
  startStdioTransport();
} else {
  server.listen(port, '0.0.0.0', () => {
    console.log(`RuleLoom browser simulation runtime listening on ${port}`);
  });
}

async function simulate(request: SimulationRequest) {
  if (!request || typeof request.config !== 'string') {
    throw new Error('A YAML runner configuration is required.');
  }
  if (!request.flow || typeof request.flow !== 'string') {
    throw new Error('A flow name is required.');
  }

  const parsed = (yaml.load(request.config) ?? {}) as Record<string, any>;
  if (!Array.isArray(parsed.flows) || parsed.flows.length === 0) {
    throw new Error('The runner configuration must define at least one flow.');
  }

  const compatibility = inspectCompatibility(parsed);
  if (compatibility.blocked.length > 0) {
    throw new Error(`This browser demo cannot load the configuration: ${compatibility.blocked.join(' ')}`);
  }

  const coreClosures = createCoreClosures();
  const customClosures = await buildClosures(parsed.closures ?? [], '.', runtimeLogger);
  const closures = [...coreClosures, ...customClosures];
  const validation = validateRunnerConfig(
    {
      ...parsed,
      version: parsed.version ?? 1,
      plugins: parsed.plugins ?? [],
      inputs: parsed.inputs ?? [],
      closures: parsed.closures ?? [],
      flows: parsed.flows,
    } as any,
    closures,
  );
  if (!validation.valid) {
    const errors = validation.issues
      .filter((issue) => issue.level === 'error')
      .map((issue) => `${issue.message}${issue.path ? ` (${issue.path})` : ''}`);
    throw new Error(`Configuration validation failed: ${errors.join(' ')}`);
  }

  const engine = new RuleLoomEngine({
    closures,
    flows: parsed.flows.map((flow: any) => ({
      name: flow.name,
      description: flow.description,
      steps: flow.steps ?? [],
    })),
  });
  const trace: RecorderEvent[] = [];
  const startedAt = Date.now();
  const result = await engine.simulate(request.flow, request.state ?? {}, {
    logger: runtimeLogger,
    recordLevel: 'full',
    recorder: { onEvent: (event) => trace.push(event) },
    requestId: `browser-${startedAt}`,
  });

  return {
    result,
    trace,
    durationMs: Date.now() - startedAt,
    compatibility,
    validation: validation.issues,
  };
}

function startStdioTransport(): void {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  writeProtocolMessage({ type: 'ready' });
  lines.on('line', (line) => {
    void handleProtocolLine(line);
  });
}

async function handleProtocolLine(line: string): Promise<void> {
  let id: string | undefined;
  try {
    const envelope = JSON.parse(line) as { id?: unknown; request?: SimulationRequest };
    if (typeof envelope.id !== 'string' || !envelope.id) {
      throw new Error('A simulation request id is required.');
    }
    id = envelope.id;
    const value = await simulate(envelope.request as SimulationRequest);
    writeProtocolMessage({ type: 'result', id, ok: true, value });
  } catch (error) {
    writeProtocolMessage({
      type: 'result',
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function writeProtocolMessage(value: unknown): void {
  process.stdout.write(`${PROTOCOL_PREFIX}${JSON.stringify(value)}\n`);
}

function baseCompatibility(): Compatibility {
  return {
    supported: [
      'RuleLoom engine execution and recorder traces',
      'Built-in core closures in safe simulation mode',
      'YAML flow closures and set-state/respond template closures',
      'Seeded JSON state in place of a live input',
    ],
    warnings: [
      'Inputs are not initialized; provide the state an input would have produced.',
      'Network, database, filesystem, message, and process capabilities fail closed without an explicit simulator.',
    ],
    blocked: [],
  };
}

function inspectCompatibility(config: Record<string, any>): Compatibility {
  const compatibility = baseCompatibility();
  const plugins = Array.isArray(config.plugins) ? config.plugins : [];
  for (const plugin of plugins) {
    const label = typeof plugin === 'string'
      ? plugin
      : String(plugin?.package ?? plugin?.path ?? plugin?.url ?? plugin?.source ?? 'unknown plugin');
    if (/rule-loom-core/i.test(label)) {
      compatibility.warnings.push('The configured rule-loom-core plugin is provided by the bundled browser runtime.');
    } else {
      compatibility.warnings.push(`Plugin "${label}" is not mounted in this browser demo; referenced closures will fail validation.`);
    }
  }

  const inputs = Array.isArray(config.inputs) ? config.inputs : [];
  for (const input of inputs) {
    compatibility.warnings.push(`Input "${String(input?.type ?? 'unknown')}" is represented only by seeded state.`);
  }

  const moduleClosures = (Array.isArray(config.closures) ? config.closures : [])
    .filter((closure: any) => closure?.type === 'module')
    .map((closure: any) => String(closure.name ?? closure.module ?? 'unnamed module closure'));
  if (moduleClosures.length > 0) {
    compatibility.blocked.push(`Module closures are not mounted: ${moduleClosures.join(', ')}.`);
  }
  return compatibility;
}

const runtimeLogger = {
  trace: (...args: unknown[]) => console.debug(...args),
  debug: (...args: unknown[]) => console.debug(...args),
  info: (...args: unknown[]) => console.info(...args),
  warn: (...args: unknown[]) => console.warn(...args),
  error: (...args: unknown[]) => console.error(...args),
  fatal: (...args: unknown[]) => console.error(...args),
};

function setCorsHeaders(response: http.ServerResponse): void {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}

function sendJson(response: http.ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function readJsonBody<T>(request: http.IncomingMessage): Promise<T> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) throw new Error('Simulation request is too large.');
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  } catch {
    throw new Error('Simulation request must be valid JSON.');
  }
}
