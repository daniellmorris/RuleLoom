import { useCallback, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  ActionIcon,
  Badge,
  Box,
  Button,
  Divider,
  Group,
  ScrollArea,
  Stack,
  Tabs,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconDeviceFloppy, IconPlus } from '@tabler/icons-react';
import ReactFlow, {
  Background,
  Connection,
  EdgeChange,
  NodeChange,
  Controls,
  Edge,
  MiniMap,
  Node,
  ReactFlowProvider,
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  useReactFlow,
} from 'reactflow';
import 'reactflow/dist/style.css';
import './FlowBuilder.css';
import type { ClosureDefinition, FlowBranchStep, FlowDefinition, FlowStep } from '../../types/flow';
import FlowSidebar from './FlowSidebar';
import NodeInspector from './NodeInspector';
import SimulationPanel from './SimulationPanel';
import { readDraft, writeDraft } from './drafts';
import { conditionSummary, createsCycle, draftSimulationConfig } from './simulationDraft';

export type PaletteItem = { type: 'invoke' | 'branch'; label: string; closure?: string };

export type FlowBuilderFlowState = {
  id: string;
  name: string;
  description?: string;
  nodes: Node<BuilderNodeData>[];
  edges: Edge[];
};

export type BuilderNodeData = {
  label: string;
  closure?: string;
  assign?: string;
  when?: string;
  parameters?: string;
  typeLabel: string;
};

interface FlowBuilderProps {
  runnerId: string;
  apiBase: string;
  loadConfig: () => Promise<string>;
  flows: FlowDefinition[];
  closures: ClosureDefinition[];
}

function isBranchStep(step: FlowStep): step is FlowBranchStep {
  return 'cases' in step && Array.isArray(step.cases);
}

function createNodeFromStep(step: FlowDefinition['steps'][number], index: number): Node<BuilderNodeData> {
  const inlineBranch = isBranchStep(step);
  const branch = inlineBranch
    ? { cases: step.cases, otherwise: step.otherwise }
    : step.closure === 'core.branch' ? step.parameters ?? {} : undefined;
  const label = branch
    ? `Branch (${(Array.isArray(branch.cases) ? branch.cases.length : 0) + (Array.isArray(branch.otherwise) && branch.otherwise.length ? 1 : 0)} paths)`
    : `Invoke ${inlineBranch ? 'core.branch' : step.closure}`;
  return {
    id: `step-${index}`,
    position: { x: index * 220, y: 120 },
    data: {
      label,
      closure: inlineBranch ? undefined : step.closure,
      assign: inlineBranch ? undefined : step.assign,
      when: !inlineBranch && step.when ? conditionSummary(step.when) : undefined,
      parameters: branch ? JSON.stringify(branch, null, 2) : !inlineBranch && step.parameters ? JSON.stringify(step.parameters, null, 2) : '',
      typeLabel: branch ? 'branch' : 'invoke',
    },
    style: {
      border: `1px solid ${branch ? 'var(--mantine-color-purple-5)' : 'var(--mantine-color-indigo-5)'}`,
      borderRadius: 12,
      padding: 12,
      background: branch ? 'var(--mantine-color-purple-0)' : 'var(--mantine-color-indigo-0)',
      minWidth: 180,
    },
  };
}

function flowToState(flow: FlowDefinition, index: number): FlowBuilderFlowState {
  const nodes = (flow.steps ?? []).map((step, stepIndex) => createNodeFromStep(step, stepIndex));
  const edges: Edge[] = [];
  nodes.forEach((node, nodeIndex) => {
    const prev = nodes[nodeIndex - 1];
    if (prev) {
      edges.push({ id: `edge-${prev.id}-${node.id}`, source: prev.id, target: node.id });
    }
  });
  return {
    id: flow.name ?? `flow-${index + 1}`,
    name: flow.name ?? `Flow ${index + 1}`,
    description: flow.description,
    nodes,
    edges,
  };
}

function createBlankFlow(seed: number): FlowBuilderFlowState {
  return {
    id: `draft-${seed}`,
    name: `Draft flow ${seed}`,
    description: 'New canvas for experimenting with steps and closures.',
    nodes: [],
    edges: [],
  };
}

function FlowBuilderCanvas({ flows, closures, runnerId, apiBase, loadConfig }: FlowBuilderProps) {
  const reactFlowWrapper = useRef<HTMLDivElement | null>(null);
  const { project } = useReactFlow();
  const source = JSON.stringify(flows);
  const [initial] = useState(() => {
    const saved = readDraft(() => localStorage, runnerId, source);
    const defaults = flows.length ? flows.map(flowToState) : [createBlankFlow(1)];
    if (saved) {
      const sources = new Map(defaults.map((flow) => [flow.id, flow.nodes]));
      const flowStateMap = Object.fromEntries(Object.entries(saved.flowStateMap).map(([id, flow]) => {
        const sourceNodes = new Map(sources.get(id)?.map((node) => [node.id, node.data]));
        const nodes = flow.nodes.map((node) => {
          const original = sourceNodes.get(node.id);
          if (original?.typeLabel !== 'branch'
            || (node.data.typeLabel !== 'branch' && node.data.closure !== 'core.branch')) return node;
          return { ...node, data: { ...node.data, typeLabel: 'branch', parameters: node.data.parameters ?? original.parameters } };
        });
        return [id, { ...flow, nodes }];
      }));
      return { ...saved, flowStateMap };
    }
    return {
      flowStateMap: Object.fromEntries(defaults.map((flow) => [flow.id, flow])),
      activeFlowId: defaults[0].id,
    };
  });
  const [flowStateMap, setFlowStateMap] = useState(initial.flowStateMap);
  const [activeFlowId, setActiveFlowId] = useState(initial.activeFlowId);

  const saveDraft = () => {
    try {
      writeDraft(localStorage, runnerId, { source, flowStateMap, activeFlowId });
      notifications.show({ title: 'Draft saved locally', message: 'This browser will restore the draft when you reopen the runner.' });
    } catch {
      notifications.show({ title: 'Could not save draft', message: 'Browser storage is unavailable or full.', color: 'red' });
    }
  };

  const activeFlow = flowStateMap[activeFlowId] ?? flowStateMap[initial.activeFlowId];

  const nodes = activeFlow?.nodes ?? [];
  const edges = activeFlow?.edges ?? [];
  const updateActiveFlow = useCallback((update: (flow: FlowBuilderFlowState) => FlowBuilderFlowState) => {
    setFlowStateMap((current) => {
      const flow = current[activeFlowId];
      return flow ? { ...current, [activeFlowId]: update(flow) } : current;
    });
  }, [activeFlowId]);
  const onNodesChange = useCallback((changes: NodeChange[]) => {
    updateActiveFlow((flow) => ({ ...flow, nodes: applyNodeChanges(changes, flow.nodes) }));
  }, [updateActiveFlow]);
  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    updateActiveFlow((flow) => ({ ...flow, edges: applyEdgeChanges(changes, flow.edges) }));
  }, [updateActiveFlow]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [rightPanelTab, setRightPanelTab] = useState<string>('inspect');

  const selectFlow = (id: string) => {
    setSelectedNodeId(null);
    setActiveFlowId(id);
  };

  const selectedNode = useMemo(
    () => nodes.find((node) => node.id === selectedNodeId),
    [nodes, selectedNodeId],
  );

  const addNode = useCallback(
    (item: PaletteItem, position?: { x: number; y: number }) => {
      const index = nodes.length;
      const basePosition = position ?? { x: 120 + index * 120, y: 160 };
      const nodeId = `builder-${Date.now()}-${index}`;
      const newNode: Node<BuilderNodeData> = {
        id: nodeId,
        position: basePosition,
        data: {
          label: item.label,
          closure: item.closure,
          typeLabel: item.type,
          parameters: item.type === 'invoke' ? '' : undefined,
        },
        style: {
          border: `1px dashed ${item.type === 'branch' ? 'var(--mantine-color-purple-5)' : 'var(--mantine-color-indigo-5)'}`,
          borderRadius: 12,
          padding: 12,
          background: 'var(--mantine-color-dark-7)',
          color: 'var(--mantine-color-gray-0)',
          minWidth: 200,
        },
      };

      updateActiveFlow((flow) => {
        const previous = flow.nodes[flow.nodes.length - 1];
        return {
          ...flow,
          nodes: [...flow.nodes, newNode],
          edges: previous
            ? [...flow.edges, { id: `edge-${previous.id}-${nodeId}`, source: previous.id, target: nodeId }]
            : flow.edges,
        };
      });
      setSelectedNodeId(nodeId);
    },
    [nodes.length, updateActiveFlow],
  );

  const onDrop = useCallback(
    (event: DragEvent) => {
      event.preventDefault();
      const payload = event.dataTransfer.getData('application/ruleloom-node');
      if (!payload) return;
      const item = JSON.parse(payload) as PaletteItem;
      const bounds = reactFlowWrapper.current?.getBoundingClientRect();
      const position = project({
        x: event.clientX - (bounds?.left ?? 0),
        y: event.clientY - (bounds?.top ?? 0),
      });
      addNode(item, position);
    },
    [addNode, project],
  );

  const onDragOver = useCallback((event: DragEvent) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }, []);

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target) return;
      if (createsCycle(edges, connection.source, connection.target)) {
        notifications.show({ title: 'Connection would create a loop', message: 'Choose a step that does not connect back to the source.', color: 'red' });
        return;
      }
      updateActiveFlow((flow) => ({ ...flow, edges: addEdge(connection, flow.edges) }));
    },
    [edges, updateActiveFlow],
  );

  const handleUpdateNode = (id: string, data: Partial<BuilderNodeData>) => {
    updateActiveFlow((flow) => ({
      ...flow,
      nodes: flow.nodes.map((node) => node.id === id ? { ...node, data: { ...node.data, ...data } } : node),
    }));
  };

  const handleDeleteNode = (id: string) => {
    updateActiveFlow((flow) => ({
      ...flow,
      nodes: flow.nodes.filter((node) => node.id !== id),
      edges: flow.edges.filter((edge) => edge.source !== id && edge.target !== id),
    }));
    setSelectedNodeId(null);
  };

  const handleCreateFlow = () => {
    let seed = 1;
    while (flowStateMap[`draft-${seed}`]) seed += 1;
    const newFlow = createBlankFlow(seed);
    setFlowStateMap((current) => ({ ...current, [newFlow.id]: newFlow }));
    selectFlow(newFlow.id);
  };

  const handleChangeFlowMeta = (patch: Partial<Pick<FlowBuilderFlowState, 'name' | 'description'>>) => {
    updateActiveFlow((flow) => ({ ...flow, ...patch }));
  };

  return (
    <div className="builder-container">
      <div className="builder-layout">
        <FlowSidebar
          flows={Object.values(flowStateMap)}
          activeFlowId={activeFlowId}
          closures={closures}
          onSelectFlow={selectFlow}
          onCreateFlow={handleCreateFlow}
          onAddNode={addNode}
        />

        <Box className="builder-workspace">
          <Stack gap="sm" style={{ height: '100%' }}>
            <Group justify="space-between" align="center">
              <Stack gap={2}>
                <Title order={5}>Canvas</Title>
                <Text size="sm" c="dimmed">
                  Drag closures from the palette, wire steps together, and edit properties in the inspector.
                </Text>
              </Stack>
              <Group gap="xs">
                <Button variant="light" leftSection={<IconDeviceFloppy size={16} />} onClick={saveDraft}>
                  Save draft locally
                </Button>
                <ActionIcon variant="subtle" color="red" aria-label="New flow" onClick={handleCreateFlow}>
                  <IconPlus size={16} />
                </ActionIcon>
              </Group>
            </Group>

            <div className="builder-editor">
              <Box
                ref={reactFlowWrapper}
                className="builder-graph"
              >
                <ReactFlow
                  nodes={nodes}
                  edges={edges}
                  onNodesChange={onNodesChange}
                  onEdgesChange={onEdgesChange}
                  onConnect={handleConnect}
                  onDrop={onDrop}
                  onDragOver={onDragOver}
                  onNodeClick={(_, node) => setSelectedNodeId(node.id)}
                  fitView
                  panOnScroll
                  snapToGrid
                  snapGrid={[16, 16]}
                >
                  <MiniMap pannable zoomable />
                  <Controls />
                  <Background gap={16} color="#2a2d34" />
                </ReactFlow>
              </Box>

              <Box p="md" className="builder-inspector" style={{ border: '1px solid var(--mantine-color-dark-5)', borderRadius: 12 }}>
                <Tabs value={rightPanelTab} onChange={(value) => setRightPanelTab(value ?? 'inspect')}>
                  <Tabs.List grow>
                    <Tabs.Tab value="inspect">Inspector</Tabs.Tab>
                    <Tabs.Tab value="simulate">Simulation</Tabs.Tab>
                  </Tabs.List>
                  <Tabs.Panel value="inspect">
                    <Stack gap="sm" mt="sm" style={{ height: '100%' }}>
                      <Group justify="space-between" align="center">
                        <Title order={6} size="sm">
                          Inspector
                        </Title>
                        <Badge color="gray" variant="light">
                          {nodes.length} node{nodes.length === 1 ? '' : 's'}
                        </Badge>
                      </Group>
                      <Stack gap="xs">
                        <TextInput
                          label="Flow name"
                          value={activeFlow?.name ?? ''}
                          onChange={(event) => handleChangeFlowMeta({ name: event.currentTarget.value })}
                        />
                        <TextInput
                          label="Description"
                          value={activeFlow?.description ?? ''}
                          onChange={(event) => handleChangeFlowMeta({ description: event.currentTarget.value })}
                        />
                      </Stack>
                      <Divider label="Node details" labelPosition="center" />
                      <ScrollArea h={380} type="auto">
                        <NodeInspector
                          node={selectedNode}
                          closures={closures}
                          onUpdate={handleUpdateNode}
                          onDelete={handleDeleteNode}
                        />
                      </ScrollArea>
                      {!selectedNode && (
                        <Text size="sm" c="dimmed">
                          Select or drop a node to edit its configuration.
                        </Text>
                      )}
                    </Stack>
                  </Tabs.Panel>
                  <Tabs.Panel value="simulate">
                    <SimulationPanel
                      key={activeFlowId}
                      flowName={activeFlow?.name ?? activeFlowId}
                      apiBase={apiBase}
                      loadConfig={async () => activeFlow ? draftSimulationConfig(await loadConfig(), activeFlow) : loadConfig()}
                    />
                  </Tabs.Panel>
                </Tabs>
              </Box>
            </div>
          </Stack>
        </Box>
      </div>
    </div>
  );
}

export default function FlowBuilder(props: FlowBuilderProps) {
  return (
    <ReactFlowProvider>
      <FlowBuilderCanvas key={JSON.stringify([props.runnerId, props.flows])} {...props} />
    </ReactFlowProvider>
  );
}
