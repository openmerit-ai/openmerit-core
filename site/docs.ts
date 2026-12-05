// The docs pages' interactions: the phone menu, Copy buttons on code, heading links that copy
// their address, the current section in the sidebar, a green underline that sweeps under a
// heading after a jump to it, copying the page as Markdown for an agent, search, and page changes
// that swap the article in place. Without this script the pages still work: every link loads its
// page, the sidebar shows in full and the search trigger stays hidden.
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
const setMenuOpen = (open: boolean) => {
  if (!toggle || !sidebar) return;
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
  sidebar.classList.toggle('is-open', open);
  if (open) sidebar.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({block: 'center'});
};
if (toggle && sidebar) {
  toggle.hidden = false;
  toggle.addEventListener('click', () => setMenuOpen(toggle.getAttribute('aria-expanded') !== 'true'));
  // A link to a section of this page closes the menu so the section shows.
  sidebar.addEventListener('click', event => { if ((event.target as Element).closest('a[href^="#"]')) setMenuOpen(false); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && sidebar.classList.contains('is-open')) { setMenuOpen(false); toggle.focus(); } });
  // Once the page scrolls under it, the toggle lifts off the page.
  const lift = () => toggle.classList.toggle('is-lifted', scrollY > 8);
  addEventListener('scroll', lift, {passive: true});
  lift();
}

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

// Heading links copy their section's address; one listener serves every page the article shows.
document.addEventListener('click', event => {
  const link = (event.target as Element).closest<HTMLAnchorElement>('.docs-heading-link');
  if (!link) return;
  event.preventDefault();
  const url = new URL(link.getAttribute('href')!, location.href).href;
  history.replaceState(history.state, '', url);
  void navigator.clipboard?.writeText(url).catch(() => {});
  link.setAttribute('aria-label', 'Link copied');
  flash(link);
  setTimeout(() => link.setAttribute('aria-label', 'Copy link to this section'), 1400);
  link.parentElement?.scrollIntoView({behavior: reduced ? 'auto' : 'smooth'});
  sweep(link.parentElement?.id ?? '');
});

/**
 * What one page's article needs: Copy buttons on its code, Copy page for your agent, and the
 * sidebar's mark on the section being read. It runs on load and after each in-place page change;
 * the signal ends the previous page's listeners.
 */
const setupPage = (signal: AbortSignal) => {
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

  // Copy page for your agent: the page's Markdown, as the server sends it for Accept: text/markdown.
  const agentCopy = document.querySelector<HTMLButtonElement>('.docs-agent-copy');
  if (agentCopy) {
    const label = agentCopy.querySelector('span')!, idle = label.textContent ?? '', path = location.pathname;
    let markdown: Promise<string> | null = null;
    const fetchMarkdown = () => markdown ??= fetch(path, {headers: {Accept: 'text/markdown'}})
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
    // When the section changes, its green branch moves like a worm: it pulls back out of the old
    // branch into the trunk, slides along it and grows out into the new one, head first, tail after.
    const toc = tocLinks[0]!.closest<HTMLElement>('.docs-toc')!;
    const worm = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    worm.classList.add('docs-toc-worm');
    worm.setAttribute('aria-hidden', 'true');
    const trail = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    worm.append(trail);
    toc.append(worm);
    // A branch as the CSS draws it: down the trunk from the item's top, round the curve, out to the text.
    const branch = (at: number) => {
      const item = tocLinks[at]!.closest('li')!, em = parseFloat(getComputedStyle(item).fontSize);
      const x = .3 * em + .5, r = .6 * em - .5, top = item.offsetTop, elbow = top + .92 * em - .5, end = 1.05 * em;
      return {x, r, top, elbow, end, length: elbow - r - top + Math.PI * r / 2 + end - x - r};
    };
    // The worm runs along one route, from the branch it left (origin) to the one it heads for (goal);
    // head and tail are lengths along that route. Scrolling to a far section passes the ones between,
    // so the goal can change mid-move: while the head is still on the trunk, the route bends to the new
    // goal and the worm keeps going from where it is; once the head is in a branch, the next move waits.
    let shown = -1, frame = 0, origin = -1, goal = -1, head = 0, tail = 0, waiting = -1;
    const routeTo = (to: number) => {
      const a = branch(origin), b = branch(to);
      trail.setAttribute('d', `M${a.end} ${a.elbow}H${a.x + a.r}A${a.r} ${a.r} 0 0 1 ${a.x} ${a.elbow - a.r}V${a.top}V${b.top}V${b.elbow - b.r}A${b.r} ${b.r} 0 0 0 ${b.x + b.r} ${b.elbow}H${b.end}`);
      return {total: trail.getTotalLength(), arrive: b.length};
    };
    // How far the routes from origin to two goals run together before they part.
    const shared = (one: number, other: number) => {
      const a = branch(origin), b = branch(one), c = branch(other);
      if (b.top > a.top && c.top > a.top) return a.length + Math.min(b.elbow - b.r, c.elbow - c.r) - a.top;
      if (b.top < a.top && c.top < a.top) return a.length + a.top - Math.max(b.top, c.top);
      return a.length;
    };
    const inOut = (t: number) => t < .5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
    const out = (t: number) => 1 - (1 - t) ** 3;
    const slide = (from: number, to: number) => {
      const bending = frame !== 0;
      if (bending && head > shared(goal, to)) { waiting = to; return; }
      if (!bending) { origin = from; head = branch(from).length; tail = 0; }
      goal = to; waiting = -1;
      const {total, arrive} = routeTo(to), head0 = head, tail0 = tail;
      // A fresh move eases in with the tail held back; a bent one carries on at speed.
      const ease = bending ? out : inOut, lag = bending && tail0 > 0 ? 0 : .25;
      const duration = 320 + Math.min(400, (total - arrive - tail0) * 1.6);
      const span = (t: number, start: number, stop: number) => ease(Math.min(1, Math.max(0, (t - start) / (stop - start))));
      const started = performance.now();
      toc.classList.add('is-moving');
      cancelAnimationFrame(frame);
      const draw = (t: number) => {
        head = head0 + (total - head0) * span(t, 0, .75);
        tail = tail0 + (total - arrive - tail0) * span(t, lag, 1);
        trail.style.strokeDasharray = `${head - tail} ${total}`;
        trail.style.strokeDashoffset = String(-tail);
      };
      // Drawn at once, so the new route never shows for a frame with the last move's dash.
      draw(0);
      const step = (now: number) => {
        const t = Math.min(1, (now - started) / duration);
        draw(t);
        if (t < 1) { frame = requestAnimationFrame(step); return; }
        frame = 0;
        if (waiting >= 0 && waiting !== goal) slide(goal, waiting);
        else toc.classList.remove('is-moving');
      };
      frame = requestAnimationFrame(step);
    };
    // A click on a section marks it at once and holds that mark while the page scrolls there, so
    // the worm goes straight to it instead of into each section the scroll passes on the way.
    let pinned = -1, settle = 0;
    const release = () => { clearTimeout(settle); settle = window.setTimeout(() => { pinned = -1; mark(); }, 160); };
    toc.addEventListener('click', event => {
      const link = (event.target as Element).closest<HTMLAnchorElement>('.docs-toc a');
      const at = link ? tocLinks.indexOf(link) : -1;
      if (at < 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      pinned = at;
      show(at);
      release();
    }, {signal});
    const mark = () => {
      if (pinned >= 0) { release(); return; }
      const line = innerHeight * .3;
      let current = -1;
      headings.forEach((heading, at) => { if (heading.getBoundingClientRect().top < line) current = at; });
      if (innerHeight + scrollY >= document.documentElement.scrollHeight - 2) current = headings.length - 1;
      show(current);
    };
    function show(current: number) {
      if (current === shown) return;
      // A list that scrolls keeps the section being read in its middle.
      if (current >= 0 && toc.classList.contains('is-scroll')) {
        const item = tocLinks[current]!.closest('li')!;
        toc.scrollTo({top: item.offsetTop - (toc.clientHeight - item.offsetHeight) / 2, behavior: reduced || shown < 0 ? 'auto' : 'smooth'});
      }
      if (shown >= 0 && current >= 0 && !reduced && toc.offsetParent) slide(shown, current);
      shown = current;
      tocLinks.forEach((link, at) => link.classList.toggle('is-active', at === current));
    }
    addEventListener('scroll', mark, {passive: true, signal});
    mark();
    // Rows in the last row and a half before an edge the list scrolls past fade and shrink.
    if (toc.classList.contains('is-scroll')) {
      const rows = Array.from(toc.children).filter((child): child is HTMLElement => child.tagName === 'LI');
      const edges = () => {
        const zone = rows[0]!.offsetHeight * 1.5, top = toc.scrollTop, bottom = top + toc.clientHeight;
        const above = top > 1, below = bottom < toc.scrollHeight - 1;
        toc.style.setProperty('--above', above ? `${zone}px` : '0px');
        toc.style.setProperty('--below', below ? `${zone}px` : '0px');
        rows.forEach(row => {
          const middle = row.offsetTop + row.offsetHeight / 2;
          const edge = Math.max(above ? 1 - (middle - top) / zone : 0, below ? 1 - (bottom - middle) / zone : 0);
          row.style.setProperty('--edge', String(Math.min(1, Math.max(0, edge)).toFixed(3)));
        });
      };
      toc.addEventListener('scroll', edges, {passive: true, signal});
      addEventListener('resize', edges, {passive: true, signal});
      edges();
      // The list sits at the foot of the sidebar; scroll the sidebar so it shows whole above the footer.
      void document.fonts.ready.then(() => toc.scrollIntoView({block: 'nearest'}));
    }
  }
};
let pageListeners = new AbortController();
setupPage(pageListeners.signal);

// Page changes, as in the Rex docs: a link to another docs page swaps the article and the sidebar's
// list in place, with no reload and no fade between the two pages. Each page is fetched when the
// pointer, a finger or the keyboard reaches its link, so it is usually there before the click.
// Those early fetches send "Purpose: prefetch", which the domain router does not count as a
// pageview; opening a page that came early sends the GET that counts it.
const pages = new Map<string, Promise<string>>();
const early = new Set<string>();
const isDocsPage = (url: URL) => url.origin === location.origin && url.pathname.startsWith('/docs/') && !/\.[a-z]+$/i.test(url.pathname);
const fetchPage = (path: string, prefetch: boolean) => {
  let page = pages.get(path);
  if (!page) {
    page = fetch(path, {cache: 'no-store', headers: prefetch ? {Purpose: 'prefetch'} : {}}).then(response => {
      if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) throw new Error(`HTTP ${response.status}`);
      return response.text();
    });
    page.catch(() => { pages.delete(path); early.delete(path); });
    pages.set(path, page);
    if (prefetch) early.add(path);
  }
  return page;
};
const linkTarget = (event: Event) => {
  const link = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
  if (!link || link.target || link.hasAttribute('download')) return null;
  const url = new URL(link.href);
  return isDocsPage(url) ? url : null;
};
const warm = (event: Event) => {
  const url = linkTarget(event);
  if (url && url.pathname !== location.pathname) void fetchPage(url.pathname, true).catch(() => {});
};
document.addEventListener('pointerover', warm, {passive: true});
document.addEventListener('touchstart', warm, {passive: true});
document.addEventListener('focusin', warm);

history.scrollRestoration = 'manual';
let shown = location.pathname, change = 0;
const remember = () => history.replaceState({...(history.state as object | null), scroll: scrollY}, '');
addEventListener('pagehide', remember);
const show = async (url: URL, how: 'push' | 'back') => {
  const ticket = ++change;
  let html: string;
  try {
    html = await fetchPage(url.pathname, false);
  } catch {
    location.assign(url.href);
    return;
  }
  if (ticket !== change) return;
  const next = new DOMParser().parseFromString(html, 'text/html');
  const main = next.querySelector('#main'), nav = next.querySelector('.docs-nav');
  if (!main || !nav) { location.assign(url.href); return; }
  if (early.delete(url.pathname)) void fetch(url.pathname, {cache: 'no-store', keepalive: true}).catch(() => {});
  if (how === 'push') { remember(); history.pushState({scroll: 0}, '', url.href); }
  document.title = next.title;
  for (const selector of ['meta[name="description"]', 'link[rel="canonical"]']) {
    const now = document.querySelector(selector), then = next.querySelector(selector);
    if (now && then) now.replaceWith(then);
  }
  document.querySelector('#main')!.replaceWith(document.adoptNode(main));
  document.querySelector('.docs-nav')!.replaceWith(document.adoptNode(nav));
  shown = url.pathname;
  pageListeners.abort();
  pageListeners = new AbortController();
  setupPage(pageListeners.signal);
  setMenuOpen(false);
  const target = url.hash ? document.getElementById(decodeURIComponent(url.hash.slice(1))) : null;
  const saved = how === 'back' ? (history.state as {scroll?: number} | null)?.scroll : undefined;
  // A new page starts where it should at once, as a load does; the site's smooth scrolling is for jumps within a page.
  if (target) { target.scrollIntoView({behavior: 'instant'}); sweep(target.id); } else scrollTo({top: saved ?? 0, behavior: 'instant'});
  // Screen readers start at the new page's title, as after a load.
  const title = document.querySelector<HTMLElement>('#main h1');
  if (title) { title.tabIndex = -1; title.focus({preventScroll: true}); }
  document.querySelector('.docs-nav [aria-current="page"]')?.scrollIntoView({block: 'nearest'});
};
const go = (url: URL) => {
  if (url.pathname === location.pathname && url.hash) { location.hash = url.hash; return; }
  void show(url, 'push');
};
document.addEventListener('click', event => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const url = linkTarget(event);
  if (!url || (url.pathname === location.pathname && url.hash)) return;
  event.preventDefault();
  go(url);
});
addEventListener('popstate', () => {
  if (location.pathname !== shown) void show(new URL(location.href), 'back');
});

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
  // Results carry the sidebar's breadcrumb, "Use / MCP", read from the sidebar itself.
  const groupOf = (url: string) => {
    const link = document.querySelector(`.docs-nav a[href="${new URL(url, location.href).pathname}"]`);
    return link?.closest('.docs-group')?.querySelector('h2')?.textContent ?? '';
  };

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
      const crumb = entry.tool ? '' : groupOf(entry.url);
      const group = entry.page !== page ? `<p class="docs-search-group">${crumb ? `${escape(crumb)}<span class="docs-crumb-sep">/</span>` : ''}${escape(entry.page)}</p>` : '';
      page = entry.page;
      const title = entry.tool ? `<code>${highlight(entry.heading, query)}</code><span class="docs-search-cli">${highlight(entry.tool, query)}</span>` : highlight(entry.heading || entry.page, query);
      const about = entry.tool ? escape(entry.text.match(/^.+?\.(?=\s|$)/)?.[0] ?? entry.text) : highlight(excerpt(entry, query), query);
      return `${group}<a role="option" id="docs-result-${at}" class="docs-search-item${entry.tool ? ' is-tool' : ''}" href="${escape(entry.url)}" aria-selected="${at === active}"><span><span class="docs-search-title">${title}</span><span class="docs-search-excerpt">${about}</span></span></a>`;
    }).join('');
    input.setAttribute('aria-activedescendant', `docs-result-${active}`);
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({block: 'nearest'});
  };
  const run = () => { results = entries ? search(entries, input.value) : []; active = 0; render(); };
  const load = () => {
    loading ??= fetch('/docs/search.json').then(response => response.json() as Promise<Entry[]>).then(all => { entries = all; run(); return all; });
    return loading;
  };
  // Search opens like a carpet: the sidebar's button lifts off and travels to the box's place,
  // widening into the field, then the results unroll below it; closing rolls it back into the button.
  const field = dialog.querySelector<HTMLElement>('.docs-search-field')!;
  let rolling: Animation[] = [];
  const roll = (opening: boolean, done: () => void) => {
    rolling.forEach(each => each.cancel());
    rolling = [];
    const from = trigger.getBoundingClientRect();
    if (reduced || !from.width) { done(); return; }
    const to = dialog.getBoundingClientRect(), style = getComputedStyle(dialog), ease = 'cubic-bezier(.32, .72, 0, 1)';
    const timing: KeyframeAnimationOptions = {duration: opening ? 460 : 340, direction: opening ? 'normal' : 'reverse', easing: 'linear'};
    dialog.classList.add('is-rolling');
    dialog.style.marginLeft = `${to.left}px`;
    trigger.style.visibility = 'hidden';
    const box = dialog.animate([
      {width: `${from.width}px`, height: `${from.height}px`, transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)`, borderRadius: getComputedStyle(trigger).borderRadius, easing: ease},
      {width: `${to.width}px`, height: `${Math.min(field.offsetHeight, to.height)}px`, transform: 'none', borderRadius: style.borderRadius, offset: .5, easing: ease},
      {width: `${to.width}px`, height: `${to.height}px`, transform: 'none', borderRadius: style.borderRadius},
    ], timing);
    rolling = [box, field.animate([{opacity: 0}, {opacity: 0, offset: .15}, {opacity: 1, offset: .5}, {opacity: 1}], timing)];
    try { rolling.push(dialog.animate([{opacity: 0}, {opacity: 1}], {...timing, pseudoElement: '::backdrop'})); } catch { /* no ::backdrop animation */ }
    box.onfinish = () => {
      rolling = [];
      dialog.classList.remove('is-rolling');
      dialog.style.marginLeft = '';
      done();
    };
  };
  const shut = () => {
    if (!dialog.open || dialog.classList.contains('is-closing')) return;
    dialog.classList.add('is-closing');
    roll(false, () => { dialog.classList.remove('is-closing'); dialog.close(); });
  };
  const choose = (url: string) => {
    shut();
    go(new URL(url, location.href));
  };
  // The box centers on the article's text column rather than the window, so it sits over what it searches.
  const place = () => {
    const main = document.querySelector<HTMLElement>('#main');
    if (!main) return;
    const box = main.getBoundingClientRect(), style = getComputedStyle(main);
    const left = box.left + parseFloat(style.paddingLeft), right = box.right - parseFloat(style.paddingRight);
    dialog.style.setProperty('--search-center', `${Math.round((left + right) / 2)}px`);
  };
  addEventListener('resize', () => { if (dialog.open) place(); }, {passive: true});
  const open = () => {
    if (dialog.open) { if (!dialog.classList.contains('is-closing')) input.select(); return; }
    void load();
    place();
    dialog.showModal();
    input.select();
    roll(true, () => {});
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
      shut();
    } else if (event.key === 'Enter') {
      const chosen = results[active];
      if (chosen) { event.preventDefault(); choose(chosen.url); }
    }
  });
  list.addEventListener('pointermove', event => {
    const item = (event.target as Element).closest<HTMLElement>('.docs-search-item');
    const at = item ? Number(item.id.replace('docs-result-', '')) : -1;
    if (at >= 0 && at !== active) { active = at; list.querySelectorAll('.docs-search-item').forEach((each, index) => each.setAttribute('aria-selected', String(index === at))); input.setAttribute('aria-activedescendant', item!.id); }
  });
  list.addEventListener('click', event => {
    const item = (event.target as Element).closest<HTMLAnchorElement>('.docs-search-item');
    if (item && !(event.metaKey || event.ctrlKey || event.shiftKey)) { event.preventDefault(); choose(item.getAttribute('href')!); }
  });
  dialog.querySelector('.docs-search-close')!.addEventListener('click', shut);
  dialog.addEventListener('click', event => { if (event.target === dialog) shut(); });
  dialog.addEventListener('cancel', event => { event.preventDefault(); shut(); });
  // The button became the box, so it stays hidden until search closes.
  dialog.addEventListener('close', () => { trigger.style.visibility = ''; trigger.focus({preventScroll: true}); });
  document.addEventListener('keydown', event => {
    const typing = event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]');
    if ((event.key === '/' && !typing) || (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey))) { event.preventDefault(); open(); }
  });
}
