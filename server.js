import bcrypt from 'bcryptjs';
import { parse as parseCookies } from 'cookie';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';

const app = express();
const port = Number(process.env.PORT || 3000);
const healthTimeoutMs = 3000;
const sessionCookieName = 'po_session';
const sessionAlgorithm = 'HS256';
const sessionLifetimeSeconds = 15 * 60;
const sessionCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/api',
};
const userIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const databaseUrl = process.env.DATABASE_URL?.trim();
const jwtSecret = process.env.JWT_SECRET;
const pool = databaseUrl
  ? new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: healthTimeoutMs,
    })
  : null;

function logError(message, error) {
  console.error(`[${new Date().toISOString()}] ${message}: ${error.message}`);
}

pool?.on('error', (error) => {
  logError('Idle database connection error', error);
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
    logError('Database health check failed', error);
    res.status(503).end('Service unavailable\n');
  } finally {
    clearTimeout(timeoutId);
  }
});

app.post(
  '/api/auth/login',
  express.json({ limit: '4kb' }),
  (error, _req, res, _next) => {
    return res.status(error.status ?? 400).json({ error: 'Invalid login request' });
  },
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = req.body?.password;

    if (!username || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    try {
      if (!pool) {
        throw new Error('DATABASE_URL is missing');
      }
      if (!jwtSecret?.trim()) {
        throw new Error('JWT_SECRET is missing');
      }

      const { rows } = await pool.query(
        'SELECT id, username, password_hash FROM app.users WHERE username = $1',
        [username],
      );
      const user = rows[0];

      if (!user || bcrypt.truncates(password) || !(await bcrypt.compare(password, user.password_hash))) {
        return res.status(401).json({ error: 'Invalid username or password' });
      }

      const token = jwt.sign({}, jwtSecret, {
        algorithm: sessionAlgorithm,
        subject: user.id,
        expiresIn: sessionLifetimeSeconds,
      });

      res.cookie(sessionCookieName, token, {
        ...sessionCookieOptions,
        maxAge: sessionLifetimeSeconds * 1000,
      });
      return res.status(200).json({ username: user.username });
    } catch (error) {
      logError('Login failed', error);
      return res.status(503).json({ error: 'Login unavailable' });
    }
  },
);

app.post('/api/auth/logout', (_req, res) => {
  res.clearCookie(sessionCookieName, sessionCookieOptions);
  return res.status(204).end();
});

app.get('/api/auth/me', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const unauthorized = { error: 'Unauthorized' };
  const token = parseCookies(req.get('cookie') ?? '')[sessionCookieName];

  if (!token || !jwtSecret?.trim()) {
    return res.status(401).json(unauthorized);
  }

  let claims;
  try {
    claims = jwt.verify(token, jwtSecret, { algorithms: [sessionAlgorithm] });
  } catch {
    return res.status(401).json(unauthorized);
  }

  if (!Number.isFinite(claims?.exp) || typeof claims.sub !== 'string' || !userIdPattern.test(claims.sub)) {
    return res.status(401).json(unauthorized);
  }

  try {
    if (!pool) {
      throw new Error('DATABASE_URL is missing');
    }

    const { rows } = await pool.query(
      `SELECT u.username, ARRAY(
         SELECT r.role FROM app.user_roles AS r WHERE r.user_id = u.id ORDER BY r.role
       ) AS roles
       FROM app.users AS u
       WHERE u.id = $1`,
      [claims.sub],
    );
    const user = rows[0];

    if (!user) {
      return res.status(401).json(unauthorized);
    }

    return res.status(200).json(user);
  } catch (error) {
    logError('Session lookup failed', error);
    return res.status(503).json({ error: 'Session lookup unavailable' });
  }
});

const server = app.listen(port, '0.0.0.0');

server.on('listening', () => {
  console.log(`Listening on port ${server.address().port}`);
});
