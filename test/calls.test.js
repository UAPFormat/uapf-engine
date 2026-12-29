"use strict";
// Processes that call processes of other packages (UAPF chapters 05 and 09,
// BPMN callActivity), over HTTP: level 2 -> level 3 -> level 4.
// Run after a build:  node test/calls.test.js

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const AdmZip = require("adm-zip");
const express = require("express");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uapf-calls-"));
process.env.PACKAGES_DIR = path.join(dir, "packages");
process.env.ARTIFACT_CACHE_DIR = path.join(dir, "cache");
fs.mkdirSync(process.env.PACKAGES_DIR);

const { DirectoryRegistry } = require("../dist/registry/DirectoryRegistry");
const { WorkspaceRegistry } = require("../dist/registry/WorkspaceRegistry");
const { UapfValidator } = require("../dist/registry/UapfValidator");
const { RealExecutionEngine } = require("../dist/engine/RealExecutionEngine");
const { SessionManager, AuditEmitter } = require("../dist/engine/SessionManager");
const { createRoutes } = require("../dist/http/routes");
const { includesOf } = require("../dist/registry/Includes");

const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (s, ...r) => (/^(\{"audit"|\[INFO\])/.test(String(s)) ? true : write(s, ...r)); // keep the output readable

let passed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log("  ok    " + name);
  } else {
    console.error("  FAIL  " + name + (detail === undefined ? "" : "  " + JSON.stringify(detail)));
    process.exitCode = 1;
  }
}

// ---- Small BPMN writers ---------------------------------------------------
const FEEL = "https://www.omg.org/spec/DMN/20191111/FEEL/";
const io = (id, ins, outs) => {
  const one = (side, d) => `<data${side} id="${id}_${side}_${d.split(" ")[0]}" name="${d}"/>`;
  const set = (side, ds) => `<${side.toLowerCase()}putSet>${ds.map((d) => `<data${side}putRefs>${id}_${side}put_${d.split(" ")[0]}</data${side}putRefs>`).join("")}</${side.toLowerCase()}putSet>`;
  return `<ioSpecification>${ins.map((d) => one("Input", d)).join("")}${outs.map((d) => one("Output", d)).join("")}${set("In", ins)}${set("Out", outs)}</ioSpecification>`;
};
const flow = (a, b, c) => `<sequenceFlow id="${a}_${b}" sourceRef="${a}" targetRef="${b}">${c ? `<conditionExpression>${c}</conditionExpression>` : ""}</sequenceFlow>`;
const ends = (id, proc, how) => `<endEvent id="${id}"><dataInput id="${id}_in" name="how : string"/><dataInputAssociation id="${id}_a"><targetRef>${proc}_Output_ending</targetRef><assignment><from>"${how}"</from><to>${proc}_Output_ending</to></assignment></dataInputAssociation><inputSet><dataInputRefs>${id}_in</dataInputRefs></inputSet></endEvent>`;
const definitions = (...processes) => `<?xml version="1.0"?>\n<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" targetNamespace="urn:library" expressionLanguage="${FEEL}">${processes.join("")}</definitions>`;
const ask = (id, outs, more = "") => `<userTask id="${id}" name="${id}">${io(id, [], outs)}<potentialOwner id="${id}_o"><resourceAssignmentExpression><formalExpression>"Librarian"</formalExpression></resourceAssignmentExpression></potentialOwner>${more}</userTask>`;

// Level 4: the place is looked at. Ends in one of two ways; needs the size.
const PLACE = definitions(`<process id="Place" isExecutable="true">${io("Place", ["size : number"], ["size : number", "rent : number", "ending : string"])}
<laneSet id="PL"><lane id="PL1" name="Surveyor"><flowNodeRef>Big</flowNodeRef></lane></laneSet>
<startEvent id="Start"/><exclusiveGateway id="Big" default="Big_TooSmall"/>${ask("Rent", ["rent : number"])}${ends("Found", "Place", "Place found")}${ends("TooSmall", "Place", "Too small")}
${flow("Start", "Big")}${flow("Big", "Rent", "size &gt; 100")}${flow("Big", "TooSmall")}${flow("Rent", "Found")}</process>`);
// Level 4: one shelf is delivered.
const SHELF = definitions(`<process id="Shelf" isExecutable="true">${io("Shelf", ["kind : string"], ["good : boolean"])}
<startEvent id="Start"/><intermediateCatchEvent id="Delivered"><messageEventDefinition/></intermediateCatchEvent>${ask("Look", ["good : boolean"])}<endEvent id="End"/>
${flow("Start", "Delivered")}${flow("Delivered", "Look")}${flow("Look", "End")}</process>`);
// Level 3: calls both; stops if there is no place.
const BRANCH = definitions(`<process id="Branch" isExecutable="true">${io("Branch", ["city : string", "area : number", "kinds : array"], ["area : number", "monthly : number", "result : string", "good : boolean"])}
<property id="P_place" name="place_ending"/>
<startEvent id="Start"/>
<callActivity id="FindPlace" calledElement="Place">${io("FindPlace", ["size : number"], ["size : number", "rent : number", "ending : string"])}
<dataInputAssociation id="a1"><sourceRef>Branch_Input_area</sourceRef><targetRef>FindPlace_Input_size</targetRef></dataInputAssociation>
<dataOutputAssociation id="a2"><sourceRef>FindPlace_Output_size</sourceRef><targetRef>Branch_Output_area</targetRef></dataOutputAssociation>
<dataOutputAssociation id="a3"><sourceRef>FindPlace_Output_rent</sourceRef><targetRef>Branch_Output_monthly</targetRef></dataOutputAssociation>
<dataOutputAssociation id="a4"><sourceRef>FindPlace_Output_ending</sourceRef><targetRef>P_place</targetRef></dataOutputAssociation></callActivity>
<exclusiveGateway id="HavePlace" default="HavePlace_No"/>
<callActivity id="Shelves" calledElement="Shelf">${io("Shelves", ["kinds : array", "kind : string"], ["good : boolean"])}
<dataInputAssociation id="b1"><sourceRef>Shelves_each</sourceRef><targetRef>Shelves_Input_kind</targetRef></dataInputAssociation>
<multiInstanceLoopCharacteristics><loopDataInputRef>Shelves_Input_kinds</loopDataInputRef><inputDataItem id="Shelves_each" name="one : string"/></multiInstanceLoopCharacteristics></callActivity>
<endEvent id="Yes"/><endEvent id="No"/>
${flow("Start", "FindPlace")}${flow("FindPlace", "HavePlace")}${flow("HavePlace", "Shelves", 'place_ending = "Place found"')}${flow("HavePlace", "No")}${flow("Shelves", "Yes")}</process>`);
// Level 2: a decision, then the branch, then a process of the package itself.
const OPEN = definitions(
  `<process id="Open" isExecutable="true">${io("Open", ["city : string", "kinds : array"], [])}
<startEvent id="Start"/>${ask("Plan", ["area : number"])}<callActivity id="Build" calledElement="Branch"/><callActivity id="TellCity" calledElement="Tell"/><endEvent id="End"/>
${flow("Start", "Plan")}${flow("Plan", "Build")}${flow("Build", "TellCity")}${flow("TellCity", "End")}</process>`,
  `<process id="Tell" isExecutable="true">${io("Tell", ["city : string"], ["told : boolean"])}<startEvent id="TellStart"/>${ask("Write", ["told : boolean"])}<endEvent id="TellEnd"/>${flow("TellStart", "Write")}${flow("Write", "TellEnd")}</process>`
);
module.exports = { PLACE, SHELF, BRANCH, OPEN };

const file = (id, d = process.env.PACKAGES_DIR) => path.join(d, `${id}.uapf`);
function pack(id, level, bpmn, { includes = [], version = "1.2.0", needs = "task.assign@1+", guardrails, mapping, into } = {}) {
  const zip = new AdmZip();
  zip.addFile("uapf.yaml", Buffer.from(`kind: uapf.package\nid: ${id}\nname: ${id}\nlevel: ${level}\nversion: "${version}"\nrequires_capabilities: [${needs}]\nincludes: ${JSON.stringify(includes)}\n`));
  if (bpmn) zip.addFile("bpmn/main.bpmn", Buffer.from(bpmn));
  if (guardrails) zip.addFile("resources/guardrails.yaml", Buffer.from(`kind: uapf.guardrails\nnote: ${guardrails}\n`));
  if (mapping) zip.addFile("resources/mappings.yaml", Buffer.from(JSON.stringify(mapping)));
  zip.writeZip(file(id, into));
}
const listen = (handler) => new Promise((ok) => {
  const s = http.createServer(handler).listen(0, "127.0.0.1", () => ok({ s, url: `http://127.0.0.1:${s.address().port}` }));
});
const simple = (id, ...calls) => definitions(`<process id="${id}" isExecutable="true"><startEvent id="S"/>${calls.map((c, i) => `<callActivity id="C${i}" calledElement="${c}"/>`).join("")}<endEvent id="E"/>${["S", ...calls.map((_, i) => `C${i}`), "E"].map((n, i, a) => (i ? flow(a[i - 1], n) : "")).join("")}</process>`);

if (require.main === module) (async () => {
  pack("lib.place", 4, PLACE, { guardrails: "place rules" });
  pack("lib.shelf", 4, SHELF);
  pack("lib.branch", 3, BRANCH, { includes: ["package:lib.place@^1.0.0", "package:lib.shelf@>=1.0.0,<2.0.0"] });
  pack("lib.open", 2, OPEN, { includes: ["package:lib.branch@~1.2.0"], guardrails: "house rules" });

  let work = [];
  let count = 0;
  let calledUrl;
  let slow = 0;
  const host = await listen((q, r) => {
    let b = "";
    q.on("data", (d) => (b += d));
    q.on("end", () => {
      r.setHeader("Content-Type", "application/json");
      if (q.url === "/uapf/host/audit") return r.end("{}");
      const j = JSON.parse(b);
      calledUrl = q.url;
      work.push({ id: `task-${++count}`, stepId: j.stepId, note: j.guardrails && j.guardrails.note, ...j.input });
      const answer = JSON.stringify({ output: { taskInstanceId: `task-${count}` } });
      setTimeout(() => r.end(answer), slow);
    });
  });
  const hostManifest = { hostDid: "did:web:host", hostBaseUrl: host.url, profiles: ["uapf-ip-orchestrated"], capabilities: [{ namespace: "task", operation: "assign", version: 1 }] };
  let engine;
  let sessions;
  const start = async () => {
    if (engine) engine.s.close();
    const registry = new DirectoryRegistry(new UapfValidator());
    await registry.loadAll();
    sessions = new SessionManager({ persistenceDir: path.join(dir, "sessions") });
    const app = express();
    app.use(express.json());
    app.use(createRoutes(registry, new RealExecutionEngine(registry, sessions, new AuditEmitter(sessions)), sessions));
    engine = await listen(app);
  };
  const post = async (p, body) => {
    const r = await fetch(engine.url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { ...(await r.json()), status: r.status };
  };
  const begin = (packageId, processId, input = {}, more = {}) => {
    work = [];
    return post("/uapf/start-session", { packageId, processId, input, hostManifest, ...more });
  };
  const signal = (sid, body) => {
    work = [];
    return post(`/uapf/sessions/${sid}/signal`, body);
  };
  const steps = () => work.map((w) => w.stepId).join();
  await start();

  // ---- Three levels, one session ------------------------------------------
  let r = await begin("lib.open", "Open", { city: "Cēsis", kinds: ["wood", "steel"] });
  const sid = r.sessionId;
  check("the upper process starts and waits", r.state === "suspended" && steps() === "Plan" && work[0].note === "house rules", r);
  r = await signal(sid, { taskInstanceId: work[0].id, result: { area: 250 } });
  check("a task two levels down is given out in the same session", r.sessionId === sid && r.state === "suspended" && steps() === "Rent", [r, work]);
  check("the host sees which package and process it belongs to", work[0].payload.packageId === "lib.place" && work[0].payload.processId === "Place", work[0]);
  check("a package works under its own guardrails", work[0].note === "place rules", work[0].note);
  check("the called process gets only what it declares, under its own name", JSON.stringify(work[0].payload.data) === '{"size":250}', work[0].payload.data);
  const rent = work[0].id;

  await start(); // restart while a called process waits
  r = await signal(sid, { taskInstanceId: rent, result: { rent: "much" } });
  check("a wrong answer below is refused and nothing moves", r.status === 400 && /rent/.test(r.detail) && sessions.get(sid).state === "suspended", r);
  r = await signal(sid, { taskInstanceId: rent, result: { rent: 900 } });
  check("how the called process ended decides the way of the caller", r.state === "suspended" && steps() === "", [r, work]);
  r = await signal(sid, { taskInstanceId: rent, result: { rent: 900 } });
  check("the same item twice: 409", r.status === 409, r);
  r = await signal(sid, { stepId: "Delivered" });
  check("an event awaited in several called processes has to be named", r.status === 409 && /Build\/Shelves\[1\]\/Delivered, Build\/Shelves\[2\]\/Delivered/.test(r.detail), r);
  r = await signal(sid, { stepId: "Build/Shelves[2]/Delivered" });
  check("then only that one goes on, with its own item", steps() === "Look" && work[0].payload.data.kind === "steel" && work[0].note === "house rules", work);
  const steel = work[0].id;
  r = await signal(sid, { stepId: "Delivered" });
  check("when only one is left its short name is enough", steps() === "Look" && work[0].payload.data.kind === "wood", [r, work]);
  const wood = work[0].id;
  r = await signal(sid, { taskInstanceId: steel, result: { good: true } });
  check("the caller waits for all the called ones", r.state === "suspended" && steps() === "", r);
  r = await signal(sid, { taskInstanceId: wood, result: { good: true } });
  check("then the next process, of the package itself", steps() === "Write" && work[0].payload.packageId === "lib.open" && work[0].payload.processId === "Tell", work);
  check("results come up through both levels under the names of the callers", r.output.monthly === 900 && r.output.good === true && r.output.area === 250 && r.output.rent === undefined && r.output.size === undefined, r.output);
  r = await signal(sid, { taskInstanceId: work[0].id, result: { told: true } });
  check("the whole case ends", r.state === "completed" && r.output.told === true, r);
  const chain = sessions.get(sid).auditChain;
  const n = (t) => chain.filter((e) => e.type === `dev.uapf.process.${t}`).length;
  check("audit: every call and return", n("called") === 5 && n("returned") === 5, chain.map((e) => e.type));
  const below = chain.find((e) => e.type === "dev.uapf.task.completed" && e.uapfstepid === "Rent");
  check("audit: the package of the step and where it was called from", below.uapfpackageid === "lib.place" && below.uapfpackageversion === "1.2.0" && below.data.calledFrom === "Build/FindPlace", below);

  r = await begin("lib.open", "Open", { city: "Cēsis", kinds: ["wood"] });
  r = await signal(r.sessionId, { taskInstanceId: work[0].id, result: { area: 40 } });
  check("the other ending takes the other way", steps() === "Write", work);

  // ---- What nobody knows is asked where it is needed ------------------------
  r = await begin("lib.branch", "Branch", { city: "Cēsis", kinds: [] });
  check("a called process asks for what its caller does not know", steps() === "Big" && work[0].role === "Surveyor" && work[0].payload.packageId === "lib.place", work);
  r = await signal(r.sessionId, { taskInstanceId: work[0].id, result: { size: 120 } });
  r = await signal(r.sessionId, { taskInstanceId: work[0].id, result: { rent: 5 } });
  check("the answer comes back to the caller; an empty list calls nothing", r.state === "completed" && r.output.area === 120 && r.output.monthly === 5, r);

  r = await begin("lib.branch", "Branch", { city: "Cēsis", area: 120, kinds: ["a", "b"] });
  r = await signal(r.sessionId, { taskInstanceId: work[0].id, result: { rent: 5 } });
  const branch = r.sessionId;
  await signal(branch, { stepId: "Shelves[1]/Delivered" });
  const one = work[0].id;
  await signal(branch, { stepId: "Shelves[2]/Delivered" });
  const two = work[0].id;
  await signal(branch, { taskInstanceId: one, result: { good: true } });
  r = await signal(branch, { taskInstanceId: two, result: { good: false } });
  check("called processes that disagree: the value is not known", r.state === "completed" && r.output.good === undefined, r);
  r = await begin("lib.branch", "Branch", { area: 120, kinds: [] });
  await post(`/uapf/sessions/${r.sessionId}/abort`, {});
  r = await signal(r.sessionId, { taskInstanceId: count && `task-${count}`, result: { rent: 1 } });
  check("abort stops the called processes too", r.status === 409, r);

  // ---- Broken compositions are refused before anything starts --------------
  const refused = async (name, why, id, proc, more) => {
    await start();
    const x = await begin(id, proc, {}, more);
    check(name, x.status === 400 && why.test(x.error) && work.length === 0, x);
  };
  pack("bad.missing", 3, simple("Missing", "Nowhere"), { includes: ["package:lib.shelf@1.2.0", "package:lib.gone@^1.0.0"] });
  await refused("an included package that is not installed", /lib\.gone.*not installed/, "bad.missing", "Missing");
  pack("bad.version", 3, simple("Version", "Shelf"), { includes: ["package:lib.shelf@^2.0.0"] });
  await refused("an included package of the wrong version", /installed version is 1\.2\.0/, "bad.version", "Version");
  pack("bad.nowhere", 3, simple("NowhereP", "Shelf", "Nowhere"), { includes: ["package:lib.shelf@latest"] });
  await refused("a process that no included package has", /Nowhere is neither in/, "bad.nowhere", "NowhereP");
  pack("bad.undeclared", 3, simple("Undeclared", "Shelf"));
  await refused("a process of a package that is not included", /nor in a package it includes/, "bad.undeclared", "Undeclared");
  pack("lib.shelf2", 4, SHELF);
  pack("bad.twice", 3, simple("Twice", "Shelf"), { includes: ["package:lib.shelf@^1.0.0", "package:lib.shelf2@^1.0.0"] });
  await refused("a process that two included packages have", /in several included packages/, "bad.twice", "Twice");
  pack("bad.a", 3, simple("A", "B"), { includes: ["package:bad.b@^1.0.0"] });
  pack("bad.b", 3, simple("B", "A"), { includes: ["package:bad.a@^1.0.0"] });
  await refused("packages that include each other", /bad\.a -> bad\.b -> bad\.a/, "bad.a", "A");
  pack("bad.up", 4, simple("Up", "Branch"), { includes: ["package:lib.branch@^1.0.0"] });
  await refused("a reference up the levels", /go down the levels/, "bad.up", "Up");
  pack("bad.needy", 4, definitions(`<process id="Needy"><startEvent id="S"/><endEvent id="E"/>${flow("S", "E")}</process>`), { needs: "event.emit@1+" });
  pack("bad.caller", 3, simple("Caller", "Needy"), { includes: ["package:bad.needy@^1.0.0"] });
  await refused("a capability that only a called package needs is checked at the start", /required capability: event\.emit/, "bad.caller", "Caller");
  pack("bad.endless", 4, simple("Endless", "Endless"));
  await refused("a process that calls itself without end", /more than 20 deep/, "bad.endless", "Endless");

  pack("lib.own", 4, definitions(`<process id="Own"><startEvent id="S"/><serviceTask id="Count" uapf:capability="com.example.stock.count@1" xmlns:uapf="https://uapf.dev/spec"/><serviceTask id="Again"/><endEvent id="E"/>${flow("S", "Count")}${flow("Count", "Again")}${flow("Again", "E")}</process>`), { needs: "com.example.stock.count@1+", mapping: { kind: "uapf.resources.mapping", targets: [{ id: "stock", type: "system_api", name: "Stock", capabilities: ["com.example.stock.count@1"] }], bindings: [{ source: { type: "bpmn.serviceTask", ref: "Again" }, targetId: "stock", requiredCapabilities: ["com.example.stock.count@1"] }] } });
  await start();
  r = await begin("lib.own", "Own", {}, { hostManifest: { ...hostManifest, capabilities: [{ namespace: "com.example.stock", operation: "count", version: 1 }] } });
  check("a capability in a namespace of one's own", r.state === "completed" && steps() === "Count,Again" && calledUrl === "/uapf/host/capability/com.example.stock/count", [r, calledUrl]);

  process.env.UAPF_HOST_TIMEOUT_MS = "80";
  slow = 250;
  r = await begin("lib.own", "Own", {}, { hostManifest: { ...hostManifest, capabilities: [{ namespace: "com.example.stock", operation: "count", version: 1 }] } });
  check("a capability that takes too long is named", r.status === 400 && /com\.example\.stock\.count@1 for Count: the host did not answer in time/.test(r.error), r);
  delete process.env.UAPF_HOST_TIMEOUT_MS;
  slow = 0;

  // ---- Relative references of a workspace -----------------------------------
  const ws = path.join(dir, "ws");
  fs.mkdirSync(path.join(ws, "low"), { recursive: true });
  pack("ws.shelf", 4, SHELF, { into: path.join(ws, "low") });
  pack("ws.top", 3, simple("Top", "Shelf"), { includes: ["../low/ws.shelf"], into: ws });
  const wr = new WorkspaceRegistry(ws, new UapfValidator());
  await wr.loadAll();
  const all = await wr.listPackages();
  check("a relative path is resolved from the place of the package", includesOf({ ...all.find((p) => p.packageId === "ws.top"), source: { mode: "workspace", location: path.join(ws, "x", "ws.top") }, includes: ["../../low/ws.shelf"] }, all)[0].packageId === "ws.shelf");
  pack("ws.top", 3, simple("Top", "Shelf"), { includes: ["package:ws.shelf@1.2.0", "../nothing/here"], into: ws });
  await wr.loadAll();
  const graph = await wr.resolveReferences("ws.top");
  check("the reference graph is read from includes", !graph.ok && graph.resolvedPackageIds.includes("ws.shelf") && graph.diagnostics.length === 1 && /\.\.\/nothing\/here/.test(graph.diagnostics[0].message), graph);

  console.log("\n" + passed + " checks passed");
  process.exit();
})().catch((e) => {
  console.error("  FAIL ", e);
  process.exit(1);
});
