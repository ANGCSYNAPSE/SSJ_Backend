import pg from "pg";
import { readFileSync } from "node:fs";

export function connectionOptions(url) {
  const parsed = new URL(url);
  if (!parsed.hostname.endsWith(".rds.amazonaws.com")) return { connectionString: url };
  // pg URL options otherwise override the trusted CA.
  for (const key of ["ssl", "sslmode", "sslrootcert", "sslcert", "sslkey"]) parsed.searchParams.delete(key);
  return {
    connectionString: parsed.href,
    ssl: { ca: readFileSync(process.env.RDS_CA_FILE, "utf8"), rejectUnauthorized: true },
  };
}

export function postgres(url) {
  const pool = new pg.Pool({
    ...connectionOptions(url),
    connectionTimeoutMillis: 10000,
    max: 8,
  });
  pool.on("error", error => console.error("Idle database connection failed", error.code));
  pg.types.setTypeParser(1082, value => value);
  return createSql(pool);
}

export function createSql(pool) {
  // Defer execution so transaction([sql`...`]) runs on one checked-out client.
  const statements = new WeakMap();
  function sql(input, ...args) {
    const tagged = Array.isArray(input);
    const text = tagged ? input.reduce((s, part, i) => s + "$" + i + part) : input;
    const values = tagged ? args : args[0] ?? [];
    let result;
    const run = (client = pool) => result ??= client.query(text, values).then(res => res.rows);
    const query = {
      then: (...callbacks) => run().then(...callbacks),
      catch: handler => run().catch(handler),
      finally: handler => run().finally(handler),
    };
    statements.set(query, client => {
      if (result) throw new Error("Transaction requires fresh statements");
      return run(client);
    });
    return query;
  }
  sql.transaction = async batch => {
    const queries = typeof batch === "function" ? batch(sql) : batch;
    const client = await pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      const rows = [];
      for (const query of queries) rows.push(await statements.get(query)(client));
      await client.query("COMMIT");
      return rows;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  };
  return sql;
}
