/**
 * Subscription plans. Single source of truth for the bot (capture, quotas,
 * retention), the API (validation, downgrades) and, through the public API,
 * the pricing page and dashboards.
 */

export const PLAN_TIERS = ['FREE', 'TIER1', 'TIER2', 'TIER3'] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];

export const BILLING_PERIODS = ['MONTHLY', 'YEARLY', 'GIFT'] as const;
export type BillingPeriod = (typeof BILLING_PERIODS)[number];

export type PlanLimits = {
  /** Maximum retention, both server-wide and per logger. */
  retentionDays: number;
  /** Events stored per server per UTC day; further events are dropped. */
  eventsPerDay: number;
  /** Distinct Discord channels receiving logs (default channel included). */
  logChannels: number;
  /** Ignored users + roles + channels, per logger. */
  filterEntries: number;
  /** Roles mentioned by a single logger. */
  mentionRoles: number;
  /** Discord roles mapped to dashboard access levels. */
  roleBindings: number;
  /** Events included in a single JSON export. */
  exportEvents: number;
};

export type PlanDefinition = {
  tier: PlanTier;
  name: string;
  level: number;
  monthlyCents: number;
  yearlyCents: number;
  limits: PlanLimits;
  prioritySupport: boolean;
  customBranding: boolean;
};

const PRO_LIMITS: PlanLimits = {
  retentionDays: 60,
  eventsPerDay: 15_000,
  logChannels: 20,
  filterEntries: 100,
  mentionRoles: 5,
  roleBindings: 10,
  exportEvents: 50_000
};

export const PLANS: Record<PlanTier, PlanDefinition> = {
  FREE: {
    tier: 'FREE', name: 'Free', level: 0, monthlyCents: 0, yearlyCents: 0,
    limits: { retentionDays: 15, eventsPerDay: 2_000, logChannels: 3, filterEntries: 15, mentionRoles: 1, roleBindings: 1, exportEvents: 1_000 },
    prioritySupport: false, customBranding: false
  },
  TIER1: {
    tier: 'TIER1', name: 'Plus', level: 1, monthlyCents: 199, yearlyCents: 1_999,
    limits: { retentionDays: 30, eventsPerDay: 5_000, logChannels: 8, filterEntries: 40, mentionRoles: 2, roleBindings: 3, exportEvents: 10_000 },
    prioritySupport: true, customBranding: false
  },
  TIER2: {
    tier: 'TIER2', name: 'Pro', level: 2, monthlyCents: 499, yearlyCents: 4_999,
    limits: PRO_LIMITS,
    prioritySupport: true, customBranding: false
  },
  TIER3: {
    tier: 'TIER3', name: 'Brand', level: 3, monthlyCents: 899, yearlyCents: 8_999,
    limits: { ...PRO_LIMITS, retentionDays: 90, eventsPerDay: 25_000 },
    prioritySupport: true, customBranding: true
  }
};

/** High-volume loggers that need Pro (level 2): Gateway diagnostics. */
const TIER2_EVENTS = new Set([
  'voice.server_update',
  'thread.list_sync',
  'soundboard.sync',
  'guild.available'
]);

export const isPlanTier = (value: unknown): value is PlanTier =>
  typeof value === 'string' && (PLAN_TIERS as readonly string[]).includes(value);

export const tierLevel = (tier: PlanTier) => PLANS[tier].level;

export const tierAllows = (tier: PlanTier, required: PlanTier) => tierLevel(tier) >= tierLevel(required);

/**
 * Minimum plan for a logger. Standard events are free; high-volume ("noisy")
 * events need Plus, the heaviest ones Pro.
 */
export function requiredTierForEvent(event: { key: string; noisy?: boolean } | undefined): PlanTier {
  if (!event) return 'FREE';
  if (TIER2_EVENTS.has(event.key)) return 'TIER2';
  return event.noisy ? 'TIER1' : 'FREE';
}

/** The plan in force: an expired plan behaves as Free until it is renewed. */
export function effectiveTier(
  plan: { planTier?: string | null; planExpiresAt?: Date | string | null },
  now: Date = new Date()
): PlanTier {
  const tier = isPlanTier(plan.planTier) ? plan.planTier : 'FREE';
  if (tier === 'FREE' || !plan.planExpiresAt) return tier;
  const expires = new Date(plan.planExpiresAt);
  return Number.isNaN(expires.getTime()) || expires.getTime() > now.getTime() ? tier : 'FREE';
}

export const planLimits = (tier: PlanTier) => PLANS[tier].limits;

/**
 * Discord Linked Roles: the only role-connection metadata Sentinel registers.
 * plan_level is the highest plan a user bought (0 none, 1 Plus, 2 Pro,
 * 3 Brand); type 3 (INTEGER_EQUAL) lets a server give one role per plan.
 */
export const LINKED_ROLE_METADATA = [{
  type: 3,
  key: 'plan_level',
  name: 'Sentinel plan',
  name_localizations: { it: 'Piano Sentinel' },
  description: 'Plan bought: 1 = Plus, 2 = Pro, 3 = Brand',
  description_localizations: { it: 'Piano acquistato: 1 = Plus, 2 = Pro, 3 = Brand' }
}] as const;
