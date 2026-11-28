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

class PoRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function handlePoJsonError(error, _req, res, _next) {
  return res.status(error.status ?? 400).json({ error: 'Invalid draft request' });
}

function readPoBody(req) {
  if (req.body === undefined && req.get('content-length') !== '0' && req.is('application/json') === false) {
    throw new PoRequestError(415, 'Draft fields must be sent as JSON');
  }
  if (Array.isArray(req.body)) {
    throw new PoRequestError(400, 'Draft fields must be a JSON object');
  }
  return req.body ?? {};
}

function isOptionalText(value) {
  return value === null || typeof value === 'string';
}

function isOptionalPaise(value) {
  return value === null || Number.isSafeInteger(value) || (typeof value === 'string' && /^-?\d+$/.test(value));
}

function normalizePoHeader(body) {
  const poNumber = normalizeOptionalField(body.po_number);
  const poDate = normalizeOptionalField(body.po_date);
  const vendorName = normalizeOptionalField(body.vendor_name);
  const totalPaise = normalizeOptionalField(body.document_total_paise);

  if (!isOptionalText(poNumber) || !isOptionalText(vendorName)) {
    throw new PoRequestError(400, 'po_number and vendor_name must be text when supplied');
  }
  if (poDate !== null && (typeof poDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(poDate))) {
    throw new PoRequestError(400, 'po_date must use YYYY-MM-DD');
  }
  if (!isOptionalPaise(totalPaise)) {
    throw new PoRequestError(400, 'document_total_paise must be a whole number of paise');
  }

  return {
    po_number: poNumber?.toUpperCase() ?? null,
    po_date: poDate,
    vendor_name: vendorName,
    document_total_paise: totalPaise,
  };
}

function normalizePoItems(items) {
  if (!Array.isArray(items)) {
    throw new PoRequestError(400, 'items must be an array');
  }

  return items.map((item, index) => {
    const label = `Line item ${index + 1}`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new PoRequestError(400, `${label} must be a JSON object`);
    }

    const sku = normalizeOptionalField(item.sku);
    const description = normalizeOptionalField(item.description);
    const quantity = normalizeOptionalField(item.quantity);
    const unitPrice = normalizeOptionalField(item.unit_price_paise);
    const lineTotal = normalizeOptionalField(item.line_total_paise);

    if (!isOptionalText(sku) || !isOptionalText(description)) {
      throw new PoRequestError(400, `${label} has a SKU or description that is not text`);
    }
    if (quantity !== null && (
      (typeof quantity !== 'string' && typeof quantity !== 'number') ||
      !/^-?(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(String(quantity))
    )) {
      throw new PoRequestError(400, `${label} quantity must have at most three decimal places`);
    }
    if (!isOptionalPaise(unitPrice) || !isOptionalPaise(lineTotal)) {
      throw new PoRequestError(400, `${label} prices and totals must be whole numbers of paise`);
    }

    return {
      sku,
      description,
      quantity,
      unit_price_paise: unitPrice,
      line_total_paise: lineTotal,
    };
  });
}

function sendPoWriteError(res, error, operation) {
  if (error instanceof PoRequestError) {
    return res.status(error.status).json({ error: error.message });
  }
  if (error.code === '23505' && error.constraint === 'purchase_orders_po_number_key') {
    return res.status(409).json({ error: 'PO number already exists' });
  }
  if (error.code?.startsWith('22') || error.constraint === 'purchase_orders_po_number_format') {
    return res.status(400).json({ error: 'Invalid draft fields' });
  }
  logError(`${operation} failed`, error);
  return res.status(503).json({ error: `${operation} unavailable` });
}

const poColumns = `id, status, po_number, to_char(po_date, 'YYYY-MM-DD') AS po_date,
  vendor_name, document_total_paise::text AS document_total_paise, created_at`;

const poDetailQuery = `SELECT ${poColumns}, COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'line_number', item.line_number,
      'sku', item.sku,
      'description', item.description,
      'quantity', item.quantity::text,
      'unit_price_paise', item.unit_price_paise::text,
      'line_total_paise', item.line_total_paise::text
    ) ORDER BY item.line_number)
    FROM app.po_items AS item
    WHERE item.po_id = po.id
  ), '[]'::jsonb) AS items
  FROM app.purchase_orders AS po
  WHERE po.id = $1 AND po.created_by = $2`;

const poRouter = express.Router();
poRouter.use(requireAuth, requireCreator);

poRouter.post(
  '/',
  express.json({ limit: '4kb' }),
  handlePoJsonError,
  async (req, res) => {
    try {
      const header = normalizePoHeader(readPoBody(req));
      const { rows } = await pool.query(
        `INSERT INTO app.purchase_orders (created_by, po_number, po_date, vendor_name, document_total_paise)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING ${poColumns}`,
        [req.user.id, header.po_number, header.po_date, header.vendor_name, header.document_total_paise],
      );
      return res.status(201).json(rows[0]);
    } catch (error) {
      return sendPoWriteError(res, error, 'Draft creation');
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
    const { rows } = await pool.query(poDetailQuery, [req.params.id, req.user.id]);
    if (!rows[0]) {
      return res.status(404).json(notFound);
    }
    return res.status(200).json(rows[0]);
  } catch (error) {
    logError('PO lookup failed', error);
    return res.status(503).json({ error: 'PO lookup unavailable' });
  }
});

poRouter.patch(
  '/:id',
  express.json({ limit: '100kb' }),
  handlePoJsonError,
  async (req, res) => {
    const poId = req.params.id;
    if (!uuidPattern.test(poId)) {
      return res.status(404).json({ error: 'PO not found' });
    }

    const ownedPo = [poId, req.user.id];
    let client;
    let discardClient = false;
    let savedPo;

    try {
      client = await pool.connect();
      await client.query('BEGIN');

      const { rows: [currentPo] } = await client.query(
        `SELECT status FROM app.purchase_orders
         WHERE id = $1 AND created_by = $2
         FOR UPDATE`,
        ownedPo,
      );
      if (!currentPo) {
        throw new PoRequestError(404, 'PO not found');
      }
      if (currentPo.status !== 'DRAFT' && currentPo.status !== 'REJECTED') {
        throw new PoRequestError(409, 'PO is locked');
      }

      const body = readPoBody(req);
      const header = normalizePoHeader(body);
      if (currentPo.status === 'REJECTED' && Object.hasOwn(body, 'po_number') && header.po_number === null) {
        throw new PoRequestError(400, 'A rejected PO must have a PO number');
      }
      const items = Object.hasOwn(body, 'items') ? normalizePoItems(body.items) : null;
      const headerUpdates = Object.entries(header).filter(([field]) => Object.hasOwn(body, field));

      if (headerUpdates.length) {
        // Column names come from the fixed header fields above. Values use parameters.
        const assignments = headerUpdates.map(([field], index) => `${field} = $${index + 3}`);
        const values = headerUpdates.map(([, value]) => value);
        await client.query(
          `UPDATE app.purchase_orders SET ${assignments.join(', ')}
           WHERE id = $1 AND created_by = $2`,
          [...ownedPo, ...values],
        );
      }

      if (items !== null) {
        await client.query('DELETE FROM app.po_items WHERE po_id = $1', [poId]);
        if (items.length) {
          await client.query(
            `INSERT INTO app.po_items (po_id, line_number, sku, description, quantity, unit_price_paise, line_total_paise)
             SELECT $1::uuid, line_number::integer, item->>'sku', item->>'description',
                    (item->>'quantity')::numeric, (item->>'unit_price_paise')::bigint,
                    (item->>'line_total_paise')::bigint
             FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS entries(item, line_number)`,
            [poId, JSON.stringify(items)],
          );
        }
      }

      const { rows } = await client.query(poDetailQuery, ownedPo);
      savedPo = rows[0];
      await client.query('COMMIT');
    } catch (error) {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          discardClient = true;
          logError('PO edit rollback failed', rollbackError);
        }
      }
      return sendPoWriteError(res, error, 'PO edit');
    } finally {
      client?.release(discardClient);
    }

    return res.status(200).json(savedPo);
  },
);

app.use('/api/pos', poRouter);

const server = app.listen(port, '0.0.0.0');

server.on('listening', () => {
  console.log(`Listening on port ${server.address().port}`);
});
