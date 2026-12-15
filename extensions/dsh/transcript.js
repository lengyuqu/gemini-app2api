/**
 * Harness conversation → native Gemini prompt.
 *
 * The native endpoint takes one user turn of plain text plus uploaded images,
 * so this module flattens the whole Harness transcript into that single prompt,
 * exactly as the gateway and the Pi extension do. Tool calls are declared as a
 * caller-owned text protocol (see `src/tool-protocol.mjs`), never as native
 * function calling.
 */
import { createToolCodec } from './tool-codec.js';
import { MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES, SUPPORTED_IMAGE_MIMES } from '../../src/image-input.mjs';
import { REASONING_EFFORT_LEVELS } from '../../src/openai-contract.mjs';

const ALLOWED_IMAGE_MIMES = new Set(SUPPORTED_IMAGE_MIMES);

/** Largest request-image edge this route asks the attachment service for. */
const REQUEST_IMAGE_MAX_DIMENSION = 2048;

/** Per-image byte target for a request version. */
const REQUEST_IMAGE_BYTES = 8 * 1024 * 1024;

function sanitizeText(value) {
  if (typeof value !== 'string') return '';
  return value.isWellFormed() ? value : value.toWellFormed();
}

function sanitizeJson(value) {
  if (typeof value === 'string') return sanitizeText(value);
  if (Array.isArray(value)) return value.map(sanitizeJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[sanitizeText(key)] = sanitizeJson(child);
    return out;
  }
  return value;
}

/**
 * Map a Harness reasoning effort onto the native thinking level.
 * @param effort - the request's reasoning effort, when it named one.
 * @returns 0 (off), 1 (standard) or 2 (extended); extended is the default.
 */
export function nativeThinkingLevel(effort) {
  if (typeof effort !== 'string') return 2;
  if (effort === 'off' || effort === 'none') return 0;
  const level = REASONING_EFFORT_LEVELS[effort];
  return Number.isSafeInteger(level) ? level : 2;
}

function textOf(content, separator = '\n') {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join(separator);
}

/**
 * Serialize one assistant tool call's arguments.
 * @param block - a durable tool-call block.
 * @returns the JSON object text the native prompt carries.
 */
export function serializeToolArguments(block) {
  if (typeof block.arguments !== 'string') return '{}';
  try {
    const parsed = JSON.parse(block.arguments);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '{}';
    return sanitizeText(JSON.stringify(sanitizeJson(parsed)));
  } catch {
    return '{}';
  }
}

/**
 * Ask the attachment service for one request version of a durable image.
 * @param attachments - the Host attachment service.
 * @param ref - the durable image reference.
 * @param signal - cancellation for the read and resize.
 * @returns a data URL for the encoded image, or text explaining why it was dropped.
 */
async function resolveImage(attachments, ref, signal) {
  if (attachments === undefined) return { text: '[Image omitted: no attachment service is mounted]' };
  if (!ALLOWED_IMAGE_MIMES.has(ref?.mediaType)) {
    return { text: `[Image omitted: unsupported format ${String(ref?.mediaType ?? 'unknown')}]` };
  }
  let version;
  try {
    version = await attachments.readImageRequest(ref, {
      width: Math.min(REQUEST_IMAGE_MAX_DIMENSION, Math.max(1, ref.width)),
      height: Math.min(REQUEST_IMAGE_MAX_DIMENSION, Math.max(1, ref.height)),
      maxImageBytes: REQUEST_IMAGE_BYTES,
      imageTargetBytes: REQUEST_IMAGE_BYTES,
    }, signal);
  } catch (error) {
    return { text: `[Image omitted: ${error instanceof Error ? error.message : String(error)}]` };
  }
  if (!version?.data || version.bytes <= 0) return { text: '[Image omitted: empty image payload]' };
  if (version.bytes > MAX_IMAGE_BYTES) {
    return { text: `[Image omitted: ${version.mediaType} exceeded ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB limit]` };
  }
  return { bytes: version.bytes, url: `data:${version.mediaType};base64,${Buffer.from(version.data).toString('base64')}` };
}

/**
 * Build the native chat body for one Harness request.
 *
 * System text becomes the prompt preamble; every image is resolved to one
 * request version and carried as a data URL for the transport to upload; tool
 * declarations keep their caller names through a reversible codec, because the
 * native prompt protocol only accepts `[A-Za-z0-9_-]{1,64}`.
 * @param options - the Harness request.
 * @param dependencies - attachment service and the system prompt to prepend.
 * @returns the canonical chat body and its codec.
 */
export async function buildNativeBody(options, { attachments, systemText = '' } = {}) {
  const codec = createToolCodec();
  const messages = Array.isArray(options?.messages) ? options.messages : [];
  const systemParts = [sanitizeText(systemText)];
  for (const message of messages) {
    if (message?.role !== 'system') continue;
    systemParts.push(sanitizeText(textOf(message.content)));
  }
  const systemPrompt = systemParts.filter((part) => part.length > 0).join('\n\n');

  const tools = (Array.isArray(options?.tools) ? options.tools : []).map((tool) => {
    const encodedName = codec.encodeToolName(tool.name);
    const parameters = tool.parameters && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters)
      ? sanitizeJson(tool.parameters)
      : { type: 'object' };
    return {
      type: 'function',
      function: {
        name: encodedName,
        ...(typeof tool.description === 'string' ? { description: sanitizeText(tool.description) } : {}),
        parameters,
      },
    };
  });

  const accepted = new Map();
  const degraded = new Map();
  let imageCount = 0;
  let imageBytes = 0;

  for (const [messageIndex, message] of messages.entries()) {
    if (message?.role !== 'user' && message?.role !== 'tool') continue;
    if (!Array.isArray(message.content)) continue;
    for (const [blockIndex, block] of message.content.entries()) {
      if (block?.type !== 'image') continue;
      const key = `${messageIndex}:${blockIndex}`;
      if (block.offloaded === true) {
        degraded.set(key, `[Image omitted to fit request limits; ${String(block.attachment?.attachmentId ?? 'attachment')}]`);
        continue;
      }
      if (imageCount >= MAX_IMAGES) {
        degraded.set(key, `[Image omitted: exceeded ${MAX_IMAGES}-image limit]`);
        continue;
      }
      const resolved = await resolveImage(attachments, block.attachment, options.signal);
      if (resolved.text !== undefined) {
        degraded.set(key, resolved.text);
        continue;
      }
      if (imageBytes + resolved.bytes > MAX_TOTAL_IMAGE_BYTES) {
        degraded.set(key, '[Image omitted: exceeded the total image budget]');
        continue;
      }
      imageBytes += resolved.bytes;
      imageCount += 1;
      accepted.set(key, { type: 'image_url', image_url: { url: resolved.url } });
    }
  }

  const out = [];
  if (systemPrompt.length > 0) out.push({ role: 'system', content: systemPrompt });

  const pendingToolCalls = [];
  const pendingSet = new Set();
  const pendingImages = [];

  const flushPending = () => {
    for (const callId of pendingToolCalls) {
      codec.releaseEncodedToolCallId(callId);
      out.push({ role: 'tool', tool_call_id: callId, content: '[Tool execution aborted]' });
    }
    pendingToolCalls.length = 0;
    pendingSet.clear();
    if (pendingImages.length > 0) {
      out.push({ role: 'user', content: pendingImages.splice(0, pendingImages.length) });
    }
  };

  for (const [messageIndex, message] of messages.entries()) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'system' || message.role === 'developer') continue;

    if (message.role === 'user') {
      flushPending();
      const blocks = Array.isArray(message.content) ? message.content : [];
      const parts = [];
      let hasImage = false;
      for (const [blockIndex, block] of blocks.entries()) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push({ type: 'text', text: sanitizeText(block.text) });
        } else if (block.type === 'image') {
          const key = `${messageIndex}:${blockIndex}`;
          if (accepted.has(key)) {
            hasImage = true;
            parts.push(accepted.get(key));
          } else {
            parts.push({ type: 'text', text: degraded.get(key) ?? '[Image omitted]' });
          }
        } else if (block.type === 'file') {
          parts.push({ type: 'text', text: '[File attachment; read its saved path with your file tools.]' });
        }
      }
      if (!hasImage) {
        out.push({ role: 'user', content: parts.map((part) => part.text).join('') });
      } else {
        out.push({ role: 'user', content: parts });
      }
      continue;
    }

    if (message.role === 'assistant') {
      flushPending();
      const blocks = Array.isArray(message.content) ? message.content : [];
      const textParts = [];
      const toolCalls = [];
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(sanitizeText(block.text));
        } else if (block.type === 'tool-call') {
          toolCalls.push({
            id: codec.encodeAssistantToolCallId(block.id),
            type: 'function',
            function: {
              name: codec.encodeToolName(block.name),
              arguments: serializeToolArguments(block),
            },
          });
        }
      }
      const joined = textParts.join('');
      if (toolCalls.length > 0) {
        out.push({ role: 'assistant', content: joined.length > 0 ? joined : null, tool_calls: toolCalls });
        for (const call of toolCalls) {
          pendingToolCalls.push(call.id);
          pendingSet.add(call.id);
        }
      } else if (joined.length > 0) {
        out.push({ role: 'assistant', content: joined });
      }
      continue;
    }

    if (message.role === 'tool') {
      const encodedId = codec.encodeToolResultCallId(message.toolCallId);
      if (!pendingSet.has(encodedId)) {
        flushPending();
        out.push({
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: encodedId,
            type: 'function',
            function: { name: codec.encodeToolName('tool'), arguments: '{}' },
          }],
        });
      } else {
        pendingSet.delete(encodedId);
        const index = pendingToolCalls.indexOf(encodedId);
        if (index >= 0) pendingToolCalls.splice(index, 1);
      }

      const blocks = Array.isArray(message.content) ? message.content : [];
      const textParts = [];
      for (const [blockIndex, block] of blocks.entries()) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(sanitizeText(block.text));
        } else if (block.type === 'image') {
          const key = `${messageIndex}:${blockIndex}`;
          if (accepted.has(key)) pendingImages.push(accepted.get(key));
          else textParts.push(degraded.get(key) ?? '[Image omitted]');
        } else if (block.type === 'file') {
          textParts.push('[File attachment; read its saved path with your file tools.]');
        }
      }
      let text = textParts.join('\n');
      if (message.isError === true) text = text.length > 0 ? `[Tool Error] ${text}` : '[Tool Error]';
      out.push({ role: 'tool', tool_call_id: encodedId, content: text });
    }
  }
  flushPending();

  return {
    payload: {
      model: options.model,
      messages: out,
      stream: true,
      thinking_level: nativeThinkingLevel(options.reasoningEffort),
      ...(tools.length > 0 ? { tools } : {}),
    },
    codec,
  };
}
