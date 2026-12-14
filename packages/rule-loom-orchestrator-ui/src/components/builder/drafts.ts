import type { FlowBuilderFlowState } from './FlowBuilder';

type FlowStateMap = Record<string, FlowBuilderFlowState>;

export interface BuilderDraft {
  source: string;
  flowStateMap: FlowStateMap;
  activeFlowId: string;
}

export function readDraft(getStorage: () => Storage, runnerId: string, source: string): BuilderDraft | undefined {
  try {
    const saved = getStorage().getItem(draftKey(runnerId));
    if (!saved) return;
    const draft: BuilderDraft = JSON.parse(saved);
    const active = draft.flowStateMap?.[draft.activeFlowId];
    if (draft.source === source && active && Object.values(draft.flowStateMap).every((flow) =>
      typeof flow?.id === 'string' && typeof flow.name === 'string' &&
      Array.isArray(flow.nodes) && Array.isArray(flow.edges))) return draft;
  } catch {
    // A missing or unreadable draft leaves the runner configuration as the starting point.
  }
}

function draftKey(runnerId: string): string {
  return `ruleloom:admin-builder-draft:${runnerId}`;
}

export function writeDraft(storage: Storage, runnerId: string, draft: BuilderDraft): void {
  storage.setItem(draftKey(runnerId), JSON.stringify(draft));
}
