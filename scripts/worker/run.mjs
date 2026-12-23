import fs from "node:fs";
import { initial, restore, prepare, finish, readEvidence, check } from "./engine.mjs";

function read(name) {
  const stat = fs.lstatSync(name);
  if (!stat.isFile() || stat.size > 1048576) throw new Error();
  return JSON.parse(fs.readFileSync(name,"utf8"));
}

function write(name, content) {
  fs.writeFileSync(name + ".tmp",content,{mode:0o600});
  fs.renameSync(name + ".tmp",name);
}

function main() {
  if (process.env.HF_WORKER_STOP) throw new Error();
  fs.mkdirSync(".worker",{recursive:true,mode:0o700});
  process.chdir(".worker");
  const run = process.env.GITHUB_RUN_ID || String(Date.now());
  const mode = process.argv[2] ?? "local";
  if (mode !== "local" && (!process.env.GITHUB_ACTIONS || !["prepare","finish"].includes(mode))) throw new Error();
  const state = fs.existsSync("state.json") ? restore(read("state.json")) : initial();
  let data = null;
  try { data = readEvidence(read("input.json"), Date.now()); } catch { /* missing evidence */ }
  function persist() {
    check(state);
    write("state.json", JSON.stringify(state,null,2) + "\n");
  }
  if (mode !== "finish") {
    prepare(state,data,run,Date.now());
    persist();
    if (mode === "prepare") return;
  }
  const {summary,failed} = finish(state,data,run,Date.now());
  write("report.md",summary);
  persist();
  console.log(summary);
  if (failed) process.exitCode = 1;
}

try { main(); } catch {
  console.error("Worker stopped. Check the kill switch, state integrity and policy.");
  process.exitCode = 2;
}
