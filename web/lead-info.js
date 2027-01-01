/* A lead's information and the form that corrects it, and the box that tags
   somebody to follow up. Used by both lead screens; the box is on the work order too.

   LeadInfo.rows(d)                               [label, value] pairs to show
   LeadInfo.mount(btn, box, d, api, done, sources)  the Edit information button and its form
   LeadInfo.vin(input, host, onCar)               a scan button under a VIN, and the lookup
   LeadInfo.tagBox(api)                           { mount(el, people), count(), send(leadId) } */
window.LeadInfo = (function () {
  var CSS = '.li-b{font:500 11px var(--font);color:var(--acc);background:transparent;border:1px solid var(--line);border-radius:4px;padding:5px 10px;min-height:0;cursor:pointer;white-space:nowrap}' +
    '.li-f{display:flex;flex-direction:column;gap:10px;padding:14px;margin:8px 0;background:var(--bg);border:1px solid var(--line);border-radius:6px;font:400 12px var(--font);min-width:0}' +
    '.li-g{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.li-g .w{grid-column:1/-1}.li-z{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) minmax(0,1.4fr);gap:10px}' +
    '.li-l{min-width:0;display:flex;flex-direction:column;gap:5px;font:400 11px var(--font);color:var(--muted)}' +
    '.li-l input,.li-l select,.li-l textarea{width:100%;min-width:0;box-sizing:border-box;background:var(--surf);border:1px solid var(--line);border-radius:4px;color:var(--text);font:400 13px var(--font);padding:8px 9px}' +
    '.li-l textarea{resize:vertical}.li-l.bad input,.li-l.bad select{border-color:var(--stopped)}.li-h{font:600 12.5px var(--font);color:var(--text);padding-top:6px}' +
    '.li-m{color:var(--muted);line-height:1.45}.li-m a{color:var(--acc)}.li-e{color:var(--stopped)}.li-e:empty,.li-v:empty{display:none}.li-v{font:400 11.5px/1.45 var(--font);color:var(--muted)}' +
    '.li-c{display:flex;gap:8px;align-items:flex-start;line-height:1.45;color:var(--text);cursor:pointer}.li-c input{margin:2px 0 0;flex:none}' +
    '.li-s{font:500 12px var(--font);color:var(--bg);background:var(--acc);border:1px solid var(--acc);border-radius:4px;padding:8px 16px;cursor:pointer}.li-s[disabled]{opacity:.6}' +
    '.li-f [hidden]{display:none!important}' +
    '@media (max-width:760px){.li-b,.li-s{min-height:44px}.li-l input,.li-l select,.li-l textarea{font-size:16px;min-height:44px}}';
  function css() { if (!document.getElementById('liCss')) { var s = document.createElement('style'); s.id = 'liCss'; s.textContent = CSS; document.head.appendChild(s); } }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }
  function mdy(v) { return v ? v.slice(5, 7) + '/' + v.slice(8, 10) + '/' + v.slice(0, 4) : ''; }
  function money(v) { var n = Number(String(v || '').replace(/[$,\s]/g, '')); return v && !isNaN(n) ? '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : ''; }

  function booked(d) { return (d.appointments || []).some(function (a) { return a.kind === 'drop' && !a.cancelled_at; }); }
  function tbd(d) { return !!Number(d.lead.drop_tbd) && !d.lead.ro_id && !booked(d); }

  function rows(d) {
    var l = d.lead, i = d.info || {}, st = [l.addr_state, l.zip].filter(Boolean).join(' ');
    var out = [['Address', [l.address, [l.city, st].filter(Boolean).join(', ')].filter(Boolean).join(', ')]];
    /* With a file, the vehicle and the claim are on the file and may have been corrected there. */
    if (!l.ro_id) out = out.concat([['VIN', i.vin], ['Color', i.color], ['Plate', i.plate], ['Mileage', i.miles], ['Pays', l.payer === 'insurance' ? 'Insurance' : ''], ['Insurance', i.insurer], ['Policy', i.policy], ['Claim', i.claim],
      ['Loss date', mdy(i.lossDate)], ['Deductible', money(i.deductible)], ['Drop-off', tbd(d) ? 'Date not set yet (TBD)' : '']]);
    return out.filter(function (r) { return r[1]; });
  }

  /* ------------------------------------------------------------- the VIN */
  function vinOk(v) {
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(v)) return false;
    var m = '0123456789.ABCDEFGH..JKLMN.P.R..STUVWXYZ', w = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2], s = 0;
    for (var i = 0; i < 17; i++) s += (m.indexOf(v[i]) % 10) * w[i];
    s %= 11; return v[8] === (s === 10 ? 'X' : String(s));
  }
  /* Draws the scan button and what the lookup said into `host`. `onCar` gets
     { vin, year, make, model } once a whole, valid VIN is in the box. */
  function vin(input, host, onCar) {
    css();
    host.innerHTML = '<div></div><div class="li-v" role="status"></div>';
    var say = host.lastChild, turn = 0;
    function look() {
      var me = ++turn, v = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 17);
      if (input.value !== v) input.value = v;
      say.textContent = '';
      if (!v) return;
      if (v.length < 17) return;
      if (!vinOk(v)) { say.textContent = 'This VIN is not valid. Check it against the car.'; return; }
      say.textContent = 'Looking up the VIN\u2026';
      Shell.api('/api/vin/' + v).then(function (r) {
        if (me !== turn || !document.contains(input)) return;
        var car = [r.year, r.make, r.model].filter(Boolean).join(' ');
        say.textContent = car ? 'The VIN is valid: ' + car + '.' : 'The VIN is valid. The lookup does not have this car.';
        if (onCar) onCar({ vin: v, year: r.year ? String(r.year) : '', make: r.make || '', model: r.model || '' });
      }).catch(function () { if (me === turn) say.textContent = 'The VIN is valid. The lookup is not answering, so type the vehicle.'; });
    }
    input.addEventListener('input', look);
    if (window.VinScan) VinScan.button(host.firstChild, { ghost: 'li-b', solid: 'li-s', onVin: function (v) { input.value = v; input.dispatchEvent(new Event('input', { bubbles: true })); } });
  }

  /* ------------------------------------------------------------ the form */
  function fld(k, label, v, o) {
    o = o || {};
    var at = ' name="' + k + '"' + (o.max ? ' maxlength="' + o.max + '"' : '') + (o.mode ? ' inputmode="' + o.mode + '"' : '') + (o.off ? ' disabled' : '') + (o.up ? ' style="text-transform:uppercase"' : '');
    return '<label class="li-l' + (o.wide ? ' w' : '') + '">' + label + (o.area ? '<textarea rows="3"' + at + '>' + esc(v) + '</textarea>'
      : o.list ? '<select' + at + '>' + o.list.map(function (x) { return '<option value="' + esc(x[0]) + '"' + (x[0] === String(v || '') ? ' selected' : '') + '>' + esc(x[1]) + '</option>'; }).join('') + '</select>'
      : '<input type="' + (o.type || 'text') + '" autocomplete="off"' + at + ' value="' + esc(v) + '">') + '</label>';
  }
  function where(e) {
    if (!e.roNumber) return 'The name, phone and vehicle also change on their appointments.';
    if (e.account) return 'RO ' + e.roNumber + ' is on the account ' + e.account + ', which is not changed from here.';
    return 'The name also changes on RO ' + e.roNumber + ', the client record and their appointments.' + (e.files > 1 ? ' This client has ' + e.files + ' files, and all of them will show the new name.' : '');
  }

  function mount(btn, box, d, api, done, sources) {
    if (!btn || !box || !d.mayEdit) return;
    css();
    btn.innerHTML = '<button type="button" class="li-b">Edit information</button>';
    btn.firstChild.addEventListener('click', function () {
      if (box.innerHTML) { stop(); box.innerHTML = ''; return; }
      draw();
    });
    function stop() { if (window.VinScan) VinScan.stop(); }

    function draw() {
      var l = d.lead, i = d.info || {}, e = d.nameEdit || {}, file = l.ro_id, see = d.mayContact;
      var src = (sources || []).slice(); if (l.source && src.indexOf(l.source) < 0) src.unshift(l.source);
      var h = '<form class="li-f" novalidate><div class="li-h" style="padding-top:0">Customer</div><div class="li-g">' +
        fld('firstName', 'First name', l.first_name, { max: 80, off: !e.can || !see }) + fld('lastName', 'Last name', l.last_name, { max: 80, off: !e.can || !see }) + '</div>';
      if (!e.can && e.why) h += '<div class="li-m">' + esc(e.why) + '</div>';
      if (see) h += '<div class="li-g">' + fld('phone', 'Phone', l.phone, { type: 'tel', max: 32 }) + fld('email', 'Email', l.email, { type: 'email', max: 190 }) + fld('street', 'Street address', l.address, { max: 190, wide: 1 }) + '</div>' +
        '<div class="li-z">' + fld('city', 'City', l.city, { max: 90 }) + fld('state', 'State', l.addr_state, { max: 2, up: 1 }) + fld('zip', 'ZIP', l.zip, { max: 10, mode: 'numeric' }) + '</div>';
      else h += '<div class="li-m">Your role does not show this customer\u2019s contact details.</div>';
      h += '<div class="li-m">' + esc(where(e)) + '</div>';
      if (file) h += '<div class="li-h">Vehicle and claim</div><div class="li-m">These are on <a href="/board.html?ro=' + Number(file) + '">RO ' + esc(l.ro_number || e.roNumber) + '</a> now. Change them there.</div>';
      else {
        h += '<div class="li-h">Vehicle</div><div class="li-g">' + fld('vin', 'VIN', i.vin, { max: 17, up: 1, wide: 1 }) + '<div class="w" data-vin></div>' + fld('vehicle', 'Year, make and model', l.vehicle_text, { max: 160, wide: 1 }) +
          fld('color', 'Color', i.color, { max: 64 }) + fld('plate', 'Plate', i.plate, { max: 16, up: 1 }) + fld('miles', 'Mileage', i.miles, { max: 12, mode: 'numeric' }) + '</div>' +
          '<div class="li-h">Payment and claim</div><div class="li-g">' + fld('payer', 'Who pays', l.payer, { list: [['cash', 'Customer pay'], ['insurance', 'Insurance']], wide: 1 }) + '</div>' +
          '<div class="li-g" data-ins>' + fld('insurer', 'Insurance company', i.insurer, { max: 190, wide: 1 }) + (see ? fld('policy', 'Policy number', i.policy, { max: 64 }) + fld('claim', 'Claim number', i.claim, { max: 64 }) : '') +
          fld('lossDate', 'Date of loss', i.lossDate, { type: 'date' }) + fld('deductible', 'Deductible', i.deductible, { mode: 'decimal', max: 20 }) + '</div>';
      }
      h += '<div class="li-h">Other</div><div class="li-g">' + fld('source', 'Where the lead came from', l.source, { list: src.map(function (s) { return [s, s === 'web_form' ? 'website form' : s]; }), wide: 1 }) + fld('note', 'Damage note', l.damage_note, { area: 1, max: 2000, wide: 1 }) + '</div>';
      if (!file && !booked(d)) h += '<label class="li-c"><input type="checkbox" name="dropTbd"' + (Number(l.drop_tbd) ? ' checked' : '') + '><span>Drop-off date is not set yet (TBD)</span></label>';
      box.innerHTML = h + '<div class="li-e" role="alert"></div><div style="display:flex;gap:8px;align-items:center"><button type="submit" class="li-s">Save</button><button type="button" class="li-b" data-x>Cancel</button></div></form>';

      var f = box.firstChild, err = f.querySelector('.li-e'), save = f.querySelector('.li-s'), car = null, was = {};
      function read(el) { return el.type === 'checkbox' ? el.checked : el.value.trim(); }
      Array.prototype.forEach.call(f.elements, function (el) { if (el.name) was[el.name] = read(el); });
      function pays() { var b = f.querySelector('[data-ins]'); if (b) b.hidden = f.elements.payer.value !== 'insurance'; }
      pays();
      if (f.elements.payer) f.elements.payer.addEventListener('change', pays);
      if (f.elements.vin) vin(f.elements.vin, f.querySelector('[data-vin]'), function (c) {
        car = c; var t = [c.year, c.make, c.model].filter(Boolean).join(' '); if (t) f.elements.vehicle.value = t;
      });
      f.querySelector('[data-x]').addEventListener('click', function () { stop(); box.innerHTML = ''; });
      f.addEventListener('input', function (ev) { var w = ev.target.closest('.li-l'); if (w) w.classList.remove('bad'); });
      f.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var body = {}, n = 0;
        Array.prototype.forEach.call(f.elements, function (el) { if (el.name && !el.disabled && read(el) !== was[el.name]) { body[el.name] = read(el); n++; } });
        if (!n) { stop(); box.innerHTML = ''; return; }
        if (car && f.elements.vin.value === car.vin) { body.year = car.year; body.make = car.make; body.model = car.model; }
        save.disabled = true; err.textContent = '';
        api('/api/leads/' + l.id + '/info', { method: 'PUT', body: JSON.stringify(body) }).then(function (r) {
          stop(); box.innerHTML = '';
          done('Saved.' + (r.kept && r.kept.length ? ' The file was not changed for: ' + r.kept.join(', ') + '.' : ''));
        }).catch(function (e2) {
          save.disabled = false; err.textContent = e2.message;
          var el = e2.data && e2.data.field && f.elements[e2.data.field];
          if (el) { var w = el.closest('.li-l'); if (w) w.classList.add('bad'); el.focus(); }
        });
      });
      var first = f.querySelector('input:not([disabled])'); if (first) first.focus();
    }
  }

  /* -------------------------------------------------- tag somebody to follow up */
  function tagBox(api) {
    var S = { text: '', due: 'tom', sent: false };
    function at() {
      var n = new Date();
      if (S.due === '2h') return new Date(n.getTime() + 2 * 36e5);
      if (S.due === 'tom') return new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1, 9, 0);
      if (S.due === '2d') return new Date(n.getFullYear(), n.getMonth(), n.getDate() + 2, 9, 0);
      return null;
    }
    return {
      /* `sign` draws it in the work order's own style. */
      mount: function (el, people, sign) {
        if (!el) return;
        css();
        var lab = sign ? '<div class="f"><label class="lbl" for="tbText">' : '<label class="li-l" for="tbText">', end = sign ? '</label>' : '</label>';
        el.innerHTML = '<div style="position:relative">' + lab + 'Tag somebody to follow up, optional' + end + (sign ? '' : '<div class="li-l" style="margin-top:5px">') +
          '<textarea id="tbText" rows="2" maxlength="500" autocomplete="off" aria-describedby="tbHelp" placeholder="Type @ and a name, then what to do">' + esc(S.text) + '</textarea></div><div id="tbList" class="taglist" role="listbox" aria-label="People you can tag" hidden></div></div>' +
          (sign ? '<div class="f"><label class="lbl" for="tbDue">' : '<label class="li-l" for="tbDue" style="margin-top:8px">') + 'Follow up' + (sign ? '</label>' : '') +
          '<select id="tbDue"><option value="2h">In 2 hours</option><option value="tom">Tomorrow at 9 AM</option><option value="2d">In 2 days at 9 AM</option><option value="">No time, only tell them</option></select>' + (sign ? '</div>' : '</label>') +
          '<div id="tbHelp" class="' + (sign ? 'sub' : 'li-v') + '" style="margin-top:6px">They get a message, and it is on their Tasks list for that time.</div>';
        var t = el.querySelector('#tbText'), s = el.querySelector('#tbDue');
        s.value = S.due;
        /* `change` too: picking a name from the list does not type. */
        ['input', 'blur', 'keyup', 'click'].forEach(function (k) { t.addEventListener(k, function () { S.text = t.value; }); });
        s.addEventListener('change', function () { S.due = s.value; });
        if (window.Tags) Tags.wire(t, el.querySelector('#tbList'), people || []);
        S.read = function () { if (document.contains(t)) S.text = t.value; };
      },
      text: function () { if (S.read) S.read(); return S.text.trim(); },
      /* Says what happened. Never fails the lead that is already saved. */
      send: function (leadId) {
        var text = this.text(); if (!text || S.sent) return Promise.resolve('');
        var due = at();
        return api('/api/leads/' + leadId + '/hand-to', { method: 'POST', body: JSON.stringify({ body: text, dueAt: due ? due.toISOString() : null }) }).then(function (r) {
          S.sent = true;
          return (r.tagged && r.tagged.length ? 'Tagged ' + r.tagged.join(', ') + '.' : 'The note was saved. Nobody was tagged.') +
            (r.notTagged && r.notTagged.length ? ' Not tagged, because they cannot open leads: ' + r.notTagged.join(', ') + '.' : '');
        }, function (e) { return 'The follow up note was not saved: ' + e.message + ' Add it on the lead.'; });
      }
    };
  }
  return { rows: rows, mount: mount, vin: vin, tagBox: tagBox, tbd: tbd };
})();
