/* 지역 상태: 지도에 있는 모든 지역을 자동으로 나눠(손으로 적은 목록이 아님) 영상 서버마다 카메라 몇 대를 이 브라우저에서 직접 열어 보고, 지금 나오는지 알려 준다(⋯ 메뉴 → 지역 상태).
   해외에서 막히는 기관이 많아 워커가 아니라 보는 사람의 브라우저에서, 단추를 눌렀을 때만 확인한다. */
const STATUS_KEY = 'region-status-v2';
// 영상을 내주는 서버. 같은 지역이라도 서버가 다르면 따로 확인한다(번호만 다른 서버는 하나로 본다)
function statusHostOf(c) {
  if (c.kakaoVod) return '녹화';
  if (c.kakaoKey) return '카카오';
  const u = String(c.url || '').trim();
  if (!u) return liveUticId(c) ? '번호 조회' : '';
  try { const x = new URL(u, location.href); return x.host.startsWith('utic-cctv-proxy') ? '워커' + x.pathname.replace(/\/\d.*$/, '') : /^[\d.:]+$/.test(x.host) ? x.host : x.host.replace(/\d+/g, ''); }
  catch (_) { return '잘못된 주소'; }
}

// 영상 파일(mp4): 고양은 앞부분이 오는지, 대전 녹화는 실제로 열리는지 본다
async function statusCheckMp4(src) {
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), 12000);
  try {
    const res = await fetch(src, { signal: stop.signal, cache: 'no-store' });
    if (!res.ok) return 'HTTP ' + res.status;
    const { value } = await res.body.getReader().read();
    return value?.length ? 'OK' : '빈 영상';
  } catch (e) { return e.name === 'AbortError' ? '응답 없음' : '접속 막힘'; }
  finally { clearTimeout(t); stop.abort(); }
}
function statusCheckVideo(src) {
  return new Promise(done => {
    const v = document.createElement('video'), end = r => { clearTimeout(t); v.removeAttribute('src'); v.load(); done(r); };
    const t = setTimeout(() => end('응답 없음'), 14000);
    v.muted = true; v.playsInline = true; v.onloadeddata = () => end('OK'); v.onerror = () => end('접속 막힘');
    v.src = src; v.play().catch(() => {});
  });
}
async function statusCheckOne(c) {
  if (c.djClip) return (await resolveDaejeonClip(c.djClip)) ? 'OK' : '최근 영상 없음';
  if (c.kakaoVod) { const k = await resolveKakaoStream(c.kakaoKey); return k ? statusCheckVideo(k.url) : '주소를 받지 못함'; }
  if (/\/gg\/\d+\.mp4/.test(c.url)) return statusCheckVideo(c.url);
  if (isGoyangStream(c.url)) return statusCheckMp4(c.url);
  if (!isFloodId(c.uticId)) return checkCam(c);
  // 교량은 보는 사람이 있을 때만 켜진다 → 켜기 요청을 보낸 뒤 확인하고, 안 되면 한 번 더
  let r = '응답 없음';
  for (let i = 0; i < 2 && r !== 'OK'; i++) {
    const u = (await resolveUticStream(c.uticId).catch(() => null))?.url;
    if (!u) return '주소를 받지 못함';
    await wakeFloodCam(u, 2500);
    r = await checkCam({ ...c, url: u });
  }
  return r;
}

function openRegionStatus() {
  document.getElementById('regionStatus')?.remove();
  const box = document.createElement('div');
  box.id = 'regionStatus'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', '지역 상태');
  box.innerHTML = `<style>
    #regionStatus{ position:fixed; inset:0; z-index:5000; display:grid; place-items:center; padding:16px; background:rgba(4,7,12,.62); }
    #regionStatus .rs{ width:min(420px,100%); max-height:86vh; overflow:auto; padding:16px; border-radius:18px; background:var(--panel); border:1px solid var(--line); color:var(--text); }
    #regionStatus .rs-h{ display:flex; align-items:center; gap:8px; font-weight:700; font-size:16px; }
    #regionStatus .rs-h button{ margin-left:auto; }
    #regionStatus .rs-s{ margin:6px 0 10px; font-size:12px; color:var(--text-dim); }
    #regionStatus .rs-r{ display:flex; gap:10px; align-items:baseline; padding:8px 2px; border-top:1px solid var(--line); font-size:14px; }
    #regionStatus .rs-r b{ flex:1; font-weight:600; }
    #regionStatus .rs-r small{ font-weight:400; font-size:11.5px; color:var(--text-dim); }
    #regionStatus .rs-r span{ font-size:12.5px; color:var(--text-dim); text-align:right; }
    #regionStatus .ok span{ color:#5ee0a0; } #regionStatus .bad span{ color:#ff8089; } #regionStatus .half span{ color:#ffd27a; }
    #regionStatus button{ min-height:36px; padding:6px 14px; border-radius:999px; border:1px solid var(--line); background:transparent; color:inherit; font:inherit; font-size:13px; cursor:pointer; }
    #regionStatus button:disabled{ opacity:.5; }
  </style><div class="rs"><div class="rs-h">지역 상태<button type="button" data-x aria-label="닫기">✕</button></div>
    <div class="rs-s"></div><div class="rs-l"></div><div style="margin-top:12px"><button type="button" data-run>지금 확인</button></div></div>`;
  document.body.appendChild(box);
  const say = t => { box.querySelector('.rs-s').textContent = t; }, run = box.querySelector('[data-run]');
  let res = {};
  const rank = { bad: 0, half: 1, '': 2, ok: 3 };
  const draw = () => {
    box.querySelector('.rs-l').innerHTML = Object.entries(res)
      .sort((a, b) => (rank[a[1].k || ''] - rank[b[1].k || '']) || a[0].localeCompare(b[0], 'ko'))
      .map(([n, x]) => `<div class="rs-r ${x.k || ''}"><b>${escapeHtml(n)} <small>${x.n}대</small></b><span>${escapeHtml(x.m)}</span></div>`).join('');
  };
  const total = () => { const c = k => Object.values(res).filter(x => x.k === k).length; return `지역 ${Object.keys(res).length}곳 · 안 나옴 ${c('bad')} · 일부 ${c('half')} · 정상 ${c('ok')}`; };
  const close = () => { box.remove(); document.removeEventListener('keydown', esc, true); };
  const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', esc, true);
  box.addEventListener('click', e => { if (e.target === box || e.target.closest('[data-x]')) close(); });
  try { const old = JSON.parse(localStorage.getItem(STATUS_KEY) || 'null'); if (old) { res = old.res; say('마지막 확인: ' + new Date(old.at).toLocaleString('ko-KR') + ' · ' + total()); } } catch (_) {}
  if (!Object.keys(res).length) say('지도에 있는 모든 지역을 확인합니다. 1~3분쯤 걸려요.');
  draw();
  run.onclick = async () => {
    run.disabled = true; res = {}; draw(); say('카메라 목록을 불러오는 중…');
    loadUticOnce();
    for (let i = 0; i < 120 && !uticLoaded && box.isConnected; i++) await new Promise(z => setTimeout(z, 250));
    if (!box.isConnected) return;
    if (!uticLoaded) { say('카메라 목록을 불러오지 못했어요.'); run.disabled = false; return; }
    const { reg } = groupCamsByRegion(uticData), jobs = [];
    // 몇 대뿐인 시·군은 도별로 묶는다
    [...reg].forEach(([name, l]) => {
      const p = /^(경기|강원|충북|충남|전북|전남|경북|경남) /.exec(name);
      if (!p || l.length >= 5) return;
      const k = p[1] + ' 그 밖의 시·군'; reg.delete(name); reg.set(k, [...(reg.get(k) || []), ...l]);
    });
    const noUrl = l => l.filter(c => !statusHostOf(c)).length;
    const tried = new Map();   // 지역 → [{ host, ok, fail, why }]
    const addJobs = (l, name) => {
      const by = new Map(); l.forEach(c => { const h = statusHostOf(c); if (h) { if (!by.has(h)) by.set(h, []); by.get(h).push(c); } });
      // 큰 서버부터 최대 4곳. 한두 대뿐인 서버는 그 지역에 다른 서버가 없을 때만 본다
      const hosts = [...by].sort((a, b) => b[1].length - a[1].length).filter((e, i) => !i || e[1].length >= 3).slice(0, 4);
      tried.set(name, []); res[name] = { n: l.length, m: hosts.length ? '기다리는 중' : '주소를 찾는 중…' };
      hosts.forEach(([host, pool]) => jobs.push({ name, host, pool: pool.slice(), left: hosts.length }));
      return hosts.length;
    };
    reg.forEach(addJobs);
    draw();
    const settle = name => {
      const t = tried.get(name), l = reg.get(name), miss = noUrl(l), bad = t.filter(x => !x.ok && x.why), good = t.filter(x => x.ok);
      const tail = miss ? ` · 주소 없음 ${miss}대` : '', why = bad[0]?.why;
      let r;
      if (miss === l.length) r = { k: 'bad', m: '전부 주소 없음' };
      else if (!good.length && bad.length) r = { k: 'bad', m: `안 나옴 · ${why}${tail}` };
      else if (!good.length) r = { k: '', m: '확인 못 함' + tail };
      else if (bad.length) r = { k: 'half', m: `일부 안 나옴 · ${bad.map(x => /safecity/.test(x.host) ? '안전ON' : /its-stream.*busan/.test(x.host) ? '도시 교통' : x.host).join(', ')}${tail}` };
      else if (miss * 2 >= l.length || good.some(x => x.fail)) r = { k: 'half', m: (good.some(x => x.fail) ? '일부 안 나옴' : '일부만 나옴') + tail };
      else r = { k: 'ok', m: '정상' + tail };
      res[name] = { n: l.length, ...r };
    };
    let count = jobs.length, done = 0;
    const worker = async () => {
      while (jobs.length && box.isConnected) {
        const { name, host, pool, left } = jobs.shift(); let ok = false, fail = 0, why = '';
        if (!tried.get(name).length) { res[name].m = '확인 중…'; draw(); }
        for (let i = 0; i < 3 && pool.length && !ok && box.isConnected; i++) {
          const r = await statusCheckOne(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]).catch(() => '확인 실패');
          if (r === 'OK') ok = true; else if (r !== '건너뜀') { fail++; why = r; }
        }
        tried.get(name).push({ host, ok, fail, why });
        if (tried.get(name).length === left) { settle(name); draw(); }
        say(`확인 중… ${++done} / ${count}`);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (!box.isConnected) return;
    // 국가교통정보센터에서 주소를 찾아 채우는 작업이 늦게 끝날 수 있어, 다 된 뒤에 '주소 없음'을 센다
    say('주소 없는 카메라를 세는 중…');
    await Promise.race([window.__itsLinkDone || '', new Promise(z => setTimeout(z, 90000))]);
    if (!box.isConnected) return;
    // 그사이 주소가 채워진 지역은 이제 열어 본다
    const late = [...reg].filter(([name]) => !tried.get(name).length).reduce((n, [name, l]) => n + addJobs(l, name), 0);
    if (late) { count += late; draw(); await Promise.all(Array.from({ length: 6 }, worker)); }
    if (!box.isConnected) return;
    reg.forEach((l, name) => settle(name)); draw();
    const at = Date.now(); say('마지막 확인: ' + new Date(at).toLocaleString('ko-KR') + ' · ' + total()); run.disabled = false;
    try { localStorage.setItem(STATUS_KEY, JSON.stringify({ at, res })); } catch (_) {}
  };
}
