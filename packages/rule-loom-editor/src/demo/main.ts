import { dump, load } from 'js-yaml';
import { useAppStore } from '../state/appStore';
import { useSimulationStore } from '../state/simulationStore';
import runnerYaml from '../../../../examples/configs/service-health-triage.yaml?raw';
import dashboardYaml from './demo.yaml?raw';
import { createDemoFetch } from './mockApi';
import './demo.css';

const services = [
  { service: 'checkout', reachable: true, latencyMs: 640 },
  { service: 'payments', reachable: false, latencyMs: null },
  { service: 'search', reachable: false, latencyMs: null, maintenance: true },
  { service: 'catalog', reachable: true, latencyMs: 84 },
];
const state = { request: { body: { services, thresholdMs: 300, service: services[0] } } };
const { flows, closures } = load(runnerYaml) as { flows: unknown; closures: unknown };
const { dashboards } = load(dashboardYaml) as {
  dashboards: { list: { layout: { content: { props: Record<string, unknown> }[] } }[] };
};
dashboards.list[0].layout.content[0].props.flowState = JSON.stringify(state);
const config = dump({
  version: 1,
  plugins: [{ source: 'file', path: './plugins/rule-loom-core' }],
  inputs: [{
    type: 'http',
    id: 'health-reports',
    triggers: [
      { method: 'get', path: '/healthz', flow: 'health-status' },
      { method: 'post', path: '/health/batch', flow: 'triage-fleet' },
      { method: 'post', path: '/health/check', flow: 'triage-service' },
    ],
  }],
  flows,
  closures,
  dashboards,
});
window.fetch = createDemoFetch(config);
useAppStore.getState().loadYaml(config);
useSimulationStore.setState({ stateText: JSON.stringify(state, null, 2) });
void import('../main');
