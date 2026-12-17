import { expect, it } from 'vitest';
import { useCatalogStore } from './catalogStore';

it('restores metadata from the remaining source when overlapping plugins are removed', () => {
  const original = useCatalogStore.getState();
  try {
    original.addManifest('closures: [{ name: shared, description: branch }]', 'github:branch');
    original.addManifest('closures: [{ name: shared, description: pinned }]', 'github:pinned');
    expect(useCatalogStore.getState().closuresMeta.shared.description).toBe('pinned');
    original.removeSources(['github:pinned']);
    expect(useCatalogStore.getState().closuresMeta.shared.description).toBe('branch');
    expect(useCatalogStore.getState().closureSources.shared).toBe('github:branch');
    expect(() => original.addManifest('closures: { broken: true }', 'github:branch')).toThrow('arrays');
    expect(useCatalogStore.getState().closuresMeta.shared.description).toBe('branch');
  } finally {
    useCatalogStore.setState(original);
  }
});
