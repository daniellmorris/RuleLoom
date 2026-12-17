// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import Inspector, { ParamRow } from './Inspector';
import nestedFixture from '../../../../tests/integration/configs/browser/nested-branches-loops.yaml?raw';
import { useAppStore } from '../state/appStore';
import { useFlowStore } from '../state/flowStore';

describe('Inspector parameter fields', () => {
  it('renders declared object parameters as structured JSON instead of string coercion', () => {
    const html = renderToStaticMarkup(
      <ParamRow
        param={{ name: 'headers', type: 'object' }}
        value={{ Authorization: 'Bearer token', Accept: 'application/json' }}
        onValue={vi.fn()}
        onCallToggle={vi.fn()}
        onInitFlowSteps={vi.fn()}
      />,
    );

    expect(html).toContain('aria-label="Apply headers"');
    expect(html).toContain('Authorization');
    expect(html).toContain('application/json');
    expect(html).not.toContain('[object Object]');
  });

  it('uses the structured editor when an object value has incomplete string metadata', () => {
    const html = renderToStaticMarkup(
      <ParamRow
        param={{ name: 'headers', type: 'string' }}
        value={{ 'x-request-id': 'abc-123' }}
        onValue={vi.fn()}
        onCallToggle={vi.fn()}
        onInitFlowSteps={vi.fn()}
      />,
    );

    expect(html).toContain('x-request-id');
    expect(html).not.toContain('[object Object]');
  });
});

describe('typed node parameters', () => {
  const actions = { onValue: vi.fn(), onCallToggle: vi.fn(), onInitFlowSteps: vi.fn() };

  it('shows nested and mixed array values in a structured editor', () => {
    const html = renderToStaticMarkup(<ParamRow {...actions}
      param={{ name: 'messages', type: 'array' }}
      value={[{ role: 'user', content: 'Hello' }, 7, false]}
    />);
    expect(html).toContain('<textarea');
    expect(html).toContain('Hello');
    expect(html).not.toContain('[object Object]');
  });

  it('renders an explicit false choice for boolean fields', () => {
    const html = renderToStaticMarkup(<ParamRow {...actions}
      param={{ name: 'enabled', type: 'boolean' }}
      value={false}
    />);
    expect(html).toContain('<select');
    expect(html).toContain('value="false" selected=""');
  });

  it('does not offer to reset already-connected flow steps', () => {
    const html = renderToStaticMarkup(<ParamRow {...actions}
      param={{ name: 'steps', type: 'flowSteps' }}
      value={[{ closure: 'core.respond' }]}
    />);
    expect(html).toContain('Edit them on the canvas');
    expect(html).not.toContain('init steps');
  });
});

it('preserves structured edits and keeps invalid drafts visible when changing modes', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const initial = { ready: true };
  const changed = vi.fn();

  function Field() {
    const [value, setValue] = useState(initial);
    return <ParamRow
      param={{ name: 'body', type: 'object' }}
      value={value}
      onValue={(next) => { changed(next); setValue(next); }}
      onCallToggle={vi.fn()}
      onInitFlowSteps={vi.fn()}
    />;
  }

  try {
    act(() => root.render(<Field />));
    const textarea = host.querySelector('textarea')!;
    const yamlButton = Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'YAML')!;
    const setTextareaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const edit = (value: string) => act(() => {
      setTextareaValue.call(textarea, value);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    edit('{broken');
    act(() => yamlButton.click());
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(textarea.value).toBe('{broken');
    expect(changed).not.toHaveBeenCalled();

    edit('{"ready":false}');
    act(() => yamlButton.click());
    expect(yamlButton.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('textarea')?.value).toBe('ready: false\n');
    expect(changed).toHaveBeenCalledWith({ ready: false });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('authors a new argument on a reusable YAML closure call', () => {
  const previousApp = useAppStore.getState().app;
  const previousFlow = useFlowStore.getState();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    useAppStore.getState().loadYaml(`
closures:
  - {type: flow, name: greet, steps: [{closure: core.respond}]}
flows:
  - name: Hello
    steps: [{closure: greet, $meta: {id: call}}]
`);
    useFlowStore.getState().setActiveFlow(0);
    useFlowStore.getState().selectNode('call');
    act(() => root.render(<Inspector />));

    const setInput = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const edit = (input: HTMLInputElement, value: string) => act(() => {
      setInput.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const add = host.querySelector<HTMLInputElement>('[aria-label="New parameter name"]')!;
    edit(add, 'customer');
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent === 'Add parameter')!;
    act(() => button.click());
    const label = [...host.querySelectorAll('label')].find((item) => item.textContent === 'customer')!;
    edit(document.getElementById(label.htmlFor) as HTMLInputElement, '${state.input.customer}');

    expect(useAppStore.getState().app.flows[0].steps[0].parameters).toEqual({
      customer: '${state.input.customer}',
    });
    expect(host.textContent).toContain('YAML closure');
    expect(host.textContent).not.toContain('No catalog metadata');
  } finally {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState({ app: previousApp });
    useFlowStore.setState(previousFlow);
    vi.unstubAllGlobals();
  }
});

it('opens a nested loop step and edits a payload with a literal steps field', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const previousApp = useAppStore.getState().app;
  const previousFlow = useFlowStore.getState();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === text)!;

  try {
    useAppStore.getState().loadYaml(nestedFixture);
    useFlowStore.getState().setActiveFlow(0);
    useFlowStore.getState().selectNode('each-tag');
    act(() => root.render(<Inspector />));
    act(() => button('Loop body: core.assign').click());
    expect(useFlowStore.getState().selection.nodeId).toBe('tag');

    act(() => useFlowStore.getState().selectNode('priority'));
    const label = [...host.querySelectorAll('label')].find((entry) => entry.textContent === 'value')!;
    const editor = document.getElementById(label.htmlFor) as HTMLTextAreaElement;
    expect(editor.tagName).toBe('TEXTAREA');
    const value = JSON.parse(editor.value);
    expect(value.steps).toEqual([{ closure: 'audit-metadata', detail: { source: 'fixture' } }]);

    value.routing.queue = 'edited from inspector';
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setValue.call(editor, JSON.stringify(value));
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Apply value"]')!.click());
    expect(useAppStore.getState().toYaml()).toContain('queue: edited from inspector');
  } finally {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState({ app: previousApp });
    useFlowStore.setState(previousFlow);
    vi.unstubAllGlobals();
  }
});

it('explains structured options and writes a selected state reference without applying a draft', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const changed = vi.fn();
  try {
    act(() => root.render(
      <ParamRow
        param={{ name: 'options', type: 'object', children: [
          { name: 'month', type: 'string', enum: ['short', 'long'], description: 'Display a month name.' },
          { name: 'timeZone', type: 'string', skipTemplateResolution: true },
        ] }}
        value={{ extra: 'preserved' }}
        referenceGroups={[{ label: 'Before this step', references: [{ path: 'state.monthStyle', type: 'string' }] }]}
        onValue={changed}
        onCallToggle={vi.fn()}
        onInitFlowSteps={vi.fn()}
      />,
    ));
    expect(host.textContent).toContain('Display a month name.');
    expect(host.querySelector('[aria-label="Use a state value for timeZone"]')).toBeNull();
    const picker = host.querySelector<HTMLSelectElement>('[aria-label="Use a state value for month"]')!;
    act(() => {
      picker.value = 'state.monthStyle';
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(changed).toHaveBeenCalledWith({ extra: 'preserved', month: '${state.monthStyle}' });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
