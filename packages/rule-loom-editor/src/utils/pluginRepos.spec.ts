import { describe, expect, it } from 'vitest';
import { githubMetadataUrl, parseRepoManifest } from './pluginRepos';

describe('GitHub repository entries', () => {
  it('resolves editor metadata separately from a slash ref and a declarative YAML entry', () => {
    const parsed = parseRepoManifest(`
plugins:
  - id: reusable
    manifest: ./editor.yaml
    github: { repo: sample/project, ref: feature/demo, path: plugins/shared.yaml }
`, 'https://example.test/catalog.yaml');
    const entry = parsed.plugins[0];
    expect(entry.manifestUrl).toBe('https://example.test/editor.yaml');
    expect(githubMetadataUrl(entry.github!)).toBe('https://raw.githubusercontent.com/sample/project/feature%2Fdemo/plugins/shared.yaml');
  });

  it('rejects a malformed archive checksum in the catalog', () => {
    expect(() => parseRepoManifest(`
plugins:
  - id: reusable
    manifest: ./editor.yaml
    github: { repo: sample/project, ref: main, integrity: sha256-too-short }
`, 'https://example.test/catalog.yaml')).toThrow('invalid GitHub integrity digest');
  });
});
