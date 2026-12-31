import React, { useEffect, useMemo, useState, useRef } from "react";
import { useCatalogStore, type RepoState } from "../state/catalogStore";
import { githubMetadataUrl, parseRepoManifest, type GithubPluginSpec, type RepoManifest, type RepoPluginEntry } from "../utils/pluginRepos";
import { useAppStore } from "../state/appStore";

import bundledCatalog from "../../../../ruleloom.plugins.yaml?raw";

const CORE_REPO_URL = "/ruleloom.plugins.yaml";
const bundledManifests = import.meta.glob<string>("../../../../plugins/*/ruleloom.manifest.yaml", {
  eager: true, query: "?raw", import: "default",
});

function bundledManifest(url: string): { path: string; text: string } | undefined {
  const parsed = new URL(url);
  if (parsed.origin !== window.location.origin) return;
  const text = bundledManifests[`../../../..${parsed.pathname}`];
  if (!text) return;
  return { text, path: `.${parsed.pathname.slice(0, -"/ruleloom.manifest.yaml".length)}` };
}

function pluginSpec(repoUrl: string, { manifestUrl, name, github, githubRelease, native }: RepoPluginEntry) {
  if (repoUrl === CORE_REPO_URL) {
    const plugin = bundledManifest(manifestUrl);
    if (plugin) return { source: "file", path: plugin.path };
  }
  if (native) return { source: "native", name: native };
  return githubRelease ?? github ?? deriveGithubSpec(manifestUrl, name);
}

function pluginSpecKey(spec: { source: string; path?: string; repo?: string; ref?: string; tag?: string; name?: string }) {
  if (spec.source === "file" && spec.path) {
    const path = spec.path.replace(/^\.\//, "").replace(/\/+$/, "").replace(/\/ruleloom\.manifest\.yaml$/, "");
    return `file:${path}`;
  }
  if ((spec.source === "npm" || spec.source === "store") && spec.name
    && bundledManifests[`../../../../plugins/${spec.name}/ruleloom.manifest.yaml`]) {
    return `file:plugins/${spec.name}`;
  }
  if (spec.source === "github") return `github:${spec.repo}@${spec.ref}:${spec.path ?? ""}`;
  if (spec.source === 'native' && spec.name) return `native:${spec.name}`;
  if (spec.source === 'github-release' && spec.repo && spec.tag && spec.name) {
    return `github-release:${spec.repo}@${spec.tag}:${spec.name}`;
  }
  return undefined;
}

function deriveGithubSpec(manifestUrl: string, name?: string) {
  try {
    const u = new URL(manifestUrl);
    if (u.hostname !== "raw.githubusercontent.com") return null;
    const parts = u.pathname.split("/").filter(Boolean); // owner/repo/ref/...
    if (parts.length < 3) return null;
    const [owner, repo, ref, ...rest] = parts;
    const path = (rest[rest.length - 1] === "ruleloom.manifest.yaml" ? rest.slice(0, -1) : rest).map(decodeURIComponent).join("/") || undefined;
    return { source: "github" as const, repo: `${owner}/${repo}`, ref: decodeURIComponent(ref), path, name };
  } catch {
    return null;
  }
}

function repoId(url: string, manifest?: RepoManifest) {
  const explicit = manifest?.repoName?.trim();
  if (explicit) return explicit;
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname}`.replace(/\/+$/, "");
  } catch {
    return url;
  }
}

const PluginLibrary: React.FC = () => {
  const addManifest = useCatalogStore((s) => s.addManifest);
  const removeSources = useCatalogStore((s) => s.removeSources);
  const repos = useCatalogStore((s) => s.repos);
  const repoStates = useCatalogStore((s) => s.repoStates);
  const setRepos = useCatalogStore((s) => s.setRepos);
  const setRepoState = useCatalogStore((s) => s.setRepoState);
  const removeRepoInStore = useCatalogStore((s) => s.removeRepo);
  const selectedPlugins = useCatalogStore((s) => s.selectedPlugins);
  const setSelectedPlugins = useCatalogStore((s) => s.setSelectedPlugins);
  const setPlugins = useAppStore((s) => s.setPlugins);
  const appPlugins = useAppStore((s) => s.app.plugins);
  const [openRepo, setOpenRepo] = useState<string | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const loadedGithubSources = useRef(new Map<string, string>());
  const [metadataErrors, setMetadataErrors] = useState<Record<string, string>>({});
  const [metadataRefresh, setMetadataRefresh] = useState(0);

  useEffect(() => {
    const onClickAway = (e: MouseEvent) => {
      if (!openRepo) return;
      if (dropdownRef.current && dropdownRef.current.contains(e.target as Node)) return;
      setOpenRepo(null);
    };
    document.addEventListener("mousedown", onClickAway);
    return () => document.removeEventListener("mousedown", onClickAway);
  }, [openRepo]);
  const [repoUrl, setRepoUrl] = useState("");

  useEffect(() => {
    if (!repos.includes(CORE_REPO_URL)) {
      setRepos([CORE_REPO_URL, ...repos]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos]);

  useEffect(() => {
    const controller = new AbortController();
    const candidates = new Map<string, string>();
    Object.entries(repoStates).forEach(([repoUrl, state]) => {
      if (state.status !== "ready") return;
      for (const entry of state.manifest.plugins) {
        const spec = pluginSpec(repoUrl, entry);
        const key = (spec?.source === 'github' || spec?.source === 'github-release' || spec?.source === 'native') && pluginSpecKey(spec);
        if (key) candidates.set(key, entry.manifestUrl);
      }
    });
    const configured = new Map<string, string>();
    for (const spec of appPlugins) {
      const source = pluginSpecKey(spec);
      if (!source) continue;
      const catalogUrl = candidates.get(source);
      if ((spec.source === 'github-release' || spec.source === 'native') && catalogUrl) {
        configured.set(source, catalogUrl);
      }
      if (spec.source === 'github' && spec.repo && spec.ref) {
        configured.set(source, catalogUrl ?? githubMetadataUrl(spec as GithubPluginSpec));
      }
    }
    const removed = [...loadedGithubSources.current.keys()].filter((key) => !configured.has(key));
    if (removed.length) removeSources(removed);
    removed.forEach((key) => loadedGithubSources.current.delete(key));
    setMetadataErrors({});
    for (const [source, url] of configured) {
      const version = `${metadataRefresh}:${url}`;
      if (loadedGithubSources.current.get(source) === version) continue;
      void fetch(url, { signal: controller.signal, cache: "no-cache" })
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const raw = await response.text();
          if (controller.signal.aborted) return;
          addManifest(raw, source);
          loadedGithubSources.current.set(source, version);
        })
        .catch((error: Error) => {
          if (!controller.signal.aborted) setMetadataErrors((previous) => ({ ...previous, [source]: error.message }));
        });
    }
    return () => controller.abort();
  }, [appPlugins, repoStates, metadataRefresh, addManifest, removeSources]);

  const bundledRepo = repoStates[CORE_REPO_URL];
  useEffect(() => {
    if (bundledRepo?.status !== "ready") return;
    const manifest = bundledRepo.manifest;
    const prefix = `repo:${repoId(CORE_REPO_URL, manifest)}/`;
    const configured = new Set(appPlugins.map(pluginSpecKey));
    const selected = useCatalogStore.getState().selectedPlugins[CORE_REPO_URL] ?? [];
    const next: string[] = [];
    for (const entry of manifest.plugins) {
      const bundled = bundledManifest(entry.manifestUrl);
      if (!bundled || !configured.has(pluginSpecKey({ source: "file", path: bundled.path }))) continue;
      next.push(entry.id);
      if (!selected.includes(entry.id)) addManifest(bundled.text, `${prefix}${entry.id}`);
    }
    const removed = selected.filter((id) => !next.includes(id));
    if (removed.length) removeSources(removed.map((id) => `${prefix}${id}`));
    if (removed.length || next.some((id) => !selected.includes(id))) setSelectedPlugins(CORE_REPO_URL, next);
  }, [appPlugins, bundledRepo, addManifest, removeSources, setSelectedPlugins]);

  const selectedCatalogIds = (url: string, manifest: RepoManifest): Set<string> => {
    const configured = new Set(useAppStore.getState().app.plugins.map(pluginSpecKey));
    const displayOnly = useCatalogStore.getState().selectedPlugins[url] ?? [];
    return new Set(manifest.plugins.filter((entry) => {
      const spec = pluginSpec(url, entry);
      return spec ? configured.has(pluginSpecKey(spec)) : displayOnly.includes(entry.id);
    }).map((entry) => entry.id));
  };

  const handleSelectPlugins = async (
    repoUrlSel: string,
    repoManifest: RepoManifest,
    selectedIds: Set<string>,
  ) => {
    const prefix = `repo:${repoId(repoUrlSel, repoManifest)}/`;
    const selectedEntries = (repoManifest.plugins ?? []).filter((p) =>
      selectedIds.has(p.id),
    );

    const prevSelected = selectedCatalogIds(repoUrlSel, repoManifest);
    if (repoUrlSel === CORE_REPO_URL) {
      updateRepoSpecs(repoUrlSel, repoManifest, prevSelected, selectedIds);
      return;
    }
    const removedSources = [...prevSelected].filter((id) => !selectedIds.has(id)).map((id) => `${prefix}${id}`);
    setSelectedPlugins(repoUrlSel, Array.from(selectedIds));

    if (removedSources.length) removeSources(removedSources);

    const newOnes = selectedEntries.filter((p) => !prevSelected.has(p.id));
    await Promise.allSettled(
      newOnes.filter((p) => !pluginSpec(repoUrlSel, p)).map((p) =>
        loadManifestFromUrl({
          id: p.id,
          name: p.name,
          manifestUrl: p.manifestUrl,
          catalogSource: `${prefix}${p.id}`,
        }),
      ),
    );

    updateRepoSpecs(repoUrlSel, repoManifest, prevSelected, selectedIds);
  };

  const updateRepoSpecs = (
    url: string,
    manifest: RepoManifest,
    previous: Set<string>,
    next: Set<string>,
  ) => {
    const specs = useAppStore.getState().app.plugins ?? [];
    const removed = new Set<string>();
    const added: NonNullable<ReturnType<typeof pluginSpec>>[] = [];
    for (const entry of manifest.plugins ?? []) {
      const spec = pluginSpec(url, entry);
      if (!spec) continue;
      const key = pluginSpecKey(spec);
      if (!key) continue;
      if (previous.has(entry.id) && !next.has(entry.id)) removed.add(key);
      if (next.has(entry.id) && !specs.some((existing) => pluginSpecKey(existing) === key)) {
        added.push(spec);
      }
    }
    setPlugins([...specs.filter((spec) => !removed.has(pluginSpecKey(spec) ?? "")), ...added]);
  };

  const refreshRepo = async (url: string) => {
    setRepoState(url, { status: "loading" });
    try {
      const resolvedUrl = new URL(url, window.location.href).href;
      let text = bundledCatalog;
      if (url !== CORE_REPO_URL) {
        const res = await fetch(resolvedUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        text = await res.text();
      }
      const manifest = parseRepoManifest(text, resolvedUrl);
      setRepoState(url, { status: "ready", manifest });

    } catch (err: any) {
      setRepoState(url, { status: "error", error: err?.message ?? String(err) });
    }
  };

  const refreshAll = async () => {
    await Promise.all(repos.map((r) => refreshRepo(r)));
    setMetadataRefresh((value) => value + 1);
  };

  useEffect(() => {
    if (repos.length === 0) return;
    refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos]);

  const addRepo = () => {
    const next = repoUrl.trim();
    if (!next) return;
    if (repos.includes(next)) return;
    setRepos([...repos, next]);
    setRepoUrl("");
  };

  const removeRepo = (url: string) => {
    if (url === CORE_REPO_URL) return; // core repo is always present
    const manifest =
      repoStates[url]?.status === "ready" ? (repoStates[url] as any).manifest : undefined;
    const prefix = `repo:${repoId(url, manifest)}/`;
    const removedIds = manifest ? [...selectedCatalogIds(url, manifest)] : selectedPlugins[url] ?? [];
    if (removedIds.length) {
      removeSources(removedIds.map((id) => `${prefix}${id}`));
    }
    setSelectedPlugins(url, []);
    if (manifest) updateRepoSpecs(url, manifest, new Set(removedIds), new Set());
    removeRepoInStore(url);
  };

  const loadManifestFromUrl = async (plugin: {
    id: string;
    name?: string;
    manifestUrl: string;
    catalogSource: string;
  }) => {
    const bundled = bundledManifest(plugin.manifestUrl);
    if (bundled) {
      addManifest(bundled.text, plugin.catalogSource);
      return;
    }
    const res = await fetch(plugin.manifestUrl);
    if (!res.ok)
      throw new Error(`Failed to fetch manifest: HTTP ${res.status}`);
    const text = await res.text();
    addManifest(text, plugin.catalogSource);
  };

  const repoList = useMemo(() => {
    return repos.map((url) => ({
      url,
      state: repoStates[url] ?? { status: "idle" as const },
    }));
  }, [repos, repoStates]);

  return (
    <div className="panel stack">
      <div
        className="row"
        style={{ justifyContent: "space-between", alignItems: "center" }}
      >
        <h3 style={{ margin: 0 }}>Plugins</h3>
        <button
          className="button tertiary"
          onClick={refreshAll}
          title="Refresh all repositories"
        >
          Refresh repos
        </button>
      </div>
      <div className="stack" style={{ gap: 8 }}>
        <div style={{ fontSize: 12, color: "var(--muted)" }}>
          Repositories (`ruleloom.plugins.yaml` / `.json`)
        </div>
        <div className="row" style={{ gap: 8 }}>
          <input
            className="input"
            placeholder="https://raw.githubusercontent.com/org/repo/main/ruleloom.plugins.yaml"
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
          />
          <button className="button" onClick={addRepo}>
            Add
          </button>
        </div>

        {repoList.length === 0 && (
          <div style={{ fontSize: 12, color: "var(--muted)" }}>
            No repositories configured.
          </div>
        )}

        {repoList.map(({ url, state }) => (
          <div
            key={url}
            className="stack"
            style={{
              gap: 6,
              border: "1px solid var(--border)",
              padding: 8,
              borderRadius: 8,
            }}
          >
            <div
              className="row"
              style={{ justifyContent: "space-between", alignItems: "center" }}
            >
              <div className="stack" style={{ gap: 2 }}>
                <div style={{ fontSize: 12 }}>{url}</div>
                {state.status === "ready" && (
                  <div style={{ fontSize: 12, color: "var(--muted)" }}>
                    {(state.manifest.repoName ?? "Repo") +
                      (state.manifest.repoDescription
                        ? ` — ${state.manifest.repoDescription}`
                        : "")}
                  </div>
                )}
                {state.status === "error" && (
                  <div style={{ fontSize: 12, color: "var(--danger)" }}>
                    {state.error}
                  </div>
                )}
              </div>
              <div className="row" style={{ gap: 6 }}>
                <button
                  className="button tertiary"
                  onClick={async () => { await refreshRepo(url); setMetadataRefresh((value) => value + 1); }}
                  disabled={state.status === "loading"}
                >
                  Refresh
                </button>
                <button
                  className="button tertiary"
                  onClick={() => removeRepo(url)}
                >
                  Remove
                </button>
              </div>
            </div>

            {state.status === "loading" && (
              <div style={{ fontSize: 12, color: "var(--muted)" }}>
                Loading…
              </div>
            )}

            {state.status === "ready" && (
              <div className="stack" style={{ gap: 6 }}>
                <div className="stack" style={{ gap: 4 }}>
                  <div style={{ fontSize: 12, color: "var(--muted)" }}>
                    Select plugins to include
                  </div>
                  <div style={{ position: "relative" }}>
                    <button
                      className="button secondary"
                      onClick={() =>
                        setOpenRepo((curr) => (curr === url ? null : url))
                      }
                    >
                      {selectedCatalogIds(url, state.manifest).size || "Choose"}{" "}
                      selected ▾
                    </button>
                    {openRepo === url && (
                      <div
                        ref={dropdownRef}
                        style={{
                          position: "absolute",
                          zIndex: 10,
                          marginTop: 6,
                          minWidth: 260,
                          background: "var(--panel, rgba(16,17,26,0.96))",
                          border: "1px solid var(--border)",
                          borderRadius: 8,
                          boxShadow: "0 6px 18px rgba(0,0,0,0.25)",
                          padding: 8,
                          maxHeight: 220,
                          overflow: "auto",
                        }}
                      >
                        {(state.manifest.plugins ?? []).map((p) => {
                          const checked = selectedCatalogIds(url, state.manifest).has(p.id);
                          return (
                            <label
                              key={p.id}
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 8,
                                fontSize: 12,
                                padding: "4px 2px",
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={async (e) => {
                                  const currentSelected = selectedCatalogIds(url, state.manifest);
                                  if (e.target.checked) currentSelected.add(p.id);
                                  else currentSelected.delete(p.id);
                                  await handleSelectPlugins(
                                    url,
                                    state.manifest,
                                    currentSelected,
                                  );
                                }}
                              />
                              <span>{p.name ?? p.id}</span>
                              <span className="badge">{p.id}</span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      {Object.entries(metadataErrors).map(([source, error]) => (
        <p key={source} role="alert">Could not load editor metadata for {source}: {error}.</p>
      ))}
    </div>
  );
};

export default PluginLibrary;
