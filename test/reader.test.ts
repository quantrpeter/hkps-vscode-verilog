import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { analyzeFile } from "../src/analysis/diagnostics";
import { connectionsFor } from "../src/analysis/connections";
import { buildStructure } from "../src/analysis/structure";
import { factsFor, hoverMarkdown } from "../src/analysis/facts";
import { buildHierarchy } from "../src/analysis/hierarchy";
import { createIndex, indexText, tops, upsertFile } from "../src/index/workspaceIndex";

const fixtures = path.join(__dirname, "..", "..", "test", "fixtures");

async function load(name: string, macros?: Record<string, string | number | boolean>) {
  const file = path.join(fixtures, name);
  const text = fs.readFileSync(file, "utf8");
  return indexText(file, text, { macros });
}

test("counter hover sees one NBA driver on posedge clk", async () => {
  const file = await load("01_counter.v");
  const module = file.modules[0];
  assert.equal(module.name, "counter");
  const facts = factsFor(module, "count", true);
  assert.equal(facts.clock, "clk");
  assert.equal(facts.drivers.length, 2);
  assert.ok(facts.drivers.every((driver) => driver.detail.includes("non-blocking")));
  const hover = hoverMarkdown(facts, true);
  assert.match(hover, /posedge/);
  assert.match(hover, /register/);
  const block = module.alwaysBlocks[0];
  assert.equal(block.kind, "ff");
  assert.equal(block.resets[0]?.name, "rst_n");
  assert.equal(block.resets[0]?.activeLow, true);
  assert.equal(block.resets[0]?.async, true);
});

test("assign is a continuous driver, not a clocked write", async () => {
  const file = await load("02_combo_add.v");
  const facts = factsFor(file.modules[0], "sum", true);
  assert.equal(facts.drivers.length, 1);
  assert.match(facts.drivers[0].detail, /continuous assign/);
  assert.equal(facts.loads.length, 0);
  assert.match(hoverMarkdown(facts, true), /continuously driven/);
});

test("if without else in combinational always is a latch", async () => {
  const file = await load("03_latch_bug.v");
  const block = file.modules[0].alwaysBlocks[0];
  assert.equal(block.kind, "latch");
  assert.ok(block.incompleteAssigns.includes("q"));
  const diagnostics = analyzeFile(file);
  assert.ok(diagnostics.some((item) => item.code === "inferred-latch"));
});

test("blocking and non-blocking in one sequential always is mixed", async () => {
  const file = await load("04_blocking_mix.v");
  const block = file.modules[0].alwaysBlocks[0];
  assert.equal(block.kind, "mixed");
  assert.ok(block.blockingInSequential.includes("q"));
  assert.ok(analyzeFile(file).some((item) => item.code === "blocking-in-sequential"));
});

test("hierarchy links top to mid to alu and traces result", async () => {
  const index = createIndex();
  for (const name of ["05_hierarchy.v"]) {
    const file = path.join(fixtures, name);
    await upsertFile(index, file, fs.readFileSync(file, "utf8"));
  }
  const root = tops(index).find((module) => module.name === "top");
  assert.ok(root);
  const tree = buildHierarchy(index);
  const top = tree.find((node) => node.label === "top");
  assert.ok(top);
  assert.equal(top?.children[0]?.label, "u_mid: mid");
  assert.equal(top?.children[0]?.children[0]?.label, "u_alu: alu");
  const result = factsFor(root!, "result", false);
  assert.ok(result.loads.some((load) => load.detail.includes("u_mid.y")));
});

test("two assigns to the same net are multi-driver", async () => {
  const file = await load("06_multidriver.v");
  const facts = factsFor(file.modules[0], "y", false);
  assert.equal(facts.drivers.length, 2);
  assert.ok(analyzeFile(file).some((item) => item.code === "multi-driver"));
});

test("confident FSM draws IDLE RUN DONE and uncertain names do not", async () => {
  const file = await load("07_fsm_moore.v");
  const fsm = file.modules[0].fsm;
  assert.ok(fsm);
  assert.equal(fsm?.confidence, "high");
  assert.equal(fsm?.stateReg, "state");
  assert.equal(fsm?.nextReg, "next_state");
  const edges = fsm?.transitions.map((item) => `${item.from}->${item.to}`).sort();
  assert.deepEqual(edges, ["DONE->IDLE", "IDLE->RUN", "RUN->DONE"]);

  const weak = await load("01_counter.v");
  assert.equal(weak.modules[0].fsm, undefined);
});

test("inactive ifdef branch follows hkps.macros", async () => {
  const off = await load("08_ifdef.v", {});
  const inactive = off.ifdefs.filter((region) => !region.active);
  assert.ok(inactive.some((region) => region.kind === "ifdef" && region.macro === "SYNTHESIS"));
  assert.ok(off.ifdefs.some((region) => region.kind === "else" && region.active));

  const on = await load("08_ifdef.v", { SYNTHESIS: 1 });
  assert.ok(on.ifdefs.some((region) => region.kind === "ifdef" && region.active));
  assert.ok(on.ifdefs.some((region) => region.kind === "else" && !region.active));
});

test("part-select still resolves the parent net as a load", async () => {
  const file = await load("09_width.v");
  const facts = factsFor(file.modules[0], "data", false);
  assert.ok(facts.loads.length >= 2);
  assert.equal(facts.decl?.widthText, "[7:0]");
});

test("direct flop to flop across clocks is only an info hint", async () => {
  const file = await load("10_two_clock.v");
  const diagnostics = analyzeFile(file);
  assert.ok(diagnostics.some((item) => item.code === "possible-cdc" && item.severity === "info"));
  const qa = factsFor(file.modules[0], "q_a", false);
  assert.equal(qa.clock, "clk_a");
});

test("scanning a folder shows which component contains which and which wire joins them", async () => {
  const index = createIndex();
  const rtl = path.resolve(__dirname, "..", "..", "..", "verilator-examples", "4.ori", "rtl");
  for (const name of fs.readdirSync(rtl).filter((item) => item.endsWith(".v"))) {
    await upsertFile(index, path.join(rtl, name), fs.readFileSync(path.join(rtl, name), "utf8"));
  }
  const diagram = buildStructure(index);
  assert.ok(diagram);
  assert.equal(diagram?.top, "openmips");
  const names = diagram?.parts.filter((part) => part.parentId === "top").map((part) => part.instName);
  assert.deepEqual(names, ["pc_reg0", "if_id0", "id0", "regfile1", "id_ex0", "ex0", "ex_mem0", "mem0", "mem_wb0"]);
  assert.ok(diagram?.parts.every((part) => part.parts.length === 0));
  const pc = diagram?.wires.find((wire) => wire.signal === "pc");
  assert.equal(pc?.fromPort, "pc");
  assert.equal(pc?.toPort, "if_pc");
  assert.match(pc?.fromId ?? "", /pc_reg0$/);
  assert.match(pc?.toId ?? "", /if_id0$/);
  assert.ok(diagram?.wires.some((wire) => wire.signal === "wb_wdata_i" && wire.fromPort === "wb_wdata" && wire.toPort === "wdata"));
});

test("structure diagram stays inside the active file's workspace folder", async () => {
  const index = createIndex();
  const here = "/ws/current/rtl/top.v";
  const other = "/ws/other/rtl/top.v";
  await upsertFile(index, here, "module top; leaf u_here(); endmodule\nmodule leaf; endmodule\n");
  await upsertFile(index, other, "module top; other_leaf u_other(); endmodule\nmodule other_leaf; endmodule\n");
  const diagram = buildStructure(index, "top", "/ws/current");
  assert.equal(diagram?.file, here);
  assert.deepEqual(diagram?.parts.map((part) => part.instName), ["u_here"]);
  assert.equal(diagram?.parts[0]?.moduleName, "leaf");
});

test("clicking a signal lists wires it drives, wires that drive it, and possible port links", async () => {
  const index = createIndex();
  const file = path.join(fixtures, "05_hierarchy.v");
  await upsertFile(index, file, fs.readFileSync(file, "utf8"));
  const mid = index.modulesByName.get("mid")?.[0];
  assert.ok(mid);
  const a = connectionsFor(index, mid!, "a");
  assert.ok(a.links.some((link) => link.other === "u_alu.a" && link.kind === "drives"));
  assert.ok(a.links.some((link) => link.other === "y" && link.kind === "maybe" && link.via.includes("sum")));

  const top = index.modulesByName.get("top")?.[0];
  const result = connectionsFor(index, top!, "result");
  assert.ok(result.links.some((link) => link.other === "u_mid.y" && link.kind === "driven-by"));
  assert.equal(result.links.some((link) => link.other === "clk"), false);

  const y = connectionsFor(index, mid!, "y");
  assert.ok(y.links.some((link) => link.other === "result" && link.kind === "drives" && link.via.includes("driven through")));
  assert.ok(y.links.some((link) => link.other === "a" && link.kind === "maybe"));
});
