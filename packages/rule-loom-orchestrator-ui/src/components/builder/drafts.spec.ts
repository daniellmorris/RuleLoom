// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { readDraft, writeDraft, type BuilderDraft } from './drafts';

const getStorage = () => localStorage;
const makeDraft = (): BuilderDraft => ({
  source: '[{"name":"deployed"}]',
  activeFlowId: 'draft-1',
  flowStateMap: {
    'draft-1': {
      id: 'draft-1',
      name: 'My draft',
      description: 'saved locally',
      nodes: [{ id: 'respond', position: { x: 40, y: 60 }, data: { label: 'Respond', typeLabel: 'invoke' } }],
      edges: [],
    },
  },
});

beforeEach(() => localStorage.clear());

describe('runner draft persistence', () => {
  it('restores a snapshot only for its runner and deployed source', () => {
    const draft = makeDraft();
    writeDraft(localStorage, 'runner-a', draft);
    const snapshot = structuredClone(draft);
    draft.flowStateMap['draft-1'].name = 'unsaved edit';

    expect(readDraft(getStorage, 'runner-a', snapshot.source)).toEqual(snapshot);
    expect(readDraft(getStorage, 'runner-b', snapshot.source)).toBeUndefined();
    expect(readDraft(getStorage, 'runner-a', '[{"name":"redeployed"}]')).toBeUndefined();
  });

  it('falls back to deployed flows when storage is unavailable or invalid', () => {
    localStorage.setItem('ruleloom:admin-builder-draft:runner-a', '{"flowStateMap":null}');
    expect(readDraft(getStorage, 'runner-a', '[]')).toBeUndefined();
    expect(readDraft(() => { throw new Error('storage disabled'); }, 'runner-a', '[]')).toBeUndefined();
  });
});
