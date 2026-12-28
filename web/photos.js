/**
 * Client-side image pipeline.
 *
 * Photos are resized in the browser before they are uploaded: a 2048px long
 * edge for the record, and a 400px thumbnail for grids. A 4 MB phone photo
 * becomes about 350 KB, so uploads finish on shop wifi and a file with two
 * hundred photos does not take a minute to open.
 *
 * One picture is opened at a time. An iPhone gives a page a fixed amount of
 * memory, and opening ten at once used it up: the resize failed and the
 * originals were sent instead.
 *
 * window.Photos.prepare(File) -> { full: Blob, thumb: Blob, width, height }
 * window.Photos.take(files)   -> the pictures, made ready, for a form to hold
 * window.Photos.send(items)   -> uploads them one per request, with retries
 */
window.Photos = (function () {
  var FULL_EDGE = 2048;
  var THUMB_EDGE = 400;
  var FULL_QUALITY = 0.82;
  var THUMB_QUALITY = 0.7;

  function isImage(file) {
    return file && /^image\//.test(file.type) && !/heic|heif/i.test(file.type);
  }

  /** HEIC comes off iPhones when the camera is set to "High Efficiency". */
  function isHeic(file) {
    return file && (/heic|heif/i.test(file.type) || /\.hei[cf]$/i.test(file.name || ''));
  }

  /* An <img> first: Safari opens a large photo that way in far less memory, and
     every browser in use turns it the right way up. It reads HEIC on an iPhone. */
  function open(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      function done() { URL.revokeObjectURL(url); img.src = ''; }
      img.onload = function () { resolve({ src: img, w: img.naturalWidth, h: img.naturalHeight, done: done }); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('unreadable image')); };
      img.src = url;
    }).catch(function (e) {
      if (!window.createImageBitmap) throw e;
      return createImageBitmap(file, { imageOrientation: 'from-image' }).then(function (b) {
        return { src: b, w: b.width, h: b.height, done: function () { if (b.close) b.close(); } };
      });
    });
  }

  function draw(source, w, h, edge) {
    var k = Math.min(1, edge / Math.max(w, h));
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * k));
    canvas.height = Math.max(1, Math.round(h * k));
    var ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  function toJpeg(canvas, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (b) { if (b) resolve(b); else reject(new Error('no image made')); }, 'image/jpeg', quality);
    });
  }

  /* Safari keeps a canvas's memory until it is made empty. */
  function free(canvas) { if (canvas) { canvas.width = 0; canvas.height = 0; } }

  /**
   * Returns the pair to upload. Anything that is not a decodable image — a PDF,
   * a HEIC the browser cannot read — passes through untouched.
   */
  function prepare(file) {
    var asIs = { full: file, thumb: null, width: null, height: null, passthrough: true, heic: isHeic(file) };
    if (!isImage(file) && !isHeic(file)) return Promise.resolve(asIs);

    var big = null, small = null, pic = null;
    return open(file).then(function (p) {
      pic = p;
      big = draw(p.src, p.w, p.h, FULL_EDGE);
      small = draw(big, big.width, big.height, THUMB_EDGE);
      return toJpeg(big, FULL_QUALITY).then(function (full) {
        return toJpeg(small, THUMB_QUALITY).then(function (thumb) {
          return { full: full, thumb: thumb, width: big.width, height: big.height,
            passthrough: false, originalBytes: file.size, bytes: full.size };
        });
      });
    }).catch(function () { return asIs; }).then(function (out) {
      free(big); free(small);
      if (pic) pic.done();
      return out;
    });
  }

  function id() {
    var a = new Uint8Array(12);
    crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (n) { return ('0' + n.toString(16)).slice(-2); }).join('');
  }

  /* One after another, whoever asks: two pickers on one page share the memory. */
  var LINE = Promise.resolve();
  function inLine(fn) {
    var p = LINE.then(fn);
    LINE = p.catch(function () {});
    return p;
  }

  /**
   * Make pictures ready while the form is still being filled in. Answers
   * [{ file, prepared, up, url }], where url is the small version for a preview:
   * showing full-size originals is what made a phone reload the page.
   */
  var TAKEN = Promise.resolve();
  function take(files) {
    var list = Array.prototype.slice.call(files), out = [];
    var p = list.reduce(function (p, file) {
      return p.then(function () { return inLine(function () { return prepare(file); }); }).then(function (r) {
        out.push({ file: file, prepared: r, up: id(), url: URL.createObjectURL(r.thumb || r.full) });
      });
    }, Promise.resolve()).then(function () { return out; });
    TAKEN = Promise.all([TAKEN, p]);
    return p;
  }
  /** Resolves once everything handed to take() so far is ready, and its page has it. */
  function settled() { return TAKEN.then(function () { return wait(0); }); }

  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* Resolves { ok, j } or { ok:false, error, again }. `again` means the network
     or a busy server was at fault, so the same photo is worth another try. */
  function post(url, fd, size) {
    var ctl = window.AbortController ? new AbortController() : null;
    var t = ctl && setTimeout(function () { ctl.abort(); }, 60000 + size / 20);
    return fetch(url, { method: 'POST', body: fd, signal: ctl ? ctl.signal : undefined }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.ok) return { ok: true, j: j };
        return { ok: false, again: r.status === 429 || r.status >= 500, stop: r.status === 401,
          error: r.status === 401 ? 'You are signed out. Sign in and send the photos again.'
            : j.error || (r.status === 413 ? 'That file is too large.' : 'The server did not accept it.') };
      });
    }).catch(function () {
      return { ok: false, again: true, error: 'The connection dropped.' };
    }).then(function (res) { clearTimeout(t); return res; });
  }

  var PAUSES = [1000, 3000, 7000];

  /**
   * Upload one file per request. A dropped signal costs one photo, which is
   * tried again; the ones already sent stay sent.
   *
   * items: Files, or what take() answered, or the `failed` of an earlier send.
   * opt: { url, fields, onStep(n, total) }
   * Answers { sent: [answer], failed: [item], error }. Never rejects.
   */
  function send(items, opt) {
    var list = Array.prototype.map.call(items, function (it) { return it.up ? it : { file: it, up: id() }; });
    var out = { sent: [], failed: [], error: null }, batch = id(), lostInARow = 0, stop = false;

    function one(it, n) {
      if (stop) { out.failed.push(it); return Promise.resolve(); }
      if (opt.onStep) opt.onStep(n + 1, list.length);
      return (it.prepared ? Promise.resolve(it.prepared) : inLine(function () { return prepare(it.file); })).then(function (ready) {
        var url = opt.url + (opt.url.indexOf('?') < 0 ? '?' : '&') + 'up=' + it.up + '&batch=' + batch;
        function attempt(k) {
          var fd = new FormData();
          Object.keys(opt.fields || {}).forEach(function (f) { if (opt.fields[f]) fd.append(f, opt.fields[f]); });
          appendTo(fd, 0, it.file, ready);
          return post(url, fd, ready.full.size).then(function (res) {
            if (res.ok || !res.again || k >= PAUSES.length) return res;
            return wait(PAUSES[k]).then(function () { return attempt(k + 1); });
          });
        }
        return attempt(0);
      }).then(function (res) {
        if (res.ok) { out.sent.push(res.j); lostInARow = 0; return; }
        out.failed.push(it);
        out.error = res.error;
        lostInARow = res.again ? lostInARow + 1 : 0;
        /* Two photos lost after four tries each: there is no signal. */
        if (res.stop || lostInARow >= 2) stop = true;
      });
    }

    return list.reduce(function (p, it, n) { return p.then(function () { return one(it, n); }); }, Promise.resolve())
      .then(function () { return out; });
  }

  /** Build a FormData for the document upload endpoint. */
  function appendTo(fd, index, file, prepared) {
    var base = (file.name || 'photo.jpg').replace(/\.[^.]+$/, '');
    if (prepared.passthrough) {
      fd.append('file' + index, prepared.full, file.name || 'file');
      return;
    }
    fd.append('file' + index, prepared.full, base + '.jpg');
    if (prepared.thumb) fd.append('thumb' + index, prepared.thumb, base + '.thumb.jpg');
    if (prepared.width) fd.append('dim' + index, prepared.width + 'x' + prepared.height);
  }

  function bytes(n) {
    if (n == null) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  return {
    prepare: prepare, take: take, settled: settled, send: send,
    isImage: isImage, isHeic: isHeic, bytes: bytes,
    FULL_EDGE: FULL_EDGE, THUMB_EDGE: THUMB_EDGE
  };
})();
