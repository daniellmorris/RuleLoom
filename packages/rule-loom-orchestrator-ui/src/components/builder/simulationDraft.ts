import { JSON_SCHEMA, load } from 'js-yaml';
import type { BuilderNodeData, FlowBuilderFlowState } from './FlowBuilder';

type Step = Record<string, unknown>;

export function draftSimulationConfig(config: string, draft: FlowBuilderFlowState): string {
  const document = load(config, { schema: JSON_SCHEMA }) as { flows: { name: string; steps: Step[] }[] };
  const saved = document.flows.find((flow) => flow.name === draft.id);
  if (document.flows.some((flow) => flow !== saved && flow.name === draft.name)) {
    throw new Error(`A saved flow already uses the name “${draft.name}”.`);
  }
  const nodes = new Map(draft.nodes.map((node) => [node.id, node]));
  const exits = new Map<string, string>();
  const targets = new Set<string>();
  for (const { source, target } of draft.edges) {
    if (!nodes.has(source) || !nodes.has(target) || exits.has(source) || targets.has(target)) {
      throw new Error('Connect the draft as one sequence before simulating. Define branch paths in runner YAML.');
    }
    exits.set(source, target);
    targets.add(target);
  }
  const roots = draft.nodes.filter((node) => !targets.has(node.id));
  if (nodes.size && roots.length !== 1) throw new Error('Connect the draft as one sequence before simulating.');

  const steps: Step[] = [];
  let cursor: (typeof roots)[number] | undefined = roots[0];
  while (cursor && steps.length < nodes.size) {
    const data = cursor.data;
    const originalIndex = /^step-(\d+)$/.exec(cursor.id)?.[1];
    const original = originalIndex === undefined ? undefined : saved?.steps?.[Number(originalIndex)];
    if (data.typeLabel === 'branch') {
      if (data.parameters === undefined && original) {
        steps.push(original);
      } else {
        const text = data.parameters?.trim();
        const branch = (text ? load(text, { schema: JSON_SCHEMA }) : undefined) as {
          cases?: unknown; otherwise?: unknown;
        } | null | undefined;
        if (!Array.isArray(branch?.cases) || (branch.otherwise !== undefined && !Array.isArray(branch.otherwise))) {
          throw new Error('Define this branch with a cases array and optional otherwise steps.');
        }
        if (original?.closure === 'core.branch') {
          const step = { ...original, parameters: branch };
          applyInvocationOptions(step, data, original);
          steps.push(step);
        } else {
          const step: Step = { ...(original ?? { type: 'branch' }), cases: branch.cases };
          if (branch.otherwise === undefined) delete step.otherwise;
          else step.otherwise = branch.otherwise;
          steps.push(step);
        }
      }
    } else {
      if (!data.closure) throw new Error(`Choose a closure for “${data.label}” before simulating.`);
      const step: Step = { ...original, closure: data.closure };
      const parameters = data.parameters?.trim();
      if (parameters) {
        const value = load(parameters, { schema: JSON_SCHEMA });
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Parameters for “${data.label}” must be a mapping.`);
        step.parameters = value;
      } else {
        delete step.parameters;
      }
      applyInvocationOptions(step, data, original);
      steps.push(step);
    }
    const next = exits.get(cursor.id);
    cursor = next ? nodes.get(next) : undefined;
  }
  if (steps.length !== nodes.size || cursor) throw new Error('Connect the draft as one sequence without cycles before simulating.');
  return JSON.stringify({
    ...document,
    flows: [...document.flows.filter((flow) => flow !== saved),
      { ...saved, name: draft.name, steps }],
  });
}

function applyInvocationOptions(step: Step, data: BuilderNodeData, original: Step | undefined) {
  if (data.assign) step.assign = data.assign;
  else delete step.assign;
  const when = data.when?.trim();
  if (when && when !== conditionSummary(original?.when)) {
    step.when = load(when, { schema: JSON_SCHEMA });
  } else if (!when) {
    delete step.when;
  }
}

export function conditionSummary(condition: unknown): string {
  if (!condition) return '';
  if (typeof condition === 'string') return condition;
  if (Array.isArray(condition)) return condition.map(conditionSummary).join(' AND ');
  if (typeof condition === 'object') {
    const clause = condition as { closure?: string; negate?: boolean };
    return `${clause.negate ? 'NOT ' : ''}${clause.closure ?? 'condition'}`;
  }
  return String(condition);
}


export function createsCycle(edges: FlowBuilderFlowState['edges'], source: string, target: string): boolean {
  const pending = [target];
  const visited = new Set<string>();
  while (pending.length) {
    const next = pending.pop()!;
    if (next === source) return true;
    if (visited.has(next)) continue;
    visited.add(next);
    for (const edge of edges) {
      if (edge.source === next) pending.push(edge.target);
    }
  }
  return false;
}
