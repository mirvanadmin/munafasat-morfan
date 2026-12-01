const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

function cleanHeader(value, label) {
  const text = String(value || '');
  if (!text || /[\r\n]/.test(text)) throw new Error(\`Invalid email \${label}\`);
  return text;
}

function base64Url(value) {
  return Buffer.from(value, 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function buildRawMessage({ from, to, subject, text }) {
  const safeFrom = cleanHeader(from, 'sender');
  const safeTo = cleanHeader(to, 'recipient');
  const safeSubject = cleanHeader(subject, 'subject');
  const encodedSubject = \`=?UTF-8?B?\${Buffer.from(safeSubject, 'utf8').toString('base64')}?=\`;
  const body = Buffer.from(String(text), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trim();
  const mime = [
    \`From: MIRVAN TENDERS <\${safeFrom}>\`,
    \`To: \${safeTo}\`,
    \`Subject: \${encodedSubject}\`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body
  ].join('\r\n');
  return base64Url(mime);
}

export function createGmailMailer({ env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const config = {
    clientId: env.GMAIL_OAUTH_CLIENT_ID,
    clientSecret: env.GMAIL_OAUTH_CLIENT_SECRET,
    refreshToken: env.GMAIL_OAUTH_REFRESH_TOKEN,
    from: env.GMAIL_FROM_EMAIL
  };
  const configured = Object.values(config).every(value => typeof value === 'string' && value.trim().length > 0);
  let cachedToken = null;
  let tokenExpiresAt = 0;
  let tokenRequest = null;

  async function getAccessToken() {
    if (!configured) throw new Error('Gmail API email delivery is not configured');
    if (cachedToken && now() < tokenExpiresAt - 60_000) return cachedToken;
    if (tokenRequest) return tokenRequest;

    tokenRequest = (async () => {
      const response = await fetchImpl(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          refresh_token: config.refreshToken,
          grant_type: 'refresh_token'
        })
      });
      if (!response.ok) throw new Error(\`Google OAuth token refresh failed (HTTP \${response.status})\`);
      const data = await response.json();
      if (!data.access_token || !Number.isFinite(Number(data.expires_in))) {
        throw new Error('Google OAuth returned an invalid access token response');
      }
      cachedToken = data.access_token;
      tokenExpiresAt = now() + Number(data.expires_in) * 1000;
      return cachedToken;
    })();

    try {
      return await tokenRequest;
    } finally {
      tokenRequest = null;
    }
  }

  return {
    isConfigured: configured,
    async send({ to, subject, text }) {
      const recipient = cleanHeader(to, 'recipient');
      const token = await getAccessToken();
      const response = await fetchImpl(SEND_URL, {
        method: 'POST',
        headers: {
          authorization: \`Bearer \${token}\`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ raw: buildRawMessage({ from: config.from, to: recipient, subject, text }) })
      });
      if (!response.ok) throw new Error(\`Gmail API message send failed (HTTP \${response.status})\`);
      return response.json();
    }
  };
}
