import { create } from "zustand";
import * as yaml from "js-yaml";
import { nanoid } from "../utils/id";
import { applyMissingAutoLayout, applyMissingTriggerLayout } from "../utils/autoLayout";
import { walkFlow, type StepVisit } from "./walk";
import { useFlowStore } from "./flowStore";
import { useSimulationStore } from './simulationStore';
import { expandYamlAliases } from "../utils/yamlTree";

export type Meta = {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  color?: string;
  collapsed?: boolean;
  id?: string;
  connectorLabels?: Record<string, string>;
};
export type CanvasNote = { id: string; x: number; y: number; text: string };
export type StepWithMeta = any & { $meta?: Meta };
export type FlowWithMeta = {
  type?: string;
  name: string;
  steps: StepWithMeta[];
  $meta?: { id?: string; x?: number; y?: number; disconnected?: { steps: StepWithMeta[] }[]; notes?: CanvasNote[] };
};

export type NodeIndexEntry = {
  id: string;
  path: string;
  kind: "start" | "step";
  arr?: StepWithMeta[];
  idx?: number;
  discIdx?: number;
};

export type NodeIndex = { byId: Record<string, NodeIndexEntry>; pathById: Record<string, string>; idByPath: Record<string, string> };

export type DashboardWidget = {
  type: string;
  title?: string;
  value?: number | string;
  size?: { w: number; h: number };
  position?: { col: number; row: number };
  props?: Record<string, unknown>;
};

export type DashboardEntry = {
  id: string;
  name: string;
  description?: string;
  layout: any; // stores Puck Data directly
};

export type DashboardsState = {
  config?: {
    defaultId?: string;
    currentId?: string;
    grid?: { cols?: number; rowHeight?: number; gap?: number };
  };
  list: DashboardEntry[];
};

const defaultDashboards: DashboardsState = {
  config: { defaultId: "main", currentId: "main", grid: { cols: 12, rowHeight: 120, gap: 12 } },
  list: [
    {
      id: "main",
      name: "Main Dashboard",
      layout: {
        content: [
          {
            type: "FlexColumn",
            props: {
              gap: 12,
              children: [
                {
                  type: "Panel",
                  props: {
                    title: "Recent Runs",
                    children: [
                      {
                        type: "TableWidget",
                        props: {
                          title: "Recent Runs",
                          data:
                            '{"columns":["flow","status","duration"],"rows":[{"flow":"orders","status":"ok","duration":"1200ms"},{"flow":"billing","status":"ok","duration":"980ms"},{"flow":"shipping","status":"warn","duration":"2400ms"}]}'
                        }
                      }
                    ]
                  }
                },
                {
                  type: "FlexRow",
                  props: {
                    gap: 12,
                    children: [
                      {
                        type: "MetricWidget",
                        props: { title: "Errors", value: "12" }
                      },
                      {
                        type: "MetricWidget",
                        props: { title: "Throughput", value: "1.2k/s" }
                      }
                    ]
                  }
                }
              ]
            }
          }
        ]
      }
    }
  ]
};

export interface AppState {
  version: number;
  plugins: any[];
  inputs: any[];
  closures: FlowWithMeta[];
  flows: FlowWithMeta[];
  dashboards?: DashboardsState;
  view?: 'builder' | 'dashboards';
}

function normalizeApp(app: Partial<AppState>): AppState {
  const { view: _view, ...document } = app;
  return {
    ...document,
    version: app.version ?? 1,
    plugins: Array.isArray(app.plugins) ? app.plugins : [],
    inputs: Array.isArray(app.inputs) ? app.inputs : [],
    closures: Array.isArray(app.closures) ? app.closures.map((closure) =>
      !closure.type && Array.isArray(closure.steps) ? { ...closure, type: "flow" } : closure) : [],
    flows: Array.isArray(app.flows) ? app.flows : [],
    dashboards: app.dashboards ?? defaultDashboards
  };
}

interface AppStore {
  app: AppState;
  documentRevision: number;
  loadYaml: (text: string) => void;
  toYaml: () => string;
  setPlugins: (plugins: any[]) => void;
  addPlugin: (plugin: any) => void;
  setFlows: (flows: FlowWithMeta[]) => void;
  addFlow: (name?: string) => void;
  addClosure: (name?: string) => void;
  renameFlow: (idx: number, name: string) => void;
  renameClosure: (idx: number, name: string) => void;
  removeFlow: (idx: number) => void;
  removeClosure: (idx: number) => void;
  setView: (view: 'builder' | 'dashboards') => void;
  setCurrentDashboard: (id: string) => void;
  addDashboard: (name?: string, layout?: any) => void;
  updateDashboardLayout: (id: string, layout: any) => void;
  attachCallChain: (flowName: string, fromId: string, paramName: string, targetId: string) => OperationResult;
  attachFlowStepsChain: (flowName: string, fromId: string, paramName: string, targetId: string) => OperationResult;
  moveStepChainAfter: (flowName: string, sourceId: string, targetId: string) => OperationResult;
  removeConnection: (flowName: string, fromId: string, toId: string, label?: string) => OperationResult;
  deleteNode: (flowName: string, nodeId: string) => OperationResult;
  updateNodeUi: (flowName: string, nodeId: string, ui: Meta) => void;
  addNote: (flowName: string, note?: Partial<Omit<CanvasNote, "id">>) => string | null;
  updateNote: (flowName: string, noteId: string, patch: Partial<Omit<CanvasNote, "id">>) => void;
  deleteNote: (flowName: string, noteId: string) => void;
  addDisconnected: (flowName: string, steps: StepWithMeta[]) => void;
  addTrigger: (type: string, flowName: string) => void;
  addClosureStep: (collection: "flows" | "closures", idx: number, closureName: string) => void;
  updateStepAssign: (flowName: string, nodeId: string, target: string) => void;
  updateStepParam: (flowName: string, nodeId: string, key: string, value: any) => void;
  updateTriggerField: (triggerId: string, key: string, value: any) => void;
  updateInputConfig: (inputIdx: number, key: string, value: any) => void;
  updateInputId: (inputIdx: number, id: string) => void;
  removeInputTrigger: (triggerId: string) => void;
  removeInputInstance: (inputIdx: number) => void;
}

type OperationResult = { ok: true } | { ok: false; error: string };

const defaultState: AppState = {
  version: 1,
  plugins: [{ source: "file", path: "./plugins/rule-loom-core" }],
  inputs: [],
  closures: [],
  flows: [
    {
      name: "Flow 1",
      steps: [],
      $meta: { id: nanoid(), x: 1000, y: 1000, disconnected: [], notes: [] }
    }
  ],
  dashboards: defaultDashboards,
  view: "builder"
};

function ensureFlowMeta(flow: FlowWithMeta) {
  flow.$meta = flow.$meta ?? { id: nanoid(), x: 1000, y: 1000, disconnected: [] };
  flow.$meta.id = flow.$meta.id ?? nanoid();
  flow.$meta.x = flow.$meta.x ?? 1000;
  flow.$meta.y = flow.$meta.y ?? 1000;
  flow.$meta.disconnected = flow.$meta.disconnected ?? [];
  flow.$meta.notes = flow.$meta.notes ?? [];
}

function ensureStepMeta(step: StepWithMeta) {
  step.$meta = step.$meta ?? {};
  step.$meta.id = step.$meta.id ?? nanoid();
}

export function buildNodeIndex(flow: FlowWithMeta): NodeIndex {
  ensureFlowMeta(flow);
  const meta = flow.$meta as NonNullable<FlowWithMeta["$meta"]>;
  const index: NodeIndex = { byId: {}, pathById: {}, idByPath: {} };
  const record = (id: string, path: string, entry: NodeIndexEntry) => {
    index.byId[id] = entry;
    index.pathById[id] = path;
    index.idByPath[path] = id;
  };

  record(meta.id as string, "start", { id: meta.id as string, path: "start", kind: "start", arr: flow.steps, idx: -1 });

  const visits: StepVisit[] = walkFlow(flow).steps;
  visits.forEach((v) => {
    ensureStepMeta(v.step);
    record(v.step.$meta?.id as string, v.path, {
      id: v.step.$meta?.id as string,
      path: v.path,
      kind: "step",
      arr: v.arr,
      idx: v.idx,
      discIdx: v.discIdx
    });
  });

  return index;
}

function uniqueNodeId(preferred: string | undefined, used: Set<string>): string {
  let id = preferred ?? nanoid();
  while (used.has(id)) id = nanoid();
  used.add(id);
  return id;
}

function seedStepIds(flow: FlowWithMeta, used: Set<string>) {
  for (const { step } of walkFlow(flow).steps) {
    ensureStepMeta(step);
    step.$meta!.id = uniqueNodeId(step.$meta!.id, used);
  }
}

function parse(text: string): AppState {
  const obj = expandYamlAliases(yaml.load(text)) as any;
  const nodeIds = new Set<string>();
  const seedFlow = (f: FlowWithMeta) => {
    for (const { step } of walkFlow(f).steps) {
      if (step.closure !== "core.for-each") continue;
      for (const name of ["collection", "steps"]) {
        if (Object.prototype.hasOwnProperty.call(step, name)) {
          (step.parameters ??= {})[name] = step[name];
          delete step[name];
        }
      }
    }
    applyMissingAutoLayout(f);
    ensureFlowMeta(f);
    const meta = f.$meta!;
    meta.id = uniqueNodeId(meta.id, nodeIds);
    seedStepIds(f, nodeIds);
    meta.notes = (meta.notes ?? []).map((note: any) => ({
      id: note.id ?? nanoid(),
      x: typeof note.x === "number" ? note.x : 120,
      y: typeof note.y === "number" ? note.y : 120,
      text: typeof note.text === "string" ? note.text : ""
    }));
  };
  (obj?.flows ?? []).forEach(seedFlow);
  (obj?.closures ?? []).forEach(seedFlow);
  const inputTypeCounts = new Map<string, number>();
  const inputIds = new Set<string>();
  (obj?.inputs ?? []).forEach((inp: any) => {
    const type = inp?.type ?? "input";
    const count = (inputTypeCounts.get(type) ?? 0) + 1;
    inputTypeCounts.set(type, count);
    if (!inp.id) {
      inp.id = nextInputInstanceId(obj?.inputs ?? [], type, count);
    }
    while (inputIds.has(inp.id)) {
      inp.id = nextInputInstanceId(obj?.inputs ?? [], type, count + inputIds.size);
    }
    inputIds.add(inp.id);
    inp.triggers = inp.triggers ?? [];
    inp.triggers.forEach((t: any) => {
      t.$meta = t.$meta ?? {};
      t.$meta.id = uniqueNodeId(t.$meta.id, nodeIds);
    });
  });
  applyMissingTriggerLayout(obj?.inputs ?? [], obj?.flows ?? []);

  return normalizeApp(obj ?? {});
}

function dump(app: AppState): string {
  return yaml.dump(app, { lineWidth: 120 });
}

function getStep(flow: FlowWithMeta, path: string): any {
  if (path === "start") return flow;
  const visit = walkFlow(flow).steps.find((v) => v.path === path);
  return visit?.step ?? null;
}

function setStepMeta(flow: FlowWithMeta, path: string, ui: Meta) {
  const step = getStep(flow, path);
  if (!step) return;
  step.$meta = { ...(step.$meta ?? {}), ...ui };
}

function setStepCall(flow: FlowWithMeta, path: string, paramName: string, targetPath: string | null) {
  const step = getStep(flow, path);
  if (!step) return;
  if (!step.parameters) step.parameters = {};
  if (targetPath) step.parameters[paramName] = { $call: targetPath };
  else delete step.parameters[paramName];
}

function resolveStepArray(flow: FlowWithMeta, path: string): { arr: StepWithMeta[]; idx: number; discIdx?: number } | null {
  if (path === "start") return { arr: flow.steps, idx: -1 };
  const visit = walkFlow(flow).steps.find((v) => v.path === path);
  if (!visit) return null;
  return { arr: visit.arr, idx: visit.idx, discIdx: visit.discIdx };
}

function clearPathValue(root: any, path: string) {
  const parts = path.split('.').filter(Boolean);
  let cursor = root as any;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const keyIdx = part.match(/^([\w$]+)\[(\d+)\]$/);
    const last = i === parts.length - 1;
    if (keyIdx) {
      const [, key, idxStr] = keyIdx;
      const idx = Number(idxStr);
      if (!cursor || typeof cursor !== "object" || !(key in cursor) || !Array.isArray(cursor[key])) return;
      if (last) {
        cursor[key].splice(idx, 1);
        if (cursor[key].length === 0) delete cursor[key];
      } else {
        cursor = cursor[key][idx];
      }
      continue;
    }
    if (Array.isArray(cursor) && part.match(/^\d+$/)) {
      const idx = Number(part);
      if (last) {
        cursor.splice(idx, 1);
      } else {
        cursor = cursor[idx];
      }
      continue;
    }
    if (last) {
      delete cursor?.[part];
    } else {
      cursor = cursor?.[part];
    }
  }
}

function detachChain(
  flow: FlowWithMeta,
  targetPath: string,
  callerCtx?: { arr: StepWithMeta[]; idx: number }
): { chain: StepWithMeta[]; flow: FlowWithMeta } | null {
  const tgt = resolveStepArray(flow, targetPath);
  if (!tgt) return null;
  if (tgt.idx < 0) return null;
  // default: detach tail
  let len = tgt.arr.length - tgt.idx;
  // if target is in same array as caller and before/at caller, detach only that node
  if (callerCtx && callerCtx.arr === tgt.arr && tgt.idx <= callerCtx.idx) {
    len = 1;
  }
  const chain = tgt.arr.splice(tgt.idx, len);
  const fragments = flow.$meta?.disconnected;
  if (tgt.discIdx !== undefined && fragments?.[tgt.discIdx]?.steps === tgt.arr && !tgt.arr.length) {
    fragments.splice(tgt.discIdx, 1);
  }
  return { chain, flow };
}

function moveChain(flow: FlowWithMeta, sourcePath: string, targetPath: string): boolean {
  const source = resolveStepArray(flow, sourcePath);
  const target = resolveStepArray(flow, targetPath);
  if (!source || !target || target.idx < 0 || sourcePath === targetPath
      || targetPath.startsWith(sourcePath + ".") || sourcePath.startsWith(targetPath + ".")) return false;

  if (source.arr === target.arr) {
    if (target.idx <= source.idx) return false;
    const skipped = source.arr.splice(source.idx + 1, target.idx - source.idx - 1);
    if (skipped.length) (flow.$meta!.disconnected ??= []).push({ steps: skipped });
    return true;
  }

  const step = source.arr[source.idx];
  const detached = detachChain(flow, targetPath);
  if (!detached || (step && !walkFlow(flow).steps.some((visit) => visit.step === step))) return false;
  source.arr.splice(source.idx + 1, 0, ...detached.chain);
  return true;
}

function attachCallChainByPath(flow: FlowWithMeta, callerPath: string, paramName: string, targetPath: string): boolean {
  const isBoundaryPrefix = (a: string, b: string) => b === a || b.startsWith(a + ".") || a === b;
  if (isBoundaryPrefix(callerPath, targetPath) || isBoundaryPrefix(targetPath, callerPath)) return false;
  const caller = getStep(flow, callerPath);
  const callerCtx = resolveStepArray(flow, callerPath);
  if (!caller || callerPath === "start") return false;
  const detached = detachChain(flow, targetPath, callerCtx ?? undefined);
  if (!detached || !walkFlow(flow).steps.some(({ step }) => step === caller)) return false;
  caller.parameters = caller.parameters ?? {};
  caller.parameters[paramName] = { $call: { steps: detached.chain } };
  return true;
}

function flowStepsTarget(step: StepWithMeta, path: string) {
  const segments = path.match(/[\w$]+/g) ?? [];
  const key = segments.pop();
  if (!key) return;
  let parent = Array.isArray(step.cases) ? step : (step.parameters ??= {});
  for (const segment of segments) {
    const child = parent[segment];
    if (!child || typeof child !== "object") return;
    parent = child;
  }
  return { parent, key };
}

function attachFlowStepsChainByPath(flow: FlowWithMeta, callerPath: string, paramName: string, targetPath: string): OperationResult {
  if (callerPath === targetPath || callerPath.startsWith(targetPath + ".")) {
    return { ok: false, error: "Cannot attach a step to itself or one of its descendants." };
  }
  const caller = getStep(flow, callerPath);
  const target = caller && callerPath !== "start" && flowStepsTarget(caller, paramName);
  if (!target) return { ok: false, error: "Connection not found." };
  const existing = target.parent[target.key];
  if ((Array.isArray(existing) && existing.length) || (Array.isArray(existing?.steps) && existing.steps.length)) {
    return { ok: false, error: "Remove existing connection first." };
  }
  const detached = detachChain(flow, targetPath, resolveStepArray(flow, callerPath) ?? undefined);
  if (!detached || !walkFlow(flow).steps.some(({ step }) => step === caller)) {
    return { ok: false, error: "Unable to move chain without detaching its parent." };
  }
  target.parent[target.key] = detached.chain;
  return { ok: true };
}

function editIndexedStep(
  app: AppState,
  flowName: string,
  nodeId: string,
  edit: (flow: FlowWithMeta, path: string) => void,
): AppState {
  const where = findFlowOrClosure(app, flowName);
  if (!where) return app;
  const list = [...app[where.kind]];
  const flow: FlowWithMeta = JSON.parse(JSON.stringify(list[where.idx]));
  const path = buildNodeIndex(flow).pathById[nodeId];
  if (!path) return app;
  edit(flow, path);
  list[where.idx] = flow;
  return { ...app, [where.kind]: list };
}

function setStepParam(flow: FlowWithMeta, path: string, key: string, value: any) {
  const step = getStep(flow, path);
  if (!step) return;
  if ((Array.isArray(step.cases) || step.type === "branch") && (key === "cases" || key === "otherwise")) {
    step[key] = value;
  } else {
    step.parameters = { ...(step.parameters ?? {}), [key]: value };
  }
}

function findFlowOrClosure(app: AppState, name: string): { kind: "flows" | "closures"; idx: number } | null {
  const fIdx = app.flows.findIndex((f) => f.name === name);
  if (fIdx >= 0) return { kind: "flows", idx: fIdx };
  const cIdx = app.closures.findIndex((f) => f.name === name);
  if (cIdx >= 0) return { kind: "closures", idx: cIdx };
  return null;
}

function findTriggerById(inputs: any[], triggerId: string): { inputIdx: number; triggerIdx: number } | null {
  for (let i = 0; i < inputs.length; i++) {
    const triggers = inputs[i]?.triggers ?? [];
    for (let t = 0; t < triggers.length; t++) {
      const meta = triggers[t]?.$meta;
      if (meta?.id === triggerId) {
        return { inputIdx: i, triggerIdx: t };
      }
    }
  }
  return null;
}

function findStepById(flow: FlowWithMeta, id: string): { step: StepWithMeta | null; path: string | null } {
  const visit = walkFlow(flow).steps.find((v) => v.step?.$meta?.id === id);
  return visit ? { step: visit.step, path: visit.path } : { step: null, path: null };
}

function disconnectedGuard(flow: FlowWithMeta, loc?: NodeIndexEntry): string | null {
  if (!loc) return "Node not found";
  if (loc.discIdx !== undefined && (loc.idx ?? 0) > 0
      && flow.$meta?.disconnected?.[loc.discIdx]?.steps === loc.arr) {
    return "Node must be the first step in a disconnected chain before connecting.";
  }
  return null;
}

export const useAppStore = create<AppStore>((set, get) => ({
  app: defaultState,
  documentRevision: 0,
  loadYaml: (text) => {
    const app = parse(text);
    useSimulationStore.setState({ result: undefined });
    useFlowStore.setState({
      activeMode: app.flows.length === 0 && app.closures.length > 0 ? 'closure' : 'flow',
      activeFlowId: 0,
      activeClosureId: 0,
      selection: { nodeId: null },
    });
    set((state) => ({ app, documentRevision: state.documentRevision + 1 }));
  },
  toYaml: () => dump(normalizeApp(get().app)),
  setView: (view) => set((state) => ({ app: { ...state.app, view } })),
  setPlugins: (plugins) =>
    set((state) => ({
      app: { ...state.app, plugins: Array.isArray(plugins) ? plugins : [] },
    })),
  addPlugin: (plugin) =>
    set((state) => ({
      app: { ...state.app, plugins: upsertPlugin(state.app.plugins, plugin) },
    })),
  setFlows: (flows) => set((state) => ({ app: { ...state.app, flows } })),
  addFlow: (name = "New Flow") =>
    set((state) => {
      const flows = [...state.app.flows, { name, steps: [], $meta: { id: nanoid(), x: 60, y: 120, disconnected: [], notes: [] } }];
      return { app: { ...state.app, flows } };
    }),
  addClosure: (name = "New Closure") =>
    set((state) => {
      const closures = [...state.app.closures, { type: "flow", name, steps: [], $meta: { id: nanoid(), x: 60, y: 120, disconnected: [], notes: [] } }];
      return { app: { ...state.app, closures } };
    }),
  setCurrentDashboard: (id) =>
    set((state) => {
      const dashboards = state.app.dashboards ?? defaultDashboards;
      return { app: { ...state.app, dashboards: { ...dashboards, config: { ...dashboards.config, currentId: id } } } };
    }),
  addDashboard: (name = "New Dashboard", layout) =>
    set((state) => {
      const dashboards = state.app.dashboards ?? defaultDashboards;
      const id = nanoid();
      const nextDash = {
        id,
        name,
        layout:
          layout ??
          {
            version: 1,
            regions: [
              {
                id: "canvas",
                blocks: [{ name: "DashboardGrid", props: { widgets: [] } }]
              }
            ]
          }
      };
      return {
        app: {
          ...state.app,
          dashboards: {
            ...dashboards,
            config: { ...dashboards.config, currentId: id },
            list: [...(dashboards.list ?? []), nextDash]
          }
        }
      };
    }),
  updateDashboardLayout: (id, layout) =>
    set((state) => {
      const dashboards = state.app.dashboards ?? defaultDashboards;
      const list = (dashboards.list ?? []).map((d) => (d.id === id ? { ...d, layout } : d));
      return { app: { ...state.app, dashboards: { ...dashboards, list } } };
    }),
  renameFlow: (idx, name) =>
    set((state) => {
      const flows = state.app.flows.map((f, i) => (i === idx ? { ...f, name } : f));
      const oldName = state.app.flows[idx]?.name;
      const inputs = (state.app.inputs ?? []).map((inp) => ({
        ...inp,
        triggers: (inp.triggers ?? []).map((t: any) => (oldName && t.flow === oldName ? { ...t, flow: name } : t))
      }));
      return { app: { ...state.app, flows, inputs } };
    }),
  renameClosure: (idx, name) =>
    set((state) => {
      const oldName = state.app.closures[idx]?.name;
      const nextName = name.trim();
      if (!oldName || !nextName || oldName === nextName || state.app.closures.some((item) => item.name === nextName)) return state;
      const { flows, closures } = structuredClone({ flows: state.app.flows, closures: state.app.closures });
      closures[idx].name = nextName;
      const visited = new WeakSet<object>();
      const renameCalls = (value: unknown) => {
        if (!value || typeof value !== "object" || visited.has(value)) return;
        visited.add(value);
        if (Array.isArray(value)) {
          value.forEach(renameCalls);
          return;
        }
        const params = value as Record<string, unknown>;
        const call = params.$call as { name?: unknown } | undefined;
        if (call?.name === oldName) call.name = nextName;
        Object.values(params).forEach(renameCalls);
      };
      [...flows, ...closures].forEach((flow) => {
        walkFlow(flow).steps.forEach(({ step }) => {
          if (step.closure === oldName) step.closure = nextName;
          const conditions = Array.isArray(step.when) ? step.when : [step.when];
          for (const condition of conditions) {
            if (condition?.closure === oldName) condition.closure = nextName;
            renameCalls(condition?.parameters);
          }
          renameCalls(step.parameters);
        });
      });
      return { app: { ...state.app, flows, closures } };
    }),
  removeFlow: (idx) =>
    set((state) => {
      const flows = state.app.flows.filter((_, i) => i !== idx);
      return { app: { ...state.app, flows } };
    }),
  removeClosure: (idx) =>
    set((state) => {
      const closures = state.app.closures.filter((_, i) => i !== idx);
      return { app: { ...state.app, closures } };
    }),
  attachCallChain: (flowName, fromId, paramName, targetId) => {
    let outcome: OperationResult = { ok: false, error: "Node not found" };
    set((state) => {
      const where = findFlowOrClosure(state.app, flowName);
      if (!where) return state;
      const list = state.app[where.kind].map((f: FlowWithMeta, i: number) => {
        if (i !== where.idx) return f;
        const copy: FlowWithMeta = JSON.parse(JSON.stringify(f));
        const index = buildNodeIndex(copy);
        const fromLoc = index.byId[fromId];
        const tgtLoc = index.byId[targetId];
        const guard = disconnectedGuard(copy, tgtLoc);
        if (!fromLoc || !tgtLoc || guard) {
          outcome = { ok: false, error: guard ?? "Node not found" };
          return f;
        }
        const fromStep = getStep(copy, fromLoc.path);
        const existing = fromStep?.parameters?.[paramName];
        if (existing && ((Array.isArray(existing.steps) && existing.steps.length) || (existing.$call && (typeof existing.$call === "string" || Array.isArray(existing.$call?.steps))))) {
          outcome = { ok: false, error: "Remove existing connection first." };
          return f;
        }
        const moved = attachCallChainByPath(copy, fromLoc.path, paramName, tgtLoc.path);
        outcome = moved ? { ok: true } : { ok: false, error: "Unable to connect this step." };
        return moved ? copy : f;
      });
      return { app: { ...state.app, [where.kind]: list } as AppState };
    });
    return outcome;
  },
  attachFlowStepsChain: (flowName, fromId, paramName, targetId) => {
    let outcome: OperationResult = { ok: false, error: "Node not found" };
    set((state) => {
      const where = findFlowOrClosure(state.app, flowName);
      if (!where) return state;
      const list = state.app[where.kind].map((f: FlowWithMeta, i: number) => {
        if (i !== where.idx) return f;
        const copy: FlowWithMeta = JSON.parse(JSON.stringify(f));
        const index = buildNodeIndex(copy);
        const fromLoc = index.byId[fromId];
        const tgtLoc = index.byId[targetId];
        const guard = disconnectedGuard(copy, tgtLoc);
        if (!fromLoc || !tgtLoc || guard) {
          outcome = { ok: false, error: guard ?? "Node not found" };
          return f;
        }
        outcome = attachFlowStepsChainByPath(copy, fromLoc.path, paramName, tgtLoc.path);
        return outcome.ok ? copy : f;
      });
      return { app: { ...state.app, [where.kind]: list } as AppState };
    });
    return outcome;
  },
  moveStepChainAfter: (flowName, sourceId, targetId) => {
    let outcome: OperationResult = { ok: false, error: "Node not found" };
    set((state) => {
      const where = findFlowOrClosure(state.app, flowName);
      if (!where) return state;
      const list = state.app[where.kind].map((f: FlowWithMeta, i: number) => {
        if (i !== where.idx) return f;
        const copy: FlowWithMeta = JSON.parse(JSON.stringify(f));
        const index = buildNodeIndex(copy);
        const srcLoc = index.byId[sourceId];
        const tgtLoc = index.byId[targetId];
        const guard = disconnectedGuard(copy, tgtLoc);
        if (!srcLoc || !tgtLoc || guard) {
          outcome = { ok: false, error: guard ?? "Node not found" };
          return f;
        }
        // prevent overriding existing "next" without removal
        const walk = walkFlow(copy);
        const arrMeta = walk.arrays.find((a) => a.stepPaths.includes(srcLoc.path));
        const nextPath = srcLoc.kind === "start"
          ? walk.arrays.find(({ pathPrefix }) => pathPrefix === "")?.stepPaths[0]
          : arrMeta?.stepPaths[arrMeta.stepPaths.indexOf(srcLoc.path) + 1];
        if (nextPath && nextPath !== tgtLoc.path) {
          outcome = { ok: false, error: "Remove existing next connection first." };
          return f;
        }
        const moved = moveChain(copy, srcLoc.path, tgtLoc.path);
        outcome = moved ? { ok: true } : { ok: false, error: "Unable to move chain" };
        return moved ? copy : f;
      });
      return { app: { ...state.app, [where.kind]: list } as AppState };
    });
    return outcome;
  },
  removeConnection: (flowName, fromId, toId, label) => {
    let outcome: OperationResult = { ok: false, error: "Connection not found" };
    set((state) => {
      const where = findFlowOrClosure(state.app, flowName);
      if (!where) return state;
      const list = state.app[where.kind].map((f: FlowWithMeta, i: number) => {
        if (i !== where.idx) return f;
        const copy: FlowWithMeta = JSON.parse(JSON.stringify(f));
        ensureFlowMeta(copy);
        const index = buildNodeIndex(copy);
        const walk = walkFlow(copy);
        const fromPath = index.pathById[fromId];
        const toPath = index.pathById[toId];
        const fromVisit = walk.steps.find((v) => v.path === fromPath);
        const toVisit = walk.steps.find((v) => v.path === toPath);
        // special case start -> first
        if (fromPath === "start" && toVisit) {
          const main = copy.steps ?? [];
          const tail = main.splice(toVisit.idx);
          if (tail.length) {
            const meta = copy.$meta ?? {};
            copy.$meta = { ...meta, disconnected: [...(meta.disconnected ?? []), { steps: tail }] };
            outcome = { ok: true };
            return copy;
          }
        }
        if (!fromVisit || !toVisit) {
          outcome = { ok: false, error: "Connection not found" };
          return f;
        }

        // find array meta containing the target
        const arrMeta = walk.arrays.find((a) => a.stepPaths.includes(toPath));
        if (arrMeta?.parentStepPath === fromPath && arrMeta.stepPaths[0] === toPath) {
          // Detach the child sequence when removing its connection to the parent.
          const parent = getStep(copy, arrMeta.parentStepPath);
          if (!parent) {
            outcome = { ok: false, error: "Parent not found" };
            return f;
          }
          const detached = arrMeta.steps.splice(0, arrMeta.steps.length);
          const meta = copy.$meta ?? {};
          copy.$meta = { ...meta, disconnected: [...(meta.disconnected ?? []), { steps: detached }] };
          clearPathValue(parent, arrMeta.pathPrefix.replace(`${arrMeta.parentStepPath}.`, "").replace(/\.$/, ""));
          outcome = { ok: true };
          return copy;
        }

        // main flow: if consecutive in same array, detach tail starting at target into disconnected
        if (fromVisit.arr === toVisit.arr && toVisit.idx === fromVisit.idx + 1) {
          const tail = fromVisit.arr.splice(toVisit.idx);
          if (tail.length) {
            const meta = copy.$meta ?? {};
            copy.$meta = { ...meta, disconnected: [...(meta.disconnected ?? []), { steps: tail }] };
            outcome = { ok: true };
            return copy;
          }
        }

        // fallback: detach target chain into disconnected
        const chainCtx = detachChain(copy, toPath, { arr: fromVisit.arr, idx: fromVisit.idx });
        if (chainCtx?.chain?.length) {
          const meta = copy.$meta ?? {};
          copy.$meta = { ...meta, disconnected: [...(meta.disconnected ?? []), { steps: chainCtx.chain }] };
          outcome = { ok: true };
          return copy;
        }

        outcome = { ok: false, error: "Unable to remove connection" };
        return f;
      });
      return { app: { ...state.app, [where.kind]: list } as AppState };
    });
    return outcome;
  },
  deleteNode: (flowName, nodeId) => {
    const inputs = get().app.inputs;
    const trigger = findTriggerById(inputs, nodeId);
    if (trigger && inputs[trigger.inputIdx].triggers[trigger.triggerIdx].flow === flowName) {
      get().removeInputTrigger(nodeId);
      return { ok: true };
    }
    let outcome: OperationResult = { ok: false, error: "Node not found" };
    set((state) => {
      const where = findFlowOrClosure(state.app, flowName);
      if (!where) return state;
      const list = state.app[where.kind].map((f: FlowWithMeta, i: number) => {
        if (i !== where.idx) return f;
        const copy: FlowWithMeta = JSON.parse(JSON.stringify(f));
        const removed = removeStepById(copy, nodeId);
        outcome = removed ? { ok: true } : { ok: false, error: "Cannot delete this node" };
        return removed ? copy : f;
      });
      return { app: { ...state.app, [where.kind]: list } as AppState };
    });
    return outcome;
  },
  updateNodeUi: (flowName, nodeId, ui) =>
    set((state) => {
      const inputs = JSON.parse(JSON.stringify(state.app.inputs ?? []));
      const triggerLoc = findTriggerById(inputs, nodeId);
      if (triggerLoc) {
        const triggers = inputs[triggerLoc.inputIdx].triggers ?? [];
        const current = triggers[triggerLoc.triggerIdx] ?? {};
        const meta = current.$meta ?? {};
        triggers[triggerLoc.triggerIdx] = { ...current, $meta: { ...meta, ...ui } };
        inputs[triggerLoc.inputIdx] = { ...inputs[triggerLoc.inputIdx], triggers: [...triggers] };
        return { app: { ...state.app, inputs } };
      }

      const where = findFlowOrClosure(state.app, flowName);
      if (!where) return state;
      const list = state.app[where.kind].map((f: FlowWithMeta, i: number) => {
        if (i !== where.idx) return f;
        const copy: FlowWithMeta = JSON.parse(JSON.stringify(f));
        const index = buildNodeIndex(copy);
        const path = index.pathById[nodeId];
        if (!path) {
          const fallback = findStepById(copy, nodeId);
          if (!fallback.path) return f;
          setStepMeta(copy, fallback.path, ui);
          return copy;
        }
        if (path === "start") {
          const meta = copy.$meta ?? {};
          copy.$meta = { ...meta, ...ui };
        } else {
          setStepMeta(copy, path, ui);
        }
        return copy;
      });
      return { app: { ...state.app, [where.kind]: list } as AppState };
    }),
  addNote: (flowName, note) => {
    const noteId = nanoid();
    let added = false;
    set((state) => {
      const where = findFlowOrClosure(state.app, flowName);
      if (!where) return state;
      const list = state.app[where.kind].map((f: FlowWithMeta, i: number) => {
        if (i !== where.idx) return f;
        const copy: FlowWithMeta = JSON.parse(JSON.stringify(f));
        ensureFlowMeta(copy);
        const nextNote: CanvasNote = {
          id: noteId,
          x: typeof note?.x === "number" ? note.x : 120,
          y: typeof note?.y === "number" ? note.y : 120,
          text: typeof note?.text === "string" ? note.text : ""
        };
        copy.$meta = { ...(copy.$meta ?? {}), notes: [...(copy.$meta?.notes ?? []), nextNote] };
        added = true;
        return copy;
      });
      return { app: { ...state.app, [where.kind]: list } as AppState };
    });
    return added ? noteId : null;
  },
  updateNote: (flowName, noteId, patch) =>
    set((state) => {
      const where = findFlowOrClosure(state.app, flowName);
      if (!where) return state;
      const list = state.app[where.kind].map((f: FlowWithMeta, i: number) => {
        if (i !== where.idx) return f;
        const copy: FlowWithMeta = JSON.parse(JSON.stringify(f));
        ensureFlowMeta(copy);
        copy.$meta = {
          ...(copy.$meta ?? {}),
          notes: (copy.$meta?.notes ?? []).map((note) => (note.id === noteId ? { ...note, ...patch, id: note.id } : note))
        };
        return copy;
      });
      return { app: { ...state.app, [where.kind]: list } as AppState };
    }),
  deleteNote: (flowName, noteId) =>
    set((state) => {
      const where = findFlowOrClosure(state.app, flowName);
      if (!where) return state;
      const list = state.app[where.kind].map((f: FlowWithMeta, i: number) => {
        if (i !== where.idx) return f;
        const copy: FlowWithMeta = JSON.parse(JSON.stringify(f));
        ensureFlowMeta(copy);
        copy.$meta = { ...(copy.$meta ?? {}), notes: (copy.$meta?.notes ?? []).filter((note) => note.id !== noteId) };
        return copy;
      });
      return { app: { ...state.app, [where.kind]: list } as AppState };
    }),
  addDisconnected: (flowName, steps) =>
    set((state) => {
      const flows = state.app.flows.map((f) => {
        if (f.name !== flowName) return f;
        ensureFlowMeta(f as FlowWithMeta);
        const meta = f.$meta ?? {};
        const disc = meta.disconnected ?? [];
        return { ...f, $meta: { ...meta, disconnected: [...(meta.disconnected ?? []), { steps }] } } as FlowWithMeta;
      });
      return { app: { ...state.app, flows } };
    }),
  addTrigger: (type, flowName) =>
    set((state) => {
      const inputs = state.app.inputs.map((i) => ({ ...i, triggers: i.triggers ? [...i.triggers] : [] }));
      const instanceIndex = inputs.filter((i) => i.type === type).length + 1;
      const target = { type, id: nextInputInstanceId(inputs, type, instanceIndex), config: {}, triggers: [] as any[] };
      inputs.push(target);
      target.triggers = [
        ...(target.triggers ?? []),
        { flow: flowName, $meta: { id: nanoid(), x: 40, y: 160 + (inputs.length - 1) * 120 } }
      ];
      return { app: { ...state.app, inputs } };
    }),
  addClosureStep: (collection, flowIdx, closureName) =>
    set((state) => {
      const key = collection === "closures" ? "closures" : "flows";
      const list = state.app[key].map((f: any) => JSON.parse(JSON.stringify(f)) as FlowWithMeta);
      const flow = list[flowIdx] ?? list[0];
      if (!flow) return state;
      ensureFlowMeta(flow);
      const disc = flow.$meta?.disconnected ?? [];
      const { x, y } = findOpenSlot(flow);
      const step: StepWithMeta = {
        closure: closureName,
        parameters: {},
        $meta: { id: nanoid(), x, y }
      };
      disc.push({ steps: [step] });
      flow.$meta = { ...(flow.$meta ?? {}), disconnected: disc };
      list[flowIdx] = flow;
      return { app: { ...state.app, [key]: list } as AppState };
  }),
  updateStepParam: (flowName, nodeId, key, value) =>
    set(({ app }) => ({ app: editIndexedStep(app, flowName, nodeId, (flow, path) => setStepParam(flow, path, key, value)) })),
  updateStepAssign: (flowName, nodeId, target) =>
    set(({ app }) => ({ app: editIndexedStep(app, flowName, nodeId, (flow, path) => {
      const step = getStep(flow, path);
      if (!step) return;
      if (target) step.assign = target;
      else delete step.assign;
    }) })),
  updateTriggerField: (triggerId, key, value) =>
    set((state) => {
      const inputs = JSON.parse(JSON.stringify(state.app.inputs ?? []));
      const loc = findTriggerById(inputs, triggerId);
      if (!loc) return state;
      const trig = { ...(inputs[loc.inputIdx].triggers?.[loc.triggerIdx] ?? {}) };
      trig[key] = value;
      inputs[loc.inputIdx].triggers[loc.triggerIdx] = trig;
      return { app: { ...state.app, inputs } };
    }),
  updateInputConfig: (inputIdx, key, value) =>
    set((state) => {
      const inputs = JSON.parse(JSON.stringify(state.app.inputs ?? []));
      if (!inputs[inputIdx]) return state;
      const cfg = { ...(inputs[inputIdx].config ?? {}) };
      cfg[key] = value;
      inputs[inputIdx] = { ...inputs[inputIdx], config: cfg };
      return { app: { ...state.app, inputs } };
    }),
  updateInputId: (inputIdx, id) =>
    set((state) => {
      const inputs = JSON.parse(JSON.stringify(state.app.inputs ?? []));
      if (!inputs[inputIdx]) return state;
      inputs[inputIdx] = { ...inputs[inputIdx], id };
      return { app: { ...state.app, inputs } };
    }),
  removeInputTrigger: (triggerId) =>
    set((state) => {
      const inputs = state.app.inputs ?? [];
      const loc = findTriggerById(inputs, triggerId);
      if (!loc) return state;
      const instance = inputs[loc.inputIdx];
      const triggers = instance.triggers.filter((_: unknown, index: number) => index !== loc.triggerIdx);
      const next = [...inputs];
      if (triggers.length) next[loc.inputIdx] = { ...instance, triggers };
      else next.splice(loc.inputIdx, 1);
      return { app: { ...state.app, inputs: next } };
    }),
  removeInputInstance: (inputIdx) =>
    set((state) => {
      const inputs = JSON.parse(JSON.stringify(state.app.inputs ?? []));
      if (!inputs[inputIdx]) return state;
      inputs.splice(inputIdx, 1);
      return { app: { ...state.app, inputs } };
    }),
}));

function nextInputInstanceId(inputs: any[], type: string, preferredIndex: number): string {
  const existing = new Set(inputs.map((input) => input?.id).filter(Boolean));
  let idx = preferredIndex;
  let candidate = `${type}-${idx}`;
  while (existing.has(candidate)) {
    idx += 1;
    candidate = `${type}-${idx}`;
  }
  return candidate;
}

const SLOT_X = 240;
const SLOT_Y = 160;
const MIN_COORD = 20;

function findOpenSlot(flow: FlowWithMeta): { x: number; y: number } {
  ensureFlowMeta(flow);
  const occupied = collectPositions(flow);
  const baseX = flow.$meta?.x ?? 1000;
  const baseY = flow.$meta?.y ?? 1000;

  for (let radius = 0; radius < 12; radius++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dy = -radius; dy <= radius; dy++) {
        if (Math.abs(dx) !== radius && Math.abs(dy) !== radius) continue; // perimeter positions first
        const x = Math.max(MIN_COORD, baseX + dx * SLOT_X);
        const y = Math.max(MIN_COORD, baseY + dy * SLOT_Y);
        const collides = occupied.some((p) => Math.abs(p.x - x) < SLOT_X * 0.6 && Math.abs(p.y - y) < SLOT_Y * 0.6);
        if (!collides) return { x, y };
      }
    }
  }

  return { x: baseX + SLOT_X, y: baseY + SLOT_Y };
}

function collectPositions(flow: FlowWithMeta): { x: number; y: number }[] {
  const positions: { x: number; y: number }[] = [];
  if (flow.$meta?.x != null && flow.$meta?.y != null) positions.push({ x: flow.$meta.x, y: flow.$meta.y });

  for (const { step } of walkFlow(flow).steps) {
    const { x, y } = step.$meta ?? {};
    if (x != null && y != null) positions.push({ x, y });
  }
  return positions;
}

function removeStepById(flow: FlowWithMeta, nodeId: string): boolean {
  const location = walkFlow(flow).steps.find(({ step }) => step.$meta?.id === nodeId);
  if (!location) return false;

  location.arr.splice(location.idx, 1);
  if (flow.$meta?.disconnected && location.discIdx !== undefined) {
    flow.$meta.disconnected = flow.$meta.disconnected.filter(({ steps }) => steps.length > 0);
  }
  return true;
}

function upsertPlugin(list: any[], plugin: any): any[] {
  const key = plugin?.id ?? plugin?.manifestUrl;
  if (!key) return list;
  const idx = list.findIndex((p) => (p?.id ?? p?.manifestUrl) === key);
  if (idx >= 0) {
    const next = [...list];
    next[idx] = { ...next[idx], ...plugin };
    return next;
  }
  return [...list, plugin];
}
