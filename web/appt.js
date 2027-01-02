/* Appointment confirmations and the texts with a customer who has no file yet.
   One copy, used by the schedule, the leads screens and the board. */
window.Appt = (function () {
  var api = Shell.api, esc = Shell.esc;
  var KIND = {
    appt_booked: 'Appointment booked', appt_confirm: 'Asked to confirm', appt_moved: 'Appointment moved', appt_cancelled: 'Appointment cancelled'
  };
  var SMALL = 'font:400 11px/1.45 var(--font);color:var(--dim);text-transform:none;letter-spacing:0';

  function tone(c) {
    return c.state === 'confirmed' ? 'var(--done)' : c.flagged || c.state === 'reschedule' ? 'var(--stopped)' : c.state === 'call' ? 'var(--blocked)' : 'var(--dim)';
  }
  function chip(c) {
    if (!c) return '';
    var t = tone(c);
    return '<span title="' + esc(c.note || c.label) + '" style="font:' + (c.flagged ? '600' : '400') + ' 10px var(--font);color:' + t + ';white-space:nowrap;' +
      (c.flagged ? 'border:1px solid ' + t + ';border-radius:3px;padding:1px 6px' : '') + '">' + esc(c.label) + '</span>';
  }
  function phoneText(p) {
    var d = String(p || '').replace(/\D/g, '').slice(-10);
    return d.length === 10 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : String(p || '');
  }
  function callLink(p, text) {
    return p ? '<a class="btn btn-solid" href="tel:' + esc(String(p).replace(/[^\d+]/g, '')) + '" style="text-decoration:none;display:inline-flex;align-items:center">' + esc(text || 'Call ' + phoneText(p)) + '</a>' : '';
  }

  /* Where it stands, a button to call them, and what they said on the phone. */
  function box(el, c, phone, may, done) {
    if (!el) return;
    if (!c) { el.innerHTML = ''; return; }
    var b = function (k, t) { return '<button type="button" class="btn btn-ghost" data-say="' + k + '">' + t + '</button>'; };
    el.innerHTML = '<div style="border:1px solid ' + (c.flagged ? 'var(--stopped)' : 'var(--line)') + ';border-radius:6px;padding:10px 12px">' +
      '<div style="font:500 12.5px var(--font);color:' + tone(c) + '">' + esc(c.label) + '</div>' +
      (c.note ? '<div style="' + SMALL + ';margin-top:2px">' + esc(c.note) + '</div>' : '') +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">' + callLink(phone) +
      (!may ? '' : c.state === 'confirmed' ? b('', 'Not confirmed') : b('confirmed', 'Mark confirmed') + (c.state === 'reschedule' ? b('', 'Clear') : b('reschedule', 'Wants another time'))) +
      '</div><div class="msg" role="status" data-out></div></div>';
    Array.prototype.forEach.call(el.querySelectorAll('[data-say]'), function (x) {
      x.addEventListener('click', function () {
        x.disabled = true;
        api('/api/schedule/' + c.id + '/confirm', { method: 'POST', body: JSON.stringify({ state: x.dataset.say || null }) })
          .then(function () { Shell.refreshCount(); if (done) done(); })
          .catch(function (e) { x.disabled = false; var m = el.querySelector('[data-out]'); m.textContent = e.message; m.className = 'msg err'; });
      });
    });
  }

  function when(v) {
    var d = new Date(v);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
  function mark(d) { return JSON.stringify([d.onFile, d.on, d.allowed, d.stopped, (d.messages || []).map(function (m) { return [m.id, m.state]; })]); }

  /* Whether they agreed to texts, by the phone number on a lead. */
  function optHtml(d) {
    var say = function (t, color) { return '<span style="' + SMALL + (color ? ';color:' + color : '') + '">' + esc(t) + '</span>'; };
    if (d.stopped) return say('Replied STOP. They cannot be texted.', 'var(--stopped)');
    if (d.allowed) return say('Customer agreed to texts', 'var(--done)');
    if (d.onFile && d.phone === undefined) return say(d.reason);
    if (!d.phone) return say(d.onFile ? 'No phone number on the file.' : 'Add a phone number first.');
    if (!d.on) return say('Text messaging is not switched on for this shop.');
    if (d.canConfirm) return '<label style="display:flex;gap:8px;align-items:flex-start;cursor:pointer;font:400 12px/1.5 var(--font);color:var(--text)"><input type="checkbox" data-agree style="margin-top:3px"><span>Customer agreed to texts<span style="display:block;' + SMALL + '">' + esc(d.consentWording) + '</span></span></label><div class="msg" role="status" data-optout></div>';
    return say(d.maySend && !d.consentWording ? 'Save the consent wording in Admin, under Web form, to turn texts on.' : d.reason || 'Has not agreed to texts');
  }

  /* The conversation: ours on the right, theirs on the left. `opt` is where the box saying they agreed goes, when it has its own place. */
  function thread(el, from, id, opt) {
    if (!el) return;
    var url = '/api/' + from + '/' + id + '/sms', seen = '', busy = false, timer;
    function load(quiet) {
      return api(url).then(function (d) {
        if (!document.contains(el)) { clearInterval(timer); return; }
        if (d.unread) { Shell.refreshCount(); if (quiet) Shell.announce('New text from the customer.'); }
        if (quiet && (busy || mark(d) === seen)) return;
        var old = el.querySelector('textarea'), typed = old ? old.value : '', on = old && document.activeElement === old, at = on ? old.selectionStart : 0;
        draw(d);
        var t = el.querySelector('textarea');
        if (t && quiet && typed) { t.value = typed; t.dispatchEvent(new Event('input')); }
        if (t && quiet && on) { t.focus({ preventScroll: true }); t.setSelectionRange(at, at); }
      }).catch(function (e) { if (!quiet) el.innerHTML = '<div style="' + SMALL + '">' + esc(e.message) + '</div>'; });
    }
    function draw(d) {
      seen = mark(d); busy = false;
      if (opt) {
        opt.innerHTML = optHtml(d);
        var tick = opt.querySelector('[data-agree]');
        if (tick) tick.addEventListener('change', function () {
          tick.disabled = true; busy = true;
          api(d.onFile ? '/api/ro/' + d.onFile + '/sms/consent' : url + '/consent', { method: 'POST' }).then(function () { return load(); })
            .catch(function (e) { busy = false; tick.disabled = false; tick.checked = false; var m = opt.querySelector('[data-optout]'); m.textContent = e.message; m.className = 'msg err'; });
        });
      }
      if (d.onFile) {
        el.innerHTML = '<a href="/board.html?ro=' + d.onFile + '&texts=1" style="font:400 12px var(--font);color:var(--acc)">Open the texts on the file</a>';
        return;
      }
      var h = '<div style="' + SMALL + ';margin-bottom:8px">' + esc(d.phone ? phoneText(d.phone) : 'No phone number yet.') +
        (d.stopped ? ' · <span style="color:var(--stopped)">Replied STOP</span>' : d.allowed ? ' · <span style="color:var(--done)">Agreed to texts</span>' : d.phone ? ' · <span style="color:var(--blocked)">Has not agreed to texts</span>' : '') + '</div>';
      h += '<div data-list style="display:flex;flex-direction:column;gap:9px;max-height:320px;overflow:auto;margin-bottom:10px">' + d.messages.map(function (m) {
        var them = m.direction === 'in', bad = m.state === 'refused' || m.state === 'failed';
        var who = them ? 'Customer' : m.trigger_key ? 'Automatic · ' + (KIND[m.trigger_key] || 'Status update') : (m.sent_by_name || 'Shop');
        return '<div style="display:flex;flex-direction:column;align-items:' + (them ? 'flex-start' : 'flex-end') + '"><div style="max-width:82%;padding:7px 10px;border-radius:8px;font:400 12px/1.5 var(--font);white-space:pre-wrap;overflow-wrap:anywhere;' +
          (them ? 'background:var(--surf);border:1px solid var(--line)' : bad ? 'border:1px dashed var(--stopped);color:var(--muted)'
            : 'background:color-mix(in oklab, var(--acc) 12%, transparent);border:1px solid color-mix(in oklab, var(--acc) 40%, transparent)') + '">' + esc(m.body) + '</div>' +
          '<div style="font:400 10px var(--font);margin-top:3px;color:' + (bad ? 'var(--stopped)' : 'var(--dim)') + '">' +
          esc(who + ' · ' + when(m.created_at) + (them ? '' : bad ? ' · not sent: ' + (m.reason || m.state) : ' · ' + m.state)) + '</div></div>';
      }).join('') + '</div>';
      if (!d.on) h += '<div style="' + SMALL + '">Text messaging is not switched on for this shop.</div>';
      else if (d.stopped) h += '<div style="' + SMALL + '">This number replied STOP and cannot be texted. Call instead.</div>';
      else if (!d.allowed && opt && d.canConfirm) h += '<div style="' + SMALL + '">To text them, tick Customer agreed to texts, by the phone number.</div>';
      else if (!d.allowed) h += d.canConfirm ? '<label style="display:flex;gap:8px;align-items:flex-start;cursor:pointer;font:400 12px/1.5 var(--font)"><input type="checkbox" data-agree style="margin-top:3px"><span>Customer agreed to texts<span style="display:block;' + SMALL + '">' + esc(d.consentWording) + '</span></span></label>'
        : '<div style="' + SMALL + '">' + esc(!d.phone ? 'Add a phone number to text them.' : d.maySend && !d.consentWording ? 'Save the consent wording in Admin, under Web form, to turn texts on.' : d.reason || '') + '</div>';
      else if (d.maySend) h += '<textarea rows="2" aria-label="Text to the customer" placeholder="Write to the customer…" style="width:100%"></textarea>' +
        '<div style="display:flex;gap:9px;align-items:center;margin-top:7px"><span style="' + SMALL + ';flex:1">The STOP line is added automatically.</span><span data-len style="' + SMALL + '">0 / 160</span><button type="button" class="btn btn-ghost" data-send>Send</button></div>';
      h += '<div class="msg" role="status" data-out></div>';
      el.innerHTML = h;
      var list = el.querySelector('[data-list]'); list.scrollTop = list.scrollHeight;
      var say = function (t) { var m = el.querySelector('[data-out]'); m.textContent = t; m.className = 'msg err'; };
      var ta = el.querySelector('textarea'), send = el.querySelector('[data-send]'), ag = el.querySelector('[data-agree]');
      if (ta) ta.addEventListener('input', function () {
        var n = ta.value.trim().length + 23, l = el.querySelector('[data-len]');
        l.textContent = n + ' / 160' + (n > 160 ? ' · 2 texts' : ''); l.style.color = n > 160 ? 'var(--stopped)' : 'var(--dim)';
      });
      if (send) send.addEventListener('click', function () {
        if (!ta.value.trim()) return;
        send.disabled = true; busy = true;
        api(url, { method: 'POST', body: JSON.stringify({ body: ta.value.trim() }) }).then(function () { return load(); })
          .catch(function (e) { busy = false; send.disabled = false; say(e.message); });
      });
      if (ag) ag.addEventListener('change', function () {
        ag.disabled = true;
        api(url + '/consent', { method: 'POST' }).then(function () { return load(); }).catch(function (e) { ag.disabled = false; ag.checked = false; say(e.message); });
      });
    }
    el.innerHTML = '<div style="' + SMALL + '">Loading…</div>';
    load();
    timer = setInterval(function () { if (!document.contains(el)) clearInterval(timer); else if (!document.hidden) load(true); }, 15000);
  }

  /* The box on a booking or a new lead. */
  function agree(id, wording) {
    return wording ? '<label style="display:flex;gap:8px;align-items:flex-start;cursor:pointer;font:400 12px/1.5 var(--font)"><input type="checkbox" id="' + id + '" style="margin-top:3px"><span>Customer agreed to texts' +
      '<span style="display:block;' + SMALL + '">They get texts about this car. Without this they are emailed about appointments, or you call them.</span><span style="display:block;' + SMALL + '">' + esc(wording) + '</span></span></label>' : '';
  }

  /* Who goes to whom. It decides which address the customer's messages give.
     `p` is { on, address } and is kept by the screen, so a redraw loses nothing. */
  var WAYS = {
    drop: ['Customer brings it to us', 'We pick it up from the customer'],
    pickup: ['Customer pickup, they come to us', 'Shop drop, we take it to them'],
    estimate: ['At our shop', 'At the customer\u2019s address']
  };
  function theirs(kind, on) { return kind === 'return' || (!!WAYS[kind] && !!Number(on)); }
  function place(el, kind, p, file) {
    if (!el) return;
    var ways = WAYS[kind], at = theirs(kind, p.on);
    if (!ways && kind !== 'return') { el.innerHTML = ''; return; }
    var name = (el.id || 'place') + 'Way';
    el.innerHTML = (ways ? '<div role="radiogroup" aria-label="Who brings the vehicle" style="display:flex;gap:6px 18px;flex-wrap:wrap">' + ways.map(function (w, i) {
      return '<label style="display:flex;gap:7px;align-items:center;cursor:pointer;padding:4px 0;font:400 12.5px/1.4 var(--font);color:var(--text);text-transform:none;letter-spacing:0"><input type="radio" name="' + name + '" value="' + i + '"' + (i === (at ? 1 : 0) ? ' checked' : '') + '>' + w + '</label>';
    }).join('') + '</div>' : '') +
      (at ? '<label style="display:block;margin-top:6px;' + SMALL + '">Customer\u2019s address, used in their messages<input type="text" data-addr maxlength="255" autocomplete="off" placeholder="Street, city, state ZIP" style="display:block;box-sizing:border-box;width:100%;margin-top:4px;padding:8px 10px;border-radius:4px;border:1px solid var(--line);background:var(--bg);color:var(--text);font:400 13px var(--font)"></label>'
        : '<div style="' + SMALL + ';margin-top:2px">Their messages give our address.</div>');
    var a = el.querySelector('[data-addr]');
    if (a) { a.value = p.address || file || ''; a.addEventListener('input', function () { p.address = a.value; }); }
    Array.prototype.forEach.call(el.querySelectorAll('[type=radio]'), function (r) {
      r.addEventListener('change', function () { p.on = r.value === '1'; place(el, kind, p, file); el.querySelector('[type=radio]:checked').focus(); });
    });
  }
  /* What a booking sends. A blank address means the one on the lead or file. */
  function placeBody(kind, p) {
    var at = theirs(kind, p.on);
    return { atCustomer: at, atAddress: at ? String(p.address || '').trim() : '' };
  }
  /* "We pick it up: 12 Oak St, Plano", or nothing when they come to the shop. */
  function placeText(a, file) {
    if (!theirs(a.kind, a.at_customer)) return '';
    var t = { drop: 'We pick it up', pickup: 'Shop drop', estimate: 'At the customer\u2019s', 'return': 'To the customer' }[a.kind], w = a.at_address || file;
    return t + (w ? ': ' + w : '');
  }
  /* The address on a lead or a client, on one line. */
  function addressLine(street, city, state, zip) {
    return String(street || '').trim() ? [street, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ') : '';
  }

  return { place: place, placeBody: placeBody, placeText: placeText, addressLine: addressLine, chip: chip, box: box, thread: thread, agree: agree, callLink: callLink, tone: tone };
})();
