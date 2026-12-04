const { it } = require('node:test');
const assert = require('node:assert/strict');
const client = require('../src/services/linkedHelperClient');
const loadService = require('./helpers/loadService.cjs');

it('Linked Helper rejects unsafe webhook destinations and profile URLs', () => {
  for (const url of [
    'http://linkedhelper.com/a',
    'https://localhost/a',
    'https://linkedhelper.com.evil.test/a',
    'https://user@linkedhelper.com/a',
    'https://linkedhelper.com:8443/a',
  ]) {
    assert.throws(() => client.validateWebhook(url));
  }
  for (const url of [
    'https://linkedin.com.evil.test/in/person',
    'https://linkedin.com/company/test',
    'http://linkedin.com:8080/in/person',
    'ftp://linkedin.com/in/person',
  ]) {
    assert.throws(() => client.profileUrl(url));
  }
  assert.equal(
    client.validateWebhook('https://webhooks.us1.cdb.linkedhelper.io/webhooks/handle?token=test'),
    'https://webhooks.us1.cdb.linkedhelper.io/webhooks/handle?token=test'
  );
  // Stored lead data mostly uses http:// links; they are upgraded, never sent as http.
  assert.equal(
    client.profileUrl('http://www.linkedin.com/in/person'),
    'https://www.linkedin.com/in/person/'
  );
  assert.equal(
    client.profileUrl('https://linkedin.com/in/person/?tracking=1'),
    'https://www.linkedin.com/in/person/'
  );
  assert.equal(
    client.profileUrl(
      'https://www.linkedin.com/sales/lead/ACwAAAZXyZABcD1234567890abcdef,NAME_SEARCH,abcd1234?trk=1'
    ),
    'https://www.linkedin.com/sales/lead/ACwAAAZXyZABcD1234567890abcdef,NAME_SEARCH,abcd1234'
  );
});
it('Linked Helper supports configurable LINKED_HELPER_ALLOWED_HOSTS while blocking unsafe hosts', () => {
  const before = process.env.LINKED_HELPER_ALLOWED_HOSTS;
  process.env.LINKED_HELPER_ALLOWED_HOSTS = 'linkedhelper.com, lh2.io, localhost, 127.0.0.1';
  try {
    assert.equal(
      client.validateWebhook('https://hooks.lh2.io/secret'),
      'https://hooks.lh2.io/secret'
    );
    assert.throws(() => client.validateWebhook('https://localhost/secret'));
    assert.throws(() => client.validateWebhook('https://127.0.0.1/secret'));
    assert.throws(() => client.validateWebhook('https://lh2.io.evil.test/secret'));
  } finally {
    if (before === undefined) delete process.env.LINKED_HELPER_ALLOWED_HOSTS;
    else process.env.LINKED_HELPER_ALLOWED_HOSTS = before;
  }
});
it('Linked Helper encrypts credentials and detects tampering', () => {
  const before = process.env.LINKED_HELPER_ENCRYPTION_KEY;
  process.env.LINKED_HELPER_ENCRYPTION_KEY = 'ab'.repeat(32);
  try {
    const ciphertext = client.encrypt('secret-webhook');
    assert.equal(ciphertext.includes('secret-webhook'), false);
    assert.equal(client.decrypt(ciphertext), 'secret-webhook');
    const parts = ciphertext.split('.');
    parts[2] = Buffer.from('tampered').toString('base64');
    assert.throws(() => client.decrypt(parts.join('.')));
  } finally {
    if (before === undefined) delete process.env.LINKED_HELPER_ENCRYPTION_KEY;
    else process.env.LINKED_HELPER_ENCRYPTION_KEY = before;
  }
});
it('Linked Helper sends documented payload and treats acceptance separately from delivery', async () => {
  const result = await client.enroll(
    'https://hooks.linkedhelper.com/test',
    'https://www.linkedin.com/in/test/',
    'Hello',
    async (url, options) => {
      assert.equal(options.redirect, 'error');
      assert.deepEqual(JSON.parse(options.body), {
        payload: {
          people: [
            {
              externalId: 'https://www.linkedin.com/in/test/',
              customFields: [
                { key: 'cs_source', value: 'lead-gen' },
                { key: 'cs_message', value: 'Hello' },
              ],
            },
          ],
        },
      });
      return { ok: true, status: 202 };
    }
  );
  assert.deepEqual(result, { status: 'accepted', http_status: 202 });
});
it('Linked Helper never retries network errors or server failures', async () => {
  let calls = 0;
  const result = await client.enroll(
    'https://hooks.linkedhelper.com/test',
    'profile',
    null,
    async () => {
      calls++;
      throw new Error('private-url');
    }
  );
  assert.equal(calls, 1);
  assert.deepEqual(result, { status: 'uncertain', http_status: null });
  for (const [status, expected] of [
    [400, 'rejected'],
    [408, 'uncertain'],
    [500, 'uncertain'],
  ]) {
    const outcome = await client.enroll(
      'https://hooks.linkedhelper.com/test',
      'profile',
      null,
      async () => ({ ok: false, status })
    );
    assert.equal(outcome.status, expected);
  }
  const rateLimited = await client.enroll(
    'https://hooks.linkedhelper.com/test',
    'profile',
    null,
    async () => ({
      ok: false,
      status: 429,
      headers: { get: (h) => (h === 'retry-after' ? '45' : null) },
    })
  );
  assert.deepEqual(rateLimited, {
    status: 'rejected',
    http_status: 429,
    rate_limited: true,
    retry_after_seconds: 45,
  });
});
function serviceStub({
  duplicate = false,
  ownerMissing = false,
  updateFails = false,
  mixed = false,
  twoValid = false,
  reclaimable = false,
  enrollOutcome = null,
  mailTemplate = 'Subject: Quick idea\n\nHi Jane,\n\nEmail body.\n\nBest,\n[Your Name]',
} = {}) {
  let retryAvailable = reclaimable;
  const sent = [];
  let sends = 0;
  let claims = 0;
  const database = {
    from(table) {
      let operation = 'read';
      const filters = {};
      const q = {
        select() {
          return q;
        },
        eq(name, value) {
          filters[name] = value;
          return q;
        },
        in() {
          return q;
        },
        insert() {
          operation = 'insert';
          return q;
        },
        update(fields) {
          operation = fields.status === 'submitting' ? 'retry' : 'update';
          return q;
        },
        single() {
          return q;
        },
        maybeSingle() {
          return q;
        },
        then(resolve, reject) {
          let value;
          if (table === 'campaigns')
            value = { data: ownerMissing ? null : { id: 'c', sender_display_name: 'Sam' } };
          if (table === 'users') value = { data: { name: 'Account Owner' } };
          if (table === 'linked_helper_campaigns')
            value = { data: { webhook_encrypted: 'encrypted' } };
          if (table === 'campaign_leads')
            value = {
              data: [
                { id: 'lead', lead_data_id: '42', mail_template: mailTemplate },
                ...(mixed ? [{ id: 'bad', lead_data_id: '43', mail_template: mailTemplate }] : []),
                ...(twoValid
                  ? [{ id: 'lead2', lead_data_id: '44', mail_template: mailTemplate }]
                  : []),
              ],
            };
          if (table === 'leads_data')
            value = {
              data: [
                { id: '42', linkedin: 'https://linkedin.com/in/test/' },
                ...(twoValid ? [{ id: '44', linkedin: 'https://linkedin.com/in/test-two/' }] : []),
              ],
            };
          if (table === 'linked_helper_enrollments' && operation === 'insert') {
            claims++;
            value = duplicate ? { error: { code: '23505' } } : { data: { id: 'claim' } };
          }
          if (table === 'linked_helper_enrollments' && operation === 'retry') {
            assert.equal(filters.status, 'rejected');
            assert.equal(filters.user_id, 'u');
            assert.equal(filters.campaign_id, 'c');
            value = { data: retryAvailable ? { id: 'retry-claim' } : null };
            retryAvailable = false;
          }
          if (table === 'linked_helper_enrollments' && operation === 'update')
            value = updateFails ? { error: { code: 'storage' } } : {};
          return Promise.resolve(value).then(resolve, reject);
        },
      };
      return q;
    },
  };
  const service = loadService('src/services/linkedHelperService.js', {
    '../config/supabase': database,
    './linkedHelperClient': {
      ...client,
      decrypt: () => 'https://hooks.linkedhelper.com/test',
      enroll: async (webhook, profile, message) => {
        sends++;
        sent.push(message);
        return enrollOutcome || { status: 'accepted', http_status: 200 };
      },
    },
  });
  return { service, sends: () => sends, claims: () => claims, sent: () => sent };
}
it('Linked Helper ownership denial prevents claims and external requests', async () => {
  const stub = serviceStub({ ownerMissing: true });
  await assert.rejects(
    stub.service.enrollLeads('u', 'c', [{ campaign_lead_id: 'lead' }]),
    /not found/
  );
  assert.equal(stub.claims(), 0);
  assert.equal(stub.sends(), 0);
});
it('Linked Helper durable duplicate claim prevents a second provider call', async () => {
  const stub = serviceStub({ duplicate: true });
  const result = await stub.service.enrollLeads('u', 'c', [{ campaign_lead_id: 'lead' }]);
  assert.equal(result.results[0].status, 'already_submitted');
  assert.equal(stub.sends(), 0);
});
it('Linked Helper validates all requested lead ownership before contacting provider', async () => {
  const stub = serviceStub();
  await assert.rejects(
    stub.service.enrollLeads('u', 'c', [{ campaign_lead_id: 'foreign' }]),
    /not found/
  );
  assert.equal(stub.claims(), 0);
  assert.equal(stub.sends(), 0);
});
it('Linked Helper keeps a durable claim and returns uncertain when status persistence fails', async () => {
  const stub = serviceStub({ updateFails: true });
  const response = await stub.service.enrollLeads('u', 'c', [{ campaign_lead_id: 'lead' }]);
  assert.equal(response.results[0].status, 'uncertain');
  assert.equal(stub.claims(), 1);
  assert.equal(stub.sends(), 1);
});
it('Linked Helper stops batch on HTTP 429 without claiming remaining leads', async () => {
  const stub = serviceStub({
    twoValid: true,
    enrollOutcome: {
      status: 'rejected',
      http_status: 429,
      rate_limited: true,
      retry_after_seconds: 30,
    },
  });
  const response = await stub.service.enrollLeads('u', 'c', [
    { campaign_lead_id: 'lead' },
    { campaign_lead_id: 'lead2' },
  ]);
  assert.equal(stub.claims(), 1);
  assert.equal(stub.sends(), 1);
  assert.equal(response.results[0].status, 'rate_limited');
  assert.equal(response.results[0].retry_after_seconds, 30);
  assert.equal(response.results[1].status, 'rate_limited');
  assert.equal(response.results[1].retry_after_seconds, 30);
});
it('Linked Helper successful enrollment returns enrollment status without modifying email state', async () => {
  const stub = serviceStub();
  const result = await stub.service.enrollLeads('u', 'c', [
    { campaign_lead_id: 'lead', message: 'Hello' },
  ]);
  assert.deepEqual(result, {
    results: [{ campaign_lead_id: 'lead', status: 'accepted', http_status: 200 }],
  });
  assert.equal(stub.claims(), 1);
  assert.equal(stub.sends(), 1);
});
it('Linked Helper rejects a batch with unknown leads before any durable claims', async () => {
  const stub = serviceStub();
  await assert.rejects(
    stub.service.enrollLeads('u', 'c', [
      { campaign_lead_id: 'lead' },
      { campaign_lead_id: 'foreign' },
    ]),
    /not found/
  );
  assert.equal(stub.claims(), 0);
  assert.equal(stub.sends(), 0);
});
it('Linked Helper invalid profile does not block valid leads in the same batch', async () => {
  const stub = serviceStub({ mixed: true });
  const response = await stub.service.enrollLeads('u', 'c', [
    { campaign_lead_id: 'bad' },
    { campaign_lead_id: 'lead' },
  ]);
  assert.equal(response.results[0].status, 'invalid');
  assert.equal(response.results[1].status, 'accepted');
  assert.equal(stub.claims(), 1);
  assert.equal(stub.sends(), 1);
});
it('Linked Helper explicit rejected retry atomically takes the rejected claim only once', async () => {
  const stub = serviceStub({ duplicate: true, reclaimable: true });
  const input = [{ campaign_lead_id: 'lead', retry_rejected: true }];
  const first = await stub.service.enrollLeads('u', 'c', input);
  const second = await stub.service.enrollLeads('u', 'c', input);
  assert.equal(first.results[0].status, 'accepted');
  assert.equal(second.results[0].status, 'already_submitted');
  assert.equal(stub.sends(), 1);
});
it('Linked Helper explicit retry cannot take accepted or uncertain claims', async () => {
  const stub = serviceStub({ duplicate: true });
  const response = await stub.service.enrollLeads('u', 'c', [
    { campaign_lead_id: 'lead', retry_rejected: true },
  ]);
  assert.equal(response.results[0].status, 'already_submitted');
  assert.equal(stub.sends(), 0);
});
it('Linked Helper rejection is never retried without an explicit flag', async () => {
  const stub = serviceStub({ duplicate: true, reclaimable: true });
  const response = await stub.service.enrollLeads('u', 'c', [{ campaign_lead_id: 'lead' }]);
  assert.equal(response.results[0].status, 'already_submitted');
  assert.equal(stub.sends(), 0);
});
it('Linked Helper Settings summary counts only the authenticated user configuration and stays unverified', async () => {
  const service = loadService('src/services/linkedHelperService.js', {
    '../config/supabase': {
      from(table) {
        assert.equal(table, 'linked_helper_campaigns');
        return {
          select(columns, options) {
            assert.equal(columns, 'campaign_id');
            assert.deepEqual(options, { count: 'exact', head: true });
            return {
              eq(field, value) {
                assert.equal(field, 'user_id');
                assert.equal(value, 'owner');
                return Promise.resolve({ count: 2 });
              },
            };
          },
        };
      },
    },
  });
  assert.deepEqual(await service.connectionSummary('owner'), {
    configured_campaigns: 2,
    workflow_status: 'unverified',
  });
});
it('Linked Helper never submits the same profile twice within one explicit retry batch', async () => {
  const stub = serviceStub();
  const input = { campaign_lead_id: 'lead', retry_rejected: true };
  const response = await stub.service.enrollLeads('u', 'c', [input, input]);
  assert.equal(stub.sends(), 1);
  assert.equal(response.results[1].status, 'already_submitted');
});
it('Linked Helper leadStatuses returns per-lead status and cross-campaign enrollment flag', async () => {
  const database = {
    from(table) {
      let inField = null;
      const q = {
        select() {
          return q;
        },
        eq() {
          return q;
        },
        in(field) {
          inField = field;
          return q;
        },
        single() {
          return q;
        },
        then(resolve, reject) {
          let value;
          if (table === 'campaigns') value = { data: { id: 'c' } };
          if (table === 'campaign_leads') {
            value = {
              data: [
                { id: 'lead-1', lead_data_id: '42' },
                { id: 'lead-2', lead_data_id: '43' },
              ],
            };
          }
          if (table === 'leads_data') {
            value = {
              data: [
                { id: '42', linkedin: 'https://linkedin.com/in/alice/' },
                { id: '43', linkedin: 'https://linkedin.com/in/bob/' },
              ],
            };
          }
          if (table === 'linked_helper_enrollments' && inField === 'campaign_lead_id') {
            value = {
              data: [
                {
                  campaign_id: 'c',
                  campaign_lead_id: 'lead-1',
                  profile_url: 'https://www.linkedin.com/in/alice/',
                  status: 'rejected',
                  http_status: 400,
                },
              ],
            };
          }
          if (table === 'linked_helper_enrollments' && inField === 'profile_url') {
            value = {
              data: [
                {
                  campaign_id: 'c',
                  campaign_lead_id: 'lead-1',
                  profile_url: 'https://www.linkedin.com/in/alice/',
                  status: 'rejected',
                  http_status: 400,
                },
                {
                  campaign_id: 'other-campaign',
                  campaign_lead_id: 'other-lead',
                  profile_url: 'https://www.linkedin.com/in/bob/',
                  status: 'accepted',
                  http_status: 200,
                },
              ],
            };
          }
          return Promise.resolve(value).then(resolve, reject);
        },
      };
      return q;
    },
  };
  const service = loadService('src/services/linkedHelperService.js', {
    '../config/supabase': database,
    './linkedHelperClient': client,
  });
  const result = await service.leadStatuses('u', 'c', ['lead-1', 'lead-2']);
  assert.deepEqual(result, {
    statuses: {
      'lead-1': { status: 'rejected', http_status: 400, enrolled_in_other_campaign: false },
      'lead-2': { status: null, http_status: null, enrolled_in_other_campaign: true },
    },
  });
});
it('Linked Helper sends the lead email body as the message when none is written', async () => {
  const stub = serviceStub();
  const result = await stub.service.enrollLeads('u', 'c', [{ campaign_lead_id: 'lead' }]);
  assert.equal(result.results[0].status, 'accepted');
  // Same format as the outgoing email: subject line dropped, sender placeholder resolved, and
  // no duplicate signature because the body already ends with the sender name.
  assert.deepEqual(stub.sent(), ['Hi Jane,\n\nEmail body.\n\nBest,\nSam']);
});
it('Linked Helper prefers a written message over the lead email body', async () => {
  const stub = serviceStub();
  await stub.service.enrollLeads('u', 'c', [{ campaign_lead_id: 'lead', message: ' Custom hi ' }]);
  assert.deepEqual(stub.sent(), ['Custom hi']);
});
it('Linked Helper skips a lead with no message and no email without claiming or sending', async () => {
  const stub = serviceStub({ mailTemplate: null });
  const result = await stub.service.enrollLeads('u', 'c', [{ campaign_lead_id: 'lead' }]);
  assert.equal(result.results[0].status, 'missing_message');
  assert.equal(stub.claims(), 0);
  assert.equal(stub.sends(), 0);
});
it('Linked Helper message from email handles missing subject, blank input and length cap', () => {
  assert.equal(client.messageFromMailTemplate('Just a body'), 'Just a body');
  // The email signature block is appended exactly as the mailer does.
  assert.equal(
    client.messageFromMailTemplate('Subject: Hi\n\nHi Jane,\n\nBody.', {
      sender_display_name: 'Sam',
      sender_address: '1 Main St',
      sender_phone: '+15550001111',
    }),
    'Hi Jane,\n\nBody.\n\n--\nSam\n1 Main St\n+15550001111'
  );
  assert.equal(client.messageFromMailTemplate('Subject: Only a subject'), '');
  assert.equal(client.messageFromMailTemplate('   '), '');
  assert.equal(client.messageFromMailTemplate(null), '');
  assert.equal(client.messageFromMailTemplate(`Subject: x\n\n${'a'.repeat(9000)}`).length, 8000);
});
