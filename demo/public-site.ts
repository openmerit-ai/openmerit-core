// Static pages that answer buyers' questions, one directory each under site/.
export const contentPages = ['/vs-routers/', '/find-a-cheaper-llm/', '/evals-from-your-code/', '/claude-code-and-codex/', '/run-locally/', '/optimum-inference-for-all/', '/what-is-optimum-inference/', '/cost-per-finished-job/', '/choose-a-model-for-each-step/', '/contact-sales/'];
// The documentation, which scripts/build-docs.ts generates from openmerit-core/README.md: /docs/
// is its introduction, each other page one of its ## sections (named here by its heading), and
// /docs/changelog/ the CHANGELOG. The groups are the sidebar's; every ## section must be in one.
export const docsGroups: readonly { title: string; pages: readonly (readonly [url: string, heading: string])[] }[] = [
  { title: '', pages: [['/docs/', "What's OpenMerit"], ['/docs/install/', 'Install and set up']] },
  { title: 'Use', pages: [['/docs/mcp/', 'MCP'], ['/docs/client-commands/', 'Client commands'], ['/docs/eval-contract/', 'Eval contract']] },
  { title: 'Self-host', pages: [['/docs/server/', 'Server'], ['/docs/updates/', 'Updates'], ['/docs/uninstall/', 'Uninstall']] },
  { title: 'Reference', pages: [['/docs/troubleshooting/', 'Troubleshooting'], ['/docs/data-handling/', 'Data handling'], ['/docs/telemetry/', 'Telemetry'], ['/docs/limitations/', 'Limitations'], ['/docs/changelog/', 'Changelog']] },
  { title: 'Libraries', pages: [['/docs/engine/', 'Engine'], ['/docs/ranking/', 'Ranking'], ['/docs/development/', 'Development']] },
];
export const docsPages = docsGroups.flatMap(group => group.pages.map(([url]) => url));
// Pages also served as Markdown, from an index.md the build writes beside each index.html.
export const markdownPages = ['/', ...contentPages, ...docsPages];

// Keep the public boundary identical at the domain router and the web Worker:
// the landing page, the content pages and the retired paths that redirect.
const sharedAssets = new Set([
  '/',
  '/favicon.svg',
  '/styles.css',
  // The retired playground walkthrough, which redirects to the landing page.
  '/playground/scout',
  '/playground/scout/',
  ...[...contentPages, ...docsPages].flatMap(page => [page, page.slice(0, -1)]),
  // Each docs page's Markdown, linked from the page, and the docs search index.
  ...docsPages.map(page => `${page}index.md`),
  '/docs/search.json',
  // Built by scripts/build-scout.mjs for search engines and AI agents.
  '/sitemap.xml',
  '/llms.txt',
  '/robots.txt',
  // The contact-sales form's endpoint and its confirmation page.
  '/contact-sales/api',
  '/contact-sales/thanks/',
]);

export function publicSiteResponse(request: Request): Response | null {
  const path = new URL(request.url).pathname;
  if (path === '/scout' || path.startsWith('/scout/') || path.startsWith('/assets/') || sharedAssets.has(path)) return null;
  return new Response('Not found.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}
