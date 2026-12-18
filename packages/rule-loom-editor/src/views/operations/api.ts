export type Runner = {
  id: string;
  basePath: string;
  configPath: string;
  configSource: 'path' | 'inline';
  hasGithubPlugins?: boolean;
  sourceFiles?: boolean;
  routes: { method: string; path: string; flow: string; inputId?: string }[];
  flows: { name: string }[];
  closures: { name: string; type: string }[];
  scheduler: {
    jobs: { name: string; flow?: string; cron?: string; interval?: string | number; enabled?: boolean; inputId?: string }[];
    states: { name: string; runs: number; lastRun?: string; lastError?: string }[];
  };
};

export type PluginPin = { repo: string; ref: string; commit: string | null; digest: string };
export type Release = { id: string; appliedAt: string; basePath: string; plugins: PluginPin[]; replayable: boolean };
export type ReleaseHistory = { active: string; releases: Release[] };
export type ReleaseChange = { configContent?: string; configPath?: string; basePath?: string; rollbackTo?: string; expectedSourceRevision?: string };
export type ReleasePreview = {
  active: string;
  candidate: string;
  before: string;
  after: string;
  beforeBasePath: string;
  afterBasePath: string;
  previousPlugins: PluginPin[];
  plugins: PluginPin[];
};

export function runnerPath(id: string, action?: string): string {
  return `/runners/${encodeURIComponent(id)}${action ? `/${action}` : ''}`;
}

export class ManagementRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export class ServerAccessRequired extends Error {
  constructor(readonly admin = false) {
    super(admin ? 'Sign in to manage runners.' : 'This server requires an access token.');
  }
}

export async function managementRequest<T>(
  path: string,
  token: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(`/api${path}`, { ...init, headers, cache: 'no-store' });
  if (!response.ok) {
    if (response.status === 401) throw new ServerAccessRequired(response.headers.get('x-ruleloom-auth') === 'admin');
    const text = await response.text();
    let message = text || response.statusText;
    try {
      const body = JSON.parse(text) as { message?: string; errors?: { path?: string; message?: string }[] };
      const errors = (body.errors ?? []).map((issue) => issue.path ? `${issue.path} — ${issue.message}` : issue.message);
      message = [body.message, ...errors].filter(Boolean).join('\n') || message;
    } catch {
      // A proxy may return plain text.
    }
    throw new ManagementRequestError(message, response.status);
  }
  if (response.status === 204) return undefined as T;
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('Runner management is unavailable on this server.');
  }
  return response.json();
}
