// The docs pages' interactions: the phone menu, Copy buttons on code, heading links that copy
// their address, the current section in the sidebar, a green underline that sweeps under a
// heading after a jump to it, copying the page as Markdown for an agent, and search. Without this script the pages still work: the sidebar shows in full and the
// search trigger stays hidden.
// An entry with a tool is one of the server's MCP tools: heading is its name, tool its CLI command.
interface Entry { url: string; page: string; heading: string; text: string; tool?: string }

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const copyIcon = '<svg class="idle" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="2"/><path d="M10.5 5.5v-1a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h1"/></svg><svg class="done" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7"/></svg>';
document.body.classList.add('docs-has-js');

/** Marks a control as done for a moment, as its icon or color shows. */
const flash = (element: HTMLElement) => {
  element.dataset.copied = '';
  setTimeout(() => { delete element.dataset.copied; }, 1400);
};

// Phone menu: a full-screen sheet that slides in, with the toggle turning into a close mark.
const toggle = document.querySelector<HTMLButtonElement>('.docs-menu-toggle');
const sidebar = document.querySelector<HTMLElement>('#docs-sidebar');
if (toggle && sidebar) {
  toggle.hidden = false;
  const setOpen = (open: boolean) => {
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    sidebar.classList.toggle('is-open', open);
    if (open) sidebar.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({block: 'center'});
  };
  toggle.addEventListener('click', () => setOpen(toggle.getAttribute('aria-expanded') !== 'true'));
  // A link to a section of this page closes the menu so the section shows.
  sidebar.addEventListener('click', event => { if ((event.target as Element).closest('a[href^="#"]')) setOpen(false); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && sidebar.classList.contains('is-open')) { setOpen(false); toggle.focus(); } });
  // Once the page scrolls under it, the toggle lifts off the page.
  const lift = () => toggle.classList.toggle('is-lifted', scrollY > 8);
  addEventListener('scroll', lift, {passive: true});
  lift();
}

document.querySelectorAll<HTMLElement>('.docs-code').forEach(block => {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'docs-copy';
  button.setAttribute('aria-label', 'Copy code');
  button.innerHTML = copyIcon;
  button.addEventListener('click', async () => {
    await navigator.clipboard.writeText(block.querySelector('code')?.textContent ?? '');
    button.setAttribute('aria-label', 'Copied');
    flash(button);
    setTimeout(() => button.setAttribute('aria-label', 'Copy code'), 1400);
  });
  block.append(button);
});

// A green underline sweeps once under the heading a jump lands on.
const sweep = (id: string) => {
  const heading = id && document.getElementById(decodeURIComponent(id));
  if (!heading || reduced || !/^H[23]$/.test(heading.tagName)) return;
  heading.classList.remove('is-swept');
  void heading.offsetWidth;
  heading.classList.add('is-swept');
  heading.querySelector('.docs-heading-text')?.addEventListener('animationend', () => heading.classList.remove('is-swept'), {once: true});
};
addEventListener('hashchange', () => sweep(location.hash.slice(1)));
if (location.hash) setTimeout(() => sweep(location.hash.slice(1)), 120);

document.querySelectorAll<HTMLAnchorElement>('.docs-heading-link').forEach(link => {
  link.addEventListener('click', event => {
    event.preventDefault();
    const url = new URL(link.getAttribute('href')!, location.href).href;
    history.replaceState(null, '', url);
    void navigator.clipboard?.writeText(url).catch(() => {});
    link.setAttribute('aria-label', 'Link copied');
    flash(link);
    setTimeout(() => link.setAttribute('aria-label', 'Copy link to this section'), 1400);
    link.parentElement?.scrollIntoView({behavior: reduced ? 'auto' : 'smooth'});
    sweep(link.parentElement?.id ?? '');
  });
});

// Copy page for your agent: the page's Markdown, as the server sends it for Accept: text/markdown.
const agentCopy = document.querySelector<HTMLButtonElement>('.docs-agent-copy');
if (agentCopy) {
  const label = agentCopy.querySelector('span')!, idle = label.textContent ?? '';
  let markdown: Promise<string> | null = null;
  const fetchMarkdown = () => markdown ??= fetch(location.pathname, {headers: {Accept: 'text/markdown'}})
    .then(response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.text(); })
    .catch((error: unknown) => { markdown = null; throw error; });
  agentCopy.addEventListener('pointerenter', () => void fetchMarkdown().catch(() => {}), {once: true});
  agentCopy.addEventListener('click', async () => {
    try {
      // Safari allows a write only when it starts in the click, so the text follows as a promise.
      if (typeof ClipboardItem !== 'undefined') await navigator.clipboard.write([new ClipboardItem({'text/plain': fetchMarkdown().then(text => new Blob([text], {type: 'text/plain'}))})]);
      else await navigator.clipboard.writeText(await fetchMarkdown());
      label.textContent = 'Copied as Markdown';
      flash(agentCopy);
    } catch {
      label.textContent = 'Couldn’t copy; try again';
    }
    setTimeout(() => { label.textContent = idle; }, 1600);
  });
  agentCopy.parentElement!.hidden = false;
}

// The sidebar marks the section being read.
const tocLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('.docs-toc a'));
if (tocLinks.length) {
  const headings = tocLinks.map(link => document.getElementById(decodeURIComponent(link.hash.slice(1)))).filter((heading): heading is HTMLElement => !!heading);
  const mark = () => {
    const line = innerHeight * .3;
    let current = -1;
    headings.forEach((heading, at) => { if (heading.getBoundingClientRect().top < line) current = at; });
    if (innerHeight + scrollY >= document.documentElement.scrollHeight - 2) current = headings.length - 1;
    tocLinks.forEach((link, at) => link.classList.toggle('is-active', at === current));
  };
  addEventListener('scroll', mark, {passive: true});
  mark();
}

const trigger = document.querySelector<HTMLButtonElement>('.docs-search-trigger');
if (trigger) {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  trigger.querySelector('kbd')!.textContent = mac ? '⌘K' : 'Ctrl K';
  const dialog = document.createElement('dialog');
  dialog.className = 'docs-search';
  dialog.setAttribute('aria-label', 'Search the docs');
  dialog.innerHTML = `<div class="docs-search-box"><div class="docs-search-field">${trigger.querySelector('svg')!.outerHTML}<input type="search" placeholder="Search" aria-label="Search the docs" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="false" aria-controls="docs-search-results"><button type="button" class="docs-search-close" aria-label="Close search">esc</button></div><div id="docs-search-results" class="docs-search-results" role="listbox"></div></div>`;
  document.body.append(dialog);
  const input = dialog.querySelector('input')!, list = dialog.querySelector<HTMLElement>('.docs-search-results')!;
  let entries: Entry[] | null = null, loading: Promise<Entry[]> | null = null, results: Entry[] = [], active = 0;

  const escape = (text: string) => text.replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`);
  const words = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);
  const highlight = (text: string, query: string) => {
    const terms = words(query).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return terms.length ? escape(text).replace(new RegExp(`(${terms.join('|')})`, 'gi'), '<mark>$1</mark>') : escape(text);
  };
  // Every word must appear. Title and heading matches come first, then the current docs before past releases.
  const search = (all: Entry[], query: string) => {
    const terms = words(query);
    if (!terms.length) return [];
    const score = (entry: Entry) => {
      // A tool matches on its name and CLI command alone, read with underscores and hyphens as spaces.
      if (entry.tool) {
        const names = `${entry.heading} ${entry.tool}`.toLowerCase(), spaced = names.replace(/[_-]/g, ' ');
        return terms.every(word => names.includes(word) || spaced.includes(word)) ? 30 : 0;
      }
      const title = `${entry.page} ${entry.heading}`.toLowerCase(), body = entry.text.toLowerCase();
      if (!terms.every(word => title.includes(word) || body.includes(word))) return 0;
      return (entry.url.startsWith('/docs/changelog/') ? 1 : 2) + terms.filter(word => title.includes(word)).length * 10;
    };
    return all.map(entry => ({entry, score: score(entry)})).filter(match => match.score).sort((a, b) => b.score - a.score).slice(0, 12).map(match => match.entry);
  };
  const excerpt = (entry: Entry, query: string) => {
    const first = words(query)[0] ?? '', at = Math.max(0, entry.text.toLowerCase().indexOf(first) - 50);
    const cut = entry.text.slice(at, at + 220).replace(at ? /^\S*[\s.,;:)]*/ : /^/, '');
    return `${at ? '…' : ''}${cut}${at + 220 < entry.text.length ? '…' : ''}`;
  };
  const render = () => {
    const query = input.value.trim();
    input.setAttribute('aria-expanded', String(results.length > 0));
    if (!query) { list.innerHTML = ''; input.removeAttribute('aria-activedescendant'); return; }
    if (!entries) { list.innerHTML = '<div class="docs-search-loading" aria-label="Loading"><i></i><i></i><i></i></div>'; return; }
    if (!results.length) { list.innerHTML = `<p class="docs-search-empty">No results for “${escape(query)}”</p>`; return; }
    let page = '';
    list.innerHTML = results.map((entry, at) => {
      const group = entry.page !== page ? `<p class="docs-search-group">${escape(entry.page)}</p>` : '';
      page = entry.page;
      const title = entry.tool ? `<code>${highlight(entry.heading, query)}</code><span class="docs-search-cli">${highlight(entry.tool, query)}</span>` : highlight(entry.heading || entry.page, query);
      const about = entry.tool ? escape(entry.text.match(/^.+?\.(?=\s|$)/)?.[0] ?? entry.text) : highlight(excerpt(entry, query), query);
      return `${group}<a role="option" id="docs-result-${at}" class="docs-search-item${entry.tool ? ' is-tool' : ''}" href="${escape(entry.url)}" aria-selected="${at === active}"><span><span class="docs-search-title">${title}</span><span class="docs-search-excerpt">${about}</span></span><span class="docs-search-enter" aria-hidden="true">↵</span></a>`;
    }).join('');
    input.setAttribute('aria-activedescendant', `docs-result-${active}`);
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({block: 'nearest'});
  };
  const run = () => { results = entries ? search(entries, input.value) : []; active = 0; render(); };
  const load = () => {
    loading ??= fetch('/docs/search.json').then(response => response.json() as Promise<Entry[]>).then(all => { entries = all; run(); return all; });
    return loading;
  };
  const go = (url: string) => {
    dialog.close();
    const target = new URL(url, location.href);
    if (target.pathname === location.pathname && target.hash) { location.hash = target.hash; return; }
    location.href = target.href;
  };
  const open = () => {
    if (dialog.open) { input.select(); return; }
    void load();
    dialog.showModal();
    input.select();
  };
  // Prefetch the index when the pointer heads for the trigger, so results show on the first key.
  trigger.addEventListener('pointerenter', () => void load(), {once: true});
  trigger.hidden = false;
  trigger.addEventListener('click', open);
  input.addEventListener('input', run);
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!results.length) return;
      active = (active + (event.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length;
      render();
    } else if (event.key === 'Escape') {
      // A search field's own Escape only clears it; one press should close search.
      event.preventDefault();
      dialog.close();
    } else if (event.key === 'Enter') {
      const chosen = results[active];
      if (chosen) { event.preventDefault(); go(chosen.url); }
    }
  });
  list.addEventListener('pointermove', event => {
    const item = (event.target as Element).closest<HTMLElement>('.docs-search-item');
    const at = item ? Number(item.id.replace('docs-result-', '')) : -1;
    if (at >= 0 && at !== active) { active = at; list.querySelectorAll('.docs-search-item').forEach((each, index) => each.setAttribute('aria-selected', String(index === at))); input.setAttribute('aria-activedescendant', item!.id); }
  });
  list.addEventListener('click', event => {
    const item = (event.target as Element).closest<HTMLAnchorElement>('.docs-search-item');
    if (item && !(event.metaKey || event.ctrlKey || event.shiftKey)) { event.preventDefault(); go(item.getAttribute('href')!); }
  });
  dialog.querySelector('.docs-search-close')!.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => trigger.focus({preventScroll: true}));
  document.addEventListener('keydown', event => {
    const typing = event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]');
    if ((event.key === '/' && !typing) || (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey))) { event.preventDefault(); open(); }
  });
}
