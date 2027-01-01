// openmerit.ai is the only public host; www.openmerit.ai redirects to it.
const primaryHost = 'openmerit.ai';
const redirectHosts = new Set(['www.openmerit.ai']);

export function withPrimaryDomain(application) {
  return {
    ...application,
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      if (redirectHosts.has(url.hostname)) {
        url.protocol = 'https:';
        url.hostname = primaryHost;
        url.port = '';
        return new Response(null, { status: 308, headers: { Location: url.href, 'Cache-Control': 'no-store' } });
      }
      return application.fetch(request, env, ctx);
    },
  };
}
