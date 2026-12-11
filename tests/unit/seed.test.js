// The accounts a new database needs: added when missing, never when the team deleted them.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { seedAccounts } from "../../src/db/seed.js";

/** A stand-in for the database: `deletedEmails` null = it has no deleted_users table yet. */
async function run({ deletedEmails }) {
  const added = [];
  const asked = [];
  await seedAccounts({
    async query(text, params = []) {
      asked.push(text);
      if (text.includes("to_regclass")) return { rows: [{ ready: deletedEmails !== null }], rowCount: 1 };
      if (text.includes("FROM deleted_users")) return { rows: [], rowCount: deletedEmails.includes(params[1]) ? 1 : 0 };
      if (text.includes("INSERT INTO users")) {
        const held = params[15] === true;
        if (!held) added.push(params[2]);
        return { rows: [], rowCount: held ? 0 : 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  });
  return { added, asked };
}

describe("seeding accounts", () => {
  const MAIN = "puneetgurugram@gmail.com";
  it("adds both on a new database", async () => assert.equal((await run({ deletedEmails: [] })).added.length, 2));
  it("works before the deleted accounts have a table", async () => {
    const { added, asked } = await run({ deletedEmails: null });
    assert.equal(added.length, 2);
    assert.ok(!asked.some((q) => q.includes("FROM deleted_users")));
  });
  it("leaves a deleted account deleted, and carries on to the end", async () => {
    const { added, asked } = await run({ deletedEmails: [MAIN] });
    assert.equal(added.length, 1);
    assert.ok(!added.includes(MAIN));
    assert.match(asked.at(-1), /setval\('member_no_seq'/);
  });
});
