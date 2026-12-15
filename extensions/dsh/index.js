/**
 * Gemini App as a native DeepSeek Harness provider route.
 *
 * The Host seam this plugin fills is the LLM adapter registry: `ctx.llm`
 * dispatches every model call to the adapter registered for its provider, and
 * that adapter owns the wire protocol, the model catalog, and the reasoning
 * vocabulary. Sign-in lives on the credential and authorization seams, and the
 * three commands make the account observable from a terminal.
 *
 * @module dsh-gemini-app
 */
import { GeminiLoginManager } from './auth.js';
import { CODES, GeminiAppError } from './errors.js';
import {
  PROVIDER_ID,
  PROVIDER_NAME,
  clearGrant,
  createGeminiAppAdapter,
  filterModelsForTier,
  oauthRecordKey,
  readGrant,
  writeGrant,
} from './provider.js';
import { readQuotaReport } from './quota.js';
import { MODEL_SPECS } from '../../src/openai-contract.mjs';

/** This plugin's registered name, which is also its credential record scope. */
export const name = 'gemini-app';

/**
 * Services the plugin cannot work without. `commands` and `authorization` are
 * optional because a headless composition may mount neither; they are awaited
 * with `ctx.inject` so a service that mounts later still reaches this plugin.
 */
export const inject = ['llm'];

const LOGIN_COMMAND = 'gemini-login';
const LOGOUT_COMMAND = 'gemini-logout';
const QUOTA_COMMAND = 'gemini-quota';

/**
 * Persist a grant and announce the catalog change.
 * @param ctx - the plugin context.
 * @param grant - the grant to store.
 */
async function persistGrant(ctx, grant) {
  await writeGrant(ctx.get('credentials'), grant);
  ctx.emit('llm/models-updated', PROVIDER_ID);
}

/**
 * Render one failure for a command result.
 * @param error - the thrown value.
 * @returns a single-line description.
 */
function describe(error) {
  if (error instanceof GeminiAppError) return error.message;
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 0 ? message : 'The Gemini App command failed.';
}

/**
 * Model ids the account can select, for a sign-in summary.
 * @param grant - the stored grant.
 * @returns the visible model ids.
 */
function availableModels(grant) {
  return filterModelsForTier(Object.keys(MODEL_SPECS), grant?.subscriptionTier);
}

/**
 * Register the provider route, the authorization flow, and the commands.
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  const login = new GeminiLoginManager();
  const credentials = () => ctx.get('credentials');

  const adapter = createGeminiAppAdapter({ ctx, login });
  ctx.effect(() => ctx.llm.registerAdapter([PROVIDER_ID], adapter), 'gemini-app: provider route');

  // The authorization flow is what a configuration surface lists. It drives the
  // same attempt the commands drive, so a surface and a terminal cannot start
  // two competing sign-ins.
  ctx.inject(['authorization'], (scope) => {
    const dispose = scope.authorization.registerFlow({
      key: oauthRecordKey(),
      label: PROVIDER_NAME,
      methods: [{ id: 'oauth', label: 'Sign in with Google' }],
      async run(session) {
        const started = await login.start({ signal: session.signal });
        session.notify({
          message: 'Open this URL to sign in. If the browser cannot reach this machine, paste the redirect URL into /gemini-login instead.',
          url: started.url,
        });
        await persistGrant(ctx, await started.done);
      },
    });
    scope.effect(() => dispose, 'gemini-app: authorization flow');
  });

  ctx.inject(['commands'], (scope) => {
    scope.effect(() => scope.commands.register({
      name: LOGIN_COMMAND,
      description: 'Sign in to Google Gemini App (opens a browser, or paste the redirect URL)',
      input: { hint: 'Paste the localhost redirect URL, or leave empty to start a browser sign-in' },
      handler: async ({ rawInput, signal }) => {
        const pasted = typeof rawInput === 'string' ? rawInput.trim() : '';
        try {
          if (pasted.length > 0) {
            const grant = await login.complete(pasted);
            await persistGrant(ctx, grant);
            const tier = typeof grant.subscriptionTier === 'string' ? grant.subscriptionTier : 'unknown';
            return {
              kind: 'success',
              text: `Signed in to Google Gemini App. Subscription tier: ${tier}. Available models: ${availableModels(grant).join(', ')}.`,
            };
          }
          if (login.inFlight) {
            return {
              kind: 'success',
              text: `A Gemini sign-in is already in progress. Complete it in the browser, or run \`/${LOGIN_COMMAND} <redirect URL>\` with the URL the browser landed on.`,
            };
          }
          const started = await login.start({ signal });
          return {
            kind: 'success',
            text: `Open this URL to sign in:\n${started.url}\n\nIf the browser cannot reach this machine, run \`/${LOGIN_COMMAND} <redirect URL>\` with the URL the browser landed on.`,
          };
        } catch (error) {
          return { kind: 'error', text: describe(error) };
        }
      },
    }), 'gemini-app: /gemini-login');

    scope.effect(() => scope.commands.register({
      name: LOGOUT_COMMAND,
      description: 'Forget the stored Google Gemini App account',
      handler: async () => {
        try {
          login.cancel();
          await clearGrant(credentials());
          ctx.emit('llm/models-updated', PROVIDER_ID);
          return { kind: 'success', text: 'Removed the stored Google Gemini App account.' };
        } catch (error) {
          return { kind: 'error', text: describe(error) };
        }
      },
    }), 'gemini-app: /gemini-logout');

    scope.effect(() => scope.commands.register({
      name: QUOTA_COMMAND,
      description: 'Show the Gemini subscription tier and rolling usage windows',
      handler: async () => {
        try {
          const stored = await readGrant(credentials());
          if (stored === undefined) {
            return { kind: 'error', text: `No Google Gemini account is connected. Run /${LOGIN_COMMAND} to sign in.` };
          }
          const grant = await adapter.usage();
          return { kind: 'success', text: await readQuotaReport(grant.access) };
        } catch (error) {
          return { kind: 'error', text: describe(error) };
        }
      },
    }), 'gemini-app: /gemini-quota');
  });
}

export { CODES, PROVIDER_ID, PROVIDER_NAME };
