/* The work order a customer signs. Staff fill in the first screen, the customer
   reads and signs the second. Every answer is checked again by the server. */
(function () {
  var api = Shell.api, esc = Shell.esc, P = new URLSearchParams(location.search);
  var RO = Number(P.get('ro')) || 0, LEAD = Number(P.get('lead')) || 0, FROM = P.get('from'), NEW = P.get('new') === '1';
  var CAP = null, SHOTS = [], SENT = null, WROTE = null;
  var D = null, V = {}, BY_HAND = false, inked = false, saving = false, done = false, dirty = false;
  var KEY = Array.prototype.map.call(crypto.getRandomValues(new Uint8Array(16)), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  function $(id) { return document.getElementById(id); }
  if (NEW) FROM = 'sales';
  var HOME = RO ? '/board.html?ro=' + RO : NEW ? '/board.html' : (FROM === 'leads' ? '/leads.html' : '/crm.html') + '?lead=' + LEAD;
  function home(to) { $('back').href = $('toFile').href = to; }
  home(HOME);

  function show(n) {
    [1, 2, 3].forEach(function (i) { $('s' + i).hidden = i !== n; });
    /* The customer should not land back in the shop's screens. */
    $('back').hidden = n !== 1; $('car').hidden = n !== 1; $('top').hidden = n === 2;
    window.scrollTo(0, 0);
    var h = $('s' + n).querySelector('h1'); if (h) h.focus();
  }
  window.addEventListener('beforeunload', function (e) { if ((!done && dirty) || SENT === 'going') { e.preventDefault(); e.returnValue = ''; } });
  if (!RO && !LEAD && !NEW) { $('car').innerHTML = '<b>Nothing chosen</b><span>Open this from a lead or a file.</span>'; return; }

  /* ------------------------------------------------------- staff's screen */
  function fld(k, label, o) {
    o = o || {};
    return '<div class="f" id="w_' + k + '"><label class="lbl" for="f_' + k + '">' + label + (o.opt ? ' <i>(optional)</i>' : '') + '</label>' +
      (o.area ? '<textarea id="f_' + k + '" data-k="' + k + '" maxlength="1000" aria-describedby="m_' + k + '"></textarea>'
        : '<input id="f_' + k + '" data-k="' + k + '" type="' + (o.type || 'text') + '" autocomplete="off" aria-describedby="m_' + k + '"' + (o.mode ? ' inputmode="' + o.mode + '"' : '') +
          (o.max ? ' maxlength="' + o.max + '"' : '') + (o.caps ? ' autocapitalize="characters" spellcheck="false" style="text-transform:uppercase"' : '') + '>') +
      '<div class="ok" id="o_' + k + '" role="status"></div><div class="m" id="m_' + k + '"></div></div>';
  }
  function chips(k, label, list) {
    return '<div class="f" id="w_' + k + '"><fieldset style="margin:0" aria-describedby="m_' + k + '"><legend class="lbl">' + label + '</legend><div class="ch">' + list.map(function (o) {
      return '<label><input type="radio" name="r_' + k + '" data-k="' + k + '" value="' + o[0] + '"><span>' + o[1] + '</span></label>';
    }).join('') + '</div></fieldset><div class="m" id="m_' + k + '"></div></div>';
  }
  var rent = function (r) { return r === 'Loaner' ? 'Shop rental' : r; };

  function draw() {
    $('fields').innerHTML =
      '<h2 class="part">Customer</h2>' + fld('name', 'First and last name', { max: 160 }) + fld('phone', 'Phone number', { type: 'tel' }) + fld('street', 'Street address', { max: 190 }) +
      '<div class="csz">' + fld('city', 'City', { max: 90 }) + fld('state', 'State', { max: 2, caps: 1 }) + fld('zip', 'ZIP', { max: 10, mode: 'numeric' }) + '</div>' +
      fld('email', 'Email', { opt: 1, type: 'email', max: 190 }) +
      '<h2 class="part">Vehicle</h2>' + fld('vin', 'VIN', { max: 17, caps: 1 }) +
      '<div id="ymm"><div class="row2">' + fld('year', 'Year', { max: 4, mode: 'numeric' }) + fld('make', 'Make', { max: 64 }) + '</div>' + fld('model', 'Model', { max: 96 }) + '</div>' +
      fld('color', 'Color', { max: 64 }) + '<div class="row2">' + fld('miles', 'Mileage', { opt: 1, mode: 'numeric' }) + fld('plate', 'Plate', { opt: 1, max: 16, caps: 1 }) + '</div>' +
      '<h2 class="part">Payment</h2>' + chips('pay', 'Who is paying?', [['insurance', 'Insurance'], ['customer', 'Customer pay']]) +
      '<div id="ins" hidden>' + fld('insurer', 'Insurance company', { opt: 1, max: 190 }) + fld('policy', 'Policy number', { max: 64 }) + fld('claim', 'Claim number', { opt: 1, max: 64 }) +
      fld('deductible', 'Deductible', { opt: 1, mode: 'decimal' }) + fld('due', 'Deductible due', { mode: 'decimal' }) + fld('lossDate', 'Date of loss', { opt: 1, type: 'date' }) + '</div>' +
      '<h2 class="part">Rental</h2>' + chips('rental', 'Rental company', D.rentals.map(function (r) { return [r, rent(r)]; })) +
      '<div id="rno">' + fld('rentalNo', 'Rental number', { opt: 1, max: 64 }) + '</div>' +
      '<div class="row2">' + fld('rentalDay', 'Coverage per day', { opt: 1, mode: 'decimal' }) + fld('rentalMax', 'Coverage maximum', { opt: 1, mode: 'decimal' }) + '</div>' +
      '<h2 class="part">Damage and promises</h2>' + fld('note', 'Damage note', { opt: 1, area: 1 }) +
      chips('promised', 'Was the customer promised anything?', [['yes', 'Yes'], ['none', 'None']]) +
      '<div id="pt" hidden>' + fld('promises', 'What was promised? One on each line.', { area: 1 }) + '</div>' + fld('dateIn', 'Date in', { opt: 1, type: 'date' });

    Object.keys(D.values).forEach(function (k) {
      V[k] = D.values[k];
      var i = $('f_' + k); if (i) i.value = V[k];
      /* Compared, never put in a selector: a note can hold line breaks and quotes. */
      Array.prototype.forEach.call(document.getElementsByName('r_' + k), function (r) { r.checked = r.value === String(V[k]); });
    });
    $('fields').addEventListener('input', function (e) {
      var k = e.target.dataset.k; if (!k) return;
      V[k] = e.target.value; dirty = true; bad(k, '');
      if (k === 'promises') bad('promised', '');
      if (k === 'vin') vin();
      vis();
    });
    vis(); lock(); if (V.vin) vin();
    if (D.drop) { BOOKED = D.drop; DAY = BOOKED.day; TIME = BOOKED.time; }
    if (CAP) more();
  }
  function vis() {
    $('ins').hidden = V.pay !== 'insurance'; $('rno').hidden = !V.rental || V.rental === 'None'; $('pt').hidden = V.promised !== 'yes';
  }
  /* The drop-off, for a new customer or a lead, from the days the shop has room.
     A new customer also gets text updates and photos, which go with the lead. */
  var DAY = '', TIME = '', DRIVE = false, BOOKED = null, TOLD = false, UNSURE = false, MONTH = null;
  function more() {
    var fresh = NEW && !WROTE, t = CAP.texts || {}, tx = $('cUpdates') && $('cUpdates').checked;
    $('more').innerHTML = '<h2 class="part">Drop-off' + (fresh && CAP.rules.drop ? '' : ' <i>(optional)</i>') + '</h2>' +
      '<p class="sub" style="margin-top:8px" id="dropNow"></p><div class="f" id="w_dropDay"><div id="cal"></div><div class="m" id="m_dropDay" role="alert"></div></div>' +
      (fresh ? '<label class="opt" style="margin-top:12px"><input type="checkbox" id="cSelf"' + (DRIVE ? ' checked' : '') + '><span>I will bring it in myself<small>No drop-off spot is used.</small></span></label>' : '') +
      '<div class="f" id="w_dropTime" hidden><label class="lbl" for="f_dropTime">Drop-off time</label><select id="f_dropTime" aria-describedby="m_dropTime"></select><div class="m" id="m_dropTime"></div></div>' +
      (fresh && t.ready ? '<h2 class="part">Text updates</h2><div class="f" id="w_textUpdates" style="margin-top:14px"><label class="opt"><input type="checkbox" id="cUpdates"' + (tx ? ' checked' : '') + '><span>The customer agreed to get texts about this repair' +
        '<small>Read them this: ' + esc(t.wording) + '</small></span></label><div class="m" id="m_textUpdates"></div></div>' : '') +
      (fresh ? '<h2 class="part">Photos</h2><p class="sub" style="margin-top:8px">Optional. The car, or paperwork.</p><div id="shots"></div>' : '');
    if ($('cSelf')) $('cSelf').addEventListener('change', function () { DRIVE = this.checked; if (DRIVE) DAY = ''; dirty = true; bad('dropDay', ''); cal(); });
    $('f_dropTime').addEventListener('change', function () { TIME = this.value; dirty = true; bad('dropTime', ''); now(); });
    cal(); shots();
  }
  function room(d) { return !d.closed && (!(CAP.capacity > 0) || d.open > 0 || (BOOKED && BOOKED.day === d.day)) && (times(d).length > 0 || !!(BOOKED && BOOKED.day === d.day)); }
  /* One month at a time. A day with no room cannot be picked. */
  function cal(focus) {
    var first = CAP.days[0].day.slice(0, 7), last = CAP.days[CAP.days.length - 1].day.slice(0, 7), by = {};
    CAP.days.forEach(function (d) { by[d.day] = d; });
    if (!MONTH) MONTH = (DAY || (CAP.days.filter(room)[0] || CAP.days[0]).day).slice(0, 7);
    var y = Number(MONTH.slice(0, 4)), m = Number(MONTH.slice(5)), lead = new Date(y, m - 1, 1).getDay(), n = new Date(y, m, 0).getDate(), out = '';
    for (var i = 0; i < lead; i++) out += '<span></span>';
    for (var k = 1; k <= n; k++) {
      var key = MONTH + '-' + String(k).padStart(2, '0'), d = by[key], ok = d && room(d);
      var say = !d ? '' : d.closed ? 'Closed' : !ok ? 'Full' : CAP.capacity > 0 ? d.open + ' left' : 'Open';
      if (d && !d.closed && !ok && !times(d).length) say = 'Closed';
      if (BOOKED && BOOKED.day === key) say = 'Booked';
      out += ok ? '<button type="button" data-day="' + key + '" aria-pressed="' + (key === DAY) + '" aria-label="' + esc(d.label) + ', ' + say + '"><b>' + k + '</b><small>' + say + '</small></button>'
        : '<span class="no"' + (d ? '' : ' aria-hidden="true"') + '><b>' + k + '</b><small>' + say + '</small></span>';
    }
    $('cal').innerHTML = '<div class="calh"><button type="button" data-go="-1" aria-label="Earlier month"' + (MONTH <= first ? ' disabled' : '') + '>&larr;</button><b role="status">' +
      new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) + '</b><button type="button" data-go="1" aria-label="Later month"' + (MONTH >= last ? ' disabled' : '') + '>&rarr;</button></div>' +
      '<div class="cal"><i>Sun</i><i>Mon</i><i>Tue</i><i>Wed</i><i>Thu</i><i>Fri</i><i>Sat</i>' + out + '</div>';
    Array.prototype.forEach.call($('cal').querySelectorAll('[data-go]'), function (b) { b.addEventListener('click', function () {
      var x = new Date(y, m - 1 + Number(b.dataset.go), 1); MONTH = x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0'); cal('[data-go="' + b.dataset.go + '"]'); }); });
    Array.prototype.forEach.call($('cal').querySelectorAll('[data-day]'), function (b) { b.addEventListener('click', function () {
      var same = DAY === b.dataset.day;
      /* A booked drop-off can be moved here but not taken away. */
      DAY = same && !BOOKED ? '' : b.dataset.day; DRIVE = false; if ($('cSelf')) $('cSelf').checked = false;
      dirty = true; bad('dropDay', ''); $('err1').textContent = ''; cal('[data-day="' + b.dataset.day + '"]'); }); });
    if (focus) { var f = $('cal').querySelector(focus); if (f && !f.disabled) f.focus(); }
    var ts = DAY ? times(dayOf(DAY)) : [];
    if (BOOKED && BOOKED.day === DAY && ts.indexOf(BOOKED.time) < 0) ts = ts.concat(BOOKED.time).sort();
    if (DAY && ts.indexOf(TIME) < 0) TIME = ts.indexOf('09:00') >= 0 ? '09:00' : ts[0] || '';
    $('w_dropTime').hidden = !DAY;
    $('f_dropTime').innerHTML = ts.map(function (x) { return '<option value="' + x + '"' + (x === TIME ? ' selected' : '') + '>' + clock(x) + '</option>'; }).join('');
    now();
  }
  function moved() { return !!DAY && (!BOOKED || BOOKED.day !== DAY || BOOKED.time !== TIME); }
  function now() {
    $('dropNow').textContent = BOOKED ? 'Booked for ' + dayOf(BOOKED.day).label + ' at ' + clock(BOOKED.time) + '.' + (moved() ? ' It will move to ' + dayOf(DAY).label + ' at ' + clock(TIME) + '.' : ' Pick another day or time to move it.')
      : DAY ? dayOf(DAY).label + ' at ' + clock(TIME) + '. It is booked when you hand over the phone or save.' : 'Pick a day the shop has room.';
    /* The day it is dropped off is the date in on the work order. */
    if (DAY) V.dateIn = DAY; else if (!$('w_dateIn').hidden) V.dateIn = $('f_dateIn').value; else V.dateIn = $('f_dateIn').value = '';
    $('w_dateIn').hidden = !!DAY;
  }
  /** Book the drop-off on a lead, or move the one it has. */
  function book() {
    if (!CAP || !moved()) return Promise.resolve();
    /* The last answer never came back, so ask what is booked before booking again. */
    return (UNSURE ? api('/api/work-order/start?lead=' + LEAD).then(function (d) { BOOKED = d.drop; UNSURE = false; }) : Promise.resolve()).then(function () {
      if (!moved()) { TOLD = true; return; }
      UNSURE = true;
      return api('/api/leads/' + LEAD + '/appointment', { method: 'POST', body: JSON.stringify({ kind: 'drop', startsAt: DAY + ' ' + TIME + ':00', replaces: BOOKED ? BOOKED.id : undefined }) }).then(function (r) {
        UNSURE = false; TOLD = true; BOOKED = { id: r.appointmentId, day: DAY, time: TIME }; more();
      }, function (e) {
        if (!e.data) throw e;
        UNSURE = false; e.data.field = 'dropDay';
        if (e.data.full) e.message = 'That day just filled up. Pick another day.';
        throw e;
      });
    });
  }
  /** What is left may have changed since the page opened. */
  function recount() {
    return api('/api/sales/capacity?days=90').then(function (c) {
      CAP = c; var d = dayOf(DAY); if (DAY && (!d.day || !room(d))) DAY = BOOKED ? BOOKED.day : ''; if (BOOKED && DAY === BOOKED.day) TIME = BOOKED.time; cal();
    }).catch(function () {});
  }
  function dayOf(d) { return CAP.days.filter(function (x) { return x.day === d; })[0] || { label: d }; }
  function clock(t) { var h = Number(t.slice(0, 2)); return ((h % 12) || 12) + ':' + t.slice(3) + (h < 12 ? ' AM' : ' PM'); }
  /* Every half hour the shop is open that day, leaving out times already past. */
  function times(d) {
    var m = function (t) { var p = String(t || '').split(':'); return Number(p[0]) * 60 + Number(p[1] || 0); }, p2 = function (n) { return String(n).padStart(2, '0'); };
    var n = new Date(), today = n.getFullYear() + '-' + p2(n.getMonth() + 1) + '-' + p2(n.getDate()), out = [];
    for (var t = m(d.from || '08:00'); t < m(d.to || '17:00'); t += 30) {
      if (d.day === today && t <= n.getHours() * 60 + n.getMinutes()) continue;
      out.push(p2(Math.floor(t / 60)) + ':' + p2(t % 60));
    }
    return out;
  }
  var getting = 0;
  function shots() {
    var el = $('shots'); if (!el) return;
    el.innerHTML = (SHOTS.length ? '<div class="shots">' + SHOTS.map(function (s, i) {
      return '<div><img src="' + s.url + '" alt="Photo ' + (i + 1) + '"><button type="button" data-rm="' + i + '" aria-label="Remove photo ' + (i + 1) + '"><span aria-hidden="true">&times;</span></button></div>'; }).join('') + '</div>' : '') +
      (getting ? '<p class="sub" role="status">Getting ' + getting + ' photo' + (getting === 1 ? '' : 's') + ' ready…</p>' : '') +
      '<label class="add"><span>' + (SHOTS.length ? 'Add another photo' : 'Add photos') + '</span><input type="file" accept="image/*" multiple></label>';
    el.querySelector('input').addEventListener('change', function (e) {
      var n = e.target.files.length; if (!n) return;
      getting += n; dirty = true;
      Photos.take(e.target.files).then(function (got) { getting -= n; SHOTS = SHOTS.concat(got); shots(); });
      shots();
    });
    Array.prototype.forEach.call(el.querySelectorAll('[data-rm]'), function (b) { b.addEventListener('click', function () { SHOTS.splice(Number(b.dataset.rm), 1); shots(); }); });
  }

  /* The lead first, then its photos one at a time, so a weak signal never costs
     the write-up. From here on this page is that lead's: a reload keeps it. */
  function write() {
    var on = $('cUpdates') && $('cUpdates').checked, name = String(V.name || '').replace(/\s+/g, ' ').trim(), sp = name.lastIndexOf(' '), fd = new FormData();
    var put = { firstName: sp > 0 ? name.slice(0, sp) : name, lastName: sp > 0 ? name.slice(sp + 1) : '', phone: V.phone, email: V.email, address: V.street, city: V.city, addrState: String(V.state || '').toUpperCase(), zip: V.zip,
      vehicleText: [V.year, V.make, V.model].filter(Boolean).join(' '), note: V.note, dropDay: DAY, dropTime: DAY ? TIME : '', selfDeliver: DRIVE ? '1' : '', textUpdates: on ? '1' : '',
      key: KEY, draft: JSON.stringify(answers()) };
    Object.keys(put).forEach(function (k) { if (String(put[k] || '').trim()) fd.append(k, String(put[k]).trim()); });
    return Photos.settled().then(function () {
      if (SHOTS.length) fd.append('photoCount', String(SHOTS.length));
      return fetch('/api/sales/opportunity', { method: 'POST', body: fd });
    }).then(function (r) {
      if (r.status === 401) { var e = new Error('You are signed out. Sign in on another tab, then press it again.'); throw e; }
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || 'The server did not accept it.'); e.data = { field: { address: 'street', drop: 'dropDay' }[j.field] || j.field }; throw e; }
        WROTE = j; LEAD = j.leadId; TOLD = true; if (j.appointmentId) BOOKED = { id: j.appointmentId, day: DAY, time: TIME }; D.ref = 'Lead ' + j.leadNumber;
        history.replaceState(null, '', '/sign.html?lead=' + LEAD + '&from=sales');
        $('car').querySelector('span').textContent = D.ref;
        if (D.leads) home('/crm.html?lead=' + LEAD);
        more(); sendShots(SHOTS);
      });
    });
  }
  function sendShots(list) {
    if (!list.length) return;
    SENT = 'going';
    Photos.send(list, { url: '/api/leads/' + LEAD + '/documents' }).then(function (out) { SENT = out; photoNote(); });
  }
  function photoNote() {
    if ($('s3').hidden) return;
    var n = SENT && SENT !== 'going' ? SENT.failed.length : 0;
    $('photoLine').textContent = SENT === 'going' ? 'Photos are still sending. Keep this page open.' : SENT && !n ? 'Photos sent.' : '';
    $('err3').textContent = n ? n + ' photo' + (n === 1 ? '' : 's') + ' did not upload. ' + (SENT.error || '') : '';
    $('again').hidden = !n;
  }
  $('again').addEventListener('click', function () { sendShots(SENT.failed); photoNote(); });

  function bad(k, msg) {
    var w = $('w_' + k); if (!w) return;
    w.classList.toggle('bad', !!msg); $('m_' + k).textContent = msg || '';
    var i = $('f_' + k); if (i) { if (msg) i.setAttribute('aria-invalid', 'true'); else i.removeAttribute('aria-invalid'); }
  }

  /* The year, make and model come from the VIN. They can be typed only when the
     lookup is down or does not know the car. */
  function lock() { ['year', 'make', 'model'].forEach(function (k) { $('f_' + k).readOnly = !BY_HAND; }); }
  function vinOk(v) {
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(v)) return false;
    var m = '0123456789.ABCDEFGH..JKLMN.P.R..STUVWXYZ', w = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2], s = 0;
    for (var i = 0; i < 17; i++) s += (m.indexOf(v[i]) % 10) * w[i];
    s %= 11; return v[8] === (s === 10 ? 'X' : String(s));
  }
  function vinWrong(v) {
    return !v ? 'Enter the VIN.' : /[IOQ]/.test(v) ? 'A VIN never has the letters I, O or Q.' : v.length < 17 ? 'A VIN has 17 characters. This has ' + v.length + '.'
      : !vinOk(v) ? 'This VIN is not valid. Check it against the car.' : '';
  }
  var turn = 0, looking = false;
  function vin() {
    var me = ++turn, v = V.vin = String(V.vin).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 17), was = [V.year, V.make, V.model];
    if ($('f_vin').value.toUpperCase() !== v) $('f_vin').value = v;
    function put(y, mk, md) { V.year = y; V.make = mk; V.model = md; $('f_year').value = y; $('f_make').value = mk; $('f_model').value = md; ['year', 'make', 'model'].forEach(function (k) { bad(k, ''); }); }
    BY_HAND = false; looking = false; put('', '', ''); lock(); $('o_vin').textContent = '';
    var w = vinWrong(v); bad('vin', w && (v.length >= 17 || /[IOQ]/.test(v)) ? w : ''); if (w) return;
    looking = true; $('o_vin').textContent = 'Looking up the VIN…';
    function hand(why) { BY_HAND = true; lock(); $('o_vin').textContent = 'The VIN is valid. ' + why + ' Type the year, make and model.'; }
    api('/api/vin/' + v).then(function (r) {
      if (me !== turn) return;
      looking = false;
      if (r.year && r.make && r.model) { put(String(r.year), r.make, r.model); $('o_vin').textContent = 'The VIN is valid. Check that the year, make and model match the car.'; return; }
      put(r.year ? String(r.year) : was[0] || '', r.make || was[1] || '', r.model || was[2] || ''); hand('The lookup does not have this car.');
    }).catch(function () { if (me === turn) { looking = false; put(was[0] || '', was[1] || '', was[2] || ''); hand('The lookup is not answering.'); } });
  }

  function missing() {
    var t = function (k) { return String(V[k] || '').trim(); }, money = /^\$?\d[\d,]*(\.\d{1,2})?$/, out = [];
    function need(k, wrong, msg) { if (wrong) out.push([k, msg]); }
    need('name', !/\S+\s+\S+/.test(t('name')), 'Enter a first and last name.');
    need('phone', !/^[2-9]\d{2}[2-9]\d{6}$/.test(t('phone').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '')), 'Enter a 10-digit phone number.');
    need('street', !(/\d/.test(t('street')) && /[A-Za-z]{2}/.test(t('street'))), 'Enter the street number and name.');
    need('city', !/[A-Za-z]{2}/.test(t('city')), 'Enter the city.');
    need('state', !/^[A-Za-z]{2}$/.test(t('state')), 'Two letters.');
    need('zip', !/^\d{5}(-\d{4})?$/.test(t('zip')), 'Enter a 5-digit ZIP.');
    need('email', t('email') && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t('email')), 'This email address is not complete.');
    need('vin', vinWrong(V.vin || ''), vinWrong(V.vin || ''));
    need('vin', looking, 'Wait for the lookup to finish.');
    if (!looking && !vinWrong(V.vin || '')) { need('year', !/^\d{4}$/.test(t('year')), 'Enter the year.'); need('make', !t('make'), 'Enter the make.'); need('model', !t('model'), 'Enter the model.'); }
    need('color', !t('color'), 'Enter the color.');
    need('pay', !t('pay'), 'Pick who is paying.');
    if (V.pay === 'insurance') {
      need('policy', !t('policy'), 'Enter the policy number.');
      need('deductible', t('deductible') && !money.test(t('deductible')), 'Enter the deductible as an amount.');
      need('due', !money.test(t('due')), 'Enter an amount. Enter 0 if nothing is due.');
    }
    need('rental', !t('rental'), 'Pick the rental, or None.');
    need('promised', !t('promised'), 'Pick None, or Yes and write what was promised.');
    if (NEW && !WROTE) need('dropDay', CAP.rules.drop && !DAY && !DRIVE, 'Pick a day, or tick that you will bring it in yourself.');
    need('promises', V.promised === 'yes' && !t('promises'), 'Write what was promised.');
    return out;
  }
  function answers() { var a = {}; Object.keys(V).forEach(function (k) { a[k] = V[k]; }); a.byHand = BY_HAND; return a; }

  /* What a lead needs when nobody signs. The VIN and the rest can wait. */
  var ENOUGH = ['name', 'phone', 'street', 'city', 'state', 'zip', 'email', 'dropDay'];
  function keep() {
    if (NEW && !WROTE) return write();
    if (RO) return Promise.resolve();
    return api('/api/work-order/draft', { method: 'POST', body: JSON.stringify({ lead: LEAD, answers: answers() }) }).then(book);
  }
  function failed(e) {
    $('err1').textContent = e.message === 'Failed to fetch' || e.message === 'Load failed' ? 'No connection. Nothing was lost. Try again.' : e.message;
    if (e.data && e.data.field) {
      var k = e.data.field;
      if (k === 'dropDay' && CAP) return recount().then(function () { bad(k, e.message); go(k); });
      bad(k, e.message); go(k);
    }
  }
  $('later').addEventListener('click', function () {
    var b = this, out = missing().filter(function (o) {
      if (NEW && !CAP.rules.address && ['street', 'city', 'state', 'zip'].indexOf(o[0]) >= 0 && !String(V[o[0]] || '').trim()) return false;
      return ENOUGH.indexOf(o[0]) >= 0; });
    if (!wants(out)) return;
    b.disabled = $('toCust').disabled = true;
    keep().then(function () {
      done = true;
      $('s3').querySelector('h1').textContent = 'Saved, not signed'; $('sentTo').textContent = 'The work order is filled in and waiting. Open the lead when the customer is ready.'; $('handBack').hidden = true;
      finish(); $('open').hidden = true;
    }).catch(failed).then(function () { b.disabled = $('toCust').disabled = false; });
  });
  /* The last screen, for the shop. */
  function finish(more) {
    var lines = ['For the shop: saved to ' + esc(D.ref) + '.'];
    if (TOLD && BOOKED) lines.push('Drop-off booked for ' + esc(dayOf(BOOKED.day).label) + ' at ' + clock(BOOKED.time) + '.');
    if (WROTE && WROTE.textUpdates === 'on') lines.push('Text updates are on.');
    if (WROTE && WROTE.textUpdates === 'stopped') lines.push('Text updates are off. This number replied STOP, and only the customer can undo that by texting START.');
    $('staffDone').innerHTML = lines.concat(more || []).join('<br>') + '<div id="photoLine" role="status"></div>';
    $('another').hidden = FROM !== 'sales';
    show(3); photoNote();
  }
  function wants(out) {
    Array.prototype.forEach.call(document.querySelectorAll('.f.bad'), function (w) { bad(w.id.slice(2), ''); });
    out.forEach(function (o) { bad(o[0], o[1]); });
    $('err1').textContent = out.length ? (out.length === 1 ? '1 answer still needs' : out.length + ' answers still need') + ' to be filled in or fixed.' : '';
    if (out.length) go(out[0][0]);
    return !out.length;
  }

  $('toCust').addEventListener('click', function () {
    var b = this, out = missing();
    if (!wants(out)) return;
    b.disabled = true;
    api('/api/work-order/check', { method: 'POST', body: JSON.stringify(answers()) }).then(keep).then(function () {
      dirty = true; paint(); show(2); sizePad();
    }).catch(failed).then(function () { b.disabled = false; });
  });
  function go(k) { var w = $('w_' + k); if (!w) return; w.scrollIntoView({ block: 'center' }); var i = $('f_' + k) || w.querySelector('input,button:not([disabled])'); if (i) i.focus({ preventScroll: true }); }

  /* --------------------------------------------------- the customer's screen */
  function usd(v) { var n = Number(String(v).replace(/[$,\s]/g, '')); return String(v || '').trim() === '' || isNaN(n) ? '' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function mdy(v) { return v ? v.slice(5, 7) + '/' + v.slice(8, 10) + '/' + v.slice(0, 4) : ''; }
  function tel(v) { var d = String(v).replace(/\D/g, '').slice(-10); return '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6); }
  function paint() {
    var f = D.form, ins = V.pay === 'insurance';
    $('head').innerHTML = (f.logo ? '<img class="logo" src="' + f.logo + '" alt="' + esc(f.name) + '">' : '') + '<h1 tabindex="-1">' + esc(f.title) + '</h1>' +
      '<p class="sub">' + esc(f.name) + '<br>' + esc(f.address).replace(/\n/g, '<br>') + '<br>' + esc(f.phone) + (f.fed ? '<br>Federal ID ' + esc(f.fed) : '') + '</p>';
    var rows = [['Date in', mdy(V.dateIn)], ['Customer', V.name], ['Phone', tel(V.phone)], ['Email', V.email], ['Address', V.street + ', ' + V.city + ', ' + V.state.toUpperCase() + ' ' + V.zip],
      ['VIN', V.vin], ['Vehicle', [V.color, V.year, V.make, V.model].join(' ')], ['Mileage', V.miles], ['Plate', String(V.plate || '').toUpperCase()]]
      .concat(ins ? [['Insurance', V.insurer], ['Policy number', V.policy], ['Claim number', V.claim], ['Deductible', usd(V.deductible)], ['Deductible due', usd(V.due)], ['Date of loss', mdy(V.lossDate)]]
        : [['Payment', 'You are paying. No insurance.']])
      .concat([['Rental', [rent(V.rental), V.rental === 'None' ? '' : V.rentalNo].filter(Boolean).join(' ')], ['Rental, per day', usd(V.rentalDay)], ['Rental, maximum', usd(V.rentalMax)],
        ['Damage note', V.note], ['Promises made to you', V.promised === 'none' ? 'None' : V.promises]]);
    $('kv').innerHTML = rows.filter(function (r) { return String(r[1] || '').trim(); }).map(function (r) { return '<div><dt>' + r[0] + '</dt><dd>' + esc(String(r[1]).trim()) + '</dd></div>'; }).join('');
    var kept = document.querySelector('[data-ini]') ? document.querySelector('[data-ini]').value : '';
    $('terms').innerHTML = f.blocks.map(function (b, i) {
      var t = (b.heading ? '<h2>' + esc(b.heading) + '</h2>' : '') + '<p>' + esc(b.body) + '</p>';
      return b.kind === 'initial' ? '<div class="ini">' + t + '<label class="lbl" for="ini' + i + '">Your initials</label><input type="text" data-ini="1" id="ini' + i + '" maxlength="8" autocomplete="off" value="' + esc(kept) + '"></div>' : t;
    }).join('');
    if (!$('signer').value) $('signer').value = String(V.name).trim();
    $('tPhone').textContent = tel(V.phone); $('tEmail').textContent = V.email;
    $('oText').hidden = !D.canText; $('oEmail').hidden = !String(V.email || '').trim();
    if ($('oText').hidden) $('cText').checked = false;
    if ($('oEmail').hidden) $('cEmail').checked = false;
  }
  $('toStaff').addEventListener('click', function () { show(1); });
  $('cNone').addEventListener('change', function () { if (this.checked) $('cText').checked = $('cEmail').checked = false; });
  ['cText', 'cEmail'].forEach(function (id) { $(id).addEventListener('change', function () { if (this.checked) $('cNone').checked = false; }); });

  /* A transparent PNG, so the server can tell ink from an empty box. */
  var c = $('pad'), x = c.getContext('2d'), down = false;
  function sizePad() {
    var r = c.getBoundingClientRect(); if (!r.width) return;
    var k = Math.min(window.devicePixelRatio || 1, 2);
    c.width = Math.round(r.width * k); c.height = Math.round(r.height * k);
    x.setTransform(k, 0, 0, k, 0, 0); x.lineWidth = 2.4; x.lineCap = x.lineJoin = 'round'; x.strokeStyle = '#1b1f27'; inked = false;
  }
  function pt(e) { var r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  c.addEventListener('pointerdown', function (e) { down = true; c.setPointerCapture(e.pointerId); var p = pt(e); x.beginPath(); x.moveTo(p[0], p[1]); x.lineTo(p[0] + 0.1, p[1] + 0.1); x.stroke(); inked = true; e.preventDefault(); });
  c.addEventListener('pointermove', function (e) { if (!down) return; var p = pt(e); x.lineTo(p[0], p[1]); x.stroke(); });
  c.addEventListener('pointerup', function () { down = false; });
  c.addEventListener('pointercancel', function () { down = false; });
  $('clear').addEventListener('click', function () { x.clearRect(0, 0, c.width, c.height); inked = false; });
  window.addEventListener('resize', function () { if (!inked) sizePad(); });

  $('finish').addEventListener('click', function () {
    if (saving) return;
    var b = this, ini = document.querySelectorAll('[data-ini]'), blank = Array.prototype.filter.call(ini, function (i) { return !i.value.trim(); })[0];
    function stop(msg, el) { $('err2').textContent = msg; if (el) el.focus(); }
    $('err2').textContent = '';
    if (blank) return stop('Add your initials in the blue box.', blank);
    if (ini.length > 1 && Array.prototype.some.call(ini, function (i) { return i.value.trim().toUpperCase() !== ini[0].value.trim().toUpperCase(); })) return stop('The initials are not the same in each box.', ini[0]);
    if (!/\S+\s+\S+/.test($('signer').value.trim())) return stop('Type your first and last name.', $('signer'));
    if (!inked) return stop('Please sign in the box.');
    if (!$('cText').checked && !$('cEmail').checked && !$('cNone').checked) return stop('Pick how you would like your copy.');
    saving = true; b.disabled = true; b.textContent = 'Saving…';
    api('/api/work-order', { method: 'POST', body: JSON.stringify({ ro: RO || undefined, lead: RO ? undefined : LEAD, key: KEY, hash: D.form.hash, answers: answers(),
      initials: ini.length ? ini[0].value : '', signer: $('signer').value, signature: c.toDataURL('image/png'), text: $('cText').checked, email: $('cEmail').checked }) }).then(function (r) {
      done = true;
      var ok = (r.sent || []).filter(function (s) { return s.ok; }).map(function (s) { return s.how === 'text' ? 'text to ' + tel(V.phone) : 'email to ' + V.email; });
      $('sentTo').textContent = ok.length ? 'Your signed copy is on its way by ' + ok.join(' and ') + '.' : 'Your work order is signed.';
      $('open').href = '/api/work-orders/' + r.id + '/pdf';
      finish((r.sent || []).filter(function (s) { return !s.ok; }).map(function (s) { return 'The ' + s.how + ' did not go. ' + esc(s.reason || ''); }));
    }).catch(function (e) {
      saving = false; b.disabled = false; b.textContent = 'Sign and finish';
      $('err2').textContent = e.message === 'Failed to fetch' || e.message === 'Load failed' ? 'No connection. Nothing was lost. Press Sign and finish again.' : e.message;
    });
  });

  Promise.all([api('/api/work-order/start?' + (NEW ? 'new=1' : RO ? 'ro=' + RO : 'lead=' + LEAD)), NEW ? api('/api/sales/capacity?days=90') : RO ? null : api('/api/sales/capacity?days=90').catch(function () { return null; })]).then(function (got) {
    var d = D = got[0]; CAP = d.canBook ? got[1] : null;
    if (NEW && d.leads) home('/crm.html');
    $('later').hidden = !!RO; $('laterNote').hidden = !NEW;
    if (NEW) {
      var needs = ['name', 'phone number'].concat(CAP.rules.address ? ['address'] : [], CAP.rules.drop ? ['drop-off'] : []), end = needs.pop();
      $('laterNote').textContent = 'For a customer who is not ready to sign. It needs the ' + needs.join(', ') + ' and ' + end + '. The rest can be added later.';
    }
    $('who').textContent = d.shop + ' \u00b7 ' + d.staff;
    $('car').innerHTML = '<b>' + esc(d.values.name || (NEW ? 'New customer' : 'Work order')) + '</b><span>' + esc(NEW ? 'Nothing is saved yet' : d.ref) + '</span>';
    if (d.earlier.length) {
      $('earlier').hidden = false;
      $('earlier').textContent = 'Already signed by ' + d.earlier[0].by + ' on ' + new Date(d.earlier[0].at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) + '. This makes a new one. Both are kept.';
    }
    draw(); show(1);
  }).catch(function (e) { $('car').innerHTML = '<b>Work order</b><span>' + esc(e.message) + '</span>'; });
})();
