import * as yaml from "js-yaml";
import nestedFixture from "../../../../tests/integration/configs/browser/nested-branches-loops.yaml?raw";
import { buildGraph } from "../utils/graph";
import { beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "./appStore";
import { useFlowStore } from "./flowStore";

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

describe("branch and input editing", () => {
  it("reattaches a structural branch path at its original field", () => {
    useAppStore.getState().loadYaml(`
flows:
  - name: Route
    steps:
      - type: branch
        $meta: { id: branch }
        cases:
          - when: [{ closure: core.truthy, parameters: { value: true } }]
            then: [{ closure: core.log, $meta: { id: action } }]
`);
    const store = useAppStore.getState();
    expect(store.removeConnection("Route", "branch", "action", "cases[0].then").ok).toBe(true);
    expect(store.attachFlowStepsChain("Route", "branch", "cases[0].then", "action").ok).toBe(true);
    const branch = useAppStore.getState().app.flows[0].steps[0];
    expect(branch.cases[0].then[0].closure).toBe("core.log");
    expect(branch.parameters).toBeUndefined();
  });

  it("removes one trigger while keeping sibling triggers and instances", () => {
    useAppStore.getState().loadYaml(`
inputs:
  - type: http
    id: public
    triggers:
      - { flow: Main, path: /remove, $meta: { id: remove } }
      - { flow: Main, path: /keep, $meta: { id: keep } }
  - type: http
    id: partner
    triggers:
      - { flow: Main, path: /partner, $meta: { id: partner } }
flows:
  - name: Main
    steps: []
`);
    useAppStore.getState().removeInputTrigger("remove");
    expect(useAppStore.getState().app.inputs.map((input) => input.triggers.map((trigger: { path: string }) => trigger.path)))
      .toEqual([["/keep"], ["/partner"]]);

    expect(useAppStore.getState().deleteNode("Elsewhere", "partner").ok).toBe(false);
    expect(useAppStore.getState().deleteNode("Main", "partner")).toEqual({ ok: true });
    expect(useAppStore.getState().app.inputs.map((input) => input.id)).toEqual(["public"]);
  });
});

describe("reusable YAML closures", () => {
  it("exports newly built closures as flow definitions and preserves runner document fields", () => {
    const store = useAppStore.getState();
    store.loadYaml(`
secrets:
  env: {UPSTREAM: APP_UPSTREAM}
metadata: {owner: operations}
closures:
  - {name: legacy-editor-closure, steps: [{closure: core.log}]}
flows: [{name: Main, steps: []}]
`);
    store.addClosure("greet");
    const exported = yaml.load(store.toYaml()) as Record<string, unknown>;
    expect(exported).toMatchObject({
      secrets: { env: { UPSTREAM: "APP_UPSTREAM" } },
      metadata: { owner: "operations" },
      closures: [{ name: "legacy-editor-closure", type: "flow" }, { name: "greet", type: "flow" }],
    });
  });

  it("keeps call sites connected when a closure is renamed", () => {
    const store = useAppStore.getState();
    store.loadYaml(`
closures:
  - {type: flow, name: original, steps: [{closure: core.log}]}
  - {type: flow, name: wrapper, steps: [{closure: original}]}
flows:
  - name: Main
    steps:
      - type: branch
        cases: []
        otherwise:
          - closure: original
            when: {closure: original}
            parameters:
              message: original
              value: { $call: { name: original } }
`);
    store.renameClosure(0, "wrapper");
    expect(useAppStore.getState().app.closures[0].name).toBe("original");
    store.renameClosure(0, " updated ");
    const { flows, closures } = useAppStore.getState().app;
    expect(closures[0].name).toBe("updated");
    expect(closures[1].steps[0].closure).toBe("updated");
    expect(flows[0].steps[0].otherwise[0]).toMatchObject({
      closure: "updated",
      when: { closure: "updated" },
      parameters: { message: "original", value: { $call: { name: "updated" } } },
    });
  });
});

describe("branch node identities", () => {
  it.each(["inline", "explicit"])("keeps aliased steps in %s branch paths independently editable", (form) => {
    const parameters = `
cases:
  - when: [{ closure: core.truthy }]
    then:
      - &reply
        closure: core.respond
        $meta: { id: shared-reply }
        parameters:
          body: [{ type: message, text: original }]
  - when: [{ closure: core.truthy }]
    then: [*reply]
`;
    const branch = form === "inline"
      ? yaml.load(parameters)
      : { closure: "core.branch", parameters: yaml.load(parameters) };
    // Dump with references to exercise the same aliases a handwritten document would use.
    const store = useAppStore.getState();
    store.loadYaml(yaml.dump({ flows: [{ name: "Main", steps: [branch] }] }));
    const flow = useAppStore.getState().app.flows[0];
    const parent = flow.steps[0];
    const cases = form === "inline" ? parent.cases : parent.parameters.cases;
    const first = cases[0].then[0];
    const second = cases[1].then[0];
    expect(first.$meta.id).not.toBe(second.$meta.id);
    expect(first.$meta.y).not.toBe(second.$meta.y);
    expect(first.parameters.body).toEqual([{ type: "message", text: "original" }]);

    store.updateStepParam("Main", second.$meta.id, "body", [{ type: "message", text: "edited" }]);
    const edited = useAppStore.getState().app.flows[0].steps[0];
    const editedCases = form === "inline" ? edited.cases : edited.parameters.cases;
    expect(editedCases[0].then[0].parameters.body[0].text).toBe("original");
    expect(editedCases[1].then[0].parameters.body[0].text).toBe("edited");
    expect(editedCases[1].then[0].parameters.body[0].$meta).toBeUndefined();
  });

  it("reports a recursive alias while keeping the current flow", () => {
    const store = useAppStore.getState();
    store.loadYaml(baseYaml);
    expect(() => store.loadYaml("flows: &recursive [*recursive]")).toThrow("Recursive YAML aliases");
    expect(useAppStore.getState().app.flows[0].name).toBe("Main");
  });

  it("writes shorthand case edits at the branch level", () => {
    const store = useAppStore.getState();
    store.loadYaml("flows: [{name: Main, steps: [{type: branch, cases: [], $meta: {id: branch}}]}]");
    store.updateStepParam("Main", "branch", "cases", [{ label: "Updated", when: [], then: [] }]);
    const step = useAppStore.getState().app.flows[0].steps[0];
    expect(step.cases).toEqual([{ label: "Updated", when: [], then: [] }]);
    expect(step.parameters).toBeUndefined();
  });
});


describe("nested branch and for-each canvas", () => {
  it("edits nested objects and round-trips inline loop children without mutating payload steps", () => {
    const store = useAppStore.getState();
    const payload = { routing: { queue: "edited" }, steps: [{ closure: "audit-metadata", detail: { source: "fixture" } }] };
    store.loadYaml(nestedFixture);

    const loadedGraph = buildGraph(useAppStore.getState().app.flows[0]);
    expect(loadedGraph.nodes.some((node) => node.label === "audit-metadata")).toBe(false);
    expect(loadedGraph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: "each-tag", to: "tag", label: "steps" }),
      expect.objectContaining({ from: "classify", to: "priority", label: "cases[0].then" }),
    ]));
    store.updateStepParam("nested", "priority", "value", payload);
    store.updateStepParam("nested", "tag", "value", { rank: 7, visible: true });

    store.loadYaml(store.toYaml());
    const roundTrip = buildGraph(useAppStore.getState().app.flows[0]);
    expect(roundTrip.nodes.find((node) => node.id === "priority")?.data?.params?.value).toEqual(payload);
    expect(roundTrip.nodes.find((node) => node.id === "tag")?.data?.params?.value).toEqual({ rank: 7, visible: true });
    expect(roundTrip.nodes.some((node) => node.label === "audit-metadata")).toBe(false);
  });

  it("places adjacent branches' children in separate lanes and preserves their positions on reimport", () => {
    const leaf = (id: string) => ({ closure: "core.respond", $meta: { id } });
    const branch = (id: string, when: unknown, then: unknown) => ({
      type: "branch", $meta: { id }, cases: [{ when: [when], then: [then] }],
    });
    const root = branch("root",
      branch("left", leaf("left-condition"), leaf("left-action")),
      branch("right", leaf("right-condition"), leaf("right-action")));
    const store = useAppStore.getState();
    store.loadYaml(yaml.dump({ flows: [{ name: "Main", steps: [root] }] }));

    const positions = () => buildGraph(useAppStore.getState().app.flows[0]).nodes
      .map(({ id, x, y }) => ({ id, x, y }));
    const original = positions();
    expect(new Set(original.map(({ x, y }) => `${x},${y}`)).size).toBe(original.length);
    store.loadYaml(store.toYaml());
    expect(positions()).toEqual(original);
  });
});

it("deletes actual nested steps without rewriting object fields that look like steps", () => {
  const store = useAppStore.getState();
  store.loadYaml(nestedFixture);
  expect(store.deleteNode("nested", "tag")).toEqual({ ok: true });
  expect(store.deleteNode("nested", "condition")).toEqual({ ok: true });

  const flow = useAppStore.getState().app.flows[0];
  const branch = flow.steps[0].cases[0].then[0].parameters.steps[0];
  const priority = branch.parameters.cases[0];
  expect(priority.when).toEqual([]);
  expect(priority.then[1].parameters.steps).toEqual([]);
  expect(priority.then[0].parameters.value.steps).toEqual([
    { closure: "audit-metadata", detail: { source: "fixture" } },
  ]);
  expect(buildGraph(flow).nodes.map(({ id }) => id)).not.toContain("tag");
});

it('resets navigation only when a new YAML document imports successfully', () => {
  const previous = useFlowStore.getState();
  const { loadYaml } = useAppStore.getState();
  try {
    useFlowStore.setState({
      activeMode: 'closure', activeFlowId: 2, activeClosureId: 1,
      selection: { nodeId: 'same-node' },
    });
    const selected = useFlowStore.getState();
    expect(() => loadYaml('flows: [broken')).toThrow();
    expect(useFlowStore.getState()).toBe(selected);

    loadYaml('flows: [{name: new, steps: [{closure: core.respond, $meta: {id: same-node}}]}]');
    expect(useFlowStore.getState()).toMatchObject({
      activeMode: 'flow', activeFlowId: 0, activeClosureId: 0, selection: { nodeId: null },
    });

    loadYaml('closures: [{name: reusable, type: flow, steps: []}]');
    expect(useFlowStore.getState().activeMode).toBe('closure');
  } finally {
    useFlowStore.setState(previous);
  }
});

describe('rewiring a flow built on the canvas', () => {
  it('keeps branch and loop nodes stable through detach, reconnect, and YAML reimport', () => {
    const store = useAppStore.getState();
    store.loadYaml(baseYaml);
    const flow = () => useAppStore.getState().app.flows[0];
    const add = (closure: string): string => {
      store.addClosureStep('flows', 0, closure);
      const fragments = flow().$meta!.disconnected!;
      return fragments[fragments.length - 1].steps[0].$meta.id;
    };
    const branch = add('core.branch');
    const condition = add('core.truthy');
    const loop = add('core.for-each');
    const first = add('core.assign');
    const second = add('core.respond');
    const body = () => flow().steps[0].parameters.cases[0].then[0].parameters.steps;

    store.updateStepParam('Main', branch, 'cases', [{ when: [], then: [] }]);
    expect(store.moveStepChainAfter('Main', 'flow-1', branch).ok).toBe(true);
    expect(store.attachFlowStepsChain('Main', branch, 'cases[0].when', condition).ok).toBe(true);
    expect(store.attachFlowStepsChain('Main', branch, 'cases[0].then', loop).ok).toBe(true);
    expect(store.attachFlowStepsChain('Main', loop, 'steps', first).ok).toBe(true);
    expect(store.moveStepChainAfter('Main', first, second).ok).toBe(true);
    expect(body().map((step: any) => step.$meta.id)).toEqual([first, second]);

    expect(store.removeConnection('Main', first, second, 'next').ok).toBe(true);
    expect(store.moveStepChainAfter('Main', first, second).ok).toBe(true);
    expect(store.removeConnection('Main', loop, first, 'steps').ok).toBe(true);
    expect(store.attachFlowStepsChain('Main', loop, 'steps', first).ok).toBe(true);
    expect(store.removeConnection('Main', branch, loop, 'cases[0].then').ok).toBe(true);
    expect(store.attachFlowStepsChain('Main', branch, 'cases[0].then', loop).ok).toBe(true);
    store.loadYaml(store.toYaml());
    expect(body().map((step: any) => step.$meta.id)).toEqual([first, second]);
    expect(flow().$meta?.disconnected).toEqual([]);
  });

  it('keeps a disconnected loop when its last child is attached elsewhere', () => {
    const store = useAppStore.getState();
    store.loadYaml(`
flows:
  - name: Main
    steps:
      - {closure: core.for-each, $meta: {id: destination}}
    $meta:
      disconnected:
        - steps:
            - closure: core.for-each
              $meta: {id: parent}
              parameters:
                steps: [{closure: core.respond, $meta: {id: child}}]
`);
    expect(store.attachFlowStepsChain('Main', 'destination', 'steps', 'child').ok).toBe(true);
    const flow = useAppStore.getState().app.flows[0];
    expect(flow.$meta?.disconnected?.[0].steps[0]).toMatchObject({
      $meta: { id: 'parent' }, parameters: { steps: [] },
    });
    expect(flow.steps[0].parameters.steps[0].$meta.id).toBe('child');
  });
});

it('rejects a next connection whose target chain contains the source parent', () => {
  const store = useAppStore.getState();
  store.loadYaml(`
flows:
  - name: Main
    steps:
      - {closure: core.log, $meta: {id: earlier}}
      - closure: core.for-each
        $meta: {id: parent}
        parameters:
          steps: [{closure: core.respond, $meta: {id: child}}]
`);
  const original = useAppStore.getState().app.flows[0];
  expect(store.moveStepChainAfter('Main', 'child', 'earlier').ok).toBe(false);
  expect(useAppStore.getState().app.flows[0]).toBe(original);
});

describe('moving nested steps between branch paths', () => {
  it('moves a nested loop to another path on the same branch and keeps its children and IDs', () => {
    const store = useAppStore.getState();
    store.loadYaml(`
flows:
  - name: Main
    steps:
      - closure: core.branch
        $meta: {id: branch}
        parameters:
          cases:
            - when: [{closure: core.truthy, $meta: {id: condition}}]
              then:
                - closure: core.for-each
                  $meta: {id: loop}
                  parameters:
                    steps: [{closure: core.respond, $meta: {id: reply}}]
`);
    const before = store.toYaml();
    expect(store.attachFlowStepsChain('Main', 'loop', 'steps', 'branch').ok).toBe(false);
    expect(store.attachFlowStepsChain('Main', 'branch', 'cases[0].when', 'loop').ok).toBe(false);
    expect(store.toYaml()).toBe(before);

    expect(store.attachFlowStepsChain('Main', 'branch', 'otherwise', 'loop').ok).toBe(true);
    store.loadYaml(store.toYaml());
    const parameters = useAppStore.getState().app.flows[0].steps[0].parameters;
    expect(parameters.cases[0].then).toEqual([]);
    expect(parameters.otherwise).toMatchObject([
      { $meta: { id: 'loop' }, parameters: { steps: [{ $meta: { id: 'reply' } }] } },
    ]);
    expect(store.attachFlowStepsChain('Main', 'branch', 'cases[0].then', 'loop').ok).toBe(true);
  });

  it('moves a later child between paths while the containing branch is disconnected', () => {
    const store = useAppStore.getState();
    store.loadYaml(`
flows:
  - name: Main
    $meta:
      disconnected:
        - steps:
            - type: branch
              $meta: {id: branch}
              cases:
                - when: []
                  then:
                    - {closure: core.log, $meta: {id: first}}
                    - {closure: core.respond, $meta: {id: second}}
`);
    expect(store.attachFlowStepsChain('Main', 'branch', 'otherwise', 'second').ok).toBe(true);
    const branch = useAppStore.getState().app.flows[0].$meta?.disconnected?.[0].steps[0];
    expect(branch.cases[0].then.map((step: any) => step.$meta.id)).toEqual(['first']);
    expect(branch.otherwise.map((step: any) => step.$meta.id)).toEqual(['second']);
  });
});
