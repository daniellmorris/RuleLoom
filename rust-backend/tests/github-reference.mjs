import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { dump } from 'js-yaml';

const exec = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), 'ruleloom-github-'));
const first = 'a'.repeat(40);
const second = 'b'.repeat(40);
const native = 'c'.repeat(40);
const list = 'd'.repeat(40);
let current = first;
let offline = false;
let brokenArchive = false;
let downloads = 0;
const assets = new Map();
const server = createServer((req, res) => {
  if (req.url.startsWith('/api.github.com/')) {
    if (offline) return res.writeHead(503).end();
    assert.equal(req.url, '/api.github.com/repos/example/probe/commits/feature%2Fdemo');
    return res.end(JSON.stringify({ sha: current }));
  }
  const prefix = '/codeload.github.com/example/probe/tar.gz/';
  assert.ok(req.url.startsWith(prefix), req.url);
  downloads++;
  const reference = decodeURIComponent(req.url.slice(prefix.length));
  const bytes = brokenArchive ? Buffer.from('invalid archive') : assets.get(reference === 'feature/demo' ? current : reference);
  if (!bytes) return res.writeHead(404).end();
  res.end(bytes);
});

async function makeArchive(id, files) {
  const root = join(directory, id);
  const wrapper = join(root, 'checkout');
  await mkdir(join(wrapper, 'plugins'), { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(join(wrapper, name), content);
  const output = join(root, 'plugin.tgz');
  await exec('tar', ['-czf', output, '-C', root, 'checkout']);
  const bytes = await readFile(output);
  assets.set(id, bytes);
  return `sha256-${createHash('sha256').update(bytes).digest('hex')}`;
}
const definition = (value) => ({ name: 'from-github', type: 'template', template: 'set-state', target: 'result', value });

try {
  const integrity = await makeArchive(first, { 'plugins/demo.yaml': dump({ closures: [definition('first')] }) });
  await makeArchive(second, { 'plugins/demo.yaml': dump({ closures: [definition('second')] }) });
  await makeArchive(list, { 'plugins/demo.yaml': dump([definition('list')]) });
  await makeArchive(native, {
    'ruleloom.manifest.yaml': dump({ version: 1, name: 'rule-loom-core', closures: [
      { name: 'core.truthy', signature: { parameters: [{ name: 'value', type: 'any', required: true }] } },
    ] }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  {
    const home = join(directory, 'runtime');
    await mkdir(home);
    const config = join(home, 'runner.yaml');
    const env = { ...process.env, RULELOOM_PLUGIN_CACHE_DIR: join(home, 'cache'),
      RULELOOM_GITHUB_API_URL: `${endpoint}/api.github.com`, RULELOOM_GITHUB_ARCHIVE_URL: `${endpoint}/codeload.github.com` };
    const binary = process.argv[2];
    const args = ['run', config, 'probe'];
    async function run(reference, expected, options = {}) {
      const { sha, callable = 'from-github', entry = 'plugins/demo.yaml' } = options;
      await writeFile(config, dump({
        plugins: [{ source: 'github', repo: 'example/probe', ref: reference, path: entry, ...(sha ? { integrity: sha } : {}) }],
        flows: [{ name: 'probe', steps: [{ closure: callable, ...(callable === 'core.truthy' ? { parameters: { value: true } } : {}) }] }],
      }));
      if (expected instanceof RegExp) {
        await assert.rejects(exec(binary, args, { env, timeout: 15_000 }), (error) => expected.test(error.stderr));
        return;
      }
      const { stdout } = await exec(binary, args, { env, timeout: 15_000 });
      const result = JSON.parse(stdout.trim().split('\n').at(-1));
      assert.equal(result.lastResult, expected);
    }

    current = first;
    await run('feature/demo', 'first');
    let before = downloads;
    await run('feature/demo', 'first');
    assert.equal(downloads, before, `Runtime redownloaded an unchanged ref`);
    current = second;
    await run('feature/demo', 'second');
    current = first;
    brokenArchive = true;
    await run('feature/demo', /archive|gzip|tar/i);
    brokenArchive = false;
    offline = true;
    await run('feature/demo', 'second');
    offline = false;

    await run(first, /Integrity mismatch/, { sha: `sha256-${'0'.repeat(64)}` });
    await run(first, 'first', { sha: integrity });
    before = downloads;
    await run(first, 'first', { sha: integrity });
    assert.equal(downloads, before, `Runtime redownloaded a pinned commit`);
    await run(first, /Integrity mismatch/, { sha: `sha256-${'0'.repeat(64)}` });
    await run(first, 'first', { sha: integrity });
    await run(list, 'list');
    await run(native, true, { callable: 'core.truthy', entry: '.' });
  }
} finally {
  server.close();
  await rm(directory, { recursive: true, force: true });
}
