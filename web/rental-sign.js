/* The rental agreement. Staff fill in the first screen, the customer reads and signs
   the second. The card is run on the card machine: only its last 4 digits are asked for. */
(function () {
  var api = Shell.api, esc = Shell.esc, P = new URLSearchParams(location.search);
  var RO = Number(P.get('ro')) || 0, LEAD = Number(P.get('lead')) || 0, FROM = P.get('from'), NEW = P.get('new') === '1';
  var D = null, V = {}, saving = false, done = false, dirty = false;
  function $(id) { return document.getElementById(id); }
  var K = SignKit(V, function (k) { dirty = true; if (k === 'carId') picked(); });
  var fld = K.fld, bad = K.bad, usd = K.usd, pad = K.pad($('pad'));
  function home(to) { $('back').href = $('toFile').href = to; }
  home(FROM === 'rental' || NEW ? '/rental.html' : RO ? '/board.html?ro=' + RO : (FROM === 'leads' ? '/leads.html' : '/crm.html') + '?lead=' + LEAD);

  function show(n) {
    [1, 2, 3].forEach(function (i) { $('s' + i).hidden = i !== n; });
    /* The customer should not land back in the shop's screens. */
    $('back').hidden = n !== 1; $('car').hidden = n !== 1; $('top').hidden = n === 2;
    window.scrollTo(0, 0);
    var h = $('s' + n).querySelector('h1'); if (h) h.focus();
  }
  window.addEventListener('beforeunload', function (e) { if (!done && dirty) { e.preventDefault(); e.returnValue = ''; } });
  if (!RO && !LEAD && !NEW) { $('car').innerHTML = '<b>Nothing chosen</b><span>Open this from the Rental tab, a lead or a file.</span>'; return; }

  /* ------------------------------------------------------- staff's screen */
  function fuel(f) { return f === 'E' ? 'Empty' : f === 'F' ? 'Full' : f; }
  function carOf(id) { return D.cars.filter(function (c) { return String(c.id) === String(id); })[0]; }
  function carName(c) { return [c.carNo, c.vehicle, c.plate].filter(Boolean).join(' \u00b7 '); }
  function draw() {
    $('fields').innerHTML =
      '<h2 class="part">Customer</h2>' + fld('name', 'First and last name', { max: 160 }) + fld('phone', 'Phone number', { type: 'tel' }) + fld('street', 'Street address', { max: 190 }) +
      '<div class="csz">' + fld('city', 'City', { max: 90 }) + fld('state', 'State', { max: 2, caps: 1 }) + fld('zip', 'ZIP', { max: 10, mode: 'numeric' }) + '</div>' +
      fld('email', 'Email', { opt: 1, type: 'email', max: 190 }) +
      '<div class="csz" style="grid-template-columns:1.3fr 2fr">' + fld('dlState', 'License state', { max: 2, caps: 1 }) + fld('dlNumber', 'Driver\u2019s license number', { max: 32, caps: 1 }) + '</div>' +
      '<h2 class="part">Insurance</h2>' + fld('insurer', 'Insurance company', { max: 190 }) + fld('policy', 'Policy number', { max: 64 }) + fld('claim', 'Claim number', { opt: 1, max: 64 }) +
      '<div class="row2">' + fld('deductible', 'Deductible', { opt: 1, mode: 'decimal' }) + fld('lossDate', 'Date of loss', { opt: 1, type: 'date' }) + '</div>' +
      '<div class="row2">' + fld('rentalDay', 'Coverage per day', { opt: 1, mode: 'decimal' }) + fld('rentalMax', 'Coverage maximum', { opt: 1, mode: 'decimal' }) + '</div>' +
      '<h2 class="part">Rental car</h2><div class="f" id="w_carId"><label class="lbl" for="f_carId">Car</label><select id="f_carId" data-k="carId" aria-describedby="o_carId m_carId"></select>' +
      '<div class="sub" id="o_carId" style="margin:6px 0 0" role="status"></div><div class="m" id="m_carId"></div></div>' +
      '<button type="button" class="link" id="addCar" aria-expanded="false" aria-controls="newCar">Add a car that is not listed</button><div class="newcar" id="newCar" hidden>' +
      '<div class="row2">' + fld('nNo', 'Rental number', { max: 32 }) + fld('nPlate', 'Plate', { max: 16, caps: 1 }) + '</div>' + fld('nVehicle', 'Year, make, model and color', { opt: 1, max: 120 }) +
      fld('nVin', 'VIN', { opt: 1, max: 17, caps: 1 }) + '<div class="err" id="errCar" role="alert"></div><button type="button" class="btn ghost" id="saveCar" style="margin-top:16px">Add this car</button></div>' +
      '<div class="row2">' + fld('outOn', 'Check out date', { type: 'date' }) + fld('dueOn', 'Expected back', { opt: 1, type: 'date' }) + '</div>' +
      fld('miles', 'Odometer', { mode: 'numeric' }) + '<div class="fuelch">' + K.chips('fuel', 'Fuel reading', D.fuel.map(function (f) { return [f, fuel(f)]; })) + '</div>' +
      fld('note', 'Vehicle intake notes', { opt: 1, area: 1 }) +
      '<h2 class="part">Card</h2><p class="sub" style="margin-top:8px">Run the card on the card machine. Only the last 4 digits are saved here.</p>' + K.chips('card', 'Kind of card', D.cards.map(function (c) { return [c, c]; })) +
      fld('cardName', 'Name on the card', { max: 120 }) + '<div class="csz" style="grid-template-columns:1fr 1fr 1fr">' + fld('cardLast4', 'Last 4 digits', { max: 4, mode: 'numeric' }) +
      fld('cardExp', 'Expires', { max: 7 }) + fld('cardZip', 'Card ZIP', { max: 10, mode: 'numeric' }) + '</div>' +
      fld('payingFor', 'If paying on behalf of someone else, their name', { opt: 1, max: 120 }) +
      '<div class="row2">' + fld('deposit', 'Security deposit', { opt: 1, mode: 'decimal' }) + fld('fees', 'Rental fees', { opt: 1, mode: 'decimal' }) + '</div>';
    $('f_cardExp').placeholder = 'MM/YY';
    options(); K.fill($('fields'), D.values);
    $('addCar').addEventListener('click', function () { var n = $('newCar'); n.hidden = !n.hidden; this.setAttribute('aria-expanded', String(!n.hidden)); if (!n.hidden) $('f_nNo').focus(); });
    $('saveCar').addEventListener('click', addCar);
    K.scan('nVin');
    if (!D.cars.length) $('addCar').click();
  }
  function options() {
    $('f_carId').innerHTML = '<option value="">' + (D.cars.length ? 'Pick a car' : 'No cars on the list yet') + '</option>' + D.cars.map(function (c) {
      return '<option value="' + c.id + '"' + (c.outId ? ' disabled' : '') + '>' + esc(carName(c)) + (c.outId ? ' (out)' : '') + '</option>'; }).join('');
  }
  function picked() {
    var c = carOf(V.carId); if (!c) { $('o_carId').textContent = ''; return; }
    $('o_carId').textContent = ['Plate ' + c.plate, c.vin ? 'VIN ' + c.vin : 'No VIN on the list'].join(', ');
    /* What it read last time, to be corrected if it has moved. */
    V.miles = c.miles == null ? '' : String(c.miles); $('f_miles').value = V.miles; bad('miles', '');
    V.fuel = c.fuel || ''; Array.prototype.forEach.call(document.getElementsByName('r_fuel'), function (r) { r.checked = r.value === V.fuel; }); bad('fuel', '');
  }
  function addCar() {
    var b = this; b.disabled = true; $('errCar').textContent = '';
    ['nNo', 'nPlate', 'nVin'].forEach(function (k) { bad(k, ''); });
    api('/api/rental-cars', { method: 'POST', body: JSON.stringify({ carNo: V.nNo, vehicle: V.nVehicle, plate: V.nPlate, vin: V.nVin }) }).then(function (r) {
      D.cars.push(r.car); options(); V.carId = String(r.car.id); $('f_carId').value = V.carId; bad('carId', ''); picked();
      ['nNo', 'nPlate', 'nVehicle', 'nVin'].forEach(function (k) { V[k] = $('f_' + k).value = ''; });
      $('newCar').hidden = true; $('addCar').setAttribute('aria-expanded', 'false'); $('f_carId').focus();
    }).catch(function (e) {
      var k = { carNo: 'nNo', plate: 'nPlate', vin: 'nVin' }[(e.data || {}).field];
      if (k) { bad(k, e.message); K.go(k); } else $('errCar').textContent = K.offline(e, 'Try again.');
    }).then(function () { b.disabled = false; });
  }

  function missing() {
    var t = function (k) { return String(V[k] || '').trim(); }, out = [];
    function need(k, wrong, msg) { if (wrong) out.push([k, msg]); }
    need('name', !/\S+\s+\S+/.test(t('name')), 'Enter a first and last name.');
    need('phone', !/^[2-9]\d{2}[2-9]\d{6}$/.test(t('phone').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '')), 'Enter a 10-digit phone number.');
    need('street', !(/\d/.test(t('street')) && /[A-Za-z]{2}/.test(t('street'))), 'Enter the street number and name.');
    need('city', !/[A-Za-z]{2}/.test(t('city')), 'Enter the city.');
    need('state', !/^[A-Za-z]{2}$/.test(t('state')), 'Two letters.');
    need('zip', !/^\d{5}(-\d{4})?$/.test(t('zip')), 'Enter a 5-digit ZIP.');
    need('email', t('email') && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t('email')), 'This email address is not complete.');
    need('dlState', !/^[A-Za-z]{2}$/.test(t('dlState')), 'Two letters.');
    need('dlNumber', !/\d/.test(t('dlNumber')) || t('dlNumber').length < 4, 'Enter the driver\u2019s license number.');
    need('insurer', !t('insurer'), 'Enter the insurance company.');
    need('policy', !t('policy'), 'Enter the policy number.');
    ['deductible', 'rentalDay', 'rentalMax'].forEach(money);
    need('carId', !t('carId'), 'Pick the rental car.');
    need('outOn', !t('outOn'), 'Enter the check out date.');
    need('dueOn', t('dueOn') && t('dueOn') < t('outOn'), 'The expected return cannot be before the check out date.');
    need('miles', !/^[\d,]+$/.test(t('miles')), 'Enter the odometer reading.');
    need('fuel', !t('fuel'), 'Pick the fuel level.');
    need('card', !t('card'), 'Pick the kind of card.');
    need('cardName', !/[A-Za-z]{2}/.test(t('cardName')), 'Enter the name on the card.');
    need('cardLast4', !/^\d{4}$/.test(t('cardLast4')), 'Enter only the last 4 digits.');
    need('cardExp', !/^(0?[1-9]|1[0-2])\s*[\/-]?\s*(20)?\d{2}$/.test(t('cardExp')), 'Like 04/28.');
    need('cardZip', !/^\d{5}(-\d{4})?$/.test(t('cardZip')), 'Enter a 5-digit ZIP.');
    ['deposit', 'fees'].forEach(money);
    function money(k) { need(k, t(k) && !/^\$?\d[\d,]*(\.\d{1,2})?$/.test(t(k)), 'Enter an amount.'); }
    return out;
  }
  $('toCust').addEventListener('click', function () {
    var b = this;
    if (!K.clear(missing(), $('err1'))) return;
    b.disabled = true;
    api('/api/rental/check', { method: 'POST', body: JSON.stringify(V) }).then(function () { dirty = true; paint(); show(2); pad.size(); }).catch(function (e) {
      $('err1').textContent = K.offline(e, 'Try again.');
      if (e.data && e.data.field) { bad(e.data.field, e.message); K.go(e.data.field); }
    }).then(function () { b.disabled = false; });
  });

  /* --------------------------------------------------- the customer's screen */
  function paint() {
    var c = carOf(V.carId), cover = [V.rentalDay && usd(V.rentalDay) + ' a day', V.rentalMax && usd(V.rentalMax) + ' maximum'].filter(Boolean).join(', ');
    $('head').innerHTML = K.head(D.form);
    $('kv').innerHTML = K.rows([['Customer', V.name], ['Phone', K.tel(V.phone)], ['Email', V.email], ['Address', V.street + ', ' + V.city + ', ' + V.state.toUpperCase() + ' ' + V.zip],
      ['Driver\u2019s license', V.dlState.toUpperCase() + ' ' + V.dlNumber.toUpperCase()], ['Insurance', V.insurer], ['Policy number', V.policy], ['Claim number', V.claim], ['Deductible', usd(V.deductible)],
      ['Date of loss', K.mdy(V.lossDate)], ['Rental coverage', cover], ['Rental number', c.carNo], ['Rental car', c.vehicle], ['Plate', c.plate], ['VIN', c.vin],
      ['Check out date', K.mdy(V.outOn)], ['Expected back', K.mdy(V.dueOn)], ['Fuel reading', fuel(V.fuel)], ['Odometer', V.miles], ['Vehicle notes', V.note],
      ['Card', V.card + ' ending in ' + V.cardLast4 + ', expires ' + V.cardExp], ['Name on the card', V.cardName], ['Card ZIP', V.cardZip], ['Paying on behalf of', V.payingFor],
      ['Security deposit', usd(V.deposit)], ['Rental fees', usd(V.fees)]]);
    $('terms').innerHTML = K.terms(D.form.blocks, K.kept());
    if (!$('signer').value) $('signer').value = String(V.name).trim();
    K.copies(V.phone, V.email, D.canText);
  }
  $('toStaff').addEventListener('click', function () { show(1); });

  $('finish').addEventListener('click', function () {
    if (saving) return;
    var b = this, wrong = K.unsigned(pad);
    $('err2').textContent = wrong ? wrong[0] : '';
    if (wrong) { if (wrong[1]) wrong[1].focus(); return; }
    saving = true; b.disabled = true; b.textContent = 'Saving…';
    api('/api/rental', { method: 'POST', body: JSON.stringify({ ro: RO || undefined, lead: RO || !LEAD ? undefined : LEAD, new: !RO && !LEAD, key: K.key, hash: D.form.hash, answers: V,
      initials: K.initials(), signer: $('signer').value, signature: pad.png(), text: $('cText').checked, email: $('cEmail').checked }) }).then(function (r) {
      done = true;
      var ok = (r.sent || []).filter(function (s) { return s.ok; }).map(function (s) { return s.how === 'text' ? 'text to ' + K.tel(V.phone) : 'email to ' + V.email; });
      $('sentTo').textContent = ok.length ? 'Your signed copy is on its way by ' + ok.join(' and ') + '.' : 'Your rental agreement is signed.';
      $('open').href = '/api/rentals/' + r.id + '/pdf';
      $('staffDone').innerHTML = ['For the shop: rental ' + esc(carOf(V.carId).carNo) + ' is out. ' + (RO || LEAD ? 'Saved to ' + esc(D.ref) + ' and the Rental tab.' : 'Saved to the Rental tab.')]
        .concat((r.sent || []).filter(function (s) { return !s.ok; }).map(function (s) { return 'The ' + s.how + ' did not go. ' + esc(s.reason || ''); })).join('<br>');
      $('another').hidden = FROM !== 'sales'; $('toRental').hidden = FROM === 'rental' || NEW;
      show(3);
    }).catch(function (e) {
      saving = false; b.disabled = false; b.textContent = 'Sign and finish';
      $('err2').textContent = K.offline(e, 'Press Sign and finish again.');
    });
  });

  api('/api/rental/start?' + (RO ? 'ro=' + RO : LEAD ? 'lead=' + LEAD : 'new=1')).then(function (d) {
    D = d;
    if (FROM === 'sales' && !RO) home(d.leads ? '/crm.html?lead=' + LEAD : '/board.html');
    $('who').textContent = d.shop + ' \u00b7 ' + d.staff;
    $('car').innerHTML = '<b>' + esc(d.values.name || 'Rental agreement') + '</b><span>' + esc(d.ref) + '</span>';
    draw(); show(1);
  }).catch(function (e) { $('car').innerHTML = '<b>Rental agreement</b><span>' + esc(e.message) + '</span>'; });
})();
