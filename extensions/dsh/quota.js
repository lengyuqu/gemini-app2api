/**
 * `/gemini-quota`: subscription tier plus rolling usage windows.
 */
import { fetchGoogleUsageInfo as defaultFetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeUsageInfo as defaultDecodeUsageInfo } from '../../src/gateway/quota.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';

export const SUBSCRIPTION_LABELS = Object.freeze({
  free: 'Free',
  plus: 'AI Plus',
  pro: 'AI Pro',
  ultra: 'AI Ultra',
  ultra_neon: 'Ultra/Neon',
});

/**
 * Render the quota report the command returns.
 * @param usageInfo - decoded usage windows.
 * @param subscriptionInfo - decoded subscription tier, when it was read.
 * @returns the report text.
 */
export function formatQuotaDisplay(usageInfo, subscriptionInfo) {
  const tier = subscriptionInfo?.tier;
  const label = tier && tier !== 'unknown' ? SUBSCRIPTION_LABELS[tier] || tier : null;
  const header = label
    ? tier === 'free'
      ? `Gemini subscription: ${label} (available model: gemini-auto)`
      : `Gemini subscription: ${label}`
    : null;
  if (!usageInfo?.usageRows?.length) {
    const empty = 'No active quota limits are reported for this account.';
    return header ? `${header}\n${empty}` : empty;
  }
  const lines = usageInfo.usageRows.map((row) => {
    const reset = row.providerTimestamp ? ` (resets: ${row.providerTimestamp})` : '';
    if (row.providerPercent === null || !Number.isFinite(row.providerPercent)) {
      return `• ${row.label || 'Usage'}: N/A${reset}`;
    }
    const used = Math.round(row.providerPercent);
    const remaining = Math.max(0, Math.min(100, 100 - used));
    return `• ${row.label || 'Usage'}: ${remaining}% remaining (${used}% used)${reset}`;
  });
  const body = `Gemini quota:\n${lines.join('\n')}`;
  return header ? `${header}\n${body}` : body;
}

/**
 * Read and render this account's quota.
 * @param token - the current access token.
 * @param dependencies - test seams.
 * @returns the report text.
 */
export async function readQuotaReport(token, dependencies = {}) {
  const fetchUsage = dependencies.fetchGoogleUsageInfo ?? defaultFetchGoogleUsageInfo;
  const fetchSubscription = dependencies.fetchGoogleSubscription ?? defaultFetchGoogleSubscription;
  const decodeUsage = dependencies.decodeUsageInfo ?? defaultDecodeUsageInfo;
  const decodeSubscription = dependencies.decodeSubscription ?? defaultDecodeSubscription;
  const [usageResult, subscriptionResult] = await Promise.all([
    fetchUsage(token, { timeoutMs: 10_000 }),
    fetchSubscription(token, { timeoutMs: 10_000 }).catch(() => null),
  ]);
  const usageInfo = decodeUsage(usageResult.payload);
  let subscriptionInfo = null;
  if (subscriptionResult?.payload) {
    try {
      subscriptionInfo = decodeSubscription(subscriptionResult.payload);
    } catch {
      subscriptionInfo = null;
    }
  }
  return formatQuotaDisplay(usageInfo, subscriptionInfo);
}
