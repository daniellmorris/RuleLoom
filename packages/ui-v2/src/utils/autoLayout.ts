import type { FlowWithMeta, StepWithMeta } from "../state/appStore";
import { walkFlow, type StepsArrayMeta } from "../state/walk";

const DEFAULT_START_X = 1000;
const DEFAULT_START_Y = 1000;
const NODE_MIN_WIDTH = 180;
const NODE_MAX_WIDTH = 360;
const NODE_CHARACTER_WIDTH = 8;
const HORIZONTAL_GAP = 100;
const VERTICAL_GAP = 240;

type Point = { x: number; y: number };

/**
 * Adds coordinates only where YAML omitted them. Existing x/y values remain
 * authoritative, including partially positioned nodes.
 */
export function applyMissingAutoLayout(flow: FlowWithMeta): void {
  flow.steps = Array.isArray(flow.steps) ? flow.steps : [];
  flow.$meta = flow.$meta ?? {};

  const firstPositionedStep = flow.steps.find((step) => hasNumber(step?.$meta?.x) || hasNumber(step?.$meta?.y));
  if (!hasNumber(flow.$meta.x)) {
    flow.$meta.x = hasNumber(firstPositionedStep?.$meta?.x)
      ? firstPositionedStep.$meta.x - NODE_MIN_WIDTH - HORIZONTAL_GAP
      : DEFAULT_START_X;
  }
  if (!hasNumber(flow.$meta.y)) {
    flow.$meta.y = hasNumber(firstPositionedStep?.$meta?.y)
      ? firstPositionedStep.$meta.y
      : DEFAULT_START_Y;
  }

  const walk = walkFlow(flow);
  const positionByPath = new Map<string, Point>();
  const childCountByParent = new Map<string, number>();
  let disconnectedLane = 0;

  for (const array of walk.arrays) {
    const origin = arrayOrigin(
      array,
      flow,
      positionByPath,
      childCountByParent,
      () => disconnectedLane += 1,
    );
    let previous: { step: StepWithMeta; point: Point } | undefined;

    array.stepPaths.forEach((path, index) => {
      const step = array.steps[index];
      if (!step) return;
      step.$meta = step.$meta ?? {};
      const expectedX = previous
        ? previous.point.x + estimatedNodeWidth(previous.step) + HORIZONTAL_GAP
        : origin.x;
      const expectedY = previous?.point.y ?? origin.y;
      if (!hasNumber(step.$meta.x)) step.$meta.x = expectedX;
      if (!hasNumber(step.$meta.y)) step.$meta.y = expectedY;
      const point = { x: step.$meta.x as number, y: step.$meta.y as number };
      positionByPath.set(path, point);
      previous = { step, point };
    });
  }
}

export function applyMissingTriggerLayout(inputs: any[], flows: FlowWithMeta[]): void {
  const flowByName = new Map(flows.map((flow) => [flow.name, flow]));
  const countByFlow = new Map<string, number>();
  inputs.forEach((input) => {
    (input?.triggers ?? []).forEach((trigger: any) => {
      trigger.$meta = trigger.$meta ?? {};
      const target = flowByName.get(trigger.flow);
      const targetX = hasNumber(target?.$meta?.x) ? target.$meta.x : DEFAULT_START_X;
      const targetY = hasNumber(target?.$meta?.y) ? target.$meta.y : DEFAULT_START_Y;
      const triggerIndex = countByFlow.get(trigger.flow) ?? 0;
      countByFlow.set(trigger.flow, triggerIndex + 1);
      if (!hasNumber(trigger.$meta.x)) trigger.$meta.x = targetX - NODE_MIN_WIDTH - HORIZONTAL_GAP;
      if (!hasNumber(trigger.$meta.y)) {
        trigger.$meta.y = targetY + triggerOffset(triggerIndex) * 120;
      }
    });
  });
}

function arrayOrigin(
  array: StepsArrayMeta,
  flow: FlowWithMeta,
  positionByPath: Map<string, Point>,
  childCountByParent: Map<string, number>,
  nextDisconnectedLane: () => number,
): Point {
  const start = { x: flow.$meta?.x ?? DEFAULT_START_X, y: flow.$meta?.y ?? DEFAULT_START_Y };
  if (!array.parentStepPath && array.pathPrefix === "") {
    return { x: start.x + NODE_MIN_WIDTH + HORIZONTAL_GAP, y: start.y };
  }
  if (typeof array.discIdx === "number" && !array.parentStepPath) {
    return {
      x: start.x + NODE_MIN_WIDTH + HORIZONTAL_GAP,
      y: start.y + nextDisconnectedLane() * VERTICAL_GAP,
    };
  }

  const parentPath = array.parentStepPath;
  const parent = parentPath ? positionByPath.get(parentPath) : undefined;
  if (!parentPath || !parent) {
    return {
      x: start.x + NODE_MIN_WIDTH + HORIZONTAL_GAP,
      y: start.y + nextDisconnectedLane() * VERTICAL_GAP,
    };
  }
  const parentStep = walkFlow(flow).steps.find((visit) => visit.path === parentPath)?.step;
  const childIndex = childCountByParent.get(parentPath) ?? 0;
  childCountByParent.set(parentPath, childIndex + 1);
  return {
    x: parent.x + estimatedNodeWidth(parentStep) + HORIZONTAL_GAP,
    y: parent.y + centeredOffset(childIndex) * VERTICAL_GAP,
  };
}

function centeredOffset(index: number): number {
  const distance = Math.floor(index / 2) + 1;
  return index % 2 === 0 ? -distance : distance;
}

function triggerOffset(index: number): number {
  if (index === 0) return 0;
  const distance = Math.ceil(index / 2);
  return index % 2 === 1 ? distance : -distance;
}

function estimatedNodeWidth(step?: StepWithMeta): number {
  const label = String(step?.closure ?? step?.type ?? "step");
  return Math.min(NODE_MAX_WIDTH, Math.max(NODE_MIN_WIDTH, 32 + label.length * NODE_CHARACTER_WIDTH));
}

function hasNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
