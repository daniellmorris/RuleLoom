import { describe, expect, it } from 'vitest';
import { releaseDiff } from './releaseDiff';

describe('release YAML diff', () => {
  it('shows changed lines and context', () => {
    expect(releaseDiff('version: 1\nvalue: old\nend: true', 'version: 1\nvalue: new\nend: true')).toBe(
      '  version: 1\n- value: old\n+ value: new\n  end: true',
    );
  });

  it('handles appends and no-op YAML changes', () => {
    expect(releaseDiff('a', 'a\nb')).toBe('  a\n+ b');
    expect(releaseDiff('a\n', 'a\n')).toBe('');
  });
});
