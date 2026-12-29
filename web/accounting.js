/**
 * Accounting: vendor bills and payments, for one location or all of them.
 *
 * Rows typed and rows from a spreadsheet are the same rows. The server checks
 * them as they change and says what each one will do; nothing is written until
 * Save, and nothing is written while any row has a problem.
 */
(function () {
  var api = Shell.api, esc = Shell.esc;
  var ME, SET, PLACE = 'all', VIEW = '';
  var ROWS = { bills: [], payments: [] }, KEY = { bills: '', payments: '' }, SEQ = 0, TIMER = null, NOTICE = null, ONLYBAD = false;
  var LIST = { q: '', state: '', from: '', to: '' }, PICKED = {}, LISTSEQ = 0;

  function $(id) { return document.getElementById(id); }
  function each(list, fn) { Array.prototype.forEach.call(list, fn); }
  function usd(c) { return (c < 0 ? '-$' : '$') + (Math.abs(Number(c) || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function count(n, one, many) { return n + ' ' + (n === 1 ? one : many || one + 's'); }
  function pad(n) { return String(n).padStart(2, '0'); }
  function today() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function shown(v) { if (!v) return ''; var p = v.split('-'); return Number(p[1]) + '/' + Number(p[2]) + '/' + p[0]; }
  function newKey() { return 'a' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8); }
  /** "$1,234.50", "(12.00)" and "-12" to cents. Null when it is not an amount. */
  function cents(v) {
    var s = String(v == null ? '' : v).trim(), neg = /^\(.*\)$/.test(s) || /^-|-$/.test(s.replace(/\$/g, ''));
    s = s.replace(/[()$,\s-]/g, '');
    return /^(\d+\.?\d*|\.\d+)$/.test(s) ? Math.round(Number(s) * 100) * (neg ? -1 : 1) : null;
  }
  /** Dates as people and spreadsheets write them, month first. */
  function toDay(v) {
    var s = String(v == null ? '' : v).trim(), m, y, mo, d;
    if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else if ((m = s.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4}|\d{2})\b/))) { mo = +m[1]; d = +m[2]; y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; }
    else if (/^[A-Za-z]{3,9}\.? \d{1,2},? \d{4}$/.test(s) || /^\d{1,2}[ -][A-Za-z]{3,9}[ -]\d{4}$/.test(s)) {
      var x = new Date(s.replace(/-/g, ' ')); if (isNaN(x)) return ''; y = x.getFullYear(); mo = x.getMonth() + 1; d = x.getDate();
    } else return '';
    var t = new Date(y, mo - 1, d);
    return t.getMonth() === mo - 1 && t.getDate() === d ? y + '-' + pad(mo) + '-' + pad(d) : '';
  }

  /* ------------------------------------------------------------ chrome */

  function may(cap) { return SET.places.filter(function (p) { return p[cap]; }); }
  function here() { return PLACE === 'all' ? null : SET.places.filter(function (p) { return p.id === PLACE; })[0]; }
  /** The locations rows on this tab can be saved to. */
  function canSave(what) { return may(what === 'bills' ? 'enterBills' : 'recordPayments'); }
  function what() { return VIEW === 'enter-bills' || VIEW === 'bills' ? 'bills' : 'payments'; }
  function entering() { return VIEW.indexOf('enter-') === 0; }

  function chrome() {
    var many = SET.places.length > 1;
    $('places').innerHTML = !many ? '' : [{ id: 'all', name: 'All locations' }].concat(SET.places).map(function (p) {
      return '<button class="place' + (PLACE === p.id ? ' on' : '') + '" aria-pressed="' + (PLACE === p.id) + '" data-p="' + p.id + '">' + esc(p.name) + (p.main ? '<small>main</small>' : '') + '</button>';
    }).join('');
    each($('places').children, function (b) {
      b.addEventListener('click', function () {
        PLACE = b.dataset.p === 'all' ? 'all' : Number(b.dataset.p);
        try { localStorage.setItem('es_acct_place', String(PLACE)); } catch (e) { /* private window */ }
        PICKED = {}; chrome(); draw();
      });
    });
    $('noacc').hidden = !SET.noAccess.length;
    $('noacc').textContent = SET.noAccess.length ? 'Not shown, because your roles there do not include this: ' + SET.noAccess.join(', ') + '.' : '';
    var tabs = [['enter-bills', 'Enter bills', 'enterBills'], ['enter-payments', 'Enter payments', 'recordPayments'], ['bills', 'Bills', 'viewBills'], ['payments', 'Payments received', 'viewPayments']]
      .filter(function (t) { return may(t[2]).length; });
    if (!tabs.some(function (t) { return t[0] === VIEW; })) VIEW = tabs[0][0];
    $('views').innerHTML = tabs.map(function (t) {
      return '<button class="view' + (VIEW === t[0] ? ' sel' : '') + '"' + (VIEW === t[0] ? ' aria-current="true"' : '') + ' data-v="' + t[0] + '">' + t[1] + '</button>';
    }).join('');
    each($('views').children, function (b) {
      b.addEventListener('click', function () { VIEW = b.dataset.v; NOTICE = null; ONLYBAD = false; PICKED = {}; LIST.state = ''; history.replaceState(null, '', '#' + VIEW); chrome(); draw(); });
    });
  }
  function draw() { if (entering()) drawEntry(); else drawList(); }
  function notice() { return NOTICE ? '<div class="notice ' + NOTICE.k + '" role="status">' + esc(NOTICE.t) + '</div>' : ''; }

  /* ------------------------------------------------------------- entry */

  function blank(w, from) {
    var r = { car: '', amount: '', note: '' }, f = from || {};
    if (w === 'bills') return Object.assign(r, { vendor: f.vendor || '', billNo: '', billDate: f.billDate || today(), dueDate: f.dueDate || '', kind: f.kind || 'parts' });
    return Object.assign(r, { method: f.method || 'check', payer: f.payer || 'customer', reference: f.reference || '', receivedAt: f.receivedAt || today() });
  }
  function empty(w, r) { return !r.car.trim() && !r.amount.trim() && !r.note.trim() && !(w === 'bills' && r.billNo.trim()); }
  function live(w) { return ROWS[w].filter(function (r) { return !empty(w, r); }); }

  function field(r, k, label, o) {
    o = o || {};
    return '<div data-l="' + label + '"' + (o.cls ? ' class="' + o.cls + '"' : '') + '>' + (o.opts
      ? '<select data-k="' + k + '" aria-label="' + label + '">' + o.opts.map(function (x) { return '<option value="' + esc(x[0]) + '"' + (String(r[k] == null ? '' : r[k]) === String(x[0]) ? ' selected' : '') + '>' + esc(x[1]) + '</option>'; }).join('') + '</select>'
      : '<input data-k="' + k + '" aria-label="' + label + '" type="' + (o.type || 'text') + '" value="' + esc(r[k] || '') + '" autocomplete="off"' +
        (o.list ? ' list="' + o.list + '"' : '') + (o.max ? ' maxlength="' + o.max + '"' : '') + (o.mode ? ' inputmode="' + o.mode + '"' : '') + (k === 'amount' ? ' class="amt"' : '') + '>') + '</div>';
  }
  function placeOpts(w) { return [['', 'From the car']].concat(canSave(w).map(function (p) { return [p.id, p.name]; })); }
  function boxes(w, r) {
    var loc = field(r, 'placeId', 'Location', { cls: 'loc', opts: placeOpts(w) });
    var carBox = '<div class="carwrap" data-l="Car"><input type="text" data-k="car" aria-label="Car: RO number, VIN, name or vehicle" role="combobox" aria-expanded="false" autocomplete="off" spellcheck="false" placeholder="RO, VIN or name" value="' + esc(r.car) + '"></div>';
    var end = field(r, 'note', 'Note', { max: 255 }) + '<button class="x" data-x aria-label="Remove this row">×</button>';
    return w === 'bills'
      ? carBox + loc + field(r, 'vendor', 'Vendor', { list: 'vendorList', max: 160 }) + field(r, 'billNo', 'Bill number', { max: 48 }) + field(r, 'billDate', 'Bill date', { type: 'date' }) + field(r, 'dueDate', 'Due', { type: 'date' }) +
        field(r, 'kind', 'Type', { opts: [['parts', 'Parts'], ['sublet', 'Sublet'], ['other', 'Other']] }) + field(r, 'amount', 'Amount', { mode: 'decimal' }) + end
      : carBox + loc + field(r, 'amount', 'Amount', { mode: 'decimal' }) + field(r, 'method', 'How it was paid', { opts: SET.methods.map(function (m) { return [m.key, m.label]; }) }) +
        field(r, 'payer', 'Paid by', { opts: [['customer', 'Customer'], ['insurer', 'Insurer']] }) + field(r, 'reference', 'Number', { max: 64 }) + field(r, 'receivedAt', 'Received', { type: 'date' }) + end;
  }
  var HEADS = {
    bills: ['', 'Car', '@Location', 'Vendor', 'Bill number', 'Bill date', 'Due', 'Type', 'Amount', 'Note', ''],
    payments: ['', 'Car', '@Location', 'Amount', 'How it was paid', 'Paid by', 'Number', 'Received', 'Note', '']
  };

  function drawEntry() {
    var w = what(), rows = ROWS[w], ok = canSave(w), h = here();
    if (h && ok.indexOf(h) < 0) {
      $('main').innerHTML = '<p class="hint" style="padding-top:18px">Your roles at ' + esc(h.name) + ' do not let you ' + (w === 'bills' ? 'enter bills' : 'record payments') + ' there.</p>';
      return;
    }
    if (!rows.length) rows.push(blank(w));
    $('main').innerHTML = '<div class="tools"><button class="btn" id="imp">Import from a spreadsheet</button><span class="hint">' +
      (w === 'bills' ? 'Bills from vendors. A parts or sublet bill sets what that work cost on the car.' : 'Money received on a car. One check for several cars is one row for each car, with the same number.') + '</span></div>' + notice() +
      '<div class="' + w + (ok.length < 2 ? ' one' : '') + '" id="grid"><div class="g ghead">' + HEADS[w].map(function (x) { return x[0] === '@' ? '<div class="loc">' + x.slice(1) + '</div>' : '<div>' + x + '</div>'; }).join('') + '</div><div id="rows"></div></div>' +
      '<div class="foot"><button class="btn btn-ghost" id="add">Add a row</button><button class="btn btn-ghost" id="bad" hidden></button><span class="tot" id="tot" style="margin-left:auto"></span><button class="btn btn-solid" id="save">Save</button></div>';
    rows.forEach(function (r) { mountRow(w, r); });
    $('add').addEventListener('click', function () { addRow(w); });
    $('imp').addEventListener('click', function () { openImport(w); });
    $('bad').addEventListener('click', function () { ONLYBAD = !ONLYBAD; rows.forEach(paint); foot(w); });
    $('save').addEventListener('click', function () { save(w); });
    foot(w); later(w, 0);
  }

  function addRow(w, r, after) {
    var rows = ROWS[w]; r = r || blank(w, rows[rows.length - 1]);
    rows.splice(after ? rows.indexOf(after) + 1 : rows.length, 0, r);
    mountRow(w, r, after); renumber(w);
    r.el.querySelector('[data-k=car]').focus();
  }
  function renumber(w) { ROWS[w].forEach(function (r, i) { if (r.el) r.el.querySelector('.n').textContent = i + 1; }); }

  function mountRow(w, r, after) {
    var el = document.createElement('div');
    el.className = 'entry'; r.el = el;
    el.innerHTML = '<div class="g"><div class="n">' + (ROWS[w].indexOf(r) + 1) + '</div>' + boxes(w, r) + '</div><div class="say"></div>';
    if (after && after.el) after.el.after(el); else $('rows').appendChild(el);
    each(el.querySelectorAll('[data-k]'), function (i) {
      i.addEventListener(i.tagName === 'SELECT' || i.type === 'date' ? 'change' : 'input', function () {
        var k = i.dataset.k;
        r[k] = i.value;
        if (k === 'car') { r.roId = null; r.info = null; if (r.byCar) { r.placeId = ''; r.byCar = false; el.querySelector('[data-k=placeId]').value = ''; } suggest(w, r, i); }
        if (k === 'placeId') { r.byCar = false; if (r.roId) r.roId = null; }
        /* What the parts were for goes with the car, the type and the vendor. */
        if (['car', 'placeId', 'kind', 'vendor', 'billNo'].indexOf(k) >= 0) { r.partIds = null; r.open = false; }
        changed(w);
      });
      i.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' || i.tagName === 'SELECT' || el.querySelector('.drop .on')) return;
        e.preventDefault();
        var n = ROWS[w][ROWS[w].indexOf(r) + 1];
        if (n) n.el.querySelector('[data-k=car]').focus(); else if (!empty(w, r)) addRow(w);
      });
      /* A block copied from a spreadsheet goes to the import, not into one box. */
      i.addEventListener('paste', function (e) {
        var t = (e.clipboardData || window.clipboardData).getData('text');
        if (t.indexOf('\t') < 0 || t.trim().indexOf('\n') < 0) return;
        e.preventDefault(); openImport(w, t);
      });
    });
    el.querySelector('[data-k=amount]').addEventListener('blur', function () { var c = cents(this.value); if (c !== null) { this.value = r.amount = (c / 100).toFixed(2); } });
    el.querySelector('[data-x]').addEventListener('click', function () {
      ROWS[w].splice(ROWS[w].indexOf(r), 1); el.remove();
      if (!ROWS[w].length) addRow(w, blank(w)); renumber(w); changed(w);
    });
    paint(r);
  }

  /* the car box */
  var SUG = 0;
  function shut(r) { var d = r.el.querySelector('.drop'); if (d) d.remove(); r.el.querySelector('[data-k=car]').setAttribute('aria-expanded', 'false'); }
  function suggest(w, r, box) {
    var mine = ++SUG, q = box.value.trim();
    if (q.length < 2) return shut(r);
    setTimeout(function () {
      if (mine !== SUG) return;
      var p = r.placeId || PLACE;
      api('/api/accounting/cars?q=' + encodeURIComponent(q) + '&place=' + encodeURIComponent(p)).then(function (d) {
        if (mine !== SUG || document.activeElement !== box) return;
        shut(r);
        var el = document.createElement('div'); el.className = 'drop'; el.setAttribute('role', 'listbox');
        el.innerHTML = d.cars.length ? d.cars.map(function (c, i) {
          return '<button type="button" role="option" data-i="' + i + '">' + esc(c.roNumber) + ' · ' + esc(c.vehicle || 'No vehicle') + (c.closed ? ' · closed' : '') +
            '<small>' + esc([c.customer, SET.places.length > 1 ? c.place : '', w === 'payments' && c.owedCents !== undefined ? usd(c.owedCents) + ' owed' : ''].filter(Boolean).join(' · ')) + '</small></button>';
        }).join('') : '<div>No car found' + (here() ? ' at ' + esc(here().name) : '') + '.</div>';
        box.parentNode.appendChild(el); box.setAttribute('aria-expanded', 'true');
        each(el.querySelectorAll('button'), function (b) { b.addEventListener('mousedown', function (e) { e.preventDefault(); take(w, r, d.cars[b.dataset.i]); }); });
      }).catch(function (e) { if (mine === SUG) { NOTICE = { k: 'err', t: e.message }; } });
    }, 220);
    if (box.dataset.wired) return;
    box.dataset.wired = 1;
    box.addEventListener('blur', function () { SUG++; shut(r); });
    box.addEventListener('keydown', function (e) {
      var d = r.el.querySelector('.drop'); if (!d) return;
      var all = d.querySelectorAll('button'), at = Array.prototype.indexOf.call(all, d.querySelector('.on'));
      if (e.key === 'Escape') { shut(r); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); if (!all.length) return;
        if (at >= 0) all[at].classList.remove('on');
        at = (at + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length; all[at].classList.add('on'); all[at].scrollIntoView({ block: 'nearest' });
      } else if ((e.key === 'Enter' || e.key === 'Tab') && at >= 0) { if (e.key === 'Enter') e.preventDefault(); all[at].dispatchEvent(new MouseEvent('mousedown', { cancelable: true })); }
    });
  }
  function take(w, r, c) {
    SUG++;
    r.roId = c.id; r.placeId = c.placeId; r.byCar = true; r.car = c.roNumber; r.info = c; r.partIds = null;
    r.el.querySelector('[data-k=car]').value = c.roNumber; r.el.querySelector('[data-k=placeId]').value = c.placeId;
    shut(r); changed(w);
  }

  /* the check */
  function payload(w, r) {
    var p = { placeId: r.placeId ? Number(r.placeId) : PLACE === 'all' || r.place ? null : PLACE, place: r.place || null, roId: r.roId || null, car: r.car.trim(), amountCents: cents(r.amount) || 0, note: r.note.trim() };
    if (r.placeId) p.place = null;
    return Object.assign(p, w === 'bills'
      ? { vendor: r.vendor, billNo: r.billNo, billDate: r.billDate, dueDate: r.dueDate || null, kind: r.kind, partIds: r.partIds || null }
      : { method: r.method, payer: r.payer, reference: r.reference, receivedAt: r.receivedAt });
  }
  function changed(w) { KEY[w] = ''; SEQ++; foot(w); later(w, 450); }
  function later(w, ms) { clearTimeout(TIMER); TIMER = setTimeout(function () { check(w); }, ms); }
  function check(w) {
    var list = live(w), mine = ++SEQ;
    ROWS[w].forEach(function (r) { if (list.indexOf(r) < 0) { r.out = null; paint(r); } });
    if (!list.length) return foot(w);
    api('/api/accounting/check', { method: 'POST', body: JSON.stringify({ what: w, place: 'all', rows: list.map(function (r) { return payload(w, r); }) }) })
      .then(function (d) { if (mine === SEQ) apply(w, list, d); })
      .catch(function (e) { if (mine === SEQ && $('tot')) $('tot').textContent = e.message; });
  }
  function apply(w, list, d) { list.forEach(function (r, i) { r.out = d.rows[i]; paint(r); }); foot(w); }

  function paint(r) {
    if (!r.el) return;
    var o = r.out, w = r.vendor === undefined ? 'payments' : 'bills', h = [];
    r.el.className = 'entry' + (o && o.state !== 'ok' ? ' ' + o.state : '');
    r.el.hidden = ONLYBAD && !(o && o.state === 'stop');
    var say = r.el.querySelector('.say');
    if (!o) { say.innerHTML = ''; return; }
    if (o.car) {
      h.push('<b>RO ' + esc(o.car.roNumber) + '</b> ' + esc([o.car.vehicle, o.car.customer, SET.places.length > 1 ? o.car.place : ''].filter(Boolean).join(' · ')) +
        (o.afterCents !== undefined && o.state !== 'stop' ? ' · ' + (w === 'payments' ? 'owed ' : r.kind === 'sublet' ? 'sublet cost ' : 'parts cost ') + usd(o.beforeCents) + ' → <b>' + usd(o.afterCents) + '</b>' : ''));
    }
    o.messages.forEach(function (m) { h.push('<span class="' + (o.state === 'stop' ? 'bad' : 'warn') + '">' + esc(m) + '</span>'); });
    o.choices.forEach(function (c, i) { h.push('<button class="lnk" data-c="' + i + '">RO ' + esc(c.roNumber) + ' · ' + esc([c.vehicle, c.customer, c.place].filter(Boolean).join(' · ')) + '</button>'); });
    if (o.parts && o.parts.length) {
      var word = r.kind === 'sublet' ? 'sublet job' : 'part';
      h.push('This bill covers ' + count(o.partIds.length, word) + '. The car has ' + count(o.parts.length, word) + ' with no bill yet. <button class="lnk" data-parts>' + (r.open ? 'Done' : 'Choose') + '</button>' +
        (r.open ? '<div class="pick">' + (o.parts.length > 1 ? '<label><input type="checkbox" data-all' + (o.partIds.length === o.parts.length ? ' checked' : '') + '><span>All of them</span><span></span></label>' : '') +
          o.parts.map(function (p) { return '<label><input type="checkbox" value="' + p.id + '"' + (o.partIds.indexOf(p.id) >= 0 ? ' checked' : '') + '><span>' + esc(p.what) + (p.vendor ? ' <small>' + esc(p.vendor) + '</small>' : '') + '</span><span>' + usd(p.cents) + (p.typed ? '' : ' <small>list</small>') + '</span></label>'; }).join('') + '</div>' : ''));
    }
    if (w === 'bills' && r.billNo && o.state !== 'stop') h.push('<button class="lnk" data-more>Add another car to this bill</button>');
    say.innerHTML = h.join('<br>');
    each(say.querySelectorAll('[data-c]'), function (b) { b.addEventListener('click', function () { take(w, r, o.choices[b.dataset.c]); }); });
    var pb = say.querySelector('[data-parts]'), more = say.querySelector('[data-more]');
    if (pb) pb.addEventListener('click', function () { r.open = !r.open; paint(r); });
    if (more) more.addEventListener('click', function () { var n = blank(w, r); n.billNo = r.billNo; addRow(w, n, r); });
    each(say.querySelectorAll('.pick input'), function (c) {
      c.addEventListener('change', function () {
        r.partIds = c.hasAttribute('data-all') ? (c.checked ? o.parts.map(function (p) { return p.id; }) : [])
          : Array.prototype.filter.call(say.querySelectorAll('.pick input[value]'), function (x) { return x.checked; }).map(function (x) { return Number(x.value); });
        o.partIds = r.partIds; changed(w);
      });
    });
  }

  function foot(w) {
    if (!$('save') || what() !== w) return;
    var list = live(w), bad = list.filter(function (r) { return r.out && r.out.state === 'stop'; }).length;
    var sum = list.reduce(function (s, r) { return s + (cents(r.amount) || 0); }, 0);
    if (!bad && ONLYBAD) { ONLYBAD = false; ROWS[w].forEach(paint); }
    $('tot').textContent = list.length ? count(list.length, 'row') + ' · ' + usd(sum) : '';
    $('save').disabled = !list.length || !!bad;
    $('bad').hidden = !bad;
    $('bad').textContent = ONLYBAD ? 'Show every row' : count(bad, 'row needs', 'rows need') + ' fixing. Show ' + (bad === 1 ? 'it' : 'them');
  }

  function save(w) {
    var list = live(w); if (!list.length) return;
    clearTimeout(TIMER); SEQ++;
    KEY[w] = KEY[w] || newKey();
    var btn = $('save'); btn.disabled = true; btn.textContent = 'Saving…';
    api('/api/accounting/save', { method: 'POST', body: JSON.stringify({ what: w, place: 'all', key: KEY[w], rows: list.map(function (r) { return payload(w, r); }) }) }).then(function (d) {
      var gone = [];
      d.saved.forEach(function (s) { gone = gone.concat(s.rows.length ? s.rows : list.map(function (_, i) { return i; })); });
      ROWS[w] = ROWS[w].filter(function (r) { var i = list.indexOf(r); return i >= 0 && gone.indexOf(i) < 0; });
      KEY[w] = '';
      NOTICE = { k: d.failed.length || d.warnings.length ? 'err' : 'ok', t: d.saved.map(function (s) { return 'Saved at ' + s.place + ': ' + count(s.entries, w === 'bills' ? 'bill entry' : 'payment', w === 'bills' ? 'bill entries' : 'payments') + ', ' + usd(s.totalCents) + '.'; })
        .concat(d.failed.map(function (f) { return 'Not saved at ' + f.place + ': ' + f.error; }), d.warnings).join('\n') };
      if (w === 'bills') api('/api/accounting').then(function (s) { SET = s; vendors(); }).catch(function () { /* the list refreshes next time */ });
      if (what() === w && entering()) { drawEntry(); $('main').scrollTop = 0; }
    }).catch(function (e) {
      if (what() !== w || !entering()) return;
      btn.textContent = 'Save'; btn.disabled = false;
      if (e.data && e.data.check) return apply(w, list, e.data.check);
      /* Same key on the next press, so an answer that was lost does not save twice. */
      NOTICE = { k: 'err', t: (e.status ? e.message : 'No answer from Easy Shop. Press Save again. Nothing will be saved twice.') };
      var old = $('main').querySelector('.notice'); if (old) old.remove();
      $('grid').insertAdjacentHTML('beforebegin', notice()); Shell.announce(NOTICE.t);
    });
  }

  /* ------------------------------------------------------------ import */

  var FIELDS = {
    bills: [['car', 'Car (RO or VIN)', /^(ro|r\.?o\.?|repair order|car|vin|po|p\.?o\.?|stock|file)\b/i], ['place', 'Location', /location|shop|store|branch/i], ['vendor', 'Vendor', /vendor|supplier|payee|from/i],
      ['billNo', 'Bill number', /(bill|invoice|inv|doc|ref).*(no|num|#|id)|^(bill|invoice|num|ref|reference)$/i], ['dueDate', 'Due date', /due/i], ['billDate', 'Bill date', /date/i], ['kind', 'Type', /type|kind|category/i],
      ['amount', 'Amount', /amount|total|balance|cost|price/i], ['note', 'Note', /note|memo|desc|comment/i]],
    payments: [['car', 'Car (RO or VIN)', /^(ro|r\.?o\.?|repair order|car|vin|stock|file|invoice)\b/i], ['place', 'Location', /location|shop|store|branch/i], ['method', 'How it was paid', /method|type|how/i], ['payer', 'Paid by', /payer|paid by|from/i],
      ['reference', 'Number', /check|cheque|ref|number|num|draft|trans/i], ['receivedAt', 'Received date', /date|received/i], ['amount', 'Amount', /amount|total|paid|payment/i], ['note', 'Note', /note|memo|desc|comment/i]]
  };
  function parse(text) {
    text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    var first = text.split('\n')[0], sep = ['\t', ',', ';'].sort(function (a, b) { return first.split(b).length - first.split(a).length; })[0];
    var out = [], row = [], cell = '', q = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += c; i++; } else q = false; } else cell += c; }
      else if (c === '"' && !cell) q = true;
      else if (c === sep) { row.push(cell.trim()); cell = ''; }
      else if (c === '\n') { row.push(cell.trim()); out.push(row); row = []; cell = ''; }
      else cell += c;
    }
    if (cell || row.length) { row.push(cell.trim()); out.push(row); }
    return out.filter(function (r) { return r.some(Boolean); });
  }
  function guess(w, head) {
    var used = {};
    return head.map(function (h) {
      var f = FIELDS[w].filter(function (x) { return !used[x[0]] && x[2].test(h); })[0];
      if (!f) return ''; used[f[0]] = 1; return f[0];
    });
  }
  function dialog(html, small) {
    $('scrim').innerHTML = '<div class="dlg' + (small ? ' small' : '') + '" role="dialog" aria-modal="true">' + html + '</div>'; $('scrim').hidden = false;
    each($('scrim').querySelectorAll('[data-close]'), function (b) { b.addEventListener('click', shutDialog); });
    var f = $('scrim').querySelector('input,textarea,select,button'); if (f) f.focus();
  }
  function shutDialog() { $('scrim').hidden = true; $('scrim').innerHTML = ''; }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('scrim').hidden) shutDialog(); });

  function openImport(w, text) {
    if (text) return mapImport(w, parse(text));
    dialog('<h2>Import ' + (w === 'bills' ? 'bills' : 'payments') + '</h2><p class="hint">Choose a CSV file, or copy the rows in Excel or Google Sheets and paste them below. In Excel, a CSV is made with File, Save As, CSV.</p>' +
      '<label class="f">CSV file<input type="file" id="iFile" accept=".csv,.txt,.tsv,text/csv,text/plain"></label><label class="f" for="iText">Or paste here</label><textarea id="iText" rows="7" style="margin-top:4px"></textarea>' +
      '<div class="notice err" id="iErr" role="alert" hidden style="margin-top:10px"></div><div class="dfoot"><button class="btn btn-ghost" data-close>Cancel</button><button class="btn btn-solid" id="iNext">Next</button></div>');
    var bad = function (t) { $('iErr').hidden = false; $('iErr').textContent = t; };
    $('iNext').addEventListener('click', function () {
      var f = $('iFile').files[0];
      if (!f && !$('iText').value.trim()) return bad('Choose a file or paste some rows.');
      if (f && /\.(xlsx?|numbers|ods|pdf)$/i.test(f.name)) return bad('That is not a CSV. Open it, choose Save As, and pick CSV. Or copy the rows and paste them here.');
      if (f && f.size > 5e6) return bad('That file is too large.');
      (f ? f.text() : Promise.resolve($('iText').value)).then(function (t) { mapImport(w, parse(t), bad); }).catch(function () { bad('That file could not be read.'); });
    });
  }

  function mapImport(w, data, bad) {
    if (!data.length || data[0].length < 2) { if (bad) bad('No columns were found in that. Check that it is a CSV.'); return; }
    var wide = Math.max.apply(null, data.map(function (r) { return r.length; }));
    /* A first row with no amount in it is the headings. */
    var headed = !data[0].some(function (c) { return cents(c) !== null || toDay(c); }), map = headed ? guess(w, data[0]) : [];
    while (map.length < wide) map.push('');
    var d = blank(w), opts = function (m) { return '<option value="">Leave out</option>' + FIELDS[w].map(function (f) { return '<option value="' + f[0] + '"' + (m === f[0] ? ' selected' : '') + '>' + f[1] + '</option>'; }).join(''); };
    var body = headed ? data.slice(1) : data;
    dialog('<h2>What is in each column?</h2><p class="hint">' + count(body.length, 'row') + ' found. The first few are shown.</p><div class="map"><table><tr>' + map.map(function (m, i) { return '<th><select data-col="' + i + '" aria-label="Column ' + (i + 1) + '">' + opts(m) + '</select></th>'; }).join('') + '</tr>' +
      data.slice(0, 5).map(function (r) { return '<tr>' + map.map(function (_, i) { return '<td>' + esc(r[i] || '') + '</td>'; }).join('') + '</tr>'; }).join('') + '</table></div>' +
      '<label style="display:flex;gap:8px;margin-top:10px;font:400 12px var(--font)"><input type="checkbox" id="iHead"' + (headed ? ' checked' : '') + '>The first row is headings</label>' +
      '<p class="hint" style="margin:14px 0 0">For rows with nothing in that column, use:</p><div class="defs" id="defs">' + (w === 'bills'
        ? field(d, 'vendor', 'Vendor', { list: 'vendorList' }) + field(d, 'billDate', 'Bill date', { type: 'date' }) + field(d, 'kind', 'Type', { opts: [['parts', 'Parts'], ['sublet', 'Sublet'], ['other', 'Other']] })
        : field(d, 'method', 'How it was paid', { opts: SET.methods.map(function (m) { return [m.key, m.label]; }) }) + field(d, 'payer', 'Paid by', { opts: [['customer', 'Customer'], ['insurer', 'Insurer']] }) + field(d, 'reference', 'Number') + field(d, 'receivedAt', 'Received', { type: 'date' })) + '</div>' +
      '<div class="notice err" id="iErr" role="alert" hidden style="margin-top:10px"></div><div class="dfoot"><button class="btn btn-ghost" data-close>Cancel</button><button class="btn btn-solid" id="iGo">Add the rows</button></div>');
    each($('defs').children, function (x) { x.insertAdjacentHTML('afterbegin', '<span style="display:block;font:400 11px var(--font);color:var(--dim);margin:9px 0 4px">' + x.dataset.l + '</span>'); x.lastChild.style.width = '100%'; });
    $('iGo').addEventListener('click', function () {
      var err = function (t) { $('iErr').hidden = false; $('iErr').textContent = t; };
      var cols = {}, twice = false, def = {};
      each($('scrim').querySelectorAll('[data-col]'), function (s) { if (s.value) { twice = twice || cols[s.value] !== undefined; cols[s.value] = Number(s.dataset.col); } });
      each($('defs').querySelectorAll('[data-k]'), function (i) { def[i.dataset.k] = i.value; });
      if (twice) return err('Two columns are set to the same thing.');
      if (cols.amount === undefined) return err('Pick the column with the amount.');
      if (w === 'payments' && cols.car === undefined) return err('Pick the column with the RO number or VIN.');
      if (w === 'bills' && cols.billNo === undefined) return err('Pick the column with the bill number.');
      var add = [], skipped = 0;
      ($('iHead').checked ? data.slice(1) : data).forEach(function (c) {
        var get = function (k) { return cols[k] === undefined ? '' : String(c[cols[k]] || ''); };
        /* A totals line, or a blank one. */
        if (/^(grand |sub ?)?totals?\b/i.test(get('car') || String(c[0] || '')) || !get('car') && (w === 'payments' || !get('billNo'))) { skipped++; return; }
        var r = blank(w), a = cents(get('amount'));
        r.car = get('car').replace(/^ro\s*#?\s*/i, ''); r.place = get('place'); r.note = get('note'); r.amount = a === null ? get('amount') : (a / 100).toFixed(2);
        if (w === 'bills') {
          var k = get('kind'); r.vendor = get('vendor') || def.vendor; r.billNo = get('billNo'); r.dueDate = toDay(get('dueDate'));
          r.billDate = get('billDate') ? toDay(get('billDate')) : def.billDate;
          r.kind = /sublet/i.test(k) ? 'sublet' : /part/i.test(k) ? 'parts' : k ? 'other' : def.kind;
          if (!r.car) r.kind = 'other';
        } else {
          var m = get('method').toLowerCase(); r.reference = get('reference') || def.reference; r.receivedAt = get('receivedAt') ? toDay(get('receivedAt')) : def.receivedAt;
          r.method = /che(ck|que)/.test(m) ? 'check' : /draft|eft|ach|wire/.test(m) ? 'draft' : /write|discount/.test(m) ? 'writeoff' : /card|credit|debit|visa|master|amex/.test(m) ? 'card' : /cash/.test(m) ? 'cash' : def.method;
          r.payer = get('payer') ? (/insur/i.test(get('payer')) ? 'insurer' : 'customer') : def.payer;
        }
        /* A location the person can save to becomes the pick; anything else is left for the check to name. */
        var p = canSave(w).filter(function (x) { return x.name.toLowerCase() === r.place.trim().toLowerCase(); })[0];
        if (p) { r.placeId = p.id; r.place = ''; }
        add.push(r);
      });
      if (!add.length) return err('No rows with an RO number or bill number were found.');
      if (live(w).length + add.length > SET.maxRows) return err('That is more than ' + SET.maxRows + ' rows. Import them in parts.');
      ROWS[w] = live(w).concat(add); KEY[w] = '';
      NOTICE = { k: '', t: count(add.length, 'row') + ' added. Nothing is saved until you press Save.' + (skipped ? ' ' + count(skipped, 'row') + (skipped === 1 ? ' was a total or' : ' were totals or') + ' had no RO number' + (w === 'bills' ? ' or bill number' : '') + ', and ' + (skipped === 1 ? 'was' : 'were') + ' left out.' : '') };
      shutDialog(); drawEntry();
    });
  }

  /* -------------------------------------------------------- what is in */

  function drawList() {
    var w = what(), states = w === 'bills' ? [['', 'Every bill'], ['unpaid', 'Not paid'], ['paid', 'Paid'], ['void', 'Void']] : [['', 'Every payment'], ['void', 'Void']];
    $('main').innerHTML = '<div class="tools"><input type="search" id="lq" aria-label="Search" placeholder="' + (w === 'bills' ? 'Bill number, vendor, RO, VIN or name' : 'RO, VIN, name or check number') + '" value="' + esc(LIST.q) + '" style="width:min(300px,100%)">' +
      '<select id="ls" aria-label="Show">' + states.map(function (s) { return '<option value="' + s[0] + '"' + (LIST.state === s[0] ? ' selected' : '') + '>' + s[1] + '</option>'; }).join('') + '</select>' +
      '<label class="hint">From <input type="date" id="lf" value="' + LIST.from + '"></label><label class="hint">To <input type="date" id="lt" value="' + LIST.to + '"></label>' +
      '<button class="btn sp" id="pay" hidden></button></div>' + notice() + '<div id="list" class="hint">Loading…</div>';
    var t;
    $('lq').addEventListener('input', function () { LIST.q = this.value; clearTimeout(t); t = setTimeout(load, 250); });
    [['ls', 'state'], ['lf', 'from'], ['lt', 'to']].forEach(function (x) { $(x[0]).addEventListener('change', function () { LIST[x[1]] = this.value; load(); }); });
    $('pay').addEventListener('click', payDialog);
    load();
  }
  function load() {
    var w = what(), mine = ++LISTSEQ; PICKED = {}; payBtn();
    api('/api/accounting/entries?what=' + w + '&place=' + PLACE + ['q', 'state', 'from', 'to'].map(function (k) { return '&' + k + '=' + encodeURIComponent(LIST[k]); }).join('')).then(function (d) {
      if (mine !== LISTSEQ || entering() || !$('list')) return;
      var many = SET.places.length > 1 && PLACE === 'all';
      var ro = function (x) { var l = 'RO ' + esc(x.roNumber); return (x.placeId === SET.here ? '<a href="/board.html?ro=' + x.roId + '">' + l + '</a>' : l) + ' <small>' + esc(x.vehicle) + '</small>'; };
      var head = '<div style="padding-bottom:8px">' + count(d.count, w === 'bills' ? 'bill' : 'payment') + ' · ' + usd(d.totalCents) + (d.count > d.rows.length ? ' · the newest ' + d.rows.length + ' are shown. Search or set dates to see others.' : '') + '</div>';
      var act = function (r, i) { return '<td class="r">' + (r.canChange && !r.voided ? '<button class="lnk" data-void="' + i + '">Void</button>' : '') + '</td>'; };
      $('list').innerHTML = !d.rows.length ? 'Nothing found' + (here() ? ' at ' + esc(here().name) : '') + '.' : head + '<table class="in"><thead><tr>' + (w === 'bills'
        ? '<th></th><th>Vendor and bill</th>' + (many ? '<th>Location</th>' : '') + '<th>For</th><th>Dated</th><th>Due</th><th class="r">Amount</th><th>Paid</th><th></th></tr></thead><tbody>' + d.rows.map(function (r, i) {
          var late = !r.paidOn && !r.voided && r.dueDate && r.dueDate < today();
          return '<tr' + (r.voided ? ' class="void"' : '') + '><td>' + (r.canChange && !r.voided ? '<input type="checkbox" data-pick="' + i + '" aria-label="Pick bill ' + esc(r.billNo) + '">' : '') + '</td><td>' + esc(r.vendor) + '<br><small>' + esc(r.billNo) + '</small></td>' + (many ? '<td>' + esc(r.place) + '</td>' : '') +
            '<td class="full">' + r.lines.map(function (l) { return (l.roId ? ro({ placeId: r.placeId, roId: l.roId, roNumber: l.roNumber, vehicle: l.vehicle }) : 'Not for a car') + ' <small>' + esc(l.kind) + (r.lines.length > 1 ? ' ' + usd(l.amountCents) : '') + (l.note ? ' · ' + esc(l.note) : '') + '</small>'; }).join('<br>') + '</td>' +
            '<td>' + shown(r.billDate) + '</td><td>' + shown(r.dueDate) + '</td><td class="r">' + usd(r.totalCents) + '</td><td>' + (r.voided ? '<span class="tag">Void</span> <small>' + esc(r.voidReason) + '</small>'
              : r.paidOn ? '<span class="tag paid">Paid ' + shown(r.paidOn) + '</span><br><small>' + esc([PAID[r.paidMethod], r.paidReference].filter(Boolean).join(' ')) + '</small>' : '<span class="tag ' + (late ? 'late">Past due' : 'un">Not paid') + '</span>') + '</td>' + act(r, i) + '</tr>';
        }).join('')
        : '<th>Car</th>' + (many ? '<th>Location</th>' : '') + '<th>Received</th><th>How</th><th class="r">Amount</th><th>Note</th><th></th></tr></thead><tbody>' + d.rows.map(function (r, i) {
          return '<tr' + (r.voided ? ' class="void"' : '') + '><td class="full">' + ro(r) + '<br><small>' + esc(r.customer || '') + '</small></td>' + (many ? '<td>' + esc(r.place) + '</td>' : '') + '<td>' + shown(r.receivedAt) + '</td><td>' + esc(r.method) + (r.reference ? ' ' + esc(r.reference) : '') + '<br><small>' + (r.payer === 'insurer' ? 'Insurer' : 'Customer') + '</small></td><td class="r">' + usd(r.amountCents) + '</td><td>' +
            (r.voided ? '<span class="tag">Void</span> <small>' + esc(r.voidReason) + '</small>' : '<small>' + esc(r.note || '') + '</small>') + '</td>' + act(r, i) + '</tr>';
        }).join('')) + '</tbody></table>';
      each($('list').querySelectorAll('[data-pick]'), function (c) { c.addEventListener('change', function () { if (c.checked) PICKED[c.dataset.pick] = d.rows[c.dataset.pick]; else delete PICKED[c.dataset.pick]; payBtn(); }); });
      each($('list').querySelectorAll('[data-void]'), function (b) { b.addEventListener('click', function () { voidDialog(w, d.rows[b.dataset.void]); }); });
    }).catch(function (e) { if (mine === LISTSEQ && $('list')) $('list').innerHTML = '<div class="notice err">' + esc(e.message) + '</div>'; });
  }
  var PAID = { check: 'Check', card: 'Card', cash: 'Cash', eft: 'EFT' };
  function picked() { return Object.keys(PICKED).map(function (k) { return PICKED[k]; }); }
  function payBtn() {
    var b = $('pay'); if (!b) return; var l = picked(); b.hidden = !l.length;
    b.textContent = l.length && l.every(function (r) { return r.paidOn; }) ? 'Mark not paid' : 'Mark paid · ' + usd(l.reduce(function (s, r) { return s + (r.paidOn ? 0 : r.totalCents); }, 0));
  }
  function send(url, body, done) {
    var b = $('dGo'); b.disabled = true;
    api(url, { method: 'POST', body: JSON.stringify(body) }).then(function (r) { shutDialog(); NOTICE = { k: 'ok', t: done(r) }; drawList(); })
      .catch(function (e) { b.disabled = false; $('dErr').hidden = false; $('dErr').textContent = e.message; });
  }
  var FOOT = '<div class="notice err" id="dErr" role="alert" hidden style="margin-top:10px"></div><div class="dfoot"><button class="btn btn-ghost" data-close>Cancel</button><button class="btn btn-solid" id="dGo">';
  function payDialog() {
    var l = picked(), undo = l.every(function (r) { return r.paidOn; }), go = undo ? l : l.filter(function (r) { return !r.paidOn; });
    var items = go.map(function (r) { return { placeId: r.placeId, id: r.id }; }), sum = usd(go.reduce(function (s, r) { return s + r.totalCents; }, 0));
    if (undo) {
      dialog('<h2>Mark ' + count(go.length, 'bill') + ' not paid?</h2><p class="hint">The paid date and number come off.</p>' + FOOT + 'Mark not paid</button></div>', true);
      $('dGo').addEventListener('click', function () { send('/api/accounting/bills/pay', { items: items, paidOn: null }, function (r) { return count(r.changed, 'bill') + ' marked not paid.'; }); });
      return;
    }
    dialog('<h2>Mark ' + count(go.length, 'bill') + ' paid</h2><p class="hint">' + sum + '. This records the payment. It does not send any money.</p><label class="f">Paid on<input type="date" id="pOn" value="' + today() + '"></label>' +
      '<label class="f">How it was paid<select id="pHow">' + SET.paidBy.map(function (k) { return '<option value="' + k + '">' + PAID[k] + '</option>'; }).join('') + '</select></label><label class="f">Check or payment number<input type="text" id="pRef" maxlength="64"></label>' + FOOT + 'Mark paid</button></div>', true);
    $('dGo').addEventListener('click', function () {
      if (!$('pOn').value) { $('dErr').hidden = false; $('dErr').textContent = 'A date is required.'; return; }
      send('/api/accounting/bills/pay', { items: items, paidOn: $('pOn').value, method: $('pHow').value, reference: $('pRef').value }, function (r) { return count(r.changed, 'bill') + ' marked paid.'; });
    });
  }
  function voidDialog(w, r) {
    dialog('<h2>Void this ' + (w === 'bills' ? 'bill' : 'payment') + '?</h2><p class="hint">' + esc(w === 'bills' ? r.vendor + ' ' + r.billNo + ', ' + usd(r.totalCents) + '. Its cost comes off the car.' : usd(r.amountCents) + ' on RO ' + r.roNumber + '. It comes off what was paid.') +
      ' The record is kept.</p><label class="f">Why<input type="text" id="vWhy" maxlength="190"></label>' + FOOT + 'Void</button></div>', true);
    $('dGo').addEventListener('click', function () { send('/api/accounting/' + w + '/' + r.id + '/void', { placeId: r.placeId, reason: $('vWhy').value }, function () { return w === 'bills' ? 'Bill voided.' : 'Payment voided.'; }); });
  }

  /* ------------------------------------------------------------- start */

  function vendors() { $('vendorList').innerHTML = SET.vendors.map(function (v) { return '<option value="' + esc(v) + '">'; }).join(''); }
  function unsaved() { return live('bills').length + live('payments').length > 0; }
  Shell.unsaved = unsaved;
  window.addEventListener('beforeunload', function (e) { if (unsaved()) { e.preventDefault(); e.returnValue = ''; } });

  api('/api/me').then(function (me) {
    ME = me; Shell.mount({ active: 'accounting', me: ME });
    return api('/api/accounting');
  }).then(function (s) {
    SET = s;
    var keep; try { keep = localStorage.getItem('es_acct_place'); } catch (e) { /* private window */ }
    PLACE = keep !== 'all' && SET.places.some(function (p) { return p.id === Number(keep); }) ? Number(keep) : 'all';
    VIEW = location.hash.slice(1); vendors(); chrome(); draw();
  }).catch(function (e) { if (e.message !== 'signed out') $('main').innerHTML = '<p class="hint" style="padding-top:18px">' + esc(e.message) + '</p>'; });
})();
