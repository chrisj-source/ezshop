/* Signed work orders and rental agreements on a lead or a file: have the customer sign,
   open or download the signed copy, send it again, email it to the insurance company.

   WorkOrder.panel(el, { lead: id, from: 'crm' } | { ro: id }) */
window.WorkOrder = (function () {
  var api = Shell.api, esc = Shell.esc;
  var CSS = '.wk{display:flex;flex-direction:column;gap:9px;font:400 12px/1.5 var(--font)}.wk-h{font:600 8.5px var(--font);letter-spacing:.13em;text-transform:uppercase;color:var(--acc2)}' +
    '.wk-i{border:1px solid var(--line);border-radius:6px;padding:10px 12px}.wk-r{display:flex;flex-wrap:wrap;gap:4px 16px;margin-top:4px}' +
    '.wk a.wk-a,.wk button.wk-a{font:500 12px var(--font);color:var(--acc);background:none;border:0;padding:6px 0;min-height:0;cursor:pointer;text-decoration:underline;text-underline-offset:3px}' +
    '.wk a.wk-go{align-self:flex-start;font:500 12px var(--font);color:var(--bg);background:var(--acc);border-radius:5px;padding:10px 14px;text-decoration:none}' +
    '.wk-f{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}.wk-f input{flex:1;min-width:180px;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:5px;font:400 13px var(--font);padding:9px}' +
    '.wk-m{color:var(--muted)}.wk-m:empty{display:none}.wk-m.err{color:var(--stopped)}.wk [hidden]{display:none!important}';
  function css() { if (!document.getElementById('wkCss')) { var s = document.createElement('style'); s.id = 'wkCss'; s.textContent = CSS; document.head.appendChild(s); } }
  function when(v) { return new Date(v).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }); }

  function panel(el, who) {
    if (!el) return;
    el.innerHTML = '<div></div><div></div>';
    orders(el.children[0], who); rentals(el.children[1], who);
  }

  function mdy(v) { return v ? v.slice(5, 7) + '/' + v.slice(8, 10) + '/' + v.slice(0, 4) : ''; }
  function rentals(el, who) {
    var q = who.ro ? 'ro=' + who.ro : 'lead=' + who.lead;
    api('/api/rentals?' + q).then(function (d) {
      if (!d.canSign && !d.rentals.length) return;
      css(); el.style.marginTop = '14px';
      el.innerHTML = '<div class="wk"><div class="wk-h">Rental agreement</div>' + d.rentals.map(function (r) {
        var url = '/api/rentals/' + r.id + '/pdf';
        return '<div class="wk-i" data-ra="' + r.id + '"><div>Rental ' + esc(r.carNo) + (r.vehicle ? ', ' + esc(r.vehicle) : '') + '. Signed by ' + esc(r.by) + ', ' + esc(when(r.at)) + '</div>' +
          '<div class="wk-m">' + (r.backOn ? 'Out ' + mdy(r.outOn) + ', back ' + mdy(r.backOn) : 'Out since ' + mdy(r.outOn) + (r.dueOn ? ', expected back ' + mdy(r.dueOn) : '')) + '</div>' +
          (d.canSend && r.hasPdf ? '<div class="wk-r"><a class="wk-a" href="' + url + '" target="_blank" rel="noopener">Open</a><a class="wk-a" href="' + url + '?download=1">Download</a>' +
            (d.canText && r.phone ? '<button type="button" class="wk-a" data-to="text" data-ask="Text the signed copy to ' + esc(r.phone) + '?">Text to customer</button>' : '') +
            (r.email ? '<button type="button" class="wk-a" data-to="email" data-ask="Email the signed copy to ' + esc(r.email) + '?">Email to customer</button>' : '') +
            (r.backOn ? '' : '<a class="wk-a" href="/rental.html">Check in</a>') + '</div>' : '') + '<div class="wk-m" data-say role="status"></div></div>';
      }).join('') + (d.canSign ? '<a class="wk-go" href="/rental-sign.html?' + q + (who.from ? '&from=' + who.from : '') + '">' + (d.rentals.length ? 'New rental agreement' : 'Have the customer sign a rental agreement') + '</a>' : '') + '</div>';
      Array.prototype.forEach.call(el.querySelectorAll('[data-to]'), function (b) {
        var box = b.closest('[data-ra]'), msg = box.querySelector('[data-say]');
        b.addEventListener('click', function () {
          if (b.disabled || !window.confirm(b.dataset.ask)) return;
          b.disabled = true; msg.className = 'wk-m'; msg.textContent = 'Sending…';
          api('/api/rentals/' + box.dataset.ra + '/send', { method: 'POST', body: JSON.stringify({ to: b.dataset.to }) }).then(function () { msg.textContent = 'Sent.'; },
            function (e) { msg.className = 'wk-m err'; msg.textContent = e.message; }).then(function () { b.disabled = false; });
        });
      });
    }).catch(function () { el.innerHTML = ''; });
  }

  function orders(el, who) {
    var q = who.ro ? 'ro=' + who.ro : 'lead=' + who.lead;
    api('/api/work-orders?' + q).then(function (d) {
      if (!d.canSign && !d.signed.length && !d.waiting && !d.canAdd) { el.innerHTML = ''; return; }
      css();
      el.innerHTML = '<div class="wk"><div class="wk-h">Signed work order</div>' +
        (d.waiting ? '<div class="wk-i">Filled in' + (d.waiting.staff ? ' by ' + esc(d.waiting.staff) : '') + ', not signed yet.</div>' : '') + d.signed.map(function (s) {
        var url = '/api/work-orders/' + s.id + '/pdf';
        return '<div class="wk-i" data-wo="' + s.id + '"><div>Signed by ' + esc(s.by) + ', ' + esc(when(s.at)) + (s.staff ? '. Presented by ' + esc(s.staff) : '') + '</div>' +
          '<div class="wk-r"><a class="wk-a" href="' + url + '" target="_blank" rel="noopener">Open</a><a class="wk-a" href="' + url + '?download=1">Download</a>' +
          (d.canSend && d.canText && s.phone ? '<button type="button" class="wk-a" data-to="text" data-ask="Text the signed copy to ' + esc(s.phone) + '?">Text to customer</button>' : '') +
          (d.canSend && s.email ? '<button type="button" class="wk-a" data-to="email" data-ask="Email the signed copy to ' + esc(s.email) + '?">Email to customer</button>' : '') +
          (d.canSend ? '<button type="button" class="wk-a" data-ins="1">Email to insurance company</button>' : '') + '</div>' +
          '<form class="wk-f" hidden><input type="email" required aria-label="Insurance company email" placeholder="' + esc(s.insurer ? s.insurer + ' email address' : 'Insurance company email address') + '">' +
          '<button class="wk-a">Send</button></form><div class="wk-m" role="status"></div></div>';
      }).join('') + (d.canSign ? '<a class="wk-go" href="/sign.html?' + q + (who.from ? '&from=' + who.from : '') + '">' +
        (d.signed.length ? 'Sign a new work order' : 'Have the customer sign the work order') + '</a>' : '') +
        (d.canAdd ? '<a class="wk-a" style="align-self:flex-start" href="/sign.html?new=1&like=' + who.lead + '">Add another vehicle for this customer</a>' : '') + '</div>';

      Array.prototype.forEach.call(el.querySelectorAll('[data-wo]'), function (box) {
        var msg = box.querySelector('.wk-m'), form = box.querySelector('form'), busy = false;
        function send(body, ok) {
          if (busy) return;
          busy = true; msg.className = 'wk-m'; msg.textContent = 'Sending…';
          api('/api/work-orders/' + box.dataset.wo + '/send', { method: 'POST', body: JSON.stringify(body) })
            .then(function () { msg.textContent = ok; form.hidden = true; })
            .catch(function (e) { msg.className = 'wk-m err'; msg.textContent = e.message; })
            .then(function () { busy = false; });
        }
        Array.prototype.forEach.call(box.querySelectorAll('[data-to]'), function (b) {
          b.addEventListener('click', function () { if (window.confirm(b.dataset.ask)) send({ to: b.dataset.to }, 'Sent.'); });
        });
        var ins = box.querySelector('[data-ins]');
        if (ins) ins.addEventListener('click', function () { form.hidden = !form.hidden; if (!form.hidden) form.querySelector('input').focus(); });
        form.addEventListener('submit', function (e) { e.preventDefault(); var a = form.querySelector('input').value.trim(); send({ to: 'insurer', address: a }, 'Sent to ' + a + '.'); });
      });
    }).catch(function () { el.innerHTML = ''; });
  }
  return { panel: panel };
})();
