// BPMN walker for the UAPF-IP reference runtime.
//
// Scope (uapf-engine 1.2.0):
// - startEvent -> tasks / gateways -> endEvent
// - Exclusive gateways: condition-routed branching, with a default flow
// - Parallel gateways: fork (emit all outgoing) + join (wait for all incoming)
// - Inclusive gateways: fork on every true condition; the join waits for all that can still come
// - Service tasks use the `uapf:capability` attribute or resources/mappings
// - Intermediate catch events wait for a signal
// - Call activities run another process, of this package or of one it includes
// - Tokens that wait for the host are put aside; execution is resumed later
// - Business rule tasks use the `uapf:decision` attribute (DMN decision id)
// - User tasks are dispatched to an optional `onUserTask` handler
// - Abstract `task` nodes are pass-through (no execution semantics)
//
// Execution model: token-based worklist. Tokens are processed one at a time
// (no real concurrency) so variable updates stay deterministic; parallel
// fork/join SEMANTICS are honoured via join-arrival counting. Loops are
// permitted and bounded by a step budget.
//
// Not yet supported (deferred): embedded subprocesses, boundary events,
// event-based gateways, compensation.

import { XMLParser } from "fast-xml-parser";
import { evaluateCondition } from "./ConditionEvaluator";
import { condition as feelCondition, expression, MissingData } from "./Feel";
import { DataItem, dataOf, itemSchemas, SchemaLookup } from "./DataContract";

export type BpmnNodeType =
  | "startEvent"
  | "endEvent"
  | "serviceTask"
  | "businessRuleTask"
  | "userTask"
  | "task"
  | "exclusiveGateway"
  | "parallelGateway"
  | "inclusiveGateway"
  | "intermediateCatchEvent"
  | "callActivity";

/** A data association: a value goes to `to`, taken from the data `from` or worked out by a FEEL expression. */
export interface DataMove {
  to: string;
  from?: string;
  expr?: string;
}

export interface BpmnNode {
  id: string;
  name?: string;
  type: BpmnNodeType;
  capability?: string; // uapf:capability attribute
  decision?: string; // uapf:decision attribute
  schemaRef?: string; // uapf:schemaRef attribute (task I/O contract)
  default?: string; // gateway default sequence-flow id
  documentation?: string;
  lane?: string; // name of the lane the node lies in
  inputs?: DataItem[]; // what it takes, from its ioSpecification
  outputs?: DataItem[]; // what it gives, from its ioSpecification
  owner?: string; // potentialOwner / resourceAssignmentExpression (FEEL): who does it
  each?: { list: string; item: string }; // multi-instance over a list of the process data
  called?: string; // callActivity: calledElement, the id of a process
  takes?: DataMove[]; // dataInputAssociation
  gives?: DataMove[]; // dataOutputAssociation
  terminate?: boolean; // end event that ends the whole process
}

export interface BpmnFlow {
  id: string;
  source: string;
  target: string;
  condition?: string; // <conditionExpression> body, if present
}

export interface BpmnProcess {
  id: string;
  name?: string;
  nodes: Map<string, BpmnNode>;
  flows: BpmnFlow[];
  outgoing: Map<string, string[]>; // node id -> outgoing flow ids
  incoming: Map<string, string[]>; // node id -> incoming flow ids
  feel?: boolean; // declared by expressionLanguage or by the language of a condition
  inputs?: DataItem[]; // the process ioSpecification
  outputs?: DataItem[]; // what it gives to a process that calls it
}

export interface StepHandler {
  onServiceTask(node: BpmnNode, vars: Record<string, unknown>): Promise<Record<string, unknown>>;
  onBusinessRuleTask(node: BpmnNode, vars: Record<string, unknown>): Promise<Record<string, unknown>>;
  onUserTask?(node: BpmnNode, vars: Record<string, unknown>): Promise<Record<string, unknown>>;
  onCallActivity?(node: BpmnNode, vars: Record<string, unknown>): Promise<Record<string, unknown>>;
  onStep?(node: BpmnNode, vars: Record<string, unknown>): Promise<void>;
  /** A gateway or a decision needs data that is not known. Resolves to what the token then waits for. */
  onMissingData?(node: BpmnNode, names: string[], vars: Record<string, unknown>): Promise<unknown>;
}

/** A handler that cannot answer yet resolves to waitFor(details); the token then stays at the node. */
const WAIT = Symbol("wait");
export function waitFor(details: unknown): Record<string, unknown> {
  return { [WAIT]: details } as Record<string, unknown>;
}

/** A token that stays at a node until something from outside arrives. */
export interface Waiting {
  nodeId: string;
  /** Data without which the node cannot be done; it is tried again when they are known. */
  missing?: string[];
  /** What the handler gave to waitFor(). */
  details?: unknown;
}

export interface Suspended {
  waiting: Waiting[];
  joins: Record<string, number>; // tokens that have arrived at joins
  visits: Record<string, number>; // how many times each node has been entered
}

export interface ResumeFrom {
  /** The state at suspension, without the waiting tokens that go on now. */
  state: Suspended;
  go: Array<{ nodeId: string; again: boolean }>; // again: the node itself is still to be done
}

export interface BpmnExecutionResult {
  variables: Record<string, unknown>;
  trace: Array<{ nodeId: string; nodeName?: string; type: BpmnNodeType }>;
  /** Set when tokens are waiting; continue with execute(..., resume). */
  suspended?: Suspended;
}

const MAX_STEPS = 10_000;

const asList = (v: unknown): Array<Record<string, unknown>> =>
  (v === undefined || v === "" ? [] : Array.isArray(v) ? v : [v]) as Array<Record<string, unknown>>;

const isFeel = (language: unknown): boolean => /\/FEEL\/?$/i.test(String(language ?? ""));

function lanesOf(p: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  const read = (set: unknown) => {
    for (const s of asList(set)) {
      for (const lane of asList(s["lane"])) {
        for (const ref of asList(lane["flowNodeRef"])) {
          out.set(extractText(ref) ?? "", String(lane["@_name"] ?? ""));
        }
        read(lane["childLaneSet"]); // the innermost lane wins
      }
    }
  };
  read(p["laneSet"]);
  return out;
}

// <potentialOwner><resourceAssignmentExpression><formalExpression>approver</...>
function ownerOf(it: Record<string, unknown>): string | undefined {
  const by = asList(it["potentialOwner"] ?? it["humanPerformer"] ?? it["performer"])[0];
  const e = by && (by["resourceAssignmentExpression"] as Record<string, unknown> | undefined);
  return e ? extractText(e["formalExpression"])?.trim() || undefined : undefined;
}

// <multiInstanceLoopCharacteristics> over a list: the data input it reads is
// named like the process data ("units : array").
function eachOf(it: Record<string, unknown>, id: string): BpmnNode["each"] {
  const m = it["multiInstanceLoopCharacteristics"];
  if (m === undefined) return undefined;
  const loop = (typeof m === "object" && m !== null ? m : {}) as Record<string, unknown>;
  const ref = extractText(loop["loopDataInputRef"]);
  const io = it["ioSpecification"] as Record<string, unknown> | undefined;
  const input = asList(io?.["dataInput"]).find((d) => d["@_id"] === ref);
  const name = (x?: Record<string, unknown>) => String(x?.["@_name"] ?? "").split(/\s+:\s+/)[0].trim();
  const list = name(input);
  if (!list) throw new Error(`Multi-instance task ${id} does not say which list it goes through (loopDataInputRef)`);
  if (loop["@_isSequential"] === "true") throw new Error(`Multi-instance task ${id} is sequential; only parallel instances are supported`);
  return { list, item: name(asList(loop["inputDataItem"])[0]) || `${list}_item` };
}

const plainName = (d: Record<string, unknown>) =>
  String(d["@_name"] ?? d["@_id"] ?? "").split(/\s+:\s+/)[0].trim();

// Data associations point at data by id; process data go by name.
function dataNames(p: Record<string, unknown>, nodes: Array<Record<string, unknown>>): Map<string, string> {
  const out = new Map<string, string>();
  for (const holder of [p, ...nodes]) {
    for (const h of [holder, ...asList(holder["ioSpecification"])]) {
      for (const kind of ["dataInput", "dataOutput", "property", "dataObject"]) {
        for (const d of asList(h[kind])) out.set(String(d["@_id"]), plainName(d));
      }
    }
    for (const loop of asList(holder["multiInstanceLoopCharacteristics"])) {
      for (const d of asList(loop["inputDataItem"])) out.set(String(d["@_id"]), plainName(d));
    }
  }
  for (const r of asList(p["dataObjectReference"])) {
    out.set(String(r["@_id"]), out.get(String(r["@_dataObjectRef"])) ?? plainName(r));
  }
  return out;
}

function movesOf(associations: unknown, names: Map<string, string>, id: string): DataMove[] | undefined {
  const name = (ref: unknown): string => {
    const r = (extractText(ref) ?? "").trim();
    const n = names.get(r);
    if (!n) throw new Error(`A data association of ${id} refers to "${r}", which is not data of the process`);
    return n;
  };
  const out = asList(associations).flatMap((a): DataMove[] => {
    if (a["transformation"] !== undefined) throw new Error(`Data association of ${id}: transformation is not supported, use an assignment`);
    const set = asList(a["assignment"]);
    if (set.length) return set.map((s) => ({ to: name(s["to"]), expr: extractText(s["from"]) ?? "" }));
    return [{ to: name(a["targetRef"]), from: name(asList(a["sourceRef"])[0]) }];
  });
  return out.length ? out : undefined;
}

export function moved(m: DataMove, vars: Record<string, unknown>): unknown {
  return m.expr !== undefined ? expression(m.expr, vars) : vars[m.from as string];
}

/** Names of the data a node finds out. What a called process also takes was known before. */
function foundBy(node: BpmnNode): string[] {
  const names = (node.outputs ?? []).map((o) => o.name);
  if (node.type !== "callActivity") return names;
  const taken = new Set([...(node.inputs ?? []).map((i) => i.name), ...(node.takes ?? []).map((m) => m.from)]);
  return names.map((n) => node.gives?.find((m) => m.from === n)?.to ?? n).filter((n) => !taken.has(n));
}

function extractText(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v === "object") {
    const t = (v as Record<string, unknown>)["#text"];
    if (t !== undefined) return String(t);
  }
  return undefined;
}

export class BpmnWalker {
  /** schemas: gives the JSON Schema an <import> names by its location. */
  parseBpmnXml(xml: string, schemas: SchemaLookup = () => undefined): BpmnProcess[] {
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "@_",
      removeNSPrefix: true,
      preserveOrder: false,
      isArray: (name) =>
        [
          "process",
          "startEvent",
          "endEvent",
          "serviceTask",
          "businessRuleTask",
          "userTask",
          "task",
          "exclusiveGateway",
          "parallelGateway",
          "inclusiveGateway",
          "intermediateCatchEvent",
          "callActivity",
          "sequenceFlow",
        ].includes(name),
    });
    const doc = parser.parse(xml);
    const definitions = doc.definitions || doc.Definitions;
    if (!definitions) {
      throw new Error("Invalid BPMN: no <definitions> element");
    }
    const processes = definitions.process || [];
    const types = itemSchemas(definitions, schemas);
    const feel = isFeel(definitions["@_expressionLanguage"]);
    return processes.map((p: Record<string, unknown>) => this.parseProcess(p, types, feel));
  }

  private parseProcess(
    p: Record<string, unknown>,
    types: Map<string, Record<string, unknown>>,
    feelByDefault: boolean
  ): BpmnProcess {
    let feel = feelByDefault;
    const lanes = lanesOf(p);
    const nodes = new Map<string, BpmnNode>();
    const flows: BpmnFlow[] = [];

    const nodeTypes: Array<[string, BpmnNodeType]> = [
      ["startEvent", "startEvent"],
      ["endEvent", "endEvent"],
      ["serviceTask", "serviceTask"],
      ["businessRuleTask", "businessRuleTask"],
      ["userTask", "userTask"],
      ["task", "task"],
      ["exclusiveGateway", "exclusiveGateway"],
      ["parallelGateway", "parallelGateway"],
      ["inclusiveGateway", "inclusiveGateway"],
      ["intermediateCatchEvent", "intermediateCatchEvent"],
      ["callActivity", "callActivity"],
    ];
    const names = dataNames(p, nodeTypes.flatMap(([key]) => asList(p[key])));

    for (const [key, type] of nodeTypes) {
      const items = (p[key] as Record<string, unknown>[]) || [];
      for (const it of items) {
        const id = (it["@_id"] as string) || "";
        if (!id) continue;
        nodes.set(id, {
          id,
          name: (it["@_name"] as string) || undefined,
          type,
          capability: (it["@_capability"] as string) || undefined,
          decision: (it["@_decision"] as string) || undefined,
          schemaRef: (it["@_schemaRef"] as string) || undefined,
          default: (it["@_default"] as string) || undefined,
          documentation: extractText(it["documentation"]),
          lane: lanes.get(id),
          ...dataOf(it, types),
          owner: ownerOf(it),
          each: eachOf(it, id),
          called: String(it["@_calledElement"] ?? "").replace(/^.*:/, "") || undefined,
          takes: movesOf(it["dataInputAssociation"], names, id),
          gives: movesOf(it["dataOutputAssociation"], names, id),
          terminate: "terminateEventDefinition" in it || undefined,
        });
      }
    }

    const sfs = (p.sequenceFlow as Record<string, unknown>[]) || [];
    for (const sf of sfs) {
      const c = sf["conditionExpression"];
      if (c && typeof c === "object" && isFeel((c as Record<string, unknown>)["@_language"])) feel = true;
      flows.push({
        id: (sf["@_id"] as string) || "",
        source: (sf["@_sourceRef"] as string) || "",
        target: (sf["@_targetRef"] as string) || "",
        condition: extractText(sf["conditionExpression"]),
      });
    }

    const outgoing = new Map<string, string[]>();
    const incoming = new Map<string, string[]>();
    for (const f of flows) {
      const o = outgoing.get(f.source) || [];
      o.push(f.id);
      outgoing.set(f.source, o);
      const i = incoming.get(f.target) || [];
      i.push(f.id);
      incoming.set(f.target, i);
    }

    return {
      id: (p["@_id"] as string) || "",
      name: (p["@_name"] as string) || undefined,
      nodes,
      flows,
      outgoing,
      incoming,
      feel,
      ...dataOf(p, types),
    };
  }

  async execute(
    process: BpmnProcess,
    initialVars: Record<string, unknown>,
    handler: StepHandler,
    resume?: ResumeFrom
  ): Promise<BpmnExecutionResult> {
    const variables: Record<string, unknown> = { ...initialVars };
    const trace: BpmnExecutionResult["trace"] = [];

    // Token worklist. Each token is a node awaiting processing. Processed
    // one at a time; parallel fork/join semantics via join-arrival counts.
    // A token that has to wait for the outside is put aside in `waiting`;
    // the others go on, so parallel tasks are open at the same time.
    const worklist: Array<{ node: BpmnNode; again?: boolean }> = [];
    const waiting: Waiting[] = [...(resume?.state.waiting ?? [])];
    const joinArrivals = new Map<string, number>(Object.entries(resume?.state.joins ?? {}));
    const visits: Record<string, number> = { ...(resume?.state.visits ?? {}) };
    if (resume) {
      for (const g of resume.go) {
        const node = this.nodeOf(process, g.nodeId);
        if (g.again) worklist.push({ node, again: true });
        else worklist.push(...this.followSingle(process, node).map((n) => ({ node: n })));
      }
    } else {
      const start = [...process.nodes.values()].find((n) => n.type === "startEvent");
      if (!start) throw new Error(`No startEvent found in process ${process.id}`);
      worklist.push({ node: start });
    }
    let steps = 0;

    for (;;) {
      worklist.push(...this.openInclusiveJoins(process, worklist.map((t) => t.node.id), waiting, joinArrivals).map((node) => ({ node })));
      const token = worklist.shift();
      if (!token) break;
      if (++steps > MAX_STEPS) {
        throw new Error(
          `Execution step budget (${MAX_STEPS}) exceeded in process ${process.id} — runaway loop?`
        );
      }
      const current = token.node;
      if (!token.again) {
        trace.push({ nodeId: current.id, nodeName: current.name, type: current.type });
        visits[current.id] = (visits[current.id] ?? 0) + 1;
        // What a task finds out is found out anew each time the task is done.
        if (visits[current.id] > 1) for (const name of foundBy(current)) delete variables[name];
        if (handler.onStep) await handler.onStep(current, variables);
      }

      let next: BpmnNode[];
      try {
        switch (current.type) {
          case "serviceTask":
          case "businessRuleTask":
          case "userTask":
          case "intermediateCatchEvent":
          case "callActivity": {
            const out = await this.perform(current, variables, handler);
            if (WAIT in out) {
              waiting.push({ nodeId: current.id, details: (out as Record<symbol, unknown>)[WAIT] });
              continue;
            }
            Object.assign(variables, out);
            next = this.followSingle(process, current);
            break;
          }
          case "startEvent":
          case "task": // abstract task: no execution semantics
            next = this.followSingle(process, current);
            break;
          case "exclusiveGateway":
            next = this.followExclusive(process, current, variables);
            break;
          case "parallelGateway":
            next = this.followParallel(process, current, joinArrivals);
            break;
          case "inclusiveGateway":
            next = this.followInclusive(process, current, variables, joinArrivals);
            break;
          case "endEvent":
            // How the process ended, for whoever called it.
            for (const m of current.takes ?? []) variables[m.to] = moved(m, variables);
            if (current.terminate) {
              worklist.length = 0;
              waiting.length = 0;
              joinArrivals.clear();
            }
            // Token consumed; the process ends once all tokens are gone.
            next = [];
            break;
          default:
            throw new Error(`Node type ${current.type} (id=${current.id}) not supported`);
        }
      } catch (e) {
        if (!(e instanceof MissingData) || !handler.onMissingData) throw e;
        const details = await handler.onMissingData(current, e.names, variables);
        waiting.push({ nodeId: current.id, missing: e.names, details });
        continue;
      }
      worklist.push(...next.map((node) => ({ node })));
    }
    if (waiting.length === 0) return { variables, trace };
    const joins = Object.fromEntries([...joinArrivals].filter(([, n]) => n > 0));
    return { variables, trace, suspended: { waiting, joins, visits } };
  }

  private async perform(
    node: BpmnNode,
    vars: Record<string, unknown>,
    handler: StepHandler
  ): Promise<Record<string, unknown>> {
    if (node.type === "serviceTask") return (await handler.onServiceTask(node, vars)) ?? {};
    if (node.type === "businessRuleTask") return (await handler.onBusinessRuleTask(node, vars)) ?? {};
    // A catch event waits for the host to signal it; nobody is given work.
    if (node.type === "intermediateCatchEvent") return waitFor({});
    if (node.type === "callActivity") {
      if (!handler.onCallActivity) throw new Error(`Call activity ${node.id} encountered but no handler configured`);
      return (await handler.onCallActivity(node, vars)) ?? {};
    }
    if (!handler.onUserTask) {
      throw new Error(`User task ${node.id} encountered but no userTask handler configured`);
    }
    return (await handler.onUserTask(node, vars)) ?? {};
  }

  // A non-gateway node: exactly one outgoing flow (zero = branch ends).
  private followSingle(process: BpmnProcess, node: BpmnNode): BpmnNode[] {
    const outIds = process.outgoing.get(node.id) || [];
    if (outIds.length === 0) return [];
    if (outIds.length > 1) {
      throw new Error(
        `Node ${node.id} has ${outIds.length} outgoing flows; only gateways may branch — insert an exclusive or parallel gateway`
      );
    }
    return [this.targetOf(process, outIds[0])];
  }

  // Exclusive gateway: take the first non-default flow whose condition is
  // true, else the default flow. A converging gateway (<=1 outgoing) passes
  // the token straight through.
  private followExclusive(
    process: BpmnProcess,
    node: BpmnNode,
    vars: Record<string, unknown>
  ): BpmnNode[] {
    const outIds = process.outgoing.get(node.id) || [];
    if (outIds.length === 0) return [];
    if (outIds.length === 1) return [this.targetOf(process, outIds[0])];

    const flows = outIds
      .map((id) => process.flows.find((f) => f.id === id))
      .filter((f): f is BpmnFlow => !!f);

    for (const f of flows) {
      if (f.id === node.default) continue;
      if (this.holds(process, f, vars)) {
        return [this.nodeOf(process, f.target)];
      }
    }
    if (node.default) {
      const def = flows.find((f) => f.id === node.default);
      if (def) return [this.nodeOf(process, def.target)];
    }
    throw new Error(
      `Exclusive gateway ${node.id}: no outgoing condition matched and no default flow is set`
    );
  }

  private holds(process: BpmnProcess, f: BpmnFlow, vars: Record<string, unknown>): boolean {
    return process.feel ? feelCondition(f.condition, vars) : evaluateCondition(f.condition, vars);
  }

  // Inclusive gateway: a fork takes every flow whose condition holds, or the
  // default flow if none does; a join collects tokens (openInclusiveJoins).
  private followInclusive(
    process: BpmnProcess,
    node: BpmnNode,
    vars: Record<string, unknown>,
    joinArrivals: Map<string, number>
  ): BpmnNode[] {
    const outIds = process.outgoing.get(node.id) || [];
    if ((process.incoming.get(node.id) || []).length > 1) {
      if (outIds.length > 1) {
        throw new Error(`Inclusive gateway ${node.id} both joins and forks; use two gateways`);
      }
      joinArrivals.set(node.id, (joinArrivals.get(node.id) || 0) + 1);
      return [];
    }
    const flows = outIds
      .map((id) => process.flows.find((f) => f.id === id))
      .filter((f): f is BpmnFlow => !!f);
    const on = flows.filter((f) => f.id !== node.default && this.holds(process, f, vars));
    if (on.length === 0) {
      const def = flows.find((f) => f.id === node.default);
      if (!def) {
        throw new Error(
          `Inclusive gateway ${node.id}: no outgoing condition matched and no default flow is set`
        );
      }
      on.push(def);
    }
    return on.map((f) => this.nodeOf(process, f.target));
  }

  // An inclusive join goes on when no other token can still reach it.
  private openInclusiveJoins(
    process: BpmnProcess,
    active: string[],
    waiting: Waiting[],
    joinArrivals: Map<string, number>
  ): BpmnNode[] {
    const next: BpmnNode[] = [];
    for (const [id, n] of joinArrivals) {
      if (n === 0 || process.nodes.get(id)?.type !== "inclusiveGateway") continue;
      const others = [
        ...active,
        ...waiting.map((w) => w.nodeId),
        ...[...joinArrivals].filter(([o, m]) => o !== id && m > 0).map(([o]) => o),
        ...next.map((x) => x.id),
      ];
      if (others.some((o) => this.reaches(process, o, id))) continue;
      joinArrivals.set(id, 0);
      next.push(...(process.outgoing.get(id) || []).map((f) => this.targetOf(process, f)));
    }
    return next;
  }

  private reaches(process: BpmnProcess, from: string, to: string): boolean {
    if (from === to) return true;
    const seen = new Set<string>([from]);
    const todo = [from];
    while (todo.length) {
      for (const f of process.outgoing.get(todo.pop() as string) || []) {
        const t = process.flows.find((x) => x.id === f)?.target;
        if (t === to) return true;
        if (t && !seen.has(t)) {
          seen.add(t);
          todo.push(t);
        }
      }
    }
    return false;
  }

  // Parallel gateway: join (wait until every incoming flow has delivered a
  // token) then fork (emit a token on every outgoing flow). Handles pure
  // fork (1 in), pure join (1 out) and combined gateways uniformly.
  private followParallel(
    process: BpmnProcess,
    node: BpmnNode,
    joinArrivals: Map<string, number>
  ): BpmnNode[] {
    const inCount = (process.incoming.get(node.id) || []).length;
    if (inCount > 1) {
      const seen = (joinArrivals.get(node.id) || 0) + 1;
      if (seen < inCount) {
        joinArrivals.set(node.id, seen);
        return []; // token waits at the join
      }
      joinArrivals.set(node.id, 0); // all branches in; reset for re-entry
    }
    const outIds = process.outgoing.get(node.id) || [];
    return outIds.map((id) => this.targetOf(process, id));
  }

  private targetOf(process: BpmnProcess, flowId: string): BpmnNode {
    const flow = process.flows.find((f) => f.id === flowId);
    if (!flow) throw new Error(`Sequence flow ${flowId} not found`);
    return this.nodeOf(process, flow.target);
  }

  private nodeOf(process: BpmnProcess, nodeId: string): BpmnNode {
    const n = process.nodes.get(nodeId);
    if (!n) throw new Error(`Flow target ${nodeId} not found`);
    return n;
  }
}
