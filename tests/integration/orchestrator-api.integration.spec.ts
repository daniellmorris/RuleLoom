import path from "node:path";
import { fileURLToPath } from "node:url";
import supertest from "supertest";
import { describe, it, expect } from "vitest";
import { itHttp } from "../helpers/httpSkip.ts";

import { createOrchestrator } from "../../packages/rule-loom-orchestrator/src/index.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_DIR = path.resolve(__dirname, "configs");

async function withOrchestrator(
  configFile: string,
  testFn: (
    app: import("express").Express,
    close: () => Promise<void>,
  ) => Promise<void>,
) {
  const configPath = path.join(CONFIG_DIR, configFile);
  const instance = await createOrchestrator(configPath);
  try {
    await testFn(instance.app, instance.close);
  } finally {
    await instance.close();
  }
}

describe("Orchestrator API", () => {
  itHttp("protects API and metrics endpoints when auth is configured", async () => {
    await withOrchestrator("orchestrator-auth.yaml", async (app) => {
      const request = supertest(app);
      expect((await request.get("/api/health")).status).toBe(401);
      expect((await request.get("/metrics")).status).toBe(401);

      const health = await request
        .get("/api/health")
        .set("Authorization", "Bearer test-orchestrator-token");
      expect(health.status).toBe(200);
      expect(health.body).toMatchObject({ status: "ok", runners: 0 });

      const meta = await request
        .get("/api/meta")
        .set("Authorization", "Bearer test-orchestrator-token");
      expect(meta.status).toBe(200);
      expect(meta.body.name).toBe("rule-loom-orchestrator");
      expect(meta.body.storage).toBe("memory");
    });
  });

  itHttp("creates, lists, and removes runners via API", async () => {
    await withOrchestrator("orchestrator-empty.yaml", async (app) => {
      const request = supertest(app);
      const configPath = path.join(CONFIG_DIR, "branching.yaml");

      const createRes = await request
        .post("/api/runners")
        .send({ configPath, basePath: "/dynamic" })
        .set("Content-Type", "application/json");
      expect(createRes.status).toBe(201);
      const runnerId = createRes.body.id;
      expect(runnerId).toBeTruthy();

      const listRes = await request.get("/api/runners");
      expect(listRes.status).toBe(200);
      expect(listRes.body.some((runner: any) => runner.id === runnerId)).toBe(
        true,
      );

      const routeRes = await request
        .post("/dynamic/orders")
        .send({ items: ["A"] })
        .set("Content-Type", "application/json");
      expect(routeRes.status).toBe(200);
      expect(routeRes.body.itemCount).toBe(1);

      const deleteRes = await request.delete(`/api/runners/${runnerId}`);
      expect(deleteRes.status).toBe(204);

      const notFoundRes = await request
        .post("/dynamic/orders")
        .send({ items: ["A"] })
        .set("Content-Type", "application/json");
      expect(notFoundRes.status).toBe(404);
    });
  });

  itHttp("rejects stale runner document revisions", async () => {
    await withOrchestrator("orchestrator-empty.yaml", async (app) => {
      const request = supertest(app);
      const configPath = path.join(CONFIG_DIR, "branching.yaml");
      const created = await request
        .post("/api/runners")
        .send({ id: "revision-test", configPath, basePath: "/revision" })
        .set("Content-Type", "application/json");
      expect(created.status).toBe(201);
      expect(created.body.revision).toMatch(/^[a-f0-9]{64}$/);

      const config = await request.get("/api/runners/revision-test/config");
      expect(config.status).toBe(200);
      expect(config.body.revision).toBe(created.body.revision);

      const updated = await request
        .put("/api/runners/revision-test")
        .send({ basePath: "/revision-updated", revision: created.body.revision })
        .set("Content-Type", "application/json");
      expect(updated.status).toBe(200);
      expect(updated.body.revision).not.toBe(created.body.revision);

      const stale = await request
        .put("/api/runners/revision-test")
        .send({ basePath: "/revision-stale", revision: created.body.revision })
        .set("Content-Type", "application/json");
      expect(stale.status, JSON.stringify(stale.body)).toBe(409);

      const current = await request.get("/api/runners/revision-test");
      expect(current.status).toBe(200);
      expect(current.body.basePath).toBe("/revision-updated");
    });
  });

  itHttp(
    "prioritizes specific base paths over root-mounted runners",
    async () => {
      await withOrchestrator("orchestrator-empty.yaml", async (app) => {
        const request = supertest(app);
        const configPath = path.join(CONFIG_DIR, "branching.yaml");

        const rootRes = await request
          .post("/api/runners")
          .send({ configPath, basePath: "/" })
          .set("Content-Type", "application/json");
        expect(rootRes.status).toBe(201);

        const nestedRes = await request
          .post("/api/runners")
          .send({ configPath, basePath: "/dynamic" })
          .set("Content-Type", "application/json");
        expect(nestedRes.status).toBe(201);

        const routeRes = await request
          .post("/dynamic/orders")
          .send({ items: ["A", "B"] })
          .set("Content-Type", "application/json");
        expect(routeRes.status).toBe(200);
        expect(routeRes.body.itemCount).toBe(2);
      });
    },
  );

  itHttp("validates configs via API before creation", async () => {
    await withOrchestrator("orchestrator-empty.yaml", async (app) => {
      const request = supertest(app);
      const corePluginPath = path.resolve(
        CONFIG_DIR,
        "../../../plugins/rule-loom-core",
      );
      const httpPluginPath = path.resolve(
        CONFIG_DIR,
        "../../../plugins/rule-loom-plugin-http",
      );
      const invalidConfig = `version: 1
plugins:
  - source: file
    path: ${corePluginPath}
  - source: file
    path: ${httpPluginPath}
inputs:
  - type: http
    config: {}
    triggers:
      - type: httpRoute
        method: post
        path: /invalid
        flow: invalid-flow
flows:
  - name: invalid-flow
    steps:
      - closure: core.assign
        parameters:
          value: "should fail"
`;

      const validationRes = await request
        .post("/api/runners/validate")
        .send({ configContent: invalidConfig })
        .set("Content-Type", "application/json");

      expect(validationRes.status).toBe(200);
      expect(validationRes.body.valid).toBe(false);
      expect(validationRes.body.issues.length).toBeGreaterThan(0);
    });
  });
});
