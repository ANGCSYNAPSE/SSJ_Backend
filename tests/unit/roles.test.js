// The roles an account can have: devotee and admin.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROLE_KEYS } from "../../src/config/roles.js";
import { changeRoleSchema, createUserSchema, updateUserSchema } from "../../src/validators/users.validator.js";

const person = { fullName: "Asha Devi", email: "asha@example.invalid", mobile: "9876543210", password: "secret123" };

describe("roles", () => {
  it("a new account is a devotee unless it is said to be an admin", () => {
    assert.equal(createUserSchema.parse(person).role, "devotee");
    assert.equal(createUserSchema.parse({ ...person, role: "admin" }).role, "admin");
  });
  it("an older admin panel's names mean a devotee; a made-up role is refused", () => {
    for (const old of ["member", "user", "artist", "temple_admin"]) assert.equal(changeRoleSchema.parse({ role: old }).role, "devotee");
    assert.equal(changeRoleSchema.safeParse({ role: "owner" }).success, false);
    assert.equal(changeRoleSchema.safeParse({}).success, false);
  });
  it("an edit that says nothing about the role leaves it alone", () => assert.equal(updateUserSchema.parse({ fullName: "Asha" }).role, undefined));
  it("the code and the roles table list the same roles", () => {
    const sql = readFileSync(new URL("../../src/db/migrations/080_roles.sql", import.meta.url), "utf8");
    const seeded = [...sql.matchAll(/^ {2}\('([a-z_]+)',/gm)].map((m) => m[1]);
    assert.deepEqual(seeded.sort(), [...ROLE_KEYS].sort());
  });
});
