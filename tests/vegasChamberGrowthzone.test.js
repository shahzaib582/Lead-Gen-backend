const test = require('node:test');
const assert = require('node:assert');

const {
  fetchChamberMembers,
  normalizeChamberMember,
  ChamberApiError,
} = require('../src/services/leadPipeline/growthzone');

const mockFetch = (status, body) => async () => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
});

test('normalizeChamberMember maps core fields to the lead shape', () => {
  const lead = normalizeChamberMember({
    Id: 1234,
    Name: 'Acme Co',
    Email: 'INFO@Acme.com',
    Slug: 'acme-co',
    Status: 2,
    StatusText: 'Active',
    City: 'Las Vegas',
    State: 'NV',
    Latitude: 36.1,
    Longitude: -115.1,
  });
  assert.strictEqual(lead.name, 'Acme Co');
  assert.strictEqual(lead.source, 'vegas_chamber');
  assert.strictEqual(lead.source_ref, '1234');
  assert.strictEqual(lead.slug, 'acme-co');
  assert.strictEqual(lead.email, 'info@acme.com'); // lowercased
  assert.strictEqual(lead.status, 'Active');
  assert.strictEqual(lead.city, 'Las Vegas');
  assert.strictEqual(lead.latitude, 36.1);
});

test('normalizeChamberMember falls back to DisplayName and slug for id', () => {
  const lead = normalizeChamberMember({ DisplayName: 'Beta LLC', Slug: 'beta-llc' });
  assert.strictEqual(lead.name, 'Beta LLC');
  assert.strictEqual(lead.source_ref, 'beta-llc');
  assert.strictEqual(lead.email, null);
});

test('fetchChamberMembers parses a plain array envelope', async () => {
  const { members } = await fetchChamberMembers(
    { customerId: '99', apiKey: 'k', status: 2 },
    mockFetch(200, [{ Id: 1, Name: 'A' }, { Id: 2, Name: 'B' }])
  );
  assert.strictEqual(members.length, 2);
});

test('fetchChamberMembers parses an OData {value:[...]} envelope', async () => {
  const { members } = await fetchChamberMembers(
    { customerId: '99', apiKey: 'k' },
    mockFetch(200, { value: [{ Id: 1, Name: 'A' }] })
  );
  assert.strictEqual(members.length, 1);
  assert.strictEqual(members[0].Name, 'A');
});

test('fetchChamberMembers maps 401 to an authentication error', async () => {
  await assert.rejects(
    () => fetchChamberMembers({ customerId: '99', apiKey: 'bad' }, mockFetch(401, {})),
    (err) => err instanceof ChamberApiError && err.kind === 'authentication'
  );
});

test('fetchChamberMembers maps 429 to a rate_limit error', async () => {
  await assert.rejects(
    () => fetchChamberMembers({ customerId: '99', apiKey: 'k' }, mockFetch(429, {})),
    (err) => err instanceof ChamberApiError && err.kind === 'rate_limit'
  );
});
