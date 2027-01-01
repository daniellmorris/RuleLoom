import React, { useMemo } from 'react';
import defaultLayout from './config/layout.default.json';
import { PluginApiProvider } from './state/pluginApi';
import type { LayoutRegionId, PuckBlockDescriptor, PuckLayout } from './types/puckLayout';
import type { ComponentRegistry, RegisteredBlock, RegisteredExtension } from './utils/componentRegistry';
import PuckLayoutEditor from './components/PuckLayoutEditor';
import { buildNodeIndex, useAppStore } from './state/appStore';
import { useFlowStore } from './state/flowStore';

interface AppProps {
  layout?: PuckLayout;
  initialSimulatorOpen?: boolean;
  registry: ComponentRegistry;
  onReloadPlugins?: () => void;
  pluginErrors?: string[];
  reloadingPlugins?: boolean;
  onUpdateLayout?: (next: PuckLayout) => void;
  onOpenRunners?: (action: 'runners' | 'deploy') => void;
}

interface BlockRendererProps {
  descriptor: PuckBlockDescriptor;
  registry: ComponentRegistry;
  hostProps: BlockHostProps;
}

type BlockHostProps = Pick<AppProps, 'onReloadPlugins' | 'pluginErrors' | 'reloadingPlugins' | 'onUpdateLayout' | 'onOpenRunners'> & {
  layout: PuckLayout;
  registry: ComponentRegistry;
  layoutEditorOpen: boolean;
  onInspectStep: (step: string, flow?: string) => void;
  openLayoutEditor: () => void;
  closeLayoutEditor: () => void;
  onOpenLayoutEditor?: () => void;
  onCloseLayoutEditor?: () => void;
};

const MissingBlock: React.FC<{ descriptor: PuckBlockDescriptor }> = ({ descriptor }) => (
  <div className="panel" style={{ border: '1px dashed var(--muted)', padding: 12 }}>
    <div style={{ fontWeight: 600 }}>Missing block</div>
    <div style={{ color: 'var(--muted)', fontSize: 13 }}>
      Block "{descriptor.name}" is not registered in the component registry.
    </div>
  </div>
);

const BlockRenderer: React.FC<BlockRendererProps> = ({ descriptor, registry, hostProps }) => {
  const registration = registry.resolve(descriptor.name) as RegisteredBlock | undefined;
  if (!registration) return <MissingBlock descriptor={descriptor} />;
  const Component = registration.component as React.ComponentType<any>;
  const props = { ...(descriptor.props ?? {}), ...hostProps };
  return <Component {...props} />;
};

const ExtensionRenderer: React.FC<{ extension: RegisteredExtension; hostProps: BlockHostProps }> = ({ extension, hostProps }) => {
  const Component = extension.value as React.ComponentType<any>;
  return <Component {...hostProps} pluginId={extension.pluginId} extensionName={extension.name} />;
};

const regionSort = (blocks: PuckBlockDescriptor[]) => [...blocks].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

const groupBlocksBySlot = (blocks: PuckBlockDescriptor[]) => {
  const slots = new Map<string, PuckBlockDescriptor[]>();
  regionSort(blocks).forEach((block) => {
    const slot = block.slot ?? 'default';
    const current = slots.get(slot) ?? [];
    slots.set(slot, [...current, block]);
  });
  return Array.from(slots.entries()).map(([slot, grouped]) => ({ slot, blocks: grouped }));
};

const App: React.FC<AppProps> = ({ layout, registry, initialSimulatorOpen = false, onReloadPlugins, pluginErrors, reloadingPlugins, onUpdateLayout, onOpenRunners }) => {
  const appliedLayout = useMemo<PuckLayout>(() => layout ?? (defaultLayout as PuckLayout), [layout]);
  const regions = useMemo(() => appliedLayout.regions ?? appliedLayout.pages?.[0]?.regions ?? [], [appliedLayout]);
  const regionMap = useMemo(() => Object.fromEntries(regions.map((r) => [r.id, r])), [regions]);
  const legacySimulator = regionMap.inspector?.blocks.filter(({ name }) => name === 'SimulatorPanel') ?? [];
  const resolveRegionBlocks = (id: LayoutRegionId) => regionSort(
    (regionMap[id]?.blocks ?? (id === 'simulator' ? legacySimulator : []))
      .filter(({ name }) => id !== 'inspector' || name !== 'SimulatorPanel'),
  );
  const resolveSlots = (id: LayoutRegionId) => groupBlocksBySlot(resolveRegionBlocks(id));
  const [layoutEditorOpen, setLayoutEditorOpen] = React.useState(false);
  const [compactPanel, setCompactPanel] = React.useState<'sidebar' | 'canvas' | 'inspector' | 'simulator'>('canvas');
  const [simulatorOpen, setSimulatorOpen] = React.useState(initialSimulatorOpen);
  const inspectStep = React.useCallback((step: string, flow?: string) => {
    const { flows, closures } = useAppStore.getState().app;
    const hasStep = (definition: (typeof flows)[number]) => buildNodeIndex(definition).byId[step]?.kind === 'step';
    const flowIndex = flows.findIndex((definition) => definition.name === flow && hasStep(definition));
    if (flowIndex >= 0) useFlowStore.getState().setActiveFlow(flowIndex);
    else {
      const closureIndex = closures.findIndex(hasStep);
      if (closureIndex < 0) return;
      useFlowStore.getState().setActiveClosure(closureIndex);
    }
    useFlowStore.getState().selectNode(step);
    setCompactPanel('inspector');
  }, []);
  const hostProps = useMemo(
    () => ({
      onReloadPlugins,
      pluginErrors,
      reloadingPlugins,
      onUpdateLayout,
      onOpenRunners,
      layout: appliedLayout,
      registry,
      layoutEditorOpen,
      onInspectStep: inspectStep,
      openLayoutEditor: () => setLayoutEditorOpen(true),
      closeLayoutEditor: () => setLayoutEditorOpen(false),
      onOpenLayoutEditor: () => setLayoutEditorOpen(true),
      onCloseLayoutEditor: () => setLayoutEditorOpen(false)
    }),
    [onReloadPlugins, pluginErrors, reloadingPlugins, appliedLayout, registry, onUpdateLayout, onOpenRunners, layoutEditorOpen, inspectStep]
  );

  const hasSidebar = resolveRegionBlocks('sidebar').length > 0;
  const hasInspector = resolveRegionBlocks('inspector').length > 0;
  const hasSimulator = resolveRegionBlocks('simulator').length > 0;
  const activePanel = (compactPanel === 'sidebar' && !hasSidebar) || (compactPanel === 'inspector' && !hasInspector) || (compactPanel === 'simulator' && !hasSimulator)
    ? 'canvas'
    : compactPanel;
  const shellClass = !hasSidebar && !hasInspector ? 'app-shell app-shell--wide' : 'app-shell';
  const panelExtensions = useMemo(() => registry.extensions('panel'), [registry]);
  const sidebarPanels = panelExtensions.filter((panel) => ['left', 'sidebar'].includes(String(panel.spec?.slot ?? '')));
  const inspectorPanels = panelExtensions.filter((panel) => !['left', 'sidebar'].includes(String(panel.spec?.slot ?? '')));

  return (
    <PluginApiProvider>
      <div className={shellClass} data-compact-panel={activePanel} data-simulator-open={simulatorOpen} data-has-panel-nav={hasSidebar || hasInspector || hasSimulator}>
        <header className="topbar">
          {hasSimulator && (
            <button type="button" className="button secondary simulator-toggle" aria-controls="editor-simulator" aria-expanded={simulatorOpen} onClick={() => setSimulatorOpen((open) => !open)}>
              Simulator
            </button>
          )}
          {resolveRegionBlocks('header').map((block) => (
            <BlockRenderer key={block.name} descriptor={block} registry={registry} hostProps={hostProps} />
          ))}
        </header>

        {(hasSidebar || hasInspector || hasSimulator) && (
          <nav className="compact-panels" aria-label="Editor panels">
            {hasSidebar && <button type="button" className="button secondary" aria-controls="editor-sidebar" aria-pressed={activePanel === 'sidebar'} onClick={() => setCompactPanel('sidebar')}>Tools</button>}
            <button type="button" className="button secondary" aria-controls="editor-canvas" aria-pressed={activePanel === 'canvas'} onClick={() => setCompactPanel('canvas')}>Canvas</button>
            {hasInspector && <button type="button" className="button secondary" aria-controls="editor-inspector" aria-pressed={activePanel === 'inspector'} onClick={() => setCompactPanel('inspector')}>Inspector</button>}
            {hasSimulator && <button type="button" className="button secondary" aria-controls="editor-simulator" aria-pressed={activePanel === 'simulator'} onClick={() => setCompactPanel('simulator')}>Simulator</button>}
          </nav>
        )}

        <aside id="editor-sidebar" className="rail sidebar">
          <div className="scroll-column">
            <div className="stack">
              {resolveSlots('sidebar').map(({ slot, blocks }) => (
                <React.Fragment key={slot}>
                  {blocks.map((block) => (
                    <BlockRenderer key={`${slot}-${block.name}`} descriptor={block} registry={registry} hostProps={hostProps} />
                  ))}
                </React.Fragment>
              ))}
              {sidebarPanels.map((panel) => (
                <ExtensionRenderer key={`${panel.pluginId ?? 'plugin'}-${panel.name}`} extension={panel} hostProps={hostProps} />
              ))}
            </div>
          </div>
        </aside>

        <main className="canvas-area">
          <div id="editor-canvas" className="canvas-workspace">
            {resolveSlots('canvas').map(({ slot, blocks }) => (
              <React.Fragment key={slot}>
                {blocks.map((block) => (
                  <BlockRenderer key={`${slot}-${block.name}`} descriptor={block} registry={registry} hostProps={hostProps} />
                ))}
              </React.Fragment>
            ))}
          </div>
          {hasSimulator && (
            <section id="editor-simulator" aria-label="Browser simulator" className="simulator-workspace">
              {resolveRegionBlocks('simulator').map((block) => (
                <BlockRenderer key={block.name} descriptor={block} registry={registry} hostProps={hostProps} />
              ))}
            </section>
          )}
        </main>

        <aside id="editor-inspector" className="rail inspector-rail">
          <div className="scroll-column">
            {resolveSlots('inspector').map(({ slot, blocks }) => (
              <React.Fragment key={slot}>
                {blocks.map((block) => (
                  <BlockRenderer key={`${slot}-${block.name}`} descriptor={block} registry={registry} hostProps={hostProps} />
                ))}
              </React.Fragment>
            ))}
            {inspectorPanels.map((panel) => (
              <ExtensionRenderer key={`${panel.pluginId ?? 'plugin'}-${panel.name}`} extension={panel} hostProps={hostProps} />
            ))}
          </div>
        </aside>
      </div>

      {layoutEditorOpen && (
        <div className="modal-backdrop">
          <div className="modal-panel">
            <PuckLayoutEditor
              layout={appliedLayout}
              registry={registry}
              onUpdateLayout={onUpdateLayout}
              open
              onClose={() => setLayoutEditorOpen(false)}
            />
          </div>
        </div>
      )}
    </PluginApiProvider>
  );
};

export default App;
