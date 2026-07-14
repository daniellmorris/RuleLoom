import { FileRunnerStore } from './fileRunnerStore.js';
import { MemoryRunnerStore } from './memoryRunnerStore.js';
import { PrismaRunnerStore } from './prismaRunnerStore.js';
import type { RunnerStore } from './runnerStore.js';

export type RunnerStorageConfig =
  | { driver: 'memory' }
  | { driver: 'file'; directory: string }
  | { driver: 'prisma'; databaseUrl?: string };

export function createRunnerStore(config: RunnerStorageConfig): RunnerStore {
  if (config.driver === 'memory') return new MemoryRunnerStore();
  if (config.driver === 'file') return new FileRunnerStore(config.directory);
  if (config.databaseUrl) process.env.RULE_LOOM_DATABASE_URL = config.databaseUrl;
  return new PrismaRunnerStore();
}
