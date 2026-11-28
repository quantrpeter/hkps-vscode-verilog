import type { Diagnostic, FileModel, ModuleModel } from "../model";

export function analyzeFile(file: FileModel): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const module of file.modules) {
    diagnostics.push(...analyzeModule(module));
  }
  return diagnostics;
}

function analyzeModule(module: ModuleModel): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const drivers = new Map<string, number>();
  for (const assign of module.assigns) {
    for (const name of assign.lhs) drivers.set(name, (drivers.get(name) ?? 0) + 1);
  }
  for (const block of module.alwaysBlocks) {
    for (const name of new Set(block.writes.map((write) => write.name))) {
      drivers.set(name, (drivers.get(name) ?? 0) + 1);
    }
  }
  for (const assign of module.assigns) {
    for (const name of assign.lhs) {
      if ((drivers.get(name) ?? 0) > 1) {
        diagnostics.push({
          message: `${name} has multiple drivers. A software variable usually has one writer. A hardware net with multiple drivers may be wired logic, or a mistake.`,
          span: assign.lhsSpan,
          severity: "warning",
          code: "multi-driver",
        });
      }
    }
  }

  for (const block of module.alwaysBlocks) {
    if (block.confidence === "low") continue;
    if (block.kind === "latch") {
      diagnostics.push({
        message: block.summary,
        span: block.keywordSpan,
        severity: "warning",
        code: "inferred-latch",
      });
    }
    if ((block.kind === "ff" || block.kind === "mixed") && block.blockingInSequential.length > 0) {
      diagnostics.push({
        message: `Sequential always uses blocking = to write ${block.blockingInSequential.join(", ")}. It looks immediate, but another always on the same edge still reads the old value.`,
        span: block.keywordSpan,
        severity: "warning",
        code: "blocking-in-sequential",
      });
    }
    if (block.nonblockingInComb.length > 0 && block.kind !== "ff") {
      diagnostics.push({
        message: `Combinational always uses non-blocking <= to write ${block.nonblockingInComb.join(", ")}. <= is scheduled to the end of the timestep. It is not a C assignment, and it is the wrong write for this block.`,
        span: block.keywordSpan,
        severity: "warning",
        code: "nba-in-comb",
      });
    }
    if (block.missingSensitivity.length > 0) {
      diagnostics.push({
        message: `Sensitivity list omits ${block.missingSensitivity.join(", ")}, but the block reads them. Simulation and synthesis can disagree.`,
        span: block.keywordSpan,
        severity: "warning",
        code: "missing-sensitivity",
      });
    }
    const clocks = new Set(block.clocks);
    if (clocks.size > 1) {
      diagnostics.push({
        message: `This always has more than one clock edge: ${[...clocks].join(", ")}. Do not read it as a single function.`,
        span: block.keywordSpan,
        severity: "info",
        code: "multi-clock",
      });
    }
  }

  const clockOf = new Map<string, string>();
  for (const block of module.alwaysBlocks) {
    if (block.kind !== "ff" || block.clocks.length === 0) continue;
    for (const write of block.writes) {
      if (!write.blocking) clockOf.set(write.name, block.clocks[0]);
    }
  }
  const clocks = new Set(clockOf.values());
  if (clocks.size > 1) {
    for (const block of module.alwaysBlocks) {
      if (block.kind !== "ff" || block.clocks.length === 0) continue;
      for (const read of block.reads) {
        const sourceClock = clockOf.get(read.name);
        if (sourceClock && sourceClock !== block.clocks[0]) {
          diagnostics.push({
            message: `${read.name} is driven by a ${sourceClock} flip-flop and feeds ${block.clocks[0]} directly. Possible clock-domain crossing. This is a reading hint, not a CDC check.`,
            span: read.span,
            severity: "info",
            code: "possible-cdc",
          });
        }
      }
    }
  }

  for (const instance of module.instances) {
    if (instance.connections.some((connection) => connection.positional)) {
      diagnostics.push({
        message: `${instance.instName} uses positional ports. Reordering ports silently misconnects them. Compare with the ${instance.moduleName} port list.`,
        span: instance.nameSpan,
        severity: "info",
        code: "positional-port",
      });
    }
    if (instance.inGenerate) {
      diagnostics.push({
        message: `${instance.instName} is inside generate. That is a template expanded at elaboration. v1 does not expand the count.`,
        span: instance.nameSpan,
        severity: "info",
        code: "generate-instance",
      });
    }
  }
  return diagnostics;
}

export function attachDiagnostics(file: FileModel): FileModel {
  const all = analyzeFile(file);
  for (const module of file.modules) {
    module.diagnostics = all.filter((item) =>
      item.span.range.start >= module.span.range.start && item.span.range.end <= module.span.range.end
    );
  }
  return file;
}
