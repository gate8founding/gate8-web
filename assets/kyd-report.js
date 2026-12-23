/*
 * GATE8 · Know Your Digits™ report builders.
 *   KYDReport.buildPdf(jsPDF, data, assets)  -> jsPDF document (branded A4 report)
 *   KYDReport.drawCard(ctx, data, assets, W, H) -> paints the branded barcode image onto a canvas
 *
 * data   = { name, dateText, digits:[{n,t}], ratings:[one per digit], notes:[one per digit],
 *            order:[digit indexes, top priority first], colours:[hex per digit], fields:{...} }
 *          Works for any number of digits (the tool currently uses 8).
 * assets = { fonts:{ key: base64 TTF }, logoDark: dataURL, logoLight: dataURL }   (PDF)
 *          { logoLight: HTMLImageElement }                                          (canvas card)
 */
(function (root) {
  'use strict';

  var C = {
    ink: '#0A0A0A', ink2: '#161618', ink3: '#232327', bone: '#F4F1EC', bone2: '#E7E2D8',
    dirt: '#8E8A82', dirtDeep: '#4A4640', cyan: '#16D4C6', magenta: '#FF04FF', lime: '#D2FF00', white: '#FFFFFF'
  };
  var PW = 210, PH = 297, M = 16, CW = PW - 2 * M;   // A4 in mm, margins, content width
  var PT = 0.3528;                                    // mm per point

  /* ---------- small helpers ---------- */
  function rgb(h) { var n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  function mix(a, b, t) { var x = rgb(a), y = rgb(b); return '#' + [0, 1, 2].map(function (i) { return ('0' + Math.round(x[i] + (y[i] - x[i]) * t).toString(16)).slice(-2); }).join(''); }
  function clean(s) {
    return String(s == null ? '' : s)
      .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '')   // emoji: the brand fonts have no glyphs for them
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
      .replace(/\r\n?/g, '\n').trim();
  }
  function pngSize(dataUrl) {
    var b = atob(dataUrl.split(',')[1].slice(0, 64));
    var u = function (o) { return ((b.charCodeAt(o) << 24) | (b.charCodeAt(o + 1) << 16) | (b.charCodeAt(o + 2) << 8) | b.charCodeAt(o + 3)) >>> 0; };
    return { w: u(16), h: u(20) };
  }
  function average(r) { return r.reduce(function (a, b) { return a + (b || 0); }, 0) / r.filter(function (v) { return v != null; }).length; }

  /* ---------- barcode geometry (shared by the PDF and the image) ----------
     Each digit is a group of bars. Bar COUNT = score (1-10). Bar THICKNESS = priority (P1 thickest). */
  function barcode(data, width) {
    var n = data.digits.length;
    var slot = width / n, tMax = slot * 0.0715, tMin = slot * 0.0255, gap = slot * 0.0179;
    var bars = [], labels = [];
    for (var i = 0; i < n; i++) {
      var v = data.ratings[i], rank = data.order.indexOf(i);
      var thick = tMax - rank * (tMax - tMin) / (n - 1), count = v == null ? 1 : v;
      var groupW = count * thick + (count - 1) * gap, gx = i * slot + (slot - groupW) / 2;
      for (var b = 0; b < count; b++) bars.push({ x: gx + b * (thick + gap), w: thick, colour: data.colours[i], faded: v == null });
      labels.push({ cx: i * slot + slot / 2, num: data.digits[i].n, pri: 'P' + (rank + 1) });
    }
    return { bars: bars, labels: labels };
  }

  /* =====================================================================
     PDF
     ===================================================================== */
  function buildPdf(jsPDF, data, assets) {
    var doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait', compress: true });
    var F = { xb: 'PoppinsXB', b: 'PoppinsB', sb: 'PoppinsSB', r: 'ArchivoR', rb: 'ArchivoB', m: 'MonoM' };
    var files = { xb: 'Poppins-ExtraBold', b: 'Poppins-Bold', sb: 'Poppins-SemiBold', r: 'Archivo-Regular', rb: 'Archivo-Bold', m: 'JetBrainsMono-Medium' };
    Object.keys(files).forEach(function (k) {
      doc.addFileToVFS(files[k] + '.ttf', assets.fonts[k]);
      doc.addFont(files[k] + '.ttf', F[k], 'normal');
    });
    doc.setProperties({
      title: 'Know Your Digits - ' + data.name, subject: 'Know Your Digits personal report', author: 'GATE8',
      creator: 'wearegate8.com', keywords: 'GATE8, Know Your Digits'
    });

    var logoDark = assets.logoDark, logoLight = assets.logoLight;
    var ls = pngSize(logoDark), LR = ls.w / ls.h;

    var y = 0;
    var fill = function (hex) { var c = rgb(hex); doc.setFillColor(c[0], c[1], c[2]); };
    var stroke = function (hex, w) { var c = rgb(hex); doc.setDrawColor(c[0], c[1], c[2]); doc.setLineWidth(w == null ? 0.25 : w); };
    var ink = function (hex) { var c = rgb(hex); doc.setTextColor(c[0], c[1], c[2]); };

    // Draws text with its top edge at y. Returns the height used (mm).
    function T(str, x, ty, o) {
      o = o || {};
      doc.setFont(F[o.font || 'r'], 'normal'); doc.setFontSize(o.size || 9); ink(o.color || C.ink);
      doc.setCharSpace(o.track || 0);
      var lh = o.lh || 1.3, lines = o.maxW ? doc.splitTextToSize(str, o.maxW) : String(str).split('\n');
      doc.text(lines, x, ty, { align: o.align || 'left', baseline: 'top', lineHeightFactor: lh });
      doc.setCharSpace(0);
      return lines.length * (o.size || 9) * PT * lh;
    }
    function measure(str, size, font, maxW, lh) {
      doc.setFont(F[font || 'r'], 'normal'); doc.setFontSize(size);
      return doc.splitTextToSize(str, maxW).length * size * PT * (lh || 1.3);
    }
    function rrect(x, ry, w, h, r, hex, line) {
      fill(hex); if (line) stroke(line, 0.25);
      doc.roundedRect(x, ry, w, h, r, r, line ? 'FD' : 'F');
    }
    function card(x, cy, w, h, accent) {
      rrect(x, cy, w, h, 2, C.white, C.bone2);
      if (accent) { fill(accent); doc.rect(x, cy + 2, 1.3, h - 4, 'F'); }
    }
    function page(bg) { fill(bg); doc.rect(0, 0, PW, PH, 'F'); }

    function header() {
      page(C.bone);
      doc.addImage(logoDark, 'PNG', M, 9, 10 * LR, 10);
      T('KNOW YOUR DIGITS\u2122 \u00b7 REPORT', PW - M, 10.5, { font: 'm', size: 6.5, color: C.dirtDeep, align: 'right' });
      T(data.dateText, PW - M, 14.5, { font: 'm', size: 6.5, color: C.dirt, align: 'right' });
      stroke(C.bone2, 0.3); doc.line(M, 23, PW - M, 23);
      y = 31;
    }
    function newPage() { doc.addPage(); header(); }
    function ensure(h) { if (y + h > PH - 24) newPage(); }

    function h2(title, sub) {
      ensure(34);   // keep a heading with at least its first card, never stranded at the foot of a page
      y += T(title.toUpperCase(), M, y, { font: 'xb', size: 15, lh: 1.1 }) + 1.2;
      if (sub) y += T(sub, M, y, { font: 'm', size: 6.5, color: C.dirt, track: 0.3 }) + 1.5;
      y += 2.5;
    }

    function drawBarcode(x, by, w, h) {
      var bc = barcode(data, w), bg = C.bone;
      bc.bars.forEach(function (b) {
        fill(b.faded ? mix(b.colour, bg, 0.65) : b.colour);
        doc.rect(x + b.x, by, b.w, h, 'F');
      });
      bc.labels.forEach(function (l) {
        T(l.num, x + l.cx, by + h + 3, { font: 'm', size: 7, color: C.ink, align: 'center' });
        T(l.pri, x + l.cx, by + h + 6.8, { font: 'm', size: 5.8, color: C.dirtDeep, align: 'center' });
      });
    }

    var digitName = function (i) { return data.digits[i].t; };
    var scored = data.ratings.filter(function (v) { return v != null; });
    var hi = -1, lo = -1;
    data.ratings.forEach(function (v, i) { if (v == null) return; if (hi < 0 || v > data.ratings[hi]) hi = i; if (lo < 0 || v < data.ratings[lo]) lo = i; });
    var top = data.order[0];

    /* ---------- COVER ---------- */
    page(C.ink);
    stroke(C.ink2, 0.2);
    for (var gx = 0; gx <= PW; gx += 14) doc.line(gx, 0, gx, PH);
    for (var gy = 0; gy <= PH; gy += 14) doc.line(0, gy, PW, gy);
    doc.addImage(logoLight, 'PNG', M, 16, 16 * LR, 16);
    T('A COURSE BY SHANAZE READE', PW - M, 20, { font: 'm', size: 7, color: C.bone, align: 'right', track: 0.4 });
    T('DISCOVER  \u00b7  UNDERSTAND  \u00b7  ALIGN  \u00b7  LIVE YOU', M, 64, { font: 'm', size: 7.5, color: C.cyan, track: 0.5 });
    T('KNOW YOUR', M, 74, { font: 'xb', size: 46, color: C.bone, lh: 1 });
    // "DIGITS" with the brand's magenta/cyan offset
    [[1.1, 1.1, C.magenta], [-1.1, -1.1, C.cyan], [0, 0, C.bone]].forEach(function (o) { T('DIGITS', M + o[0], 97 + o[1], { font: 'xb', size: 46, color: o[2], lh: 1 }); });
    doc.setFont(F.xb, 'normal'); doc.setFontSize(46);
    T('\u2122', M + doc.getTextWidth('DIGITS') + 3, 98.5, { font: 'b', size: 16, color: C.bone });
    T('PREPARED FOR', M, 128, { font: 'm', size: 7, color: C.dirt, track: 0.5 });
    var nameSize = 22; doc.setFont(F.xb, 'normal'); doc.setFontSize(nameSize);
    while (doc.getTextWidth(data.name.toUpperCase()) > CW && nameSize > 11) { nameSize -= 1; doc.setFontSize(nameSize); }
    T(data.name.toUpperCase(), M, 134, { font: 'xb', size: nameSize, color: C.lime, lh: 1 });
    T(data.dateText, M, 134 + nameSize * PT + 3, { font: 'm', size: 8, color: C.bone });

    // barcode panel
    rrect(M, 170, CW, 78, 3, C.bone);
    drawBarcode(M + 9, 180, CW - 18, 44);
    T('MORE BARS = HIGHER SCORE   \u00b7   THICKER BARS = HIGHER PRIORITY', PW / 2, 238.5, { font: 'm', size: 6, color: C.dirtDeep, align: 'center', track: 0.2 });

    var tx = M; [['KNOW IT.', C.cyan], ['OWN IT.', C.magenta], ['LIVE IT.', C.lime]].forEach(function (p) {
      T(p[0], tx, 262, { font: 'xb', size: 15, color: p[1], lh: 1 });
      doc.setFont(F.xb, 'normal'); doc.setFontSize(15); tx += doc.getTextWidth(p[0]) + 5;
    });
    T('wearegate8.com', PW - M, 263.5, { font: 'm', size: 7.5, color: C.bone, align: 'right' });

    /* ---------- PAGE 2: AT A GLANCE ---------- */
    doc.addPage(); header();
    T('PREPARED FOR ' + data.name.toUpperCase() + '  \u00b7  ' + data.dateText.toUpperCase(), M, y, { font: 'm', size: 6.5, color: C.dirtDeep, track: 0.3 });
    y += 6;
    y += T('YOUR DIGITS AT A GLANCE', M, y, { font: 'xb', size: 21, lh: 1.05 }) + 6;

    var tileW = (CW - 9) / 4, tileH = 26, tiles = [
      { big: average(data.ratings).toFixed(1), label: 'average score out of 10', dark: true },
      { big: scored.length + '/' + data.digits.length, label: 'digits scanned' },
      { name: digitName(top), label: 'your top priority (' + (data.ratings[top] != null ? data.ratings[top] + '/10' : 'not scanned') + ')' },
      { name: digitName(hi), label: 'your highest score (' + data.ratings[hi] + '/10)' }
    ];
    tiles.forEach(function (t, i) {
      var x = M + i * (tileW + 3);
      if (t.dark) rrect(x, y, tileW, tileH, 2.5, C.ink); else rrect(x, y, tileW, tileH, 2.5, C.white, C.bone2);
      if (t.big) T(t.big, x + 4, y + 4.5, { font: 'xb', size: 20, color: t.dark ? C.lime : C.ink, lh: 1 });
      else T(t.name, x + 4, y + 4.5, { font: 'sb', size: 9, color: C.ink, maxW: tileW - 8, lh: 1.15 });
      T(t.label, x + 4, y + tileH - 8.5, { font: 'r', size: 6.8, color: t.dark ? C.bone : C.dirtDeep, maxW: tileW - 8, lh: 1.2 });
    });
    y += tileH + 8;

    // Score by digit
    var rowH = 8.4, cardH = data.digits.length * rowH + 12;
    card(M, y, CW, cardH);
    T('SCORE BY DIGIT', M + 5, y + 4.5, { font: 'm', size: 6.5, color: C.dirtDeep, track: 0.4 });
    T('1 needs attention   \u00b7   10 thriving', PW - M - 5, y + 4.5, { font: 'm', size: 6.2, color: C.dirt, align: 'right' });
    var ry = y + 11;
    for (var i = 0; i < data.digits.length; i++) {
      var v = data.ratings[i], rank = data.order.indexOf(i);
      fill(data.colours[i]); stroke(C.ink, 0.15); doc.rect(M + 5, ry + 0.7, 3.4, 3.4, 'FD');
      T(data.digits[i].n, M + 10.5, ry + 1.1, { font: 'm', size: 7, color: C.dirtDeep });
      T(data.digits[i].t, M + 19, ry + 0.9, { font: 'r', size: 8.4, color: C.ink });
      var bx = M + 83, bw = 64;
      rrect(bx, ry + 1.3, bw, 2.6, 1.3, C.bone2);
      if (v != null) rrect(bx, ry + 1.3, Math.max(2.6, bw * v / 10), 2.6, 1.3, C.ink);
      T(v == null ? '-' : v + '/10', M + CW - 24, ry + 0.8, { font: 'sb', size: 8.4, color: C.ink, align: 'right' });
      rrect(M + CW - 20, ry, 15, 4.6, 1.6, rank === 0 ? C.lime : C.bone, rank === 0 ? C.ink : C.bone2);
      T('P' + (rank + 1), M + CW - 12.5, ry + 1.05, { font: 'm', size: 6.5, color: C.ink, align: 'center' });
      ry += rowH;
    }
    y += cardH + 7;

    // Barcode
    var bcH = 62; card(M, y, CW, bcH);
    T('YOUR BARCODE', M + 5, y + 4.5, { font: 'm', size: 6.5, color: C.dirtDeep, track: 0.4 });
    drawBarcode(M + 6, y + 12, CW - 12, 30);
    T('Each group of bars is one digit. More bars = a higher score. Thicker bars = a higher priority (P1 is your top priority).', M + 5, y + bcH - 9, { font: 'r', size: 7, color: C.dirtDeep, maxW: CW - 10, lh: 1.25 });

    /* ---------- PAGE 3: PRIORITIES ---------- */
    newPage();
    h2('Your priorities', 'IN THE ORDER YOU CHOSE, MOST IMPORTANT FIRST');
    data.order.forEach(function (i, pos) {
      var note = clean(data.notes[i]), nh = note ? measure(note, 8, 'r', CW - 62, 1.3) + 1.5 : 0, h = 12.5 + nh;
      ensure(h + 2.5);
      card(M, y, CW, h, data.colours[i]);
      T(String(pos + 1), M + 6, y + 3.6, { font: 'xb', size: 17, color: C.ink, lh: 1 });
      T(digitName(i), M + 21, y + 3.1, { font: 'sb', size: 9.5, color: C.ink });
      T('DIGIT ' + data.digits[i].n + '  \u00b7  ' + (data.ratings[i] == null ? 'NOT SCANNED' : 'SCORED ' + data.ratings[i] + '/10'), M + 21, y + 8, { font: 'm', size: 6.2, color: C.dirt, track: 0.2 });
      var chip = pos === 0 ? 'TOP PRIORITY' : 'PRIORITY ' + (pos + 1), cw = pos === 0 ? 27 : 24;
      rrect(M + CW - cw - 5, y + 3.4, cw, 5, 1.8, pos === 0 ? C.lime : C.bone, pos === 0 ? C.ink : C.bone2);
      T(chip, M + CW - cw / 2 - 5, y + 4.55, { font: 'm', size: 6, color: C.ink, align: 'center' });
      if (note) T(note, M + 21, y + 12.2, { font: 'r', size: 8, color: C.dirtDeep, maxW: CW - 62, lh: 1.3 });
      y += h + 2.5;
    });

    /* ---------- REFLECTION, CHALLENGE, DECLARATION ---------- */
    var f = data.fields || {};
    function qa(label, answer, accent) {
      var a = clean(answer); if (!a) return;
      var h = 9 + measure(a, 9, 'r', CW - 14, 1.35);
      ensure(h + 2.5);
      card(M, y, CW, h, accent);
      T(label.toUpperCase(), M + 6, y + 3.3, { font: 'm', size: 6.2, color: C.dirt, track: 0.3, maxW: CW - 14 });
      T(a, M + 6, y + 7.6, { font: 'r', size: 9, color: C.ink, maxW: CW - 14, lh: 1.35 });
      y += h + 2.5;
    }
    var chosen = f.cDigit ? data.digits.filter(function (d) { return d.n === f.cDigit; })[0] : null;
    var hasR = ['strong', 'neglect', 'why', 'qualities', 'talent'].some(function (k) { return clean(f[k]); });
    var hasB = ['coloursTell', 'barcodeRep'].some(function (k) { return clean(f[k]); });
    var hasC = chosen || ['cWhy', 'cAction', 'cWhen', 'cWho', 'cProgress'].some(function (k) { return clean(f[k]); });
    var hasD = ['d1', 'd2', 'd3', 'd4', 'd5'].some(function (k) { return clean(f[k]); });

    if (hasR || hasB) {
      y += 4; h2('Reflection', 'YOUR WORDS, IN YOUR OWN VOICE');
      qa('My three strongest digits', f.strong, C.cyan); qa('A digit I have been neglecting', f.neglect, C.magenta);
      qa('Why it deserves more attention', f.why, C.magenta); qa('Three qualities that make me unique', f.qualities, C.cyan);
      qa('A strength or talent I want to use more', f.talent, C.cyan);
      qa('What my barcode colours tell me', f.coloursTell, C.lime); qa('My barcode represents', f.barcodeRep, C.lime);
    }
    if (hasC) {
      y += 4; h2('My 7-day digit challenge', 'ONE DIGIT. ONE SMALL ACTION. SEVEN DAYS.');
      if (chosen) qa('The digit I am choosing to strengthen', chosen.n + '  ' + chosen.t, C.lime);
      qa('Why this matters to me', f.cWhy, C.lime); qa('One small, realistic action I will take', f.cAction, C.lime);
      qa('When and where I will do it', f.cWhen, C.lime); qa('Who or what can support me', f.cWho, C.lime);
      qa('How I will know I have made progress', f.cProgress, C.lime);
    }
    if (hasD) {
      var lines = [['I am more than\u2026', f.d1], ['My unique gifts include\u2026', f.d2], ['I am growing in\u2026', f.d3], ['This week I will\u2026', f.d4], ['I want my life to reflect\u2026', f.d5]]
        .filter(function (l) { return clean(l[1]); });
      var dh = 12; lines.forEach(function (l) { dh += 4.2 + 1.6 + measure(clean(l[1]), 9.5, 'r', CW - 20, 1.35) + 3.2; });
      y += 4; ensure(Math.min(dh + 14, 120)); h2('My declaration', 'KNOW IT. OWN IT. LIVE IT.');
      ensure(dh); rrect(M, y, CW, dh, 3, C.ink);
      var dy = y + 8;
      lines.forEach(function (l) {
        dy += T(l[0], M + 10, dy, { font: 'sb', size: 9, color: C.lime }) + 1.6;
        dy += T(clean(l[1]), M + 10, dy, { font: 'r', size: 9.5, color: C.bone, maxW: CW - 20, lh: 1.35 }) + 3.2;
      });
      y += dh + 6;
    }

    /* ---------- NEXT STEP ---------- */
    var nh2 = 62; ensure(nh2 + 8); y += 4;
    rrect(M, y, CW, nh2, 3, C.white, C.bone2);
    fill(C.cyan); doc.rect(M, y + 3, 1.3, nh2 - 6, 'F');
    T('TALK IT THROUGH WITH SHANAZE', M + 8, y + 7, { font: 'xb', size: 12.5, lh: 1.1 });
    T('Know Your Digits shows you where you are. Mentoring is how you move, including support through addiction and recovery. If you would like to talk this report through, or work on it with Shanaze, there are four ways in:', M + 8, y + 14, { font: 'r', size: 8.5, color: C.dirtDeep, maxW: CW - 16, lh: 1.35 });
    var rts = [['RESET', 'One 60-minute session'], ['REBUILD', 'Six one-to-one sessions'], ['BREAKTHROUGH', '12-week programme'], ['PERFORM', 'Six-month, employer-funded']], rw = (CW - 16 - 9) / 4;
    rts.forEach(function (r, i) {
      var x = M + 8 + i * (rw + 3);
      rrect(x, y + 29, rw, 14, 2, i === 2 ? C.ink : C.bone);
      T(r[0], x + 3, y + 31.5, { font: 'sb', size: 7.6, color: i === 2 ? C.lime : C.ink });
      T(r[1], x + 3, y + 36.5, { font: 'r', size: 6.4, color: i === 2 ? C.bone : C.dirtDeep, maxW: rw - 6, lh: 1.2 });
    });
    T('james@wearegate8.com   \u00b7   wearegate8.com', M + 8, y + 48, { font: 'sb', size: 8.5 });
    T('A copy of this report is stored securely with GATE8 so that we can talk it through with you. To have it deleted, email james@wearegate8.com from the address you used.', M + 8, y + 53.5, { font: 'r', size: 6.8, color: C.dirt, maxW: CW - 16, lh: 1.3 });

    /* ---------- footers with page numbers (inner pages) ---------- */
    var n = doc.getNumberOfPages();
    for (var p = 2; p <= n; p++) {
      doc.setPage(p);
      stroke(C.bone2, 0.3); doc.line(M, PH - 16, PW - M, PH - 16);
      T('GATE8  \u00b7  Know Your Digits\u2122  \u00b7  wearegate8.com', M, PH - 12.6, { font: 'm', size: 6.3, color: C.dirt });
      T('Page ' + (p - 1) + ' of ' + (n - 1), PW - M, PH - 12.6, { font: 'm', size: 6.3, color: C.dirt, align: 'right' });
    }
    doc.setPage(1);
    return doc;
  }

  /* =====================================================================
     BARCODE IMAGE (canvas)
     ===================================================================== */
  function drawCard(ctx, data, assets, W, H) {
    var s = W / 1600;                       // everything is designed on a 1600-wide canvas
    var sp = function (px) { try { ctx.letterSpacing = px * s + 'px'; } catch (e) { /* older browsers */ } };
    ctx.fillStyle = C.ink; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = C.ink2; ctx.lineWidth = 2 * s; ctx.beginPath();
    for (var gx = 0; gx <= W; gx += 64 * s) { ctx.moveTo(gx, 0); ctx.lineTo(gx, H); }
    for (var gy = 0; gy <= H; gy += 64 * s) { ctx.moveTo(0, gy); ctx.lineTo(W, gy); }
    ctx.stroke();

    var logo = assets.logoLight, lh = 92 * s, lw = lh * (logo.naturalWidth / logo.naturalHeight);
    ctx.drawImage(logo, 80 * s, 64 * s, lw, lh);

    ctx.textBaseline = 'top';
    var mono = function (txt, x, yy, size, colour, align) { ctx.font = '500 ' + size * s + 'px "JetBrains Mono", monospace'; ctx.fillStyle = colour; ctx.textAlign = align || 'left'; sp(size * 0.18); ctx.fillText(txt, x * s, yy * s); sp(0); };
    mono('A COURSE BY SHANAZE READE', 1520, 96, 22, C.bone, 'right');
    mono('MY PERSONAL BARCODE  \u00b7  ' + data.dateText.toUpperCase(), 80, 212, 22, C.cyan);

    // title with the brand's magenta / cyan offset
    var title = 'KNOW YOUR DIGITS';
    var size = 112; ctx.font = '800 ' + size * s + 'px Poppins, sans-serif';
    while (ctx.measureText(title).width > 1260 * s && size > 60) { size -= 4; ctx.font = '800 ' + size * s + 'px Poppins, sans-serif'; }
    ctx.textAlign = 'left'; sp(0);
    [[8, 8, C.magenta], [-8, -8, C.cyan], [0, 0, C.bone]].forEach(function (o) { ctx.fillStyle = o[2]; ctx.fillText(title, (80 + o[0]) * s, (262 + o[1]) * s); });
    var tw = ctx.measureText(title).width; ctx.font = '700 ' + 36 * s + 'px Poppins, sans-serif'; ctx.fillStyle = C.bone; ctx.fillText('\u2122', 80 * s + tw + 10 * s, 268 * s);

    // name
    var nm = data.name.toUpperCase(), nsz = 54; ctx.font = '800 ' + nsz * s + 'px Poppins, sans-serif';
    while (ctx.measureText(nm).width > 1440 * s && nsz > 26) { nsz -= 2; ctx.font = '800 ' + nsz * s + 'px Poppins, sans-serif'; }
    ctx.fillStyle = C.lime; ctx.textAlign = 'left'; ctx.fillText(nm, 80 * s, 408 * s);

    // barcode panel
    var px = 80, pyy = 520, pw = 1440, ph = 560;
    ctx.fillStyle = C.bone; roundRect(ctx, px * s, pyy * s, pw * s, ph * s, 24 * s); ctx.fill();
    var bw = pw - 2 * 70, bx = px + 70, by = pyy + 64, bh = 330;
    var bc = barcode(data, bw * s);
    bc.bars.forEach(function (b) {
      ctx.fillStyle = b.faded ? mix(b.colour, C.bone, 0.65) : b.colour;
      ctx.fillRect(bx * s + b.x, by * s, b.w, bh * s);
    });
    bc.labels.forEach(function (l) {
      ctx.textAlign = 'center';
      ctx.font = '500 ' + 26 * s + 'px "JetBrains Mono", monospace'; ctx.fillStyle = C.ink; sp(0); ctx.fillText(l.num, bx * s + l.cx, (by + bh + 22) * s);
      ctx.font = '500 ' + 20 * s + 'px "JetBrains Mono", monospace'; ctx.fillStyle = C.dirtDeep; ctx.fillText(l.pri, bx * s + l.cx, (by + bh + 58) * s);
    });
    mono('MORE BARS = HIGHER SCORE   \u00b7   THICKER BARS = HIGHER PRIORITY', 800, pyy + ph - 52, 19, C.dirtDeep, 'center');

    // tagline + site
    var tx = 80; ctx.textAlign = 'left'; ctx.font = '800 ' + 58 * s + 'px Poppins, sans-serif'; sp(0);
    [['KNOW IT.', C.cyan], ['OWN IT.', C.magenta], ['LIVE IT.', C.lime]].forEach(function (p) {
      ctx.fillStyle = p[1]; ctx.fillText(p[0], tx * s, 1118 * s); tx += ctx.measureText(p[0]).width / s + 28;
    });
    mono('wearegate8.com', 1520, 1136, 26, C.bone, 'right');
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  var api = { buildPdf: buildPdf, drawCard: drawCard, barcode: barcode };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.KYDReport = api;
})(typeof window !== 'undefined' ? window : globalThis);
