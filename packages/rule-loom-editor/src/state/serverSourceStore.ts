import { create } from 'zustand';
import { load } from 'js-yaml';
import { useAppStore, type AppState } from './appStore';
import { assembleProject, projectWriter } from '../utils/runnerProject';
import { managementRequest, ManagementRequestError, runnerPath } from '../views/operations/api';

type SourceResponse = { root: string; revision: string; files: Record<string, string> };
type Source = {
  id: string;
  path: string;
  root: string;
  documentRevision: number;
  revision: string;
  write: (app: AppState) => Map<string, string>;
  baseline: Map<string, string>;
  diskFiles: Map<string, string>;
  conflict?: SourceResponse;
  checkConflict: (error: unknown) => Promise<boolean>;
  reload: () => void;
  savedYaml: string;
  save: (files: Map<string, string>, draftYaml: string) => Promise<number>;
};

export const useServerSourceStore = create<{ source?: Source }>(() => ({}));

export function readRunnerSource(id: string, token: string): Promise<SourceResponse> {
  return managementRequest(runnerPath(id, 'source-files'), token);
}

export function sourceFileTexts(response: SourceResponse): Map<string, string> {
  return new Map(Object.entries(response.files).map(([name, text]) => [name || response.root, text]));
}

export function openRunnerSource(id: string, path: string, token: string, response: SourceResponse): void {
  const texts = sourceFileTexts(response);
  const rootText = response.files[''];
  const header = load(rootText) as { files?: unknown };
  const project = header?.files === undefined ? undefined : assembleProject(response.root, texts);
  useAppStore.getState().loadYaml(project?.yaml ?? rootText);
  const state = useAppStore.getState();
  const write = project ? projectWriter(project, state.app) : () => new Map([[response.root, useAppStore.getState().toYaml()]]);
  const source: Source = {
    id, path, root: response.root, documentRevision: state.documentRevision,
    revision: response.revision, write, baseline: write(state.app), savedYaml: state.toYaml(),
    diskFiles: texts,
    checkConflict: async (error) => {
      if (!(error instanceof ManagementRequestError) || error.status !== 409) return false;
      const active = useServerSourceStore.getState().source;
      if (!active || active.documentRevision !== useAppStore.getState().documentRevision) return false;
      const latest = await readRunnerSource(id, token);
      if (latest.revision === active.revision || useServerSourceStore.getState().source !== active) return false;
      useServerSourceStore.setState({ source: { ...active, conflict: latest } });
      return true;
    },
    reload: () => {
      const active = useServerSourceStore.getState().source;
      if (active?.conflict && active.documentRevision === useAppStore.getState().documentRevision) {
        openRunnerSource(id, path, token, active.conflict);
      }
    },
    save: async (files, draftYaml) => {
      const active = useServerSourceStore.getState().source;
      if (!active || active.documentRevision !== state.documentRevision) throw new Error('Reopen the runner files before saving.');
      const changed = [...files].filter(([file, content]) => active.baseline.get(file) !== content);
      if (!changed.length) return 0;
      const result = await managementRequest<SourceResponse>(runnerPath(id, 'source-files'), token, {
        method: 'PUT',
        body: JSON.stringify({
          revision: active.revision,
          files: Object.fromEntries(changed.map(([file, content]) => [file === response.root ? '' : file, content])),
        }),
      }).catch(async (error: unknown) => {
        await active.checkConflict(error);
        throw error;
      });
      if (useServerSourceStore.getState().source === active) {
        useServerSourceStore.setState({ source: { ...active, revision: result.revision, diskFiles: sourceFileTexts(result), conflict: undefined, baseline: files, savedYaml: draftYaml } });
      }
      return changed.length;
    },
  };
  useServerSourceStore.setState({ source });
}
