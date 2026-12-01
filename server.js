import express from 'express';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasValidBearerToken } from './auth.js';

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

export function createApp({ pool, env = process.env } = {}) {
  if (!pool) throw new Error('A database pool is required');
  const app = express();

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
  app.use(express.json({ limit: '256kb', strict: true }));

  function requireAdmin(req, res, next) {
    if (!hasValidBearerToken(req.get('authorization'), env.SOURCE_SYNC_TOKEN)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    next();
  }

  // Customer-owned records remain disabled until a real, verified customer identity
  // provider is integrated. Never fall back to a shared preview-user identity.
  function requireCustomerIdentity(req, res) {
    return res.status(503).json({
      error: 'customer_auth_not_configured',
      message: 'Customer account services are unavailable until secure sign-in is configured.'
    });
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

  // All customer-specific endpoints fail closed until authentication and ownership
  // enforcement are implemented and tested. Public preview remains a separate static site.
  for (const route of [
    '/api/saved-searches', '/api/saved-searches/:id',
    '/api/alerts', '/api/alerts/:id',
    '/api/notifications', '/api/notifications/:id/read',
    '/api/subscription', '/api/subscription/change',
    '/api/services/request', '/api/services/requests'
  ]) {
    app.all(route, requireCustomerIdentity);
  }

  app.use((req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((error, req, res, next) => {
    // Do not expose SQL, connection strings, stack traces, or provider responses.
    console.error('API request failed:', error?.message || 'unknown error');
    if (res.headersSent) return next(error);
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}

export async function initializeDatabase(pool) {
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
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
    await initializeDatabase(pool);
    const app = createApp({ pool });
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
