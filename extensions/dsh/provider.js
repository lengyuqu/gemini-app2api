/**
 * The Gemini App route: model catalog, credential handling, and the adapter
 * the Host's `llm` service dispatches to.
 *
 * Everything provider-specific about *which* models exist and *how* a request
 * is authorized lives here; `stream.js` owns the wire translation and
 * `transcript.js` the conversation projection.
 */
import { MODEL_SPECS } from '../../src/openai-contract.mjs';
import { isModelExcludedForTier } from '../../src/gateway/subscription.mjs';
import { grantIsFresh } from './auth.js';
import { streamNativeTurn } from './stream.js';
import { buildNativeBody } from './transcript.js';
import { CODES, GeminiAppError } from './errors.js';

/** The provider route this plugin serves. */
export const PROVIDER_ID = 'gemini-app';

/** The provider's display name in model pickers. */
export const PROVIDER_NAME = 'Google Gemini App';

/** Credential record scope: this plugin's registered name. */
const RECORD_SCOPE = 'gemini-app';

/** Credential record id: the one Gemini account this route holds. */
const RECORD_ID = 'oauth';

/** Reasoning efforts this route offers, in escalation order. */
const EFFORTS = Object.freeze(['off', 'low', 'medium', 'high']);

/**
 * The credential record this plugin owns.
 *
 * The seam brands this as `<scope>/<id>`; a branded string is a TypeScript
 * distinction only, so the plain joined form is what the service receives.
 * @returns the scoped credential key.
 */
export function oauthRecordKey() {
  return `${RECORD_SCOPE}/${RECORD_ID}`;
}

/**
 * Read the stored grant.
 * @param credentials - the Host credential service.
 * @returns the grant payload, or undefined when nothing is stored.
 */
export async function readGrant(credentials) {
  if (credentials === undefined) return undefined;
  const record = await credentials.readRecord(oauthRecordKey());
  if (record === undefined || record.kind !== 'grant') return undefined;
  const payload = record.payload;
  return payload !== null && typeof payload === 'object' ? payload : undefined;
}

/**
 * Store one grant.
 * @param credentials - the Host credential service.
 * @param grant - the grant payload to persist.
 * @throws GeminiAppError `MISSING_CREDENTIAL` when the composition has no store.
 */
export async function writeGrant(credentials, grant) {
  if (credentials === undefined) {
    throw new GeminiAppError(
      'This composition mounts no credential store, so a Gemini sign-in has nowhere to persist.',
      CODES.MISSING_CREDENTIAL,
    );
  }
  await credentials.modifyRecord(oauthRecordKey(), async () => ({ kind: 'grant', payload: grant }));
}

/**
 * Remove the stored grant.
 * @param credentials - the Host credential service.
 */
export async function clearGrant(credentials) {
  if (credentials === undefined) return;
  await credentials.deleteRecord(oauthRecordKey());
}

/**
 * Filter a catalog for the account's subscription tier.
 * @param models - candidate model ids.
 * @param tier - the detected tier, when the grant recorded one.
 * @returns the ids this account can select.
 */
export function filterModelsForTier(models, tier) {
  if (tier === 'free') return models.filter((id) => id === 'gemini-auto');
  if (typeof tier !== 'string' || tier === 'unknown') return models;
  return models.filter((id) => !isModelExcludedForTier(id, tier));
}

/** One catalog entry's shared description. */
function describeModel(spec) {
  return `Google ${spec.name} over your own Google AI subscription.`;
}

/**
 * Build one model entry for the Host's catalog.
 * @param id - provider-owned model id.
 * @param tier - the account's detected tier, when known.
 * @returns catalog metadata, or undefined when the tier hides the model.
 */
function catalogEntry(id, tier) {
  if (!filterModelsForTier([id], tier).includes(id)) return undefined;
  const spec = MODEL_SPECS[id];
  return {
    provider: PROVIDER_ID,
    id,
    name: spec.name,
    description: describeModel(spec),
    inputModalities: ['text', 'image'],
  };
}

/**
 * Resolve the model capability record for one id.
 * @param id - provider-owned model id.
 * @param tier - the account's detected tier, when known.
 * @returns the Host's resolved-model shape.
 * @throws GeminiAppError `MODEL_UNSUPPORTED` for an id this route does not serve.
 */
export function resolvedModel(id, tier) {
  const spec = MODEL_SPECS[id];
  if (spec === undefined) {
    throw new GeminiAppError(`Gemini App does not serve model "${id}".`, CODES.MODEL_UNSUPPORTED);
  }
  if (!filterModelsForTier([id], tier).includes(id)) {
    throw new GeminiAppError(
      `Model "${id}" is not available on this account's Gemini subscription tier (${tier}). Switch to gemini-auto or gemini-hydrogen.`,
      CODES.MODEL_UNSUPPORTED,
    );
  }
  return {
    provider: PROVIDER_ID,
    id,
    name: spec.name,
    description: describeModel(spec),
    inputModalities: ['text', 'image'],
    context: { contextWindow: spec.contextWindow },
    defaultMaxTokens: spec.maxTokens,
    ...(spec.reasoning
      ? {
        reasoning: {
          efforts: EFFORTS.map((effort) => ({
            id: effort,
            name: effort === 'off' ? 'Off' : effort.charAt(0).toUpperCase() + effort.slice(1),
            description: effort === 'off'
              ? 'Answer without extended thinking.'
              : 'Native Gemini thinking level for this turn.',
          })),
          defaultEffort: 'medium',
        },
      }
      : {}),
  };
}

/**
 * The adapter the Host's `llm` service dispatches to.
 *
 * A plain object rather than a subclass: the Host accepts any object whose
 * methods match `LlmAdapter`, and a plain object keeps this package free of a
 * runtime dependency on the LLM package's class identity.
 * @param dependencies - context accessors and the sign-in manager.
 * @returns the adapter.
 */
export function createGeminiAppAdapter({ ctx, login }) {
  const credentials = () => ctx.credentials ?? ctx.get('credentials');
  const attachments = () => ctx.get('attachments');

  /**
   * The stored grant, refreshed in place when its access token is expiring.
   * @param signal - cancellation for the refresh.
   * @returns the usable grant.
   * @throws GeminiAppError `MISSING_CREDENTIAL` when nothing is stored.
   */
  async function currentGrant(signal) {
    const grant = await readGrant(credentials());
    if (grant === undefined) {
      throw new GeminiAppError(
        'No Google Gemini account is connected. Run /gemini-login to sign in.',
        CODES.MISSING_CREDENTIAL,
      );
    }
    if (grantIsFresh(grant)) return grant;
    const refreshed = await login.refresh(grant, signal);
    await writeGrant(credentials(), refreshed);
    return refreshed;
  }

  const buildBody = (request) => buildNativeBody(request, { attachments: attachments() });

  return {
    providerInfo(provider) {
      return { id: provider, name: PROVIDER_NAME };
    },

    /**
     * The route's retry policy. The gateway's transport already retries a turn
     * internally before it publishes text, so the Host's own retry only needs
     * to cover failures that produced nothing.
     */
    providerRetryPolicy() {
      return {
        mode: 'normal',
        maxRetries: 2,
        retryableCodes: ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
        initialDelayMs: 1000,
        maxDelayMs: 10_000,
        jitterRatio: 0.1,
      };
    },

    /**
     * This route declares no provider-side image pricing, so consumers fall
     * back to their own neutral estimate. The Host calls this method directly,
     * so it must exist even when it has nothing to say.
     */
    imageRequestPricing() {
      return undefined;
    },

    /** Request images keep their normalized dimensions; the transport resizes nothing. */
    imageRequestTarget(_provider, _model, image) {
      return {
        width: image.width,
        height: image.height,
        maxImageBytes: image.bytes,
        imageTargetBytes: image.bytes,
      };
    },

    async listModels() {
      const grant = await readGrant(credentials()).catch(() => undefined);
      return Object.keys(MODEL_SPECS)
        .map((id) => catalogEntry(id, grant?.subscriptionTier))
        .filter((entry) => entry !== undefined);
    },

    async resolveModel(_provider, model) {
      const grant = await readGrant(credentials()).catch(() => undefined);
      return resolvedModel(model, grant?.subscriptionTier);
    },

    async prepareCall(_provider, model, signal) {
      const grant = await readGrant(credentials()).catch(() => undefined);
      return {
        model: resolvedModel(model, grant?.subscriptionTier),
        stream: (options) => streamNativeTurn(options, {
          buildBody,
          resolveAccessToken: async ({ signal: callSignal }) => (await currentGrant(callSignal ?? signal)).access,
        }),
      };
    },

    stream(options) {
      return streamNativeTurn(options, {
        buildBody,
        resolveAccessToken: async ({ signal }) => (await currentGrant(signal)).access,
      });
    },

    /** The usable grant, for the quota command. */
    async usage(signal) {
      return currentGrant(signal);
    },
  };
}
