import { create } from 'zustand';
import type { BrowserSimulationResult } from '../utils/wasmSimulator';

export const exampleState = JSON.stringify({ input: { total: 125, customer: 'Ada' } }, null, 2);

export const useSimulationStore = create<{
  stateText: string;
  result?: BrowserSimulationResult;
}>()(() => ({ stateText: exampleState }));
