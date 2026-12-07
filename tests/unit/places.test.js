// Placing people in the National Team's tree from their profile (state, city, address), and counting each place.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { placeIndex, placeOf, countPlaces } = await import("../../src/services/places.service.js");

let n = 0;
const body = (name, type, parent) => ({ id: `b${++n}`, name, type, team: "national", parentId: parent?.id ?? null });
const india = body("India", "Country");
const uk = body("Uttarakhand", "State", india);
const uttarkashi = body("Uttarkashi", "District", uk);
const dehradun = body("Dehradun", "District", uk);
const raj = body("Rajasthan", "State", india);
const jaipur = body("Jaipur", "District", raj);
const delhi = body("Delhi", "Union Territory", india);
const bodies = [india, uk, uttarkashi, dehradun, raj, jaipur, delhi];
const index = placeIndex(bodies);

describe("a person's place", () => {
  it("the address says the district even when the city is another one: Purola, Uttarkashi → Uttarkashi", () => {
    assert.equal(placeOf({ location: "Dehradun, Uttarakhand", address: "Court Road Purola Uttarkashi" }, index).id, uttarkashi.id);
  });
  it("a town added under the district is found too", () => {
    const purola = body("Purola", "Town", uttarkashi);
    const withTown = placeIndex([...bodies, purola]);
    assert.equal(placeOf({ location: "Dehradun, Uttarakhand", address: "Court Road, Purola, Uttarkashi" }, withTown).id, purola.id);
  });
  it("the city when the address names no place", () => {
    assert.equal(placeOf({ location: "Jaipur, Rajasthan", address: "12 MI Road" }, index).id, jaipur.id);
  });
  it("only the state when nothing below it matches", () => {
    assert.equal(placeOf({ location: "Kota, Rajasthan", address: null }, index).id, raj.id);
  });
  it("a place in another state is not taken", () => {
    assert.equal(placeOf({ location: "Ajmer, Rajasthan", address: "Near Dehradun Sweets" }, index).id, raj.id);
  });
  it("no state given: a district named in the address", () => {
    assert.equal(placeOf({ location: "", address: "Purola, Uttarkashi" }, index).id, uttarkashi.id);
  });
  it("a union territory counts as a state", () => {
    assert.equal(placeOf({ location: "New Delhi, Delhi", address: "" }, index).id, delhi.id);
  });
  it("nothing to go by", () => {
    assert.equal(placeOf({ location: null, address: null }, index), null);
  });
});

describe("counting places", () => {
  it("each person counts in their place and every place above it", () => {
    const counts = countPlaces(
      [
        { location: "Dehradun, Uttarakhand", address: "Purola, Uttarkashi" },
        { location: "Dehradun, Uttarakhand", address: "" },
        { location: "Kota, Rajasthan", address: "" },
        { location: "", address: "" },
      ],
      index,
    );
    assert.deepEqual(counts, { [india.id]: 3, [uk.id]: 2, [uttarkashi.id]: 1, [dehradun.id]: 1, [raj.id]: 1 });
  });
});
