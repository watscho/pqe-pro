import { channel } from "node:diagnostics_channel";

const requestErrors = channel("http.client.request.error");
const commandIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const errorCodes = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ABORT_ERR",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_STREAM_DESTROYED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
]);

/** Private qualification observer. It never retains requests, reads bodies or changes transport ownership. */
export function installControlTransportObservation({ endpoint, emit, now = Date.now }) {
  const origin = new URL(endpoint);
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    typeof emit !== "function" ||
    typeof now !== "function"
  ) {
    throw new Error("CONTROL_TRANSPORT_OBSERVATION_OPTIONS");
  }

  let stopped = false;
  let emitted = 0;

  function stop() {
    if (stopped) {
      return;
    }

    stopped = true;
    requestErrors.unsubscribe(observe);
  }

  function observe(message) {
    if (stopped) {
      return;
    }

    try {
      const request = message?.request;
      const path = request?.path;
      if (
        request?.method !== "POST" ||
        !["/v1/control", "/v1/lookup"].includes(path) ||
        typeof request.getHeader !== "function" ||
        request.getHeader("host") !== origin.host
      ) {
        return;
      }

      const commandId = request.getHeader("x-pqe-command-id");
      const recordedAtUnixMs = now();
      if (
        typeof commandId !== "string" ||
        !commandIdPattern.test(commandId) ||
        !Number.isSafeInteger(recordedAtUnixMs) ||
        recordedAtUnixMs < 0
      ) {
        return;
      }

      const code = message?.error?.code;
      const socket = request.socket;
      const response = request.res;
      const bytesWritten = socket?.bytesWritten;
      const record = Object.freeze({
        event: "worker_control_transport_error",
        commandId,
        path,
        errorCode: errorCodes.has(code) ? code : "OTHER",
        reusedSocket: request.reusedSocket === true,
        socketAssigned: socket !== undefined && socket !== null,
        socketBytesWritten:
          Number.isSafeInteger(bytesWritten) && bytesWritten >= 0 ? bytesWritten : null,
        requestFinished: request.writableFinished === true,
        requestDestroyed: request.destroyed === true,
        responseStarted: response !== undefined && response !== null,
        recordedAtUnixMs,
      });

      emitted++;
      if (emit(record) === false || emitted >= 8) {
        stop();
      }
    } catch {
      // Diagnostic sink/getter failures must not change the original HTTP error path.
      stop();
    }
  }

  requestErrors.subscribe(observe);
  return stop;
}
