import test from "node:test";
import assert from "node:assert/strict";
import { titleIndexHits, titleSimilarity } from "../src/media.js";
import { MultiProvider } from "../src/providers/multi.js";

test("title index finds the same names as a full titleSimilarity scan", () => {
  const names = [
    "Oppenheimer.2023.1080p.BluRay.srt",
    "Oppenheimr.2023.720p.WEB.srt",
    "The.Batman.2022.WEB-DL.srt",
    "Batman.Begins.2005.srt",
    "Spider-Man.Across.the.Spider-Verse.2023.srt",
    "Fast.X.2023.srt",
    "24.S01E01.srt",
    "Dune.Part.Two.2024.srt"
  ].map((name) => ({ name }));
  for (const title of ["Oppenheimer", "The Batman", "Spider-Man Across the Spider-Verse", "Fast X", "Dune Part Two", "Nothing Here"]) {
    const full = names.filter((item) => titleSimilarity(title, item.name) >= 0.55).map((item) => item.name);
    const indexed = titleIndexHits(names, (item) => item.name, title)
      .filter((item) => titleSimilarity(title, item.name) >= 0.55).map((item) => item.name);
    assert.deepEqual(indexed, full, title);
  }
  // A misspelt long word still matches; a title with no usable words sees every item.
  assert.ok(titleIndexHits(names, (item) => item.name, "Oppenheimer").some((item) => item.name.startsWith("Oppenheimr")));
  assert.equal(titleIndexHits(names, (item) => item.name, "24").length, names.length);
});

test("a source whose site is gone (bad certificate) is paused after repeated failures", async () => {
  let calls = 0;
  const gone = {
    id: "gone",
    async search() {
      calls += 1;
      const error = new TypeError("fetch failed");
      error.cause = { code: "ERR_TLS_CERT_ALTNAME_INVALID" };
      throw error;
    }
  };
  const multi = new MultiProvider([gone], { circuitThreshold: 2 });
  const context = { media: { type: "movie", imdbId: "1" }, extra: {} };
  await multi.searchSnapshot(context, 1);
  await multi.searchSnapshot(context, 1);
  const third = await multi.searchSnapshot(context, 1);
  assert.equal(calls, 2);
  assert.equal(third.providers.gone.status, "skipped");
  assert.equal(third.complete, true);
});

test("a timeout alone never pauses a source", async () => {
  let calls = 0;
  const slow = { id: "slow", async search() { calls += 1; const error = new Error("timeout"); error.name = "TimeoutError"; throw error; } };
  const multi = new MultiProvider([slow], { circuitThreshold: 1 });
  const context = { media: { type: "movie", imdbId: "1" }, extra: {} };
  await multi.searchSnapshot(context, 1);
  await multi.searchSnapshot(context, 1);
  assert.equal(calls, 2);
});

test("files from the show's own SubDL entry are kept under another title of the show", async () => {
  const { scoreCandidate } = await import("../src/ranker.js");
  const context = { media: { type: "series", imdbId: "21209876", season: 1, episode: 4, catalogTitle: "Solo Leveling", releaseTitle: "solo leveling", absoluteEpisode: 4 }, extra: { filename: "Solo.Leveling.S01E04.1080p.WEB-DL.mkv" } };
  const file = { provider: "subdl", fileName: "Ore dake Level Up na Ken - 04 [Crunchyroll].srt", release: "Ore dake Level Up na Ken - 04 [Crunchyroll]", language: "ar", featureDetails: { episodeNumber: 4 } };
  assert.equal(scoreCandidate(file, context), null, "an unknown title alone is still rejected");
  assert.ok(scoreCandidate({ ...file, entryMatched: true }, context));
  assert.equal(scoreCandidate({ ...file, entryMatched: true, fileName: "Ore dake Level Up na Ken - 05 [Crunchyroll].srt", featureDetails: { episodeNumber: 5 } }, context), null, "another episode is still rejected");
});
