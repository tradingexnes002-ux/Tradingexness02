const { candles, scan, god, mtfSummary, view, res, setStore, blobs, pickSource, sourceWhy } = require('../lib/core');
const lab = require('../lib/lab');
const ttlOf = iv => ({ '1h': 600000, '2h': 900000, '4h': 1800000, '1day': 3600000 })[iv] || 600000;

// ---- Catatan otomatis akurasi radar Potensi Pola & Break (28 Des) -------------------------------------------
// Disimpan di penyimpanan aplikasi sendiri (Netlify Blobs, store "forecast-log"), BUKAN excel/file eksternal.
// Setiap sinyal yang tampil di panel dicatat sekali per bar; begitu waktu evaluasinya lewat (~6 bar kemudian),
// sistem bandingkan arah prediksi vs harga saat itu, lalu akumulasi menang/kalah -- tanpa campur tangan manual.
async function fcStore(e) { try { const b = await import('@netlify/blobs'); if (e && b.connectLambda) b.connectLambda(e); return b.getStore('forecast-log'); } catch (x) { return null; } }
const FC_HORIZON_MIN = { m5: 30, m15: 90, h1: 360 }; // berapa lama ditunggu sebelum sinyal itu dinilai benar/salah arahnya
const fcEpoch = t => Date.parse(String(t).replace(' ', 'T') + (String(t).length <= 16 ? ':00' : '') + 'Z');
async function fcLogAndEval(sym, tfk, fcTf, store) {
  if (!store || !fcTf || !fcTf.barTime) return null;
  const key = 'fl_' + String(sym).replace(/[^\w]/g, '') + '_' + tfk;
  const cur = (await store.get(key, { type: 'json' }).catch(() => null)) || { pending: [], stats: { byKind: {}, byConf: {}, recent: [] } };
  const barMs = fcEpoch(fcTf.barTime), now = Date.now();
  // -- catat setup baru (sekali per bar, dicegah dobel lewat cek pending yang sudah ada) --
  for (const s of (fcTf.setups || [])) {
    if (!s.dir) continue; // tanpa arah tidak bisa dinilai benar/salah
    const already = cur.pending.some(p => p.kind === s.kind && p.dir === s.dir && p.label === s.label && p.barMs === barMs);
    if (already) continue;
    cur.pending.push({ kind: s.kind, dir: s.dir, label: s.label, conf: s.conf, price: fcTf.price, barMs, evalAt: barMs + (FC_HORIZON_MIN[tfk] || 60) * 60000 });
  }
  if (cur.pending.length > 80) cur.pending = cur.pending.slice(-80); // jaga ukuran, sangat longgar
  // -- evaluasi yang sudah lewat waktunya: arah benar bila harga sekarang bergerak sesuai arah BUY/SELL yang diprediksi --
  const stillPending = [];
  for (const p of cur.pending) {
    if (now < p.evalAt) { stillPending.push(p); continue; }
    const win = p.dir === 'BUY' ? fcTf.price > p.price : fcTf.price < p.price;
    const mvPct = +(((fcTf.price - p.price) / p.price) * 100).toFixed(3);
    cur.stats.byKind[p.kind] = cur.stats.byKind[p.kind] || { win: 0, loss: 0 };
    cur.stats.byKind[p.kind][win ? 'win' : 'loss']++;
    cur.stats.byConf[p.conf] = cur.stats.byConf[p.conf] || { win: 0, loss: 0 };
    cur.stats.byConf[p.conf][win ? 'win' : 'loss']++;
    cur.stats.recent.push({ t: new Date(p.evalAt).toISOString().slice(0, 16).replace('T', ' '), kind: p.kind, dir: p.dir, label: p.label, conf: p.conf, win, mvPct });
  }
  cur.pending = stillPending;
  if (cur.stats.recent.length > 40) cur.stats.recent = cur.stats.recent.slice(-40);
  await store.setJSON(key, cur).catch(() => {});
  return { byKind: cur.stats.byKind, byConf: cur.stats.byConf, nPending: cur.pending.length, recent: cur.stats.recent.slice(-5) };
}
exports.handler = async e => {
  if (!view(e)) return res(401, { error: 'Password salah. Klik tombol Password.' });
  if ((process.env.DATA_SOURCE || 'twelve') !== 'twelve') setStore(await blobs(e));
  const fcS = await fcStore(e);
  const q = e.queryStringParameters || {};
  const ltf = ['5min', '15min', '30min'].includes(q.interval) ? q.interval : '15min';
  const htf = ['1h', '2h', '4h', '1day'].includes(q.htf) ? q.htf : '1h', rr = parseFloat(q.rr) || 3;
  const mvId = lab.PROFILES[q.mv] && lab.PROFILES[q.mv].entry === 'macd' ? q.mv : 'npc061'; // varian MACD yang syaratnya ditampilkan di kartu
  const sy = [...new Set((q.symbols || '').split(',').map(s => s.trim()).filter(Boolean))].slice(0, 6);
  const items = await Promise.all(sy.map(async s => {
    try {
      const src = await pickSource(s, [ltf, htf]), v = await candles(s, ltf, 100, 50000, src), it = scan(s, ltf, v); it.src = src; if (src !== 'exness') it.srcWhy = await sourceWhy(s, [ltf, htf]).catch(() => null);
      // candle M15 yang masih berjalan dibuang: hitungan identik dengan Control Tower
      const vhd = await candles(s, htf, 200, ttlOf(htf), src).catch(e => { it.godError = e.message; return null; });
      try { if (vhd) it.god = god(vhd, v.slice(0, -1), rr, { h: htf, l: ltf, m15Min: parseInt(q.m15) || 6 }); } catch (x) { it.godError = x.message; }
      // TIGA ACUAN: H4 = tren, H1 = sinyal siap, M15 = pemicu entry (God 62 di masing-masing timeframe)
      try { const v1 = htf === '1h' ? vhd : await candles(s, '1h', 200, ttlOf('1h'), src); if (v1) { it.mtf = mtfSummary(v1, v.slice(0, -1)); try { const mvP = lab.PROFILES[mvId], needM5 = mvP && (mvP.triggerTf === 'm5' || mvP.unit === 'm5' || mvP.crossGate === 'm5' || (mvP.filterTf || []).includes('m5')), v5 = needM5 ? await candles(s, '5min', 100, 50000, src).catch(() => null) : null; it.mp = lab.evalMacd(mvP, s, v.slice(0, -1), v1, null, { costR: 0.1 }, v5); it.mp.id = mvId; } catch (x) { it.mpError = x.message; } } } catch (x) { /* tanpa 3 acuan */ }
      // Radar potensi pola & break per M5/M15/H1 (28 Des) -- bukan sinyal eksekusi, cuma visual bantu arah.
      try {
        const fc = {};
        const v5r = ltf === '5min' ? v : await candles(s, '5min', 100, 50000, src).catch(() => null);
        const v15r = ltf === '15min' ? v : await candles(s, '15min', 100, 50000, src).catch(() => null);
        const v1r = htf === '1h' ? vhd : await candles(s, '1h', 200, ttlOf('1h'), src).catch(() => null);
        if (v5r) { fc.m5 = lab.forecastSignal(v5r); if (fc.m5) fc.m5.barTime = v5r[v5r.length - 1].t; }
        if (v15r) { fc.m15 = lab.forecastSignal(v15r); if (fc.m15) fc.m15.barTime = v15r[v15r.length - 1].t; }
        if (v1r) { fc.h1 = lab.forecastSignal(v1r); if (fc.h1) fc.h1.barTime = v1r[v1r.length - 1].t; }
        it.forecast = fc;
        if (fcS) { const stat = {}; for (const tfk of ['m5', 'm15', 'h1']) { if (fc[tfk]) stat[tfk] = await fcLogAndEval(s, tfk, fc[tfk], fcS); } it.forecastStats = stat; }
      } catch (x) { it.forecastError = x.message; }
      return it;
    } catch (err) { const why = await sourceWhy(s, [ltf, htf]).catch(() => null); return { symbol: s, error: err.message + (why ? ' · Exness tidak dipakai karena: ' + why : '') }; }
  }));
  return res(200, { items });
};
