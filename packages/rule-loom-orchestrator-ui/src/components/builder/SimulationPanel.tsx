import { useState } from 'react';
import { Alert, Button, Code, ScrollArea, Stack, Text, Textarea } from '@mantine/core';
import { runBrowserSimulation, type BrowserSimulationResult } from '../../../../ui-v2/src/utils/wasmSimulator';

interface SimulationPanelProps {
  flowName: string;
  apiBase: string;
  loadConfig: () => Promise<string>;
}

export default function SimulationPanel({ flowName, apiBase, loadConfig }: SimulationPanelProps) {
  const [input, setInput] = useState('{}');
  const [report, setReport] = useState<BrowserSimulationResult>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setError('');
    setReport(undefined);
    setBusy(true);
    try {
      const state = JSON.parse(input);
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('Mock state must be a JSON object.');
      setReport(await runBrowserSimulation({ config: await loadConfig(), flow: flowName, state, apiBase }));
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack gap="sm" mt="sm">
      <Text size="sm">Run “{flowName}” locally with Rust WASM.</Text>
      <Textarea label="Mock state (JSON)" minRows={3} autosize value={input} onChange={(event) => setInput(event.currentTarget.value)} />
      <Button onClick={run} loading={busy}>Run safely</Button>
      {(error || report?.error) && <Alert role="alert" color="red">{error || report?.error}</Alert>}
      {report && <ScrollArea h={260}>
        {report.result && <Code block aria-label="Final state">{JSON.stringify(report.result.state, null, 2)}</Code>}
        {report.trace.length > 0 && <ol aria-label="Execution trace">
          {report.trace.map((event, index) => <li key={index}>{event.kind} {event.closure ?? event.step}{event.error && `: ${event.error}`}</li>)}
        </ol>}
        {report.warnings.map((warning) => <Text key={warning} size="xs" c="dimmed">{warning}</Text>)}
      </ScrollArea>}
    </Stack>
  );
}
