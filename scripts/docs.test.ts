import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, stat, readdir} from 'node:fs/promises';
import {join, resolve, dirname} from 'node:path';
import MarkdownIt from 'markdown-it';
import {memo} from './memo.config.ts';
import {contentPages, docsPages} from '../demo/public-site.ts';

const root = resolve(import.meta.dirname, '..'), site = join(root, 'site');
const pages = await Promise.all(['/', '/memo/', ...contentPages, ...docsPages].map(async url => ({url, text: await readFile(join(site, url, 'index.html'), 'utf8')})));

test('live pages keep valid links, unique section IDs and device-driven appearance', async () => {
  for (const page of pages) {
    assert.equal([...page.text.matchAll(/<h1(?:\s|>)/g)].length, 1, page.url);
    const ids = [...page.text.matchAll(/\bid="([^"]+)"/g)].map(match => match[1] ?? '');
    assert.equal(ids.length, new Set(ids).size, page.url);
    assert.ok(page.text.includes(`<link rel="canonical" href="https://openmerit.ai${page.url}">`));
    assert.ok(page.text.includes('<meta name="color-scheme" content="light dark">'));
    for (const scheme of ['light', 'dark']) assert.match(page.text, new RegExp(`<meta name="theme-color" content="#[a-f0-9]{6}" media="\\(prefers-color-scheme: ${scheme}\\)">`));
    for (const match of page.text.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const url = new URL(match[1]!.replaceAll('&amp;', '&'), `https://openmerit.ai${page.url}`);
      if (url.origin !== 'https://openmerit.ai') continue;
      assert.ok(!/^\/(demo|engineering)(\/|$)/.test(url.pathname), `${page.url}: retired link ${url.pathname}`);
      let path = join(site, decodeURIComponent(url.pathname));
      const info = await stat(path);
      if (info.isDirectory()) path = join(path, 'index.html');
      if (url.hash && path.endsWith('.html')) assert.ok((await readFile(path, 'utf8')).includes(`id="${decodeURIComponent(url.hash.slice(1))}"`), `${page.url}: ${url.href}`);
    }
  }
});

test('docs search lists every MCP tool the server has, by name and CLI command, linking a docs page', async () => {
  const {TOOLS} = await import('../openmerit-core/src/server/tools.ts');
  const entries = JSON.parse(await readFile(join(site, 'docs/search.json'), 'utf8')) as {url: string; heading: string; tool?: string}[];
  for (const tool of TOOLS) {
    const entry = entries.find(each => each.tool && each.heading === tool.name);
    assert.ok(entry, tool.name);
    assert.equal(entry.tool, `openmerit ${tool.name.slice('openmerit_'.length).replace(/_/g, '-')}`);
    assert.ok(docsPages.includes(entry.url.split('#')[0]!), `${tool.name}: ${entry.url}`);
  }
});

test('every docs code line fits its panel at desktop widths, so no code block scrolls sideways', () => {
  // A panel holds 63 characters of code at 1024px and wider; shell lines are laid out to 62 by codeLines.
  const unescape = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  for (const page of pages.filter(each => docsPages.includes(each.url))) {
    for (const match of page.text.matchAll(/<span class="line[^"]*">([\s\S]*?)\n<\/span>/g)) {
      const line = unescape(match[1] ?? '');
      assert.ok(line.length <= 63, `${page.url}: ${line.length} characters: ${line}`);
    }
  }
});

test('the docs are the README, one ## section per page, linking each other rather than GitHub', async () => {
  const readme = await readFile(join(root, 'openmerit-core/README.md'), 'utf8');
  const headings = [...readme.matchAll(/^## (.+)$/gm)].map(match => match[1] ?? '');
  const docs = pages.filter(page => docsPages.includes(page.url));
  for (const heading of headings) assert.ok(docs.some(page => page.text.includes(`<title>${heading.replace(/&/g, '&amp;')} · OpenMerit docs</title>`)), heading);
  assert.match(docs.find(page => page.url === '/docs/install/')!.text.replace(/<[^>]+>/g, ''), /npm install -g openmerit/);
  for (const page of docs) {
    assert.ok(!/href="https:\/\/github\.com\/[^"]*\/(README|CHANGELOG)\.md#/.test(page.text), `${page.url} links a README heading on GitHub`);
  }
  assert.ok(docs.find(page => page.url === '/docs/mcp/')!.text.includes('href="/docs/client-commands/"'));
});

test('memo publishes only its gate, not the protected article or Markdown', async () => {
  const gate = pages.find(page => page.url === '/memo/')!.text;
  assert.match(gate, /data-memo-login/);
  assert.ok(!gate.includes('A choice made once'));
  await assert.rejects(stat(join(site, 'memo/source.md')), {code: 'ENOENT'});
  const {memoHtml, memoMarkdown} = await import('../demo/memo/generated/content.ts');
  assert.equal(memoMarkdown, await readFile(join(root, 'docs', memo.source), 'utf8'));
  assert.ok(memoHtml.includes('A choice made once'));
  assert.equal((memoHtml.match(/class="memo-vector"/g) || []).length, 10);
});

test('Markdown product guides retain working relative links and section destinations', async () => {
  const markdown = new MarkdownIt({html: false});
  const sources = ['README.md', ...(await readdir(join(root, 'docs'))).filter(name => name.endsWith('.md') && !name.startsWith('site-') && !name.startsWith('memo-')).map(name => `docs/${name}`)];
  for (const source of sources) {
    const tokens = markdown.parse(await readFile(join(root, source), 'utf8'), {});
    for (const token of tokens.flatMap(token => token.children ?? [])) {
      const href = String(token.attrGet(token.type === 'image' ? 'src' : 'href') ?? '');
      if (!href || /^(?:[a-z]+:|\/)/i.test(href)) continue;
      const [file, fragment] = href.split('#'), target = file ? resolve(root, dirname(source), decodeURIComponent(file)) : join(root, source);
      await stat(target);
      if (!fragment || !target.endsWith('.md')) continue;
      const targetTokens = markdown.parse(await readFile(target, 'utf8'), {});
      const headings = targetTokens.filter((token, index) => token.type === 'inline' && targetTokens[index - 1]?.type === 'heading_open').map(token => token.content.toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, '').trim().replace(/\s+/g, '-'));
      assert.ok(headings.includes(decodeURIComponent(fragment)), `${source}: ${href}`);
    }
  }
});

test('sitemap, llms.txt and JSON-LD come from the pages themselves', async () => {
  const {pageInfo, sitemap, llmsTxt, structuredData, withStructuredData} = await import('./agent-files.ts');
  const {markdownPages} = await import('../demo/public-site.ts');
  const sources = pages.filter(page => markdownPages.includes(page.url));
  assert.equal(sources.length, markdownPages.length);
  const infos = sources.map(page => pageInfo(page.text, page.url));
  for (const info of infos) {
    assert.ok(info.title && info.description, info.url);
    assert.ok(sitemap(infos).includes(`<loc>${info.url}</loc>`), info.url);
    if (info.url !== 'https://openmerit.ai/') assert.ok(llmsTxt(infos).includes(`](${info.url}): ${info.description}`), info.url);
  }
  const home = structuredData(sources.find(page => page.url === '/')!.text, '/') as {'@graph': {'@type': string, sameAs?: string[], offers?: {price: string}}[]};
  assert.equal(home['@graph'].find(node => node['@type'] === 'SoftwareApplication')?.offers?.price, '0');
  assert.deepEqual(home['@graph'].find(node => node['@type'] === 'Organization')?.sameAs, ['https://x.com/OpenMeritAI', 'https://github.com/openmerit-ai', 'https://www.npmjs.com/package/openmerit', 'https://lazim.substack.com']);
  assert.equal(home['@graph'].find(node => node['@type'] === 'WebSite')?.['@type'], 'WebSite');
  const summary = sources.find(page => page.url === '/optimum-inference-for-all/')!;
  const article = structuredData(summary.text, summary.url) as {'@type': string, headline?: string, datePublished?: string, author?: {name: string}[]};
  assert.equal(article['@type'], 'Article');
  assert.equal(article.headline, 'Optimum Inference for All');
  assert.equal(article.datePublished, '2026-10-01');
  assert.deepEqual(article.author?.map(person => person.name), ['Lazim Aslam', 'Akhil Aryan']);
  assert.ok(!summary.text.includes('noindex') && !summary.text.includes('data-memo-login'));
  const articleJson = withStructuredData(summary.text, summary.url).match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
  assert.equal((JSON.parse(articleJson ?? '') as {'@type': string})['@type'], 'Article');
  for (const page of sources) {
    // Every visible FAQ question becomes a FAQPage entry with the same wording.
    const questions = [...page.text.matchAll(/<dt>([\s\S]*?)<\/dt>/g)].map(match => match[1]!.replace(/<[^>]+>/g, ''));
    const data = structuredData(page.text, page.url) as {mainEntity?: {name: string}[]} | null;
    if (page.url !== '/') assert.deepEqual(data?.mainEntity?.map(entry => entry.name) ?? [], questions, page.url);
  }
});

test('robots.txt names the sitemap, allows AI search bots and disallows training bots', async () => {
  const robots = await readFile(join(site, 'robots.txt'), 'utf8');
  assert.match(robots, /^Sitemap: https:\/\/openmerit\.ai\/sitemap\.xml$/m);
  for (const bot of ['OAI-SearchBot', 'ChatGPT-User', 'PerplexityBot', 'Perplexity-User', 'Claude-SearchBot', 'Claude-User', 'Googlebot', 'Bingbot', 'Applebot']) {
    assert.match(robots, new RegExp(`User-agent: ${bot}\\nAllow: /`), bot);
  }
  for (const bot of ['GPTBot', 'ClaudeBot', 'Google-Extended', 'Applebot-Extended', 'CCBot']) {
    assert.match(robots, new RegExp(`User-agent: ${bot}\\nDisallow: /`), bot);
  }
  assert.match(robots, /change its Disallow line to Allow: \//);
});
