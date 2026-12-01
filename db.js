require("dotenv").config();

const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set. Use your Supabase Postgres connection string.");
}

// Supabase requires SSL. If you download the project's CA certificate
// (Dashboard -> Project Settings -> Database -> SSL), put its contents in
// DB_CA_CERT to fully verify the server certificate.
const ssl = process.env.DB_CA_CERT
    ? { ca: process.env.DB_CA_CERT, rejectUnauthorized: true }
    : { rejectUnauthorized: false };

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl,
    // Keep the pool small: on Vercel each serverless instance gets its own pool.
    max: process.env.VERCEL ? 1 : 10
});

module.exports = pool;
