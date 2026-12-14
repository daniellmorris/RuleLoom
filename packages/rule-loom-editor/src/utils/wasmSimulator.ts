import type { StateReference } from './stateReferences';
import { prepareBrowserSimulation } from "./simulationConfig";

export type BrowserSimulatorStatus = {
  phase: 'idle' | 'booting' | 'ready' | 'running' | 'error';
  message: string;
};

export type BrowserSimulationRequest = {
  config: string;
  flow: string;
  state: Record<string, unknown>;
  apiBase?: string;
};

export type BrowserSimulationResult = {
  result?: { state: Record<string, unknown>; lastResult: unknown };
  error?: string;
  trace: {
    kind: 'enter' | 'exit' | 'error';
    step?: string;
    flow?: string;
    stateReferences?: StateReference[];
    closure?: string;
    timestamp: number;
    durationMs?: number;
    error?: string;
  }[];
  durationMs: number;
  warnings: string[];
};

export type WorkerReply =
  | { phase: 'running' }
  | { report: BrowserSimulationResult }
  | { error: string };

let worker: Worker | undefined;
let status: BrowserSimulatorStatus = { phase: 'idle', message: '' };
const listeners = new Set<(next: BrowserSimulatorStatus) => void>();

export function getBrowserSimulatorStatus(): BrowserSimulatorStatus {
  return status;
}

export function subscribeToBrowserSimulator(listener: (next: BrowserSimulatorStatus) => void): () => void {
  listeners.add(listener);
  listener(status);
  return () => { listeners.delete(listener); };
}

export function getBrowserSimulatorSupportError(): string | undefined {
  if (typeof WebAssembly === 'undefined' || typeof Worker === 'undefined') {
    return 'This browser needs WebAssembly and Web Worker support to run simulations.';
  }
}

function setStatus(next: BrowserSimulatorStatus) {
  status = next;
  for (const listener of listeners) listener(next);
}

export async function runBrowserSimulation(request: BrowserSimulationRequest): Promise<BrowserSimulationResult> {
  const unsupported = getBrowserSimulatorSupportError();
  if (unsupported) throw new Error(unsupported);
  if (status.phase === 'booting' || status.phase === 'running') {
    throw new Error('A simulation is already running.');
  }
  const phase = worker ? 'running' : 'booting';
  setStatus({ phase, message: phase === 'booting' ? 'Loading Rust engine…' : 'Simulating…' });
  try {
    const prepared = await prepareBrowserSimulation(request);
    const current = worker ??= new Worker(new URL('./wasmSimulator.worker.ts', import.meta.url), { type: 'module' });
    const report = await new Promise<BrowserSimulationResult>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timeout);
        current.onmessage = null;
        current.onerror = null;
      };
      const timeout = setTimeout(() => {
        finish();
        reject(new Error('Simulation exceeded the 15-second time limit.'));
      }, 15_000);
      current.onerror = (event) => {
        finish();
        reject(new Error(event.message || 'Could not load the browser simulator.'));
      };
      current.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
        if ('phase' in data) {
          setStatus({ phase: 'running', message: 'Simulating…' });
          return;
        }
        finish();
        if ('error' in data) reject(new Error(data.error));
        else resolve(data.report);
      };
      try {
        current.postMessage(prepared);
      } catch (error) {
        finish();
        reject(error);
      }
    });
    setStatus({ phase: 'ready', message: '' });
    return report;
  } catch (error) {
    worker?.terminate();
    worker = undefined;
    setStatus({ phase: 'error', message: '' });
    throw error;
  }
}
