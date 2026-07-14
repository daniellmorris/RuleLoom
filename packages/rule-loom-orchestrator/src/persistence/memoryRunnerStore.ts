import {
  assertExpectedRevision,
  calculateRunnerRevision,
  RunnerStoreConflictError,
  RunnerStoreNotFoundError,
  type RunnerPersistenceInput,
  type RunnerPersistenceRecord,
  type RunnerStore,
} from './runnerStore.js';

export class MemoryRunnerStore implements RunnerStore {
  readonly driver = 'memory' as const;
  private readonly records = new Map<string, RunnerPersistenceRecord>();
  private mutationQueue: Promise<void> = Promise.resolve();

  async list(): Promise<RunnerPersistenceRecord[]> {
    return Array.from(this.records.values())
      .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime())
      .map(cloneRecord);
  }

  async findById(id: string): Promise<RunnerPersistenceRecord | null> {
    const record = this.records.get(id);
    return record ? cloneRecord(record) : null;
  }

  async findByConfigPath(configPath: string): Promise<RunnerPersistenceRecord | null> {
    const record = Array.from(this.records.values()).find((candidate) => candidate.configPath === configPath);
    return record ? cloneRecord(record) : null;
  }

  async create(data: RunnerPersistenceInput): Promise<RunnerPersistenceRecord> {
    return this.mutate(async () => {
      if (this.records.has(data.id)) {
        throw new RunnerStoreConflictError(`Runner "${data.id}" already exists.`);
      }
      if (Array.from(this.records.values()).some((record) => record.basePath === data.basePath)) {
        throw new RunnerStoreConflictError(`Runner base path "${data.basePath}" already exists.`);
      }
      const now = new Date();
      const record: RunnerPersistenceRecord = {
        ...data,
        createdAt: now,
        updatedAt: now,
        revision: await calculateRunnerRevision(data),
      };
      this.records.set(record.id, record);
      return cloneRecord(record);
    });
  }

  async update(
    id: string,
    data: RunnerPersistenceInput,
    expectedRevision?: string,
  ): Promise<RunnerPersistenceRecord> {
    return this.mutate(async () => {
      const current = this.records.get(id);
      if (!current) throw new RunnerStoreNotFoundError(id);
      assertExpectedRevision(current, expectedRevision);
      if (Array.from(this.records.values()).some((record) => record.id !== id && record.basePath === data.basePath)) {
        throw new RunnerStoreConflictError(`Runner base path "${data.basePath}" already exists.`);
      }
      const next: RunnerPersistenceRecord = {
        ...data,
        id,
        createdAt: current.createdAt,
        updatedAt: new Date(),
        revision: await calculateRunnerRevision(data),
      };
      this.records.set(id, next);
      return cloneRecord(next);
    });
  }

  async delete(id: string): Promise<void> {
    await this.mutate(async () => {
      if (!this.records.delete(id)) throw new RunnerStoreNotFoundError(id);
    });
  }

  async disconnect(): Promise<void> {
    await this.mutationQueue;
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

function cloneRecord(record: RunnerPersistenceRecord): RunnerPersistenceRecord {
  return {
    ...record,
    createdAt: new Date(record.createdAt),
    updatedAt: new Date(record.updatedAt),
  };
}
