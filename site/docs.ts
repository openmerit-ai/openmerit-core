// The docs pages' search box, their phone menu and a Copy button on each code block. Without
// this script the pages still work: the sidebar shows in full and the search box stays hidden.
interface Entry { url: string; page: string; heading: string; text: string }

const menu = document.querySelector<HTMLButtonElement>('.docs-menu-button');
const nav = document.querySelector<HTMLElement>('#docs-nav');
document.body.classList.add('docs-has-js');
if (menu && nav) {
  menu.hidden = false;
  menu.addEventListener('click', () => {
    const open = menu.getAttribute('aria-expanded') !== 'true';
    menu.setAttribute('aria-expanded', String(open));
    nav.classList.toggle('is-open', open);
  });
}

document.querySelectorAll<HTMLPreElement>('.docs-main pre').forEach(pre => {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'docs-copy';
  button.textContent = 'Copy';
  button.addEventListener('click', async () => {
    await navigator.clipboard.writeText(pre.querySelector('code')?.textContent ?? pre.textContent ?? '');
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = 'Copy'; }, 1500);
  });
  pre.append(button);
});

const opener = document.querySelector<HTMLButtonElement>('.docs-search-button');
if (opener) {
  const dialog = document.createElement('dialog');
  dialog.className = 'docs-search';
  dialog.setAttribute('aria-label', 'Search the docs');
  dialog.innerHTML = '<input type="search" placeholder="Search the docs" aria-label="Search the docs" autocomplete="off" spellcheck="false"><ul role="listbox" aria-label="Results"></ul>';
  document.body.append(dialog);
  const input = dialog.querySelector('input')!, list = dialog.querySelector('ul')!;
  let entries: Promise<Entry[]> | null = null, results: Entry[] = [], active = 0;

  const escape = (text: string) => text.replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`);
  // Every word of the query must appear. Matches in a page title or heading come first, and
  // past releases in the changelog after the current docs.
  const search = (all: Entry[], query: string) => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const score = (entry: Entry) => {
      const title = `${entry.page} ${entry.heading}`.toLowerCase(), body = entry.text.toLowerCase();
      if (!words.every(word => title.includes(word) || body.includes(word))) return 0;
      return (entry.url.startsWith('/docs/changelog/') ? 1 : 2) + words.filter(word => title.includes(word)).length * 10;
    };
    return all.map(entry => ({entry, score: score(entry)})).filter(match => match.score).sort((a, b) => b.score - a.score).slice(0, 8).map(match => match.entry);
  };
  const snippet = (entry: Entry, query: string) => {
    const word = query.toLowerCase().split(/\s+/).find(Boolean) ?? '', at = Math.max(0, entry.text.toLowerCase().indexOf(word) - 40);
    return `${at ? '…' : ''}${entry.text.slice(at, at + 110)}…`;
  };
  const render = () => {
    const query = input.value.trim();
    list.innerHTML = results.length ? results.map((entry, at) => `<li role="option" aria-selected="${at === active}"><a href="${escape(entry.url)}"><span>${escape(entry.heading || entry.page)}</span><small>${entry.heading ? `${escape(entry.page)} · ` : ''}${escape(snippet(entry, query))}</small></a></li>`).join('')
      : query ? '<li class="docs-search-empty">No matches</li>' : '';
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({block: 'nearest'});
  };
  const open = () => {
    entries ??= fetch('/docs/search.json').then(response => response.json() as Promise<Entry[]>);
    dialog.showModal();
    input.select();
  };
  input.addEventListener('input', async () => { results = search(await entries!, input.value); active = 0; render(); });
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      active = (active + (event.key === 'ArrowDown' ? 1 : results.length - 1)) % Math.max(results.length, 1);
      render();
    } else if (event.key === 'Enter') {
      const chosen = results[active];
      if (!chosen) return;
      dialog.close();
      location.href = chosen.url;
    }
  });
  list.addEventListener('click', event => { if ((event.target as Element).closest('a')) dialog.close(); });
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  opener.hidden = false;
  opener.addEventListener('click', open);
  document.addEventListener('keydown', event => {
    const typing = event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]');
    if ((event.key === '/' && !typing) || (event.key === 'k' && (event.metaKey || event.ctrlKey))) { event.preventDefault(); open(); }
  });
}
