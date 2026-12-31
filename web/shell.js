/**
 * Shared chrome: navigation, the inbox bell, sign-out.
 *
 * Every page calls Shell.mount({ active: 'board' }) once /api/me has come
 * back, and gets navigation filtered to what that company has switched on
 * and what that role may see.
 */
window.Shell = (function () {
  /* The same list as mayReadClients on the server. */
  var CLIENTS = ['seesAllRepairOrders', 'editRepairOrders', 'viewLeads', 'manageWholesaleClients', 'viewCustomerContact', 'admin'];
  var ME = null;
  /* The panel opens on what is new, which is what the bell is counting. */
  var INBOX_FILTER = 'new';

  var NAV = [
    { key: 'board',    href: '/board.html',    label: 'Board',    feature: 'board' },
    { key: 'parts',    href: '/parts.html',    label: 'Parts',    feature: 'parts',   cap: 'manageParts' },
    { key: 'leads',    href: '/crm.html',      label: 'Leads',    feature: 'leads',   cap: 'viewLeads' },
    { key: 'clients',  href: '/crm.html#clients', label: 'Clients', feature: 'clients', any: CLIENTS },
    { key: 'schedule', href: '/schedule.html', label: 'Schedule', feature: 'sched' },
    { key: 'rental',   href: '/rental.html',   label: 'Rental',   feature: 'board',   cap: 'signWorkOrders' },
    { key: 'import',   href: '/import.html',   label: 'Import',   feature: 'ems',     cap: 'acceptImports' },
    { key: 'closed',   href: '/closed.html',   label: 'Closed',   feature: 'board',   cap: 'closeRepairOrders' },
    { key: 'accounting', href: '/accounting.html', label: 'Accounting', feature: 'board', any: ['viewBills', 'enterBills', 'recordPayments'] },
    { key: 'reports',  href: '/reports.html',  label: 'Reports',  feature: 'reports', cap: 'viewReports' },
    /* Phone screens. Sales is written standing next to the car and check-in runs
       off the camera, so neither earns a slot in the desktop nav — the link is
       hidden above 900px, the same width the screens themselves cut at. */
    { key: 'sales',    href: '/sign.html?new=1', label: 'Sales',  feature: 'msales',  cap: 'manageLeads', also: 'signWorkOrders', phone: true },
    { key: 'checkin',  href: '/checkin.html',  label: 'Check-in', feature: 'mcheck',  phone: true },
    /* Roles and Sales pay are Admin's, reached from its tab strip — they are not
       daily work and do not earn a slot in the main nav. */
    { key: 'admin',    href: '/admin.html',    label: 'Admin',    feature: 'board',   cap: 'admin' }
  ];

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /**
   * Every request goes through here. Two rules learned the hard way:
   * only declare a JSON body when there is one (Fastify refuses an empty JSON
   * body, which is what made cancelling an appointment silently do nothing),
   * and never let a failure return quietly — a rejected promise with a real
   * message is what the screens show the user.
   */
  /**
   * This page's shop. The session has only one, and it moves when somebody
   * switches in another tab or opens a message from another location. Every
   * request says which shop this page is from; the server refuses one that does
   * not match, and the page being used moves the session back and asks again.
   * It wraps fetch because the photo and check-in uploads do not use api().
   */
  var SHOP = null, SWITCHING = 0, BACK = null, rawFetch = window.fetch.bind(window);
  var SWITCH = '/api/auth/switch-company';

  function goBack() {
    if (!BACK) {
      BACK = rawFetch(SWITCH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ companyId: SHOP }) })
        .then(function (r) { return r.ok; }, function () { return false; })
        .then(function (ok) { BACK = null; return ok; });
    }
    return BACK;
  }

  window.fetch = function (url, opts) {
    if (typeof url !== 'string' || url.indexOf('/api/') !== 0) return rawFetch(url, opts);
    var own = url === SWITCH, tries = 0;
    if (own) SWITCHING++;
    function go() {
      var o = Object.assign({}, opts || {}), sent = SHOP;
      o.headers = new Headers(o.headers || {});
      if (sent && !own) o.headers.set('x-shop', sent);
      return rawFetch(url, o).then(function (r) {
        var at = r.headers.get('x-shop');
        if (own ? r.ok && at : !SHOP && at) SHOP = at;
        /* A page in the background only polls. It must not pull the session away from the one in use. */
        var inUse = document.hasFocus() || (o.method && o.method !== 'GET');
        if (r.status !== 409 || !r.headers.get('x-wrong-shop') || sent !== SHOP || SWITCHING || !inUse || ++tries > 3) return r;
        return goBack().then(function (ok) { return ok ? go() : r; });
      });
    }
    var p = go();
    if (own) p.then(function () { SWITCHING--; }, function () { SWITCHING--; });
    return p;
  };

  /* Coming back to this page: links and pictures go by the session, so put it right before anything is clicked. */
  function returned() {
    if (!SHOP || SWITCHING || document.hidden || !ME || !(otherShops().length || ME.isPlatformOwner)) return;
    rawFetch('/api/inbox/count', { headers: { 'x-shop': SHOP } }).then(function (r) {
      if (r.headers.get('x-wrong-shop') && !SWITCHING) return goBack().then(refreshCount);
    }).catch(function () {});
  }
  window.addEventListener('focus', returned);
  document.addEventListener('visibilitychange', returned);
  window.addEventListener('pageshow', function (e) { if (e.persisted) returned(); });

  /* A link from a message names its shop, because ids repeat between shops. Everything the
     page asks for waits until the session is at that shop; if it cannot be, the page is left. */
  var TO_SHOP = (function () {
    var u = new URL(location.href), shop = Number(u.searchParams.get('shop'));
    if (!shop) return null;
    return send('/api/auth/switch-company', { method: 'POST', body: JSON.stringify({ companyId: shop }) }).then(function () {
      u.searchParams.delete('shop');
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    }, function (e) {
      if (e.message !== 'signed out') {
        alert(e.status === 403 ? 'That is at a shop you do not have access to.' : e.message);
        location.replace('/board.html');
      }
      return new Promise(function () {});
    });
  })();

  function api(path, opts) { return TO_SHOP ? TO_SHOP.then(function () { return send(path, opts); }) : send(path, opts); }

  function send(path, opts) {
    var o = Object.assign({}, opts || {});
    o.headers = Object.assign({}, o.headers || {});
    if (o.body != null && !o.headers['content-type']) o.headers['content-type'] = 'application/json';

    return fetch(path, o).then(function (r) {
      if (r.status === 401) { location.href = '/signin.html'; throw new Error('signed out'); }
      if (r.status === 204) return {};
      return r.text().then(function (text) {
        var j = {};
        if (text) { try { j = JSON.parse(text); } catch (e) { j = { error: text.slice(0, 200) }; } }
        if (!r.ok) {
          var err = new Error(j.error || j.message || ('Request failed (' + r.status + ')'));
          err.status = r.status;
          err.data = j;
          throw err;
        }
        return j;
      });
    });
  }

  /*
   * Appointment times are wall clock, not moments. The database column is a
   * DATETIME and the pool reads it as UTC, so the string that arrives carries
   * the shop's clock face with a Z stuck on the end. Parsing it with new Date()
   * then re-renders it in the viewer's zone and the time moves — which is why a
   * 9:00 drop off kept coming back as something else. Read the digits, build a
   * local Date from them, and the clock face survives the round trip.
   */
  function wall(v) {
    if (!v) return null;
    var m = String(v).match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
    if (!m) return new Date(v);
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  }

  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso), now = new Date();
    var mins = Math.round((now - d) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    if (mins < 1440) return Math.round(mins / 60) + 'h ago';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  /**
   * Landmarks, a skip link and one live region, added once for every page.
   *
   * Every screen is header-plus-body built from divs, so a keyboard user tabs
   * the whole toolbar before reaching the content and a screen-reader user has
   * no way to jump. Rather than restructure twenty pages, the shared chrome
   * labels what is already there and puts a skip link in front of it.
   */
  function landmarks() {
    var bar = document.querySelector('.bar');
    if (bar && !bar.getAttribute('role')) bar.setAttribute('role', 'banner');

    var nav = document.getElementById('nav');
    if (nav) { nav.setAttribute('role', 'navigation'); nav.setAttribute('aria-label', 'Sections'); }

    /* The main region: whatever the page already uses as its body. */
    var main = document.getElementById('main') ||
      document.querySelector('main, .pane, .body, .head');
    if (main) {
      if (main.tagName !== 'MAIN' && !main.getAttribute('role')) main.setAttribute('role', 'main');
      if (!main.id) main.id = 'main';
      if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');

      if (!document.querySelector('.skiplink')) {
        var skip = document.createElement('a');
        skip.className = 'skiplink';
        skip.href = '#' + main.id;
        skip.textContent = 'Skip to content';
        document.body.insertBefore(skip, document.body.firstChild);
      }
    }

    if (!document.getElementById('shellLive')) {
      var live = document.createElement('div');
      live.id = 'shellLive';
      live.className = 'sr-only';
      live.setAttribute('role', 'status');
      live.setAttribute('aria-live', 'polite');
      document.body.appendChild(live);
    }
  }

  /**
   * Say something to a screen reader. Saves, status changes and errors are all
   * written by replacing innerHTML, which announces nothing at all — so the
   * pages call this alongside whatever they draw.
   */
  function announce(text) {
    var live = document.getElementById('shellLive');
    if (!live) return;
    /* Same string twice in a row is not re-read unless the node changes. */
    live.textContent = '';
    window.setTimeout(function () { live.textContent = String(text || ''); }, 30);
  }

  function mount(opts) {
    /* The server answers nothing else until a temporary password is replaced. */
    if (opts.me && opts.me.user && opts.me.user.mustChangePassword) { location.href = '/set-password.html'; return; }
    ME = opts.me;
    var active = opts.active;
    landmarks();

    var nav = document.getElementById('nav');
    if (nav) {
      nav.innerHTML = NAV.filter(function (n) {
        if (n.feature && ME.features.indexOf(n.feature) < 0) return false;
        if (n.cap && !ME.caps[n.cap]) return false;
        if (n.also && !ME.caps[n.also]) return false;
      if (n.any && !n.any.some(function (c) { return ME.caps[c]; })) return false;
        return true;
      }).map(function (n) {
        return '<a href="' + n.href + '" class="navlink' + (n.key === active ? ' sel' : '') +
          (n.phone ? ' phoneonly' : '') + '"' +
          (n.key === active ? ' aria-current="page"' : '') + '>' +
          esc(n.label) + '</a>';
      }).join('');
    }

    mountTabs(active);

    var bell = document.getElementById('bell');
    if (bell) {
      /* Shown here if they may read texts here. The count shows it if only another location has them. */
      var texts = ME.features.indexOf('sms') >= 0 && ME.caps.viewCustomerContact;
      bell.innerHTML = '<button class="bellbtn" id="confirmBtn" hidden style="display:none" aria-label="Appointments to confirm" aria-expanded="false">' +
          '<span class="bellglyph">Confirm</span><span class="badge" id="confirmBadge" style="background:var(--stopped)">0</span></button>' +
        '<button class="bellbtn" id="textsBtn"' + (texts ? '' : ' hidden style="display:none"') + ' aria-label="Texts from customers" aria-expanded="false">' +
          '<span class="bellglyph">Texts</span><span class="badge" id="textsBadge" hidden>0</span></button>' +
        '<button class="bellbtn" id="bellBtn" aria-label="Notifications">' +
        '<span class="bellglyph">Inbox</span><span class="badge" id="bellBadge" hidden>0</span></button>' +
        '<div class="inbox" id="inbox" hidden>' +
        '<div class="inboxhead"><div class="inboxtitle">Messages</div>' +
        '<button class="markall" id="markAll">Mark all read</button></div>' +
        '<div id="inboxTabs" style="display:flex;gap:0;padding:0 13px 10px"></div>' +
        '<div class="inboxlist" id="inboxList"></div>' +
        '<div style="padding:10px 13px;border-top:1px solid var(--line)">' +
        '<a href="/messages.html" style="font:400 11.5px var(--font);color:var(--acc);' +
        'text-decoration:none">See all messages</a></div></div>' +
        '<div class="inbox" id="texts" hidden><div class="inboxhead"><div class="inboxtitle">Texts from customers</div>' +
          '<button class="markall" id="textsAll">Show all</button></div>' +
          '<div class="inboxlist" id="textsList"></div></div>' +
        '<div class="inbox" id="confirms" hidden><div class="inboxhead"><div class="inboxtitle">Appointments to confirm</div></div>' +
          '<div class="inboxlist" id="confirmList"></div></div>';
      mountTexts();
      mountConfirms();

      document.getElementById('bellBtn').addEventListener('click', function (e) {
        e.stopPropagation();
        var box = document.getElementById('inbox');
        shutTexts(); shutConfirms();
        if (box.hidden) { box.hidden = false; loadInbox(); }
        else box.hidden = true;
      });
      document.addEventListener('click', function (e) {
        var box = document.getElementById('inbox');
        if (box && !box.hidden && !box.contains(e.target) && e.target.id !== 'bellBtn') box.hidden = true;
      });
      document.getElementById('markAll').addEventListener('click', function (e) {
        e.stopPropagation();
        var unread = Number(document.getElementById('bellBadge').textContent || 0) > 0;
        api('/api/inbox/mark-all', { method: 'POST', body: JSON.stringify({ read: unread, filter: INBOX_FILTER }) })
          .then(loadInbox).then(refreshCount);
      });
      refreshCount();
      setInterval(refreshCount, 45000);
    }

    var who = document.getElementById('who');
    if (who) {
      who.innerHTML = '<a href="/account.html" style="color:inherit;text-decoration:none" ' +
        'title="Your name, email and password">' +
        esc(ME.user.name) + (ME.roleLabel ? ' · ' + esc(ME.roleLabel) : '') + '</a>';
      who.querySelector('a').addEventListener('mouseenter', function () {
        this.style.color = 'var(--text)';
      });
      who.querySelector('a').addEventListener('mouseleave', function () {
        this.style.color = 'inherit';
      });
    }

    var co = document.getElementById('coName');
    if (co) mountShopName(co);

    var out = document.getElementById('signout');
    if (out) out.addEventListener('click', function () {
      api('/api/auth/logout', { method: 'POST' }).then(function () { location.href = '/signin.html'; });
    });

    var plat = document.getElementById('platformLink');
    if (plat && ME.isPlatformOwner) plat.hidden = false;

    if (ME.impersonating) {
      var banner = document.createElement('div');
      banner.className = 'impbanner';
      banner.textContent = 'You are inside ' + ME.company.name +
        ' as the platform owner. Everything you do is recorded.';
      document.body.insertBefore(banner, document.body.firstChild);
    }
  }

  /* ---------------------------------------------------------- which shop */

  /** Screens worth staying on after a switch, and the feature each one needs. */
  var STAY = {
    '/checkin.html': 'mcheck', '/schedule.html': 'sched',
    '/parts.html': 'parts', '/crm.html': 'leads', '/accounting.html': 'board', '/rental.html': 'board'
  };

  function otherShops() {
    return (ME.companies || []).filter(function (c) { return !ME.company || c.id !== ME.company.id; });
  }

  /**
   * The shop's name, and the way to another one for anybody who works at more
   * than one. It is in the header because that is the one thing on every screen
   * at every width; the list on Account was the only way before, and on a phone
   * that was three taps and a scroll away.
   */
  function mountShopName(co) {
    var name = ME.company ? ME.company.name : 'Choose a shop';
    if (!otherShops().length) { if (ME.company) co.textContent = name; return; }
    co.innerHTML = '<button type="button" class="coswitch" id="coSwitch" aria-haspopup="dialog" ' +
      'title="Switch shop"><span>' + esc(name) + '</span>' +
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"></path></svg></button>';
    document.getElementById('coSwitch').addEventListener('click', openShops);
  }

  function openShops() {
    if (document.getElementById('shopSheet')) return;
    var back = document.createElement('div');
    back.className = 'shopsheet';
    back.id = 'shopSheet';
    back.innerHTML = '<div class="shopcard" role="dialog" aria-modal="true" aria-label="Switch shop">' +
      '<div class="shophead">Switch shop</div><div class="shoplist">' +
      (ME.companies || []).map(function (c) {
        var here = ME.company && c.id === ME.company.id;
        return '<button type="button" class="shoprow" data-shop="' + c.id + '"' +
          (here || c.suspended ? ' disabled' : '') + (here ? ' aria-current="true"' : '') + '>' +
          '<span><b>' + esc(c.name) + '</b><small>' + esc(c.roleLabel) + '</small></span>' +
          (here ? '<i>You are here</i>' : c.suspended ? '<i>Switched off</i>' : '') + '</button>';
      }).join('') + '</div><div class="shopmsg" role="alert"></div>' +
      '<button type="button" class="shopclose">Cancel</button></div>';
    document.body.appendChild(back);

    function close() {
      back.remove();
      document.removeEventListener('keydown', onKey);
      var b = document.getElementById('coSwitch');
      if (b) b.focus();
    }
    function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }
    document.addEventListener('keydown', onKey);
    back.addEventListener('click', function (e) { if (e.target === back) close(); });
    back.querySelector('.shopclose').addEventListener('click', close);

    var rows = back.querySelectorAll('.shoprow:not([disabled])');
    if (rows[0]) rows[0].focus();
    Array.prototype.forEach.call(rows, function (b) {
      b.addEventListener('click', function () {
        /* A page holding something half written says so; a switch reloads it. */
        var f = window.Shell.unsaved;
        if (f && f() && !confirm('Switch shops? What you have entered on this screen will be lost.')) return;
        Array.prototype.forEach.call(rows, function (x) { x.disabled = true; });
        api('/api/auth/switch-company', {
          method: 'POST', body: JSON.stringify({ companyId: Number(b.dataset.shop) })
        }).then(function (r) {
          var need = STAY[location.pathname];
          location.href = need && (r.features || []).indexOf(need) >= 0 ? location.pathname : '/board.html';
        }).catch(function (e) {
          Array.prototype.forEach.call(rows, function (x) { x.disabled = false; });
          back.querySelector('.shopmsg').textContent = e.message;
        });
      });
    });
  }

  /**
   * Mobile navigation. The top bar cannot hold the nav and the filters and the
   * KPI band on a phone — between them they took 330px of a 664px screen and
   * left one car visible. Below 760px the nav moves down here, five tabs, and
   * everything else goes behind More.
   */
  var TABS = [
    { key: 'board', href: '/board.html', label: 'Board', feature: 'board',
      d: 'M4 5.5h16M4 12h16M4 18.5h16' },
    { key: 'schedule', href: '/schedule.html', label: 'Schedule', feature: 'sched',
      d: 'M4 6h16v14H4z M8 3v4 M16 3v4 M4 10.5h16' },
    { key: 'parts', href: '/parts.html', label: 'Parts', feature: 'parts', cap: 'manageParts',
      d: 'M12 8.5a3.5 3.5 0 100 7 3.5 3.5 0 000-7z M12 3v2.5 M12 18.5V21 M3 12h2.5 M18.5 12H21 M5.6 5.6l1.8 1.8 M16.6 16.6l1.8 1.8 M18.4 5.6l-1.8 1.8 M7.4 16.6l-1.8 1.8' },
    { key: 'clients', href: '/clients.html', label: 'Clients', feature: 'clients', any: CLIENTS,
      d: 'M12 11.5a4 4 0 100-8 4 4 0 000 8z M4.5 20.5c0-3.6 3.4-5.5 7.5-5.5s7.5 1.9 7.5 5.5' }
  ];

  function icon(d, color) {
    return '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="' + color +
      '" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="' + d +
      '"></path></svg>';
  }

  function mountTabs(active) {
    if (document.getElementById('tabbar')) return;

    var allowed = NAV.filter(function (n) {
      if (n.feature && ME.features.indexOf(n.feature) < 0) return false;
      if (n.cap && !ME.caps[n.cap]) return false;
      if (n.also && !ME.caps[n.also]) return false;
      if (n.any && !n.any.some(function (c) { return ME.caps[c]; })) return false;
      return true;
    });
    var keys = allowed.map(function (n) { return n.key; });

    var tabs = TABS.filter(function (t) { return keys.indexOf(t.key) >= 0; });
    var rest = allowed.filter(function (n) {
      return !tabs.some(function (t) { return t.key === n.key; });
    });

    var bar = document.createElement('nav');
    bar.className = 'tabbar';
    bar.id = 'tabbar';
    bar.innerHTML = tabs.map(function (t) {
      var on = t.key === active;
      var c = on ? 'var(--acc2)' : 'var(--dim)';
      return '<a class="tab' + (on ? ' sel' : '') + '" href="' + t.href + '">' +
        icon(t.d, c) + '<span>' + esc(t.label) + '</span></a>';
    }).join('') +
      '<button class="tab" id="tabMore" aria-label="More">' +
      icon('M6 12h.01 M12 12h.01 M18 12h.01', 'var(--dim)') + '<span>More</span></button>';

    var sheet = document.createElement('div');
    sheet.className = 'sheet';
    sheet.id = 'moreSheet';
    sheet.hidden = true;
    sheet.innerHTML = '<div class="sheetcard">' +
      '<div class="sheethead">' + esc(ME.company ? ME.company.name : 'Easy Shop') +
      '<span>' + esc(ME.user.name) + (ME.roleLabel ? ' · ' + esc(ME.roleLabel) : '') + '</span></div>' +
      (otherShops().length ? '<button class="sheetrow" id="sheetShops">Switch shop</button>' : '') +
      rest.map(function (n) {
        return '<a class="sheetrow" href="' + n.href + '">' + esc(n.label) + '</a>';
      }).join('') +
      '<a class="sheetrow" href="/messages.html">Messages</a>' +
      '<a class="sheetrow" href="/account.html">Your account</a>' +
      (ME.isPlatformOwner ? '<a class="sheetrow" href="/platform.html">Platform</a>' : '') +
      '<button class="sheetrow" id="sheetOut">Sign out</button></div>';

    document.body.appendChild(bar);
    document.body.appendChild(sheet);
    document.body.classList.add('has-tabbar');

    document.getElementById('tabMore').addEventListener('click', function () {
      sheet.hidden = !sheet.hidden;
    });
    sheet.addEventListener('click', function (e) { if (e.target === sheet) sheet.hidden = true; });
    var ss = document.getElementById('sheetShops');
    if (ss) ss.addEventListener('click', function () { sheet.hidden = true; openShops(); });
    document.getElementById('sheetOut').addEventListener('click', function () {
      api('/api/auth/logout', { method: 'POST' }).then(function () { location.href = '/signin.html'; });
    });
  }

  /* ---------------------------------------------- texts from customers */
  var TEXTS_ALL = false;

  function shutTexts() {
    var box = document.getElementById('texts');
    if (!box || box.hidden) return;
    box.hidden = true;
    document.getElementById('textsBtn').setAttribute('aria-expanded', 'false');
  }

  function mountTexts() {
    var btn = document.getElementById('textsBtn'), box = document.getElementById('texts');
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      document.getElementById('inbox').hidden = true;
      shutConfirms();
      if (!box.hidden) return shutTexts();
      box.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      TEXTS_ALL = false;
      loadTexts();
    });
    document.addEventListener('click', function (e) { if (!box.contains(e.target)) shutTexts(); });
    document.getElementById('textsAll').addEventListener('click', function (e) {
      e.stopPropagation();
      TEXTS_ALL = !TEXTS_ALL;
      loadTexts();
    });
  }

  /* ---------------------------------------- appointments nobody has confirmed */
  function shutConfirms() {
    var box = document.getElementById('confirms');
    if (!box || box.hidden) return;
    box.hidden = true;
    document.getElementById('confirmBtn').setAttribute('aria-expanded', 'false');
  }

  function mountConfirms() {
    var btn = document.getElementById('confirmBtn'), box = document.getElementById('confirms');
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      document.getElementById('inbox').hidden = true;
      shutTexts();
      if (!box.hidden) return shutConfirms();
      box.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      loadConfirms();
    });
    document.addEventListener('click', function (e) { if (!box.contains(e.target)) shutConfirms(); });
  }

  function loadConfirms() {
    var list = document.getElementById('confirmList');
    return api('/api/appointments/unconfirmed').then(function (d) {
      if (!d.items.length) { list.innerHTML = '<div class="inboxempty">Nothing to confirm.</div>'; return; }
      list.innerHTML = d.items.map(function (a) {
        var t = wall(a.at.replace(' ', 'T'));
        return '<div class="inboxrow" style="cursor:default;grid-template-columns:1fr"><div class="inboxbody">' +
          '<div class="inboxt"><a href="/schedule.html?day=' + a.at.slice(0, 10) + '&appt=' + a.id + '" style="color:inherit">' + esc(a.name) + '</a></div>' +
          '<div class="inboxb">' + esc(a.kind.charAt(0).toUpperCase() + a.kind.slice(1) + ', ' + t.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) + ' at ' +
            t.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) + (a.vehicle ? '. ' + a.vehicle : '')) + '</div>' +
          '<div class="inboxm" style="color:var(--stopped)">' + esc(a.label + (a.note ? '. ' + a.note : '')) + '</div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">' +
          (a.phone ? '<a class="btn btn-solid" style="text-decoration:none;display:inline-flex;align-items:center" href="tel:' + esc(String(a.phone).replace(/[^\d+]/g, '')) + '">Call ' + esc(phoneText(String(a.phone).replace(/\D/g, '').slice(-10))) + '</a>' : '') +
          '<button class="btn btn-ghost" data-ok="' + a.id + '">Mark confirmed</button></div></div></div>';
      }).join('');
      Array.prototype.forEach.call(list.querySelectorAll('[data-ok]'), function (b) {
        b.addEventListener('click', function (e) {
          e.stopPropagation(); b.disabled = true;
          api('/api/schedule/' + b.dataset.ok + '/confirm', { method: 'POST', body: JSON.stringify({ state: 'confirmed' }) })
            .then(loadConfirms).then(refreshCount).catch(function (x) { b.disabled = false; b.textContent = x.message; });
        });
      });
    }).catch(function (e) { list.innerHTML = '<div class="inboxempty">' + esc(e.message) + '</div>'; });
  }

  function phoneText(p) {
    return /^\d{10}$/.test(p) ? '(' + p.slice(0, 3) + ') ' + p.slice(3, 6) + '-' + p.slice(6) : p;
  }

  function loadTexts() {
    var list = document.getElementById('textsList');
    document.getElementById('textsAll').textContent = TEXTS_ALL ? 'Show new' : 'Show all';
    return api('/api/texts?filter=' + (TEXTS_ALL ? 'all' : 'new')).then(function (d) {
      if (!d.items.length) {
        list.innerHTML = '<div class="inboxempty">' + (TEXTS_ALL ? 'No texts from customers in the last 60 days.' : 'No new texts.') + '</div>';
        return;
      }
      list.innerHTML = d.items.map(function (t, i) {
        var about = t.roNumber ? 'RO ' + t.roNumber + (t.vehicle ? ' · ' + t.vehicle : '')
          : t.leadNumber ? 'Lead ' + t.leadNumber : 'No file with this number';
        return '<div class="inboxrow' + (t.unread ? '' : ' read') + '" data-i="' + i + '"' + (t.roId || t.leadId ? '' : ' style="cursor:default"') + '>' +
          '<div class="inboxdot"></div><div class="inboxbody">' +
          '<div class="inboxt">' + esc(t.name || phoneText(t.phone)) + (t.unread > 1 ? ' · ' + t.unread + ' new' : '') + '</div>' +
          '<div class="inboxb" style="overflow-wrap:anywhere">' + esc(t.body) + '</div>' +
          '<div class="inboxm">' + esc(about) + ' · ' + when(t.at) + (t.shopName ? ' · ' + esc(t.shopName) : '') + (t.answered ? '' : ' · Not answered') + '</div>' +
          (t.roId || t.leadId ? '' : '<div class="inboxm"><a href="tel:' + esc(t.phone) + '" style="color:var(--acc)">Call ' + esc(phoneText(t.phone)) + '</a></div>') +
          '</div><button class="flip">' + (t.unread ? 'Read' : 'Unread') + '</button></div>';
      }).join('');
      Array.prototype.forEach.call(list.children, function (row) {
        var t = d.items[Number(row.dataset.i)], at = t.shopId ? '&shop=' + t.shopId : '';
        row.querySelector('.flip').addEventListener('click', function (e) {
          e.stopPropagation();
          api('/api/texts/' + t.id + '/read', { method: 'POST', body: JSON.stringify({ read: !!t.unread }) })
            .then(loadTexts).then(refreshCount);
        });
        /* On a file already, opening the drawer marks it read. */
        if (t.roId && !t.loose) row.addEventListener('click', function () { location.href = '/board.html?ro=' + t.roId + '&texts=1' + at; });
        else if (t.roId || t.leadId) row.addEventListener('click', function () {
          api('/api/texts/' + t.id + '/read', { method: 'POST', body: JSON.stringify({ read: true }) })
            .then(function () { location.href = (t.roId ? '/board.html?ro=' + t.roId + '&texts=1' : '/crm.html?lead=' + t.leadId) + at; });
        });
      });
    }).catch(function (e) { list.innerHTML = '<div class="inboxempty">' + esc(e.message) + '</div>'; });
  }

  function refreshCount() {
    return api('/api/inbox/count').then(function (d) {
      var b = document.getElementById('bellBadge');
      if (!b) return;
      b.textContent = d.unread;
      b.hidden = d.unread === 0;
      var t = document.getElementById('textsBadge'), tb = document.getElementById('textsBtn');
      if (tb && d.texts !== null) { tb.hidden = false; tb.style.display = ''; }
      if (t) { t.textContent = d.texts || 0; t.hidden = !d.texts; }
      var cb = document.getElementById('confirmBtn');
      if (cb) {
        document.getElementById('confirmBadge').textContent = d.confirm || 0;
        cb.hidden = !d.confirm; cb.style.display = d.confirm ? '' : 'none';
      }
    }).catch(function () {});
  }

  /** New / Old / All, the same three the full screen has. */
  function renderInboxTabs(d) {
    var box = document.getElementById('inboxTabs');
    if (!box) return;
    var tabs = [['new', 'New', d.unread], ['old', 'Old', d.old], ['all', 'All', d.total]];
    box.innerHTML = '<div style="display:flex;border:1px solid var(--line);border-radius:5px;' +
      'overflow:hidden">' + tabs.map(function (t, i) {
        var on = INBOX_FILTER === t[0];
        return '<button data-f="' + t[0] + '" style="font:' + (on ? '500' : '400') +
          ' 11px var(--font);color:' + (on ? 'var(--acc)' : 'var(--dim)') +
          ';background:' + (on ? 'var(--chip)' : 'transparent') + ';border:none;padding:5px 11px' +
          (i < 2 ? ';border-right:1px solid var(--line)' : '') + '">' +
          esc(t[1]) + ' <span style="opacity:.7">' + t[2] + '</span></button>';
      }).join('') + '</div>';

    Array.prototype.forEach.call(box.querySelectorAll('button'), function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        INBOX_FILTER = b.dataset.f;
        loadInbox();
      });
    });
  }

  /** Where a message opens, at the shop it came from. Empty when it is about no car or lead. */
  function linkTo(n) {
    var at = n.shop_id ? '&shop=' + n.shop_id : '';
    return n.ro_id ? '/board.html?ro=' + n.ro_id + (n.event_key === 'sms.reply' ? '&texts=1' : '') + at : n.lead_id ? '/crm.html?lead=' + n.lead_id + at : '';
  }

  function loadInbox() {
    var list = document.getElementById('inboxList');
    list.innerHTML = '<div class="inboxempty">Loading…</div>';
    return api('/api/inbox?filter=' + INBOX_FILTER + '&limit=60').then(function (d) {
      var mark = document.getElementById('markAll');
      if (mark) mark.textContent = d.unread ? 'Mark all read' : 'Mark all unread';
      renderInboxTabs(d);

      if (!d.items.length) {
        list.innerHTML = '<div class="inboxempty">' +
          (INBOX_FILTER === 'new' ? 'Nothing new. You are caught up.'
            : INBOX_FILTER === 'old' ? 'Nothing read yet.' : 'Nothing yet.') + '</div>';
        return;
      }
      list.innerHTML = d.items.map(function (n) {
        return '<div class="inboxrow' + (n.read_at ? ' read' : '') + '" data-id="' + n.id +
          '" data-to="' + esc(linkTo(n)) + '">' +
          '<div class="inboxdot"></div>' +
          '<div class="inboxbody"><div class="inboxt">' + esc(n.title) + '</div>' +
          '<div class="inboxb">' + esc(n.body) + '</div>' +
          '<div class="inboxm">' + when(n.created_at) + (n.shop_name ? ' · ' + esc(n.shop_name) : '') + '</div></div>' +
          '<div style="display:flex;flex-direction:column;gap:5px;align-items:flex-end">' +
          '<button class="flip" data-read="' + (n.read_at ? 1 : 0) + '">' +
          (n.read_at ? 'Unread' : 'Read') + '</button>' +
          '<button class="flip del" title="Delete from your list">Delete</button>' +
          '</div></div>';
      }).join('');

      Array.prototype.forEach.call(list.querySelectorAll('.del'), function (b) {
        b.addEventListener('click', function (e) {
          e.stopPropagation();
          var row = b.closest('.inboxrow');
          api('/api/inbox/delete', {
            method: 'POST', body: JSON.stringify({ ids: [row.dataset.id] })
          }).then(loadInbox).then(refreshCount);
        });
      });

      Array.prototype.forEach.call(list.querySelectorAll('.flip:not(.del)'), function (b) {
        b.addEventListener('click', function (e) {
          e.stopPropagation();
          var row = b.closest('.inboxrow');
          api('/api/inbox/' + row.dataset.id + '/read', {
            method: 'POST', body: JSON.stringify({ read: b.dataset.read !== '1' })
          }).then(loadInbox).then(refreshCount);
        });
      });

      Array.prototype.forEach.call(list.querySelectorAll('.inboxrow'), function (row) {
        row.addEventListener('click', function () {
          var to = row.dataset.to;
          api('/api/inbox/' + row.dataset.id + '/read', {
            method: 'POST', body: JSON.stringify({ read: true })
          }).then(function () {
            if (to) location.href = to;
            else { loadInbox(); refreshCount(); }
          });
        });
      });
    });
  }

  return {
    mount: mount, api: api, esc: esc, when: when, wall: wall,
    refreshCount: refreshCount, linkTo: linkTo, announce: announce
  };
})();
