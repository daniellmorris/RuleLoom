import React, { useCallback, useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import layoutConfig from './config/layout.default.json';
import pluginSourcesConfig from './config/plugins.json';
import type { PuckLayout } from './types/puckLayout';
import type { UiPluginSource } from './types/uiPlugin';
import { createComponentRegistry } from './utils/componentRegistry';
import { loadPlugins } from './utils/uiPluginLoader';
import './styles/global.css';
import DashboardsPage from './views/DashboardsPage';
import { useAppStore } from './state/appStore';
import Runners from './views/operations/Runners';
import AdminEntry from './views/operations/AdminEntry';

(globalThis as any).React = (globalThis as any).React ?? React;
(globalThis as any).ReactDOM = (globalThis as any).ReactDOM ?? ReactDOM;

type Workspace = 'builder' | 'runners' | 'deploy';

function readWorkspace(): Workspace {
  if (window.location.hash === '#deploy') return 'deploy';
  if (['#runners', '#targets', '#deployments'].includes(window.location.hash) || window.location.pathname.startsWith('/admin')) {
    return 'runners';
  }
  return 'builder';
}

const Host: React.FC<{ onSignedOut: () => void }> = ({ onSignedOut }) => {
  const [layout, setLayout] = useState<PuckLayout>(layoutConfig as PuckLayout);
  const [sources, setSources] = useState<UiPluginSource[]>(pluginSourcesConfig as UiPluginSource[]);
  const [registry, setRegistry] = useState(() => createComponentRegistry());
  const [loadingPlugins, setLoadingPlugins] = useState(false);
  const [pluginErrors, setPluginErrors] = useState<string[]>([]);
  const [workspace, setWorkspace] = useState(readWorkspace);
  const [selectedRunner, setSelectedRunner] = useState('');
  const [deploymentNotice, setDeploymentNotice] = useState('');
  const navigate = useCallback((next: Workspace) => {
    if (next !== 'builder') setDeploymentNotice('');
    const base = import.meta.env.BASE_URL;
    const url = next === 'builder' ? base : `${base}#${next}`;
    if (window.location.pathname + window.location.hash !== url) {
      if (readWorkspace() === 'deploy' && next !== 'deploy') window.history.replaceState(null, '', url);
      else window.history.pushState(null, '', url);
    }
    setWorkspace(next);
  }, []);
  useEffect(() => {
    const update = () => setWorkspace(readWorkspace());
    window.addEventListener('popstate', update);
    window.addEventListener('hashchange', update);
    return () => {
      window.removeEventListener('popstate', update);
      window.removeEventListener('hashchange', update);
    };
  }, []);

  const view = useAppStore((s) => s.app.view ?? 'builder');

  const reloadPlugins = useCallback(async () => {
    setLoadingPlugins(true);
    const nextRegistry = createComponentRegistry();

    try {
      if (sources.length) {
        const result = await loadPlugins(sources);
        result.plugins.forEach((plugin) => nextRegistry.registerPluginBlocks(plugin.manifest, plugin.modules));
        setPluginErrors(result.errors);
      } else {
        setPluginErrors([]);
      }
    } catch (err) {
      console.error('Unexpected plugin load failure', err);
      setPluginErrors(['Unexpected plugin load failure']);
    } finally {
      setRegistry(nextRegistry);
      setLoadingPlugins(false);
    }
  }, [sources]);

  useEffect(() => {
    reloadPlugins();
  }, [reloadPlugins]);

  useEffect(() => {
    if (import.meta.hot) {
      import.meta.hot.accept('./config/plugins.json', (mod) => {
        setSources(mod?.default as UiPluginSource[]);
      });
    }
  }, []);

  return (
    <>
      <div hidden={workspace === 'runners'}>
        {view === 'dashboards' ? (
          <DashboardsPage registry={registry} onReloadPlugins={reloadPlugins} pluginErrors={pluginErrors} reloadingPlugins={loadingPlugins} />
        ) : (
          <App
            layout={layout}
            registry={registry}
            initialSimulatorOpen={import.meta.env.MODE === 'demo'}
            onReloadPlugins={reloadPlugins}
            pluginErrors={pluginErrors}
            reloadingPlugins={loadingPlugins}
            onUpdateLayout={setLayout}
            onOpenRunners={navigate}
          />
        )}
      </div>
      {workspace === 'builder' && deploymentNotice && (
        <div className="panel row deployment-notice">
          <span role="status">{deploymentNotice}</span>
          <button className="button secondary" onClick={() => navigate('runners')}>View runners</button>
          <button className="button tertiary" aria-label="Dismiss deployment notice" onClick={() => setDeploymentNotice('')}>×</button>
        </div>
      )}
      {workspace !== 'builder' && (
        <Runners
          choosingRunner={workspace === 'deploy'} navigate={navigate}
          selected={selectedRunner} setSelected={setSelectedRunner}
          onSignedOut={onSignedOut}
          onDeployed={(runner) => {
            setDeploymentNotice(`Release applied to ${runner}`);
            navigate('builder');
          }}
        />
      )}
    </>
  );
};

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AdminEntry>{(onSignedOut) => <Host onSignedOut={onSignedOut} />}</AdminEntry>
  </React.StrictMode>
);
