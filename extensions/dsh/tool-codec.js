/**
 * Reversible tool name and call-id codec for one turn.
 *
 * The native prompt protocol only accepts `[A-Za-z0-9_-]{1,64}` tool names and
 * `[A-Za-z0-9_-]{1,256}` call ids, while the Harness hands the model whatever
 * names its tools registered. Encoding keeps a valid name verbatim and gives
 * every other name a stable hash suffix, so the model's reply decodes back to
 * the caller's exact name.
 */
import crypto from 'node:crypto';

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const CALL_ID = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * Create one turn's codec.
 * @returns the encode/decode operations and their release hooks.
 */
export function createToolCodec() {
  const rawToEncodedName = new Map();
  const encodedToRawName = new Map();
  const rawToEncodedIdQueue = new Map();
  const encodedToRawId = new Map();
  const usedIds = new Set();
  let sequence = 0;

  /**
   * Encode one tool name.
   * @param rawName - the caller's name.
   * @returns a name the native prompt protocol accepts.
   */
  function encodeToolName(rawName) {
    const key = typeof rawName === 'string' && rawName.length > 0 ? rawName : 'tool';
    const known = rawToEncodedName.get(key);
    if (known !== undefined) return known;
    if (TOOL_NAME.test(key) && !encodedToRawName.has(key)) {
      rawToEncodedName.set(key, key);
      encodedToRawName.set(key, key);
      return key;
    }
    const base = key.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'tool';
    for (let attempt = 0; ; attempt += 1) {
      const hashInput = attempt === 0 ? key : `${key}\0${attempt}`;
      const hash = crypto.createHash('sha256').update(hashInput).digest('hex').slice(0, 8);
      const candidate = `${base.slice(0, Math.max(1, 64 - 1 - hash.length))}_${hash}`;
      if (!encodedToRawName.has(candidate)) {
        rawToEncodedName.set(key, candidate);
        encodedToRawName.set(candidate, key);
        return candidate;
      }
    }
  }

  /**
   * Decode one encoded tool name.
   * @param encoded - the name the model called.
   * @returns the caller's original name.
   */
  function decodeToolName(encoded) {
    return encodedToRawName.get(encoded) ?? encoded;
  }

  function allocateId(rawId) {
    const key = typeof rawId === 'string' && rawId.length > 0 ? rawId : `call_${++sequence}`;
    let candidate;
    if (CALL_ID.test(key) && !usedIds.has(key)) {
      candidate = key;
    } else {
      const sanitized = key.replace(/[^A-Za-z0-9_-]/g, '_') || 'call';
      const suffix = `_${++sequence}`;
      candidate = `${sanitized.slice(0, Math.max(1, 256 - suffix.length))}${suffix}`;
      while (usedIds.has(candidate)) {
        const extra = `_${++sequence}`;
        candidate = `${sanitized.slice(0, Math.max(1, 256 - extra.length))}${extra}`;
      }
    }
    usedIds.add(candidate);
    encodedToRawId.set(candidate, key);
    return candidate;
  }

  /**
   * Encode one assistant tool call id, remembering it for its result.
   * @param rawId - the durable call id.
   * @returns an id the native prompt protocol accepts.
   */
  function encodeAssistantToolCallId(rawId) {
    const key = typeof rawId === 'string' && rawId.length > 0 ? rawId : `call_${++sequence}`;
    const candidate = allocateId(key);
    const queue = rawToEncodedIdQueue.get(key) ?? [];
    queue.push(candidate);
    rawToEncodedIdQueue.set(key, queue);
    return candidate;
  }

  /**
   * Encode one tool result's call id, consuming the call it answers.
   * @param rawId - the durable call id.
   * @returns the id of the call this result belongs to.
   */
  function encodeToolResultCallId(rawId) {
    const key = typeof rawId === 'string' ? rawId : '';
    const queue = key.length > 0 ? rawToEncodedIdQueue.get(key) : undefined;
    if (queue !== undefined && queue.length > 0) return queue.shift();
    return allocateId(key.length > 0 ? key : `call_${++sequence}`);
  }

  /**
   * Forget one encoded id that will never be answered.
   * @param encodedId - the id to release.
   */
  function releaseEncodedToolCallId(encodedId) {
    const rawId = encodedToRawId.get(encodedId);
    if (rawId === undefined) return;
    const queue = rawToEncodedIdQueue.get(rawId);
    if (queue === undefined) return;
    const index = queue.indexOf(encodedId);
    if (index >= 0) queue.splice(index, 1);
  }

  /**
   * Decode one encoded call id.
   * @param encodedId - the id the model produced.
   * @returns the caller's original id.
   */
  function decodeToolCallId(encodedId) {
    return encodedToRawId.get(encodedId) ?? encodedId;
  }

  return {
    encodeToolName,
    decodeToolName,
    encodeAssistantToolCallId,
    encodeToolResultCallId,
    releaseEncodedToolCallId,
    decodeToolCallId,
  };
}
