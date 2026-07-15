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
let runtimeUrl: string | undefined;
let bootPromise: Promise<string> | undefined;
let status: BrowserSimulatorStatus = { phase: 'idle', message: 'Browser runtime has not started.' };
const listeners = new Set<(next: BrowserSimulatorStatus) => void>();
const runtimeLogs: string[] = [];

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

export async function startBrowserSimulator(): Promise<string> {
  if (runtimeUrl) return runtimeUrl;
  if (bootPromise) return bootPromise;
  const supportError = getBrowserSimulatorSupportError();
  if (supportError) {
    setStatus('error', supportError);
    throw new Error(supportError);
  }

  bootPromise = bootRuntime().catch((error) => {
    bootPromise = undefined;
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
  const url = await startBrowserSimulator();
  setStatus('running', `Simulating ${request.flow}...`);
  try {
    const response = await fetch(`${url}/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    const body = await response.json() as BrowserSimulationResult | { message?: string };
    if (!response.ok) {
      throw new Error('message' in body && body.message ? body.message : `Simulation failed with HTTP ${response.status}.`);
    }
    setStatus('ready', `Completed ${request.flow}.`);
    return body as BrowserSimulationResult;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus('error', message);
    throw error;
  }
}

async function bootRuntime(): Promise<string> {
  setStatus('booting', 'Booting the in-browser Node.js runtime...');
  const [{ WebContainer: WebContainerRuntime }, { default: runtimeSource }] = await Promise.all([
    import('@webcontainer/api'),
    import('virtual:ruleloom-demo-runtime'),
  ]);
  instance = instance ?? await WebContainerRuntime.boot({ coep: 'require-corp', workdirName: 'ruleloom-demo' });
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

  const serverReady = new Promise<string>((resolve) => {
    instance?.on('server-ready', (port, url) => {
      if (port === 3111) resolve(url.replace(/\/$/, ''));
    });
  });
  instance.on('error', (error) => {
    runtimeLogs.push(error.message);
    setStatus('error', error.message);
  });
  runtimeProcess = await instance.spawn('node', ['server.mjs'], {
    env: { PORT: '3111' },
  });
  void runtimeProcess.output.pipeTo(new WritableStream({
    write(chunk) {
      runtimeLogs.push(String(chunk).trimEnd());
      if (runtimeLogs.length > 200) runtimeLogs.shift();
    },
  }));
  const exited = runtimeProcess.exit.then((code) => {
    if (code !== 0 && runtimeUrl) {
      setStatus('error', `Browser simulation runtime exited with code ${code}.`);
      runtimeUrl = undefined;
    }
    throw new Error(`Browser simulation runtime exited with code ${code}.`);
  });

  runtimeUrl = await Promise.race([serverReady, exited]);
  const health = await fetch(`${runtimeUrl}/health`);
  if (!health.ok) throw new Error('The browser simulation runtime did not become healthy.');
  setStatus('ready', 'Browser runtime ready.');
  return runtimeUrl;
}

function setStatus(phase: BrowserSimulatorPhase, message: string): void {
  status = { phase, message };
  listeners.forEach((listener) => listener(status));
}
