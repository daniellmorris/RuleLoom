import React, { useEffect, useId, useRef, useState } from 'react';
import { useAppStore } from '../../state/appStore';
import { openRunnerSource, readRunnerSource, useServerSourceStore } from '../../state/serverSourceStore';
import { useFlowStore } from '../../state/flowStore';
import {
  managementRequest, runnerPath, ServerAccessRequired, type ReleaseChange, type ReleaseHistory, type ReleasePreview, type Runner,
} from './api';
import { behaviorDiff, releaseDiff } from './releaseDiff';
import './operations.css';

type Editor = { kind: 'create' | 'edit'; mode: 'inline' | 'path'; content: string; path: string; mount: string };
type Review = { runner: string; change: ReleaseChange; preview: ReleasePreview };
type Health = { status: string; scheduler?: { jobCount: number } };

function Dialog({ title, busy, close, children }: {
  title: string; busy: boolean; close: () => void; children: React.ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  useEffect(() => {
    const current = dialog.current!;
    if (!current.open) current.showModal();
    return () => current.close();
  }, []);
  return (
    <dialog className="panel operations-dialog" ref={dialog} aria-labelledby={label} onCancel={(event) => {
      event.preventDefault();
      if (!busy) close();
    }}>
      <h2 id={label}>{title}</h2>
      {children}
    </dialog>
  );
}

export default function Runners({ choosingRunner, navigate, token, setToken, selected, setSelected, onDeployed }: {
  choosingRunner: boolean;
  navigate: (view: 'runners' | 'builder') => void;
  token: string;
  setToken: (token: string) => void;
  selected: string;
  onDeployed: (runner: string) => void;
  setSelected: React.Dispatch<React.SetStateAction<string>>;
}) {
  const [tokenDraft, setTokenDraft] = useState('');
  const [adminLogin, setAdminLogin] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [username, setUsername] = useState('');
  const [askingForToken, setAskingForToken] = useState(false);
  const [accessRequired, setAccessRequired] = useState(false);
  const [accessError, setAccessError] = useState('');
  const [runners, setRunners] = useState<Runner[]>([]);
  const [history, setHistory] = useState<ReleaseHistory>();
  const [health, setHealth] = useState<Health>();
  const [requestVersion, setRequestVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [healthError, setHealthError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [review, setReview] = useState<Review>();
  const autoPreviewStarted = useRef(false);
  const runner = runners.find((entry) => entry.id === selected);
  const activeRelease = history?.releases.find((release) => release.id === history.active);
  const refresh = () => setRequestVersion((version) => version + 1);

  const askForToken = React.useCallback((error?: ServerAccessRequired) => {
    if (error) {
      setAdminLogin(error.admin);
      setSignedIn(false);
    }
    setAccessRequired(true);
    setAskingForToken(true);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    managementRequest<{ admin: boolean; signedIn: boolean }>('/auth/session', '', { signal: controller.signal })
      .then((session) => {
        if (controller.signal.aborted) return;
        setAdminLogin(session.admin);
        setSignedIn(session.signedIn);
      })
      .catch(() => { /* Older servers advertise authentication on protected requests. */ });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    managementRequest<Runner[]>('/runners', token, { signal: controller.signal })
      .then((runners) => {
        if (controller.signal.aborted) return;
        setAccessRequired(false);
        setRunners(runners);
        setSelected((current) => runners.some(({ id }) => id === current) ? current : runners[0]?.id ?? '');
      })
      .catch((error: Error) => {
        if (controller.signal.aborted) return;
        if (error instanceof ServerAccessRequired) askForToken(error);
        else setLoadError(error.message);
        setRunners([]);
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [token, requestVersion, setSelected, askForToken]);

  useEffect(() => {
    const controller = new AbortController();
    setHealth(undefined);
    setHistory(undefined);
    setHealthError('');
    setHistoryError('');
    if (!runner) return;
    const fail = (report: (message: string) => void) => (error: Error) => {
      if (controller.signal.aborted) return;
      if (error instanceof ServerAccessRequired) askForToken(error);
      else report(error.message);
    };
    managementRequest<Health>(runnerPath(runner.id, 'health'), token, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setHealth(result); }).catch(fail(setHealthError));
    managementRequest<ReleaseHistory>(runnerPath(runner.id, 'releases'), token, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setHistory(result); }).catch(fail(setHistoryError));
    return () => controller.abort();
  }, [runner, token, requestVersion, askForToken]);

  const closeTokenPrompt = () => {
    setAskingForToken(false);
    setTokenDraft('');
    setAccessError('');
  };

  async function connect() {
    if (busy) return;
    setBusy(true);
    setAccessError('');
    try {
      if (adminLogin) {
        await managementRequest('/auth/login', '', {
          method: 'POST',
          body: JSON.stringify({ username, password: tokenDraft }),
        });
        setToken('');
        setSignedIn(true);
      } else {
        const credential = tokenDraft.trim();
        await managementRequest<Runner[]>('/runners', credential);
        setToken(credential);
      }
      setAccessRequired(false);
      closeTokenPrompt();
      refresh();
    } catch (error) {
      setAccessError(error instanceof ServerAccessRequired ? (adminLogin ? 'Invalid username or password.' : 'The server rejected that token.') : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    await act(async () => {
      await managementRequest('/auth/logout', '', { method: 'POST' });
      setSignedIn(false);
      setToken('');
      setRunners([]);
      setEditor(undefined);
      setReview(undefined);
      setAccessRequired(true);
    });
  }

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setActionError('');
    setNotice('');
    try {
      await action();
    } catch (error) {
      if (error instanceof ServerAccessRequired) {
        autoPreviewStarted.current = false;
        askForToken(error);
      } else {
        const source = useServerSourceStore.getState().source;
        try {
          if (source?.id === selected && await source.checkConflict(error)) {
            setActionError('Server files changed on disk. Return to the editor to compare them with your draft.');
          } else setActionError(error instanceof Error ? error.message : String(error));
        } catch (comparisonError) {
          setActionError(String(comparisonError));
        }
      }
    } finally {
      setBusy(false);
    }
  }

  const loadConfig = (id: string) => managementRequest<{ config: string; liveConfig?: string }>(runnerPath(id, 'config'), token);
  const preview = async (id: string, change: ReleaseChange) => {
    const result = await managementRequest<ReleasePreview>(runnerPath(id, 'preview'), token, {
      method: 'POST', body: JSON.stringify(change),
    });
    setReview({ runner: id, change, preview: result });
  };
  const previewDraft = (id: string) => act(() => {
    const draft = useAppStore.getState();
    const yaml = draft.toYaml();
    const source = useServerSourceStore.getState().source;
    if (source?.id === id && source.documentRevision === draft.documentRevision) {
      if (yaml !== source.savedYaml) throw new Error('Save the server files in the editor before deploying them.');
      return preview(id, { configPath: source.path, expectedSourceRevision: source.revision });
    }
    return preview(id, { configContent: yaml });
  });

  useEffect(() => {
    if (!choosingRunner) {
      autoPreviewStarted.current = false;
      return;
    }
    if (loading || loadError || accessRequired || busy || editor || review || runners.length !== 1 || autoPreviewStarted.current) return;
    autoPreviewStarted.current = true;
    void previewDraft(runners[0].id);
  });

  const closeReview = () => {
    setReview(undefined);
    if (choosingRunner && runners.length === 1) navigate('builder');
  };

  const openCreate = () => {
    setActionError('');
    setEditor({ kind: 'create', mode: 'inline', content: '', path: '', mount: '' });
  };
  const openEdit = (runner: Runner) => act(async () => {
    const { config } = await loadConfig(runner.id);
    setEditor({ kind: 'edit', mode: runner.configSource, content: config, path: runner.configPath, mount: runner.basePath });
  });
  const submitEditor = (draft: Editor) => act(async () => {
    const change: ReleaseChange = draft.mode === 'inline' ? { configContent: draft.content } : { configPath: draft.path.trim() };
    if (draft.mount.trim()) change.basePath = draft.mount.trim();
    if (draft.kind === 'edit') {
      await preview(selected, change);
      return;
    }
    const created = await managementRequest<Runner>('/runners', token, { method: 'POST', body: JSON.stringify(change) });
    setRunners((current) => [...current.filter(({ id }) => id !== created.id), created]);
    setSelected(created.id);
    setEditor(undefined);
    setNotice('Runner added');
    refresh();
  });
  const apply = (proposal: Review) => act(async () => {
    const updated = await managementRequest<Runner>(runnerPath(proposal.runner), token, {
      method: 'PUT',
      body: JSON.stringify({ ...proposal.change, expectedRelease: proposal.preview.active, candidate: proposal.preview.candidate }),
    });
    setRunners((current) => current.map((runner) => runner.id === updated.id ? updated : runner));
    setReview(undefined);
    setEditor(undefined);
    setNotice('Release applied');
    if (choosingRunner) onDeployed(updated.id);
    else refresh();
  });
  const remove = (runner: Runner) => {
    if (!window.confirm(`Remove runner "${runner.id}" and stop its managed flows?`)) return;
    void act(async () => {
      await managementRequest<void>(runnerPath(runner.id), token, { method: 'DELETE' });
      setSelected('');
      setNotice('Runner removed');
      refresh();
    });
  };
  const openInEditor = (runner: Runner, sourceFiles = false) => {
    const draft = useAppStore.getState().app;
    if (draft !== useAppStore.getInitialState().app && !window.confirm(
      sourceFiles ? 'Replace the current editor document with the runner’s server files?' : 'Replace the current editor document with the deployed YAML?',
    )) return;
    void act(async () => {
      const source = sourceFiles ? await readRunnerSource(runner.id, token) : undefined;
      const live = source ? undefined : await loadConfig(runner.id);
      if (useAppStore.getState().app !== draft) throw new Error('The editor changed while loading. Open the runner again to replace the draft.');
      if (source) openRunnerSource(runner.id, runner.configPath, token, source);
      else if (live) useAppStore.getState().loadYaml(live.liveConfig ?? live.config);
      const firstFlow = useAppStore.getState().app.flows.findIndex(({ steps }) => steps.length > 0);
      if (firstFlow >= 0) useFlowStore.getState().setActiveFlow(firstFlow);
      navigate('builder');
    });
  };
  const backToEditor = () => {
    if (runner && useAppStore.getState().app === useAppStore.getInitialState().app) openInEditor(runner, runner.sourceFiles);
    else navigate('builder');
  };

  const changes = React.useMemo(() => review && behaviorDiff(review.preview.before, review.preview.after), [review]);

  return (
    <div className={choosingRunner ? undefined : "operations-page"}>
      {!choosingRunner && <>
      <header className="topbar operations-topbar">
        <span className="brand">RuleLoom Editor</span>
        <nav className="row" aria-label="Workspaces">
          <button className="button secondary" disabled={busy} onClick={backToEditor}>Editor</button>
          <span className="badge" aria-current="page">Runners</span>
        </nav>
      </header>
      <main className="operations-content stack">
        <div className="row operations-actions">
          <h1>Runners</h1>
          {signedIn && <button className="button secondary" disabled={busy} onClick={() => void signOut()}>Sign out</button>}
          <button className="button secondary" onClick={refresh} disabled={loading || busy || accessRequired}>Refresh runners</button>
          <button className="button" onClick={openCreate} disabled={loading || Boolean(loadError) || busy || accessRequired}>Add runner</button>
        </div>
        <details className="panel assistant-setup">
          <summary>Connect an AI assistant</summary>
          <p>Install the RuleLoom plugin in Codex or Claude Code. Python 3.10 or later is required.</p>
          <h3>Codex</h3>
          <pre>{'codex plugin marketplace add daniellmorris/RuleLoom --sparse .agents/plugins\ncodex plugin add ruleloom@ruleloom-plugins'}</pre>
          <p>Start a new session and paste this prompt.</p>
          <pre>{`Use $ruleloom-connect to connect to RuleLoom at ${window.location.origin}. Verify the connection and validate runner YAML before upload.`}</pre>
          <h3>Claude Code</h3>
          <pre>{'claude plugin marketplace add daniellmorris/RuleLoom\nclaude plugin install ruleloom@ruleloom-plugins'}</pre>
          <p>Start a new session and paste this prompt.</p>
          <pre>{`/ruleloom:ruleloom-connect Connect to RuleLoom at ${window.location.origin}. Verify the connection and validate runner YAML before upload.`}</pre>
          <p>Run the setup command the skill gives you in your terminal. Enter <code>{window.location.origin}</code> and the server access token configured for API clients. Use a token from the server administrator. Leave the token blank for an unauthenticated local server.</p>
          <p>Ask the assistant to verify the connection and validate runner YAML before uploading it.</p>
        </details>
        {loadError && <p role="alert" className="operations-error">{loadError}</p>}
        {accessRequired && !askingForToken && (
          <div className="row operations-actions">
            <p>{adminLogin ? 'Sign in to manage runners.' : 'This server requires an access token.'}</p>
            <button className="button secondary" onClick={() => askForToken()}>{adminLogin ? 'Sign in' : 'Enter server access token'}</button>
          </div>
        )}
        {actionError && !editor && !review && !choosingRunner && <p role="alert" className="operations-error">{actionError}</p>}
        {notice && <p role="status">{notice}</p>}
        {loading && !runners.length && <p role="status">Loading runners…</p>}
        {!loading && !loadError && !accessRequired && !runners.length && <p>No runners configured yet.</p>}
        {runner && !accessRequired && (
          <div className="operations-grid">
            <aside className="panel">
              <h2>Runner list</h2>
              <div className="stack">
                {runners.map((entry) => (
                  <button key={entry.id} className="button secondary operations-target" aria-pressed={entry.id === selected}
                    disabled={busy} onClick={() => {
                      if (entry.id === selected) return;
                      setSelected(entry.id);
                      setHistory(undefined);
                      setHealth(undefined);
                      setActionError('');
                      setNotice('');
                    }}>
                    <strong>{entry.id}</strong>
                    <span>{entry.basePath}</span>
                  </button>
                ))}
              </div>
            </aside>
            <section className="panel stack" aria-label="Runner details">
              <div className="row operations-actions">
                <h2>{runner.id}</h2><code>{runner.basePath}</code>
              </div>
              <div className="row operations-actions">
                <p>Health <strong className="badge" role="status">{health?.status === 'up' ? 'Up' : health?.status ?? (healthError ? 'Unavailable' : 'Checking…')}</strong></p>
                <button className="button secondary" disabled={busy || loading} onClick={refresh}>Check health</button>
              </div>
              {healthError && <p role="alert" className="operations-error">{healthError}</p>}
              {(activeRelease || historyError) && (
                <p>{activeRelease ? <>Live release <code>{activeRelease.id.slice(0, 12)}</code> · <time dateTime={activeRelease.appliedAt}>{new Date(activeRelease.appliedAt).toLocaleString()}</time></> : 'Live release unavailable.'}</p>
              )}
              <div className="row operations-actions">
                <button className="button" disabled={busy} onClick={() => void previewDraft(runner.id)}>Review &amp; deploy</button>
                <button className="button secondary" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>Release history</button>
                {runner.hasGithubPlugins && <button className="button secondary" disabled={busy} onClick={() => void act(() => preview(runner.id, { basePath: runner.basePath }))}>Refresh GitHub plugins</button>}
                {runner.sourceFiles && <button className="button secondary" disabled={busy} onClick={() => openInEditor(runner, true)}>Open server files</button>}
                <button className="button secondary" disabled={busy} onClick={() => openInEditor(runner)}>Open live YAML in editor</button>
              </div>
              {historyOpen && (
                <section className="stack" aria-label="Release history">
                  <h3>Release history</h3>
                  {historyError && <p role="alert" className="operations-error">{historyError}</p>}
                  {!history && !historyError && <p role="status">Loading releases…</p>}
                  {history?.releases.map((release) => (
                    <article key={release.id} className="operations-release row operations-actions">
                      <div>
                        <strong>{release.id.slice(0, 12)}</strong>
                        <p><time dateTime={release.appliedAt}>{new Date(release.appliedAt).toLocaleString()}</time> · {release.basePath}</p>
                        {release.plugins.map((pin, index) => <p key={index}><code>{pin.repo}@{pin.commit ?? pin.ref}</code></p>)}
                      </div>
                      {release.id === history.active ? <span className="badge">Live</span> : (
                        <button className="button secondary" disabled={busy || !release.replayable}
                          onClick={() => void act(() => preview(runner.id, { rollbackTo: release.id }))}>Preview rollback</button>
                      )}
                    </article>
                  ))}
                </section>
              )}
              <details open><summary>HTTP routes ({runner.routes.length})</summary>
                <ul>{runner.routes.map((route, index) => <li key={index}><code>{route.method.toUpperCase()} {route.path}</code> → {route.flow}{route.inputId && ` · ${route.inputId}`}</li>)}</ul>
              </details>
              <details><summary>Scheduled jobs ({runner.scheduler.jobs.length})</summary>
                <ul>{runner.scheduler.jobs.map((job, index) => {
                  const state = runner.scheduler.states.find(({ name }) => name === job.name);
                  return <li key={index}>{job.name}{job.flow && ` → ${job.flow}`} · {job.enabled === false ? 'Disabled' : job.cron ?? job.interval ?? 'Enabled'} · {state?.runs ?? 0} runs{state?.lastError && ` · Last error: ${state.lastError}`}</li>;
                })}</ul>
              </details>
              <details><summary>Configured flows and closures</summary>
                <ul>{runner.flows.map((flow) => <li key={flow.name}>{flow.name}</li>)}
                  {runner.closures.map((closure) => <li key={closure.name}>{closure.name} ({closure.type})</li>)}</ul>
              </details>
              <details><summary>Runner settings</summary>
                <p>{runner.configSource === 'path' ? `Server config: ${runner.configPath}` : 'Inline configuration'}</p>
                <div className="row operations-actions">
                  <button className="button secondary" disabled={busy} onClick={() => void openEdit(runner)}>Edit runner configuration</button>
                  <button className="button tertiary" disabled={busy} onClick={() => remove(runner)}>Remove runner</button>
                </div>
              </details>
            </section>
          </div>
        )}
      </main>
      </>}
      {askingForToken && (
        <Dialog title={adminLogin ? "Admin sign-in" : "Server access token"} busy={busy} close={() => { closeTokenPrompt(); if (choosingRunner) navigate('builder'); }}>
          <form className="stack" onSubmit={(event) => { event.preventDefault(); void connect(); }}>
            {adminLogin ? <label>Username<input className="input" autoComplete="username" value={username}
              onChange={(event) => setUsername(event.target.value)} required /></label>
              : <p>This RuleLoom server requires a token to manage runners.</p>}
            <label>{adminLogin ? 'Password' : 'Server access token'}<input className="input" type="password"
              autoComplete={adminLogin ? 'current-password' : 'off'} value={tokenDraft}
              onChange={(event) => setTokenDraft(event.target.value)} required /></label>
            {accessError && <p role="alert" className="operations-error">{accessError}</p>}
            <div className="row operations-actions">
              <button className="button secondary" type="button" disabled={busy} onClick={() => { closeTokenPrompt(); if (choosingRunner) navigate('builder'); }}>Cancel</button>
              <button className="button" type="submit" disabled={busy || !tokenDraft || (adminLogin ? !username.trim() : !tokenDraft.trim())}>{adminLogin ? 'Sign in' : 'Continue'}</button>
            </div>
          </form>
        </Dialog>
      )}
      {choosingRunner && !askingForToken && !accessRequired && !editor && !review && (loading || (runners.length === 1 && busy) || loadError) && (
        <Dialog title="Deploy editor draft" busy={false} close={() => navigate('builder')}>
          {loadError ? <p role="alert">{loadError}</p> : <p role="status">Preparing deployment preview…</p>}
          <button className="button secondary" onClick={() => navigate('builder')}>Back to editor</button>
        </Dialog>
      )}
      {choosingRunner && !loading && !loadError && !accessRequired && !editor && !review
        && (runners.length !== 1 || (!busy && actionError)) && (
        <Dialog title={runners.length === 1 ? "Deployment preview" : "Choose a runner"} busy={busy} close={() => navigate('builder')}>
          <form className="stack" onSubmit={(event) => {
            event.preventDefault();
            if (runner) void previewDraft(runner.id);
          }}>
            {runner ? (
              <label>Runner
                <select className="input" aria-label="Runner" value={runner.id} onChange={(event) => { setSelected(event.target.value); setActionError(''); }} disabled={busy}>
                  {runners.map((entry) => <option key={entry.id} value={entry.id}>{entry.id} · {entry.basePath}</option>)}
                </select>
              </label>
            ) : <p>Add a runner to deploy the editor YAML.</p>}
            {actionError && <p role="alert" className="operations-error">{actionError}</p>}
            <div className="row operations-actions">
              <button className="button secondary" type="button" disabled={busy} onClick={() => navigate('builder')}>Cancel</button>
              {runner ? <button className="button" type="submit" disabled={busy}>Preview deployment</button>
                : <button className="button" type="button" onClick={openCreate}>Add runner</button>}
            </div>
          </form>
        </Dialog>
      )}
      {editor && !review && !accessRequired && (
        <Dialog title={editor.kind === 'create' ? 'Add runner' : 'Edit runner configuration'} busy={busy} close={() => setEditor(undefined)}>
          <form className="stack" onSubmit={(event) => { event.preventDefault(); void submitEditor(editor); }}>
            {actionError && <p role="alert" className="operations-error">{actionError}</p>}
            <label>Configuration source
              <select className="input" aria-label="Configuration source" value={editor.mode} onChange={(event) => setEditor({ ...editor, mode: event.target.value as Editor['mode'] })}>
                <option value="inline">Inline YAML</option><option value="path">Server path</option>
              </select>
            </label>
            {editor.mode === 'inline' ? (
              <>
                <button type="button" className="button secondary" disabled={busy} onClick={() => setEditor({ ...editor, content: useAppStore.getState().toYaml() })}>Use editor YAML</button>
                <label>Configuration YAML<textarea className="input" rows={12} value={editor.content} required onChange={(event) => setEditor({ ...editor, content: event.target.value })} /></label>
              </>
            ) : <label>Config path<input className="input" value={editor.path} required onChange={(event) => setEditor({ ...editor, path: event.target.value })} /></label>}
            <label>Base path<input className="input" value={editor.mount} onChange={(event) => setEditor({ ...editor, mount: event.target.value })} /></label>
            <div className="row operations-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={() => setEditor(undefined)}>Cancel</button>
              <button className="button" type="submit" disabled={busy}>{editor.kind === 'create' ? 'Add runner' : 'Preview changes'}</button>
            </div>
          </form>
        </Dialog>
      )}
      {review && !accessRequired && (
        <Dialog title="Review runner release" busy={busy} close={closeReview}>
          <p>Validation passed.</p>
          <p>Runner <strong>{review.runner}</strong> · <code>{review.preview.afterBasePath}</code></p>
          {review.preview.beforeBasePath !== review.preview.afterBasePath && <p>Mount path {review.preview.beforeBasePath} → {review.preview.afterBasePath}</p>}
          <h3>Behavior changes</h3>
          {changes ? <pre>{changes}</pre> : <p>{changes === undefined ? 'Behavior comparison unavailable. See the full YAML diff.' : 'No behavior changes in YAML.'}</p>}
          <details key={review.preview.candidate}>
            <summary>Full YAML diff</summary>
            <pre>{releaseDiff(review.preview.before, review.preview.after) || 'No YAML changes.'}</pre>
          </details>
          {review.preview.plugins.length > 0 && (
            <div>
              <h3>Resolved GitHub commits</h3>
              {review.preview.plugins.map((pin, index) => {
                const previous = review.preview.previousPlugins.find((candidate) => candidate.repo === pin.repo && candidate.ref === pin.ref);
                return <p key={index}>{pin.repo}@{pin.ref} · {previous?.commit && previous.commit !== pin.commit ? `${previous.commit} → ` : ''}{pin.commit ?? pin.digest}</p>;
              })}
            </div>
          )}
          {actionError && <p role="alert" className="operations-error">{actionError}</p>}
          <div className="row operations-actions">
            <button className="button secondary" disabled={busy} onClick={closeReview}>Cancel</button>
            <button className="button" disabled={busy} onClick={() => void apply(review)}>{review.change.rollbackTo ? 'Apply rollback' : 'Apply release'}</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
