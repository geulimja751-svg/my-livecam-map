/* 카메라 점검 엔진: status.html이 지도(index.html?engine)를 숨은 창으로 열어 그 안에서 돌린다.
   1) 지역·서버마다 몇 대씩 영상 첫 부분만 받아 가볍게 훑고
   2) 의심되는 카메라만 지도의 실제 플레이어로 열어 본다 → 지도에서 안 나오는 것만 '안 나옴'이 된다.
   기관 서버에 부담을 주거나 접속이 막히지 않게 한 서버에 동시에 2대까지만 연결한다.
   해외에서 막히는 기관이 많아 워커가 아니라 보는 사람의 브라우저에서 확인한다. */
const STATUS_DOC2 = db.collection('livecam').doc('status_check');
const statusSleep = ms => new Promise(z => setTimeout(z, ms));
const statusIdOf = c => String(c.id || `${c.name}:${c.lat}:${c.lng}`);
// 영상을 내주는 서버. 같은 지역이라도 서버가 다르면 따로 확인한다(번호만 다른 서버는 하나로 본다)
function statusHostOf(c) {
  if (!c.kakaoKey && (c.gnPage || c.openPage)) return '';   // 공식 사이트 링크만 있는 카메라
  if (c.djClip) return '대전교통정보센터';
  if (c.kakaoKey) return c.kakaoVod ? '카카오 녹화' : '카카오';
  const u = String(c.url || '').trim();
  if (!u) return liveUticId(c) ? 'UTIC 번호 조회' : '';
  try { const x = new URL(u, location.href); return x.host.startsWith('utic-cctv-proxy') ? '워커 ' + x.pathname.replace(/\/[^/]*$/, '') : /^[\d.:]+$/.test(x.host) ? x.host : x.host.replace(/\d+/g, ''); }
  catch (_) { return '잘못된 주소'; }
}

// 휴대폰은 화면이 꺼지거나 다른 앱으로 가면 페이지를 멈춘다 → 돌아올 때까지 기다리고, 그사이 끊긴 확인은 다시 한다
let statusHides = 0;
document.addEventListener('visibilitychange', () => { if (document.hidden) statusHides++; });
const statusVisible = async () => { if (!document.hidden) return; while (document.hidden) await statusSleep(300); await statusSleep(1000); };
async function statusSteady(work) {
  for (let i = 0; ; i++) {
    await statusVisible();
    const at = statusHides, v = await work().catch(e => ({ v: 'slow', why: '확인 실패' }));
    if (v.v === 'ok' || at === statusHides || i >= 4) return v;
  }
}

/* 1단계: 플레이어 없이 목록과 영상 조각의 첫 부분만 받는다 */
async function statusGet(url, text, ms = 8000) {
  const stop = new AbortController(), t = setTimeout(() => stop.abort(), ms);
  try {
    const r = await fetch(url, { signal: stop.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    if (text) return { url: r.url || url, text: await r.text() };
    const { value } = await r.body.getReader().read();
    if (!value?.length) throw new Error('빈 영상');
    return true;
  } catch (e) { throw new Error(e.name === 'AbortError' ? '응답 없음' : /^(HTTP|빈)/.test(e.message) ? e.message : '연결 안 됨'); }
  finally { clearTimeout(t); if (!text) stop.abort(); }
}
async function statusHls(src) {
  let p = await statusGet(src, true);
  for (let i = 0; i < 2 && /#EXT-X-STREAM-INF/.test(p.text); i++) {
    const l = p.text.split(/\r?\n/), at = l.findIndex(x => x.startsWith('#EXT-X-STREAM-INF')), next = l.slice(at + 1).find(x => x && !x.startsWith('#'));
    p = await statusGet(new URL(next, p.url).href, true);
  }
  if (!p.text.includes('#EXTM3U')) throw new Error('영상 목록이 아님');
  const seg = p.text.split(/\r?\n/).filter(x => x && !x.startsWith('#')).pop();
  if (!seg) throw new Error('영상 조각 없음');
  return statusGet(new URL(seg, p.url).href);
}
async function statusProbe(c) {
  try {
    // 이 종류는 지도의 실제 플레이어로만 정확히 볼 수 있다
    if (jeonjuIdOf(c.url) || /^https:\/\/its1\.pyeongtaek\.go\.kr/.test(c.url || '') || c.busanSmart || isFloodId(c.uticId)) return { v: 'play' };
    if (c.djClip) return (await resolveDaejeonClip(c.djClip)) ? { v: 'ok' } : { v: 'bad', why: '최근 영상 없음' };
    let u = '';
    if (c.kakaoKey) u = (await resolveKakaoStream(c.kakaoKey))?.url || '';
    u = u || freshKtictFor(c.url) || normalizeKtictUrl(String(c.url || '').trim());
    if (!u && c.uticId) u = (await resolveUticStream(c.uticId)).url;
    if (!u) return { v: 'bad', why: '주소를 받지 못함' };
    u = await busanFreshUrl(u).catch(() => '') || u;
    u = getAutoWorkerPlaybackUrl(u) || u;
    if (/^http:/.test(u)) return { v: 'bad', why: 'http 주소라 막힘' };
    await (/m3u8|\/hls\b/i.test(u) ? statusHls(u) : statusGet(u));
    return { v: 'ok' };
  } catch (e) { return { v: 'bad', why: e.message }; }
}

/* 2단계: 지도에서 누른 것과 똑같이 연다. 화면에 영상이 나오면 정상, 실패 안내가 뜨면 안 나옴, 둘 다 아니면 느림 */
function statusOpen(c) {
  map.setView([Number(c.lat), Number(c.lng)], 16, { animate: false });
  makeCctvMarker(c, 'UTIC')?.fire('click');
}
async function statusPlay(c, limit = 25000) {
  statusOpen(c);
  const wrap = document.getElementById('videoWrap');
  for (const t0 = Date.now(); Date.now() - t0 < limit;) {
    await statusSleep(300);
    if ([...wrap.querySelectorAll('video')].some(v => v.readyState >= 2 && v.videoWidth) || [...wrap.querySelectorAll('img.mjpeg-view')].some(i => i.naturalWidth > 1)) return { v: 'ok' };
    const st = wrap.querySelector('.video-state'), msg = st && !st.querySelector('.spin') ? st.textContent.replace(/\s+/g, ' ').trim() : '';
    if (msg && /실패|오류|못했|못하|만료|찾을 수 없|없습니다|없어요|않아요|열 수 없|막고/.test(msg)) return { v: 'bad', why: msg.slice(0, 70) };
  }
  return { v: 'slow', why: '25초 안에 안 열림' };
}

window.statusEngine = {
  open: id => { const c = uticData.find(x => statusIdOf(x) === id); if (c) statusOpen(c); return !!c; },
  close: () => closeCam(),
  async last() { try { const d = await STATUS_DOC2.get(); return d.exists ? JSON.parse(d.data().json) : null; } catch (_) { return null; } },
  async ready() {
    if (!uticOn) document.getElementById('uticBtn').click();
    for (let i = 0; i < 160 && !uticLoaded; i++) await statusSleep(250);
    if (!uticLoaded) throw new Error('카메라 목록을 불러오지 못했어요');
    await Promise.race([loadFails(), statusSleep(4000)]);
  },
  stop() { this.stopped = true; },
  /* mode: quick 지역마다 몇 대씩 / again 지난번 안 나온 것만 / region 지역 하나를 모두
     prev: 지난 결과. 돌려주는 값: { at, mode, groups: [{ key, region, host, total, ok, bad: [{id,name,why,since}], slow: […], dead, since }], none: {지역: [[id, 이름]]} } */
  async run({ mode, region, prev }, tell) {
    this.stopped = false;
    const me = this, going = () => !me.stopped, oldBad = new Map(), oldDead = new Map();
    (prev?.groups || []).forEach(g => { if (g.dead) oldDead.set(g.key, g.since); [...g.bad, ...g.slow].forEach(x => oldBad.set(x.id, x.since || prev.at)); });
    const { reg } = groupCamsByRegion(uticData), groups = new Map(), none = {}, now = Date.now();
    reg.forEach((list, r0) => {
      const r = r0 || '기타';
      list.forEach(c => {
        const h = statusHostOf(c);
        if (!h) { (none[r] = none[r] || []).push([statusIdOf(c), c.name || '이름 없음']); return; }
        const key = r + '|' + h;
        if (!groups.has(key)) groups.set(key, { key, region: r, host: h, cams: [], total: 0, ok: 0, bad: [], slow: [], dead: false, since: 0 });
        const g = groups.get(key); g.cams.push(c); g.total++;
      });
    });
    let gs = [...groups.values()];
    if (mode === 'region') gs = gs.filter(g => g.region === region);
    const was = c => oldBad.has(statusIdOf(c)) || isFailing(c);   // 지난번에 안 나왔거나, 지도에서 보다가 실패한 카메라를 먼저 본다
    gs.forEach(g => {
      const known = g.cams.filter(was).slice(0, 6), rest = g.cams.filter(c => !known.includes(c));
      for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
      g.todo = mode === 'region' ? [...g.cams] : mode === 'again' ? known : [...known, ...rest.slice(0, 2)];
      g.spare = mode === 'quick' ? rest.slice(2, 3) : [];
      g.open = g.todo.length; g.suspects = [];
    });
    gs = gs.filter(g => g.todo.length);
    let done = 0, count = gs.reduce((a, g) => a + g.todo.length, 0), waiting = 0, playing = '';
    const out = () => ({ at: now, mode, region: region || '', groups: gs.map(({ key, region, host, total, ok, bad, slow, dead, since }) => ({ key, region, host, total, ok, bad, slow, dead, since })), none });
    const say = () => tell({ done, count, waiting, playing }, out());
    const entry = (c, why) => ({ id: statusIdOf(c), name: c.name || '이름 없음', why, since: oldBad.get(statusIdOf(c)) || now });

    // 실제 플레이어는 하나뿐이라 줄을 세운다
    const line = []; let scanning = true;
    const settle = g => {   // 한 서버의 가벼운 확인이 끝났다
      if (!g.ok && g.spare.length && g.suspects.every(s => s.r.v === 'bad')) { const c = g.spare.pop(); g.todo.push(c); g.open++; count++; return; }
      if (g.suspects.length) { line.push(g); waiting += g.suspects.length; }
    };
    const player = async () => {
      while (going() && (scanning || line.length)) {
        const g = line.shift(); if (!g) { await statusSleep(200); continue; }
        let miss = 0, seen = 0;
        for (const { c, r } of g.suspects) {
          waiting--;
          // 하나도 안 나온 서버는 2대를 열어 봐서 모두 실패하면 서버 전체가 죽은 것으로 본다. 지역 전체 확인은 20대까지만 열어 본다
          if (g.dead) { g.bad.push(entry(c, r.why || '서버 전체가 안 나옴')); say(); continue; }
          if (seen >= 20) { g.slow.push(entry(c, (r.why || '') + ' (가볍게만 확인)')); say(); continue; }
          if (!going()) return;
          playing = c.name; say(); seen++;
          const p = await statusSteady(() => statusPlay(c));
          if (!going()) return;
          if (p.v === 'ok') g.ok++;
          else { (p.v === 'bad' ? g.bad : g.slow).push(entry(c, p.why)); if (p.v === 'bad') miss++; }
          if (!g.ok && seen >= 2 && (mode !== 'again' || oldDead.has(g.key)) && (miss || g.suspects.every(s => s.r.v === 'bad'))) { g.dead = true; g.since = oldDead.get(g.key) || now; }
          playing = ''; say();
        }
      }
    };
    const busy = new Map();
    const scan = async () => {
      while (going()) {
        const g = gs.find(x => x.todo.length && (busy.get(x.host) || 0) < 2);
        if (!g) { if (gs.every(x => !x.todo.length && !x.open)) return; await statusSleep(100); continue; }
        const c = g.todo.shift(); busy.set(g.host, (busy.get(g.host) || 0) + 1);
        const r = await statusSteady(() => statusProbe(c));
        busy.set(g.host, busy.get(g.host) - 1); done++; g.open--;
        if (r.v === 'ok') g.ok++; else g.suspects.push({ c, r });
        if (!g.open && !g.todo.length) settle(g);
        say();
      }
    };
    say();
    const p = player();
    await Promise.all(Array.from({ length: 10 }, scan));
    scanning = false; await p;
    if (!me.stopped) closeCam();
    playing = '';
    // 그사이 국가교통정보센터에서 주소가 채워진 카메라는 '주소 없음'에서 뺀다
    const byId = new Map(uticData.map(c => [statusIdOf(c), c]));
    Object.keys(none).forEach(r => { none[r] = none[r].filter(([id]) => { const c = byId.get(id); return c && !statusHostOf(c); }); if (!none[r].length) delete none[r]; });
    const res = out(); res.took = Math.round((Date.now() - now) / 1000); res.stopped = me.stopped;
    // 이번에 보지 않은 곳은 지난 결과를 남긴다
    if (mode !== 'quick' || me.stopped) {
      const seenNow = new Set(res.groups.filter(g => g.ok + g.bad.length + g.slow.length).map(g => g.key));
      res.groups = [...res.groups.filter(g => seenNow.has(g.key)), ...(prev?.groups || []).filter(g => !seenNow.has(g.key))];
    }
    // '안 나온 것만 다시'는 나온 카메라를 세지 않으므로 지난번에 나온 수를 더한다
    if (mode === 'again') res.groups.forEach(g => { const o = (prev?.groups || []).find(x => x.key === g.key); if (o && o !== g) g.ok += o.ok; });
    res.saved = await Promise.race([STATUS_DOC2.set({ at: now, json: JSON.stringify(res) }).then(() => true, () => false), statusSleep(6000).then(() => false)]);
    return res;
  },
};
