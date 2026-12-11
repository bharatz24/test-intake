// Spec §5 — one pool, statement timeout, transactions, and SQLSTATE → AppError mapping.
const { Pool } = require('pg');
const {
  AppError,
  ConflictError,
  ValidationError,
  BusinessRuleError,
  UpstreamTimeoutError,
  DatabaseUnavailableError,
  InternalError,
} = require('./errors');

const pool = new Pool({
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 15_000,
});

const RETRYABLE_TX = new Set(['40001', '40P01']);

function mapPgError(err) {
  if (err instanceof AppError) return err;
  const code = err.code || '';
  // Log constraint + table only, never row values (§5.4).
  const details = err.constraint ? [{ field: err.column || err.constraint, issue: 'Invalid value.' }] : undefined;

  if (code === '23505') return new ConflictError('This record already exists.', { cause: err });
  if (code === '23503') return new ValidationError(details);
  if (code === '23502') return new ValidationError(details);
  if (code === '23514') return new BusinessRuleError('This change breaks a business rule.', { cause: err });
  if (RETRYABLE_TX.has(code)) return new ConflictError(undefined, { cause: err });
  if (code === '57014') return new UpstreamTimeoutError({ cause: err });
  if (code === '53300' || code.startsWith('08')) return new DatabaseUnavailableError({ cause: err });
  if (err.message && /timeout exceeded when trying to connect|ECONNREFUSED/i.test(err.message)) {
    return new DatabaseUnavailableError({ cause: err });
  }
  return new InternalError({ cause: err });
}

async function connect() {
  try {
    return await pool.connect();
  } catch (err) {
    throw new DatabaseUnavailableError({ cause: err });
  }
}

// Runs fn(client) in one transaction; retries serialization failures / deadlocks up to 3 times.
async function withTransaction(fn, { attempts = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    const client = await connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        /* connection already broken; the original error is what matters */
      });
      if (RETRYABLE_TX.has(err.code) && attempt < attempts) continue;
      throw mapPgError(err);
    } finally {
      client.release();
    }
  }
}

// Parameterized queries only: query('SELECT * FROM policy WHERE id = $1', [id])
async function query(text, params) {
  try {
    return await pool.query(text, params);
  } catch (err) {
    throw mapPgError(err);
  }
}

module.exports = { pool, query, withTransaction, mapPgError };
