import { load } from 'js-yaml';
import { expect, it, vi } from 'vitest';
import { useAppStore } from '../state/appStore';
import { assembleProject, projectWriter } from './runnerProject';
import { saveProjectFolder } from './projectFolder';
import root from '../../../../tests/integration/configs/multi-yaml/runner.yaml?raw';
import lights from '../../../../tests/integration/configs/multi-yaml/flows/lights.yaml?raw';
import alerts from '../../../../tests/integration/configs/multi-yaml/flows/alerts.yaml?raw';

const files = new Map([
  ['runner.yaml', root],
  ['flows/lights.yaml', lights],
  ['flows/alerts.yaml', alerts],
]);

it('edits the composed graph and writes flows and routes back to their source files', () => {
  const project = assembleProject('runner.yaml', files);
  useAppStore.getState().loadYaml(project.yaml);
  const { app, updateInputId, updateStepParam } = useAppStore.getState();
  const write = projectWriter(project, app);
  updateStepParam('lights', app.flows[0].steps[0].$meta.id, 'body', 'updated');
  updateInputId(0, 'public-web');
  const output = write(useAppStore.getState().app);
  expect(load(output.get('runner.yaml')!)).toMatchObject({ files: ['flows/lights.yaml', 'flows/alerts.yaml'], inputs: [
    { id: 'public-web', config: { port: 0, basePath: '/api' } }, { id: 'private' },
  ] });
  expect(load(output.get('flows/lights.yaml')!)).toMatchObject({
    flows: [{ name: 'lights', steps: [{ parameters: { body: 'updated' } }] }],
    httpRoutes: { 'public-web': [{ flow: 'lights' }] },
  });
  expect(load(output.get('flows/alerts.yaml')!)).toMatchObject({
    flows: [{ name: 'alerts', steps: [{ parameters: { body: 'alerts' } }] }],
    httpRoutes: { 'public-web': [{ flow: 'alerts' }], private: [{ flow: 'alerts' }] },
  });
  expect(load(assembleProject('runner.yaml', output).yaml)).toMatchObject({
    inputs: [{ id: 'public-web', triggers: [{ flow: 'lights' }, { flow: 'alerts' }] }, { id: 'private', triggers: [{ flow: 'alerts' }] }],
  });
});

it('requires explicit in-folder paths and an existing listener', () => {
  expect(() => assembleProject('runner.yaml', new Map([['runner.yaml', 'files: [../elsewhere.yaml]']]))).toThrow('Invalid project YAML path');
  expect(() => assembleProject('runner.yaml', new Map([['runner.yaml', root]]))).toThrow('flows/lights.yaml');
  const invalid = new Map(files);
  invalid.set('flows/alerts.yaml', 'httpRoutes: { missing: [] }');
  expect(() => assembleProject('runner.yaml', invalid)).toThrow("HTTP listener 'missing'");
});

it('checks every changed file for external edits before making any writes', async () => {
  const first = { getFile: async () => ({ text: async () => 'original' }), createWritable: vi.fn() };
  const second = { getFile: async () => ({ text: async () => 'external change' }), createWritable: vi.fn() };
  const handles = new Map([['a.yaml', first], ['b.yaml', second]]) as unknown as Map<string, FileSystemFileHandle>;
  const original = new Map([['a.yaml', 'original'], ['b.yaml', 'original']]);
  await expect(saveProjectFolder(handles, original, new Map([['a.yaml', 'updated'], ['b.yaml', 'updated']])))
    .rejects.toThrow('b.yaml changed on disk');
  expect(first.createWritable).not.toHaveBeenCalled();
  expect(second.createWritable).not.toHaveBeenCalled();
});
