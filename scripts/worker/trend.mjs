import { policy, requireValid } from "./analysis.mjs";

const day = 86400000;
const count = value => Number.isSafeInteger(value) && value >= 0 && value < 100000000;

export function publication(value, now) {
  requireValid(value && value.version === 1 &&
    Object.keys(value).sort().join(",") === "generated_at,public_dog_count,public_shelter_count,version");
  const { generated_at, public_dog_count: dogs, public_shelter_count: shelters } = value;
  const at = Date.parse(generated_at);
  requireValid(Number.isSafeInteger(at) && at <= now && now - at <= policy.maxPublicationHours * 3600000 &&
    generated_at === new Date(at).toISOString() && count(dogs) && count(shelters));
  return {at, dogs, shelters};
}

export function validBaseline(value) {
  return value === null || (Object.keys(value).sort().join(",") === "at,dogs,shelters" &&
    count(value.dogs) && count(value.shelters) && Number.isSafeInteger(value.at) && value.at > 0);
}

// A newer publication with identical counts on the same UTC day is a duplicate.
// Compare against the reserved snapshot too, so republishing cannot reset a failed attempt.
export function due(current, previous) {
  if (!previous) return true;
  requireValid(current.at >= previous.at);
  const changed = current.dogs !== previous.dogs || current.shelters !== previous.shelters;
  requireValid(!changed || current.at > previous.at);
  return changed || Math.floor(current.at / day) > Math.floor(previous.at / day);
}

export function trendReport(data, baseline) {
  const {at, dogs, shelters} = data.publication;
  const total = data.covered.reduce((n,row) => n + row.public_dogs, 0);
  const delta = (a,b) => (a > b ? "+" : "") + (a-b);
  return [
    "Published at " + new Date(at).toISOString() + " — " + dogs + " dogs and " + shelters + " shelters.",
    "Difference from the verified " + new Date(data.timestamp).toISOString() +
      " audit (" + data.key + ") — " + delta(dogs,total) + " dogs.",
    baseline ? "Change since the previous observed publication — " + delta(dogs,baseline.dogs) +
      " dogs and " + delta(shelters,baseline.shelters) + " shelters." : "First published baseline for this worker.",
    "These are snapshots taken at different times. Compare sync and containment evidence before attributing a change to a source or adoption.",
  ].join("\n\n");
}
