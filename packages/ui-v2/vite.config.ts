import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  worker: { format: 'es' },
  server: { port: 4173, proxy: { '/api/simulation': 'http://localhost:4100' } },
  preview: { port: 4174 },
});
