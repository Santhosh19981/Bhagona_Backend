const mysql = require("mysql2/promise");
require('dotenv').config();

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'bhagona_db',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  multipleStatements: true,
  // The hosted MySQL server silently drops idle connections. Without these, the pool
  // hands out a dead socket and the next query fails with "read ECONNRESET" (seen as
  // random "couldn't load" errors in the apps that work on retry).
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  maxIdle: 3,          // keep at most 3 idle connections around
  idleTimeout: 60000,  // close idle connections after 60s, before the server does
});

// Errors that mean the connection died, not that the query was wrong.
const TRANSIENT = new Set([
  "ECONNRESET", "PROTOCOL_CONNECTION_LOST", "EPIPE", "ETIMEDOUT",
  "ECONNREFUSED", "PROTOCOL_SEQUENCE_TIMEOUT", "ER_CON_COUNT_ERROR",
]);

/** Read-only statements are safe to run again; writes are never retried (no double inserts). */
function isReadOnly(sql) {
  const text = typeof sql === "string" ? sql : sql && sql.sql;
  if (typeof text !== "string") return false;
  const first = text.replace(/^\s*(\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*/, "").slice(0, 10).toUpperCase();
  return /^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|WITH)\b/.test(first);
}

// Retry a read once on a fresh connection when the first attempt hit a dropped connection.
for (const method of ["query", "execute"]) {
  const original = pool[method].bind(pool);
  pool[method] = async (sql, ...args) => {
    try {
      return await original(sql, ...args);
    } catch (err) {
      if (!TRANSIENT.has(err && err.code) || !isReadOnly(sql)) throw err;
      console.warn(`⚠️ DB connection dropped (${err.code}); retrying read once`);
      return original(sql, ...args);
    }
  };
}

module.exports = pool;
