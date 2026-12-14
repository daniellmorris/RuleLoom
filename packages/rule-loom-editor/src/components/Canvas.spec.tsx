// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import Canvas from './Canvas';
import { useAppStore } from '../state/appStore';
import { useFlowStore } from '../state/flowStore';

it('keeps node deletion shortcuts out of inspector and YAML fields', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const previousApp = useAppStore.getState().app;
  const previousFlow = useFlowStore.getState();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const press = (target: EventTarget, key: string) => act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });

  try {
    useAppStore.getState().loadYaml('flows: [{name: main, steps: [{closure: core.respond, $meta: {id: reply}}]}]');
    useFlowStore.getState().setActiveFlow(0);
    useFlowStore.getState().selectNode('reply');
    act(() => root.render(<><Canvas /><textarea aria-label="Parameters" /><input aria-label="Flow label" /></>));

    press(host.querySelector('textarea')!, 'Backspace');
    press(host.querySelector('input')!, 'Delete');
    expect(useAppStore.getState().app.flows[0].steps).toHaveLength(1);
    expect(useFlowStore.getState().selection.nodeId).toBe('reply');

    press(host.querySelector('[data-canvas]')!, 'Delete');
    expect(useAppStore.getState().app.flows[0].steps).toHaveLength(0);
    expect(useFlowStore.getState().selection.nodeId).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState({ app: previousApp });
    useFlowStore.setState(previousFlow);
    vi.unstubAllGlobals();
  }
});
