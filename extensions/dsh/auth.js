/**
 * Sign-in state for the Gemini App route.
 *
 * One attempt at a time, owned here rather than in the authorization flow, so
 * the same attempt can be driven from three places: the Plugins page card, the
 * `/gemini-login` command, and an authorization flow for any other surface.
 * The loopback listener completes automatically; a headless user completes the
 * same attempt by pasting the redirect URL.
 */
import {
  startLoopbackLogin as defaultStartLoopbackLogin,
  refreshNativeCredential as defaultRefreshNativeCredential,
} from '../../native-wire/oauth-loopback.mjs';
import { acceptGoogleMainTerms as defaultAcceptGoogleMainTerms } from '../../src/gateway/terms.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.mjs';

const FLEXIBLE_API_SCOPE = 'https://www.googleapis.com/auth/flexible-api';
const FALLBACK_REFRESH_SCOPES = [
  'https://www.googleapis.com/auth/assistant',
  'https://www.googleapis.com/auth/gemini',
];

/** Refresh this long before the recorded expiry, so a turn never starts on a dying token. */
const EXPIRY_MARGIN_MS = 120_000;

/**
 * Resolve the OAuth client used for sign-in and refresh.
 * @param options - an optional profile override and the environment.
 * @returns the validated loopback login configuration.
 * @throws when no client id is available.
 */
export function resolveOAuthConfig({ defaultProfile = DEFAULT_OAUTH_PROFILE, env = process.env } = {}) {
  const envClientId = typeof env?.GEMINI_OAUTH_CLIENT_ID === 'string' ? env.GEMINI_OAUTH_CLIENT_ID.trim() : '';
  const hasEnvClientId = envClientId.length > 0;
  const clientId = hasEnvClientId
    ? envClientId
    : (typeof defaultProfile?.clientId === 'string' ? defaultProfile.clientId.trim() : '');
  if (!clientId) throw new Error('OAuth client ID is not configured; set GEMINI_OAUTH_CLIENT_ID.');
  const envClientSecret = typeof env?.GEMINI_OAUTH_CLIENT_SECRET === 'string' ? env.GEMINI_OAUTH_CLIENT_SECRET.trim() : '';
  const clientSecret = hasEnvClientId
    ? envClientSecret
    : (envClientSecret || (typeof defaultProfile?.clientSecret === 'string' ? defaultProfile.clientSecret.trim() : ''));
  const refreshScopes = Array.isArray(defaultProfile?.scopes) && defaultProfile.scopes.length > 0
    ? [...defaultProfile.scopes]
    : [...FALLBACK_REFRESH_SCOPES];
  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    scopes: [FLEXIBLE_API_SCOPE],
    refreshScopes,
    port: 0,
    listenHost: '127.0.0.1',
    redirectHost: 'localhost',
    nativeLoopback: true,
    forceConsent: true,
  };
}

/**
 * Convert a token lifetime into the absolute expiry this route stores.
 * @param expiresInSeconds - the token endpoint's lifetime, when it named one.
 * @returns an epoch millisecond instant, never less than a minute out.
 */
export function computeExpiresAtMs(expiresInSeconds) {
  const ttlSeconds = Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : 3600;
  return Date.now() + Math.max(60, ttlSeconds - 300) * 1000;
}

/**
 * Whether a stored grant still has a usable access token.
 * @param grant - the stored grant, or undefined.
 * @returns true when a token exists and is not about to expire.
 */
export function grantIsFresh(grant) {
  return typeof grant?.access === 'string'
    && grant.access.length > 0
    && Number.isFinite(grant?.expires)
    && grant.expires - EXPIRY_MARGIN_MS > Date.now();
}

/**
 * The sign-in manager for this route.
 *
 * `start()` opens one loopback attempt and reports its URL; `complete()` feeds
 * a pasted redirect URL into the same attempt; the attempt's promise settles
 * with the grant to store.
 */
export class GeminiLoginManager {
  #attempt;

  /**
   * @param dependencies - test seams and the callback that persists a grant.
   */
  constructor(dependencies = {}) {
    this.deps = dependencies;
    this.#attempt = undefined;
  }

  /** Whether an attempt is currently running. */
  get inFlight() {
    return this.#attempt !== undefined;
  }

  /** The running attempt's authorization URL, when one is running. */
  get authorizationUrl() {
    return this.#attempt?.url;
  }

  /**
   * Start one sign-in attempt, or return the running one.
   * @param options - cancellation for the attempt.
   * @returns the attempt's URL and its settlement promise.
   */
  async start({ signal } = {}) {
    if (this.#attempt !== undefined) {
      return { url: this.#attempt.url, done: this.#attempt.done };
    }
    const startLoopbackLogin = this.deps.startLoopbackLogin ?? defaultStartLoopbackLogin;
    const config = resolveOAuthConfig({
      defaultProfile: this.deps.defaultProfile ?? DEFAULT_OAUTH_PROFILE,
      env: this.deps.env ?? process.env,
    });
    const session = await startLoopbackLogin(config, { signal });
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort(signal?.reason);
    if (signal !== undefined) {
      if (signal.aborted) onOuterAbort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }

    const attempt = {
      url: session.authorizationUrl,
      session,
      controller,
      done: undefined,
    };
    attempt.done = (async () => {
      try {
        const tokens = await session.done;
        return await this.#finish(tokens, controller.signal);
      } finally {
        signal?.removeEventListener('abort', onOuterAbort);
        try { session.close(); } catch {}
        if (this.#attempt === attempt) this.#attempt = undefined;
      }
    })();
    attempt.done.catch(() => {});
    this.#attempt = attempt;
    return { url: attempt.url, done: attempt.done };
  }

  /**
   * Complete the running attempt with a pasted redirect URL.
   * @param rawUrl - the redirect URL the browser landed on.
   * @returns the attempt's settlement promise.
   * @throws when no attempt is running or the URL is not one of its callbacks.
   */
  async complete(rawUrl) {
    const attempt = this.#attempt;
    if (attempt === undefined) {
      throw new Error('No Gemini sign-in is in progress. Run /gemini-login to start one.');
    }
    await attempt.session.completeCallbackUrl(rawUrl);
    return attempt.done;
  }

  /** Abandon the running attempt, if any. */
  cancel() {
    const attempt = this.#attempt;
    if (attempt === undefined) return;
    this.#attempt = undefined;
    attempt.controller.abort();
    try { attempt.session.close('LOGIN_CLOSED'); } catch {}
  }

  /**
   * Exchange the authorization code for a grant, accept the native Terms of
   * Service, and detect the subscription tier.
   * @param tokens - the loopback session's tokens.
   * @param signal - cancellation.
   * @returns the grant to persist.
   */
  async #finish(tokens, signal) {
    if (!tokens || typeof tokens.refreshToken !== 'string' || tokens.refreshToken.length === 0) {
      throw new Error('Google sign-in did not return a refresh token.');
    }
    const refreshNativeCredential = this.deps.refreshNativeCredential ?? defaultRefreshNativeCredential;
    const config = resolveOAuthConfig({
      defaultProfile: this.deps.defaultProfile ?? DEFAULT_OAUTH_PROFILE,
      env: this.deps.env ?? process.env,
    });
    const scoped = await refreshNativeCredential(config, tokens.refreshToken, { signal });

    const acceptTerms = this.deps.acceptGoogleMainTerms ?? defaultAcceptGoogleMainTerms;
    try {
      await acceptTerms(scoped.accessToken, { signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      const code = typeof error?.code === 'string' ? error.code : '';
      if (!code.startsWith('TOS_')) throw error;
      // A transient Terms check must not undo a completed sign-in.
    }

    const tier = await this.detectTier(scoped.accessToken, signal);
    return {
      type: 'oauth',
      refresh: scoped.refreshToken || tokens.refreshToken,
      access: scoped.accessToken,
      expires: computeExpiresAtMs(scoped.expiresInSeconds ?? tokens.expiresInSeconds),
      ...(tier !== 'unknown' ? { subscriptionTier: tier, subscriptionRpc: 'GetUserStatus' } : {}),
    };
  }

  /**
   * Read the account's Gemini subscription tier.
   * @param accessToken - a scoped access token.
   * @param signal - cancellation.
   * @returns the tier, or `unknown` when the read failed.
   */
  async detectTier(accessToken, signal) {
    const fetchSubscription = this.deps.fetchGoogleSubscription ?? defaultFetchGoogleSubscription;
    const decodeSubscription = this.deps.decodeSubscription ?? defaultDecodeSubscription;
    try {
      const { payload } = await fetchSubscription(accessToken, { signal, timeoutMs: 8000 });
      const subscription = decodeSubscription(payload);
      return typeof subscription?.tier === 'string' && subscription.tier.length > 0 ? subscription.tier : 'unknown';
    } catch (error) {
      if (signal?.aborted) throw error;
      return 'unknown';
    }
  }

  /**
   * Refresh a stored grant.
   * @param grant - the stored grant.
   * @param signal - cancellation.
   * @returns the next grant to persist.
   */
  async refresh(grant, signal) {
    if (!grant || typeof grant.refresh !== 'string' || grant.refresh.length === 0) {
      throw new Error('The stored Gemini grant has no refresh token; run /gemini-login again.');
    }
    const refreshNativeCredential = this.deps.refreshNativeCredential ?? defaultRefreshNativeCredential;
    const config = resolveOAuthConfig({
      defaultProfile: this.deps.defaultProfile ?? DEFAULT_OAUTH_PROFILE,
      env: this.deps.env ?? process.env,
    });
    const refreshed = await refreshNativeCredential(config, grant.refresh, { signal });
    const detected = await this.detectTier(refreshed.accessToken, signal);
    const priorTier = grant.subscriptionRpc === 'GetUserStatus' ? grant.subscriptionTier : undefined;
    const tier = detected !== 'unknown' ? detected : priorTier;
    const { subscriptionTier: _tier, subscriptionRpc: _rpc, ...rest } = grant;
    return {
      ...rest,
      type: 'oauth',
      refresh: refreshed.refreshToken || grant.refresh,
      access: refreshed.accessToken,
      expires: computeExpiresAtMs(refreshed.expiresInSeconds),
      ...(tier ? { subscriptionTier: tier, subscriptionRpc: 'GetUserStatus' } : {}),
    };
  }
}
