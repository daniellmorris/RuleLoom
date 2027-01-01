import { useAppStore } from '../state/appStore';
import { useSimulationStore } from '../state/simulationStore';
import config from './demo.yaml?raw';
import { createDemoFetch } from './mockApi';
import './demo.css';

window.fetch = createDemoFetch(config);
useAppStore.getState().loadYaml(config);
useSimulationStore.setState({
  stateText: JSON.stringify({ request: { body: { customer: 'Ada', total: 125 } } }, null, 2),
});
void import('../main');
