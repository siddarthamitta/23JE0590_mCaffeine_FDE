import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { parse as parseCookies } from 'cookie';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import { extractPurchaseOrder } from './pdfAutofill.js';
import { getPrivatePdfBucket, isValidPdf, maxPdfBytes } from './pdfStorage.js';

const app = express();
const port = Number(process.env.PORT || 3000);
const healthTimeoutMs = Number(process.env.DATABASE_TIMEOUT_MS?.trim() || 3000);
if (!Number.isInteger(healthTimeoutMs) || healthTimeoutMs < 1 || healthTimeoutMs > 2_147_483_647) {
  throw new Error('DATABASE_TIMEOUT_MS must be a positive integer no greater than 2147483647');
}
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
const ownedPoWhere = 'po.id = $1 AND po.created_by = $2';
const submittedPoWhere = "po.id = $1 AND po.status = 'SUBMITTED'";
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

function requireApprover(req, res, next) {
  if (!req.user.roles.includes('APPROVER')) {
    return res.status(403).json({ error: 'Approver role required' });
  }
  return next();
}

function normalizeOptionalField(value) {
  return typeof value === 'string' ? value.trim() || null : value ?? null;
}

class PoRequestError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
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
    return res.status(error.status).json({ error: error.message, ...error.details });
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

async function runPoTransaction(work) {
  const client = await pool.connect();
  let discardClient = false;

  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      discardClient = true;
      logError('PO transaction rollback failed', rollbackError);
    }
    throw error;
  } finally {
    client.release(discardClient);
  }
}

async function readOwnedPo(database, ownedPo, lock = false) {
  const { rows: [po] } = await database.query(
    `SELECT po.status, po.pdf_object_key FROM app.purchase_orders AS po
     WHERE ${ownedPoWhere}
     ${lock ? 'FOR UPDATE' : ''}`,
    ownedPo,
  );
  return po;
}

function requireEditablePo(po) {
  if (!po) {
    throw new PoRequestError(404, 'PO not found');
  }
  if (po.status !== 'DRAFT' && po.status !== 'REJECTED') {
    throw new PoRequestError(409, 'PO is locked');
  }
  return po;
}

async function lockEditablePo(client, ownedPo) {
  return requireEditablePo(await readOwnedPo(client, ownedPo, true));
}

const tolerancePaise = 100n;
const quantityScale = 1000n;

function withinTolerance(actual, expected, tolerance) {
  const difference = actual - expected;
  return difference >= -tolerance && difference <= tolerance;
}

function quantityInThousandths(value) {
  const [whole, fraction = ''] = String(value).split('.');
  return BigInt(whole + fraction.padEnd(3, '0'));
}

function checkPoDetails(po) {
  const fieldErrors = {};
  const warnings = po.items.length ? [] : ['Line items not checked'];

  if (!po.po_number) fieldErrors.po_number = 'PO number is required';
  if (!po.po_date) fieldErrors.po_date = 'PO date is required';
  if (!po.vendor_name?.trim()) fieldErrors.vendor_name = 'Vendor name is required';

  const documentTotal = po.document_total_paise === null ? null : BigInt(po.document_total_paise);
  if (documentTotal === null) fieldErrors.document_total_paise = 'Document total is required';

  let sumOfLineTotals = 0n;
  let allLineTotalsPresent = true;

  for (const [index, item] of po.items.entries()) {
    const field = `items.${index}`;
    const quantity = item.quantity === null ? null : quantityInThousandths(item.quantity);
    const unitPrice = item.unit_price_paise === null ? null : BigInt(item.unit_price_paise);
    const validQuantity = quantity !== null && quantity > 0n;
    const validUnitPrice = unitPrice !== null && unitPrice > 0n;

    if (!validQuantity) fieldErrors[`${field}.quantity`] = 'Quantity must be positive';
    if (!validUnitPrice) fieldErrors[`${field}.unit_price_paise`] = 'Unit price must be positive';

    if (item.line_total_paise === null) {
      fieldErrors[`${field}.line_total_paise`] = 'Line total is required';
      allLineTotalsPresent = false;
      continue;
    }

    const lineTotal = BigInt(item.line_total_paise);
    sumOfLineTotals += lineTotal;

    // Both sides are in thousandths of a paisa, so fractional quantities need no rounding.
    if (validQuantity && validUnitPrice && !withinTolerance(
      lineTotal * quantityScale,
      quantity * unitPrice,
      tolerancePaise * quantityScale,
    )) {
      fieldErrors[`${field}.line_total_paise`] = 'Line total must match quantity × unit price within ₹1';
    }
  }

  if (po.items.length && allLineTotalsPresent && documentTotal !== null &&
      !withinTolerance(documentTotal, sumOfLineTotals, tolerancePaise)) {
    fieldErrors.document_total_paise = 'Document total must match the sum of line totals within ₹1';
  }

  return { field_errors: fieldErrors, warnings };
}

const poColumns = `id, status, po_number, to_char(po_date, 'YYYY-MM-DD') AS po_date,
  vendor_name, document_total_paise::text AS document_total_paise, extraction_method, created_at`;

const poItemsColumn = `COALESCE((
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
  ), '[]'::jsonb) AS items`;

const poHistoryColumn = `COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', entry.id::text,
      'action', entry.action,
      'actor_id', entry.actor_id,
      'actor_username', actor.username,
      'acted_at', entry.acted_at,
      'remark', entry.remark
    ) ORDER BY entry.id)
    FROM app.po_actions AS entry
    JOIN app.users AS actor ON actor.id = entry.actor_id
    WHERE entry.po_id = po.id
  ), '[]'::jsonb) AS history`;

const poDetailQuery = `SELECT ${poColumns}, ${poItemsColumn}
  FROM app.purchase_orders AS po
  WHERE ${ownedPoWhere}`;

const poDetailColumns = `${poColumns}, ${poItemsColumn}, ${poHistoryColumn},
  po.pdf_object_key IS NOT NULL AS has_pdf`;
const poCreatorColumn = `(
    SELECT creator.username FROM app.users AS creator WHERE creator.id = po.created_by
  ) AS creator_username`;

async function sendPoDetail(res, poId, query, parameters = []) {
  const notFound = { error: 'PO not found' };
  if (!uuidPattern.test(poId)) {
    return res.status(404).json(notFound);
  }

  try {
    const { rows: [po] } = await pool.query(query, [poId, ...parameters]);
    if (!po) {
      return res.status(404).json(notFound);
    }
    return res.status(200).json(po);
  } catch (error) {
    logError('PO lookup failed', error);
    return res.status(503).json({ error: 'PO lookup unavailable' });
  }
}

async function sendOriginalPdf(res, poId, where, parameters = []) {
  if (!uuidPattern.test(poId)) {
    return res.status(404).json({ error: 'Original PDF not found' });
  }

  try {
    const { rows: [po] } = await pool.query(
      `SELECT po.pdf_object_key FROM app.purchase_orders AS po WHERE ${where}`,
      [poId, ...parameters],
    );
    if (!po?.pdf_object_key) {
      return res.status(404).json({ error: 'Original PDF not found' });
    }

    const bucket = await getPrivatePdfBucket();
    const { data, error } = await bucket.createSignedUrl(po.pdf_object_key, 120);
    if (error) throw error;
    res.set('Referrer-Policy', 'no-referrer');
    return res.redirect(302, data.signedUrl);
  } catch (error) {
    logError('Original PDF lookup failed', error);
    return res.status(503).json({ error: 'Original PDF unavailable' });
  }
}

async function removePdfObject(bucket, key) {
  try {
    const { error } = await bucket.remove([key]);
    if (error) throw error;
  } catch (error) {
    logError(`PDF cleanup failed for ${key}`, error);
  }
}

function readPdfFilename(req) {
  const header = req.get('X-PDF-Filename');
  if (!header) return null;

  let filename;
  try {
    filename = decodeURIComponent(header);
  } catch {
    throw new PoRequestError(400, 'Invalid PDF filename');
  }
  if (filename.includes('\0')) {
    throw new PoRequestError(400, 'Invalid PDF filename');
  }
  return filename || null;
}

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

poRouter.get('/:id', (req, res) => {
  return sendPoDetail(
    res,
    req.params.id,
    `SELECT ${poDetailColumns}, po.pdf_original_filename
     FROM app.purchase_orders AS po
     WHERE ${ownedPoWhere}`,
    [req.user.id],
  );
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
    try {
      const savedPo = await runPoTransaction(async (client) => {
        const { status: currentStatus, pdf_object_key: pdfKey } = await lockEditablePo(client, ownedPo);
        const body = readPoBody(req);
        const header = normalizePoHeader(body);
        if (currentStatus === 'REJECTED' && Object.hasOwn(body, 'po_number') && header.po_number === null) {
          throw new PoRequestError(400, 'A rejected PO must have a PO number');
        }
        if (Object.hasOwn(body, 'extraction_method')) {
          const method = body.extraction_method;
          if (method !== 'manual' && method !== 'text_layer') {
            throw new PoRequestError(400, 'Unknown extraction method');
          }
          if (method === 'text_layer' && !pdfKey) {
            throw new PoRequestError(400, 'Attach a PDF before saving text-layer autofill');
          }
          header.extraction_method = method;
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
        return rows[0];
      });
      return res.status(200).json(savedPo);
    } catch (error) {
      return sendPoWriteError(res, error, 'PO edit');
    }
  },
);

poRouter.post(
  '/:id/check',
  express.json({ limit: '100kb' }),
  handlePoJsonError,
  async (req, res) => {
    const poId = req.params.id;
    if (!uuidPattern.test(poId)) {
      return res.status(404).json({ error: 'PO not found' });
    }

    try {
      requireEditablePo(await readOwnedPo(pool, [poId, req.user.id]));
      const body = readPoBody(req);
      const header = normalizePoHeader(body);
      const items = Object.hasOwn(body, 'items') ? normalizePoItems(body.items) : [];
      return res.status(200).json(checkPoDetails({ ...header, items }));
    } catch (error) {
      return sendPoWriteError(res, error, 'PO details check');
    }
  },
);

poRouter.post('/:id/submit', async (req, res) => {
  const poId = req.params.id;
  if (!uuidPattern.test(poId)) {
    return res.status(404).json({ error: 'PO not found' });
  }

  const ownedPo = [poId, req.user.id];
  try {
    const submittedPo = await runPoTransaction(async (client) => {
      const { status: previousStatus } = await lockEditablePo(client, ownedPo);
      // Read after locking to see any changes committed by an edit we waited for.
      const { rows: [po] } = await client.query(poDetailQuery, ownedPo);
      const check = checkPoDetails(po);
      if (Object.keys(check.field_errors).length) {
        throw new PoRequestError(422, 'PO validation failed', check);
      }
      const action = previousStatus === 'DRAFT' ? 'SUBMIT' : 'RESUBMIT';

      await client.query(
        `UPDATE app.purchase_orders SET status = 'SUBMITTED'
         WHERE id = $1 AND created_by = $2`,
        ownedPo,
      );
      await client.query(
        `INSERT INTO app.po_actions (po_id, actor_id, action)
         VALUES ($1, $2, $3)`,
        [poId, req.user.id, action],
      );

      return { ...po, status: 'SUBMITTED', warnings: check.warnings };
    });
    return res.status(200).json(submittedPo);
  } catch (error) {
    return sendPoWriteError(res, error, 'PO submission');
  }
});

poRouter.get('/:id/pdf', (req, res) => {
  return sendOriginalPdf(res, req.params.id, ownedPoWhere, [req.user.id]);
});

poRouter.post('/:id/autofill', async (req, res) => {
  const poId = req.params.id;
  if (!uuidPattern.test(poId)) {
    return res.status(404).json({ error: 'PO not found' });
  }

  const ownedPo = [poId, req.user.id];
  try {
    const po = requireEditablePo(await readOwnedPo(pool, ownedPo));
    if (!po.pdf_object_key) {
      throw new PoRequestError(404, 'Attach a PDF before using autofill');
    }

    const bucket = await getPrivatePdfBucket();
    const { data, error } = await bucket.download(po.pdf_object_key);
    if (error) throw error;
    if (data.size > maxPdfBytes) {
      throw new PoRequestError(413, 'PDF must be 5 MB or smaller');
    }

    const result = await extractPurchaseOrder(new Uint8Array(await data.arrayBuffer()));
    const currentPo = requireEditablePo(await readOwnedPo(pool, ownedPo));
    if (currentPo.pdf_object_key !== po.pdf_object_key) {
      throw new PoRequestError(409, 'The attached PDF changed. Run autofill again.');
    }
    return res.status(200).json(result);
  } catch (error) {
    return sendPoWriteError(res, error, 'PDF autofill');
  }
});

poRouter.put(
  '/:id/pdf',
  express.raw({ type: 'application/pdf', limit: maxPdfBytes, inflate: false }),
  (error, _req, res, _next) => {
    const status = error.status ?? 400;
    const message = status === 413 ? 'PDF must be 5 MB or smaller' : 'Invalid PDF upload';
    return res.status(status).json({ error: message });
  },
  async (req, res) => {
    const poId = req.params.id.toLowerCase();
    if (!uuidPattern.test(poId)) {
      return res.status(404).json({ error: 'PO not found' });
    }

    const ownedPo = [poId, req.user.id];
    const folder = `purchase-orders/${poId}/`;
    const objectKey = `${folder}${randomUUID()}.pdf`;
    let bucket;
    let uploaded = false;
    let readyToCommit = false;
    let previousKey;
    let filename = null;

    try {
      requireEditablePo(await readOwnedPo(pool, ownedPo));
      if (!Buffer.isBuffer(req.body) || !(await isValidPdf(req.body))) {
        throw new PoRequestError(400, 'Upload a valid PDF');
      }
      filename = readPdfFilename(req);

      bucket = await getPrivatePdfBucket();
      const { error } = await bucket.upload(objectKey, req.body, {
        cacheControl: '0',
        contentType: 'application/pdf',
        upsert: false,
      });
      if (error) throw error;
      uploaded = true;

      await runPoTransaction(async (client) => {
        const po = await lockEditablePo(client, ownedPo);
        previousKey = po.pdf_object_key;
        await client.query(
          `UPDATE app.purchase_orders SET pdf_object_key = $3, pdf_original_filename = $4
           WHERE id = $1 AND created_by = $2`,
          [...ownedPo, objectKey, filename],
        );
        readyToCommit = true;
      });
    } catch (error) {
      if (readyToCommit) {
        // A lost COMMIT response can still mean the database saved the key.
        let currentPo;
        try {
          currentPo = await runPoTransaction((client) => readOwnedPo(client, ownedPo, true));
        } catch (verificationError) {
          logError(`Could not verify PDF attachment save for ${objectKey}`, verificationError);
          return sendPoWriteError(res, error, 'PDF attachment');
        }
        if (currentPo?.pdf_object_key === objectKey) {
          if (previousKey?.startsWith(folder)) await removePdfObject(bucket, previousKey);
          return res.status(200).json({ has_pdf: true, pdf_original_filename: filename });
        }
      }

      if (uploaded) await removePdfObject(bucket, objectKey);
      return sendPoWriteError(res, error, 'PDF attachment');
    }

    if (previousKey?.startsWith(folder)) await removePdfObject(bucket, previousKey);
    return res.status(200).json({ has_pdf: true, pdf_original_filename: filename });
  },
);

app.use('/api/pos', poRouter);

const approvalsRouter = express.Router();
approvalsRouter.use(requireAuth, requireApprover);

approvalsRouter.get('/', async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${poColumns}, ${poCreatorColumn}
       FROM app.purchase_orders AS po
       WHERE po.status = 'SUBMITTED'
       ORDER BY po.created_at, po.id`,
    );
    return res.status(200).json(rows);
  } catch (error) {
    logError('Approval queue lookup failed', error);
    return res.status(503).json({ error: 'Approval queue unavailable' });
  }
});

approvalsRouter.get('/:id', (req, res) => {
  return sendPoDetail(
    res,
    req.params.id,
    `SELECT ${poDetailColumns}, ${poCreatorColumn}
     FROM app.purchase_orders AS po
     WHERE ${submittedPoWhere}`,
  );
});

approvalsRouter.get('/:id/pdf', (req, res) => {
  return sendOriginalPdf(res, req.params.id, submittedPoWhere);
});

async function decidePo(req, res, action) {
  const poId = req.params.id;
  if (!uuidPattern.test(poId)) {
    return res.status(404).json({ error: 'PO not found' });
  }

  try {
    const decision = await runPoTransaction(async (client) => {
      const { rows: [po] } = await client.query(
        `SELECT created_by, status FROM app.purchase_orders
         WHERE id = $1
         FOR UPDATE`,
        [poId],
      );
      if (!po) {
        throw new PoRequestError(404, 'PO not found');
      }
      if (po.created_by === req.user.id) {
        throw new PoRequestError(403, 'You cannot decide a PO you created');
      }
      if (po.status !== 'SUBMITTED') {
        throw new PoRequestError(409, 'Only submitted POs can be decided');
      }

      const isRejection = action === 'REJECT';
      const remark = isRejection ? normalizeOptionalField(req.body?.reason) : null;
      if (isRejection && (typeof remark !== 'string' || remark.includes('\0'))) {
        throw new PoRequestError(400, 'Rejection reason must be nonblank text');
      }

      const { rows: [updatedPo] } = await client.query(
        `UPDATE app.purchase_orders SET status = $2
         WHERE id = $1
         RETURNING id, status`,
        [poId, isRejection ? 'REJECTED' : 'APPROVED'],
      );
      await client.query(
        `INSERT INTO app.po_actions (po_id, actor_id, action, remark)
         VALUES ($1, $2, $3, $4)`,
        [poId, req.user.id, action, remark],
      );
      return updatedPo;
    });
    return res.status(200).json(decision);
  } catch (error) {
    return sendPoWriteError(res, error, 'PO decision');
  }
}

approvalsRouter.post('/:id/approve', (req, res) => decidePo(req, res, 'APPROVE'));

approvalsRouter.post(
  '/:id/reject',
  express.json({ limit: '4kb' }),
  (error, _req, res, _next) => {
    return res.status(error.status ?? 400).json({ error: 'Invalid rejection request' });
  },
  (req, res) => decidePo(req, res, 'REJECT'),
);

app.use('/api/approvals', approvalsRouter);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

const clientDist = fileURLToPath(new URL('./client/dist/', import.meta.url));
app.use(express.static(clientDist));

app.get('/', (_req, res) => {
  res.type('text/plain').send('mCaffeine PO API is running\n');
});

const server = app.listen(port, '0.0.0.0');

server.on('listening', () => {
  console.log(`Listening on port ${server.address().port}`);
});
