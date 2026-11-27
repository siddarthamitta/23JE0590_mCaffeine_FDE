import bcrypt from 'bcryptjs';
import { Client } from 'pg';

const accounts = [
  { username: 'creator1', roles: ['CREATOR'] },
  { username: 'creator2', roles: ['CREATOR'] },
  { username: 'approver1', roles: ['APPROVER'] },
  { username: 'lead1', roles: ['CREATOR', 'APPROVER'] },
];
const bcryptCost = 12;

async function seedAccounts() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is missing');
  }

  const configuredAccounts = accounts.map((account) => {
    const variable = `${account.username.toUpperCase()}_PASSWORD`;
    const password = process.env[variable];
    if (!password) {
      throw new Error(`${variable} is missing or empty`);
    }
    if (bcrypt.truncates(password)) {
      throw new Error(`${variable} exceeds bcrypt's 72-byte limit`);
    }
    return { ...account, password };
  });

  const hashedAccounts = await Promise.all(
    configuredAccounts.map(async ({ username, roles, password }) => ({
      username,
      roles,
      passwordHash: await bcrypt.hash(password, bcryptCost),
    })),
  );

  const client = new Client({ connectionString: databaseUrl });
  try {
    await client.connect();
    await client.query('BEGIN');

    for (const { username, roles, passwordHash } of hashedAccounts) {
      await client.query(
        `INSERT INTO app.users (username, password_hash)
         VALUES ($1, $2)
         ON CONFLICT (username) DO NOTHING`,
        [username, passwordHash],
      );

      await client.query(
        `INSERT INTO app.user_roles (user_id, role)
         SELECT seed_user.id, seed_roles.role
         FROM app.users AS seed_user
         CROSS JOIN unnest($2::text[]) AS seed_roles(role)
         WHERE seed_user.username = $1
         ON CONFLICT (user_id, role) DO NOTHING`,
        [username, roles],
      );
    }

    await client.query('COMMIT');
  } finally {
    // Closing the connection rolls back an uncommitted transaction.
    await client.end();
  }

  console.log('Seeded creator1, creator2, approver1, and lead1.');
}

try {
  await seedAccounts();
} catch (error) {
  console.error(`Account seed failed: ${error.message}`);
  process.exitCode = 1;
}
