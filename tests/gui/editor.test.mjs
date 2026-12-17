import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { load } from 'js-yaml';
import { importYaml, openChrome, startRunner } from './helpers.mjs';

test('edits nested object inputs in the inspector and preserves them after reimport', { timeout: 60_000 }, async (t) => {
  const { origin } = await startRunner(t);
  const { page, errors } = await openChrome(t, { width: 2560, height: 1440 });
  const source = await readFile(new URL('../integration/configs/browser/nested-branches-loops.yaml', import.meta.url), 'utf8');
  const inspector = page.locator('.inspector-rail');
  const field = (name) => inspector.getByLabel(name, { exact: true });
  const select = (id) => page.locator(`[data-node-id="${id}"]`).click();
  const fit = () => page.getByRole('button', { name: 'Fit graph' }).click();

  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  assert.equal(await page.title(), 'RuleLoom Editor');
  await page.locator('header.topbar').getByText('RuleLoom Editor', { exact: true }).waitFor();
  await importYaml(page, source);
  await page.getByText('Imported YAML', { exact: true }).waitFor();
  await fit();

  await select('priority');
  const payload = JSON.parse(await field('value').inputValue());
  assert.deepEqual(payload.steps, [{ closure: 'audit-metadata', detail: { source: 'fixture' } }]);
  await field('value').locator('..').getByRole('button', { name: 'YAML', exact: true }).click();
  await field('value').fill('routing: {queue: overnight, enabled: true}\nsteps: [{closure: audit-metadata, detail: {source: fixture}}]');
  await inspector.getByRole('button', { name: 'Apply value', exact: true }).click();

  await select('each-tag');
  await inspector.getByRole('button', { name: 'Loop body: core.assign', exact: true }).click();
  await field('value').locator('..').getByRole('button', { name: 'TREE', exact: true }).click();
  await field('visible').selectOption('false');

  await page.getByRole('button', { name: 'Export Package' }).click();
  const exported = await page.getByPlaceholder('Paste runner YAML here').inputValue();
  const branch = load(exported).flows[0].steps[0].cases[0].then[0].parameters.steps[0];
  const [priority, loop] = branch.parameters.cases[0].then;
  assert.equal(priority.parameters.value.routing.queue, 'overnight');
  assert.deepEqual(priority.parameters.value.steps, payload.steps);
  assert.equal(loop.parameters.steps[0].parameters.value.visible, false);

  await importYaml(page, exported);
  await fit();
  await select('priority');
  assert.equal(JSON.parse(await field('value').inputValue()).routing.queue, 'overnight');
  await select('tag');
  assert.equal(JSON.parse(await field('value').inputValue()).visible, false);
  await page.getByRole('button', { name: 'Simulator', exact: true }).click();
  const simulator = page.getByRole('region', { name: 'Browser simulator' });
  await simulator.getByLabel('Initial state (JSON)').fill('{"input":{"enabled":true}}');
  await simulator.getByRole('button', { name: 'Run safely' }).click();
  const state = JSON.parse(await simulator.locator('.simulator-results pre').first().textContent());
  assert.equal(state.response.body.orders.first.routing.queue, 'overnight');
  assert.deepEqual(state.response.body.tags, { fragile: { rank: 1, visible: false }, gift: { rank: 2, visible: false } });
  assert.deepEqual(errors, []);
});

test('failed YAML imports preserve the open flow and selected node', { timeout: 60_000 }, async (t) => {
  const { origin } = await startRunner(t);
  const { page, errors } = await openChrome(t);
  const original = {
    flows: [{ name: 'initial', steps: [] }, { name: 'selected', steps: [
      { closure: 'core.respond', $meta: { id: 'reply' }, parameters: { body: { preserved: true } } },
    ] }],
  };
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await importYaml(page, JSON.stringify(original));
  await page.getByRole('combobox', { name: 'Active flow', exact: true }).selectOption({ label: 'selected' });
  await page.getByRole('button', { name: 'Fit graph' }).click();
  const node = page.locator('[data-node-id="reply"]');
  await node.click();

  for (const [source, message] of [
    ['flows: [broken', /Import failed:/],
    ['flows: &recursive [*recursive]', /Import failed: Recursive YAML aliases/],
  ]) {
    await importYaml(page, source);
    await page.getByText(message).waitFor();
    assert.equal(await page.getByRole('combobox', { name: 'Active flow', exact: true }).inputValue(), '1');
    assert.match(await node.getAttribute('class'), /\bselected\b/);
    assert.deepEqual(JSON.parse(await page.locator('.inspector-rail').getByLabel('body', { exact: true }).inputValue()), { preserved: true });
  }

  await page.getByRole('button', { name: 'Export Package' }).click();
  const exported = load(await page.getByPlaceholder('Paste runner YAML here').inputValue());
  assert.deepEqual(exported.flows[1].steps[0].parameters.body, { preserved: true });
  assert.deepEqual(errors, []);
});

test('discovers date fields from mock state and a simulation trace, then saves and reuses the date result', { timeout: 60_000 }, async (t) => {
  const { origin } = await startRunner(t);
  const { page, errors } = await openChrome(t);
  const inspector = page.locator('.inspector-rail');
  const field = (name) => inspector.getByLabel(name, { exact: true });
  const simulator = page.getByRole('region', { name: 'Browser simulator' });
  const run = () => simulator.getByRole('button', { name: 'Run safely' }).click();
  const state = simulator.locator('.simulator-results pre').first();
  const source = {
    version: 1,
    plugins: [{ source: 'file', path: './plugins/rule-loom-core' }],
    flows: [{ name: 'format-order', steps: [
      { closure: 'core.assign', $meta: { id: 'set-ship-date' }, parameters: { target: 'shipDate', value: '2026-12-15T15:30:00Z' } },
      { closure: 'core.date-format', $meta: { id: 'format-date' } },
      { closure: 'core.respond', $meta: { id: 'respond' }, parameters: { status: 200 } },
    ] }],
  };

  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await importYaml(page, JSON.stringify(source));
  await page.getByRole('button', { name: 'Fit graph' }).click();
  await page.locator('[data-node-id="format-date"]').click();
  await inspector.getByText('Formats a date as text', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Simulator', exact: true }).click();
  await simulator.getByLabel('Initial state (JSON)').fill('{"input":{"orders":[{"date.created":"2026-12-14T15:30:00Z"}]}}');
  await field('Use a state value for date').selectOption('state.input.orders[0]["date.created"]');
  assert.equal(await field('date').inputValue(), '${state.input.orders[0]["date.created"]}');
  await field('month').selectOption('long');
  await field('year').selectOption('numeric');
  await field('day').selectOption('numeric');
  await field('Time zone override').fill('UTC');
  await field('Save result to state').fill('formattedDate');
  await run();
  await state.filter({ hasText: 'December 14, 2026' }).waitFor();
  const picker = field('Use a state value for date');
  await picker.locator('optgroup[label="Before this step in the last simulation"] option[value="state.shipDate"]').waitFor({ state: 'attached' });
  assert.equal(await picker.locator('option[value="state.formattedDate"]').count(), 0);
  await picker.selectOption('state.shipDate');

  await page.locator('[data-node-id="respond"]').click();
  await field('Use a state value for body').selectOption('state.formattedDate');
  await page.getByRole('button', { name: 'Export Package' }).click();
  const exported = await page.getByPlaceholder('Paste runner YAML here').inputValue();
  const [, date, respond] = load(exported).flows[0].steps;
  assert.equal(date.parameters.date, '${state.shipDate}');
  assert.equal(date.assign, 'formattedDate');
  assert.deepEqual(date.parameters.options, { month: 'long', year: 'numeric', day: 'numeric', timeZone: 'UTC' });
  assert.equal(respond.parameters.body, '${state.formattedDate}');

  await importYaml(page, exported);
  await run();
  await state.filter({ hasText: /"body":\s*"December 15, 2026"/ }).waitFor();
  assert.deepEqual(errors, []);
});

test('switches to the simulator and opens the traced node on a narrow screen', { timeout: 60_000 }, async (t) => {
  const { origin } = await startRunner(t);
  const { page, errors } = await openChrome(t, { width: 390, height: 844 });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const panels = page.getByRole('navigation', { name: 'Editor panels' });
  await panels.getByRole('button', { name: 'Tools' }).click();
  await importYaml(page, JSON.stringify({
    plugins: [{ source: 'file', path: './plugins/rule-loom-core' }],
    flows: [{ name: 'example', steps: [
      { closure: 'core.respond', $meta: { id: 'reply' }, parameters: { body: '${state.input.message}' } },
    ] }],
  }));
  await page.getByText('Imported YAML', { exact: true }).waitFor();
  await panels.getByRole('button', { name: 'Simulator' }).click();
  const simulator = page.getByRole('region', { name: 'Browser simulator' });
  const initialState = simulator.getByLabel('Initial state (JSON)');
  await initialState.fill('{"input":{"message":"hello"}}');
  await simulator.getByRole('button', { name: 'Run safely' }).click();
  await simulator.locator('.simulator-results pre').filter({ hasText: 'hello' }).waitFor();
  await simulator.getByRole('button', { name: 'core.respond', exact: true }).first().click();
  assert.equal(await panels.getByRole('button', { name: 'Inspector' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#editor-inspector').getByLabel('body', { exact: true }).inputValue(), '"${state.input.message}"');

  await panels.getByRole('button', { name: 'Simulator' }).click();
  assert.equal(await initialState.inputValue(), '{"input":{"message":"hello"}}');
  await simulator.locator('.simulator-results pre').filter({ hasText: 'hello' }).waitFor();
  assert.deepEqual(errors, []);
});

test('deletes one of two new init triggers and opens Simulator from the desktop toolbar', { timeout: 60_000 }, async (t) => {
  const { origin } = await startRunner(t);
  const { page, errors } = await openChrome(t, { width: 1440, height: 900 });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await importYaml(page, JSON.stringify({
    plugins: [{ source: 'file', path: './plugins/rule-loom-core' }],
    flows: [{ name: 'start-here', steps: [] }],
  }));
  const addInit = page.getByRole('button', { name: /Add init instance/ });
  await addInit.click();
  await addInit.click();
  await page.getByRole('button', { name: 'Fit graph' }).click();
  const graph = page.locator('[data-canvas]');
  const node = (label) => graph.locator('[data-node-id]').filter({ has: page.getByText(label, { exact: true }) });
  await node('init:init-2').click();
  await page.locator('#editor-inspector').getByRole('button', { name: 'Delete trigger', exact: true }).click();
  await node('init:init-2').waitFor({ state: 'detached' });
  await node('init:init-1').waitFor();

  const exportInputs = async () => {
    await page.getByRole('button', { name: 'Export Package' }).click();
    return load(await page.getByPlaceholder('Paste runner YAML here').inputValue()).inputs;
  };
  assert.deepEqual((await exportInputs()).map((instance) => instance.id), ['init-1']);
  await node('init:init-1').getByTitle('Delete trigger').click();
  await node('init:init-1').waitFor({ state: 'detached' });
  assert.deepEqual(await exportInputs(), []);

  const simulatorButton = page.locator('header.topbar').getByRole('button', { name: 'Simulator', exact: true });
  assert.equal(await simulatorButton.getAttribute('aria-expanded'), 'false');
  await simulatorButton.click();
  await page.getByRole('region', { name: 'Browser simulator' }).waitFor();
  assert.deepEqual(errors, []);
});

test('imports a project folder, simulates a flow from a fragment, and edits that file', { timeout: 60_000 }, async (t) => {
  const { origin } = await startRunner(t);
  const { page, errors } = await openChrome(t);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const folder = new URL('../integration/configs/multi-yaml/', import.meta.url);
  await page.locator('input[webkitdirectory]').setInputFiles(decodeURIComponent(folder.pathname));
  await page.getByText('Opened 3 project files', { exact: true }).waitFor();
  await page.getByRole('combobox', { name: 'Active flow' }).selectOption({ label: 'alerts' });
  await page.getByRole('button', { name: 'Fit graph' }).click();
  await page.locator('[data-node-id]').filter({ has: page.getByText('core.respond', { exact: true }) }).click();
  const inspector = page.locator('#editor-inspector');
  const body = inspector.getByLabel('body', { exact: true });
  await body.fill('"revised alert"');
  await inspector.getByRole('button', { name: 'Apply body' }).click();

  await page.getByLabel('Project file', { exact: true }).selectOption('flows/alerts.yaml');
  await page.getByText('Preview selected YAML', { exact: true }).click();
  const yaml = load(await page.getByLabel('Selected project YAML').inputValue());
  assert.equal(yaml.flows[0].steps[0].parameters.body, 'revised alert');
  assert.deepEqual(Object.keys(yaml.httpRoutes), ['web', 'private']);
  await page.getByRole('button', { name: 'Simulator', exact: true }).click();
  const simulator = page.getByRole('region', { name: 'Browser simulator' });
  await simulator.getByLabel('Flow', { exact: true }).selectOption('alerts');
  await simulator.getByRole('button', { name: 'Run safely' }).click();
  await simulator.locator('.simulator-results pre').filter({ hasText: 'revised alert' }).waitFor();
  assert.deepEqual(errors, []);
});

test('saves only changed YAML files through a linked project folder', { timeout: 60_000 }, async (t) => {
  const { origin } = await startRunner(t);
  const { page, errors } = await openChrome(t);
  const paths = ['runner.yaml', 'flows/lights.yaml', 'flows/alerts.yaml'];
  const initial = Object.fromEntries(await Promise.all(paths.map(async (path) => [
    path, await readFile(new URL(`../integration/configs/multi-yaml/${path}`, import.meta.url), 'utf8'),
  ])));
  await page.addInitScript((contents) => {
    const writes = [];
    const directory = (prefix = '') => ({
      async getDirectoryHandle(name) { return directory(prefix + name + '/'); },
      async getFileHandle(name) {
        const path = prefix + name;
        if (!(path in contents)) throw new DOMException('Missing file', 'NotFoundError');
        return {
          async getFile() { return new File([contents[path]], name); },
          async createWritable() {
            let draft;
            return {
              async write(text) { draft = text; },
              async close() { contents[path] = draft; writes.push(path); },
              async abort() {},
            };
          },
        };
      },
    });
    window.showDirectoryPicker = async () => directory();
    window.projectTest = { contents, writes };
  }, initial);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Open project folder', exact: true }).click();
  await page.getByText('Opened 3 project files', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Fit graph' }).click();
  await page.locator('[data-node-id]').filter({ has: page.getByText('core.respond', { exact: true }) }).click();
  const inspector = page.locator('#editor-inspector');
  await inspector.getByLabel('body', { exact: true }).fill('"updated lights"');
  await inspector.getByRole('button', { name: 'Apply body' }).click();
  await page.getByRole('button', { name: 'Save project files' }).click();
  await page.getByText('Saved 1 project file', { exact: true }).waitFor();
  const saved = await page.evaluate(() => window.projectTest);
  assert.deepEqual(saved.writes, ['flows/lights.yaml']);
  assert.equal(saved.contents['runner.yaml'], initial['runner.yaml']);
  assert.equal(saved.contents['flows/alerts.yaml'], initial['flows/alerts.yaml']);
  assert.equal(load(saved.contents['flows/lights.yaml']).flows[0].steps[0].parameters.body, 'updated lights');
  assert.deepEqual(errors, []);
});
