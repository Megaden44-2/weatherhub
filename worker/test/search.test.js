// City search (public/search.js) against the real place files in public/data/places.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const PUBLIC = new URL("../../public/", import.meta.url);
let findPlaces, resolve, normalize;
before(async () => {
  globalThis.fetch = async (path) => {
    try {
      const body = await readFile(new URL(path.slice(1), PUBLIC));
      return { ok: true, json: async () => JSON.parse(body) };
    } catch {
      return { ok: false, json: async () => null };
    }
  };
  ({ findPlaces, resolve, normalize } = await import("../../public/search.js"));
});

const go = async (text) => (await resolve(text))?.label ?? null;

test("names match like the build script's keys", () => {
  assert.equal(normalize("Coeur d'Alene"), "coeur dalene");
  assert.equal(normalize("  St. Louis "), "st louis");
  assert.equal(normalize("Española"), "espanola");
});

test("Enter on a name opens the biggest place, or the one in the named state", async () => {
  assert.equal(await go("Portland"), "Portland, OR");
  assert.equal(await go("Portland, ME"), "Portland, ME");
  assert.equal(await go("portland me"), "Portland, ME");
  assert.equal(await go("Portland Maine"), "Portland, ME");
  assert.equal(await go("kansas city ks"), "Kansas City, KS");
  assert.equal(await go("Washington"), "Washington, DC");
  assert.equal(await go("New York NY"), "New York, NY");
});

test("other spellings and nicknames", async () => {
  assert.equal(await go("saint louis"), "St. Louis, MO");
  assert.equal(await go("Mt Pleasant SC"), "Mount Pleasant, SC");
  assert.equal(await go("nyc"), "New York, NY");
  assert.equal(await go("la"), "Los Angeles, CA");
  assert.equal(await go("Brooklyn"), "Brooklyn, NY");
  assert.equal(await go("Boise"), "Boise, ID");
  assert.equal(await go("Ventura"), "Ventura, CA");
});

test("zips pass through; junk matches nothing", async () => {
  assert.deepEqual(await resolve("98101"), { zip: "98101", label: "98101" });
  assert.equal(await resolve("9810"), null);
  assert.equal(await resolve("Xyzzyville"), null);
});

test("suggestions: exact name first, then biggest, no duplicate places", async () => {
  const list = await findPlaces("springfield");
  assert.equal(list.length, 8);
  assert.equal(list[0].label, "Springfield, MO");
  assert.ok(list.every((p) => /^\d{5}$/.test(p.zip)));
  assert.equal(new Set(list.map((p) => p.label)).size, list.length);
  assert.deepEqual((await findPlaces("st louis", 3)).map((p) => p.label), ["St. Louis, MO", "St. Louis, MI", "St. Louis, OK"]);
});
