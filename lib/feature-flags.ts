/**
 * Runtime feature flags for unfinished or staged features.
 * Every flag fails closed (off) when unset or set to any unrecognized value.
 */
export const FEATURE_FLAGS = {
  myStats: {
    env: 'FEATURE_MY_STATS',
    description: 'Expose the personal attendance dashboard (/my-stats) to non-admin users.',
  },
} as const;

export type FeatureFlag = keyof typeof FEATURE_FLAGS;

function parseFlagValue(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

/** Returns true only when the flag environment variable is explicitly set to "true" or "1". */
export function isFeatureEnabled(flag: FeatureFlag): boolean {
  return parseFlagValue(process.env[FEATURE_FLAGS[flag].env]);
}
