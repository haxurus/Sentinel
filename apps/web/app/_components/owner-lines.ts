import type { OwnerData } from '@sentinel/shared';
import type { Locale } from '../i18n';

/** VAT number, address and PEC, each only when set: no placeholders. */
export function ownerLegalLines(data: OwnerData, locale: Locale): string[] {
  const { owner, tax } = data;
  const address = owner.address;
  return [
    tax.vatNumber && `${locale === 'it' ? 'P.IVA' : 'VAT number'} ${tax.vatNumber}`,
    address && `${locale === 'it' ? 'Sede' : 'Address'}: ${address.street}, ${address.postalCode} ${address.city}${address.province ? ` (${address.province})` : ''}, ${address.country}`,
    owner.pec && `PEC ${owner.pec}`
  ].filter((line): line is string => Boolean(line));
}
