/**
 * Native Gemini failures restated in the Harness failure vocabulary.
 *
 * The Host normalizes whatever an adapter throws: it trusts an error's own
 * `failure` snapshot only when that snapshot's `code` equals the error's own
 * `code`, so this class carries both and needs no Host import.
 */

/** Stable provider-neutral codes this adapter raises. */
export const CODES = Object.freeze({
  AUTH: 'AUTH',
  QUOTA: 'QUOTA',
  RATE_LIMIT: 'RATE_LIMIT',
  CONTEXT_WINDOW_EXCEEDED: 'CONTEXT_WINDOW_EXCEEDED',
  INVALID_REQUEST: 'INVALID_REQUEST',
  CONTENT_REFUSED: 'CONTENT_REFUSED',
  MODEL_UNSUPPORTED: 'MODEL_UNSUPPORTED',
  EMPTY_RESPONSE: 'EMPTY_RESPONSE',
  MALFORMED_RESPONSE: 'MALFORMED_RESPONSE',
  INVALID_TOOL_ARGUMENTS: 'INVALID_TOOL_ARGUMENTS',
  TIMEOUT: 'TIMEOUT',
  TRANSPORT: 'TRANSPORT',
  SERVER: 'SERVER',
  ABORTED: 'ABORTED',
  MISSING_CREDENTIAL: 'MISSING_CREDENTIAL',
  UNKNOWN: 'UNKNOWN',
});

/** One adapter failure carrying the facts the Host's retry policy reads. */
export class GeminiAppError extends Error {
  /**
   * @param message - non-empty human-readable failure summary.
   * @param code - provider-neutral failure code.
   * @param options - optional HTTP status and cause.
   */
  constructor(message, code, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'GeminiAppError';
    this.code = code;
    if (Number.isInteger(options.status)) this.status = options.status;
    /** Serialized snapshot the Host's failure normalizer reads. */
    this.failure = Object.freeze({
      message,
      code,
      ...(Number.isInteger(options.status) ? { status: options.status } : {}),
    });
  }
}

const TOOL_PROTOCOL_CODES = new Set([
  'INVALID_TOOL_CALL',
  'INVALID_TOOL_JSON',
  'TOOL_CALL_NOT_ALLOWED',
  'UNDECLARED_TOOL',
  'TOOL_CHOICE_MISMATCH',
  'TOOL_ARGUMENT_SCHEMA_MISMATCH',
  'TOOL_CHOICE_NOT_SATISFIED',
  'TRUNCATED_TOOL_CALL',
  'UNSUPPORTED_TOOL_SCHEMA',
  'TOOL_SIZE_LIMIT',
  'INVALID_TOOL_DECLARATION',
  'UNSUPPORTED_TOOL_TYPE',
  'INVALID_TOOLS',
]);

const VERIFICATION_CODES = new Set([
  'INCOMPLETE_NATIVE_RESPONSE',
  'NON_MONOTONIC_NATIVE_RESPONSE',
  'INVALID_NATIVE_RESPONSE',
  'MISSING_NATIVE_MODE_EVIDENCE',
  'INVALID_NATIVE_INPUT',
  'NATIVE_SOFT_ERROR_RESPONSE',
  'NATIVE_OUTPUT_NOT_TEXT',
  'NATIVE_STRUCTURED_OUTPUT_UNSUPPORTED',
]);

const TERMS_PATTERN = /terms of service|tos_not_accepted/i;
const TIER_PATTERN = /requires_advanced|mismatched_bard_mode|invalid_bard_mode/i;

/**
 * Turn one thrown native failure into the error the Host records and retries.
 * @param error - whatever the transport, provider, or turn raised.
 * @param options - the requested model id, for the message, and the abort signal.
 * @returns a GeminiAppError carrying a stable code.
 */
export function toGeminiAppError(error, { model, signal } = {}) {
  if (error instanceof GeminiAppError) return error;
  const code = typeof error?.code === 'string' ? error.code : '';
  const status = Number.isInteger(error?.status) ? error.status : undefined;
  const upstream = typeof error?.message === 'string' ? error.message : '';
  const evidence = error?.nativeEvidence;
  const grpcMessage = typeof evidence?.upstreamMessage === 'string' ? evidence.upstreamMessage : '';
  const detail = [upstream, grpcMessage].filter((part) => part.length > 0).join(' — ');
  const fail = (message, nextCode, nextStatus = status) =>
    new GeminiAppError(message, nextCode, {
      ...(nextStatus === undefined ? {} : { status: nextStatus }),
      cause: error,
    });

  if (signal?.aborted || code === 'NATIVE_TURN_ABORTED' || code === 'REQUEST_CANCELLED' || code === 'ABORT_ERR') {
    return fail('Gemini App request was aborted', CODES.ABORTED);
  }
  if (
    code === 'NATIVE_QUOTA_EXHAUSTED' ||
    code === 'NATIVE_QUOTA_INSUFFICIENT' ||
    code === 'QUOTA_DOWNGRADE_REJECTED' ||
    status === 429
  ) {
    return fail(
      'Google Gemini quota is exhausted for this account. Wait for the usage window to reset, or switch to gemini-hydrogen.',
      CODES.QUOTA,
      429,
    );
  }
  if (code === 'PROMPT_TOO_LARGE' || code === 'REQUEST_TOO_LARGE' || status === 413) {
    return fail('413 request_too_large: the prompt exceeds the context window.', CODES.CONTEXT_WINDOW_EXCEEDED, 413);
  }
  if (
    status === 401 ||
    status === 403 ||
    code === 'NATIVE_PERMISSION_OR_AUTH' ||
    code === 'ACCOUNT_LOGIN_REQUIRED' ||
    code === 'OAUTH_REFRESH_FAILED' ||
    code === 'INVALID_TOKEN' ||
    code === 'NATIVE_CREDENTIAL_REQUIRED'
  ) {
    return fail(
      `Google Gemini sign-in expired or was denied${code === '' ? '' : ` (${code})`}. Run /gemini-login to sign in again.`,
      CODES.AUTH,
      status,
    );
  }
  if (code === 'NATIVE_PRECONDITION_REQUIRED') {
    if (TERMS_PATTERN.test(detail)) {
      return fail(
        `Google Gemini Terms of Service are not accepted for this account: ${detail}. Run /gemini-login again, or accept them in the official Gemini app.`,
        CODES.AUTH,
        403,
      );
    }
    if (TIER_PATTERN.test(detail)) {
      return fail(
        `Selected model (${model ?? 'requested model'}) needs a paid Google AI subscription: ${detail}. Switch to gemini-auto or gemini-hydrogen.`,
        CODES.MODEL_UNSUPPORTED,
      );
    }
    return fail(
      `Google rejected this request for the account (${detail || 'no detail'}). Free accounts only serve gemini-auto.`,
      CODES.MODEL_UNSUPPORTED,
    );
  }
  if (code === 'MODEL_DOWNGRADE_REJECTED') {
    return fail(
      `Requested model (${model ?? 'selected model'}) was downgraded or is unavailable for this account. Try gemini-hydrogen, or gemini-auto on a Free account.`,
      CODES.MODEL_UNSUPPORTED,
    );
  }
  if (code === 'NATIVE_RESPONSE_REFUSED') {
    return fail(`Google Gemini refused this request${detail === '' ? '' : `: ${detail}`}`, CODES.CONTENT_REFUSED, 422);
  }
  if (code === 'EMPTY_NATIVE_RESPONSE') {
    return fail('Google Gemini returned a completed turn with no visible text.', CODES.EMPTY_RESPONSE, 502);
  }
  if (code === 'NATIVE_ASYNC_RESPONSE_UNSUPPORTED') {
    return fail(
      'Google Gemini answered with an asynchronous Deep Think placeholder, which this route cannot follow.',
      CODES.MODEL_UNSUPPORTED,
      422,
    );
  }
  if (code === 'NATIVE_TURN_TIMEOUT' || /timed? out/i.test(upstream)) {
    return fail(`Google Gemini did not answer in time${detail === '' ? '' : `: ${detail}`}`, CODES.TIMEOUT);
  }
  if (VERIFICATION_CODES.has(code)) {
    return fail(
      `Google Gemini response failed verification${code === '' ? '' : ` [${code}]`}${detail === '' ? '' : `: ${detail}`}`,
      CODES.MALFORMED_RESPONSE,
      502,
    );
  }
  if (TOOL_PROTOCOL_CODES.has(code)) {
    return fail(
      `The model produced an invalid tool call${code === '' ? '' : ` [${code}]`}${detail === '' ? '' : `: ${detail}`}`,
      CODES.INVALID_TOOL_ARGUMENTS,
      502,
    );
  }
  if (code === 'NATIVE_RATE_LIMITED') {
    return fail(detail || 'Google Gemini rate limited this account.', CODES.RATE_LIMIT, 429);
  }
  if (status === 400) return fail(detail || 'Google Gemini rejected the request as invalid.', CODES.INVALID_REQUEST, 400);
  if (status !== undefined && status >= 500) {
    return fail(detail || 'Google Gemini failed the request.', CODES.SERVER, status);
  }
  return fail(
    detail === '' ? 'Google Gemini request failed.' : `Google Gemini request failed: ${detail}`,
    CODES.SERVER,
  );
}
