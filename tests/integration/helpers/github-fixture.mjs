import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { dump } from 'js-yaml';

const exec = promisify(execFile);
export const githubCommits = { first: 'a'.repeat(40), second: 'b'.repeat(40) };
export const githubPlugin = { source: 'github', repo: 'example/workflows', ref: 'feature/demo', path: 'plugins/shared.yaml' };

export async function startGithubFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'ruleloom-github-workflow-'));
  const versions = new Map();
  for (const [version, commit] of Object.entries(githubCommits)) {
    const checkout = join(directory, commit, 'checkout');
    const entry = dump([{ type: 'template', template: 'respond', name: 'catalog-greeting', body: { version } }]);
    await mkdir(join(checkout, 'plugins'), { recursive: true });
    await writeFile(join(checkout, githubPlugin.path), entry);
    const archivePath = join(directory, commit, 'archive.tgz');
    await exec('git', ['init', '-q'], { cwd: checkout });
    await exec('git', ['add', 'plugins/shared.yaml'], { cwd: checkout });
    await exec('git', ['-c', 'user.name=RuleLoom Fixture', '-c', 'user.email=fixture@example.test',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', version], { cwd: checkout });
    await exec('git', ['archive', '--format=tar.gz', '--prefix=checkout/', `--output=${archivePath}`, 'HEAD'], { cwd: checkout });
    const archive = await readFile(archivePath);
    const integrity = `sha256-${createHash('sha256').update(archive).digest('hex')}`;
    versions.set(commit, { archive, entry, integrity });
  }
  let current = githubCommits.first;
  const requests = [];
  const server = createServer((request, response) => {
    const path = request.url;
    requests.push(path);
    response.setHeader('Access-Control-Allow-Origin', '*');
    if (path === '/catalog.yaml') {
      response.setHeader('content-type', 'text/yaml');
      return response.end(dump({
        version: 1,
        repo: { name: 'Fixture GitHub catalog' },
        plugins: [
          { id: 'moving', name: 'Moving YAML closure', manifest: './moving.yaml', github: githubPlugin },
          { id: 'pinned', name: 'Pinned YAML closure', manifest: './pinned.yaml',
            github: { ...githubPlugin, ref: githubCommits.first, integrity: versions.get(githubCommits.first).integrity } },
        ],
      }));
    }
    if (path === '/moving.yaml' || path === '/pinned.yaml') {
      response.setHeader('content-type', 'text/yaml');
      return response.end(versions.get(path === '/moving.yaml' ? current : githubCommits.first).entry);
    }
    if (path === '/init-probe') {
      response.setHeader('content-type', 'application/json');
      return response.end(JSON.stringify({ ok: true }));
    }
    if (path === '/advance') {
      current = githubCommits.second;
      return response.end('Fixture ref advanced');
    }
    if (path === '/github-api/repos/example/workflows/commits/feature%2Fdemo') {
      response.setHeader('content-type', 'application/json');
      return response.end(JSON.stringify({ sha: current }));
    }
    const prefix = '/github-archives/example/workflows/tar.gz/';
    if (path?.startsWith(prefix)) {
      const ref = decodeURIComponent(path.slice(prefix.length));
      const match = versions.get(ref === githubPlugin.ref ? current : ref);
      if (match) return response.end(match.archive);
    }
    return response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    requests,
    integrity: versions.get(githubCommits.first).integrity,
    advance: () => { current = githubCommits.second; },
    env: {
      RULELOOM_GITHUB_API_URL: `${origin}/github-api`,
      RULELOOM_GITHUB_ARCHIVE_URL: `${origin}/github-archives`,
      RULELOOM_PLUGIN_CACHE_DIR: join(directory, 'cache'),
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
