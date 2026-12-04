import { appendFileSync } from "node:fs";
/**
 * The stand-in for src/config/database.js in unit tests. A test sets `db.handle` to a function that answers the queries the
 * code under test makes: it gets the query with its spaces collapsed and the parameters, and returns the rows. A query it
 * does not expect should throw, so a test notices when the code starts asking something new.
 */
export const db = {
  handle: null,
  /** Every query made, in order: { text, params }. */
  log: [],
};

// SQL_DUMP=<file>: every query the tests make is also written there, so it can be checked against a real database
const dump = process.env.SQL_DUMP;

export async function sql(text, ...rest) {
  // Called as sql`... ${a} ... ${b}` the values arrive one by one; called as sql(text, [a, b]) they come as a list.
  const params = Array.isArray(text) && text.raw ? rest : (rest[0] ?? []);
  const q = String(text).replace(/\s+/g, " ").trim();
  db.log.push({ text: q, params });
  if (dump) appendFileSync(dump, JSON.stringify(q) + "\n");
  if (!db.handle) throw new Error(`No fake database answer set for: ${q.slice(0, 100)}`);
  return db.handle(q, params);
}

// In the real driver the queries are started lazily and run together; here they have already run.
sql.transaction = async (queries) => Promise.all(queries);

export const assertDatabaseConnection = async () => new Date();

/** Clears the log and the handler (call it in beforeEach). */
export function resetDb(handle = null) {
  db.handle = handle;
  db.log = [];
}

/** Answers notifications and audit rows (which most actions write) and passes everything else on. */
export const quietly = (handle) => (q, params) => {
  if (q.startsWith("INSERT INTO notifications") || q.startsWith("INSERT INTO audit_logs")) return [{ id: "note" }];
  return handle(q, params);
};
