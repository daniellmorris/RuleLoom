import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { load } from 'js-yaml';
import { openChrome, startRunner } from './helpers.mjs';

for (const project of [false, true]) {
  test(`opens, saves and deploys ${project ? 'multi-file' : 'single-file'} YAML on the server`, { timeout: 60_000 }, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'ruleloom-server-source-'));
    const volume = join(folder, 'volume');
    await mkdir(join(volume, 'flows'), { recursive: true });
    const root = join(volume, 'main.yaml');
    const fragment = join(volume, 'flows', 'web.yaml');
    const config = join(folder, 'server.yaml');
    const token = 'source-test-token';
    const steps = [{ name: 'show', steps: [{ closure: 'core.respond', parameters: { body: 'before' } }] }];
    const rootYaml = JSON.stringify({
      plugins: [{ source: 'file', path: './plugins/rule-loom-core' }, { source: 'file', path: './plugins/rule-loom-plugin-http' }],
      inputs: [{
        type: 'http', id: 'web',
        ...(project ? {} : { triggers: [{ method: 'GET', path: '/value', flow: 'show' }] }),
      }],
      ...(project ? { files: ['flows/web.yaml'] } : { flows: steps }),
    });
    await writeFile(root, rootYaml);
    if (project) await writeFile(fragment, JSON.stringify({
      flows: steps, httpRoutes: { web: [{ method: 'GET', path: '/value', flow: 'show' }] },
    }));
    await writeFile(config, JSON.stringify({
      auth: { token }, storage: { driver: 'memory' }, sourceFiles: { directory: volume },
      runners: [{ name: 'volume-runner', config: root, basePath: '/live' }],
    }));

    const runner = await startRunner(t, { config, env: { RULE_LOOM_STORAGE_DRIVER: 'memory' } });
    t.after(async () => {
      await runner.stop();
      await rm(folder, { recursive: true, force: true });
    });
    const { page, errors } = await openChrome(t);
    const headers = { Authorization: `Bearer ${token}` };
    const endpoint = runner.origin + '/api/runners/volume-runner/source-files';
    assert.equal((await page.request.get(endpoint)).status(), 401);
    const original = await (await page.request.get(endpoint, { headers })).json();
    const refused = await page.request.put(endpoint, { headers, data: {
      revision: original.revision, files: { '../outside.yaml': 'outside' },
    } });
    assert.equal(refused.status(), 400);

    await page.goto(runner.origin + '/#runners');
    const signIn = page.getByRole('dialog', { name: 'Server access token' });
    await signIn.getByLabel('Server access token').fill(token);
    await signIn.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Open server files' }).click();
    await page.getByText('Server files · volume-runner', { exact: true }).waitFor();
    const save = page.getByRole('button', { name: 'Save server files' });
    assert.equal(await save.isEnabled(), false);
    await page.getByRole('button', { name: 'Fit graph' }).click();
    await page.locator('[data-canvas] [data-node-id]').filter({ has: page.getByText('core.respond', { exact: true }) }).click();
    const inspector = page.locator('#editor-inspector');
    await inspector.getByLabel('body', { exact: true }).fill('"after"');
    await inspector.getByRole('button', { name: 'Apply body' }).click();
    await page.getByRole('status').filter({ hasText: 'Unsaved server file changes' }).waitFor();
    await save.click();
    await page.getByText('Saved 1 server file', { exact: true }).waitFor();
    const changedPath = project ? fragment : root;
    assert.equal(load(await readFile(changedPath, 'utf8')).flows[0].steps[0].parameters.body, 'after');
    if (project) assert.equal(await readFile(root, 'utf8'), rootYaml);
    assert.equal(await (await page.request.get(runner.origin + '/live/value')).text(), 'before');

    const stale = await page.request.put(endpoint, { headers, data: { revision: original.revision, files: original.files } });
    assert.equal(stale.status(), 409);
    const savedYaml = await readFile(changedPath, 'utf8');
    await writeFile(changedPath, savedYaml + '\n# external edit\n');
    await page.getByRole('button', { name: 'Deploy', exact: true }).click();
    const conflict = page.getByRole('dialog', { name: 'Deployment preview' });
    await conflict.getByRole('alert').filter({ hasText: 'Server files changed on disk' }).waitFor();
    await conflict.getByRole('button', { name: 'Cancel', exact: true }).click();
    await writeFile(changedPath, savedYaml);
    await page.getByRole('button', { name: 'Deploy', exact: true }).click();
    const review = page.getByRole('dialog', { name: 'Review runner release' });
    await review.getByText('Validation passed.', { exact: true }).waitFor();
    await review.getByRole('button', { name: 'Apply release' }).click();
    await page.getByRole('status').filter({ hasText: 'Release applied to volume-runner' }).waitFor();
    assert.equal(await (await page.request.get(runner.origin + '/live/value')).text(), 'after');
    assert.equal((await page.request.get(endpoint, { headers })).status(), 200);
    await page.getByRole('button', { name: 'View runners', exact: true }).click();
    await page.getByRole('button', { name: 'Release history', exact: true }).click();
    await page.getByRole('button', { name: 'Preview rollback', exact: true }).click();
    await review.getByRole('button', { name: 'Apply rollback' }).click();
    await page.getByText('Release applied', { exact: true }).waitFor();
    assert.equal(await (await page.request.get(runner.origin + '/live/value')).text(), 'before');
    assert.equal(load(await readFile(changedPath, 'utf8')).flows[0].steps[0].parameters.body, 'after');
    assert.equal((await page.request.get(endpoint, { headers })).status(), 200);
    assert.deepEqual(errors, []);
  });
}
