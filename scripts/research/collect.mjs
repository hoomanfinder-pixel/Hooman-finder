// Fixed internal research request, separate from inventory activation and production state.
import { collect } from "./counties.mjs";
import { probeBudget } from "../inventoryProviders.mjs";
if (process.env.HF_WORKER_STOP || process.argv.length !== 3 || process.argv[2] !== "HF-006-MD-WA") {
  throw Error("Unapproved task or stopped");
}
const budget = probeBudget();
const sources = [];
for (const state of ["MD","WA"]) sources.push(await collect(state,budget.get));
console.log(JSON.stringify({sources, requests:budget.calls()}));
