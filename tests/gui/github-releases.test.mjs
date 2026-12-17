import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { githubCommits, githubPlugin, startGithubFixture } from '../integration/helpers/github-fixture.mjs';
import { createRunner, importYaml, openChrome, startRunner } from './helpers.mjs';

function githubYaml(plugin) {
  return JSON.stringify({
    plugins: [{ source: 'file', path: './plugins/rule-loom-plugin-http' }, plugin],
    inputs: [{ type: 'http', triggers: [{ method: 'get', path: '/version', flow: 'version' }] }],
    flows: [{ name: 'version', steps: [{ closure: 'catalog-greeting' }] }],
  }, null, 2);
}

test('accepts a pinned GitHub plugin and rejects an incorrect digest in Chrome', { timeout: 60_000 }, async (t) => {
  const fixture = await startGithubFixture();
  t.after(() => fixture.close());
  const { origin } = await startRunner(t, { env: fixture.env });
  const { page, errors } = await openChrome(t);
  const valid = githubYaml({ ...githubPlugin, ref: githubCommits.first, integrity: fixture.integrity });
  const invalid = valid.replace(fixture.integrity, 'sha256-' + '0'.repeat(64));
  const run = () => page.getByRole('button', { name: 'Run safely' }).click();

  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.getByRole('textbox', { name: /raw.githubusercontent.com/ }).fill(fixture.origin + '/catalog.yaml');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByText('Fixture GitHub catalog', { exact: true }).waitFor();
  await importYaml(page, valid);
  await page.getByRole('button', { name: 'Simulator', exact: true }).click();
  await run();
  const output = page.locator('.simulator-results pre').filter({ hasText: '"version": "first"' });
  await output.waitFor();
  assert.deepEqual(JSON.parse(await output.textContent()).response.body, { version: 'first' });

  await importYaml(page, invalid);
  await run();
  await page.getByRole('alert').filter({ hasText: 'Integrity mismatch' }).waitFor();
  assert.equal(await output.count(), 0);
  assert.deepEqual(errors, []);
});

test('deploys from the editor, checks target health, and rolls back across restarts', { timeout: 60_000 }, async (t) => {
  const fixture = await startGithubFixture();
  t.after(() => fixture.close());
  const directory = await mkdtemp(join(tmpdir(), 'ruleloom-gui-releases-'));
  const config = join(directory, 'orchestrator.yaml');
  const storage = join(directory, 'workspace');
  const env = { ...fixture.env, RULE_LOOM_STORAGE_DRIVER: 'file', RULE_LOOM_STORAGE_DIR: storage };
  let runner;
  t.after(async () => {
    await runner?.stop();
    await rm(directory, { recursive: true, force: true });
  });
  const token = 'gui-management-test-token';
  await writeFile(config, JSON.stringify({ auth: { token }, storage: { driver: 'file', directory: storage } }));
  const start = () => startRunner(t, { config, env });
  runner = await start();

  const { page, errors } = await openChrome(t);
  const probe = await page.context().newPage();
  async function expectVersion(version) {
    const response = await probe.goto(runner.origin + '/qa/version');
    assert.equal(response?.status(), 200);
    assert.deepEqual(await response.json(), { version });
  }

  const connect = async ({ tryWrongToken = false } = {}) => {
    const dialog = page.getByRole('dialog', { name: 'Server access token' });
    await dialog.waitFor();
    const field = dialog.getByLabel('Server access token');
    const submit = dialog.getByRole('button', { name: 'Continue' });
    if (tryWrongToken) {
      await field.fill('rejected-token');
      await submit.click();
      await dialog.getByRole('alert').filter({ hasText: 'The server rejected that token.' }).waitFor();
    }
    await field.fill(token);
    await submit.click();
    await dialog.waitFor({ state: 'hidden' });
  };
  const yaml = githubYaml(githubPlugin);
  await page.goto(runner.origin);
  assert.equal(await page.title(), 'RuleLoom Editor');
  await page.getByRole('button', { name: 'Runners', exact: true }).click();
  await connect({ tryWrongToken: true });
  await page.getByText('No runners configured yet.', { exact: true }).waitFor();
  await createRunner(page, yaml, '/qa');
  await expectVersion('first');

  const details = page.getByRole('region', { name: 'Runner details' });
  await details.getByRole('status').filter({ hasText: 'Up' }).waitFor();
  const check = page.waitForResponse((response) => response.url().endsWith('/health') && response.status() === 200);
  await details.getByRole('button', { name: 'Check health', exact: true }).click();
  assert.equal((await (await check).json()).status, 'up');
  assert.match(await details.textContent(), /GET.*version/i);

  await page.getByRole('button', { name: 'Editor', exact: true }).click();
  await importYaml(page, yaml.replace('catalog-greeting', 'missing.probe'));
  const preview = page.getByRole('dialog', { name: 'Review runner release' });
  await page.getByRole('button', { name: 'Deploy', exact: true }).click();
  const invalidDraft = page.getByRole('dialog', { name: 'Deployment preview' });
  await invalidDraft.getByRole('alert').filter({ hasText: 'missing.probe' }).waitFor();
  await expectVersion('first');

  await invalidDraft.getByRole('button', { name: 'Cancel', exact: true }).click();
  const configDraft = JSON.parse(yaml);
  configDraft.plugins.push({ source: 'file', path: './plugins/rule-loom-core' });
  configDraft.inputs.push({ type: 'init', triggers: [{ flow: 'init-probe' }] });
  configDraft.flows.push({ name: 'init-probe', steps: [
    { closure: 'http.request', parameters: { url: fixture.origin + '/init-probe' } },
  ] });
  const draft = JSON.stringify({ ...configDraft, metadata: { release: 'approved' } });
  const initCalls = () => fixture.requests.filter((path) => path === '/init-probe').length;
  await importYaml(page, draft);
  fixture.advance();
  await page.getByRole('button', { name: 'Deploy', exact: true }).click();
  await preview.getByText('Validation passed.', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-canvas]').isVisible(), true);
  assert.ok((await preview.textContent()).includes('release: approved'));
  assert.ok((await preview.textContent()).includes(githubCommits.second));
  assert.equal(initCalls(), 0, 'Preview must not run init triggers');
  await preview.getByRole('button', { name: 'Apply release', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Release applied to' }).waitFor();
  await expectVersion('second');
  assert.equal(initCalls(), 1, 'Apply runs init once');
  assert.equal(await page.getByPlaceholder('Paste runner YAML here').inputValue(), draft);

  await runner.stop();
  runner = await start();
  await expectVersion('second');
  await page.goto(runner.origin + '/admin/');
  assert.equal(await page.title(), 'RuleLoom Editor');
  await page.getByRole('heading', { name: 'Runners', exact: true }).waitFor();
  await connect();
  await page.getByRole('region', { name: 'Runner details' }).waitFor();
  await page.getByRole('button', { name: 'Editor', exact: true }).click();
  await page.locator('[data-canvas]').getByText('catalog-greeting', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Runners', exact: true }).click();
  await page.getByRole('button', { name: 'Release history', exact: true }).click();
  await page.getByRole('button', { name: 'Preview rollback', exact: true }).click();
  assert.ok((await preview.getByText(/example\/workflows@feature\/demo/).textContent()).includes(githubCommits.first));
  await preview.getByRole('button', { name: 'Apply rollback', exact: true }).click();
  await page.getByText('Release applied', { exact: true }).waitFor();
  await expectVersion('first');

  await runner.stop();
  runner = await start();
  await expectVersion('first');
  assert.deepEqual(errors, []);
});

test('deploys to the chosen runner without asking for a token on an open server', { timeout: 60_000 }, async (t) => {
  const { origin } = await startRunner(t);
  const { page, errors } = await openChrome(t);
  const yaml = (body) => JSON.stringify({
    plugins: [{ source: 'file', path: './plugins/rule-loom-core' }, { source: 'file', path: './plugins/rule-loom-plugin-http' }],
    inputs: [{ type: 'http', triggers: [{ method: 'get', path: '/version', flow: 'version' }] }],
    flows: [{ name: 'version', steps: [{ closure: 'core.respond', parameters: { body } }] }],
  });
  for (const id of ['first', 'second']) {
    const response = await page.request.post(origin + '/api/runners', {
      data: { id, basePath: '/' + id, configContent: yaml({ version: id }) },
    });
    assert.equal(response.status(), 201, await response.text());
  }

  await page.goto(origin);
  await importYaml(page, yaml({ version: 'updated' }));
  await page.getByRole('button', { name: 'Deploy', exact: true }).click();
  const chooser = page.getByRole('dialog', { name: 'Choose a runner' });
  await chooser.getByLabel('Runner', { exact: true }).selectOption('second');
  assert.equal(await page.getByRole('dialog', { name: 'Server access token' }).count(), 0);
  await chooser.getByRole('button', { name: 'Preview deployment' }).click();
  const review = page.getByRole('dialog', { name: 'Review runner release' });
  await review.getByText('/second', { exact: true }).waitFor();
  await review.getByRole('button', { name: 'Apply release' }).click();
  await page.getByRole('status').filter({ hasText: 'Release applied to second' }).waitFor();
  assert.deepEqual(await (await page.request.get(origin + '/first/version')).json(), { version: 'first' });
  assert.deepEqual(await (await page.request.get(origin + '/second/version')).json(), { version: 'updated' });
  assert.equal(await page.getByRole('dialog', { name: 'Server access token' }).count(), 0);
  assert.deepEqual(errors, []);
});
