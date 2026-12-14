import type { BrowserSimulationResult } from './wasmSimulator';

export type StateReference = { path: string; type: string };
const blocked = new Set(['__proto__', 'constructor', 'prototype']);

export function stateReferences(state: unknown): StateReference[] {
  const references: StateReference[] = [];
  function visit(value: unknown, parent: string, depth: number): void {
    if (depth >= 12 || value === null || typeof value !== 'object') return;
    const array = Array.isArray(value);
    for (const [key, child] of Object.entries(value)) {
      if (references.length >= 150) break;
      if (!key || /[}\p{Cc}]/u.test(key) || key.split(/[.\[\]]/).some((part) => blocked.has(part))) continue;
      const path = array ? `${parent}[${key}]`
        : /^[\w$-]+$/.test(key) ? `${parent}.${key}`
        : `${parent === 'state' ? 'state.' : parent}[${JSON.stringify(key)}]`;
      if (path.length > 256) continue;
      const type = child === null ? 'null' : Array.isArray(child) ? 'array' : typeof child;
      references.push({ path, type });
      visit(child, path, depth + 1);
    }
  }
  if (!Array.isArray(state)) visit(state, 'state', 0);
  return references;
}

export function mockStateReferences(text: string): StateReference[] {
  try {
    return stateReferences(JSON.parse(text));
  } catch {
    return [];
  }
}

export function stepStateReferences(
  trace: BrowserSimulationResult['trace'],
  flow: string | undefined,
  step: string,
): StateReference[] {
  for (let index = trace.length - 1; index >= 0; index--) {
    const event = trace[index];
    if (event.kind === 'enter' && (flow === undefined || event.flow === flow) && event.step === step && event.stateReferences) {
      return event.stateReferences;
    }
  }
  return [];
}
