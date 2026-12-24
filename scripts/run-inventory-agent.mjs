import fs from "node:fs";
import { independentSurvey, probeBudget, DAY } from "./inventoryProviders.mjs";

const env = process.env;
// Only the fixed government endpoints are enabled for this rollout.
// Never read provider credentials, dotenv files, private policy or an arbitrary URL.
if (env.INVENTORY_PUBLIC_SCOPE !== "government-aggregates-v1") {
  process.stdout.write("Public inventory research is disabled.\n");
  process.exit(0);
}
const started = Date.now();
const run = env.GITHUB_RUN_ID || "local";
const attempt = env.GITHUB_RUN_ATTEMPT || "1";
const directory = "inventory-output";
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
function save(name, data) {
  fs.writeFileSync(directory + "/" + name + ".json", JSON.stringify(data), { mode: 0o600 });
}
function read(file, limit) {
  const stat = fs.lstatSync(file);
  if (stat.size > limit || !stat.isFile()) throw Error("invalid_file");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
const history = Object.create(null);
const statuses = ["lead"];
let prior = "initial";
if (env.INVENTORY_PRIOR_RUN) {
  try {
    const data = read("inventory-prior/history.json", 500000);
    const earliest = Date.parse(env.INVENTORY_PRIOR_CREATED);
    const latest = Date.parse(env.INVENTORY_PRIOR_UPLOADED);
    if (!Number.isFinite(earliest) || !Number.isFinite(latest) || earliest > latest ||
        data.at < earliest - 300000 || data.at > latest + 300000 ||
        !/^[0-9a-f]{40}$/.test(data.sha) || data.sha !== env.INVENTORY_PRIOR_SHA ||
        data.version !== 1 || data.run !== env.INVENTORY_PRIOR_RUN || data.attempt !== env.INVENTORY_PRIOR_ATTEMPT ||
        data.repository !== env.GITHUB_REPOSITORY || !Number.isSafeInteger(data.at) ||
        data.at > started || started - data.at > 90 * DAY) throw Error("history");
    if (!data.items || Array.isArray(data.items) || typeof data.items !== "object" ||
        Object.keys(data.items).length > 2500) throw Error("history");
    for (const [key, entry] of Object.entries(data.items)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !statuses.includes(entry.status) || !Number.isSafeInteger(entry.until) ||
          entry.until > data.at + 29 * DAY) throw Error("invalid_entry");
      if (entry.until <= started) continue;
      history[key] = { status: entry.status, until: entry.until };

    }
    prior = "restored";
  } catch { prior = "unverified"; for (const key of Object.keys(history)) delete history[key]; }
}
const research = probeBudget();
const independent = await independentSurvey(research.get, history, started);
const report = { run, attempt, prior, independent, rescuegroups: { status: "permission_required" },
  elapsed_ms: Date.now() - started, probes: research.calls() };
save("report", report);
if (prior !== "unverified") {
  const entries = Object.entries(history).sort((a,b) => b[1].until - a[1].until).slice(0, 2500);
  save("history", { version: 1, run, attempt, at: Date.now(), sha: env.GITHUB_SHA,
    repository: env.GITHUB_REPOSITORY, items: Object.fromEntries(entries) });
}
process.stdout.write("Inventory rehearsal completed. No changes to public inventory.\n");
