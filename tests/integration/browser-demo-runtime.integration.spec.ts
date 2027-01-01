import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import init, { simulate } from '../../packages/rule-loom-editor/generated/wasm/ruleloom.js';
import type { BrowserSimulationResult } from '../../packages/rule-loom-editor/src/utils/wasmSimulator';

beforeAll(async () => {
  const binary = await readFile(new URL('../../packages/rule-loom-editor/generated/wasm/ruleloom_bg.wasm', import.meta.url));
  await init({ module_or_path: binary });
});

async function run(name: string, state: unknown, flow = name): Promise<BrowserSimulationResult> {
  const yaml = await readFile(new URL(`./configs/browser/${name}.yaml`, import.meta.url), 'utf8');
  return JSON.parse(simulate(yaml, flow, JSON.stringify(state)));
}

describe('Rust browser WASM engine', () => {
  it('classifies the demo fleet and applies a user-supplied latency threshold', async () => {
    const config = await readFile(new URL('../../examples/configs/service-health-triage.yaml', import.meta.url), 'utf8');
    const triage = (state: unknown): BrowserSimulationResult =>
      JSON.parse(simulate(config, 'triage-fleet', JSON.stringify(state)));

    const services = [
      { service: 'checkout', reachable: true, latencyMs: 640 },
      { service: 'payments', reachable: false, latencyMs: null },
      { service: 'search', reachable: false, latencyMs: null, maintenance: true },
      { service: 'catalog', reachable: true, latencyMs: 84 },
    ];
    const baseline = triage({ request: { body: { services } } });
    expect(baseline.error).toBeUndefined();
    expect(baseline.result?.state.response).toMatchObject({
      status: 200,
      body: {
        rows: [
          { Service: 'checkout', Status: 'degraded', Action: 'Queue investigation' },
          { Service: 'payments', Status: 'critical', Action: 'Page on-call' },
          { Service: 'search', Status: 'maintenance', Action: 'Suppress paging' },
          { Service: 'catalog', Status: 'healthy', Action: 'Record check' },
        ],
      },
    });
    expect(triage({ request: { body: { services, thresholdMs: 800 } } }).result?.state.response).toMatchObject({
      body: { rows: expect.arrayContaining([{ Service: 'checkout', Status: 'healthy', 'Latency (ms)': 640, Action: 'Record check' }]) },
    });
  });

  it('rejects an empty health-report batch without returning sample data', async () => {
    const config = await readFile(new URL('../../examples/configs/service-health-triage.yaml', import.meta.url), 'utf8');
    const report: BrowserSimulationResult = JSON.parse(simulate(config, 'triage-fleet', '{}'));
    expect(report.error).toBeUndefined();
    expect(report.result?.state.response).toMatchObject({
      status: 422,
      body: { error: 'Supply a nonempty services array under request.body' },
    });
  });

  it('branches using seeded mock HTTP data and returns trace events', async () => {
    const review = await run('review-order', { request: { body: { total: 125, customer: 'Ada' } } });
    expect(review.error).toBeUndefined();
    expect(review.result?.state.response).toEqual({ status: 202, body: { status: 'review', customer: 'Ada' } });
    expect(review.trace.some((event) => event.kind === 'exit' && event.closure === 'core.respond')).toBe(true);
    expect(review.warnings.join(' ')).toContain('Configured inputs do not start');
    const approved = await run('review-order', { request: { body: { total: 50 } } });
    expect(approved.result?.state.response).toEqual({ status: 200, body: { status: 'approved' } });
  });

  it.each([['gold', 'premium'], ['silver', 'standard'], ['bronze', 'visitor']])(
    'runs structural branch case %s and then continues after the branch',
    async (tier, category) => {
      const report = await run('multi-input-branch', { request: { query: { tier } }, inputId: 'partner' });
      expect(report.error).toBeUndefined();
      expect(report.result?.state.response).toEqual({ status: 200, body: { category, input: 'partner' } });
    },
  );

  it('runs an inline flow closure for each item and preserves numeric values', async () => {
    const report = await run('batch-prices', { input: { items: [{ price: 2 }, { price: 4.5 }] } });
    expect(report.error).toBeUndefined();
    expect(report.result?.state.prices).toEqual([2, 4.5]);
    expect(report.trace.filter((event) => event.kind === 'enter' && event.closure === 'append-price')).toHaveLength(2);
  });

  it('restores the outer item after an inline loop inside nested branches', async () => {
    const report = await run('nested-branches-loops', {
      input: { enabled: true },
      currentItem: { seed: true },
      currentIndex: 9,
    }, 'nested');

    expect(report.error).toBeUndefined();
    expect(report.result?.state).toMatchObject({
      currentItem: { seed: true },
      currentIndex: 9,
      response: {
        body: {
          orders: {
            first: {
              routing: { queue: 'express', enabled: true },
              steps: [{ closure: 'audit-metadata', detail: { source: 'fixture' } }],
            },
            second: { routing: { queue: 'standard', enabled: false } },
          },
          tags: { fragile: { rank: 1, visible: true }, gift: { rank: 2, visible: true } },
          resumed: { first: { kind: 'priority', index: 0 } },
        },
      },
    });
  });

  it('combines native date handling and a declarative response template', async () => {
    const report = await run('date-template', { input: { item: 'label' } });
    expect(report.error).toBeUndefined();
    expect(report.result?.state.response).toEqual({
      status: 201, body: { summary: 'Shipping label', date: '2024-02-29T00:00:00.000Z' },
    });
  });

  it('uses reusable closure arguments and explicitly blocks a native HTTP call', async () => {
    const report = await run('reusable-closures', { request: { query: { name: 'Ada' } } });
    expect(report.error).toBeUndefined();
    expect(report.result?.state.response).toEqual({ status: 200, body: { message: 'Hello Ada' } });
    expect(report.trace.some((event) => event.closure === 'greet' && event.kind === 'exit')).toBe(true);

    const blocked = await run('reusable-closures', {}, 'native-request');
    expect(blocked.error).toContain('Simulation blocked closure "http.request"');
    expect(blocked.trace.map(({ kind, closure }) => [kind, closure])).toEqual([
      ['enter', 'http.request'],
      ['error', 'http.request'],
    ]);
  });

  it('blocks network closures and retains their error trace', async () => {
    const report = await run('blocked-network', {});
    expect(report.error).toContain('Simulation blocked closure "core.runner-call"');
    expect(report.trace.map(({ kind }) => kind)).toEqual(['enter', 'error']);
  });

  it('rejects malformed YAML and native modules without executing them', () => {
    expect(JSON.parse(simulate('flows: [broken', 'unsafe', '{}')).error).toContain('Browser configuration');
    expect(JSON.parse(simulate('closures: [{type: module, name: custom}]', 'unsafe', '{}')).error)
      .toContain('requires a native Rust module port');
  });
});
