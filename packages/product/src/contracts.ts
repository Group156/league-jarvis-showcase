import { validateGrants } from '../../consent/src/consent.ts';
import type { ConsentPurpose, ConsentGrant } from '../../consent/src/consent.ts';
export type { ConsentPurpose, ConsentGrant } from '../../consent/src/consent.ts';
/** Product-domain contracts kept separate from gameplay telemetry and model data. */
export const PRODUCT_SCHEMA_VERSION = 1 as const;

export type Plan = 'free' | 'pro' | 'creator';
export type SubscriptionStatus = 'trialing' | 'active' | 'past_due' | 'canceled' | 'incomplete';
export type ProductAccount = {
  schemaVersion: 1;
  userId: string;
  plan: Plan;
  subscription: {
    status: SubscriptionStatus;
    provider: 'stripe' | 'none';
    providerCustomerRef: string | null;
    currentPeriodEndMs: number | null;
  };
  onboarding: {
    version: number;
    completedSteps: string[];
    completedAtMs: number | null;
  };
  consent: ConsentGrant[];
  createdAtMs: number;
  updatedAtMs: number;
};

const USER_ID = /^[a-zA-Z0-9_-]{1,128}$/u;
const ONBOARDING_STEP = /^[a-z0-9_-]{1,48}$/u;
const PROVIDER_REF = /^[A-Za-z0-9_:-]{1,160}$/u;

function finiteMs(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`);
  return value;
}

function text(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${label}`);
  return value as Record<string, unknown>;
}

/** Validate an account snapshot before it crosses an API or persistence boundary. */
export function validateProductAccount(input: unknown): ProductAccount {
  const value = object(input, 'account');
  if (value.schemaVersion !== PRODUCT_SCHEMA_VERSION) throw new Error('Unsupported account schema');
  const userId = text(value.userId, USER_ID, 'userId');
  if (!['free', 'pro', 'creator'].includes(value.plan as string)) throw new Error('Invalid plan');
  const subscription = object(value.subscription, 'subscription');
  if (!['trialing', 'active', 'past_due', 'canceled', 'incomplete'].includes(subscription.status as string)) throw new Error('Invalid subscription status');
  if (subscription.provider !== 'stripe' && subscription.provider !== 'none') throw new Error('Invalid subscription provider');
  const providerCustomerRef = subscription.providerCustomerRef;
  if (providerCustomerRef !== null && typeof providerCustomerRef !== 'string') throw new Error('Invalid provider customer reference');
  if (typeof providerCustomerRef === 'string') text(providerCustomerRef, PROVIDER_REF, 'provider customer reference');
  const currentPeriodEndMs = subscription.currentPeriodEndMs;
  if (currentPeriodEndMs !== null) finiteMs(currentPeriodEndMs, 'current period end');

  const onboarding = object(value.onboarding, 'onboarding');
  if (!Number.isSafeInteger(onboarding.version) || onboarding.version < 1 || onboarding.version > 1000) throw new Error('Invalid onboarding version');
  if (!Array.isArray(onboarding.completedSteps) || onboarding.completedSteps.length > 100) throw new Error('Invalid onboarding steps');
  const completedSteps = [...new Set(onboarding.completedSteps.map(step => text(step, ONBOARDING_STEP, 'onboarding step')))].sort();
  const completedAtMs = onboarding.completedAtMs;
  if (completedAtMs !== null) finiteMs(completedAtMs, 'onboarding completion time');

  const consent = validateGrants(value.consent);
  const createdAtMs = finiteMs(value.createdAtMs, 'created time');
  const updatedAtMs = finiteMs(value.updatedAtMs, 'updated time');
  if (updatedAtMs < createdAtMs) throw new Error('Account time moved backwards');
  return { schemaVersion: 1, userId, plan: value.plan as Plan,
    subscription: { status: subscription.status as SubscriptionStatus, provider: subscription.provider as 'stripe' | 'none', providerCustomerRef, currentPeriodEndMs },
    onboarding: { version: onboarding.version as number, completedSteps, completedAtMs }, consent, createdAtMs, updatedAtMs };
}

/** A decision used by the API layer when deciding whether to collect a purpose. */
export function hasConsent(account: ProductAccount, purpose: ConsentPurpose): boolean {
  return account.consent.some(grant => grant.purpose === purpose && grant.granted);
}
