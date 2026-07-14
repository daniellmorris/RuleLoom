import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import {
  assertExpectedRevision,
  calculateRunnerRevision,
  RunnerStoreConflictError,
  RunnerStoreNotFoundError,
  type RunnerPersistenceInput,
  type RunnerPersistenceRecord,
  type RunnerStore,
} from './runnerStore.js';

const storedRunnerSchema = z.object({
  id: z.string().min(1),
  basePath: z.string().min(1),
  config: z.string().min(1),
  managed: z.boolean().default(false),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

const workspaceSchema = z.object({
  version: z.literal(1),
  runners: z.array(storedRunnerSchema).default([]),
});

type StoredRunner = z.infer<typeof storedRunnerSchema>;
type WorkspaceIndex = z.infer<typeof workspaceSchema>;

export class FileRunnerStore implements RunnerStore {
  readonly driver = 'file' as const;
  readonly directory: string;
  readonly indexPath: string;
  private readonly runnersDirectory: string;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(directory: string) {
    this.directory = path.resolve(directory);
    this.indexPath = path.join(this.directory, 'workspace.yaml');
    this.runnersDirectory = path.join(this.directory, 'runners');
  }

  async list(): Promise<RunnerPersistenceRecord[]> {
    const index = await this.readIndex();
    return Promise.all(index.runners.map((runner) => this.toRecord(runner)));
  }

  async findById(id: string): Promise<RunnerPersistenceRecord | null> {
    const index = await this.readIndex();
    const runner = index.runners.find((candidate) => candidate.id === id);
    return runner ? this.toRecord(runner) : null;
  }

  async findByConfigPath(configPath: string): Promise<RunnerPersistenceRecord | null> {
    const resolved = path.resolve(configPath);
    const index = await this.readIndex();
    const runner = index.runners.find((candidate) => this.resolveConfigPath(candidate.config) === resolved);
    return runner ? this.toRecord(runner) : null;
  }

  async create(data: RunnerPersistenceInput): Promise<RunnerPersistenceRecord> {
    return this.mutate(async () => {
      const index = await this.readIndex();
      if (index.runners.some((runner) => runner.id === data.id)) {
        throw new RunnerStoreConflictError(`Runner "${data.id}" already exists.`);
      }
      if (index.runners.some((runner) => runner.basePath === data.basePath)) {
        throw new RunnerStoreConflictError(`Runner base path "${data.basePath}" already exists.`);
      }

      const now = new Date().toISOString();
      const source = await this.resolveInputSource(data);
      const stored: StoredRunner = {
        id: data.id,
        basePath: data.basePath,
        config: source.config,
        managed: source.managed,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await this.writeIndex({ ...index, runners: [...index.runners, stored] });
      } catch (error) {
        await source.rollback?.();
        throw error;
      }
      return this.toRecord(stored);
    });
  }

  async update(
    id: string,
    data: RunnerPersistenceInput,
    expectedRevision?: string,
  ): Promise<RunnerPersistenceRecord> {
    return this.mutate(async () => {
      const index = await this.readIndex();
      const position = index.runners.findIndex((runner) => runner.id === id);
      if (position < 0) throw new RunnerStoreNotFoundError(id);
      const current = index.runners[position];
      assertExpectedRevision(await this.toRecord(current), expectedRevision);
      if (index.runners.some((runner) => runner.id !== id && runner.basePath === data.basePath)) {
        throw new RunnerStoreConflictError(`Runner base path "${data.basePath}" already exists.`);
      }

      const source = await this.resolveInputSource(data, current);
      const next: StoredRunner = {
        ...current,
        basePath: data.basePath,
        config: source.config,
        managed: source.managed,
        updatedAt: new Date().toISOString(),
      };
      const runners = [...index.runners];
      runners[position] = next;
      try {
        await this.writeIndex({ ...index, runners });
      } catch (error) {
        await source.rollback?.();
        throw error;
      }
      if (current.managed && current.config !== next.config) {
        await fs.rm(this.resolveConfigPath(current.config), { force: true }).catch(() => undefined);
      }
      return this.toRecord(next);
    });
  }

  async delete(id: string): Promise<void> {
    await this.mutate(async () => {
      const index = await this.readIndex();
      const current = index.runners.find((runner) => runner.id === id);
      if (!current) throw new RunnerStoreNotFoundError(id);
      await this.writeIndex({
        ...index,
        runners: index.runners.filter((runner) => runner.id !== id),
      });
      if (current.managed) {
        await fs.rm(this.resolveConfigPath(current.config), { force: true });
      }
    });
  }

  async disconnect(): Promise<void> {
    await this.mutationQueue;
  }

  private async resolveInputSource(
    data: RunnerPersistenceInput,
    current?: StoredRunner,
  ): Promise<{ config: string; managed: boolean; rollback?: () => Promise<void> }> {
    if (data.configContent !== undefined && data.configContent !== null) {
      const target = current?.managed
        ? this.resolveConfigPath(current.config)
        : path.join(this.runnersDirectory, managedFileName(data.id));
      const previousContent = current?.managed ? await fs.readFile(target, 'utf8') : undefined;
      await this.writeManagedFile(target, data.configContent);
      return {
        config: toPortablePath(path.relative(this.directory, target)),
        managed: true,
        rollback: previousContent === undefined
          ? () => fs.rm(target, { force: true })
          : () => atomicWrite(target, previousContent),
      };
    }
    if (data.configPath) {
      const resolved = path.resolve(data.configPath);
      if (current && resolved === this.resolveConfigPath(current.config)) {
        return { config: current.config, managed: current.managed };
      }
      await fs.access(resolved);
      return { config: resolved, managed: false };
    }
    if (current) {
      return { config: current.config, managed: current.managed };
    }
    throw new Error('A runner requires configContent or configPath.');
  }

  private async toRecord(stored: StoredRunner): Promise<RunnerPersistenceRecord> {
    const configPath = this.resolveConfigPath(stored.config);
    return {
      id: stored.id,
      basePath: stored.basePath,
      configPath,
      configContent: null,
      createdAt: new Date(stored.createdAt),
      updatedAt: new Date(stored.updatedAt),
      revision: await calculateRunnerRevision({ basePath: stored.basePath, configPath }),
    };
  }

  private resolveConfigPath(config: string): string {
    return path.isAbsolute(config) ? path.normalize(config) : path.resolve(this.directory, config);
  }

  private async readIndex(): Promise<WorkspaceIndex> {
    await this.ensureDirectories();
    const contents = await fs.readFile(this.indexPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (contents === undefined) return { version: 1, runners: [] };
    return workspaceSchema.parse(YAML.parse(contents));
  }

  private async writeIndex(index: WorkspaceIndex): Promise<void> {
    await this.ensureDirectories();
    await atomicWrite(this.indexPath, YAML.stringify(index));
  }

  private async writeManagedFile(target: string, content: string): Promise<void> {
    await this.ensureDirectories();
    const realRunnersDirectory = await fs.realpath(this.runnersDirectory);
    const targetDirectory = await fs.realpath(path.dirname(target));
    if (targetDirectory !== realRunnersDirectory) {
      throw new Error('Managed runner configurations must stay inside the workspace runners directory.');
    }
    const existing = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (existing?.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked runner configuration: ${target}`);
    }
    await atomicWrite(target, content);
  }

  private async ensureDirectories(): Promise<void> {
    await fs.mkdir(this.runnersDirectory, { recursive: true });
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

async function atomicWrite(target: string, content: string): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function managedFileName(id: string): string {
  const slug = id.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'runner';
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 8);
  return `${slug}-${hash}.yaml`;
}

function toPortablePath(value: string): string {
  return value.split(path.sep).join('/');
}
