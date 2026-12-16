# OpenMerit website

Domain operations: see the [primary domain migration](site-domain-migration.md) for current routing, email, auth, and deployment constraints. Historical publication records below retain their original domains.

## Public memo pages and homepage wording — unreleased source, 7 December 2026

The homepage has no visible heading (its h1 is a screen-reader-only "OpenMerit", as Lazim asked). Its page title and the first sentences of the opening paragraph state what OpenMerit does: it finds cheaper models that pass an eval written from your code. Lazim keeps this wording fixed; the README and the other pages say it more precisely (the cheapest model that does each task as well as the one you use today, tested on cases you check), so don't sync the homepage to them. The rest of the two-paragraph letter, including the memo link to the gated `/memo/`, is unchanged. Older notes below that say the page has no visible heading describe the previous letter.

`/optimum-inference-for-all/` is a public summary of the memo. It names the authors and the date in the byline, links “Read the full memo” to the existing email gate, and does not include the memo source. `/what-is-optimum-inference/`, `/cost-per-finished-job/` and `/choose-a-model-for-each-step/` are short explainers in the buyer-question layout. All four are in `contentPages`, so they are in the sitemap and `llms.txt`, are served as Markdown, and are linked from the homepage’s common questions and from the related-question lists. There is no About page.

`scripts/agent-files.ts` puts X, GitHub (`https://github.com/openmerit-ai`), npm and `https://lazim.substack.com` on the homepage Organization `sameAs`. The homepage graph still includes WebSite and SoftwareApplication. The memo summary’s byline (a `time` datetime and `.article-author` names) becomes an Article; a `.compare-faq` still becomes a FAQPage. `site/robots.txt` allows the AI search and user-fetch bots, allows the training bots too (since 16 December 2026, with a comment on how to stop each one), and names the sitemap. Cloudflare’s managed robots.txt is still served before the request reaches the Worker, so crawlers see that file until the dashboard setting is turned off. The Worker serves `site/robots.txt` only when the request reaches it.

## Docs at /docs/ — unreleased source, 4 December 2026

`openmerit.ai/docs/` is the `openmerit` package's documentation, generated from `openmerit-core/README.md` by `scripts/build-docs.ts` (run by `npm run build:site`) into the gitignored `site/docs/`: `/docs/` is the README's introduction, each other page one of its `##` sections, and `/docs/changelog/` the root `CHANGELOG.md`. `docsGroups` in `demo/public-site.ts` orders the pages in the sidebar's groups, and the build fails when a README `##` section is in none, so a new section needs a line there. Edit the README, never the generated pages. Links between README sections become docs links, other repository files link to GitHub, and the page's `###` headings become its sections, listed under it in the sidebar.

The layout follows the Rex docs (superlogical.com/rex/docs) in the site's own type and colors. OpenMerit's green is its one accent, marking the current page and section in the sidebar, a hovered link's underline and search matches. The h1 carries the page's group as a faint breadcrumb, separated by a slash; under it, "Copy page for your agent" copies the page's Markdown (fetched with `Accept: text/markdown`). After a jump to a section, a green underline sweeps once under its heading. Search opens centered on the text column (on phones, on the screen), in a box whose corners, like the sidebar's search button's, are about a quarter of its height (.75rem on the box, .5625rem on the button, .75rem on the taller phone button), with result rows at .375rem inside it. It labels result groups with the sidebar's breadcrumb ("Use / MCP"). It also lists the server's MCP tools, read from `openmerit-core/src/server/tools.ts` by name and CLI command, each linking the section that names it as "MCP `openmerit_…`" or else Client commands. A fixed sidebar holds the site's logo as the header draws it (mark and wordmark, no tile), a search box (`/` or ⌘K/Ctrl K, over `/docs/search.json`, prefetched when the pointer reaches the box, with a loading shimmer and results grouped by page), the groups, and the current page's `###` sections as a tree whose branches curve off the trunk like the logo's arches, the branch of the section in view drawn in green; when that section changes, `site/docs.ts` slides the green line like a worm, back out of the old branch, along the trunk and out into the new one, head first and tail after; a click on a section marks it at once and holds the mark until the page stops scrolling, so the worm goes straight there without entering the sections the scroll passes; when ordinary scrolling passes sections mid-move, the move bends toward the new one instead of restarting (not with reduced motion). A page with more than seven sections, such as the changelog's releases, shows them in a window about seven rows tall that scrolls on its own and keeps the section being read in its middle; when the list goes on past an edge, the last row and a half before it fades and shrinks. The changelog shows each release's date as "Dec 04, 26" on the page and in that list, in a `<time>` whose ISO date the Markdown version keeps ("0.6.1 — 2026-12-04"); an empty Unreleased section is left out of the list. The text column is narrow. Each heading has a link icon that copies the section's URL. There are no Previous and Next links and no page footer. `scripts/build-docs.ts` colors shell and JavaScript code blocks at build time (`tok-*` classes, no client library), and code blocks and tables sit in edged panels. Links between docs pages swap the article and the sidebar's list in place, as the Rex docs do, with no reload and no fade between the pages: `site/docs.ts` fetches a page when the pointer, a finger or the keyboard reaches its link (with `Purpose: prefetch`, which pageviews skip), then replaces `#main` and `.docs-nav`, updates the address, title, description and canonical link, and restores the scroll position on Back. Modified clicks, links outside `/docs/` and a failed fetch load the page normally. On phones the logo and a menu button sit on the page, and the menu fills the screen. `site/docs.ts` adds the search, the menu, the section tracking and the copy buttons; without it the sidebar shows in full. Each page has its Markdown version beside it (`index.md`, linked as an alternate and served for `Accept: text/markdown`; the heading icons and breadcrumb are left out of it) and is in the sitemap and llms.txt. The header nav on the other pages now reads Docs, Memo, then Get Demo. The pages describe the README on `main`, which can be ahead of the npm release, so a deploy can publish behavior npm does not have yet.

## Sitemap, llms.txt and structured data — unreleased source, 26 November 2026

`scripts/build-scout.mjs` builds three things for search engines and AI assistants from the pages in `markdownPages`, using `scripts/agent-files.ts`: `/sitemap.xml` listing them, `/llms.txt` (the homepage's description, then each page's title and description, and the npm and GitHub links), and JSON-LD in each page's `<head>`. The homepage gets an Organization, WebSite and SoftwareApplication graph (free to run, Linux and macOS, downloaded from npm; `sameAs` is X, GitHub, npm and Substack, as the 7 December 2026 note describes). A memo summary with a visible byline gets an Article. A page with a visible `.compare-faq` gets a FAQPage with the same questions and answers. Everything comes from the pages' own metadata and text, and `scripts/docs.test.ts` checks it. Cloudflare's managed robots.txt is still served before the Worker. `site/robots.txt` is what the Worker serves if the request reaches it, and it does include a `Sitemap:` line. Submit `https://openmerit.ai/sitemap.xml` in Google Search Console and Bing Webmaster Tools as well, until that managed file is turned off.

## Get Demo instead of Scout — unreleased source, 26 November 2026

At the owner's request, the homepage's **Try Scout** button is now **Get Demo** and goes to `/contact-sales/`, and the header nav on every page reads Memo, then Get Demo, in place of Scout. The hero's second paragraph still introduces Scout but no longer links it, and `/scout/` (the Clerk sign-in page) is removed and redirects to `/contact-sales/`. Older notes below that mention Try Scout or `/scout/` describe earlier releases.

## Contact-sales form — unreleased source, 26 November 2026

`/contact-sales/` follows the layout of Profound's contact-sales page: an intro column (eyebrow, heading, three checked points, then the self-hosting note) beside the form in a card, which moves under the intro on screens under 880px with the self-hosting note last. Its plain HTML form posts to `/contact-sales/api` and works without JavaScript. It asks for monthly LLM spend in eight bands from under $10K to $1M+, required like company size. Fields show their names as placeholders, with visually hidden labels for screen readers; the select draws its own chevron, inset 18px from the edge, and the message field doesn't show a resize handle. Fields use the browser's own required and length checks, and the server repeats them. A field hidden off-screen catches bots, which are sent to the confirmation page without an email being sent. A valid request redirects (303) to `/contact-sales/thanks/`, a static page that search engines don't index. Errors are small server-rendered pages in the same layout that offer the `mailto:` address instead. `.contact-form` styles live in `site/styles.css`.

## Homepage common questions — unreleased source, 26 November 2026

Under the film, `.home-questions` lists the buyer-question pages and the public memo pages as questions, after a short thread rule, so people and agents reading the homepage can reach them. Add a page there when adding it to `contentPages`.

## Markdown for agents — unreleased source, 26 November 2026

The homepage and every page in `contentPages` (the `markdownPages` list in `demo/public-site.ts`) also come as Markdown, like Cloudflare's Markdown for Agents, which needs a Pro plan; openmerit.ai is on Free. `scripts/build-scout.mjs` converts each page's `<main>` with `scripts/page-markdown.ts` into an `index.md` beside its `index.html`, with its title, description and canonical URL as front matter and absolute links. Forms become a list of their fields (from each field's visually hidden label) under the form's heading, since agents can't submit them. The web Worker serves that file when the request's `Accept` lists `text/markdown`, with `Content-Signal: search=yes, ai-input=yes, ai-train=yes` to match the zone's AI crawler settings, which allow training, and adds `Vary: Accept` to both versions. The `.md` files have no URL of their own. Check a page's Markdown with `curl -H 'Accept: text/markdown' https://openmerit.ai/vs-routers/`; a new page added to `contentPages` gets one automatically.

## Buyer-question pages — unreleased source, 26 November 2026

`contentPages` in `demo/public-site.ts` lists the static pages under `site/` that answer buyers' questions: `/vs-routers/`, `/find-a-cheaper-llm/`, `/evals-from-your-code/`, `/claude-code-and-codex/` and `/run-locally/`. Both Workers allow each one with and without its trailing slash, the web Worker redirects the slashless path, `scripts/build-scout.mjs` packages each directory and `scripts/docs.test.ts` checks each page's links, IDs and metadata. Add a page by creating its directory and adding it to that list. They share the `/vs-routers/` layout and `.compare-*` styles, including code blocks, and each ends with a related-questions list linking the others.

## Routers comparison page — unreleased source, 26 November 2026

`site/vs-routers/index.html` is a static page in the homepage's layout: the same header, `.letter-main` width and serif lede, with `.compare-*` styles in `site/styles.css` for its table and FAQ. The table scrolls sideways under 580px. It loads no client script. `demo/public-site.ts` allows `/vs-routers` and `/vs-routers/` at both the domain router and the web Worker, which redirects the slashless path, and `scripts/build-scout.mjs` packages it. It is indexable, so assistants and search engines can cite it. Local checks do not publish it; deploy `scout-serving` and the domain router through the normal workflow.

## OpenMerit logo default — unreleased source

The nested-arches mark already used on Scout is the default OpenMerit logo. The homepage, generated documentation and data policy, memo article and access-page templates, retained engineering article and favicon use the same SVG geometry and rounded strokes. Existing wordmarks, page typography, layout and theme colors are unchanged. Generated pages are updated through their generators, not edited directly. This source change does not publish retired routes or deploy the protected memo Worker; that Worker remains blocked until its newer production source is reconciled.

## Two-paragraph homepage — unreleased source

The homepage uses two conversational paragraphs on every screen size: OpenMerit as a model selection layer in the customer's infrastructure, followed by the beta launch of Scout by OpenMerit, its model search agent. The approved opening explains model choice in plain language: doing the job, fitting a budget, speed, security, where data lives, a fallback and knowing when to switch, beyond an eval, a skill or an “auto” setting. It uses no em dashes, replaces the speed-dating metaphor and retains the token-sales joke (“we checked, it’s a very crowded business”). The first still states that OpenMerit is not a router, does not sit in the live request path and does not sell tokens, ending with an underlined “Optimum Inference For All” memo-title link to `/memo/`; the second describes task-based model search weighing quality and cost for text, code and vision, without implementation detail. Rounded coverage figures (400+ catalogue models, results from 30+ labs, 500+ benchmark series and 200+ source feeds) were checked against the live status endpoint on 29 October 2026: 449 models, 39 labs, 577 series and 212 distinct feed IDs. These static figures need rechecking when the copy changes; they are not live counters. Only 290 series had matched results, and feed IDs include retained research records, so the copy does not claim every model or series is benchmarked, independent verification or support for all modalities. The memo's existing access controls are unchanged. It has no full/TL;DR toggle and retains the existing typography, header and **Try Scout** CTA. The CTA navigates directly to `/scout/`, with or without JavaScript; the homepage has no client script, installer prompt, clipboard action or native Claude launch. Claude Code setup remains available on Scout. This is not yet deployed; dated reading-mode and handoff descriptions below describe their original releases. The current homepage has no FAQ requiring an update.

## Need for Speed easter egg — homepage source only, 3 November 2026

Hovering “needs for speed” in the first homepage paragraph spirals each word
into one vanishing point while a small car races through the gap; each word
springs back as the car passes it (about 1.2s). Motion follows Emil Kowalski's
animation guidance: a strong ease-out exit, a strong ease-in-out for the car,
a 40ms stagger and a spring (0.6s, bounce 0.3) for the return. `site/speed-egg.ts` (built into the ignored
`site/assets/speed-egg.js`) wraps the words and adds the car; nothing hints at
it at rest, and wrapping is unchanged. It plays once per mouse entry; touch and
reduced-motion users see plain text, as does anyone without JavaScript.

## Thread dividers — homepage source only, 3 November 2026

The homepage's two rules, the short one between the letter paragraphs and the
full-width one above the film, are drawn as slightly wiggly SVG threads by
`site/thread-rule.ts` (built into the ignored `site/assets/thread-rule.js`).
A hovering mouse pulls the nearby part of the thread up to 7px toward it. A
damped spring makes it lag, bounce once softly and settle when released. Touch
input is ignored, reduced-motion users get the still wiggle, and the straight
CSS rule remains without JavaScript.

## Founder video — homepage source only, 31 October 2026

A second section below the existing introduction presents the owner's 53-second
film, with an editorial heading and a wide, uncropped 4:3 player. The supplied
2880 × 2160 recording is encoded as H.264 at CRF 20 with the original AAC audio
and fast-start metadata. The web copy is 108,324,818 bytes; the original is kept
outside Git. Subtitles are burned into the supplied video, not a selectable
caption track. This is a founder introduction, not a product demonstration.

The refined controls follow Amp's compact arrangement: play and mute together
on the left, sans-serif elapsed/duration text, speed and fullscreen on the
right, and a rounded 6px timeline with a bordered playhead. The speed disclosure
uses a checked radio list rather than a native select; Escape and outside
pointer presses dismiss it, and selection returns focus to the trigger.
Mouse movement over the timeline previews a timestamp without seeking.
The section has no eyebrow or monospace typography.
Its heading is “OpenMerit in 53 seconds.” with “Lazim 1 · xhigh” beneath it in
small sans-serif text. The current two-paragraph hero, header and Try Scout
link are unchanged. Only the video loads a new homepage client script.

The owner approved creating the dedicated `openmerit-media` R2 bucket and its
public custom domain `media.openmerit.ai`. The versioned
`/openmerit-introduction-v1.mp4` and `/openmerit-introduction-v1.jpg` objects are
uploaded with the appropriate MIME types and one-year immutable caching.
Public HTTPS access, cache hits and HTTP 206 byte-range responses were checked.
This bucket contains only public media; Scout's catalogue remains separate.
Replace media with new versioned keys rather than overwriting immutable URLs.
No Worker binding or new Worker is needed for media delivery.

The homepage uses a poster and `preload="none"`: the MP4 is not requested until
playback or seeking. Custom controls provide play/pause/replay, scrubbing,
mute, playback speed and fullscreen; they remain visible below the picture.
With the player focused, Space/K, Left/Right, M and F control playback,
five-second seeking, mute and fullscreen. Native controls remain available if
JavaScript fails or is disabled. iPhone fullscreen uses Safari's native video
API when element fullscreen is unavailable; physical iPhone playback has not
been verified. Load failures offer a direct video link. No autoplay, external
player, video analytics or tracking is added.

`site/video-player.ts` is compiled by the existing browser build into the
ignored `site/assets/video-player.js`; both docs and Scout builds generate it.
The player follows the device's light/dark appearance and keeps 44px toolbar
targets on mobile. The homepage currently has no FAQ, and this change makes no
new claims about released model-evaluation behavior. Local checks do not
publish the homepage; deploy `scout-serving` through the normal workflow.

Chromium checks exercised play/pause, seek, mute, speed, keyboard shortcuts,
fullscreen, completion and replay at desktop and 390px widths. Poster layouts
were inspected at 1440px light/dark, 390px and 320px with no horizontal overflow.
No MP4 request occurred before interaction; native no-JavaScript controls,
failed-download fallback and pausing during a delayed load were also checked.
The final encode fully decoded without errors. `npm run verify` passed using
Node 22.19.0 and `TMPDIR=/private/tmp`; the default macOS symlinked temporary
path exposes an existing updater-entry test failure unrelated to this player.

## Homepage scope note removal — published 25 October 2026

The owner requested removal of the scope note below the Claude setup CTA.
It is removed from the shared actions in both reading modes. The supplied
homepage copy, toggle and setup behavior are unchanged. The owner approved
deployment through `wrangler.scout-alpha.jsonc` as `openmerit-scout-alpha`
version `50d3b178-e0cd-49f9-b05f-b7c69bb884bd`; only the homepage HTML asset
changed. Live HTML matches source, the note is absent in both reading modes,
and Scout, memo and connection routes remain available while docs/demo remain
404. Desktop and narrow Chromium captures were inspected with no overflow or
runtime errors. The router and protected memo service were not redeployed.

## Conversational homepage — published 25 October 2026

The homepage is now one text-only hero: two owner-supplied conversational
paragraphs, a short Scout beta invitation and **Add OpenMerit to Claude Code**.
A centered editorial column replaces the illustrations, installation section,
FAQ and footer. The header keeps Scout and the restored protected memo links.
The existing paper/ink colors follow the device's light or dark preference;
new letter styles do not change the memo or Scout layouts.

The page starts directly with the prose, without an eyebrow or visible heading.
A screen-reader-only OpenMerit heading preserves the page structure.
At widths up to 600px, the supplied TL;DR is the default; larger screens start
with the full copy. An underlined **Read full** / **TL;DR** button switches
between them. Defaults follow resizing until the visitor chooses a version;
that choice lasts until reload. Pointer switches fade out for 100ms and in for
180ms using the existing ease-out token. Keyboard and reduced-motion switches
are immediate. Without JavaScript the full copy remains readable.
The first two paragraphs describe the OpenMerit direction, not a released
continuous traffic-replay or decision-based billing service. The beta note
makes that distinction. Scout remains the available beta;
this redesign does not add model evaluations, automatic changes or billing.

The CTA copies a secret-free installer prompt and requests the existing
`claude://code/new` handoff. It installs Scout through the existing
`openmerit install --client claude-code` command and browser device approval;
a new Claude Code session must load the installed startup instructions.
The homepage has no analytics preference UI, so its copied command explicitly
uses `DO_NOT_TRACK=1`, with no setup correlation ID. Scout's own setup and
privacy controls are unchanged. A successful copy or launch request does not
establish installation, approval, app launch or invocation.

The CTA itself copies the same prompt carried by the Claude link and confirms
success inline. There is no separate prompt section or disclosure. If clipboard
access fails, an inline message asks the visitor to allow access and retry;
the Claude link still carries the prompt. Without JavaScript the CTA leads
to Scout's existing setup page.

The owner approved publication through `wrangler.scout-alpha.jsonc` as
`openmerit-scout-alpha` version `6b30c07d-207c-4873-8c79-80cccf04d4f7`.
The router, protected memo service and catalogue publisher were not redeployed;
the older root application configuration was not used.
Fifteen live HTTP checks passed: the homepage HTML, script and stylesheet match
source byte-for-byte; Scout's page/client assets, memo sign-in gate and connection
page are unchanged; retired routes remain 404; www and legacy redirects preserve
queries. Production Chromium verified both reading modes at desktop and narrow
widths, correct defaults and expansion state, no horizontal overflow and no
runtime errors. Both default layouts were captured and inspected. Native Claude
launch, completed installation and authenticated Scout/memo flows were not
exercised by this homepage deployment check.

The website lives in `site/`. The homepage is plain HTML, CSS and TypeScript-built browser scripts. The unpublished documentation shell is retired in source; `npm run build:site` builds the protected memo and the browser scripts. Scout, its data policy and `/connect/` were removed from source on 10 November 2026; `/scout/` is now the Clerk sign-in page, which reuses the homepage header and styles, and the homepage's Scout links lead to it. The former guided demo and its container were removed by the first cleanup. Follow [deployment maintenance](site-deployment.md) rather than the historical publication instructions below.

The playback-only revision is published as Worker `31c181c9-c083-4eb4-85a4-f47516eba877`, build `demo-20260928-fieldkit-v1`. It removes live sandbox controls, disables public session creation, adds a dedicated Demo documentation group, and adds the six-task Field kit recording. Each of the five examples has a persistent two-sentence description below its tabs. Both Field kit paths already use six distinct models; five assignments change while the feasibility model is retained. The recorded comparison shows 22% lower observed cost and 13% lower mean latency, with 4/4 evaluation and 4/4 separate verification goals passing. The deployment history below describes earlier published behavior.

## Local preview

From the repository root:

```sh
npm run check:docs
python3 -m http.server 45831 --bind 127.0.0.1 --directory site
```

Open http://127.0.0.1:45831/. This port avoids another local project's cached service worker on ports 4173 and 4174.

## Cloudflare deployment

The 2026-09-28 guided demo was introduced as Worker version `db7f39aa-aca8-47c6-b4a3-5681d91b1bfd`. The preceding version `4a68a965-108a-4154-9f44-2fa229202988` includes top-level Single task and Agent workflow tabs. Single task retains support tickets and the Jev spam filter; Agent workflow contains Backfill recovery and GPU placement examples, each with three dependent tasks and stricter constraints. GPU placement uses application models released within March 28–September 28, 2026, with dated source links in Run details. The mixed-route revision displays the model assigned to each task in both columns, with aggregate whole-goal metrics. Both show mean latency alongside cost, with percentage changes after a verified swap. The run trace is visible below the controls; policy, outputs, and evidence stay in the collapsed details section. It retains the homepage and generated documentation assets; `/demo` plays real recorded runs by default and starts bounded Cloudflare Containers on demand. See demo architecture and live validation. The following record describes the preceding static-site release.

Published on 2026-09-23 to https://openmerit.site/ and https://www.openmerit.site/ using the existing `openmerit-site` Worker and routes in `wrangler.jsonc`:

```sh
npx --yes wrangler@4.136.3 deploy
```

Deployment version: `90bd0c29-5d32-4386-93df-a53e680d9cc5` (all documentation pages share the default OG image; separate cards disabled). Previous version: `921eb118-0539-4959-ad5f-e9b928e76d70` (documentation OG image aligned with the default workshop card).

Production verification: 54 URLs across both domains match the checked local files, including all 16 documentation pages, the homepage, downloadable Markdown samples, docs CSS and JavaScript, the search loader and manifest, both search assets, the shared default OG image, and the legacy docs-image path. The documentation build revision is `e205a278c84e`. Facebook and Twitter crawler user agents received metadata pointing to the default image and matching PNG bytes on both domains; the previous docs-image URL now serves the same default artwork. All 11 documentation checks passed. The homepage retains the “Autonomously.” headline ending and all 13 questions. Documentation behavior is recorded in [the documentation notes](site-documentation.md), and image configuration is recorded in [the sharing-image notes](site-dynamic-og.md). Publication preserves the previously deployed full-resolution hero frames and illustration player.

## Assets

- Typography uses Vercel's Geist family from the `geist` npm package (1.9.2), self-hosted in `site/assets/` and `app/assets/`: Geist Sans (variable) for body and UI text (`--sans`), Geist Serif Regular for titles and serif text (`--serif`), and Geist Mono (variable) for code (`--mono`). Geist Serif ships only at weight 400. Their SIL Open Font License is included at `site/assets/geist-LICENSE.txt`.
- The 1200 × 630 PNG social card follows the Rex card's split layout: on the left, a coding agent session, under a stack of popular coding agent logos, in which the agent calls OpenMerit and gets candidates ranked by cases passed and cost; on the right, the logo mark and “OpenMerit. Find, Eval & Tune Models.” on three lines. Open Graph and Twitter metadata reference `site/assets/openmerit-og-v3.png`; see [the generation prompt and asset provenance](site-og-image.md).

## Full-site publication, September 28, 2026

All current website changes were deployed as Worker `6b9dfbd1-d9a0-4f13-9120-4e754774998a`. `npm run verify` passed before publishing, and Cloudflare repeated its build, demo, and documentation checks. All 95 public files matched the local build on both domains (190 byte-for-byte checks), covering the homepage, memo and artwork, 22 documentation guides and their source downloads, all five demo recordings, scripts, styles, fonts, and image assets. Both demo configuration responses report `enabled: false`; no inference session was started. The existing container image was unchanged and reused.

## Automatic appearance — published 14 October 2026

The website follows the device's light or dark preference without a switch, saved preference or URL override. Print remains light.

- `site/styles.css` owns the shared website palette; `site/policy.css`, `site/memo.css` and `site/memo-access.css` style the retained reading/access surfaces with those tokens.

Appearance checks do not establish authentication or inference behavior. Website, Scout and npm release boundaries remain separate; local captures and passing builds do not imply publication.
