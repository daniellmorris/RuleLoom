import { expect, it } from 'vitest';
import { mockStateReferences, stateReferences, stepStateReferences } from './stateReferences';

it('discovers usable references to objects, array entries, and scalar values', () => {
  expect(mockStateReferences('{"input":{"items":[{"date":"2026-12-14"}],"a.b":1,"constructor":2}}')).toEqual([
    { path: 'state.input', type: 'object' },
    { path: 'state.input.items', type: 'array' },
    { path: 'state.input.items[0]', type: 'object' },
    { path: 'state.input.items[0].date', type: 'string' },
    { path: 'state.input["a.b"]', type: 'number' },
  ]);
  expect(mockStateReferences('{broken')).toEqual([]);
  expect(mockStateReferences('[1]')).toEqual([]);
  expect(stateReferences(Object.fromEntries(Array.from({ length: 200 }, (_, index) => [index, null])))).toHaveLength(150);
});

it('uses the latest matching step entry, without downstream or unrelated state', () => {
  const enter = { kind: 'enter', flow: 'orders', step: 'format', timestamp: 0 } as const;
  expect(stepStateReferences([
    { ...enter, stateReferences: [{ path: 'state.firstIteration', type: 'boolean' }] },
    { ...enter, stateReferences: [{ path: 'state.date', type: 'string' }] },
    { ...enter, flow: 'elsewhere', stateReferences: [{ path: 'state.otherFlow', type: 'boolean' }] },
    { ...enter, step: 'later', stateReferences: [{ path: 'state.downstream', type: 'boolean' }] },
    { ...enter, kind: 'exit', stateReferences: [{ path: 'state.afterwards', type: 'boolean' }] },
  ], 'orders', 'format')).toEqual([{ path: 'state.date', type: 'string' }]);
});
