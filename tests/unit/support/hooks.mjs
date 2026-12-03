// Sends every import of src/config/database.js (and plans.js's own "./database.js") to the stand-in.
const FAKE = new URL("./fakeDatabase.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
  const fromConfig = specifier === "./database.js" && context.parentURL?.includes("/src/config/");
  if (specifier.endsWith("config/database.js") || fromConfig) return { url: FAKE, shortCircuit: true };
  return next(specifier, context);
}
