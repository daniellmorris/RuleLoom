import { dump, load, JSON_SCHEMA } from 'js-yaml';
import type { FlowWithMeta } from '../../state/appStore';
import { walkFlow } from '../../state/walk';
import { expandYamlAliases } from '../../utils/yamlTree';

type LayoutNode = { $meta?: unknown };

function behaviorDocument(yaml: string): Record<string, unknown> {
  const document = expandYamlAliases(load(yaml, { schema: JSON_SCHEMA })) as {
    flows?: FlowWithMeta[];
    closures?: FlowWithMeta[];
    inputs?: { triggers?: LayoutNode[] }[];
  };
  for (const flow of [...(document.flows ?? []), ...(document.closures ?? [])]) {
    delete flow.$meta;
    for (const { step } of walkFlow(flow).steps) delete step.$meta;
  }
  for (const input of document.inputs ?? []) {
    for (const trigger of input.triggers ?? []) delete trigger.$meta;
  }
  const { dashboards: _dashboards, ...behavior } = document as typeof document & { dashboards?: unknown };
  return behavior;
}

export function behaviorDiff(before: string, after: string): string | undefined {
  try {
    const oldDocument = behaviorDocument(before);
    const newDocument = behaviorDocument(after);
    const sections = new Set(['flows', 'closures', ...Object.keys(oldDocument), ...Object.keys(newDocument)]);
    return [...sections].map((key) => {
      const sectionYaml = (document: Record<string, unknown>) => {
        const value = document[key];
        const fallback = key === 'version' ? 1 : ['flows', 'closures', 'inputs', 'plugins'].includes(key) ? [] : undefined;
        return dump({ [key]: value ?? fallback }, { lineWidth: -1 });
      };
      return releaseDiff(sectionYaml(oldDocument), sectionYaml(newDocument));
    }).filter(Boolean).join('\n\n');
  } catch {
    return undefined;
  }
}

export function releaseDiff(before: string, after: string): string {
  if (before === after) return '';
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return [
    ...oldLines.slice(Math.max(start - 3, 0), start).map((line) => `  ${line}`),
    ...oldLines.slice(start, oldEnd).map((line) => `- ${line}`),
    ...newLines.slice(start, newEnd).map((line) => `+ ${line}`),
    ...oldLines.slice(oldEnd, oldEnd + 3).map((line) => `  ${line}`),
  ].join('\n');
}
