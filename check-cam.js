/* 카메라 한 대가 지금 나오는지 확인한다. index.html의 재생 함수들을 쓰며, audit.js와 status.js가 함께 쓴다. */
// 한 대 점검: 첫 영상 조각까지 받으면 성공
const CHECK_TIMEOUT = 14000;
async function checkCam(c) {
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
    if (!c.kakaoKey && !/m3u8|\/hls\b/i.test(src)) return await new Promise(res => { const v = document.createElement('video'); v.muted = true; const t = setTimeout(() => end('응답 없음'), CHECK_TIMEOUT); const end = r => { clearTimeout(t); v.removeAttribute('src'); v.load(); res(r); }; v.onloadeddata = () => end('OK'); v.onerror = () => end('영상 오류'); v.src = src; v.play().catch(() => {}); });
    return await new Promise(res => {
      const h = new Hls({ enableWorker: true, maxBufferLength: 2 }), v = document.createElement('video'); let last = '';
      const end = r => { clearTimeout(t); h.destroy(); res(r); }, t = setTimeout(() => end(last || '응답 없음'), CHECK_TIMEOUT);
      h.on(Hls.Events.FRAG_LOADED, () => end('OK'));
      h.on(Hls.Events.ERROR, (_, d) => { const code = d.response && d.response.code; last = code ? 'HTTP ' + code : /Timeout/i.test(d.details) ? '응답 없음' : '접속 막힘'; if (d.fatal) end(last); });
      h.loadSource(src); h.attachMedia(v);
    });
  };
  let r = await one(u);
  if (r !== 'OK' && r !== '건너뜀' && !viaId && c.uticId) { try { const u2 = await byId(); if (u2 !== u) r = (await one(u2)) === 'OK' ? 'OK' : r; } catch (_) {} }
  return r;
}
