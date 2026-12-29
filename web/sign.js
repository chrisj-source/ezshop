/* The work order a customer signs. Staff fill in the first screen, the customer
   reads and signs the second. Every answer is checked again by the server. */
(function () {
  var api = Shell.api, esc = Shell.esc, P = new URLSearchParams(location.search);
  var RO = Number(P.get('ro')) || 0, LEAD = Number(P.get('lead')) || 0, FROM = P.get('from');
  var D = null, V = {}, BY_HAND = false, inked = false, saving = false, done = false, dirty = false;
  var KEY = Array.prototype.map.call(crypto.getRandomValues(new Uint8Array(16)), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  function $(id) { return document.getElementById(id); }
  var HOME = RO ? '/board.html?ro=' + RO : FROM === 'sales' ? '/sales.html' : (FROM === 'leads' ? '/leads.html' : '/crm.html') + '?lead=' + LEAD;
  $('back').href = $('toFile').href = HOME;

  function show(n) {
    [1, 2, 3].forEach(function (i) { $('s' + i).hidden = i !== n; });
    /* The customer should not land back in the shop's screens. */
    $('back').hidden = n !== 1; $('car').hidden = n !== 1; $('top').hidden = n === 2;
    window.scrollTo(0, 0);
    var h = $('s' + n).querySelector('h1'); if (h) h.focus();
  }
  window.addEventListener('beforeunload', function (e) { if (!done && dirty) { e.preventDefault(); e.returnValue = ''; } });
  if (!RO && !LEAD) { $('car').innerHTML = '<b>Nothing chosen</b><span>Open this from a lead or a file.</span>'; return; }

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
      var r = document.querySelector('input[name=r_' + k + '][value="' + V[k] + '"]'); if (r) r.checked = true;
    });
    $('fields').addEventListener('input', function (e) {
      var k = e.target.dataset.k; if (!k) return;
      V[k] = e.target.value; dirty = true; bad(k, '');
      if (k === 'promises') bad('promised', '');
      if (k === 'vin') vin();
      vis();
    });
    vis(); lock(); if (V.vin) vin();
  }
  function vis() {
    $('ins').hidden = V.pay !== 'insurance'; $('rno').hidden = !V.rental || V.rental === 'None'; $('pt').hidden = V.promised !== 'yes';
  }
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
    need('promises', V.promised === 'yes' && !t('promises'), 'Write what was promised.');
    return out;
  }
  function answers() { var a = {}; Object.keys(V).forEach(function (k) { a[k] = V[k]; }); a.byHand = BY_HAND; return a; }

  $('toCust').addEventListener('click', function () {
    var b = this, out = missing();
    Array.prototype.forEach.call(document.querySelectorAll('.f.bad'), function (w) { bad(w.id.slice(2), ''); });
    out.forEach(function (o) { bad(o[0], o[1]); });
    $('err1').textContent = out.length ? (out.length === 1 ? '1 answer still needs' : out.length + ' answers still need') + ' to be filled in or fixed.' : '';
    if (out.length) return go(out[0][0]);
    b.disabled = true;
    api('/api/work-order/check', { method: 'POST', body: JSON.stringify(answers()) }).then(function () {
      dirty = true; paint(); show(2); sizePad();
    }).catch(function (e) {
      $('err1').textContent = e.message;
      if (e.data && e.data.field) { bad(e.data.field, e.message); go(e.data.field); }
    }).then(function () { b.disabled = false; });
  });
  function go(k) { var w = $('w_' + k); if (!w) return; w.scrollIntoView({ block: 'center' }); var i = $('f_' + k) || w.querySelector('input'); if (i) i.focus({ preventScroll: true }); }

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
      $('staffDone').innerHTML = ['For the shop: saved to ' + esc(D.ref) + '.'].concat((r.sent || []).filter(function (s) { return !s.ok; }).map(function (s) {
        return 'The ' + s.how + ' did not go. ' + esc(s.reason || ''); })).join('<br>');
      $('open').href = '/api/work-orders/' + r.id + '/pdf';
      show(3);
    }).catch(function (e) {
      saving = false; b.disabled = false; b.textContent = 'Sign and finish';
      $('err2').textContent = e.message === 'Failed to fetch' || e.message === 'Load failed' ? 'No connection. Nothing was lost. Press Sign and finish again.' : e.message;
    });
  });

  api('/api/work-order/start?' + (RO ? 'ro=' + RO : 'lead=' + LEAD)).then(function (d) {
    D = d;
    $('who').textContent = d.staff;
    $('car').innerHTML = '<b>' + esc(d.values.name || 'Work order') + '</b><span>' + esc(d.ref) + '</span>';
    if (d.earlier.length) {
      $('earlier').hidden = false;
      $('earlier').textContent = 'Already signed by ' + d.earlier[0].by + ' on ' + new Date(d.earlier[0].at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) + '. This makes a new one. Both are kept.';
    }
    draw(); show(1);
  }).catch(function (e) { $('car').innerHTML = '<b>Work order</b><span>' + esc(e.message) + '</span>'; });
})();
