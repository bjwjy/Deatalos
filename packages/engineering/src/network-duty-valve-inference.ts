import type { NetworkProject } from '@hyd/domain';
import { checkNetworkDuty, type DutyPhase, type NetworkDutyRequest } from './network-duty.js';

interface ValveChoice {
  readonly componentId: string;
  readonly positions: readonly string[];
}

interface ValveCommand {
  readonly componentId: string;
  readonly positionId: string;
}

// Other fields remain unparsed until the ordinary duty calculation validates each complete candidate.
type DutyDraft = { readonly [K in keyof NetworkDutyRequest]: unknown };
type PhaseDraft = { readonly [K in keyof DutyPhase]: unknown } & {
  readonly valves: readonly { readonly componentId: string | undefined; readonly positionId: string }[];
};

type Inference =
  | { readonly kind: 'unneeded' }
  | { readonly kind: 'limit' }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'unique'; readonly entries: readonly ValveCommand[] }
  | { readonly kind: 'none'; readonly reasons: readonly string[]; readonly allComponentUnsupported: boolean };

export function inferDutyValvePositions(
  project: NetworkProject,
  request: DutyDraft,
  phase: PhaseDraft,
  choices: readonly ValveChoice[],
): Inference {
  if (!choices.length) return { kind: 'unneeded' };

  let combinations: ValveCommand[][] = [[]];
  for (const { componentId, positions } of choices) {
    if (combinations.length * positions.length > 81) return { kind: 'limit' };
    combinations = combinations.flatMap((entries) =>
      positions.map((positionId) => [...entries, { componentId, positionId }]),
    );
  }

  let match: readonly ValveCommand[] | undefined;
  const reasons = new Set<string>();
  let allComponentUnsupported = combinations.length > 0;
  for (const entries of combinations) {
    const valves = phase.valves.map(
      (valve) => entries.find((entry) => entry.componentId === valve.componentId) ?? valve,
    );
    const result = checkNetworkDuty(project, { ...request, phases: [{ ...phase, valves }], automaticFields: [] });
    if (result.ok) {
      if (match) return { kind: 'ambiguous' };
      match = entries;
    } else {
      for (const item of result.diagnostics) reasons.add(item.message);
      if (!result.diagnostics.some((item) => item.code === 'DUTY_COMPONENT_UNSUPPORTED'))
        allComponentUnsupported = false;
    }
  }
  return match ? { kind: 'unique', entries: match } : { kind: 'none', reasons: [...reasons], allComponentUnsupported };
}
