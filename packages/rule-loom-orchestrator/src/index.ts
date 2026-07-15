import http from 'node:http';
import express from 'express';
import morgan from 'morgan';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { createLogger, type RuleLoomLogger } from 'rule-loom-lib';
import { loadOrchestratorConfig, type OrchestratorConfig } from './config.js';
import { RunnerRegistry } from './registry.js';
import { createOrchestratorApi } from './api/app.js';
import type { RunnerStore, RunnerPersistenceRecord } from './persistence/runnerStore.js';
import { createRunnerStore } from './persistence/createRunnerStore.js';

export interface OrchestratorInstance {
  app: express.Express;
  config: OrchestratorConfig;
  logger: ReturnType<typeof createLogger>;
  registry: RunnerRegistry;
  runnerStore: RunnerStore;
  listen: (port?: number) => Promise<http.Server>;
  close: () => Promise<void>;
}

export interface StartOptions {
  configPath: string;
  portOverride?: number;
}

export interface CreateOrchestratorOptions {
  store?: RunnerStore;
}

export async function createOrchestrator(
  configPath: string,
  options: CreateOrchestratorOptions = {},
): Promise<OrchestratorInstance> {
  const config = await loadOrchestratorConfig(configPath);
  const logger = createLogger(config.logger?.level ?? 'info');

  const app = express();
  app.use(morgan('combined'));
  app.use((_req, res, next) => {
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
  });

  const registry = new RunnerRegistry(logger);
  const runnerStore = options.store ?? createRunnerStore(config.storage);
  const persisted = await restorePersistedRunners(runnerStore, registry, logger);
  await seedConfiguredRunners(config, runnerStore, registry, logger, persisted);
  const metricsRegistry = registry.getMetricsRegistry();

  const authMiddleware = createBearerAuthMiddleware(config.auth?.token);
  app.get('/metrics', ...(config.auth?.protectMetrics === false ? [] : [authMiddleware]), (_req, res) => {
    res.setHeader('Content-Type', metricsRegistry.contentType);
    res.send(metricsRegistry.render());
  });

  const apiRouter = await createOrchestratorApi(registry, runnerStore);
  app.use('/api', authMiddleware, apiRouter);

  const packageRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
  const editorDistPath = path.join(packageRoot, 'ui-v2/dist');
  const legacyAdminDistPath = path.join(packageRoot, 'rule-loom-orchestrator-ui/dist');
  if (fs.existsSync(legacyAdminDistPath)) {
    app.use('/admin', express.static(legacyAdminDistPath));
    app.get('/admin/*', (_req, res) => {
      res.sendFile(path.join(legacyAdminDistPath, 'index.html'));
    });
  }
  if (fs.existsSync(editorDistPath)) {
    app.use(express.static(editorDistPath));
    app.get('/', (_req, res) => {
      res.sendFile(path.join(editorDistPath, 'index.html'));
    });
  }

  app.get('/__ruleloom/health', (_req, res) => {
    res.json({ status: 'ok', runners: registry.list().length });
  });

  const dispatcher = registry.createDispatcher();
  app.use(dispatcher);

  let server: http.Server | undefined;

  const listen = async (port?: number) => {
    if (server) {
      throw new Error('Orchestrator already listening');
    }
    const envPortValue = process.env.PORT ? Number(process.env.PORT) : undefined;
    const defaultPort = typeof envPortValue === 'number' && Number.isFinite(envPortValue) && envPortValue > 0 ? envPortValue : 8080;
    const resolvedPort = port ?? defaultPort;
    server = await new Promise<http.Server>((resolve) => {
      const srv = app.listen(resolvedPort, () => {
        logger.info(`RuleLoom Orchestrator listening on port ${resolvedPort}`);
        resolve(srv);
      });
    });
    return server;
  };

  const close = async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server?.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      server = undefined;
    }
    await registry.closeAll();
    await runnerStore.disconnect().catch(() => undefined);
  };

  return {
    app,
    config,
    logger,
    registry,
    runnerStore,
    listen,
    close,
  };
}

function createBearerAuthMiddleware(token?: string): express.RequestHandler {
  if (!token) return (_req, _res, next) => next();
  return (req, res, next) => {
    const authorization = req.headers.authorization;
    const supplied = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    const suppliedBuffer = Buffer.from(supplied);
    const expectedBuffer = Buffer.from(token);
    if (suppliedBuffer.length !== expectedBuffer.length || !timingSafeEqual(suppliedBuffer, expectedBuffer)) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }
    next();
  };
}

export async function startOrchestrator(options: StartOptions): Promise<{ instance: OrchestratorInstance; server: http.Server }> {
  const instance = await createOrchestrator(options.configPath);
  const server = await instance.listen(options.portOverride);
  return { instance, server };
}

export { RunnerRegistry } from './registry.js';
export { createOrchestratorApi } from './api/app.js';
export { FileRunnerStore } from './persistence/fileRunnerStore.js';
export { MemoryRunnerStore } from './persistence/memoryRunnerStore.js';
export { PrismaRunnerStore } from './persistence/prismaRunnerStore.js';
export type {
  RunnerPersistenceInput,
  RunnerPersistenceRecord,
  RunnerStore,
} from './persistence/runnerStore.js';

async function restorePersistedRunners(
  store: RunnerStore,
  registry: RunnerRegistry,
  logger: RuleLoomLogger,
): Promise<RunnerPersistenceRecord[]> {
  const records = await store.list();
  for (const record of records) {
    try {
      await registry.addRunner({
        id: record.id,
        configPath: record.configPath ?? undefined,
        configContent: record.configContent ?? undefined,
        basePath: record.basePath,
      });
    } catch (error) {
      logger.error?.(`Failed to restore runner "${record.id}":`, error);
    }
  }
  return records;
}

async function seedConfiguredRunners(
  config: OrchestratorConfig,
  store: RunnerStore,
  registry: RunnerRegistry,
  logger: RuleLoomLogger,
  existingRecords: RunnerPersistenceRecord[],
): Promise<void> {
  if (!config.runners?.length) {
    return;
  }

  const existingIds = new Set(existingRecords.map((record) => record.id));
  const existingPaths = new Set(
    existingRecords
      .map((record) => (record.configPath ? path.normalize(record.configPath) : undefined))
      .filter((value): value is string => Boolean(value)),
  );

  for (const entry of config.runners) {
    const normalizedPath = path.normalize(entry.config);
    if ((entry.name && existingIds.has(entry.name)) || existingPaths.has(normalizedPath)) {
      continue;
    }
    try {
      const runtimeRecord = await registry.addRunner({
        id: entry.name,
        configPath: normalizedPath,
        basePath: entry.basePath,
      });
      const inlineContent =
        runtimeRecord.configSource === 'inline' ? (await registry.getRunnerConfig(runtimeRecord.id)).content : null;
      await store.create({
        id: runtimeRecord.id,
        basePath: runtimeRecord.basePath,
        configPath: runtimeRecord.configSource === 'path' ? runtimeRecord.configPath : null,
        configContent: inlineContent,
      });
      existingIds.add(runtimeRecord.id);
      if (runtimeRecord.configSource === 'path') {
        existingPaths.add(path.normalize(runtimeRecord.configPath));
      }
    } catch (error) {
      logger.error?.(
        `Failed to bootstrap runner "${entry.name ?? entry.config}"`,
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }
}
