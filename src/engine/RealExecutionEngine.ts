// RealExecutionEngine — the v0.1 reference execution engine.
//
// Implements the legacy IExecutionEngine surface (executeProcessOnce,
// evaluateDecision) for backwards compatibility, plus the session-based
// surface used by the UAPF-IP start-session endpoint.
//
// Composition:
//   - BpmnWalker      walks BPMN structure
//   - DmnTableEvaluator evaluates DMN tables
//   - HostClient      invokes host capabilities back over HTTP
//   - SessionManager  tracks session state
//   - AuditEmitter    emits CloudEvents audit records

import * as crypto from "crypto";
import {
  IExecutionEngine,
  ExecuteProcessRequest,
  ExecuteProcessResult,
  EvaluateDecisionRequest,
  EvaluateDecisionResult,
} from "./ExecutionEngine";
import { IUapfRegistry, PackageSummary } from "../registry/IUapfRegistry";
import { BpmnWalker, BpmnNode, BpmnProcess, ResumeFrom, StepHandler, waitFor } from "./BpmnWalker";
import { DataItem, problems, schemaOf } from "./DataContract";
import { decide, expression, known } from "./Feel";
import { bindingOf, Target, targetsOf } from "./ResourceMapping";
import { DmnTableEvaluator } from "./DmnTableEvaluator";
import { HostClient } from "./HostClient";
import { SessionManager, AuditEmitter, HOST_TOKEN } from "./SessionManager";
import {
  StartSessionRequest,
  StartSessionResponse,
  HostManifest,
  CapabilityRef,
  OpenItem,
  SessionRecord,
  SignalRequest,
  parseCapabilityRef,
  formatCapabilityRef,
} from "../types/uapf-ip";

type Vars = Record<string, unknown>;

/** A signal that cannot be taken; the session stays as it was. */
export class SignalError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

const isTaskAssign = (c?: CapabilityRef) => c?.namespace === "task" && c.operation === "assign";

export class RealExecutionEngine implements IExecutionEngine {
  private readonly walker = new BpmnWalker();
  private readonly dmn = new DmnTableEvaluator();
  private readonly turns = new Map<string, Promise<unknown>>();

  constructor(
    private readonly registry: IUapfRegistry,
    private readonly sessions: SessionManager,
    private readonly audit: AuditEmitter
  ) {}

  // --- Legacy synchronous surface --------------------------------------

  async executeProcessOnce(req: ExecuteProcessRequest): Promise<ExecuteProcessResult> {
    const pkg = await this.registry.getPackage(req.packageId);
    if (!pkg) throw new Error(`Unknown packageId: ${req.packageId}`);

    // Without a host manifest we can't run anything that needs capabilities.
    // For backwards compatibility we return a structured "skeleton" result
    // pointing to the new start-session endpoint.
    return {
      packageId: pkg.packageId,
      processId: req.processId,
      mode: this.registry.mode(),
      applicationId: `legacy-${Date.now()}`,
      status: "use-start-session",
      outputs: {
        message:
          "Legacy /uapf/execute-process is a no-op without a host manifest. Use POST /uapf/start-session with a hostManifest payload.",
        input: req.input,
      },
      explanations: [
        { message: "Use POST /uapf/start-session for real execution." },
      ],
      artifactRefs: pkg.artifacts,
    };
  }

  async evaluateDecision(req: EvaluateDecisionRequest): Promise<EvaluateDecisionResult> {
    const pkg = await this.registry.getPackage(req.packageId);
    if (!pkg) throw new Error(`Unknown packageId: ${req.packageId}`);

    const dmnDoc = await this.registry.getArtifact(pkg.packageId, "dmn", req.decisionId);
    if (!dmnDoc) {
      throw new Error(`DMN artifact for decision ${req.decisionId} not found`);
    }
    const xml = dmnDoc.content.toString("utf-8");
    const tables = this.dmn.parseDmnXml(xml);
    const table =
      tables.find((t) => t.decisionId === req.decisionId) ??
      tables.find((t) => t.decisionName === req.decisionId) ??
      tables[0];
    if (!table) throw new Error(`No decision table found in DMN for ${req.decisionId}`);

    const result = this.dmn.evaluate(table, (req.input ?? {}) as Record<string, unknown>);

    return {
      packageId: pkg.packageId,
      decisionId: req.decisionId,
      mode: this.registry.mode(),
      outputs: result.result as Record<string, unknown>,
      explanations: [
        { rulesFired: result.rulesFired, message: result.explanation },
      ],
      artifactRefs: pkg.artifacts,
    };
  }

  // --- New session-based surface ---------------------------------------

  async startSession(req: StartSessionRequest): Promise<StartSessionResponse> {
    const pkg = await this.registry.getPackage(req.packageId);
    if (!pkg) throw new Error(`Unknown packageId: ${req.packageId}`);

    // Resolve capability needs from package manifest
    const needs = this.extractCapabilityNeeds(pkg as unknown as Record<string, unknown>);
    const bindings = this.matchCapabilities(needs, req.hostManifest);

    // G7: resolve guardrails. The package ships them under resources/guardrails.*
    // (parsed by the loader into pkg.guardrails). guardrailsRef MAY point at them
    // via a package:// URI; if it does, it must reference THIS package's file.
    const guardrails = this.resolveGuardrails(pkg, req.guardrailsRef);
    const guardrailsHash = guardrails
      ? crypto
          .createHash("sha256")
          .update(JSON.stringify(guardrails))
          .digest("hex")
      : undefined;

    const session = this.sessions.create({
      packageId: pkg.packageId,
      packageVersion: req.packageVersion,
      processId: req.processId,
      input: req.input,
      hostManifest: req.hostManifest,
      capabilityBindings: bindings,
      guardrails,
    });

    this.audit.emit({
      sessionId: session.sessionId,
      packageId: pkg.packageId,
      packageVersion: req.packageVersion,
      type: "dev.uapf.session.created",
      data: {
        processId: req.processId,
        hostDid: req.hostManifest.hostDid,
        guardrailsApplied: !!guardrails,
        capabilityBindings: Object.fromEntries(
          Object.entries(bindings).map(([k, v]) => [k, formatCapabilityRef(v)])
        ),
      },
      guardrailsHash,
      profile: req.hostManifest.profiles?.[0],
    });

    this.sessions.setState(session.sessionId, "active");

    const vars = (req.input ?? {}) as Vars;
    let proc: BpmnProcess;
    try {
      proc = await this.loadProcess(pkg, req.processId);
      const wrong = problems(allData(proc), vars, false);
      if (wrong.length) throw new Error(`Input: ${wrong.join("; ")}`);
    } catch (err) {
      this.sessions.fail(session.sessionId, err instanceof Error ? err.message : String(err));
      throw err;
    }
    return this.drive(session, pkg, proc, vars);
  }

  /** A work item is done, or an event a catch event waits for has happened. */
  async signal(sessionId: string, req: SignalRequest): Promise<StartSessionResponse> {
    // One signal at a time for each session.
    const before = this.turns.get(sessionId) ?? Promise.resolve();
    const turn = before.catch(() => undefined).then(() => this.takeSignal(sessionId, req));
    this.turns.set(sessionId, turn);
    try {
      return await turn;
    } finally {
      if (this.turns.get(sessionId) === turn) this.turns.delete(sessionId);
    }
  }

  private async takeSignal(sessionId: string, req: SignalRequest): Promise<StartSessionResponse> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SignalError(404, "session-not-found", `Unknown session: ${sessionId}`);
    const at = session.suspension;
    const done = req.taskInstanceId !== undefined && session.auditChain.some(
      (e) => e.type === "dev.uapf.task.completed" && (e.data as Vars)?.taskInstanceId === req.taskInstanceId
    );
    if (done) throw new SignalError(409, "task-already-completed", `${req.taskInstanceId} is already completed`);
    if (session.state !== "suspended" || !at) {
      throw new SignalError(409, "session-not-suspended", `Session is in state '${session.state}'`);
    }
    const mine = (o: OpenItem, nodeId: string) =>
      req.taskInstanceId !== undefined
        ? o.taskInstanceId === req.taskInstanceId
        : o.taskInstanceId === undefined && nodeId === req.stepId;
    const entry = at.waiting.find((w) => w.open.some((o) => !o.result && mine(o, w.nodeId)));
    const open = entry?.open.find((o) => !o.result && mine(o, entry.nodeId));
    if (!entry || !open) {
      throw new SignalError(404, "task-not-found", `The session does not wait for ${req.taskInstanceId ?? req.stepId ?? "this"}`);
    }

    const pkg = await this.registry.getPackage(session.packageId);
    if (!pkg) throw new SignalError(409, "package-not-available", `Unknown packageId: ${session.packageId}`);
    const proc = await this.loadProcess(pkg, session.processId);
    const node = proc.nodes.get(entry.nodeId);
    if (!node) throw new SignalError(409, "package-changed", `${entry.nodeId} is not in the process any more`);

    const declared = allData(proc);
    const wanted: DataItem[] = entry.missing
      ? declared.filter((d) => entry.missing?.includes(d.name)).map((d) => ({ ...d, required: true }))
      : node.outputs ?? [];
    const result = req.result ?? {};
    if (typeof result !== "object" || Array.isArray(result)) {
      throw new SignalError(400, "invalid-result", "result has to be an object");
    }
    const wrong = problems(wanted, result, true);
    if (wrong.length) throw new SignalError(400, "invalid-result", wrong.join("; "));
    // In a process that declares its data a task gives what it declares and nothing else.
    const accepted: Vars = declared.length
      ? Object.fromEntries(wanted.filter((d) => known(result[d.name])).map((d) => [d.name, result[d.name]]))
      : result;

    open.result = accepted;
    this.audit.emit({
      sessionId,
      packageId: pkg.packageId,
      packageVersion: session.packageVersion,
      stepId: entry.nodeId,
      type: open.taskInstanceId === undefined ? "dev.uapf.event.received" : "dev.uapf.task.completed",
      data: {
        taskInstanceId: open.taskInstanceId,
        item: open.item,
        result,
        completedBy: req.completedBy,
        completedAt: req.completedAt,
      },
    });
    if (entry.open.some((o) => !o.result)) {
      this.sessions.suspend(sessionId, at);
      return { sessionId, state: "suspended", output: at.variables };
    }
    const variables = { ...at.variables, ...agreed(entry.open.map((o) => o.result ?? {})) };
    const go: ResumeFrom["go"] = [{ nodeId: entry.nodeId, again: !!entry.missing }];
    const waiting = at.waiting.filter((w) => {
      if (w === entry) return false;
      if (!w.missing?.every((n) => known(variables[n]))) return true;
      go.push({ nodeId: w.nodeId, again: true }); // it waited for the same data
      return false;
    });
    this.sessions.wake(sessionId);
    return this.drive(session, pkg, proc, variables, {
      state: {
        waiting: waiting.map((w) => ({ nodeId: w.nodeId, missing: w.missing, details: w.open })),
        joins: at.joins,
        visits: at.visits,
      },
      go,
    });
  }

  /** processId: the name of the BPMN file or the id of the process inside it. */
  private async loadProcess(pkg: PackageSummary, processId: string): Promise<BpmnProcess> {
    const files = (pkg.artifacts ?? []).filter((a) => a.kind === "bpmn").map((a) => a.id);
    for (const id of [processId, ...files]) {
      const doc = id && (await this.registry.getArtifact(pkg.packageId, "bpmn", id));
      if (!doc) continue;
      const processes = this.walker.parseBpmnXml(doc.content.toString("utf-8"), (location) =>
        // Locations are relative to the BPMN file: "../resources/x.schema.json".
        pkg.schemas?.[location.replace(/^(\.{1,2}\/)+/, "")]
      );
      const found = processes.find((p) => p.id === processId) ?? (id === processId ? processes[0] : undefined);
      if (found) return found;
    }
    throw new Error(`BPMN artifact for process ${processId} not found`);
  }

  /** Walk until the process ends or everything waits for the host. */
  private async drive(
    session: SessionRecord,
    pkg: PackageSummary,
    proc: BpmnProcess,
    vars: Vars,
    resume?: ResumeFrom
  ): Promise<StartSessionResponse> {
    const { sessionId } = session;
    const emit = (type: string, stepId: string | undefined, data: unknown) =>
      this.audit.emit({
        sessionId,
        packageId: pkg.packageId,
        packageVersion: session.packageVersion,
        stepId,
        type,
        data,
      });
    try {
      const r = await this.walker.execute(proc, vars, this.handlerFor(session, pkg, proc, resume, emit), resume);
      // The host may have aborted the session while a capability was running.
      if (this.sessions.get(sessionId)?.state === "aborted") return { sessionId, state: "aborted" };
      if (r.suspended) {
        this.sessions.suspend(sessionId, {
          waiting: r.suspended.waiting.map((w) => ({
            nodeId: w.nodeId,
            missing: w.missing,
            open: Array.isArray(w.details) ? (w.details as OpenItem[]) : [{}],
          })),
          joins: r.suspended.joins,
          visits: r.suspended.visits,
          variables: r.variables,
        });
        emit("dev.uapf.session.suspended", undefined, { waitingFor: r.suspended.waiting.map((w) => w.nodeId) });
        return { sessionId, state: "suspended", output: r.variables };
      }
      this.sessions.complete(sessionId, r.variables);
      emit("dev.uapf.session.completed", undefined, { variables: r.variables, trace: r.trace });
      return { sessionId, state: "completed", output: r.variables };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sessions.fail(sessionId, msg);
      emit("dev.uapf.session.failed", undefined, { error: msg });
      throw err;
    }
  }

  private handlerFor(
    session: SessionRecord,
    pkg: PackageSummary,
    proc: BpmnProcess,
    resume: ResumeFrom | undefined,
    emit: (type: string, stepId: string | undefined, data: unknown) => void
  ): StepHandler {
    const hostClient = new HostClient({
      hostBaseUrl: session.hostManifest.hostBaseUrl,
      authToken: HOST_TOKEN(),
    });
    const bound = Object.values(session.capabilityBindings);
    const invoke = async (node: BpmnNode, capability: CapabilityRef, input: unknown) => {
      // "Runtimes MUST NOT request capability invocations outside the bound
      // capability set." A package that declares nothing is from before UAPF-IP.
      const allowed =
        bound.length === 0 ||
        bound.some((c) => c.namespace === capability.namespace && c.operation === capability.operation && c.version >= capability.version);
      if (!allowed) {
        throw new Error(
          `${node.id} needs ${formatCapabilityRef(capability)}, which the package does not declare in requires_capabilities`
        );
      }
      return hostClient.invoke({
        sessionId: session.sessionId,
        stepId: node.id,
        capability,
        input,
        guardrails: session.guardrails,
        schemaRef: node.schemaRef,
      });
    };
    const merged = (cap: CapabilityRef, output: unknown): Vars =>
      output && typeof output === "object" ? (output as Vars) : { [`${cap.namespace}_${cap.operation}_result`]: output };

    const assign = async (
      node: BpmnNode,
      to: { role: string; name?: string; wanted: DataItem[]; item?: unknown },
      vars: Vars
    ): Promise<OpenItem> => {
      const { output } = await invoke(node, { namespace: "task", operation: "assign", version: 1 }, {
        role: to.role,
        payload: {
          processId: proc.id,
          name: to.name ?? node.name,
          description: node.documentation,
          ...(to.item !== undefined ? { item: to.item } : {}),
          data: vars,
          result: schemaOf(to.wanted), // JSON Schema of the result the signal has to bring
        },
        ...(session.guardrails ? { guardrails: session.guardrails } : {}),
      });
      const { taskInstanceId, assignee } = (output ?? {}) as { taskInstanceId?: unknown; assignee?: unknown };
      if (typeof taskInstanceId !== "string" || !taskInstanceId) {
        throw new Error(`task.assign@1 for ${node.id}: the host gave no taskInstanceId`);
      }
      emit("dev.uapf.task.assigned", node.id, {
        taskInstanceId,
        role: to.role,
        assignee,
        name: to.name ?? node.name,
        item: to.item,
      });
      return { taskInstanceId, ...(to.item !== undefined ? { item: to.item } : {}) };
    };

    // Who does it: BPMN's own assignment if there is one, else the mapping.
    const roleOf = (node: BpmnNode, target: Target | undefined, vars: Vars): string => {
      if (node.owner) {
        const v = expression(node.owner, vars);
        if (typeof v !== "string" || !v) throw new Error(`${node.id}: "${node.owner}" does not name one role`);
        return v;
      }
      const role = target?.id ?? node.lane;
      if (!role) throw new Error(`${node.id} has nobody to do it (no potentialOwner, mapping or lane)`);
      return role;
    };

    // Whoever works in the lane of the node. A system cannot answer, and a lane
    // of people chosen by a decision has no role of its own: then the one
    // chosen, or else the first fixed role of the package.
    const askWhom = (node: BpmnNode, vars: Vars): string => {
      const nodes = [...proc.nodes.values()];
      const chosen = (t: Target): BpmnNode[] => {
        const work = nodes.filter((n) => bindingOf(pkg.mappings, n.id)?.target?.id === t.id);
        return work.every((n) => n.owner) ? work : [];
      };
      const targets = targetsOf(pkg.mappings);
      const lane = node.lane ? targets.find((t) => t.name === node.lane) : undefined;
      if (lane?.type === "human_role" && !chosen(lane).length) return lane.id;
      if (node.lane && !lane) return node.lane;
      for (const n of lane ? chosen(lane) : []) {
        const role = !n.each && n.owner ? vars[n.owner] : undefined;
        if (typeof role === "string" && role) return role;
      }
      const fixed = targets.find((t) => t.type === "human_role" && !chosen(t).length);
      if (!fixed) throw new Error(`${node.id}: there is nobody to ask`);
      return fixed.id;
    };

    const asked = new Set((resume?.state.waiting ?? []).flatMap((w) => w.missing ?? []));

    const handler: StepHandler = {
      onStep: async (node) => emit("dev.uapf.step.entered", node.id, { nodeName: node.name, nodeType: node.type }),

      onServiceTask: async (node, vars) => {
        const ref = node.capability ?? bindingOf(pkg.mappings, node.id)?.capability;
        if (!ref) {
          throw new Error(
            `Service task ${node.id} has no capability (uapf:capability or requiredCapabilities in resources/mappings)`
          );
        }
        const cap = parseCapabilityRef(ref);
        // A system without an interface of its own gets its work the way people do.
        if (isTaskAssign(cap)) return handler.onUserTask!(node, vars);
        emit("dev.uapf.capability.invoking", node.id, { capability: formatCapabilityRef(cap), nodeName: node.name });
        const { output } = await invoke(node, cap, vars);
        emit("dev.uapf.capability.invoked", node.id, { capability: formatCapabilityRef(cap), output });
        return merged(cap, output);
      },

      onBusinessRuleTask: async (node, vars) => {
        if (!node.decision) {
          throw new Error(`Business rule task ${node.id} has no uapf:decision binding`);
        }
        const dmnDoc = await this.registry.getArtifact(pkg.packageId, "dmn", node.decision);
        if (!dmnDoc) {
          throw new Error(`DMN artifact for decision ${node.decision} not found`);
        }
        const tables = this.dmn.parseDmnXml(dmnDoc.content.toString("utf-8"));
        const table =
          tables.find((t) => t.decisionId === node.decision) ??
          tables.find((t) => t.decisionName === node.decision) ??
          tables[0];
        if (!table) throw new Error(`No decision table for ${node.decision}`);
        const { result, rulesFired } = proc.feel
          ? (({ output, rulesFired: fired }) => ({ result: output as unknown, rulesFired: fired }))(decide(table, vars))
          : this.dmn.evaluate(table, vars);
        emit("dev.uapf.decision.evaluated", node.id, { decisionId: node.decision, result, rulesFired });
        return (result ?? {}) as Vars;
      },

      onUserTask: async (node, vars) => {
        // The host owns the work item. With task.assign@1 it answers with a
        // taskInstanceId and signals when the item is done; the token waits.
        const binding = bindingOf(pkg.mappings, node.id);
        const ref = node.capability ?? binding?.capability;
        const cap: CapabilityRef = ref
          ? parseCapabilityRef(ref)
          : { namespace: "task", operation: bound.some(isTaskAssign) ? "assign" : "request", version: 1 };

        if (isTaskAssign(cap)) {
          const wanted = node.outputs ?? [];
          if (!node.each) return waitFor([await assign(node, { role: roleOf(node, binding?.target, vars), wanted }, vars)]);
          const list = expression(node.each.list, vars);
          if (!Array.isArray(list)) throw new Error(`${node.id}: ${node.each.list} is not a list`);
          const open: OpenItem[] = [];
          for (const item of list) {
            const role = roleOf(node, binding?.target, { ...vars, [node.each.item]: item });
            open.push(await assign(node, { role, wanted, item }, vars));
          }
          return open.length ? waitFor(open) : {};
        }

        // task.request@1: the host answers at once (engine 1.1.0 and before).
        emit("dev.uapf.usertask.dispatched", node.id, { capability: formatCapabilityRef(cap), nodeName: node.name });
        const { output } = await invoke(node, cap, vars);
        emit("dev.uapf.usertask.completed", node.id, { capability: formatCapabilityRef(cap), output });
        return merged(cap, output);
      },

      // Data the host did not give at the start and no task has found out yet:
      // somebody is asked, and the gateway or decision is tried again.
      onMissingData: async (node, names, vars) => {
        const wanted = allData(proc)
          .filter((d) => names.includes(d.name))
          .map((d) => ({ ...d, required: true }));
        const unknown = names.filter((n) => !wanted.some((d) => d.name === n));
        if (unknown.length) throw new Error(`${node.id} needs ${unknown.join(", ")}, which nothing in the process gives`);
        const ask = wanted.filter((d) => !asked.has(d.name));
        ask.forEach((d) => asked.add(d.name));
        if (!ask.length) return [];
        const name = ask.map((d) => (typeof d.schema.title === "string" ? d.schema.title : d.name)).join("; ");
        return [await assign(node, { role: askWhom(node, vars), name, wanted: ask }, vars)];
      },
    };
    return handler;
  }

  // --- Helpers ---------------------------------------------------------

  // G7: resolve the guardrails snapshot for a session.
  //
  // The loader parses resources/guardrails.{yaml,yml,json} into pkg.guardrails.
  // A start-session request MAY also pass guardrailsRef as a package:// URI;
  // per the UAPF-IP REST binding that URI references a file *inside the same
  // package*, so it is validated for consistency but the parsed file is the
  // source of truth. A guardrailsRef pointing at a different package is
  // rejected — a session must not run under another package's policy.
  private resolveGuardrails(
    pkg: PackageSummary,
    guardrailsRef?: string
  ): Record<string, unknown> | undefined {
    if (guardrailsRef && guardrailsRef.startsWith("package://")) {
      // package://<id>@<version>/resources/guardrails.yaml
      const body = guardrailsRef.slice("package://".length);
      const refId = body.split("/")[0].split("@")[0];
      if (refId && refId !== pkg.packageId) {
        throw new Error(
          `guardrailsRef points at package '${refId}' but the session package ` +
            `is '${pkg.packageId}'. Cross-package guardrails are not permitted.`
        );
      }
    }
    // pkg.guardrails is the parsed resources/guardrails.* file (or undefined).
    return pkg.guardrails;
  }

  private extractCapabilityNeeds(pkg: Record<string, unknown>): CapabilityRef[] {
    // Capability needs may live on the package record under different keys
    // depending on registry implementation. We accept either:
    //   pkg.requiresCapabilities = ["task.assign@1+", "ai.classify@1+"]
    //   pkg.manifest.requires_capabilities = [...]
    const candidates =
      (pkg.requiresCapabilities as string[]) ||
      ((pkg.manifest as Record<string, unknown> | undefined)?.requires_capabilities as string[]) ||
      [];
    return candidates.map((c) => parseCapabilityRef(c));
  }

  private matchCapabilities(
    needs: CapabilityRef[],
    host: HostManifest
  ): Record<string, CapabilityRef> {
    const bindings: Record<string, CapabilityRef> = {};
    for (const need of needs) {
      const key = formatCapabilityRef(need);
      const offer = host.capabilities.find(
        (c) =>
          c.namespace === need.namespace &&
          c.operation === need.operation &&
          c.version >= need.version
      );
      if (!offer) {
        throw new Error(
          `Host does not provide required capability: ${key} (host capabilities: ${host.capabilities.map((c) => formatCapabilityRef(c)).join(", ") || "none"})`
        );
      }
      bindings[key] = offer;
    }
    return bindings;
  }
}

/**
 * What several people doing the same task found out. Where they differ the
 * value is not known, and the process asks for it if it needs it; taking the
 * last answer would hide the disagreement.
 */
function agreed(results: Vars[]): Vars {
  if (results.length < 2) return results[0] ?? {};
  const same = (n: string) => new Set(results.map((r) => JSON.stringify(r[n]))).size === 1;
  return Object.fromEntries(Object.entries(results[0]).filter(([n]) => same(n)));
}

/** Everything the process declares that somebody can find out: its inputs and what its tasks give. */
function allData(proc: BpmnProcess): DataItem[] {
  const out = new Map<string, DataItem>();
  for (const n of proc.nodes.values()) {
    for (const o of n.outputs ?? []) if (n.type !== "businessRuleTask" || o.item) out.set(o.name, o);
  }
  for (const i of proc.inputs ?? []) out.set(i.name, i);
  return [...out.values()];
}
