/* 카메라 한 대가 지금 나오는지 확인한다. index.html의 재생 함수들을 쓰며, audit.js와 status.js가 함께 쓴다. */
// 한 대 점검: 첫 영상 조각까지 받으면 성공
const CHECK_TIMEOUT = 14000;
// light: 영상 조각이 오기 시작하면 바로 끊는다(전체 확인에서 데이터를 아낀다)
async function checkCam(c, light) {
  if (c.openPage) return '건너뜀';
  if (c.kakaoVod || c.djClip) return '건너뜀';   // 대전 녹화 클립(mp4)은 영상 조각 방식 점검이 맞지 않는다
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
    if (!c.kakaoKey && !/m3u8|\/hls\b/i.test(src)) return await new Promise(res => { const v = document.createElement('video'); v.muted = true; const t = setTimeout(() => end('응답 없음'), CHECK_TIMEOUT); const end = r => { clearTimeout(t); v.removeAttribute('src'); v.load(); res(r); }; v.onloadeddata = () => end('OK'); v.onerror = () => end('영상 오류'); v.src = src; v.play().catch(() => {}); });
    return await new Promise(res => {
      const frags = new Set(), h = new Hls({ enableWorker: !light, maxBufferLength: 2, ...(light ? { xhrSetup: (x, url) => x.addEventListener('progress', e => { if (frags.has(url) && x.status < 300 && e.loaded > 30000) end('OK'); }) } : {}) }), v = document.createElement('video'); let last = '';
      const end = r => { clearTimeout(t); h.destroy(); res(r); }, t = setTimeout(() => end(last || '응답 없음'), CHECK_TIMEOUT);
      if (light) h.on(Hls.Events.FRAG_LOADING, (_, d) => frags.add(d.frag.url));
      h.on(Hls.Events.FRAG_LOADED, () => end('OK'));
      h.on(Hls.Events.ERROR, (_, d) => { const code = d.response && d.response.code; last = code >= 400 ? 'HTTP ' + code : code ? '영상 오류' : /Timeout/i.test(d.details) ? '응답 없음' : '접속 막힘'; if (d.fatal) end(last); });
      h.loadSource(src); h.attachMedia(v);
    });
  };
  let r = await one(u);
  if (r !== 'OK' && r !== '건너뜀' && !viaId && c.uticId) { try { const u2 = await byId(); if (u2 !== u) r = (await one(u2)) === 'OK' ? 'OK' : r; } catch (_) {} }
  return r;
}

/* 지도의 모든 도로 카메라를 지역별로 나눈다(지역 상태·audit.js 공용). 이름 → 번호 → 가까운 카메라 순으로 지역을 찾는다. */
function groupCamsByRegion(list) {
  const PROV = { 서울: 1, 부산: 1, 대구: 1, 인천: 1, 광주: 1, 대전: 1, 울산: 1, 세종: 1, 경기: 1, 강원: 1, 충북: 1, 충남: 1, 전북: 1, 전남: 1, 경북: 1, 경남: 1, 제주: 1 };
  const PRE = { E07: '대전', E10: '대구', E34: '경기 평택', E35: '경북 경주', E43: '충남 아산', E44: '경북 경산', E50: '전남 목포', E53: '전남 광양', E55: '경남 진주',
    L01: '서울', L02: '인천', L03: '경기 부천', L08: '경기 용인', L12: '경기 파주', L15: '경기 김포', L18: '경기 남양주', L19: '경기 수원', L23: '부산', L24: '경남 양산', L25: '경남 창원',
    L26: '경남 김해', L28: '경남 거제', L31: '광주', L34: '강원 원주', L36: '충남 천안', L37: '경북 포항', L41: '경북 구미' };
  // 도 이름 없이 시 이름부터 적힌 카메라(예: '청주 흥덕사거리')
  const CITY = {};
  Object.entries({ 경기: '수원 성남 의정부 안양 부천 광명 평택 동두천 안산 고양 과천 구리 남양주 오산 시흥 군포 의왕 하남 용인 파주 이천 안성 김포 화성 양주 포천 여주 연천 가평 양평',
    강원: '춘천 원주 강릉 동해 태백 속초 삼척 홍천 횡성 영월 평창 정선 철원 화천 양구 인제 양양', 충북: '청주 충주 제천 보은 옥천 영동 증평 진천 괴산 음성 단양',
    충남: '천안 공주 보령 아산 서산 논산 계룡 당진 금산 부여 서천 청양 홍성 예산 태안', 전북: '전주 군산 익산 정읍 남원 김제 완주 진안 무주 장수 임실 순창 고창 부안',
    전남: '목포 여수 순천 나주 광양 담양 곡성 구례 고흥 보성 화순 장흥 강진 해남 영암 무안 함평 영광 장성 완도 진도 신안',
    경북: '포항 경주 김천 안동 구미 영주 영천 상주 문경 경산 의성 청송 영양 영덕 청도 고령 성주 칠곡 예천 봉화 울진 울릉',
    경남: '창원 진주 통영 사천 김해 밀양 거제 양산 의령 함안 창녕 남해 하동 산청 함양 거창 합천' })
    .forEach(([p, l]) => l.split(' ').forEach(n => { CITY[n] = p + ' ' + n; }));
  const RIVER = { E60: '한강 교량', E61: '낙동강 교량', E62: '금강 교량', E63: '영산강 교량' };
  // 지역: 이름 앞의 '경남 양산' → 없으면 카메라 번호 → 그래도 없으면 가까운(5km) 카메라의 지역
  const own = c => {
    const w = String(c.originalName || c.name || '').trim().replace(/^(경기|강원|충청북|충청남|전라북|전라남|경상북|경상남)도\s/, (m, a) => ({ 경기: '경기', 강원: '강원', 충청북: '충북', 충청남: '충남', 전라북: '전북', 전라남: '전남', 경상북: '경북', 경상남: '경남' })[a] + ' ').split(/\s+/);
    // '과천대로(과천)'·'천안시청'처럼 시 이름으로 시작하는 말은 그 시로 본다
    const cityIn = t => CITY[t.replace(/(시|군)$/, '')] || CITY[Object.keys(CITY).find(n => t.startsWith(n) && t.length > n.length && !t.startsWith(n + '마을'))] || '';
    if (/^(서울|부산|대구|인천|광주|대전|울산|세종|제주)$/.test(w[0]) && w.length > 1) return w[0];
    if (PROV[w[0]] && w.length > 1) { const k = cityIn(w[1]); return k.startsWith(w[0]) ? k : w[0] + ' ' + w[1]; }
    const m = /^(?:([가-힣]{2})(?:시|군)\(|([가-힣]{2,3})(?:시|군)?\s|전남광주\s+([가-힣]{2,3})\s)/.exec(w.join(' ')), t = m && (m[3] || m[1] || m[2]);
    if (t && CITY[t]) return CITY[t];
    if (/^(제주|서귀포)시?[\s(]/.test(w.join(' '))) return '제주';
    return PRE[String(c.uticId || '').slice(0, 3)] || '';
  };
  const flood = c => isFloodId(c.uticId) || isFloodControlCctvUrl(c.url);
  const riverOf = c => RIVER[String(c.uticId || '').slice(0, 3)] || (/hrfco/i.test(c.url) ? RIVER.E60 : /nakdong/i.test(c.url) ? RIVER.E61 : /geum/i.test(c.url) ? RIVER.E62 : RIVER.E63);
  const grid = new Map(), cell = 0.05, gk = (a, b) => Math.floor(a / cell) + ':' + Math.floor(b / cell);
  list.forEach(c => { c.__rg = own(c); if (c.__rg && !flood(c)) { const k = gk(+c.lat, +c.lng); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(c); } });
  const near = c => { let b = null, m = 0.06; const x = Math.floor(+c.lat / cell), y = Math.floor(+c.lng / cell); for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) (grid.get((x + i) + ':' + (y + j)) || []).forEach(o => { const d = Math.hypot(o.lat - c.lat, o.lng - c.lng); if (d < m) { m = d; b = o; } }); return b ? b.__rg : '기타'; };
  const reg = new Map();
  list.forEach(c => { const r = flood(c) ? riverOf(c) : (c.__rg || near(c)); if (!reg.has(r)) reg.set(r, []); reg.get(r).push(c); });
  return { reg, near, flood, PROV };
}
