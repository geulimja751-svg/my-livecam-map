/* 지역별 카메라 점검 (index.html?audit=1)
   1) 목록 점검: 지역마다 카메라 수, 주소 종류, 색이 이상한 교량
   2) 재생 점검: 지역마다 몇 대씩 골라 영상 첫 조각까지 실제로 받아 본다. 해외에서 막히는 서버가 많아 한국에서 돌려야 정확하다. */
(async () => {
  const PROV = { 서울: 1, 부산: 1, 대구: 1, 인천: 1, 광주: 1, 대전: 1, 울산: 1, 세종: 1, 경기: 1, 강원: 1, 충북: 1, 충남: 1, 전북: 1, 전남: 1, 경북: 1, 경남: 1, 제주: 1 };
  const PRE = { E07: '대전', E10: '대구', E34: '경기 평택', E35: '경북 경주', E43: '충남 아산', E44: '경북 경산', E50: '전남 목포', E53: '전남 광양', E55: '경남 진주',
    L01: '서울', L02: '인천', L03: '경기 부천', L08: '경기 용인', L12: '경기 파주', L15: '경기 김포', L18: '경기 남양주', L19: '경기 수원', L23: '부산', L24: '경남 양산', L25: '경남 창원',
    L26: '경남 김해', L28: '경남 거제', L31: '광주', L34: '강원 원주', L36: '충남 천안', L37: '경북 포항', L41: '경북 구미' };
  const RIVER = { E60: '한강 교량', E61: '낙동강 교량', E62: '금강 교량', E63: '영산강 교량' };
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#0b0f17;color:#e6e9ef;font:13px/1.55 system-ui,sans-serif;overflow:auto;padding:16px';
  box.innerHTML = '<div style="max-width:900px;margin:auto"><h2 style="margin:0 0 8px">지역별 카메라 점검</h2><div id="auSt">카메라 목록을 불러오는 중…</div>'
    + '<div style="margin:10px 0;display:flex;gap:8px"><button id="auRun" disabled>재생 점검 시작</button><button id="auCopy">결과 복사</button></div><pre id="auOut" style="white-space:pre-wrap;font:12px/1.5 Consolas,monospace"></pre></div>';
  document.body.appendChild(box);
  box.querySelectorAll('button').forEach(b => { b.style.cssText = 'padding:9px 16px;border-radius:999px;border:1px solid #3a4456;background:#1a2230;color:#fff;font-size:13px'; });
  const $ = id => box.querySelector('#' + id), st = t => { $('auSt').textContent = t; };
  let listText = '', runText = '';
  const show = () => { $('auOut').textContent = runText + (runText ? '\n\n' : '') + listText; };
  $('auCopy').onclick = async () => { try { await navigator.clipboard.writeText($('auOut').textContent); st('복사했어요'); } catch (_) { const r = document.createRange(); r.selectNodeContents($('auOut')); const s = getSelection(); s.removeAllRanges(); s.addRange(r); st('글을 선택해 뒀어요. 복사를 눌러 주세요'); } };

  // ?audit=smart : 부산 스마트교차로 카메라마다 '설치 쪽'과 '보는 쪽'이 맞는지 본다
  if (new URLSearchParams(location.search).get('audit') === 'smart') {
    $('auRun').style.display = 'none';
    const W = 'https://utic-cctv-proxy.soop-proxy.workers.dev';
    const list = await (await fetch(W + '/busan/smart.json')).json();
    const out = { 바깥쪽: 0, 안쪽: 0, 옆: 0, 좌표없음: 0, 실패: 0 }, odd = [];
    for (let i = 0; i < list.length; i++) {
      const [id, nm, lat, lng] = list[i];
      st(`교차로 ${i + 1}/${list.length} 확인 중…`);
      try {
        const cams = await (await fetch(`${W}/busan/smart/${id}.json`)).json();
        for (const c of cams) {
          const ky = c.lat - lat, kx = (c.lng - lng) * Math.cos(lat * Math.PI / 180);
          if (!Number.isFinite(ky) || !Number.isFinite(kx) || Math.hypot(kx, ky) * 111000 < 4) { out.좌표없음++; odd.push(`${nm} · ${c.n} · 좌표 없음/중심과 같음 · 각도 ${c.d}`); continue; }
          const pos = (Math.atan2(kx, ky) * 180 / Math.PI + 360) % 360, d = Number(c.d);
          const diff = Math.abs(((d - pos) % 360 + 540) % 360 - 180); // 0=설치한 쪽(바깥)을 가리킴, 180=교차로 중심을 가리킴
          const k = diff < 60 ? '바깥쪽' : diff > 120 ? '안쪽' : '옆';
          out[k]++;
          if (k !== '바깥쪽') odd.push(`${nm} · ${c.n} · ${k} · 설치 ${Math.round(pos)}° / 보는 ${d}°`);
        }
      } catch (e) { out.실패++; odd.push(`${nm} · 목록 실패`); }
    }
    listText = '[스마트교차로 방향 점검]\n' + Object.entries(out).map(([k, v]) => `${k} ${v}`).join(' · ') + '\n\n' + odd.join('\n');
    st('끝났어요'); show(); return;
  }
  await loadUticOnce();
  for (let i = 0; i < 120 && !uticLoaded; i++) await new Promise(r => setTimeout(r, 500));
  if (!uticLoaded) { st('목록을 불러오지 못했어요. 새로고침해 주세요.'); return; }
  st('국가교통정보센터에서 카메라를 찾는 중… (최대 1~2분)');
  const itsText = await Promise.race([window.__itsLinkDone || '', new Promise(r => setTimeout(() => r('시간 초과'), 150000))]);

  // 지역: 이름 앞의 '경남 양산' → 없으면 카메라 번호 → 그래도 없으면 가까운(5km) 카메라의 지역
  const own = c => {
    const w = String(c.originalName || c.name || '').trim().replace(/^(경기|강원|충청북|충청남|전라북|전라남|경상북|경상남)도\s/, (m, a) => ({ 경기: '경기', 강원: '강원', 충청북: '충북', 충청남: '충남', 전라북: '전북', 전라남: '전남', 경상북: '경북', 경상남: '경남' })[a] + ' ').split(/\s+/);
    if (PROV[w[0]] && w.length > 1) return /^(서울|부산|대구|인천|광주|대전|울산|세종|제주)$/.test(w[0]) ? w[0] : w[0] + ' ' + w[1];
    return PRE[String(c.uticId || '').slice(0, 3)] || '';
  };
  const flood = c => isFloodId(c.uticId) || isFloodControlCctvUrl(c.url);
  const riverOf = c => RIVER[String(c.uticId || '').slice(0, 3)] || (/hrfco/i.test(c.url) ? RIVER.E60 : /nakdong/i.test(c.url) ? RIVER.E61 : /geum/i.test(c.url) ? RIVER.E62 : RIVER.E63);
  const grid = new Map(), cell = 0.05, gk = (a, b) => Math.floor(a / cell) + ':' + Math.floor(b / cell);
  uticData.forEach(c => { c.__rg = own(c); if (c.__rg && !flood(c)) { const k = gk(+c.lat, +c.lng); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(c); } });
  const near = c => { let b = null, m = 0.06; const x = Math.floor(+c.lat / cell), y = Math.floor(+c.lng / cell); for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) (grid.get((x + i) + ':' + (y + j)) || []).forEach(o => { const d = Math.hypot(o.lat - c.lat, o.lng - c.lng); if (d < m) { m = d; b = o; } }); return b ? b.__rg : '기타'; };
  const hostOf = c => { const u = String(c.url || '').trim(); if (!u) return liveUticId(c) ? '(번호로 조회)' : '(주소 없음)'; try { const x = new URL(u, location.href); return x.host.startsWith('utic-cctv-proxy') ? '워커' + x.pathname.replace(/\/\d.*$/, '') : x.host; } catch (_) { return '(이상한 주소)'; } };
  const reg = new Map();
  uticData.forEach(c => { const r = flood(c) ? riverOf(c) : (c.__rg || near(c)); if (!reg.has(r)) reg.set(r, []); reg.get(r).push(c); });
  const top = l => { const m = {}; l.forEach(c => { const h = hostOf(c); m[h] = (m[h] || 0) + 1; }); return Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 4).map(e => e[0] + ' ' + e[1]).join(', '); };
  const names = [...reg.keys()].sort((a, b) => a.localeCompare(b, 'ko'));
  const bridge = uticData.filter(c => !flood(c) && /(교|대교)(\s*\(.*\))?$/.test(String(c.name || '').trim()) && !/(학교|초교|중교|고교|종교|불교)/.test(c.name));
  listText = '[목록] 카메라 ' + uticData.length + '대, 지역 ' + names.length + '곳\n' + names.map(n => n + ' | ' + reg.get(n).length + '대 | ' + top(reg.get(n))).join('\n')
    + '\n\n[교량] 홍수통제소 ' + uticData.filter(flood).length + '대 / 이름이 "교"로 끝나지만 홍수통제소가 아닌 카메라 ' + bridge.length + '대\n주소: ' + top(bridge)
    + '\n' + bridge.slice(0, 60).map(c => c.name + ' <' + hostOf(c) + '>').join(' / ');
  const nu = {}; uticData.filter(c => hostOf(c) === '(주소 없음)').forEach(c => { const w = String(c.name || '').trim().split(/\s+/), k = (c.__rg || near(c)) + (PROV[w[0]] || w.length < 2 ? '' : '/' + w[0]); (nu[k] = nu[k] || []).push(c); });
  listText = '[주소 없음] ' + Object.values(nu).reduce((a, l) => a + l.length, 0) + '대\n' + Object.entries(nu).sort((a, b) => b[1].length - a[1].length).slice(0, 40).map(([k, l]) => k + ' ' + l.length + '대: ' + l.slice(0, 3).map(c => c.name + ' (' + (+c.lat).toFixed(2) + ',' + (+c.lng).toFixed(2) + ')').join(', ')).join('\n') + '\n\n' + listText;
  // 안전ON에는 있는데 지도에 없는 카메라
  const onAll = await loadBusanList(), mine = new Set(); uticData.forEach(c => { [c.url, ...(c.busanAlt || []).map(x => x.u)].forEach(u => { const k = busanKeyOf(u); if (k) mine.add(k); }); });
  const miss = onAll.filter(x => !x[3].some(k => mine.has(k)));
  const missText = '[안전ON 누락] 전체 ' + onAll.length + '대 중 지도에 없는 것 ' + miss.length + '대\n' + miss.map(x => x[0][0] + ' <' + x[4] + '> ' + x[1].toFixed(4) + ',' + x[2].toFixed(4)).join('\n') + '\n이유: ' + (window.__busanLeft || []).join(' / ') + '\n\n';
  // 중복 주소: 같은 영상 주소를 쓰는 카메라가 둘 이상 (chunklist·쿼리 차이는 무시)
  const normU = u => { try { const x = new URL(u); return /\/(busan|gg|hls|tcp-hls)/.test(x.pathname) ? x.href : x.host + x.pathname.replace(/\/(playlist|chunklist[^/]*|index)\.m3u8$/, ''); } catch (_) { return ''; } };
  const km = (a, b) => Math.hypot((a.lat - b.lat) * 111, (a.lng - b.lng) * 90);
  const byU = {}; uticData.forEach(c => { const k = normU(String(c.url || '').trim()); if (k) (byU[k] = byU[k] || []).push(c); });
  const dups = Object.entries(byU).filter(e => e[1].length > 1);
  const pos = c => c.name + '(' + (+c.lat).toFixed(4) + ',' + (+c.lng).toFixed(4) + (c.uticId ? ',' + c.uticId : '') + ')';
  // 부산 ITS 번호(cctv_N)와 안전ON 번호(N_이름) 대조
  const bl = {}; (await loadBusanList()).forEach(([n, la, lo, , gb]) => { const m = gb === '810' && /^(\d{3})_(.+)$/.exec(n[0]); if (m) bl[+m[1]] = { name: m[2], lat: la, lng: lo }; });
  const bus = uticData.map(c => ({ c, m: /its-stream\d*\.busan\.go\.kr.*\/cctv_(\d+)\.stream/.exec(c.url || '') })).filter(x => x.m);
  const cmp = bus.filter(x => bl[+x.m[1]]), far = cmp.filter(x => km(x.c, bl[+x.m[1]]) > 0.4);
  listText = missText + '[부산 번호 대조] ITS 번호 카메라 ' + bus.length + '대, 안전ON과 비교 가능 ' + cmp.length + '대, 위치가 400m 넘게 다른 것 ' + far.length + '대\n'
    + far.map(x => 'cctv_' + x.m[1] + ' ← ' + pos(x.c) + ' / 안전ON ' + x.m[1] + '번은 ' + bl[+x.m[1]].name + ' ' + km(x.c, bl[+x.m[1]]).toFixed(1) + 'km <' + new URL(x.c.url).host.split('.')[0] + '>').join('\n')
    + '\n\n[중복 주소] ' + dups.length + '건\n' + dups.map(([k, l]) => k.slice(0, 80) + ' ← ' + l.map(pos).join(' / ')).join('\n') + '\n\n' + listText;
  listText = '[ITS 연결]\n' + (itsText || '없음') + '\n\n' + listText;
  show(); st('목록 점검이 끝났어요. 한국에서 접속 중이면 "재생 점검 시작"을 눌러 주세요(약 3~5분).');
  $('auRun').disabled = false;

  // 한 대 점검: 첫 영상 조각까지 받으면 성공
  const TO = 14000;
  async function check(c) {
    if (c.openPage) return '건너뜀';
    if (c.kakaoVod) return '건너뜀';   // 대전 녹화 클립(mp4)은 영상 조각 방식 점검이 맞지 않는다
    if (c.kakaoKey) c = { ...c, url: (await resolveKakaoStream(c.kakaoKey))?.url || c.url };   // 강릉(카카오 번호): 최신 주소로 점검   // 공식 사이트 새 창으로 여는 카메라(강릉)는 여기서 재생할 수 없다
    let u = freshKtictFor(c.url) || normalizeKtictUrl(String(c.url || '').trim()), viaId = false;
    const byId = async () => { viaId = true; const r = await resolveUticStream(c.uticId); return r.url; };
    if (!u && !c.uticId) return '주소 없음';
    try { if (!u) u = await byId(); } catch (e) { return '번호 조회 실패'; }
    const one = async src => {
      src = await busanFreshUrl(src).catch(() => '') || src;   // 부산 안전ON: 실제 재생과 같은 새 주소로 점검
      src = getAutoWorkerPlaybackUrl(src) || src;
      if (/\/gg\/\d+\.mp4/.test(src)) return '건너뜀';
      if (/^http:/.test(src)) return 'http 주소라 막힘';
      if (!/m3u8|\/hls\b/i.test(src)) return await new Promise(res => { const v = document.createElement('video'); v.muted = true; const t = setTimeout(() => end('응답 없음'), TO); const end = r => { clearTimeout(t); v.removeAttribute('src'); v.load(); res(r); }; v.onloadeddata = () => end('OK'); v.onerror = () => end('영상 오류'); v.src = src; v.play().catch(() => {}); });
      return await new Promise(res => {
        const h = new Hls({ enableWorker: true, maxBufferLength: 2 }), v = document.createElement('video'); let last = '';
        const end = r => { clearTimeout(t); h.destroy(); res(r); }, t = setTimeout(() => end(last || '응답 없음'), TO);
        h.on(Hls.Events.FRAG_LOADED, () => end('OK'));
        h.on(Hls.Events.ERROR, (_, d) => { const code = d.response && d.response.code; last = code ? 'HTTP ' + code : /Timeout/i.test(d.details) ? '응답 없음' : '접속 막힘'; if (d.fatal) end(last); });
        h.loadSource(src); h.attachMedia(v);
      });
    };
    let r = await one(u);
    if (r !== 'OK' && r !== '건너뜀' && !viaId && c.uticId) { try { const u2 = await byId(); if (u2 !== u) r = (await one(u2)) === 'OK' ? 'OK' : r; } catch (_) {} }
    return r;
  }
  const pick = (l, n) => { const a = l.slice(), out = []; while (a.length && out.length < n) out.push(a.splice(Math.floor(Math.random() * a.length), 1)[0]); return out; };
  $('auRun').onclick = async () => {
    $('auRun').disabled = true;
    const list = names.filter(n => !/교량$/.test(n)), res = {}; let i = 0, done = 0;
    const worker = async () => { while (i < list.length) { const n = list[i++], tries = []; const l = reg.get(n);
      const first = pick(l, 4); for (const c of first) { const r = await check(c); if (r !== '건너뜀') tries.push({ n: c.name, r, h: hostOf(c) }); if (tries.filter(x => x.r === 'OK').length >= 2) break; }
      if (tries.length && !tries.some(x => x.r === 'OK')) for (const c of pick(l.filter(c => !first.includes(c)), 6)) { const r = await check(c); if (r !== '건너뜀') tries.push({ n: c.name, r, h: hostOf(c) }); if (r === 'OK') break; }
      res[n] = tries; st('재생 점검 중… ' + (++done) + ' / ' + list.length + ' 지역'); render(false); } };
    const render = end => {
      const bad = [], half = [], good = [], skip = [];
      Object.entries(res).forEach(([n, t]) => { const ok = t.filter(x => x.r === 'OK').length; const why = {}; t.filter(x => x.r !== 'OK').forEach(x => { why[x.r] = (why[x.r] || 0) + 1; }); const w = Object.entries(why).map(e => e[0] + ' ' + e[1]).join(', ');
        if (!t.length) skip.push(n); else if (!ok) bad.push(n + ' (' + reg.get(n).length + '대) — ' + t.length + '대 모두 실패: ' + w + ' <' + [...new Set(t.map(x => x.h))].slice(0, 3).join(', ') + '>'); else if (ok < t.length / 2) half.push(n + ' — ' + ok + '/' + t.length + ' 성공, ' + w); else good.push(n); });
      runText = '[재생 점검' + (end ? ' 완료' : ' 진행 중') + '] ' + new Date().toLocaleString('ko-KR') + '\n전부 안 나온 지역 ' + bad.length + '곳\n' + bad.map(x => '  ✕ ' + x).join('\n') + '\n일부만 나온 지역 ' + half.length + '곳\n' + half.map(x => '  △ ' + x).join('\n') + '\n잘 나온 지역 ' + good.length + '곳: ' + good.join(', ') + (skip.length ? '\n점검 제외(경기도 인증 영상): ' + skip.join(', ') : ''); show(); };
    await Promise.all(Array.from({ length: 6 }, worker)); render(true); st('끝났어요. "결과 복사"를 눌러 붙여 넣어 주세요.'); $('auRun').disabled = false;
  };
})();
