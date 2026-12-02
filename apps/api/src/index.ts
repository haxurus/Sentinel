import crypto from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import { prisma } from '@sentinel/db';
import { EVENT_CATALOG, createLogBuffer, tierAllows } from '@sentinel/shared';
import pino from 'pino';
import { registerMonitoringRoutes, startMonitoring } from './monitoring.js';
import { registerAlertRoutes, startAlerting } from './alerting.js';
import { config } from './config.js';
import { createSession, destroySession, isSuperAdminUserId, randomToken, requireGuild, requireSession, requireSuperAdmin, resolveGuildAccess, type OAuthGuild } from './auth.js';
import { getBotGuilds, getGuildResources, leaveBotGuild } from './discord.js';
import { panelAudit } from './audit.js';
import { superAdminAudit } from './super-audit.js';
import { decryptText, redactText, unprotectJson } from './security.js';
import { exportJsonChunks, findForeignReference, isValidTimeZone, rateLimitKey } from './helpers.js';
import { planOverview, registerPlanRoutes } from './plan-routes.js';
import { guildTier, sweepExpiredPlans } from './plan-service.js';
import { configuredSkus, syncDiscordPlans } from './discord-billing.js';
import { registerLinkedRoleRoutes } from './linked-roles.js';
import { filterEntryCount, logChannelSet, publicGuildSettings, requiredTierForKey } from './plan-rules.js';
import { Readable } from 'node:stream';

/** Latest API log lines, shown in the super console. */
const apiLogs = createLogBuffer(2_000, redactText);

const app = Fastify({
  // Trust exactly one hop (the Next.js proxy in front of the API), as the
  // former `trustProxy: 1`; fastify >= 5.12 only accepts this as a function.
  trustProxy: (_address: string, hop: number) => hop < 1,
  bodyLimit: 32 * 1024,
  requestTimeout: 15_000,
  connectionTimeout: 10_000,
  maxParamLength: 256,
  logger: {
    level: process.env.LOG_LEVEL ?? 'info',
    // stdout for Docker, plus the latest lines in memory for the super console.
    stream: pino.multistream([
      { level: (process.env.LOG_LEVEL ?? 'info') as pino.Level, stream: process.stdout },
      { level: (process.env.LOG_LEVEL ?? 'info') as pino.Level, stream: apiLogs }
    ]),
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', 'client_secret', '*.client_secret', '*.token', '*.password', '*.secret'],
      censor: '[REDACTED]'
    }
  }
});
await app.register(cookie);
await app.register(helmet);
await app.register(rateLimit, { max: 120, timeWindow: '1 minute', keyGenerator: (request) => rateLimitKey(request) });

const allowedOrigin = new URL(config.webUrl).origin;
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
app.addHook('onRequest', async (request, reply) => {
  if (safeMethods.has(request.method)) return;
  const origin = request.headers.origin;
  if (!origin || origin !== allowedOrigin) {
    return reply.code(403).send({ error: 'CSRF_ORIGIN_REJECTED' });
  }
});
app.addHook('onSend', async (_request, reply, payload) => {
  reply.header('Cache-Control', 'no-store');
  reply.header('Pragma', 'no-cache');
  return payload;
});

const snowflake = z.string().regex(/^\d{17,20}$/);
const optionalSnowflake = snowflake.nullable().optional();
app.addHook('preValidation', async (request, reply) => {
  const params = request.params as Record<string, unknown> | undefined;
  if (!params) return;
  for (const key of ['guildId', 'roleId', 'userId']) {
    if (params[key] !== undefined && !snowflake.safeParse(params[key]).success) {
      return reply.code(400).send({ error: 'INVALID_DISCORD_ID', field: key });
    }
  }
});

app.setErrorHandler((error, request, reply) => {
  request.log.error({ err: error }, 'Request failed');
  if (reply.sent) return;
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  const status = typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500 ? statusCode : 500;
  return reply.code(status).send({ error: status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_FAILED' });
});

app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'NOT_FOUND' }));

void prisma.panelSession.deleteMany({ where: { expiresAt: { lt: new Date() } } }).catch(() => null);
setInterval(() => {
  void prisma.panelSession.deleteMany({ where: { expiresAt: { lt: new Date() } } }).catch(() => null);
}, 60 * 60 * 1000).unref();

const cleanupPanelAudit = async () => {
  const guilds = await prisma.guildSettings.findMany({ select: { guildId: true, defaultRetentionDays: true } });
  for (const guild of guilds) {
    const cutoff = new Date(Date.now() - guild.defaultRetentionDays * 86_400_000);
    await prisma.panelAudit.deleteMany({ where: { guildId: guild.guildId, createdAt: { lt: cutoff } } });
  }
};
void cleanupPanelAudit().catch(() => null);
setInterval(() => void cleanupPanelAudit().catch(() => null), 6 * 60 * 60 * 1000).unref();

const runPlanSweep = () => sweepExpiredPlans(app.log).catch((error) => app.log.error({ err: error }, 'Plan expiry sweep failed'));
void runPlanSweep();
setInterval(() => void runPlanSweep(), 10 * 60 * 1000).unref();

// Discord subscriptions: new purchases, renewals and cancellations reach the
// plans within a couple of minutes. The first run waits for the bot to log in.
const runDiscordSync = () => syncDiscordPlans(app.log).catch((error) => app.log.error({ err: error }, 'Discord plan sync failed'));
setTimeout(() => void runDiscordSync(), 30_000).unref();
setInterval(() => void runDiscordSync(), 2 * 60 * 1000).unref();

// Health checks run every few seconds: only problems are logged.
app.get('/health/live', { logLevel: 'warn' }, async () => ({ ok: true, service: 'api' }));
app.get('/health', { logLevel: 'warn' }, async (_request, reply) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { ok: true, service: 'api', database: 'ready' };
  } catch {
    return reply.code(503).send({ ok: false, service: 'api', database: 'unavailable' });
  }
});

const botInstallUrl = (guildId?: string) => {
  const url = new URL('https://discord.com/oauth2/authorize');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('scope', 'bot applications.commands');
  // View Channels, Send Messages, Embed Links, Read Message History,
  // View Audit Log, Change Nickname (Brand plan).
  url.searchParams.set('permissions', '67194240');
  if (guildId) {
    url.searchParams.set('guild_id', guildId);
    url.searchParams.set('disable_guild_select', 'true');
  }
  return url.toString();
};

app.get('/bot/invite', async (request, reply) => {
  // Open to everyone: no sign-in needed to add the bot. Blacklisted servers
  // and installers are still rejected by the bot when it joins.
  const parsed = z.object({ guild: snowflake.optional() }).safeParse(request.query);
  return reply.redirect(botInstallUrl(parsed.success ? parsed.data.guild : undefined));
});

app.get('/auth/discord', async (request, reply) => {
  const authQuery = z.object({
    lang: z.enum(['it', 'en']).optional(),
    intent: z.enum(['dashboard', 'invite']).optional()
  }).safeParse(request.query);
  const uiLanguage = authQuery.success ? (authQuery.data.lang ?? 'it') : 'it';
  const authIntent = authQuery.success ? (authQuery.data.intent ?? 'dashboard') : 'dashboard';

  const languageCookieName = config.production ? '__Host-sentinel_ui_lang' : 'sentinel_ui_lang';
  reply.setCookie(languageCookieName, uiLanguage, {
    path: '/', httpOnly: true, secure: config.production, sameSite: 'lax', maxAge: 600
  });
  const intentCookieName = config.production ? '__Host-sentinel_oauth_intent' : 'sentinel_oauth_intent';
  reply.setCookie(intentCookieName, authIntent, {
    path: '/', httpOnly: true, secure: config.production, sameSite: 'lax', maxAge: 600
  });

  const state = randomToken();
  reply.setCookie(config.production ? '__Host-discord_oauth_state' : 'discord_oauth_state', state, {
    path: '/', httpOnly: true, secure: config.production, sameSite: 'lax', maxAge: 600
  });
  const redirectUri = `${config.publicBaseUrl}/auth/discord/callback`;
  const url = new URL('https://discord.com/oauth2/authorize');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', 'identify guilds');
  url.searchParams.set('state', state);
  return reply.redirect(url.toString());
});

app.get('/auth/discord/callback', async (request, reply) => {
  const query = z.object({ code: z.string(), state: z.string() }).safeParse(request.query);
  const stateCookieName = config.production ? '__Host-discord_oauth_state' : 'discord_oauth_state';
  const stateCookie = request.cookies[stateCookieName];
  const stateMatches = query.success && stateCookie && query.data.state.length === stateCookie.length && crypto.timingSafeEqual(Buffer.from(query.data.state), Buffer.from(stateCookie));
  if (!query.success || !stateMatches) {
    return reply.code(400).send({ error: 'INVALID_OAUTH_STATE' });
  }
  reply.clearCookie(stateCookieName, { path: '/', secure: config.production, sameSite: 'lax' });
  const languageCookieName = config.production ? '__Host-sentinel_ui_lang' : 'sentinel_ui_lang';
  const uiLanguage = request.cookies[languageCookieName] === 'en' ? 'en' : 'it';
  reply.clearCookie(languageCookieName, { path: '/', secure: config.production, sameSite: 'lax' });

  const intentCookieName = config.production ? '__Host-sentinel_oauth_intent' : 'sentinel_oauth_intent';
  const intentCookie = request.cookies[intentCookieName];
  const authIntent = intentCookie === 'invite' ? 'invite' : 'dashboard';
  reply.clearCookie(intentCookieName, { path: '/', secure: config.production, sameSite: 'lax' });

  const redirectUri = `${config.publicBaseUrl}/auth/discord/callback`;
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    grant_type: 'authorization_code',
    code: query.data.code,
    redirect_uri: redirectUri
  });
  const tokenResponse = await fetch('https://discord.com/api/v10/oauth2/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(8_000)
  });
  if (!tokenResponse.ok) return reply.code(502).send({ error: 'DISCORD_TOKEN_EXCHANGE_FAILED' });
  const token = z.object({ access_token: z.string().min(16).max(2048) }).parse(await tokenResponse.json());
  const headers = { Authorization: `Bearer ${token.access_token}` };
  const [userResponse, guildResponse] = await Promise.all([
    fetch('https://discord.com/api/v10/users/@me', { headers, signal: AbortSignal.timeout(8_000) }),
    fetch('https://discord.com/api/v10/users/@me/guilds', { headers, signal: AbortSignal.timeout(8_000) })
  ]);
  if (!userResponse.ok || !guildResponse.ok) return reply.code(502).send({ error: 'DISCORD_PROFILE_FETCH_FAILED' });
  const user = await userResponse.json() as { id: string; username: string; global_name?: string | null; avatar?: string | null };
  const guilds = await guildResponse.json() as OAuthGuild[];
  await createSession(request, reply, user, guilds);

  if (authIntent === 'invite') return reply.redirect(botInstallUrl());

  return reply.redirect(`${config.webUrl}/${uiLanguage}/dashboard`);
});

app.post('/auth/logout', async (request, reply) => {
  await destroySession(request, reply);
  return { ok: true };
});

app.get('/api/me', async (request, reply) => {
  const session = await requireSession(request, reply);
  if (!session) return;
  return {
    userId: session.userId,
    username: session.username,
    avatarUrl: session.avatarUrl,
    superAdmin: isSuperAdminUserId(session.userId)
  };
});

app.get('/api/super/overview', async (request, reply) => {
  const session = await requireSuperAdmin(request, reply);
  if (!session) return;

  const guilds = await getBotGuilds();
  const [blocks, audit, settingsRows] = await Promise.all([
    prisma.installBlock.findMany({ orderBy: { createdAt: 'desc' } }),
    prisma.superAdminAudit.findMany({ orderBy: { createdAt: 'desc' }, take: 200 }),
    prisma.guildSettings.findMany({
      where: { guildId: { in: guilds.map((guild) => guild.id) } },
      select: { guildId: true, premiumEnabled: true }
    })
  ]);

  const guildBlocks = new Set(blocks.filter((block) => block.kind === 'GUILD').map((block) => block.subjectId));
  const premiumMap = new Map(settingsRows.map((row) => [row.guildId, row.premiumEnabled]));
  const beta = await planOverview(guilds.map((guild) => guild.id));
  const planMap = new Map(beta.plans.map((row) => [row.guildId, row]));
  return {
    guilds: guilds.map((guild) => ({
      ...guild,
      blocked: guildBlocks.has(guild.id),
      premiumEnabled: premiumMap.get(guild.id) ?? false,
      plan: planMap.get(guild.id) ?? null
    })),
    blocks,
    audit: audit.map((row) => ({ ...row, details: unprotectJson(row.details) })),
    config: beta.config,
    statusChannel: beta.statusChannel,
    planCatalog: beta.planCatalog,
    discord: beta.discord
  };
});

app.put('/api/super/blocks/:kind/:subjectId', async (request, reply) => {
  const session = await requireSuperAdmin(request, reply);
  if (!session) return;

  const params = z.object({
    kind: z.enum(['USER', 'GUILD']),
    subjectId: snowflake
  }).safeParse(request.params);
  const body = z.object({ reason: z.string().trim().max(500).optional() }).safeParse(request.body ?? {});
  if (!params.success || !body.success) return reply.code(400).send({ error: 'INVALID_BLOCK_REQUEST' });

  const { kind, subjectId } = params.data;
  if (kind === 'USER' && subjectId === config.superAdminUserId) {
    return reply.code(400).send({ error: 'CANNOT_BLOCK_SUPER_ADMIN' });
  }

  const block = await prisma.installBlock.upsert({
    where: { kind_subjectId: { kind, subjectId } },
    update: { reason: body.data.reason || null, createdByUserId: session.userId },
    create: { kind, subjectId, reason: body.data.reason || null, createdByUserId: session.userId }
  });

  let left = false;
  if (kind === 'GUILD') {
    try {
      await leaveBotGuild(subjectId);
      left = true;
    } catch (error) {
      const status = (error as Error & { status?: number }).status;
      if (status !== 404) request.log.warn({ err: error, guildId: subjectId }, 'Unable to immediately leave blocked guild');
    }
  }

  await superAdminAudit(request, session, 'install_block.upsert', kind, subjectId, {
    reason: body.data.reason || null,
    left
  });
  return { ok: true, block, left };
});

app.delete('/api/super/blocks/:kind/:subjectId', async (request, reply) => {
  const session = await requireSuperAdmin(request, reply);
  if (!session) return;

  const params = z.object({
    kind: z.enum(['USER', 'GUILD']),
    subjectId: snowflake
  }).safeParse(request.params);
  if (!params.success) return reply.code(400).send({ error: 'INVALID_BLOCK_REQUEST' });

  const { kind, subjectId } = params.data;
  await prisma.installBlock.deleteMany({ where: { kind, subjectId } });
  await superAdminAudit(request, session, 'install_block.delete', kind, subjectId);
  return { ok: true };
});

app.post('/api/super/guilds/:guildId/leave', async (request, reply) => {
  const session = await requireSuperAdmin(request, reply);
  if (!session) return;
  const { guildId } = request.params as { guildId: string };

  try {
    await leaveBotGuild(guildId);
  } catch (error) {
    const status = (error as Error & { status?: number }).status;
    if (status === 404) return reply.code(404).send({ error: 'GUILD_NOT_CONNECTED' });
    throw error;
  }

  await superAdminAudit(request, session, 'guild.leave', 'GUILD', guildId);
  return { ok: true };
});

app.get('/api/catalog', async (request, reply) => {
  const session = await requireSession(request, reply);
  if (!session) return;
  return EVENT_CATALOG;
});

app.get('/api/guilds', async (request, reply) => {
  const session = await requireSession(request, reply);
  if (!session) return;
  const memberGuildIds = session.guilds.map((guild) => guild.id);
  const installed = await prisma.guildSettings.findMany({
    where: { guildId: { in: memberGuildIds } },
    orderBy: { guildName: 'asc' }
  });
  const guildMeta = new Map(session.guilds.map((guild) => [guild.id, guild]));
  const rows = await Promise.all(installed.map(async (guild) => ({
    ...publicGuildSettings(guild),
    oauth: guildMeta.get(guild.guildId) ?? null,
    access: await resolveGuildAccess(session, guild.guildId)
  })));
  return rows.filter((guild) => guild.access);
});

app.get('/api/guilds/:guildId/access', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId);
  if (!session) return;
  return { access: session.access };
});

const settingsSchema = z.object({
  defaultLogChannelId: optionalSnowflake,
  timezone: z.string().trim().min(1).max(64).refine(isValidTimeZone, 'Unknown IANA time zone').optional(),
  locale: z.enum(['en', 'it']).optional(),
  defaultRetentionDays: z.number().int().min(1).max(3650).optional(),
  embedColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
  embedFooter: z.string().trim().max(200).optional(),
  messageSnapshotEnabled: z.boolean().optional(),
  storeMessageContent: z.boolean().optional()
});

const routeSchema = z.object({
  captureEnabled: z.boolean().optional(),
  enabled: z.boolean().optional(),
  destinationChannelId: optionalSnowflake,
  customTitle: z.string().max(256).nullable().optional(),
  customFooter: z.string().max(200).nullable().optional(),
  textPrefix: z.string().max(500).nullable().optional(),
  thumbnailUrl: z.string().url().max(2000).refine((value) => value.startsWith('https://')).nullable().optional(),
  embedColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().optional(),
  showTimestamp: z.boolean().optional(),
  showActor: z.boolean().optional(),
  showTarget: z.boolean().optional(),
  showChannel: z.boolean().optional(),
  includeContent: z.boolean().optional(),
  includeAttachments: z.boolean().optional(),
  ignoreBots: z.boolean().optional(),
  retentionDays: z.number().int().min(1).max(3650).nullable().optional(),
  ignoredUserIds: z.array(snowflake).max(100).optional(),
  ignoredRoleIds: z.array(snowflake).max(100).optional(),
  ignoredChannelIds: z.array(snowflake).max(100).optional(),
  mentionRoleIds: z.array(snowflake).max(20).optional()
});

type GuildReferences = Parameters<typeof findForeignReference>[1];

// Channel and role IDs come from the browser: confirm through the bot that
// they belong to this guild before storing them.
const ensureGuildReferences = async (request: FastifyRequest, reply: FastifyReply, guildId: string, refs: GuildReferences) => {
  const ids = [...(refs.channelIds ?? []), ...(refs.sendableChannelIds ?? []), ...(refs.roleIds ?? [])].filter(Boolean);
  if (!ids.length) return true;
  let resources: Awaited<ReturnType<typeof getGuildResources>>;
  try {
    resources = await getGuildResources(guildId);
  } catch (error) {
    request.log.error({ err: error }, 'Unable to verify guild references');
    reply.code(502).send({ error: 'DISCORD_RESOURCES_FAILED' });
    return false;
  }
  const foreign = findForeignReference(resources, refs);
  if (foreign) {
    reply.code(400).send({ error: 'UNKNOWN_GUILD_REFERENCE', id: foreign });
    return false;
  }
  return true;
};

app.get('/api/guilds/:guildId/settings', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId);
  if (!session) return;
  const settings = await prisma.guildSettings.findUnique({ where: { guildId } });
  return settings ? publicGuildSettings(settings) : null;
});

app.put('/api/guilds/:guildId/settings', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId, 'ADMIN');
  if (!session) return;
  const parsed = settingsSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.flatten() });

  const { limits } = await guildTier(guildId);
  if (parsed.data.defaultRetentionDays !== undefined && parsed.data.defaultRetentionDays > limits.retentionDays) {
    return reply.code(403).send({ error: 'PLAN_LIMIT', limit: 'retentionDays', max: limits.retentionDays });
  }
  if (parsed.data.defaultLogChannelId) {
    const routes = await prisma.logRoute.findMany({ where: { guildId }, select: { destinationChannelId: true } });
    if (logChannelSet(parsed.data.defaultLogChannelId, routes).size > limits.logChannels) {
      return reply.code(403).send({ error: 'PLAN_LIMIT', limit: 'logChannels', max: limits.logChannels });
    }
  }

  if (!(await ensureGuildReferences(request, reply, guildId, { sendableChannelIds: [parsed.data.defaultLogChannelId] }))) return;

  const updated = await prisma.guildSettings.update({ where: { guildId }, data: parsed.data });
  await panelAudit(request, session, guildId, 'settings.update', parsed.data);
  return publicGuildSettings(updated);
});

app.get('/api/guilds/:guildId/routes', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId);
  if (!session) return;
  const routes = await prisma.logRoute.findMany({ where: { guildId }, orderBy: { eventKey: 'asc' } });
  const routeMap = new Map(routes.map((route) => [route.eventKey, route]));
  return EVENT_CATALOG.map((event) => ({ event, route: routeMap.get(event.key) ?? null }));
});

app.put('/api/guilds/:guildId/routes/:eventKey', async (request, reply) => {
  const { guildId, eventKey } = request.params as { guildId: string; eventKey: string };
  const session = await requireGuild(request, reply, guildId, 'ADMIN');
  if (!session) return;
  const eventDefinition = EVENT_CATALOG.find((event) => event.key === eventKey);
  if (!eventDefinition) return reply.code(404).send({ error: 'UNKNOWN_EVENT' });
  const parsed = routeSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.flatten() });

  const { tier, limits } = await guildTier(guildId);
  const required = requiredTierForKey(eventKey);
  if ((parsed.data.enabled === true || parsed.data.captureEnabled === true) && !tierAllows(tier, required)) {
    return reply.code(403).send({ error: 'PLAN_REQUIRED', required });
  }
  if (parsed.data.retentionDays && parsed.data.retentionDays > limits.retentionDays) {
    return reply.code(403).send({ error: 'PLAN_LIMIT', limit: 'retentionDays', max: limits.retentionDays });
  }
  if (parsed.data.mentionRoleIds && parsed.data.mentionRoleIds.length > limits.mentionRoles) {
    return reply.code(403).send({ error: 'PLAN_LIMIT', limit: 'mentionRoles', max: limits.mentionRoles });
  }

  // Only IDs added by this request are verified, so lists that still contain
  // a since-deleted channel or role can always be cleaned up.
  const current = await prisma.logRoute.findUnique({
    where: { guildId_eventKey: { guildId, eventKey } },
    select: { ignoredChannelIds: true, ignoredRoleIds: true, ignoredUserIds: true, mentionRoleIds: true }
  });
  const nextFilters = {
    ignoredUserIds: parsed.data.ignoredUserIds ?? current?.ignoredUserIds ?? [],
    ignoredRoleIds: parsed.data.ignoredRoleIds ?? current?.ignoredRoleIds ?? [],
    ignoredChannelIds: parsed.data.ignoredChannelIds ?? current?.ignoredChannelIds ?? []
  };
  const filtersChanged = parsed.data.ignoredUserIds || parsed.data.ignoredRoleIds || parsed.data.ignoredChannelIds;
  // Removing entries is always allowed, so an over-limit list can be fixed.
  if (filtersChanged && filterEntryCount(nextFilters) > limits.filterEntries && filterEntryCount(nextFilters) > filterEntryCount({
    ignoredUserIds: current?.ignoredUserIds ?? [], ignoredRoleIds: current?.ignoredRoleIds ?? [], ignoredChannelIds: current?.ignoredChannelIds ?? []
  })) {
    return reply.code(403).send({ error: 'PLAN_LIMIT', limit: 'filterEntries', max: limits.filterEntries });
  }
  if (parsed.data.destinationChannelId) {
    const [settings, routes] = await Promise.all([
      prisma.guildSettings.findUnique({ where: { guildId }, select: { defaultLogChannelId: true } }),
      prisma.logRoute.findMany({ where: { guildId, eventKey: { not: eventKey } }, select: { destinationChannelId: true } })
    ]);
    const channels = logChannelSet(settings?.defaultLogChannelId ?? null, [...routes, { destinationChannelId: parsed.data.destinationChannelId }]);
    if (channels.size > limits.logChannels) return reply.code(403).send({ error: 'PLAN_LIMIT', limit: 'logChannels', max: limits.logChannels });
  }
  const added = (next: string[] | undefined, previous: string[] | undefined) =>
    (next ?? []).filter((id) => !(previous ?? []).includes(id));
  const referencesValid = await ensureGuildReferences(request, reply, guildId, {
    sendableChannelIds: [parsed.data.destinationChannelId],
    channelIds: added(parsed.data.ignoredChannelIds, current?.ignoredChannelIds),
    roleIds: [
      ...added(parsed.data.ignoredRoleIds, current?.ignoredRoleIds),
      ...added(parsed.data.mentionRoleIds, current?.mentionRoleIds)
    ]
  });
  if (!referencesValid) return;

  const route = await prisma.logRoute.upsert({
    where: { guildId_eventKey: { guildId, eventKey } },
    update: parsed.data,
    create: {
      guildId,
      eventKey,
      captureEnabled: !eventDefinition.noisy && tierAllows(tier, required),
      enabled: !eventDefinition.noisy && tierAllows(tier, required),
      ...parsed.data
    }
  });
  await panelAudit(request, session, guildId, 'route.update', { eventKey, ...parsed.data });
  return route;
});

app.post('/api/guilds/:guildId/routes/bulk', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId, 'ADMIN');
  if (!session) return;
  const parsed = z.object({
    enabled: z.boolean().optional(),
    captureEnabled: z.boolean().optional(),
    includeNoisy: z.boolean().default(false)
  }).refine((value) => value.enabled !== undefined || value.captureEnabled !== undefined).safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY' });

  // Turning loggers on only touches the ones the plan includes.
  const activating = parsed.data.enabled === true || parsed.data.captureEnabled === true;
  const { tier } = await guildTier(guildId);
  const keys = EVENT_CATALOG
    .filter((event) => parsed.data.includeNoisy || !event.noisy)
    .filter((event) => !activating || tierAllows(tier, requiredTierForKey(event.key)))
    .map((event) => event.key);
  const data = {
    ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
    ...(parsed.data.captureEnabled !== undefined ? { captureEnabled: parsed.data.captureEnabled } : {})
  };
  await prisma.logRoute.updateMany({ where: { guildId, eventKey: { in: keys } }, data });
  await panelAudit(request, session, guildId, 'route.bulk', parsed.data);
  return { ok: true, affected: keys.length };
});

app.get('/api/guilds/:guildId/resources', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId);
  if (!session) return;
  try {
    return await getGuildResources(guildId);
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({ error: 'DISCORD_RESOURCES_FAILED' });
  }
});

/** Most recent events scanned by a free-text history search. */
const TEXT_SEARCH_WINDOW = 5_000;

const safeDecrypt = (value: string) => {
  try {
    return decryptText(value) ?? '';
  } catch {
    return '';
  }
};

app.get('/api/guilds/:guildId/events', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId);
  if (!session) return;
  const parsed = z.object({
    eventKey: z.string().max(100).refine((value) => EVENT_CATALOG.some((event) => event.key === value)).optional(),
    actorId: snowflake.optional(),
    targetId: snowflake.optional(),
    channelId: snowflake.optional(),
    q: z.string().max(200).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    page: z.coerce.number().int().min(1).default(1),
    take: z.coerce.number().int().min(1).max(200).default(50)
  }).safeParse(request.query);
  if (!parsed.success) return reply.code(400).send({ error: 'INVALID_QUERY' });
  const { page, take, ...filters } = parsed.data;
  const where = {
    guildId,
    ...(filters.eventKey ? { eventKey: filters.eventKey } : {}),
    ...(filters.actorId ? { actorId: filters.actorId } : {}),
    ...(filters.targetId ? { targetId: filters.targetId } : {}),
    ...(filters.channelId ? { channelId: filters.channelId } : {}),
    ...((filters.from || filters.to) ? { createdAt: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) } } : {})
  };
  const readable = <T extends { summary: string; details: unknown }>(item: T) => ({ ...item, summary: safeDecrypt(item.summary), details: unprotectJson(item.details) });
  const q = filters.q?.trim();

  // An ID matches the actor, the target or the channel of an event.
  if (q && /^\d{17,20}$/.test(q)) {
    const idWhere = { ...where, OR: [{ actorId: q }, { targetId: q }, { channelId: q }] };
    const [items, total] = await Promise.all([
      prisma.logEvent.findMany({ where: idWhere, orderBy: { createdAt: 'desc' }, skip: (page - 1) * take, take }),
      prisma.logEvent.count({ where: idWhere })
    ]);
    return { items: items.map(readable), total, page, take, pages: Math.max(1, Math.ceil(total / take)) };
  }

  // Summaries are encrypted, so the database cannot search them: free text is
  // matched after decryption, within the most recent events of the filter.
  if (q) {
    const needle = q.toLocaleLowerCase();
    const candidates = await prisma.logEvent.findMany({ where, orderBy: { createdAt: 'desc' }, take: TEXT_SEARCH_WINDOW, select: { id: true, summary: true } });
    const matches = candidates.filter((row) => safeDecrypt(row.summary).toLocaleLowerCase().includes(needle)).map((row) => row.id);
    const pageIds = matches.slice((page - 1) * take, page * take);
    const rows = pageIds.length ? await prisma.logEvent.findMany({ where: { id: { in: pageIds } }, orderBy: { createdAt: 'desc' } }) : [];
    return {
      items: rows.map(readable),
      total: matches.length,
      page,
      take,
      pages: Math.max(1, Math.ceil(matches.length / take)),
      searchWindow: candidates.length === TEXT_SEARCH_WINDOW ? TEXT_SEARCH_WINDOW : null
    };
  }

  const [items, total] = await Promise.all([
    prisma.logEvent.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * take, take }),
    prisma.logEvent.count({ where })
  ]);
  return { items: items.map(readable), total, page, take, pages: Math.max(1, Math.ceil(total / take)) };
});

app.get('/api/guilds/:guildId/stats', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId);
  if (!session) return;
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const [last24h, today, snapshots, deliveryIssues, groups, lastEvent] = await Promise.all([
    prisma.logEvent.count({ where: { guildId, createdAt: { gte: since } } }),
    prisma.logEvent.count({ where: { guildId, createdAt: { gte: todayStart } } }),
    prisma.messageSnapshot.count({ where: { guildId } }),
    prisma.logEvent.count({ where: { guildId, createdAt: { gte: since }, dispatchState: { in: ['FAILED', 'QUEUE_ERROR', 'CHANNEL_UNAVAILABLE', 'GUILD_UNAVAILABLE'] } } }),
    prisma.logEvent.groupBy({ by: ['eventKey'], where: { guildId, createdAt: { gte: since } }, _count: { _all: true } }),
    prisma.logEvent.findFirst({ where: { guildId }, orderBy: { createdAt: 'desc' } })
  ]);
  return { last24h, today, snapshots, deliveryIssues, groups: groups.map((g) => ({ eventKey: g.eventKey, count: g._count._all })).sort((a, b) => b.count - a.count).slice(0, 12), lastEventAt: lastEvent?.createdAt ?? null };
});

app.get('/api/guilds/:guildId/panel-audit', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId, 'ADMIN');
  if (!session) return;
  const rows = await prisma.panelAudit.findMany({ where: { guildId }, orderBy: { createdAt: 'desc' }, take: 200 });
  return rows.map((row) => ({ ...row, details: unprotectJson(row.details) }));
});

app.get('/api/guilds/:guildId/access-bindings', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId, 'ADMIN');
  if (!session) return;
  return prisma.panelRoleBinding.findMany({ where: { guildId }, orderBy: { createdAt: 'asc' } });
});

app.put('/api/guilds/:guildId/access-bindings/:roleId', async (request, reply) => {
  const { guildId, roleId } = request.params as { guildId: string; roleId: string };
  const session = await requireGuild(request, reply, guildId, 'ADMIN');
  if (!session) return;
  const parsed = z.object({ accessLevel: z.enum(['VIEWER', 'MODERATOR', 'ADMIN']) }).safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY' });
  if (roleId === guildId) return reply.code(400).send({ error: 'EVERYONE_ROLE_NOT_ALLOWED' });
  const { limits } = await guildTier(guildId);
  const others = await prisma.panelRoleBinding.count({ where: { guildId, discordRoleId: { not: roleId } } });
  if (others >= limits.roleBindings) return reply.code(403).send({ error: 'PLAN_LIMIT', limit: 'roleBindings', max: limits.roleBindings });
  if (!(await ensureGuildReferences(request, reply, guildId, { roleIds: [roleId] }))) return;
  const binding = await prisma.panelRoleBinding.upsert({
    where: { guildId_discordRoleId: { guildId, discordRoleId: roleId } },
    update: { accessLevel: parsed.data.accessLevel },
    create: { guildId, discordRoleId: roleId, accessLevel: parsed.data.accessLevel }
  });
  await panelAudit(request, session, guildId, 'access_binding.update', { roleId, accessLevel: parsed.data.accessLevel });
  return binding;
});

app.delete('/api/guilds/:guildId/access-bindings/:roleId', async (request, reply) => {
  const { guildId, roleId } = request.params as { guildId: string; roleId: string };
  const session = await requireGuild(request, reply, guildId, 'ADMIN');
  if (!session) return;
  await prisma.panelRoleBinding.deleteMany({ where: { guildId, discordRoleId: roleId } });
  await panelAudit(request, session, guildId, 'access_binding.delete', { roleId });
  return { ok: true };
});

app.delete('/api/guilds/:guildId/privacy/user/:userId', async (request, reply) => {
  const { guildId, userId } = request.params as { guildId: string; userId: string };
  const session = await requireGuild(request, reply, guildId, 'ADMIN');
  if (!session) return;
  const [snapshots, events] = await prisma.$transaction([
    prisma.messageSnapshot.deleteMany({ where: { guildId, authorId: userId } }),
    prisma.logEvent.deleteMany({ where: { guildId, OR: [{ actorId: userId }, { targetId: userId }] } })
  ]);
  await panelAudit(request, session, guildId, 'privacy.user_delete', { userId, snapshots: snapshots.count, events: events.count });
  return { ok: true, deletedSnapshots: snapshots.count, deletedEvents: events.count };
});

app.get('/api/guilds/:guildId/export', async (request, reply) => {
  const { guildId } = request.params as { guildId: string };
  const session = await requireGuild(request, reply, guildId, 'MODERATOR');
  if (!session) return;
  const query = z.object({
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    eventKey: z.string().max(100).refine((value) => EVENT_CATALOG.some((event) => event.key === value)).optional()
  }).safeParse(request.query);
  if (!query.success) return reply.code(400).send({ error: 'INVALID_QUERY' });

  const where = {
    guildId,
    ...(query.data.eventKey ? { eventKey: query.data.eventKey } : {}),
    ...((query.data.from || query.data.to) ? { createdAt: { ...(query.data.from ? { gte: query.data.from } : {}), ...(query.data.to ? { lte: query.data.to } : {}) } } : {})
  };
  const limit = (await guildTier(guildId)).limits.exportEvents;
  const total = Math.min(await prisma.logEvent.count({ where }), limit);
  await panelAudit(request, session, guildId, 'events.export', { count: total, filters: query.data });

  // Keyset pagination keeps memory flat regardless of the export size.
  async function* pages() {
    const pageSize = 1000;
    let cursor: string | undefined;
    let sent = 0;
    while (sent < limit) {
      const page = await prisma.logEvent.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: Math.min(pageSize, limit - sent),
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
      });
      if (!page.length) return;
      sent += page.length;
      cursor = page[page.length - 1]!.id;
      yield page;
      if (page.length < pageSize) return;
    }
  }

  const decrypt = (event: { details: unknown }) => {
    try {
      return unprotectJson(event.details);
    } catch {
      return { error: 'DETAILS_UNREADABLE' };
    }
  };

  reply.header('Content-Type', 'application/json; charset=utf-8');
  reply.header('Content-Disposition', `attachment; filename="discord-audit-${guildId}-${new Date().toISOString().slice(0, 10)}.json"`);
  return reply.send(Readable.from(exportJsonChunks(
    { exportedAt: new Date().toISOString(), guildId },
    pages(),
    (event) => ({ ...event, summary: safeDecrypt(event.summary), details: decrypt(event) })
  )));
});

await registerPlanRoutes(app);
await registerLinkedRoleRoutes(app, configuredSkus);
await registerMonitoringRoutes(app, apiLogs);
await registerAlertRoutes(app);
startMonitoring(app.log);
startAlerting(app.log);

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'Shutting down');
  setTimeout(() => process.exit(1), 8_000).unref();
  await app.close().catch(() => null);
  await prisma.$disconnect().catch(() => null);
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: config.port, host: '0.0.0.0' });
