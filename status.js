/* 지역 상태: 기관별로 카메라 몇 대를 이 브라우저에서 직접 열어 보고, 지금 나오는지 알려 준다(⋯ 메뉴 → 지역 상태).
   해외에서 막히는 기관이 많아 워커가 아니라 보는 사람의 브라우저에서, 단추를 눌렀을 때만 확인한다. */
const STATUS_KEY = 'region-status-v1';
const STATUS_GROUPS = (() => {
  const url = re => c => re.test(String(c.url || '')), river = id => c => String(c.uticId || '').startsWith(id);
  return [
    ['부산 안전ON', c => !!c.busanKind || !!busanKeyOf(c.url)],
    ['울산', url(/webcctv\.its\.ulsan\.kr/)],
    ['청주', url(/211\.236\.64\.77/)],
    ['강릉', c => !!c.kakaoKey && !c.kakaoVod],
    ['대전 (녹화)', c => !!c.kakaoVod],
    ['고양', url(/its\.goyang\.go\.kr/)],
    ['김포', url(/gimpo\.cctvstream\.net/)],
    ['파주', url(/trafficcctv\.paju\.go\.kr/)],
    ['서울', url(/topiscctv\d*\.eseoul\.go\.kr/)],
    ['한강 교량', river('E60')], ['낙동강 교량', river('E61')], ['금강 교량', river('E62')], ['영산강 교량', river('E63')],
  ];
})();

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
  if (c.kakaoVod) { const k = await resolveKakaoStream(c.kakaoKey); return k ? statusCheckVideo(k.url) : '주소를 받지 못함'; }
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
    #regionStatus .rs-r span{ font-size:12.5px; color:var(--text-dim); text-align:right; }
    #regionStatus .ok span{ color:#5ee0a0; } #regionStatus .bad span{ color:#ff8089; } #regionStatus .half span{ color:#ffd27a; }
    #regionStatus button{ min-height:36px; padding:6px 14px; border-radius:999px; border:1px solid var(--line); background:transparent; color:inherit; font:inherit; font-size:13px; cursor:pointer; }
    #regionStatus button:disabled{ opacity:.5; }
  </style><div class="rs"><div class="rs-h">지역 상태<button type="button" data-x aria-label="닫기">✕</button></div>
    <div class="rs-s"></div><div class="rs-l"></div><div style="margin-top:12px"><button type="button" data-run>지금 확인</button></div></div>`;
  document.body.appendChild(box);
  const say = t => { box.querySelector('.rs-s').textContent = t; }, run = box.querySelector('[data-run]');
  let res = {};
  const draw = () => {
    box.querySelector('.rs-l').innerHTML = STATUS_GROUPS.map(([n]) => {
      const x = res[n];
      return `<div class="rs-r ${x?.k || ''}"><b>${escapeHtml(n)}</b><span>${escapeHtml(x?.m || '—')}</span></div>`;
    }).join('');
  };
  const close = () => { box.remove(); document.removeEventListener('keydown', esc, true); };
  const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', esc, true);
  box.addEventListener('click', e => { if (e.target === box || e.target.closest('[data-x]')) close(); });
  try { const old = JSON.parse(localStorage.getItem(STATUS_KEY) || 'null'); if (old) { res = old.res; say('마지막 확인: ' + new Date(old.at).toLocaleString('ko-KR')); } } catch (_) {}
  if (!Object.keys(res).length) say('기관마다 최대 3대를 열어 봅니다. 1분쯤 걸려요.');
  draw();
  run.onclick = async () => {
    run.disabled = true; res = {}; draw(); say('카메라 목록을 불러오는 중…');
    loadUticOnce();
    for (let i = 0; i < 120 && !uticLoaded && box.isConnected; i++) await new Promise(z => setTimeout(z, 250));
    if (!box.isConnected) return;
    if (!uticLoaded) { say('카메라 목록을 불러오지 못했어요.'); run.disabled = false; return; }
    const todo = STATUS_GROUPS.slice(); let done = 0;
    const worker = async () => {
      while (todo.length && box.isConnected) {
        const [name, match] = todo.shift(), pool = uticData.filter(match), why = []; let ok = 0;
        res[name] = { m: '확인 중…' }; draw();
        for (let i = 0; i < 3 && pool.length && !ok && box.isConnected; i++) {
          const c = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
          const r = await statusCheckOne(c).catch(() => '확인 실패');
          if (r === 'OK') ok++; else why.push(r);
        }
        res[name] = ok ? (why.length ? { k: 'half', m: `일부 안 나옴 (${why.length}대 실패)` } : { k: 'ok', m: '정상' })
          : why.length ? { k: 'bad', m: `안 나옴 · ${why[why.length - 1]}` } : { m: '카메라 없음' };
        done++; draw(); say(`확인 중… ${done} / ${STATUS_GROUPS.length}`);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (!box.isConnected) return;
    const at = Date.now(); say('마지막 확인: ' + new Date(at).toLocaleString('ko-KR')); run.disabled = false;
    try { localStorage.setItem(STATUS_KEY, JSON.stringify({ at, res })); } catch (_) {}
  };
}
