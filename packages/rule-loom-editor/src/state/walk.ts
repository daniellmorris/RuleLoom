import type { FlowWithMeta, StepWithMeta } from "./appStore";
import { useCatalogStore } from "./catalogStore";

export type StepVisit = {
  step: StepWithMeta;
  path: string;
  arr: StepWithMeta[];
  idx: number;
  discIdx?: number;
  parentStepPath?: string;
  parentEdgeLabel?: string;
};

export type StepsArrayMeta = {
  pathPrefix: string;
  inline: boolean;
  discIdx?: number;
  parentStepPath?: string;
  parentEdgeLabel?: string;
  stepPaths: string[];
  steps: StepWithMeta[];
};

export type WalkResult = { steps: StepVisit[]; arrays: StepsArrayMeta[] };

type ChildParameter = { name: string; type?: string; children?: ChildParameter[] };

export function walkFlow(flow: FlowWithMeta): WalkResult {
  const steps: StepVisit[] = [];
  const arrays: StepsArrayMeta[] = [];
  const { closuresMeta } = useCatalogStore.getState();

  const visitSteps = (
    stepsArr: StepWithMeta[] | undefined,
    opts: { pathPrefix: string; inline: boolean; discIdx?: number; parentStepPath?: string; parentEdgeLabel?: string }
  ) => {
    if (!Array.isArray(stepsArr)) return;
    const meta: StepsArrayMeta = { ...opts, stepPaths: [], steps: stepsArr };
    arrays.push(meta);
    stepsArr.forEach((step, idx) => {
      const path = opts.inline ? `${opts.pathPrefix}[${idx}]` : `${opts.pathPrefix}steps[${idx}]`;
      meta.stepPaths.push(path);
      steps.push({
        step,
        path,
        arr: stepsArr,
        idx,
        discIdx: opts.discIdx,
        parentStepPath: opts.parentStepPath,
        parentEdgeLabel: opts.parentEdgeLabel
      });

      const visitChild = (value: unknown, relativePath: string, label: string, inline = true) => {
        if (!Array.isArray(value)) return;
        visitSteps(value, {
          pathPrefix: `${path}.${relativePath}`,
          inline,
          discIdx: opts.discIdx,
          parentStepPath: path,
          parentEdgeLabel: label,
        });
      };

      const visitCall = (value: any, relativePath: string, label: string) => {
        if (!value || typeof value !== "object") return;
        if (Array.isArray(value)) {
          value.forEach((item, index) => visitCall(item, `${relativePath}[${index}]`, `${label}[${index}]`));
        } else if (Array.isArray(value.steps)) {
          visitChild(value.steps, `${relativePath}.steps.`, label, false);
        }
      };

      const visitParameter = (value: any, relativePath: string, label: string, parameter?: ChildParameter) => {
        if (!value || typeof value !== "object") return;
        if (parameter?.type === "flowSteps") {
          if (Array.isArray(value)) visitChild(value, relativePath, label);
          else if (Array.isArray(value.steps)) visitChild(value.steps, `${relativePath}.steps.`, label, false);
          else if ("$call" in value) visitCall(value.$call, `${relativePath}.$call`, label);
          return;
        }
        if (Array.isArray(value)) {
          value.forEach((item, index) => visitParameter(item, `${relativePath}[${index}]`, `${label}[${index}]`, parameter));
        } else if (Object.keys(value).length === 1 && "$call" in value) {
          visitCall(value.$call, `${relativePath}.$call`, label);
        } else {
          Object.entries(value).forEach(([key, entry]) =>
            visitParameter(entry, `${relativePath}.${key}`, `${label}.${key}`, parameter?.children?.find((child) => child.name === key)));
        }
      };

      const inlineBranch = Array.isArray(step.cases);
      if (inlineBranch || step.closure === "core.branch") {
        const branch = inlineBranch ? step : step.parameters;
        const prefix = inlineBranch ? "" : "parameters.";
        if (Array.isArray(branch?.cases)) {
          branch.cases.forEach((branchCase: any, index: number) => {
            const label = `cases[${index}]`;
            visitChild(branchCase?.when, `${prefix}${label}.when`, `${label}.when`);
            if (Array.isArray(branchCase?.then)) {
              visitChild(branchCase.then, `${prefix}${label}.then`, `${label}.then`);
            } else {
              visitChild(branchCase?.steps, `${prefix}${label}.`, `${label}.steps`, false);
            }
          });
        }
        visitChild(branch?.otherwise, `${prefix}otherwise`, "otherwise");
        return;
      }

      const parameters: ChildParameter[] = closuresMeta[step.closure]?.signature?.parameters ?? [];
      for (const [key, value] of Object.entries(step.parameters ?? {})) {
        if (step.closure === "core.for-each" && key === "steps" && Object.prototype.hasOwnProperty.call(step, "steps")) continue;
        const parameter = step.closure === "core.for-each" && key === "steps"
          ? { name: key, type: "flowSteps" }
          : parameters.find(({ name }) => name === key);
        visitParameter(value, `parameters.${key}`, key, parameter);
      }
      if (step.closure === "core.for-each" && Object.prototype.hasOwnProperty.call(step, "steps")) {
        visitChild(step.steps, "steps", "steps");
      }
    });
  };

  visitSteps(flow.steps, { pathPrefix: "", inline: false });
  (flow.$meta?.disconnected ?? []).forEach((frag, di) =>
    visitSteps(frag?.steps, { pathPrefix: `$meta.disconnected[${di}].`, inline: false, discIdx: di })
  );

  return { steps, arrays };
}
