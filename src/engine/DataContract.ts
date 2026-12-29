// The data a process and its tasks take and give, as BPMN 2.0 states it:
//
//   <import importType="https://json-schema.org/..." location="../resources/x.schema.json"
//           namespace="urn:x" />
//   <itemDefinition id="Item_amount" structureRef="x:amount" />
//   <ioSpecification>
//     <dataOutput id="..." itemSubjectRef="Item_amount" name="amount : number" />
//     <outputSet><dataOutputRefs>...</dataOutputRefs></outputSet>
//
// The name follows chapter 13.9 of the UAPF specification ("id : type"). When
// the item points into an imported JSON Schema, that property is its type;
// otherwise the type is the one in the name.

import Ajv2020 from "ajv/dist/2020";

export interface DataItem {
  name: string;
  schema: Record<string, unknown>;
  /** In the input or output set and not listed there as optional. */
  required: boolean;
  /** Refers to an itemDefinition: data of the process, not only the result of a decision table. */
  item: boolean;
}

type El = Record<string, unknown>;

const list = (v: unknown): El[] =>
  (v === undefined || v === null || v === "" ? [] : Array.isArray(v) ? v : [v]) as El[];
const text = (v: unknown): string =>
  typeof v === "object" && v !== null ? String((v as El)["#text"] ?? "") : String(v ?? "");
const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array"]);

export type SchemaLookup = (location: string) => Record<string, unknown> | undefined;

/** Item id -> JSON Schema of the item. */
export function itemSchemas(definitions: El, lookup: SchemaLookup): Map<string, El> {
  const out = new Map<string, El>();
  const imports = list(definitions.import).map((i) => lookup(String(i["@_location"] ?? "")));
  for (const d of list(definitions.itemDefinition)) {
    const name = String(d["@_structureRef"] ?? "").replace(/^.*:/, "");
    for (const schema of imports) {
      const p = (schema?.properties as El | undefined)?.[name];
      if (p && typeof p === "object") out.set(String(d["@_id"]), p as El);
    }
  }
  return out;
}

function items(holder: El, side: "Input" | "Output", schemas: Map<string, El>): DataItem[] {
  const set = list(holder[`${side.toLowerCase()}Set`]);
  const inSet = new Set(set.flatMap((s) => list(s[`data${side}Refs`]).map(text)));
  const optional = new Set(set.flatMap((s) => list(s[`optional${side}Refs`]).map(text)));
  return list(holder[`data${side}`]).map((d) => {
    const id = String(d["@_id"] ?? "");
    const [name, type] = String(d["@_name"] ?? id).split(/\s+:\s+/);
    return {
      name: name.trim(),
      schema:
        schemas.get(String(d["@_itemSubjectRef"] ?? "")) ??
        (type && TYPES.has(type.trim()) ? { type: type.trim() } : {}),
      required: inSet.has(id) && !optional.has(id),
      item: !!d["@_itemSubjectRef"],
    };
  });
}

/** Inputs and outputs of a process, a task (ioSpecification) or a catch event (direct children). */
export function dataOf(el: El, schemas: Map<string, El>): { inputs: DataItem[]; outputs: DataItem[] } {
  const io = (el.ioSpecification as El | undefined) ?? el;
  return { inputs: items(io, "Input", schemas), outputs: items(io, "Output", schemas) };
}

/** The items as one JSON Schema: what a result has to look like. */
export function schemaOf(wanted: DataItem[]): Record<string, unknown> {
  return {
    type: "object",
    properties: Object.fromEntries(wanted.map((i) => [i.name, i.schema])),
    required: wanted.filter((i) => i.required).map((i) => i.name),
  };
}

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });

/** A value of the wrong type would only make conditions quietly untrue, so it is refused. */
export function problems(wanted: DataItem[], given: Record<string, unknown>, needAll: boolean): string[] {
  const out: string[] = [];
  for (const i of wanted) {
    const v = given[i.name];
    if (v === undefined || v === null) {
      if (needAll && i.required) out.push(`${i.name} is missing`);
    } else if (!ajv.validate(i.schema, v)) {
      out.push(`${i.name} ${ajv.errorsText(ajv.errors, { dataVar: "" }).trim()}`);
    }
  }
  return out;
}
