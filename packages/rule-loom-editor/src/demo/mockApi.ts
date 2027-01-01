import { JSON_SCHEMA, load } from 'js-yaml';
import type { Release, ReleaseChange, ReleasePreview, Runner } from '../views/operations/api';
import { runBrowserSimulation } from '../utils/wasmSimulator';

type Config = {
  flows?: Runner['flows'];
  closures?: Runner['closures'];
  inputs?: {
    type: string;
    id?: string;
    triggers?: Runner['routes'];
    config?: { jobs?: Runner['scheduler']['jobs'] };
  }[];
};

type Snapshot = { release: Release; config: string; runner: Runner };
type DemoRunner = { live: Snapshot; history: Snapshot[]; preview?: ReleasePreview };

function describeRunner(id: string, config: string, basePath: string): Runner {
  const document = load(config, { schema: JSON_SCHEMA }) as Config | null;
  if (!document || !Array.isArray(document.flows) || !document.flows.length
    || document.flows.some((flow) => typeof flow?.name !== 'string' || !flow.name.trim())) {
    throw new Error('Include at least one named flow in the runner YAML.');
  }
  if (!basePath.startsWith('/') || /[?#]/.test(basePath)) {
    throw new Error('Enter a base path beginning with /.');
  }
  const inputs = document.inputs ?? [];
  return {
    id,
    basePath,
    configPath: '',
    configSource: 'inline',
    flows: document.flows.map(({ name }) => ({ name })),
    closures: (document.closures ?? []).map(({ name, type }) => ({ name, type })),
    routes: inputs.filter(({ type }) => type === 'http').flatMap(({ id: inputId, triggers }) =>
      (triggers ?? []).map(({ method, path, flow }) => ({ method: method ?? 'get', path, flow, inputId }))),
    scheduler: {
      jobs: inputs.filter(({ type }) => type === 'scheduler').flatMap(({ config }) => config?.jobs ?? []),
      states: [],
    },
  };
}

function snapshot(runner: Runner, config: string, id: string = crypto.randomUUID()): Snapshot {
  return {
    runner,
    config,
    release: { id, appliedAt: new Date().toISOString(), basePath: runner.basePath, plugins: [], replayable: true },
  };
}

const fail = (message: string, status: number) => Response.json({ message }, { status });

export function createDemoFetch(seed: string): typeof fetch {
  const first = snapshot(describeRunner('fleet-health', seed, '/'), seed);
  const runners = new Map<string, DemoRunner>([[first.runner.id, { live: first, history: [first] }]]);
  let nextRunner = 1;
  let flowRequests = Promise.resolve();

  function previewChange(id: string, entry: DemoRunner, change: ReleaseChange) {
    if (change.configPath) throw new Error('Server-side files are unavailable in the browser demo. Use inline YAML.');
    const rollback = entry.history.find(({ release }) => release.id === change.rollbackTo);
    if (change.rollbackTo && !rollback) throw new Error('That release is unavailable.');
    const after = rollback?.config ?? change.configContent ?? entry.live.config;
    const afterBasePath = rollback?.runner.basePath ?? change.basePath ?? entry.live.runner.basePath;
    return { after, runner: describeRunner(id, after, afterBasePath) };
  }

  return async (input, init) => {
    const request = new Request(input instanceof Request ? input : new URL(input, window.location.href), init);
    request.signal.throwIfAborted();
    const { origin, pathname } = new URL(request.url);
    const { method } = request;
    if (origin !== window.location.origin) return fail('External requests are unavailable in the browser demo.', 501);

    try {
      if (method === 'GET' && pathname === '/api/auth/session') {
        return Response.json({ admin: false, signedIn: false });
      }

      if (method === 'GET' && pathname === '/api/runners') {
        return Response.json([...runners.values()].map(({ live }) => live.runner));
      }
      if (method === 'POST' && pathname === '/api/runners') {
        const change: ReleaseChange = await request.json();
        if (change.configPath) return fail('Use inline YAML in the browser demo.', 400);
        const id = `example-${++nextRunner}`;
        const config = change.configContent ?? '';
        const live = snapshot(describeRunner(id, config, change.basePath ?? `/${id}`), config);
        runners.set(id, { live, history: [live] });
        return Response.json(live.runner, { status: 201 });
      }

      const match = pathname.match(/^\/api\/runners\/([^/]+)(?:\/(config|health|releases|preview))?$/);
      if (match) {
        const [, encodedId, action] = match;
        const id = decodeURIComponent(encodedId);
        const entry = runners.get(id);
        if (!entry) return fail('Runner was not found.', 404);
        const { live } = entry;

        if (method === 'GET' && action === 'config') return Response.json({ config: live.config, liveConfig: live.config });
        if (method === 'GET' && action === 'health') {
          return Response.json({ status: 'up', scheduler: { jobCount: live.runner.scheduler.jobs.length } });
        }
        if (method === 'GET' && action === 'releases') {
          return Response.json({ active: live.release.id, releases: entry.history.map(({ release }) => release) });
        }
        if (method === 'POST' && action === 'preview') {
          const { after, runner } = previewChange(id, entry, await request.json());
          entry.preview = {
            active: live.release.id,
            candidate: crypto.randomUUID(),
            before: live.config,
            after,
            beforeBasePath: live.runner.basePath,
            afterBasePath: runner.basePath,
            previousPlugins: [],
            plugins: [],
          };
          return Response.json(entry.preview);
        }
        if (method === 'PUT' && !action) {
          const change: ReleaseChange & { expectedRelease?: string; candidate?: string } = await request.json();
          const { after, runner } = previewChange(id, entry, change);
          const { preview } = entry;
          if (!preview || change.expectedRelease !== entry.live.release.id || change.candidate !== preview.candidate
            || preview.active !== entry.live.release.id || preview.after !== after || preview.afterBasePath !== runner.basePath) {
            return fail('The release changed. Review it again before applying.', 409);
          }
          entry.live = snapshot(runner, after, preview.candidate);
          entry.history.unshift(entry.live);
          entry.preview = undefined;
          return Response.json(runner);
        }
        if (method === 'DELETE' && !action) {
          runners.delete(id);
          return new Response(null, { status: 204 });
        }
      }

      if (method === 'POST' && pathname.endsWith('/__ruleloom/run')) {
        const entry = [...runners.values()].find(({ live }) =>
          pathname === `${live.runner.basePath.replace(/\/$/, '')}/__ruleloom/run`);
        if (!entry) return fail('Runner was not found.', 404);
        const { flow, state } = await request.json();
        const config = entry.live.config;
        const execution = flowRequests.then(() => runBrowserSimulation({ config, flow, state: state ?? {} }));
        flowRequests = execution.then(() => undefined, () => undefined);
        const report = await execution;
        if (report.error || !report.result) return fail(report.error ?? 'Flow did not return a result.', 400);
        return Response.json(report.result);
      }

      return fail('This endpoint is unavailable in the browser demo.', 501);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), 400);
    }
  };
}
