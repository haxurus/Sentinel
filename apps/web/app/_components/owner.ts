import { OWNER_FALLBACK, type OwnerData } from '@sentinel/shared';

const apiOrigin = process.env.INTERNAL_API_URL || 'http://api:3001';

/** Server side only. The API fetches and validates the owner data file; on any error the site's own values are used. */
export async function loadOwnerData(): Promise<OwnerData> {
  try {
    const response = await fetch(`${apiOrigin}/api/public/owner`, { next: { revalidate: 3600 }, signal: AbortSignal.timeout(4_000) });
    if (!response.ok) return OWNER_FALLBACK;
    return await response.json() as OwnerData;
  } catch {
    return OWNER_FALLBACK;
  }
}
