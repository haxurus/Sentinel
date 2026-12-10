/**
 * Owner, contact and tax data. The API reads them from a public JSON file
 * (OWNER_DATA_URL); these values are what the site shows when the file is
 * disabled, missing or invalid.
 */
export type OwnerAddress = { street: string; postalCode: string; city: string; province: string | null; country: string };

export type OwnerData = {
  updatedAt: string | null;
  /** updatedAt, only when owner, tax or privacy data differ from OWNER_FALLBACK: dates the legal pages. */
  legalChangedAt: string | null;
  /** Public identity: footer, contacts, support. */
  brand: { name: string; website: string | null; contactEmail: string | null; discord: string | null; github: string | null };
  /** Legal identity: legal pages only. */
  owner: { legalName: string; email: string | null; pec: string | null; address: OwnerAddress | null };
  tax: { vatNumber: string | null; regime: string | null; rea: string | null; invoiceNote: string | null };
  privacy: { email: string };
};

export const OWNER_FALLBACK: OwnerData = {
  updatedAt: null,
  legalChangedAt: null,
  // Contacts left null fall back to the super console values.
  brand: { name: 'Haxurus', website: null, contactEmail: null, discord: null, github: 'https://github.com/haxurus' },
  owner: { legalName: 'Haxurus', email: null, pec: null, address: null },
  tax: { vatNumber: null, regime: null, rea: null, invoiceNote: null },
  privacy: { email: 'haxurus@icloud.com' }
};
