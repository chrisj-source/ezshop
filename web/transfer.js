/* Move or copy a file, a client or a lead to another location. Owners only, and
   only in a company with more than one location: `button` draws nothing otherwise.

   An owner here who is not one at the others is told so.

   Transfer.button(el, { roId } | { clientId, name } | { leadId }, done, label)
   With a label it draws the button or nothing. */
(function () {
  var PLACES = null, api = Shell.api, esc = Shell.esc;
  var CSS = '.tf-scrim{position:fixed;inset:0;background:rgba(5,8,14,.62);display:grid;grid-template-columns:minmax(0,1fr);place-items:center;z-index:200;padding:12px}' +
    '.tf-box{width:520px;max-width:100%;max-height:92vh;overflow-y:auto;background:var(--surf);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:22px 24px;box-sizing:border-box}' +
    '.tf-box h2{font:500 17px var(--font);margin:0 0 16px}.tf-box label.tf-l,.tf-box legend{display:block;font:500 11px var(--font);color:var(--muted);margin:0 0 5px;padding:0}' +
    '.tf-box fieldset{border:0;margin:14px 0 0;padding:0}.tf-box select{width:100%;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:5px;font:400 13px var(--font);padding:9px}' +
    '.tf-opt{display:flex;gap:9px;align-items:flex-start;padding:8px 0;font:400 12.5px/1.5 var(--font);cursor:pointer}.tf-opt input{margin:3px 0 0;flex:none}.tf-opt small{display:block;font:400 11.5px/1.5 var(--font);color:var(--muted)}' +
    '.tf-files{max-height:190px;overflow-y:auto;border:1px solid var(--line);border-radius:5px;padding:2px 11px}' +
    '.tf-res{margin-top:16px;border-top:1px solid var(--line);padding-top:14px;font:400 12.5px/1.55 var(--font)}' +
    '.tf-res dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:5px 16px;margin:0}.tf-res dt{color:var(--muted)}.tf-res dd{margin:0;overflow-wrap:anywhere}' +
    '.tf-res ul{margin:12px 0 0;padding-left:18px}.tf-res li{margin-bottom:6px}.tf-stop{color:var(--stopped)}' +
    '.tf-row{display:flex;gap:9px;justify-content:flex-end;margin-top:18px;flex-wrap:wrap}' +
    '.tf-b{font:500 12px var(--font);padding:9px 15px;border-radius:5px;cursor:pointer;background:transparent;color:var(--text);border:1px solid var(--line)}' +
    '.tf-b.go{background:var(--acc);border-color:var(--acc);color:var(--bg)}.tf-b:disabled{opacity:.5;cursor:default}';

  function places() {
    if (!PLACES) PLACES = api('/api/transfer/places').then(function (d) { return { list: d.places || [], not: d.notOwner || [] }; }).catch(function () { return { list: [], not: [] }; });
    return PLACES;
  }

  function needOwner(not) {
    return not.join(', ') + ': you need the Owner role there to move or copy to it. An owner there can add it in Admin, People.';
  }

  function button(el, what, done, label) {
    if (!el) return;
    el.innerHTML = '';
    var mine = el.tfAsk = (el.tfAsk || 0) + 1;
    places().then(function (p) {
      var list = p.list;
      if (!el.isConnected || el.tfAsk !== mine) return;
      if (!list.length) {
        if (p.not.length && !label) el.innerHTML = '<div style="font:400 11.5px/1.5 var(--font);color:var(--muted)">Move to another location. ' + esc(needOwner(p.not)) + '</div>';
        return;
      }
      el.innerHTML = '<button type="button" class="' + (label ? 'btn btn-ghost' : 'tf-b') + '">' + esc(label || 'Move or copy to another location') + '</button>';
      if (!document.getElementById('tfCss')) { var s = document.createElement('style'); s.id = 'tfCss'; s.textContent = CSS; document.head.appendChild(s); }
      el.firstChild.addEventListener('click', function () { open(list, what, done, el.firstChild, p.not); });
    });
  }

  function open(list, what, done, from, not) {
    var files = null, seq = 0, checked = null, busy = false;
    var wrap = document.createElement('div');
    wrap.className = 'tf-scrim';
    wrap.innerHTML = '<div class="tf-box" role="dialog" aria-modal="true" aria-labelledby="tfT"><h2 id="tfT">Move or copy to another location</h2>' +
      '<label class="tf-l" for="tfTo">Location</label><select id="tfTo">' + (list.length > 1 ? '<option value="">Pick one…</option>' : '') +
      list.map(function (p) { return '<option value="' + p.id + '">' + esc(p.name) + '</option>'; }).join('') + '</select>' +
      (not.length ? '<div style="margin-top:7px;font:400 11.5px/1.5 var(--font);color:var(--muted)">' + esc(needOwner(not)) + '</div>' : '') +
      '<fieldset><legend>What to do</legend>' +
      '<label class="tf-opt"><input type="radio" name="tfMode" value="move" checked><span>Move<small>It works at the new location from now on. A locked record stays here, off the board and out of the reports.</small></span></label>' +
      '<label class="tf-opt"><input type="radio" name="tfMode" value="copy"><span>Copy<small>Both locations have it. Later changes at one do not show at the other.</small></span></label></fieldset>' +
      (what.clientId ? '<fieldset><legend>Files that go with the client</legend><div class="tf-files" id="tfFiles">Loading…</div></fieldset>' : '') +
      '<div class="tf-res" id="tfRes" aria-live="polite" hidden></div>' +
      '<div class="tf-row"><button type="button" class="tf-b" id="tfNo">Cancel</button><button type="button" class="tf-b go" id="tfGo" disabled>Move</button></div></div>';
    document.body.appendChild(wrap);
    var $ = function (id) { return wrap.querySelector('#' + id); };
    var each = function (s, f) { Array.prototype.forEach.call(wrap.querySelectorAll(s), f); };
    $('tfTo').focus();

    function close() { if (busy) return; document.removeEventListener('keydown', key, true); wrap.remove(); if (from && from.isConnected) from.focus(); }
    function key(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }
    document.addEventListener('keydown', key, true);
    wrap.addEventListener('click', function (e) { if (e.target === wrap) close(); });
    $('tfNo').addEventListener('click', close);

    function ask() {
      var ids = what.roId ? [what.roId] : [];
      each('[data-tfro]', function (x) { if (x.checked) ids.push(Number(x.dataset.tfro)); });
      return { toId: Number($('tfTo').value) || 0, mode: wrap.querySelector('[name=tfMode]:checked').value, roIds: ids, clientId: what.clientId, leadId: what.leadId };
    }
    function check() {
      var a = ask(), mine = ++seq, res = $('tfRes'), go = $('tfGo');
      checked = null; go.disabled = true;
      go.textContent = a.mode === 'move' ? 'Move' : 'Copy';
      if (!a.toId || (what.clientId && !files)) { res.hidden = true; return; }
      res.hidden = false; res.textContent = 'Checking…';
      api('/api/transfer/check', { method: 'POST', body: JSON.stringify(a) }).then(function (d) {
        if (mine !== seq) return;
        res.innerHTML = (d.stop.length ? '<div class="tf-stop">' + d.stop.map(esc).join('<br>') + '</div>' : '') +
          (d.counts.length && !d.stop.length ? '<dl>' + d.counts.map(function (c) { return '<dt>' + esc(c.label) + '</dt><dd>' + esc(c.value) + '</dd>'; }).join('') + '</dl>' : '') +
          (d.notes.length && !d.stop.length ? '<ul>' + d.notes.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '') +
          (d.stop.length ? '' : '<p style="margin:12px 0 0;color:var(--muted)">No text or email goes to the customer.</p>');
        if (d.stop.length) return;
        checked = a; go.disabled = false;
        go.textContent = (a.mode === 'move' ? 'Move to ' : 'Copy to ') + d.target.name;
      }).catch(function (e) { if (mine === seq) { res.innerHTML = '<div class="tf-stop">' + esc(e.message) + '</div>'; } });
    }
    $('tfTo').addEventListener('change', check);
    each('[name=tfMode]', function (r) { r.addEventListener('change', check); });

    if (what.clientId) api('/api/transfer/files?client=' + what.clientId).then(function (d) {
      files = d.files;
      $('tfFiles').innerHTML = files.length ? files.map(function (f) {
        return '<label class="tf-opt"><input type="checkbox" checked data-tfro="' + f.id + '"><span>RO ' + esc(f.ro_number) + (f.vehicle ? ' · ' + esc(f.vehicle) : '') + (Number(f.closed) ? ' · closed' : '') + '</span></label>';
      }).join('') : '<div style="padding:9px 0;font:400 12.5px var(--font);color:var(--muted)">No files. Only the client goes.</div>';
      each('[data-tfro]', function (x) { x.addEventListener('change', check); });
      check();
    }).catch(function (e) { $('tfFiles').textContent = e.message; });
    check();

    $('tfGo').addEventListener('click', function () {
      if (!checked || busy) return;
      var a = checked, go = this;
      busy = true; go.disabled = true; $('tfNo').disabled = true;
      go.textContent = a.mode === 'move' ? 'Moving…' : 'Copying…';
      api('/api/transfer', { method: 'POST', body: JSON.stringify(a) }).then(function (r) {
        busy = false;
        var did = a.mode === 'move' ? 'Moved to ' : 'Copied to ';
        wrap.querySelector('.tf-box').innerHTML = '<h2 id="tfT">' + did + esc(r.target.name) + '</h2>' +
          '<div style="font:400 12.5px/1.6 var(--font)">' + r.files.map(function (f) { return 'RO ' + esc(f.from) + (f.from !== f.to ? ' is RO ' + esc(f.to) + ' there' : ''); }).join('<br>') +
          (r.missing ? '<p class="tf-stop">' + (r.missing > 0 ? r.missing + ' photo or document files could not be found on the server.' : 'Some photos may still need to be copied. Check them at the new location.') + '</p>' : '') +
          '<p>Switch to ' + esc(r.target.name) + ' to work on it.</p></div><div class="tf-row"><button type="button" class="tf-b go" id="tfOk">Done</button></div>';
        var ok = $('tfOk'); ok.focus();
        ok.addEventListener('click', function () { close(); if (done) done(a.mode); });
      }).catch(function (e) {
        busy = false; $('tfNo').disabled = false; checked = null;
        go.textContent = a.mode === 'move' ? 'Move' : 'Copy';
        $('tfRes').hidden = false; $('tfRes').innerHTML = '<div class="tf-stop">' + esc(e.message) + '</div>';
      });
    });
  }

  window.Transfer = { button: button };
})();
