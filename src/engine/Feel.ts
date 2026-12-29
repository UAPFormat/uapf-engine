// FEEL for processes that declare it: expressionLanguage of <definitions> or
// language of a <conditionExpression> ending in "/FEEL/".
//
// Two rules keep such a process honest:
// - a value that is not known is never read as "no": MissingData names it;
// - an expression that gives neither true nor false is an error.
//
// An expression can ask whether a value is known: "x != null and x = 1". Then
// it has an answer for the case that x is not known, and nobody is asked.

import { evaluate, unaryTest } from "feelin";
import type { DmnDecisionTable } from "./DmnTableEvaluator";

export class MissingData extends Error {
  constructor(public readonly names: string[]) {
    super(`Data not known: ${names.join(", ")}`);
  }
}

type Vars = Record<string, unknown>;

const FUNCTIONS =
  /\b(list contains|string length|starts with|ends with|upper case|lower case|date and time|day of week|contains|matches|count|min|max|sum|not|floor|ceiling|abs|date|time|duration|number|string|is)\s*\(/g;
const RESERVED = new Set([
  "and", "or", "true", "false", "null", "in", "between", "if", "then", "else",
  "return", "for", "some", "every", "satisfies", "not", "instance", "of",
]);

export const known = (v: unknown): boolean => v !== undefined && v !== null;

const value = (r: unknown): unknown =>
  r && typeof r === "object" && "value" in r && "warnings" in r
    ? (r as { value: unknown }).value
    : r;

const noText = (expr: string) => expr.replace(/"(?:[^"\\]|\\.)*"/g, '""');

/** The variables an expression reads. */
export function variablesOf(expr: string): string[] {
  const names = noText(expr).replace(FUNCTIONS, "(").match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? [];
  return [...new Set(names)].filter((n) => !RESERVED.has(n));
}

const testsForNull = (expr: string, name: string): boolean =>
  new RegExp(`(?<![\\p{L}\\p{N}_.])${name}\\s*!?=\\s*null\\b`, "u").test(noText(expr));

/** The variables an expression needs and does not have. */
function missingIn(expr: string, vars: Vars): string[] {
  return variablesOf(expr).filter((n) => !known(vars[n]) && !testsForNull(expr, n));
}

/** For feelin a variable that is not there is not the same as null. */
function withNulls(expr: string, vars: Vars): Record<string, any> {
  return { ...Object.fromEntries(variablesOf(expr).map((n) => [n, null])), ...vars };
}

/** "a = 1 and b = 2" -> its parts; quotes, brackets and "between x and y" are respected. */
function conjuncts(expr: string): string[] {
  if (/\bbetween\b|\bor\b(?![^(]*\))/.test(noText(expr))) return [expr];
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (depth === 0 && expr.startsWith(" and ", i)) {
      parts.push(expr.slice(from, i));
      from = i + 5;
      i += 4;
    }
  }
  parts.push(expr.slice(from));
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Any FEEL expression; throws MissingData if it reads something not known. */
export function expression(expr: string, vars: Vars): unknown {
  const missing = missingIn(expr, vars);
  if (missing.length) throw new MissingData(missing);
  return value(evaluate(expr, withNulls(expr, vars)));
}

/** True or false; throws MissingData if that depends on something not known. */
export function condition(expr: string | undefined, vars: Vars): boolean {
  if (expr === undefined || !expr.trim()) return true;
  let open: string | undefined;
  for (const part of conjuncts(expr.trim())) {
    const [missing] = missingIn(part, vars);
    if (missing) {
      open ??= missing;
      continue;
    }
    const r = value(evaluate(part, withNulls(part, vars)));
    if (typeof r !== "boolean") {
      throw new Error(`The condition does not give true or false: ${part}`);
    }
    if (!r) return false;
  }
  if (open) throw new MissingData([open]);
  return true;
}

/** A decision table. Rows are read in order; a value is needed only when the result depends on it. */
export function decide(
  table: DmnDecisionTable,
  vars: Vars
): { output: Vars; rulesFired: string[] } {
  if (!["FIRST", "COLLECT", "UNIQUE", "ANY"].includes(table.hitPolicy) || table.aggregation) {
    throw new Error(
      `Hit policy ${table.hitPolicy}${table.aggregation ? ` ${table.aggregation}` : ""} is not supported in a FEEL process (${table.decisionId})`
    );
  }
  const many = table.hitPolicy === "COLLECT";
  const fired: typeof table.rules = [];
  for (const rule of table.rules) {
    let open: string | undefined;
    let hit = true;
    for (let i = 0; i < table.inputs.length && hit; i++) {
      const cell = String(rule.inputEntries[i]?.text ?? "").trim();
      if (cell === "-" || cell === "") continue;
      const name = String(table.inputs[i].expression).trim();
      const missing = variablesOf(name).find((n) => !known(vars[n]));
      if (missing) {
        open ??= missing;
        continue;
      }
      const v = value(evaluate(name, vars as Record<string, any>));
      const r = value(unaryTest(cell, { ...vars, "?": v } as Record<string, any>));
      if (typeof r !== "boolean") {
        throw new Error(`Cannot read the cell "${cell}" of ${table.decisionId} for ${name}`);
      }
      hit = r;
    }
    if (!hit) continue;
    if (open) throw new MissingData([open]);
    fired.push(rule);
    if (table.hitPolicy === "FIRST") break;
  }
  const result = (r: (typeof table.rules)[number], i: number) =>
    value(evaluate(String(r.outputEntries[i]?.text ?? "null"), {}));
  if (!many && table.hitPolicy !== "FIRST") {
    const different = new Set(
      fired.map((r) => JSON.stringify(table.outputs.map((_, i) => result(r, i))))
    );
    if (different.size > 1) {
      throw new Error(`${table.hitPolicy}: several different results in ${table.decisionId}`);
    }
  }
  const output: Vars = {};
  table.outputs.forEach((o, i) => {
    output[o.name || o.label || o.id] = many
      ? [...new Set(fired.map((r) => result(r, i)))]
      : fired[0]
        ? result(fired[0], i)
        : null;
  });
  return { output, rulesFired: fired.map((r) => r.id) };
}
