// Each snippet is checked with the public type import displayed above it.
export const typeExamples = {
  ContractOptions:
    'type CardOptions = ContractOptions<{id: string}, {id: string, name: string}, {}>;\nexport const shape: Pick<CardOptions, "mode"> = {mode: "card"};',
  QueryMode: 'const mode: QueryMode = "page";',
  QueryModeDefinition:
    "function rows(definition: QueryModeDefinition) { return definition.shape.maxPageSize; }",
  QueryOptions:
    "type ItemsOptions = QueryOptions<{size: number}, {id: string}, {}, {board: string}, {role: string}>;",
  QueryExplanation:
    "function loseGroups(query: QueryExplanation) {\n  return query.streamedTogether !== null && query.streamedTogether < query.policy.maxConcurrentGroups;\n}",
  ErrorReport:
    'function place(report: ErrorReport) {\n  return [report.query, report.stage, report.group].filter(Boolean).join(" / ");\n}',
  ErrorObserver:
    "const onError: ErrorObserver = ({error, requestId, stage}) => {\n  console.error(requestId, stage, error instanceof Error ? error.stack : typeof error);\n};",
  EngineLimits: "function perTenant(limits: EngineLimits) { return limits.tenantRequests; }",
  Pqe: "async function shutdown(pqe: Pqe) {\n  await pqe.close();\n}",
  PqeOptions: 'type Limits = PqeOptions["limits"];',
  PqeAddress:
    'function local(tls: PqeAddress["tls"]): PqeAddress {\n  return {host: "127.0.0.1", port: 8443, tls};\n}',
  PqeExplanation:
    "function smallest(settings: PqeExplanation) {\n  return Math.min(...settings.queries.map(query => query.requestsInMemory));\n}",
  RequestIdentity: "const nobody: RequestIdentity = () => null;",
  SourceHost: "function generationOf(host: SourceHost) { return host.generation; }",
  SourceProfile: 'const weak: SourceProfile = "scarce";',
  RestCall:
    'const call: RestCall = {route: "product", path: {id: "42"}, query: {fields: ["name", "price"]}};',
  RestSourceOptions:
    'const shop: RestSourceOptions = {\n  id: "shop", url: "https://shop.example.com/api", routes: {product: "GET /products/{id}"}\n};',
  GraphqlCall:
    'const call: GraphqlCall = {operation: "prices", variables: {ids: ["1", "2"]}, partial: true};',
  GraphqlSourceOptions:
    'const shop: GraphqlSourceOptions = {\n  id: "shop", url: "https://shop.example.com/graphql", operations: {shop: "{ shop { name } }"}\n};',
  GraphqlError: 'function missing(error: GraphqlError) { return error.code === "NOT_FOUND"; }',
  HttpSourceOptions:
    'function weak(options: HttpSourceOptions): HttpSourceOptions {\n  return {...options, profile: "scarce"};\n}',
  PostgresSourceOptions:
    "function smaller(options: PostgresSourceOptions): PostgresSourceOptions {\n  return {...options, capacity: 3};\n}",
  OwnedSource: "async function check(source: OwnedSource) { await source.verify?.(); }",
  DrainOptions: "const patient: DrainOptions = {drainMs: 5000, hardCutoffMs: 9000};",
  DrainRecord: 'function unproven(record: DrainRecord) { return record.phase === "quarantined"; }',
  BrowserRequest:
    'const request: BrowserRequest<{ size: number }> = {\n  query: "items.list.v1", input: {size: 20}, defer: []\n};',
  BrowserResponse:
    "async function release(response: BrowserResponse) {\n  await response.close();\n}",
  BrowserTransport:
    "function bind<I>(transport: BrowserTransport<I>) {\n  return transport.open.bind(transport);\n}",
  ClientError:
    'function interrupted(code: ClientError) {\n  return code === "CLIENT_INTERRUPTED";\n}',
  ClientRejection:
    'function loginRequired(problem: ClientRejection) {\n  return problem.code === "UNAUTHENTICATED";\n}',
  ClientRun: "async function stop(run: ClientRun) {\n  run.cancel();\n  await run.settled;\n}",
  ClientRunOptions: "const whileTyping: ClientRunOptions = { delayMs: 300 };",
  FetchTransportOptions:
    'const options: FetchTransportOptions = {\n  endpoint: "/v1/query/ndjson", format: "ndjson"\n};',
  PqeClient:
    "function createFactory(client: PqeClient) {\n  return client.createStore.bind(client);\n}",
  PublicProblemCode:
    'function busy(code: PublicProblemCode) {\n  return code === "OVERLOADED" || code === "RATE_LIMITED";\n}',
  StoreOptions:
    'type BoardOptions = StoreOptions<{size: number}, {id: string, title: string}, {}>;\nexport const refresh: Pick<BoardOptions, "previousData"> = {previousData: true};',
  StoreSnapshot:
    "function visible(s: StoreSnapshot<{id: string}>) {\n  return (s.previousData ?? s.execution).initial?.page.items;\n}",
  AuthorityToken:
    "function sameAuthority(a: AuthorityToken, b: AuthorityToken) {\n  return a.owner === b.owner && a.epoch === b.epoch;\n}",
  ControlDispatchBudget:
    "function remaining(b: ControlDispatchBudget) {\n  b.signal.throwIfAborted();\n  return Math.max(0, b.deadlineAtMs - b.clock.now());\n}",
  ControlEndpoint: "function accepting(endpoint: ControlEndpoint) { return endpoint.ready; }",
  ControlInstallationStep:
    "function expected(step: ControlInstallationStep) {\n  return {version: step.version, digest: step.digest};\n}",
  ControlOperationFunctionDefinition:
    "function matches(a: ControlOperationFunctionDefinition, b: ControlOperationFunctionDefinition) {\n  return a.signature === b.signature && a.body === b.body && a.result === b.result;\n}",
  CoordinationConfig: "function leaseWindow(config: CoordinationConfig) { return config.leaseMs; }",
  DockerRuntimeTarget:
    "function sameRuntime(target: DockerRuntimeTarget, id: string) {\n  return target.runtimeId === id;\n}",
  GenerationAdmission:
    "function reserved(g: GenerationAdmission) {\n  return g.allocations.reduce((sum, a) => sum + a.units, 0);\n}",
  RuntimeBinding:
    "function matches(a: RuntimeBinding, b: RuntimeBinding) {\n  return a.generation === b.generation && a.containerId === b.containerId\n    && a.runtimeId === b.runtimeId && a.artifactHash === b.artifactHash;\n}",
  RuntimeFencer: 'type Target = Parameters<RuntimeFencer["fence"]>[0];',
  RuntimeReceipt: "function generationOf(proof: RuntimeReceipt) { return proof.generation; }",
  RuntimeReceiptVerifier:
    'async function check(verifier: RuntimeReceiptVerifier, proof: Parameters<RuntimeReceiptVerifier["verify"]>[0]) {\n  if (!await verifier.verify(proof)) throw new Error("Unverified receipt");\n}',
  SettlementProbe:
    'async function confirm(probe: SettlementProbe, ids: Parameters<SettlementProbe["verifyAll"]>[0]) {\n  if (!await probe.verifyAll(ids)) throw new Error("Keep capacity charged");\n}',
  SharedControlStore:
    "async function elect(store: SharedControlStore, owner: string) {\n  if (!store.healthy) return null;\n  return store.elect(owner);\n}",
  CallContext:
    "function timeLeft(context: CallContext) {\n  context.throwIfExpired();\n  return context.remainingMs();\n}",
  CleanupReport:
    'function held(report: CleanupReport) {\n  return report.disposition === "quarantined";\n}',
  Clock: "function elapsed(clock: Clock, startMs: number) { return clock.now() - startMs; }",
  Encoded: "function size<T>(frame: Encoded<T>) { return frame.bytes.byteLength; }",
  EngineOptions:
    "function queryIds(options: EngineOptions) {\n  return options.registry.values().map(q => q.id);\n}",
  EnrichmentHandle: "function result(handle: EnrichmentHandle) { return handle.result; }",
  Entity: 'const row: Entity = {id: "item-42"};',
  EventEncoder:
    "function bytes<T>(encoder: EventEncoder<T>, event: T) {\n  return encoder.encode(event).byteLength;\n}",
  ExecutionHandle:
    "async function inspect(handle: ExecutionHandle) {\n  const [logical, cleanup] = await Promise.all([handle.finished, handle.cleanupDone]);\n  return {logical, cleanup};\n}",
  ExecutionInput:
    "function envelope(requestId: string, body: unknown): ExecutionInput {\n  return {requestId, readRequest: async () => body};\n}",
  ExecutionPolicy:
    "function rootFits(policy: ExecutionPolicy, ms: number) {\n  return ms > 0 && ms <= policy.requiredDeadlineMs;\n}",
  GroupArguments:
    'function rows(args: GroupArguments<unknown, {id: string}>) {\n  return args.mode === "query" ? args.items : undefined;\n}',
  GroupDefinition:
    "type Activity = GroupDefinition<{size: number}, {id: string}, {count: number}, {board: string}, {role: string}>;",
  IdentityPort:
    "function canCallSources(port: IdentityPort) { return port.maxBusinessCalls === 1; }",
  Lease:
    "function releaseAfterProof(lease: Lease, confirmed: boolean) {\n  if (confirmed) lease.release();\n}",
  LoaderResult:
    'function count(result: LoaderResult<{count: number}>) {\n  return result.status === "ready" ? result.value.count : result.status;\n}',
  LogicalOutcome:
    "function pageWasPublished(outcome: LogicalOutcome) { return outcome.initialAccepted; }",
  MemoryPlanInput:
    'const request: MemoryPlanInput = {\n  query: "boards.items.v1", pageSize: 20, defer: ["activity"]\n};',
  OperationAuthority:
    "function available(authority: OperationAuthority) { return authority.healthy(); }",
  OperationReceipt: "function sourceOf(intent: OperationReceipt) { return intent.sourceId; }",
  Page: 'const page: Page<{id: string}> = {\n  items: [{id: "a"}], pageInfo: {endCursor: null, hasNextPage: false}\n};',
  PublicContract: "type Items = PublicContract<{size: number}, {id: string, title: string}, {}>;",
  QueryDefinition:
    "type ItemsQuery = QueryDefinition<{size: number}, {id: string}, {}, {board: string}, {role: string}>;",
  QueryLimits:
    "function fits(limits: QueryLimits, bytes: number) { return bytes <= limits.maxEventBytes; }",
  QueryMemoryPlan: "function peak(plan: QueryMemoryPlan) { return plan.peakBytes; }",
  QueryRejectionCode: 'const denied: QueryRejectionCode = "FORBIDDEN";',
  RuntimeQuery: "function groupNames(query: RuntimeQuery) { return Object.keys(query.groups); }",
  Schema: "function decode<T>(schema: Schema<T>, raw: unknown) { return schema.parse(raw); }",
  Schemas: "function keys(groups: Schemas) { return Object.keys(groups); }",
  SourceAdapter:
    'function tracksRemote(source: SourceAdapter) {\n  return source.capacityScope === "local_and_remote";\n}',
  SourceContext:
    "async function register(ctx: SourceContext, serverId: string) {\n  ctx.throwIfExpired();\n  await ctx.acquired({serverId});\n}",
  SourceOperation:
    'function cancel(operation: SourceOperation) {\n  operation.cancel(new Error("Consumer closed"));\n  return operation.settled;\n}',
  SourceOperationSettlement:
    "function uncertain(result: SourceOperationSettlement) {\n  return result.unknownRemoteOutcomes > 0;\n}",
  SourceSettlement:
    'const unresolved: SourceSettlement = {state: "debt", unknownRemoteOutcomes: 1};',
  TaskContext:
    "function board(ctx: TaskContext<{board: string}>) {\n  ctx.throwIfExpired();\n  return ctx.authorized.board;\n}",
  Telemetry:
    'function observe(sink: Telemetry, event: Parameters<Telemetry["emit"]>[0]) { sink.emit(event); }',
  TerminalRecord:
    'function disconnected(record: TerminalRecord) { return record.transport === "interrupted"; }',
  VerifiedIdentity: "function tenant(identity: VerifiedIdentity) { return identity.tenantId; }",
  BatchRow: 'const row: BatchRow<number> = {id: "a", result: {status: "ready", value: 0}};',
  Complete: 'function partial(event: Complete) { return event.status === "partial"; }',
  EnrichmentResponse:
    'function activity(data: EnrichmentResponse) {\n  return data.groups.find(g => g.group === "activity")?.items;\n}',
  Initial: 'function pending(event: Initial) { return event.pendingGroups.includes("activity"); }',
  Interruption: "function unfinished(stop: Interruption) { return stop.pendingGroups; }",
  JsonStructureLimits:
    "function depthExceeded(limits: JsonStructureLimits, depth: number) { return depth > limits.maxDepth; }",
  Patch:
    "function cell(patch: Patch, id: string) { return patch.items.find(row => row.id === id)?.result; }",
  ProgressiveEvent:
    'function group(event: ProgressiveEvent) {\n  return event.type === "patch" ? event.group : undefined;\n}',
  PublicSnapshot:
    'function complete(page: PublicSnapshot) { return page.completion?.status === "full"; }',
  Summary: "function allReady(s: Summary) { return s.ready === s.requestedCells; }",
  ExecutionTrace:
    'function start(trace: ExecutionTrace) { return trace.startSource("catalog", "root"); }',
  ExecutionTraceMode: 'const mode: ExecutionTraceMode = "stream";',
  ExecutionTracing:
    'function start(tracing: ExecutionTracing) { return tracing.start("aggregate"); }',
  OpenTelemetryMeter:
    'function counter(meter: OpenTelemetryMeter) { return meter.createCounter("app.loads"); }',
  OpenTelemetrySpan: "function finish(span: OpenTelemetrySpan) { span.end(); }",
  OpenTelemetryTracingOptions:
    'type HostTracer<C, S extends import("@pqe-pro/core/telemetry").OpenTelemetrySpan> = OpenTelemetryTracingOptions<C, S>["tracer"];',
  PhaseRecord: "function seconds(event: PhaseRecord) { return event.elapsedMs / 1000; }",
  SanitizedSourceTrace: "function source(event: SanitizedSourceTrace) { return event.sourceId; }",
  SourceCallTrace: 'type Outcome = Parameters<SourceCallTrace["end"]>[0];',
  SourceCallTraceResult:
    "function outcome(result: SourceCallTraceResult) { return result.outcome; }",
  TelemetryAttributes: 'const labels: TelemetryAttributes = {route: "stream"};',
  TelemetryCounterName: 'const requests: TelemetryCounterName = "pqe_requests_total";',
  TelemetryEvent: "function measure(event: TelemetryEvent) { return event.value; }",
  TelemetryGaugeName: 'const buffered: TelemetryGaugeName = "pqe_writer_buffer_high_water_bytes";',
  TelemetryHistogramName:
    'const initial: TelemetryHistogramName = "pqe_execution_initial_seconds";',
  TelemetryMetricsExporter:
    'function observe(exporter: TelemetryMetricsExporter, ms: number) {\n  exporter.observe("pqe_phase_seconds", {}, ms / 1000);\n}',
  TelemetryPhase: "function category(phase: TelemetryPhase) { return phase.phase; }",
  WorkerMetrics: "function draining(worker: WorkerMetrics) { return worker.draining; }",
  HostRequest:
    'const kinds: HostRequest[] = [new Request("https://shop.example.com/v1/query/json")];',
  SharedPqe:
    'function stopWith(pqe: SharedPqe<{close(): Promise<void>}>) {\n  process.once("SIGTERM", () => void pqe.close());\n}',
  NextQuerySeed: "function requested(seed: NextQuerySeed) { return seed.groups; }",
  NextQueryBoundaryProps:
    "function refreshEndpoint(props: NextQueryBoundaryProps) { return props.endpoint; }",
  QueryServerOptions:
    'function observe(): QueryServerOptions["onTerminal"] {\n  return record => console.log(record.logical, record.cleanup);\n}',
  IdentityProjection:
    'function access(schema: IdentityProjection["schema"]): IdentityProjection {\n  return {claim: "access", schema};\n}',
  OidcOptions:
    "function projected(options: OidcOptions, queryId: string) { return options.projections.has(queryId); }",
  HttpProvider: "async function shutdown(provider: HttpProvider) { await provider.close(); }",
  HttpProviderConfig: 'type PrivateStore = HttpProviderConfig["store"];',
  ProviderContext: "function check(context: ProviderContext) { context.signal.throwIfAborted(); }",
  ProviderHandler: "type Pricing = ProviderHandler<{count: number}, {eligible: boolean}>;",
  PqeProviderProps:
    'function props(client: PqeProviderProps["client"]): PqeProviderProps { return {client}; }',
  GrpcMethod: "function route(method: GrpcMethod) { return method.path; }",
  MysqlVariant:
    "function placeholders(variant: MysqlVariant, raw: unknown) { return variant.parameters.parse(raw); }",
  MongodbVariant:
    "function readable(variant: MongodbVariant) { return `${variant.id}: ${variant.collection}`; }",
  MongodbDocument: "const newest: MongodbDocument = {updatedAt: -1};",
  MongodbParameter: "function name(place: MongodbParameter) { return place.name; }",
  MongodbParameterType: 'const money: MongodbParameterType = "decimal";',
  SqlVariant:
    "function decodeRow(variant: SqlVariant, raw: unknown) { return variant.row.parse(raw); }",
  RedisLookup: 'const stock: RedisLookup = {id: "stock", command: "HMGET", key: "stock"};',
};
for (const name of ["Http", "Postgres", "Grpc", "Redis", "Mysql", "Mongodb"]) {
  const config = name + "SourceConfig";
  typeExamples[config] =
    "function optionalSlots(config: " +
    config +
    ") {\n  return config.capacity - config.rootReserve;\n}";
}
