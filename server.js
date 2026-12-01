import express from 'express';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { toNodeHandler, fromNodeHeaders } from 'better-auth/node';
import { getMigrations } from 'better-auth/db/migration';
import { hasValidBearerToken } from './auth.js';
import { createCustomerAuth } from './customer-auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { Pool } = pg;

const services = [
  { code: 'boq', name: 'استخراج جداول الكميات BOQ' },
  { code: 'docs', name: 'الحصول على وثائق المنافسة' },
  { code: 'technical', name: 'التحليل الفني المتقدم' },
  { code: 'reports', name: 'تقارير سوق مخصصة' },
  { code: 'feasibility', name: 'دراسة جدوى المنافسة' },
  { code: 'offer', name: 'إعداد مسودة العرض الفني' },
  { code: 'enterprise', name: 'تكاملات الشركات' }
];

function configuredOrigins(env) {
  const values = String(env.CUSTOMER_APP_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (env.BETTER_AUTH_URL) values.push(new URL(env.BETTER_AUTH_URL).origin);
  return new Set(values.map(value => new URL(value).origin));
}

export function createApp({ pool, env = process.env, auth = null } = {}) {
  if (!pool) throw new Error('A database pool is required');
  const app = express();
  const allowedOrigins = configuredOrigins(env);

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
    });
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  });

  // Exact-origin CORS only. Credentials are never enabled for wildcard origins.
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin) {
      let normalized;
      try { normalized = new URL(origin).origin; } catch {
        return res.status(403).json({ error: 'origin_not_allowed' });
      }
      if (!allowedOrigins.has(normalized)) return res.status(403).json({ error: 'origin_not_allowed' });
      res.set({
        'Access-Control-Allow-Origin': normalized,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
        'Vary': 'Origin'
      });
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // Better Auth consumes the request body itself; mount it before express.json().
  if (auth) app.all('/api/auth/*', toNodeHandler(auth));
  app.use(express.json({ limit: '256kb', strict: true }));

  function requireAdmin(req, res, next) {
    if (!hasValidBearerToken(req.get('authorization'), env.SOURCE_SYNC_TOKEN)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    next();
  }

  async function requireCustomerIdentity(req, res, next) {
    if (!auth) {
      return res.status(503).json({
        error: 'customer_auth_not_configured',
        message: 'Customer account services are unavailable until secure sign-in is configured.'
      });
    }
    try {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session?.user?.id) return res.status(401).json({ error: 'authentication_required' });
      req.customer = {
        id: String(session.user.id),
        email: session.user.email || null,
        name: session.user.name || null
      };
      next();
    } catch {
      return res.status(401).json({ error: 'authentication_required' });
    }
  }

  // This host is API-only. The customer preview remains on its separate static-site service.
  app.get('/', (req, res) => res.json({ service: 'MIRVAN TENDERS API', status: 'available' }));

  app.get('/api/health', async (req, res) => {
    try {
      await pool.query('select 1');
      res.json({ ok: true, database: 'connected' });
    } catch {
      res.status(503).json({ ok: false, database: 'unavailable' });
    }
  });

  app.get('/api/tenders', async (req, res, next) => {
    try {
      const { q: term = '', activity = '', city = '', status = '' } = req.query;
      const result = await pool.query(
        "select * from tenders where ($1='' or title ilike '%'||$1||'%' or id ilike '%'||$1||'%') and ($2='' or activity=$2) and ($3='' or city=$3) and ($4='' or status=$4) order by publish_date desc nulls last limit 500",
        [String(term).slice(0, 200), String(activity).slice(0, 100), String(city).slice(0, 100), String(status).slice(0, 40)]
      );
      res.json({ items: result.rows, sourceMode: result.rows.some(row => row.source === 'demo') ? 'demo' : 'live' });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/services', (req, res) => res.json(services));

  app.get('/api/customer/me', requireCustomerIdentity, (req, res) => {
    res.json({ id: req.customer.id, email: req.customer.email, name: req.customer.name });
  });

  app.get('/api/admin/sources/status', requireAdmin, (req, res) => {
    res.json({
      furas: { mode: 'scheduled_job_required' },
      etimad: env.ETIMAD_API_BASE ? 'configured_pending_adapter' : 'awaiting_authorized_access'
    });
  });

  app.post('/api/admin/sources/furas/sync', requireAdmin, (req, res) => {
    res.status(409).json({
      error: 'scheduled_sync_only',
      message: 'Run the dedicated sync:furas job; source synchronization is not run inside the web process.'
    });
  });

  app.post('/api/tenders/import', requireAdmin, async (req, res, next) => {
    try {
      const tender = req.body;
      if (!tender?.id || !tender?.title) return res.status(400).json({ error: 'id and title required' });
      const result = await pool.query(
        `insert into tenders
          (id,title,entity,activity,city,estimated_value,publish_date,closing_date,status,source,source_url,raw)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         on conflict(id) do update set
          title=excluded.title, entity=excluded.entity, activity=excluded.activity,
          city=excluded.city, estimated_value=excluded.estimated_value,
          publish_date=excluded.publish_date, closing_date=excluded.closing_date,
          status=excluded.status, source=excluded.source, source_url=excluded.source_url,
          raw=excluded.raw, updated_at=now()
         returning *`,
        [String(tender.id).slice(0, 160), String(tender.title).slice(0, 1000),
          tender.entity ?? null, tender.activity ?? null, tender.city ?? null,
          tender.estimated_value ?? null, tender.publish_date ?? null, tender.closing_date ?? null,
          tender.status || 'open', tender.source || 'manual', tender.source_url ?? null, tender.raw ?? {}]
      );
      await pool.query('insert into audit_events(actor,event_type,details) values($1,$2,$3)',
        ['admin', 'tender_upsert', { id: String(tender.id).slice(0, 160) }]);
      res.json(result.rows[0]);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/status', requireAdmin, async (req, res, next) => {
    try {
      const result = await pool.query(
        'select (select count(*) from tenders)::int tenders, (select count(*) from alert_rules)::int alert_rules, (select count(*) from notifications)::int notifications, (select count(*) from service_requests)::int service_requests'
      );
      res.json({ ...result.rows[0], database: 'connected' });
    } catch (error) {
      next(error);
    }
  });

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function validRecordId(value) {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  // Saved searches: user_id is always taken from the verified session, never the request body.
  app.get('/api/saved-searches', requireCustomerIdentity, async (req, res, next) => {
    try {
      const result = await pool.query(
        'select id, name, filters, created_at from saved_searches where user_id=$1 order by created_at desc limit 100',
        [req.customer.id]
      );
      res.json({ items: result.rows });
    } catch (error) { next(error); }
  });

  app.post('/api/saved-searches', requireCustomerIdentity, async (req, res, next) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const filters = req.body?.filters === undefined ? {} : req.body.filters;
      if (!name || name.length > 120 || !isPlainObject(filters) || JSON.stringify(filters).length > 50000) {
        return res.status(400).json({ error: 'invalid_saved_search' });
      }
      const result = await pool.query(
        'insert into saved_searches(user_id,name,filters) values($1,$2,$3) returning id,name,filters,created_at',
        [req.customer.id, name, filters]
      );
      res.status(201).json(result.rows[0]);
    } catch (error) { next(error); }
  });

  app.delete('/api/saved-searches/:id', requireCustomerIdentity, async (req, res, next) => {
    try {
      const id = validRecordId(req.params.id);
      if (!id) return res.status(400).json({ error: 'invalid_id' });
      const result = await pool.query(
        'delete from saved_searches where id=$1 and user_id=$2 returning id',
        [id, req.customer.id]
      );
      if (!result.rowCount) return res.status(404).json({ error: 'not_found' });
      res.json({ deleted: true });
    } catch (error) { next(error); }
  });

  // Alert channels remain in-app only; external messaging channels are not enabled.
  app.get('/api/alerts', requireCustomerIdentity, async (req, res, next) => {
    try {
      const result = await pool.query(
        'select id,name,filters,channels,enabled,created_at from alert_rules where user_id=$1 order by created_at desc limit 100',
        [req.customer.id]
      );
      res.json({ items: result.rows });
    } catch (error) { next(error); }
  });

  app.post('/api/alerts', requireCustomerIdentity, async (req, res, next) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const filters = req.body?.filters === undefined ? {} : req.body.filters;
      const channels = req.body?.channels === undefined ? ['in_app'] : req.body.channels;
      if (!name || name.length > 120 || !isPlainObject(filters) || JSON.stringify(filters).length > 50000 ||
          !Array.isArray(channels) || channels.length !== 1 || channels[0] !== 'in_app') {
        return res.status(400).json({ error: 'invalid_alert_rule' });
      }
      const result = await pool.query(
        'insert into alert_rules(user_id,name,filters,channels) values($1,$2,$3,$4) returning id,name,filters,channels,enabled,created_at',
        [req.customer.id, name, filters, JSON.stringify(channels)]
      );
      res.status(201).json(result.rows[0]);
    } catch (error) { next(error); }
  });

  app.put('/api/alerts/:id', requireCustomerIdentity, async (req, res, next) => {
    try {
      const id = validRecordId(req.params.id);
      if (!id) return res.status(400).json({ error: 'invalid_id' });
      const name = req.body?.name === undefined ? null : (typeof req.body.name === 'string' ? req.body.name.trim() : '');
      const filters = req.body?.filters === undefined ? null : req.body.filters;
      const channels = req.body?.channels === undefined ? null : req.body.channels;
      const enabled = req.body?.enabled === undefined ? null : req.body.enabled;
      if ((name !== null && (!name || name.length > 120)) ||
          (filters !== null && (!isPlainObject(filters) || JSON.stringify(filters).length > 50000)) ||
          (channels !== null && (!Array.isArray(channels) || channels.length !== 1 || channels[0] !== 'in_app')) ||
          (enabled !== null && typeof enabled !== 'boolean')) {
        return res.status(400).json({ error: 'invalid_alert_rule' });
      }
      const result = await pool.query(
        'update alert_rules set name=coalesce($3,name),filters=coalesce($4,filters),channels=coalesce($5,channels),enabled=coalesce($6,enabled) where id=$1 and user_id=$2 returning id,name,filters,channels,enabled,created_at',
        [id, req.customer.id, name, filters, channels === null ? null : JSON.stringify(channels), enabled]
      );
      if (!result.rowCount) return res.status(404).json({ error: 'not_found' });
      res.json(result.rows[0]);
    } catch (error) { next(error); }
  });

  app.delete('/api/alerts/:id', requireCustomerIdentity, async (req, res, next) => {
    try {
      const id = validRecordId(req.params.id);
      if (!id) return res.status(400).json({ error: 'invalid_id' });
      const result = await pool.query(
        'delete from alert_rules where id=$1 and user_id=$2 returning id',
        [id, req.customer.id]
      );
      if (!result.rowCount) return res.status(404).json({ error: 'not_found' });
      res.json({ deleted: true });
    } catch (error) { next(error); }
  });

  app.get('/api/notifications', requireCustomerIdentity, async (req, res, next) => {
    try {
      const result = await pool.query(
        'select id,tender_id,title,body,event_type,read_at,created_at from notifications where user_id=$1 order by created_at desc limit 100',
        [req.customer.id]
      );
      res.json({ items: result.rows });
    } catch (error) { next(error); }
  });

  app.post('/api/notifications/:id/read', requireCustomerIdentity, async (req, res, next) => {
    try {
      const id = validRecordId(req.params.id);
      if (!id) return res.status(400).json({ error: 'invalid_id' });
      const result = await pool.query(
        'update notifications set read_at=coalesce(read_at,now()) where id=$1 and user_id=$2 returning id,read_at',
        [id, req.customer.id]
      );
      if (!result.rowCount) return res.status(404).json({ error: 'not_found' });
      res.json(result.rows[0]);
    } catch (error) { next(error); }
  });

  app.get('/api/subscription', requireCustomerIdentity, async (req, res, next) => {
    try {
      const result = await pool.query(
        'select id,plan_code,status,started_at,renews_at from subscriptions where user_id=$1 order by started_at desc nulls last,id desc limit 1',
        [req.customer.id]
      );
      res.json({ subscription: result.rows[0] || null });
    } catch (error) { next(error); }
  });

  // Subscription changes stay unavailable until a payment provider is configured.
  app.post('/api/subscription/change', requireCustomerIdentity, (req, res) => {
    res.status(503).json({ error: 'subscription_change_not_configured' });
  });

  app.post('/api/services/request', requireCustomerIdentity, async (req, res, next) => {
    try {
      const serviceCode = typeof req.body?.service_code === 'string' ? req.body.service_code : '';
      const details = req.body?.details === undefined ? {} : req.body.details;
      if (!services.some(service => service.code === serviceCode) || !isPlainObject(details) ||
          JSON.stringify(details).length > 50000) {
        return res.status(400).json({ error: 'invalid_service_request' });
      }
      const result = await pool.query(
        'insert into service_requests(user_id,service_code,details) values($1,$2,$3) returning id,service_code,details,status,created_at',
        [req.customer.id, serviceCode, details]
      );
      res.status(201).json(result.rows[0]);
    } catch (error) { next(error); }
  });

  app.get('/api/services/requests', requireCustomerIdentity, async (req, res, next) => {
    try {
      const result = await pool.query(
        'select id,service_code,details,status,quote_amount,created_at from service_requests where user_id=$1 order by created_at desc limit 100',
        [req.customer.id]
      );
      res.json({ items: result.rows });
    } catch (error) { next(error); }
  });

  app.use((req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((error, req, res, next) => {
    console.error('API request failed:', error?.message || 'unknown error');
    if (res.headersSent) return next(error);
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}

export async function initializeDatabase(pool, auth = null) {
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  if (auth) {
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
  }
}

async function main() {
  const ssl = process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : undefined;
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl,
    max: Number(process.env.DB_POOL_MAX || 5),
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000
  });
  try {
    const auth = createCustomerAuth({ pool, env: process.env });
    await initializeDatabase(pool, auth);
    const app = createApp({ pool, env: process.env, auth });
    const port = Number(process.env.PORT || 3000);
    const server = app.listen(port, '0.0.0.0', () => console.log('MIRVAN TENDERS API listening'));
    const shutdown = async () => {
      server.close(async () => {
        await pool.end();
        process.exit(0);
      });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  } catch (error) {
    console.error('API startup failed:', error?.message || 'unknown error');
    await pool.end();
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
