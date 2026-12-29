// Who or what does a BPMN task: resources/mappings.yaml (kind uapf.resources.mapping).

export interface Target {
  id: string;
  type?: string;
  name?: string;
  capabilities?: string[];
}

export interface TaskBinding {
  target?: Target;
  mode?: string;
  /** The one capability the task is done with, if the mapping says so. */
  capability?: string;
}

interface Mapping {
  targets?: Target[];
  bindings?: Array<{
    source?: { type?: string; ref?: string };
    targetId?: string;
    mode?: string;
    requiredCapabilities?: string[];
  }>;
}

const CAPABILITY = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*\.[a-z][a-z0-9-]*@\d+\+?$/;

export function targetsOf(mapping: unknown): Target[] {
  const t = (mapping as Mapping | undefined)?.targets;
  return Array.isArray(t) ? t : [];
}

export function bindingOf(mapping: unknown, taskId: string): TaskBinding | undefined {
  const bindings = (mapping as Mapping | undefined)?.bindings;
  const b = Array.isArray(bindings) ? bindings.find((x) => x?.source?.ref === taskId) : undefined;
  if (!b) return undefined;
  const target = targetsOf(mapping).find((t) => t.id === b.targetId);
  // The binding is more exact than its target. Names that are not UAPF-IP
  // capabilities ("finance.review") say what a target can do, not how to call it.
  const callable = (l?: string[]) => (Array.isArray(l) ? l.filter((c) => CAPABILITY.test(c)) : []);
  const own = callable(b.requiredCapabilities);
  const caps = own.length ? own : callable(target?.capabilities);
  return { target, mode: b.mode, capability: caps.length === 1 ? caps[0] : undefined };
}
