import pg from 'pg';
import { syncFurasOpportunities } from '../furas-source.js';
import { initializeDatabase } from '../server.js';

const { Pool } = pg;

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const ssl = process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : undefined;
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl,
    max: 2,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 10000
  });

  try {
    await initializeDatabase(pool);
    const result = await syncFurasOpportunities(pool);
    console.log(JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  console.error('Furas scheduled sync failed:', error?.message || 'unknown error');
  process.exitCode = 1;
});
