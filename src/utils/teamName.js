/**
 * What a team is called where someone serves. Every place in India sits in one tree (stored as "national"), so the tree's
 * name alone would call a state's President "National Team". The kind of place says which team it really is.
 */
const TREES = {
  management: { en: "Management Team", hi: "प्रबंधन टीम" },
  national: { en: "National Team", hi: "राष्ट्रीय टीम" },
  international: { en: "International Team", hi: "अंतरराष्ट्रीय टीम" },
  patrons: { en: "Patrons & Advisory Board", hi: "संरक्षक एवं सलाहकार मंडल" },
};

const STATE = { en: "State Team", hi: "राज्य टीम" };
const TOWN = { en: "City / Town Team", hi: "नगर टीम" };
const SECTOR = { en: "Sector / Colony Team", hi: "सेक्टर / कॉलोनी टीम" };
/** By the kind of place, in India's tree. A kind not listed (the country itself, a department...) is the National Team. */
const PLACES = {
  State: STATE,
  "Union Territory": STATE,
  "Division/Region": { en: "Division Team", hi: "संभाग टीम" },
  District: { en: "District Team", hi: "जिला टीम" },
  Tehsil: { en: "Tehsil Team", hi: "तहसील टीम" },
  Block: { en: "Block Team", hi: "ब्लॉक टीम" },
  City: TOWN,
  Town: TOWN,
  Village: { en: "Village Team", hi: "ग्राम टीम" },
  Ward: SECTOR,
  Sector: SECTOR,
  Society: SECTOR,
  Locality: SECTOR,
};

/** { en, hi }, or null for a team that is not known. */
export function teamNames(team, placeType) {
  return (team === "national" && PLACES[placeType]) || TREES[team] || null;
}

/** "State Team", "District Team", ... in English. */
export const teamName = (team, placeType) => teamNames(team, placeType)?.en ?? team ?? null;

/**
 * The same correction inside a longer name: "National Team Certificate" for a post in a state is "State Team Certificate".
 * Names the admin has reworded are left alone.
 */
export function renameTeam(names, team, placeType) {
  const real = teamNames(team, placeType);
  const tree = TREES[team];
  if (!real || !names || real === tree) return names;
  return Object.fromEntries(Object.entries(names).map(([lang, text]) => [lang, tree[lang] && typeof text === "string" ? text.replace(tree[lang], real[lang]) : text]));
}
