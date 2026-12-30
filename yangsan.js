/* 양산시 CCTV 번호 확인 (index.html?audit=yangsan): 영상 번호별 화면을 늘어놓아 어느 교차로인지 맞춘다. */
(() => {
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#0b0f17;color:#e6e9ef;font:13px/1.5 system-ui,sans-serif;overflow:auto;padding:12px';
  box.innerHTML = '<h2 style="margin:0 0 8px;font-size:17px">양산 CCTV 번호 확인</h2><div id="ysG" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:8px"></div>';
  document.body.appendChild(box);
  const q = new URLSearchParams(location.search), from = +q.get('from') || 1, to = +q.get('to') || 40;
  const urlOf = n => getAutoWorkerPlaybackUrl(`http://114.53.252.3:1935/live/mp4:CCTV${n}.stream/playlist.m3u8`);
  const jobs = [];
  for (let i = from; i <= to; i++) {
    const d = document.createElement('div'); d.style.cssText = 'background:#141b28;border-radius:8px;overflow:hidden';
    d.innerHTML = `<video muted playsinline style="width:100%;aspect-ratio:16/9;background:#000;display:block"></video><div style="padding:4px 8px"><b>CCTV${i}</b> <span>대기</span></div>`;
    box.querySelector('#ysG').appendChild(d);
    jobs.push({ v: d.querySelector('video'), s: d.querySelector('span'), names: i < 10 ? [String(i), '0' + i] : [String(i)] });
  }
  // 첫 장면만 받고 끊는다(서버 부담을 줄이려고 4대씩)
  const one = (job, n) => new Promise(done => {
    job.s.textContent = '여는 중';
    const h = new Hls({ maxBufferLength: 4 }), end = (ok, t) => { clearTimeout(tm); job.s.textContent = t; h.destroy === undefined || ok ? h.stopLoad() : h.destroy(); done(ok); };
    const tm = setTimeout(() => end(false, '응답 없음'), 25000);
    job.v.addEventListener('timeupdate', function f() { if (job.v.currentTime > 0.5) { job.v.removeEventListener('timeupdate', f); job.v.pause(); end(true, '나옴 (CCTV' + n + ')'); } });
    h.on(Hls.Events.ERROR, (_, d) => { if (d.fatal) end(false, '안 나옴 ' + (d.response?.code || d.details)); });
    h.on(Hls.Events.MANIFEST_PARSED, () => job.v.play().catch(() => {}));
    h.loadSource(urlOf(n)); h.attachMedia(job.v);
  });
  let i = 0;
  const run = async () => { while (i < jobs.length) { const j = jobs[i++]; for (const n of j.names) if (await one(j, n)) break; } };
  for (let k = 0; k < 4; k++) run();
})();
