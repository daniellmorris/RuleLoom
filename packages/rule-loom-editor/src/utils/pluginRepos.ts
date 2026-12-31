import * as yaml from "js-yaml";

export type GithubPluginSpec = {
  source: "github";
  repo: string;
  ref: string;
  path?: string;
  integrity?: string;
  name?: string;
};

export type GithubReleasePluginSpec = {
  source: 'github-release';
  repo: string;
  tag: string;
  name: string;
  integrity: Record<string, string>;
};

export type RepoPluginEntry = {
  id: string;
  name: string;
  description?: string;
  manifestUrl: string;
  github?: GithubPluginSpec;
  githubRelease?: GithubReleasePluginSpec;
  native?: string;
};

export type RepoManifest = {
  version: number;
  repoName?: string;
  repoDescription?: string;
  plugins: RepoPluginEntry[];
};

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRepoManifest(raw: string, repoUrl: string): RepoManifest {
  const parsed = parseJsonOrYaml(raw);
  if (!isRecord(parsed)) {
    throw new Error("Repository manifest must be an object");
  }
  const version = Number(parsed.version ?? 1);
  const repo = isRecord(parsed.repo) ? parsed.repo : undefined;
  const pluginsRaw = Array.isArray(parsed.plugins) ? parsed.plugins : [];

  const plugins: RepoPluginEntry[] = pluginsRaw
    .map((p: any) => {
      if (!isRecord(p)) return null;
      const id = typeof p.id === "string" ? p.id : "";
      const name = typeof p.name === "string" ? p.name : id;
      const description = typeof p.description === "string" ? p.description : undefined;
      const manifest = typeof p.manifest === "string" ? p.manifest : "";
      if (!id || !manifest) return null;
      const manifestUrl = new URL(manifest, repoUrl).href;
      const github = p.github === undefined ? undefined : parseGithubSpec(p.github, id, name);
      if ([p.github, p.githubRelease, p.native].filter((source) => source !== undefined).length > 1) {
        throw new Error(`Plugin "${id}" declares multiple sources.`);
      }
      if (p.native !== undefined && (typeof p.native !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(p.native))) {
        throw new Error(`Plugin "${id}" has an invalid native library name.`);
      }
      const githubRelease = p.githubRelease === undefined ? undefined : parseGithubReleaseSpec(p.githubRelease, id);
      return { id, name, description, manifestUrl, github, githubRelease, native: p.native };
    })
    .filter(Boolean) as RepoPluginEntry[];

  return {
    version,
    repoName: typeof repo?.name === "string" ? repo.name : undefined,
    repoDescription: typeof repo?.description === "string" ? repo.description : undefined,
    plugins,
  };
}

function parseGithubSpec(value: unknown, id: string, name: string): GithubPluginSpec {
  if (!isRecord(value) || typeof value.repo !== "string" || typeof value.ref !== "string"
      || !value.repo.trim() || !value.ref.trim()) {
    throw new Error(`Plugin "${id}" requires a GitHub repo and ref.`);
  }
  if (value.path !== undefined && typeof value.path !== "string") {
    throw new Error(`Plugin "${id}" has an invalid GitHub path.`);
  }
  if (value.integrity !== undefined && (typeof value.integrity !== "string" || !/^sha256-[a-fA-F0-9]{64}$/.test(value.integrity))) {
    throw new Error(`Plugin "${id}" has an invalid GitHub integrity digest.`);
  }
  return { source: "github", repo: value.repo, ref: value.ref, path: value.path, integrity: value.integrity, name };
}

function parseGithubReleaseSpec(value: unknown, id: string): GithubReleasePluginSpec {
  const component = /^[a-zA-Z0-9_.-]+$/;
  if (!isRecord(value) || typeof value.repo !== 'string'
    || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(value.repo)
    || typeof value.tag !== 'string' || !component.test(value.tag)
    || typeof value.name !== 'string' || !component.test(value.name) || value.name.length > 128
    || !isRecord(value.integrity) || Object.keys(value.integrity).length === 0
    || Object.entries(value.integrity).some(([target, digest]) =>
      !component.test(target) || typeof digest !== 'string' || !/^sha256-[a-fA-F0-9]{64}$/.test(digest))) {
    throw new Error(`Plugin "${id}" requires a native GitHub repo, tag, name and per-target SHA-256 digests.`);
  }
  return { source: 'github-release', repo: value.repo, tag: value.tag, name: value.name, integrity: value.integrity };
}

export function githubMetadataUrl(spec: GithubPluginSpec): string {
  const path = (spec.path ?? "").replace(/^\/+|\/+$/g, "");
  const entry = !path || path === "." ? "ruleloom.manifest.yaml"
    : /\.(?:ya?ml|json)$/i.test(path) ? path : `${path}/ruleloom.manifest.yaml`;
  return `https://raw.githubusercontent.com/${spec.repo}/${encodeURIComponent(spec.ref)}/${entry.split("/").map(encodeURIComponent).join("/")}`;
}

function parseJsonOrYaml(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  return yaml.load(trimmed);
}
