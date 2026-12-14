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

test('previews and applies a runner release, then rolls it back across restarts', { timeout: 60_000 }, async (t) => {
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
  await writeFile(config, JSON.stringify({ storage: { driver: 'file', directory: storage } }));
  const start = () => startRunner(t, { config, env });
  runner = await start();

  const { page, errors } = await openChrome(t);
  const probe = await page.context().newPage();
  async function expectVersion(version) {
    const response = await probe.goto(runner.origin + '/qa/version');
    assert.equal(response?.status(), 200);
    assert.deepEqual(await response.json(), { version });
  }

  const yaml = githubYaml(githubPlugin);
  await page.goto(runner.origin + '/admin/');
  await createRunner(page, yaml, '/qa');
  await expectVersion('first');
  const runnerName = (await page.getByRole('heading', { level: 4 }).textContent()).trim();

  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit Runner' });
  const editor = edit.getByRole('textbox', { name: 'Configuration YAML' });
  const previewButton = edit.getByRole('button', { name: 'Preview changes' });
  const preview = page.getByRole('dialog', { name: 'Review runner release' });
  await editor.fill(yaml.replace('catalog-greeting', 'missing.probe'));
  await previewButton.click();
  await page.getByRole('alert').filter({ hasText: 'missing.probe' }).waitFor();
  await expectVersion('first');

  await editor.fill(yaml + '\n# approved change\n');
  fixture.advance();
  await previewButton.click();
  await preview.getByText('Validation passed.', { exact: true }).waitFor();
  assert.ok((await preview.textContent()).includes('+ # approved change'));
  assert.ok((await preview.textContent()).includes(githubCommits.second));
  await preview.getByRole('button', { name: 'Apply release', exact: true }).click();
  await page.getByText('Release applied', { exact: true }).waitFor();
  await expectVersion('second');

  await runner.stop();
  runner = await start();
  await expectVersion('second');
  await page.goto(runner.origin + '/admin/');
  await page.getByText(runnerName, { exact: true }).click();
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
