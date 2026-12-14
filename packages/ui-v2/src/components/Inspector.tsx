import React from "react";
import { useFlowStore } from "../state/flowStore";
import { useAppStore } from "../state/appStore";
import { useCatalogStore } from "../state/catalogStore";
import { buildGraph } from "../utils/graph";
import { buildNodeIndex } from "../state/appStore";
import { validateApp, type ValidationIssue } from "../utils/validation";
import { buildConnectorsForNode } from "../utils/connectors";
import type { ComponentRegistry } from "../utils/componentRegistry";
import * as yaml from "js-yaml";
import { expandYamlAliases } from "../utils/yamlTree";
import { useSimulationStore } from '../state/simulationStore';
import { mockStateReferences, stepStateReferences, type StateReference } from '../utils/stateReferences';

type ParamMeta = {
  name: string;
  label?: string;
  type?: string;
  description?: string;
  defaultValue?: unknown;
  example?: unknown;
  editor?: 'date';
  required?: boolean;
  enum?: string[];
  children?: ParamMeta[];
  skipTemplateResolution?: boolean;
};

type ReferenceGroup = { label: string; references: StateReference[] };

const ParamHelp: React.FC<{ param: ParamMeta }> = ({ param }) => (
  <>
    {param.description && <div className="parameter-help">{param.description}</div>}
    {param.defaultValue !== undefined && <div className="parameter-help">Default <code>{JSON.stringify(param.defaultValue)}</code></div>}
    {param.example !== undefined && <div className="parameter-help">Example <code>{JSON.stringify(param.example)}</code></div>}
  </>
);

const StatePicker: React.FC<{
  param: ParamMeta;
  groups?: ReferenceGroup[];
  onValue: (value: string) => void;
}> = ({ param, groups, onValue }) => {
  if (param.skipTemplateResolution || !groups?.length) return null;
  return (
    <select
      aria-label={`Use a state value for ${param.label ?? param.name}`}
      className="input"
      value=""
      onChange={(event) => {
        if (event.target.value) onValue('${' + event.target.value + '}');
      }}
    >
      <option value="">Use a state value…</option>
      {groups.map(({ label, references }) => (
        <optgroup key={label} label={label}>
          {references.map(({ path, type }) => <option key={path} value={path}>{path} ({type})</option>)}
        </optgroup>
      ))}
    </select>
  );
};

function shortSourceLabel(source?: string) {
  if (!source) return "unknown";
  if (source.startsWith("repo:")) {
    const parts = source.split("/");
    return parts[parts.length - 1] || "repo";
  }
  if (source.startsWith("runtime:")) return source.replace(/^runtime:/, "") || "runtime";
  if (source.startsWith("github:")) {
    const trimmed = source.replace(/^github:/, "");
    const [repoPart] = trimmed.split("@");
    const parts = repoPart.split("/").filter(Boolean);
    return parts[parts.length - 1] || "github";
  }
  return source;
}

function findTriggerById(app: any, flowName: string | undefined, triggerId: string) {
  if (!flowName) return null;
  for (let i = 0; i < (app.inputs ?? []).length; i++) {
    const triggers = app.inputs[i]?.triggers ?? [];
    for (let t = 0; t < triggers.length; t++) {
      const meta = triggers[t]?.$meta;
      if (triggers[t]?.flow === flowName && meta?.id === triggerId) {
        return { inputIdx: i, triggerIdx: t };
      }
    }
  }
  return null;
}

function visibleParameters(metadata: ParamMeta[], values: Record<string, unknown> = {}): ParamMeta[] {
  const known = new Set(metadata.map(({ name }) => name));
  return [
    ...metadata,
    ...Object.entries(values)
      .filter(([name]) => !known.has(name) && !name.startsWith("$"))
      .map(([name, value]) => ({ name, type: inferParameterType(value) })),
  ];
}

const Inspector: React.FC<{ registry?: ComponentRegistry }> = ({ registry }) => {
  const selection = useFlowStore((s) => s.selection.nodeId);
  const selectNode = useFlowStore((s) => s.selectNode);
  const app = useAppStore((s) => s.app);
  const mode = useFlowStore((s) => s.activeMode);
  const flowIdx = useFlowStore((s) => (s.activeMode === "flow" ? s.activeFlowId : s.activeClosureId));
  const updateStepParam = useAppStore((s) => s.updateStepParam);
  const updateStepAssign = useAppStore((s) => s.updateStepAssign);
  const mockState = useSimulationStore((s) => s.stateText);
  const report = useSimulationStore((s) => s.result);
  const updateNodeUi = useAppStore((s) => s.updateNodeUi);
  const updateTriggerField = useAppStore((s) => s.updateTriggerField);
  const updateInputConfig = useAppStore((s) => s.updateInputConfig);
  const updateInputId = useAppStore((s) => s.updateInputId);
  const removeInputTrigger = useAppStore((s) => s.removeInputTrigger);
  const removeInputInstance = useAppStore((s) => s.removeInputInstance);
  const catalog = useCatalogStore((s) => s);
  const flow = mode === "flow" ? app.flows[flowIdx] ?? app.flows[0] : app.closures[flowIdx] ?? app.closures[0];
  const referenceGroups = React.useMemo(() => {
    const observed = flow?.name && selection && report
      ? stepStateReferences(report.trace, mode === 'flow' ? flow.name : undefined, selection)
      : [];
    return [
      { label: 'Before this step in the last simulation', references: observed },
      { label: 'Simulator initial state', references: mode === 'flow' ? mockStateReferences(mockState) : [] },
    ].filter(({ references }) => references.length > 0);
  }, [flow?.name, selection, report, mode, mockState]);
  const graph = React.useMemo(
    () => flow ? buildGraph(flow, mode === "flow" ? app.inputs : []) : { nodes: [], edges: [] },
    [flow, mode, app.inputs],
  );
  const nodeIndex = React.useMemo(() => flow ? buildNodeIndex(flow) : null, [flow]);
  const pluginValidators = React.useMemo(() => registry?.extensions("validator").map((entry) => entry.value) ?? [], [registry]);
  const validation = React.useMemo(
    () => validateApp(app, { closuresMeta: catalog.closuresMeta, inputsMeta: catalog.inputsMeta }, pluginValidators),
    [app, catalog.closuresMeta, catalog.inputsMeta, pluginValidators]
  );
  const selectedIssues = selection ? validation.byNodeId[selection] ?? [] : [];

  if (!selection || !flow) {
    return (
      <div className="panel">
        <h3>Inspector</h3>
        <p style={{ color: "var(--muted)" }}>Select a node to edit.</p>
      </div>
    );
  }

  // Input trigger editing
  const triggerLoc = findTriggerById(app, flow?.name, selection);
  if (triggerLoc) {
    const { inputIdx, triggerIdx } = triggerLoc;
    const input = app.inputs[inputIdx];
    const trigger = input?.triggers?.[triggerIdx];
    const meta = catalog.inputsMeta[input?.type ?? ""] ?? {};
    const triggerParams = visibleParameters(meta.triggerParameters ?? [], trigger).filter(({ name }) => name !== "type");
    const configParams = visibleParameters(meta.configParameters ?? [], input?.config);
    const currentFlowName = flow?.name;

    return (
      <div className="panel" key={selection}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h3>Input: {input?.type}</h3>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="button tertiary"
              title={input.triggers.length === 1 ? 'Also removes the input instance because this is its only trigger' : undefined}
              onClick={() => {
                removeInputTrigger(selection);
                selectNode(null);
              }}
            >
              Delete trigger
            </button>
            {input.triggers.length > 1 && (
              <button
                type="button"
                className="button tertiary"
                title="Delete this input instance and all its triggers"
                onClick={() => {
                  removeInputInstance(inputIdx);
                  selectNode(null);
                }}
              >
                Delete instance
              </button>
            )}
          </div>
        </div>
        <div className="stack" style={{ gap: 8 }}>
          {meta.description && <p className="parameter-help">{meta.description}</p>}
          <ValidationIssueList issues={selectedIssues} />
          <strong>Instance</strong>
          <ParamRow
            param={{ name: "id", type: "string" }}
            value={input?.id ?? ""}
            issue={findIssue(selectedIssues, "id")}
            onValue={(val) => updateInputId(inputIdx, val ?? "")}
            onCallToggle={() => null}
            onInitFlowSteps={() => null}
          />
          <strong>Config</strong>
          {(input?.triggers?.length ?? 0) > 1 && <span style={{ color: "var(--muted)" }}>
            Config applies to all {input.triggers.length} triggers on this instance.
          </span>}
          {configParams.map((p) => (
            <ParamRow
              key={p.name}
              param={p}
              value={input?.config?.[p.name]}
              issue={findIssue(selectedIssues, `config.${p.name}`)}
              onValue={(val) => updateInputConfig(inputIdx, p.name, val)}
              onCallToggle={() => null}
              onInitFlowSteps={() => null}
            />
          ))}
          <strong>Trigger</strong>
          {triggerParams.map((p) => (
            <ParamRow
              key={p.name}
              param={p}
              value={trigger?.[p.name]}
              issue={findIssue(selectedIssues, `trigger.${p.name}`)}
              onValue={p.name === "flow" || p.type === "flow" ? () => null : (val) => updateTriggerField(selection, p.name, val)}
              lockedValue={p.name === "flow" || p.type === "flow" ? currentFlowName : undefined}
              readOnly={p.name === "flow" || p.type === "flow"}
              onCallToggle={() => null}
              onInitFlowSteps={() => null}
            />
          ))}
        </div>
      </div>
    );
  }

  // Step editing
  const stepLoc = nodeIndex?.byId[selection];
  const step =
    stepLoc && stepLoc.kind === "step" && Array.isArray(stepLoc.arr) && typeof stepLoc.idx === "number" ? stepLoc.arr[stepLoc.idx] : null;
  const node = graph.nodes.find((n) => n.id === selection);
  const nodeLabel = node?.label;
  if (!step) {
    return (
      <div className="panel">
        <h3>Inspector</h3>
        <p style={{ color: "var(--muted)" }}>Select a step to edit its parameters.</p>
      </div>
    );
  }
  const hasInlineCases = Array.isArray(step.cases) || step.type === "branch";
  const closureName =
    step?.closure ??
    (typeof step?.type === "string" ? step.type : undefined) ??
    (typeof step?.label === "string" ? step.label : undefined) ??
    nodeLabel;
  const isBranch = hasInlineCases || closureName === "core.branch";
  const isLoop = closureName === "core.for-each";
  const localClosure = app.closures.find((definition) => definition.name === closureName);
  const title = isBranch ? "Branch" : closureName || selection || "";
  const source = isBranch ? "Core" : localClosure ? "YAML closure" : catalog.closureSources[closureName ?? ""] ?? "unknown";
  const meta = catalog.closuresMeta[isBranch ? "core.branch" : closureName ?? ""] ?? {};
  const signature = meta.signature;
  const metaParams: ParamMeta[] = meta.signature?.parameters ?? (isBranch ? branchParameters : isLoop ? loopParameters : []);
  const stepParams = hasInlineCases ? { cases: step.cases, otherwise: step.otherwise } : step.parameters;
  const fallbackParams: ParamMeta[] = Object.keys(stepParams ?? {}).map((name) => {
    const val = stepParams?.[name];
    const isCallFlow = typeof val === "object" && val !== null && typeof (val as any).$call === "object" && Array.isArray((val as any).$call.steps);
    return { name, type: isCallFlow ? "flowSteps" : inferParameterType(val) };
  });
  const knownParams = new Set(metaParams.map(({ name }) => name));
  const params = [...metaParams, ...fallbackParams.filter(({ name }) => !knownParams.has(name))];
  const dynamicConnectors = node ? buildConnectorsForNode(node, meta).filter((connector) => connector.direction === "dynamic") : [];
  const childLinks = graph.edges.filter((edge) => edge.from === selection && (isBranch ? edge.label !== "next" : isLoop && edge.label === "steps"));
  const connectorLabels = step?.$meta?.connectorLabels ?? {};
  const updateConnectorLabel = (connectorId: string, label: string) => {
    const nextLabels = { ...connectorLabels };
    if (label.trim()) nextLabels[connectorId] = label;
    else delete nextLabels[connectorId];
    updateNodeUi(flow.name, selection, { connectorLabels: nextLabels });
  };

  return (
    <div className="panel" key={selection}>
      <h3>Inspector</h3>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <p style={{ color: "var(--muted)", margin: 0 }}>{title}</p>
        <span className="badge" title={`Source: ${source}`}>{shortSourceLabel(source)}</span>
      </div>
      <div className="stack" style={{ gap: 8 }}>
        {signature?.description && <p className="parameter-help">{signature.description}</p>}
        {signature?.returns && (
          <div className="parameter-help">
            <strong>Result{signature.returns.type ? ` (${signature.returns.type})` : ''}.</strong>{' '}
            {signature.returns.description}
          </div>
        )}
        <ValidationIssueList issues={selectedIssues} />
        {isBranch && <p style={{ margin: 0, color: "var(--muted)" }}>
          Select a condition or action on the canvas to edit it. Cases run in order, with Otherwise used when none match.
        </p>}
        {childLinks.length > 0 && (
          <div className="stack" style={{ gap: 6 }}>
            {childLinks.map((edge) => {
              const connector = dynamicConnectors.find(({ id }) => id === edge.label);
              const target = graph.nodes.find(({ id }) => id === edge.to);
              return target && (
                <button key={edge.id} type="button" className="button secondary" onClick={() => selectNode(target.id)}>
                  {isLoop ? "Loop body" : connector?.label ?? edge.label}: {target.label}
                </button>
              );
            })}
          </div>
        )}
        {params.map((p) => (
          <ParamRow
            key={p.name}
            param={p}
            value={stepParams?.[p.name]}
            issue={findIssue(selectedIssues, p.name)}
            onValue={(val) => updateStepParam(flow.name, selection, p.name, val)}
            onCallToggle={(enabled) =>
              updateStepParam(flow.name, selection, p.name, enabled ? { $call: "" } : "")
            }
            onInitFlowSteps={() => updateStepParam(flow.name, selection, p.name, [])}
            referenceGroups={referenceGroups}
            allowCall={!isBranch || (p.name !== "cases" && p.name !== "otherwise")}
          />
        ))}
        {params.some((param) => param.type !== 'flowSteps' && !param.skipTemplateResolution) && (
          <div className="parameter-help">
            {referenceGroups.length
              ? 'Choose a state value to insert its reference. Run the simulator to discover values available when this step starts.'
              : 'Run the simulator to discover values available when this step starts.'}
          </div>
        )}
        {!hasInlineCases && (
          <label className="stack" style={{ gap: 4 }}>
            Save result to state
            <input
              className="input"
              value={step.assign ?? ''}
              aria-label="Save result to state"
              placeholder="result"
              onChange={(event) => updateStepAssign(flow.name, selection, event.target.value)}
            />
            <span className="parameter-help">
              Enter a path within state. Later steps can use <code>{'${state.' + (step.assign?.trim() || 'result') + '}'}</code>.
            </span>
          </label>
        )}
        {localClosure?.type === "flow" && (
          <div className="row" style={{ gap: 6 }}>
            <AddObjectField
              existing={params.map((param) => param.name)}
              onAdd={(name) => updateStepParam(flow.name, selection, name, "")}
              label="New parameter name"
              actionLabel="Add parameter"
            />
          </div>
        )}
        {dynamicConnectors.length > 0 && (
          <div className="stack" style={{ gap: 6, borderTop: "1px solid var(--panel-border)", paddingTop: 10 }}>
            <strong>Connector labels</strong>
            {dynamicConnectors.map((connector) => (
              <div key={connector.id} className="stack" style={{ gap: 4 }}>
                <span style={{ fontSize: 12, color: "var(--muted)" }}>{connector.id}</span>
                <input
                  className="input"
                  value={connectorLabels[connector.id] ?? ""}
                  placeholder={connector.label}
                  onChange={(e) => updateConnectorLabel(connector.id, e.target.value)}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export const ParamRow: React.FC<{
  param: ParamMeta;
  value: any;
  onValue: (v: any) => void;
  onCallToggle: (enabled: boolean) => void;
  onInitFlowSteps: () => void;
  allowCall?: boolean;
  readOnly?: boolean;
  lockedValue?: any;
  issue?: ValidationIssue;
  referenceGroups?: ReferenceGroup[];
}> = ({ param, value, onValue, onCallToggle, onInitFlowSteps, allowCall, readOnly, lockedValue, issue, referenceGroups }) => {
  const fieldId = React.useId();
  const isFlowSteps = param.type === "flowSteps";
  const isArray = param.type === "array";
  const isAny = param.type === "any";
  const isCall = Boolean(allowCall && typeof value === "object" && value !== null && "$call" in value);
  const baseValue = lockedValue ?? (isCall ? (value as any).$call : value);
  const isStructured =
    isAny ||
    isArray ||
    isCall ||
    param.type === "object" ||
    param.type === "json" ||
    (!isCall && !isFlowSteps && !isArray && typeof baseValue === "object" && baseValue !== null);

  const children = param.children ?? [];
  const picker = !readOnly && !isCall && !isFlowSteps
    ? <StatePicker param={param} groups={referenceGroups} onValue={onValue} />
    : null;
  const hasObjectFields = param.type === 'object' && children.length > 0 && !isCall && !readOnly
    && (baseValue === undefined || (baseValue && typeof baseValue === 'object' && !Array.isArray(baseValue)));
  if (isArray && children.length > 0 && !isCall && !readOnly && (baseValue === undefined || Array.isArray(baseValue))) {
    const items: any[] = Array.isArray(baseValue) ? baseValue : [];

    const addItem = () => {
      const next = [...items, createDefaultArrayItem(children)];
      onValue(next);
    };

    const updateItem = (idx: number, childName: string, childVal: any) => {
      const next = [...items];
      next[idx] = { ...(next[idx] ?? {}), [childName]: childVal };
      onValue(next);
    };

    const removeItem = (idx: number) => {
      const next = [...items];
      next.splice(idx, 1);
      onValue(next);
    };

    return (
      <div className="stack" style={{ gap: 6, border: "1px solid var(--border)", padding: 8, borderRadius: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 12, color: "var(--muted)" }}>{param.name} (array)</span>
          <button className="button tertiary" style={{ marginLeft: "auto" }} onClick={addItem}>
            + add
          </button>
        </div>
        <ParamHelp param={param} />
        {picker}
        {items.length === 0 && <div style={{ fontSize: 12, color: "var(--muted)" }}>No items</div>}
        {items.map((item, idx) => (
          <div key={idx} className="stack" style={{ gap: 6, border: "1px dashed var(--border)", padding: 8, borderRadius: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 12, color: "var(--muted)" }}>item {idx + 1}</span>
              <button className="button tertiary" style={{ marginLeft: "auto" }} onClick={() => removeItem(idx)}>
                delete
              </button>
            </div>
            {item !== null && typeof item === "object" && !Array.isArray(item) ? (
              visibleParameters(children, item).map((child) => (
                <ParamRow
                  key={child.name}
                  param={param.name === "cases" && child.name === "steps" ? { ...child, type: "flowSteps" } : child}
                  value={item[child.name]}
                  onValue={(val) => updateItem(idx, child.name, val)}
                  onCallToggle={(enabled) => updateItem(idx, child.name, enabled ? { $call: "" } : "")}
                  onInitFlowSteps={() => updateItem(idx, child.name, [])}
                  allowCall={allowCall}
                  referenceGroups={param.skipTemplateResolution ? undefined : referenceGroups}
                />
              ))
            ) : (
              <AnyEditor
                id={`${fieldId}-${idx}`}
                label={`${param.name} item ${idx + 1}`}
                value={item}
                onChange={(value) => onValue(items.map((entry, index) => index === idx ? value : entry))}
              />
            )}
          </div>
        ))}
      </div>
    );
  }

  const rawField =
    isFlowSteps ? (
      <div id={fieldId} className="validation-hint">
        {Array.isArray(baseValue) ? `${baseValue.length} steps. Edit them on the canvas.` : "No steps configured."}
      </div>
    ) : readOnly ? (
      <input id={fieldId} className="input" value={formatReadOnlyValue(baseValue)} readOnly />
    ) : param.editor === 'date' && !isCall && (baseValue == null || ['string', 'number'].includes(typeof baseValue)) ? (
      <input
        id={fieldId}
        className="input"
        value={baseValue ?? ''}
        placeholder={typeof param.example === 'string' ? param.example : undefined}
        onChange={(event) => {
          const date = event.target.value;
          onValue(date === '' ? undefined : /^-?\d+$/.test(date) && Number.isSafeInteger(Number(date)) ? Number(date) : date);
        }}
      />
    ) : isStructured ? (
      <AnyEditor
        id={fieldId}
        label={param.name}
        value={baseValue}
        kind={isArray && !isCall ? "array" : undefined}
        onChange={isCall ? (next) => onValue({ ...value, $call: next }) : onValue}
      />
    ) : param.type === "boolean" && (typeof baseValue === "boolean" || baseValue == null || baseValue === "") ? (
      <select id={fieldId} className="input" value={baseValue == null ? "" : String(baseValue)} onChange={(event) => {
        const choice = event.target.value;
        onValue(choice === "" ? undefined : choice === "expression" ? "${state.flag}" : choice === "true");
      }}>
        <option value="">Unset</option>
        <option value="true">True</option>
        <option value="false">False</option>
        {allowCall && <option value="expression">Use expression</option>}
      </select>
    ) : param.enum && param.enum.length ? (
      <select id={fieldId} className="input" value={baseValue ?? ""} onChange={(event) => onValue(event.target.value || undefined)}>
        <option value="">(select)</option>
        {baseValue && !param.enum.includes(baseValue) && <option value={baseValue}>{baseValue}</option>}
        {param.enum.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
      </select>
    ) : (
      <ScalarEditor id={fieldId} value={baseValue} type={param.type} onChange={onValue} />
    );

  return (
    <div className="stack" style={{ gap: 4 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <label htmlFor={fieldId} style={{ fontSize: 12, color: "var(--muted)" }}>{param.label ?? param.name}</label>
        {param.required && <span className="parameter-help">Required</span>}
        {allowCall && !readOnly && param.type !== "flowSteps" && (
          <label style={{ fontSize: 12, display: "flex", alignItems: "center", gap: 4 }}>
            <input
              type="checkbox"
              checked={isCall}
              onChange={(e) => onCallToggle(e.target.checked)}
              style={{ verticalAlign: "middle" }}
            />
            Run a closure ($call)
          </label>
        )}
        {isFlowSteps && !Array.isArray(baseValue) && !readOnly && (
          <button className="button tertiary" style={{ marginLeft: "auto" }} onClick={onInitFlowSteps}>
            init steps
          </button>
        )}
      </div>
      <ParamHelp param={param} />
      {hasObjectFields ? (
        <>
          <div className="stack" style={{ gap: 6, paddingLeft: 12 }}>
            {children.map((child) => (
              <ParamRow
                key={child.name}
                param={child}
                value={baseValue?.[child.name]}
                onValue={(nextValue) => {
                  const next = { ...baseValue };
                  if (nextValue === undefined || nextValue === '') delete next[child.name];
                  else next[child.name] = nextValue;
                  onValue(Object.keys(next).length ? next : undefined);
                }}
                onCallToggle={() => {}}
                onInitFlowSteps={() => {}}
                referenceGroups={param.skipTemplateResolution ? undefined : referenceGroups}
              />
            ))}
          </div>
          <details>
            <summary>Advanced object editor</summary>
            {rawField}
          </details>
        </>
      ) : rawField}
      {picker}
      {issue && <div className="validation-hint">{issue.message}</div>}
    </div>
  );
};

export default Inspector;

const ValidationIssueList: React.FC<{ issues: ValidationIssue[] }> = ({ issues }) => {
  const errors = issues.filter((issue) => issue.severity === "error");
  if (errors.length === 0) return null;
  return (
    <div className="validation-summary">
      {errors.map((issue) => (
        <div key={issue.id}>{issue.message}</div>
      ))}
    </div>
  );
};

function findIssue(issues: ValidationIssue[], field: string): ValidationIssue | undefined {
  return issues.find((issue) => issue.field === field);
}

const loopParameters: ParamMeta[] = [
  { name: "collection", type: "any" },
  { name: "steps", type: "flowSteps" },
];

const branchParameters: ParamMeta[] = [
  { name: "cases", type: "array", children: [
    { name: "label", type: "string" },
    { name: "when", type: "flowSteps" },
    { name: "then", type: "flowSteps" },
  ] },
  { name: "otherwise", type: "flowSteps" },
];

function createDefaultArrayItem(children: ParamMeta[]): any {
  if (!children || children.length === 0) return "";
  const obj: any = {};
  children.forEach((child) => {
    if (child.type === "flowSteps") {
      obj[child.name] = [];
    } else {
      obj[child.name] = "";
    }
  });
  return obj;
}

function inferParameterType(value: unknown): string {
  if (value === null) return "any";
  if (Array.isArray(value)) return "array";
  if (value !== null && typeof value === "object") return "object";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "string";
}

function formatReadOnlyValue(value: unknown): string | number {
  if (value === undefined || value === null || value === "") return "(connected)";
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return String(value);
  return safeStringify(value);
}

function ScalarEditor({ id, label, value, type, onChange }: {
  id?: string; label?: string; value: unknown; type?: string; onChange: (value: unknown) => void;
}) {
  const [draft, setDraft] = React.useState<string>();
  const [invalid, setInvalid] = React.useState(false);
  const commit = () => {
    if (draft === undefined) return;
    if (draft === "") onChange(undefined);
    else if (draft.startsWith("${")) onChange(draft);
    else if (draft.trim() && Number.isFinite(Number(draft))) onChange(Number(draft));
    else {
      setInvalid(true);
      return;
    }
    setDraft(undefined);
    setInvalid(false);
  };
  return <>
    <input
      id={id}
      aria-label={label}
      className="input"
      value={draft ?? String(value ?? "")}
      aria-invalid={invalid || undefined}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter" && type === "number") event.currentTarget.blur();
        if (event.key === "Escape") { setDraft(undefined); setInvalid(false); }
      }}
      onChange={(event) => {
        if (type === "number") setDraft(event.target.value);
        else onChange(event.target.value === "" && type === "boolean" ? undefined : event.target.value);
      }}
    />
    {invalid && <span className="validation-hint">Enter a number or a template expression.</span>}
  </>;
}

const AnyEditor: React.FC<{ id: string; label: string; value: unknown; kind?: "array"; onChange: (v: any) => void }> = ({ id, label, value, kind, onChange }) => {
  const [mode, setMode] = React.useState<"json" | "yaml" | "tree">("json");
  const stored = value === undefined ? (kind === "array" ? [] : {}) : value;
  const serialized = mode === "yaml" ? yaml.dump(stored) : safeStringify(stored);
  const [raw, setRaw] = React.useState(serialized);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setRaw(serialized);
    setError(null);
  }, [mode, serialized]);

  const applyRaw = (text: string) => {
    try {
      const parsed = text.trim() ? (mode === "yaml" ? expandYamlAliases(yaml.load(text)) : JSON.parse(text)) : undefined;
      if (kind === "array" && parsed !== undefined && !Array.isArray(parsed)
          && !(typeof parsed === "string" && parsed.startsWith("${"))) {
        throw new Error("Enter an array or a template expression.");
      }
      onChange(parsed);
      setError(null);
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    }
  };

  const changeMode = (next: typeof mode) => {
    if (next === mode) return;
    if (mode !== "tree" && raw !== serialized && !applyRaw(raw)) return;
    setMode(next);
  };

  return (
    <div className="panel" style={{ background: "rgba(255,255,255,0.02)", padding: 10 }}>
      <div className="row" style={{ gap: 6, marginBottom: 8 }}>
        {(["json", "yaml", "tree"] as const).map((m) => (
          <button
            key={m}
            className={`button tertiary${mode === m ? " seg-active" : ""}`}
            style={{ padding: "6px 10px" }}
            onClick={() => changeMode(m)}
            aria-pressed={mode === m}
          >
            {m.toUpperCase()}
          </button>
        ))}
        {mode !== "tree" && (
          <button className="button secondary" aria-label={`Apply ${label}`} style={{ marginLeft: "auto", padding: "6px 10px" }} onClick={() => applyRaw(raw)}>
            Apply
          </button>
        )}
      </div>

      {mode === "tree" ? (
        <TreeEditor value={stored} onChange={onChange} />
      ) : (
        <>
          <textarea
            id={id}
            className="input"
            spellCheck={false}
            style={{ minHeight: 96, width: "100%", fontFamily: "ui-monospace", fontSize: 12, resize: "vertical" }}
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
          />
          {error && <div role="alert" style={{ color: "var(--danger)", fontSize: 12 }}>{error}</div>}
        </>
      )}
    </div>
  );
};

const TreeEditor: React.FC<{ value: any; onChange: (v: any) => void }> = ({ value, onChange }) => {
  const val = value === undefined ? {} : value;

  const update = (next: any) => onChange(next);

  const renderNode = (node: any, path: (string | number)[]) => {
    const isObject = typeof node === "object" && node !== null && !Array.isArray(node);
    const isArray = Array.isArray(node);

    const setAtPath = (newVal: any) => {
      const clone = structuredClone(val ?? {});
      update(assignAtPath(clone, path, newVal));
    };

    const removeAtPath = () => {
      const clone = structuredClone(val ?? {});
      deleteAtPath(clone, path);
      update(clone);
    };

    if (!isObject && !isArray) {
      const label = String(path[path.length - 1] ?? "Value");
      return (
        <div className="row" style={{ gap: 6, marginBottom: 6 }}>
          {typeof node === "boolean" ? (
            <select aria-label={label} className="input" value={String(node)}
              onChange={(event) => setAtPath(event.target.value === "true")}>
              <option value="true">True</option><option value="false">False</option>
            </select>
          ) : node === null ? (
            <span>null</span>
          ) : (
            <ScalarEditor label={label} value={node} type={typeof node} onChange={setAtPath} />
          )}
          {path.length > 0 && <button className="button tertiary" onClick={removeAtPath}>Remove</button>}
        </div>
      );
    }

    const entries = isArray ? node.map((v: any, i: number) => [i, v] as const) : Object.entries(node ?? {});

    return (
      <div style={{ border: "1px solid var(--panel-border)", borderRadius: 8, padding: 8, marginBottom: 8 }}>
        {entries.map(([k, v]) => (
          <div key={k} style={{ marginBottom: 6 }}>
            <div className="row" style={{ gap: 6, alignItems: "center" }}>
              <span style={{ fontSize: 12, color: "var(--muted)", minWidth: 60 }}>{String(k)}</span>
              <div style={{ flex: 1 }}>{renderNode(v, [...path, k])}</div>
            </div>
          </div>
        ))}
        <div className="row" style={{ gap: 6 }}>
          {isArray ? (
            <button className="button secondary" onClick={() => {
              update(assignAtPath(structuredClone(val), path, [...node, ""]));
            }}>Add item</button>
          ) : (
            <AddObjectField existing={Object.keys(node)} onAdd={(key) => {
              update(assignAtPath(structuredClone(val), [...path, key], ""));
            }} />
          )}
          {path.length > 0 && <button className="button tertiary" onClick={removeAtPath}>remove</button>}
        </div>
      </div>
    );
  };

  return <div>{renderNode(val, [])}</div>;
};

function AddObjectField({
  existing, onAdd, label = "New field name", actionLabel = "Add field",
}: { existing: string[]; onAdd: (key: string) => void; label?: string; actionLabel?: string }) {
  const [name, setName] = React.useState("");
  const key = name.trim();
  const valid = key && !existing.includes(key) && !["__proto__", "prototype", "constructor"].includes(key);
  const add = () => {
    if (!valid) return;
    onAdd(key);
    setName("");
  };
  return <>
    <input aria-label={label} placeholder={label} className="input"
      value={name} onChange={(event) => setName(event.target.value)}
      onKeyDown={(event) => { if (event.key === "Enter") add(); }} />
    <button className="button secondary" onClick={add} disabled={!valid}>{actionLabel}</button>
  </>;
}

function assignAtPath(obj: any, path: (string | number)[], val: any) {
  if (path.length === 0) return val;
  const [head, ...rest] = path;
  if (rest.length === 0) {
    if (Array.isArray(obj)) obj[Number(head)] = val;
    else obj[head as any] = val;
    return obj;
  }
  if (Array.isArray(obj)) obj[Number(head)] = assignAtPath(obj[Number(head)] ?? {}, rest, val);
  else obj[head as any] = assignAtPath(obj?.[head] ?? {}, rest, val);
  return obj;
}

function deleteAtPath(obj: any, path: (string | number)[]) {
  if (!obj || path.length === 0) return;
  const [head, ...rest] = path;
  if (rest.length === 0) {
    if (Array.isArray(obj)) obj.splice(Number(head), 1);
    else delete obj[head as any];
    return;
  }
  deleteAtPath(obj[head as any], rest);
}

function safeStringify(val: any) {
  try {
    return JSON.stringify(val === undefined ? {} : val, null, 2);
  } catch {
    return "{}";
  }
}
