import TurndownService from 'turndown';

// Converts one of the site's own pages to the Markdown that AI agents get when
// they ask for text/markdown: front matter from its metadata, then its <main>.
const turndown = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced', emDelimiter: '*' });
// Decorations, icons, video controls and the form's fields carry no content for an agent.
turndown.remove(['script', 'style', 'button', 'input', 'select', 'textarea', 'label']);
// A rule, not remove(): Turndown tries its own rules, such as links, before removals, so a
// hidden heading anchor would otherwise come out as [#](#id).
turndown.addRule('decoration', { filter: node => node.nodeName.toLowerCase() === 'svg' || node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('data-decoration') || node.classList.contains('film-controls') || node.classList.contains('film-status'), replacement: () => '' });
turndown.addRule('video', { filter: 'video', replacement: (_content, node) => {
  const video = node as HTMLVideoElement;
  return `[${video.getAttribute('aria-label') ?? 'Video'}](${video.querySelector('source')?.getAttribute('src') ?? ''})`;
} });
// A form's fields would vanish with the inputs, so list them instead; agents can't submit it.
turndown.addRule('form', { filter: 'form', replacement: (content, node) => {
  const fields = Array.from(node.querySelectorAll('label:not([aria-hidden="true"]) .sr-only'), label => (label.textContent ?? '').trim());
  const list = fields.length ? `\n\nThe form on this page asks for:\n\n${fields.map(field => `- ${field}`).join('\n')}\n\n` : '';
  const body = content.replace(/\s*\\\* Required\./g, '');
  // Under the form's own heading when it has one.
  return `\n\n${/^#+ .*$/m.test(body) ? body.replace(/^(#+ .*)$/m, `$1${list}`) : list + body}\n\n`;
} });
turndown.addRule('table', { filter: 'table', replacement: content => `\n\n${content.trim()}\n\n` });
turndown.addRule('tableSection', { filter: ['thead', 'tbody'], replacement: content => content });
turndown.addRule('tableRow', { filter: 'tr', replacement: (content, node) => {
  const row = `|${content}\n`;
  return node.parentNode?.nodeName === 'THEAD' ? `${row}|${' --- |'.repeat(node.querySelectorAll('th, td').length)}\n` : row;
} });
turndown.addRule('tableCell', { filter: ['th', 'td'], replacement: content => ` ${content.trim().replace(/\n+/g, ' ').replace(/\|/g, '\\|')} |` });
// A date shown for people, such as a release's "Dec 04, 26", goes to agents as its ISO date.
turndown.addRule('time', { filter: node => node.nodeName === 'TIME' && node.hasAttribute('datetime'), replacement: (_content, node) => `— ${(node as HTMLElement).getAttribute('datetime')}` });
turndown.addRule('term', { filter: 'dt', replacement: content => `\n\n**${content.trim()}**\n` });
turndown.addRule('definition', { filter: 'dd', replacement: content => `${content.trim()}\n\n` });

const attribute = (html: string, pattern: RegExp) => html.match(pattern)?.[1]?.replace(/&amp;/g, '&');
const yaml = (value: string) => JSON.stringify(value);

export function pageMarkdown(html: string, origin: string): string {
  const main = html.match(/<main\b[^>]*>([\s\S]*)<\/main>/)?.[1];
  if (!main) throw new Error('Page has no <main> element.');
  // Root-relative links and media become absolute, so they still work outside the page.
  const body = turndown.turndown(main.replace(/\b(href|src)="\/(?!\/)/g, `$1="${origin}/`));
  const title = attribute(html, /<title>([^<]*)<\/title>/);
  const description = attribute(html, /<meta name="description" content="([^"]*)"/);
  const url = attribute(html, /<link rel="canonical" href="([^"]*)"/);
  const front = [title && `title: ${yaml(title)}`, description && `description: ${yaml(description)}`, url && `url: ${yaml(url)}`].filter(Boolean);
  const tidy = body.replace(/^[ \t]+$/gm, '').replace(/^ +\[/gm, '[').replace(/^(#{1,6}) {2,}/gm, '$1 ').replace(/\n{3,}/g, '\n\n').trim();
  return `${front.length ? `---\n${front.join('\n')}\n---\n\n` : ''}${tidy}\n`;
}
