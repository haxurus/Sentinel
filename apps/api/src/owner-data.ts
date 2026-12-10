import { z } from 'zod';
import { OWNER_FALLBACK, type OwnerData } from '@sentinel/shared';

/**
 * Owner, contact and tax data from a public JSON file shared by all the
 * owner's sites. Only the API fetches it (the web container has no Internet
 * access): validated, cached for an hour, and on any failure the last good
 * copy or OWNER_FALLBACK is served, so the legal pages never break.
 */
export const DEFAULT_OWNER_DATA_URL = 'https://haxurus.com/piva.json';
export const OWNER_DATA_MAX_BYTES = 16 * 1024;
const TIMEOUT_MS = 4_000;
const CACHE_MS = 60 * 60_000;
const RETRY_MS = 10 * 60_000;

// Empty strings and missing keys count as null.
const nullable = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === undefined || (typeof value === 'string' && !value.trim()) ? null : value), schema.nullable());
const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]*$/);
const email = z.string().trim().max(200).pipe(z.email());
const httpsUrl = z.string().trim().max(200).regex(/^https:\/\/[^\s<>"]+$/);

const fileSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: nullable(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
  brand: z.object({
    name: nullable(text(100)),
    website: nullable(httpsUrl),
    contactEmail: nullable(email),
    discord: nullable(text(100)),
    github: nullable(httpsUrl)
  }),
  owner: z.object({
    legalName: nullable(text(200)),
    email: nullable(email),
    pec: nullable(email),
    address: nullable(z.object({
      street: text(200),
      postalCode: text(20),
      city: text(100),
      province: nullable(text(50)),
      country: text(100)
    }))
  }),
  tax: z.object({
    vatNumber: nullable(text(30).regex(/^[A-Z0-9 ]+$/)),
    regime: nullable(text(150)),
    rea: nullable(text(50)),
    invoiceNote: nullable(text(500))
  }),
  privacy: z.object({ controller: z.literal('owner'), email: nullable(email) })
});

/** Validates the file; null when it is unusable. Required names fall back to today's values. */
export function parseOwnerData(raw: unknown): OwnerData | null {
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) return null;
  const file = parsed.data;
  const data: OwnerData = {
    updatedAt: file.updatedAt,
    legalChangedAt: null,
    brand: { ...file.brand, name: file.brand.name ?? OWNER_FALLBACK.brand.name },
    owner: { ...file.owner, legalName: file.owner.legalName ?? OWNER_FALLBACK.owner.legalName },
    tax: file.tax,
    privacy: { email: file.privacy.email ?? OWNER_FALLBACK.privacy.email }
  };
  const legal = (value: OwnerData) => JSON.stringify([value.owner, value.tax, value.privacy]);
  if (legal(data) !== legal(OWNER_FALLBACK)) data.legalChangedAt = data.updatedAt;
  return data;
}

/** Downloads and validates the file, refusing anything over OWNER_DATA_MAX_BYTES. */
export async function fetchOwnerData(url: string, fetchImpl: typeof fetch = fetch): Promise<OwnerData> {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
  if (Number(response.headers.get('content-length') ?? 0) > OWNER_DATA_MAX_BYTES) throw new Error('File too large');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > OWNER_DATA_MAX_BYTES) throw new Error('File too large');
    chunks.push(chunk);
  }
  const data = parseOwnerData(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  if (!data) throw new Error('Invalid owner data file');
  return data;
}

type Log = { warn: (object: object, message: string) => void };

const configuredUrl = () => {
  const value = (process.env.OWNER_DATA_URL ?? DEFAULT_OWNER_DATA_URL).trim();
  return /^https?:\/\//.test(value) ? value : null; // empty disables the file
};

let cache: { data: OwnerData; expires: number } | null = null;
let lastGood: OwnerData | null = null;
let pending: Promise<OwnerData> | null = null;

export async function getOwnerData(log: Log): Promise<OwnerData> {
  const url = configuredUrl();
  if (!url) return OWNER_FALLBACK;
  if (cache && cache.expires > Date.now()) return cache.data;
  pending ??= fetchOwnerData(url)
    .then((data) => {
      lastGood = data;
      cache = { data, expires: Date.now() + CACHE_MS };
      return data;
    })
    .catch((error: unknown) => {
      log.warn({ url, error: error instanceof Error ? error.message : String(error) }, 'Owner data file unavailable, using the last good copy');
      const data = lastGood ?? OWNER_FALLBACK;
      cache = { data, expires: Date.now() + RETRY_MS };
      return data;
    })
    .finally(() => { pending = null; });
  return pending;
}
