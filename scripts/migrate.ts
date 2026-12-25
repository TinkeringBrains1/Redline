import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function runMigrations(databaseUrl: string): Promise<string[]> {
  const pool = createPool(databaseUrl);
  const applied: string[] = [];

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Works both when run from tsx (scripts/) and compiled dist (dist/scripts/)
    const candidateDirs = [
      path.resolve(__dirname, '..', 'migrations'),
      path.resolve(__dirname, '..', '..', 'migrations'),
    ];

    let migrationsDir = candidateDirs[0];
    let entries: string[] = [];
    for (const dir of candidateDirs) {
      try {
        entries = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
        migrationsDir = dir;
        break;
      } catch {
        continue;
      }
    }

    if (entries.length === 0) {
      throw new Error('No SQL migration files found.');
    }

    for (const filename of entries) {
      const existing = await pool.query(
        'SELECT 1 FROM schema_migrations WHERE filename = $1',
        [filename],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        continue;
      }

      const sql = await readFile(path.join(migrationsDir, filename), 'utf8');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (filename) VALUES ($1)',
          [filename],
        );
        await client.query('COMMIT');
        applied.push(filename);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    return applied;
  } finally {
    await pool.end();
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  const env = loadEnv();
  runMigrations(env.DATABASE_URL)
    .then((applied) => {
      if (applied.length === 0) {
        console.log('Migrations up to date.');
      } else {
        console.log(`Applied migrations: ${applied.join(', ')}`);
      }
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
