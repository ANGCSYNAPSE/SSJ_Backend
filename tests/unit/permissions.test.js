// Admin roles: every admin route needs the right permission; an admin without a role may do everything.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { resetDb } from "./support/fakeDatabase.mjs";

const { permissionFor, allows, accessOf, PERMISSION_KEYS } = await import("../../src/middleware/permissions.js");

const staff = (...permissions) => ({ superAdmin: false, role: { id: "r", key: "x", name: "X" }, permissions });
const SUPER = { superAdmin: true, role: null, permissions: PERMISSION_KEYS };
const can = (access, method, path, body) => allows(access, permissionFor(method, path, body));

describe("a full admin (no role)", () => {
  it("may do everything, including what only full admins may do", () => {
    for (const [m, p] of [["POST", "/roles"], ["PATCH", "/users/u1/role"], ["POST", "/teams/payments/p1/refund"], ["DELETE", "/events/e1"], ["POST", "/something-new"]]) assert.ok(can(SUPER, m, p), `${m} ${p}`);
  });
});

describe("what each permission allows", () => {
  it("an event coordinator runs events but cannot touch money or certificates' design", () => {
    const a = staff("events.manage", "events.registrations");
    assert.ok(can(a, "POST", "/events"));
    assert.ok(can(a, "PATCH", "/events/e1/registrations/r1"));
    assert.ok(can(a, "POST", "/events/e1/certificates"));
    assert.ok(can(a, "GET", "/events/e1/volunteers"));
    assert.equal(can(a, "POST", "/teams/payments"), false);
    assert.equal(can(a, "PATCH", "/certificates/templates/t1"), false);
    assert.equal(can(a, "POST", "/events/certificates/c1/revoke"), false, "revoking is its own permission");
  });

  it("team approval and team structure are separate", () => {
    const approver = staff("teams.approve");
    assert.ok(can(approver, "PATCH", "/teams/appointments/a1"));
    assert.ok(can(approver, "POST", "/teams/changes/c1/approve"));
    assert.ok(can(approver, "POST", "/teams/register"));
    assert.equal(can(approver, "POST", "/teams/designations"), false);
    assert.equal(can(approver, "PUT", "/teams/rules"), false);
    assert.ok(can(staff("teams.structure"), "PATCH", "/teams/bodies/b1"));
  });

  it("recording money and refunding are separate, in teams and registration payments", () => {
    const records = staff("payments.record");
    assert.ok(can(records, "POST", "/teams/payments"));
    assert.ok(can(records, "POST", "/teams/appointments/a1/discount"));
    assert.ok(can(records, "POST", "/teams/changes/c1/waive"));
    assert.ok(can(records, "POST", "/payments/manual"));
    assert.equal(can(records, "POST", "/teams/payments/p1/refund"), false);
    assert.equal(can(records, "POST", "/payments/p1/refund"), false);
    assert.ok(can(staff("payments.refund"), "POST", "/teams/payments/p1/refund"));
    assert.ok(can(staff("payments.refund"), "POST", "/payments/refund-fee"));
  });

  it("the registration fee and payment settings need settings.manage", () => {
    assert.equal(can(staff("payments.record"), "PUT", "/payments/settings"), false);
    assert.ok(can(staff("settings.manage"), "PUT", "/payments/settings"));
  });

  it("certificates: issue, revoke and design are separate", () => {
    assert.ok(can(staff("certificates.issue"), "POST", "/certificates/issue"));
    assert.ok(can(staff("certificates.issue"), "POST", "/certificates/c1/reissue"));
    assert.equal(can(staff("certificates.issue"), "POST", "/certificates/c1/revoke"), false);
    assert.ok(can(staff("certificates.revoke"), "POST", "/certificates/c1/revoke"));
    assert.ok(can(staff("certificates.design"), "PUT", "/certificates/languages"));
    assert.equal(can(staff("certificates.issue"), "POST", "/certificates/templates"), false);
  });

  it("seva: running activities and verifying are separate", () => {
    assert.ok(can(staff("seva.manage"), "POST", "/seva-activities"));
    assert.equal(can(staff("seva.manage"), "POST", "/seva-activities/verify"), false);
    assert.ok(can(staff("seva.verify"), "POST", "/seva-activities/participations/p1/undo"));
  });

  it("screens that read other areas still work: the message page reads teams and users", () => {
    const comms = staff("notifications.send");
    assert.ok(can(comms, "POST", "/notifications/broadcast"));
    assert.ok(can(comms, "GET", "/teams/bodies"));
    assert.ok(can(comms, "GET", "/users"));
    assert.equal(can(comms, "POST", "/teams/bodies"), false);
  });

  it("anyone with a role sees the dashboard, the activity and the settings, but cannot change settings", () => {
    const a = staff("content.manage");
    assert.ok(can(a, "GET", "/dashboard/platform"));
    assert.ok(can(a, "GET", "/activity"));
    assert.ok(can(a, "GET", "/settings"));
    assert.equal(can(a, "PUT", "/settings"), false);
  });
});

describe("only a full admin", () => {
  const everything = staff(...PERMISSION_KEYS);
  it("can make someone an admin or change an admin's role, even with every permission", () => {
    assert.equal(can(everything, "PATCH", "/users/u1/role"), false);
    assert.equal(can(everything, "POST", "/users", { role: "admin" }), false);
    assert.ok(can(everything, "POST", "/users", { role: "devotee" }));
    assert.equal(can(everything, "POST", "/roles"), false);
    assert.equal(can(everything, "PUT", "/roles/admins/u1"), false);
    assert.ok(can(everything, "GET", "/roles"));
  });
  it("can use a route the table does not know yet", () => {
    assert.equal(can(everything, "GET", "/brand-new-area"), false);
  });
});

describe("whose role is it", () => {
  beforeEach(() => resetDb());
  it("an admin without a role is a full admin", async () => {
    resetDb(() => [{ admin_role_id: null }]);
    assert.equal((await accessOf("u1")).superAdmin, true);
  });
  it("an admin with a role gets its permissions, unknown ones dropped", async () => {
    resetDb(() => [{ admin_role_id: "r1", key: "accounts", name: "Accounts", permissions: ["payments.record", "made.up"] }]);
    const a = await accessOf("u1");
    assert.equal(a.superAdmin, false);
    assert.deepEqual(a.permissions, ["payments.record"]);
  });
  it("before the migration (no column yet) every admin stays a full admin", async () => {
    resetDb(() => {
      throw Object.assign(new Error("column does not exist"), { code: "42703" });
    });
    assert.equal((await accessOf("u1")).superAdmin, true);
  });
});
