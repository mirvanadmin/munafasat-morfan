import test from 'node:test';
import assert from 'node:assert/strict';
import { createCustomerAuth } from '../customer-auth.js';

test('production authentication requires a fixed public base URL', () => {
  assert.throws(
    () => createCustomerAuth({
      pool: {},
      env: {
        NODE_ENV: 'production',
        BETTER_AUTH_SECRET: 'a-secret-value-with-more-than-thirty-two-characters'
      }
    }),
    /BETTER_AUTH_URL must be configured explicitly/
  );
});

test('authentication rejects missing or short secrets', () => {
  assert.throws(
    () => createCustomerAuth({ pool: {}, env: { NODE_ENV: 'test', BETTER_AUTH_SECRET: 'short' } }),
    /BETTER_AUTH_SECRET must contain at least 32 characters/
  );
});

test('Better Auth verification and password-reset callbacks use the configured mail transport', async () => {
  const sent = [];
  const mailer = {
    isConfigured: true,
    async send(message) { sent.push(message); }
  };
  const auth = createCustomerAuth({
    pool: {},
    emailTransport: mailer,
    env: {
      NODE_ENV: 'test',
      BETTER_AUTH_SECRET: 'a-secret-value-with-more-than-thirty-two-characters'
    }
  });

  await auth.options.emailVerification.sendVerificationEmail({
    user: { email: 'customer@example.test', name: 'Customer' },
    url: 'https://auth.example.test/verify?token=verification-token'
  });
  await auth.options.emailAndPassword.sendResetPassword({
    user: { email: 'customer@example.test', name: 'Customer' },
    url: 'https://auth.example.test/reset?token=reset-token'
  });

  assert.equal(sent.length, 2);
  assert.equal(sent[0].to, 'customer@example.test');
  assert.match(sent[0].subject, /تأكيد البريد/);
  assert.match(sent[0].text, /https:\/\/auth\.example\.test\/verify/);
  assert.equal(sent[1].to, 'customer@example.test');
  assert.match(sent[1].subject, /إعادة تعيين كلمة المرور/);
  assert.match(sent[1].text, /https:\/\/auth\.example\.test\/reset/);
});

test('production sign-up requires configured Gmail OAuth and explicit activation', () => {
  const secret = 'a-secret-value-with-more-than-thirty-two-characters';
  const base = {
    NODE_ENV: 'production',
    BETTER_AUTH_SECRET: secret,
    BETTER_AUTH_URL: 'https://api.example.test'
  };
  const mailer = { isConfigured: true, async send() {} };

  const closed = createCustomerAuth({ pool: {}, env: base, emailTransport: mailer });
  assert.equal(closed.options.emailAndPassword.disableSignUp, true);

  const opened = createCustomerAuth({
    pool: {},
    emailTransport: mailer,
    env: { ...base, CUSTOMER_SIGNUP_ENABLED: 'true' }
  });
  assert.equal(opened.options.emailAndPassword.disableSignUp, false);

  const unconfigured = createCustomerAuth({
    pool: {},
    emailTransport: { isConfigured: false, async send() {} },
    env: { ...base, CUSTOMER_SIGNUP_ENABLED: 'true' }
  });
  assert.equal(unconfigured.options.emailAndPassword.disableSignUp, true);
});
