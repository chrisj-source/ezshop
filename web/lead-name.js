/* The customer's name on a lead, and the form that corrects it. Used by both lead
   screens. The server changes it on the file, the client and the appointments too. */
window.LeadName = (function () {
  var CSS = '.ln-b{font:500 11px var(--font);color:var(--acc);background:transparent;border:1px solid var(--line);border-radius:4px;padding:4px 10px;min-height:0;cursor:pointer;white-space:nowrap}' +
    '.ln-f{display:flex;flex-direction:column;gap:9px;padding:12px;margin:8px 0;background:var(--bg);border:1px solid var(--line);border-radius:6px;font:400 12px var(--font)}' +
    '.ln-r{display:flex;gap:8px;flex-wrap:wrap}.ln-r label{flex:1 1 130px;min-width:0;display:flex;flex-direction:column;gap:5px;font:400 11px var(--font);color:var(--dim)}' +
    '.ln-r input{width:100%;min-width:0;box-sizing:border-box;background:var(--surf);border:1px solid var(--line);border-radius:4px;color:var(--text);font:400 13px var(--font);padding:8px 9px}' +
    '.ln-m{color:var(--muted);line-height:1.45}.ln-e{color:var(--stopped)}.ln-e:empty{display:none}' +
    '.ln-s{font:500 12px var(--font);color:var(--bg);background:var(--acc);border:1px solid var(--acc);border-radius:4px;padding:7px 16px;cursor:pointer}' +
    '@media (max-width:760px){.ln-b,.ln-s{min-height:40px}.ln-r input{font-size:16px}}';
  function css() { if (!document.getElementById('lnCss')) { var s = document.createElement('style'); s.id = 'lnCss'; s.textContent = CSS; document.head.appendChild(s); } }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }

  /* What else will change, said before it does. */
  function where(e) {
    if (!e.roNumber) return 'This also changes it on their appointments.';
    if (e.account) return 'RO ' + e.roNumber + ' is on the account ' + e.account + ', which keeps its name. This changes the lead and its appointments.';
    return 'This also changes it on RO ' + e.roNumber + ', the client record and their appointments.' +
      (e.files > 1 ? ' This client has ' + e.files + ' files, and all of them will show the new name.' : '');
  }

  /* `btn` is where the button goes, `box` is where the form opens. */
  function mount(btn, box, lead, edit, api, done) {
    if (!btn || !box || !edit || !(edit.can || edit.why)) return;
    css();
    btn.innerHTML = '<button type="button" class="ln-b">Edit name</button>';
    btn.firstChild.addEventListener('click', function () {
      if (box.innerHTML) { box.innerHTML = ''; return; }
      if (!edit.can) { box.innerHTML = '<div class="ln-f"><span class="ln-m">' + esc(edit.why) + '</span></div>'; return; }
      box.innerHTML = '<form class="ln-f"><div class="ln-r"><label>First name<input name="first" maxlength="80" autocomplete="off" value="' + esc(lead.first_name) + '"></label>' +
        '<label>Last name<input name="last" maxlength="80" autocomplete="off" value="' + esc(lead.last_name) + '"></label></div>' +
        '<span class="ln-m">' + esc(where(edit)) + '</span><span class="ln-e" role="alert"></span>' +
        '<div style="display:flex;gap:8px;align-items:center"><button type="submit" class="ln-s">Save name</button><button type="button" class="ln-b">Cancel</button></div></form>';
      var f = box.firstChild, err = f.querySelector('.ln-e'), save = f.querySelector('.ln-s');
      f.first.focus();
      f.querySelector('.ln-b').addEventListener('click', function () { box.innerHTML = ''; });
      f.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var a = f.first.value.trim(), b = f.last.value.trim();
        if (!a && !b) { err.textContent = 'Type a name.'; return; }
        if (a === (lead.first_name || '') && b === (lead.last_name || '')) { box.innerHTML = ''; return; }
        save.disabled = true; err.textContent = '';
        api('/api/leads/' + lead.id, { method: 'PATCH', body: JSON.stringify({ firstName: a, lastName: b }) })
          .then(function () { box.innerHTML = ''; done('Name changed to ' + [a, b].filter(Boolean).join(' ') + '.'); })
          .catch(function (e) { save.disabled = false; err.textContent = e.message; });
      });
    });
  }
  return { mount: mount };
})();
