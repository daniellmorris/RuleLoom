// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import App from './App';
import { createComponentRegistry } from './utils/componentRegistry';
import type { PuckLayout } from './types/puckLayout';

vi.mock('./components/PuckLayoutEditor', () => ({ default: () => null }));

it('switches compact editor panels without discarding an in-progress edit', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const registry = createComponentRegistry();
  registry.registerBlock({ name: 'TestInspector', component: () => <textarea aria-label="Draft" /> });
  const layout: PuckLayout = {
    version: 1,
    regions: [{ id: 'inspector', blocks: [{ name: 'TestInspector' }] }],
  };
  try {
    act(() => root.render(<App registry={registry} layout={layout} />));
    const shell = host.querySelector('.app-shell');
    const inspector = host.querySelector<HTMLButtonElement>('[aria-controls="editor-inspector"]')!;
    const canvas = host.querySelector<HTMLButtonElement>('[aria-controls="editor-canvas"]')!;
    const draft = host.querySelector<HTMLTextAreaElement>('#editor-inspector textarea')!;
    expect(canvas.getAttribute('aria-pressed')).toBe('true');

    act(() => inspector.click());
    draft.value = 'body: { ready: true }';
    expect(inspector.getAttribute('aria-pressed')).toBe('true');
    expect(shell?.getAttribute('data-compact-panel')).toBe('inspector');

    act(() => canvas.click());
    act(() => inspector.click());
    expect(host.querySelector('#editor-inspector textarea')).toBe(draft);
    expect(draft.value).toBe('body: { ready: true }');

    act(() => root.render(<App registry={registry} layout={{ version: 1, regions: [] }} />));
    expect(shell?.getAttribute('data-compact-panel')).toBe('canvas');
    expect(host.querySelector('[aria-label="Editor panels"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('moves the simulator out of a saved inspector layout and keeps its draft mounted', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const registry = createComponentRegistry();
  registry.registerBlock({ name: 'SimulatorPanel', component: () => <textarea aria-label="Mock state" /> });
  const layout: PuckLayout = {
    version: 1,
    regions: [{ id: 'inspector', blocks: [{ name: 'SimulatorPanel' }] }],
  };
  try {
    act(() => root.render(<App registry={registry} layout={layout} />));
    const shell = host.querySelector('.app-shell');
    const toggle = host.querySelector<HTMLButtonElement>('.simulator-toggle')!;
    const tab = host.querySelector<HTMLButtonElement>('.compact-panels [aria-controls="editor-simulator"]')!;
    const draft = host.querySelector<HTMLTextAreaElement>('#editor-simulator textarea')!;

    expect(host.querySelector('#editor-inspector textarea')).toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    draft.value = '{"message":"hello"}';
    act(() => toggle.click());
    act(() => tab.click());
    expect(shell?.getAttribute('data-compact-panel')).toBe('simulator');
    expect(host.querySelector('#editor-simulator textarea')).toBe(draft);
    expect(draft.value).toBe('{"message":"hello"}');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
