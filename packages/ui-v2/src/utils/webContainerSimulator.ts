import type { WebContainer, WebContainerProcess } from '@webcontainer/api';

export type BrowserSimulatorPhase = 'idle' | 'booting' | 'ready' | 'running' | 'error';

export type BrowserSimulatorStatus = {
  phase: BrowserSimulatorPhase;
  message: string;
};

export type BrowserSimulationTraceEvent = {
  kind: 'enter' | 'exit' | 'error';
  flow?: string;
  step?: string;
  closure?: string;
  timestamp: number;
  durationMs?: number;
  params?: Record<string, unknown>;
  stateBefore?: Record<string, unknown>;
  output?: unknown;
  stateAfter?: Record<string, unknown>;
  error?: string;
};

export type BrowserSimulationResult = {
  result: {
    state: Record<string, unknown>;
    lastResult: unknown;
  };
  trace: BrowserSimulationTraceEvent[];
  durationMs: number;
  compatibility: {
    supported: string[];
    warnings: string[];
    blocked: string[];
  };
  validation: Array<{ level: 'error' | 'warning'; message: string; path?: string }>;
};

let instance: WebContainer | undefined;
let runtimeProcess: WebContainerProcess | undefined;
let runtimeInput: WritableStreamDefaultWriter<string> | undefined;
let bootPromise: Promise<void> | undefined;
let status: BrowserSimulatorStatus = { phase: 'idle', message: 'Browser runtime has not started.' };
const listeners = new Set<(next: BrowserSimulatorStatus) => void>();
const runtimeLogs: string[] = [];
const pendingRequests = new Map<string, {
  resolve: (result: BrowserSimulationResult) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}>();
const PROTOCOL_PREFIX = 'RULELOOM_SIMULATOR:';
let outputBuffer = '';
let requestSequence = 0;

export function getBrowserSimulatorStatus(): BrowserSimulatorStatus {
  return status;
}

export function subscribeToBrowserSimulator(
  listener: (next: BrowserSimulatorStatus) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getBrowserSimulatorSupportError(): string | undefined {
  if (typeof window === 'undefined') return 'The browser runtime is only available in a browser.';
  if (!window.crossOriginIsolated) {
    return 'This page is not cross-origin isolated. Serve it with the documented COOP/COEP headers.';
  }
  if (typeof SharedArrayBuffer === 'undefined') {
    return 'SharedArrayBuffer is unavailable in this browser.';
  }
  return undefined;
}

export function getBrowserSimulatorLogs(): string[] {
  return [...runtimeLogs];
}

export async function startBrowserSimulator(): Promise<void> {
  if (runtimeInput) return;
  if (bootPromise) return bootPromise;
  const supportError = getBrowserSimulatorSupportError();
  if (supportError) {
    setStatus('error', supportError);
    throw new Error(supportError);
  }

  bootPromise = bootRuntime().catch((error) => {
    bootPromise = undefined;
    runtimeInput = undefined;
    const failedProcess = runtimeProcess;
    runtimeProcess = undefined;
    failedProcess?.kill();
    const message = error instanceof Error ? error.message : String(error);
    setStatus('error', message);
    throw error;
  });
  return bootPromise;
}

export async function runBrowserSimulation(request: {
  config: string;
  flow: string;
  state: Record<string, unknown>;
}): Promise<BrowserSimulationResult> {
  await startBrowserSimulator();
  setStatus('running', `Simulating ${request.flow}...`);
  try {
    if (!runtimeInput) throw new Error('The browser simulation runtime is not accepting requests.');
    const id = `simulation-${Date.now()}-${requestSequence += 1}`;
    const body = await new Promise<BrowserSimulationResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingRequests.delete(id);
        reject(new Error('The browser simulation timed out after 60 seconds.'));
      }, 60_000);
      pendingRequests.set(id, { resolve, reject, timeout });
      void runtimeInput?.write(`${JSON.stringify({ id, request })}\n`).catch((error) => {
        clearTimeout(timeout);
        pendingRequests.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
    setStatus('ready', `Completed ${request.flow}.`);
    return body;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus('error', message);
    throw error;
  }
}

async function bootRuntime(): Promise<void> {
  setStatus('booting', 'Loading browser runtime assets...');
  const [{ WebContainer: WebContainerRuntime }, { default: runtimeSource }] = await Promise.all([
    import('@webcontainer/api'),
    import('virtual:ruleloom-demo-runtime'),
  ]).catch((error) => {
    throw new Error(`Could not load the browser runtime assets: ${errorMessage(error)}`);
  });
  setStatus('booting', 'Booting the in-browser Node.js runtime...');
  try {
    instance = instance ?? await WebContainerRuntime.boot({ coep: 'require-corp', workdirName: 'ruleloom-demo' });
  } catch (error) {
    throw new Error(
      `WebContainer could not boot: ${errorMessage(error)} `
      + 'Use localhost or HTTPS and allow third-party storage/service workers for WebContainers.',
    );
  }
  setStatus('booting', 'Starting the RuleLoom simulation process...');
  await instance.mount({
    'package.json': {
      file: {
        contents: JSON.stringify({
          name: 'ruleloom-browser-simulator',
          private: true,
          type: 'module',
        }),
      },
    },
    'server.mjs': { file: { contents: runtimeSource } },
  });

  instance.on('error', (error) => {
    runtimeLogs.push(error.message);
    setStatus('error', error.message);
  });
  const processHandle = await instance.spawn('node', ['server.mjs'], {
    env: { RULE_LOOM_TRANSPORT: 'stdio' },
  });
  runtimeProcess = processHandle;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((error: Error) => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void processHandle.output.pipeTo(new WritableStream({
    write(chunk) {
      handleRuntimeOutput(String(chunk), () => resolveReady?.());
    },
  })).catch((error) => {
    runtimeLogs.push(error instanceof Error ? error.message : String(error));
  });
  runtimeInput = processHandle.input.getWriter();
  void processHandle.exit.then((code) => {
    if (runtimeProcess !== processHandle) return;
    const error = new Error(`Browser simulation runtime exited with code ${code}.`);
    runtimeInput = undefined;
    runtimeProcess = undefined;
    bootPromise = undefined;
    rejectReady?.(error);
    rejectPendingRequests(error);
    setStatus('error', error.message);
  });

  let readinessTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ready,
      new Promise<never>((_resolve, reject) => {
        readinessTimeout = setTimeout(
          () => reject(new Error('The browser simulation runtime did not become ready.')),
          30_000,
        );
      }),
    ]);
  } finally {
    if (readinessTimeout) clearTimeout(readinessTimeout);
  }
  setStatus('ready', 'Browser runtime ready.');
}

function handleRuntimeOutput(chunk: string, onReady: () => void): void {
  outputBuffer += chunk;
  let newline = outputBuffer.indexOf('\n');
  while (newline >= 0) {
    const line = outputBuffer.slice(0, newline).replace(/\r$/, '');
    outputBuffer = outputBuffer.slice(newline + 1);
    handleRuntimeLine(line, onReady);
    newline = outputBuffer.indexOf('\n');
  }
}

function handleRuntimeLine(line: string, onReady: () => void): void {
  if (!line.startsWith(PROTOCOL_PREFIX)) {
    if (line) runtimeLogs.push(line);
    if (runtimeLogs.length > 200) runtimeLogs.shift();
    return;
  }
  try {
    const message = JSON.parse(line.slice(PROTOCOL_PREFIX.length)) as {
      type?: string;
      id?: string;
      ok?: boolean;
      value?: BrowserSimulationResult;
      error?: string;
    };
    if (message.type === 'ready') {
      onReady();
      return;
    }
    if (message.type !== 'result' || !message.id) return;
    const pending = pendingRequests.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timeout);
    pendingRequests.delete(message.id);
    if (message.ok && message.value) {
      pending.resolve(message.value);
    } else {
      pending.reject(new Error(message.error ?? 'Browser simulation failed.'));
    }
  } catch (error) {
    runtimeLogs.push(`Could not read browser runtime response: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function rejectPendingRequests(error: Error): void {
  pendingRequests.forEach((pending) => {
    clearTimeout(pending.timeout);
    pending.reject(error);
  });
  pendingRequests.clear();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setStatus(phase: BrowserSimulatorPhase, message: string): void {
  status = { phase, message };
  listeners.forEach((listener) => listener(status));
}
