import React, { useState } from "react";
import { useAppStore } from "../state/appStore";
import { useCatalogStore } from "../state/catalogStore";
import { validateApp } from "../utils/validation";
import { assembleProject, projectWriter } from '../utils/runnerProject';
import { canLinkFolder, importProjectFolder, linkProjectFolder, saveProjectFolder, type OpenProjectFolder } from '../utils/projectFolder';
import type { ComponentRegistry } from "../utils/componentRegistry";

type OpenProject = OpenProjectFolder & {
  revision: number;
  write: ReturnType<typeof projectWriter>;
  baseline: Map<string, string>;
};

const ImportExport: React.FC<{ registry?: ComponentRegistry }> = ({ registry }) => {
  const app = useAppStore((s) => s.app);
  const loadYaml = useAppStore((s) => s.loadYaml);
  const revision = useAppStore((s) => s.documentRevision);
  const [folder, setFolder] = useState<OpenProject>();
  const [selectedFile, setSelectedFile] = useState('');
  const [busy, setBusy] = useState(false);
  const folderInput = React.useRef<HTMLInputElement | null>(null);
  const activeProject = folder?.revision === revision ? folder : undefined;
  const projectFiles = React.useMemo(() => activeProject?.write(app), [activeProject, app]);
  const toYaml = useAppStore((s) => s.toYaml);
  const closuresMeta = useCatalogStore((s) => s.closuresMeta);
  const inputsMeta = useCatalogStore((s) => s.inputsMeta);
  const [text, setText] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const pluginValidators = React.useMemo(() => registry?.extensions("validator").map((entry) => entry.value) ?? [], [registry]);
  const transformers = React.useMemo(() => registry?.extensions("transformer").map((entry) => entry.value) ?? [], [registry]);
  const validation = React.useMemo(() => validateApp(app, { closuresMeta, inputsMeta }, pluginValidators), [app, closuresMeta, inputsMeta, pluginValidators]);
  const validationErrorCount = validation.issues.filter((issue) => issue.severity === "error").length;

  const openProject = async (select: () => Promise<OpenProjectFolder>) => {
    setBusy(true);
    const revisionAtOpen = useAppStore.getState().documentRevision;
    try {
      const opened = await select();
      const project = assembleProject(opened.root, opened.texts);
      if (useAppStore.getState().documentRevision !== revisionAtOpen) {
        throw new Error('The editor document changed while the folder was opening. Open the folder again.');
      }
      loadYaml(project.yaml);
      const state = useAppStore.getState();
      const write = projectWriter(project, state.app);
      setFolder({ ...opened, revision: state.documentRevision, write, baseline: write(state.app) });
      setSelectedFile(opened.root);
      setMessage(`Opened ${project.files.length + 1} project files`);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        setMessage(`Open failed: ${(error as Error).message}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const saveProject = async () => {
    if (!activeProject?.handles || !projectFiles) return;
    const changed = new Map([...projectFiles].filter(([file, content]) => activeProject.baseline.get(file) !== content));
    setBusy(true);
    try {
      assembleProject(activeProject.root, projectFiles);
      await saveProjectFolder(activeProject.handles, activeProject.texts, changed);
      setFolder({ ...activeProject, baseline: projectFiles });
      setMessage(changed.size ? `Saved ${changed.size} project file${changed.size === 1 ? '' : 's'}` : 'No project changes to save');
    } catch (error) {
      setMessage(`Save failed: ${(error as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const downloadFile = () => {
    const value = projectFiles?.get(selectedFile);
    if (value === undefined) return;
    const url = URL.createObjectURL(new Blob([value], { type: 'application/yaml' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = selectedFile.split('/').pop()!;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const doImport = () => {
    try {
      const nextText = applyBeforeImport(text, transformers);
      loadYaml(nextText);
      setMessage("Imported YAML");
    } catch (err) {
      setMessage(`Import failed: ${(err as Error).message}`);
    }
  };

  const doExport = () => {
    try {
      const y = applyBeforeExport(toYaml(), transformers, { app, validation });
      setText(y);
      setMessage(validationErrorCount > 0 ? `Exported with ${validationErrorCount} validation issue${validationErrorCount === 1 ? "" : "s"}` : "Exported YAML");
    } catch (err) {
      setMessage(`Export failed: ${(err as Error).message}`);
    }
  };

  return (
    <div className="panel stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h3 style={{ margin: 0 }}>Import / Export</h3>
        {message && <span className="badge">{message}</span>}
      </div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        {canLinkFolder() && (
          <button className="button secondary" disabled={busy} onClick={() => void openProject(linkProjectFolder)}>
            Open project folder
          </button>
        )}
        <button className="button secondary" disabled={busy} onClick={() => folderInput.current?.click()}>
          Import project folder
        </button>
        <input
          ref={(input) => {
            folderInput.current = input;
            input?.setAttribute('webkitdirectory', '');
          }}
          type="file"
          aria-label="Project folder files"
          hidden
          onChange={(event) => {
            const files = event.currentTarget.files;
            if (!files?.length) return;
            void openProject(() => importProjectFolder(files));
            event.currentTarget.value = '';
          }}
        />
      </div>
      {projectFiles && (
        <div className="stack">
          <label className="stack">
            Project file
            <select className="input" aria-label="Project file" value={selectedFile} onChange={(event) => setSelectedFile(event.target.value)}>
              {[...projectFiles.keys()].map((file) => <option key={file}>{file}</option>)}
            </select>
          </label>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            {activeProject?.handles && <button className="button" disabled={busy} onClick={() => void saveProject()}>Save project files</button>}
            <button className="button secondary" disabled={busy} onClick={downloadFile}>Download selected file</button>
          </div>
          <details>
            <summary>Preview selected YAML</summary>
            <textarea className="input" aria-label="Selected project YAML" rows={8} readOnly value={projectFiles.get(selectedFile) ?? ''} />
          </details>
        </div>
      )}
      <div className="row">
        <button className="button" onClick={doExport}>Export Package</button>
        <button className="button secondary" disabled={busy} onClick={doImport}>Import Package</button>
      </div>
      {validationErrorCount > 0 && (
        <div className="validation-summary">
          Export warning: {validationErrorCount} validation issue{validationErrorCount === 1 ? "" : "s"} found.
        </div>
      )}
      <textarea
        style={{ minHeight: 220, width: "100%", background: "rgba(255,255,255,0.04)", border: "1px solid var(--panel-border)", color: "var(--text)", borderRadius: 12, padding: 10, fontFamily: "ui-monospace", fontSize: 13 }}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Paste runner YAML here"
      />
      <p style={{ color: "var(--muted)", fontSize: 12 }}>YAML mirrors runner config plus optional $meta on steps/disconnected.</p>
    </div>
  );
};

export default ImportExport;

export function applyBeforeImport(text: string, transformers: any[]): string {
  return transformers.reduce((current, transformer) => {
    const fn = typeof transformer === "function" ? transformer : transformer?.beforeImport;
    const result = fn?.(current);
    return typeof result === "string" ? result : current;
  }, text);
}

export function applyBeforeExport(text: string, transformers: any[], context: Record<string, any>): string {
  return transformers.reduce((current, transformer) => {
    const fn = typeof transformer === "function" ? transformer : transformer?.beforeExport;
    const result = fn?.(current, context);
    return typeof result === "string" ? result : current;
  }, text);
}
