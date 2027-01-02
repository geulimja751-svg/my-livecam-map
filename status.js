/* 지역 상태: 지도에 있는 카메라를 지역별로 나눠 이 브라우저에서 직접 열어 보고, 몇 대 중 몇 대가 왜 안 나오는지 표로 보여 준다.
   ⋯ 메뉴 → 지역 상태, 또는 주소 뒤에 ?status(열기) / ?audit=1(열고 바로 확인).
   기관 서버에 부담을 주거나 접속이 막히지 않게, 지역·서버마다 2대가 나오면 그만 보고 동시에 6대까지만 연다.
   해외에서 막히는 기관이 많아 워커가 아니라 보는 사람의 브라우저에서, 단추를 눌렀을 때만 확인한다. */
const STATUS_KEY = 'region-status-v3';
// 영상을 내주는 서버. 같은 지역이라도 서버가 다르면 따로 확인한다(번호만 다른 서버는 하나로 본다)
function statusHostOf(c) {
  if (!c.kakaoKey && (c.gnPage || c.openPage)) return '';   // 공식 사이트 링크만 있는 카메라
  if (c.djClip) return '대전 센터';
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
// 전주: 영상 파일이 아니라 웹소켓으로 사진을 이어 보낸다 → 첫 사진이 오면 정상
function statusCheckJeonju(id) {
  return new Promise(done => {
    const ws = new WebSocket('wss://its.jeonju.go.kr/xeus-gate/stream'); ws.binaryType = 'arraybuffer';
    const end = r => { clearTimeout(t); ws.onclose = ws.onerror = ws.onmessage = null; try { ws.close(); } catch (_) {} done(r); };
    const t = setTimeout(() => end('응답 없음'), 12000);
    ws.onopen = () => ws.send(JSON.stringify({ cmd: 'open', cctvMgrNo: 'CTV' + String(id).padStart(7, '0'), size: '1280x720', bitrate: '100k', framerate: 'undefined',
      userId: 'tester1', evtType: '112', timestamp: '', speed: 'undefined', codec: 'mjpeg', src: '' }));
    ws.onmessage = e => { if (typeof e.data !== 'string' && e.data.byteLength > 1000) end('OK'); };
    ws.onerror = ws.onclose = () => end('접속 막힘');
  });
}
async function statusCheckOne(c) {
  if (jeonjuIdOf(c.url)) return statusCheckJeonju(jeonjuIdOf(c.url));
  if (/^https:\/\/its1\.pyeongtaek\.go\.kr/.test(c.url)) {   // 평택: 지도처럼 안 되면 브라우저 자체 재생으로 한 번 더
    const r = await checkCam(c, true);
    return r !== 'OK' && document.createElement('video').canPlayType('application/vnd.apple.mpegurl') ? statusCheckVideo(c.url) : r;
  }
  if (c.busanSmart) {   // 스마트교차로: 첫 번째 방면 카메라로 확인한다
    const cams = await loadSmartCams(c.busanSmart).catch(() => []);
    return cams.length ? checkCam({ url: cams[0].u }, true) : '목록을 받지 못함';
  }
  if (c.djClip) return (await resolveDaejeonClip(c.djClip)) ? 'OK' : '최근 영상 없음';
  if (c.kakaoVod) { const k = await resolveKakaoStream(c.kakaoKey); return k ? statusCheckVideo(k.url) : '주소를 받지 못함'; }
  if (/\/gg\/\d+\.mp4/.test(c.url)) return statusCheckVideo(c.url);
  if (isGoyangStream(c.url)) return statusCheckMp4(c.url);
  if (!isFloodId(c.uticId)) return checkCam(c, true);
  // 교량은 보는 사람이 있을 때만 켜진다 → 켜기 요청을 보낸 뒤 확인하고, 안 되면 한 번 더
  let r = '응답 없음';
  for (let i = 0; i < 2 && r !== 'OK'; i++) {
    const u = (await resolveUticStream(c.uticId).catch(() => null))?.url;
    if (!u) return '주소를 받지 못함';
    await wakeFloodCam(u, 2500);
    r = await checkCam({ ...c, url: u }, true);
  }
  return r;
}

// 휴대폰은 화면이 꺼지거나 다른 앱으로 가면 페이지를 멈춘다 → 돌아올 때까지 기다리고, 그사이 끊긴 카메라는 실패로 세지 않고 다시 본다
let statusHides = 0;
document.addEventListener('visibilitychange', () => { if (document.hidden) statusHides++; });
const statusVisible = () => document.hidden ? new Promise(z => document.addEventListener('visibilitychange', function f() { if (!document.hidden) { document.removeEventListener('visibilitychange', f); setTimeout(z, 1000); } })) : Promise.resolve();
async function statusTry(c) {
  for (let i = 0; ; i++) {
    await statusVisible();
    const at = statusHides, v = await statusCheckOne(c).catch(() => '확인 실패');
    if (v === 'OK' || at === statusHides || i >= 4) return v;
  }
}
// 확인하는 동안 화면이 저절로 꺼지지 않게 한다. 다른 앱에 다녀오면 풀리므로 다시 건다
function keepScreenOn() {
  let lock = null, off = false;
  const ask = async () => { if (off || document.hidden || !navigator.wakeLock) return; try { const l = await navigator.wakeLock.request('screen'); off ? l.release() : lock = l; } catch (_) {} };
  document.addEventListener('visibilitychange', ask); ask();
  return () => { off = true; document.removeEventListener('visibilitychange', ask); lock?.release().catch(() => {}); };
}
const statusIdOf = c => String(c.id || `${c.name}:${c.lat}:${c.lng}`);
// 결과 표: 지역 → { n 전체, ok 나옴, bad 안 나옴 [[id, 이름, 이유]], none 주소 없음 [[id, 이름]] }
const statusRows = res => Object.entries(res).sort((a, b) => b[1].bad.length - a[1].bad.length || b[1].none.length - a[1].none.length || a[0].localeCompare(b[0], 'ko'));
const statusTotal = res => Object.values(res).reduce((t, x) => ({ n: t.n + x.n, ok: t.ok + x.ok, bad: t.bad + x.bad.length, none: t.none + x.none.length }), { n: 0, ok: 0, bad: 0, none: 0 });
function statusWhy(x) {
  const by = {}; x.bad.forEach(([, n, w]) => { (by[w] = by[w] || []).push(n); });
  if (x.none.length) by['주소 없음'] = x.none.map(e => e[1]);
  return Object.entries(by).sort((a, b) => b[1].length - a[1].length).map(([w, l]) => `${w} ${l.length}대: ${l.join(', ')}`).join(' / ');
}
const statusSay = x => { const t = x.ok + x.bad.length; return !t ? (x.none.length ? '영상 주소 없음' : '확인 안 함') : x.bad.length ? `${t}대 중 ${x.bad.length}대 안 나옴` : `${t}대 모두 나옴`; };
async function copyStatusTable(res, title) {
  const t = statusTotal(res), cols = ['지역', '전체', '결과', '주소 없음', '안 나오는 카메라'];
  const rows = [['합계', t.n + '대', `${t.ok + t.bad}대 중 ${t.bad}대 안 나옴`, t.none + '대', ''], ...statusRows(res).map(([n, x]) => [n, x.n + '대', statusSay(x), x.none.length + '대', statusWhy(x)])];
  const text = title + '\n' + [cols, ...rows].map(r => r.join('\t')).join('\n');
  const html = `<p>${escapeHtml(title)}</p><table border="1"><tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr>${rows.map(r => `<tr>${r.map(c => `<td>${escapeHtml(String(c))}</td>`).join('')}</tr>`).join('')}</table>`;
  try { await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })]); }
  catch (_) { await navigator.clipboard.writeText(text); }
}

function openRegionStatus() {
  const old = document.getElementById('regionStatus');
  if (old) { old.hidden = false; document.getElementById('rsBack')?.remove(); return; }
  const box = document.createElement('div');
  box.id = 'regionStatus'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', '지역 상태');
  box.innerHTML = `<style>
    #regionStatus{ position:fixed; inset:0; z-index:5000; display:grid; place-items:center; padding:12px; background:rgba(4,7,12,.62); }
    #regionStatus[hidden]{ display:none; }
    #regionStatus .rs{ width:min(860px,100%); max-height:92vh; display:flex; flex-direction:column; padding:16px; border-radius:18px; background:#0d131d; border:1px solid var(--line); color:var(--text); }
    #regionStatus .rs-h{ display:flex; align-items:center; gap:8px; font-weight:700; font-size:16px; }
    #regionStatus .rs-h button{ margin-left:auto; }
    #regionStatus .rs-s{ margin:6px 0 10px; font-size:13px; color:var(--text-dim); }
    #regionStatus .rs-b{ display:flex; flex-wrap:wrap; gap:8px; margin-bottom:10px; }
    #regionStatus .rs-l{ overflow:auto; min-height:0; }
    #regionStatus .rs-sum{ padding:10px 12px; border-radius:12px; background:rgba(255,255,255,.05); font-size:14px; line-height:1.5; }
    #regionStatus h4{ margin:18px 0 2px; font-size:13px; color:var(--text-dim); }
    #regionStatus .rs-r{ padding:10px 2px; border-bottom:1px solid var(--line); }
    #regionStatus .rs-t{ display:flex; align-items:baseline; gap:10px; cursor:pointer; font-size:14px; }
    #regionStatus .rs-t b{ flex:1; word-break:keep-all; } #regionStatus .rs-t b::before{ content:'▸ '; color:var(--text-dim); } #regionStatus .open .rs-t b::before{ content:'▾ '; }
    #regionStatus .rs-t small{ font-weight:400; font-size:12px; color:var(--text-dim); white-space:nowrap; }
    #regionStatus .rs-t span{ font-weight:600; white-space:nowrap; font-variant-numeric:tabular-nums; }
    #regionStatus .rs-w{ margin:3px 0 0 15px; font-size:12px; color:var(--text-dim); }
    #regionStatus .b{ color:#ff8089; } #regionStatus .g{ color:#5ee0a0; } #regionStatus .y{ color:#ffd27a; }
    #regionStatus .rs-d{ padding:10px 0 4px 15px; }
    #regionStatus .rs-d p{ margin:8px 0 4px; font-size:12px; color:var(--text-dim); }
    #regionStatus .rs-d [data-cam]{ margin:0 4px 4px 0; min-height:30px; padding:3px 10px; font-size:12px; }
    #regionStatus button{ min-height:36px; padding:6px 14px; border-radius:999px; border:1px solid var(--line); background:transparent; color:inherit; font:inherit; font-size:13px; cursor:pointer; }
    #regionStatus button:disabled{ opacity:.5; }
    #rsBack{ position:fixed; left:50%; bottom:18px; transform:translateX(-50%); z-index:5000; min-height:40px; padding:8px 18px; border-radius:999px; border:1px solid var(--line); background:var(--panel); color:var(--text); font:inherit; font-size:13px; cursor:pointer; }
  </style><div class="rs"><div class="rs-h">지역 상태<button type="button" data-x aria-label="닫기">✕</button></div>
    <div class="rs-s"></div><div class="rs-b"><button type="button" data-run>지금 확인</button><button type="button" data-stop hidden>멈춤</button><button type="button" data-copy>표 복사</button></div><div class="rs-l"></div></div>`;
  document.body.appendChild(box);
  const $ = q => box.querySelector(q), say = t => { $('.rs-s').textContent = t; }, open = new Set();
  let allOk = false, res = {}, title = '', running = false, stop = false, reg = null, drawT = 0;
  const chips = l => l.map(([id, n]) => `<button type="button" data-cam="${escapeHtml(id)}">${escapeHtml(n)}</button>`).join('');
  const row = (n, x) => {
    const by = {}; x.bad.forEach(e => { (by[e[2]] = by[e[2]] || []).push(e); });
    const t = x.ok + x.bad.length, k = !t ? (x.none.length ? 'y' : '') : x.bad.length === t ? 'b' : x.bad.length ? 'y' : 'g', on = open.has(n);
    const why = [...Object.entries(by).map(([w, l]) => `${w} ${l.length}대`), ...(x.none.length ? [`주소 없음 ${x.none.length}대`] : [])].join(' · ');
    return `<div class="rs-r ${on ? 'open' : ''}"><div class="rs-t" data-r="${escapeHtml(n)}" role="button" tabindex="0" aria-expanded="${on}"><b>${escapeHtml(n)} <small>전체 ${x.n}대</small></b><span class="${k}">${statusSay(x)}</span></div>`
      + (why ? `<div class="rs-w">${escapeHtml(why)}</div>` : '')
      + (on ? `<div class="rs-d">${running ? '' : `<button type="button" data-one="${escapeHtml(n)}">이 지역 ${x.n}대 모두 확인</button>`}`
        + Object.entries(by).map(([w, l]) => `<p>${escapeHtml(w)} ${l.length}대</p>${chips(l)}`).join('') + (x.none.length ? `<p>주소 없음 ${x.none.length}대</p>${chips(x.none)}` : '') + '</div>' : '') + '</div>';
  };
  const draw = () => {
    clearTimeout(drawT); drawT = 0;
    const rows = running ? Object.entries(res).sort((a, b) => a[0].localeCompare(b[0], 'ko')) : statusRows(res), t = statusTotal(res);   // 확인 중에는 줄이 움직이지 않게 이름순
    $('[data-copy]').disabled = !rows.length;
    const kind = ([, x]) => { const c = x.ok + x.bad.length; return !c ? 2 : x.bad.length === c ? 0 : x.bad.length ? 1 : 3; };
    const part = (name, l) => l.length ? `<h4>${name} ${l.length}곳</h4>${l.map(e => row(...e)).join('')}` : '';
    $('.rs-l').innerHTML = !rows.length ? '' : `<div class="rs-sum">확인한 <b>${t.ok + t.bad}대</b> 중 <b class="${t.bad ? 'b' : 'g'}">${t.bad}대 안 나옴</b> · 주소 없음 ${t.none}대 · 지도 전체 ${t.n}대</div>`
      + part('죽은 지역', rows.filter(e => kind(e) === 0)) + part('일부 안 나온 지역', rows.filter(e => kind(e) === 1)) + (running ? '' : part('확인 못 한 지역', rows.filter(e => kind(e) === 2 && !e[1].none.length)))
      + (running ? '' : !rows.some(e => kind(e) < 2) ? '<h4>죽은 지역이 없어요</h4>' : '')
      + (l => l.length ? `<h4>잘 나온 지역 ${l.length}곳</h4>${allOk || l.some(e => open.has(e[0])) ? l.map(e => row(...e)).join('') : `<button type="button" data-ok>${running ? '보기' : '펼치기'}</button> <span class="rs-w" style="margin:0">${escapeHtml(l.map(e => e[0]).join(', '))}</span>`}` : '')(rows.filter(e => kind(e) === 3))
      + (running || !t.none ? '' : `<h4>영상 주소 없는 카메라 ${t.none}대</h4>${rows.filter(e => e[1].none.length).map(([n, x]) => `<div class="rs-d" style="padding-left:0"><p>${escapeHtml(n)} ${x.none.length}대</p>${chips(x.none)}</div>`).join('')}`);
  };
  let held = 0;   // 누르는 동안 표를 다시 그리면 클릭이 사라진다
  const drawSoon = () => { if (!drawT) drawT = setTimeout(() => { drawT = 0; Date.now() - held < 600 ? drawSoon() : draw(); }, 1000); };
  box.addEventListener('pointerdown', () => { held = Date.now(); });
  const close = () => { stop = true; clearTimeout(drawT); box.remove(); document.getElementById('rsBack')?.remove(); document.removeEventListener('keydown', esc, true); };
  const esc = e => { if (e.key === 'Escape' && !box.hidden) { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', esc, true);

  const needList = async () => {
    say('카메라 목록을 불러오는 중…');
    loadUticOnce();
    for (let i = 0; i < 120 && !uticLoaded && box.isConnected; i++) await new Promise(z => setTimeout(z, 250));
    if (!uticLoaded) say('카메라 목록을 불러오지 못했어요.');
    return uticLoaded && box.isConnected;
  };
  // 카메라를 누르면 지도에서 연다. 확인은 뒤에서 계속되고, 아래 단추로 표에 돌아온다
  const openCam1 = async id => {
    if (!uticLoaded && !await needList()) return;
    const c = uticData.find(x => statusIdOf(x) === id);
    if (!c) { say('지도에서 이 카메라를 찾지 못했어요.'); return; }
    box.hidden = true;
    if (!document.getElementById('rsBack')) {
      const b = document.createElement('button'); b.id = 'rsBack'; b.type = 'button'; b.textContent = '지역 상태 표로 돌아가기';
      b.onclick = openRegionStatus; document.body.appendChild(b);
    }
    if (!uticOn) document.getElementById('uticBtn').click();
    map.setView([Number(c.lat), Number(c.lng)], Math.max(map.getZoom(), 16), { animate: false });
    renderUticMarkersInView();
    (uticMarkerById.get(id) || makeCctvMarker(c, 'UTIC'))?.fire('click');
  };

  // mode: 'quick' 모든 지역에서 몇 대씩 / 'one' 지역 하나를 모두
  const check = async (mode, only) => {
    if (running) return;
    running = true; stop = false; const began = Date.now(), screenOff = keepScreenOn();
    $('[data-run]').disabled = true; $('[data-stop]').hidden = false;
    const finish = () => { screenOff(); running = false; $('[data-run]').disabled = false; $('[data-stop]').hidden = true; if (box.isConnected) draw(); };
    if (!await needList()) { finish(); return; }
    reg = groupCamsByRegion(uticData).reg;
    const names = [...reg.keys()].filter(n => mode !== 'one' || (n || '기타') === only), nameOf = new Map(), pools = new Map(), hostOk = new Set(), asked = new Set(), quick = [];
    if (mode !== 'one') res = {};
    const put = (c, n) => { const h = statusHostOf(c); asked.add(c); if (!pools.has(h)) pools.set(h, []); pools.get(h).push([c, n]); };
    names.forEach(key => {
      const n = key || '기타', l = reg.get(key), has = l.filter(statusHostOf);
      l.forEach(c => nameOf.set(c, n));
      res[n] = { n: l.length, ok: 0, bad: [], none: l.filter(c => !statusHostOf(c)).map(c => [statusIdOf(c), c.name || '이름 없음']) };
      if (mode !== 'quick') { has.forEach(c => put(c, n)); return; }
      // 서버마다 따로 본다(한두 대뿐인 서버는 그 지역에 다른 서버가 없을 때만)
      const by = new Map(); has.forEach(c => { const h = statusHostOf(c); if (!by.has(h)) by.set(h, []); by.get(h).push(c); });
      [...by].sort((a, b) => b[1].length - a[1].length).filter((e, i) => !i || e[1].length >= 3).slice(0, 4).forEach(([h, pool]) => quick.push({ n, h, pool: pool.slice() }));
    });
    draw();
    let count = 0, done = 0, label = '';
    // 한 서버에 몰리지 않게 서버마다 2대, 전체 6대까지만 동시에 연다
    const drain = (onResult) => new Promise(end => {
      let live = 0; const busy = new Map();
      count = [...pools.values()].reduce((a, l) => a + l.length, 0); done = 0;
      const next = () => {
        if (stop || !box.isConnected) pools.clear();
        for (const [h, l] of [...pools].sort((a, b) => b[1].length - a[1].length)) {
          while (l.length && live < 6 && (busy.get(h) || 0) < 2) {
            const [c, n] = l.shift(); live++; busy.set(h, (busy.get(h) || 0) + 1);
            statusTry(c).then(r => {
              live--; busy.set(h, busy.get(h) - 1); done++;
              if (!stop) { if (r === 'OK') hostOk.add(h); onResult(c, n, r); }
              const sec = (Date.now() - t0) / 1000, left = done > 40 ? Math.ceil(sec / done * (count - done) / 60) : 0;
              if (!stop) { say(`${label} ${done} / ${count}대${left ? ` · 약 ${left}분 남음` : ''}`); drawSoon(); }
              next();
            });
          }
          if (!l.length) pools.delete(h);
        }
        if (!live && !pools.size) end();
      };
      const t0 = Date.now(); next();
    });
    const first = (c, n, r) => { if (r === 'OK') res[n].ok++; else if (r !== '건너뜀') res[n].bad.push([statusIdOf(c), c.name || '이름 없음', r]); };
    label = '확인 중…';
    if (mode === 'quick') {
      // 2대가 나오면 그 서버는 살아 있는 것으로 보고 멈춘다. 안 나오면 5대까지 본다
      const total = quick.length, busy = new Map(); let fin = 0;
      const worker = async () => {
        while (quick.length && !stop && box.isConnected) {
          let i = quick.findIndex(q => (busy.get(q.h) || 0) < 2);
          if (i < 0) { await new Promise(z => setTimeout(z, 200)); continue; }
          const { n, h, pool } = quick.splice(i, 1)[0]; busy.set(h, (busy.get(h) || 0) + 1);
          for (let k = 0, ok = 0; k < 5 && ok < 2 && pool.length && !stop && box.isConnected; k++) {
            const c = pool.splice(Math.floor(Math.random() * pool.length), 1)[0], v = await statusTry(c);
            if (stop) break;
            if (v === 'OK') ok++;
            first(c, n, v); drawSoon();
          }
          busy.set(h, busy.get(h) - 1); if (!stop) say(`${label} ${++fin} / ${total}`);
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      // 그사이 주소가 채워진 카메라는 '주소 없음'에서 뺀다
      nameOf.forEach((n, c) => { if (statusHostOf(c)) { const id = statusIdOf(c); res[n].none = res[n].none.filter(e => e[0] !== id); } });
    } else await drain(first);
    // 국가교통정보센터에서 늦게 찾은 주소가 있으면 그 카메라도 확인한다
    if (mode === 'one' && !stop && box.isConnected && names.some(k => res[k || '기타'].none.length)) {
      say('주소 없는 카메라의 주소를 찾는 중…');
      await Promise.race([window.__itsLinkDone || '', new Promise(z => setTimeout(z, 90000))]);
      const late = [...nameOf].filter(([c]) => !asked.has(c) && res[nameOf.get(c)].none.some(e => e[0] === statusIdOf(c)) && statusHostOf(c));
      late.forEach(([c, n]) => { res[n].none = res[n].none.filter(e => e[0] !== statusIdOf(c)); put(c, n); });
      if (late.length && !stop) await drain(first);
    }
    // 다른 카메라는 나오는 서버에서 실패한 것은 잠깐 끊겼을 수 있어 한 번 더 본다
    if (!stop && box.isConnected) {
      const byId = new Map([...asked].map(c => [statusIdOf(c), c]));
      names.forEach(k => res[k || '기타'].bad.forEach(e => { const c = byId.get(e[0]); if (c && hostOk.has(statusHostOf(c))) put(c, k || '기타'); }));
      if (pools.size) { label = '안 나온 카메라를 한 번 더 확인 중…'; await drain((c, n, r) => { const id = statusIdOf(c); if (r === 'OK') { res[n].ok++; res[n].bad = res[n].bad.filter(e => e[0] !== id); } }); }
    }
    if (!box.isConnected) { running = false; screenOff(); return; }
    const t = statusTotal(res), what = { quick: '지역마다 몇 대씩 확인', one: only + ' 모두 확인' }[mode] + (stop ? ' · 중간에 멈춤' : '');
    title = `${new Date().toLocaleString('ko-KR')} · ${what} · ${Math.max(1, Math.round((Date.now() - began) / 60000))}분 걸림`;
    say(`${title} · 확인한 ${t.ok + t.bad}대 중 ${t.bad}대 안 나옴, 주소 없음 ${t.none}대`);
    finish();
    try { localStorage.setItem(STATUS_KEY, JSON.stringify({ title, res })); } catch (_) {}
  };

  box.addEventListener('click', async e => {
    const at = q => e.target.closest(q);
    if (e.target === box && !running || at('[data-x]')) return close();
    if (at('[data-run]')) return check('quick');
    if (at('[data-stop]')) { stop = true; say('멈추는 중…'); return; }
    if (at('[data-copy]')) {
      const b = at('[data-copy]');
      try { await copyStatusTable(res, '[지역 상태] ' + (title || '확인 중')); b.textContent = '복사했어요'; } catch (_) { b.textContent = '복사하지 못했어요'; }
      setTimeout(() => { b.textContent = '표 복사'; }, 1800); return;
    }
    if (at('[data-ok]')) { allOk = true; draw(); return; }
    if (at('[data-cam]')) return openCam1(at('[data-cam]').dataset.cam);
    if (at('[data-one]')) return check('one', at('[data-one]').dataset.one);
    const tr = at('[data-r]'); if (tr) { const n = tr.dataset.r; open.has(n) ? open.delete(n) : open.add(n); draw(); }
  });
  try { const o = JSON.parse(localStorage.getItem(STATUS_KEY) || 'null'); if (o) { res = o.res; title = o.title; say('마지막 결과: ' + title); } } catch (_) {}
  if (!Object.keys(res).length) say('지역마다 몇 대씩 열어 보고 안 나오는 도시와 카메라를 알려 줍니다. 1~3분쯤 걸려요. 화면을 끄면 잠시 멈췄다가 다시 켜면 이어서 합니다.');
  draw();
}
