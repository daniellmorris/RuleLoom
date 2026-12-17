import { create } from "zustand";
import * as yaml from "js-yaml";
import type { RepoManifest } from "../utils/pluginRepos";

type Manifest = { closures?: any[]; inputs?: any[] };
type SourceTag = string;

export type RepoState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "ready"; manifest: RepoManifest };

interface CatalogState {
  manifests: Map<SourceTag, Manifest>;
  closures: any[];
  inputs: any[];
  closuresMeta: Record<string, any>;
  inputsMeta: Record<string, any>;
  closureSources: Record<string, SourceTag>;
  inputSources: Record<string, SourceTag>;
  availableClosures: string[];
  availableInputs: string[];
  repos: string[];
  repoStates: Record<string, RepoState>;
  selectedPlugins: Record<string, string[]>; // repoUrl -> plugin ids
  setRepos: (repos: string[]) => void;
  setRepoState: (url: string, state: RepoState) => void;
  removeRepo: (url: string) => void;
  setSelectedPlugins: (repoUrl: string, ids: string[]) => void;
  setCatalog: (closures: any[], inputs: any[]) => void;
  addManifest: (manifestRaw: string, source?: SourceTag) => void;
  removeSources: (sources: SourceTag[]) => void;
}

function parseManifest(raw: string): Manifest {
  const document = yaml.load(raw);
  if (Array.isArray(document)) return { closures: document };
  if (!document || typeof document !== "object") throw new Error("Expected plugin metadata in YAML or JSON.");
  const manifest = document as Manifest;
  if ((manifest.closures !== undefined && !Array.isArray(manifest.closures))
      || (manifest.inputs !== undefined && !Array.isArray(manifest.inputs))) {
    throw new Error("Plugin metadata must contain arrays of closures or inputs.");
  }
  return manifest;
}

function catalogEntries(manifests: Map<SourceTag, Manifest>) {
  const closuresMeta = Object.fromEntries([...manifests.values()].flatMap((manifest) =>
    (manifest.closures ?? []).filter((closure) => closure?.name).map((closure) => [closure.name, closure])));
  const inputsMeta = Object.fromEntries([...manifests.values()].flatMap((manifest) =>
    (manifest.inputs ?? []).filter((input) => input?.type).map((input) => [input.type, input])));
  const closureSources = Object.fromEntries([...manifests].flatMap(([source, manifest]) =>
    (manifest.closures ?? []).filter((closure) => closure?.name).map((closure) => [closure.name, source])));
  const inputSources = Object.fromEntries([...manifests].flatMap(([source, manifest]) =>
    (manifest.inputs ?? []).filter((input) => input?.type).map((input) => [input.type, source])));
  return {
    manifests, closuresMeta, inputsMeta, closureSources, inputSources,
    closures: Object.values(closuresMeta), inputs: Object.values(inputsMeta),
    availableClosures: Object.keys(closuresMeta), availableInputs: Object.keys(inputsMeta),
  };
}

export const useCatalogStore = create<CatalogState>((set) => ({
  ...catalogEntries(new Map()),
  repos: [],
  repoStates: {},
  selectedPlugins: {},
  setRepos: (repos) => set((state) => ({ ...state, repos })),
  setRepoState: (url, stateVal) =>
    set((state) => ({
      ...state,
      repoStates: { ...state.repoStates, [url]: stateVal }
    })),
  removeRepo: (url) =>
    set((state) => {
      const { [url]: _ignored, ...rest } = state.repoStates;
      const repos = state.repos.filter((r) => r !== url);
      const { [url]: _selIgnored, ...restSel } = state.selectedPlugins;
      return { ...state, repoStates: rest, repos, selectedPlugins: restSel };
    }),
  setSelectedPlugins: (repoUrl, ids) =>
    set((state) => ({
      ...state,
      selectedPlugins: { ...state.selectedPlugins, [repoUrl]: ids },
    })),
  setCatalog: (closures, inputs) => set((state) => {
    const manifests = new Map<SourceTag, Manifest>();
    const using = (source: SourceTag) => {
      if (!manifests.has(source)) manifests.set(source, { closures: [], inputs: [] });
      return manifests.get(source)!;
    };
    closures.forEach((closure) => using(state.closureSources[closure.name] ?? "unknown").closures!.push(closure));
    inputs.forEach((input) => using(state.inputSources[input.type] ?? "unknown").inputs!.push(input));
    return catalogEntries(manifests);
  }),
  addManifest: (raw, source = "unknown") => set((state) => {
    const manifest = parseManifest(raw);
    const manifests = new Map(state.manifests);
    if (source === "unknown") {
      const previous = manifests.get(source);
      manifest.closures = [...(previous?.closures ?? []), ...(manifest.closures ?? [])];
      manifest.inputs = [...(previous?.inputs ?? []), ...(manifest.inputs ?? [])];
    }
    manifests.set(source, manifest);
    return catalogEntries(manifests);
  }),
  removeSources: (sources) => set((state) => {
    const manifests = new Map(state.manifests);
    sources.forEach((source) => manifests.delete(source));
    return catalogEntries(manifests);
  }),
}));
