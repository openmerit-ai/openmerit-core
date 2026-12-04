// Builds openmerit.ai/docs/ from openmerit-core/README.md and CHANGELOG.md, so the website's
// documentation is the package's own and never a second copy: one page per README ## section,
// in the sidebar order docsGroups gives, each with its Markdown version (index.md) for agents,
// and /docs/search.json for the search box. The output in site/docs/ is generated; edit the README.
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join, posix} from 'node:path';
import MarkdownIt, {type Token} from 'markdown-it';
import {docsGroups} from '../demo/public-site.ts';
import {pageMarkdown} from './page-markdown.ts';

interface Section { level: number; id: string; html: string; text: string }
interface Page { url: string; title: string; file: string; line: number; tokens: Token[]; sections: Section[] }

const origin = 'https://openmerit.ai';
const repository = 'https://github.com/openmerit-ai/openmerit-core';
const readme = 'openmerit-core/README.md', changelog = 'CHANGELOG.md';
const md = new MarkdownIt({html: false});

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// GitHub's heading anchors, which the README's own links use (and scripts/docs.test.ts checks).
const slug = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, '').trim().replace(/\s+/g, '-');
const plain = (inline: Token | undefined) => (inline?.children ?? []).map(child => child.type === 'softbreak' ? ' ' : child.content).join('');

/** A Markdown file split at its headings of one level: what comes before the first, then each heading's section. */
function split(source: string, level: number) {
  const lines = source.split('\n'), tokens = md.parse(source, {});
  const starts = tokens.flatMap((token, at) => token.type === 'heading_open' && token.tag === `h${level}` ? [{line: token.map![0], title: plain(tokens[at + 1])}] : []);
  const body = (from: number, to: number) => lines.slice(from, to).join('\n');
  return {
    before: (skipFirstLine: boolean) => body(skipFirstLine ? 1 : 0, starts[0]?.line ?? lines.length),
    sections: new Map(starts.map((start, at) => [start.title, {line: start.line + 1, body: body(start.line + 1, starts[at + 1]?.line ?? lines.length)}])),
  };
}

export async function buildDocs(root: string): Promise<void> {
  const readmeText = await readFile(join(root, readme), 'utf8'), changelogText = await readFile(join(root, changelog), 'utf8');
  const readmeParts = split(readmeText, 2);
  const placed = new Set(docsGroups.flatMap(group => group.pages.map(([, heading]) => heading)));
  const unplaced = [...readmeParts.sections.keys()].filter(heading => !placed.has(heading));
  if (unplaced.length) throw new Error(`Add the README's ## ${unplaced.join(', ')} to docsGroups in demo/public-site.ts.`);

  // Each page's Markdown, parsed, with its headings' anchors.
  const anchors = new Map<string, string>([[readme, '/docs/'], [changelog, '/docs/changelog/'], [`${readme}#openmerit`, '/docs/']]);
  const pages: Page[] = docsGroups.flatMap(group => group.pages).map(([url, heading]) => {
    const source = url === '/docs/' ? {file: readme, line: 1, body: readmeParts.before(true)}
      : url === '/docs/changelog/' ? {file: changelog, line: 1, body: split(changelogText, 1).sections.get('Changelog')?.body ?? ''}
      : {file: readme, ...readmeParts.sections.get(heading) ?? {line: 0, body: ''}};
    if (!source.line) throw new Error(`docsGroups names "${heading}", which is not a ## section of ${readme}.`);
    if (source.file === readme && url !== '/docs/') anchors.set(`${readme}#${slug(heading)}`, url);
    const tokens = md.parse(source.body, {});
    const levels = tokens.filter(token => token.type === 'heading_open').map(token => Number(token.tag.slice(1)));
    // The page title is its h1, so its own highest headings become h2.
    const shift = levels.length ? 2 - Math.min(...levels) : 0, seen = new Map<string, number>();
    tokens.forEach((token, at) => {
      if (token.type !== 'heading_open') return;
      const base = slug(plain(tokens[at + 1])), count = seen.get(base) ?? 0;
      const id = count ? `${base}-${count}` : base;
      seen.set(base, count + 1);
      anchors.set(`${source.file}#${base}`, `${url}#${id}`);
      token.tag = `h${Number(token.tag.slice(1)) + shift}`;
      token.attrSet('id', id);
      tokens[at + 2]!.tag = token.tag;
    });
    return {url, title: heading, file: source.file, line: source.line, tokens, sections: []};
  });

  // Links: README and CHANGELOG headings become docs pages, other repository files GitHub.
  const href = (target: string, from: string) => {
    if (/^([a-z][a-z\d+.-]*:|\/)/i.test(target)) return target;
    const [path = '', fragment] = target.split('#');
    const file = path ? posix.normalize(posix.join(posix.dirname(from), decodeURIComponent(path))) : from;
    const docs = anchors.get(fragment ? `${file}#${fragment}` : file);
    if (docs) return docs;
    if (anchors.has(file)) throw new Error(`${from}: no heading for the link ${target}.`);
    return `${repository}/blob/main/${file}${fragment ? `#${fragment}` : ''}`;
  };
  md.renderer.rules.table_open = () => '<div class="docs-table"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';
  md.renderer.rules.heading_close = (tokens, at) => {
    const id = tokens[at - 2]!.attrGet('id');
    return `<a class="docs-anchor" href="#${id}" aria-hidden="true" tabindex="-1">#</a></${tokens[at]!.tag}>\n`;
  };

  for (const page of pages) {
    for (const token of page.tokens.flatMap(token => token.children ?? [])) {
      if (token.type === 'link_open') token.attrSet('href', href(String(token.attrGet('href') ?? ''), page.file));
    }
    // Sections for the sidebar and the search index: the text from each heading to the next.
    let section: Section = {level: 1, id: '', html: page.title, text: ''};
    page.sections.push(section);
    page.tokens.forEach((token, at) => {
      if (token.type === 'heading_open') {
        section = {level: Number(token.tag.slice(1)), id: String(token.attrGet('id') ?? ''), html: md.renderInline(page.tokens[at + 1]!.content), text: ''};
        page.sections.push(section);
      } else if ((token.type === 'inline' && page.tokens[at - 1]?.type !== 'heading_open') || token.type === 'fence') {
        section.text += `${token.type === 'fence' ? token.content : plain(token)} `;
      }
    });
  }

  const output = join(root, 'site/docs');
  await rm(output, {recursive: true, force: true});
  for (const [at, page] of pages.entries()) {
    const html = render(page, pages[at - 1], pages[at + 1]);
    const directory = join(root, 'site', page.url);
    await mkdir(directory, {recursive: true});
    await writeFile(join(directory, 'index.html'), html);
    await writeFile(join(directory, 'index.md'), pageMarkdown(html, origin));
  }
  const search = pages.flatMap(page => page.sections.map(section => ({
    url: section.id ? `${page.url}#${section.id}` : page.url, page: page.title,
    heading: section.level > 1 ? section.html.replace(/<[^>]+>/g, '') : '',
    text: section.text.replace(/\s+/g, ' ').trim(),
  })));
  await writeFile(join(output, 'search.json'), JSON.stringify(search));
}

/** The page's description: the first sentence of the paragraph it opens with, if it opens with one. */
function description(page: Page): string {
  if (page.url === '/docs/changelog/') return 'What changed in each release of the openmerit package.';
  const [open, first] = page.tokens;
  // A table, list, code block or bold question first says nothing about the whole page.
  if (open?.type !== 'paragraph_open' || first?.content.startsWith('**')) return `OpenMerit docs: ${page.title}.`;
  const text = plain(first).replace(/\s+/g, ' ').trim();
  const sentence = text.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? text;
  return sentence.length > 200 ? `${sentence.slice(0, 197).replace(/\s+\S*$/, '')}…` : sentence;
}

const mark = '<svg viewBox="0 0 28 30" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M3 27V13a11 11 0 0 1 22 0v14M8 27V13a6 6 0 0 1 12 0v14M14 16v11"/></svg>';

function render(page: Page, previous: Page | undefined, next: Page | undefined): string {
  const about = escape(description(page)), title = escape(page.title);
  const toc = page.sections.filter(section => section.level === 2);
  const nav = docsGroups.map(group => `${group.title ? `      <p class="docs-group">${escape(group.title)}</p>\n` : ''}      <ul>\n${group.pages.map(([url, heading]) => {
    if (url !== page.url) return `        <li><a href="${url}">${escape(heading)}</a></li>\n`;
    // The page's own sections, when they are few enough to list.
    const sections = toc.length > 1 && toc.length <= 12 ? `\n          <ul class="docs-toc">\n${toc.map(section => `            <li><a href="#${section.id}">${section.html}</a></li>\n`).join('')}          </ul>\n        ` : '';
    return `        <li><a href="${url}" aria-current="page">${escape(heading)}</a>${sections}</li>\n`;
  }).join('')}      </ul>\n`).join('');
  const pager = (other: Page | undefined, label: string, rel: string) => other ? `<a href="${other.url}" rel="${rel}"><small>${label}</small><span>${escape(other.title)}</span></a>` : '<span></span>';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="${about}">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="#f8f7f4" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#171915" media="(prefers-color-scheme: dark)">
  <meta property="og:type" content="article">
  <meta property="og:title" content="${title} · OpenMerit docs">
  <meta property="og:description" content="${about}">
  <meta property="og:url" content="${origin}${page.url}">
  <meta property="og:site_name" content="OpenMerit">
  <meta property="og:image" content="${origin}/assets/openmerit-og-v1.png">
  <meta name="twitter:card" content="summary_large_image">
  <title>${title} · OpenMerit docs</title>
  <link rel="canonical" href="${origin}${page.url}">
  <link rel="alternate" type="text/markdown" href="index.md">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="preload" href="/assets/geist-sans.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="/assets/geist-serif.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/styles.css?v=20261204-docs">
</head>
<body class="docs-page">
  <a class="skip-link" href="#main">Skip to content</a>
  <aside class="docs-sidebar">
    <div class="docs-bar">
      <a class="docs-brand" href="/docs/">${mark}<span>OpenMerit <em>Docs</em></span></a>
      <button class="docs-menu-button" type="button" aria-expanded="false" aria-controls="docs-nav" hidden>Menu</button>
    </div>
    <button class="docs-search-button" type="button" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>Search<kbd>/</kbd></button>
    <nav id="docs-nav" class="docs-nav" aria-label="Documentation">
${nav}      <p class="docs-links"><a href="/">openmerit.ai</a><a href="${repository}">GitHub</a></p>
    </nav>
  </aside>
  <div class="docs-content">
    <main id="main" class="docs-main">
<h1>${title}</h1>
${md.renderer.render(page.tokens, md.options, {})}    </main>
    <nav class="docs-pager" aria-label="Previous and next page">${pager(previous, 'Previous', 'prev')}${pager(next, 'Next', 'next')}</nav>
    <p class="docs-foot"><a href="index.md">This page as Markdown</a> · <a href="${repository}/blob/main/${page.file}#L${page.line}">Edit on GitHub</a></p>
  </div>
  <script type="module" src="/assets/docs.js"></script>
</body>
</html>
`;
}
