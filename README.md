# uapf-engine

Reference execution engine for UAPF packages. Implements the v0.1 [UAPF Integration Protocol](https://github.com/UAPFormat/UAPF-IP) REST binding plus a backwards-compatible stateless surface.

## What's in here

- Real BPMN process execution: linear sequences, service tasks, business rule tasks, user tasks, message catch events, and exclusive, parallel + inclusive gateways. Custom token-based walker; pluggable engine interface lets you swap in bpmn-engine or Camunda Zeebe later.
- Real DMN decision-table evaluation with UNIQUE / FIRST / PRIORITY / ANY / COLLECT hit policies (COLLECT with SUM / MIN / MAX / COUNT aggregation) and comparison operators / FEEL intervals in input entries.
- Human work through `task.assign@1`: the session is suspended until the host signals that the work item is done. Parallel tasks are open at the same time; multi-instance tasks give one work item per list element, and where their results differ the value counts as not known. (Packages that declare no `task.assign` still use the older `task.request`, answered in the same call.)
- FEEL conditions and decision tables for processes that declare it (`expressionLanguage` or the `language` of a condition). A value that is not known is asked for, never read as "no".
- Process data from BPMN `ioSpecification`, typed by JSON Schemas in the package. Values of the wrong type are refused.
- Tasks bound to roles and systems through `resources/mappings.yaml` or BPMN `potentialOwner`.
- Minimal CMMN 1.1 case execution: stages, tasks, milestones, and entry-criterion sentries (planItemOnPart triggers + ifPart conditions). See `CmmnEngine` for the covered subset.
- L0–L4 cross-package reference resolution: resolves and validates the package reference graph (level ordering, missing references, cycles) via `IUapfRegistry.resolveReferences`.
- Session lifecycle (created, active, suspended, completed, failed, aborted) with durable, disk-backed persistence — sessions survive a restart; degrades to in-memory if no writable directory.
- Capability matchmaking: validates host manifest against package needs at session start; fails fast if anything is missing.
- CloudEvents v1.0 audit emission with UAPF-IP extensions; events buffered per session and logged as structured JSON.
- HTTP callback dispatcher (HostClient) that calls back into hosts via `POST /uapf/host/capability/{namespace}/{operation}`.

## What this is not yet

- CMMN execution covers a documented subset — no full plan-item lifecycle, exit criteria, repetition rules, event listeners or planning tables; and it is not yet wired to a case-session HTTP surface.
- No DID-VC signing on requests yet — token-based auth placeholder. v0.2.
- Boundary events (deadlines), call activities and sequential multi-instance tasks are not executed.
- A session goes on with the package version that is installed when it is signalled; there is no snapshot of the package in the session yet.
- If the host cannot be reached while a session is running, the session fails; there is no automatic retry.
- Custom minimal BPMN walker, not full bpmn-engine. Production deployments can swap in via the `IExecutionEngine` interface.

## HTTP API

### v0.1 UAPF-IP session surface

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/uapf/start-session` | Start a process execution against a host manifest |
| `POST` | `/uapf/sessions/:id/signal` | A work item is done, or an awaited event has happened |
| `POST` | `/uapf/sessions/:id/abort` | Abort a session |
| `GET` | `/uapf/sessions` | List sessions |
| `GET` | `/uapf/sessions/:id` | Inspect a session |
| `GET` | `/uapf/sessions/:id/audit` | Get the audit chain for a session |

### Legacy stateless surface (back-compat)

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/uapf/execute-process` | Legacy one-shot process execution (now returns "use start-session") |
| `POST` | `/uapf/evaluate-decision` | Stateless DMN evaluation |
| `POST` | `/uapf/resolve-resources` | Resource resolution |
| `POST` | `/uapf/validate` | Package validation |

### Registry

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/uapf/packages` | List loaded packages |
| `GET` | `/uapf/packages/:id` | Package summary |
| `GET` | `/uapf/packages/:id/artifacts/:kind` | Fetch a specific artifact (bpmn, dmn, manifest, etc.) |

## Starting a session

```json
POST /uapf/start-session
{
  "packageId": "com.example.sre.incident-response",
  "processId": "incident-response",
  "input": { "severity": "critical", "service": "checkout-api" },
  "hostManifest": {
    "hostDid": "did:web:host.example.com",
    "hostBaseUrl": "http://host.example.com",
    "profiles": ["uapf-ip-orchestrated"],
    "capabilities": [
      { "namespace": "data", "operation": "read", "version": 1 },
      { "namespace": "ai", "operation": "classify", "version": 1 },
      { "namespace": "task", "operation": "assign", "version": 1 },
      { "namespace": "event", "operation": "emit", "version": 1 }
    ]
  }
}
```

The engine fetches the package's required capabilities, matches them against the host manifest, fails fast if any are missing, then walks the BPMN. Each service task triggers a `POST` to `hostBaseUrl/uapf/host/capability/{namespace}/{operation}` with the current variables and an audit-event reference. Each business rule task evaluates the named DMN decision in-process. Audit events stream as stdout JSON lines and accumulate on the session record.

## Human work: assign and signal

When a task needs a person, the engine calls the host's `task.assign@1`:

```json
POST {hostBaseUrl}/uapf/host/capability/task/assign
{
  "sessionId": "sess_1a2b3c4d",
  "stepId": "Decide",
  "input": {
    "role": "role.librarian",
    "payload": {
      "processId": "Purchase",
      "name": "Decide",
      "data": { "price": 150 },
      "result": { "type": "object", "properties": { "answer": { "type": "string", "enum": ["Yes", "No"] } }, "required": ["answer"] }
    }
  }
}
```

The host answers with `{ "output": { "taskInstanceId": "task-7" } }` and `start-session` returns `"state": "suspended"`. When the person is done, the host signals. The REST binding leaves the body of `signal` open; this engine takes the input of `task.complete@1`:

```json
POST /uapf/sessions/sess_1a2b3c4d/signal
{ "taskInstanceId": "task-7", "result": { "answer": "Yes" }, "completedBy": "alice@example.com" }
```

A catch event has no work item; it is signalled with `{ "stepId": "Delivered", "result": {} }`. What a session waits for is in `suspension` of `GET /uapf/sessions/:id`.

Errors are `application/problem+json`: 400 the result does not fit `payload.result` (the session keeps waiting), 404 unknown session or work item, 409 already completed or not waiting.

If a gateway or a decision needs process data that nobody has given yet, the engine asks for it the same way, with `stepId` of that gateway or decision.

`UAPF_HOST_AUTH_TOKEN` is sent to the host as a bearer token.

## Getting started

```bash
npm install
npm run build
npm start
```

Or for development:

```bash
npm run dev
```

The engine listens on `localhost:4000` by default. Set `PORT`, `UAPF_MODE`, `PACKAGES_DIR`, `WORKSPACE_DIR` and `UAPF_SESSIONS_DIR` per the documented config.

Run the test suite (builds, then runs the functional checks):

```bash
npm test
```

## Project layout

```
uapf-engine/
├── src/
│   ├── config/           Environment configuration
│   ├── engine/
│   │   ├── ExecutionEngine.ts        Legacy interface
│   │   ├── SimpleExecutionEngine.ts  Legacy stub
│   │   ├── RealExecutionEngine.ts    v0.1 real implementation
│   │   ├── BpmnWalker.ts             Token-based BPMN walker (gateways, waiting tokens)
│   │   ├── DataContract.ts           Process data: BPMN ioSpecification + JSON Schema
│   │   ├── Feel.ts                   FEEL conditions and decision tables
│   │   ├── ResourceMapping.ts        Task bindings from resources/mappings
│   │   ├── ConditionEvaluator.ts     BPMN/CMMN condition evaluation
│   │   ├── DmnTableEvaluator.ts      DMN decision-table evaluator
│   │   ├── CmmnEngine.ts             Minimal CMMN 1.1 case executor
│   │   ├── HostClient.ts             HTTP callback client
│   │   └── SessionManager.ts         Durable sessions + audit emitter
│   ├── http/
│   │   ├── server.ts                 Express bootstrap
│   │   └── routes.ts                 Endpoints
│   ├── registry/                     Package loading, validation,
│   │                                 L0–L4 reference resolution
│   ├── types/
│   │   ├── uapf.ts                   Package types
│   │   └── uapf-ip.ts                Session, capability, audit types
│   └── utils/
├── test/                             Functional test suites
└── public/                           Dashboard HTML
```

## License

MIT.

## Sponsor UAPF

UAPF is an open, vendor-neutral standard — MIT-licensed and maintained in the open.
If your work relies on portable process definitions or AI-agent execution via MCP,
sponsorship keeps the engine, MCP server, and examples maintained and the spec moving.

[![Sponsor UAPFormat](https://img.shields.io/badge/Sponsor-UAPFormat-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/UAPFormat)
