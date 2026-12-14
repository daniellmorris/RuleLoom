import { describe, expect, it } from 'vitest';
import { createsCycle, draftSimulationConfig } from './simulationDraft';
import type { FlowBuilderFlowState } from './FlowBuilder';

const savedConfig = JSON.stringify({
  plugins: [{ source: 'file', path: './plugins/rule-loom-core' }],
  flows: [{ name: 'original', steps: [
    { closure: 'core.respond', when: { closure: 'core.truthy', parameters: { value: true } }, parameters: { body: 'deployed' } },
    { type: 'branch', cases: [], otherwise: [{ closure: 'core.log' }] },
  ] }],
});
const draft: FlowBuilderFlowState = {
  id: 'original', name: 'preview', nodes: [
    { id: 'step-0', position: { x: 1, y: 1 }, data: { label: 'Respond', typeLabel: 'invoke', closure: 'core.respond',
      when: 'core.truthy', parameters: '{body: draft}' } },
    { id: 'step-1', position: { x: 2, y: 2 }, data: { label: 'Branch', typeLabel: 'branch' } },
  ],
  edges: [{ id: 'edge', source: 'step-0', target: 'step-1' }],
};

describe('admin WASM draft configuration', () => {
  it('uses edited parameters and preserves unedited conditions and branch bodies', () => {
    const simulated = JSON.parse(draftSimulationConfig(savedConfig, draft));
    expect(simulated.flows).toEqual([{ name: 'preview', steps: [
      { closure: 'core.respond', when: { closure: 'core.truthy', parameters: { value: true } }, parameters: { body: 'draft' } },
      { type: 'branch', cases: [], otherwise: [{ closure: 'core.log' }] },
    ] }]);
    expect(simulated.plugins).toEqual(JSON.parse(savedConfig).plugins);
  });

  it.each([false, true])('simulates edited cases for a saved branch with explicit closure %s', (explicit) => {
    const source = JSON.parse(savedConfig);
    const definition = { cases: [], otherwise: [{ closure: 'core.log' }] };
    source.flows[0].steps[1] = explicit
      ? { closure: 'core.branch', parameters: definition, assign: 'result' }
      : { ...definition, type: 'branch' };
    const next = { ...draft, nodes: [
      draft.nodes[0],
      { ...draft.nodes[1], data: { ...draft.nodes[1].data, assign: 'updated', parameters: 'cases: []\notherwise: [{closure: core.respond}]' } },
    ] };
    const step = JSON.parse(draftSimulationConfig(JSON.stringify(source), next)).flows[0].steps[1];
    expect(explicit ? step.parameters.otherwise : step.otherwise).toEqual([{ closure: 'core.respond' }]);
    if (explicit) expect(step.assign).toBe('updated');
    else expect(step.type).toBe('branch');
  });

  it('detects connections that would loop back to the source', () => {
    expect(createsCycle(draft.edges, 'step-1', 'step-0')).toBe(true);
    expect(createsCycle(draft.edges, 'step-1', 'step-1')).toBe(true);
    expect(createsCycle(draft.edges, 'step-1', 'step-2')).toBe(false);
  });

  it('rejects disconnected drafts and incomplete new branches', () => {
    expect(() => draftSimulationConfig(savedConfig, { ...draft, edges: [] })).toThrow('one sequence');
    expect(() => draftSimulationConfig(savedConfig, {
      id: 'draft-1', name: 'new', nodes: [draft.nodes[1]], edges: [],
    })).toThrow('Define this branch with a cases array');
  });
});
