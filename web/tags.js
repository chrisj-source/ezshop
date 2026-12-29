/* The @ picker: type @ in a note, pick a person. Used by the board and the lead record. */
(function () {
  function esc(s) { return Shell.esc(s); }
  var st = document.createElement('style');
  st.textContent = ".taglist { position:absolute; left:0; right:0; top:100%; z-index:40; max-height:220px; overflow:auto; background:var(--surf); border:1px solid var(--line); border-radius:6px; box-shadow:0 10px 30px rgba(0,0,0,.5); margin-top:2px; } .tagopt { padding:7px 10px; cursor:pointer; font:400 12.5px var(--font); display:flex; gap:8px; align-items:baseline; } .tagopt strong { font-weight:600; color:var(--acc2); } .tagopt span { color:var(--dim); } .tagopt.on, .tagopt:hover { background:var(--chip); }";
  document.head.appendChild(st);

  function wireTagPicker(box, list, people) {
    if (!box || !list || !people.length) return;

    var open = false, items = [], active = 0, from = -1;

    function close() {
      open = false; list.hidden = true; list.innerHTML = '';
      box.setAttribute('aria-expanded', 'false');
    }

    /* The @word immediately before the caret, or null. */
    function token() {
      var upto = box.value.slice(0, box.selectionStart);
      var m = /(^|[\s(])@([A-Za-z0-9]*)$/.exec(upto);
      if (!m) return null;
      return { q: m[2], at: box.selectionStart - m[2].length - 1 };
    }

    /* Prefix match on the whole name, each word of it, and the handle — so
       "chr" finds Chris Johnson, "joh" finds him too, and "chrisj" finds him
       exactly. Ordered so the closest match is first and Enter is safe. */
    function match(q) {
      var s = q.toLowerCase();
      if (!s) return people.slice(0, 8);
      var score = function (p) {
        var h = (p.handle || '').toLowerCase(), n = p.name.toLowerCase();
        if (h === s) return 0;
        if (h.indexOf(s) === 0) return 1;
        if (n.indexOf(s) === 0) return 2;
        if (n.split(/\s+/).some(function (w) { return w.indexOf(s) === 0; })) return 3;
        return n.indexOf(s) >= 0 ? 4 : 99;
      };
      return people.map(function (p) { return { p: p, s: score(p) }; })
        .filter(function (x) { return x.s < 99; })
        .sort(function (a, b) { return a.s - b.s || a.p.name.localeCompare(b.p.name); })
        .slice(0, 8).map(function (x) { return x.p; });
    }

    function paint() {
      list.innerHTML = items.map(function (p, i) {
        return '<div class="tagopt' + (i === active ? ' on' : '') + '" role="option" ' +
          'aria-selected="' + (i === active ? 'true' : 'false') + '" data-i="' + i + '">' +
          '<strong>@' + esc(p.handle || '') + '</strong> <span>' + esc(p.name) + '</span></div>';
      }).join('');
      list.hidden = false;
      box.setAttribute('aria-expanded', 'true');
    }

    function refresh() {
      var t = token();
      if (!t) return close();
      items = match(t.q);
      if (!items.length) return close();
      from = t.at; active = 0; open = true; paint();
    }

    function choose(i) {
      var p = items[i];
      if (!p) return;
      var before = box.value.slice(0, from);
      var after = box.value.slice(box.selectionStart);
      var ins = '@' + (p.handle || p.name.replace(/\s+/g, '')) + ' ';
      box.value = before + ins + after;
      var caret = before.length + ins.length;
      box.setSelectionRange(caret, caret);
      close();
      box.focus();
    }

    box.addEventListener('input', refresh);
    box.addEventListener('click', refresh);

    box.addEventListener('keydown', function (e) {
      if (!open) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; paint(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; paint(); }
      /* Enter picks only while the list is open; otherwise it is a newline,
         which is what somebody writing a paragraph expects. */
      else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); choose(active); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });

    list.addEventListener('mousedown', function (e) {
      /* mousedown, not click: the textarea must not lose focus first. */
      var opt = e.target.closest('[data-i]');
      if (!opt) return;
      e.preventDefault();
      choose(Number(opt.dataset.i));
    });

    box.addEventListener('blur', function () { setTimeout(close, 120); });
  }

  window.Tags = { wire: wireTagPicker };
})();
