/**
 * Gemini App as a native DeepSeek Harness provider route.
 *
 * Two Host seams, one account. `ctx.llm` dispatches every model call to the
 * adapter registered for its provider, and that adapter owns the wire protocol,
 * the model catalog, and the reasoning vocabulary. `ctx.tools` gives the model
 * `generate_image`, so it can produce an image on its own initiative and then
 * look at the result. Sign-in lives on the credential and authorization seams,
 * and the commands make the account observable from a terminal.
 *
 * @module dsh-gemini-app
 */
import { GeminiLoginManager, grantIsFresh } from './auth.js';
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
import { SUBSCRIPTION_LABELS, readQuotaReport } from './quota.js';
import { IMAGE_TOOL_NAME, registerImageTool } from './generate-image.js';
import { MODEL_SPECS } from '../../src/openai-contract.mjs';

/** This plugin's registered name, which is also its credential record scope. */
export const name = 'gemini-app';

/**
 * Services the plugin cannot work without. `credentials` is required rather
 * than optional: without it the route cannot read the grant a sign-in stored,
 * and `ctx.get()` on a service this fiber never declared returns nothing.
 * `commands` and `authorization` stay optional because a headless composition
 * may mount neither; `ctx.inject` waits for them instead.
 */
export const inject = ['llm', 'credentials'];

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
  mount(ctx, { login: new GeminiLoginManager() });
}

/**
 * The plugin body, with its sign-in manager supplied.
 *
 * `apply` is this function bound to a real manager; tests bind a stub so an
 * assertion about command behavior never opens a loopback listener.
 * @param ctx - the plugin context.
 * @param dependencies - the sign-in manager to drive.
 */
export function mount(ctx, { login }) {
  // `ctx.credentials` is the declared injection; `ctx.get()` answers only for
  // services this fiber declared, so reading through the declared property is
  // what makes the grant reachable from the adapter and the tool alike.
  const credentials = () => ctx.credentials ?? ctx.get('credentials');

  const adapter = createGeminiAppAdapter({ ctx, login });
  ctx.effect(() => ctx.llm.registerAdapter([PROVIDER_ID], adapter), 'gemini-app: provider route');

  // `generate_image` is the model-facing half of this plugin: it lets the agent
  // make an image on its own initiative and see what it produced. The tool is
  // registered only while both services it needs are mounted, so a headless
  // composition without an attachment store simply offers no image tool.
  ctx.inject(['tools', 'credentials'], (scope) => {
    scope.effect(() => registerImageTool(scope, ctx, {
      // Read the grant through the scope that declared `credentials`, not the
      // outer context: only a declared service is reachable by property.
      resolveAccessToken: async ({ signal }) => {
        const service = scope.credentials ?? ctx.credentials;
        const grant = await readGrant(service);
        if (grant === undefined) {
          throw new GeminiAppError(
            'No Google Gemini account is connected. Run /gemini-login to sign in.',
            CODES.MISSING_CREDENTIAL,
          );
        }
        if (grantIsFresh(grant)) return grant.access;
        const refreshed = await login.refresh(grant, signal);
        await writeGrant(scope.credentials ?? ctx.get('credentials'), refreshed);
        return refreshed.access;
      },
      workingDirectory: async (agent) => {
        const service = ctx.get('workingDirectory');
        if (service === undefined) return process.cwd();
        if (agent === undefined) return service.defaultDirectory;
        try {
          return await service.ensure(agent);
        } catch {
          return service.defaultDirectory;
        }
      },
    }), 'gemini-app: generate_image');
  });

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

  ctx.inject(['commands', 'credentials'], (scope) => {
    // Import a grant through the credential seam's own write path. A record
    // written into the document by hand does not reach the running store, so
    // this is the only supported way to restore a sign-in without a browser.
    scope.effect(() => scope.commands.register({
      name: 'gemini-import',
      description: 'Import a Google Gemini grant from JSON (access, refresh, expires, tier)',
      input: { hint: 'Paste the grant JSON' },
      handler: async ({ rawInput }) => {
        try {
          const parsed = JSON.parse(typeof rawInput === 'string' ? rawInput : '');
          if (typeof parsed?.refresh !== 'string' || typeof parsed?.access !== 'string') {
            return { kind: 'error', text: 'The grant needs string `refresh` and `access` fields.' };
          }
          const grant = {
            type: 'oauth',
            refresh: parsed.refresh,
            access: parsed.access,
            expires: Number.isFinite(parsed.expires) ? parsed.expires : Date.now() + 3_000_000,
            ...(typeof parsed.subscriptionTier === 'string'
              ? { subscriptionTier: parsed.subscriptionTier, subscriptionRpc: 'GetUserStatus' }
              : {}),
          };
          await writeGrant(scope.credentials ?? ctx.credentials, grant);
          ctx.emit('llm/models-updated', PROVIDER_ID);
          return {
            kind: 'success',
            text: `Imported the Gemini grant. Tier: ${grant.subscriptionTier ?? 'unknown'}. Models: ${availableModels(grant).join(', ')}.`,
          };
        } catch (error) {
          return { kind: 'error', text: describe(error) };
        }
      },
    }), 'gemini-app: /gemini-import');

    ctx.inject(['commands'], (scope) => {
    scope.effect(() => scope.commands.register({
      name: LOGIN_COMMAND,
      description: 'Sign in to Google Gemini App (opens a browser, or paste the redirect URL)',
      input: { hint: 'Paste the localhost redirect URL, or leave empty to start a browser sign-in' },
      handler: async ({ rawInput, signal }) => {
        const pasted = typeof rawInput === 'string' ? rawInput.trim() : '';
        try {
          if (pasted.length > 0) {
            return signedIn(await login.complete(pasted));
          }
          if (login.inFlight) {
            return {
              kind: 'success',
              text: `A Gemini sign-in is already in progress. Complete it in the browser, or run \`/${LOGIN_COMMAND} <redirect URL>\` with the URL the browser landed on.`,
            };
          }
          const started = await login.start({ signal });
          // A sign-in the browser completes still has to be stored, and nothing
          // else is watching this attempt: the command already returned the URL.
          // Settling it in the background keeps one attempt as the only writer.
          started.done.then(
            (grant) => { persistGrant(ctx, grant).catch((error) => ctx.logger.warn(error)); },
            () => {},
          );
          return {
            kind: 'success',
            text: `Open this URL to sign in:\n${started.url}\n\nIf the browser cannot reach this machine, run \`/${LOGIN_COMMAND} <redirect URL>\` with the URL the browser landed on.`,
          };
        } catch (error) {
          return { kind: 'error', text: describe(error) };
        }
      },
    }), 'gemini-app: /gemini-login');

    /**
     * Store one completed grant and report what the account can select.
     * @param grant - the grant a sign-in attempt produced.
     * @returns the command result.
     */
    async function signedIn(grant) {
      await persistGrant(ctx, grant);
      const tier = typeof grant.subscriptionTier === 'string' && grant.subscriptionTier.length > 0
        ? grant.subscriptionTier
        : 'unknown';
      const label = SUBSCRIPTION_LABELS[tier] ?? (tier === 'unknown' ? 'unknown' : tier);
      return {
        kind: 'success',
        text: `Signed in to Google Gemini App. Subscription tier: ${label}. Available models: ${availableModels(grant).join(', ')}.`,
      };
    }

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
  });
}

export { CODES, PROVIDER_ID, PROVIDER_NAME };
