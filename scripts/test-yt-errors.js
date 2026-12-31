'use strict';
// node scripts/test-yt-errors.js
// 유튜브 «요청 제한» 을 «영상 삭제» 로 거짓 안내하지 않는가 + 60분 쿨다운 + 연속 다운로드 간격.
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  classifyYtError, ytMessage, formatHHMM, createCooldown, createYtGate,
  COOLDOWN_MS, GAP_MIN_MS, GAP_MAX_MS,
} = require('../src/main/yterrors');

let bad = 0;
const ok = (c, m, h) => { console.log(`${c ? '  ✅' : '  ❌'} ${m}`); if (!c) { bad++; if (h) console.log(`      → ${h}`); } };

// 실제 오류 문장
const RATE = "ERROR: [youtube] I9hVPNFH-5w: Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube for up to an hour. It is recommended to use `-t sleep` to add a delay between video requests to avoid exceeding the rate limit.";
const BOT = "ERROR: [youtube] abc123: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication.";
const AGE = 'ERROR: [youtube] abc123: Sign in to confirm your age. This video may be inappropriate for some users.';
const PRIV = 'ERROR: [youtube] abc123: Private video. Sign in if you\'ve been granted access to this video';
const GEO = 'ERROR: [youtube] abc123: The uploader has not made this video available in your country';
const GEO2 = 'ERROR: [youtube] abc123: Video unavailable. This video is not available in your country';
const GONE = 'ERROR: [youtube] abc123: Video unavailable';
const GONE2 = 'ERROR: [youtube] abc123: This video has been removed by the uploader';
const H429 = 'ERROR: unable to download video data: HTTP Error 429: Too Many Requests';

ok(classifyYtError(RATE) === 'rate_limit', '실제 «rate-limited» 문장 → 요청제한 («video unavailable» 보다 먼저)');
ok(classifyYtError(H429) === 'rate_limit', 'HTTP 429 / Too Many Requests → 요청제한');
ok(classifyYtError("ERROR: [youtube] x: Video unavailable. try again later") === 'rate_limit', '«try again later» → 요청제한');
ok(classifyYtError(BOT) === 'bot', '봇 확인 → bot');
ok(classifyYtError(AGE) === 'age', '연령 제한 로그인 → age (봇 아님)');
ok(classifyYtError(PRIV) === 'private', '비공개 → private');
ok(classifyYtError(GEO) === 'geo' && classifyYtError(GEO2) === 'geo', '지역 제한 → geo');
ok(classifyYtError(GONE) === 'removed' && classifyYtError(GONE2) === 'removed', '진짜 삭제 → removed');
ok(classifyYtError('ERROR: boom') === 'other', '그 외 → other');

const until = new Date(2026, 11, 31, 14, 5).getTime();
ok(formatHHMM(until) === '14:05', '시각 HH:MM');
const msg = ytMessage('rate_limit', until);
ok(msg.includes('14:05') && msg.includes('삭제된 것이 아닙니다') && !msg.includes('삭제/지역 제한'), '요청제한 문구: 시각 + «삭제된 것이 아닙니다»', msg);
ok(ytMessage('bot', until).includes('14:05'), '봇확인 문구에도 시각');
ok(ytMessage('removed', until).includes('삭제'), '진짜 삭제는 기존처럼 삭제/지역 안내');
ok(ytMessage('other', until) === null, '그 외는 null (기존 로직으로)');

// 쿨다운 — 시각 주입
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piggy-cd-'));
  const f = path.join(dir, 'yt-cooldown.json');
  let t = 1_000_000;
  const cd = createCooldown({ file: f, now: () => t });
  ok(cd.until() === 0, '처음엔 쿨다운 없음');
  cd.start();
  ok(cd.until() === 1_000_000 + COOLDOWN_MS && COOLDOWN_MS === 60 * 60 * 1000, '시작하면 정확히 60분 뒤');
  t += 30 * 60 * 1000;
  ok(cd.until() > t, '30분 뒤에도 쿨다운 중');
  const cd2 = createCooldown({ file: f, now: () => t });
  ok(cd2.until() > t, '앱을 다시 켜도(새 인스턴스) 유지');
  t += 31 * 60 * 1000;
  ok(cd2.until() === 0, '60분이 지나면 풀림');
  cd.start(); cd.clear();
  ok(createCooldown({ file: f, now: () => t }).until() === 0, '직접 해제하면 풀림');
  fs.writeFileSync(f, '깨진 파일');
  ok(createCooldown({ file: f, now: () => t }).until() === 0, '파일이 깨져 있어도 안 죽는다');
  fs.rmSync(dir, { recursive: true, force: true });
}

// 연속 다운로드 간격 (유튜브만, 동시 1)
(async () => {
  const sleeps = [];
  const gate = createYtGate({ sleep: async (ms) => { sleeps.push(ms); }, rand: () => 0.5 });
  let running = 0, maxRunning = 0;
  const job = async () => { running++; maxRunning = Math.max(maxRunning, running); await new Promise((r) => setTimeout(r, 5)); running--; return 'x'; };
  await gate.run(job);
  ok(sleeps.length === 0, '한 개만 받을 때는 지연 없음');
  await Promise.all([gate.run(job), gate.run(job), gate.run(job)]);
  ok(maxRunning === 1, '유튜브 동시 다운로드는 1');
  ok(sleeps.length === 2, '연속 3개 → 사이 간격 2번');
  ok(sleeps.every((ms) => ms >= GAP_MIN_MS && ms <= GAP_MAX_MS) && GAP_MIN_MS === 5000 && GAP_MAX_MS === 12000, '간격은 5~12초');
  const g2 = createYtGate({ sleep: async () => {}, rand: () => 0 });
  const r = await g2.run(async () => { throw new Error('실패'); }).catch((e) => e.message);
  ok(r === '실패', '앞 작업이 실패해도 게이트는 그 오류를 돌려주고');
  ok((await g2.run(async () => 'ok')) === 'ok', '다음 작업은 막히지 않는다');

  // 취소: 차례를 기다리는 유튜브 작업도 취소돼야 한다 (진짜 엔진으로, 받기만 가짜)
  {
    const mod = require('../src/main/ytdlp');
    const Engine = mod.constructor;   // 모듈은 엔진 하나를 내보낸다
    const makeEngine = () => {
      const e = new Engine();
      const slept = [];
      e.ytGate = createYtGate({ sleep: async (ms) => { slept.push(ms); } });
      const started = [];
      e._download = (job) => new Promise((res) => {
        started.push(job.id);
        e.active.set(job.id, { kill: () => res({ ok: false, canceled: true }) });
        if (!job.hang) setTimeout(() => { e.active.delete(job.id); res({ ok: true }); }, 5);
      });
      return { e, started, slept };
    };
    const url = 'https://www.youtube.com/watch?v=aaaaaaaaaaa';
    const tick = () => new Promise((res) => setTimeout(res, 5));

    const a = makeEngine();
    const jobs = [1, 2, 3].map((id) => a.e.download({ id, url }));
    ok(a.e.cancel(2) === true, '대기 중 취소가 접수된다');
    const rs = await Promise.all(jobs);
    ok(a.started.join() === '1,3' && rs[1].canceled === true, '대기 중 취소한 것은 받지 않고 나머지만 받는다');
    ok(a.slept.length === 1, '취소된 것 때문에 간격을 쉬지 않는다');

    const b = makeEngine();
    const all = [1, 2, 3].map((id) => b.e.download({ id, url, hang: true }));
    await tick();
    b.e.cancelAll();
    const rb = await Promise.all(all);
    ok(b.started.join() === '1' && rb.every((x) => x.canceled), '전체 중단하면 대기 중인 것도 시작되지 않는다');
    ok((await b.e.download({ id: 2, url })).ok === true, '취소한 것을 다시 받을 수 있다');
    ok(b.e.ytWaiting.size === 0, '대기 목록이 남지 않는다');
  }

  // 연결 검사: 엔진·메인이 실제로 쓰는가
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'ytdlp.js'), 'utf8');
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  ok(/classifyYtError/.test(src), 'ytdlp.js 가 분류 함수를 쓴다');
  ok(/rate_limit|isBlockKind|BLOCK_KINDS/.test(src) && /ytCooldown/.test(src), 'getInfo 재시도 억제·쿨다운 연결');
  ok(/createYtGate|ytGate/.test(main) || /ytGate/.test(src), '간격 게이트가 실제 다운로드 경로에 연결');
  console.log(bad ? `\n실패 ${bad}건` : '\n전부 통과');
  process.exit(bad ? 1 : 0);
})();
