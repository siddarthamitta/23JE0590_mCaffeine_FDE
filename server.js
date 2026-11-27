import express from 'express';
import { Pool } from 'pg';

const app = express();
const port = Number(process.env.PORT || 3000);
const healthTimeoutMs = 3000;
const databaseUrl = process.env.DATABASE_URL?.trim();
const pool = databaseUrl
  ? new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: healthTimeoutMs,
    })
  : null;

function logDatabaseError(message, error) {
  console.error(`[${new Date().toISOString()}] ${message}: ${error.message}`);
}

pool?.on('error', (error) => {
  logDatabaseError('Idle database connection error', error);
});

app.get('/', (_req, res) => {
  res.type('text/plain').send('mCaffeine PO API is running\n');
});

app.get('/health', async (_req, res) => {
  res.type('text/plain').set('Cache-Control', 'no-store');
  let timeoutId;

  try {
    if (!pool) {
      throw new Error('DATABASE_URL is missing');
    }

    // The deadline covers both waiting for a pooled connection and querying it.
    const deadline = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error(`Database check timed out after ${healthTimeoutMs} ms`));
      }, healthTimeoutMs);
    });

    await Promise.race([
      deadline,
      pool.query({ text: 'SELECT 1', query_timeout: healthTimeoutMs }),
    ]);

    res.status(200).end('OK\n');
  } catch (error) {
    logDatabaseError('Database health check failed', error);
    res.status(503).end('Service unavailable\n');
  } finally {
    clearTimeout(timeoutId);
  }
});

const server = app.listen(port, '0.0.0.0');

server.on('listening', () => {
  console.log(`Listening on port ${server.address().port}`);
});
