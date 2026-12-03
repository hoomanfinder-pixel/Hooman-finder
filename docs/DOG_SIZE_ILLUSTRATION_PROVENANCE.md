# Quiz dog-size illustration provenance

## Assets

These four transparent local WebP illustrations are original image-generation outputs prepared for the size question. They are visual size archetypes only; no breed names appear in the UI and the pictures do not change quiz answers or matching behavior.

| Quiz value | Local asset | Visual distinction |
| --- | --- | --- |
| `small` | `public/assets/dog-size-small.webp` | Compact frame and shorter legs |
| `medium` | `public/assets/dog-size-medium.webp` | Balanced, athletic frame |
| `large` | `public/assets/dog-size-large.webp` | Broad frame and deeper chest |
| `extra_large` | `public/assets/dog-size-extra-large.webp` | Tall frame, long legs and neck |

## Provenance and processing

- Created with OpenAI's built-in image-generation tool on 2026-12-02 from original prompts for breed-neutral, side-facing, standing dog size archetypes.
- No stock art, third-party image, breed logo, external image URL, or external asset dependency was used.
- Generated PNG originals were retained in the tool's generated-image library. The checked-in WebP files are local derivatives: transparent bounds cropped with padding, luminance mapped to a shared warm-brown monochromatic palette, downsampled to a 640-pixel maximum height, and encoded as WebP at quality 0.90. Original alpha transparency is preserved.
- The UI scales each image to a distinct height and aligns all four at the paws to make relative size legible. The pictures remain decorative; accessible answer labels and stored values are unchanged.

## Usage rights

OpenAI's current [ChatGPT output guidance](https://help.openai.com/en/articles/6783457-chatgpt-for-content-creation) says that, subject to its Terms and Content Policy, users own generated output and may use it commercially, including to reprint, sell, and merchandise. The [Terms of Use](https://platform.openai.com/policies/terms-of-use/) assign OpenAI's right, title, and interest, if any, to the user as between the user and OpenAI, to the extent permitted by applicable law.

These terms do not make the artwork exclusive or guarantee that generated output is unique or non-infringing. OpenAI notes that other users may receive similar output, and applicable law still governs. No third-party license or attribution is required for these generated assets; retain this provenance note with them.
