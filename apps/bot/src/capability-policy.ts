import type { Client } from 'discord.js';
import { LINKED_ROLE_METADATA } from '@sentinel/shared';

export type DiscordCapabilityDecision = {
  method: string;
  route: string;
  capability: 'read' | 'send-log-message' | 'leave-guild' | 'edit-own-profile' | 'open-dm' | 'register-linked-role-metadata';
};

export class DiscordCapabilityViolation extends Error {
  readonly code = 'DISCORD_CAPABILITY_BLOCKED';
  readonly method: string;
  readonly route: string;

  constructor(method: string, route: string) {
    super(`Discord mutation blocked by Sentinel capability policy: ${method} ${route || '<unknown>'}`);
    this.name = 'DiscordCapabilityViolation';
    this.method = method;
    this.route = route;
  }
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CHANNEL_MESSAGE_ROUTE = /^\/channels\/\d{17,20}\/messages$/;
const LEAVE_GUILD_ROUTE = /^\/users\/@me\/guilds\/\d{17,20}$/;
// The bot's own member profile in one server (nickname and banner for the
// Brand plan). Only these cosmetic fields may be sent: roles, mute, deaf,
// channel moves and timeouts live on /members/:userId and stay blocked.
const OWN_MEMBER_ROUTE = /^\/guilds\/\d{17,20}\/members\/@me$/;
const OWN_PROFILE_FIELDS = new Set(['nick', 'banner']);
// Opening a direct-message channel with one user, used only for the one-time
// welcome to a server owner. Group DMs (access_tokens, nicks) stay blocked.
const OPEN_DM_ROUTE = /^\/users\/@me\/channels$/;
// The application's Linked Roles metadata schema, and only Sentinel's fixed
// one: it describes the app and touches no server, member or role.
const ROLE_METADATA_ROUTE = /^\/applications\/\d{17,20}\/role-connections\/metadata$/;
const SNOWFLAKE = /^\d{17,20}$/;

function normalizeMethod(value: unknown) {
  return String(value ?? '').trim().toUpperCase();
}

export function normalizeDiscordRoute(value: unknown) {
  let route = String(value ?? '').trim();
  if (!route) return '';

  if (/^https?:\/\//i.test(route)) {
    try {
      route = new URL(route).pathname;
    } catch {
      return route;
    }
  }

  route = route.split('?')[0] ?? route;
  route = route.replace(/^\/api(?:\/v\d+)?(?=\/)/, '');
  return route;
}

function ownProfileBodyAllowed(body: unknown) {
  if (body === undefined) return true;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  return Object.keys(body).every((key) => OWN_PROFILE_FIELDS.has(key));
}

function openDmBodyAllowed(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  const recipient = (body as Record<string, unknown>).recipient_id;
  return keys.length === 1 && keys[0] === 'recipient_id' && typeof recipient === 'string' && SNOWFLAKE.test(recipient);
}

export function evaluateDiscordCapability(methodValue: unknown, routeValue: unknown, body?: unknown): DiscordCapabilityDecision {
  const method = normalizeMethod(methodValue);
  const route = normalizeDiscordRoute(routeValue);

  if (READ_METHODS.has(method)) return { method, route, capability: 'read' };

  if (method === 'POST' && CHANNEL_MESSAGE_ROUTE.test(route)) {
    return { method, route, capability: 'send-log-message' };
  }

  if (method === 'DELETE' && LEAVE_GUILD_ROUTE.test(route)) {
    return { method, route, capability: 'leave-guild' };
  }

  if (method === 'PATCH' && OWN_MEMBER_ROUTE.test(route) && ownProfileBodyAllowed(body)) {
    return { method, route, capability: 'edit-own-profile' };
  }

  if (method === 'POST' && OPEN_DM_ROUTE.test(route) && openDmBodyAllowed(body)) {
    return { method, route, capability: 'open-dm' };
  }

  if (method === 'PUT' && ROLE_METADATA_ROUTE.test(route) && JSON.stringify(body) === JSON.stringify(LINKED_ROLE_METADATA)) {
    return { method, route, capability: 'register-linked-role-metadata' };
  }

  throw new DiscordCapabilityViolation(method || '<unknown>', route);
}

type BlockedReporter = (details: { method: string; route: string; error: DiscordCapabilityViolation }) => void;

const policyMarker = Symbol.for('sentinel.discord-capability-policy');

export function installDiscordCapabilityPolicy(client: Client, onBlocked?: BlockedReporter) {
  const rest = client.rest as any;
  if (rest[policyMarker]) return;
  Object.defineProperty(rest, policyMarker, { value: true, configurable: false, enumerable: false });

  const check = (method: unknown, route: unknown, body?: unknown) => {
    try {
      return evaluateDiscordCapability(method, route, body);
    } catch (error) {
      const violation = error instanceof DiscordCapabilityViolation
        ? error
        : new DiscordCapabilityViolation(String(method ?? ''), normalizeDiscordRoute(route));
      onBlocked?.({ method: violation.method, route: violation.route, error: violation });
      throw violation;
    }
  };

  // Guard the generic request methods used by @discordjs/rest. request() is
  // the public entry point; queueRequest() is the lower-level one it delegates
  // to and is wrapped too so no code path can reach the network unchecked.
  for (const methodName of ['request', 'queueRequest'] as const) {
    if (typeof rest[methodName] !== 'function') continue;
    const original = rest[methodName].bind(rest);
    rest[methodName] = (options: any) => {
      check(options?.method ?? 'GET', options?.fullRoute ?? options?.route ?? '', options?.body);
      return original(options);
    };
  }

  // Guard public mutation helpers as well. This is intentionally redundant:
  // even if a future discord.js version bypasses request(), writes still pass
  // through an allowlisted method+route check.
  for (const methodName of ['post', 'put', 'patch', 'delete'] as const) {
    if (typeof rest[methodName] !== 'function') continue;
    const original = rest[methodName].bind(rest);
    rest[methodName] = (route: unknown, options?: any) => {
      check(methodName.toUpperCase(), route, options?.body);
      return original(route, options);
    };
  }
}
