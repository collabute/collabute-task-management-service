import { Pool } from 'pg';

let pool: Pool | null = null;

export const getPool = (): Pool => {
  if (!pool) {
    const max = Number(process.env.DB_POOL_MAX ?? 10);
    const idleTimeoutMillis = Number(
      process.env.DB_POOL_IDLE_TIMEOUT_MS ?? 30000,
    );
    const connectionTimeoutMillis = Number(
      process.env.DB_POOL_CONNECTION_TIMEOUT_MS ?? 10000,
    );

    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number.isFinite(max) && max > 0 ? max : 10,
      idleTimeoutMillis:
        Number.isFinite(idleTimeoutMillis) && idleTimeoutMillis > 0
          ? idleTimeoutMillis
          : 30000,
      connectionTimeoutMillis:
        Number.isFinite(connectionTimeoutMillis) && connectionTimeoutMillis > 0
          ? connectionTimeoutMillis
          : 10000,
    });
  }
  return pool;
};

export const closePool = async (): Promise<void> => {
  if (pool) {
    await pool.end();
    pool = null;
  }
};
