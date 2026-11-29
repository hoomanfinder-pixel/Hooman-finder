const PLAY_STYLE_PATTERNS = {
  fetch_returns: /\b(?:fetch(?:ing)?|retrieves? (?:the )?(?:ball|toy))\b/i,
  tug: /\b(?:tug(?: of war)?|tug toys?)\b/i,
  chase_flirt_pole: /\b(?:chase games?|likes? to chase|enjoys? chasing|flirt pole)\b/i,
  scent_sniffing: /\b(?:scent games?|nosework|sniff walks?|sniffing games?)\b/i,
  puzzle_brain_games: /\b(?:puzzle toys?|food puzzles?|brain games?|mental enrichment games?)\b/i,
  low_key_play: /\b(?:low[- ]key play|gentle play|quiet play|soft play)\b/i,
};

const OTHER_DOG_REFERENCE = /\b(?:other dogs?|another dog|previous dog|former dog|dogs in general)\b/i;
const NEGATED_NEARBY = /\b(?:not|never|doesn't|does not|didn't|did not|dislikes?|avoids?)\b[^.!?]{0,45}$/i;

function cleanText(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractPlayStyleEvidence(description) {
  const sentences = cleanText(description).split(/(?<=[.!?])\s+/).filter(Boolean);
  const styles = [];
  const matchedStyles = [];

  for (const [style, pattern] of Object.entries(PLAY_STYLE_PATTERNS)) {
    const mentions = sentences.flatMap((sentence) => {
      if (OTHER_DOG_REFERENCE.test(sentence)) return [];
      const globalPattern = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
      const sentenceMentions = [];
      for (const match of sentence.matchAll(globalPattern)) {
        const beforeMention = sentence.slice(0, match.index);
        const clauseStart = Math.max(
          beforeMention.lastIndexOf(" but "),
          beforeMention.lastIndexOf(" however "),
          beforeMention.lastIndexOf(" yet ")
        );
        const localPrefix = sentence.slice(Math.max(clauseStart + 1, match.index - 55), match.index);
        sentenceMentions.push({ positive: !NEGATED_NEARBY.test(localPrefix) });
      }
      return sentenceMentions;
    });
    const hasPositiveMention = mentions.some(({ positive }) => positive);
    const hasNegatedMention = mentions.some(({ positive }) => !positive);
    if (hasPositiveMention && !hasNegatedMention) {
      styles.push(style);
      matchedStyles.push(style.replaceAll("_", " "));
    }
  }

  return {
    styles,
    evidence: styles.length ? `Listing explicitly mentions ${matchedStyles.join(", ")}.` : "",
    confidence: styles.length ? 0.82 : 0,
    evidence_basis: styles.length ? "bio_explicit" : "profile_inference",
  };
}

export const SUPPORTED_PLAY_STYLES = Object.freeze(Object.keys(PLAY_STYLE_PATTERNS));
