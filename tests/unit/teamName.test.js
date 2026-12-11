// What a team is called where someone serves (a state's President is not in the "National Team").
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renameTeam, teamName, teamNames } from "../../src/utils/teamName.js";
import { DEFAULT_RULES } from "../../src/services/teams.service.js";

describe("the name of a team", () => {
  it("comes from the kind of place, in India's tree", () => {
    for (const [type, name] of [["Country", "National Team"], ["State", "State Team"], ["Union Territory", "State Team"], ["District", "District Team"], ["City", "City / Town Team"], ["Sector", "Sector / Colony Team"], ["Village", "Village Team"]])
      assert.equal(teamName("national", type), name);
  });
  it("is the team's own outside it, whatever the place", () => {
    assert.equal(teamName("international", "State"), "International Team");
    assert.equal(teamName("management", "Department"), "Management Team");
  });
  it("is never missing, whatever kind of place the admin uses", () => {
    for (const type of [...DEFAULT_RULES.bodyTypes, "Something new", null, undefined]) assert.match(teamName("national", type), / Team$/);
  });
  it("is in Hindi too", () => assert.equal(teamNames("national", "State").hi, "राज्य टीम"));
});

describe("a certificate's name", () => {
  const names = { en: "National Team Certificate", hi: "राष्ट्रीय टीम नियुक्ति पत्र" };
  it("says the team they are in", () => assert.deepEqual(renameTeam(names, "national", "State"), { en: "State Team Certificate", hi: "राज्य टीम नियुक्ति पत्र" }));
  it("stays for the country, other certificates and the admin's own wording", () => {
    assert.equal(renameTeam(names, "national", "Country"), names);
    assert.equal(renameTeam(names, undefined, null), names);
    assert.deepEqual(renameTeam({ en: "Letter of Appointment" }, "national", "State"), { en: "Letter of Appointment" });
  });
});
