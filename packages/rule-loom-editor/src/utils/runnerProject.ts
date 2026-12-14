import * as yaml from 'js-yaml';
import type { AppState } from '../state/appStore';
import { expandYamlAliases } from './yamlTree';

type Definition = { name?: string; id?: string; $meta?: { id?: string }; [key: string]: unknown };
type Input = Definition & { type: string; triggers: Definition[] };
type Document = Record<string, unknown>;
type Ownership = { flows: string[]; closures: string[]; inputs: string[]; triggers: string[][] };
type Project = {
  root: string;
  files: string[];
  yaml: string;
  ownership: Ownership;
};

export function projectFiles(text: string): string[] {
  const { files } = readDocument(text, 'Project root');
  if (!Array.isArray(files) || !files.length || files.length > 128) {
    throw new Error('The project root must list between 1 and 128 YAML files.');
  }
  const seen = new Set<string>();
  for (const file of files) {
    if (typeof file !== 'string' || !/\.ya?ml$/.test(file)
      || /[\\:]/.test(file) || file.split('/').some((part) => ['', '.', '..'].includes(part))) {
      throw new Error(`Invalid project YAML path: ${file}`);
    }
    if (seen.has(file)) throw new Error(`Project file appears more than once: ${file}`);
    seen.add(file);
  }
  return files;
}

function readDocument(text: string, file: string): Document {
  try {
    const result = expandYamlAliases(yaml.load(text));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Expected a YAML mapping.');
    return result as Document;
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`);
  }
}

function definitions(value: unknown, label: string): Definition[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new Error(`${label} must be an array of mappings.`);
  }
  return value;
}

export function assembleProject(root: string, texts: Map<string, string>): Project {
  const rootText = texts.get(root);
  if (rootText === undefined) throw new Error(`${root} is missing.`);
  const files = projectFiles(rootText);
  if (files.includes(root)) throw new Error('A project cannot include its root in files.');
  const document = readDocument(rootText, root);
  delete document.files;
  const flows: Definition[] = [];
  const closures: Definition[] = [];
  const inputs: Input[] = [];
  const ownership: Ownership = { flows: [], closures: [], inputs: [], triggers: [] };
  const listeners = new Map<string, number>();
  for (const file of [root, ...files]) {
    const text = texts.get(file);
    if (text === undefined) throw new Error(`Project file is missing: ${file}`);
    const part = file === root ? document : readDocument(text, file);
    if (file !== root) {
      const unsupported = Object.keys(part).find((key) => !['flows', 'closures', 'inputs', 'httpRoutes'].includes(key));
      if (unsupported) throw new Error(`${file}: '${unsupported}' belongs in the project root or is unsupported.`);
    }
    const sectionFlows = definitions(part.flows, `${file}: flows`);
    const sectionClosures = definitions(part.closures, `${file}: closures`);
    if (file !== root && sectionClosures.some((closure) => closure.type === 'module')) {
      throw new Error(`${file}: module closures belong in the project root.`);
    }
    flows.push(...sectionFlows);
    closures.push(...sectionClosures);
    ownership.flows.push(...sectionFlows.map(() => file));
    ownership.closures.push(...sectionClosures.map(() => file));

    for (const spec of definitions(part.inputs, `${file}: inputs`)) {
      if (typeof spec.type !== 'string') throw new Error(`${file}: input requires a type.`);
      if (file === root && spec.type === 'http' && spec.id) {
        if (listeners.has(spec.id)) throw new Error(`${root}: duplicate HTTP listener '${spec.id}'.`);
        listeners.set(spec.id, inputs.length);
      }
      const triggers = definitions(spec.triggers, `${file}: input triggers`);
      inputs.push({ ...spec, type: spec.type, triggers: [...triggers] });
      ownership.inputs.push(file);
      ownership.triggers.push(triggers.map(() => file));
    }

    if (part.httpRoutes !== undefined) {
      if (!part.httpRoutes || typeof part.httpRoutes !== 'object' || Array.isArray(part.httpRoutes)) {
        throw new Error(`${file}: httpRoutes must map listener IDs to route arrays.`);
      }
      for (const [id, value] of Object.entries(part.httpRoutes)) {
        const index = listeners.get(id);
        if (index === undefined) throw new Error(`${file}: HTTP listener '${id}' is not defined in ${root}.`);
        const routes = definitions(value, `${file}: routes for '${id}'`);
        inputs[index].triggers.push(...routes);
        ownership.triggers[index].push(...routes.map(() => file));
      }
    }
  }
  for (const [kind, entries] of [['flow', flows], ['closure', closures]] as const) {
    const names = new Set<string>();
    for (const { name } of entries) {
      if (!name || names.has(name)) throw new Error(`Missing or duplicate ${kind} name: ${name ?? '(unnamed)'}.`);
      names.add(name);
    }
  }
  delete document.httpRoutes;
  return {
    root, files, ownership,
    yaml: yaml.dump({ ...document, flows, closures, inputs }, { noRefs: true }),
  };
}

export function projectWriter(project: Project, imported: AppState): (app: AppState) => Map<string, string> {
  const { root, files, ownership } = project;
  const id = (definition: Definition) => definition.$meta?.id;
  const flowFiles = new Map(imported.flows.map((entry, index) => [id(entry), ownership.flows[index]]));
  const closureFiles = new Map(imported.closures.map((entry, index) => [id(entry), ownership.closures[index]]));
  const inputFiles = new Map(imported.inputs.map((entry, index) => [entry.id, ownership.inputs[index]]));
  const inputFilesByTrigger = new Map(imported.inputs.flatMap((input, index) => (
    (input.triggers as Definition[]).map((trigger) => [id(trigger), ownership.inputs[index]] as const)
  )));
  const triggerFiles = new Map(imported.inputs.flatMap((input, index) => (
    (input.triggers as Definition[]).map((trigger, triggerIndex) => [id(trigger), ownership.triggers[index][triggerIndex]] as const)
  )));

  return (app) => {
    const { view: _view, flows, closures, inputs, ...settings } = app;
    const documents = new Map<string, Document>([[root, { ...settings, files }], ...files.map((file) => [file, {}] as const)]);
    const append = (file: string, section: string, entry: unknown) => {
      const document = documents.get(file)!;
      ((document[section] ??= []) as unknown[]).push(entry);
    };
    for (const flow of flows) append(flowFiles.get(id(flow)) ?? root, 'flows', flow);
    for (const closure of closures) append(closureFiles.get(id(closure)) ?? root, 'closures', closure);
    for (const input of inputs as Input[]) {
      const file = input.triggers.map((trigger) => inputFilesByTrigger.get(id(trigger))).find(Boolean) ?? inputFiles.get(input.id) ?? root;
      const local: Definition[] = [];
      const external = input.type === 'http' && input.id && file === root;
      for (const trigger of input.triggers) {
        const triggerFile = triggerFiles.get(id(trigger)) ?? file;
        if (external && triggerFile !== root) {
          const document = documents.get(triggerFile)!;
          const routes = (document.httpRoutes ??= Object.create(null)) as Record<string, Definition[]>;
          (routes[input.id!] ??= []).push(trigger);
        } else {
          local.push(trigger);
        }
      }
      const { triggers: _triggers, ...spec } = input;
      append(file, 'inputs', local.length ? { ...spec, triggers: local } : spec);
    }
    return new Map([...documents].map(([file, document]) => [file, yaml.dump(document, { lineWidth: 120, noRefs: true })]));
  };
}
