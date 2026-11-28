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
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

async function requireAuth(req, res, next) {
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

  if (!Number.isFinite(claims?.exp) || typeof claims.sub !== 'string' || !uuidPattern.test(claims.sub)) {
    return res.status(401).json(unauthorized);
  }

  try {
    if (!pool) {
      throw new Error('DATABASE_URL is missing');
    }

    const { rows } = await pool.query(
      `SELECT u.id, u.username, ARRAY(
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

    req.user = user;
  } catch (error) {
    logError('Session lookup failed', error);
    return res.status(503).json({ error: 'Session lookup unavailable' });
  }

  return next();
}

app.get('/api/auth/me', requireAuth, (req, res) => {
  const { username, roles } = req.user;
  return res.status(200).json({ username, roles });
});

function requireCreator(req, res, next) {
  if (!req.user.roles.includes('CREATOR')) {
    return res.status(403).json({ error: 'Creator role required' });
  }
  return next();
}

function normalizeOptionalField(value) {
  return typeof value === 'string' ? value.trim() || null : value ?? null;
}

const poColumns = `id, status, po_number, to_char(po_date, 'YYYY-MM-DD') AS po_date,
  vendor_name, document_total_paise::text AS document_total_paise, created_at`;

const poRouter = express.Router();
poRouter.use(requireAuth, requireCreator);

poRouter.post(
  '/',
  express.json({ limit: '4kb' }),
  (error, _req, res, _next) => {
    return res.status(error.status ?? 400).json({ error: 'Invalid draft request' });
  },
  async (req, res) => {
    if (req.body === undefined && req.get('content-length') !== '0' && req.is('application/json') === false) {
      return res.status(415).json({ error: 'Draft fields must be sent as JSON' });
    }
    if (Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Draft fields must be a JSON object' });
    }

    const body = req.body ?? {};
    const poNumber = normalizeOptionalField(body.po_number);
    const poDate = normalizeOptionalField(body.po_date);
    const vendorName = normalizeOptionalField(body.vendor_name);
    const totalPaise = normalizeOptionalField(body.document_total_paise);

    if ([poNumber, vendorName].some((value) => value !== null && typeof value !== 'string')) {
      return res.status(400).json({ error: 'po_number and vendor_name must be text when supplied' });
    }
    if (poDate !== null && (typeof poDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(poDate))) {
      return res.status(400).json({ error: 'po_date must use YYYY-MM-DD' });
    }
    if (
      totalPaise !== null &&
      !Number.isSafeInteger(totalPaise) &&
      !(typeof totalPaise === 'string' && /^-?\d+$/.test(totalPaise))
    ) {
      return res.status(400).json({ error: 'document_total_paise must be a whole number of paise' });
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO app.purchase_orders (created_by, po_number, po_date, vendor_name, document_total_paise)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING ${poColumns}`,
        [req.user.id, poNumber?.toUpperCase() ?? null, poDate, vendorName, totalPaise],
      );
      return res.status(201).json(rows[0]);
    } catch (error) {
      if (error.code === '23505' && error.constraint === 'purchase_orders_po_number_key') {
        return res.status(409).json({ error: 'PO number already exists' });
      }
      if (error.code?.startsWith('22') || error.constraint === 'purchase_orders_po_number_format') {
        return res.status(400).json({ error: 'Invalid draft fields' });
      }
      logError('Draft creation failed', error);
      return res.status(503).json({ error: 'Draft creation unavailable' });
    }
  },
);

poRouter.get('/', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${poColumns}
       FROM app.purchase_orders
       WHERE created_by = $1
       ORDER BY created_at DESC, id`,
      [req.user.id],
    );
    return res.status(200).json(rows);
  } catch (error) {
    logError('PO list failed', error);
    return res.status(503).json({ error: 'PO list unavailable' });
  }
});

poRouter.get('/:id', async (req, res) => {
  const notFound = { error: 'PO not found' };
  if (!uuidPattern.test(req.params.id)) {
    return res.status(404).json(notFound);
  }

  try {
    const { rows } = await pool.query(
      `SELECT ${poColumns}
       FROM app.purchase_orders
       WHERE id = $1 AND created_by = $2`,
      [req.params.id, req.user.id],
    );
    if (!rows[0]) {
      return res.status(404).json(notFound);
    }
    return res.status(200).json(rows[0]);
  } catch (error) {
    logError('PO lookup failed', error);
    return res.status(503).json({ error: 'PO lookup unavailable' });
  }
});

app.use('/api/pos', poRouter);

const server = app.listen(port, '0.0.0.0');

server.on('listening', () => {
  console.log(`Listening on port ${server.address().port}`);
});
