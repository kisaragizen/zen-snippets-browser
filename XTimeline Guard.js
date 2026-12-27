// ==UserScript==
// @name         XTimeline Guard
// @version      1.1.1
// @match        https://x.com/*
// @run-at       document-start
// @grant        unsafeWindow
// ==/UserScript==

(function () {
  'use strict';

const XTG = (function () {
  'use strict';

  const VERSION = '1.1.1';
  const PAGE = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;
  let bridgeError = null;
  let NATIVE_FETCH;
  try {
    NATIVE_FETCH = PAGE.fetch.bind(PAGE);
  } catch (e) {
    bridgeError = String(e);
    NATIVE_FETCH = window.fetch.bind(window);
  }
  const LOG_CAP = 600;
  const HEADER_KEYS = ['authorization', 'x-csrf-token', 'x-twitter-auth-type', 'x-twitter-client-language'];

  const state = {
    auth: null,
    csrf: null,
    authType: null,
    lang: null,
    byTweetId: new Map(),
    byAuthorId: new Map(),
    bySn: new Map(),
    promotedIds: new Set(),
    batches: 0,
    uniqueTweets: 0,
    duplicates: 0,
    skips: 0,
    otherRequests: 0,
  };

  const log = { entries: [], seq: 0, dropped: 0 };

  function send(kind, data) {
    log.entries.push({ seq: ++log.seq, t: Date.now(), kind: kind, data: data });
    if (log.entries.length > LOG_CAP) {
      log.entries.shift();
      log.dropped += 1;
    }
  }

  function headerGet(h, name) {
    if (!h) return null;
    try {
      if (typeof h.get === 'function') return h.get(name);
      const keys = Object.keys(h);
      for (let i = 0; i < keys.length; i++) {
        if (keys[i].toLowerCase() === name) return h[keys[i]];
      }
    } catch (e) {}
    return null;
  }

  function readHeaders(h) {
    if (!h) return;
    for (let i = 0; i < HEADER_KEYS.length; i++) {
      const name = HEADER_KEYS[i];
      const value = headerGet(h, name);
      if (typeof value !== 'string' || !value) continue;
      if (name === 'authorization') {
        if (!state.auth) { state.auth = value; send('auth', { len: value.length }); }
        else if (state.auth !== value) state.auth = value;
      } else if (name === 'x-csrf-token') {
        if (state.csrf !== value) state.csrf = value;
      } else if (name === 'x-twitter-auth-type') {
        if (state.authType !== value) state.authType = value;
      } else if (name === 'x-twitter-client-language') {
        if (state.lang !== value) state.lang = value;
      }
    }
  }

  function cookieCsrf() {
    const m = document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/);
    return m ? m[1] : null;
  }

  function encodeForm(obj) {
    return Object.keys(obj).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(obj[k]);
    }).join('&');
  }

  function rememberAuthor(user) {
    if (!user || !user.id) return;
    const id = String(user.id);
    const prev = state.byAuthorId.get(id);
    if (prev && prev.sn && prev.sn !== user.sn && state.bySn.get(prev.sn) === prev) state.bySn.delete(prev.sn);
    if (prev) state.byAuthorId.delete(id);
    state.byAuthorId.set(id, user);
    if (user.sn) state.bySn.set(user.sn, user);
    if (state.byAuthorId.size > 5000) {
      const oldest = state.byAuthorId.keys().next();
      if (!oldest.done) {
        const evicted = state.byAuthorId.get(oldest.value);
        state.byAuthorId.delete(oldest.value);
        if (evicted && evicted.sn && state.bySn.get(evicted.sn) === evicted) state.bySn.delete(evicted.sn);
      }
    }
  }

  function forYouActive() {
    const path = location.pathname;
    if (path !== '/home' && path !== '/home/') return false;
    const tabs = document.querySelectorAll('[role="tab"][aria-selected="true"]');
    for (let i = 0; i < tabs.length; i++) {
      const label = (tabs[i].innerText || '').trim();
      if (label === '为你推荐' || /^For You$/i.test(label)) return true;
    }
    return false;
  }

  return {
    VERSION: VERSION,
    pageWindow: PAGE,
    bridgeError: bridgeError,
    state: state,
    log: log,
    send: send,
    headerGet: headerGet,
    readHeaders: readHeaders,
    cookieCsrf: cookieCsrf,
    encodeForm: encodeForm,
    rememberAuthor: rememberAuthor,
    forYouActive: forYouActive,
    nativeFetch: NATIVE_FETCH,
  };
})();

XTG.classify = (function () {
  'use strict';

  const GRAPHQL = /\/graphql\/[^/?#]+\/([A-Za-z0-9_]+)/;
  const HOME_OP = /^Home[A-Za-z]*Timeline/;
  const LATEST_OP = /Latest/i;

  function parse(url) {
    try { return new URL(url, location.href); } catch (e) { return null; }
  }

  function graphqlOp(url) {
    const m = GRAPHQL.exec(url);
    return m ? m[1] : null;
  }

  function isForYouOp(op) {
    return !!op && HOME_OP.test(op) && !LATEST_OP.test(op);
  }

  function classify(url) {
    if (!url) return { kind: 'other', op: null, path: '', forYou: false };
    const op = graphqlOp(url);
    const parsed = parse(url);
    const path = parsed ? parsed.pathname : String(url).slice(0, 160);
    if (op) return { kind: HOME_OP.test(op) ? 'home' : 'graphql', op: op, path: path, forYou: isForYouOp(op) };
    if (/timeline[^/]*\.json/i.test(url)) return { kind: 'timeline', op: null, path: path, forYou: false };
    return { kind: 'other', op: null, path: path, forYou: false };
  }

  return { classify: classify };
})();

XTG.capture = (function (core, cls) {
  'use strict';

  const state = core.state;
  const send = core.send;
  const page = core.pageWindow;
  const SAMPLE_LIMIT = 80;

  function cut(url) {
    return String(url || '').slice(0, 160);
  }

  function unwrapTweet(r) {
    if (!r) return null;
    if (r.__typename === 'TweetWithVisibilityResults' && r.tweet) return r.tweet;
    if (r.tweet && r.__typename && r.__typename !== 'Tweet') return r.tweet;
    return r;
  }

  function userOf(ur) {
    if (!ur || (ur.__typename && ur.__typename !== 'User')) return null;
    const c = ur.core || {};
    const counts = ur.relationship_counts || {};
    const ver = ur.verification || {};
    return {
      id: ur.rest_id,
      sn: c.screen_name || '',
      name: c.name || '',
      bio: (ur.profile_bio && ur.profile_bio.description) || '',
      followers: counts.followers != null ? counts.followers : null,
      following: counts.following != null ? counts.following : null,
      blue: !!(ur.is_blue_verified || ver.is_blue_verified),
    };
  }

  function tweetOf(itemContent, entryId) {
    const raw = itemContent && itemContent.tweet_results && itemContent.tweet_results.result;
    const tw = unwrapTweet(raw);
    if (!tw || (tw.__typename && tw.__typename !== 'Tweet')) return null;
    const author = userOf(tw.core && tw.core.user_results && tw.core.user_results.result);
    if (!author || !author.id) return null;
    return {
      id: tw.rest_id,
      promoted: !!itemContent.promotedMetadata || /^promoted-tweet-/i.test(String(entryId || '')),
      author: author,
    };
  }

  function entryItem(entry, cb) {
    const content = entry && entry.content;
    if (!content) return;
    const item = content.content || content.itemContent;
    if (item) cb(item, entry.entry_id || entry.entryId || null);
    if (Array.isArray(content.items)) {
      for (let i = 0; i < content.items.length; i++) moduleItem(content.items[i], cb);
    }
  }

  function moduleItem(entry, cb) {
    const item = entry && entry.item && (entry.item.itemContent || entry.item.content);
    if (item) cb(item, entry.entry_id || entry.entryId || null);
  }

  function walk(instructions, cb) {
    for (let i = 0; i < instructions.length; i++) {
      const inst = instructions[i];
      if (!inst) continue;
      if (Array.isArray(inst.entries)) {
        for (let j = 0; j < inst.entries.length; j++) entryItem(inst.entries[j], cb);
      }
      if (Array.isArray(inst.moduleItems)) {
        for (let j = 0; j < inst.moduleItems.length; j++) moduleItem(inst.moduleItems[j], cb);
      }
    }
  }

  function foundInstructions(data) {
    const home = data && data.home;
    if (!home) return null;
    const keys = Object.keys(home);
    for (let i = 0; i < keys.length; i++) {
      const node = home[keys[i]];
      if (node && Array.isArray(node.instructions)) return node.instructions;
    }
    return null;
  }

  function processHome(text, via, url) {
    let json = null;
    try { json = JSON.parse(text); } catch (e) {
      send('home-notjson', { via: via, url: cut(url) });
      return;
    }
    const instructions = foundInstructions(json && json.data);
    if (!instructions) {
      send('home-nopath', { via: via, keys: json && json.data ? Object.keys(json.data) : [] });
      return;
    }
    const fresh = [];
    let added = 0;
    walk(instructions, function (itemContent, entryId) {
      const tn = itemContent.__typename || itemContent.itemType;
      if (tn !== 'TimelineTweet') return;
      const tweet = tweetOf(itemContent, entryId);
      if (!tweet) { state.skips += 1; return; }
      if (tweet.promoted) state.promotedIds.add(String(tweet.id));
      if (state.byTweetId.has(tweet.id)) { state.duplicates += 1; return; }
      state.byTweetId.set(tweet.id, tweet);
      core.rememberAuthor(tweet.author);
      added += 1;
      fresh.push(tweet);
    });
    state.batches += 1;
    state.uniqueTweets = state.byTweetId.size;
    send('batch', {
      via: via,
      added: added,
      total: state.uniqueTweets,
      dupes: state.duplicates,
      tweets: fresh.slice(0, SAMPLE_LIMIT),
    });
    if (added > 0) {
      try {
        if (XTG.engine && typeof XTG.engine.onBatch === 'function') XTG.engine.onBatch(fresh);
      } catch (e) {}
    }
  }

  function hookFetch() {
    const orig = page.fetch;
    if (typeof orig !== 'function') return { ok: false, stage: 'read', error: 'fetch unavailable' };
    const wrapper = function (input, init) {
      let url = '';
      try {
        url = input && typeof input === 'object' && input.url ? input.url : String(input);
      } catch (e) {}
      const info = cls.classify(url);
      if (info.kind === 'home') {
        try {
          core.readHeaders(init && init.headers);
          if (input && typeof input === 'object' && input.headers) core.readHeaders(input.headers);
        } catch (e) {}
      } else if (info.kind === 'graphql') {
        state.otherRequests += 1;
      }
      const promise = orig.apply(page, arguments);
      if (info.forYou) {
        try {
          promise.then(function (res) {
            try {
              res.clone().text().then(function (text) {
                processHome(text, 'fetch', url);
              }).catch(function () {});
            } catch (e) {}
          }).catch(function () {});
        } catch (e) {}
      }
      return promise;
    };
    if (!canBridge()) return { ok: false, stage: 'install', error: 'exportFunction unavailable' };
    try {
      page.fetch = exported(wrapper);
      return { ok: true, mode: page === window ? 'page' : 'exported' };
    } catch (e) {
      return { ok: false, stage: 'install', error: String(e) };
    }
  }

  function exported(fn) {
    return typeof exportFunction === 'function' ? exportFunction(fn, page) : fn;
  }

  function canBridge() {
    return page === window || typeof exportFunction === 'function';
  }

  function handleXhr(xhr, url) {
    try {
      if (!xhr || xhr.status < 200 || xhr.status >= 300) return;
      if (xhr.responseType === 'json') {
        if (xhr.response) processHome(JSON.stringify(xhr.response), 'xhr', url);
        return;
      }
      if (xhr.responseType && xhr.responseType !== 'text') return;
      const text = xhr.responseText;
      if (text) processHome(text, 'xhr', url);
    } catch (e) {}
  }

  function hookXhr() {
    const XHR = page.XMLHttpRequest;
    if (!XHR || !XHR.prototype) return { ok: false, stage: 'read', error: 'XMLHttpRequest unavailable' };
    const proto = XHR.prototype;
    const origOpen = proto.open;
    const origHeader = proto.setRequestHeader;
    if (typeof origOpen !== 'function') return { ok: false, stage: 'read', error: 'open unavailable' };
    if (!canBridge()) return { ok: false, stage: 'install', error: 'exportFunction unavailable' };
    const open = function (method, url) {
      let href = '';
      try { href = String(url == null ? '' : url); } catch (e) {}
      try {
        const info = cls.classify(href);
        if (info.forYou) {
          this.addEventListener('load', exported(function () { handleXhr(this, href); }));
        } else if (info.kind === 'graphql') {
          state.otherRequests += 1;
        }
      } catch (e) {}
      return origOpen.call(this, ...arguments);
    };
    const setHeader = function (name, value) {
      try {
        const h = {};
        h[String(name)] = String(value);
        core.readHeaders(h);
      } catch (e) {}
      return origHeader.call(this, name, value);
    };
    try {
      proto.open = exported(open);
      proto.setRequestHeader = exported(setHeader);
      return { ok: true, mode: page === window ? 'page' : 'exported' };
    } catch (e) {
      return { ok: false, stage: 'install', error: String(e) };
    }
  }

  function install() {
    const attempt = function (fn, stage) {
      try { return fn(); } catch (e) { return { ok: false, stage: stage, error: String(e) }; }
    };
    const fetchReport = attempt(hookFetch, 'hookFetch');
    const xhrReport = attempt(hookXhr, 'hookXhr');
    const report = { ok: !!(fetchReport.ok || xhrReport.ok), fetch: fetchReport, xhr: xhrReport };
    send('capture', report);
    return report;
  }

  return { install: install, userOf: userOf };
})(XTG, XTG.classify);

XTG.hide = (function (core) {
  'use strict';

  const state = core.state;
  const HIDDEN_ATTR = 'data-xtg-hidden';
  const CELL_ATTR = 'data-xtg-cell-hidden';
  const PH_ATTR = 'data-xtg-ph';
  const AD_MARKER = '[data-testid="placementTracking"]';
  const CELL_SELECTOR = '[data-testid="cellInnerDiv"]';
  const cellPrev = new WeakMap();
  const hiddenTweets = new Set();
  const hiddenAuthors = new Set();
  const hiddenAdKeys = new Set();
  const revealed = new Set();

  function isMainArticle(article) {
    if (!article) return false;
    const parent = article.parentElement;
    return !parent || !parent.closest('article');
  }

  function avatarSN(article) {
    const imgs = article.querySelectorAll('img[alt^="@"]');
    for (let i = 0; i < imgs.length; i++) {
      if (imgs[i].closest('article') !== article) continue;
      const alt = imgs[i].getAttribute('alt');
      if (alt) return alt.slice(1);
    }
    const avatars = article.querySelectorAll('[data-testid^="UserAvatar-Container-"]');
    for (let i = 0; i < avatars.length; i++) {
      if (avatars[i].closest('article') !== article) continue;
      const id = avatars[i].getAttribute('data-testid') || '';
      const handle = id.slice('UserAvatar-Container-'.length);
      if (/^[A-Za-z0-9_]{1,15}$/.test(handle)) return handle;
    }
    return null;
  }

  function overlayStatus(article) {
    const prev = article.previousElementSibling;
    if (!prev || prev.tagName !== 'A') return null;
    const m = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/.exec(prev.getAttribute('href') || '');
    return m ? { sn: m[1], id: m[2] } : null;
  }

  function authorSN(article) {
    const links = article.querySelectorAll('a[href]');
    for (let i = 0; i < links.length; i++) {
      if (links[i].closest('article') !== article) continue;
      const m = /^\/([A-Za-z0-9_]{1,15})$/.exec(links[i].getAttribute('href') || '');
      if (m) return m[1];
    }
    return avatarSN(article);
  }

  function statusPairs(article) {
    const out = [];
    const links = article.querySelectorAll('a[href*="/status/"]');
    for (let i = 0; i < links.length; i++) {
      if (links[i].closest('article') !== article) continue;
      const m = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/.exec(links[i].getAttribute('href') || '');
      if (m) out.push({ sn: m[1], id: m[2] });
    }
    return out;
  }

  function primaryStatusId(article, authorScreenName) {
    const pairs = statusPairs(article);
    if (authorScreenName) {
      for (let i = 0; i < pairs.length; i++) {
        if (pairs[i].sn === authorScreenName) return pairs[i].id;
      }
    }
    const overlay = overlayStatus(article);
    if (overlay && (!authorScreenName || overlay.sn === authorScreenName)) return overlay.id;
    return pairs.length ? pairs[0].id : null;
  }

  function isAdArticle(article) {
    return !!(article && article.closest && article.closest(AD_MARKER));
  }

  function adText(article) {
    return String(article.textContent || '').replace(/\d+(?:[.,]\d+)*/g, '').replace(/\s+/g, ' ').trim();
  }

  function adWrap(article) {
    const wrap = article.parentElement;
    const cell = article.closest(CELL_SELECTOR);
    if (!wrap || !cell || wrap === cell) return wrap;
    let node = wrap;
    while (node.parentElement && node.parentElement !== cell && cell.contains(node.parentElement)) {
      node = node.parentElement;
    }
    return node.parentElement === cell ? node : wrap;
  }

  function findHandleAnchor(article, sn) {
    const nodes = article.querySelectorAll('a, span');
    const want = '@' + sn;
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (el.children.length > 0) continue;
      if ((el.textContent || '').trim() !== want) continue;
      const anchor = el.closest('a') || el;
      if (anchor.closest('article') !== article) continue;
      return anchor;
    }
    return null;
  }

  function inspect(article) {
    const entry = {
      article: article,
      main: isMainArticle(article),
      ad: false,
      sn: null,
      id: null,
      wrap: article ? article.parentElement : null,
      adWrap: null,
      anchor: null,
      adKey: '',
    };
    if (!entry.main) return entry;
    entry.ad = isAdArticle(article);
    entry.sn = authorSN(article);
    entry.id = entry.sn ? primaryStatusId(article, entry.sn) : null;
    entry.adWrap = adWrap(article);
    entry.anchor = entry.sn ? findHandleAnchor(article, entry.sn) : null;
    const promoted = !!(entry.id && state.promotedIds.has(String(entry.id)));
    if (entry.ad || promoted) {
      entry.adKey = entry.id ? 't:' + entry.id : 'k:' + (entry.sn || '') + '\u001f' + adText(article);
    }
    return entry;
  }

  function markHidden(article) {
    article.setAttribute(HIDDEN_ATTR, '1');
    article.style.setProperty('display', 'none', 'important');
  }

  function markVisible(article) {
    if (!article.hasAttribute(HIDDEN_ATTR)) return;
    article.removeAttribute(HIDDEN_ATTR);
    article.style.removeProperty('display');
  }

  function directByAttr(wrap, attr) {
    if (!wrap) return null;
    for (let i = 0; i < wrap.children.length; i++) {
      const child = wrap.children[i];
      if (child.hasAttribute && child.hasAttribute(attr)) return child;
    }
    return null;
  }

  function removePlaceholder(wrap) {
    const ph = directByAttr(wrap, PH_ATTR);
    if (ph) ph.remove();
  }

  function ensurePlaceholder(wrap, key) {
    if (!wrap) return;
    let ph = directByAttr(wrap, PH_ATTR);
    if (!ph) {
      ph = document.createElement('button');
      ph.type = 'button';
      ph.setAttribute(PH_ATTR, '1');
      ph.textContent = '已隐藏 · 展开';
      ph.style.cssText = 'appearance:none;display:flex;align-items:center;width:100%;margin:0;padding:6px 8px;border:0;border-radius:6px;background:transparent;color:inherit;opacity:.55;font:400 13px/20px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans SC",system-ui,sans-serif;text-align:left;cursor:pointer;';
      ph.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (ph.__xtgKey) {
          revealed.add(ph.__xtgKey);
          apply();
        }
      });
      wrap.appendChild(ph);
    }
    ph.__xtgKey = key;
    ph.style.display = 'flex';
  }

  function hideCell(wrap) {
    if (!wrap || wrap.hasAttribute(CELL_ATTR)) return;
    cellPrev.set(wrap, wrap.getAttribute('style'));
    wrap.setAttribute(CELL_ATTR, '1');
    wrap.style.setProperty('height', '1px', 'important');
    wrap.style.setProperty('max-height', '1px', 'important');
    wrap.style.setProperty('min-height', '0', 'important');
    wrap.style.setProperty('padding-top', '0', 'important');
    wrap.style.setProperty('padding-bottom', '0', 'important');
    wrap.style.setProperty('border-top-width', '0', 'important');
    wrap.style.setProperty('border-bottom-width', '0', 'important');
    wrap.style.setProperty('margin-top', '0', 'important');
    wrap.style.setProperty('margin-bottom', '0', 'important');
    wrap.style.setProperty('overflow', 'hidden', 'important');
    wrap.style.setProperty('opacity', '0', 'important');
    wrap.style.setProperty('pointer-events', 'none', 'important');
  }

  function showCell(wrap) {
    if (!wrap || !wrap.hasAttribute(CELL_ATTR)) return;
    const prev = cellPrev.get(wrap);
    wrap.removeAttribute(CELL_ATTR);
    if (prev == null) wrap.removeAttribute('style');
    else wrap.setAttribute('style', prev);
    cellPrev.delete(wrap);
  }

  function unmarkAll() {
    const marked = document.querySelectorAll('article[' + HIDDEN_ATTR + ']');
    for (let i = 0; i < marked.length; i++) markVisible(marked[i]);
  }

  function clearMarks() {
    const phs = document.querySelectorAll('[' + PH_ATTR + ']');
    for (let i = 0; i < phs.length; i++) phs[i].remove();
    const cells = document.querySelectorAll('[' + CELL_ATTR + ']');
    for (let i = 0; i < cells.length; i++) showCell(cells[i]);
    unmarkAll();
  }

  function collapseResidues() {
    if (!hiddenAdKeys.size) return 0;
    const cells = document.querySelectorAll(CELL_SELECTOR);
    let count = 0;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      if (cell.querySelector('article')) continue;
      const wrap = cell.firstElementChild;
      if (!wrap || wrap.hasAttribute(CELL_ATTR)) continue;
      if (String(cell.textContent || '').trim()) continue;
      const rect = wrap.getBoundingClientRect();
      if (rect.width < 100 || rect.height > 2.5) continue;
      hideCell(wrap);
      count += 1;
    }
    return count;
  }

  function apply() {
    if (!core.forYouActive()) return 0;
    const policy = XTG.policy.get();
    const articles = document.querySelectorAll('article');
    let count = 0;
    for (let i = 0; i < articles.length; i++) {
      const article = articles[i];
      const entry = inspect(article);
      if (!entry.main) continue;
      const wrap = entry.wrap;
      const adCell = entry.adWrap || wrap;
      if (entry.adKey && policy.hideAds) hiddenAdKeys.add(entry.adKey);
      const adHidden = !!(entry.adKey && hiddenAdKeys.has(entry.adKey));
      const hidden = adHidden || !!(entry.sn && hiddenAuthors.has(entry.sn)) || !!(entry.id && hiddenTweets.has(entry.id));
      const key = entry.id ? 't:' + entry.id : (entry.sn ? 'a:' + entry.sn : null);

      if (!hidden) {
        markVisible(article);
        if (key) revealed.delete(key);
        removePlaceholder(wrap);
        showCell(wrap);
        if (adCell !== wrap) showCell(adCell);
        continue;
      }

      if (adHidden) {
        if (key) revealed.delete(key);
        markHidden(article);
        removePlaceholder(wrap);
        if (adCell !== wrap) {
          removePlaceholder(adCell);
          showCell(wrap);
        }
        hideCell(adCell);
        count += 1;
        continue;
      }

      showCell(wrap);
      if (adCell !== wrap) showCell(adCell);
      if (key && revealed.has(key)) {
        markVisible(article);
        removePlaceholder(wrap);
        continue;
      }
      markHidden(article);
      ensurePlaceholder(wrap, key);
      count += 1;
    }
    return count + collapseResidues();
  }

  function hideTweet(tweetId) {
    hiddenTweets.add(String(tweetId));
    return apply();
  }

  function hideAd(tweetId) {
    hiddenAdKeys.add('t:' + String(tweetId));
    return apply();
  }

  function unhideTweet(tweetId) {
    const id = String(tweetId);
    hiddenTweets.delete(id);
    hiddenAdKeys.delete('t:' + id);
    return apply();
  }

  function resolveAuthor(key) {
    const raw = String(key);
    const known = state.byAuthorId.get(raw);
    if (known && known.sn) return known.sn;
    if (/^[A-Za-z0-9_]{1,15}$/.test(raw)) return raw;
    return null;
  }

  function hideAuthor(key) {
    const sn = resolveAuthor(key);
    if (!sn) return -1;
    hiddenAuthors.add(sn);
    return apply();
  }

  function unhideAuthor(key) {
    const sn = resolveAuthor(key);
    if (!sn) return -1;
    hiddenAuthors.delete(sn);
    return apply();
  }

  function scan(label) {
    const articles = document.querySelectorAll('article');
    const sample = [];
    for (let i = 0; i < articles.length && i < 10; i++) {
      const entry = inspect(articles[i]);
      sample.push({
        sn: entry.sn,
        primary: entry.id,
        hidden: articles[i].hasAttribute(HIDDEN_ATTR),
      });
    }
    const summary = {
      label: label || '',
      articles: articles.length,
      hidden: document.querySelectorAll('article[' + HIDDEN_ATTR + ']').length,
      placeholders: document.querySelectorAll('[' + PH_ATTR + ']').length,
      hiddenCells: document.querySelectorAll('[' + CELL_ATTR + ']').length,
      sample: sample,
      hiddenTweets: Array.from(hiddenTweets),
      hiddenAuthors: Array.from(hiddenAuthors),
      hiddenAds: Array.from(hiddenAdKeys),
    };
    core.send('scan', summary);
    return JSON.stringify(summary);
  }

  function snapshot() {
    return {
      hiddenTweets: Array.from(hiddenTweets),
      hiddenAuthors: Array.from(hiddenAuthors),
      hiddenAds: Array.from(hiddenAdKeys),
    };
  }

  return {
    apply: apply,
    clearMarks: clearMarks,
    inspect: inspect,
    scan: scan,
    snapshot: snapshot,
    hideTweet: hideTweet,
    hideAd: hideAd,
    unhideTweet: unhideTweet,
    hideAuthor: hideAuthor,
    unhideAuthor: unhideAuthor,
  };
})(XTG);

XTG.api = (function (core) {
  'use strict';

  const state = core.state;
  const send = core.send;
  const page = core.pageWindow;

  const ENDPOINTS = {
    block: { create: '/i/api/1.1/blocks/create.json', destroy: '/i/api/1.1/blocks/destroy.json' },
  };

  const DEFAULT_INTERVAL = 15000;
  const MIN_INTERVAL = 200;
  const MAX_INTERVAL = 600000;
  const MAX_ATTEMPTS = 5;
  const MAX_BACKOFF = 300000;

  const queue = {
    items: [],
    intervalMs: DEFAULT_INTERVAL,
    paused: false,
    stats: { done: 0, failed: 0, lastStatus: null },
  };
  let timer = 0;
  let inFlight = false;
  const blockedIds = new Set();
  const listeners = [];

  function headers() {
    const h = {
      'content-type': 'application/x-www-form-urlencoded',
      'x-csrf-token': core.cookieCsrf() || state.csrf || '',
      'x-twitter-active-user': 'yes',
      'x-twitter-auth-type': state.authType || 'OAuth2Session',
    };
    if (state.auth) h['authorization'] = state.auth;
    if (state.lang) h['x-twitter-client-language'] = state.lang;
    return h;
  }

  function failure(label, error) {
    const record = { label: label || '', ok: false, status: 0, error: error };
    send('api', record);
    return record;
  }

  async function post(path, form, label) {
    if (!state.auth) return failure(label, 'no-auth');
    const url = new URL(path, location.origin).href;
    let res;
    try {
      const init = {
        method: 'POST',
        credentials: 'include',
        headers: headers(),
        body: core.encodeForm(form),
      };
      res = await core.nativeFetch(url, typeof cloneInto === 'function' ? cloneInto(init, page) : init);
    } catch (e) {
      return failure(label, String(e));
    }
    let text = '';
    try { text = await res.text(); } catch (e) {}
    const record = { label: label || '', ok: res.status >= 200 && res.status < 300, status: res.status, url: url, len: text.length };
    try {
      const parsed = JSON.parse(text);
      if (parsed && Array.isArray(parsed.errors)) record.errors = parsed.errors;
    } catch (e) {}
    send('api', record);
    return record;
  }

  async function block(userId, screenName, reason) {
    const record = await call('block', 'create', userId, screenName, reason || 'manual');
    if (record && record.ok) blockedIds.add(String(userId));
    return record;
  }

  async function unblock(userId, screenName) {
    const record = await call('block', 'destroy', userId, screenName, 'manual');
    if (record && record.ok) blockedIds.delete(String(userId));
    return record;
  }

  async function call(action, direction, userId, screenName, reason) {
    const target = ENDPOINTS[action];
    if (!target) throw new Error('unknown action: ' + action);
    if (!userId) throw new Error('userId required');
    const label = action + ':' + direction + (screenName ? ' @' + screenName : '');
    const record = await api.post(target[direction], { user_id: String(userId) }, label);
    send('queue', {
      action: action,
      direction: direction,
      userId: String(userId),
      screenName: screenName || '',
      reason: reason || '',
      status: record.status || 0,
      errors: record.errors || null,
    });
    return record;
  }

  function clampInterval(ms) {
    const n = Number(ms);
    if (!isFinite(n) || n <= 0) return DEFAULT_INTERVAL;
    return Math.max(MIN_INTERVAL, Math.min(MAX_INTERVAL, Math.round(n)));
  }

  function queueStatus() {
    const head = queue.items[0] || null;
    return {
      pending: queue.items.length,
      paused: queue.paused,
      intervalMs: queue.intervalMs,
      done: queue.stats.done,
      failed: queue.stats.failed,
      lastStatus: queue.stats.lastStatus,
      attempts: head ? (head.attempts || 0) : 0,
      nextAt: head && head.nextAt ? head.nextAt : 0,
      backoff: !!(head && head.nextAt && head.nextAt > Date.now()),
      inFlight: inFlight,
    };
  }

  function notify(event) {
    const status = queueStatus();
    for (let i = 0; i < listeners.length; i++) {
      try { listeners[i](status, event || null); } catch (e) {}
    }
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = 0;
    }
  }

  function backoffMs(attempts) {
    return Math.min(MAX_BACKOFF, Math.max(queue.intervalMs, 250) * Math.pow(2, Math.max(0, attempts - 1)));
  }

  function pump() {
    if (timer || inFlight || queue.paused || !queue.items.length) return;
    const head = queue.items[0];
    const wait = head.nextAt ? Math.max(0, head.nextAt - Date.now()) : queue.intervalMs;
    timer = setTimeout(runHead, wait);
  }

  async function runHead() {
    timer = 0;
    if (inFlight || queue.paused || !queue.items.length) return;
    const job = queue.items[0];
    const now = Date.now();
    if (job.nextAt && job.nextAt > now) {
      pump();
      return;
    }
    inFlight = true;
    let record;
    try {
      record = await block(job.userId, job.screenName, job.reason);
    } catch (e) {
      record = { label: '', ok: false, status: 0, error: String(e) };
    } finally {
      inFlight = false;
    }
    if (queue.items[0] !== job) {
      pump();
      return;
    }
    const status = record ? record.status : 0;
    const error = record && record.error ? String(record.error) : '';
    const authError = error === 'no-auth' || status === 401 || status === 403;

    if (record && record.ok) {
      queue.items.shift();
      queue.stats.done += 1;
      queue.stats.lastStatus = status;
      notify({ type: 'done', userId: job.userId, screenName: job.screenName, status: status });
      pump();
      return;
    }

    if (authError) {
      queue.paused = true;
      if (status) queue.stats.lastStatus = status;
      job.nextAt = 0;
      notify({ type: 'paused', reason: 'auth', userId: job.userId, screenName: job.screenName, status: status, error: error });
      return;
    }

    job.attempts = (job.attempts || 0) + 1;
    queue.stats.lastStatus = status || 0;

    if (status === 429 || status >= 500 || status === 0) {
      if (job.attempts >= MAX_ATTEMPTS) {
        if (status === 429) {
          queue.paused = true;
          job.nextAt = 0;
          notify({ type: 'paused', reason: 'rate-limit', userId: job.userId, screenName: job.screenName, status: status });
          return;
        }
        queue.items.shift();
        queue.stats.failed += 1;
        notify({ type: 'failed', userId: job.userId, screenName: job.screenName, status: status, error: error });
        pump();
        return;
      }
      job.nextAt = Date.now() + backoffMs(job.attempts);
      notify();
      pump();
      return;
    }

    queue.items.shift();
    queue.stats.failed += 1;
    notify({ type: 'failed', userId: job.userId, screenName: job.screenName, status: status, error: error });
    pump();
  }

  function enqueueBlock(userId, screenName, reason) {
    if (!userId) throw new Error('userId required');
    const uid = String(userId);
    if (blockedIds.has(uid)) return false;
    if (queue.items.some(function (it) { return it.userId === uid; })) return false;
    queue.items.push({
      userId: uid,
      screenName: screenName || '',
      reason: reason || '',
      attempts: 0,
      nextAt: 0,
    });
    notify();
    pump();
    return true;
  }

  const api = {
    post: post,
    block: block,
    unblock: unblock,
    enqueueBlock: enqueueBlock,
    blocked: function () { return Array.from(blockedIds); },
    queueStatus: queueStatus,
    onChange: function (fn) { listeners.push(fn); },
    setIntervalMs: function (ms) {
      queue.intervalMs = clampInterval(ms);
      clearTimer();
      notify();
      pump();
      return queue.intervalMs;
    },
    pause: function () {
      queue.paused = true;
      clearTimer();
      notify();
      return true;
    },
    resume: function () {
      queue.paused = false;
      queue.items.forEach(function (it) { it.attempts = 0; it.nextAt = 0; });
      notify();
      pump();
      return true;
    },
  };

  return api;
})(XTG);

XTG.conditions = (function () {
  'use strict';

  function fmt(n) {
    return n.toLocaleString('en-US');
  }

  return [
    {
      id: 'dual',
      title: '双条件互关',
      enabled: true,
      fields: [
        { type: 'number', key: 'minFollowing', label: '关注数 >', default: 1000, min: 0, step: 100, aria: '最小关注数' },
        { type: 'number', key: 'minFollowers', label: '粉丝数 >', default: 1000, min: 0, step: 100, aria: '最小粉丝数' },
        {
          type: 'range', prefix: 'ratio', minKey: 'ratioMin', maxKey: 'ratioMax',
          defaultMin: 0.25, defaultMax: 1.50, baseHi: 4,
          minLabel: '下限', maxLabel: '上限', minAria: '比值下限', maxAria: '比值上限',
        },
      ],
      check: function (user, cfg) {
        const following = user.following;
        const followers = user.followers;
        if (typeof following !== 'number' || typeof followers !== 'number') return null;
        if (following <= cfg.minFollowing || followers <= cfg.minFollowers) return null;
        const ratio = following / followers;
        if (ratio < cfg.ratioMin || ratio > cfg.ratioMax) return null;
        return {
          code: 'dual',
          title: '双条件互关',
          detail: '关注 ' + fmt(following) + ' / 粉丝 ' + fmt(followers) + ' · 比值 ' + ratio.toFixed(2),
        };
      },
    },
    {
      id: 'single',
      title: '单条件互关',
      enabled: true,
      desc: '只看数量，不看比例',
      fields: [
        { type: 'number', key: 'singleMinFollowing', label: '关注数 >', default: 3500, min: 0, step: 100, aria: '单条件最小关注数' },
        { type: 'number', key: 'singleMinFollowers', label: '粉丝数 >', default: 3500, min: 0, step: 100, aria: '单条件最小粉丝数' },
      ],
      check: function (user, cfg) {
        const following = user.following;
        const followers = user.followers;
        if (typeof following !== 'number' || typeof followers !== 'number') return null;
        if (following <= cfg.singleMinFollowing || followers <= cfg.singleMinFollowers) return null;
        return {
          code: 'single',
          title: '单条件互关',
          detail: '关注 ' + fmt(following) + ' / 粉丝 ' + fmt(followers),
        };
      },
    },
    {
      id: 'bio',
      title: '简介关键词',
      enabled: true,
      fields: [
        { type: 'list', key: 'bioKeywords', rows: 2, placeholder: '每行一个，如 AI Coding', aria: '简介关键词' },
      ],
      check: function (user, cfg) {
        if (!cfg.bioKeywords || !cfg.bioKeywords.length) return null;
        const bio = XTG.rules.squash(user.bio);
        if (!bio) return null;
        const candidates = [];
        const seen = new Set();
        for (let i = 0; i < cfg.bioKeywords.length; i++) {
          const raw = String(cfg.bioKeywords[i] == null ? '' : cfg.bioKeywords[i]).trim();
          const word = XTG.rules.squash(raw);
          if (!word || seen.has(word)) continue;
          seen.add(word);
          candidates.push({ word: word, raw: raw });
        }
        const matched = [];
        for (let i = 0; i < candidates.length; i++) {
          const item = candidates[i];
          let shadowed = false;
          for (let j = 0; j < candidates.length; j++) {
            if (i === j) continue;
            const other = candidates[j].word;
            if (other.length < item.word.length && item.word.indexOf(other) >= 0) {
              shadowed = true;
              break;
            }
          }
          if (!shadowed && bio.indexOf(item.word) >= 0) matched.push(item.raw);
        }
        if (!matched.length) return null;
        const detail = matched.length === 1
          ? '「' + matched[0] + '」'
          : '命中 ' + matched.length + ' 个：' + matched.map(function (w) { return '「' + w + '」'; }).join('');
        return { code: 'keyword', title: '简介关键词', detail: detail, weight: matched.length };
      },
    },
    {
      id: 'name',
      title: '显示名符号',
      enabled: true,
      fields: [
        { type: 'list', key: 'nameSymbols', rows: 2, placeholder: '每行一个，如 🍥', aria: '显示名符号' },
      ],
      check: function (user, cfg) {
        if (!cfg.nameSymbols || !cfg.nameSymbols.length) return null;
        const name = String(user.name || '');
        for (let i = 0; i < cfg.nameSymbols.length; i++) {
          const symbol = String(cfg.nameSymbols[i] || '');
          if (symbol && name.indexOf(symbol) >= 0) {
            return { code: 'symbol', title: '显示名符号', detail: '「' + symbol + '」' };
          }
        }
        return null;
      },
    },
  ];
})();

XTG.settings = (function () {
  'use strict';

  const KEY = 'xtg:settings:v1';
  const MODES = ['off', 'hide', 'block', 'recommend'];
  const CONDITIONS = XTG.conditions || [];
  const FLAG_KEYS = [];
  const NUMBER_KEYS = [];
  const RANGE_KEYS = [];
  const LIST_KEYS = [];

  const DEFAULTS = { mode: 'recommend', queueIntervalMs: 15000 };
  CONDITIONS.forEach(function (cond) {
    const flag = cond.id + 'Enabled';
    DEFAULTS[flag] = !!cond.enabled;
    FLAG_KEYS.push(flag);
    (cond.fields || []).forEach(function (field) {
      if (field.type === 'number') {
        DEFAULTS[field.key] = field.default;
        NUMBER_KEYS.push(field.key);
      } else if (field.type === 'range') {
        DEFAULTS[field.minKey] = field.defaultMin;
        DEFAULTS[field.maxKey] = field.defaultMax;
        NUMBER_KEYS.push(field.minKey, field.maxKey);
        RANGE_KEYS.push({ minKey: field.minKey, maxKey: field.maxKey });
      } else if (field.type === 'list') {
        DEFAULTS[field.key] = [];
        LIST_KEYS.push(field.key);
      }
    });
  });
  DEFAULTS.allowlist = [];
  DEFAULTS.hidePromoted = true;
  DEFAULTS.majorityBlock = true;

  const listeners = [];

  function toList(value) {
    if (Array.isArray(value)) {
      return value.map(function (x) { return String(x).trim(); }).filter(Boolean);
    }
    if (typeof value === 'string') {
      return value.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
    }
    return [];
  }

  function toAllowlist(value) {
    const source = Array.isArray(value) ? value.join('\n') : (typeof value === 'string' ? value : '');
    const out = [];
    const seen = new Set();
    source.split(/[\s,，]+/).forEach(function (token) {
      const handle = String(token).trim().replace(/^@+/, '');
      if (!handle) return;
      const canonical = /^\d+$/.test(handle) ? handle : '@' + handle;
      const key = canonical.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(canonical);
    });
    return out;
  }

  function normalize(raw) {
    const out = {};
    Object.keys(DEFAULTS).forEach(function (key) {
      out[key] = Array.isArray(DEFAULTS[key]) ? [] : DEFAULTS[key];
    });
    if (!raw || typeof raw !== 'object') return out;
    if (MODES.indexOf(raw.mode) >= 0) out.mode = raw.mode;
    NUMBER_KEYS.forEach(function (key) {
      if (raw[key] === '' || raw[key] == null) return;
      const n = Number(raw[key]);
      if (isFinite(n)) out[key] = n >= 0 ? n : 0;
    });
    RANGE_KEYS.forEach(function (pair) {
      if (out[pair.minKey] > out[pair.maxKey]) {
        const swap = out[pair.minKey];
        out[pair.minKey] = out[pair.maxKey];
        out[pair.maxKey] = swap;
      }
    });
    FLAG_KEYS.forEach(function (key) {
      if (typeof raw[key] === 'boolean') out[key] = raw[key];
    });
    LIST_KEYS.forEach(function (key) { out[key] = toList(raw[key]); });
    out.allowlist = toAllowlist(raw.allowlist);
    if (typeof raw.hidePromoted === 'boolean') out.hidePromoted = raw.hidePromoted;
    if (typeof raw.majorityBlock === 'boolean') out.majorityBlock = raw.majorityBlock;
    if (raw.queueIntervalMs != null) {
      const ms = Number(raw.queueIntervalMs);
      if (isFinite(ms)) out.queueIntervalMs = Math.max(1000, Math.min(600000, Math.round(ms)));
    }
    return out;
  }

  function load() {
    try {
      return normalize(JSON.parse(localStorage.getItem(KEY) || 'null'));
    } catch (e) {
      return normalize(null);
    }
  }

  let current = load();

  function get() {
    return current;
  }

  function save(patch) {
    current = normalize(Object.assign({}, current, patch || {}));
    try { localStorage.setItem(KEY, JSON.stringify(current)); } catch (e) {}
    for (let i = 0; i < listeners.length; i++) {
      try { listeners[i](current); } catch (e) {}
    }
    return current;
  }

  function reset() {
    return save(normalize(null));
  }

  function onChange(fn) {
    listeners.push(fn);
  }

  return {
    KEY: KEY,
    DEFAULTS: DEFAULTS,
    get: get,
    save: save,
    reset: reset,
    onChange: onChange,
    normalize: normalize,
    toAllowlist: toAllowlist,
  };
})();

XTG.policy = (function (settings) {
  'use strict';

  const MAJORITY_SCORE = 3;

  function resolve(cfg) {
    const mode = cfg.mode;
    const enabled = mode !== 'off';
    const majority = enabled && !!cfg.majorityBlock;
    const blockAll = mode === 'block';
    const hideAll = mode === 'hide';
    const recommend = mode === 'recommend';
    return {
      mode: mode,
      enabled: enabled,
      showChips: enabled,
      hideAds: enabled && !!cfg.hidePromoted,
      evaluateRules: enabled && (blockAll || hideAll || (recommend && majority)),
      decide: function (weight) {
        if (!enabled) return { hide: false, block: false };
        const block = blockAll || (majority && weight >= MAJORITY_SCORE);
        return { hide: block || hideAll, block: block };
      },
    };
  }

  function get() {
    return resolve(settings.get());
  }

  return { get: get, resolve: resolve };
})(XTG.settings);

XTG.rules = (function () {
  'use strict';

  function squash(text) {
    return String(text == null ? '' : text).toLowerCase().replace(/\s+/g, '');
  }

  function isExempt(user, cfg) {
    const list = cfg.allowlist;
    if (!Array.isArray(list) || !list.length) return false;
    const sn = String(user.sn || '').toLowerCase();
    const id = String(user.id || '');
    for (let i = 0; i < list.length; i++) {
      const raw = String(list[i] || '').trim();
      if (!raw) continue;
      const handle = raw.replace(/^@+/, '').toLowerCase();
      if (handle && sn && handle === sn) return true;
      if (raw && id && raw === id) return true;
    }
    return false;
  }

  function decide(user, cfg) {
    if (!user || user.blue !== true) return { hit: false, reasons: [], weight: 0 };
    if (isExempt(user, cfg)) return { hit: false, reasons: [], weight: 0 };
    const reasons = [];
    let weight = 0;
    const conditions = XTG.conditions || [];
    for (let i = 0; i < conditions.length; i++) {
      const cond = conditions[i];
      if (!cfg[cond.id + 'Enabled']) continue;
      const reason = cond.check(user, cfg);
      if (reason) {
        reasons.push(reason);
        weight += typeof reason.weight === 'number' && reason.weight > 0 ? reason.weight : 1;
      }
    }
    return { hit: reasons.length > 0, reasons: reasons, weight: weight };
  }

  return { decide: decide, squash: squash, isExempt: isExempt };
})();

XTG.engine = (function (core, rules) {
  'use strict';

  function reasonLabel(reason) {
    return reason.title + (reason.weight > 1 ? '×' + reason.weight : '');
  }

  function blockAccount(user, reasons) {
    if (!user || !user.id) return false;
    try {
      return XTG.api.enqueueBlock(String(user.id), user.sn, reasons.map(reasonLabel).join(' + '));
    } catch (e) {
      return false;
    }
  }

  function onBatch(fresh) {
    if (!fresh || !fresh.length) return;
    const policy = XTG.policy.get();
    if (!policy.enabled) return;
    const cfg = XTG.settings.get();
    const summary = { accounts: 0, posts: 0, ads: 0 };

    for (let i = 0; i < fresh.length; i++) {
      const tweet = fresh[i];

      if (tweet.promoted) {
        if (policy.hideAds) summary.ads += 1;
        continue;
      }
      if (!policy.evaluateRules) continue;
      const user = tweet.author;
      if (!user) continue;
      const verdict = rules.decide(user, cfg);
      if (!verdict.hit) continue;
      const action = policy.decide(verdict.weight);
      if (action.block) {
        XTG.hide.hideTweet(tweet.id);
        if (blockAccount(user, verdict.reasons)) summary.accounts += 1;
      } else if (action.hide) {
        XTG.hide.hideTweet(tweet.id);
        summary.posts += 1;
      }
    }

    if (summary.accounts || summary.posts || summary.ads) XTG.ui.roundBubble(summary);
    XTG.ui.scheduleDecorate();
  }

  return { onBatch: onBatch };
})(XTG, XTG.rules);

XTG.ui = (function (core, hide, api, settings, rules) {
  'use strict';

  let host = null;
  let root = null;
  let gear = null;
  let bubble = null;
  let bubbleText = null;
  let bubbleAction = null;
  let drawer = null;
  let popover = null;
  let popoverState = null;
  let bubbleTimer = 0;
  let decorateTimer = 0;
  let savedHintTimer = 0;
  let drawerOpen = false;
  let chipsMap = new WeakMap();
  let rangeControls = [];

  const CONDITIONS = XTG.conditions || [];

  const CSS = [
    '[hidden]{display:none!important}',
    '*{box-sizing:border-box}',
    ':host{all:initial}',
    '#gear,#bubble,#drawer,#popover{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans SC",system-ui,sans-serif}',
    '#gear{position:fixed;right:20px;bottom:148px;width:52px;height:52px;border-radius:50%;border:0;padding:0;background:#141414;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 4px 20px rgba(0,0,0,.4);z-index:2147483000;user-select:none;transition:filter .15s}',
    '#gear:hover{filter:brightness(1.25)}',
    '#gear:active{filter:brightness(.9)}',
    '#gear svg{width:24px;height:24px;display:block;fill:currentColor;pointer-events:none}',
    '#bubble{position:fixed;max-width:min(330px,calc(100vw - 16px));background:#1d9bf0;color:#fff;padding:9px 12px;border-radius:14px;box-shadow:0 4px 16px rgba(0,0,0,.3);z-index:2147483001;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;line-height:1.45}',
    '#bubble-text{white-space:pre-line}',
    '#bubble:after{content:"";position:absolute;right:var(--arrow-right,16px);border-left:8px solid transparent;border-right:8px solid transparent}',
    '#bubble[data-side="up"]:after{top:-8px;border-bottom:8px solid #1d9bf0}',
    '#bubble[data-side="down"]:after{bottom:-8px;border-top:8px solid #1d9bf0}',
    '#bubble-action{border:0;background:rgba(255,255,255,.22);color:#fff;border-radius:999px;padding:2px 8px;font-size:12px;font-weight:600;line-height:18px;cursor:pointer}',
    '#drawer{position:fixed;inset:0;z-index:2147483004}',
    '#drawer .backdrop{position:absolute;inset:0;background:rgba(0,0,0,.45);opacity:0;transition:opacity .18s}',
    '#drawer.open .backdrop{opacity:1}',
    '#drawer .sheet{position:absolute;top:0;right:0;height:100%;width:390px;max-width:92vw;background:#15202b;color:#e7e9ea;box-shadow:-8px 0 30px rgba(0,0,0,.45);display:flex;flex-direction:column;transform:translateX(100%);transition:transform .2s ease;font-size:13px;line-height:1.45}',
    '#drawer.open .sheet{transform:translateX(0)}',
    '#drawer .sheet-head{display:flex;justify-content:space-between;align-items:flex-start;padding:16px 16px 10px;border-bottom:1px solid rgba(255,255,255,.08)}',
    '#drawer .sheet-title{font-size:17px;font-weight:800}',
    '#drawer .sheet-sub{font-size:11px;opacity:.55;margin-top:2px}',
    '#drawer-close{appearance:none;border:0;background:transparent;color:#e7e9ea;font-size:22px;line-height:22px;cursor:pointer;padding:2px 8px;border-radius:8px}',
    '#drawer-close:hover{background:rgba(255,255,255,.1)}',
    '#drawer .sheet-body{flex:1;overflow:auto;padding:4px 16px 10px}',
    '#drawer section{padding:12px 0;border-bottom:1px solid rgba(255,255,255,.07)}',
    '#drawer .sec-title{font-size:12.5px;font-weight:700;letter-spacing:.3px;opacity:.92;margin-bottom:6px}',
    '#drawer .sec-title.cond{display:flex;align-items:center;gap:7px;cursor:pointer;user-select:none;margin-bottom:7px}',
    '.sec-title.cond input[type=checkbox]{width:14px;height:14px;margin:0;accent-color:#1d9bf0;cursor:pointer;flex-shrink:0}',
    '#drawer section.off .sec-body{opacity:.42}',
    '#drawer .sec-desc{font-size:11.5px;opacity:.6;line-height:1.45;margin-bottom:8px}',
    '.mode-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
    '.mode-card{appearance:none;text-align:left;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.03);color:inherit;border-radius:10px;padding:8px 10px;cursor:pointer;font:inherit}',
    '.mode-card b{display:block;font-size:13px}',
    '.mode-card small{display:block;font-size:10.5px;opacity:.62;margin-top:2px;line-height:1.35}',
    '.mode-card.on{border-color:#1d9bf0;background:rgba(29,155,240,.16);box-shadow:inset 0 0 0 1px #1d9bf0}',
    '.num-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:6px}',
    '.num-grid label{font-size:11.5px;opacity:.82;display:flex;flex-direction:column;gap:4px}',
    '#drawer input[type=number]{width:100%;background:#0f1720;border:1px solid rgba(255,255,255,.18);border-radius:7px;color:#e7e9ea;padding:5px 7px;font-size:13px;font-variant-numeric:tabular-nums}',
    '#drawer textarea{width:100%;background:#0f1720;border:1px solid rgba(255,255,255,.18);border-radius:8px;color:#e7e9ea;padding:7px 8px;font-size:12.5px;line-height:1.55;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}',
    '#drawer input:focus,#drawer textarea:focus{outline:none;border-color:#1d9bf0}',
    '.rng{position:relative;height:40px;margin:2px 2px 0;touch-action:none;user-select:none}',
    '.rng-track{position:absolute;left:0;right:0;top:17px;height:6px;border-radius:999px;background:rgba(255,255,255,.16)}',
    '.rng-fill{position:absolute;top:0;height:6px;border-radius:999px;background:#1d9bf0}',
    '.rng-thumb{position:absolute;top:9px;width:22px;height:22px;margin-left:-11px;border-radius:50%;background:#fff;border:2px solid #1d9bf0;box-shadow:0 1px 5px rgba(0,0,0,.45);cursor:grab;touch-action:none}',
    '.rng-thumb:active{cursor:grabbing}',
    '.rng-thumb:focus{outline:2px solid #8ecdf8;outline-offset:2px}',
    '.rng-vals{display:flex;justify-content:space-between;font-size:12px;opacity:.92}',
    '.rng-vals b{font-variant-numeric:tabular-nums}',
    '.toggle-row{display:flex;gap:10px;align-items:flex-start}',
    '.toggle-row b{display:block;font-size:12.5px}',
    '.toggle-row small{display:block;font-size:11px;opacity:.6;line-height:1.45;margin-top:2px}',
    '.switch{position:relative;display:inline-block;width:38px;height:22px;flex-shrink:0;margin-top:1px}',
    '.switch input{position:absolute;opacity:0;width:0;height:0}',
    '.switch .knob{position:absolute;inset:0;border-radius:999px;background:#3a4a5a;cursor:pointer;transition:background .15s}',
    '.switch .knob:before{content:"";position:absolute;left:2px;top:2px;width:18px;height:18px;border-radius:50%;background:#fff;transition:transform .15s;box-shadow:0 1px 3px rgba(0,0,0,.4)}',
    '.switch input:checked + .knob{background:#1d9bf0}',
    '.switch input:checked + .knob:before{transform:translateX(16px)}',
    '#drawer .sheet-foot{display:flex;justify-content:space-between;align-items:center;padding:10px 16px;border-top:1px solid rgba(255,255,255,.08);font-size:12px}',
    '#drawer-reset{appearance:none;border:1px solid rgba(255,255,255,.22);background:transparent;color:#e7e9ea;border-radius:999px;padding:4px 12px;font-size:12px;cursor:pointer}',
    '#drawer-reset:hover{background:rgba(255,255,255,.08)}',
    '#drawer-hint{font-size:11.5px;color:#7fd4a0;opacity:0;transition:opacity .2s}',
    '#drawer-hint.show{opacity:1}',
    '#drawer .queue-row{display:flex;align-items:flex-end;gap:10px}',
    '#drawer .queue-row label{font-size:11.5px;opacity:.82;display:flex;flex-direction:column;gap:4px;flex:1}',
    '#queue-toggle{appearance:none;border:1px solid rgba(255,255,255,.22);background:transparent;color:#e7e9ea;border-radius:999px;padding:5px 12px;font-size:12px;cursor:pointer;line-height:18px}',
    '#queue-toggle:hover{background:rgba(255,255,255,.08)}',
    '#popover{position:fixed;z-index:2147483005;width:300px;max-width:calc(100vw - 16px);background:#15202b;color:#e7e9ea;border:1px solid rgba(255,255,255,.18);border-radius:12px;padding:12px;box-shadow:0 10px 34px rgba(0,0,0,.5);font-size:12.5px;line-height:1.45}',
    '#popover .pop-arrow{position:absolute;width:10px;height:10px;background:#15202b;border:1px solid rgba(255,255,255,.18);transform:rotate(45deg)}',
    '#popover[data-side="bottom"] .pop-arrow{bottom:-6px;border-top:0;border-left:0}',
    '#popover[data-side="top"] .pop-arrow{top:-6px;border-bottom:0;border-right:0}',
    '#popover .pop-title{font-size:13.5px;font-weight:800;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;gap:8px}',
    '#popover .pop-ratio{font-size:11.5px;color:#9fb3c8;margin:-2px 0 7px}',
    '#popover .pop-x{appearance:none;border:0;background:transparent;color:#9fb3c8;font-size:17px;line-height:17px;cursor:pointer;padding:0 4px;border-radius:6px}',
    '#popover .pop-x:hover{background:rgba(255,255,255,.1);color:#fff}',
    '#popover ul{margin:0 0 4px;padding-left:16px}',
    '#popover li{margin-bottom:4px}',
    '#popover li b{display:block}',
    '#popover li span{color:#9fb3c8}',
    '#popover .pop-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}',
    '#popover .pop-actions button{appearance:none;border:1px solid rgba(255,255,255,.22);background:transparent;color:#e7e9ea;border-radius:999px;padding:4px 11px;font-size:12px;line-height:18px;cursor:pointer}',
    '#popover .pop-actions button.pop-bound{border-color:#1d9bf0;color:#8ecdf8}',
    '#popover .pop-actions button.pop-bound:hover{background:rgba(29,155,240,.15)}',
    '#popover .pop-actions button.pop-exempt:hover{background:rgba(255,255,255,.1)}',
    '#popover .pop-actions button.pop-block{border-color:#f4212e;color:#ff6b74;font-weight:600}',
    '#popover .pop-actions button.pop-block:hover{background:rgba(244,33,46,.15)}',
  ].join('');

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function conditionHtml(cond) {
    const lines = [];
    const flag = esc(cond.id + 'Enabled');
    lines.push('      <section data-cond="' + esc(cond.id) + '"' + (cond.enabled ? '' : ' class="off"') + '>');
    lines.push('        <label class="sec-title cond"><input id="' + flag + '" type="checkbox"><span>' + esc(cond.title) + '</span></label>');
    lines.push('        <div class="sec-body">');
    if (cond.desc) lines.push('          <div class="sec-desc">' + esc(cond.desc) + '</div>');
    const fields = cond.fields || [];
    let i = 0;
    while (i < fields.length) {
      const field = fields[i];
      if (field.type === 'number') {
        lines.push('          <div class="num-grid">');
        while (i < fields.length && fields[i].type === 'number') {
          const f = fields[i++];
          lines.push('            <label>' + esc(f.label) + ' <input id="' + esc(f.key) + '" type="number" min="' + (f.min != null ? f.min : 0) + '" step="' + (f.step || 1) + '" inputmode="numeric" aria-label="' + esc(f.aria || f.label) + '"></label>');
        }
        lines.push('          </div>');
        continue;
      }
      if (field.type === 'range') {
        const p = esc(field.prefix || (field.minKey + '-' + field.maxKey));
        const base = field.baseHi || 4;
        lines.push('          <div class="rng" id="' + p + 'Range" data-min-key="' + esc(field.minKey) + '" data-max-key="' + esc(field.maxKey) + '" data-base-hi="' + base + '">');
        lines.push('            <div class="rng-track"><div class="rng-fill" id="' + p + 'Fill"></div></div>');
        lines.push('            <div class="rng-thumb" id="' + p + 'MinThumb" tabindex="0" role="slider" aria-label="' + esc(field.minAria || '下限') + '"></div>');
        lines.push('            <div class="rng-thumb" id="' + p + 'MaxThumb" tabindex="0" role="slider" aria-label="' + esc(field.maxAria || '上限') + '"></div>');
        lines.push('          </div>');
        lines.push('          <div class="rng-vals"><span>' + esc(field.minLabel || '下限') + ' <b id="' + p + 'MinVal"></b></span><span>' + esc(field.maxLabel || '上限') + ' <b id="' + p + 'MaxVal"></b></span></div>');
        i++;
        continue;
      }
      if (field.type === 'list') {
        lines.push('          <textarea id="' + esc(field.key) + '" rows="' + (field.rows || 2) + '" placeholder="' + esc(field.placeholder || '') + '" aria-label="' + esc(field.aria || field.key) + '"></textarea>');
        i++;
        continue;
      }
      i++;
    }
    lines.push('        </div>');
    lines.push('      </section>');
    return lines.join('\n');
  }

  const HTML = [
    '<button id="gear" type="button" title="设置" aria-label="设置"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.14 12.94c.04-.3.06-.61.06-.94s-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96a7.03 7.03 0 0 0-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.48.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87a.49.49 0 0 0 .12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.48-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.49.49 0 0 0-.12-.61l-2.03-1.58ZM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2Z"/></svg></button>',
    '<div id="bubble" hidden><span id="bubble-text"></span><button id="bubble-action" type="button" hidden></button></div>',
    '<div id="drawer" hidden>',
    '  <div class="backdrop"></div>',
    '  <aside class="sheet" role="dialog" aria-label="设置">',
    '    <div class="sheet-head">',
    '      <div><div class="sheet-title">时间线守卫</div><div class="sheet-sub">仅 For You · v__VERSION__</div></div>',
    '      <button id="drawer-close" type="button" aria-label="关闭">×</button>',
    '    </div>',
    '    <div class="sheet-body">',
    '      <section>',
    '        <div class="sec-title">模式</div>',
    '        <div class="mode-grid">',
    '          <button type="button" class="mode-card" data-mode="recommend"><b>推荐屏蔽</b><small>胶囊详情；三条件直封开启时满3分直封</small></button>',
    '          <button type="button" class="mode-card" data-mode="hide"><b>自动隐藏</b><small>命中即隐藏；三条件直封开启时满3分入队</small></button>',
    '          <button type="button" class="mode-card" data-mode="block"><b>自动屏蔽</b><small>命中即隐藏并入队</small></button>',
    '          <button type="button" class="mode-card" data-mode="off"><b>功能关闭</b><small>不判定、不处理</small></button>',
    '        </div>',
    '      </section>',
    '      <section class="toggle-row">',
    '        <label class="switch"><input id="majorityBlock" type="checkbox"><span class="knob"></span></label>',
    '        <div><b>三条件直封</b><small>命中 3 条及以上立即隐藏并屏蔽（功能关闭除外；简介关键词逐条计数）</small></div>',
    '      </section>',
    ...CONDITIONS.map(conditionHtml),
    '      <section>',
    '        <div class="sec-title">豁免名单</div>',
    '        <div class="sec-desc">跳过判定</div>',
    '        <textarea id="allowlist" rows="2" placeholder="每行一个 @用户名 或 ID"></textarea>',
    '      </section>',
    '      <section class="toggle-row">',
    '        <label class="switch"><input id="hidePromoted" type="checkbox"><span class="knob"></span></label>',
    '        <div><b>隐藏广告帖</b><small>启用模式生效，不判定、不参与计分与屏蔽</small></div>',
    '      </section>',
    '      <section>',
    '        <div class="sec-title">屏蔽队列</div>',
    '        <div class="sec-desc" id="queue-status">本次：待处理 0 · 完成 0 · 失败 0</div>',
    '        <div class="queue-row">',
    '          <label>间隔（秒）<input id="queueInterval" type="number" min="1" max="600" step="1" inputmode="numeric" aria-label="屏蔽间隔秒数"></label>',
    '          <button id="queue-toggle" type="button">暂停</button>',
    '        </div>',
    '      </section>',
    '    </div>',
    '    <div class="sheet-foot">',
    '      <button id="drawer-reset" type="button">恢复默认</button>',
    '      <span id="drawer-hint">已保存</span>',
    '    </div>',
    '  </aside>',
    '</div>',
    '<div id="popover" hidden></div>',
  ].join('\n');

  function ensureRoot() {
    if (host && document.documentElement.contains(host)) return;
    host = document.createElement('div');
    host.id = 'xtg-root';
    host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483000;';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>' + CSS + '</style>' + HTML.replace(/__VERSION__/g, core.VERSION);
    document.documentElement.appendChild(host);

    gear = root.getElementById('gear');
    bubble = root.getElementById('bubble');
    bubbleText = root.getElementById('bubble-text');
    bubbleAction = root.getElementById('bubble-action');
    drawer = root.getElementById('drawer');
    popover = root.getElementById('popover');

    setupGear();
    setupDrawer();
    setupRange();
  }

  function syncGearLook() {
    if (!gear) return;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = window.innerHeight;
    const buttons = document.querySelectorAll('button[aria-label]');
    const refs = [];
    for (let i = 0; i < buttons.length; i++) {
      const b = buttons[i];
      const r = b.getBoundingClientRect();
      if (r.width < 36 || r.width > 72 || r.height < 36 || r.height > 72) continue;
      if (r.right < vw - 70 || r.left < vw - 160 || r.top < vh - 430) continue;
      refs.push({ b: b, r: r });
    }
    if (!refs.length) return;
    refs.sort(function (a, b) { return a.r.top - b.r.top; });
    const top = refs[0];
    let gap = 12;
    if (refs.length > 1) {
      const nativeGap = refs[1].r.top - top.r.bottom;
      if (nativeGap > 2 && nativeGap < 48) gap = nativeGap;
    }
    const size = top.r.width;
    const right = Math.max(0, vw - top.r.right);
    const bottom = Math.max(0, vh - top.r.top + gap);
    gear.style.width = size + 'px';
    gear.style.height = size + 'px';
    gear.style.right = right + 'px';
    gear.style.bottom = bottom + 'px';
    const icon = gear.querySelector('svg');
    const nativeIcon = top.b.querySelector('svg');
    if (icon) {
      let iconSize = Math.round(size * 24 / 52);
      if (nativeIcon) {
        const ir = nativeIcon.getBoundingClientRect();
        if (ir.width > 8 && ir.width < size) iconSize = Math.round(ir.width);
      }
      icon.style.width = iconSize + 'px';
      icon.style.height = iconSize + 'px';
    }
    const p = top.b.parentElement;
    if (!p) return;
    const pc = getComputedStyle(p);
    const bc = getComputedStyle(top.b);
    if (pc.backgroundColor && pc.backgroundColor !== 'rgba(0, 0, 0, 0)') gear.style.background = pc.backgroundColor;
    if (bc.color) gear.style.color = bc.color;
    if (pc.boxShadow && pc.boxShadow !== 'none') gear.style.boxShadow = pc.boxShadow;
  }

  function setupGear() {
    gear.addEventListener('click', function (ev) {
      ev.stopPropagation();
      toggleDrawer();
    });
    syncGearLook();
  }

  function setupDrawer() {
    root.getElementById('drawer-close').addEventListener('click', closeDrawer);
    root.querySelector('#drawer .backdrop').addEventListener('click', closeDrawer);
    root.getElementById('drawer-reset').addEventListener('click', function () { settings.reset(); });

    const cards = root.querySelectorAll('.mode-card');
    for (let i = 0; i < cards.length; i++) {
      cards[i].addEventListener('click', function () {
        settings.save({ mode: this.getAttribute('data-mode') });
      });
    }

    for (let i = 0; i < CONDITIONS.length; i++) {
      (function (cond) {
        const flag = cond.id + 'Enabled';
        const cb = root.getElementById(flag);
        if (cb) {
          cb.addEventListener('change', function () {
            const patch = {};
            patch[flag] = cb.checked;
            settings.save(patch);
          });
        }
        (cond.fields || []).forEach(function (field) {
          if (field.type === 'number') {
            const el = root.getElementById(field.key);
            el.addEventListener('change', function () {
              if (String(el.value).trim() === '') { syncDrawer(); return; }
              const n = Number(el.value);
              if (isFinite(n) && n >= 0) {
                const patch = {};
                patch[field.key] = field.integer === false ? n : Math.round(n);
                settings.save(patch);
              } else {
                syncDrawer();
              }
            });
          } else if (field.type === 'list') {
            const el = root.getElementById(field.key);
            el.addEventListener('input', function () {
              const lines = el.value.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
              const patch = {};
              patch[field.key] = lines;
              settings.save(patch);
            });
          }
        });
      })(CONDITIONS[i]);
    }

    const allow = root.getElementById('allowlist');
    allow.addEventListener('input', function () {
      const lines = allow.value.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
      settings.save({ allowlist: lines });
    });

    root.getElementById('hidePromoted').addEventListener('change', function () {
      settings.save({ hidePromoted: this.checked });
    });
    root.getElementById('majorityBlock').addEventListener('change', function () {
      settings.save({ majorityBlock: this.checked });
    });

    const qInt = root.getElementById('queueInterval');
    qInt.addEventListener('change', function () {
      const n = Number(qInt.value);
      if (isFinite(n) && n > 0) {
        const ms = api.setIntervalMs(Math.round(n * 1000));
        settings.save({ queueIntervalMs: ms });
      }
      syncQueueUi(true);
    });
    root.getElementById('queue-toggle').addEventListener('click', function () {
      if (api.queueStatus().paused) api.resume();
      else api.pause();
      syncQueueUi(true);
    });
  }

  function openDrawer() {
    if (!root) return;
    closePopover();
    drawerOpen = true;
    drawer.hidden = false;
    requestAnimationFrame(function () { if (drawer) drawer.classList.add('open'); });
    syncDrawer();
    syncQueueUi(true);
  }

  function closeDrawer() {
    if (!drawerOpen) return;
    drawerOpen = false;
    if (drawer) drawer.classList.remove('open');
    setTimeout(function () { if (!drawerOpen && drawer) drawer.hidden = true; }, 220);
  }

  function toggleDrawer() {
    if (drawerOpen) closeDrawer(); else openDrawer();
  }

  function syncQueueUi(force) {
    if (!root) return;
    const st = api.queueStatus();
    const input = root.getElementById('queueInterval');
    if (input && (force || root.activeElement !== input)) input.value = Math.max(1, Math.round(st.intervalMs / 1000));
    const status = root.getElementById('queue-status');
    if (status) {
      let text = '本次：待处理 ' + st.pending + ' · 完成 ' + st.done + ' · 失败 ' + st.failed;
      if (st.paused) text += ' · 已暂停';
      else if (st.backoff) text += ' · 退避重试中';
      status.textContent = text;
    }
    const btn = root.getElementById('queue-toggle');
    if (btn) btn.textContent = st.paused ? '恢复' : '暂停';
  }

  function syncDrawer() {
    if (!drawerOpen || !root) return;
    const cfg = settings.get();
    const cards = root.querySelectorAll('.mode-card');
    for (let i = 0; i < cards.length; i++) cards[i].classList.toggle('on', cards[i].getAttribute('data-mode') === cfg.mode);
    const focused = root.activeElement;
    const setVal = function (id, val) {
      const el = root.getElementById(id);
      if (el && focused !== el) el.value = val;
    };
    for (let i = 0; i < CONDITIONS.length; i++) {
      const cond = CONDITIONS[i];
      const flag = cond.id + 'Enabled';
      const cb = root.getElementById(flag);
      if (cb) {
        if (focused !== cb) cb.checked = !!cfg[flag];
        const sec = cb.closest('section');
        if (sec) sec.classList.toggle('off', !cfg[flag]);
      }
      (cond.fields || []).forEach(function (field) {
        if (field.type === 'number') setVal(field.key, cfg[field.key]);
        else if (field.type === 'list') setVal(field.key, (cfg[field.key] || []).join('\n'));
      });
    }
    setVal('allowlist', (cfg.allowlist || []).join('\n'));
    const sw = root.getElementById('hidePromoted');
    if (sw && focused !== sw) sw.checked = !!cfg.hidePromoted;
    const mb = root.getElementById('majorityBlock');
    if (mb && focused !== mb) mb.checked = !!cfg.majorityBlock;
    renderRatio();
  }

  function digit(v) {
    return Math.round(v * 100) / 100;
  }

  function rangeDomainHi(cfg, ctrl) {
    const need = Math.max(cfg[ctrl.maxKey], cfg[ctrl.minKey], ctrl.baseHi);
    if (need <= ctrl.baseHi) return ctrl.baseHi;
    return Math.ceil(need * 1.1 * 10) / 10;
  }

  function renderRatio() {
    if (!root) return;
    const cfg = settings.get();
    for (let i = 0; i < rangeControls.length; i++) {
      const ctrl = rangeControls[i];
      const hi = ctrl.hiLock || rangeDomainHi(cfg, ctrl);
      const mn = cfg[ctrl.minKey];
      const mx = cfg[ctrl.maxKey];
      const p1 = Math.max(0, Math.min(1, mn / hi));
      const p2 = Math.max(0, Math.min(1, mx / hi));
      ctrl.minT.style.left = (p1 * 100) + '%';
      ctrl.maxT.style.left = (p2 * 100) + '%';
      ctrl.fill.style.left = (p1 * 100) + '%';
      ctrl.fill.style.width = (Math.max(0, p2 - p1) * 100) + '%';
      ctrl.minVal.textContent = Number(mn).toFixed(2);
      ctrl.maxVal.textContent = Number(mx).toFixed(2);
      ctrl.minT.setAttribute('aria-valuenow', mn);
      ctrl.maxT.setAttribute('aria-valuenow', mx);
    }
  }

  function setupRange() {
    rangeControls = [];
    const els = root.querySelectorAll('.rng');
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const data = el.dataset || {};
      const prefix = String(el.id || '').replace(/Range$/, '');
      if (!data.minKey || !data.maxKey) continue;
      const ctrl = {
        el: el,
        minKey: data.minKey,
        maxKey: data.maxKey,
        baseHi: Number(data.baseHi) || 4,
        fill: root.getElementById(prefix + 'Fill'),
        minT: root.getElementById(prefix + 'MinThumb'),
        maxT: root.getElementById(prefix + 'MaxThumb'),
        minVal: root.getElementById(prefix + 'MinVal'),
        maxVal: root.getElementById(prefix + 'MaxVal'),
        hiLock: 0,
      };
      if (!ctrl.fill || !ctrl.minT || !ctrl.maxT || !ctrl.minVal || !ctrl.maxVal) continue;
      bindRange(ctrl);
      rangeControls.push(ctrl);
    }
    renderRatio();
  }

  function bindRange(ctrl) {
    function apply(which, clientX) {
      const cfg = settings.get();
      const hi = ctrl.hiLock || rangeDomainHi(cfg, ctrl);
      const rect = ctrl.el.getBoundingClientRect();
      if (rect.width <= 0) return;
      let v = ((clientX - rect.left) / rect.width) * hi;
      v = Math.max(0, Math.min(hi, digit(v)));
      let mn = cfg[ctrl.minKey];
      let mx = cfg[ctrl.maxKey];
      if (which === 'min') mn = Math.min(v, digit(mx - 0.01));
      else mx = Math.max(v, digit(mn + 0.01));
      mn = Math.max(0, digit(mn));
      mx = Math.min(hi, digit(mx));
      if (mn !== cfg[ctrl.minKey] || mx !== cfg[ctrl.maxKey]) {
        const patch = {};
        patch[ctrl.minKey] = mn;
        patch[ctrl.maxKey] = mx;
        settings.save(patch);
      }
    }

    function begin(which, ev) {
      if (ev.button !== undefined && ev.button !== 0 && ev.pointerType !== 'touch') return;
      ev.preventDefault();
      ev.stopPropagation();
      ctrl.hiLock = rangeDomainHi(settings.get(), ctrl);
      const thumb = which === 'min' ? ctrl.minT : ctrl.maxT;
      try { thumb.setPointerCapture(ev.pointerId); } catch (e) {}
      const onMove = function (e2) { apply(which, e2.clientX); };
      const onUp = function () {
        thumb.removeEventListener('pointermove', onMove);
        thumb.removeEventListener('pointerup', onUp);
        thumb.removeEventListener('pointercancel', onUp);
        ctrl.hiLock = 0;
        renderRatio();
      };
      thumb.addEventListener('pointermove', onMove);
      thumb.addEventListener('pointerup', onUp);
      thumb.addEventListener('pointercancel', onUp);
    }

    ctrl.minT.addEventListener('pointerdown', function (ev) { begin('min', ev); });
    ctrl.maxT.addEventListener('pointerdown', function (ev) { begin('max', ev); });
    ctrl.el.addEventListener('pointerdown', function (ev) {
      if (ev.target === ctrl.minT || ev.target === ctrl.maxT) return;
      const cfg = settings.get();
      const hi = rangeDomainHi(cfg, ctrl);
      const rect = ctrl.el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const v = ((ev.clientX - rect.left) / rect.width) * hi;
      const which = Math.abs(v - cfg[ctrl.minKey]) <= Math.abs(v - cfg[ctrl.maxKey]) ? 'min' : 'max';
      begin(which, ev);
      apply(which, ev.clientX);
    });

    function keyAdjust(which, ev) {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault();
      const cfg = settings.get();
      const step = (ev.key === 'ArrowRight' ? 1 : -1) * (ev.shiftKey ? 5 : 1) * 0.01;
      const patch = {};
      if (which === 'min') patch[ctrl.minKey] = Math.max(0, digit(Math.min(cfg[ctrl.minKey] + step, cfg[ctrl.maxKey] - 0.01)));
      else patch[ctrl.maxKey] = digit(Math.max(cfg[ctrl.maxKey] + step, cfg[ctrl.minKey] + 0.01));
      settings.save(patch);
    }
    ctrl.minT.addEventListener('keydown', function (ev) { keyAdjust('min', ev); });
    ctrl.maxT.addEventListener('keydown', function (ev) { keyAdjust('max', ev); });
    ctrl.minT.addEventListener('click', function (ev) { ev.stopPropagation(); });
    ctrl.maxT.addEventListener('click', function (ev) { ev.stopPropagation(); });
  }

  function flashSaved() {
    if (!drawerOpen || !root) return;
    const hint = root.getElementById('drawer-hint');
    if (!hint) return;
    hint.classList.add('show');
    clearTimeout(savedHintTimer);
    savedHintTimer = setTimeout(function () { hint.classList.remove('show'); }, 1200);
  }

  function positionBubble() {
    if (!bubble || !gear || bubble.hidden) return;
    const g = gear.getBoundingClientRect();
    const bw = bubble.offsetWidth;
    const bh = bubble.offsetHeight;
    let left = g.right - bw;
    left = Math.max(8, Math.min(window.innerWidth - bw - 8, left));
    if (g.top - bh - 14 >= 8) {
      bubble.setAttribute('data-side', 'down');
      bubble.style.top = (g.top - bh - 10) + 'px';
    } else {
      bubble.setAttribute('data-side', 'up');
      bubble.style.top = (g.bottom + 10) + 'px';
    }
    bubble.style.left = left + 'px';
    const arrowRight = (left + bw) - (g.left + g.width / 2) - 8;
    bubble.style.setProperty('--arrow-right', Math.max(8, Math.min(bw - 24, arrowRight)) + 'px');
  }

  function toast(text, actionLabel, actionFn, ms) {
    if (!root) return;
    bubbleText.textContent = text;
    if (actionLabel) {
      bubbleAction.hidden = false;
      bubbleAction.textContent = actionLabel;
      bubbleAction.onclick = function (ev) {
        ev.stopPropagation();
        if (actionFn) actionFn();
      };
    } else {
      bubbleAction.hidden = true;
      bubbleAction.onclick = null;
    }
    bubble.hidden = false;
    positionBubble();
    clearTimeout(bubbleTimer);
    bubbleTimer = setTimeout(function () { bubble.hidden = true; }, ms || 6000);
  }

  function roundBubble(info) {
    if (!info) return;
    const parts = [];
    if (info.accounts > 0) parts.push('屏蔽 ' + info.accounts + ' 个账号');
    if (info.posts > 0) parts.push('隐藏 ' + info.posts + ' 条推文');
    if (info.ads > 0) parts.push('隐藏 ' + info.ads + ' 条广告');
    if (parts.length) toast(parts.join('\n'), null, null, 10000);
  }

  function queueEventToast(ev) {
    if (!ev) return;
    const target = ev.screenName ? '@' + ev.screenName : 'ID ' + ev.userId;
    if (ev.type === 'done') {
      toast('已自动屏蔽 ' + target);
    } else if (ev.type === 'failed') {
      const why = ev.status ? 'HTTP ' + ev.status : (ev.error || '网络错误');
      toast('自动屏蔽失败：' + target + '（' + why + '）', null, null, 10000);
    } else if (ev.type === 'paused') {
      const why = ev.reason === 'rate-limit' ? '被限流' : (ev.reason === 'auth' ? '登录状态失效或权限不足' : '队列暂停');
      const code = ev.status ? ' HTTP ' + ev.status : '';
      toast('自动屏蔽已暂停：' + target + ' 待处理（' + why + code + '）', null, null, 10000);
    }
  }

  async function quickBlock(sn) {
    const user = core.state.bySn.get(sn);
    if (!user || !user.id) {
      toast('找不到 @' + sn);
      return;
    }
    const rec = await api.block(user.id, sn);
    if (!rec || !rec.ok) {
      toast('屏蔽失败（' + ((rec && (rec.status || rec.error)) || '未知') + '）');
      return;
    }
    hide.hideAuthor(sn);
    toast('已屏蔽 @' + sn, '撤销', function () {
      api.unblock(user.id, sn).then(function (rr) {
        if (rr && rr.ok) {
          hide.unhideAuthor(sn);
          toast('已取消屏蔽 @' + sn);
        } else {
          toast('取消失败');
        }
      });
    }, 8000);
  }

  function openPopover(sn, tagEl) {
    popoverState = { sn: sn, anchor: tagEl };
    renderPopover();
    popover.hidden = false;
    positionPopover();
  }

  function closePopover() {
    popoverState = null;
    if (popover) popover.hidden = true;
  }

  function renderPopover() {
    if (!popoverState || !popover) return;
    const sn = popoverState.sn;
    const user = core.state.bySn.get(sn);
    if (!user) { closePopover(); return; }
    const verdict = rules.decide(user, settings.get());

    popover.textContent = '';
    const arrow = document.createElement('div');
    arrow.className = 'pop-arrow';
    popover.appendChild(arrow);

    const title = document.createElement('div');
    title.className = 'pop-title';
    const tspan = document.createElement('span');
    tspan.textContent = '@' + sn;
    title.appendChild(tspan);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'pop-x';
    x.setAttribute('aria-label', '关闭');
    x.textContent = '×';
    x.addEventListener('click', function (ev) { ev.stopPropagation(); closePopover(); });
    title.appendChild(x);
    popover.appendChild(title);

    const ratio = (typeof user.followers === 'number' && user.followers > 0 && typeof user.following === 'number') ? user.following / user.followers : null;
    if (ratio !== null) {
      const summary = document.createElement('div');
      summary.className = 'pop-ratio';
      summary.textContent = '比值 ' + ratio.toFixed(2) + ' · 关注 ' + Number(user.following).toLocaleString('en-US') + ' / 粉丝 ' + Number(user.followers).toLocaleString('en-US');
      popover.appendChild(summary);
    }

    const ul = document.createElement('ul');
    if (!verdict.reasons.length) {
      const li = document.createElement('li');
      li.textContent = '未命中规则';
      ul.appendChild(li);
    }
    for (let i = 0; i < verdict.reasons.length; i++) {
      const reason = verdict.reasons[i];
      const li = document.createElement('li');
      const b = document.createElement('b');
      b.textContent = reason.title;
      const span = document.createElement('span');
      span.textContent = reason.detail;
      li.appendChild(b);
      li.appendChild(span);
      ul.appendChild(li);
    }
    popover.appendChild(ul);

    const actions = document.createElement('div');
    actions.className = 'pop-actions';
    const cur = settings.get();
    if (ratio !== null && ratio < cur.ratioMin) {
      const v = Math.floor((user.following * 100) / user.followers) / 100;
      if (v < cur.ratioMin) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pop-bound';
        btn.textContent = '设为下限 ' + v.toFixed(2);
        btn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          settings.save({ ratioMin: v });
          toast('已设下限 ' + v.toFixed(2));
        });
        actions.appendChild(btn);
      }
    } else if (ratio !== null && ratio > cur.ratioMax) {
      const v = Math.ceil((user.following * 100) / user.followers) / 100;
      if (v > cur.ratioMax) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pop-bound';
        btn.textContent = '设为上限 ' + v.toFixed(2);
        btn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          settings.save({ ratioMax: v });
          toast('已设上限 ' + v.toFixed(2));
        });
        actions.appendChild(btn);
      }
    }
    const ex = document.createElement('button');
    ex.type = 'button';
    ex.className = 'pop-exempt';
    ex.textContent = '豁免';
    ex.addEventListener('click', function (ev) {
      ev.stopPropagation();
      closePopover();
      const cur = settings.get();
      settings.save({ allowlist: cur.allowlist.concat(['@' + sn]) });
      toast('已豁免 @' + sn);
    });
    actions.appendChild(ex);
    const blk = document.createElement('button');
    blk.type = 'button';
    blk.className = 'pop-block';
    blk.textContent = '屏蔽';
    blk.addEventListener('click', function (ev) {
      ev.stopPropagation();
      closePopover();
      quickBlock(sn);
    });
    actions.appendChild(blk);
    popover.appendChild(actions);
  }

  function positionPopover() {
    if (!popoverState || !popover || popover.hidden) return;
    const tag = popoverState.anchor;
    if (!tag || !tag.isConnected) { closePopover(); return; }
    const rect = tag.getBoundingClientRect();
    const pw = popover.offsetWidth;
    const ph = popover.offsetHeight;
    let left = rect.right - pw;
    left = Math.max(8, Math.min(window.innerWidth - pw - 8, left));
    let top = rect.bottom + 8;
    let side = 'top';
    if (top + ph > window.innerHeight - 8) {
      top = rect.top - ph - 8;
      side = 'bottom';
    }
    if (top < 8) top = Math.max(8, Math.min(window.innerHeight - ph - 8, rect.bottom + 8));
    popover.style.left = left + 'px';
    popover.style.top = top + 'px';
    popover.setAttribute('data-side', side);
    const arrow = popover.querySelector('.pop-arrow');
    if (arrow) {
      const center = rect.left + rect.width / 2;
      const al = Math.max(14, Math.min(pw - 14, center - left));
      arrow.style.left = (al - 5) + 'px';
    }
  }

  function chipSlot(article, anchor) {
    const caret = article.querySelector('[data-testid="caret"]');
    if (caret && caret.closest('article') === article) {
      let row = anchor.parentElement;
      while (row && row !== article && !row.contains(caret)) row = row.parentElement;
      if (row && row !== article) {
        let right = caret;
        while (right.parentElement && right.parentElement !== row) right = right.parentElement;
        const slot = right.firstElementChild && right.firstElementChild.contains(caret) ? right.firstElementChild : right;
        return { parent: slot, before: slot.firstElementChild, push: false, gapRight: true };
      }
    }
    const group = anchor.closest('.x-middot-group');
    if (group) {
      const row = group.parentElement;
      const cls = row ? String(row.className || '') : '';
      if (row && cls.indexOf('@container/post') >= 0) {
        const right = row.lastElementChild;
        if (right && right !== group) return { parent: right, before: right.firstElementChild, push: false };
      }
      if (row && /\bitems-center\b/.test(cls) && row !== article) {
        return { parent: row, before: null, push: true };
      }
    }
    return { parent: anchor.parentElement, before: anchor.nextElementSibling, push: false };
  }

  function dropChips(article) {
    const chips = chipsMap.get(article);
    if (!chips) return;
    if (chips.isConnected) chips.remove();
    chipsMap.delete(article);
    if (popoverState && popoverState.anchor && !popoverState.anchor.isConnected) closePopover();
  }

  function ensureChips(article, anchor, sn, user) {
    const cfg = settings.get();
    if (!user) { dropChips(article); return; }
    const slot = chipSlot(article, anchor);
    let chips = chipsMap.get(article);
    if (chips && (!chips.isConnected || chips.parentElement !== slot.parent)) {
      if (chips.isConnected) chips.remove();
      chips = null;
    }
    if (!chips) {
      chips = document.createElement('span');
      chips.setAttribute('data-xtg-ui', 'chips');
      chips.style.cssText = 'display:inline-flex;align-items:center;gap:4px;flex-shrink:0;' + (slot.push ? 'margin-left:auto;' : '') + (slot.gapRight ? 'margin-right:5px;' : '');
      if (slot.before) slot.parent.insertBefore(chips, slot.before);
      else slot.parent.appendChild(chips);
      chipsMap.set(article, chips);
    }

    const verdict = rules.decide(user, cfg);
    const key = (verdict.hit ? 't' : 'v') + 'b:' + sn;
    if (chips.getAttribute('data-k') === key) return;
    const prevTag = chips.querySelector('[data-xtg-ui="tag"]');
    const keepAnchor = !!(prevTag && popoverState && popoverState.sn === sn && popoverState.anchor === prevTag);
    chips.setAttribute('data-k', key);
    chips.textContent = '';

    const tag = document.createElement('button');
    tag.type = 'button';
    tag.setAttribute('data-xtg-ui', 'tag');
    tag.setAttribute('data-hit', verdict.hit ? '1' : '0');
    if (verdict.hit) {
      tag.textContent = '推荐屏蔽';
      tag.title = '查看命中原因';
      tag.style.cssText = 'appearance:none;border:0;border-radius:999px;padding:0 9px;height:19px;line-height:19px;font:700 11px/19px -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;letter-spacing:.2px;color:#fff;background:linear-gradient(135deg,#ff7a45,#e0245e);cursor:pointer;white-space:nowrap;box-shadow:0 1px 4px rgba(224,36,94,.4);';
    } else {
      tag.textContent = '查看判定';
      tag.title = '查看判定与比例';
      tag.style.cssText = 'appearance:none;border:1px solid rgba(113,118,123,.65);border-radius:999px;padding:0 9px;height:19px;line-height:17px;font:600 11px/17px -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;color:#8b98a5;background:transparent;cursor:pointer;white-space:nowrap;';
    }
    tag.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (popoverState && popoverState.anchor === tag) { closePopover(); return; }
      openPopover(sn, tag);
    });
    const nextTag = tag;
    chips.appendChild(tag);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-xtg-ui', 'block');
    btn.textContent = '屏蔽';
    btn.title = '快速屏蔽 @' + sn;
    btn.style.cssText = 'appearance:none;border:1px solid rgba(244,33,46,.65);border-radius:999px;padding:0 8px;height:19px;line-height:17px;font:600 11px/17px -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;color:#f4212e;background:transparent;cursor:pointer;white-space:nowrap;';
    btn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      quickBlock(sn);
    });
    chips.appendChild(btn);
    if (keepAnchor) popoverState.anchor = nextTag;
  }

  function decorateArticle(article) {
    const entry = hide.inspect(article);
    if (!entry.main || entry.adKey) { dropChips(article); return; }
    if (!XTG.policy.get().showChips || !entry.sn || !entry.anchor) { dropChips(article); return; }
    const user = core.state.bySn.get(entry.sn) || null;
    ensureChips(article, entry.anchor, entry.sn, user);
  }

  function removeChips() {
    const chips = document.querySelectorAll('[data-xtg-ui]');
    for (let i = 0; i < chips.length; i++) chips[i].remove();
    chipsMap = new WeakMap();
  }

  function decorate() {
    const active = core.forYouActive();
    if (!active) {
      if (host) host.style.display = 'none';
      removeChips();
      if (popoverState) closePopover();
      if (drawerOpen) closeDrawer();
      hide.clearMarks();
      return;
    }
    ensureRoot();
    host.style.display = '';
    syncGearLook();
    const arts = document.querySelectorAll('article');
    for (let i = 0; i < arts.length; i++) decorateArticle(arts[i]);
    hide.apply();
    if (popoverState) positionPopover();
  }

  function scheduleDecorate() {
    if (decorateTimer) return;
    decorateTimer = setTimeout(function () { decorateTimer = 0; decorate(); }, 150);
  }

  function start() {
    api.setIntervalMs(settings.get().queueIntervalMs);
    settings.onChange(function (cfg) {
      if (api.queueStatus().intervalMs !== cfg.queueIntervalMs) api.setIntervalMs(cfg.queueIntervalMs);
      if (drawerOpen) syncDrawer();
      if (!XTG.policy.get().showChips) {
        if (popoverState) closePopover();
      } else if (popoverState) {
        renderPopover();
        positionPopover();
      }
      flashSaved();
      scheduleDecorate();
    });
    api.onChange(function (status, event) {
      if (drawerOpen) syncQueueUi();
      queueEventToast(event);
    });

    const observer = new MutationObserver(function () { scheduleDecorate(); });
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
    window.addEventListener('popstate', scheduleDecorate);
    window.addEventListener('resize', function () {
      if (popoverState) positionPopover();
      scheduleDecorate();
    });
    window.addEventListener('scroll', function () { if (popoverState) closePopover(); }, true);
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape') return;
      if (popoverState) { closePopover(); return; }
      if (drawerOpen) closeDrawer();
    });
    document.addEventListener('click', function (ev) {
      if (!popoverState) return;
      const path = ev.composedPath ? ev.composedPath() : [];
      if (path.indexOf(popover) >= 0) return;
      if (popoverState.anchor && path.indexOf(popoverState.anchor) >= 0) return;
      closePopover();
    }, true);
    scheduleDecorate();
  }

  return {
    start: start,
    scheduleDecorate: scheduleDecorate,
    decorate: decorate,
    roundBubble: roundBubble,
    toast: toast,
    quickBlock: quickBlock,
    toggleDrawer: toggleDrawer,
    openPopover: openPopover,
    closePopover: closePopover,
  };
})(XTG, XTG.hide, XTG.api, XTG.settings, XTG.rules);

XTG.shell = (function (core, capture, hide, api) {
  'use strict';

  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && key.indexOf('xtg:') === 0 && key !== XTG.settings.KEY) localStorage.removeItem(key);
    }
  } catch (e) {}

  let captureReport = null;

  function status() {
    const hs = hide.snapshot();
    return {
      version: core.VERSION,
      batches: core.state.batches,
      uniqueTweets: core.state.byTweetId.size,
      duplicates: core.state.duplicates,
      skips: core.state.skips,
      authors: core.state.byAuthorId.size,
      hiddenTweets: hs.hiddenTweets,
      hiddenAuthors: hs.hiddenAuthors,
      hiddenAds: hs.hiddenAds.length,
      promotedIds: core.state.promotedIds.size,
      mode: XTG.settings.get().mode,
      bySn: core.state.bySn.size,
      autoBlocked: api.blocked().length,
      bridgeError: core.bridgeError,
      capture: captureReport,
      hasAuth: !!core.state.auth,
      csrfLen: (core.state.csrf || core.cookieCsrf() || '').length,
      otherRequests: core.state.otherRequests,
      queue: api.queueStatus(),
      logEntries: core.log.entries.length,
      logDropped: core.log.dropped,
      url: location.href,
    };
  }

  captureReport = capture.install();
  XTG.ui.start();

  core.send('boot', {
    version: core.VERSION,
    href: location.href,
    readyState: document.readyState,
  });

  window.__xtg = {
    version: core.VERSION,
    status: function () { return JSON.stringify(status()); },
    dump: function () { return JSON.stringify({ meta: status(), log: core.log }); },
    clear: function () {
      core.log.entries = [];
      core.log.seq = 0;
      core.log.dropped = 0;
      return true;
    },
    hide: hide.hideTweet,
    hideAd: hide.hideAd,
    unhide: hide.unhideTweet,
    hideAuthor: hide.hideAuthor,
    unhideAuthor: hide.unhideAuthor,
    inspect: hide.inspect,
    snapshot: hide.snapshot,
    scan: hide.scan,
    apply: hide.apply,
    api: api,
    state: core.state,
    settings: XTG.settings,
    rules: XTG.rules,
    engine: XTG.engine,
    ui: XTG.ui,
  };
})(XTG, XTG.capture, XTG.hide, XTG.api);
})();
