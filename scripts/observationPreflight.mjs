import { appendFileSync } from "node:fs";

const { VITE_SUPABASE_URL: base, SUPABASE_SERVICE_ROLE_KEY: key, GITHUB_OUTPUT: output } = process.env;
if (!/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/.test(base) || !key || !output)
  throw Error("observation_configuration_missing");
const url = new URL("/rest/v1/expansion_observation_windows?select=id&status=eq.active&limit=1", base);
const result = await fetch(url, {
  headers: { apikey: key, ...(key.startsWith("sb_secret_") ? {} : { Authorization: "Bearer " + key }) },
  redirect: "error", signal: AbortSignal.timeout(10000),
});
if (!result.ok) throw Error("observation_preflight_failed");
const rows = await result.json();
if (!Array.isArray(rows) || rows.length > 1 || (rows.length && !rows[0]?.id))
  throw Error("observation_response_invalid");
appendFileSync(output, "active=" + Boolean(rows.length) + "\n");
console.log(rows.length ? "Active observation window found." : "No active observation windows.");
