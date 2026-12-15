import { Buffer } from "node:buffer";
import process from "node:process";
import { timingSafeEqual } from "node:crypto";

const DISPATCH_URL = "https://api.github.com/repos/hoomanfinder-pixel/Hooman-finder/actions/workflows/sync-rescuegroups-dogs.yml/dispatches";

export default async function handleSyncBackstop(request, response) {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "GET") return response.status(405).end();
  // Preview routing can be exercised without dispatching a production refresh.
  if (process.env.VERCEL_ENV !== "production") return response.status(403).end();

  const secret = process.env.CRON_SECRET;
  const token = process.env.RESCUEGROUPS_DISPATCH_TOKEN;
  if (!secret || !token) return response.status(503).end();

  const actual = Buffer.from(request.headers.authorization || "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return response.status(401).end();
  }

  try {
    const dispatch = await globalThis.fetch(DISPATCH_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ref: "main", inputs: { automated_schedule: true } }),
      redirect: "error",
      signal: globalThis.AbortSignal.timeout(10000),
    });
    return response.status(dispatch.ok ? 204 : 502).end();
  } catch {
    return response.status(502).end();
  }
}
