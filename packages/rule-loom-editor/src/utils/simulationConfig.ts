import { load, JSON_SCHEMA } from 'js-yaml';
import type { BrowserSimulationRequest } from './wasmSimulator';

type Plugin = { source?: string; repo?: string; ref?: string; path?: string; integrity?: string };

export async function prepareBrowserSimulation(request: BrowserSimulationRequest, requestFetch = fetch) {
  const document = load(request.config, { schema: JSON_SCHEMA }) as { plugins?: Plugin[]; closures?: unknown[] } | null;
  if (!Array.isArray(document?.plugins)) return request;
  const github = document.plugins.filter((plugin) =>
    plugin?.source === 'github' && typeof plugin.path === 'string'
      && /\.ya?ml$/.test(plugin.path) && !/(?:^|\/)ruleloom\.manifest\.yaml$/.test(plugin.path));
  if (!github.length) return request;
  const groups: unknown[][] = [];
  const seen = new Set<string>();
  for (const plugin of github) {
    const { repo, ref, path, integrity } = plugin;
    const spec = JSON.stringify({ repo, ref, path, integrity });
    if (seen.has(spec)) continue;
    seen.add(spec);
    const response = await requestFetch(`${request.apiBase ?? '/api'}/simulation/github-plugin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: spec,
      signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(result?.closures)) {
      throw new Error(result?.message ?? 'Could not load GitHub YAML plugin. Check that the Rust orchestrator is available.');
    }
    groups.push(result.closures);
  }
  return {
    ...request,
    config: JSON.stringify({
      ...document,
      plugins: document.plugins.filter((plugin) => !github.includes(plugin)),
      closures: [...groups.flat(), ...(document.closures ?? [])],
    }),
  };
}
