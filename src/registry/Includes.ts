// Packages a package is composed of (UAPF specification, chapters 05 and 09).
//
//   includes:
//     - ../relative/path/to/package
//     - package:<id>@<semver range>
//
// The registry holds one version of each package, so a reference is resolved
// when that version satisfies the range; anything else is a clear error.

import * as path from "path";
import * as semver from "semver";
import type { PackageSummary } from "./IUapfRegistry";

export type Include = { raw: string } & ({ path: string } | { packageId: string; range?: string });

export function parseInclude(raw: string): Include {
  const s = String(raw).trim();
  if (/^\.{1,2}\//.test(s)) return { raw: s, path: s };
  const m = /^(?:package:(?:\/\/)?)?([^@/\s]+)(?:@(.+))?$/.exec(s);
  if (!m) throw new Error(`Cannot read the reference "${s}" in includes`);
  return { raw: s, packageId: m[1], range: m[2]?.trim() };
}

function satisfies(version: string | undefined, range: string | undefined): boolean {
  if (!range || range === "latest") return true;
  const r = semver.validRange(range.replace(/\s*,\s*/g, " "));
  if (!r) throw new Error(`"${range}" is not a version range`);
  return !!version && semver.satisfies(version, r, { includePrerelease: true });
}

/** Where a package stands in the workspace: the folder, or the archive without its extension. */
const place = (location: string) => path.resolve(location).replace(/\.uapf$/i, "");

function find(from: PackageSummary, raw: string, all: PackageSummary[]): PackageSummary {
  const ref = parseInclude(raw);
  if ("path" in ref) {
    const at = path.resolve(place(from.source.location), ref.path);
    const p = all.find((x) => place(x.source.location) === at);
    if (!p) throw new Error(`${from.packageId} includes ${raw}, and there is no package there`);
    return p;
  }
  const p = all.find((x) => x.packageId === ref.packageId);
  if (!p) throw new Error(`${from.packageId} includes ${raw}, which is not installed`);
  if (!satisfies(p.version, ref.range)) {
    throw new Error(`${from.packageId} includes ${raw}; the installed version is ${p.version ?? "not stated"}`);
  }
  return p;
}

/** The packages the package refers to directly. */
export function includesOf(pkg: PackageSummary, all: PackageSummary[]): PackageSummary[] {
  return (pkg.includes ?? []).map((raw) => find(pkg, raw, all));
}

/** Fails on anything in the whole tree that cannot be resolved, on a cycle, and on a reference up the levels. */
export function checkIncludes(pkg: PackageSummary, all: PackageSummary[]): void {
  const done = new Set<string>();
  const visit = (p: PackageSummary, above: string[]) => {
    if (above.includes(p.packageId)) {
      throw new Error(`Packages include each other: ${[...above, p.packageId].join(" -> ")}`);
    }
    if (done.has(p.packageId)) return;
    for (const c of includesOf(p, all)) {
      if (typeof p.level === "number" && typeof c.level === "number" && c.level < p.level) {
        throw new Error(`${p.packageId} (level ${p.level}) includes ${c.packageId} (level ${c.level}); references go down the levels`);
      }
      visit(c, [...above, p.packageId]);
    }
    done.add(p.packageId);
  };
  visit(pkg, []);
}
