/* 부산 영상 비교 (index.html?audit=busan&mode=quality|wrong&from=0&n=12): 교통(ITS) 영상과 안전ON 영상을 나란히 재생해 크기·전송량을 잰다. */
(async () => {
  const q = new URLSearchParams(location.search), mode = q.get('mode') || 'quality', from = +q.get('from') || 0, n = +q.get('n') || 12;
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#0b0f17;color:#e6e9ef;font:12px/1.4 system-ui,sans-serif;overflow:auto;padding:8px';
  box.innerHTML = '<div id="bcS">목록 불러오는 중…</div><div id="bcG" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:6px"></div><pre id="bcT" style="white-space:pre-wrap"></pre>';
  document.body.appendChild(box);
  await loadUticOnce();
  const list = (await loadBusanList()).filter(x => x[4] === '810').map(x => { const m = /^(\d{3})_(.+)$/.exec(x[0][0]); return { no: m ? +m[1] : 0, name: m ? m[2] : x[0][0], lat: x[1], lng: x[2], url: busanPlayUrl(x[3][0]) }; });
  const m = (a, b) => Math.hypot((a.lat - b.lat) * 111000, (a.lng - b.lng) * 90900);
  const its = uticData.filter(c => /its-stream\d*\.busan/.test(c.url || ''));
  const numOf = c => +(/\/cctv_(\d+)\.stream/.exec(c.url || '') || [])[1] || 0;
  const nearest = c => list.map(b => ({ b, d: m(b, c) })).sort((x, y) => x.d - y.d)[0];
  const cnt = {}; its.forEach(c => { (cnt[c.url] = cnt[c.url] || []).push(c); });
  let rows;
  if (mode === 'wrong') {
    rows = its.filter(c => { const b = list.find(x => x.no && x.no === numOf(c)); return (b && m(b, c) > 400) || (cnt[c.url].length > 1 && cnt[c.url].some(o => m(o, c) > 400)); })
      .map(c => { const k = nearest(c); return { t: c.name + ' ' + (c.uticId || '번호 없음') + ' / 저장 ' + c.url.split('/')[4], c, b: k.d < 200 ? k.b : null, d: k.d }; });
  } else rows = its.filter(c => c.uticId).map(c => { const b = list.find(x => x.no && x.no === numOf(c)); return b && m(b, c) < 200 && { t: c.name + ' ' + b.no, c, b }; }).filter(Boolean);
  document.getElementById('bcS').textContent = mode + ' 전체 ' + rows.length + ' / 안전ON 교통 ' + list.length + ' / ITS ' + its.length;
  const out = [];
  const play = (src, v) => new Promise(done => {
    if (!src) return done('-');
    const h = new Hls({ maxBufferLength: 6 }); let by = 0, du = 0, t0 = performance.now(), tv = 0, end = r => { clearTimeout(t); h.stopLoad(); done(r); };
    const info = () => v.videoWidth + 'x' + v.videoHeight + ' ' + (tv / 1000).toFixed(1) + '초 ' + (du ? Math.round(by * 8 / du / 1000) + 'kbps' : '');
    const t = setTimeout(() => end(v.videoWidth ? info() : '응답 없음'), 14000);
    h.on(Hls.Events.FRAG_BUFFERED, (_, d) => { by += d.stats.total || 0; du += d.frag.duration; });
    v.addEventListener('loadeddata', () => { tv = performance.now() - t0; }, { once: true });
    v.addEventListener('timeupdate', () => { if (v.currentTime > 0.3) { v.pause(); setTimeout(() => end(info()), 1500); } }, { once: false });
    h.on(Hls.Events.ERROR, (_, d) => { if (d.fatal) end('실패 ' + (d.response?.code || d.details)); });
    h.on(Hls.Events.MANIFEST_PARSED, () => v.play().catch(() => {}));
    h.loadSource(src); h.attachMedia(v);
  });
  const jobs = rows.slice(from, from + n).map((r, i) => {
    const d = document.createElement('div'); d.style.cssText = 'background:#141b28;padding:3px';
    d.innerHTML = '<div style="display:flex;gap:2px"><video muted playsinline style="width:50%;aspect-ratio:16/9;background:#000"></video><video muted playsinline style="width:50%;aspect-ratio:16/9;background:#000"></video></div><div></div>';
    d.lastChild.textContent = (from + i) + '. ' + r.t; document.getElementById('bcG').appendChild(d);
    return { r, d, v: d.querySelectorAll('video') };
  });
  let k = 0;
  const run = async () => { while (k < jobs.length) { const j = jobs[k++], r = j.r; let s = null, id = '';
    if (r.c.uticId) try { s = await resolveUticStream(r.c.uticId); id = (s.url.split('/')[4] || ''); } catch (_) { id = '조회 실패'; }
    const [a, b] = await Promise.all([play(s && (s.fallback || s.url), j.v[0]), play(r.b && r.b.url, j.v[1])]);
    const line = j.d.lastChild.textContent + ' | UTIC ' + id + ' ' + a + ' | 안전ON ' + (r.b ? r.b.no + ' ' + r.b.name + (r.d != null ? ' ' + Math.round(r.d) + 'm' : '') : '없음') + ' ' + b;
    j.d.lastChild.textContent = line; out.push(line); } };
  await Promise.all(Array.from({ length: 6 }, run));
  document.getElementById('bcS').textContent += ' — 끝';
  document.getElementById('bcT').textContent = '[결과]\n' + out.join('\n');
})();
