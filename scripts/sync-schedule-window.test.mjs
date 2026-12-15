import assert from "node:assert/strict";
import { test } from "node:test";
import { completedInventoryRefresh, latestScheduleWindow, refreshEvidenceCutoff, skippedAutomaticDuplicate } from "./sync-schedule-window.mjs";
import backstop from "../api/rescuegroups-sync-backstop.js";
import middleware from "../middleware.js";

const window = "2026-12-14T11:17:00.000Z";
const successfulJob = {
  name: "sync-dogs",
  conclusion: "success",
  steps: [
    { name: "Run RescueGroups dog sync", conclusion: "success", completed_at: "2026-12-14T11:19:00.000Z" },
    { name: "Regenerate dog sitemap", conclusion: "success" },
    { name: "Commit updated sitemap and platform stats if changed", conclusion: "success" },
  ],
};

test("UTC daily windows do not advance at midnight or before 11:17", () => {
  assert.equal(latestScheduleWindow(Date.parse("2026-12-14T11:16:59Z")), "2026-12-13T11:17:00.000Z");
  assert.equal(latestScheduleWindow(Date.parse(window)), window);
  assert.equal(latestScheduleWindow(Date.parse("2026-12-15T00:11:00Z")), window);
});

test("a late morning refresh suppresses the same afternoon backstop", () => {
  const cutoff = refreshEvidenceCutoff(Date.parse("2026-12-15T13:17:00Z"));
  const early = structuredClone(successfulJob);
  early.steps[0].completed_at = "2026-12-15T08:46:21Z";
  assert.equal(completedInventoryRefresh([early], cutoff), true);
  const previousBackstop = structuredClone(successfulJob);
  previousBackstop.steps[0].completed_at = "2026-12-14T13:17:00Z";
  assert.equal(completedInventoryRefresh([previousBackstop], refreshEvidenceCutoff(Date.parse("2026-12-15T11:17:00Z"))), false);
});

test("only a completed sync with artifact publication in the current cycle suppresses a retry", () => {
  assert.equal(completedInventoryRefresh([successfulJob], window), true);
  const older = structuredClone(successfulJob);
  older.steps[0].completed_at = "2026-12-14T11:16:59Z";
  assert.equal(completedInventoryRefresh([older], window), false);
  const failed = structuredClone(successfulJob);
  failed.steps[1].conclusion = "failure";
  assert.equal(completedInventoryRefresh([failed], window), false);
  const skipped = [{ name: "schedule-gate", conclusion: "success" }, { name: "sync-dogs", conclusion: "skipped" }];
  assert.equal(completedInventoryRefresh(skipped, window), false);
  assert.equal(skippedAutomaticDuplicate(skipped), true);
  assert.equal(skippedAutomaticDuplicate([successfulJob]), false);
  assert.equal(skippedAutomaticDuplicate([{ name: "schedule-gate", conclusion: "failure" }, skipped[1]]), false);
});

test("middleware leaves only the exact dispatch endpoint to the authenticated function", async () => {
  const request = new Request("https://hoomanfinder.com/api/rescuegroups-sync-backstop");
  assert.equal(await middleware(request), undefined);
});

test("Vercel backstop fails closed and dispatches only the fixed scheduled workflow", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.github.com/repos/hoomanfinder-pixel/Hooman-finder/actions/workflows/sync-rescuegroups-dogs.yml/dispatches");
    assert.equal(options.redirect, "error");
    assert.deepEqual(JSON.parse(options.body), { ref: "main", inputs: { automated_schedule: true } });
    return new Response(null, { status: 204 });
  });
  const originalEnvironment = process.env.VERCEL_ENV;
  const originalSecret = process.env.CRON_SECRET;
  const originalToken = process.env.RESCUEGROUPS_DISPATCH_TOKEN;
  t.after(() => {
    if (originalEnvironment === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalEnvironment;
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
    if (originalToken === undefined) delete process.env.RESCUEGROUPS_DISPATCH_TOKEN;
    else process.env.RESCUEGROUPS_DISPATCH_TOKEN = originalToken;
  });
  const response = { setHeader() {}, status(code) { return { end: () => code }; } };
  process.env.VERCEL_ENV = "preview";
  process.env.CRON_SECRET = "fixture-secret";
  process.env.RESCUEGROUPS_DISPATCH_TOKEN = "fixture-token";
  assert.equal(await backstop({ method: "GET", headers: { authorization: "Bearer fixture-secret" } }, response), 403);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  process.env.VERCEL_ENV = "production";
  delete process.env.CRON_SECRET;
  assert.equal(await backstop({ method: "GET", headers: {} }, response), 503);
  process.env.CRON_SECRET = "fixture-secret";
  process.env.RESCUEGROUPS_DISPATCH_TOKEN = "fixture-token";
  assert.equal(await backstop({ method: "POST", headers: {} }, response), 405);
  assert.equal(await backstop({ method: "GET", headers: { authorization: "Bearer wrong-secret" } }, response), 401);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  assert.equal(await backstop({ method: "GET", headers: { authorization: "Bearer fixture-secret" } }, response), 204);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
});
