'use strict';

/**
 * 유튜브 오류 분류 + 요청제한 쿨다운 + 연속 다운로드 간격. (Electron 의존 없음 → 단독 테스트 가능)
 *
 * 🚨 왜 만들었나: 유튜브가 세션을 제한하면 yt-dlp 는
 *   "Video unavailable. This content isn't available, try again later. The current session has been rate-limited…"
 * 를 낸다. 예전엔 'video unavailable' 만 보고 «삭제/지역 제한» 이라 거짓 안내했고,
 * 사용자는 계속 재시도해 제한이 길어졌다. → 요청제한 검사를 «반드시 먼저» 한다.
 * ⛔ 제한을 피하는 우회(쿠키 빼기·클라이언트 바꾸기·프록시)는 넣지 않는다 — 쉬는 것이 답이다.
 */

const fs = require('fs');

const COOLDOWN_MS = 60 * 60 * 1000;   // 요청제한·봇확인이 뜨면 유튜브를 60분 쉰다
const GAP_MIN_MS = 5000;              // 유튜브 연속 다운로드 사이 간격(무작위)
const GAP_MAX_MS = 12000;

/** 요청제한·봇확인 — 제한 중이라 재요청이 오히려 해로운 종류 */
const BLOCK_KINDS = new Set(['rate_limit', 'bot']);

function classifyYtError(stderr) {
  const s = String(stderr || '').toLowerCase();
  // ⚠️ 순서가 중요하다: 요청제한은 'video unavailable' 문구 안에 들어 있다.
  if (/rate-?limited|try again later|http error 429|too many requests/.test(s)) return 'rate_limit';
  if (/not a bot/.test(s)) return 'bot';
  if (/confirm your age|age-restricted|inappropriate for some users/.test(s)) return 'age';
  if (/private video/.test(s)) return 'private';
  if (/in your country|not made this video available|blocked it in your/.test(s)) return 'geo';
  if (/video unavailable|has been removed|has been terminated|no longer available|video has been deleted/.test(s)) return 'removed';
  return 'other';
}

function formatHHMM(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 사용자에게 보일 문구. 유튜브 전용 분류가 없으면 null → 기존 문구 로직으로. */
function ytMessage(kind, untilMs) {
  const at = untilMs ? formatHHMM(untilMs) : '';
  switch (kind) {
    case 'rate_limit':
      return `유튜브가 잠시 요청을 제한했습니다(최대 1시간). 영상이 삭제된 것이 아닙니다 — ${at} 이후 다시 받아 주세요.`;
    case 'bot':
      return `유튜브가 «로봇이 아닌지 확인»을 요구하며 요청을 막았습니다. 영상 문제가 아닙니다 — ${at} 이후 다시 받아 주세요. (계속되면 🔑 로그인/쿠키를 확인하세요)`;
    case 'age': return '연령 제한 영상입니다 — 🔑 로그인(쿠키) 후 다시 시도해보세요.';
    case 'private': return '비공개 영상이거나 로그인이 필요합니다.';
    case 'geo': return '이 지역에서는 볼 수 없는 영상입니다(지역 제한).';
    case 'removed': return '영상을 사용할 수 없습니다(삭제/지역 제한).';
    default: return null;
  }
}

/** 쿨다운 끝 시각을 파일에 저장 — 앱을 다시 켜도 유지. now 는 테스트용 주입. */
function createCooldown({ file, now = Date.now, ms = COOLDOWN_MS }) {
  const read = () => {
    try {
      const v = Number(JSON.parse(fs.readFileSync(file, 'utf8')).until);
      return Number.isFinite(v) ? v : 0;
    } catch (_) { return 0; }
  };
  return {
    /** 쿨다운 끝 시각(ms). 없거나 지났으면 0 */
    until() { const u = read(); return u > now() ? u : 0; },
    start() {
      const u = now() + ms;
      try { fs.writeFileSync(file, JSON.stringify({ until: u })); } catch (e) { console.warn('[yt] 쿨다운 저장 실패', e.message); }
      return u;
    },
    clear() { try { fs.unlinkSync(file); } catch (_) { /* 없으면 그만 */ } },
  };
}

/** 유튜브 다운로드를 한 번에 하나씩, 연속일 때만 5~12초 무작위 간격을 둔다. */
function createYtGate({ sleep = (ms) => new Promise((r) => setTimeout(r, ms)), rand = Math.random } = {}) {
  let tail = Promise.resolve();
  let pending = 0;
  return {
    /** isCanceled: 줄 서 있는 동안 취소됐는지 — 취소된 것은 간격도 쉬지 않고 바로 건너뛴다. */
    async run(fn, isCanceled = () => false) {
      const hadPrev = pending > 0;       // 앞에 줄 선 유튜브 작업이 있을 때만 간격
      pending++;
      const prev = tail;
      let release;
      tail = new Promise((r) => { release = r; });
      try {
        await prev;
        if (isCanceled()) return { ok: false, canceled: true };
        if (hadPrev) await sleep(GAP_MIN_MS + Math.floor(rand() * (GAP_MAX_MS - GAP_MIN_MS)));
        if (isCanceled()) return { ok: false, canceled: true };   // 간격을 쉬는 사이 취소됨
        return await fn();
      } finally {
        pending--;
        release();
      }
    },
  };
}

module.exports = {
  COOLDOWN_MS, GAP_MIN_MS, GAP_MAX_MS, BLOCK_KINDS,
  classifyYtError, ytMessage, formatHHMM, createCooldown, createYtGate,
};
