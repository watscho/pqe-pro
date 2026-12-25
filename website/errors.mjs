import { failures } from "./reference.mjs";

// Share recovery text only for operations that follow the same contract.
const notes = new Map(Object.entries(failures));
function describe(keys, text) {
  for (const key of keys.split(" ")) {
    if (notes.has(key)) {
      throw Error("Duplicate error guide: " + key);
    }
    notes.set(key, text);
  }
}
describe(
  "injectPqeClient usePqeClient",
  "MISSING_PQE_PROVIDER means the current tree has no client. Install the provider above this component and read it during setup.",
);
describe(
  "providePqeClient PqeProvider",
  "Registration performs no transport check. Use the framework's provider scope. A consumer outside that scope can throw MISSING_PQE_PROVIDER.",
);
describe(
  "injectOwnedQuery useOwnedQuery",
  "A failing factory propagates during creation. A disposed store or excessive owners can cause STORE_OWNER_LIMIT. Create one fresh store per owner.",
);
describe(
  "injectQuerySignal useQueryStore",
  "Subscription can throw STORE_SUBSCRIPTION_LIMIT for a disposed store or 64 live subscriptions. Unsubscribe on teardown. Read request failures from the snapshot.",
);
describe(
  "executeNextQuery",
  "NEXT_CONNECTION_REQUIRED indicates missing request binding. Await the framework connection and handle SSR rejection before passing state to the client.",
);
describe(
  "sharedPqe",
  "A failed start rejects every request that waits for it, and the next request tries again. PQE_NOT_AVAILABLE_IN_BUILD means that a page has to be static but uses the instance.",
);
describe(
  "serverPackages",
  "A plain list that cannot fail. Without it, Turbopack cannot load the PostgreSQL driver and errors of a source look like invalid results.",
);
describe(
  "NextQueryBoundary",
  "INVALID_NEXT_SNAPSHOT or INVALID_QUERY_ENDPOINT rejects invalid hydration data or a bad path. Use the server result and a local query route.",
);
describe(
  "useNextQuery",
  "MISSING_NEXT_QUERY_BOUNDARY requires an ancestor boundary. For INVALID_NEXT_CONTRACT or INVALID_REQUESTED_GROUPS align the client contract and groups with the server.",
);
describe(
  "createPqeClient",
  "This copies options without opening a connection. Endpoint validation runs later in createStore. Handle INVALID_QUERY_ENDPOINT there.",
);
describe(
  "createQueryStore",
  "Construction can throw INVALID_STORE_OPTIONS or fail snapshot validation. Check group names, budgets and the seed against the same contract.",
);
describe(
  "BrowserResponse.close",
  "A custom reader can reject cancellation. Close in finally and observe the failure separately from the query result.",
);
describe(
  "BrowserTransport.open",
  "Reject with TransportRejection for a problem response or TransportInterruption for lost connectivity. Validate the response ID and version before handing off the body.",
);
describe(
  "FetchTransportOptions.headers",
  "Header creation can throw before fetch. Supply valid header values and propagate cancellation without exposing credentials.",
);
describe(
  "TransportInterruption TransportRejection QueryRejection SourceFailure PqeFramingError",
  "Constructing the error does not signal failure. Throw or reject it at the failing boundary. Handle its classification without returning raw causes.",
);
describe(
  "getSnapshot getServerSnapshot",
  "Synchronous read with no request or failure of its own. Check status and error before rendering retained data.",
);
describe(
  "subscribe",
  "STORE_SUBSCRIPTION_LIMIT rejects a disposed store or a 65th subscription. Release the old listener before mounting another.",
);
describe(
  "retainOwner",
  "STORE_OWNER_LIMIT rejects a disposed store or a 65th owner. Balance each successful acquisition with one release.",
);
describe(
  "QueryStore.run",
  "Input validation throws synchronously. INVALID_RUN_OPTIONS rejects a delayMs that is not an integer from 0 to below clientBudgetMs. The mode search supplies 300 when delayMs is left out. STORE_RUN_LIMIT means the store is disposed: create a new one. In 0.7.2 and earlier it also means two active runs. Inspect snapshot.error and rejection for asynchronous failure.",
);
describe(
  "QueryStore.cancel ClientRun.cancel",
  "Cancellation signals the run, also one that still waits to be sent. It cannot undo a terminal result. Await settlement before teardown.",
);
describe(
  "dispose",
  "Repeated disposal is safe. Active reads may still be closing. Await settled before tearing down their transport.",
);
describe(
  "settled",
  "Waiting does not rethrow a query failure. Check the generation and snapshot status for the outcome.",
);
describe(
  "diagnostics",
  "This local counter read performs no health check. If counts stay high, inspect the owners before starting more work.",
);

describe(
  "parseNdjson",
  "Iteration throws PqeFramingError for INVALID_LIMITS, EMPTY_EVENT, BOM_NOT_ALLOWED, INVALID_UTF8, INVALID_JSON, TRUNCATED_EVENT, EVENT_TOO_LARGE, RESPONSE_TOO_LARGE or TOO_MANY_EVENTS. Stop reading, close the response and discard the invalid frame.",
);
describe(
  "ProgressiveReducer.constructor",
  "INVALID_REQUESTED_GROUPS rejects duplicate or unknown names. Use the exact groups sent in this request.",
);
describe(
  "group",
  "GROUP_SCHEMA_MISMATCH means the schema instance differs from the registered one. Pass contract.groups[name]. An empty array can still mean pending.",
);
describe(
  "accept",
  "EVENT_TOO_LARGE or schema failure rejects malformed input. INVALID_SEQUENCE, INVALID_INITIAL, INVALID_INITIAL_GROUPS, MISSING_INITIAL, DUPLICATE_OR_UNREQUESTED_PATCH, INVALID_PENDING_RESOLUTION, INVALID_SUMMARY and INVALID_COMPLETION indicate inconsistent events. Stop consuming that stream and inspect its ID, sequence and membership.",
);
describe(
  "ProgressiveReducer.end",
  "MISSING_COMPLETE means EOF arrived before completion. Call interrupt once on the unfinished reducer and show partial data as interrupted.",
);
describe(
  "interrupt",
  "NOT_INTERRUPTIBLE means already complete or interrupted. Check the phase before marking an unfinished response.",
);
describe(
  "validateEnrichment",
  "ENRICHMENT_RESPONSE_LIMIT, INVALID_ENRICHMENT_RESPONSE, INVALID_ENRICHMENT_GROUP or INVALID_ENRICHMENT_SUMMARY invalidates the batch. Discard it and check request ID, membership and totals.",
);
describe(
  "validatePublicSnapshot serializePublicSnapshot",
  "SNAPSHOT_BYTE_LIMIT rejects oversized seeds. Schema and reducer errors reject incomplete events, incompatible groups or inconsistent summaries. Discard the seed and resolve a fresh authorized request before hydration.",
);
describe(
  "publicEnvelopeStructure",
  "This computes limits without inspecting data. Validate page size and group count before using the result to check a payload.",
);
describe(
  "summarize",
  "Counts assume validated rows. Check IDs and page membership first. A mismatched summary can later fail with INVALID_SUMMARY.",
);
describe(
  "parse",
  "Schema violations throw synchronously, for example ZodError. Reject the whole invalid value and keep private input out of the error response.",
);

describe(
  "GenericQueryEngine",
  "INVALID_IDENTITY_PORT and PREPARATION_ENVELOPE_EXCEEDS_QUERY_POLICY reject incompatible host settings. Check identity sources and each query policy before startup.",
);
describe(
  "GenericQueryEngine.execute",
  "Admission can throw OVERLOADED before a handle exists. After admission observe stream failure and finished, acknowledge transport closure and await cleanupDone even after rejection.",
);
describe(
  "enrich",
  "An invalid envelope, failed authorization or exhausted admission can reject enrichment. Keep the existing base page and mark affected groups unavailable.",
);
describe(
  "GenericQueryEngine.report",
  "Drops expected failures and passes the rest to onError. The engine and QueryServer call it themselves. Errors of the observer are ignored.",
);
describe(
  "GenericQueryEngine.phase",
  "Observer failures are isolated from execution. Check the collector if phase observations are missing.",
);
describe(
  "memoryPlan",
  "INVALID_MEMORY_PLAN rejects inconsistent estimates. Check page and group dimensions. It cannot predict admission. Handle overload on each execution.",
);
describe(
  "drain",
  "Draining stops admission. It does not certify settlement. Wait for outstanding cleanup handles before shutdown.",
);
describe(
  "QueryRegistry.constructor",
  "INVALID_QUERY_REGISTRY_SIZE rejects an empty or oversized registry. DUPLICATE_QUERY_ID rejects collisions. Register between 1 and 64 distinct query definitions.",
);
describe(
  "get",
  "QUERY_NOT_FOUND means the ID is absent. Check the deployed registry and exact contract version.",
);
describe(
  "values",
  "Read-only enumeration has no missing-ID error. To require a particular contract use get.",
);
describe(
  "prepare",
  "INVALID_REQUEST, INVALID_IDENTITY_RESULT, INVALID_AUTHORIZATION_RESULT and INVALID_PAGE_SIZE stop preparation. Check group names for DUPLICATE_GROUP or UNKNOWN_GROUP. Handle QueryRejection before writing any initial event.",
);
describe(
  "authorize",
  "Reject disallowed access with QueryRejection. Invalid authorization output fails validation. Do not dispatch a loader without validated scope.",
);
describe(
  "pageSize",
  "A thrown callback or invalid size blocks preparation. Derive a bounded integer from the validated input.",
);
describe(
  "startOrder",
  "Sorting checks no names. defineQuery already refused an invalid list with INVALID_GROUP_ORDER, and prepare refuses unknown groups.",
);
describe(
  "loadRoot",
  "INVALID_ROOT_RESULT can indicate an invalid page or duplicate ID. A rejected loader also prevents initial publication. Reject the page as a unit.",
);
describe(
  "load loadGroup",
  "A rejected batch or inconsistent ID set makes the group unreliable. Inspect its terminal resolution and preserve validated base rows.",
);
describe(
  "IdentityPort.resolve readIdentity",
  "Failure to read or verify evidence must stop authorization. Reject the request without exposing the evidence.",
);
describe(
  "readRequest",
  "Malformed, oversized or interrupted input rejects preparation. Stop reading and map the failure before starting a stream.",
);
describe(
  "ExecutionHandle.cancel",
  "A cancellation signal can race completion. Read finished for the logical result and cleanupDone for physical ownership.",
);
describe(
  "transportClosed",
  "Acknowledge only actual closure. A missing acknowledgement can keep cleanup outstanding even after finished resolves.",
);
describe(
  "remainingMs",
  "No timeout is thrown by the read itself. Check expiry again immediately before dispatch.",
);
describe(
  "throwIfExpired",
  "An expired or cancelled context throws. Propagate it and skip the next physical operation.",
);
describe(
  "call",
  "A source outside the allowed set, an exhausted call budget or an invalid result can reject the call. Propagate failure to the batch owner.",
);
describe(
  "now",
  "Supply a valid time in the clock's documented units. A failing host clock can break deadline or token validation.",
);
describe(
  "schedule",
  "A scheduler exception prevents the deadline from being armed. Abort setup and release already acquired resources.",
);
describe(
  "release",
  "Release only your lease and only after settlement. A failed host release must leave the resource accounted for.",
);
describe(
  "PhysicalOperations",
  "INVALID_PHYSICAL_OWNER_LIMIT rejects an invalid capacity. Check the configured owner count before startup.",
);
describe(
  "PhysicalOperations.run",
  "Admission or operation startup can fail before a result. On uncertain settlement keep ownership visible and inspect the physical snapshot.",
);
describe(
  "snapshot",
  "Sampling does not wait for completion. Inspect outstanding work and debt separately before concluding that shutdown is safe.",
);
describe(
  "healthy",
  "A false result signals unavailable capacity or failed verification. Stop routing new work and investigate outstanding ownership.",
);
describe(
  "featureEnabled",
  "A disabled capability must prevent dependent work. Check adapter configuration before registering the query.",
);
describe(
  "reserve",
  "An expired context or unavailable slot prevents reservation. PostgresSource rejects with POSTGRES_NOT_READY when unhealthy. Skip dispatch and keep any unresolved prior ownership intact.",
);
describe(
  "intentIdentity",
  "A failing adapter identity callback prevents a safe intent. Validate the mapping before dispatch.",
);
describe(
  "SourceOperation.cancel",
  "Cancellation can fail or race a result. Continue observing settlement and retain debt if the remote outcome remains unknown.",
);
describe(
  "SourceAdapter.start",
  "Startup can throw before returning an operation. Observe result and settlement separately after dispatch, including after cancellation.",
);
describe(
  "GrpcSource",
  "INVALID_GRPC_METHOD rejects an invalid or duplicate RPC mapping. Check service paths and codecs.",
);
describe(
  "GrpcSource.start",
  "SOURCE_DEBT or OVERLOADED blocks dispatch. Unknown methods and codec failures throw INVALID_RESULT. Check encoded length and byte type for RESPONSE_LIMIT. Inspect the operation outcome and retain ownership until settlement.",
);
describe(
  "GrpcMethod.encode",
  "A codec exception prevents the request from being encoded. Validate the request against the registered method first.",
);
describe(
  "decode",
  "A malformed response can throw in the decoder. Reject the batch before publishing any rows.",
);
describe(
  "RestSource",
  "INVALID_REST_URL, INVALID_REST_ROUTE and INVALID_REST_HEADER name the setting that is wrong. An address must be https without credentials, query or fragment; a route is GET or POST with a path.",
);
describe(
  "RestSource.start",
  "UNREGISTERED_REST_ROUTE, REST_PATH_VALUES_DIFFER, REST_PATH_VALUE_CHANGES_ROUTE, REST_BODY_WITHOUT_POST and REST_URL_TOO_LONG refuse a call before anything is sent. They arrive as the cause of an error reported to onError. OVERLOADED covers a closing or full source.",
);
describe(
  "RestSource.close",
  "REST_OPERATIONS_STILL_OWNED means the source has pending calls. Close it after the engine owns no execution, as createPqe does.",
);
describe(
  "RestSourceOptions.token",
  "An exception, or a value that is no valid header, fails the call before anything is sent and is reported to onError. Return the current token at once and renew it elsewhere.",
);
describe(
  "GraphqlSource",
  "INVALID_GRAPHQL_URL, INVALID_GRAPHQL_HEADER, INVALID_GRAPHQL_OPERATION and GRAPHQL_OPERATION_TOO_LARGE name the setting that is wrong. A registered text holds exactly one query; the cause is EXPECTED_ONE_QUERY or UNBALANCED_BRACKETS.",
);
describe(
  "GraphqlSource.start",
  "UNREGISTERED_GRAPHQL_OPERATION, GRAPHQL_REQUEST_TOO_LARGE and GRAPHQL_VARIABLES_NOT_JSON refuse a call before anything is sent. GRAPHQL_REQUEST_REFUSED and GRAPHQL_FIELD_FAILED name the place and code of an error in the answer. All arrive as the cause of an error reported to onError. OVERLOADED covers a closing or full source.",
);
describe(
  "GraphqlSource.close",
  "GRAPHQL_OPERATIONS_STILL_OWNED means the source has pending calls. Close it after the engine owns no execution, as createPqe does.",
);
describe(
  "graphqlPartial",
  "An answer that does not match rejects the call with INVALID_RESULT, for example if the call did not ask for a partial answer.",
);
describe("graphqlErrorAt", "It returns undefined if no error affects the value and never throws.");
describe(
  "HttpSource",
  "INVALID_HTTP_ENDPOINT_OR_RESERVE rejects an invalid endpoint or capacity reservation. Check the configured service and pool.",
);
describe(
  "HttpSource.verify",
  "REMOTE_CONTRACT_MISMATCH or connection failure blocks readiness. Align both sides of the provider contract before routing.",
);
describe(
  "HttpSource.start",
  "OVERLOADED covers an unverified, closing, indebted or full source. INTERNAL_ERROR can indicate oversized input. Transport failure can leave the remote operation unresolved. Check its receipt and settlement before releasing the slot.",
);
describe(
  "HttpSource.close",
  "HTTP_OPERATIONS_STILL_OWNED means the source has pending work. Drain and reconcile outstanding receipts first.",
);
describe(
  "MysqlSource",
  "INVALID_MYSQL_VARIANT rejects a bad statement registration. Verify unique names and tenant account configuration.",
);
describe(
  "MysqlSource.start",
  "SOURCE_DEBT or OVERLOADED blocks admission. Unknown tenants, variants and invalid parameters throw INVALID_RESULT. Check the tenant database and registered statement, then inspect cleanup.",
);
describe(
  "MongodbSource",
  "INVALID_MONGODB_VARIANT rejects a repeated ID or a limit out of range. MONGODB_QUERY_REFUSED names the query and what it may not contain. Nothing is asked from the server yet.",
);
describe(
  "MongodbSource.start",
  "SOURCE_DEBT or OVERLOADED blocks admission. Unknown tenants, queries and parameters throw INVALID_RESULT with a reason. A refusal by the server, a missing collection or too many privileges fail with UPSTREAM_ERROR and a reason in onError.",
);
describe(
  "MongodbSource.close",
  "Closes unused connections and refuses new calls. A running call closes its own connection when it ends.",
);
describe(
  "param",
  "INVALID_MONGODB_PARAMETER rejects a name that is not a plain identifier, or an unknown type.",
);
describe(
  "PostgresSource",
  "INVALID_SQL_VARIANT rejects a bad statement. POSTGRES_VERIFICATION_OWNERSHIP_REQUIRED means verification needs a physical owner. Supply it before startup.",
);
describe(
  "PostgresSource.verify",
  "POSTGRES_FORCE_RLS_GUARD or POSTGRES_IDENTITY_OR_ROLE_GUARD blocks unsafe sessions. Check forced RLS, least privilege and the server marker. Treat POSTGRES_STARTUP_UNCONFIRMED as unresolved ownership and read its cause: a connection error code, an SQLSTATE with its message, or the names of the settings that differ.",
);
describe(
  "PostgresSource.start",
  "POSTGRES_NOT_READY or UNKNOWN_SQL_VARIANT prevents a read. Verify first and use a registered statement. After dispatch inspect operation failure and settlement separately.",
);
describe(
  "PostgresSource.close",
  "Repeated calls share one promise. Close cancels operations and waits for settlement observations. Check debt separately even after successful shutdown.",
);
describe(
  "RedisSource",
  "DUPLICATE_REDIS_LOOKUP rejects repeated names. Register each lookup once and check ACL namespaces.",
);
describe(
  "RedisSource.start",
  "SOURCE_DEBT or OVERLOADED blocks dispatch. UPSTREAM_ERROR can indicate an unknown tenant. Check lookup input for INVALID_RESULT. Inspect the operation result. A null field in a successful read is a missing value.",
);
describe(
  "OidcIdentityPort",
  "INVALID_PUBLIC_JWKS or INVALID_IDENTITY_PROJECTION blocks construction. Check the public key set and projection mappings.",
);
describe(
  "OidcIdentityPort.resolve",
  "AUTHENTICATION_FAILED rejects invalid tokens and missing projections. Check issuer, audience, time and key selection privately.",
);
describe(
  "startHttpProvider",
  "Configuration, ledger or socket startup failure rejects the promise. Check the binding and durable state before advertising readiness.",
);
describe(
  "HttpProvider.close",
  "If shutdown rejects, keep the route disabled and reconcile outstanding ledger entries before restarting.",
);
describe(
  "ProviderHandler.execute",
  "Handler rejection fails the provider operation. Preserve its receipt and record physical settlement independently of the HTTP response.",
);
describe(
  "processAuthority",
  "This cannot fail and records nothing. A restart forgets unproven work, so a source must be able to prove the end of its own work.",
);
describe(
  "Pqe.handler",
  "It never throws. REQUEST_BODY_ALREADY_READ goes to next when a parser in front has read the body. Mount the handler before that parser.",
);
describe(
  "Pqe.fetch",
  "It always resolves with a response. An aborted request and a shutdown give 503. A body that was already read gives 500 and REQUEST_BODY_ALREADY_READ in onError. A response that the host leaves unread for 250 ms is interrupted.",
);
describe(
  "Pqe.listen",
  "LISTEN_NOT_AVAILABLE rejects a second start or a start after close. A failed bind, for example EADDRINUSE, can be retried with another port.",
);
describe(
  "Pqe.close",
  "DRAIN_OWNERSHIP_UNCONFIRMED means that work has not proven its end. The sources then stay open, so report it before the process exits. SOURCE_CLOSE_FAILED carries the errors of the sources.",
);
describe(
  "SharedPqe.close",
  "It rejects like Pqe.close, and does nothing without a running instance. Next.js does not wait for it.",
);
describe(
  "Pqe.explain",
  "Reads settings that were checked at startup and has no failure of its own. Counts are estimates for the largest request of each query.",
);
describe(
  "PqeOptions.sources",
  "An exception rejects createPqe before any source is verified. Sources created before the exception stay with the host.",
);
describe(
  "PqeOptions.onError",
  "Its exceptions and rejections are ignored, so a broken logger loses the report but not the request.",
);
describe(
  "OwnedSource.verify",
  "A rejection stops the start. createPqe waits for the other verifications, closes every source and rejects with this error.",
);
describe(
  "OwnedSource.close",
  "A rejection is reported in SOURCE_CLOSE_FAILED after every other source has been closed.",
);
describe(
  "QueryServer",
  "Invalid TLS or shutdown settings can prevent construction. Validate host credentials and lifecycle settings before opening the listener.",
);
describe(
  "listen",
  "Binding can reject, for example with EADDRINUSE. Check host and port ownership before advertising readiness.",
);
describe(
  "QueryServer.close",
  "A shutdown failure can leave operations pending. Inspect the drain observations and outstanding leases before process exit.",
);
describe(
  "onPhase",
  "Keep the observer synchronous and isolate exceptions. Missing phase observations cannot determine request success.",
);
describe(
  "onTerminal",
  "Handle observer exceptions locally to avoid losing the terminal record. Use the request handle for actual cleanup.",
);
describe(
  "QueryServerOptions.metrics metricsSummary",
  "If the host sampler fails, treat the measurement as unavailable. Check the worker sample before serving another scrape.",
);
describe(
  "QueryServerOptions.prometheus",
  "A failed renderer invalidates the scrape. Keep the metrics endpoint private and report the renderer failure separately.",
);
describe(
  "QueryServerOptions.evidence",
  "A rejection fails the request with a generic error, and a result that never comes keeps its place. Use context.signal and return only plain data of up to 8 KiB.",
);
describe(
  "onDrain",
  "A failed notification cannot certify shutdown. Observe close and actual outstanding work.",
);
describe(
  "readRequestBody",
  "Rejects INVALID_REQUEST (400), REQUEST_TOO_LARGE (413) or UNSUPPORTED_MEDIA_TYPE (415). Correct the body or content type before dispatch.",
);
describe(
  "ndjsonEncoder",
  "Factory creation does not validate future payloads. Handle serialization failures when encoding each event.",
);
describe(
  "EventEncoder.encode",
  "A non-serializable value can throw before writing. Stop the stream and cancel work if a valid event cannot be emitted.",
);

describe(
  "BoundedTelemetry",
  "INVALID_TELEMETRY_REGISTRY rejects an invalid set of query names. Supply unique registered IDs.",
);
describe(
  "emit",
  "Invalid measurements can be discarded. Check rejectedTelemetry for vocabulary errors and exportFailures() for exporter exceptions.",
);
describe(
  "terminal",
  "A malformed terminal sample can be rejected. Validate it against terminalRecordSchema and keep cleanup tracking separate.",
);
describe(
  "span",
  "A bad span measurement can be dropped. Check dimensions and duration before exporting.",
);
describe(
  "phase",
  "A rejected observation does not imply query failure. Check the phase vocabulary and elapsed time.",
);
describe(
  "preDispatchDebt",
  "A missing debt observation cannot establish release. Verify the disposition with the operation owner.",
);
describe(
  "BoundedTelemetry.prometheus",
  "BOUNDED_TELEMETRY_TEXT_LIMIT aborts rendering. Reject the scrape and review registered dimensions.",
);
describe(
  "exportFailures",
  "This counter read has no failure path. A rising count means exporter callbacks failed. Inspect the host exporter.",
);
describe(
  "ResourceMetrics",
  "INVALID_METRIC_SOURCE_REGISTRY rejects an invalid source list. Check names and duplicates.",
);
describe(
  "render",
  "INVALID_RESOURCE_METRICS rejects an inconsistent worker sample. Collect a complete sample before rendering.",
);
describe(
  "openTelemetryMetrics createCounter createHistogram createObservableGauge",
  "The meter can throw during instrument registration. Check the instrument name, options and SDK initialization before accepting traffic.",
);
describe(
  "openTelemetryTracing",
  "Host tracing failures can surface when spans are started. Check the tracer, context and trace bindings together.",
);
describe(
  "ExecutionTracing.start startSource",
  "The tracing backend can fail when creating a span. Isolate the failure and end any span already acquired.",
);
describe(
  "setAttribute setStatus",
  "An SDK exception can lose the update. Isolate it and still end the span.",
);
describe(
  "end",
  "A backend error while ending a span affects observability. Release the remaining host resources in finally.",
);
describe(
  "count observe gauge",
  "Exporter callbacks can throw. BoundedTelemetry counts exporter failures. Check attribute names and units before sending further measurements.",
);

describe(
  "intentTimings",
  "Timing samples can be absent before the first intent. Do not treat missing measurements as zero latency.",
);
describe(
  "metadataDispatches",
  "This local count does not establish command success. Look up uncertain metadata outcomes by command identity.",
);
describe(
  "AuthorityClient.verify",
  "WORKER_GRANT_MISMATCH or WORKER_NOT_ADMITTED blocks startup. Verify the exact worker generation and grant.",
);
describe(
  "AuthorityClient.close",
  "Closing before outstanding acknowledgements arrive can leave outcomes uncertain. Drain operations before disconnecting.",
);
describe(
  "ControlServer",
  "Invalid server TLS configuration prevents secure startup. Check the server key and peer trust configuration.",
);
describe(
  "ControlServer.close",
  "A listener shutdown failure may leave connections open. Stop routing and inspect diagnostics before stopping the authority.",
);
describe(
  "CoordinationService",
  "INVALID_AUTHORITY_RENEWAL_INTERVAL rejects invalid renewal timing. Check it against the configured lease.",
);
describe(
  "CoordinationService.close",
  "Loss of authority during shutdown can leave resignation unconfirmed. Stop dispatch and verify leadership before handing over.",
);
describe(
  "elect",
  "A competing owner may retain leadership. If election fails or returns no grant, stay passive until ownership is confirmed.",
);
describe(
  "renew",
  "Stale or lost leadership invalidates renewal. Stop issuing commands until the current epoch is established.",
);
describe(
  "resign",
  "An unconfirmed resignation cannot establish a successor. Stop issuing commands and verify the current owner.",
);
describe(
  "dispatch dispatchAuthenticatedOperation",
  "A fenced generation or invalid command can be rejected before work starts. For an uncertain acknowledgement look up the original scoped command before acting.",
);
describe(
  "lookup scopedOutcome scopedAuthenticatedOutcome outcome",
  "A missing or inaccessible record does not prove the command failed. Check the exact generation, command ID and body in the original scope.",
);
describe(
  "authenticate",
  "A failed grant check must block dispatch. Validate generation and worker identity privately.",
);
describe(
  "bindBoot",
  "WORKER_BOOT_BINDING_CONFLICT indicates another runtime binding. Investigate the existing boot before admitting work.",
);
describe(
  "begin",
  "A rejected intent must prevent dispatch. For an uncertain acknowledgement preserve the charge and resolve the original operation ID.",
);
describe(
  "beginRegistered",
  "Registration failure prevents session use. If the reply is uncertain, retain the session charge and reconcile its original identity.",
);
describe(
  "acquired",
  "Failure to record physical identity leaves ownership unresolved. Stop further work and keep the operation charged.",
);
describe(
  "settle",
  "Missing or insufficient proof can reject settlement. Keep debt until independent verification succeeds.",
);
describe(
  "DockerRuntimeFencer",
  "Invalid signing or runtime configuration blocks fencing. Verify the local runtime and journal before relying on receipts.",
);
describe(
  "publicKey",
  "Key export can fail for invalid key material. Verify the public key before registering a verifier.",
);
describe(
  "runtimeId",
  "An unavailable runtime or mismatched identity cannot identify a target. Resolve the exact runtime before fencing.",
);
describe(
  "fence",
  "If fencing fails or the receipt is uncertain, preserve the generation charge. Check the durable journal and verify the receipt.",
);
describe(
  "FileFencingJournal",
  "INVALID_FENCING_JOURNAL_KEY rejects an unsuitable journal key. Restore the matching key before opening existing records.",
);
describe(
  "read",
  "FENCING_JOURNAL_CORRUPT or FENCING_JOURNAL_READ_UNCERTAIN requires investigation. Preserve the file and stop fencing.",
);
describe(
  "write",
  "FENCING_RECORD_CONFLICT or FENCING_PERSISTENCE_UNCERTAIN blocks confirmation. Reconcile the persisted record before continuing.",
);
describe(
  "PublicRuntimeReceiptVerifier",
  "Invalid public key material can fail during import. Use the matching fencer's public key.",
);
describe(
  "verify",
  "Treat a negative verification or verification exception as insufficient evidence. Check identity, scope and proof before retirement.",
);
describe(
  "verifyAll",
  "A failed or incomplete probe set cannot clear debt. Identify the missing server or operation and retain its charge.",
);
describe(
  "PostgresSettlementProbe",
  "DUPLICATE_PROBE_SERVER rejects ambiguous registrations. Use one probe configuration per physical server.",
);
describe(
  "SourceSettlementProbe",
  "Invalid probe configuration prevents reliable settlement checks. Verify source and server mappings before use.",
);
describe(
  "PostgresSettlementProbe.close SourceSettlementProbe.close",
  "Probe shutdown can leave verification incomplete. Keep unverified operations charged and drain probes before closing.",
);
describe(
  "PostgresCoordinationStore",
  "Configuration or pool setup failure blocks startup. Validate the control database and run verify before election.",
);
describe(
  "PostgresCoordinationStore.verify",
  "CONTROL_STORE_IDENTITY_GUARD or CONTROL_STORE_DURABILITY_GUARD blocks use. Verify the server identity, durability and installed control functions.",
);
describe(
  "PostgresCoordinationStore.metrics",
  "CONTROL_METRICS_UNAVAILABLE or CONTROL_METRICS_BUDGET_INVARIANT invalidates the sample. Reconcile reservations before reporting free capacity.",
);
describe(
  "configureBudget",
  "BUDGET_PROFILE_IMMUTABLE or DUPLICATE_SERVER_ALLOCATION rejects incompatible allocations. Compare with the installed profile.",
);
describe(
  "admit",
  "GENERATION_SLOTS_EXHAUSTED or SOURCE_BUDGET_EXHAUSTED prevents admission. Wait for verified retirement or settlement.",
);
describe(
  "transition",
  "GENERATION_FENCED means the generation is missing, fenced or retired. CONTROL_REJECTED means the command was refused and rolled back without proving the generation's state. Read the current generation before deciding. Neither permits releasing a reservation.",
);
describe(
  "retire",
  "FOREIGN_RUNTIME_RECEIPT or SOURCE_SETTLEMENT_UNCONFIRMED blocks retirement. Verify the runtime and all source operations before releasing capacity.",
);
describe(
  "PostgresCoordinationStore.close",
  "If pool shutdown fails, stop issuing control commands and preserve outstanding command IDs for reconciliation.",
);

describe(
  "PqeClient.createStore",
  "INVALID_QUERY_ENDPOINT rejects an unsafe route. INVALID_STORE_OPTIONS or snapshot validation errors require checking groups, budgets and the seed before mounting.",
);
describe(
  "MysqlSource.intentIdentity",
  "Returns the configured server ID without I/O. A successful read cannot verify the live database. Check the server identity during operation startup.",
);
describe(
  "HttpSource.intentIdentity",
  "Derives a provider operation ID locally. No network failure is reported here. Use the same generation and operation ID for dispatch.",
);
export function errorGuide(owner, method) {
  const key = owner + "." + method;
  const note = notes.get(key) ?? notes.get(method === "constructor" ? owner : method);
  if (!note) {
    throw Error("Missing error guide for " + key);
  }
  return note;
}
