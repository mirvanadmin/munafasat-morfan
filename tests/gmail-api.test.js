import test from 'node:test';
import assert from 'node:assert/strict';
import { createGmailMailer } from '../email/gmail-api.js';

const configuredEnv = {
  GMAIL_OAUTH_CLIENT_ID: 'test-client-id',
  GMAIL_OAUTH_CLIENT_SECRET: 'test-client-secret',
  GMAIL_OAUTH_REFRESH_TOKEN: 'test-refresh-token',
  GMAIL_FROM_EMAIL: 'mirvan@example.test'
};

test('Gmail transport fails closed when OAuth configuration is incomplete', async () => {
  const mailer = createGmailMailer({ env: {} });
  assert.equal(mailer.isConfigured, false);
  await assert.rejects(
    mailer.send({ to: 'customer@example.test', subject: 'Verify', text: 'Link' }),
    /not configured/
  );
});

test('Gmail transport refreshes an OAuth token and sends a base64url MIME message', async () => {
  const requests = [];
  const mailer = createGmailMailer({
    env: configuredEnv,
    now: () => 1_000_000,
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      if (url.includes('oauth2.googleapis.com')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'access-token', expires_in: 3600 }) };
      }
      return { ok: true, status: 200, json: async () => ({ id: 'gmail-message-id' }) };
    }
  });

  const result = await mailer.send({
    to: 'customer@example.test',
    subject: 'تحقق من بريدك',
    text: 'افتح رابط التحقق'
  });

  assert.equal(mailer.isConfigured, true);
  assert.equal(result.id, 'gmail-message-id');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(requests[1].url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  assert.equal(requests[1].options.headers.authorization, 'Bearer access-token');

  const raw = JSON.parse(requests[1].options.body).raw;
  const mime = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - raw.length % 4) % 4), 'base64').toString('utf8');
  assert.match(mime, /To: customer@example\.test/);
  assert.match(mime, /Subject: =\?UTF-8\?B\?/);
  assert.match(mime, /Content-Transfer-Encoding: base64/);
  assert.match(mime, Buffer.from('افتح رابط التحقق', 'utf8').toString('base64'));
  assert.match(mime, /\r\n\r\n/);
});

test('Gmail transport reuses an unexpired OAuth access token', async () => {
  let tokenCalls = 0;
  let sendCalls = 0;
  const mailer = createGmailMailer({
    env: configuredEnv,
    now: () => 1_000_000,
    fetchImpl: async url => {
      if (url.includes('oauth2.googleapis.com')) {
        tokenCalls += 1;
        return { ok: true, status: 200, json: async () => ({ access_token: 'access-token', expires_in: 3600 }) };
      }
      sendCalls += 1;
      return { ok: true, status: 200, json: async () => ({ id: 'message-id' }) };
    }
  });

  await mailer.send({ to: 'one@example.test', subject: 'One', text: 'One' });
  await mailer.send({ to: 'two@example.test', subject: 'Two', text: 'Two' });
  assert.equal(tokenCalls, 1);
  assert.equal(sendCalls, 2);
});

test('Gmail transport rejects header injection and does not expose OAuth secrets in errors', async () => {
  const mailer = createGmailMailer({
    env: configuredEnv,
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) })
  });
  await assert.rejects(
    mailer.send({ to: 'customer@example.test\r\nBcc: attacker@example.test', subject: 'Verify', text: 'Link' }),
    /Invalid email recipient/
  );
  await assert.rejects(
    mailer.send({ to: 'customer@example.test', subject: 'Verify', text: 'Link' }),
    error => {
      assert.match(error.message, /HTTP 401/);
      assert.doesNotMatch(error.message, /test-client-secret|test-refresh-token/);
      return true;
    }
  );
});
