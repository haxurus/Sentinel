import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '@sentinel/db';
import { config } from './config.js';
import { randomToken } from './auth.js';
import { decryptText, encryptText } from './security.js';
import { buyerPlanLevels, type DiscordSkus } from './discord-plans.js';
import { getEntitlements, type Entitlement } from './discord.js';

/**
 * Discord Linked Roles. A user opens a Sentinel-linked role in a server and is
 * sent here; after OAuth we store plan_level, the highest plan they bought
 * (see LINKED_ROLE_METADATA). Discord never re-checks by itself, so plan sync
 * pushes a new value with the stored refresh token whenever it changes.
 */

const DISCORD_API = 'https://discord.com/api/v10';
const STATE_COOKIE = config.production ? '__Host-sentinel_linked_role_state' : 'sentinel_linked_role_state';
const redirectUri = () => `${config.publicBaseUrl}/linked-role/callback`;

type Logger = { warn: (obj: object, msg: string) => void };
type Tokens = { access_token: string; refresh_token: string };
const tokenSchema = z.object({ access_token: z.string().min(16).max(2048), refresh_token: z.string().min(8).max(2048) });

class InvalidGrant extends Error {}

async function tokenRequest(params: Record<string, string>): Promise<Tokens> {
  const response = await fetch(`${DISCORD_API}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
    signal: AbortSignal.timeout(8_000)
  });
  // 400 invalid_grant: the user revoked the app or the token is gone for good.
  if (response.status === 400) throw new InvalidGrant('INVALID_GRANT');
  if (!response.ok) throw new Error(`DISCORD_TOKEN_${response.status}`);
  return tokenSchema.parse(await response.json());
}

async function pushPlanLevel(accessToken: string, level: number) {
  const response = await fetch(`${DISCORD_API}/users/@me/applications/${config.clientId}/role-connection`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform_name: 'Sentinel', metadata: { plan_level: String(level) } }),
    signal: AbortSignal.timeout(8_000)
  });
  if (!response.ok) throw new Error(`DISCORD_ROLE_CONNECTION_${response.status}`);
}

async function currentLevels(skus: DiscordSkus, entitlements?: Entitlement[]) {
  return buyerPlanLevels(entitlements ?? await getEntitlements(), skus);
}

/**
 * Called by plan sync with the entitlements it just read: updates every
 * connected user whose plan level changed. A revoked grant drops the row.
 */
export async function syncLinkedRoles(entitlements: Entitlement[], skus: DiscordSkus, log: Logger) {
  const levels = await currentLevels(skus, entitlements);
  const rows = await prisma.linkedRoleConnection.findMany();
  for (const row of rows) {
    const level = levels.get(row.userId) ?? 0;
    if (level === row.planLevel) continue;
    try {
      // Refresh tokens rotate: the new one replaces the stored one at once.
      const tokens = await tokenRequest({ grant_type: 'refresh_token', refresh_token: decryptText(row.refreshToken) ?? '' });
      await prisma.linkedRoleConnection.update({ where: { userId: row.userId }, data: { refreshToken: encryptText(tokens.refresh_token)! } });
      await pushPlanLevel(tokens.access_token, level);
      await prisma.linkedRoleConnection.update({ where: { userId: row.userId }, data: { planLevel: level } });
    } catch (error) {
      if (error instanceof InvalidGrant) {
        await prisma.linkedRoleConnection.delete({ where: { userId: row.userId } }).catch(() => null);
        continue;
      }
      log.warn({ err: error, userId: row.userId }, 'Unable to update a Linked Role');
    }
  }
}

const page = (title: string, text: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0b16;color:#f2edf8;font:16px/1.5 system-ui,sans-serif}main{max-width:420px;padding:24px;text-align:center}h1{font-size:20px}p{color:#aa9bbb}</style></head>
<body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;

export async function registerLinkedRoleRoutes(app: FastifyInstance, configuredSkus: () => Promise<DiscordSkus>) {
  // Linked Roles Verification URL, set in the Discord Developer Portal.
  app.get('/linked-role', async (_request, reply) => {
    const state = randomToken();
    reply.setCookie(STATE_COOKIE, state, { path: '/', httpOnly: true, secure: config.production, sameSite: 'lax', maxAge: 600 });
    const url = new URL('https://discord.com/oauth2/authorize');
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', redirectUri());
    url.searchParams.set('scope', 'role_connections.write identify');
    url.searchParams.set('state', state);
    url.searchParams.set('prompt', 'consent');
    return reply.redirect(url.toString());
  });

  app.get('/linked-role/callback', async (request, reply) => {
    const query = z.object({ code: z.string().min(1).max(512), state: z.string().min(1).max(256) }).safeParse(request.query);
    const cookie = request.cookies[STATE_COOKIE];
    reply.clearCookie(STATE_COOKIE, { path: '/', secure: config.production, sameSite: 'lax' });
    const stateMatches = query.success && cookie && query.data.state.length === cookie.length &&
      crypto.timingSafeEqual(Buffer.from(query.data.state), Buffer.from(cookie));
    reply.type('text/html; charset=utf-8');
    if (!query.success || !stateMatches) {
      return reply.code(400).send(page('Link expired', 'Go back to Discord and open the role again.'));
    }

    try {
      const tokens = await tokenRequest({ grant_type: 'authorization_code', code: query.data.code, redirect_uri: redirectUri() });
      const userResponse = await fetch(`${DISCORD_API}/users/@me`, {
        headers: { Authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.timeout(8_000)
      });
      if (!userResponse.ok) throw new Error(`DISCORD_PROFILE_${userResponse.status}`);
      const user = z.object({ id: z.string().regex(/^\d{17,20}$/) }).parse(await userResponse.json());
      const level = (await currentLevels(await configuredSkus())).get(user.id) ?? 0;
      await pushPlanLevel(tokens.access_token, level);
      const refreshToken = encryptText(tokens.refresh_token)!;
      await prisma.linkedRoleConnection.upsert({
        where: { userId: user.id },
        create: { userId: user.id, refreshToken, planLevel: level },
        update: { refreshToken, planLevel: level }
      });
      return page('Sentinel connected',
        level ? 'Your plan is linked. Go back to Discord: the role for your plan is now yours.'
          : 'Connected, but no active Sentinel plan was found for your account. The role will follow as soon as you subscribe.');
    } catch (error) {
      request.log.warn({ err: error }, 'Linked Role connection failed');
      return reply.code(502).send(page('Something went wrong', 'Discord did not answer as expected. Try again in a minute.'));
    }
  });
}
