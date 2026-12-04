import { NextResponse } from "next/server";
import { redis as kv } from "../../../../lib/redis";

const MAX_IDS = 2000;
const CHUNK = 200;

// POST /api/details/bulk  body: { movieIds: [...] }
// Returns only what is already cached. Never calls TMDB.
export async function POST(request) {
  const body = await request.json();
  const ids = (body.movieIds || []).map(Number).filter(Number.isInteger).slice(0, MAX_IDS);
  const details = {};
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const cached = await kv.mget(...chunk.map((id) => `movie:${id}:credits`));
    chunk.forEach((id, idx) => {
      // skip older cache shapes so the app still refetches those properly
      if (cached[idx]?._v === 2) details[id] = cached[idx];
    });
  }
  return NextResponse.json({ details });
}
