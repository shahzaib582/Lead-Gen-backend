// GrowthZone / ChamberMaster / MemberZone member-directory API client.
//
// This is the AUTHORIZED route for Vegas Chamber member data (their robots.txt
// forbids scraping and reserves data-mining rights). Requires an API key issued
// by GrowthZone WebSupport and the association's Customer_ID.
//
//   Base : https://secure2.chambermaster.com/api/associations({Customer_ID})/
//   Auth : header  X-ApiKey: {API_Key}
//   List : GET .../members/?$filter=Status eq 2   (2 = Active)

class ChamberApiError extends Error {
  constructor(kind, status) {
    super(`Chamber API ${kind} error`);
    this.kind = kind;
    this.status = status;
  }
}

const apiBase = () => process.env.CHAMBER_API_BASE || 'https://secure2.chambermaster.com/api';
const associationBase = (customerId) => `${apiBase()}/associations(${customerId})`;

// Fetch one page of members. OData-style paging via $top/$skip; tolerant of the
// several response envelopes GrowthZone deployments return.
async function fetchChamberMembers(
  { customerId, apiKey, status = 2, top = 100, skip = 0 },
  fetchImpl = fetch
) {
  const filter = encodeURIComponent(`Status eq ${status}`);
  const url = `${associationBase(customerId)}/members/?$filter=${filter}&$top=${top}&$skip=${skip}`;

  let response;
  try {
    response = await fetchImpl(url, { headers: { 'X-ApiKey': apiKey, Accept: 'application/json' } });
  } catch {
    throw new ChamberApiError('upstream');
  }
  if (response.status === 401 || response.status === 403) {
    throw new ChamberApiError('authentication', response.status);
  }
  if (response.status === 429) throw new ChamberApiError('rate_limit', response.status);
  if (!response.ok) throw new ChamberApiError('upstream', response.status);

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ChamberApiError('malformed', response.status);
  }

  const members = Array.isArray(payload) ? payload
    : Array.isArray(payload?.value) ? payload.value
    : Array.isArray(payload?.members) ? payload.members
    : Array.isArray(payload?.Members) ? payload.Members
    : [];
  const nextLink = payload?.['@odata.nextLink'] || payload?.nextLink || null;
  return { members, nextLink };
}

const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Map a raw GrowthZone member object into the normalized lead shape.
function normalizeChamberMember(m) {
  const name = text(m?.Name) || text(m?.DisplayName) || text(m?.name) || text(m?.displayName);
  const email = ((text(m?.Email) || text(m?.email) || '').toLowerCase()) || null;
  const id = m?.Id != null ? String(m.Id) : (m?.id != null ? String(m.id) : null);
  const slug = text(m?.Slug) || text(m?.slug);
  return {
    name,
    source: 'vegas_chamber',
    source_ref: id || slug || (name ? name.toLowerCase() : null),
    slug: slug || null,
    email,
    phone: text(m?.Phone) || text(m?.phone) || null,
    website: text(m?.Website) || text(m?.Url) || text(m?.website) || null,
    city: text(m?.City) || text(m?.city) || null,
    state: text(m?.State) || text(m?.state) || null,
    status: text(m?.StatusText) || (m?.Status != null ? String(m.Status) : null),
    level: text(m?.Level) || null,
    latitude: num(m?.Latitude),
    longitude: num(m?.Longitude),
    membership_established: text(m?.MembershipEstablished),
  };
}

module.exports = { fetchChamberMembers, normalizeChamberMember, ChamberApiError, associationBase };
