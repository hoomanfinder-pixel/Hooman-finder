import test from "node:test";
import { execFileSync } from "node:child_process";

// Synthetic responses only. Never pass API keys, GitHub tokens or provider configuration.
test("isolated county launcher, artifact validation and budget controls", () => {
  execFileSync("python3", ["-B","test_lab.py"], {
    cwd: new URL("../research/county-lab/",import.meta.url),
    env:{PATH:process.env.PATH},timeout:20000,stdio:"pipe",
  });
});
