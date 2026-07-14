import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import { FileRunnerStore } from '../../packages/rule-loom-orchestrator/src/persistence/fileRunnerStore.ts';
import { MemoryRunnerStore } from '../../packages/rule-loom-orchestrator/src/persistence/memoryRunnerStore.ts';
import { PrismaRunnerStore } from '../../packages/rule-loom-orchestrator/src/persistence/prismaRunnerStore.ts';
import {
  RunnerStoreConflictError,
  type RunnerStore,
} from '../../packages/rule-loom-orchestrator/src/persistence/runnerStore.ts';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe('runner document stores', () => {
  it('conforms in memory', async () => {
    await verifyStore(new MemoryRunnerStore());
  });

  it('conforms on the filesystem and writes portable YAML documents', async () => {
    const directory = await makeTemporaryDirectory('ruleloom-file-store-');
    const store = new FileRunnerStore(directory);
    await verifyStore(store);

    const workspace = await fs.readFile(path.join(directory, 'workspace.yaml'), 'utf8');
    expect(workspace).toContain('version: 1');
    expect(workspace).toContain('runners: []');
  });

  it('conforms with Prisma and SQLite', async () => {
    const directory = await makeTemporaryDirectory('ruleloom-prisma-store-');
    const client = new PrismaClient({
      datasources: { db: { url: `file:${path.join(directory, 'orchestrator.db')}` } },
    });
    await verifyStore(new PrismaRunnerStore(client, false));
  });
});

async function verifyStore(store: RunnerStore): Promise<void> {
  const initialConfig = 'version: 1\nflows: []\n';
  const updatedConfig = 'version: 1\nflows:\n  - name: updated\n    steps: []\n';
  try {
    const created = await store.create({
      id: 'orders',
      basePath: '/orders',
      configContent: initialConfig,
    });
    expect(created.revision).toMatch(/^[a-f0-9]{64}$/);
    expect((await store.list()).map((record) => record.id)).toEqual(['orders']);
    expect((await store.findById('orders'))?.revision).toBe(created.revision);
    await expect(
      store.create({ id: 'orders', basePath: '/other', configContent: initialConfig }),
    ).rejects.toBeInstanceOf(RunnerStoreConflictError);
    await expect(
      store.create({ id: 'other', basePath: '/orders', configContent: initialConfig }),
    ).rejects.toBeInstanceOf(RunnerStoreConflictError);

    await expect(
      store.update(
        'orders',
        { id: 'orders', basePath: '/orders-v2', configContent: updatedConfig },
        'stale-revision',
      ),
    ).rejects.toBeInstanceOf(RunnerStoreConflictError);

    let updated = await store.update(
      'orders',
      { id: 'orders', basePath: '/orders-v2', configContent: updatedConfig },
      created.revision,
    );
    expect(updated.revision).not.toBe(created.revision);
    expect(updated.basePath).toBe('/orders-v2');
    if (updated.configPath) {
      expect(await store.findByConfigPath(updated.configPath)).toMatchObject({ id: 'orders' });
      if (store.driver === 'file') {
        expect(await fs.readFile(updated.configPath, 'utf8')).toBe(updatedConfig);
        updated = await store.update(
          'orders',
          { id: 'orders', basePath: '/orders-v3', configPath: updated.configPath },
          updated.revision,
        );
      }
    }

    const managedPath = store.driver === 'file' ? updated.configPath : undefined;
    await store.delete('orders');
    expect(await store.list()).toEqual([]);
    if (managedPath) await expect(fs.access(managedPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await store.disconnect();
  }
}

async function makeTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}
