// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import PluginLibrary from './PluginLibrary';
import { useAppStore } from '../state/appStore';
import { useCatalogStore } from '../state/catalogStore';

it('loads bundled metadata from imported specifications and removes it when deselected', async () => {
  const initialCatalog = useCatalogStore.getState();
  const initialApp = useAppStore.getState().app;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn());
  try {
    useAppStore.getState().loadYaml(`
plugins:
  - {source: file, path: ./plugins/rule-loom-core}
  - {source: file, path: plugins/rule-loom-plugin-http/ruleloom.manifest.yaml}
  - {source: config, path: ./shared.yaml}
flows: [{name: Demo, steps: []}]
`);
    await act(async () => root.render(<PluginLibrary />));
    expect(useCatalogStore.getState().availableClosures).toContain('http.request');
    expect(useCatalogStore.getState().availableInputs).toContain('http');
    const toggle = [...host.querySelectorAll('button')].find((button) => button.textContent?.includes('2 selected'))!;
    await act(async () => toggle.click());
    const http = [...host.querySelectorAll('label')].find((label) => label.textContent?.includes('HTTP Input & Closures'))!;
    expect(http.querySelector('input')?.checked).toBe(true);
    await act(async () => http.querySelector('input')!.click());
    expect(useCatalogStore.getState().availableClosures).not.toContain('http.request');
    expect(useAppStore.getState().app.plugins).toEqual([
      { source: 'file', path: './plugins/rule-loom-core' },
      { source: 'config', path: './shared.yaml' },
    ]);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    useCatalogStore.setState(initialCatalog);
    useAppStore.setState({ app: initialApp });
    vi.unstubAllGlobals();
  }
});

it('exports explicit GitHub refs and integrity, then refreshes the selected metadata', async () => {
  const initialCatalog = useCatalogStore.getState();
  const initialApp = useAppStore.getState().app;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const catalogUrl = 'https://fixtures.example/catalog.yaml';
  const metadataUrl = 'https://fixtures.example/closures.yaml';
  const integrity = `sha256-${'a'.repeat(64)}`;
  let metadata = '- { name: old-greeting, type: template }';
  const fetchMock = vi.fn(async (url: string) => {
    if (url === catalogUrl) return new Response(`
plugins:
  - id: remote
    name: GitHub greeting
    manifest: ./closures.yaml
    github:
      repo: example/workflows
      ref: feature/demo
      path: plugins/shared.yaml
      integrity: ${integrity}
`);
    if (url === metadataUrl) return new Response(metadata);
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fetchMock);
  try {
    useAppStore.getState().loadYaml('flows: [{name: Demo, steps: []}]');
    useCatalogStore.getState().setRepos([catalogUrl]);
    await act(async () => root.render(<PluginLibrary />));
    const catalog = [...host.querySelectorAll('div')].find((element) => element.textContent === catalogUrl)!.parentElement!.parentElement!.parentElement!;
    const button = (contains: string) => [...catalog.querySelectorAll('button')]
      .find((element) => element.textContent?.includes(contains))!;
    await act(async () => button('Choose selected').click());
    const option = catalog.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    await act(async () => option.click());

    expect(useAppStore.getState().app.plugins).toEqual([
      { source: 'github', repo: 'example/workflows', ref: 'feature/demo', path: 'plugins/shared.yaml', integrity, name: 'GitHub greeting' },
    ]);
    expect(useCatalogStore.getState().availableClosures).toContain('old-greeting');
    expect(fetchMock.mock.calls.every(([url]) => url === catalogUrl || url === metadataUrl)).toBe(true);

    metadata = '- { name: new-greeting, type: template }';
    await act(async () => button('Refresh').click());
    expect(useCatalogStore.getState().availableClosures).toContain('new-greeting');
    expect(useCatalogStore.getState().availableClosures).not.toContain('old-greeting');
    expect(useAppStore.getState().toYaml()).toContain(integrity);

    await act(async () => useAppStore.getState().loadYaml('flows: [{name: Replaced, steps: []}]'));
    expect(useCatalogStore.getState().availableClosures).not.toContain('new-greeting');
    expect(useAppStore.getState().app.plugins).toEqual([]);
  } finally {
    act(() => root.unmount());
    host.remove();
    useCatalogStore.setState(initialCatalog);
    useAppStore.setState({ app: initialApp });
    vi.unstubAllGlobals();
  }
});
