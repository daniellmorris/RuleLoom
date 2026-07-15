import React, { useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../state/appStore';
import {
  getBrowserSimulatorStatus,
  getBrowserSimulatorSupportError,
  runBrowserSimulation,
  startBrowserSimulator,
  subscribeToBrowserSimulator,
  type BrowserSimulationResult,
} from '../utils/webContainerSimulator';

const exampleState = JSON.stringify({ input: { total: 125, customer: 'Ada' } }, null, 2);
const exampleConfig = `version: 1
plugins:
  - source: file
    path: ./plugins/rule-loom-core
flows:
  - name: review-order
    steps:
      - closure: core.assign
        parameters:
          target: order.total
          value: \${state.input.total}
      - closure: core.greater-than
        assign: reviewRequired
        parameters:
          left: \${state.order.total}
          right: 100
      - closure: core.assign
        when:
          closure: core.truthy
          parameters:
            value: \${state.reviewRequired}
        parameters:
          target: order.status
          value: manual-review
      - closure: core.respond
        parameters:
          status: 200
          body:
            customer: \${state.input.customer}
            total: \${state.order.total}
            status: \${state.order.status}
`;

const SimulatorPanel: React.FC = () => {
  const flows = useAppStore((store) => store.app.flows);
  const toYaml = useAppStore((store) => store.toYaml);
  const loadYaml = useAppStore((store) => store.loadYaml);
  const [flow, setFlow] = useState(flows[0]?.name ?? '');
  const [stateText, setStateText] = useState(exampleState);
  const [runtimeStatus, setRuntimeStatus] = useState(getBrowserSimulatorStatus());
  const [result, setResult] = useState<BrowserSimulationResult>();
  const [error, setError] = useState<string>();
  const supportError = getBrowserSimulatorSupportError();

  useEffect(() => subscribeToBrowserSimulator(setRuntimeStatus), []);
  useEffect(() => {
    if (!flows.some((candidate) => candidate.name === flow)) setFlow(flows[0]?.name ?? '');
  }, [flow, flows]);

  const trace = useMemo(() => result?.trace ?? [], [result]);
  const busy = runtimeStatus.phase === 'booting' || runtimeStatus.phase === 'running';

  const run = async () => {
    setError(undefined);
    setResult(undefined);
    try {
      const initialState = JSON.parse(stateText) as Record<string, unknown>;
      if (!initialState || Array.isArray(initialState) || typeof initialState !== 'object') {
        throw new Error('Initial state must be a JSON object.');
      }
      setResult(await runBrowserSimulation({ config: toYaml(), flow, state: initialState }));
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : String(runError));
    }
  };

  const loadExample = () => {
    if (!confirm('Replace the current editor document with the runnable browser example?')) return;
    loadYaml(exampleConfig);
    setStateText(exampleState);
    setFlow('review-order');
    setResult(undefined);
    setError(undefined);
  };

  const startRuntime = async () => {
    setError(undefined);
    try {
      await startBrowserSimulator();
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError));
    }
  };

  return (
    <div className="panel simulator-panel">
      <div className="simulator-heading">
        <h3>Browser simulator</h3>
        <span className={`simulator-status simulator-status--${runtimeStatus.phase}`}>{runtimeStatus.phase}</span>
      </div>
      <p className="simulator-copy">
        Runs the real engine and core closures in a WebContainer. External side effects remain blocked.
      </p>

      {supportError ? <div className="simulator-message simulator-message--error">{supportError}</div> : null}
      <label className="simulator-label">
        Flow
        <select className="input" value={flow} onChange={(event) => setFlow(event.target.value)}>
          {flows.length === 0 ? <option value="">No flows</option> : null}
          {flows.map((candidate) => <option key={candidate.name} value={candidate.name}>{candidate.name}</option>)}
        </select>
      </label>
      <label className="simulator-label">
        Initial state (JSON)
        <textarea
          className="input simulator-state"
          value={stateText}
          onChange={(event) => setStateText(event.target.value)}
          spellCheck={false}
        />
      </label>
      <div className="row simulator-actions">
        <button className="button" onClick={run} disabled={busy || Boolean(supportError) || !flow}>
          {busy ? runtimeStatus.message : 'Run safely'}
        </button>
        <button className="button secondary" onClick={loadExample}>Load example</button>
      </div>
      {runtimeStatus.phase === 'idle' && !supportError ? (
        <button className="simulator-link" onClick={() => void startRuntime()}>Start runtime without running</button>
      ) : null}
      {error ? <div className="simulator-message simulator-message--error">{error}</div> : null}

      {result ? (
        <div className="simulator-results">
          <div className="simulator-summary">
            <strong>Completed in {result.durationMs}ms</strong>
            <span>{trace.filter((event) => event.kind === 'exit').length} steps</span>
          </div>
          <details open>
            <summary>Final state</summary>
            <pre>{JSON.stringify(result.result.state, null, 2)}</pre>
          </details>
          <details open>
            <summary>Trace</summary>
            <ol className="simulator-trace">
              {trace.map((event, index) => (
                <li key={`${event.timestamp}-${event.kind}-${index}`} className={`trace-${event.kind}`}>
                  <span>{event.kind}</span>
                  <strong>{event.closure ?? event.step ?? 'step'}</strong>
                  {event.durationMs !== undefined ? <small>{event.durationMs}ms</small> : null}
                  {event.error ? <small>{event.error}</small> : null}
                </li>
              ))}
            </ol>
          </details>
          {result.compatibility.warnings.length ? (
            <details>
              <summary>Browser compatibility notes</summary>
              <ul className="simulator-notes">
                {result.compatibility.warnings.map((warning) => <li key={warning}>{warning}</li>)}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

export default SimulatorPanel;
