/* Scholarly Insight frontend: hash routing, rendering, and local storage. */
(() => {
  'use strict';

  const PAGE_SIZE = 10;
  const HISTORY_LIMIT = 50;
  let categories = [];

  // ---------- tiny DOM helper (never uses innerHTML for API data) ----------
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  const $ = (sel) => document.querySelector(sel);

  // ---------- local storage ----------
  const store = {
    read(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    },
    write(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        /* storage full or blocked: features degrade gracefully */
      }
    },
  };

  const saved = {
    all() {
      return store.read('si:saved', []);
    },
    has(id) {
      return this.all().some((s) => s.paper.id === id);
    },
    toggle(paper) {
      const list = this.all();
      const idx = list.findIndex((s) => s.paper.id === paper.id);
      if (idx >= 0) list.splice(idx, 1);
      else list.unshift({ paper, savedAt: Date.now() });
      store.write('si:saved', list);
      updateBadges();
      return idx < 0;
    },
  };

  // A followed feed is a saved search. `seen` is the newest submission date the
  // user has seen; `fresh` counts papers submitted after it (as of the last check).
  const FEED_KEYS = ['q', 'title', 'author', 'category', 'from', 'to'];
  const feedParams = (params) => Object.fromEntries(FEED_KEYS.filter((k) => params[k]).map((k) => [k, params[k]]));
  const feedKey = (params) => new URLSearchParams(feedParams(params)).toString();

  const follows = {
    all() {
      return store.read('si:follows', []);
    },
    get(params) {
      const key = feedKey(params);
      return this.all().find((f) => f.key === key);
    },
    toggle(params) {
      const key = feedKey(params);
      const list = this.all();
      const idx = list.findIndex((f) => f.key === key);
      const feed = { key, params: feedParams(params), seen: null, fresh: 0 };
      if (idx >= 0) list.splice(idx, 1);
      else list.unshift(feed);
      store.write('si:follows', list);
      updateBadges();
      if (idx < 0) checkFeed(feed).catch(() => {}); // record the baseline right away
      return idx < 0;
    },
    update(key, patch) {
      store.write('si:follows', this.all().map((f) => (f.key === key ? { ...f, ...patch } : f)));
      updateBadges();
    },
  };

  const history = {
    all() {
      return store.read('si:history', []);
    },
    add(paper) {
      const list = this.all().filter((e) => e.paper.id !== paper.id);
      list.unshift({ paper, viewedAt: Date.now() });
      store.write('si:history', list.slice(0, HISTORY_LIMIT));
    },
    clear() {
      store.write('si:history', []);
    },
  };

  // ---------- formatting ----------
  // English like the rest of the UI, so dates never mix languages (e.g. "2026年11月25日").
  const dateFormat = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  const fmtDate = (iso) => (iso ? dateFormat.format(new Date(iso)) : '');

  function fmtAuthors(authors, max = 4) {
    if (authors.length <= max) return authors.join(', ');
    return `${authors.slice(0, max).join(', ')} +${authors.length - max} more`;
  }

  function timeAgo(ts) {
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return 'just now';
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    const hrs = Math.round(m / 60);
    if (hrs < 24) return `${hrs} h ago`;
    return fmtDate(new Date(ts).toISOString());
  }

  const categoryName = (id) => categories.find((c) => c.id === id)?.name || id;

  function feedLabel(p) {
    return [
      p.q && `“${p.q}”`,
      p.title && `title: ${p.title}`,
      p.author && `author: ${p.author}`,
      p.category && categoryName(p.category),
      (p.from || p.to) && `${p.from || '…'} → ${p.to || 'now'}`,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  function bibtex(p) {
    const year = (p.published || '').slice(0, 4);
    const last = (p.authors[0] || 'anon').split(' ').pop().replace(/[^A-Za-z]/g, '').toLowerCase();
    const word = (p.title.split(/\s+/).find((w) => w.length > 3) || 'paper').replace(/[^A-Za-z]/g, '').toLowerCase();
    return [
      `@misc{${last}${year}${word},`,
      `  title         = {${p.title}},`,
      `  author        = {${p.authors.join(' and ')}},`,
      `  year          = {${year}},`,
      `  eprint        = {${p.id}},`,
      `  archivePrefix = {arXiv},`,
      p.primaryCategory ? `  primaryClass  = {${p.primaryCategory}},` : null,
      `  url           = {${p.absUrl}}`,
      '}',
    ]
      .filter(Boolean)
      .join('\n');
  }

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.remove('show'), 2000);
  }

  async function copy(text, msg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(msg);
    } catch {
      toast('Copy failed. Select the text manually.');
    }
  }

  // ---------- API ----------
  async function api(path, signal) {
    const res = await fetch(path, { signal });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    return body;
  }

  const searchUrl = (params) => `/api/search?${new URLSearchParams(params)}`;

  // Fetch a feed's newest papers: the first check sets the baseline, later ones count new papers.
  async function checkFeed(feed) {
    const { papers } = await api(searchUrl({ ...feed.params, sort: 'newest', limit: '50' }));
    if (!feed.seen) follows.update(feed.key, { seen: papers[0]?.published || new Date().toISOString(), fresh: 0 });
    else follows.update(feed.key, { fresh: papers.filter((p) => p.published > feed.seen).length });
  }

  // ---------- rendering ----------
  function starButton(paper) {
    const on = saved.has(paper.id);
    const btn = h(
      'button',
      { class: `btn small star${on ? ' on' : ''}`, type: 'button', 'aria-pressed': String(on) },
      on ? '★ Saved' : '☆ Save'
    );
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const nowOn = saved.toggle(paper);
      document.querySelectorAll(`[data-paper="${CSS.escape(paper.id)}"] .star`).forEach((b) => {
        b.classList.toggle('on', nowOn);
        b.setAttribute('aria-pressed', String(nowOn));
        b.textContent = nowOn ? '★ Saved' : '☆ Save';
      });
      toast(nowOn ? 'Saved to your list' : 'Removed from saved');
      if (currentTab === 'saved') renderSaved();
    });
    return btn;
  }

  function followButton(params) {
    const label = (on) => (on ? '✓ Following' : '+ Follow');
    const on = Boolean(follows.get(params));
    return h(
      'button',
      {
        class: `btn small follow${on ? ' on' : ''}`,
        type: 'button',
        'aria-pressed': String(on),
        title: 'Get notified about new papers matching this search',
        onclick: (e) => {
          const nowOn = follows.toggle(params);
          e.currentTarget.classList.toggle('on', nowOn);
          e.currentTarget.setAttribute('aria-pressed', String(nowOn));
          e.currentTarget.textContent = label(nowOn);
          toast(nowOn ? 'Following. New papers will show up under Following.' : 'Unfollowed');
        },
      },
      label(on)
    );
  }

  function categoryChip(id, primary) {
    return h(
      'button',
      {
        class: `chip${primary ? ' primary-cat' : ''}`,
        type: 'button',
        title: `Latest in ${categoryName(id)}`,
        onclick: (e) => {
          e.stopPropagation();
          closeDrawer();
          location.hash = `#/latest?category=${encodeURIComponent(id)}`;
        },
      },
      id
    );
  }

  function card(paper, extra = {}) {
    const cats = [paper.primaryCategory, ...paper.categories.filter((c) => c !== paper.primaryCategory)]
      .filter(Boolean)
      .slice(0, 4);
    return h(
      'li',
      { class: 'card', 'data-paper': paper.id },
      extra.isNew && h('span', { class: 'badge' }, 'New'),
      h('button', { class: 'card-title', type: 'button', onclick: () => openPaper(paper) }, paper.title),
      h('div', { class: 'authors' }, fmtAuthors(paper.authors)),
      h(
        'div',
        { class: 'meta' },
        `arXiv:${paper.id} · ${fmtDate(paper.published)}`,
        paper.version > 1 ? ` · updated ${fmtDate(paper.updated)}` : ''
      ),
      h('p', { class: 'snippet' }, paper.summary),
      h(
        'div',
        { class: 'card-actions' },
        h('button', { class: 'btn small', type: 'button', onclick: () => openPaper(paper) }, 'Details'),
        starButton(paper),
        paper.pdfUrl &&
          h('a', { class: 'btn small', href: paper.pdfUrl, target: '_blank', rel: 'noopener', onclick: () => history.add(paper) }, 'PDF'),
        cats.map((c, i) => categoryChip(c, i === 0)),
        extra.viewedAt && h('span', { class: 'viewed-at' }, `viewed ${timeAgo(extra.viewedAt)}`)
      )
    );
  }

  function skeletons(list, n = 4) {
    list.replaceChildren(...Array.from({ length: n }, () => h('li', { class: 'skeleton' })));
  }

  function pager(container, { total, start }, onPage) {
    container.replaceChildren();
    if (total <= PAGE_SIZE) return;
    const end = Math.min(start + PAGE_SIZE, total);
    container.append(
      h('button', { class: 'btn small', type: 'button', disabled: start === 0, onclick: () => onPage(Math.max(0, start - PAGE_SIZE)) }, '← Previous'),
      h('span', {}, `${start + 1}–${end} of ${total.toLocaleString()}`),
      h('button', { class: 'btn small', type: 'button', disabled: end >= total, onclick: () => onPage(start + PAGE_SIZE) }, 'Next →')
    );
  }

  let inflight = null;
  async function runQuery({ params, list, status, pagerEl, onPage, emptyText }) {
    inflight?.abort(); // only the latest search may render
    inflight = new AbortController();
    status.classList.remove('error');
    status.textContent = 'Searching arXiv…';
    pagerEl.replaceChildren();
    skeletons(list);
    try {
      const data = await api(searchUrl({ ...params, limit: String(PAGE_SIZE) }), inflight.signal);
      if (data.papers.length === 0) {
        status.textContent = '';
        list.replaceChildren(h('li', { class: 'empty' }, emptyText));
        return;
      }
      // Papers newer than what a followed feed has seen get a "New" badge; viewing
      // the newest page of the feed marks them as seen.
      const feed = follows.get(params);
      const isNew = (p) => Boolean(feed?.seen && p.published > feed.seen);
      if (feed && params.sort === 'newest' && !Number(params.start) && isNew(data.papers[0])) {
        follows.update(feed.key, { seen: data.papers[0].published, fresh: 0 });
      }
      status.textContent = `${data.total.toLocaleString()} results${data.cached ? ' · from cache' : ''}`;
      list.replaceChildren(...data.papers.map((p) => card(p, { isNew: isNew(p) })));
      pager(pagerEl, { total: data.total, start: Number(params.start) || 0 }, onPage);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      if (err.name === 'AbortError') return;
      list.replaceChildren();
      status.classList.add('error');
      status.textContent = err.message;
    }
  }

  // ---------- views ----------
  function renderSearch(params) {
    $('#f-q').value = params.q || '';
    $('#f-title').value = params.title || '';
    $('#f-author').value = params.author || '';
    $('#f-category').value = params.category || '';
    $('#f-from').value = params.from || '';
    $('#f-to').value = params.to || '';
    $('#f-sort').value = params.sort || 'relevance';
    if (['title', 'author', 'category', 'from', 'to', 'sort'].some((k) => params[k])) {
      $('#advanced').open = true;
    }

    const hasQuery = ['q', 'title', 'author', 'category'].some((k) => params[k]);
    $('#view-search').classList.toggle('idle', !hasQuery);
    $('#search-follow').replaceChildren(hasQuery ? followButton(params) : '');
    if (!hasQuery) {
      $('#search-status').replaceChildren(
        h(
          'div',
          { class: 'suggest' },
          'Try',
          ['large language models', 'diffusion models', 'quantum error correction'].map((s) =>
            h('a', { href: `#/search?q=${encodeURIComponent(s)}` }, s)
          )
        )
      );
      $('#search-pager').replaceChildren();
      $('#search-results').replaceChildren();
      return;
    }
    runQuery({
      params,
      list: $('#search-results'),
      status: $('#search-status'),
      pagerEl: $('#search-pager'),
      emptyText: 'No papers matched. Try fewer or broader keywords.',
      onPage: (start) => setHash('search', { ...params, start }),
    });
  }

  function renderLatest(params) {
    const active = params.category || 'cs.LG';
    $('#category-chips').replaceChildren(
      ...categories.map((c) =>
        h(
          'button',
          {
            class: `chip${c.id === active ? ' active' : ''}`,
            type: 'button',
            title: c.id,
            onclick: () => setHash('latest', { category: c.id }),
          },
          c.name
        )
      )
    );
    $('#latest-follow').replaceChildren(followButton({ category: active }));
    runQuery({
      params: { category: active, sort: 'newest', start: params.start || 0 },
      list: $('#latest-results'),
      status: $('#latest-status'),
      pagerEl: $('#latest-pager'),
      emptyText: 'No recent papers in this category.',
      onPage: (start) => setHash('latest', { category: active, start }),
    });
  }

  function renderSaved() {
    const list = saved.all();
    $('#saved-status').textContent = list.length ? `${list.length} saved paper${list.length > 1 ? 's' : ''}` : '';
    $('#export-saved').disabled = list.length === 0;
    $('#saved-results').replaceChildren(
      ...(list.length
        ? list.map((s) => card(s.paper))
        : [h('li', { class: 'empty' }, 'Nothing saved yet. Tap “☆ Save” on any paper to keep it here.')])
    );
  }

  function renderHistory() {
    const list = history.all();
    $('#history-status').textContent = list.length ? `Last ${list.length} papers you opened` : '';
    $('#clear-history').disabled = list.length === 0;
    $('#history-results').replaceChildren(
      ...(list.length
        ? list.map((e) => card(e.paper, { viewedAt: e.viewedAt }))
        : [h('li', { class: 'empty' }, 'Papers you open will show up here.')])
    );
  }

  function drawFollowing() {
    const list = follows.all();
    $('#following-results').replaceChildren(
      ...(list.length
        ? list.map((f) =>
            h(
              'li',
              { class: 'card feed' },
              h('a', { class: 'card-title', href: `#/search?${new URLSearchParams({ ...f.params, sort: 'newest' })}` }, feedLabel(f.params)),
              f.fresh
                ? h('span', { class: 'badge' }, `${f.fresh >= 50 ? '50+' : f.fresh} new`)
                : h('span', { class: 'meta' }, 'No new papers'),
              h('button', { class: 'btn small', type: 'button', onclick: () => { follows.toggle(f.params); drawFollowing(); } }, 'Unfollow')
            )
          )
        : [h('li', { class: 'empty' }, 'Follow a search, an author or a field (“+ Follow”) to see its new papers here.')])
    );
  }

  async function renderFollowing() {
    const list = follows.all();
    const status = $('#following-status');
    drawFollowing();
    if (!list.length) {
      status.textContent = '';
      return;
    }
    status.textContent = 'Checking arXiv for new papers…';
    await Promise.allSettled(list.map(checkFeed));
    if (currentTab !== 'following') return;
    status.textContent = `Checked ${list.length} feed${list.length > 1 ? 's' : ''} just now`;
    drawFollowing();
  }

  // ---------- drawer ----------
  function openPaper(paper) {
    history.add(paper);
    const body = $('#drawer-body');
    body.replaceChildren(
      h('div', { class: 'meta' }, `arXiv:${paper.id}v${paper.version}`),
      h('h2', { id: 'd-title' }, paper.title),
      h(
        'div',
        { class: 'authors' },
        paper.authors.map((a, i) => [
          i ? ', ' : '',
          h(
            'button',
            {
              class: 'author-link',
              type: 'button',
              title: `More papers by ${a}`,
              onclick: () => {
                closeDrawer();
                setHash('search', { author: a, sort: 'newest' });
              },
            },
            a
          ),
        ])
      ),
      h(
        'div',
        { class: 'detail-actions', 'data-paper': paper.id },
        paper.pdfUrl && h('a', { class: 'btn primary', href: paper.pdfUrl, target: '_blank', rel: 'noopener' }, 'Read PDF'),
        h('a', { class: 'btn', href: paper.absUrl, target: '_blank', rel: 'noopener' }, 'arXiv page'),
        starButton(paper),
        h('button', { class: 'btn', type: 'button', onclick: () => copy(bibtex(paper), 'BibTeX copied') }, 'Copy BibTeX')
      ),
      h('h3', {}, 'Abstract'),
      h('p', { class: 'abstract' }, paper.summary),
      h('h3', {}, 'Details'),
      h(
        'dl',
        { class: 'facts' },
        h('dt', {}, 'Submitted'),
        h('dd', {}, fmtDate(paper.published)),
        paper.version > 1 && [h('dt', {}, 'Last updated'), h('dd', {}, `${fmtDate(paper.updated)} (v${paper.version})`)],
        h('dt', {}, 'Categories'),
        h('dd', {}, h('div', { class: 'chips' }, paper.categories.map((c) => categoryChip(c, c === paper.primaryCategory)))),
        paper.comment && [h('dt', {}, 'Comments'), h('dd', {}, paper.comment)],
        paper.journalRef && [h('dt', {}, 'Journal ref'), h('dd', {}, paper.journalRef)],
        paper.doi && [h('dt', {}, 'DOI'), h('dd', {}, h('a', { href: `https://doi.org/${paper.doi}`, target: '_blank', rel: 'noopener' }, paper.doi))]
      ),
      h('h3', {}, 'Cite'),
      h('pre', { class: 'bibtex' }, bibtex(paper))
    );
    $('#drawer').classList.add('open');
    $('#drawer').setAttribute('aria-hidden', 'false');
    $('#drawer-backdrop').hidden = false;
    $('#drawer').scrollTop = 0;
    $('#drawer-close').focus();
  }

  function closeDrawer() {
    if (!$('#drawer').classList.contains('open')) return;
    $('#drawer').classList.remove('open');
    $('#drawer').setAttribute('aria-hidden', 'true');
    $('#drawer-backdrop').hidden = true;
    if (currentTab === 'history') renderHistory();
  }

  // ---------- routing ----------
  let currentTab = 'search';

  function setHash(tab, params = {}) {
    const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '' && v != null && v !== 0 && v !== '0'));
    const qs = new URLSearchParams(clean).toString();
    const hash = `#/${tab}${qs ? `?${qs}` : ''}`;
    if (location.hash === hash) route(); // same URL fires no hashchange; re-run anyway
    else location.hash = hash;
  }

  const VIEWS = { search: renderSearch, latest: renderLatest, following: renderFollowing, saved: renderSaved, history: renderHistory };

  function route() {
    const [, tab = 'search', query = ''] = location.hash.match(/^#\/(\w+)\??(.*)$/) || [];
    currentTab = tab in VIEWS ? tab : 'search';
    const params = Object.fromEntries(new URLSearchParams(query));
    document.querySelectorAll('.view').forEach((v) => (v.hidden = v.id !== `view-${currentTab}`));
    document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === currentTab));
    movePill();
    VIEWS[currentTab](params);
  }

  // Slide the shared highlight pill under the active tab.
  function movePill() {
    const tabs = $('.tabs');
    const a = tabs.querySelector('a.active');
    const set = (k, v) => tabs.style.setProperty(k, v);
    set('--pill-o', a ? '1' : '0');
    if (!a) return;
    set('--pill-x', `${a.offsetLeft}px`);
    set('--pill-y', `${a.offsetTop}px`);
    set('--pill-w', `${a.offsetWidth}px`);
    set('--pill-h', `${a.offsetHeight}px`);
    requestAnimationFrame(() => tabs.classList.add('ready'));
  }

  function updateBadges() {
    const fresh = follows.all().reduce((sum, f) => sum + f.fresh, 0);
    $('#following-count').textContent = fresh || '';
    $('#saved-count').textContent = saved.all().length || '';
    movePill(); // a count changes the tab's width
  }

  // ---------- init ----------
  async function init() {
    try {
      const data = await fetch('/api/categories').then((r) => r.json());
      categories = data.categories;
    } catch {
      categories = [];
    }
    $('#f-category').append(...categories.map((c) => h('option', { value: c.id }, `${c.name} (${c.id})`)));

    $('#search-form').addEventListener('submit', (e) => {
      e.preventDefault();
      setHash('search', {
        q: $('#f-q').value.trim(),
        title: $('#f-title').value.trim(),
        author: $('#f-author').value.trim(),
        category: $('#f-category').value,
        from: $('#f-from').value,
        to: $('#f-to').value,
        sort: $('#f-sort').value === 'relevance' ? '' : $('#f-sort').value,
      });
    });
    $('#drawer-close').addEventListener('click', closeDrawer);
    $('#drawer-backdrop').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeDrawer();
    });
    $('#clear-history').addEventListener('click', () => {
      history.clear();
      renderHistory();
      toast('History cleared');
    });
    $('#export-saved').addEventListener('click', () => {
      copy(saved.all().map((s) => bibtex(s.paper)).join('\n\n'), 'BibTeX for all saved papers copied');
    });

    window.addEventListener('hashchange', route);
    window.addEventListener('resize', movePill);
    document.fonts?.ready.then(movePill); // web fonts change tab widths
    updateBadges();
    route();
  }

  init();
})();
