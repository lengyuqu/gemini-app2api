/**
 * One native turn translated into Harness stream chunks.
 *
 * The native transport publishes whole tool calls and cumulative text
 * snapshots; the Harness protocol wants block deltas. This module owns that
 * translation and nothing else: credential resolution, image upload, and
 * response verification all stay in the gateway transport it drives.
 */
import { openDirectTurn as defaultOpenDirectTurn } from '../../src/gateway/native-transport.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { NativeDirectProvider as DefaultNativeDirectProvider } from '../../src/native-provider.mjs';
import {
  TOOL_ERRORS,
  automaticRecoveryKind as defaultAutomaticRecoveryKind,
} from '../../src/gateway/automatic-recovery.mjs';
import { canCompleteInterruptedOutput } from '../../src/gateway/output-recovery.mjs';
import { estimateUsage, measurePromptImagePayload } from '../../src/openai-usage.mjs';
import { toGeminiAppError } from './errors.js';

/** Verified text this route withholds before it starts publishing. */
const PREFIX_BYTES = 2048;

const ALLOWED_RECOVERY_KINDS = new Set([
  'transport',
  'tool_protocol',
  'structured_output',
  'incomplete_response',
  'provider_soft_error',
  'empty_response',
]);

function hasTrailingHighSurrogate(text) {
  if (!text) return false;
  const code = text.charCodeAt(text.length - 1);
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Split text so a delta never ends inside a surrogate pair.
 * @param text - pending text to publish.
 * @returns publishable text and the trailing high surrogate, when any.
 */
function splitCompleteCodePoints(text) {
  if (!text) return { ready: '', trailing: '' };
  if (hasTrailingHighSurrogate(text)) {
    const head = text.slice(0, -1);
    return { ready: head.isWellFormed() ? head : head.toWellFormed(), trailing: text.slice(-1) };
  }
  return { ready: text.isWellFormed() ? text : text.toWellFormed(), trailing: '' };
}

function contentChars(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    return content.reduce((total, part) => total + (typeof part?.text === 'string' ? part.text.length : 0), 0);
  }
  return 0;
}

/** Unbounded chunk queue that ends when its producer settles. */
function createQueue() {
  const values = [];
  const waiters = [];
  let ended = false;
  return {
    push(value) {
      if (ended) return;
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else values.push(value);
    },
    end() {
      if (ended) return;
      ended = true;
      while (waiters.length > 0) waiters.shift()(undefined);
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (values.length > 0) {
          yield values.shift();
          continue;
        }
        if (ended) return;
        const next = await new Promise((resolve) => waiters.push(resolve));
        if (next === undefined) return;
        yield next;
      }
    },
  };
}

/**
 * Translate one verified native turn into Harness chunks.
 * @param options - the Harness request.
 * @param dependencies - credential, prompt builder, and transport seams.
 * @returns the chunk iterable, ending with one terminal `finish` chunk.
 */
export function streamNativeTurn(options, dependencies) {
  const {
    resolveAccessToken,
    buildBody,
    openTurn = defaultOpenDirectTurn,
    NativeDirectProvider = DefaultNativeDirectProvider,
    automaticRecoveryKind = defaultAutomaticRecoveryKind,
    blobCache = createImageBlobCache(),
  } = dependencies;
  const signal = options.signal;
  const queue = createQueue();

  void (async () => {
    let publishedBytes = 0;
    let toolCallCount = 0;
    let promptChars = 0;
    let imageCount = 0;

    let index = -1;
    let textOpen = false;
    let textText = '';
    let pendingSurrogate = '';
    let buffer = '';
    let started = false;
    let observedThinking;
    let hasToolCalls = false;

    const openText = () => {
      if (textOpen) return;
      index += 1;
      textOpen = true;
      textText = '';
      queue.push({ type: 'block-start', index, blockType: 'text' });
    };

    const publishText = (text) => {
      if (text.length === 0) return;
      openText();
      textText += text;
      publishedBytes += Buffer.byteLength(text, 'utf8');
      queue.push({ type: 'text-delta', index, text });
    };

    const closeText = () => {
      if (!textOpen) return;
      textOpen = false;
      queue.push({ type: 'block-end', index, block: { type: 'text', text: textText } });
    };

    /** Publish held text, then release a trailing high surrogate once it can never pair. */
    const flushHeld = (final) => {
      if (buffer.length > 0) {
        const held = pendingSurrogate + buffer;
        buffer = '';
        pendingSurrogate = '';
        const { ready, trailing } = splitCompleteCodePoints(held);
        publishText(ready);
        pendingSurrogate = trailing;
      }
      if (final && pendingSurrogate.length > 0) {
        pendingSurrogate = '';
        publishText('\uFFFD');
      }
    };

    const startOutput = () => {
      started = true;
      flushHeld(false);
    };

    try {
      const { payload, codec } = await buildBody(options);
      promptChars = Array.isArray(payload.messages)
        ? payload.messages.reduce((total, message) => total + contentChars(message?.content), 0)
        : 0;
      ({ imageCount } = measurePromptImagePayload(payload));

      const provider = new NativeDirectProvider(
        {
          getValidAccessToken: async () => {
            let token;
            try {
              token = await resolveAccessToken({ signal });
            } catch (error) {
              // The transport only understands its own credential vocabulary;
              // anything else it would report as an anonymous turn failure.
              throw Object.assign(new Error(error instanceof Error ? error.message : 'Google Gemini credential is missing'), {
                code: 'NATIVE_CREDENTIAL_REQUIRED',
                status: 401,
                cause: error,
              });
            }
            if (!token) {
              throw Object.assign(new Error('Google Gemini credential is missing'), {
                code: 'NATIVE_CREDENTIAL_REQUIRED',
                status: 401,
              });
            }
            return token;
          },
        },
        { openTurn, blobCache, modelAlias: options.model, allowAutoModel: true },
      );

      let attempts = 0;
      let recoveryCode;
      let recoveryReason;

      while (true) {
        try {
          const onDelta = async (event) => {
            if (!event || typeof event !== 'object') return;
            if (event.reset) {
              if (!started) {
                buffer = '';
                return;
              }
              throw Object.assign(new Error('Upstream stream reset after output had started'), {
                code: 'NON_MONOTONIC_NATIVE_RESPONSE',
              });
            }
            if (event.response?.thinkingLevel !== undefined && event.response.thinkingLevel !== null) {
              observedThinking = event.response.thinkingLevel;
            }
            if (typeof event.content === 'string' && event.content.length > 0) {
              const combined = pendingSurrogate + event.content;
              if (started) {
                const { ready, trailing } = splitCompleteCodePoints(combined);
                pendingSurrogate = trailing;
                publishText(ready);
              } else {
                buffer = combined;
                const { ready } = splitCompleteCodePoints(buffer);
                if (Buffer.byteLength(ready, 'utf8') >= PREFIX_BYTES) startOutput();
              }
            }
            if (event.call) {
              if (!started) startOutput();
              flushHeld(true);
              closeText();
              hasToolCalls = true;
              toolCallCount += 1;
              const name = codec.decodeToolName(event.call.function.name);
              const id = codec.decodeToolCallId(event.call.id);
              const rawArguments = typeof event.call.function.arguments === 'string' && event.call.function.arguments.length > 0
                ? event.call.function.arguments
                : '{}';
              index += 1;
              queue.push({ type: 'block-start', index, blockType: 'tool-call' });
              queue.push({ type: 'tool-call-delta', index, id, name, argumentsDelta: rawArguments });
              queue.push({ type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: rawArguments } });
            }
          };

          const turnResult = await provider.runTurn('gemini-app', payload, onDelta, {
            incrementalOutput: true,
            deferToolCalls: true,
            signal,
            recoveryCode,
            recoveryReason,
            getOutputCommitState: () => ({ publishedBytes, toolCallCount }),
          });
          if (turnResult?.thinkingLevel !== undefined && turnResult.thinkingLevel !== null) {
            observedThinking = turnResult.thinkingLevel;
          }
          break;
        } catch (error) {
          if (
            canCompleteInterruptedOutput({
              error,
              publishedBytes,
              callCount: toolCallCount,
              hasVisibleText: publishedBytes > 0 || buffer.trim().length > 0,
              aborted: signal?.aborted === true,
              allowPrefixPartialOnTransport: false,
              salvageToolErrors: true,
              toolErrors: TOOL_ERRORS,
            })
          ) {
            break;
          }
          if (!started && !signal?.aborted && error?.code !== 'NATIVE_TURN_ABORTED' && error?.code !== 'REQUEST_CANCELLED') {
            const kind = automaticRecoveryKind(error, options.model, { allowAutoModel: true });
            const maxRetries = kind === 'tool_protocol' || kind === 'structured_output' ? 2 : 1;
            if (ALLOWED_RECOVERY_KINDS.has(kind) && attempts < maxRetries) {
              attempts += 1;
              recoveryCode = error.code;
              recoveryReason = error.toolProtocolReason ?? error.nativeEvidence?.toolProtocolReason ?? null;
              buffer = '';
              pendingSurrogate = '';
              observedThinking = undefined;
              continue;
            }
          }
          throw error;
        }
      }

      if (!started) startOutput();
      flushHeld(true);
      closeText();

      const usage = estimateUsage({ promptChars, imageCount, outputBytes: publishedBytes });
      queue.push({
        type: 'usage',
        usage: {
          inputTokens: usage.prompt_tokens,
          outputTokens: usage.completion_tokens,
          totalTokens: usage.total_tokens,
        },
      });
      queue.push({
        type: 'finish',
        reason: hasToolCalls ? { kind: 'tool-calls' } : { kind: 'stop' },
      });
      queue.end();
    } catch (error) {
      const failure = toGeminiAppError(error, { model: options.model, signal });
      queue.push({
        type: 'finish',
        reason: signal?.aborted
          ? { kind: 'aborted', failure: failure.failure }
          : { kind: 'error', failure: failure.failure },
      });
      queue.end();
    }
  })();

  return queue;
}
