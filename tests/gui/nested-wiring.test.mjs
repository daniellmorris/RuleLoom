import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from 'js-yaml';
import { openChrome, startRunner } from './helpers.mjs';

test('authors, rewires, exports and runs both paths of a nested flow in Chrome', { timeout: 60_000 }, async (t) => {
  const { origin } = await startRunner(t);
  const { page, errors } = await openChrome(t, { width: 2560, height: 1440 });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });

  const graph = page.locator('[data-canvas]');
  const inspector = page.locator('.inspector-rail');
  const yaml = page.getByPlaceholder('Paste runner YAML here');
  const fit = () => page.getByRole('button', { name: 'Fit graph' }).click();
  const byLabel = (label) => graph.locator('[data-node-id]').filter({
    has: page.getByText(label, { exact: true }),
  });

  async function visiblePoint(node) {
    return node.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      for (const vertical of [0.25, 0.5, 0.65, 0.85]) {
        for (const horizontal of [0.3, 0.55, 0.1, 0.78]) {
          const x = bounds.x + bounds.width * horizontal;
          const y = bounds.y + bounds.height * vertical;
          if (document.elementFromPoint(x, y)?.closest('[data-node-id]') === element) return { x, y };
        }
      }
      throw new Error(`Node is obscured: ${element.innerText} at ${JSON.stringify(bounds)}`);
    });
  }

  async function drag(from, to) {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.mouse.up();
  }

  async function add(closure, label, x, y) {
    const nodes = byLabel(label);
    const ids = await nodes.evaluateAll((elements) => elements.map((element) => element.dataset.nodeId));
    await page.getByRole('button', { name: new RegExp(`^Add ${closure.replace('.', '\\.')} `) }).click();
    await nodes.nth(ids.length).waitFor();
    const next = await nodes.evaluateAll((elements) => elements.map((element) => element.dataset.nodeId));
    const node = graph.locator(`[data-node-id="${next.find((id) => !ids.includes(id))}"]`);
    await fit();
    const bounds = await graph.boundingBox();
    await drag(await visiblePoint(node), { x: bounds.x + x, y: bounds.y + y });
    return node;
  }

  async function setParameter(node, name, value) {
    await node.click();
    await inspector.getByLabel(name, { exact: true }).fill(
      name === 'target' ? value : JSON.stringify(value),
    );
    if (name !== 'target') await inspector.getByRole('button', { name: `Apply ${name}`, exact: true }).click();
  }

  async function edge(from, to, label) {
    const source = await from.getAttribute('data-node-id');
    const target = await to.getAttribute('data-node-id');
    return graph.locator(`g[data-edge-from="${source}"][data-edge-to="${target}"][data-edge-label="${label}"] path`);
  }

  async function connect(source, portLabel, target, edgeLabel) {
    const port = source.getByTitle(portLabel, { exact: true });
    const bounds = await port.boundingBox();
    assert.ok(bounds, portLabel);
    const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    assert.ok(await port.evaluate((element, pt) => document.elementFromPoint(pt.x, pt.y) === element, point), portLabel);
    await drag(point, await visiblePoint(target));
    await (await edge(source, target, edgeLabel)).waitFor();
  }

  async function disconnect(source, target, label) {
    const line = await edge(source, target, label);
    const point = await line.evaluate((path) => {
      for (const fraction of [0.5, 0.36, 0.62, 0.22, 0.78]) {
        const { x, y } = path.getPointAtLength(path.getTotalLength() * fraction).matrixTransform(path.getScreenCTM());
        if (document.elementFromPoint(x, y) === path) return { x, y };
      }
      throw new Error('Connection is obscured');
    });
    await page.mouse.click(point.x, point.y);
    await line.waitFor({ state: 'detached' });
  }

  assert.equal(await graph.locator('[data-node-id]').count(), 1);
  const start = byLabel('START');
  const outer = await add('core.branch', 'Branch', 400, 300);
  const condition = await add('core.truthy', 'core.truthy', 800, 180);
  const loop = await add('core.for-each', 'core.for-each', 850, 470);
  const inner = await add('core.branch', 'Branch', 950, 360);
  const check = await add('core.truthy', 'core.truthy', 1240, 140);
  const innerLoop = await add('core.for-each', 'core.for-each', 1210, 410);
  const item = await add('core.assign', 'core.assign', 1560, 440);
  const fallback = await add('core.respond', 'core.respond', 1050, 790);
  const matching = await add('core.respond', 'core.respond', 1570, 790);

  await setParameter(condition, 'value', '${state.input.match}');
  await setParameter(check, 'value', false);
  await setParameter(loop, 'collection', [{ id: 'order' }]);
  await setParameter(innerLoop, 'collection', [{ score: 4 }, { score: 9 }]);
  await setParameter(item, 'target', 'rows.${state.currentIndex}');
  await setParameter(item, 'value', { score: '${state.currentItem.score}', checked: true });
  await setParameter(fallback, 'body', { path: 'fallback' });
  await setParameter(matching, 'body', { path: 'matching', rows: '${state.rows}' });
  for (const branch of [outer, inner]) {
    await branch.click();
    await inspector.getByRole('button', { name: '+ add', exact: true }).click();
  }

  // Separate the ports so each wire uses browser hit testing.
  const bounds = await graph.boundingBox();
  for (const [node, x, y] of [
    [start, 70, 160], [outer, 380, 160], [condition, 680, 70], [loop, 685, 370],
    [inner, 1000, 370], [check, 1300, 105], [innerLoop, 1300, 475], [item, 1600, 475],
    [fallback, 530, 720], [matching, 890, 850],
  ]) await drag(await visiblePoint(node), { x: bounds.x + x, y: bounds.y + y });
  await fit();

  await connect(start, 'next (next)', outer, 'next');
  await connect(outer, 'Case 1 when (dynamic)', condition, 'cases[0].when');
  await connect(outer, 'Case 1 then (dynamic)', loop, 'cases[0].then');
  await connect(outer, 'Otherwise (dynamic)', fallback, 'otherwise');
  await connect(loop, 'steps (dynamic)', inner, 'steps');
  await connect(inner, 'Case 1 when (dynamic)', check, 'cases[0].when');
  await connect(inner, 'Case 1 then (dynamic)', innerLoop, 'cases[0].then');
  await connect(innerLoop, 'steps (dynamic)', item, 'steps');
  await connect(loop, 'next (next)', matching, 'next');

  await connect(inner, 'Otherwise (dynamic)', innerLoop, 'otherwise');
  await (await edge(inner, innerLoop, 'cases[0].then')).waitFor({ state: 'detached' });
  await disconnect(inner, innerLoop, 'otherwise');
  await connect(inner, 'Otherwise (dynamic)', innerLoop, 'otherwise');
  await disconnect(outer, fallback, 'otherwise');
  await connect(outer, 'Otherwise (dynamic)', fallback, 'otherwise');

  await page.getByRole('button', { name: 'Export Package' }).click();
  const exported = load(await yaml.inputValue());
  const entry = exported.flows[0];
  assert.deepEqual(entry.$meta.disconnected, []);
  const nested = entry.steps[0].parameters.cases[0].then[0].parameters.steps[0].parameters;
  assert.deepEqual(nested.cases[0].then, []);
  assert.equal(nested.otherwise[0].parameters.steps[0].closure, 'core.assign');
  await page.getByRole('button', { name: 'Import Package' }).click();
  await page.getByText('Imported YAML', { exact: true }).waitFor();

  await page.getByRole('button', { name: 'Simulator', exact: true }).click();
  const simulator = page.getByRole('region', { name: 'Browser simulator' });
  async function run(match) {
    await simulator.getByLabel('Initial state (JSON)').fill(JSON.stringify({ input: { match }, rows: [] }));
    await simulator.getByRole('button', { name: 'Run safely' }).click();
    const state = await simulator.locator('.simulator-results pre').first().textContent();
    return JSON.parse(state).response.body;
  }

  assert.deepEqual(await run(true), { path: 'matching', rows: [{ score: 4, checked: true }, { score: 9, checked: true }] });
  assert.deepEqual(await run(false), { path: 'fallback' });
  assert.deepEqual(errors, []);
});
