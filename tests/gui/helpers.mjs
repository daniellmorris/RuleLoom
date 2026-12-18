import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';

export async function startRunner(t, {
  config = 'tests/integration/configs/orchestrator-empty.yaml',
  env = {},
} = {}) {
  const binary = 'rust-backend/target/debug/rule-loom-backend' + (process.platform === 'win32' ? '.exe' : '');
  const processHandle = spawn(binary, ['orchestrate', config, '0'], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  async function stop() {
    if (!processHandle.pid || processHandle.exitCode !== null || processHandle.signalCode !== null) return;
    const exited = once(processHandle, 'exit', { signal: AbortSignal.timeout(8000) });
    processHandle.kill();
    await exited;
  }
  t.after(stop);
  const reader = createInterface({ input: processHandle.stdout });
  try {
    const [line] = await once(reader, 'line', { signal: AbortSignal.timeout(10_000) });
    const port = line.match(/:(\d+)$/)?.[1];
    assert.ok(port, line);
    return { origin: `http://127.0.0.1:${port}`, stop };
  } finally {
    reader.close();
    processHandle.stdout.resume();
  }
}

export async function openChrome(t, viewport = { width: 1920, height: 1080 }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { page, errors };
}

export async function importYaml(page, source) {
  await page.getByPlaceholder('Paste runner YAML here').fill(source);
  await page.getByRole('button', { name: 'Import Package' }).click();
}

export async function createRunner(page, yaml, mount) {
  await page.getByRole('button', { name: 'Add runner' }).click();
  const modal = page.getByRole('dialog', { name: 'Add runner' });
  await modal.getByRole('textbox', { name: 'Configuration YAML' }).fill(yaml);
  await modal.getByRole('textbox', { name: 'Base path' }).fill(mount);
  await modal.getByRole('button', { name: 'Add runner', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
}

export function adminEnvironment(password) {
  return {
    RULE_LOOM_ADMIN_USERNAME: 'test-admin',
    RULE_LOOM_ADMIN_PASSWORD: password,
    RULE_LOOM_JWT_SECRET: 'gui-test-signing-key-at-least-32-bytes',
  };
}

export async function signInAdmin(page, password) {
  await page.getByRole('heading', { name: 'Sign in to RuleLoom' }).waitFor();
  await page.getByLabel('Username').fill('test-admin');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}
