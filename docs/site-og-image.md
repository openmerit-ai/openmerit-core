# OpenMerit social sharing image

This is the shared default image for the homepage, the docs, the memo and the other public pages.

Final asset: `site/assets/openmerit-og-v3.png` (1200 × 630 pixels, PNG). On 5 December 2026 `openmerit-og-v2.png` replaced `openmerit-og-v1.png` (“Good models prove themselves in the work.” over a miniature workshop illustration), and v3 then replaced v2, the same card with the right panel inset in a rounded box; each new file name avoids stale social-preview caches.

Primary-domain URL: https://openmerit.ai/assets/openmerit-og-v3.png. See the [domain migration status](site-domain-migration.md) for activation and cutover verification.

## Layout

The card follows the split layout of the Rex card (superlogical.com/rex), mirrored so the text sits on the right: two full-height panels that meet with no gap and fill the card, both with square corners. It contains no generated imagery.

- Right panel (588 px wide, `#efeee9`, square corners): the OpenMerit mark alone, without a tile, in `#1f201d` at the top left, and the headline at the bottom left in Geist Sans 80 px with −0.045em tracking, on three lines: “OpenMerit.” in medium `#1f201d`, then “Find, Eval &” and “Tune Models.” in regular `#6b6d64`.
- Left panel (612 px wide, square corners, a sage gradient): a light terminal window in Geist Mono, cropped by the panel's right and bottom edges under a subtle inner shadow drawn over the panel, so the white window does not end in a hard edge, whose title bar shows a stack of coding agent and ADE logos (Claude Code, Codex, Cursor, Amp, Google Antigravity, GitHub Copilot, Windsurf and OpenCode; Amp's is its current app icon from ampcode.com/favicon.svg, Antigravity's is `antigravity-color.svg` from Lobe Icons, and the rest are from `app/logos/`) to say the session could run in any of them. Kept short and set at about 16.5 px so it reads at thumbnail size: the user asks for a cheaper model for a summariser; the agent calls `openmerit_recommend` and `openmerit_result`, and gets four candidates by cases passed and cost per 1,000 runs, including the American open-weight `gpt-oss-120b`, with the current model (`claude-sonnet-5.5`) tagged “(now)” and the recommended one (`claude-haiku-5.5`) highlighted, then asks whether to switch; the user answers “yes” and the agent's `Update(summarise.ts)` switches the code to it.

The session is illustrative: the file and the pass counts are examples, not a recorded run. The models are real catalogue models (`openmerit-core/data/catalogue.json`), and each cost is its catalogue price for 1,000 runs of a typical summarisation case of 2,000 input and 200 output tokens; OpenMerit itself compares candidates by cost per item. Recheck these figures when catalogue prices change.

The card was laid out in HTML with the site's Geist fonts and captured at 1200 × 630 with `agent-browser screenshot`, so all text is typeset.

## Metadata

The HTML declares the absolute image URL, MIME type, dimensions and alt text through Open Graph metadata, along with a large-image Twitter card. The alt text is “OpenMerit. Find, Eval & Tune Models. A coding agent asks OpenMerit for a cheaper model and gets candidates ranked by cases passed and cost.”

Every page, including the protected memo (`openmerit-site` version `ca9e630f`), declared v2 as of 5 December 2026. `openmerit-og-v1.png` was then removed from `site/assets/`; `scout-serving` version `11501a17` stopped serving it the same day, so its URL returns 404.

As of 5 December 2026 every page declares v3: `scout-serving` version `7422d0e5` and the memo's `openmerit-site` version `ef1cbf50`. `openmerit-og-v2.png` was then removed from `site/assets/`; `scout-serving` version `f30493c4` stopped serving it the same day, so its URL returns 404.
