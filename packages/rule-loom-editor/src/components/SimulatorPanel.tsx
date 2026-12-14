import React, { useEffect, useId, useMemo, useState } from 'react';
import { useAppStore } from '../state/appStore';
import { exampleState, useSimulationStore } from '../state/simulationStore';
import {
  getBrowserSimulatorStatus,
  getBrowserSimulatorSupportError,
  runBrowserSimulation,
  subscribeToBrowserSimulator,
} from '../utils/wasmSimulator';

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

const SimulatorPanel: React.FC<{ onInspectStep?: (step: string, flow?: string) => void }> = ({ onInspectStep }) => {
  const flows = useAppStore((store) => store.app.flows);
  const toYaml = useAppStore((store) => store.toYaml);
  const loadYaml = useAppStore((store) => store.loadYaml);
  const [flow, setFlow] = useState(flows[0]?.name ?? '');
  const stateText = useSimulationStore((store) => store.stateText);
  const setStateText = (text: string) => useSimulationStore.setState({ stateText: text });
  const [runtimeStatus, setRuntimeStatus] = useState(getBrowserSimulatorStatus());
  const result = useSimulationStore((store) => store.result);
  const [error, setError] = useState<string>();
  const fieldId = useId();
  const supportError = getBrowserSimulatorSupportError();

  useEffect(() => subscribeToBrowserSimulator(setRuntimeStatus), []);
  useEffect(() => {
    if (!flows.some((candidate) => candidate.name === flow)) setFlow(flows[0]?.name ?? '');
  }, [flow, flows]);

  const trace = useMemo(() => result?.trace ?? [], [result]);
  const busy = runtimeStatus.phase === 'booting' || runtimeStatus.phase === 'running';

  const run = async () => {
    setError(undefined);
    useSimulationStore.setState({ result: undefined });
    const document = useAppStore.getState().app;
    try {
      const initialState = JSON.parse(stateText) as Record<string, unknown>;
      if (!initialState || Array.isArray(initialState) || typeof initialState !== 'object') {
        throw new Error('Initial state must be a JSON object.');
      }
      const report = await runBrowserSimulation({ config: toYaml(), flow, state: initialState });
      if (useAppStore.getState().app === document) useSimulationStore.setState({ result: report });
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : String(runError));
    }
  };

  const loadExample = () => {
    if (!confirm('Replace the current editor document with the runnable browser example?')) return;
    loadYaml(exampleConfig);
    setStateText(exampleState);
    setFlow('review-order');
    setError(undefined);
  };

  return (
    <div className="panel simulator-panel">
      <div className="simulator-heading">
        <h3>Browser simulator</h3>
        <span className={`simulator-status simulator-status--${runtimeStatus.phase}`}>{runtimeStatus.phase}</span>
      </div>
      <p className="simulator-copy">
        Runs locally with mock input, Core, and reusable YAML closures. Use a runner for native plugins and external calls.
      </p>

      {supportError ? <div className="simulator-message simulator-message--error">{supportError}</div> : null}
      <div className="simulator-label">
        <label htmlFor={`${fieldId}-flow`}>Flow</label>
        <select id={`${fieldId}-flow`} className="input" disabled={busy} value={flow} onChange={(event) => setFlow(event.target.value)}>
          {flows.length === 0 ? <option value="">No flows</option> : null}
          {flows.map((candidate) => <option key={candidate.name} value={candidate.name}>{candidate.name}</option>)}
        </select>
      </div>
      <div className="simulator-label">
        <label htmlFor={`${fieldId}-state`}>Initial state (JSON)</label>
        <textarea
          id={`${fieldId}-state`}
          className="input simulator-state"
          value={stateText}
          disabled={busy}
          onChange={(event) => setStateText(event.target.value)}
          spellCheck={false}
        />
      </div>
      <div className="row simulator-actions">
        <button className="button" onClick={run} disabled={busy || Boolean(supportError) || !flow}>
          {busy ? runtimeStatus.message : 'Run safely'}
        </button>
        <button className="button secondary" onClick={loadExample} disabled={busy}>Load example</button>
      </div>
      {error || result?.error ? <div role="alert" className="simulator-message simulator-message--error">{error ?? result?.error}</div> : null}

      {result ? (
        <div className="simulator-results">
          <div className="simulator-summary">
            <strong>{result.error ? 'Stopped' : 'Completed'} in {result.durationMs}ms</strong>
            <span>{trace.filter((event) => event.kind === 'exit').length} steps</span>
          </div>
          {result.result && <details open>
            <summary>Final state</summary>
            <pre>{JSON.stringify(result.result.state, null, 2)}</pre>
          </details>}
          <details open>
            <summary>Trace</summary>
            <ol className="simulator-trace">
              {trace.map((event, index) => (
                <li key={`${event.timestamp}-${event.kind}-${index}`} className={`trace-${event.kind}`}>
                  <span>{event.kind}</span>
                  {onInspectStep && event.step ? (
                    <button type="button" className="button tertiary trace-step" onClick={() => onInspectStep(event.step!, event.flow)}>
                      {event.closure ?? event.step}
                    </button>
                  ) : <strong>{event.closure ?? event.step ?? 'step'}</strong>}
                  {event.durationMs !== undefined ? <small>{event.durationMs}ms</small> : null}
                  {event.error ? <small className="trace-error-message">{event.error}</small> : null}
                </li>
              ))}
            </ol>
          </details>
          {result.warnings.length ? (
            <details>
              <summary>Browser compatibility notes</summary>
              <ul className="simulator-notes">
                {result.warnings.map((warning) => <li key={warning}>{warning}</li>)}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

export default SimulatorPanel;
