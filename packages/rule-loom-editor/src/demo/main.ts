import { useAppStore } from '../state/appStore';
import { useSimulationStore } from '../state/simulationStore';
import config from './demo.yaml?raw';
import { createDemoFetch } from './mockApi';
import './demo.css';

window.fetch = createDemoFetch(config);
useAppStore.getState().loadYaml(config);
useSimulationStore.setState({
  stateText: JSON.stringify({
    request: { body: {
      thresholdMs: 300,
      service: { service: 'checkout', reachable: true, latencyMs: 640 },
    } },
  }, null, 2),
});
void import('../main');
