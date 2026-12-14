import './visualizer.css';
import { useMemo, useState, useEffect } from 'react';
import {
  AppShell,
  Burger,
  Button,
  Group,
  Modal,
  NavLink,
  ScrollArea,
  Stack,
  Text,
  TextInput,
  Title,
  Tabs,
  Badge,
  ActionIcon,
  Divider,
  Tooltip,
  Loader,
  Box,
  SegmentedControl,
  Textarea,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconPlus, IconRefresh, IconTrash, IconEdit } from '@tabler/icons-react';
import RunnerVisualizer from './components/RunnerVisualizer';
import ClosureInspector from './components/ClosureInspector';
import FlowInspector from './components/FlowInspector';
import FlowBuilder from './components/builder/FlowBuilder';
import type { FlowDefinition, ClosureDefinition } from './types/flow';

import { releaseDiff } from './releaseDiff';

const API_BASE = import.meta.env.VITE_API_BASE ?? '/api';

type PluginPin = { repo: string; ref: string; commit: string | null; digest: string };
type RunnerRelease = { id: string; appliedAt: string; basePath: string; plugins: PluginPin[]; replayable: boolean };
type ReleasePlan = { runnerId: string; change: Record<string, string> };
type ReleasePreview = {
  active: string; candidate: string; before: string; after: string;
  beforeBasePath: string; afterBasePath: string; previousPlugins: PluginPin[]; plugins: PluginPin[];
};

interface RunnerSummary {
  id: string;
  basePath: string;
  configPath: string;
  configSource: 'path' | 'inline';
  hasGithubPlugins?: boolean;
  revision?: string;
  createdAt: string;
  routes: Array<{ method: string; path: string; flow: string; inputId?: string }>;
  scheduler: {
    jobs: Array<{ name: string; flow?: string; interval?: string | number; cron?: string; timeout?: string | number | boolean; enabled?: boolean; inputId?: string }>;
    states: Array<{ name: string; runs: number; lastRun?: string; lastResult?: unknown; lastError?: string }>;
  };
  flows: FlowDefinition[];
  closures: ClosureDefinition[];
}

async function fetchJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text();
    let message = text || res.statusText;
    try {
      const parsed = JSON.parse(text) as { message?: string; errors?: Array<{ path?: string; message?: string }> };
      const details = Array.isArray(parsed.errors) ? parsed.errors.map((issue) =>
        issue.path ? `${issue.path} — ${issue.message}` : issue.message).filter(Boolean) : [];
      message = [parsed.message, ...details].filter(Boolean).join('\n') || message;
    } catch {
      // Plain-text errors can be displayed as received.
    }
    throw new Error(message);
  }
  return res.json();
}

function useRunners() {
  return useQuery<RunnerSummary[]>({
    queryKey: ['runners'],
    queryFn: () => fetchJSON(`${API_BASE}/runners`),
  });
}

function useRunnerDetail(id?: string) {
  return useQuery<RunnerSummary>({
    queryKey: ['runner', id],
    queryFn: () => fetchJSON(`${API_BASE}/runners/${id}`),
    enabled: Boolean(id),
  });
}

function useRunnerConfig(id?: string, enabled?: boolean) {
  return useQuery<{ id: string; config: string; source: 'path' | 'inline' }>({
    queryKey: ['runner-config', id],
    queryFn: () => fetchJSON(`${API_BASE}/runners/${id}/config`),
    enabled: Boolean(id) && Boolean(enabled),
  });
}

export default function App() {
  const [mobileOpened, { toggle: toggleMobile, close: closeMobile }] = useDisclosure();
  const [createOpened, { open: openCreate, close: closeCreate }] = useDisclosure();
  const [configPath, setConfigPath] = useState('');
  const [configContent, setConfigContent] = useState('');
  const [createMode, setCreateMode] = useState<'path' | 'inline'>('inline');
  const [basePath, setBasePath] = useState('');
  const [selectedRunnerId, setSelectedRunnerId] = useState<string | undefined>(undefined);
  const [editOpened, setEditOpened] = useState(false);
  const [editContent, setEditContent] = useState('');
  const [editBasePath, setEditBasePath] = useState('');
  const [editMode, setEditMode] = useState<'path' | 'inline'>('inline');
  const [editConfigPath, setEditConfigPath] = useState('');
  const [historyOpened, setHistoryOpened] = useState(false);
  const [review, setReview] = useState<{ plan: ReleasePlan; preview: ReleasePreview }>();
  const [releaseError, setReleaseError] = useState('');
  const [runnerTab, setRunnerTab] = useState<string | null>('routes');
  const [visualMode, setVisualMode] = useState<'flow' | 'closures'>('flow');
  const queryClient = useQueryClient();

  const { data: runners, isLoading: runnersLoading } = useRunners();
  const { data: runnerDetail, isLoading: detailLoading } = useRunnerDetail(selectedRunnerId);
  const runnerConfigQuery = useRunnerConfig(selectedRunnerId, editOpened);

  const history = useQuery<{ active: string; releases: RunnerRelease[] }>({
    queryKey: ['runner-releases', selectedRunnerId],
    queryFn: () => fetchJSON(`${API_BASE}/runners/${selectedRunnerId}/releases`),
    enabled: historyOpened && Boolean(selectedRunnerId),
  });

  const handleOpenCreate = () => {
    setConfigPath('');
    setConfigContent('');
    setBasePath('');
    setCreateMode('inline');
    openCreate();
  };

  const handleOpenEdit = () => {
    if (!runnerDetail) return;
    setEditContent(runnerConfigQuery.data?.config ?? '');
    setEditConfigPath(runnerDetail.configPath ?? '');
    setEditBasePath(runnerDetail.basePath ?? '');
    setEditMode(runnerDetail.configSource);
    setReleaseError('');
    setEditOpened(true);
  };

  const createRunnerMutation = useMutation({
    mutationFn: async () => {
      const payload: Record<string, unknown> = {};
      if (basePath.trim()) payload.basePath = basePath.trim();
      if (createMode === 'inline') {
        if (!configContent.trim()) throw new Error('Configuration content is required');
        payload.configContent = configContent;
      } else {
        if (!configPath.trim()) throw new Error('Config path is required');
        payload.configPath = configPath.trim();
      }
      return fetchJSON<RunnerSummary>(`${API_BASE}/runners`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    },
    onSuccess: (data: RunnerSummary) => {
      notifications.show({ title: 'Runner created', message: `Runner ${data.id} mounted at ${data.basePath}`, color: 'green' });
      setConfigPath('');
      setConfigContent('');
      setBasePath('');
      queryClient.invalidateQueries({ queryKey: ['runners'] });
      setSelectedRunnerId(data.id);
      closeCreate();
    },
    onError: (error: unknown) => {
      notifications.show({ title: 'Failed to create runner', message: error instanceof Error ? error.message : String(error), color: 'red' });
    },
  });

  const previewRelease = useMutation({
    mutationFn: async (plan: ReleasePlan) => {
      const preview = await fetchJSON<ReleasePreview>(`${API_BASE}/runners/${plan.runnerId}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(plan.change),
      });
      return { plan, preview };
    },
    onMutate: () => { setReview(undefined); setReleaseError(''); },
    onSuccess: setReview,
    onError: (error: Error) => {
      setReleaseError(error.message);
      if (!editOpened && !historyOpened) notifications.show({ title: 'Release preview failed', message: error.message, color: 'red' });
    },
  });

  const applyRelease = useMutation({
    mutationFn: ({ plan, preview }: { plan: ReleasePlan; preview: ReleasePreview }) =>
      fetchJSON<RunnerSummary>(`${API_BASE}/runners/${plan.runnerId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...plan.change, expectedRelease: preview.active, candidate: preview.candidate }),
      }),
    onSuccess: (runner) => {
      notifications.show({ title: 'Release applied', message: `Runner ${runner.id} reloaded.`, color: 'green' });
      queryClient.setQueryData(['runner', runner.id], runner);
      queryClient.invalidateQueries({ queryKey: ['runners'] });
      queryClient.invalidateQueries({ queryKey: ['runner-config', runner.id] });
      queryClient.invalidateQueries({ queryKey: ['runner-releases', runner.id] });
      setReview(undefined);
      setEditOpened(false);
    },
    onError: (error: Error) => setReleaseError(error.message),
  });

  const reviewEdit = () => {
    if (!selectedRunnerId) return;
    const change: Record<string, string> = {};
    if (editBasePath.trim()) change.basePath = editBasePath.trim();
    if (editMode === 'inline') change.configContent = editContent;
    else change.configPath = editConfigPath.trim();
    previewRelease.mutate({ runnerId: selectedRunnerId, change });
  };

  const deleteRunnerMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`${API_BASE}/runners/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(await res.text());
      return id;
    },
    onSuccess: (id) => {
      notifications.show({ title: 'Runner removed', message: `Runner ${id} deleted`, color: 'green' });
      queryClient.invalidateQueries({ queryKey: ['runners'] });
      if (selectedRunnerId === id) setSelectedRunnerId(undefined);
    },
    onError: (error: unknown) => {
      notifications.show({ title: 'Failed to delete runner', message: error instanceof Error ? error.message : String(error), color: 'red' });
    },
  });

  const visualizerData = useMemo(() => {
    if (!runnerDetail) return null;
    return {
      id: runnerDetail.id,
      routes: runnerDetail.routes,
      scheduler: runnerDetail.scheduler,
      flows: runnerDetail.flows,
      closures: runnerDetail.closures,
    };
  }, [runnerDetail]);

  useEffect(() => {
    if (runnerDetail) {
      setEditBasePath(runnerDetail.basePath);
      setEditConfigPath(runnerDetail.configPath);
      setEditMode(runnerDetail.configSource);
    } else {
      setEditBasePath('');
      setEditConfigPath('');
      setEditMode('inline');
    }
  }, [runnerDetail]);

  useEffect(() => {
    setRunnerTab('routes');
    setVisualMode('flow');
  }, [selectedRunnerId]);

  useEffect(() => {
    if (runnerConfigQuery.data) {
      setEditContent(runnerConfigQuery.data.config);
    }
  }, [runnerConfigQuery.data]);

  return (
    <AppShell
      header={{ height: 60 }}
      navbar={{ width: 280, breakpoint: 'sm', collapsed: { mobile: !mobileOpened } }}
      padding="md"
    >
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between" gap="xs" wrap="nowrap">
          <Group gap="xs" wrap="nowrap" miw={0}>
            <Burger opened={mobileOpened} onClick={toggleMobile} hiddenFrom="sm" size="sm" aria-label="Toggle runner list" />
            <Title order={3} fz="lg" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>RuleLoom Orchestrator</Title>
          </Group>
          <Group gap="xs" wrap="nowrap" style={{ flexShrink: 0 }}>
            <Tooltip label="Refresh runners">
              <ActionIcon
                aria-label="Refresh runners"
                onClick={() => queryClient.invalidateQueries({ queryKey: ['runners'] })}
                variant="light"
                size="lg"
              >
                <IconRefresh size={18} />
              </ActionIcon>
            </Tooltip>
            <Button leftSection={<IconPlus size={18} />} onClick={handleOpenCreate}>
              Add Runner
            </Button>
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Navbar>
        <AppShell.Section grow component={ScrollArea} px="xs">
          <Stack>
            {runnersLoading && <Loader size="sm" />}
            {runners?.map((runner) => (
              <NavLink
                key={runner.id}
                label={
                  <Group justify="space-between">
                    <Text fw={500}>{runner.id}</Text>
                    <Badge>{runner.basePath}</Badge>
                  </Group>
                }
                description={
                  runner.configSource === 'inline' ? 'Inline configuration' : runner.configPath
                }
                active={selectedRunnerId === runner.id}
                onClick={() => {
                  setSelectedRunnerId(runner.id);
                  closeMobile();
                }}
                rightSection={
                  <ActionIcon
                    color="red"
                    variant="subtle"
                    onClick={(event) => {
                      event.stopPropagation();
                      deleteRunnerMutation.mutate(runner.id);
                    }}
                  >
                    <IconTrash size={16} />
                  </ActionIcon>
                }
              />
            ))}
            {!runnersLoading && runners && runners.length === 0 && (
              <Text c="dimmed" ta="center">
                No runners configured yet.
              </Text>
            )}
          </Stack>
        </AppShell.Section>
      </AppShell.Navbar>

      <AppShell.Main>
        <Stack>
          {detailLoading && selectedRunnerId && <Loader />}
          {!selectedRunnerId && <Text>Select a runner to view details.</Text>}
          {runnerDetail && (
            <Stack>
              <Group justify="space-between" align="flex-start">
                <Stack gap="xs">
                  <Title order={4} style={{ overflowWrap: 'anywhere' }}>{runnerDetail.id}</Title>
                  <Text c="dimmed">Mounted at {runnerDetail.basePath}</Text>
                  <Text size="sm">
                    {runnerDetail.configSource === 'inline'
                      ? 'Configuration stored inline on the orchestrator'
                      : `Server config path: ${runnerDetail.configPath}`}
                  </Text>
                  {runnerDetail.configSource === 'path' && (
                    <Text size="xs" c="dimmed">
                      Paths are resolved relative to the orchestrator host.
                    </Text>
                  )}
                </Stack>
                <Group gap="xs">
                  <Badge variant="light" color={runnerDetail.configSource === 'inline' ? 'blue' : 'gray'}>
                    {runnerDetail.configSource === 'inline' ? 'Inline config' : 'Server path'}
                  </Badge>
                  <Badge>{new Date(runnerDetail.createdAt).toLocaleString()}</Badge>
                  <Badge color={runnerDetail.scheduler.jobs.length > 0 ? 'green' : 'gray'}>
                    {runnerDetail.scheduler.jobs.length} jobs
                  </Badge>
                  <Badge color={runnerDetail.closures.length > 0 ? 'indigo' : 'gray'}>
                    {runnerDetail.closures.length} closures
                  </Badge>
                  {runnerDetail.hasGithubPlugins && (
                    <Button
                      size="sm"
                      leftSection={<IconRefresh size={16} />}
                      variant="light"
                      loading={previewRelease.isPending}
                      onClick={() => previewRelease.mutate({
                        runnerId: runnerDetail.id, change: { basePath: runnerDetail.basePath },
                      })}
                    >
                      Refresh GitHub plugins
                    </Button>
                  )}
                  <Button size="sm" variant="light" onClick={() => { setReleaseError(''); setHistoryOpened(true); }}>
                    Release history
                  </Button>
                  <Button
                    size="sm"
                    leftSection={<IconEdit size={16} />}
                    variant="light"
                    onClick={handleOpenEdit}
                  >
                    Edit
                  </Button>
                </Group>
              </Group>
              <Divider />
              <Tabs value={runnerTab} onChange={setRunnerTab}>
                <Tabs.List>
                  <Tabs.Tab value="routes">Routes</Tabs.Tab>
                  <Tabs.Tab value="scheduler">Scheduler</Tabs.Tab>
                  <Tabs.Tab value="closures">Closures</Tabs.Tab>
                  <Tabs.Tab value="visual">Visualizer</Tabs.Tab>
                  <Tabs.Tab value="builder">Builder (beta)</Tabs.Tab>
                </Tabs.List>

                <Tabs.Panel value="routes">
                  <Stack my="md">
                    {runnerDetail.routes.length === 0 && <Text c="dimmed">No routes configured.</Text>}
                    {runnerDetail.routes.map((route) => (
                      <Group key={`${route.inputId ?? ""}-${route.method}-${route.path}`} justify="space-between" className="route-item">
                        <Group>
                          <Badge color="blue" variant="light">
                            {route.method.toUpperCase()}
                          </Badge>
                          <Text fw={500}>{route.path}</Text>
                          {route.inputId && <Badge variant="outline">{route.inputId}</Badge>}
                        </Group>
                        <Text size="sm" c="dimmed">
                          Flow: {route.flow}
                        </Text>
                      </Group>
                    ))}
                  </Stack>
                </Tabs.Panel>

                <Tabs.Panel value="scheduler">
                  <Stack my="md">
                    {runnerDetail.scheduler.jobs.length === 0 && <Text c="dimmed">No scheduled jobs.</Text>}
                    {runnerDetail.scheduler.jobs.map((job) => (
                      <Box key={`${job.inputId ?? ""}-${job.name}`} p="sm" style={{ borderRadius: "var(--mantine-radius-md)", border: '1px solid var(--mantine-color-dark-5)' }}>
                        <Group justify="space-between">
                          <Group gap="xs"><Text fw={600}>{job.name}</Text>{job.inputId && <Badge variant="outline">{job.inputId}</Badge>}</Group>
                          <Badge color={job.enabled === false ? 'gray' : 'green'}>{job.enabled === false ? 'disabled' : 'active'}</Badge>
                        </Group>
                        <Text size="sm" c="dimmed">
                          {job.cron ? `Cron: ${job.cron}` : job.interval ? `Interval: ${job.interval}` : job.timeout ? `Timeout: ${job.timeout}` : ''}
                        </Text>
                        <Text size="sm">
                          Runs:{' '}
                          {runnerDetail.scheduler.states.find((state) => state.name === job.name)?.runs ?? 0}
                        </Text>
                      </Box>
                    ))}
                  </Stack>
                </Tabs.Panel>

                <Tabs.Panel value="closures">
                  <Stack my="md">
                    {runnerDetail.closures.length === 0 && <Text c="dimmed">No closures defined.</Text>}
                    {runnerDetail.closures.map((closure, index) => {
                      const key = `${closure.type}-${closure.name ?? index}`;
                      return (
                        <Box key={key} p="sm" style={{ borderRadius: "var(--mantine-radius-md)", border: '1px solid var(--mantine-color-dark-5)' }}>
                          <Group justify="space-between" align="flex-start">
                            <Stack gap={2}>
                              <Group gap="xs">
                                <Badge color="violet" variant="light">
                                  {closure.type}
                                </Badge>
                                {closure.name && <Text fw={600}>{closure.name}</Text>}
                              </Group>
                              {closure.description && (
                                <Text size="sm" c="dimmed">
                                  {closure.description}
                                </Text>
                              )}
                            </Stack>
                            <Stack gap={0} align="flex-end">
                              {closure.template && <Badge color="blue">template: {closure.template}</Badge>}
                              {closure.module && <Badge color="cyan">module: {closure.module}</Badge>}
                            </Stack>
                          </Group>
                        </Box>
                      );
                    })}
                  </Stack>
                </Tabs.Panel>

                <Tabs.Panel value="visual">
                  <Stack my="md" gap="md">
                    <Group justify="space-between" align="center" wrap="wrap">
                      <SegmentedControl
                        value={visualMode}
                        onChange={(value) => setVisualMode(value as 'flow' | 'closures')}
                        data={[
                          { label: 'Main flows', value: 'flow' },
                          { label: 'Config closures', value: 'closures' },
                        ]}
                      />
                      <Text size="sm" c="dimmed">
                        {visualMode === 'flow'
                          ? 'Visualizes runner, routes, jobs, and flow steps only.'
                          : 'Browse closures defined in the runner configuration.'}
                      </Text>
                    </Group>
                    {visualMode === 'flow' ? (
                      visualizerData ? (
                        <FlowInspector data={visualizerData} />
                      ) : (
                        <Text c="dimmed">No flow data available.</Text>
                      )
                    ) : runnerDetail.closures.length > 0 ? (
                      <ClosureInspector closures={runnerDetail.closures} />
                    ) : (
                      <Text c="dimmed">No closures defined in configuration.</Text>
                    )}
                  </Stack>
                </Tabs.Panel>

                <Tabs.Panel value="builder">
                  <Stack my="md">
                    <FlowBuilder
                      runnerId={runnerDetail.id}
                      apiBase={API_BASE}
                      loadConfig={async () => (await fetchJSON<{ config: string }>(
                        `${API_BASE}/runners/${runnerDetail.id}/config`,
                      )).config}
                      flows={runnerDetail.flows}
                      closures={runnerDetail.closures}
                    />
                  </Stack>
                </Tabs.Panel>
              </Tabs>
            </Stack>
          )}
        </Stack>
      </AppShell.Main>

      <Modal opened={editOpened} onClose={() => setEditOpened(false)} title="Edit Runner" centered size="lg">
        <Stack>
          {releaseError && !review && <Text role="alert" c="red" style={{ whiteSpace: 'pre-line' }}>{releaseError}</Text>}
          <SegmentedControl
            value={editMode}
            onChange={(value) => setEditMode(value as 'path' | 'inline')}
            data={[
              { label: 'Inline YAML', value: 'inline' },
              { label: 'Server Path', value: 'path' },
            ]}
          />
          {editMode === 'path' ? (
            <TextInput
              label="Config Path"
              placeholder="/absolute/path/to/config.yaml"
              value={editConfigPath}
              onChange={(event) => setEditConfigPath(event.currentTarget.value)}
              required
              description="This path is resolved on the orchestrator server."
            />
          ) : (
            <Stack gap="xs">
              {runnerConfigQuery.isFetching && (
                <Group gap="xs">
                  <Loader size="sm" />
                  <Text size="sm">Loading configuration...</Text>
                </Group>
              )}
              <Textarea
                label="Configuration YAML"
                placeholder="Update runner configuration YAML"
                value={editContent}
                onChange={(event) => setEditContent(event.currentTarget.value)}
                minRows={14}
                autosize
                disabled={runnerConfigQuery.isFetching}
                required
              />
            </Stack>
          )}
          <TextInput
            label="Base Path"
            placeholder="/my-runner"
            value={editBasePath}
            onChange={(event) => setEditBasePath(event.currentTarget.value)}
            description="Leave empty to keep the current base path."
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setEditOpened(false)} disabled={previewRelease.isPending}>
              Cancel
            </Button>
            <Button
              onClick={reviewEdit}
              loading={previewRelease.isPending}
              disabled={editMode === 'inline' ? !editContent.trim() : !editConfigPath.trim()}
            >
              Preview changes
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal opened={historyOpened} onClose={() => setHistoryOpened(false)} title="Release history" centered size="lg">
        <Stack>
          {releaseError && !review && !editOpened && <Text role="alert" c="red" style={{ whiteSpace: 'pre-line' }}>{releaseError}</Text>}
          {history.isLoading && <Text>Loading releases…</Text>}
          {history.error && <Text role="alert" c="red">{history.error.message}</Text>}
          {history.data?.releases.map((release) => (
            <Group key={release.id} justify="space-between">
              <Stack gap={2}>
                <Text>{new Date(release.appliedAt).toLocaleString()} · {release.basePath}</Text>
                {release.plugins.map((pin, index) => <Text key={index} size="xs">{pin.repo}@{pin.commit ?? pin.ref}</Text>)}
              </Stack>
              {release.id === history.data?.active ? <Badge>Active</Badge> : (
                <Button variant="light" disabled={!release.replayable || !selectedRunnerId} loading={previewRelease.isPending}
                  onClick={() => selectedRunnerId && previewRelease.mutate({ runnerId: selectedRunnerId, change: { rollbackTo: release.id } })}>
                  Preview rollback
                </Button>
              )}
            </Group>
          ))}
        </Stack>
      </Modal>

      <Modal opened={Boolean(review)} onClose={() => setReview(undefined)} title="Review runner release" centered size="xl">
        {review && <Stack>
          <Text>Validation passed.</Text>
          {review.preview.beforeBasePath !== review.preview.afterBasePath && (
            <Text>Mount path {review.preview.beforeBasePath} → {review.preview.afterBasePath}</Text>
          )}
          <Text fw={600}>YAML changes</Text>
          <Box component="pre" style={{ whiteSpace: 'pre-wrap', maxHeight: 340, overflow: 'auto' }}>
            {releaseDiff(review.preview.before, review.preview.after) || 'No YAML changes.'}
          </Box>
          {review.preview.plugins.length > 0 && <Stack gap={4}>
            <Text fw={600}>Resolved GitHub commits</Text>
            {review.preview.plugins.map((pin, index) => {
              const previous = review.preview.previousPlugins.find((candidate) => candidate.repo === pin.repo && candidate.ref === pin.ref);
              return <Text key={index} size="sm" style={{ overflowWrap: 'anywhere' }}>
                {pin.repo}@{pin.ref} · {previous?.commit && previous.commit !== pin.commit ? `${previous.commit} → ` : ''}{pin.commit}
              </Text>;
            })}
          </Stack>}
          {releaseError && <Text role="alert" c="red" style={{ whiteSpace: 'pre-line' }}>{releaseError}</Text>}
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setReview(undefined)}>Cancel</Button>
            <Button loading={applyRelease.isPending} onClick={() => applyRelease.mutate(review)}>
              {review.plan.change.rollbackTo ? 'Apply rollback' : 'Apply release'}
            </Button>
          </Group>
        </Stack>}
      </Modal>

      <Modal opened={createOpened} onClose={closeCreate} title="Create Runner" centered>
        <Stack>
          <SegmentedControl
            value={createMode}
            onChange={(value) => setCreateMode(value as 'path' | 'inline')}
            data={[
              { label: 'Inline YAML', value: 'inline' },
              { label: 'Server Path', value: 'path' },
            ]}
          />
          {createMode === 'path' ? (
            <TextInput
              label="Config Path"
              placeholder="/absolute/path/to/config.yaml"
              value={configPath}
              onChange={(event) => setConfigPath(event.currentTarget.value)}
              required
            />
          ) : (
            <Textarea
              label="Configuration YAML"
              placeholder="Paste runner configuration YAML"
              value={configContent}
              onChange={(event) => setConfigContent(event.currentTarget.value)}
              minRows={12}
              autosize
              required
            />
          )}
          <TextInput
            label="Base Path"
            placeholder="/my-runner"
            value={basePath}
            onChange={(event) => setBasePath(event.currentTarget.value)}
          />
          <Button
            onClick={() => createRunnerMutation.mutate()}
            loading={createRunnerMutation.isPending}
            disabled={
              createMode === 'inline' ? !configContent.trim() : !configPath.trim()
            }
          >
            Create
          </Button>
        </Stack>
      </Modal>
    </AppShell>
  );
}
