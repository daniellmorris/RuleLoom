import { Prisma, type PrismaClient } from '@prisma/client';
import { disconnectPrisma, getPrismaClient } from './prismaClient.js';
import {
  assertExpectedRevision,
  calculateRunnerRevision,
  RunnerStoreConflictError,
  RunnerStoreNotFoundError,
  type RunnerPersistenceInput,
  type RunnerPersistenceRecord,
  type RunnerStore,
} from './runnerStore.js';

type PrismaRunnerRecord = {
  id: string;
  basePath: string;
  configPath: string | null;
  configContent: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export class PrismaRunnerStore implements RunnerStore {
  readonly driver = 'prisma' as const;
  private readonly prisma: PrismaClient;
  private readonly ownsSharedClient: boolean;
  private initialized = false;

  constructor(prismaClient: PrismaClient = getPrismaClient(), ownsSharedClient = true) {
    this.prisma = prismaClient;
    this.ownsSharedClient = ownsSharedClient;
  }

  async list(): Promise<RunnerPersistenceRecord[]> {
    await this.ensureSchema();
    const records = await this.prisma.runnerConfig.findMany({ orderBy: { createdAt: 'asc' } });
    return Promise.all(records.map((record) => this.decorate(record)));
  }

  async findById(id: string): Promise<RunnerPersistenceRecord | null> {
    await this.ensureSchema();
    const record = await this.prisma.runnerConfig.findUnique({ where: { id } });
    return record ? this.decorate(record) : null;
  }

  async findByConfigPath(configPath: string): Promise<RunnerPersistenceRecord | null> {
    await this.ensureSchema();
    const record = await this.prisma.runnerConfig.findFirst({
      where: { configPath },
      orderBy: { createdAt: 'asc' },
    });
    return record ? this.decorate(record) : null;
  }

  async create(data: RunnerPersistenceInput): Promise<RunnerPersistenceRecord> {
    await this.ensureSchema();
    try {
      const record = await this.prisma.runnerConfig.create({
        data: {
          id: data.id,
          basePath: data.basePath,
          configPath: data.configPath,
          configContent: data.configContent,
        },
      });
      return this.decorate(record);
    } catch (error) {
      throw normalizePrismaError(error, data.id);
    }
  }

  async update(
    id: string,
    data: RunnerPersistenceInput,
    expectedRevision?: string,
  ): Promise<RunnerPersistenceRecord> {
    const current = await this.findById(id);
    if (!current) throw new RunnerStoreNotFoundError(id);
    assertExpectedRevision(current, expectedRevision);
    const update = {
      basePath: data.basePath,
      configPath: data.configPath,
      configContent: data.configContent,
    };
    try {
      if (expectedRevision) {
        const result = await this.prisma.runnerConfig.updateMany({
          where: {
            id,
            basePath: current.basePath,
            configPath: current.configPath,
            configContent: current.configContent,
          },
          data: update,
        });
        if (result.count === 0) {
          throw new RunnerStoreConflictError(
            `Runner "${id}" changed since it was loaded. Refresh it before saving.`,
          );
        }
        const record = await this.prisma.runnerConfig.findUnique({ where: { id } });
        if (!record) throw new RunnerStoreNotFoundError(id);
        return this.decorate(record);
      }
      const record = await this.prisma.runnerConfig.update({ where: { id }, data: update });
      return this.decorate(record);
    } catch (error) {
      if (error instanceof RunnerStoreConflictError || error instanceof RunnerStoreNotFoundError) throw error;
      throw normalizePrismaError(error, id);
    }
  }

  async delete(id: string): Promise<void> {
    await this.ensureSchema();
    try {
      await this.prisma.runnerConfig.delete({ where: { id } });
    } catch (error) {
      throw normalizePrismaError(error, id);
    }
  }

  async disconnect(): Promise<void> {
    if (this.ownsSharedClient) {
      await disconnectPrisma();
    } else {
      await this.prisma.$disconnect();
    }
    this.initialized = false;
  }

  private async decorate(record: PrismaRunnerRecord): Promise<RunnerPersistenceRecord> {
    return {
      ...record,
      revision: await calculateRunnerRevision(record),
    };
  }

  private async ensureSchema(): Promise<void> {
    if (this.initialized) return;
    await this.prisma.$executeRaw`
      CREATE TABLE IF NOT EXISTS "RunnerConfig" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "basePath" TEXT NOT NULL,
        "configPath" TEXT,
        "configContent" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL
      );
    `;
    await this.prisma.$executeRaw`DROP INDEX IF EXISTS "RunnerConfig_configPath_key";`;
    await this.prisma.$executeRaw`
      CREATE UNIQUE INDEX IF NOT EXISTS "RunnerConfig_basePath_key" ON "RunnerConfig"("basePath");
    `;
    this.initialized = true;
  }
}

function normalizePrismaError(error: unknown, id: string): unknown {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      return new RunnerStoreConflictError('A runner with that id or base path already exists.');
    }
    if (error.code === 'P2025') return new RunnerStoreNotFoundError(id);
  }
  return error;
}
