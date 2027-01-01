/* What the two signing screens share: fields, the signature box, dates and money.

   var K = SignKit(values, onChange);  K.fld(...), K.chips(...), K.bad(field, message), K.pad(canvas) */
window.SignKit = function (V, changed) {
  var esc = Shell.esc;
  function $(id) { return document.getElementById(id); }
  var K = {
    /* One per page, so a press sent twice is saved once. */
    key: Array.prototype.map.call(crypto.getRandomValues(new Uint8Array(16)), function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''),
    fld: function (k, label, o) {
      o = o || {};
      return '<div class="f" id="w_' + k + '"><label class="lbl" for="f_' + k + '">' + label + (o.opt ? ' <i>(optional)</i>' : '') + '</label>' +
        (o.area ? '<textarea id="f_' + k + '" data-k="' + k + '" maxlength="1000" aria-describedby="m_' + k + '"></textarea>'
          : '<input id="f_' + k + '" data-k="' + k + '" type="' + (o.type || 'text') + '" autocomplete="off" aria-describedby="m_' + k + '"' + (o.mode ? ' inputmode="' + o.mode + '"' : '') +
            (o.max ? ' maxlength="' + o.max + '"' : '') + (o.caps ? ' autocapitalize="characters" spellcheck="false" style="text-transform:uppercase"' : '') + '>') +
        '<div class="ok" id="o_' + k + '" role="status"></div><div class="m" id="m_' + k + '"></div></div>';
    },
    chips: function (k, label, list) {
      return '<div class="f" id="w_' + k + '"><fieldset style="margin:0" aria-describedby="m_' + k + '"><legend class="lbl">' + label + '</legend><div class="ch">' + list.map(function (o) {
        return '<label><input type="radio" name="r_' + k + '" data-k="' + k + '" value="' + esc(o[0]) + '"><span>' + esc(o[1]) + '</span></label>';
      }).join('') + '</div></fieldset><div class="m" id="m_' + k + '"></div></div>';
    },
    /** Put the starting answers on the screen, and keep V in step from there. */
    fill: function (box, values) {
      Object.keys(values).forEach(function (k) {
        V[k] = values[k];
        var i = $('f_' + k); if (i) i.value = V[k];
        /* Compared, never put in a selector: a note can hold line breaks and quotes. */
        Array.prototype.forEach.call(document.getElementsByName('r_' + k), function (r) { r.checked = r.value === String(V[k]); });
      });
      box.addEventListener('input', function (e) {
        var k = e.target.dataset.k; if (!k) return;
        V[k] = e.target.value; K.bad(k, ''); changed(k);
      });
    },
    bad: function (k, msg) {
      var w = $('w_' + k); if (!w) return;
      w.classList.toggle('bad', !!msg); $('m_' + k).textContent = msg || '';
      var i = $('f_' + k); if (i) { if (msg) i.setAttribute('aria-invalid', 'true'); else i.removeAttribute('aria-invalid'); }
    },
    go: function (k) { var w = $('w_' + k); if (!w) return; w.scrollIntoView({ block: 'center' }); var i = $('f_' + k) || w.querySelector('input,button:not([disabled])'); if (i) i.focus({ preventScroll: true }); },
    /** The camera button under a VIN. What it reads goes in as if it was typed. */
    scan: function (k) {
      var w = $('w_' + k), h = document.createElement('div'); w.insertBefore(h, $('o_' + k));
      VinScan.button(h, { cls: 'btn ghost', solid: 'btn', ghost: 'btn ghost', onVin: function (v) { var i = $('f_' + k); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); } });
    },
    /** Mark every answer that is wrong, go to the first, and say if there were none. */
    clear: function (out, err) {
      Array.prototype.forEach.call(document.querySelectorAll('.f.bad'), function (w) { K.bad(w.id.slice(2), ''); });
      out.forEach(function (o) { K.bad(o[0], o[1]); });
      err.textContent = out.length ? (out.length === 1 ? '1 answer still needs' : out.length + ' answers still need') + ' to be filled in or fixed.' : '';
      if (out.length) K.go(out[0][0]);
      return !out.length;
    },
    usd: function (v) { var n = Number(String(v).replace(/[$,\s]/g, '')); return String(v || '').trim() === '' || isNaN(n) ? '' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); },
    mdy: function (v) { return v ? v.slice(5, 7) + '/' + v.slice(8, 10) + '/' + v.slice(0, 4) : ''; },
    tel: function (v) { var d = String(v).replace(/\D/g, '').slice(-10); return '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6); },
    head: function (f) {
      return (f.logo ? '<img class="logo" src="' + f.logo + '" alt="' + esc(f.name) + '">' : '') + '<h1 tabindex="-1">' + esc(f.title) + '</h1>' +
        '<p class="sub">' + esc(f.name) + '<br>' + esc(f.address).replace(/\n/g, '<br>') + '<br>' + esc(f.phone) + (f.fed ? '<br>Federal ID ' + esc(f.fed) : '') + '</p>';
    },
    rows: function (list) {
      return list.filter(function (r) { return String(r[1] || '').trim(); }).map(function (r) { return '<div><dt>' + r[0] + '</dt><dd>' + esc(String(r[1]).trim()) + '</dd></div>'; }).join('');
    },
    terms: function (blocks, kept) {
      return blocks.map(function (b, i) {
        var t = (b.heading ? '<h2>' + esc(b.heading) + '</h2>' : '') + '<p>' + esc(b.body) + '</p>';
        return b.kind === 'initial' ? '<div class="ini">' + t + '<label class="lbl" for="ini' + i + '">Your initials</label><input type="text" data-ini="1" id="ini' + i + '" maxlength="8" autocomplete="off" value="' + esc((kept || [])[i] || '') + '"></div>' : t;
      }).join('');
    },
    /** What the customer has initialed so far, by paragraph. */
    kept: function () { var o = []; Array.prototype.forEach.call(document.querySelectorAll('[data-ini]'), function (i) { o[Number(i.id.slice(3))] = i.value; }); return o; },
    /** The customer's part is finished, or [what is wrong, where]. */
    unsigned: function (pad) {
      var ini = Array.prototype.slice.call(document.querySelectorAll('[data-ini]')), blank = ini.filter(function (i) { return !i.value.trim(); })[0];
      if (blank) return ['Add your initials in the marked box.', blank];
      if (ini.some(function (i) { return i.value.trim().toUpperCase() !== ini[0].value.trim().toUpperCase(); })) return ['The initials are not the same in each box.', ini[0]];
      if (!/\S+\s+\S+/.test($('signer').value.trim())) return ['Type your first and last name.', $('signer')];
      if (!pad.inked()) return ['Please sign in the box.'];
      if (!$('cText').checked && !$('cEmail').checked && !$('cNone').checked) return ['Pick how you would like your copy.'];
      return null;
    },
    initials: function () { var i = document.querySelector('[data-ini]'); return i ? i.value : ''; },
    copies: function (phone, email, canText) {
      $('tPhone').textContent = K.tel(phone); $('tEmail').textContent = email || '';
      $('oText').hidden = !canText; $('oEmail').hidden = !String(email || '').trim();
      if ($('oText').hidden) $('cText').checked = false;
      if ($('oEmail').hidden) $('cEmail').checked = false;
    },
    offline: function (e, press) { return e.message === 'Failed to fetch' || e.message === 'Load failed' ? 'No connection. Nothing was lost. ' + press : e.message; },
    /** A transparent PNG, so the server can tell ink from an empty box. */
    pad: function (c) {
      var x = c.getContext('2d'), down = false, inked = false;
      function size() {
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
      window.addEventListener('resize', function () { if (!inked) size(); });
      return { size: size, inked: function () { return inked; }, png: function () { return c.toDataURL('image/png'); } };
    }
  };
  $('cNone').addEventListener('change', function () { if (this.checked) $('cText').checked = $('cEmail').checked = false; });
  ['cText', 'cEmail'].forEach(function (id) { $(id).addEventListener('change', function () { if (this.checked) $('cNone').checked = false; }); });
  return K;
};
