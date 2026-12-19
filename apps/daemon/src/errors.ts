// Errors the daemon's own layers raise. Each carries the name a client branches on; the tRPC layer
// and the plain HTTP layer both turn one into their own reply form, so a store never imports either.

export const STATUS = {
  PARSE_ERROR: 400, BAD_REQUEST: 400, UNAUTHORIZED: 401, PAYMENT_REQUIRED: 402, FORBIDDEN: 403, NOT_FOUND: 404, METHOD_NOT_SUPPORTED: 405, TIMEOUT: 408, CONFLICT: 409,
  PRECONDITION_FAILED: 412, PAYLOAD_TOO_LARGE: 413, UNSUPPORTED_MEDIA_TYPE: 415, PRECONDITION_REQUIRED: 417, UNPROCESSABLE_CONTENT: 422, TOO_MANY_REQUESTS: 429,
  CLIENT_CLOSED_REQUEST: 500, INTERNAL_SERVER_ERROR: 500, NOT_IMPLEMENTED: 501, BAD_GATEWAY: 502, SERVICE_UNAVAILABLE: 503, GATEWAY_TIMEOUT: 504,
} as const;
export type ErrorCode = keyof typeof STATUS;

export class DaemonError extends Error {
  override name = 'DaemonError';
  readonly code: ErrorCode;
  /** The daemon's finer code, sent as `data.appCode` on a tRPC error. */
  readonly appCode: string | undefined;
  constructor(code: ErrorCode, message: string, options: {appCode?: string; cause?: unknown} = {}) {
    super(message, options.cause === undefined ? undefined : {cause: options.cause});
    this.code = code;
    this.appCode = options.appCode;
  }
}

export const notFound = (message: string) => new DaemonError('NOT_FOUND', message);
export const badRequest = (message: string) => new DaemonError('BAD_REQUEST', message);
export const notAvailable = (what: string) => new DaemonError('PRECONDITION_FAILED', `${what} isn't available in Aux.`, {appCode: 'AUX_NOT_AVAILABLE'});

export const SECRET_NOT_SAVED = 'AUX_SECRET_NOT_SAVED';
export const NOT_SAVED_REASON = 'the Keychain is unavailable. Aux keeps using what you entered until it quits, and saves that once the Keychain is back.';
export const secretNotSaved = (what: string, cause?: unknown) =>
  new DaemonError('SERVICE_UNAVAILABLE', `${what} was not saved: ${NOT_SAVED_REASON}`, {appCode: SECRET_NOT_SAVED, cause});
export const isSecretNotSaved = (error: unknown): error is DaemonError => error instanceof Error && (error as {appCode?: unknown}).appCode === SECRET_NOT_SAVED;
