import { betterAuth } from 'better-auth';

function parseOrigins(value) {
  return String(value || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)
    .map(origin => {
      const parsed = new URL(origin);
      if (!['https:', 'http:'].includes(parsed.protocol)) {
        throw new Error('Customer auth origins must use HTTP or HTTPS');
      }
      return parsed.origin;
    });
}

export function createCustomerAuth({ pool, env = process.env } = {}) {
  if (!pool) throw new Error('A database pool is required for customer authentication');

  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET must contain at least 32 characters');
  }

  const testMode = env.NODE_ENV === 'test';
  if (!testMode && !env.BETTER_AUTH_URL) {
    throw new Error('BETTER_AUTH_URL must be configured explicitly outside tests');
  }
  const baseURL = env.BETTER_AUTH_URL || undefined;
  const trustedOrigins = [...new Set([
    ...parseOrigins(env.CUSTOMER_APP_ORIGINS),
    ...(baseURL ? [new URL(baseURL).origin] : [])
  ])];

  return betterAuth({
    appName: 'MIRVAN TENDERS',
    database: pool,
    secret,
    ...(baseURL ? { baseURL } : {}),
    trustedOrigins,
    emailAndPassword: {
      enabled: true,
      disableSignUp: !testMode,
      requireEmailVerification: !testMode,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      sendResetPassword: async () => {
        throw new Error('Password reset email delivery is not configured');
      }
    },
    emailVerification: {
      sendVerificationEmail: async () => {
        throw new Error('Email verification delivery is not configured');
      }
    },
    advanced: {
      useSecureCookies: !testMode,
      disableCSRFCheck: false,
      disableOriginCheck: false
    }
  });
}
