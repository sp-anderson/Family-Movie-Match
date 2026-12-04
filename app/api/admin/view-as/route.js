import { NextResponse } from "next/server";
import { requireAdmin } from "../../../../lib/adminAuth";
import { redis as kv } from "../../../../lib/redis";
import {
  computeTasteProfileFor,
  RATING_WEIGHTS,
  NO_VOTE_WEIGHT,
  CAST_WEIGHT_MULT,
  KEYWORD_WEIGHT_MULT,
  WRITER_WEIGHT_MULT,
  DIRECTOR_WEIGHT_MULT,
} from "../../../../lib/scoring";

function topAndBottom(affinity, n = 5) {
  const entries = Object.entries(affinity).map(([id, score]) => ({ id, score: Math.round(score * 100) / 100 }));
  return {
    top: [...entries].sort((a, b) => b.score - a.score).slice(0, n),
    bottom: [...entries].sort((a, b) => a.score - b.score).slice(0, n),
  };
}

export async function GET(request) {
  const { authorized } = await requireAdmin();
  if (!authorized) return NextResponse.json({ error: "not authorized" }, { status: 403 });

  const { searchParams } = new URL(request.url);
  const email = (searchParams.get("email") || "").trim().toLowerCase();
  if (!email) return NextResponse.json({ error: "email required" }, { status: 400 });

  const [profile, votes, ratings] = await Promise.all([
    kv.get(`user:${email}:profile`),
    kv.get(`user:${email}:votes`),
    kv.get(`user:${email}:ratings`),
  ]);
  if (!profile) return NextResponse.json({ found: false });

  const voteEntries = Object.entries(votes || {});
  const voteBreakdown = { yes: 0, no: 0, seen: 0 };
  voteEntries.forEach(([, choice]) => {
    if (choice && voteBreakdown[choice] !== undefined) voteBreakdown[choice]++;
  });

  const ratingEntries = Object.entries(ratings || {});
  const recentRatings = ratingEntries
    .sort((a, b) => (b[1].ratedAt || 0) - (a[1].ratedAt || 0))
    .slice(0, 10)
    .map(([movieId, r]) => ({ movieId, ...r }));

  // same inputs the swipe deck uses: ratings, plus "no" swipes on movies in
  // the person's active group pool, with their dwell times
  const [pool, dwellTimes] = await Promise.all([
    profile.group ? kv.get(`group:${profile.group}:pool`) : null,
    kv.get(`user:${email}:dwellTimes`),
  ]);
  const poolMovies = pool?.movies || [];
  const votesByMovie = {};
  voteEntries.forEach(([movieId, choice]) => {
    votesByMovie[movieId] = { [email]: choice };
  });

  const ratedIds = ratingEntries.filter(([, r]) => RATING_WEIGHTS[r.rating]).map(([movieId]) => movieId);
  const passedIds = NO_VOTE_WEIGHT ? poolMovies.filter((m) => votesByMovie[m.id]?.[email] === "no").map((m) => String(m.id)) : [];
  const signalIds = [...new Set([...ratedIds, ...passedIds])];
  const cachedCredits = signalIds.length ? await kv.mget(...signalIds.map((id) => `movie:${id}:credits`)) : [];
  const creditsByMovie = {};
  signalIds.forEach((id, i) => {
    if (cachedCredits[i]) creditsByMovie[id] = cachedCredits[i];
  });

  const taste = computeTasteProfileFor({
    ratings: ratings || {},
    votingEmail: email,
    poolMovies,
    votesByMovie,
    creditsByMovie,
    dwellTimesForVotingEmail: dwellTimes || {},
    allowedLanguages: profile.allowedLanguages,
  });

  // show each signal's actual contribution to a score, so apply the same
  // multipliers scoreMovieByProfile does
  const scaled = (affinity, mult) => Object.fromEntries(Object.entries(affinity).map(([id, v]) => [id, v * mult]));
  const genreAffinity = taste.genre;
  const languageAffinity = taste.language;
  const castAffinity = scaled(taste.cast, CAST_WEIGHT_MULT);
  const directorAffinity = scaled(taste.director, DIRECTOR_WEIGHT_MULT);
  const writerAffinity = scaled(taste.writer, WRITER_WEIGHT_MULT);
  const keywordAffinity = scaled(taste.keyword, KEYWORD_WEIGHT_MULT);

  // remember one movie each id appeared in, for name resolution below
  const sourceMovieFor = {}; // "cast:123" -> movieId
  signalIds.forEach((movieId) => {
    const sources = [ratings?.[movieId], creditsByMovie[movieId]];
    sources.forEach((src) => {
      ["cast", "director", "writer", "keyword"].forEach((kind) => {
        (src?.[`${kind}Ids`] || []).forEach((id) => {
          // prefer a movie with cached credits, since that's where names live
          if (creditsByMovie[movieId] || !sourceMovieFor[`${kind}:${id}`]) sourceMovieFor[`${kind}:${id}`] = movieId;
        });
      });
    });
  });

  const genreResult = topAndBottom(genreAffinity);
  const languageResult = topAndBottom(languageAffinity);
  const castResult = topAndBottom(castAffinity);
  const directorResult = topAndBottom(directorAffinity);
  const writerResult = topAndBottom(writerAffinity);
  const keywordResult = topAndBottom(keywordAffinity);

  // resolve real names for whatever made the top/bottom cut, by looking up
  // each id's source movie in the shared credits cache (movie:{id}:credits)
  // — ratings only ever store IDs, never names, so this is the only way to
  // show something a person can actually read instead of a raw TMDB number
  const idsNeedingNames = [
    ...castResult.top.map((e) => ["cast", e.id]),
    ...castResult.bottom.map((e) => ["cast", e.id]),
    ...directorResult.top.map((e) => ["director", e.id]),
    ...directorResult.bottom.map((e) => ["director", e.id]),
    ...writerResult.top.map((e) => ["writer", e.id]),
    ...writerResult.bottom.map((e) => ["writer", e.id]),
    ...keywordResult.top.map((e) => ["keyword", e.id]),
    ...keywordResult.bottom.map((e) => ["keyword", e.id]),
  ];
  function resolveName(kind, id) {
    const movieId = sourceMovieFor[`${kind}:${id}`];
    const credits = movieId && creditsByMovie[movieId];
    if (!credits) return `${kind} ${id}`;
    if (kind === "cast") {
      const idx = (credits.castIds || []).indexOf(Number(id));
      return idx >= 0 ? credits.cast[idx] : `cast ${id}`;
    }
    if (kind === "director") {
      const idx = (credits.directorIds || []).indexOf(Number(id));
      return idx >= 0 ? credits.directorNames[idx] : `director ${id}`;
    }
    if (kind === "writer") {
      const idx = (credits.writerIds || []).indexOf(Number(id));
      return idx >= 0 ? credits.writerNames[idx] : `writer ${id}`;
    }
    if (kind === "keyword") {
      const idx = (credits.keywordIds || []).indexOf(Number(id));
      return idx >= 0 ? credits.keywordNames[idx] : `keyword ${id}`;
    }
    return `${kind} ${id}`;
  }

  const withNames = (result, kind) => ({
    top: result.top.map((e) => ({ name: resolveName(kind, e.id), score: e.score })),
    bottom: result.bottom.map((e) => ({ name: resolveName(kind, e.id), score: e.score })),
  });

  return NextResponse.json({
    found: true,
    settings: {
      dob: profile.dob,
      isMinor: profile.isMinor,
      consentStatus: profile.consentStatus,
      approvedRating: profile.approvedRating,
      services: profile.services || [],
      genres: profile.genres || [],
      excludedGenres: profile.excludedGenres || [],
      excludedKeywords: profile.excludedKeywords || [],
      allowedLanguages: profile.allowedLanguages || [],
      region: profile.region,
      wantsTheaters: profile.wantsTheaters || false,
      isLocalProfile: !!profile.isLocalProfile,
    },
    voteBreakdown,
    totalRatings: ratingEntries.length,
    recentRatings,
    topGenreAffinities: genreResult.top.map((e) => ({ genreId: Number(e.id), score: e.score })),
    bottomGenreAffinities: genreResult.bottom.map((e) => ({ genreId: Number(e.id), score: e.score })),
    topLanguageAffinities: languageResult.top.map((e) => ({ code: e.id, score: e.score })),
    bottomLanguageAffinities: languageResult.bottom.map((e) => ({ code: e.id, score: e.score })),
    castAffinities: withNames(castResult, "cast"),
    directorAffinities: withNames(directorResult, "director"),
    writerAffinities: withNames(writerResult, "writer"),
    keywordAffinities: withNames(keywordResult, "keyword"),
    languageIgnored: taste.ignoreLanguage,
    personalizationActive: ratingEntries.length >= 5,
  });
}
