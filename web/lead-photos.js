/* Work order photos on a lead. Used by the new lead form, where they wait in the
   browser until the lead exists, and by the lead itself, on both lead screens. */
window.LeadPhotos = (function () {
  var CSS = '.lp{display:flex;flex-direction:column;gap:8px}.lp-h{font:600 8.5px var(--font);letter-spacing:.13em;text-transform:uppercase;color:var(--acc2)}' +
    '.lp-g{display:flex;flex-wrap:wrap;gap:8px}.lp-t{position:relative;width:84px;height:84px;border:1px solid var(--line);border-radius:5px;background:var(--bg);overflow:visible}' +
    '.lp-t img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:4px;display:block}.lp-t a,.lp-t .lp-f{display:grid;place-items:center;width:100%;height:100%;color:var(--muted);font:600 12px var(--font);text-decoration:none}' +
    '.lp-t .lp-x{position:absolute;top:-8px;right:-8px;width:30px;height:30px;min-width:0;min-height:0;border-radius:50%;border:1px solid var(--line);background:var(--surf);color:var(--text);font:500 14px/1 var(--font);cursor:pointer;padding:0}' +
    '.lp-add{position:relative;align-self:flex-start;display:inline-flex;align-items:center;gap:8px;font:500 12px var(--font);color:var(--acc);border:1px dashed var(--acc);border-radius:5px;padding:10px 14px;cursor:pointer}' +
    '.lp-add:focus-within{outline:2px solid var(--acc);outline-offset:2px}.lp-add input{position:absolute;width:1px;height:1px;opacity:0;overflow:hidden;pointer-events:none}' +
    '.lp-m{font:400 11.5px/1.45 var(--font);color:var(--muted)}.lp-m.err{color:var(--stopped)}.lp-m:empty{display:none}';
  function css() { if (!document.getElementById('lpCss')) { var s = document.createElement('style'); s.id = 'lpCss'; s.textContent = CSS; document.head.appendChild(s); } }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }
  /* A label around the input: some phones ignore a scripted click on a hidden one. */
  function add(text) { return '<label class="lp-add"><span>' + text + '</span><input type="file" accept="image/*,application/pdf" multiple></label>'; }

  /* Answers the ones that did not go, and why. */
  function upload(leadId, items, step) {
    return Photos.send(items, { url: '/api/leads/' + leadId + '/documents', onStep: step });
  }
  function missed(out, total) {
    return out.failed.length + ' of ' + total + ' photo' + (total === 1 ? '' : 's') + ' did not upload. ' + (out.error || '');
  }

  /* Holds the chosen files. mount() may be called again after a redraw. */
  function picker() {
    var list = [], el = null, getting = 0;
    function draw() {
      if (!el) return;
      css();
      el.innerHTML = '<div class="lp"><div class="lp-h">Work order photo</div>' +
        (list.length ? '<div class="lp-g">' + list.map(function (s, i) {
          return '<div class="lp-t">' + (s.prepared.thumb || Photos.isImage(s.file) ? '<img src="' + s.url + '" alt="' + esc(s.file.name) + '">' : '<span class="lp-f">' + (/pdf$/i.test(s.file.name) ? 'PDF' : 'Photo') + '</span>') +
            '<button type="button" class="lp-x" data-rm="' + i + '" aria-label="Remove ' + esc(s.file.name) + '">&times;</button></div>';
        }).join('') + '</div>' : '') + (getting ? '<div class="lp-m" role="status">Getting ' + getting + ' photo' + (getting === 1 ? '' : 's') + ' ready…</div>' : '') +
        add(list.length ? 'Add another photo' : 'Add a work order photo') + '</div>';
      el.querySelector('input').addEventListener('change', function (e) {
        var n = e.target.files.length;
        if (!n) return;
        getting += n;
        Photos.take(e.target.files).then(function (got) { getting -= n; list = list.concat(got); draw(); });
        draw();
      });
      Array.prototype.forEach.call(el.querySelectorAll('[data-rm]'), function (b) {
        b.addEventListener('click', function () { URL.revokeObjectURL(list.splice(Number(b.dataset.rm), 1)[0].url); draw(); });
      });
    }
    return {
      mount: function (e) { el = e; draw(); },
      count: function () { return list.length + getting; },
      /* Never rejects: the lead is already saved by now. Answers an error message, or null. */
      send: function (leadId) {
        return Photos.settled().then(function () {
          if (!list.length) return null;
          var n = list.length;
          return upload(leadId, list).then(function (out) {
            list.forEach(function (s) { if (out.failed.indexOf(s) < 0) URL.revokeObjectURL(s.url); });
            list = out.failed;
            return out.failed.length ? missed(out, n) : null;
          });
        });
      }
    };
  }

  function panel(el, leadId, canAdd, changed, left) {
    if (!el) return;
    css();
    fetch('/api/leads/' + leadId + '/documents').then(function (r) { if (!r.ok) throw new Error(); return r.json(); }).then(function (d) {
      if (!el.isConnected || (!d.documents.length && !canAdd)) return;
      el.innerHTML = '<div class="lp"><div class="lp-h">Work order photos</div>' +
        (d.documents.length ? '<div class="lp-g">' + d.documents.map(function (p) {
          var u = '/api/lead-documents/' + p.id + '?v=' + encodeURIComponent(p.v || '');
          return '<div class="lp-t"><a href="' + u + '" target="_blank" rel="noopener" title="' + esc((p.uploaded_name ? 'Added by ' + p.uploaded_name + ' · ' : '') + p.label) + '">' +
            (Number(p.has_thumb) || /^(jpe?g|png|gif)$/.test(p.kind) ? '<img src="' + u + '&variant=thumb" alt="' + esc(p.label) + '">' : p.kind === 'pdf' ? 'PDF' : 'Photo') + '</a>' +
            (canAdd && p.canRemove ? '<button type="button" class="lp-x" data-del="' + p.id + '" aria-label="Remove ' + esc(p.label) + '">&times;</button>' : '') + '</div>';
        }).join('') + '</div>' : '') + (canAdd ? add(d.documents.length ? 'Add another photo' : 'Add a work order photo') : '') +
        '<div class="lp-m" role="status"></div></div>';
      var msg = el.querySelector('.lp-m');
      function fail(e) { msg.textContent = e.message; msg.className = 'lp-m err'; }
      var inp = el.querySelector('input');
      function go(files) {
        msg.className = 'lp-m';
        inp.disabled = true;
        upload(leadId, files, function (n, of) {
          msg.textContent = 'Uploading ' + n + ' of ' + of + '… Keep this page open.';
        }).then(function (out) {
          if (changed && out.sent.length) changed(out.sent.length === 1 ? 'Photo added.' : out.sent.length + ' photos added.');
          panel(el, leadId, canAdd, changed, out.failed.length ? { items: out.failed, text: missed(out, files.length) } : null);
        });
      }
      if (inp) inp.addEventListener('change', function () {
        if (inp.files.length) go(Array.prototype.slice.call(inp.files));
      });
      if (left && inp) {
        msg.className = 'lp-m err';
        msg.innerHTML = esc(left.text) + '<br><button type="button" class="lp-add" style="margin-top:8px">Send ' + (left.items.length === 1 ? 'it' : 'them') + ' again</button>';
        msg.querySelector('button').addEventListener('click', function () { go(left.items); });
      }
      Array.prototype.forEach.call(el.querySelectorAll('[data-del]'), function (b) {
        b.addEventListener('click', function () {
          if (!window.confirm('Remove this photo from the lead? It cannot be brought back.')) return;
          fetch('/api/lead-documents/' + b.dataset.del, { method: 'DELETE' }).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || 'The photo was not removed.'); });
          }).then(function () { panel(el, leadId, canAdd, changed); if (changed) changed('Photo removed.'); }).catch(fail);
        });
      });
    }).catch(function () { if (el.isConnected) el.innerHTML = '<div class="lp-m err">The work order photos did not load.</div>'; });
  }

  return { picker: picker, panel: panel };
})();
