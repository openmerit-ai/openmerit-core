// Builds openmerit.ai/docs/ from openmerit-core/README.md and CHANGELOG.md, so the website's
// documentation is the package's own and never a second copy: one page per README ## section,
// in the sidebar order docsGroups gives, each with its Markdown version (index.md) for agents,
// and /docs/search.json for the search box. The output in site/docs/ is generated; edit the README.
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join, posix} from 'node:path';
import MarkdownIt, {type Token} from 'markdown-it';
import {docsGroups} from '../demo/public-site.ts';
import {pageMarkdown} from './page-markdown.ts';
import {TOOLS} from '../openmerit-core/src/server/tools.ts';

interface Section { level: number; id: string; html: string; text: string }
interface Page { url: string; title: string; file: string; line: number; tokens: Token[]; sections: Section[] }

const origin = 'https://openmerit.ai';
const repository = 'https://github.com/openmerit-ai/openmerit-core';
const readme = 'openmerit-core/README.md', changelog = 'CHANGELOG.md';
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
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
    // A release's date reads "Dec 04, 26"; its <time> keeps the ISO date, which the Markdown copy shows.
    if (url === '/docs/changelog/') tokens.forEach((token, at) => {
      const dated = token.type === 'heading_open' && tokens[at + 1]!.content.match(/^(.+?)(?: —|,) (\d{4})-(\d\d)-(\d\d)$/);
      if (!dated) return;
      const [, version, year, month, day] = dated, inline = tokens[at + 1]!;
      const when = `${months[Number(month) - 1]} ${day}, ${year!.slice(2)}`;
      inline.children = [Object.assign(inline.children![0]!, {type: 'html_inline', content: `<span>${md.utils.escapeHtml(version!)}</span> <time datetime="${year}-${month}-${day}">${when}</time>`})];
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
  // The heading's words sit in a span, so the underline that marks a jump to it spans the words alone.
  md.renderer.rules.heading_open = (tokens, at, options, _env, self) => `${self.renderToken(tokens, at, options)}<span class="docs-heading-text">`;
  md.renderer.rules.heading_close = (tokens, at) => {
    const id = tokens[at - 2]!.attrGet('id');
    return `</span><a class="docs-heading-link" href="#${id}" aria-label="Copy link to this section" data-decoration>${linkIcon}</a></${tokens[at]!.tag}>\n`;
  };
  md.renderer.rules.fence = (tokens, at) => {
    const token = tokens[at]!, lang = token.info.trim().split(/\s+/)[0] ?? '';
    return `<div class="docs-code"><pre${lang ? ` data-lang="${escape(lang)}"` : ''}><code${lang ? ` class="language-${escape(lang)}"` : ''}>${codeLines(token.content.replace(/\n$/, ''), lang)}</code></pre></div>\n`;
  };
  // As the Rex docs do for `rex`: the command name in inline code takes the code's function color.
  md.renderer.rules.code_inline = (tokens, at) => {
    // Each word stays whole, so a flag such as --no-browser never breaks at its hyphen; a long one still may.
    const words = tokens[at]!.content.split(' ').map((word, index) => {
      const kind = [index === 0 && word === 'openmerit' ? 'tok-fn' : '', word.length > 1 && word.length <= 32 ? 'nobr' : ''].filter(Boolean).join(' ');
      return kind ? `<span class="${kind}">${escape(word)}</span>` : escape(word);
    });
    return `<code>${words.join(' ')}</code>`;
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
        section = {level: Number(token.tag.slice(1)), id: String(token.attrGet('id') ?? ''), html: md.renderer.renderInline(page.tokens[at + 1]!.children ?? [], md.options, {}), text: ''};
        page.sections.push(section);
      } else if ((token.type === 'inline' && page.tokens[at - 1]?.type !== 'heading_open') || token.type === 'fence') {
        section.text += `${token.type === 'fence' ? token.content : plain(token)} `;
      }
    });
  }

  const output = join(root, 'site/docs');
  await rm(output, {recursive: true, force: true});
  for (const page of pages) {
    const html = render(page);
    const directory = join(root, 'site', page.url);
    await mkdir(directory, {recursive: true});
    await writeFile(join(directory, 'index.html'), html);
    await writeFile(join(directory, 'index.md'), pageMarkdown(html, origin));
  }
  const search = [...pages.flatMap(page => page.sections.map(section => ({
    url: section.id ? `${page.url}#${section.id}` : page.url, page: page.title,
    heading: section.level > 1 ? section.html.replace(/<[^>]+>/g, '') : '',
    text: section.text.replace(/\s+/g, ' ').trim(),
  }))), ...toolEntries(pages)];
  await writeFile(join(output, 'search.json'), JSON.stringify(search));
}

/**
 * Search entries for the server's MCP tools, from the server's own list, so search finds a tool by its
 * name or its CLI command. Each links to the section that introduces it as "(MCP `name`)", else to
 * Client commands, which lists them all.
 */
function toolEntries(pages: Page[]) {
  return TOOLS.map(tool => {
    const command = `openmerit ${tool.name.replace(/^openmerit_/, '').replace(/_/g, '-')}`;
    const introduces = new RegExp(`\\bMCP ${tool.name}\\b`);
    const home = pages.filter(page => page.url !== '/docs/changelog/')
      .flatMap(page => page.sections.map(section => ({page, section}))).find(each => introduces.test(each.section.text));
    const url = home ? (home.section.id ? `${home.page.url}#${home.section.id}` : home.page.url) : '/docs/client-commands/';
    return {url, page: 'MCP tools', heading: tool.name, tool: command, text: `${tool.title.replace(/^OpenMerit: (.)/, (_all, first: string) => first.toUpperCase())}. ${tool.description}`};
  });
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

// The site's logo as the header draws it: the mark and the wordmark.
const logo = '<svg class="brand-mark" viewBox="0 0 28 30" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M3 27V13a11 11 0 0 1 22 0v14M8 27V13a6 6 0 0 1 12 0v14M14 16v11"/></svg><span>openmerit</span>';
const linkIcon = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 9.5a2.8 2.8 0 0 0 4 0l2.2-2.2a2.8 2.8 0 0 0-4-4l-.7.7"/><path d="M9.5 6.5a2.8 2.8 0 0 0-4 0L3.3 8.7a2.8 2.8 0 0 0 4 4l.7-.7"/></svg>';
const searchIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.75" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="m10.5 10.5 3.25 3.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const agentIcon = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 5 2.5 8l3 3M10.5 5l3 3-3 3M9 3.5l-2 9"/></svg>';

const span = (kind: string, text: string) => `<span class="tok-${kind}">${escape(text)}</span>`;
const JS_KEYWORDS = new Set(['import', 'from', 'export', 'const', 'let', 'var', 'for', 'of', 'in', 'await', 'async', 'if', 'else', 'throw', 'new', 'return', 'function', 'true', 'false', 'null', 'undefined']);

const SHELL = ['sh', 'bash', 'shell', 'console', ''];
/** Longest shell line, in characters, that fits a code panel at the docs' widest measure. */
const SHELL_WIDTH = 62;

/** Splits a long shell comment into several, at spaces. */
function fold(comment: string): string[] {
  const indent = comment.match(/^\s*/)![0], lines: string[] = [];
  for (const word of comment.trim().replace(/^#\s*/, '').split(' ')) {
    const last = lines.length - 1;
    if (last >= 0 && `${lines[last]} ${word}`.length <= SHELL_WIDTH) lines[last] += ` ${word}`;
    else lines.push(`${indent}# ${word}`);
  }
  return lines;
}

/**
 * Lays out a code block so it never scrolls sideways. In shell, a comment after a command moves to its own
 * line above it, and a long command breaks before its flags with a backslash, so it still runs when copied.
 * Each line is its own span, which the stylesheet wraps with a hanging indent on narrow screens.
 */
export function codeLines(code: string, lang: string): string {
  const lines = SHELL.includes(lang) ? code.split('\n').flatMap(line => {
    const at = line.search(/\s#/);
    const command = at < 0 ? line : line.slice(0, at).trimEnd(), comment = at < 0 ? [] : fold(line.slice(at).trim());
    if (line.trimStart().startsWith('#')) return fold(line);
    if (!command.trim()) return [line];
    const broken: string[] = [];
    for (const part of command.split(/ (?=--?[A-Za-z])/)) {
      const last = broken.length - 1;
      if (last >= 0 && `${broken[last]} ${part} \\`.length > SHELL_WIDTH) broken.push(`  ${part}`);
      else if (last >= 0) broken[last] += ` ${part}`;
      else broken.push(part);
    }
    return [...comment, ...broken.map((each, index) => index < broken.length - 1 ? `${each} \\` : each)];
  }) : code.split('\n');
  const commented = SHELL.includes(lang) && lines.some(line => line.trimStart().startsWith('#'));
  let previous = '';
  return lines.map(line => {
    const indent = Math.min(4, Math.floor((line.match(/^ */)?.[0].length ?? 0) / 2));
    // In a commented block each step, its comment and its command, gets a little air above it.
    const startsStep = commented && previous && !previous.trimStart().startsWith('#') && !previous.endsWith('\\') && !/^\s/.test(line);
    const gap = startsStep ? ' gap' : '';
    previous = line;
    return `<span class="line${indent ? ` i${indent}` : ''}${gap}">${highlight(line, lang)}\n</span>`;
  }).join('');
}

/** Colors code at build time, so the page needs no highlighter: shell and JavaScript, the README's languages. */
export function highlight(code: string, lang: string): string {
  if (lang === 'js' || lang === 'ts' || lang === 'javascript' || lang === 'typescript') {
    return code.replace(/(\/\/[^\n]*)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\b(\d+(?:\.\d+)?)\b|([A-Za-z_$][\w$]*)(?=\s*\()|([A-Za-z_$][\w$]*)|([^\w\s"'`/]+|\/)|(\s+)/g,
      (_all, comment?: string, string?: string, number?: string, call?: string, word?: string, punct?: string, space?: string) => {
        if (comment) return span('comment', comment);
        if (string) return span('string', string);
        if (number) return span('number', number);
        if (call) return JS_KEYWORDS.has(call) ? span('keyword', call) : span('fn', call);
        if (word) return JS_KEYWORDS.has(word) ? span('keyword', word) : escape(word);
        if (punct) return /^(=>|===|!==|\?\?|&&|\|\||[=!<>+\-*%]=?)$/.test(punct) ? span('operator', punct) : escape(punct);
        return escape(space ?? '');
      });
  }
  if (!SHELL.includes(lang)) return escape(code);
  return code.split('\n').map(line => {
    // A comment starts at a # that begins the line or follows a space.
    const at = line.search(/(^|\s)#/), hash = at < 0 ? -1 : line.indexOf('#', at);
    const command = hash < 0 ? line : line.slice(0, hash), comment = hash < 0 ? '' : line.slice(hash);
    // An indented line continues the command above it, so its first word is an argument.
    let first = !/^\s/.test(line);
    const body = command.replace(/("(?:\\.|[^"\\])*"|'[^']*')|(\s+)|(\|\||&&|[|;>])|(--?[A-Za-z][\w-]*(?:=\S*)?)|(\$\w+|\$\{[^}]*\})|(\S+)/g,
      (_all, string?: string, space?: string, operator?: string, flag?: string, variable?: string, word?: string) => {
        if (space) return space;
        if (operator) { first = true; return span('operator', operator); }
        if (string) { first = false; return span('string', string); }
        if (flag && !first) return span('property', flag);
        if (variable) { first = false; return span('variable', variable); }
        const text = word ?? flag ?? '';
        if (first) { first = false; return span('fn', text); }
        return escape(text);
      });
    return body + (comment ? span('comment', comment) : '');
  }).join('\n');
}

function render(page: Page): string {
  const about = escape(description(page)), title = escape(page.title);
  const group = docsGroups.find(each => each.pages.some(([url]) => url === page.url))!;
  const toc = page.sections.filter(section => section.level === 2 && section.text.trim());
  const nav = docsGroups.map(each => `        <div class="docs-group">\n${each.title ? `          <h2>${escape(each.title)}</h2>\n` : ''}          <ul>\n${each.pages.map(([url, heading]) => {
    if (url !== page.url) return `            <li><a class="docs-nav-link" href="${url}">${escape(heading)}</a></li>\n`;
    // The page's own sections, drawn as branches of a tree; a long list, such as the changelog's
    // releases, scrolls in a window about seven rows tall.
    const sections = toc.length > 1 ? `\n              <ul class="docs-toc${toc.length > 7 ? ' is-scroll' : ''}">\n${toc.map(section => `                <li><a class="docs-nav-link" href="#${section.id}"${toc.length > 7 ? ` title="${escape(section.html.replace(/<[^>]+>/g, ''))}"` : ''}>${section.html}</a></li>\n`).join('')}              </ul>\n            ` : '';
    return `            <li><a class="docs-nav-link" href="${url}" aria-current="page">${escape(heading)}</a>${sections}</li>\n`;
  }).join('')}          </ul>\n        </div>\n`).join('');
  // The group goes before the title, as a breadcrumb, for people; agents read the title alone.
  const crumb = group.title ? `<span class="docs-crumb" aria-hidden="true">${escape(group.title)}<span class="docs-crumb-sep">/</span></span>` : '';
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
  <meta property="og:image" content="${origin}/assets/openmerit-og-v3.png">
  <meta name="twitter:card" content="summary_large_image">
  <title>${title} · OpenMerit docs</title>
  <link rel="canonical" href="${origin}${page.url}">
  <link rel="alternate" type="text/markdown" href="index.md" title="This page as Markdown, for agents">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="preload" href="/assets/geist-sans.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="/assets/geist-serif.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/styles.css?v=20261207-docs">
</head>
<body class="docs-page">
  <a class="skip-link" href="#main">Skip to content</a>
  <a class="brand docs-logo docs-page-logo" href="/docs/" aria-label="OpenMerit docs">${logo}</a>
  <button class="docs-menu-toggle" type="button" aria-label="Open menu" aria-expanded="false" aria-controls="docs-sidebar" hidden><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path class="bar-top" d="M3.5 7.25h13"/><path class="bar-bottom" d="M3.5 12.75h13"/></svg></button>
  <aside id="docs-sidebar" class="docs-sidebar">
    <div class="docs-sidebar-scroll">
      <a class="brand docs-logo" href="/docs/" aria-label="OpenMerit docs">${logo}</a>
      <button class="docs-search-trigger" type="button" hidden>${searchIcon}<span>Search</span><kbd>⌘K</kbd></button>
      <nav class="docs-nav" aria-label="Documentation">
${nav}      </nav>
      <p class="docs-side-foot"><a href="${repository}">GitHub</a></p>
    </div>
  </aside>
  <main id="main" class="docs-main">
<h1>${crumb}${title}</h1>
<p class="docs-page-actions" data-decoration hidden><button class="docs-agent-copy" type="button">${agentIcon}<span aria-live="polite">Copy page for your agent</span></button></p>
${md.renderer.render(page.tokens, md.options, {})}  </main>
  <script type="module" src="/assets/docs.js"></script>
</body>
</html>
`;
}
