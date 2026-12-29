"use strict";
// UAPF-IP orchestrated profile over HTTP: a package is loaded from an archive,
// a host gives out work items (task.assign@1) and reports them with signal.
// Run after a build:  node test/orchestrated.test.js

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const AdmZip = require("adm-zip");
const express = require("express");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uapf-orchestrated-"));
process.env.PACKAGES_DIR = path.join(dir, "packages");
process.env.ARTIFACT_CACHE_DIR = path.join(dir, "cache");
process.env.UAPF_HOST_AUTH_TOKEN = "test-token";
fs.mkdirSync(process.env.PACKAGES_DIR);

const { DirectoryRegistry } = require("../dist/registry/DirectoryRegistry");
const { UapfValidator } = require("../dist/registry/UapfValidator");
const { RealExecutionEngine } = require("../dist/engine/RealExecutionEngine");
const { SessionManager, AuditEmitter } = require("../dist/engine/SessionManager");
const { createRoutes } = require("../dist/http/routes");
const { condition, decide, MissingData } = require("../dist/engine/Feel");

const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (s, ...r) => (/^\{"audit"/.test(String(s)) ? true : write(s, ...r)); // keep the output readable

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

// ---- The package: a library buys books ------------------------------------
const FEEL = "https://www.omg.org/spec/DMN/20191111/FEEL/";
const when = (s) => `<conditionExpression>${s}</conditionExpression>`;
const flow = (id, a, b, c = "") => `<sequenceFlow id="${id}" sourceRef="${a}" targetRef="${b}">${c}</sequenceFlow>`;
const BPMN = `<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:uapf="https://uapf.dev/spec" xmlns:x="urn:library" expressionLanguage="${FEEL}">
<import importType="https://json-schema.org/draft/2020-12/schema" location="../resources/schemas/data.schema.json" namespace="urn:library"/>
<itemDefinition id="Item_price" structureRef="x:price"/><itemDefinition id="Item_rare" structureRef="x:rare"/><itemDefinition id="Item_answer" structureRef="x:answer"/><itemDefinition id="Item_good" structureRef="x:good"/><itemDefinition id="Item_copies" structureRef="x:copies"/>
<process id="Purchase" isExecutable="true">
<ioSpecification><dataInput id="in_price" itemSubjectRef="Item_price" name="price : number"/><dataInput id="in_rare" itemSubjectRef="Item_rare" name="rare : boolean"/><inputSet><dataInputRefs>in_price</dataInputRefs><dataInputRefs>in_rare</dataInputRefs></inputSet><outputSet/></ioSpecification>
<laneSet id="Lanes"><lane id="L1" name="Librarian"><flowNodeRef>Start</flowNodeRef><flowNodeRef>Fork</flowNodeRef><flowNodeRef>Join</flowNodeRef><flowNodeRef>Good</flowNodeRef><flowNodeRef>Answered</flowNodeRef></lane><lane id="L2" name="Shelves"><flowNodeRef>Who</flowNodeRef></lane></laneSet>
<startEvent id="Start"/>
<exclusiveGateway id="Again"/>
<businessRuleTask id="Who" uapf:decision="readers"/>
<inclusiveGateway id="Fork"/>
<userTask id="Read" name="Read the book"><documentation>One reader each.</documentation>
  <ioSpecification><dataInput id="Read_in" isCollection="true" name="readers : array"/><dataOutput id="Read_good" itemSubjectRef="Item_good" name="good : boolean"/><inputSet><dataInputRefs>Read_in</dataInputRefs></inputSet><outputSet><dataOutputRefs>Read_good</dataOutputRefs></outputSet></ioSpecification>
  <potentialOwner id="Read_owner"><resourceAssignmentExpression><formalExpression>readers_item</formalExpression></resourceAssignmentExpression></potentialOwner>
  <multiInstanceLoopCharacteristics><loopDataInputRef>Read_in</loopDataInputRef><inputDataItem id="Read_each" name="readers_item : string"/></multiInstanceLoopCharacteristics></userTask>
<serviceTask id="Shelf" name="Find a place"/>
<inclusiveGateway id="Join"/>
<exclusiveGateway id="Good" default="fBad"/>
<userTask id="Decide" name="Decide">
  <ioSpecification><dataOutput id="Decide_answer" itemSubjectRef="Item_answer" name="answer : string"/><dataOutput id="Decide_copies" itemSubjectRef="Item_copies" name="copies : number"/><inputSet/><outputSet><dataOutputRefs>Decide_answer</dataOutputRefs><dataOutputRefs>Decide_copies</dataOutputRefs><optionalOutputRefs>Decide_copies</optionalOutputRefs></outputSet></ioSpecification></userTask>
<exclusiveGateway id="Answered" default="fBuy"/>
<endEvent id="Refused"><terminateEventDefinition/></endEvent>
<intermediateCatchEvent id="Delivered" name="The book has come"><messageEventDefinition/></intermediateCatchEvent>
<endEvent id="Done"/>
${flow("f0", "Start", "Again")}${flow("f1", "Again", "Who")}${flow("f2", "Who", "Fork")}${flow("f3", "Fork", "Read")}${flow("f4", "Fork", "Shelf", when("rare = true"))}
${flow("f5", "Read", "Join")}${flow("f6", "Shelf", "Join")}${flow("f7", "Join", "Good")}${flow("fGood", "Good", "Decide", when("good = true"))}${flow("fBad", "Good", "Refused")}${flow("f8", "Decide", "Answered")}
${flow("fAgain", "Answered", "Again", when('answer = "Ask others"'))}${flow("fNo", "Answered", "Refused", when('answer = "No"'))}${flow("fBuy", "Answered", "Delivered")}${flow("f9", "Delivered", "Done")}
</process></definitions>`;
const row = (id, cell, out) => `<rule id="${id}"><inputEntry><text>${cell}</text></inputEntry><outputEntry><text>"${out}"</text></outputEntry></rule>`;
const DMN = `<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="d" name="d" namespace="urn:d"><decision id="Decision_readers" name="Readers"><decisionTable hitPolicy="COLLECT"><input id="i"><inputExpression typeRef="number"><text>price</text></inputExpression></input><output id="o" name="readers" typeRef="string"/>${row("r1", "-", "Librarian")}${row("r2", "> 100", "Director")}</decisionTable></decision></definitions>`;
const SCHEMA = { type: "object", properties: { price: { title: "Price", type: "number" }, rare: { title: "Is it rare?", type: "boolean" }, answer: { type: "string", enum: ["Yes", "No", "Ask others"] }, copies: { type: "integer", minimum: 1 }, good: { title: "Is it good?", type: "boolean" } } };
const MAPPINGS = `kind: uapf.resources.mapping
targets:
  - { id: role.librarian, type: human_role, name: Librarian, capabilities: [task.assign@1] }
  - { id: system.shelves, type: system_api, name: Shelves, capabilities: [task.assign@1] }
bindings:
  - { source: { type: bpmn.userTask, ref: Read }, targetId: role.librarian, requiredCapabilities: [task.assign@1] }
  - { source: { type: bpmn.serviceTask, ref: Shelf }, targetId: system.shelves, requiredCapabilities: [task.assign@1] }
  - { source: { type: bpmn.userTask, ref: Decide }, targetId: role.librarian, requiredCapabilities: [task.assign@1] }
`;
const manifest = (id, needs) => `kind: uapf.package\nid: ${id}\nname: Books\nlevel: 4\nversion: "1.0.0"\nrequires_capabilities: [${needs}]\n`;
function pack(id, needs) {
  const zip = new AdmZip();
  zip.addFile("uapf.yaml", Buffer.from(manifest(id, needs)));
  zip.addFile("bpmn/main.bpmn", Buffer.from(BPMN));
  zip.addFile("dmn/readers.dmn", Buffer.from(DMN));
  zip.addFile("resources/mappings.yaml", Buffer.from(MAPPINGS));
  zip.addFile("resources/schemas/data.schema.json", Buffer.from(JSON.stringify(SCHEMA)));
  zip.writeZip(path.join(process.env.PACKAGES_DIR, `${id}.uapf`));
}

const listen = (handler) => new Promise((ok) => {
  const s = http.createServer(handler).listen(0, "127.0.0.1", () => ok({ s, url: `http://127.0.0.1:${s.address().port}` }));
});

(async () => {
  pack("library.books", "task.assign@1+");
  pack("library.undeclared", "event.emit@1+");

  // ---- The host -----------------------------------------------------------
  let work = [];
  let count = 0;
  let forgetful = false;
  const tokens = new Set();
  const host = await listen((q, r) => {
    let b = "";
    q.on("data", (d) => (b += d));
    q.on("end", () => {
      tokens.add(q.headers.authorization);
      r.setHeader("Content-Type", "application/json");
      if (q.url === "/uapf/host/audit") return r.end("{}");
      const j = JSON.parse(b);
      work.push({ id: `task-${++count}`, url: q.url, stepId: j.stepId, ...j.input });
      r.end(JSON.stringify({ output: forgetful ? {} : { taskInstanceId: `task-${count}`, assignee: "someone" } }));
    });
  });
  const capabilities = [{ namespace: "task", operation: "assign", version: 1 }, { namespace: "event", operation: "emit", version: 1 }];
  const hostManifest = { hostDid: "did:web:host", hostBaseUrl: host.url, profiles: ["uapf-ip-orchestrated"], capabilities };

  // ---- The engine; start() again is a restart -----------------------------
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
    return { ...(await r.json()), status: r.status, media: r.headers.get("content-type") };
  };
  const begin = (input, more = {}) => {
    work = [];
    return post("/uapf/start-session", { packageId: "library.books", processId: "Purchase", input, hostManifest, ...more });
  };
  const signal = (sid, body) => post(`/uapf/sessions/${sid}/signal`, body);
  const steps = () => work.map((w) => w.stepId).join();
  await start();

  // ---- One case from beginning to end --------------------------------------
  let r = await begin({ price: 150, rare: true });
  const sid = r.sessionId;
  check("the session waits for the host", r.state === "suspended", r);
  check("parallel work is given out at the same time, one item per reader", steps() === "Read,Read,Shelf", steps());
  check("roles: from the BPMN assignment, else from the mapping", work.map((w) => w.role).join() === "Librarian,Director,system.shelves", work);
  check("task.assign has role and payload", work[0].url === "/uapf/host/capability/task/assign" && work[0].payload.name === "Read the book" && work[0].payload.description === "One reader each." && work[1].payload.item === "Director");
  check("the shared token is sent", tokens.size === 1 && tokens.has("Bearer test-token"), [...tokens]);

  await start(); // the engine is restarted while people work
  const [first, second, shelf] = work;
  work = [];
  r = await signal(sid, { taskInstanceId: second.id, result: { good: true } });
  check("one reader is not enough", r.status === 200 && r.state === "suspended" && work.length === 0, r);
  r = await signal(sid, { taskInstanceId: second.id, result: {} });
  check("the same item twice: 409", r.status === 409 && /problem\+json/.test(r.media) && /task-already-completed$/.test(r.type), r);
  await Promise.all([signal(sid, { taskInstanceId: first.id, result: { good: true } }), signal(sid, { taskInstanceId: shelf.id, result: {} })]);
  check("two signals at once: the join opens once", steps() === "Decide", steps());
  const asked = work[0].payload.result;
  check("the host is told what the result has to look like", asked.required.join() === "answer" && asked.properties.answer.enum.length === 3, asked);

  r = await signal(sid, { taskInstanceId: work[0].id, result: { answer: "Maybe" } });
  check("a wrong value: 400, and the session still waits", r.status === 400 && sessions.get(sid).state === "suspended", r);
  r = await signal(sid, { taskInstanceId: work[0].id, result: { copies: 2 } });
  check("a missing value: 400", r.status === 400 && /answer is missing/.test(r.detail), r);
  r = await signal(sid, { taskInstanceId: "task-999", result: {} });
  check("an unknown item: 404", r.status === 404, r);

  let id = work[0].id;
  work = [];
  r = await signal(sid, { taskInstanceId: id, result: { answer: "Ask others", copies: 3 } });
  check("the loop goes round again", steps() === "Read,Read,Shelf", steps());
  for (const w of [...work]) r = await signal(sid, { taskInstanceId: w.id, result: w.stepId === "Read" ? { good: w.role === "Director" } : {} });
  check("readers who differ: nobody's answer wins, a person is asked", work.length === 4 && work[3].stepId === "Good" && work[3].payload.name === "Is it good?" && !("good" in work[3].payload.data) && work[3].role === "role.librarian", work.slice(3));
  r = await signal(sid, { taskInstanceId: work[3].id, result: { good: true } });
  check("what a task finds out is forgotten when it is done again", work.at(-1).stepId === "Decide" && !("answer" in work.at(-1).payload.data) && !("copies" in work.at(-1).payload.data), work.at(-1));
  r = await signal(sid, { taskInstanceId: work.at(-1).id, result: { answer: "Yes", readers: ["nobody"] }, completedBy: "someone" });
  check("a catch event waits without a work item", r.state === "suspended" && sessions.get(sid).suspension.waiting[0].nodeId === "Delivered", r);
  check("a task cannot change what it does not give", r.output.readers.length === 2, r.output);
  r = await signal(sid, { stepId: "Delivered" });
  check("the event ends the case", r.state === "completed" && r.output.answer === "Yes", r);
  const types = sessions.get(sid).auditChain.map((e) => e.type);
  const n = (t) => types.filter((x) => x === `dev.uapf.${t}`).length;
  check("audit: each task is assigned and completed", n("task.assigned") === 9 && n("task.completed") === 9 && n("event.received") === 1 && n("decision.evaluated") === 2, types);
  r = await signal(sid, { stepId: "Delivered" });
  check("a signal after the end: 409", r.status === 409, r);

  // ---- Data the host does not know at the start ----------------------------
  r = await begin({});
  check("the missing price is asked from a person", work.length === 1 && work[0].stepId === "Who" && work[0].payload.name === "Price" && work[0].payload.result.required.join() === "price", work);
  check("a question in the lane of a system goes to a person", work[0].role === "role.librarian", work[0].role);
  id = work[0].id;
  work = [];
  await signal(r.sessionId, { taskInstanceId: id, result: { price: 50 } });
  check("then only what is still missing, in the lane where it is needed", work.length === 1 && work[0].stepId === "Fork" && work[0].payload.name === "Is it rare?" && work[0].role === "role.librarian", work);
  id = work[0].id;
  work = [];
  await signal(r.sessionId, { taskInstanceId: id, result: { rare: false } });
  check("a known 'no' takes only the other branch", steps() === "Read" && work[0].role === "Librarian", work);
  await signal(r.sessionId, { taskInstanceId: work[0].id, result: { good: true } });
  r = await signal(r.sessionId, { taskInstanceId: work[1].id, result: { answer: "No" } });
  check("a terminate end closes the case", r.state === "completed", r);
  r = await begin({ price: "150" });
  check("input of the wrong type is refused at the start", r.status === 400 && /price/.test(r.error), r);

  // ---- Limits of the protocol ----------------------------------------------
  r = await begin({ price: 1, rare: false }, { packageId: "library.undeclared" });
  check("a capability the package does not declare is not called", r.status === 400 && /does not declare/.test(r.error) && work.length === 0, r);
  r = await begin({ price: 1 }, { hostManifest: { ...hostManifest, capabilities: [] } });
  check("a host without task.assign is refused at the start", r.status === 400 && /required capability/.test(r.error), r);
  forgetful = true;
  r = await begin({ price: 1, rare: false });
  check("a host that gives no taskInstanceId is an error", r.status === 400 && /taskInstanceId/.test(r.error), r);
  forgetful = false;
  r = await begin({ price: 1, rare: false });
  await post(`/uapf/sessions/${r.sessionId}/abort`, {});
  r = await signal(r.sessionId, { taskInstanceId: work[0].id, result: {} });
  check("an aborted session takes no signals", r.status === 409, r);

  // ---- FEEL -----------------------------------------------------------------
  const asks = (fn) => {
    try {
      return fn();
    } catch (e) {
      return e instanceof MissingData ? `? ${e.names}` : e.message;
    }
  };
  check("text is compared as text", condition('a = "x"', { a: "x" }) && !condition('a = "x"', { a: "y" }));
  check("not known is not 'no'", asks(() => condition('a != "x"', {})) === "? a");
  check("a known 'no' settles it", asks(() => condition('a = 1 and b = "x"', { a: 2 })) === false && asks(() => condition('a = 1 and b = "x"', { a: 1 })) === "? b");
  check("an expression can ask whether a value is known", condition('a != null and a = "x"', {}) === false && condition('(a != null and a = "x") or (b = "y")', { b: "y" }) === true && condition("a = null", {}) === true && condition("a = null", { a: 1 }) === false && asks(() => condition('(a != null and a = "x") or (b = "y")', { a: "z" })) === "? b");
  check("neither true nor false is an error", /true or false/.test(asks(() => condition("a + 1", { a: 1 }))));
  const table = (hitPolicy, rules) => ({ decisionId: "d", decisionName: "d", hitPolicy, inputs: ["n", "k"].map((expression) => ({ id: "", expression })), outputs: [{ id: "o", name: "o" }], rules: rules.map(([a, b, o], i) => ({ id: `r${i}`, inputEntries: [{ text: a }, { text: b }], outputEntries: [{ text: o }] })) });
  check("a table needs only what its result depends on", asks(() => decide(table("FIRST", [["> 5", "-", '"a"'], ["-", '"x"', '"b"']]), { n: 9 }).output.o) === "a" && asks(() => decide(table("FIRST", [["> 5", "-", '"a"'], ["-", '"x"', '"b"']]), { n: 1 })) === "? k");
  check("UNIQUE with different results is an error", /several different results/.test(asks(() => decide(table("UNIQUE", [["-", "-", '"a"'], ["-", "-", '"b"']]), { n: 1, k: "x" }))));

  console.log("\n" + passed + " checks passed");
  process.exit();
})().catch((e) => {
  console.error("  FAIL ", e);
  process.exit(1);
});
