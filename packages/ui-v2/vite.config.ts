import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const directory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(directory, '../..');
const isolationHeaders = {
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

function browserRuntimePlugin(): Plugin {
  const publicId = 'virtual:ruleloom-demo-runtime';
  const resolvedId = `\0${publicId}`;
  return {
    name: 'ruleloom-browser-runtime',
    resolveId(id) {
      return id === publicId ? resolvedId : undefined;
    },
    async load(id) {
      if (id !== resolvedId) return undefined;
      const result = await build({
        entryPoints: [path.join(directory, 'demo-runtime/server.ts')],
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node18',
        write: false,
        sourcemap: false,
        alias: {
          'rule-loom-engine': path.join(repositoryRoot, 'packages/rule-loom-engine/src/index.ts'),
          'rule-loom-lib': path.join(repositoryRoot, 'packages/rule-loom-lib/src/index.ts'),
        },
      });
      const source = result.outputFiles[0]?.text;
      if (!source) throw new Error('Failed to bundle the RuleLoom browser simulation runtime.');
      return `export default ${JSON.stringify(source)};`;
    },
  };
}

export default defineConfig({
  plugins: [browserRuntimePlugin(), react()],
  server: {
    port: 4173,
    headers: isolationHeaders,
  },
  preview: {
    port: 4174,
    headers: isolationHeaders,
  },
});
