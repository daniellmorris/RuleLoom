import fs from 'node:fs/promises';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { z } from 'zod';
import type { RunnerStorageConfig } from './persistence/createRunnerStore.js';

const runnerEntrySchema = z.object({
  name: z.string().optional(),
  config: z.string().min(1),
  basePath: z.string().optional(),
});

const orchestratorConfigSchema = z.object({
  version: z.number().int().positive().optional().default(1),
  logger: z
    .object({
      level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).optional(),
    })
    .optional(),
  auth: z
    .object({
      token: z.string().min(1).optional(),
      protectMetrics: z.boolean().optional().default(true),
    })
    .optional(),
  storage: z
    .discriminatedUnion('driver', [
      z.object({ driver: z.literal('memory') }),
      z.object({ driver: z.literal('file'), directory: z.string().min(1).optional() }),
      z.object({ driver: z.literal('prisma'), databaseUrl: z.string().min(1).optional() }),
    ])
    .optional(),
  runners: z.array(runnerEntrySchema).optional().default([]),
});

type ParsedOrchestratorConfig = z.infer<typeof orchestratorConfigSchema>;
export type OrchestratorConfig = Omit<ParsedOrchestratorConfig, 'storage'> & {
  storage: RunnerStorageConfig;
};

export async function loadOrchestratorConfig(configPath: string): Promise<OrchestratorConfig> {
  const absolute = path.resolve(configPath);
  const contents = await fs.readFile(absolute, 'utf8');
  const parsed = (yaml.load(contents) ?? {}) as Record<string, unknown>;
  const config = orchestratorConfigSchema.parse(parsed);
  const configDirectory = path.dirname(absolute);
  return {
    ...config,
    storage: resolveStorageConfig(config.storage, configDirectory),
    runners: config.runners.map((runner) => ({
      ...runner,
      config: path.isAbsolute(runner.config) ? runner.config : path.resolve(configDirectory, runner.config),
    })),
  };
}

function resolveStorageConfig(
  configured: ParsedOrchestratorConfig['storage'],
  configDirectory: string,
): RunnerStorageConfig {
  const environmentDriver = process.env.RULE_LOOM_STORAGE_DRIVER;
  const driver = z.enum(['memory', 'file', 'prisma']).parse(environmentDriver ?? configured?.driver ?? 'file');
  if (driver === 'memory') return { driver };
  if (driver === 'prisma') {
    return {
      driver,
      databaseUrl: process.env.RULE_LOOM_DATABASE_URL ?? (configured?.driver === 'prisma' ? configured.databaseUrl : undefined),
    };
  }
  const configuredDirectory = configured?.driver === 'file' ? configured.directory : undefined;
  const directory = process.env.RULE_LOOM_STORAGE_DIR ?? configuredDirectory ?? '.ruleloom';
  return {
    driver,
    directory: path.isAbsolute(directory) ? directory : path.resolve(configDirectory, directory),
  };
}
