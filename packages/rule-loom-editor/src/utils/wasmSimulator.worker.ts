import init, { simulate } from '../../generated/wasm/ruleloom.js';
import wasmUrl from '../../generated/wasm/ruleloom_bg.wasm?url';
import type { BrowserSimulationRequest, WorkerReply } from './wasmSimulator';

const port = self as unknown as {
  onmessage: (event: MessageEvent<BrowserSimulationRequest>) => void;
  postMessage: (reply: WorkerReply) => void;
};
let ready: ReturnType<typeof init> | undefined;

port.onmessage = async ({ data }) => {
  try {
    await (ready ??= init({ module_or_path: wasmUrl }));
    port.postMessage({ phase: 'running' });
    port.postMessage({ report: JSON.parse(simulate(data.config, data.flow, JSON.stringify(data.state))) });
  } catch (error) {
    port.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
