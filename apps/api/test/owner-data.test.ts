import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OWNER_FALLBACK } from '@sentinel/shared';
import { OWNER_DATA_MAX_BYTES, fetchOwnerData, parseOwnerData } from '../src/owner-data.ts';

const complete = {
  schemaVersion: 1,
  updatedAt: '2026-12-10',
  brand: { name: 'Haxurus', website: 'https://haxurus.com', contactEmail: 'hello@example.com', discord: 'haxurus', github: 'https://github.com/haxurus' },
  owner: {
    legalName: 'Mario Rossi',
    email: 'mario@example.com',
    pec: 'mario@pec.example.it',
    address: { street: 'Via Roma 1', postalCode: '20100', city: 'Milano', province: 'MI', country: 'Italia' }
  },
  tax: { vatNumber: '12345678901', regime: 'Forfettario', rea: 'MI-123456', invoiceNote: null },
  privacy: { controller: 'owner', email: 'privacy@example.com' }
};

test('a complete file is used as is and dates the legal pages', () => {
  const data = parseOwnerData(complete)!;
  assert.equal(data.owner.legalName, 'Mario Rossi');
  assert.equal(data.owner.address?.city, 'Milano');
  assert.equal(data.tax.vatNumber, '12345678901');
  assert.equal(data.privacy.email, 'privacy@example.com');
  assert.equal(data.brand.contactEmail, 'hello@example.com');
  assert.equal(data.legalChangedAt, '2026-12-10');
});

test('null, empty and missing fields stay null; required names fall back', () => {
  const data = parseOwnerData({
    schemaVersion: 1,
    updatedAt: '2026-12-10',
    brand: { name: null, website: null, contactEmail: '', discord: null },
    owner: { legalName: null, email: null, pec: null, address: null },
    tax: { vatNumber: null, regime: null, rea: null, invoiceNote: null },
    privacy: { controller: 'owner', email: null }
  })!;
  assert.equal(data.brand.name, OWNER_FALLBACK.brand.name);
  assert.equal(data.brand.contactEmail, null);
  assert.equal(data.brand.github, null);
  assert.equal(data.owner.legalName, OWNER_FALLBACK.owner.legalName);
  assert.equal(data.owner.address, null);
  assert.equal(data.tax.vatNumber, null);
  assert.equal(data.privacy.email, OWNER_FALLBACK.privacy.email);
  // Same legal data as the site already shows: the legal pages keep their date.
  assert.equal(data.legalChangedAt, null);
});

test('malformed files are rejected', () => {
  assert.equal(parseOwnerData(null), null);
  assert.equal(parseOwnerData('x'), null);
  assert.equal(parseOwnerData({ ...complete, schemaVersion: 2 }), null);
  assert.equal(parseOwnerData({ ...complete, brand: undefined }), null);
  assert.equal(parseOwnerData({ ...complete, privacy: { controller: 'owner', email: 'not-an-email' } }), null);
  assert.equal(parseOwnerData({ ...complete, owner: { ...complete.owner, legalName: 'x'.repeat(201) } }), null);
  assert.equal(parseOwnerData({ ...complete, owner: { ...complete.owner, legalName: 'Mario\nRossi' } }), null);
  assert.equal(parseOwnerData({ ...complete, brand: { ...complete.brand, website: 'javascript:alert(1)' } }), null);
  assert.equal(parseOwnerData({ ...complete, owner: { ...complete.owner, address: { city: 'Milano' } } }), null);
});

test('download: invalid JSON, HTTP errors and oversized files fail', async () => {
  const serve = (body: string, status = 200) => (async () => new Response(body, { status })) as typeof fetch;
  assert.equal((await fetchOwnerData('https://example.com/piva.json', serve(JSON.stringify(complete)))).owner.legalName, 'Mario Rossi');
  await assert.rejects(fetchOwnerData('https://example.com/piva.json', serve('{not json')));
  await assert.rejects(fetchOwnerData('https://example.com/piva.json', serve('<html>', 404)), /HTTP 404/);
  const huge = JSON.stringify({ ...complete, padding: 'x'.repeat(OWNER_DATA_MAX_BYTES) });
  await assert.rejects(fetchOwnerData('https://example.com/piva.json', serve(huge)), /too large/);
});
