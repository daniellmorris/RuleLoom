import { describe, expect, it } from 'vitest';
import { behaviorDiff, releaseDiff } from './releaseDiff';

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

describe('behavior diff', () => {
  it('ignores layout metadata while preserving payload metadata', () => {
    const before = 'flows: [{name: main, steps: [{closure: core.respond, parameters: {body: {$meta: old}}}]}]';
    const after = 'flows: [{name: main, steps: [{$meta: {x: 100}, closure: core.respond, parameters: {body: {$meta: new}}}]}]';
    const diff = behaviorDiff(before, after);
    expect(diff).toMatch(/^- +\$meta: old$/m);
    expect(diff).toMatch(/^\+ +\$meta: new$/m);
    expect(diff).not.toContain('x: 100');
    expect(behaviorDiff(before, after.replace('$meta: new', '$meta: old'))).toBe('');
  });
});
