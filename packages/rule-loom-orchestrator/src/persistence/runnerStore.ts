import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';

export interface RunnerPersistenceRecord {
  id: string;
  basePath: string;
  configPath?: string | null;
  configContent?: string | null;
  createdAt: Date;
  updatedAt: Date;
  revision: string;
}

export interface RunnerPersistenceInput {
  id: string;
  basePath: string;
  configPath?: string | null;
  configContent?: string | null;
}

export interface RunnerStore {
  readonly driver: 'memory' | 'file' | 'prisma';
  list(): Promise<RunnerPersistenceRecord[]>;
  findById(id: string): Promise<RunnerPersistenceRecord | null>;
  findByConfigPath(configPath: string): Promise<RunnerPersistenceRecord | null>;
  create(data: RunnerPersistenceInput): Promise<RunnerPersistenceRecord>;
  update(
    id: string,
    data: RunnerPersistenceInput,
    expectedRevision?: string,
  ): Promise<RunnerPersistenceRecord>;
  delete(id: string): Promise<void>;
  disconnect(): Promise<void>;
}

export class RunnerStoreConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunnerStoreConflictError';
  }
}

export class RunnerStoreNotFoundError extends Error {
  constructor(id: string) {
    super(`Runner "${id}" was not found in storage.`);
    this.name = 'RunnerStoreNotFoundError';
  }
}

export async function calculateRunnerRevision(
  data: Pick<RunnerPersistenceInput, 'basePath' | 'configPath' | 'configContent'>,
): Promise<string> {
  const content = data.configContent !== undefined && data.configContent !== null
    ? data.configContent
    : data.configPath
      ? await fs.readFile(data.configPath, 'utf8').catch(() => `path:${data.configPath}`)
      : '';
  return createHash('sha256')
    .update(data.basePath)
    .update('\0')
    .update(content)
    .digest('hex');
}

export function assertExpectedRevision(
  record: RunnerPersistenceRecord,
  expectedRevision?: string,
): void {
  if (expectedRevision && record.revision !== expectedRevision) {
    throw new RunnerStoreConflictError(
      `Runner "${record.id}" changed since it was loaded. Refresh it before saving.`,
    );
  }
}
