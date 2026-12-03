/** Canonical purpose IDs shared by the product, SQL and collector adapters.
 * No optional purpose is implied by another, a subscription, or service access.
 */
export const CONSENT_PURPOSES = Object.freeze([
  'local_recording', 'personal_training', 'global_training', 'diagnostics',
  'product_analytics', 'selective_clips', 'marketing',
] as const);
export type ConsentPurpose = typeof CONSENT_PURPOSES[number];
export const SPOOL_PURPOSES = Object.freeze(['global_training', 'personal_training', 'diagnostics'] as const);
export type SpoolPurpose = typeof SPOOL_PURPOSES[number];
export type ConsentGrant = { purpose: ConsentPurpose; granted: boolean; policyVersion: string; changedAtMs: number };
export type SpoolConsent = { globalTraining: boolean; personalTraining: boolean; diagnostics: boolean };

export function isConsentPurpose(input: unknown): input is ConsentPurpose {
  return typeof input === 'string' && (CONSENT_PURPOSES as readonly string[]).includes(input);
}

/** Validate before mapping. Legacy/ambiguous aliases are rejected, never broadened. */
export function validateGrants(input: unknown): ConsentGrant[] {
  if (!Array.isArray(input) || input.length > CONSENT_PURPOSES.length) throw new Error('Invalid consent grants');
  const seen = new Set<string>();
  return Array.from({ length: input.length }, (_, index) => {
    const entry = Object.getOwnPropertyDescriptor(input, String(index));
    if (!entry || !('value' in entry)) throw new Error('Invalid consent grant');
    const raw = entry.value;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))
      || Object.values(Object.getOwnPropertyDescriptors(raw)).some(d => !('value' in d))) throw new Error('Invalid consent grant');
    for (const key of ['purpose', 'granted', 'policyVersion', 'changedAtMs']) {
      if (!Object.hasOwn(raw, key)) throw new Error('Invalid consent grant');
    }
    if (!isConsentPurpose(raw.purpose)) throw new Error('Invalid consent purpose');
    if (seen.has(raw.purpose)) throw new Error('Duplicate consent purpose');
    seen.add(raw.purpose);
    if (typeof raw.granted !== 'boolean' || typeof raw.policyVersion !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/u.test(raw.policyVersion) || !Number.isSafeInteger(raw.changedAtMs) || raw.changedAtMs < 0) throw new Error('Invalid consent grant');
    return { purpose: raw.purpose, granted: raw.granted, policyVersion: raw.policyVersion, changedAtMs: raw.changedAtMs };
  });
}

/** Pure adapter, not authorization: caller must load current trusted grants.
 * Existing disk-v1 spool field names remain stable. Missing purposes deny.
 */
export function toSpoolConsent(input: unknown): SpoolConsent {
  const grants = validateGrants(input);
  const allowed = (p: ConsentPurpose) => grants.some(g => g.purpose === p && g.granted);
  return { globalTraining: allowed('global_training'), personalTraining: allowed('personal_training'), diagnostics: allowed('diagnostics') };
}
