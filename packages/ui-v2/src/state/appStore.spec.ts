import * as yaml from "js-yaml";
import { beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "./appStore";

const baseYaml = `
version: 1
plugins: []
inputs: []
closures: []
flows:
  - name: Main
    steps: []
    $meta:
      id: flow-1
      x: 100
      y: 100
      disconnected: []
      notes: []
`;

describe("appStore canvas notes", () => {
  beforeEach(() => {
    useAppStore.getState().loadYaml(baseYaml);
  });

  it("adds, updates, and deletes notes without changing steps", () => {
    const noteId = useAppStore.getState().addNote("Main", { x: 12, y: 34, text: "first" });
    expect(noteId).toBeTruthy();

    let flow = useAppStore.getState().app.flows[0];
    expect(flow.steps).toEqual([]);
    expect(flow.$meta?.notes).toMatchObject([{ id: noteId, x: 12, y: 34, text: "first" }]);

    useAppStore.getState().updateNote("Main", noteId as string, { x: 90, text: "updated" });
    flow = useAppStore.getState().app.flows[0];
    expect(flow.$meta?.notes?.[0]).toMatchObject({ id: noteId, x: 90, y: 34, text: "updated" });

    useAppStore.getState().deleteNote("Main", noteId as string);
    flow = useAppStore.getState().app.flows[0];
    expect(flow.$meta?.notes).toEqual([]);
    expect(flow.steps).toEqual([]);
  });

  it("preserves notes through YAML export and import", () => {
    const noteId = useAppStore.getState().addNote("Main", { x: 44, y: 55, text: "persist me" });
    const exported = useAppStore.getState().toYaml();
    const parsed = yaml.load(exported) as any;

    expect(parsed.flows[0].$meta.notes).toMatchObject([{ id: noteId, x: 44, y: 55, text: "persist me" }]);

    useAppStore.getState().loadYaml(exported);
    expect(useAppStore.getState().app.flows[0].$meta?.notes).toMatchObject([
      { id: noteId, x: 44, y: 55, text: "persist me" }
    ]);
  });
});

describe("appStore input instances", () => {
  beforeEach(() => {
    useAppStore.getState().loadYaml(baseYaml);
  });

  it("adds same-type triggers as distinct input instances with stable ids", () => {
    const store = useAppStore.getState();
    store.addTrigger("http", "Main");
    store.addTrigger("http", "Main");

    const inputs = useAppStore.getState().app.inputs;
    expect(inputs).toHaveLength(2);
    expect(inputs.map((input) => input.type)).toEqual(["http", "http"]);
    expect(inputs.map((input) => input.id)).toEqual(["http-1", "http-2"]);
    expect(inputs.every((input) => input.triggers?.[0]?.flow === "Main")).toBe(true);
  });

  it("preserves input instance ids through YAML export and import", () => {
    useAppStore.getState().addTrigger("http", "Main");
    useAppStore.getState().addTrigger("http", "Main");
    useAppStore.getState().updateInputId(1, "admin-http");
    useAppStore.getState().updateInputConfig(1, "basePath", "/admin");

    const exported = useAppStore.getState().toYaml();
    useAppStore.getState().loadYaml(exported);

    const inputs = useAppStore.getState().app.inputs;
    expect(inputs.map((input) => input.id)).toEqual(["http-1", "admin-http"]);
    expect(inputs[1].config.basePath).toBe("/admin");
  });

  it("removes an input instance independently", () => {
    useAppStore.getState().addTrigger("http", "Main");
    useAppStore.getState().addTrigger("http", "Main");
    useAppStore.getState().removeInputInstance(0);

    const inputs = useAppStore.getState().app.inputs;
    expect(inputs).toHaveLength(1);
    expect(inputs[0].id).toBe("http-2");
  });
});

describe("appStore YAML auto-layout", () => {
  it("lays out unpositioned flow, closure, nested, and trigger nodes", () => {
    useAppStore.getState().loadYaml(`
version: 1
inputs:
  - type: http
    triggers:
      - flow: Main
        method: post
        path: /run
closures:
  - type: flow
    name: Reusable
    steps:
      - closure: core.assign
      - closure: core.respond
flows:
  - name: Main
    steps:
      - closure: core.branch
        parameters:
          cases:
            - when:
                - closure: core.truthy
              then:
                - closure: core.assign
          otherwise:
            - closure: core.respond
      - closure: core.log
`);

    const app = useAppStore.getState().app;
    const flow = app.flows[0];
    const closure = app.closures[0];
    expect(flow.$meta).toMatchObject({ x: 1000, y: 1000 });
    expect(flow.steps[0].$meta).toMatchObject({ x: 1280, y: 1000 });
    expect(flow.steps[1].$meta.x).toBeGreaterThan(flow.steps[0].$meta.x);
    expect(flow.steps[1].$meta.y).toBe(1000);

    const nested = [
      flow.steps[0].parameters.cases[0].when[0],
      flow.steps[0].parameters.cases[0].then[0],
      flow.steps[0].parameters.otherwise[0],
    ];
    expect(new Set(nested.map((step) => `${step.$meta.x}:${step.$meta.y}`)).size).toBe(3);
    expect(nested.every((step) => step.$meta.x > flow.steps[0].$meta.x)).toBe(true);
    expect(nested.some((step) => step.$meta.y < flow.steps[0].$meta.y)).toBe(true);
    expect(nested.some((step) => step.$meta.y > flow.steps[0].$meta.y)).toBe(true);

    expect(closure.$meta).toMatchObject({ x: 1000, y: 1000 });
    expect(closure.steps[0].$meta).toMatchObject({ x: 1280, y: 1000 });
    expect(closure.steps[1].$meta.x).toBeGreaterThan(closure.steps[0].$meta.x);
    expect(app.inputs[0].triggers[0].$meta).toMatchObject({ x: 720, y: 1000 });
  });

  it("preserves complete and partial positions supplied by YAML", () => {
    useAppStore.getState().loadYaml(`
version: 1
inputs:
  - type: http
    triggers:
      - flow: Positioned
        $meta:
          x: 10
          y: 20
closures: []
flows:
  - name: Positioned
    $meta:
      x: 100
      y: 200
    steps:
      - closure: core.assign
        $meta:
          x: 400
          y: 500
      - closure: core.log
        $meta:
          x: 800
      - closure: core.respond
`);

    const app = useAppStore.getState().app;
    const flow = app.flows[0];
    expect(flow.$meta).toMatchObject({ x: 100, y: 200 });
    expect(flow.steps[0].$meta).toMatchObject({ x: 400, y: 500 });
    expect(flow.steps[1].$meta).toMatchObject({ x: 800, y: 500 });
    expect(flow.steps[2].$meta.x).toBeGreaterThan(800);
    expect(flow.steps[2].$meta.y).toBe(500);
    expect(app.inputs[0].triggers[0].$meta).toMatchObject({ x: 10, y: 20 });
  });

  it("lays out direct branch syntax and its execution lanes", () => {
    useAppStore.getState().loadYaml(`
version: 1
inputs: []
closures: []
flows:
  - name: Direct branch
    steps:
      - type: branch
        cases:
          - when:
              - closure: core.truthy
            then:
              - closure: core.assign
        otherwise:
          - closure: core.respond
`);

    const branch = useAppStore.getState().app.flows[0].steps[0];
    const laneSteps = [branch.cases[0].when[0], branch.cases[0].then[0], branch.otherwise[0]];
    expect(branch.$meta).toMatchObject({ x: 1280, y: 1000 });
    expect(laneSteps.every((step) => typeof step.$meta.x === "number" && typeof step.$meta.y === "number")).toBe(true);
    expect(new Set(laneSteps.map((step) => step.$meta.y)).size).toBe(3);
  });
});
