/* Reading a VIN off the barcode with the phone's camera. Used by check-in, the work
   order, a lead's information and the new lead forms.

   VinScan.button(host, { onVin: fn(vin), cls, solid, ghost })  a button that opens the camera under it
   VinScan.start(area, { onVin: fn })                           the camera on its own
   VinScan.can is false where there is no rear camera worth using; draw nothing there. */
window.VinScan = (function () {
  var STREAM = null, READER = null, SCAN_TIMER = null, AREA = null, ON = null;
  /* getUserMedia needs a secure origin; only phones have a rear camera worth
     pointing at a door jamb. */
  var HAS_MEDIA = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  var SECURE = window.isSecureContext || location.protocol === 'https:' || location.hostname === 'localhost';
  var TOUCH = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
  var CAN_SCAN = HAS_MEDIA && SECURE && TOUCH;
  var ZXING = null, ZXING_LOADING = null;
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }

  var CSS = '.scanwrap{position:relative;margin-top:12px;width:100%;height:44vh;max-height:340px;border-radius:6px;overflow:hidden;background:#000}' +
    '.scanwrap video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;background:#000}' +
    '.reticle{position:absolute;left:7%;right:7%;top:36%;height:28%;border:2px solid #d9a441;border-radius:4px;pointer-events:none;box-shadow:0 0 0 9999px rgba(11,16,25,.35)}' +
    '.scanbar{display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap}.scanbar button{min-height:44px}#scanHint{margin-top:8px}';
  function css() { if (!$('vsCss')) { var s = document.createElement('style'); s.id = 'vsCss'; s.textContent = CSS; document.head.insertBefore(s, document.head.firstChild); } }

  /* --------------------------------------------------------------- scanning */

  /**
   * One reader for every platform. Safari has no BarcodeDetector and Chrome's
   * is inconsistent on VIN labels, so ZXing does the work everywhere — it
   * reads Code 39, Code 128, Data Matrix, PDF417 and QR.
   *
   * Served from this box, not a CDN. It used to load from jsdelivr with unpkg
   * behind it, on the theory that a shop's wifi blocking one should not kill
   * check-in — and then the security pass set `script-src 'self'`, which blocks
   * both. Scanning stopped working and the page had no way to say why.
   *
   * Vendoring it fixes that in the direction that keeps the header strict: a
   * shop's wifi cannot block a file that comes off the same server as the page,
   * and no third-party script runs on the one screen a shop's customers touch.
   */
  var ZXING_URLS = ['/vendor/zxing-0.21.3.min.js'];

  function loadZXing() {
    if (ZXING) return Promise.resolve(ZXING);
    if (ZXING_LOADING) return ZXING_LOADING;

    ZXING_LOADING = ZXING_URLS.reduce(function (chain, url) {
      return chain.catch(function () {
        return new Promise(function (resolve, reject) {
          var s = document.createElement('script');
          s.src = url;
          s.async = true;
          s.onload = function () {
            ZXING = window.ZXing || null;
            ZXING ? resolve(ZXING) : reject(new Error('loaded but empty'));
          };
          s.onerror = function () { reject(new Error('blocked')); };
          document.head.appendChild(s);
        });
      });
    }, Promise.reject(new Error('start')));

    return ZXING_LOADING;
  }

  function startCamera(el, o) {
    stopCamera();
    var area = AREA = el; ON = o.onVin;
    area.innerHTML =
      '<div class="scanwrap"><video id="cam" playsinline autoplay muted></video>' +
      '<div class="reticle" aria-hidden="true"></div></div>' +
      '<div class="scanbar">' +
      '<button type="button" class="' + (o.solid || 'btn btn-solid') + '" id="grabFrame">' +
      (ZXING ? 'Read it now' : 'Loading reader…') + '</button>' +
      '<button type="button" class="' + (o.ghost || 'btn btn-ghost') + '" id="stopCam">Stop</button>' +
      '<button type="button" class="' + (o.ghost || 'btn btn-ghost') + '" id="torch" hidden>Light</button>' +
      '</div><div class="hint" id="scanHint" role="status" aria-live="polite">Starting the camera…</div>';

    $('stopCam').addEventListener('click', function () {
      stopCamera();
      area.innerHTML = '';
    });
    $('grabFrame').addEventListener('click', function () { readNow(); });
    if (!ZXING) {
      loadZXing().then(function () {
        var g = $('grabFrame');
        if (g) g.textContent = 'Read it now';
      }).catch(function () {});
    }

    var v = $('cam');
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.muted = true;

    setHint('Loading the reader…');

    loadZXing().then(function (Z) {
      /* Stopped, or the form was closed, while the reader was loading. */
      if (!document.contains(v)) return null;
      READER = new Z.BrowserMultiFormatReader(null, { delayBetweenScanAttempts: 200 });
      setHint('Fill the box with the barcode or QR code. It reads on its own — or tap Read it now.');

      return READER.decodeFromConstraints(
        {
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          }
        },
        v,
        function (result) {
          if (!result) return;
          var vin = pickVin([result.getText()]);
          if (vin) { accept(vin); return; }
          setHint('Read a code, but no VIN in it: “' +
            String(result.getText()).slice(0, 28) + '”. Try the door-jamb label.');
        }
      );
    }).then(function () {
      if (!document.contains(v)) { stopCamera(); return; }
      STREAM = ($('cam') && $('cam').srcObject) || null;
      offerTorch();
      var g = $('grabFrame');
      if (g) g.textContent = 'Read it now';

      // Poll the cropped, upscaled reticle — this is what actually catches
      // dense VIN barcodes; the library's own loop reads the whole frame.
      SCAN_TIMER = setInterval(function () {
        var v = $('cam');
        if (!v) { stopCamera(); return; }
        if (!v.videoWidth || !ZXING) return;
        var text = zxingDecode(frameCanvas(v, [0.07, 0.36, 0.86, 0.28], 2, false), false);
        if (!text) return;
        var vin = pickVin([text]);
        if (vin) accept(vin);
      }, 600);
    }).catch(function (err) {
      var name = err && err.name;
      var why = name === 'NotAllowedError'
        ? 'Camera permission was declined. Settings → Safari → Camera → Allow, then reload.'
        : name === 'NotFoundError' || name === 'OverconstrainedError'
          ? 'No rear camera available. Type the VIN instead.'
          : String(err && err.message) === 'blocked' || String(err && err.message) === 'loaded but empty'
            ? 'The barcode reader could not download. Check the phone has internet, or type the VIN.'
            : 'Could not start the camera. Type the VIN instead.';
      area.innerHTML = '<div class="hint warn">' + esc(why) + '</div>';
    });
  }

  /** Some phones expose a torch; VIN plates in a dark bay need it. */
  function offerTorch() {
    if (!STREAM) return;
    var track = STREAM.getVideoTracks()[0];
    if (!track || !track.getCapabilities) return;
    var caps = {};
    try { caps = track.getCapabilities(); } catch (e) { return; }
    if (!caps.torch) return;

    var btn = $('torch');
    if (!btn) return;
    btn.hidden = false;
    var on = false;
    btn.addEventListener('click', function () {
      on = !on;
      track.applyConstraints({ advanced: [{ torch: on }] }).catch(function () {});
      btn.textContent = on ? 'Light off' : 'Light';
    });
  }

  /**
   * Decode a canvas with ZXing's low-level reader. BrowserMultiFormatReader
   * does not expose decodeFromCanvas on every build, so this goes straight to
   * MultiFormatReader, which is present in all of them.
   */
  function zxingDecode(canvas, invert) {
    var Z = ZXING;
    if (!Z || !Z.MultiFormatReader) return null;

    var hints = new Map();
    hints.set(Z.DecodeHintType.TRY_HARDER, true);
    hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [
      Z.BarcodeFormat.CODE_39, Z.BarcodeFormat.CODE_128, Z.BarcodeFormat.CODE_93,
      Z.BarcodeFormat.DATA_MATRIX, Z.BarcodeFormat.PDF_417, Z.BarcodeFormat.QR_CODE,
      Z.BarcodeFormat.ITF
    ]);

    var reader = new Z.MultiFormatReader();
    reader.setHints(hints);

    try {
      var src = new Z.HTMLCanvasElementLuminanceSource(canvas);
      if (invert && src.invert) src = src.invert();
      var bmp = new Z.BinaryBitmap(new Z.HybridBinarizer(src));
      var res = reader.decode(bmp);
      return res ? res.getText() : null;
    } catch (err) {
      return null;   // NotFoundException is the normal miss
    }
  }

  /** Copy a region of the video into a canvas, optionally scaled or turned. */
  function frameCanvas(v, region, scale, rotate) {
    var sx = region ? v.videoWidth * region[0] : 0;
    var sy = region ? v.videoHeight * region[1] : 0;
    var sw = region ? v.videoWidth * region[2] : v.videoWidth;
    var sh = region ? v.videoHeight * region[3] : v.videoHeight;
    var k = scale || 1;

    var canvas = document.createElement('canvas');
    var ctx;
    if (rotate) {
      canvas.width = Math.round(sh * k);
      canvas.height = Math.round(sw * k);
      ctx = canvas.getContext('2d');
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(v, sx, sy, sw, sh, -(sw * k) / 2, -(sh * k) / 2, sw * k, sh * k);
    } else {
      canvas.width = Math.round(sw * k);
      canvas.height = Math.round(sh * k);
      ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(v, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    }
    return canvas;
  }

  /**
   * Manual capture. VIN labels defeat a single straight read: they are dense
   * Code 39, often printed vertically on a door jamb, and sometimes light on
   * dark. So the frame is tried several ways before giving up.
   */
  function readNow() {
    var v = $('cam');
    if (!v || !v.videoWidth) { setHint('Camera is still starting.'); return; }

    if (!ZXING) {
      setHint('Still loading the reader…');
      loadZXing().then(function () { readNow(); })
        .catch(function () { setHint('The reader could not download. Type the VIN.'); });
      return;
    }

    setHint('Reading…');

    var RETICLE = [0.07, 0.36, 0.86, 0.28];
    var attempts = [
      [RETICLE, 2, false, false],
      [RETICLE, 2, false, true],
      [RETICLE, 3, false, false],
      [null, 1, false, false],
      [null, 1.5, false, false],
      [RETICLE, 2, true, false],
      [null, 1, true, false],
      [RETICLE, 2, true, true]
    ];

    var seen = [];

    for (var i = 0; i < attempts.length; i++) {
      var a = attempts[i];
      var canvas = frameCanvas(v, a[0], a[1], a[3]);
      var text = zxingDecode(canvas, a[2]);
      if (!text) continue;
      seen.push(text);
      var vin = pickVin([text]);
      if (vin) { accept(vin); return; }
    }

    if ('BarcodeDetector' in window) {
      new window.BarcodeDetector({
        formats: ['code_39', 'code_128', 'data_matrix', 'pdf417', 'qr_code']
      }).detect(frameCanvas(v, null, 1, false)).then(function (found) {
        var vin = pickVin(found.map(function (x) { return x.rawValue; }));
        if (vin) return accept(vin);
        report(seen.concat(found.map(function (x) { return x.rawValue; })));
      }).catch(function () { report(seen); });
      return;
    }

    report(seen);
  }

  function report(seen) {
    if (seen.length) {
      setHint('Read “' + String(seen[0]).slice(0, 34) + '” — no VIN in it. ' +
        'Try the door-jamb label rather than the windscreen.');
    } else {
      setHint('Nothing readable. Fill the box with the barcode, hold the phone 6–10 inches away, ' +
        'keep the label flat, and use Light if the bay is dark.');
    }
  }

  function setHint(t) { var h = $('scanHint'); if (h) h.textContent = t; }

  /**
   * A VIN is 17 characters and never contains I, O or Q. GM and VW door-jamb
   * barcodes often carry extra fields, and some QR codes wrap the VIN in a
   * URL or a key=value blob, so the VIN is extracted rather than assumed.
   */
  function pickVin(values) {
    for (var i = 0; i < values.length; i++) {
      var s = String(values[i] || '').toUpperCase();

      // explicit VIN field, e.g. "VIN=1G1..." or "vin:1G1..."
      var tagged = /VIN[\s:=]*([A-HJ-NPR-Z0-9]{17})/.exec(s);
      if (tagged) return tagged[1];

      // otherwise the first 17-character run that looks like a VIN
      var runs = s.replace(/[^A-HJ-NPR-Z0-9]+/g, ' ').split(' ');
      for (var j = 0; j < runs.length; j++) {
        if (runs[j].length === 17 && /^[A-HJ-NPR-Z0-9]{17}$/.test(runs[j])) return runs[j];
      }
      // a long field with the VIN embedded (some Toyota labels)
      var loose = /[A-HJ-NPR-Z0-9]{17}/.exec(s.replace(/[^A-HJ-NPR-Z0-9]/g, ''));
      if (loose && s.replace(/[^A-HJ-NPR-Z0-9]/g, '').length <= 30) return loose[0];
    }
    return null;
  }

  function accept(vin) {
    var done = ON, area = AREA;
    stopCamera();
    if (area) area.innerHTML = '';
    if (done) done(vin);
  }

  function stopCamera() {
    if (SCAN_TIMER) { clearInterval(SCAN_TIMER); SCAN_TIMER = null; }
    if (READER) {
      try { READER.reset(); } catch (e) { /* already stopped */ }
      READER = null;
    }
    if (STREAM) { STREAM.getTracks().forEach(function (t) { t.stop(); }); STREAM = null; }
  }

  function button(host, o) {
    if (!host || !CAN_SCAN) return;
    css();
    host.innerHTML = '<button type="button" class="' + (o.cls || o.ghost || 'btn btn-ghost') + '">Scan the VIN barcode</button><div></div>';
    host.firstChild.addEventListener('click', function () { startCamera(host.lastChild, o); });
  }
  window.addEventListener('pagehide', stopCamera);
  return { can: CAN_SCAN, warm: loadZXing, start: startCamera, stop: stopCamera, button: button };
})();
