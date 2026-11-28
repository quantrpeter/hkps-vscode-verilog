import type { FsmModel, ModuleModel } from "../model";

const STATE_REG = /(^|_)(state|cs|curr_state|current_state)($|_)/i;
const NEXT_REG = /next(_?state)?$|^ns$|next_state/i;

export function detectFsm(module: ModuleModel): FsmModel | undefined {
  const sequential = module.alwaysBlocks.find((block) =>
    block.kind === "ff" && block.writes.some((write) => isStateReg(write.name))
  );
  const stateReg = sequential?.writes.find((write) => isStateReg(write.name))?.name;
  if (!stateReg) return undefined;

  const nextReg = module.nets.concat(module.ports).find((net) => NEXT_REG.test(net.name))?.name
    ?? module.alwaysBlocks.flatMap((block) => block.writes).find((write) => NEXT_REG.test(write.name))?.name;

  const caseBlock = module.alwaysBlocks.find((block) =>
    block.kind !== "ff" && block.writes.some((write) => write.caseLabel && (write.name === nextReg || write.name === stateReg))
  );

  const mentioned = new Set<string>();
  for (const block of module.alwaysBlocks) {
    for (const write of block.writes) {
      if (write.caseLabel && write.caseLabel !== "default") mentioned.add(write.caseLabel);
      for (const name of write.rhsNames) mentioned.add(name);
    }
  }
  const states = module.parameters
    .filter((param) => mentioned.has(param.name))
    .map((param) => ({ name: param.name, span: param.nameSpan }));
  const known = new Set(states.map((state) => state.name));

  const transitions: FsmModel["transitions"] = [];
  if (caseBlock) {
    const target = nextReg ?? stateReg;
    for (const write of caseBlock.writes) {
      if (write.name !== target || !write.caseLabel || write.caseLabel === "default") continue;
      const to = write.rhsNames.find((name) => known.has(name));
      if (!to || !known.has(write.caseLabel)) continue;
      transitions.push({ from: write.caseLabel, to, span: write.span });
    }
  }
  const unique = dedupe(transitions);
  const high = Boolean(nextReg && caseBlock && states.length >= 2 && unique.length >= 2);

  return {
    stateReg,
    nextReg,
    states,
    transitions: high ? unique : [],
    confidence: high ? "high" : "low",
    reason: high
      ? `${stateReg} is a state register${nextReg ? `, ${nextReg} is next-state` : ""}. Transitions come from case labels, not from execution order.`
      : `Possible FSM around ${stateReg}, but the case graph is incomplete. Not drawing a diagram that could teach the wrong transitions.`,
  };
}

function isStateReg(name: string): boolean {
  return STATE_REG.test(name) && !NEXT_REG.test(name);
}

function dedupe(transitions: FsmModel["transitions"]): FsmModel["transitions"] {
  const seen = new Set<string>();
  return transitions.filter((transition) => {
    const key = `${transition.from}->${transition.to}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
