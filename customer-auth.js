import { betterAuth } from 'better-auth';
import { createGmailMailer } from './email/gmail-api.js';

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

export function createCustomerAuth({ pool, env = process.env, emailTransport = null } = {}) {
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
  const mailer = emailTransport || createGmailMailer({ env });

  return betterAuth({
    appName: 'MIRVAN TENDERS',
    database: pool,
    secret,
    ...(baseURL ? { baseURL } : {}),
    trustedOrigins,
    emailAndPassword: {
      enabled: true,
      // Production sign-up requires configured Gmail OAuth plus an explicit activation flag.
      disableSignUp: !testMode && !(mailer.isConfigured && env.CUSTOMER_SIGNUP_ENABLED === 'true'),
      requireEmailVerification: !testMode,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) => {
        await mailer.send({
          to: user.email,
          subject: 'إعادة تعيين كلمة المرور - مرفان',
          text: [
            `مرحباً ${user.name || ''}`,
            '',
            'تلقّينا طلباً لإعادة تعيين كلمة المرور لحسابك في مرفان.',
            'استخدم الرابط التالي لإتمام العملية:',
            url,
            '',
            'إذا لم تطلب إعادة التعيين، فتجاهل هذه الرسالة.'
          ].join('\n')
        });
      }
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      sendVerificationEmail: async ({ user, url }) => {
        await mailer.send({
          to: user.email,
          subject: 'تأكيد البريد الإلكتروني - مرفان',
          text: [
            `مرحباً ${user.name || ''}`,
            '',
            'لتأكيد بريدك الإلكتروني وإكمال إنشاء حسابك في مرفان، افتح الرابط التالي:',
            url,
            '',
            'إذا لم تنشئ حساباً في مرفان، فتجاهل هذه الرسالة.'
          ].join('\n')
        });
      }
    },
    advanced: {
      useSecureCookies: !testMode,
      disableCSRFCheck: false,
      disableOriginCheck: false
    }
  });
}
