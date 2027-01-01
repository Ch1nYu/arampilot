// Rebuilds src/data/mayhem-guide.json: the bundled augment and core-item reference for ARAM: Mayhem.
//
//   node scripts/update-mayhem-guide.mjs
//
// Run once per patch by a maintainer; the app itself never contacts these sites.
// Three requests go to AramMeta (tier list, augment stats, one champion page), four to CommunityDragon.
// Any failed check exits with 1 and leaves the existing file untouched.
import { readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const ARAMMETA = "https://arammeta.com";
const CDRAGON = "https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/zh_tw/v1";
const CDRAGON_DELAY_MS = 1000; // robots.txt Crawl-delay
const OUTPUT = fileURLToPath(new URL("../src/data/mayhem-guide.json", import.meta.url));

export const QUEUE_ID = 2400;
/** Arena's 寶石手套; the Mayhem augment of the same name is 1048. */
const ARENA_JEWELED_GAUNTLET = 48;
const MAX_BYTES = 50 * 1024;
const RARITIES = { prismatic: "kPrismatic", gold: "kGold", silver: "kSilver" };
const TOP_N = 3;
/** Below either limit a high score is mostly luck: 0.0003 of a champion's picks once made the top three. */
const MIN_PICK = 0.01;
const MIN_GAMES = 200;
const CORE_ITEMS = 2;

function check(ok, message) {
  if (!ok) throw new Error(message);
}

const named = (entry, key) => typeof entry?.[key] === "string" && entry[key].trim() !== "";

/** The JSON object assigned to `window.__ARAM_BUILD__` in a champion page. */
export function parseBuildData(html) {
  const found = html.match(/window\.__ARAM_BUILD__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
  check(found, "champion page has no window.__ARAM_BUILD__");
  return JSON.parse(found[1]);
}

/** Special-event augments are in the KIWI pool and marked gold, but a normal game does not offer them. */
export function isOrdinaryAugment(augment) {
  return named(augment, "nameTRA") && augment.rarity !== "kEventChoice" && !augment.augmentNameId.startsWith("GoH_");
}

const byScore = (rows) => [...rows].sort((a, b) => b.score - a.score);

/**
 * AramMeta's own order (`score`, best first) over the ordinary augments with enough picks. Rarer ones,
 * in the same order, only fill what is missing; `filled` counts them.
 */
export function recommend(rows, augmentById) {
  const ordinary = byScore(rows.filter((row) => augmentById.has(row.id) && isOrdinaryAugment(augmentById.get(row.id))));
  const common = (row) => row.pick >= MIN_PICK && row.g >= MIN_GAMES;
  const solid = ordinary.filter(common).slice(0, TOP_N);
  const filler = ordinary.filter((row) => !common(row)).slice(0, TOP_N - solid.length);
  return { picked: [...solid, ...filler], filled: filler.length };
}

/** Trim the sources to ids and pick rates; throws on the first thing that does not add up. */
export function buildGuide({ tierList, augmentStats, buildData, augments, items, augmentLists, queues, generatedAt, onFill = () => {} }) {
  const queue = Object.values(queues).find((q) => q.id === QUEUE_ID);
  const roster = queue?.viableChampionRoster ?? [];
  check(roster.length > 0, `queue ${QUEUE_ID} has no viableChampionRoster`);

  const patchPrefix = tierList.patch_prefix;
  const patch = buildData.shortPatchZh;
  check(/^\d+\.\d+$/.test(patchPrefix ?? "") && /^\d+\.\d+$/.test(patch ?? ""), "patch version is missing");
  check(patchPrefix.split(".")[1] === patch.split(".")[1], `patch mismatch: tier list ${patchPrefix}, page ${patch}`);

  const poolNames = augmentLists.find((l) => l.modeName === "KIWI")?.augmentList ?? [];
  const pool = new Set(poolNames.map((path) => path.split("/").pop()));
  check(pool.size > 0, "augment-lists.json has no KIWI pool");
  const augmentById = new Map(augments.map((a) => [a.id, a]));
  const itemById = new Map(items.map((i) => [i.id, i]));

  const champions = {};
  for (const id of [...roster].sort((a, b) => a - b)) {
    const top = tierList.champs[id]?.top;
    check(top, `champion ${id} is missing from the tier list`);
    const picks = {};
    for (const [rarity, sourceKey] of Object.entries(RARITIES)) {
      const all = augmentStats[id]?.[sourceKey] ?? [];
      check(
        all.every((r) => [r.score, r.pick, r.g].every(Number.isFinite)),
        `champion ${id}: ${rarity} stats lack score, pick or games`,
      );
      // The site's own top three must be what sorting by score gives, or the order means something else now.
      const published = (top[sourceKey] ?? []).map((r) => r.id).join();
      check(published === byScore(all).slice(0, TOP_N).map((r) => r.id).join(), `champion ${id}: ${rarity} order is not by score`);
      const { picked: rows, filled } = recommend(all, augmentById);
      if (filled) onFill(id, rarity, filled);
      check(new Set(rows.map((r) => r.id)).size === TOP_N, `champion ${id}: ${rarity} needs ${TOP_N} distinct augments`);
      picks[rarity] = rows.map((row) => {
        const augment = augmentById.get(row.id);
        check(row.id !== ARENA_JEWELED_GAUNTLET, `champion ${id}: Arena augment ${row.id}`);
        check(named(augment, "nameTRA"), `augment ${row.id} has no zh_TW name`);
        check(pool.has(augment.augmentNameId), `augment ${row.id} is not in the KIWI pool`);
        check(augment.rarity === sourceKey, `augment ${row.id} is ${augment.rarity}, listed as ${sourceKey}`);
        check(row.pick >= 0 && row.pick <= 1, `augment ${row.id}: bad pick rate`);
        return [row.id, row.pick];
      });
    }
    const coreItems = buildData.championCores?.[id] ?? [];
    check(
      coreItems.length === CORE_ITEMS && new Set(coreItems).size === CORE_ITEMS,
      `champion ${id} needs ${CORE_ITEMS} distinct core items`,
    );
    for (const item of coreItems) check(named(itemById.get(item), "name"), `item ${item} has no zh_TW name`);
    champions[id] = { augments: picks, coreItems };
  }

  return {
    schemaVersion: 1,
    mode: `queue:${QUEUE_ID}`,
    patch,
    patchPrefix,
    generatedAt,
    source: { name: "AramMeta", url: "https://arammeta.com/?ref=arampilot", attribution: "Data: AramMeta" },
    champions,
  };
}

/** One champion per line, so a patch update is a readable diff. */
export function serialize(guide) {
  const { champions, ...head } = guide;
  const lines = Object.entries(champions).map(([id, c]) => `${JSON.stringify(id)}:${JSON.stringify(c)}`);
  const text = `${JSON.stringify(head).slice(0, -1)},"champions":{\n${lines.join(",\n")}\n}}\n`;
  check(!/"(wr|rawWr|winRate|score|lift)"/i.test(text), "win rates and scores must not be in the output");
  check(Buffer.byteLength(text) < MAX_BYTES, `output is ${Buffer.byteLength(text)} bytes, limit ${MAX_BYTES}`);
  return text;
}

async function get(url) {
  const res = await fetch(url, { headers: { "User-Agent": "mayhem-guide-updater/1.0" }, signal: AbortSignal.timeout(60_000) });
  check(res.ok, `${url}: HTTP ${res.status}`);
  return res;
}

async function main() {
  const tierList = await (await get(`${ARAMMETA}/api/tier-list.json`)).json();
  const augmentStats = await (await get(`${ARAMMETA}/api/champions/augment-stats.json`)).json();
  const buildData = parseBuildData(await (await get(`${ARAMMETA}/champions/ahri/`)).text());
  const tables = [];
  for (const name of ["cherry-augments", "items", "augment-lists", "queues"]) {
    if (tables.length) await new Promise((done) => setTimeout(done, CDRAGON_DELAY_MS));
    tables.push(await (await get(`${CDRAGON}/${name}.json`)).json());
  }
  const [augments, items, augmentLists, queues] = tables;
  const fills = [];
  const guide = buildGuide({
    tierList, augmentStats, buildData, augments, items, augmentLists, queues,
    generatedAt: new Date().toISOString(),
    onFill: (id, rarity, count) => fills.push(`${id} ${rarity} +${count}`),
  });
  const text = serialize(guide);

  const before = await readFile(OUTPUT, "utf8").catch(() => "");
  await writeFile(`${OUTPUT}.tmp`, text);
  await rename(`${OUTPUT}.tmp`, OUTPUT);

  const used = Object.values(guide.champions);
  const augmentIds = new Set(used.flatMap((c) => Object.values(c.augments).flat().map(([id]) => id)));
  const itemIds = new Set(used.flatMap((c) => c.coreItems));
  console.log(`${before ? "updated" : "created"} ${OUTPUT}`);
  console.log(`patch ${guide.patch} · ${used.length} champions · ${augmentIds.size} augments · ${itemIds.size} items · ${Buffer.byteLength(text)} bytes`);
  const picks = used.flatMap((c) => Object.values(c.augments).flat().map(([, pick]) => pick));
  console.log(`lowest pick rate ${Math.min(...picks)} · filled below the limits: ${fills.length ? fills.join(", ") : "none"}`);
  console.log(`1048 = ${augments.find((a) => a.id === 1048)?.nameTRA}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`mayhem guide not updated: ${error.message}`);
    process.exit(1);
  });
}
