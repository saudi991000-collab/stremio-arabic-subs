import { createHash } from "node:crypto";
import { normalizeSubtitle } from "./subtitle.js";
import { alignTimelines, compareSpeechActivity, compareTimelines, inspectStyling, mapTime, parseTimeline } from "./timing.js";
import { assessSubtitle, extractCues } from "./quality.js";
import { releaseFit } from "./ranker.js";

export { compareSpeechActivity, compareTimelines };

export function normalizedSubtitleCacheKey({ provider, ref, season, episode }) {
  return `subtitle:v12:verified:${provider}:${ref}:${season || ""}:${episode || ""}`;
}

export function verdictKey(candidate, context) {
  return `verdict:v1:${candidate.provider}:${String(candidate.downloadRef ?? candidate.fileId)}:${context.media.season || ""}:${context.media.episode || ""}`;
}

function subtitleCacheKey(candidate, context) {
  return normalizedSubtitleCacheKey({
    provider: candidate.provider,
    ref: candidate.downloadRef ?? candidate.fileId,
    season: context.media.season,
    episode: context.media.episode
  });
}

// Errors that say nothing about the subtitle itself. They must never be
// remembered as a rejection, or a slow provider would permanently lose its
// results (one cause of "25 results, then 2, then 9").
export function isTransientError(error) {
  const message = String(error?.message || error);
  // HTTP 403 from a download is a block of this server (anti-bot, daily
  // limit), not a verdict on the file: OpenSubtitles.org answered 403 to the
  // add-on's server and its subtitles were rejected for two weeks.
  return error?.name === "TimeoutError" || error?.name === "AbortError" || error?.retryable === true || error?.rateLimited === true ||
    /timeout|timed out|aborted|deadline|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket|HTTP 5\d\d|HTTP 429|HTTP 403|quota|rate limit/i.test(message);
}

// Rejections stored by 3.6/3.7.0 for reasons that were not about the file
// (a temporary 403 block, an episode-scoped file mistaken for a season pack)
// are checked again instead of hiding the subtitle for two weeks.
export function retryableRejection(verdict) {
  return Boolean(verdict && verdict.ok === false && /HTTP 403|Season pack does not contain requested episode/i.test(String(verdict.reason || "")));
}

function contentHash(cues) {
  // Ignore whitespace/punctuation/markup differences only; any change in the
  // words or numbers means a different file.
  const text = cues.map((cue) => cue.text.replace(/[\s\p{P}\p{S}]/gu, "")).filter(Boolean).join("|");
  return createHash("sha1").update(text).digest("hex").slice(0, 20);
}

export async function inspectDownloaded(buffer, candidate, context, options = {}) {
  const normalized = normalizeSubtitle(buffer, {
    season: context.media.season,
    episode: context.media.episode,
    fileName: options.fileName || candidate.fileName,
    fps: candidate.fps,
    requireArabic: options.requireArabic !== false,
    requireEpisodeEntry: Boolean(candidate.reasons?.includes("season-pack") && candidate.episodeScoped !== true),
    preserveFormat: false,
    allowFormatMismatch: true
  });
  const text = normalized.buffer.toString("utf8");
  const cues = extractCues(text);
  return { normalized, text, cues };
}

async function loadNormalized(candidate, context, provider, cache, { requireArabic = true, signal } = {}) {
  const key = subtitleCacheKey(candidate, context);
  let buffer = await cache.getFile(key);
  let inspected;
  if (buffer) {
    inspected = await inspectDownloaded(buffer, candidate, context, { requireArabic });
  } else {
    const downloaded = await provider.download({
      provider: candidate.provider,
      ref: candidate.downloadRef ?? candidate.fileId,
      season: context.media.season,
      episode: context.media.episode
    }, { signal });
    inspected = await inspectDownloaded(downloaded.buffer, candidate, context, { requireArabic, fileName: downloaded.fileName || candidate.fileName });
    buffer = inspected.normalized.buffer;
    await cache.setFile(key, buffer);
  }
  const { normalized, text, cues } = inspected;
  return {
    candidate,
    buffer: normalized.buffer,
    extension: normalized.extension,
    analysis: normalized.analysis,
    cues,
    timeline: parseTimeline(text, { dialogueOnly: true }),
    styling: inspectStyling(text, normalized.extension)
  };
}

export async function loadReference(context, provider, cache, options = {}) {
  if ((!context.extra.videoHash && !context.extra.filename) || typeof provider.findTimingReference !== "function") return null;
  const candidate = await provider.findTimingReference(context, options);
  if (!candidate) return null;
  const loaded = await loadNormalized(candidate, context, provider, cache, { requireArabic: false, signal: options.signal });
  return { ...loaded, kind: candidate.timingReferenceKind, source: `subtitle-${candidate.timingReferenceKind}` };
}

// Several references for the same video. Each one is loaded on its own;
// one that fails to download is simply left out.
export async function loadReferences(context, provider, cache, options = {}) {
  if (!context.extra.videoHash && !context.extra.filename) return [];
  if (typeof provider.findTimingReferences !== "function") {
    const single = await loadReference(context, provider, cache, options).catch(() => null);
    return single ? [single] : [];
  }
  const found = await provider.findTimingReferences(context, { signal: options.signal, limit: options.limit || 3 }).catch(() => []);
  const loaded = await Promise.all(found.map((candidate) => loadNormalized(candidate, context, provider, cache, { requireArabic: false, signal: options.signal })
    .then((item) => ({ ...item, kind: candidate.timingReferenceKind, releaseScore: Number(candidate.timingReferenceReleaseScore) || 0, source: `subtitle-${candidate.timingReferenceKind}` }))
    .catch(() => null)));
  return loaded.filter(Boolean);
}

const EXACT_REFERENCE_KINDS = ["exact-hash", "embedded", "embedded-sample", "audio-whisper"];

function referenceRank(kind) {
  return EXACT_REFERENCE_KINDS.includes(kind) ? 2 : kind === "vad" ? 0 : 1;
}

// Median distance (seconds) between where two corrections put the same cues.
export function transformDistance(a, b, cues) {
  const starts = cues.map((cue) => cue.start).sort((x, y) => x - y);
  if (!starts.length) return Infinity;
  const samples = Array.from({ length: 11 }, (_, index) => starts[Math.min(starts.length - 1, Math.floor(index * (starts.length - 1) / 10))]);
  const differences = samples.map((value) => Math.abs(mapTime(value, a) - mapTime(value, b))).sort((x, y) => x - y);
  return differences[Math.floor(differences.length / 2)];
}

function asTransform(alignment) {
  return alignment.segments ? { segments: alignment.segments } : { scale: alignment.scale ?? 1, offset: alignment.offset ?? 0 };
}

// Aligns the candidate against every reference and keeps a correction only
// when the references agree. Two English files that disagree mean at least
// one belongs to another cut: no correction is trusted then.
export function consensusAlignment(references, timeline) {
  const results = references
    .filter((reference) => reference?.timeline?.length)
    .map((reference) => {
      const kind = reference.kind || reference.candidate?.timingReferenceKind;
      return { kind, releaseScore: Number(reference.releaseScore) || 0, alignment: alignTimelines(reference.timeline, timeline, { windows: reference.windows, kind }) };
    });
  if (!results.length) return null;
  const usable = results.filter((item) => item.alignment.confidence >= 0.35)
    .sort((a, b) => referenceRank(b.kind) - referenceRank(a.kind) || (b.releaseScore || 0) - (a.releaseScore || 0) || b.alignment.confidence - a.alignment.confidence);
  if (!usable.length) {
    // Keep the strongest negative evidence (a mismatch against the video itself).
    return { ...results.sort((a, b) => referenceRank(b.kind) - referenceRank(a.kind))[0], agreeing: 0, conflicting: 0 };
  }
  const primary = usable[0];
  const others = usable.slice(1);
  if (!others.length) return { ...primary, agreeing: 0, conflicting: 0 };
  const primaryTransform = asTransform(primary.alignment);
  let agreeing = 0;
  let conflicting = 0;
  for (const other of others) {
    const distance = transformDistance(primaryTransform, asTransform(other.alignment), timeline);
    if (distance <= 0.35) agreeing += 1;
    // A weaker kind (an English release file against the video's own audio)
    // cannot overrule a stronger one, only confirm it.
    else if (referenceRank(other.kind) >= referenceRank(primary.kind) && other.alignment.confidence >= primary.alignment.confidence * 0.8) conflicting += 1;
  }
  let confidence = primary.alignment.confidence;
  if (conflicting > agreeing) confidence = Math.min(confidence, 0.45);
  else if (agreeing) confidence = Math.max(confidence, Math.min(0.99, confidence + 0.12 * agreeing));
  const kind = agreeing && referenceRank(primary.kind) < 2 ? "consensus" : primary.kind;
  return { kind, releaseScore: primary.releaseScore, alignment: { ...primary.alignment, confidence }, agreeing, conflicting };
}

function verdictFrom(inspected, assessment, options) {
  return {
    ok: assessment.accepted && !(options.tooLong),
    reason: !assessment.accepted ? `quality:${assessment.verdict}` : options.tooLong ? "series-subtitle-duration-mismatch" : "",
    actualFormat: inspected.extension,
    styled: inspected.styling.styled,
    styleStrength: inspected.styling.strength,
    styleFeatures: inspected.styling.features,
    cueCount: inspected.analysis.cueCount,
    durationSeconds: Math.round(inspected.analysis.durationSeconds),
    contentHash: contentHash(inspected.cues),
    packEpisodeVerified: Boolean(options.packEpisodeVerified),
    quality: {
      verdict: assessment.verdict,
      humanScore: Number(assessment.humanScore.toFixed(3)),
      arabicRatio: Number(assessment.arabicRatio.toFixed(3)),
      reasons: assessment.reasons.slice(0, 8),
      bilingual: assessment.bilingual
    }
  };
}

function applyVerdict(candidate, verdict) {
  const reasons = [...(candidate.reasons || [])];
  let confidence = candidate.confidence;
  if (verdict.styled) {
    confidence += Math.min(8, 3 + (verdict.styleStrength || 0));
    reasons.push("rich-styling");
  }
  if (verdict.quality?.reasons?.length) reasons.push(...verdict.quality.reasons.map((reason) => `q:${reason}`));
  // The archive was opened and the requested episode was found by name: a
  // verified season pack is as reliable as a single-episode file.
  if (reasons.includes("season-pack") && verdict.packEpisodeVerified) {
    confidence = Math.max(confidence, 72);
    reasons.push("pack-episode-verified");
  }
  return {
    ...candidate,
    reasons,
    confidence,
    actualFormat: verdict.actualFormat,
    styled: Boolean(verdict.styled),
    styleStrength: verdict.styleStrength || 0,
    styleFeatures: verdict.styleFeatures || [],
    humanScore: verdict.quality?.humanScore,
    contentHash: verdict.contentHash,
    cueCount: verdict.cueCount,
    subtitleDurationSeconds: verdict.durationSeconds,
    deepAnalyzed: true
  };
}

function sameReleaseReference(combined) {
  return Number(combined?.releaseScore) >= 200;
}

function applyTiming(candidate, inspected, references) {
  const list = (Array.isArray(references) ? references : [references]).filter((reference) => reference?.timeline?.length);
  if (!list.length || !inspected?.timeline?.length) return candidate;
  const combined = consensusAlignment(list, inspected.timeline);
  if (!combined) return candidate;
  const { kind } = combined;
  let { alignment } = combined;
  const exactReference = EXACT_REFERENCE_KINDS.includes(kind);
  // A reference carrying the video's exact release name is the video's own
  // timeline. A tight fit to it (small error, most anchors agreeing) is
  // trusted even when the overall score is modest: measured on real files,
  // such fits were within 0.1-0.3 s while scoring 0.49-0.6, below the bar.
  const sameRelease = sameReleaseReference(combined);
  if (sameRelease && alignment.model !== "none" && alignment.medianError <= 0.3 && alignment.inliers >= 5 && alignment.outlierRatio <= 0.35) {
    alignment = { ...alignment, confidence: Math.max(alignment.confidence, 0.72) };
  }
  const reasons = [...candidate.reasons];
  if (combined.agreeing) reasons.push("timing-consensus");
  // Against the video's own release, a file that fits only part of the
  // episode (many checkpoints off the line) is cut for another version: no
  // single correction fixes it, so it is listed below the others.
  if (sameRelease && alignment.model !== "none" && alignment.anchors >= 8 && alignment.outlierRatio > 0.35) {
    reasons.push("timing-conflict", "timing-partial");
    // Its partial correction would be wrong for the rest of the episode.
    alignment = { ...alignment, confidence: Math.min(alignment.confidence, 0.3) };
  }
  if (combined.conflicting > combined.agreeing) reasons.push("timing-conflict");
  let confidence = candidate.confidence;
  if (alignment.confidence >= 0.75) {
    confidence += exactReference ? 18 : 12;
    reasons.push("timing-reference");
  } else if (alignment.confidence >= 0.55) {
    confidence += exactReference ? 11 : 7;
    reasons.push("timing-reference");
  } else if (alignment.confidence >= 0.35) {
    confidence += exactReference ? 4 : 2;
    reasons.push("timing-reference-weak");
  } else if ((exactReference || sameRelease) && alignment.anchors >= 5 && alignment.inliers <= 1) {
    // The reference is the playing video itself and no consistent mapping
    // exists: almost always a different cut or a different episode.
    confidence -= 18;
    reasons.push("timing-mismatch");
  }
  return {
    ...candidate,
    reasons,
    confidence,
    timingScore: alignment.confidence,
    timingModel: alignment.model,
    timingScale: alignment.scale ?? 1,
    timingOffset: alignment.offset ?? 0,
    timingSegments: alignment.segments,
    timingAnchors: alignment.anchors,
    timingInliers: alignment.inliers,
    timingOutlierRatio: alignment.outlierRatio,
    timingError: alignment.medianError,
    timingReferenceKind: kind
  };
}

function finalize(candidate) {
  const reasons = candidate.reasons || [];
  const confidence = reasons.includes("exact-hash") ? 100 : Math.max(5, Math.min(99, Math.round(candidate.confidence)));
  const tier = reasons.includes("exact-hash") ? 4 : reasons.some((reason) => ["exact-release", "strong-release-match"].includes(reason)) ? 3 : confidence >= 70 ? 2 : 1;
  return { ...candidate, confidence, tier };
}

function presentationTier(candidate) {
  if (candidate.downloadFailed) return 0;
  if (candidate.reasons?.includes("exact-hash")) return 5;
  if ((candidate.timingScore || 0) >= 0.75) return 4;
  if (candidate.styled && candidate.confidence >= 65 && !candidate.reasons?.includes("timing-mismatch")) return 3;
  if (candidate.reasons?.some((reason) => ["exact-release", "strong-release-match"].includes(reason))) return 2;
  if (candidate.deepAnalyzed) return 2;
  return 1;
}

export function sortDeepCandidates(candidates) {
  return [...candidates].sort((a, b) =>
    presentationTier(b) - presentationTier(a) ||
    b.confidence - a.confidence ||
    Number(Boolean(b.styled)) - Number(Boolean(a.styled)) ||
    (b.styleStrength || 0) - (a.styleStrength || 0) ||
    b.syncScore - a.syncScore ||
    b.qualityScore - a.qualityScore ||
    `${a.provider}:${a.fileId}`.localeCompare(`${b.provider}:${b.fileId}`)
  );
}

function within(promise, milliseconds) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error("deep-analysis-timeout"), { name: "TimeoutError" })), Math.max(1, milliseconds));
    promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/**
 * Downloads and inspects candidates within a time budget.
 *
 * Results per candidate:
 * - verified (deepAnalyzed: true) with format, styling, human-translation
 *   assessment and, when a reference timeline exists, an alignment model;
 * - rejected (dropped) when the file itself is wrong: not Arabic, machine
 *   translated, wrong episode, HTML, implausible duration. Rejections are
 *   remembered in `verdicts` so later requests do not download them again;
 * - pending (validationPending: true) when the download timed out or the
 *   provider was temporarily unavailable. Pending is never remembered.
 */
export async function deepAnalyzeCandidates(candidates, context, provider, cache, options = {}) {
  const limit = Math.min(candidates.length, Math.max(0, options.limit || 0));
  if (!limit || typeof provider.download !== "function") return candidates;
  const verdicts = options.verdicts;
  const timeoutMs = Math.max(500, Number(options.timeoutMs) || 18000);
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const stopTimer = setTimeout(() => controller.abort(Object.assign(new Error("deep-analysis-timeout"), { name: "TimeoutError" })), timeoutMs + 50);
  stopTimer.unref?.();

  // Pick across providers first so a slow provider cannot monopolise the budget.
  const selected = [];
  const selectedSet = new Set();
  const providers = new Set();
  for (const candidate of candidates) {
    const providerId = candidate.provider || "default";
    if (providers.has(providerId)) continue;
    selected.push(candidate);
    selectedSet.add(candidate);
    providers.add(providerId);
    if (selected.length >= limit) break;
  }
  for (const candidate of candidates) {
    if (selected.length >= limit) break;
    if (!selectedSet.has(candidate)) {
      selected.push(candidate);
      selectedSet.add(candidate);
    }
  }

  let references = options.reference ? [options.reference] : [];
  // With no download allowed (a cached list answering at once) a reference
  // can never be applied, and loading one cost the player up to 3 s.
  if (!references.length && options.loadReference !== false && options.maxDownloads !== 0) {
    const referenceBudget = Math.min(Number(options.referenceTimeoutMs) || 4500, Math.max(500, (deadline - Date.now()) * 0.45));
    references = await within(loadReferences(context, provider, cache, { signal: controller.signal, limit: options.referenceLimit || 3 }), referenceBudget).catch(() => []);
  }
  const reference = references[0] || null;
  // Arabic files matched to this exact video by hash (or exact release when no
  // English reference is available) can align other Arabic translations.
  const arabicReferences = [];
  const arabicReleaseReferences = [];
  const bases = new Array(selected.length);
  const inspections = new Array(selected.length);
  const preferences = options.preferences || {};
  const prefetchedVerdicts = verdicts && typeof verdicts.getMany === "function"
    ? await within(verdicts.getMany(selected.map((candidate) => verdictKey(candidate, context))), Math.min(1200, Math.max(300, deadline - Date.now()))).catch(() => null)
    : null;
  const results = new Array(selected.length);
  let cursor = 0;
  let downloadsStarted = 0;
  const workers = Array.from({ length: Math.min(options.concurrency || 10, selected.length) }, async () => {
    while (cursor < selected.length) {
      const index = cursor;
      cursor += 1;
      const candidate = selected[index];
      // Background runs step aside while a user is waiting for a listing: on
      // a fraction-of-a-CPU instance, parsing subtitles here starved the
      // event loop and the user's provider searches never completed.
      while (options.shouldPause?.() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (Date.now() >= deadline) {
        results[index] = { ...candidate, deepAnalyzed: false, validationPending: true };
        continue;
      }
      const vKey = verdictKey(candidate, context);
      const remembered = prefetchedVerdicts ? prefetchedVerdicts.get(vKey) : verdicts ? await verdicts.get(vKey).catch(() => undefined) : undefined;
      if (remembered && !remembered.ok && !retryableRejection(remembered)) {
        results[index] = null;
        continue;
      }
      try {
        let inspected = null;
        if (!remembered && options.skipProviders?.has(candidate.provider)) {
          results[index] = { ...candidate, deepAnalyzed: false, validationPending: true };
          continue;
        }
        const needsDownload = !remembered || (reference && options.syncWithReference !== false);
        // Downloading and parsing is CPU-heavy; inside a listing only a few
        // new files are inspected. Already-verified files cost nothing.
        const cachedBuffer = needsDownload && cache?.getFile ? await cache.getFile(subtitleCacheKey(candidate, context)).catch(() => null) : null;
        if (needsDownload && !cachedBuffer && Number.isFinite(options.maxDownloads)) {
          if (downloadsStarted >= options.maxDownloads) {
            // An already-verified file stays verified; it is only not re-timed.
            results[index] = remembered
              ? finalize(applyVerdict(candidate, remembered))
              : { ...candidate, deepAnalyzed: false, validationPending: true };
            continue;
          }
          downloadsStarted += 1;
        }
        if (needsDownload) {
          inspected = await within(loadNormalized(candidate, context, provider, cache, { signal: controller.signal }), deadline - Date.now());
        }
        let verdict = remembered;
        if (!verdict) {
          const assessment = assessSubtitle(inspected.buffer.toString("utf8"), {
            fileName: candidate.fileName,
            release: candidate.release,
            comment: candidate.comment,
            expectedDurationSeconds: options.expectedDurationSeconds,
            allowMachineTranslated: preferences.allowMachineTranslated,
            allowBilingual: preferences.allowBilingual !== false,
            metadataMachineTranslated: Boolean(candidate.machineTranslated || candidate.aiTranslated)
          });
          const tooLong = context.media.type === "series" && Number(options.maxSeriesSubtitleSeconds) > 0 &&
            inspected.analysis.durationSeconds > Number(options.maxSeriesSubtitleSeconds);
          verdict = verdictFrom(inspected, assessment, { tooLong, packEpisodeVerified: Boolean(candidate.reasons?.includes("season-pack")) });
          await verdicts?.set(verdictKey(candidate, context), verdict);
        }
        if (!verdict.ok) {
          results[index] = null;
          continue;
        }
        let analyzed = applyVerdict(candidate, verdict);
        if (inspected) {
          bases[index] = analyzed;
          inspections[index] = inspected;
          if (candidate.reasons?.includes("exact-hash") && inspected.timeline.length >= 20) {
            arabicReferences.push({ timeline: inspected.timeline, kind: "exact-hash", source: "arabic-exact-hash" });
          } else if (!references.length && (candidate.reasons?.includes("exact-release") || releaseFit(candidate) >= 180) && inspected.timeline.length >= 20) {
            arabicReleaseReferences.push({ timeline: inspected.timeline, kind: "release", source: "arabic-release-match", ownerIndex: index });
          }
          analyzed = applyTiming(analyzed, inspected, references);
        }
        results[index] = finalize(analyzed);
        // Let pending network I/O run between CPU-heavy files in background mode.
        if (options.shouldPause) await new Promise((resolve) => setTimeout(resolve, 25));
      } catch (error) {
        if (isTransientError(error) || controller.signal.aborted) {
          results[index] = { ...candidate, deepAnalyzed: false, validationPending: true };
        } else {
          // The provider answered but the file is unusable (invalid format,
          // wrong episode in the archive, HTML page, not Arabic...). Keep it,
          // demoted and flagged, so it is never listed or used as a fallback.
          await verdicts?.set(verdictKey(candidate, context), { ok: false, reason: String(error?.message || error).slice(0, 160) });
          results[index] = {
            ...candidate,
            confidence: Math.max(5, candidate.confidence - 25),
            tier: 1,
            reasons: [...(candidate.reasons || []), "download-failed"],
            downloadFailed: true,
            deepAnalyzed: false
          };
        }
      }
    }
  });
  await Promise.all(workers);
  clearTimeout(stopTimer);
  const extraArabicRefs = arabicReferences.length ? arabicReferences : (!references.length ? arabicReleaseReferences.slice(0, 2) : []);
  if (extraArabicRefs.length) {
    for (let index = 0; index < selected.length; index += 1) {
      if (!bases[index] || !results[index] || selected[index].reasons?.includes("exact-hash")) continue;
      const refsForIndex = extraArabicRefs.filter((refItem) => refItem.ownerIndex !== index);
      if (!refsForIndex.length) continue;
      results[index] = finalize(applyTiming(bases[index], inspections[index], [...references, ...refsForIndex]));
    }
  }
  controller.abort();
  const analyzed = [];
  for (let index = 0; index < selected.length; index += 1) {
    if (results[index] === null) continue;
    analyzed.push(results[index] || { ...selected[index], deepAnalyzed: false, validationPending: true });
  }
  // Identical files offered by several providers (same words, same length)
  // collapse into one result: the copy whose release name is closest to the
  // video is kept ("[DeadFish] ... [BD]" for a DeadFish video), so the best
  // match is never hidden behind a copy uploaded under another name.
  const sameKey = (candidate) => `${candidate.contentHash}:${Math.round((candidate.subtitleDurationSeconds || 0) / 3)}`;
  const keep = new Map();
  for (const candidate of sortDeepCandidates(analyzed)) {
    if (!candidate.contentHash) continue;
    const current = keep.get(sameKey(candidate));
    if (!current || releaseFit(candidate) > releaseFit(current)) keep.set(sameKey(candidate), candidate);
  }
  const unique = sortDeepCandidates(analyzed).filter((candidate) => !candidate.contentHash || keep.get(sameKey(candidate)) === candidate);
  return sortDeepCandidates([...unique, ...candidates.filter((candidate) => !selectedSet.has(candidate))]);
}
