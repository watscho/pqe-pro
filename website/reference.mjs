// Editorial notes complement the signatures extracted from the package entry points.
export const overview = {
  defineContract:
    "Describe one query on both sides of the wire. Share the returned contract with the server and UI so they validate the same inputs, rows and optional cells.",
  defineQuery:
    "Bind a contract to authorization, a required page loader and one loader per optional group. Register the returned runtime query once at startup.",
  ContractOptions:
    "Describe the input of defineContract. Name a mode and replace single limits, or leave the mode out and state every limit. Since 0.8.0.",
  QueryMode:
    "Name the shape of a screen. Use page for a list with slow details, card for one entity with several widgets, enrich for details of known IDs, search for a field that follows typing and patient for a card with one part that takes seconds. Since 0.8.0.",
  queryModes:
    "Read the row count, value sizes, policy and rest of each mode. Name a mode in defineContract instead of copying the numbers. Since 0.8.0.",
  QueryModeDefinition:
    "Read what one mode sets: its shape, its policy and how long the browser store lets an input rest. The byte budgets follow from the shape and are not listed here. Since 0.8.0.",
  QueryOptions:
    "Describe the input of defineQuery. Leave out the fields that follow from the contract and the policy. Authorization always has to be written. Since 0.8.0.",
  EngineLimits:
    "Bound what one engine admits at once: requests, authorizations, executions, memory and quarantine.",
  QueryExplanation:
    "Read the effective limits, policy and timeouts of one query, how many groups really run at once and how many of its largest requests fit in memory. Since 0.8.0.",
  createPqe:
    "Build an engine with its sources, verify the sources and own both until close. Mount the handler in an existing Node server or start an own HTTPS server. Since 0.8.0.",
  processAuthority:
    "Admit operations of this process only and keep no record. Limits then count per process. Use an authority from the coordination package to share them. Since 0.8.0.",
  Pqe: "Keep one instance for the lifetime of the process. Mount handler or fetch, or call listen, and await close during shutdown. Since 0.8.0.",
  PqeOptions:
    "Supply the queries, the sources, the identity and the memory budget. Everything else has a default that can be replaced: without onError, errors of your code go to console.error. Since 0.8.0.",
  PqeAddress: "Give the address, port and certificate of an own HTTPS server. Since 0.8.0.",
  PqeExplanation:
    "Read the memory budget, every query and every source as plain data without secrets. Log it at startup. Since 0.8.0.",
  HostRequest:
    "Either the request of Node or a Web Request. The parameter of your identity function selects handler or fetch. Since 0.8.0.",
  RequestIdentity:
    "Return the verified user of a request, or null for 401. Pass context.signal to every call and use a client with a timeout. Since 0.8.0.",
  SourceHost:
    "Take the clock, the generation and the authority of the engine. createPqe passes it to sources; hand it on to the source constructors. Since 0.8.0.",
  SourceProfile:
    "Choose the defaults of a source. Use scarce for an optional service that is slow, small or often down. Every single setting still wins. Since 0.8.0.",
  OwnedSource:
    "A source adapter that createPqe verifies before the start and closes at the end. All five adapters fit. Since 0.8.0.",
  DrainOptions:
    "Set how long running requests may finish and when the remaining responses are cut. Since 0.8.0.",
  DrainRecord: "Read one step of a shutdown with the number of open handlers and owned executions.",
  GenericQueryEngine:
    "Own admission, preparation, execution and cleanup for a set of registered queries. Reuse one instance per capacity domain. Check readiness before routing traffic.",
  QueryRegistry:
    "Index validated definitions by public query ID. Construct the registry before the engine so duplicate IDs fail during startup.",
  EngineOptions:
    "Wire the registry to trusted identity, operation accounting, source adapters, the clock and output encoder. Use the same authority for related physical operations.",
  engineLimitsSchema:
    "Validate process-wide admission, memory and quarantine limits before starting the engine. Supply a complete configuration when overriding the reference limits.",
  referenceEngineLimits:
    "Inspect process-wide ceilings used when EngineOptions.limits is omitted. Compare memoryPlan estimates with these ceilings before increasing concurrency.",
  referenceLimits:
    "Start with the built-in page, event and response bounds for a contract. Keep both consumers of the contract on identical limits.",
  referencePolicy:
    "Use the reference scheduling policy when defining a query. Check each loader timeout against its phase and total budget.",
  QueryLimits:
    "Bound one query's page size, groups, materialized data and encoded output. A small row count alone cannot bound the byte size.",
  ExecutionPolicy:
    "Set the phase deadlines and scheduling rules for a registered query. Admission and encoding also consume time.",
  QueryDefinition:
    "Describe the server side of a contract. Return validated authorization data and use it in every loader, including a separate enrichment request.",
  RuntimeQuery:
    "Use the validated query held by the registry. Let the engine call its preparation and loading methods to enforce deadlines and accounting.",
  PublicContract:
    "Share the versioned query ID and its schemas. Keep SQL, identity resolution and policy decisions in the server definition.",
  Entity:
    "Give every base row a stable string ID. Patches use this ID to attach results even if arrival order changes.",
  Page: "Return the validated root rows and pagination state together. Keep the end cursor consistent with hasNextPage.",
  GroupArguments:
    "Narrow on mode before accessing items. Enrichment supplies IDs without the original page and requires fresh authorization.",
  GroupDefinition:
    "Batch one optional value per authorized ID in a single source call. Return unavailable explicitly when the source has no value.",
  LoaderResult:
    "Narrow on status to distinguish a ready value from an unavailable or failed cell. Only ready carries a usable value.",
  Schema:
    "Implement the parse boundary for one external value. A strict Zod schema can satisfy it. Reject unexpected fields before publication.",
  Schemas:
    "Map every public group name to its value validator. Use the same keys in the query definition and the requested group list.",
  MemoryPlanInput:
    "Describe the query, expected page size, deferred groups and delivery mode to estimate admission cost before dispatch.",
  QueryMemoryPlan:
    "Read the phase charges and independent concurrency ceilings returned by memoryPlan. Measure RSS separately to size the host.",
  ExecutionInput:
    "Supply a unique request ID and deferred request and identity readers. Pass the caller's abort signal into the engine.",
  ExecutionHandle:
    "Consume encoded events, then acknowledge transport closure. Observe finished for the logical outcome and cleanupDone for the resource disposition.",
  EnrichmentHandle:
    "Await the separately authorized aggregate result. Acknowledge the transport and observe cleanup even when the result rejects.",
  CleanupReport:
    "Check whether work was released or quarantined. Inspect cancellation debt, remote uncertainty and transport acknowledgement before declaring cleanup complete.",
  LogicalOutcome:
    "Read the request outcome independently of socket completion. A preinitial failure has no accepted page to render.",
  executeSsr:
    "Execute through the engine during server rendering and return a public snapshot for hydration. Pass the request identity on the server only.",
  CallContext:
    "Carry request and operation IDs, tenant, cancellation and a monotonic deadline across a bounded operation.",
  TaskContext:
    "Use the verified identity and authorization result inside loaders. Reach registered sources through call so the engine owns every operation.",
  SourceContext:
    "Register the physical resource identity with the authority before dispatching business work.",
  Clock:
    "Provide a monotonic time base for deadlines and cancellable scheduling. Use the Node system clock in production.",
  Lease:
    "Represent a reserved unit of capacity. Its owner releases it idempotently once settlement is proven.",
  Encoded: "Pair a validated event with the bytes already reserved for its wire representation.",
  EventEncoder:
    "Turn a validated event into bytes once. The channel accounts for the byte length before publishing.",
  IdentityPort:
    "Resolve trusted server evidence into an identity before authorization. Declare the sources and maximum business calls used during resolution.",
  VerifiedIdentity:
    "Carry trusted tenant, principal, scope revision and validated per-query claims. Never copy this object into public data.",
  OperationAuthority:
    "Record intent, acquisition and settlement across the lifetime of a physical call. Keep uncertain receipts charged.",
  OperationReceipt:
    "Correlate a source operation with its owning generation. Preserve the same receipt through acquisition and settlement.",
  PhysicalOperations:
    "Account for startup, cancellation and probe work outside ordinary loaders. Share the authority and generation with the source.",
  SourceAdapter:
    "Register an implementation of a bounded physical source. Declare the capacity scope, batch limits and how cancellation is handled.",
  SourceOperation:
    "Expose the business result and settlement proof separately. A rejected result can leave physical work in progress.",
  SourceOperationSettlement:
    "Report what actually settled, the observed resource identity and any uncertainty after dispatch.",
  SourceSettlement:
    "Tell the authority whether an operation settled or remains debt. Preserve unknown remote outcomes even after local I/O ends.",
  SourceFailure:
    "Classify adapter failures with a bounded category and code. Keep upstream error text private.",
  QueryRejection:
    "Reject a query with a known application code at a validation or authorization boundary.",
  ErrorReport:
    "Read what failed in your own code: the error, the request ID that the client sees, the query, the stage and the group. Write it to your own log, never into an answer. Since 0.8.0.",
  ErrorObserver:
    "Receive one report per failed request or group. It runs inside the request, so return quickly. Its own errors are ignored. Since 0.8.0.",
  QueryRejectionCode:
    "Choose a bounded rejection reason. Keep the internal classification separate from the public HTTP problem.",
  BrowserRequest:
    "Describe a single query invocation before transport encoding. The transport adds the wire envelope.",
  BrowserResponse:
    "Expose a request ID, a byte iterable and an asynchronous release path. Close the response on every exit.",
  BrowserTransport:
    "Implement open to connect a store to a cancellable transport. Use fetchTransport for the standard HTTPS routes.",
  ClientError:
    "Branch on the client failure code to distinguish a local deadline, cancellation, interruption, rejection or invalid stream.",
  ClientRejection:
    "Read the HTTP status and allowlisted problem code after a rejected request. Never display raw upstream bodies.",
  ClientRun:
    "Cancel just one generation or await its settlement before teardown. Read results from the store snapshot.",
  ClientRunOptions:
    "Let an input rest before it is sent, for example while the user types. Since 0.8.0.",
  createPqeClient:
    "Configure a reusable browser client for one endpoint. Create independent stores for each owner.",
  PqeClient:
    "Share transport settings across components without sharing query results. Create a fresh store for each independent lifetime.",
  createQueryStore:
    "Construct an idle observable store. Subscribe before running the first query and dispose it when its owner leaves.",
  QueryStore:
    "Track one current generation and its progressive snapshot. A replacement run supersedes older data. Subscribe for updates rather than polling.",
  StoreOptions:
    "Choose the contract, requested groups, transport and client deadline. Opt into retaining the last completed page during refresh.",
  StoreSnapshot:
    "Render the current execution according to status. previousData belongs to the prior run and must stay separate from current patches.",
  fetchTransport:
    "Open a fetch-backed transport for the matching JSON or NDJSON route. Pair the endpoint and format explicitly.",
  FetchTransportOptions:
    "Select the URL and response format. Supply a fetch implementation for the host runtime or a function for per-request headers.",
  TransportInterruption:
    "Signal that an open transport failed before the response was complete. Preserve the cause locally.",
  TransportRejection:
    "Signal an HTTP rejection carrying only a validated public problem code and status.",
  Initial:
    "Render the required page and mark pending groups. Keep the request ID for all subsequent events.",
  Patch: "Merge one group of row results by ID. Process each requested group at most once.",
  Complete:
    "Inspect the terminal status and summary before treating a run as successful. A partial response may contain usable rows.",
  Interruption:
    "Identify the groups still pending when the stream ended without a valid completion.",
  ProgressiveEvent: "Switch on type to handle the three protocol v1 events in sequence.",
  PublicSnapshot:
    "Read the validated execution state for rendering or hydration. A missing completion cannot establish success.",
  BatchRow: "Associate one optional result with the exact base row it belongs to.",
  Summary: "Compare terminal cell counts with the validated page and requested groups.",
  PublicProblemCode:
    "Handle the sanitized problem vocabulary exposed to clients. Use a generic message for unrecognized failures.",
  EnrichmentResponse:
    "Receive the requested groups for a separately authorized set of IDs and check its summary.",
  JsonStructureLimits:
    "Bound nested data by depth, key count, array size and total nodes in addition to encoded bytes.",
  publicEnvelopeStructure:
    "Calculate structural bounds for the chosen envelope, page size and number of groups.",
  publicValueStructure:
    "Inspect the built-in structural bounds for one public value before designing a nested payload.",
  parseNdjson:
    "Decode byte chunks into bounded JSON records. Pass every record through a reducer to validate its business shape and sequence.",
  PqeFramingError:
    "Inspect the framing error code when byte decoding or line limits reject a stream.",
  ProgressiveReducer:
    "Validate the request ID, order, row membership and terminal summary while applying events. Call end at EOF.",
  summarize:
    "Compute cell counts for a known page size and group count using validated loader results.",
  validateEnrichment:
    "Check a complete enrichment payload against the group list, authorized IDs and request ID before merging it.",
  validatePublicSnapshot:
    "Validate untrusted snapshot data against the contract and requested groups before hydrating the UI.",
  serializePublicSnapshot:
    "Validate and escape public state for an application/json script element. Read the text back with JSON.parse.",
  ndjsonEncoder: "Create an event encoder that terminates every serialized event with a newline.",
  systemClock:
    "Use Node's monotonic clock and cancellable scheduler for engine and adapter deadlines.",
  QueryServer:
    "Expose an engine over HTTPS. Configure TLS and drain windows, verify sources and then start listening.",
  QueryServerOptions:
    "Configure certificates, shutdown deadlines, optional observations and private metrics callbacks.",
  readRequestBody:
    "Read a bounded JSON request under the call context deadline when implementing a custom Node host.",
  writeBounded:
    "Write one byte buffer to a Node response and wait for backpressure to clear within the idle budget.",
  IdentityProjection: "Select one verified claim and validate its shape for a particular query.",
  OidcOptions:
    "Bind trusted public keys, issuer, audience, algorithms, token freshness and projections to a local verifier.",
  OidcIdentityPort:
    "Verify bearer JWTs against a local public key set and return only the chosen projection to query code.",
  HttpProvider:
    "Observe readiness and close the started provider during shutdown. Keep the handle for the entire server lifetime.",
  ProviderContext:
    "Use the provider cancellation signal and remaining deadline during bounded computation.",
  ProviderHandler:
    "Own the entire calculation inside the provider runtime. Join all work before returning or rejecting.",
  HttpProviderConfig:
    "Configure the private TLS listener, trusted runtime receipts and durable settlement ledger.",
  httpProviderConfigSchema:
    "Validate provider configuration before starting a listener. Keep credentials and key material server-side.",
  startHttpProvider:
    "Start the durable HTTPS provider with a typed runtime-owned handler. Await startup and check readiness before sending traffic.",
  SqlVariant:
    "Register fixed PostgreSQL text with positional parameters, row validation and hard row and byte caps.",
  MysqlVariant:
    "Register one read-only MySQL statement with prepared placeholders, typed parameters and bounded output.",
  MongodbVariant:
    "Register one find or aggregate over named collections. The text is fixed; param marks the places of values. Writing stages and server-side JavaScript stop the start. Since 0.9.0.",
  MongodbDocument:
    "Write a filter, a projection, a sort order or a stage as a plain object, with param where a value belongs. Since 0.9.0.",
  MongodbParameter:
    "The marked place of a value in a registered query. Create it with param. Since 0.9.0.",
  MongodbParameterType:
    "What a text becomes in the database: objectId, date, uuid, decimal or long. Without a type the value stays as it is. Since 0.9.0.",
  param:
    "Mark the place of one value, or of one list of values, in a registered MongoDB query. A value is only data there: an object is refused, and a text that begins with $ never names a field. Since 0.9.0.",
  GrpcMethod:
    "Pair a fixed unary RPC path with request and response schemas and Protobuf codecs. The adapter handles framing.",
  RedisLookup:
    "Allowlist a tenant-scoped GET or HMGET operation. Keep the key prefix on the server.",
  RestSource:
    "Read JSON from an ordinary HTTPS service through routes registered at startup. Values fill places in a route and never change it; 404 gives null. Since 0.8.0.",
  RestSourceOptions:
    "Name the service, its routes and its credentials. Sizes, breaker and admission have defaults that a profile or a single field replaces. Since 0.8.0.",
  RestCall:
    "Name a registered route and supply the values of its places, its query string and, for POST, its JSON body. Since 0.8.0.",
  GraphqlSource:
    "Read from a GraphQL service through queries registered at startup. An error in the answer fails the call unless it asks for a partial answer. Since 0.9.0.",
  GraphqlSourceOptions:
    "Name the service, its queries, its credentials and the error codes that mean an outage. Sizes, breaker and admission have defaults, as for RestSource. Since 0.9.0.",
  GraphqlCall:
    "Name a registered query and supply its variables. Ask with partial for what arrived next to an error. Since 0.9.0.",
  GraphqlError:
    "Find the place and the code of one failure in a partial answer. The message of the service is left out, because it can quote variables. Since 0.9.0.",
  graphqlPartial:
    "Describe the answer to a call with partial: true. It holds data, checked by your schema, and a list of errors. Since 0.9.0.",
  graphqlErrorAt:
    "Find the first error that affects one value: at the value, inside it or around it. An error without a place affects every value. Since 0.9.0.",
  HttpSource:
    "Send every call as a POST to one fixed HTTPS endpoint. Select local I/O accounting, or verified remote settlement for a cooperative provider. Use RestSource for an ordinary service with several addresses.",
  HttpSourceOptions:
    "Configure HttpSource with the fields of HttpSourceConfig. Only id, endpoint, ca and token are required. Since 0.8.0.",
  PostgresSourceOptions:
    "Configure PostgresSource with the fields of PostgresSourceConfig. Port, server name, sizes and generation have defaults. Since 0.8.0.",
  PostgresSource:
    "Run one registered statement per call under tenant RLS in a read-only transaction. Verify every session before serving traffic.",
  MysqlSource:
    "Read through a tenant-specific MySQL 8.4 account. Allow a worker and a control connection per slot for active cancellation.",
  MongodbSource:
    "Read documents through one read-only MongoDB user per tenant. A slot is free again when the server has answered; cancellation stops the command on the server. Since 0.9.0.",
  GrpcSource:
    "Issue one unary RPC over verified TLS using the registered method ID. Validate the decoded response before publication.",
  RedisSource:
    "Read bounded tenant-scoped keys over TLS. Preserve null for missing values and use one ACL account per tenant.",

  PqeProvider:
    "Provide a browser client to descendants. Keep the client stable while the endpoint and authentication scope are unchanged.",
  PqeProviderProps: "Pass the shared client and the React subtree that should use it.",
  usePqeClient:
    "Read the nearest provided browser client inside the component. Use it to create an independently owned store.",
  useOwnedQuery:
    "Create one store for the component and release ownership on unmount. Keep the factory pure and run the query after mounting.",
  useQueryStore:
    "Subscribe to an existing store while the component is mounted. The caller retains responsibility for cancellation and disposal.",
  injectPqeClient: "Resolve the nearest Angular PQE client during injection.",
  providePqeClient:
    "Register a browser client with Angular dependency injection at the desired application or component scope.",
  injectQuerySignal:
    "Track an externally owned store as a signal. Read the signal in a template and let the external owner manage disposal.",
  injectOwnedQuery:
    "Create a store and a snapshot signal in an Angular injection context. Ownership follows the view lifetime.",
  executeNextQuery:
    "Run request-scoped server rendering in the Next.js App Router. Pass the resulting public seed across the server component boundary.",
  sharedPqe:
    "Keep one instance per process, although Next.js copies your module for every route and page. It starts at the first request, never during a build, and repeats a failed start. Since 0.8.0.",
  SharedPqe:
    "Call it in every route and page to get the instance. Call its close when the process receives SIGTERM. Since 0.8.0.",
  serverPackages:
    "Pass this list to serverExternalPackages in next.config, so that Next.js does not bundle the server packages. Since 0.8.0.",
  NextQuerySeed:
    "Send the requested groups and validated public snapshot to a client boundary for hydration.",
  NextQueryBoundary:
    "Associate a request-specific seed with the refresh endpoint. Mount the consumer under this boundary.",
  NextQueryBoundaryProps:
    "Configure the seed, refresh URL and client deadline for a subtree. Enable previousData only within the same authorization scope.",
  useNextQuery:
    "Hydrate the contract from the nearest boundary. Trigger subsequent runs explicitly with the returned store.",
  BoundedTelemetry:
    "Collect allowlisted events and bounded diagnostic samples for registered query IDs. Optionally mirror aggregates to an external meter.",
  ExecutionTrace:
    "Start child source spans and finish the execution span with the logical outcome and first cleanup report.",
  ExecutionTracing:
    "Provide a trace factory to the engine. Each request gets an independent execution span.",
  ExecutionTraceMode:
    "Label the delivery path on an execution span without including request payloads.",
  openTelemetryInstruments:
    "Inspect metric names, units and instrument metadata before configuring the host exporter.",
  OpenTelemetryMeter:
    "Implement the subset of a host meter needed to create counters, histograms and observable gauges.",
  openTelemetryMetrics:
    "Bridge an existing OpenTelemetry meter to the bounded telemetry collector. Register a provider and exporter in the host.",
  OpenTelemetrySpan:
    "Provide an SDK span supporting attributes, failure status and explicit completion.",
  openTelemetryTracing:
    "Adapt the host tracer and active context to PQE execution tracing. Supply it independently of the metrics exporter.",
  OpenTelemetryTracingOptions:
    "Connect tracer, context lookup and parent span binding from the same host SDK.",
  PhaseRecord: "Read a validated timing and outcome sample for a phase of execution.",
  phaseRecordSchema:
    "Validate phase measurements before accepting them into a diagnostics pipeline.",
  ResourceMetrics:
    "Render a validated worker sample as Prometheus text using a fixed set of source names.",
  SanitizedSourceTrace:
    "Observe the logical or physical phase of a source call without exposing arguments or results.",
  SourceCallTrace: "Complete one source child span with a bounded outcome and reason.",
  SourceCallTraceResult:
    "Pass the phase outcome and reason to the trace owner when a source call ends.",
  sourceTraceSchema: "Check the fields and bounded vocabulary of a source observation.",
  Telemetry:
    "Supply the engine's observation callbacks. Keep them fast and isolate exporter failures from query work.",
  TelemetryAttributes:
    "Attach bounded string dimensions to a metric. Exclude tenant, principal, operation and request IDs.",
  TelemetryCounterName: "Select a cumulative metric family for count operations.",
  telemetryCounterNames: "Enumerate all supported counter families when mapping exported metrics.",
  TelemetryEvent: "Record one named measurement with its value and bounded labels.",
  TelemetryGaugeName: "Select a gauge family for the current high-water reading.",
  telemetryGaugeNames: "Enumerate the supported gauge families for resource dashboards.",
  TelemetryHistogramName: "Select a distribution for elapsed time observations in seconds.",
  telemetryHistogramNames: "Enumerate latency families before configuring buckets in a meter.",
  TelemetryMetricsExporter:
    "Implement the counter, histogram and gauge bridge for a host metrics backend.",
  TelemetryPhase:
    "Report elapsed time, kind and classification for one phase. Preserve milliseconds until converting at the exporter boundary.",
  TerminalRecord:
    "Distinguish transport completion, logical completion and physical cleanup for a single HTTP request.",
  terminalRecordSchema: "Validate terminal observations before using them in internal diagnostics.",
  WorkerMetrics:
    "Describe one worker's readiness, memory usage and owned resources at sampling time.",
  workerMetricsSchema:
    "Validate a complete worker sample before rendering it. Missing measurements cannot be assumed zero.",
  AuthorityClient:
    "Connect a worker to the controller. Verify its grant before accepting business traffic and keep the client alive through cleanup.",
  AuthorityToken:
    "Bind leadership to an owner and epoch. A replacement leader must use its own epoch for every mutation.",
  compilePhysicalBudget:
    "Compute reserved and remaining connections for one physical server, counting concurrent generations and operational reserve.",
  ControlDispatchBudget:
    "Forward the remaining monotonic deadline and abort signal into a controller command.",
  ControlEndpoint:
    "Accept authenticated controller commands and look up stored outcomes separately when an acknowledgement is lost.",
  ControlInstallationStep:
    "Pair an installation version with its expected digest and SQL for infrastructure review.",
  controlInstallationSteps:
    "Review the ordered control ledger installation sequence with the database owner. Reading the array performs no database work.",
  ControlOperationFunctionDefinition:
    "Compare an installed database function's signature, result and body with the expected definition.",
  ControlServer:
    "Serve a control endpoint over private HTTPS. Keep controller commands off the public query routes.",
  CoordinationConfig:
    "Configure the controller's PostgreSQL connection, authority lease and generation bounds.",
  coordinationConfigSchema:
    "Validate private controller configuration before opening the control store.",
  CoordinationService:
    "Run authority election and renewal over a shared store. Check readiness and leadership before processing mutations.",
  DockerRuntimeFencer:
    "Fence a specifically bound Docker runtime and produce a verifiable retirement receipt. Keep signing material isolated from workers.",
  DockerRuntimeTarget:
    "Select the trusted local Docker target used by the fencing service. Bind this configuration outside the request path.",
  FileFencingJournal:
    "Persist progress for the exact runtime binding across fencer restarts. Protect the directory and key from worker access.",
  GenerationAdmission:
    "Describe the physical reservations and runtime identity requested by one worker generation.",
  PostgresCoordinationStore:
    "Persist authority, worker reservations, operation transitions and command outcomes in the control database.",
  PostgresSettlementProbe:
    "Check whether identified PostgreSQL backends have disappeared using an independent connection to the expected server.",
  PublicRuntimeReceiptVerifier:
    "Check signed fencing receipts against the trusted public key and allowed artifacts without possessing the signing key.",
  referenceControlBudget:
    "Inspect the example physical allocation for shared control and provider connections. Recalculate for your topology.",
  referenceSourceBudget:
    "Inspect the reference worker, cancellation, probe and reserve allocations for a source server.",
  registeredSessionBorrowV1AttestationSql:
    "Inspect the attestation statement for the version 1 registered-session borrow function.",
  registeredSessionBorrowV1Query:
    "Inspect the prepared statement name and SQL for borrowing an already registered session under version 1.",
  RuntimeBinding:
    "Identify exactly one generation, runtime, container and artifact when requesting retirement.",
  RuntimeFencer:
    "Produce a signed proof that the bound runtime has been fenced. Use separate settlement evidence for surviving external work.",
  RuntimeReceipt: "Carry a fenced action and signed proof for an exact runtime binding.",
  RuntimeReceiptVerifier:
    "Check a runtime receipt before accepting it as part of retirement evidence.",
  SettlementProbe:
    "Require independent positive evidence for each physical resource under investigation.",
  SharedControlStore:
    "Implement transactional authority checks, generation admission, operation state transitions and authenticated outcome lookup.",
  SourceSettlementProbe:
    "Route settlement checks to a PostgreSQL probe or a configured cooperative HTTP provider.",
};

for (const source of ["Grpc", "Http", "Mongodb", "Mysql", "Postgres", "Redis"]) {
  const config = source + "SourceConfig";
  overview[config] = "Configure " + source + "Source on the server. " + overview[source + "Source"];
  overview[config[0].toLowerCase() + config.slice(1) + "Schema"] =
    "Validate the " +
    config +
    " object before registration. Use safeParse to report invalid fields without logging their values.";
}

for (const [prefix, purpose] of Object.entries({
  controlLedger: "control ledger",
  providerLedger: "provider receipt ledger",
  controlOperationV6: "version 6 operation functions",
  controlOperationV7: "version 7 operation functions and shared command lock",
  controlOperationV8: "version 8 operation functions",
  controlOutcomeLookup: "original command outcome lookup",
  controlOutcomeLookupV2: "version 2 command outcome lookup under the shared lock",
  registeredSessionBorrowV1: "version 1 registered session acquisition",
  registeredSessionBorrowV2: "version 2 registered session acquisition",
})) {
  overview[prefix + "Version"] =
    "Identify the installation record for the " +
    purpose +
    ". Compare it with the installed version before admitting traffic.";
  overview[prefix + "Digest"] =
    "Check the expected digest of the immutable definition for the " +
    purpose +
    ". Stop rollout on mismatch.";
  overview[prefix + "InstallSql"] =
    "Review the owner-managed SQL for the " +
    purpose +
    ". Importing this string does not install it. Keep DDL out of worker startup.";
  overview[prefix + "Definitions"] =
    "Compare installed function signatures, bodies and return types with the " +
    purpose +
    " during attestation.";
}

export const operations = {
  constructor: "Create an instance and retain it for the lifetime described above.",
  open: "Open one request and return its owned response. Pass cancellation through to the underlying reader.",
  close:
    "Finish owned work and release local resources. Closing alone cannot prove remote settlement.",
  cancel: "Signal cancellation. Await settlement separately before releasing resources.",
  headers: "Build additional request headers at dispatch time.",
  createStore: "Bind a query and its budget to this client's transport.",
  getSnapshot: "Read the current immutable view for rendering.",
  getServerSnapshot: "Read the initial server view used for hydration.",
  diagnostics: "Inspect bounded operational state without changing ownership.",
  subscribe: "Register a change listener and call the returned unsubscribe function on teardown.",
  retainOwner: "Retain a store owner and release it with the returned callback.",
  run: "Start a generation with validated input and return its cancellation and settlement handle.",
  dispose: "Terminate store ownership and cancel outstanding reads. Await settled afterwards.",
  settled: "Wait for outstanding reads and cleanup before tearing down the host.",
  intentTimings: "Read the latest timing diagnostics for control intents.",
  metadataDispatches: "Inspect metadata dispatch counts separately from business requests.",
  healthy:
    "Check whether new work can safely be admitted. Investigate debt before restoring service.",
  verify: "Check the configured identity or evidence before using this resource.",
  verifyAll: "Require positive settlement proof for every supplied resource.",
  begin: "Record a new physical intent before the business operation starts.",
  beginRegistered: "Bind an intent to an already verified session before borrowing it.",
  acquired: "Acknowledge the acquired resource identity before dispatch.",
  settle: "Record proof of settlement or retain a debt entry when proof is incomplete.",
  dispatch: "Authenticate and process a bounded controller command.",
  lookup:
    "Recover a stored result after an uncertain acknowledgement without repeating the operation.",
  listen: "Bind the configured TLS service and await successful startup.",
  fetch:
    "Answer the three query routes for a Web Request, for example in a Next.js route handler. Pass the request with its body unread and return the response at once. Every other path gets 404.",
  handler:
    "Answer the three query routes in the host's server and pass every other request to next. Mount it before any parser that reads the body.",
  evidence:
    "Return the identity evidence of a request instead of its Authorization header, for example a verified session. Since 0.8.0.",
  explain: "Read the effective settings of every query and source as plain data.",
  sources: "Create the sources with the clock, generation and authority of the engine.",
  elect: "Attempt leadership and check the returned election result before serving commands.",
  publicKey: "Read the public verification material for receipt consumers.",
  runtimeId: "Resolve the trusted runtime identifier before matching a binding.",
  fence: "Fence the exact runtime and retain the returned proof for retirement.",
  read: "Read the persisted fencing record for this binding.",
  write: "Persist the next fencing record before proceeding.",
  metrics: "Collect a private operational sample for the requested physical servers.",
  renew: "Extend the current authority lease while its epoch is valid.",
  resign: "Relinquish the specified leadership epoch without releasing existing debt.",
  authenticate: "Verify the worker credential for the named generation.",
  bindBoot: "Bind the worker boot to its runtime and return a scoped grant.",
  scopedAuthenticatedOutcome: "Authenticate a worker and look up its scoped command result.",
  scopedOutcome: "Read a recorded outcome restricted to the specified scope.",
  configureBudget: "Register the physical allocation before admitting workers.",
  admit: "Reserve the complete generation against the physical budget.",
  transition: "Apply a permitted generation state change under the active epoch.",
  dispatchAuthenticatedOperation:
    "Check the worker identity and apply an operation under authority.",
  retire: "Retire a fenced generation only after all required proofs have been checked.",
  outcome: "Read the recorded result for a command ID.",
  snapshot: "Inspect the current state without changing it.",
  remainingMs: "Read the remaining monotonic budget before starting more work.",
  throwIfExpired: "Stop at the call boundary when cancellation or expiry has occurred.",
  now: "Read the current clock value in milliseconds.",
  schedule: "Schedule one callback and retain the returned cancellation function.",
  encode: "Serialize the validated value to the expected bytes.",
  decode: "Decode a single unframed Protobuf payload for schema validation.",
  transportClosed: "Acknowledge actual transport closure so the engine can finish cleanup.",
  readRequest: "Read the untrusted envelope under the preparation deadline.",
  readIdentity: "Read server-controlled authentication evidence for identity resolution.",
  phase: "Record one classified timing observation.",
  report:
    "Pass an unexpected error to onError. Expected failures, such as a refusal or a deadline, are dropped.",
  memoryPlan: "Estimate admission costs without running the query.",
  drain: "Stop admission. By default also request cancellation of accepted work.",
  execute: "Start a registered query and retain its handle through transport cleanup.",
  enrich: "Start a separately authorized enrichment request for existing IDs.",
  load: "Load one bounded batch and preserve one result per ID.",
  resolve: "Verify the evidence and return trusted claims for this query.",
  release: "Return the held capacity once settlement has been confirmed.",
  authorize:
    "Decide access from the trusted identity and validated input, including requested enrichment IDs.",
  pageSize: "Derive the bounded number of requested base rows.",
  get: "Resolve a registered ID or reject an unknown query.",
  values: "Enumerate the registered runtime definitions.",
  startOrder: "Sort requested groups into the order in which the engine starts them.",
  prepare: "Validate the request and perform authorization before loading rows.",
  loadRoot: "Obtain and validate the required page before optional groups.",
  loadGroup: "Resolve one group for the authorized page or enrichment IDs.",
  parse: "Validate an external value or throw on invalid data.",
  featureEnabled: "Check support before selecting an optional adapter capability.",
  intentIdentity: "Describe the intended resource to the operation authority.",
  reserve: "Acquire a session reservation before starting work.",
  start: "Start a source operation and keep its settlement promise separate from its result.",
  call: "Dispatch through a declared source and validate its result with the supplied schema.",
  emit: "Record one bounded metric observation.",
  terminal: "Report the final transport, logical and cleanup outcome once.",
  span: "Record a sanitized source observation.",
  preDispatchDebt: "Track an unresolved intent before business dispatch.",
  group: "Read validated results for one requested group using its value schema.",
  accept: "Validate and apply the next event or reject a protocol violation.",
  end: "Finish input and check for a valid completion at EOF.",
  interrupt: "Mark an unfinished stream as interrupted and preserve pending groups.",
  prometheus: "Render a private Prometheus scrape in text format.",
  exportFailures: "Read the count of exporter failures isolated from query execution.",
  startSource: "Create a child span for one source operation.",
  createCounter: "Register an additive measurement instrument.",
  createHistogram: "Register an instrument for distributions.",
  createObservableGauge: "Register an instrument for sampled gauge values.",
  setAttribute: "Attach a bounded string dimension to the current span.",
  setStatus: "Record failure on the current span.",
  render: "Validate a worker sample and return Prometheus exposition text.",
  count: "Increment a counter using bounded attributes.",
  observe: "Report an elapsed duration in seconds.",
  gauge: "Record the current gauge measurement.",
  onPhase: "Observe execution phases without blocking the request.",
  onTerminal: "Handle the terminal observation in place of the engine collector.",
  metricsSummary: "Provide a private authenticated metrics summary.",
  onDrain: "Observe the progress of server shutdown.",
};

export const meanings = {
  address: "Address, port and certificate of the listener.",
  accepted: "Observer called when bytes are accepted for writing.",
  amount: "Measurement increment in the instrument's unit.",
  args: "Batch scope and IDs. Narrow by mode before using base items.",
  attributes: "Bounded metric labels without request or tenant identifiers.",
  authority: "Owner recording intent, physical identity and settlement.",
  authorization: "Private authentication evidence for the service.",
  binding: "Exact worker generation and runtime identity.",
  body: "Validated command payload for this operation.",
  budget: "Remaining time and cancellation scope for dispatch.",
  bytes: "Encoded bytes for the current write or event.",
  callback: "Work to run when the scheduled delay expires.",
  cancelAccepted: "Request cancellation of existing work while draining.",
  candidate: "Unique identity of the controller seeking leadership.",
  category: "Bounded origin of the upstream failure.",
  cause: "Original local error. Do not send it to the caller.",
  cells: "Validated optional results across the requested groups.",
  chunks: "Byte stream. A chunk may span multiple lines or split a character.",
  cleanup: "Disposition observed after logical completion.",
  client: "Browser client carrying the endpoint and transport settings.",
  clock: "Monotonic scheduler shared with the engine.",
  code: "Bounded error classification for the caller.",
  codec: "Translate between query data and the upstream wire representation.",
  command: "Controller operation and its correlation identifiers.",
  commandId: "Stable identifier used to match a command to its recorded outcome.",
  config: "Validated server-owned adapter configuration.",
  configs: "Trusted PostgreSQL sources to inspect for settlement.",
  context: "Parent scope carrying the operation's identity and budget.",
  contract: "Shared validators, query ID and publication limits.",
  count: "Number of base rows.",
  create: "Factory that returns a new object. The function that takes the factory owns the result.",
  credential: "Private credential scoped to this worker.",
  definition: "Server callbacks, authorization and policy for the contract.",
  delayMs: "Delay in milliseconds before scheduling the callback.",
  directory: "Private persistent journal directory.",
  engine: "Configured engine shared by this server.",
  event: "Observation or event to encode or record.",
  evidence: "Server-supplied identity evidence for verification.",
  expectedHash: "Digest expected for the original command.",
  fencer: "Verifier for signed runtime retirement evidence.",
  format: "Select the representation matching the route.",
  generation: "Owner generation for the physical reservation.",
  groupCount: "Number of distinct groups requested.",
  groups: "Contract group names selected for this run.",
  handler: "Validated computation owned entirely by the provider.",
  hash: "Digest binding this operation to its original contents.",
  host: "Server address. Use loopback for local examples.",
  id: "Stable identifier used for lookup.",
  data: "Schema for the data of a GraphQL answer, without its envelope.",
  errors: "The errors of a partial GraphQL answer.",
  identities: "Exact physical identities requiring independent proof.",
  identity: "Resource identity observed at acquisition.",
  idleMs: "Maximum wait for a blocked response writer, in milliseconds.",
  ids: "Authorized base row IDs expected in the response.",
  images: "Trusted artifact and image bindings.",
  input: "Request data for this operation. Validate before use.",
  intent: "Expected resource metadata recorded before dispatch.",
  journal: "Durable record of fencing progress.",
  key: "Private key material supplied by the infrastructure owner.",
  kind: "Operation category used for accounting.",
  limits: "Bounds applied during validation and publication.",
  listener: "Callback that reads a fresh snapshot after changes.",
  lookups: "Allowlisted key names and Redis read commands.",
  maxActive: "Maximum simultaneously owned physical control operations.",
  message: "Single unframed Protobuf response.",
  meter: "Host SDK meter used to create instruments.",
  methods: "Registered RPC paths and typed codecs.",
  mode: "Delivery path used to label this execution.",
  name: "Registered name to select.",
  names: "Group names expected in the response.",
  next: "Called for requests that are not ours, or with an error of the host. Without it they get 404 or 500.",
  options: "Initialization settings for this instance.",
  outcome: "Logical completion classification.",
  output: "Schema for the response from this call.",
  owner: "Controller identity associated with the current epoch.",
  pageSize: "Requested number of base rows.",
  physical: "Accountant for startup, cancellation and settlement probes.",
  port: "TCP port for the configured listener or upstream.",
  postgres: "Backend identity probe for PostgreSQL operations.",
  probe: "Independent verifier of physical settlement.",
  props: "Component inputs and children.",
  providers: "Cooperative HTTP sources with settlement support.",
  publicKey: "Trusted public key for verifying receipts.",
  queries: "Query definitions or registered IDs accepted by this instance.",
  query: "Registered query identifier.",
  queryId: "Identifier used to select the trusted projection.",
  raw: "Untrusted input checked at this boundary.",
  reason: "Bounded reason for cancellation or failure.",
  receipt: "Original operation or retirement proof to verify.",
  record: "Observation to validate and retain.",
  renewEveryMs: "Leadership renewal interval in milliseconds, at least 100.",
  report: "Consumer of observable instrument readings.",
  request: "Current request and its validated inputs.",
  requestId: "Correlation ID shared across this request's events.",
  requiresActive: "Require an active generation before applying the operation.",
  response: "Node response owned by the active handler.",
  result: "Validated result or outcome of this operation.",
  sample: "One worker resource observation.",
  schema: "Validator for the expected value.",
  seconds: "Elapsed time converted to seconds.",
  serverIds: "Physical servers included in the sample.",
  service: "Private authenticated control endpoint.",
  settlement: "Proof or debt disposition bound to the operation receipt.",
  signal: "Abort signal owned by the caller.",
  source: "Registered source ID for this task.",
  sourceId: "Stable source identifier used by the authority.",
  sources: "Sources admitted by this owner.",
  state: "Requested generation lifecycle state.",
  status: "HTTP status or terminal state for this outcome.",
  store: "Instance whose lifetime remains with its owner.",
  target: "Trusted local runtime destination.",
  timeoutMs: "Upper time bound in milliseconds, still subject to the parent deadline.",
  tls: "Private TLS certificate and key for this listener.",
  token: "Authority owner and epoch required for this command.",
  value: "Value to validate or measure.",
  variants: "Server-owned allowlist of SQL statements and schemas.",
  work: "Operation that must join its physical work before reporting settlement.",
  base: "Strict schema for a single required row, including a unique string ID.",
  endpoint: "Same-origin path or verified service URL.",
  groupsSchema: "Map each deferred field name to its public value schema.",
  previousData: "Keep the previous completed page visible while refreshing.",
  clientBudgetMs:
    "Local client deadline, an integer from 1 to 30000 milliseconds, or to 10000 in 0.7.2 and earlier.",
  initialSnapshot: "Validated public state for the first render.",
  transport: "Owner of request opening and response cleanup.",
  policy: "Scheduling and deadline policy enforced by the engine.",
  shape: "Rows and value sizes from which the byte budgets are calculated.",
  shutdown: "How long running requests may finish and when the rest is cut.",
  streamedTogether:
    "Groups of the largest page that can always run at once. Null for a query without a root.",
  requestsInMemory: "Requests for the largest page with all groups that fit in memory at once.",
  authorizationSources: "Names the authorization step may call.",
  authorizationMaxBusinessCalls: "Maximum admitted calls during authorization.",
  identityContext: "Schema for the projected trusted claims.",
  authorizationOutput: "Schema for the scope delivered to loaders.",
  runOptions: "How long the input rests before it is sent.",
  root: "Required page loader, declared source, call count and deadline.",
  enrichment: "Allow a second authorized request for existing IDs.",
  groupOrder:
    "Groups that start before all others; the rest start by timeout, the shortest first. Since 0.8.0.",
  registry: "Validated query definitions indexed by ID.",
  encoder: "Convert each event into its bounded wire bytes.",
  tracing: "Optional execution and source span factory.",
  telemetry: "Observer for timing, resource and terminal records.",
  preparationCapacity: "Slots for identity and authorization.",
  capacity: "Concurrent physical work slots for this source.",
  tenantCapacity: "Slots that one tenant may use at most. Since 0.8.0.",
  rootReserve: "Capacity protected for required work.",
  maxQueuedTasks: "Maximum tasks waiting for admission.",
  failureScope:
    "Whether unproven work closes the engine or only this optional source. Since 0.8.0.",
  maxDurationMs: "Maximum duration in milliseconds.",
  maxRows: "Maximum result rows accepted from this statement.",
  maxBytes: "Maximum encoded result size in bytes.",
  maxBodyBytes: "Upper bound on the upstream body in bytes.",
  parameters: "Tuple schema matching the statement placeholders in order.",
  row: "Schema applied to each returned row.",
  text: "Fixed SQL with bound placeholders. Keep it on the server.",
  serverId: "Identity of the expected physical server.",
  servername: "DNS identity checked against the TLS certificate.",
  ca: "Trusted CA certificate supplied by the host.",
  password: "Private account secret. Never expose it to UI code.",
  user: "Least-privilege database role.",
  database: "Expected database name.",
  expectedMajor: "Verified PostgreSQL major version.",
  rlsRelations: "Schema-qualified tables requiring forced tenant policies.",
  cleanupMs: "Time available to confirm physical cleanup.",
  cleanupReserveMs: "Time held back from the statement for cleanup.",
  tenants: "Trusted tenant-to-account mappings.",
  issuer: "Trusted JWT issuer URL.",
  audience: "Expected token recipient.",
  algorithms: "Explicit allowed signature algorithms.",
  jwks: "Local set of trusted public verification keys.",
  projections: "Map each query ID to its allowed claim and schema.",
  maxTokenAgeSeconds: "Maximum age measured from the issued-at claim.",
  clockToleranceSeconds: "Allowed clock skew for verification.",
  drainMs: "Grace interval before escalating shutdown.",
  hardCutoffMs: "Upper bound for cutting off remaining transports.",
  defer: "Optional group names requested with the base page.",
  deliveryMode: "Stream events or reserve space for an aggregate response.",
  grant: "Verified authority grant for this worker.",
  leaseMs: "Authority lease duration in milliseconds.",
  groupsMap: "Value validators keyed by optional group name.",
};
export const risks = {
  core: [
    "Reject invalid definitions during startup. At runtime check the logical outcome, then the cleanup report.",
    "A timeout or cancelled request can still own capacity. Do not retry a business call to resolve uncertainty.",
  ],
  browser: [
    "Invalid store options throw before a run. Inspect snapshot.error and snapshot.rejection for run failures.",
    "Release subscriptions and store ownership on unmount. Never reuse retained data across identities.",
  ],
  "core/protocol": [
    "Reject invalid membership, duplicate IDs and gaps in sequence numbers. EOF without complete is an interruption.",
    "Only merge validated events from the same request. Unavailable data is distinct from zero.",
  ],
  "core/telemetry": [
    "Inspect rejectedTelemetry and exportFailures() if observations disappear. Check the vocabulary and units before changing the exporter.",
    "Keep high-cardinality IDs and private data out of labels. Metrics cannot establish physical settlement.",
  ],
  coordination: [
    "Stop new dispatch on lost authority or an uncertain acknowledgement. Look up the recorded command outcome in its original scope.",
    "Keep reservations until independent proof. Installation SQL is for the database owner only.",
  ],
  node: [
    "Reject malformed bodies before dispatch. A failed write must cancel the owner and acknowledge actual transport closure.",
    "An accepted socket write does not establish client receipt. Keep metrics routes private.",
  ],
  oidc: [
    "Check issuer, audience, required claims, key ID and projection on AUTHENTICATION_FAILED. Do not echo token details.",
    "Verification uses local public keys. Rotate keys in the host and use wall time for JWT checks.",
  ],
  "provider-http": [
    "Reject startup on configuration or ledger mismatch. If readiness drops, stop routing and investigate unresolved receipts.",
    "Only runtime-owned computation belongs in a handler. An external job can outlive the provider.",
  ],
  "source-postgres": [
    "If verify fails, check the direct backend, server marker, role and forced RLS. INVALID_RESULT can mean the row or byte limit was exceeded.",
    "Rollback or independent backend absence is needed for cleanup. Destroying a client alone is insufficient.",
  ],
  "source-mysql": [
    "INVALID_MYSQL_VARIANT indicates an invalid registration. For SOURCE_DEBT check worker and control session evidence before resuming.",
    "Allow two connections per active slot. Account grants and separate databases enforce tenant isolation.",
  ],
  "source-mongodb": [
    "INVALID_MONGODB_VARIANT and MONGODB_QUERY_REFUSED stop the start; the second names what is not allowed. MONGODB_COLLECTION_MISSING and MONGODB_USER_TOO_POWERFUL reach onError with the first call.",
    "Allow two connections per active slot. SOURCE_DEBT means that a server died during a query or could not stop it in time. Grants separate the tenants.",
  ],
  "source-grpc": [
    "INVALID_GRPC_METHOD can indicate a duplicate ID or invalid path. Check terminal status, Protobuf codecs and response size on failure.",
    "Closing HTTP/2 proves only local I/O closure. A missing terminal status leaves the remote outcome unknown.",
  ],
  "source-http": [
    "Check the fixed endpoint, certificate name, trusted CA and body limit. In cooperative mode verify provider identity before routing.",
    "Local abort cannot establish remote settlement. Choose the correct capacity scope before registration.",
  ],
  "source-redis": [
    "Check the lookup ID, tenant ACL, namespace and certificate name. A missing field is a valid null result.",
    "Cancellation accounts for local I/O. Preserve null rather than converting missing data to zero.",
  ],
  next: [
    "Use a request-scoped server context and a matching contract. Check MISSING_NEXT_QUERY_BOUNDARY and INVALID_NEXT_SNAPSHOT on hydration failure.",
    "Only pass the validated public seed across the server boundary. Keep credentials server-side.",
  ],
  framework: [
    "For MISSING_PQE_PROVIDER check the ancestor provider and framework context. Inspect the store snapshot for transport failures.",
    "Subscribe during the framework lifecycle. A borrowed store must be disposed by its owner.",
  ],
};
export const failures = {
  defineContract:
    "UNKNOWN_QUERY_MODE rejects a mode that does not exist. TOO_MANY_GROUPS means the declared map exceeds maxGroups. Validate IDs, schemas and publication byte reservations before registering.",
  createPqe:
    "INVALID_DRAIN_POLICY, SOURCE_PLAN_EXCEEDS_CAPABILITY or a failed source verification rejects the start after every source is closed. SOURCE_PLAN_EXCEEDS_CAPABILITY means that a page or group may take longer, or ask for more rows, than its source accepts: shorten its timeoutMs or raise maxDurationMs of the source. SOURCE_CLOSE_FAILED means that closing failed too and carries all errors.",
  defineQuery:
    "MISSING_ROOT_DEFINITION means that a query without enrichment has no root. GROUPS_CANNOT_RUN_TOGETHER means that the buffer cannot hold the parallel groups of the mode. Allow fewer rows or smaller values, or set maxConcurrentGroups to the real number. Check MISSING_GROUP_DEFINITION, MISSING_GROUP_SCHEMA and INVALID_GROUP_DEFINITION against the contract. Review source names for INVALID_AUTHORIZATION_SOURCES and budgets for INVALID_CALL_OR_DEADLINE_POLICY. Group batch size must cover the maximum page size. INVALID_GROUP_ORDER means groupOrder repeats a name or lists an undeclared group.",
  QueryRegistry:
    "Register 1–64 unique definitions. Duplicate IDs throw DUPLICATE_QUERY_ID. An unknown lookup raises QUERY_NOT_FOUND.",
  executeSsr:
    "Handle execution rejection or SSR_EXECUTION_FAILED before rendering. On SSR_CLEANUP_UNCONFIRMED do not hydrate. Keep the failed execution under observation and inspect its cleanup disposition.",
  compilePhysicalBudget:
    "DUPLICATE_PHYSICAL_ALLOCATION rejects repeated names. PHYSICAL_SERVER_BUDGET_EXHAUSTED means the plan exceeds available connections.",
  AuthorityClient:
    "WORKER_GRANT_MISMATCH or WORKER_NOT_ADMITTED must stop startup. Reconcile uncertain operations before reusing a generation.",
  QueryStore:
    "INVALID_STORE_OPTIONS rejects duplicate or unknown groups and invalid budgets. STORE_RUN_LIMIT means the store is disposed. In 0.7.2 and earlier it can also mean that two earlier reads are still closing.",
  fetchTransport:
    "INVALID_QUERY_ENDPOINT rejects unsafe paths. Check the response protocol version, request ID and content type before consuming.",
  writeBounded:
    "WRITE_FAILED rejects a closed response or a write above 524288 bytes. Stop writing and cancel the execution on failure.",
  ProgressiveReducer:
    "end throws MISSING_COMPLETE on early EOF. Call interrupt on the unfinished reducer. Interrupting a terminal reducer throws NOT_INTERRUPTIBLE.",
};

export const examples = {
  defineContract:
    'const contract = defineContract({\n  id: "items.list.v1", input: z.strictObject({}),\n  base: z.strictObject({id: z.string()}), groups: {}\n});',
  defineQuery:
    "const query = defineQuery(definition);\nconst registry = new QueryRegistry([query]);",
  QueryRegistry:
    "const registry = new QueryRegistry([query]);\nconst registered = registry.get(query.id);",
  GenericQueryEngine:
    'const engine = new GenericQueryEngine(options);\nconst plan = engine.memoryPlan({\n  query: "boards.items.v1", pageSize: 20, defer: ["activity"]\n});',
  PhysicalOperations:
    "const physical = new PhysicalOperations(authority, systemClock, config.generation);",
  executeSsr: 'const page = await executeSsr(engine, boardContract, ["activity"], request);',
  QueryRejection: 'throw new QueryRejection("FORBIDDEN");',
  SourceFailure: 'throw new SourceFailure("invalid_response", "INVALID_RESULT");',
  createPqeClient:
    'const client = createPqeClient({endpoint: "/v1/query/ndjson", format: "ndjson"});',
  createQueryStore:
    'const store = createQueryStore({\n  contract: boardContract, groups: ["activity"], transport, clientBudgetMs: 3000\n});',
  fetchTransport:
    'const transport = fetchTransport(boardContract, {\n  endpoint: "/v1/query/ndjson", format: "ndjson"\n});',
  QueryStore:
    'const store = new QueryStore(options);\ntry {\n  await store.run({board: "main", size: 20}).settled;\n  render(store.getSnapshot());\n} finally {\n  store.dispose();\n  await store.settled();\n}',
  TransportRejection:
    "if (error instanceof TransportRejection) showProblem(error.status, error.code);",
  TransportInterruption: "if (error instanceof TransportInterruption) showInterrupted();",
  PqeFramingError: "if (error instanceof PqeFramingError) reportFramingError(error.code);",
  ndjsonEncoder: "const encoder = ndjsonEncoder();\nconst bytes = encoder.encode(event);",
  readRequestBody: "const body = await readRequestBody(request, context);",
  writeBounded: "await writeBounded(response, bytes, policy.writeIdleTimeoutMs);",
  systemClock:
    "const started = systemClock.now();\nawait run();\nconst elapsedMs = systemClock.now() - started;",
  createPqe:
    "const pqe = await createPqe({ memoryBytes, queries, sources, identity });\napp.use(pqe.handler);",
  processAuthority: "const authority = processAuthority(generation);",
  queryModes:
    "const { shape, policy } = queryModes.card;\nconst together = policy.maxConcurrentGroups;",
  QueryServer:
    'const server = new QueryServer(engine, options);\nawait server.listen("127.0.0.1", 8443);',
  OidcIdentityPort: "const identity = new OidcIdentityPort({...options, now: Date.now});",
  summarize: 'const summary = summarize(1, 1, [{status: "ready", value: {count: 0}}]);',
  publicEnvelopeStructure: 'const limits = publicEnvelopeStructure(20, 1, "event");',
  parseNdjson:
    "for await (const event of parseNdjson(chunks, limits)) {\n  reducer.accept(event);\n}\nreducer.end();",
  ProgressiveReducer:
    'const reducer = new ProgressiveReducer(boardContract, ["activity"], requestId);\nfor await (const event of events) reducer.accept(event);\nreducer.end();',
  validateEnrichment: "const result = validateEnrichment(contract, raw, names, ids, requestId);",
  serializePublicSnapshot: "const text = serializePublicSnapshot(contract, groups, snapshot);",
  validatePublicSnapshot:
    "const page = validatePublicSnapshot(contract, groups, JSON.parse(text));",
  BoundedTelemetry:
    'const telemetry = new BoundedTelemetry(["boards.items.v1"]);\nconst failures = telemetry.exportFailures();',
  ResourceMetrics:
    'const metrics = new ResourceMetrics(["catalog"]);\nconst text = metrics.render(sample);',
  openTelemetryMetrics: 'const exporter = openTelemetryMetrics(metrics.getMeter("pqe"));',
  openTelemetryTracing: "const tracing = openTelemetryTracing({tracer, context, trace});",
  PostgresSource:
    "const source = new PostgresSource(config, [top], physical);\nawait source.verify();",
  RestSource:
    'const source = new RestSource(\n  {id: "shop", url, token, routes: {product: "GET /products/{id}"}},\n  host\n);',
  GraphqlSource:
    'const source = new GraphqlSource(\n  {id: "shop", url, token, operations: {product: "query Product($id: ID!) { product(id: $id) { title } }"}},\n  host\n);',
  graphqlPartial:
    'const {data, errors} = await context.call("shop", {operation: "prices", variables: {ids}, partial: true}, graphqlPartial(prices));',
  graphqlErrorAt: 'const failed = graphqlErrorAt(errors, "nodes", index) !== undefined;',
  HttpSource: "const source = new HttpSource(config, systemClock);\nawait source.verify();",
  RedisSource:
    'const source = new RedisSource(config, [\n  {id: "stock", command: "HMGET", key: "stock"}\n]);',
  GrpcSource: "const source = new GrpcSource(config, [method]);",
  MysqlSource: "const source = new MysqlSource(config, [byBoard]);",
  MongodbSource: "const source = new MongodbSource(config, [byBoard]);",
  param: 'const filter = {_id: {$in: param("ids", "objectId")}};',
  startHttpProvider:
    "const provider = await startHttpProvider(config, handler);\nif (!provider.ready) await provider.close();",
  compilePhysicalBudget:
    "const { reserved, remaining } = compilePhysicalBudget(referenceSourceBudget);",
  AuthorityClient:
    "const authority = new AuthorityClient(options);\nconst grant = await authority.verify();",
  CoordinationService:
    "const service = new CoordinationService(store, systemClock, renewEveryMs);\nconst elected = await service.elect(owner);",
  ControlServer:
    "const server = new ControlServer(service, systemClock, tls);\nawait server.listen(host, port);",
  PostgresCoordinationStore:
    "const store = new PostgresCoordinationStore(config, verifier, probe);\nawait store.verify();",
  DockerRuntimeFencer:
    "const fencer = new DockerRuntimeFencer(key, images, journal);\nconst verifierKey = fencer.publicKey();",
  FileFencingJournal:
    "const journal = new FileFencingJournal(directory, key);\nconst previous = await journal.read(binding);",
  PostgresSettlementProbe:
    "const probe = new PostgresSettlementProbe(configs);\ntry {\n  const confirmed = await probe.verifyAll(identities);\n  if (!confirmed) retainDebt();\n} finally { await probe.close(); }",
  SourceSettlementProbe:
    "const probe = new SourceSettlementProbe(postgres, providers, systemClock);\nconst confirmed = await probe.verify(identity);",
  PublicRuntimeReceiptVerifier:
    "const verifier = new PublicRuntimeReceiptVerifier(publicKey, images);\nif (!await verifier.verify(receipt)) retainDebt();",
  controlInstallationSteps:
    "const manifest = controlInstallationSteps.map(({version, digest}) => ({version, digest}));",
  referenceControlBudget: "const plan = compilePhysicalBudget(referenceControlBudget);",
  referenceSourceBudget: "const plan = compilePhysicalBudget(referenceSourceBudget);",
  usePqeClient: "const client = usePqeClient();",
  useQueryStore: "const snapshot = useQueryStore(store);",
  useOwnedQuery: "const {store, snapshot} = useOwnedQuery(() => client.createStore(options));",
  PqeProvider: "<PqeProvider client={client}><Board /></PqeProvider>",
  injectPqeClient: "readonly client = injectPqeClient();",
  providePqeClient: "const providers = [providePqeClient(client)];",
  injectQuerySignal: "readonly snapshot = injectQuerySignal(this.store);",
  injectOwnedQuery: "readonly query = injectOwnedQuery(() => this.client.createStore(options));",
  executeNextQuery:
    'const seed = await executeNextQuery(engine, boardContract, ["activity"], request);',
  sharedPqe:
    "export const pqe = sharedPqe(() => createPqe({ memoryBytes, queries, sources, identity }));\n\n// route.ts\nexport const POST = async (request) => (await pqe()).fetch(request);",
  serverPackages: "export default { serverExternalPackages: [...serverPackages] };",
  NextQueryBoundary:
    '<NextQueryBoundary seed={seed} endpoint="/v1/query/ndjson" clientBudgetMs={3000}>\n  <Board />\n</NextQueryBoundary>',
  useNextQuery: "const { store, snapshot } = useNextQuery(boardContract);",
};
export const routes = {
  core: "a-query",
  "core/protocol": "recipes",
  "core/telemetry": "metrics-with-opentelemetry",
  browser: "recipes",
  node: "postgresql-to-react",
  oidc: "postgresql-to-react",
  "source-http": "a-query",
  "source-postgres": "postgresql-to-react",
  "source-mysql": "mysql-and-grpc",
  "source-mongodb": "mongodb",
  "source-grpc": "mysql-and-grpc",
  "source-redis": "redis-reads",
  coordination: "coordination-and-recovery",
  "provider-http": "an-https-provider",
  react: "a-react-client",
  vue: "a-vue-client",
  angular: "an-angular-client",
  next: "nextjs-app-router",
  "next/client": "nextjs-app-router",
  "next/config": "nextjs-app-router",
};

Object.assign(meanings, {
  admissionTimeoutMs: "Time allowed to wait for admission, in milliseconds.",
  allocations: "Physical units reserved by role and generation.",
  artifactHash: "Expected digest of the worker artifact.",
  authScopeVersion: "Revision of the trusted authorization scope.",
  authorizationBytes: "Admission charge for the authorization phase.",
  authorized: "Validated access scope returned by authorize.",
  breaker: "Circuit breaker settings for this source.",
  cancel: "Cancellation hook or reserved cancellation capacity.",
  cancellationDebt: "Work still charged because cancellation was not confirmed.",
  capacityScope: "Whether the guarantee covers local I/O alone or also remote settlement.",
  cert: "PEM certificate for the server.",
  children: "Framework content rendered inside the provider.",
  claim: "Name of the JWT field projected into the query context.",
  cleanupDone: "Promise for the first physical cleanup report.",
  cleanupGraceMs: "Grace interval before unresolved work enters quarantine.",
  completion: "Validated terminal record, absent until complete arrives.",
  conformanceDigest: "Expected provider contract digest verified at startup.",
  containerId: "Exact container identity bound to a generation.",
  controllerUnits: "Capacity reserved for controllers on this physical server.",
  deadlineAtMs: "Absolute expiry on the operation's monotonic clock.",
  decode: "Convert an upstream response to the loader's public shape.",
  digest: "Expected digest of the installed definition.",
  disposition: "Whether capacity was released or remains quarantined.",
  draining: "The worker has stopped accepting new work.",
  elapsedMs: "Elapsed duration measured in milliseconds.",
  encode: "Translate the input to the upstream request shape.",
  entities: "Number of rows in the base page.",
  envelopeBytes: "Memory charged while reading and validating the request.",
  epoch: "Leadership revision needed for fenced mutations.",
  error: "Failure category or number of failed cells in a summary.",
  eventLoopP99Ms: "Measured 99th percentile event loop delay in milliseconds.",
  events: "Single-consumer stream of validated events and encoded bytes.",
  execution: "Current generation's public progressive snapshot.",
  executionBytes: "Memory charged to the admitted execution.",
  executionElapsedMs: "Elapsed time in execution when available.",
  executions: "Execution slots in use or the configured ceiling.",
  exporter: "Optional bridge to host counters, histograms and gauges.",
  fetch: "Host fetch implementation for the request.",
  finished: "Promise for the logical outcome, independent of cleanup.",
  firstFailure: "First captured diagnostic, if any.",
  generationUnits: "Units charged to one admitted generation.",
  group: "Optional field name shared by every row in the patch.",
  guardMs: "Extra time reserved for the remote settlement contract.",
  handlers: "Number of active HTTP handlers.",
  hardCutoff: "Indicates that transport cutoff has begun.",
  healthy: "Readiness for additional physical work.",
  heapUsedBytes: "Current V8 heap use in bytes.",
  initial: "First validated event containing the base page.",
  initialAccepted: "Whether publication accepted the initial event.",
  initialTargetMs: "Target time for initial publication, distinct from the hard deadline.",
  installSql: "Owner-managed DDL for this installation step.",
  items: "Rows validated together before publication.",
  labels: "Allowlisted dimensions attached to a metric.",
  listen: "Private host and port for the provider listener.",
  localDispatch: "Local evidence that dispatch did not start.",
  logical: "Execution outcome independent of HTTP delivery.",
  maxActiveGenerations: "Concurrent active generations admitted by the authority.",
  maxArrayItems: "Maximum number of array entries permitted.",
  maxAuthorizations: "Independent ceiling for simultaneous authorizations.",
  maxAuthorizedContextBytes: "Byte budget for the validated authorization result.",
  maxBaseItemBytes: "Maximum encoded size of one required row.",
  maxBatchSize: "Largest row batch supported by one call.",
  maxBufferedBytes: "Maximum bytes retained for pending output.",
  maxBusinessCalls: "Maximum admitted business calls for this task.",
  maxConcurrentGroups: "Number of optional groups that may always execute together.",
  extraGroups:
    "Groups beyond maxConcurrentGroups that may start while their source has a free place. Both together are at most 4.",
  maxConnections: "Total connection capacity of this physical server.",
  maxDepth: "Maximum nesting depth of the value.",
  maxEnvelopes: "Independent ceiling for request envelope preparation.",
  maxEventBytes: "Maximum bytes per event, including framing.",
  maxEvents: "Upper bound for initial, patches and complete together.",
  maxExecutions: "Independent ceiling for this execution shape.",
  maxGenerations: "Total generation slots including overlapping lifetimes.",
  maxGroupValueBytes: "Maximum size of a single ready group value.",
  maxGroups: "Maximum distinct optional groups.",
  maxKeys: "Maximum allowed object keys.",
  maxMaterializedBytes: "Byte limit for materialized data.",
  maxNodes: "Maximum nodes visited while validating the structure.",
  maxOperationsPerSource: "Concurrent operation limit for each registered source.",
  maxPageSize: "Maximum rows allowed in a page.",
  maxResponseBytes: "Maximum bytes for the entire encoded response.",
  maxUnits: "Physical units available on this server.",
  memory: "Admission accounting and high-water measurements.",
  memoryBytes: "Logical memory allocation in bytes, separate from RSS.",
  metadataRedispatch: "Policy for narrowly scoped metadata recovery.",
  observedAt: "Optional business timestamp of the observed value.",
  operationId: "Identifier correlating a source call across its lifetime.",
  operationalReserve: "Connections retained for operation of the physical server.",
  operationsReserve: "Units kept available outside worker allocations.",
  owned: "Executions still tracked through cleanup.",
  page: "Required rows and their pagination state.",
  pageInfo: "End cursor and whether another page exists.",
  patches: "Validated group updates in publication order.",
  path: "Fully qualified service and unary method path.",
  peakBytes: "Largest charge across the independent phases.",
  pendingGroups: "Groups without a published patch.",
  pendingResolution: "Terminal outcomes for groups that could not publish.",
  phase: "Current stage of the observed operation.",
  preparationTimeoutMs: "Total time budget for preparing the request.",
  preparations: "Admission slots for validating incoming requests.",
  principalId: "Verified subject identifier, nullable for supported identities.",
  proof: "Signed evidence tied to the exact runtime binding.",
  protocolVersion: "Version of the public PQE envelope.",
  providerId: "Expected identity of the external provider.",
  quarantine: "Capacity for unresolved executions or its current usage.",
  quarantined: "Executions with unconfirmed cleanup.",
  ready: "Readiness state or count of successfully resolved cells.",
  receiptVerification: "Trusted signing key and permitted runtime artifacts.",
  recoveryProof: "Evidence required to recover a prior operation.",
  registeredBorrow: "Enable acquisition using registered physical sessions.",
  remainingMs: "Read the remaining monotonic time budget.",
  remoteDurationMs: "Duration covered by the remote provider contract.",
  remoteSettlement: "Verified remote completion and guard interval.",
  requested: "Group names selected for this run.",
  requestedCells: "Number of rows multiplied by requested groups.",
  requestedGroups: "Count of requested groups.",
  requiredDeadlineMs: "Deadline for producing the required page.",
  resourceIdentity: "Physical identity used to confirm settlement independently.",
  rootElapsedMs: "Time spent resolving the required page, if measured.",
  route: "HTTP delivery path classification.",
  rssBytes: "Resident memory of the process in bytes.",
  runtimeId: "Identity of the runtime hosting this generation.",
  seed: "Public state produced by server rendering.",
  seq: "Contiguous zero-based event sequence number.",
  server: "Underlying Node server owned by this host.",
  settled: "Promise for settlement, separate from business success.",
  signature: "Expected database function identity and argument list.",
  skipped: "Cells skipped before producing a ready value.",
  snapshot: "Current validated public view.",
  summary: "Final counts of entities and cell outcomes.",
  tenantId: "Tenant derived from trusted server authentication.",
  terminalReserveBytes: "Output bytes reserved for the last event.",
  terminalWriteGraceMs: "Grace period for writing the final event.",
  throwIfExpired: "Reject cancelled or expired work before dispatch.",
  tokenHash: "Digest of the worker credential. Keep private.",
  trace: "Host API for associating spans with context.",
  tracer: "Host SDK tracer for starting child spans.",
  transportAcknowledged: "Whether the transport owner confirmed closure.",
  transportClosed: "Notify the execution after actual transport closure.",
  type: "Protocol event discriminator.",
  unavailable: "Count of cells explicitly reported unavailable.",
  unknownRemoteOutcomes: "Calls whose final remote state remains unknown.",
  verify: "Verify evidence before accepting it.",
  version: "Version of the expected installation record.",
  writeIdleTimeoutMs: "Maximum idle period while waiting for a blocked writer.",
});
