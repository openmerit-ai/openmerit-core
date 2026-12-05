# OpenMerit social sharing image

This is the shared default image for the homepage, the docs, the memo and the other public pages.

Final asset: `site/assets/openmerit-og-v2.png` (1200 × 630 pixels, PNG). It replaced `openmerit-og-v1.png` (“Good models prove themselves in the work.” over the miniature workshop) on 5 December 2026; the new file name avoids stale social-preview caches.

Primary-domain URL: https://openmerit.ai/assets/openmerit-og-v2.png. See the [domain migration status](site-domain-migration.md) for activation and cutover verification.

## Layout

The card follows the split layout of the Rex card (superlogical.com/rex): two rounded panels on a `#fdfcf9` ground, 14 px apart and 14 px from the edges.

- Left panel (600 px wide, `#efeee9`, 28 px corners): the OpenMerit mark in `#f8f7f4` on a 104 px sage tile (`#6f8159` to `#4e5d3f`, 26 px corners) at the top left, and the only text, “Find, eval & tune models”, at the bottom left in Geist Sans 86 px with −0.045em tracking: “Find, eval” in medium `#1f201d`, “& tune models” in regular `#6b6d64`.
- Right panel (28 px corners): the illustration below, scaled to 584 px wide and cropped by the panel.

The card was laid out in HTML with the site's Geist font and captured at 1200 × 630 with `agent-browser screenshot`, so the text is typeset, not generated.

## Illustration

Generated with Amp's Painter tool from the prompt below (1227 × 1282 source), with no edits other than the crop. It keeps the miniature workshop style of the previous card and stands for the product: candidates lined up on the bench (find), weighed on the scale (eval), a loupe and screwdriver for adjustment (tune), and a green ribbon on the chosen one.

> Square-ish illustration (about 1:1.05, portrait-leaning) for the right panel of a website social card for OpenMerit, a tool that finds, evaluates and tunes AI models. No text, letters, numbers, logos or UI anywhere.
>
> Style: photographic handcrafted miniature diorama, like a carefully made tilt-shift scale model: natural adult proportions, worn wood, linen aprons, tiny brass tools, soft diffuse daylight, realistic quiet contact shadows. Warm and crafted, not plastic toys, not cartoon.
>
> Background: a smooth, soft vertical gradient in muted sage greens, from pale sage #dfe5d3 at the top to a deeper olive-sage #8c9a78 at the bottom, seamless studio backdrop, no walls or scenery.
>
> Scene, metaphor for find → eval → tune: one adult miniature maker (a woman in a linen apron with sleeves rolled up) stands at a small, modest wooden workbench. On the bench, a row of five small, different hand-made brass-and-wood instruments (like tiny engines or clockwork modules) are lined up as candidates. She holds one up to a polished brass balance scale in the middle of the bench to weigh it against a small stack of brass weights; a jeweller's loupe and a tiny screwdriver for fine adjustment rest beside it, with a small open notebook. One candidate at the end of the row has a tiny green ribbon tag tied to it, marking the chosen one. Compact, centred composition with generous breathing room around it, the whole bench and figure fully in frame, nothing cropped.
>
> Constraints: no text, no screens, no glowing effects, sparkles, robots, neural-network graphics, or blue/purple tech gradients.

## Metadata

The HTML declares the absolute image URL, MIME type, dimensions and alt text through Open Graph metadata, along with a large-image Twitter card. The alt text is “Find, eval & tune models. A miniature maker weighs candidate brass engines on a balance scale at a wooden workbench.”

Not yet deployed: the live site serves v1 until the next deploy.
