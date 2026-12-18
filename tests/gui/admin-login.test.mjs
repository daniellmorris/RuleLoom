import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { openChrome, startRunner } from './helpers.mjs';

test('admin login protects runner management and survives reload', async (t) => {
  const username = 'test-admin';
  const password = 'only-used-in-browser-tests';
  const signingKey = 'local-test-signing-key-for-admin-jwt';
  const { origin } = await startRunner(t, {
    env: {
      RULE_LOOM_ADMIN_USERNAME: username,
      RULE_LOOM_ADMIN_PASSWORD: password,
      RULE_LOOM_JWT_SECRET: signingKey,
    },
  });
  const request = (path, init) => fetch(origin + path, init);
  assert.equal((await request('/api/runners')).status, 401);
  assert.equal((await request('/__ruleloom/health')).status, 200);

  const { page, errors } = await openChrome(t);
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Sign in to RuleLoom' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Runners', exact: true }).count(), 0);
  const dialog = page.getByRole('main');
  await dialog.getByLabel('Username').fill(username);
  await dialog.getByLabel('Password').fill('wrong-password');
  await dialog.getByRole('button', { name: 'Sign in', exact: true }).click();
  await dialog.getByRole('alert').filter({ hasText: 'Invalid username or password.' }).waitFor();
  await dialog.getByLabel('Password').fill(password);
  await dialog.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Runners', exact: true }).click();
  await page.getByText('No runners configured yet.', { exact: true }).waitFor();

  const cookie = (await page.context().cookies()).find(({ name }) => name === '__Host-ruleloom-session');
  assert.ok(cookie?.httpOnly && cookie.secure);
  assert.equal(cookie.sameSite, 'Strict');
  assert.equal((await request('/api/runners', {
    headers: { Authorization: `Bearer ${cookie.value}` },
  })).status, 200);
  const [header, payload, signature] = cookie.value.split('.');
  const damaged = signature.slice(0, -2);
  assert.equal((await request('/api/runners', {
    headers: { Authorization: `Bearer ${header}.${payload}.${damaged}` },
  })).status, 401);

  const expiredPayload = Buffer.from(JSON.stringify({ sub: username, exp: 1 })).toString('base64url');
  const expired = `${header}.${expiredPayload}`;
  const mac = createHmac('sha256', signingKey).update(expired).digest('base64url');
  assert.equal((await request('/api/runners', {
    headers: { Authorization: `Bearer ${expired}.${mac}` },
  })).status, 401);

  const mutation = await request('/api/runners', {
    method: 'POST',
    headers: { Cookie: `${cookie.name}=${cookie.value}`, 'Sec-Fetch-Site': 'same-site' },
    body: '{}',
  });
  assert.equal(mutation.status, 401);

  await page.reload();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('heading', { name: 'Sign in to RuleLoom' }).waitFor();
  assert.equal((await page.request.get(origin + '/api/runners')).status(), 401);
  assert.deepEqual(errors, []);
});
