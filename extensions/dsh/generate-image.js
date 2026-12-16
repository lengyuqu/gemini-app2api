/**
 * `generate_image` — the model-facing image tool for the Gemini App route.
 *
 * Two output paths, both required for a useful tool: the bytes are saved to a
 * file the model can name, and the image is returned as a durable attachment
 * content block so the model can look at what it just made. Without the second
 * part the model is guessing whether the prompt worked.
 *
 * The generation itself is the repository's Nano Banana pipeline, which already
 * covers aspect ratios, reference images for editing, and the two-phase
 * generate-then-download flow that never replays a committed generation.
 *
 * @module dsh-gemini-app/generate-image
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  IMAGE_GEN_ASPECT_RATIOS,
  MAX_GENERATED_IMAGE_BYTES,
  MAX_IMAGE_GEN_PROMPT_BYTES,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
  SUPPORTED_IMAGE_GEN_MODELS,
  normalizeImageGenerationRequest,
  runNativeImageGeneration,
} from '../../src/gateway/native-image-generation.mjs';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { CODES, GeminiAppError } from './errors.js';
import { defineTool } from './define-tool.js';

/** The tool's registered name. */
export const IMAGE_TOOL_NAME = 'generate_image';

/** Default output directory, relative to the session's working directory. */
const OUTPUT_DIR = 'gemini-images';

/** Media type → file extension for a saved image. */
const EXTENSIONS = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
});

/** Generation is slow enough that the default tool timeout would cut it short. */
const TOOL_TIMEOUT_MS = 300_000;

/**
 * Whether a model id names an image-capable model.
 * @param model - candidate id.
 * @returns true when this route can generate with it.
 */
export function isImageModel(model) {
  return typeof model === 'string' && SUPPORTED_IMAGE_GEN_MODELS.includes(model);
}

/**
 * Describe the image models this route serves, for the tool description.
 * @returns the model ids a caller may name.
 */
function modelHint() {
  return SUPPORTED_IMAGE_GEN_MODELS.join(', ');
}

/**
 * Read one reference image from a durable attachment into the generator's shape.
 * @param attachments - the Host attachment service.
 * @param ref - the durable image reference.
 * @param signal - cancellation.
 * @returns the generator's reference image, or a reason it was dropped.
 */
async function resolveReference(attachments, ref, signal) {
  if (attachments === undefined) return { text: 'no attachment service is mounted' };
  try {
    const version = await attachments.readImageRequest(ref, {
      width: Math.min(2048, Math.max(1, ref.width)),
      height: Math.min(2048, Math.max(1, ref.height)),
      maxImageBytes: 8 * 1024 * 1024,
      imageTargetBytes: 8 * 1024 * 1024,
    }, signal);
    if (!version?.data || version.bytes <= 0) return { text: 'the image payload was empty' };
    return {
      image: {
        data: Buffer.from(version.data),
        mimeType: version.mediaType,
        width: version.width,
        height: version.height,
      },
    };
  } catch (error) {
    return { text: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Collect the reference images one call names.
 *
 * A reference may be a path or a durable attachment reference. Paths are read
 * through the attachment service's encoded-image admission, so one file path
 * is enough and the model does not have to attach the image first.
 * @param args - the validated tool arguments.
 * @param attachments - the Host attachment service.
 * @param signal - cancellation.
 * @returns the generator's reference images and the reasons any were dropped.
 */
async function collectReferences(args, attachments, signal) {
  const requested = Array.isArray(args.reference_images) ? args.reference_images : [];
  if (requested.length === 0) return { images: [], dropped: [] };
  const images = [];
  const dropped = [];
  for (const entry of requested.slice(0, MAX_IMAGE_GEN_REFERENCE_IMAGES)) {
    if (entry?.attachment !== undefined) {
      const resolved = await resolveReference(attachments, entry.attachment, signal);
      if (resolved.image) images.push(resolved.image);
      else dropped.push(`attachment ${entry.attachment.attachmentId}: ${resolved.text}`);
      continue;
    }
    if (typeof entry?.path !== 'string' || entry.path.length === 0) {
      dropped.push('a reference entry named neither a path nor an attachment');
      continue;
    }
    if (attachments === undefined) {
      dropped.push(`${entry.path}: no attachment service is mounted`);
      continue;
    }
    try {
      const { readFile } = await import('node:fs/promises');
      const bytes = await readFile(entry.path);
      const mediaType = sniffMediaType(bytes);
      if (mediaType === undefined) {
        dropped.push(`${entry.path}: not a PNG, JPEG, WebP, or GIF file`);
        continue;
      }
      if (bytes.byteLength > MAX_GENERATED_IMAGE_BYTES) {
        dropped.push(`${entry.path}: larger than the ${MAX_GENERATED_IMAGE_BYTES}-byte limit`);
        continue;
      }
      images.push({ data: bytes, mimeType: mediaType });
    } catch (error) {
      dropped.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { images, dropped };
}

/**
 * Identify an image's media type from its file signature.
 * @param bytes - file bytes.
 * @returns the media type, or undefined for other bytes.
 */
export function sniffMediaType(bytes) {
  const starts = (offset, expected) => expected.every((byte, index) => bytes[offset + index] === byte);
  if (starts(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts(0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  const ascii = (offset, text) => {
    if (bytes.byteLength < offset + text.length) return false;
    for (let index = 0; index < text.length; index += 1) {
      if (bytes[offset + index] !== text.charCodeAt(index)) return false;
    }
    return true;
  };
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  return undefined;
}

/**
 * Reject an output name that could leave the output directory.
 *
 * This runs before the request is sent: a bad name is a caller mistake, and
 * discovering it after a paid generation would waste the turn.
 * @param requested - the caller-supplied name, when any.
 */
export function assertOutputName(requested) {
  if (typeof requested !== 'string' || requested.trim().length === 0) return;
  const name = requested.trim();
  if (isAbsolute(name) || name.includes('..') || name.includes('/') || name.includes('\\')) {
    throw new GeminiAppError(
      `"${name}" must be a bare file name inside ${OUTPUT_DIR}/; omit it to let the tool choose.`,
      CODES.INVALID_REQUEST,
    );
  }
}

/**
 * Choose the file to write, refusing to overwrite an existing image.
 * @param directory - absolute output directory.
 * @param mimeType - the generated media type.
 * @param requested - a caller-supplied relative file name, when any.
 * @returns the absolute path to write.
 */
function outputPath(directory, mimeType, requested) {
  const extension = EXTENSIONS[mimeType] ?? '.png';
  assertOutputName(requested);
  if (typeof requested === 'string' && requested.trim().length > 0) {
    const name = requested.trim();
    return join(directory, name.endsWith(extension) ? name : `${name}${extension}`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return join(directory, `gemini-${stamp}${extension}`);
}

/**
 * Run one generation and write it to disk.
 * @param args - the validated tool arguments.
 * @param options - credential, attachment, and working-directory accessors.
 * @returns the saved path, dimensions, and the bytes to attach.
 */
export async function generateImage(args, { resolveAccessToken, attachments, workingDirectory, signal, blobCache }) {
  const directory = resolve(await workingDirectory());
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (prompt.length === 0) {
    throw new GeminiAppError('`prompt` must be a non-empty string.', CODES.INVALID_REQUEST);
  }
  if (Buffer.byteLength(prompt, 'utf8') > MAX_IMAGE_GEN_PROMPT_BYTES) {
    throw new GeminiAppError(
      `\`prompt\` must be at most ${MAX_IMAGE_GEN_PROMPT_BYTES} bytes.`,
      CODES.INVALID_REQUEST,
      413,
    );
  }

  const model = typeof args.model === 'string' && args.model.length > 0 ? args.model : 'nano-banana';
  if (!isImageModel(model)) {
    throw new GeminiAppError(
      `\`model\` must be one of: ${modelHint()}.`,
      CODES.MODEL_UNSUPPORTED,
    );
  }
  if (args.aspect_ratio !== undefined && args.aspect_ratio !== null
    && !IMAGE_GEN_ASPECT_RATIOS.includes(args.aspect_ratio)) {
    throw new GeminiAppError(
      `\`aspect_ratio\` must be one of: ${IMAGE_GEN_ASPECT_RATIOS.join(', ')}.`,
      CODES.INVALID_REQUEST,
    );
  }

  assertOutputName(args.output_name);

  const references = await collectReferences(args, attachments, signal);
  const normalized = normalizeImageGenerationRequest({
    prompt,
    model,
    ...(args.aspect_ratio === undefined || args.aspect_ratio === null ? {} : { aspect_ratio: args.aspect_ratio }),
    ...(references.images.length > 0 ? { images: references.images } : {}),
  }, { defaultModel: 'nano-banana', allowAutoModel: true });

  const token = await resolveAccessToken({ signal });
  if (!token) {
    throw new GeminiAppError(
      'No Google Gemini account is connected. Run /gemini-login to sign in.',
      CODES.MISSING_CREDENTIAL,
    );
  }

  const result = await runNativeImageGeneration(token, normalized, {
    signal,
    blobCache: blobCache ?? createImageBlobCache(),
  });

  const image = result.images[0];
  if (!image?.data || image.data.byteLength === 0) {
    throw new GeminiAppError('Gemini returned no image bytes.', CODES.EMPTY_RESPONSE, 502);
  }

  await mkdir(join(directory, OUTPUT_DIR), { recursive: true });
  const target = outputPath(join(directory, OUTPUT_DIR), image.mimeType, args.output_name);
  try {
    await writeFile(target, image.data, { flag: 'wx' });
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new GeminiAppError(
        `"${args.output_name}" already exists; choose another name or omit it.`,
        CODES.INVALID_REQUEST,
      );
    }
    throw new GeminiAppError(
      `Generated the image but could not write it to disk: ${error instanceof Error ? error.message : String(error)}`,
      CODES.SERVER,
    );
  }

  return {
    path: target,
    mediaType: image.mimeType,
    bytes: image.data.byteLength,
    width: image.width,
    height: image.height,
    model: result.model,
    ...(result.attribution ? { attribution: result.attribution } : {}),
    aspectRatio: normalized.aspectRatio,
    ...(references.dropped.length > 0 ? { droppedReferences: references.dropped } : {}),
    data: image.data,
  };
}

/**
 * Register `generate_image` on the scope that owns the `tools` service.
 * @param scope - a context with `tools` injected.
 * @param ctx - the plugin context, for the optional services a call reads.
 * @param dependencies - credential, attachment, and directory accessors.
 * @returns the disposer that withdraws the tool.
 */
export function registerImageTool(scope, ctx, dependencies) {
  const blobCache = createImageBlobCache();

  const tool = defineTool({
    name: IMAGE_TOOL_NAME,
    description: 'Generate or edit an image with Google Gemini (Nano Banana) and save it into the workspace. '
      + 'Use it when the user asks for a picture, illustration, icon, poster, or a change to an existing image. '
      + 'Returns the saved path and the image itself, so you can look at the result. '
      + 'Pass reference images to edit them instead of generating from scratch.',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: 'What to draw: subject, style, composition, and lighting. Name any text that must appear, and where.',
      },
      model: {
        type: 'string',
        enum: SUPPORTED_IMAGE_GEN_MODELS,
        description: 'Image model. `nano-banana` is the default; `nano-banana-3` is newer; a chat model id routes through that model instead.',
      },
      aspect_ratio: {
        type: 'string',
        enum: IMAGE_GEN_ASPECT_RATIOS,
        description: 'Output shape. Pick by purpose: 16:9 for a wallpaper or slide, 9:16 for a phone screen, 1:1 for an icon or avatar, 4:5 or 3:4 for a portrait poster.',
      },
      reference_images: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: 'Absolute path to a PNG/JPEG/WebP/GIF file to edit or take as a style reference.' },
          },
        },
        description: `Up to ${MAX_IMAGE_GEN_REFERENCE_IMAGES} reference images. The first one is the main subject when the prompt describes an edit.`,
      },
      output_name: {
        type: 'string',
        description: `Bare file name inside ${OUTPUT_DIR}/, such as "logo". Omit to let the tool stamp the name. An existing file is never overwritten.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true, description: 'Absolute path of the saved image in the workspace.' },
          mediaType: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
          model: { type: 'string', required: true },
          attribution: { type: 'string' },
          aspectRatio: { type: 'string' },
          droppedReferences: { type: 'array', items: { type: 'string' } },
          image: {
            type: 'object',
            additionalProperties: false,
            description: 'Durable attachment of the generated image, rendered as an image block.',
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: { type: 'string', required: true },
              bytes: { type: 'integer', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
              name: { type: 'string' },
            },
          },
        },
      },
      render: (_args, value) => {
        const lines = [
          `Generated image saved to: ${value.path}`,
          `Dimensions: ${value.width}x${value.height} (${value.mediaType}, ${value.bytes} bytes)`,
          `Model: ${value.attribution ?? value.model}`,
        ];
        if (value.droppedReferences !== undefined && value.droppedReferences.length > 0) {
          lines.push(`Skipped references: ${value.droppedReferences.join('; ')}`);
        }
        const text = { type: 'text', text: lines.join('\n') };
        // The image block is what lets the model see its own result. A call
        // that could not attach one still reports the saved file.
        if (value.image === undefined) return [text];
        return [text, { type: 'image', attachment: value.image }];
      },
      presentationMeta: (_args, value) => ({ path: value.path }),
    },
    isConcurrencySafe: () => false,
    timeoutMs: TOOL_TIMEOUT_MS,
    async execute(args, exec) {
      const generated = await generateImage(args, {
        resolveAccessToken: dependencies.resolveAccessToken,
        attachments: ctx.get('attachments'),
        workingDirectory: () => dependencies.workingDirectory(exec.agent),
        signal: exec.signal,
        blobCache,
      });
      const { data, ...value } = generated;
      // The attachment write is what makes the image visible to the model; the
      // file on disk is what makes it usable afterwards.
      const attachments = ctx.get('attachments');
      if (attachments === undefined) {
        return { ...value, image: undefined };
      }
      const saved = await attachments.saveImage({ data, mediaType: generated.mediaType, name: value.path });
      return {
        ...value,
        image: {
          attachmentId: String(saved.attachmentId),
          mediaType: saved.mediaType,
          bytes: saved.bytes,
          width: saved.width,
          height: saved.height,
          ...(saved.name === undefined ? {} : { name: saved.name }),
        },
      };
    },
  });

  return scope.tools.register(tool);
}
