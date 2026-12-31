'use strict';

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { getPaths, envWithBin, YTDLP_BASE_ARGS } = require('./binaries');
const resolvers = require('./resolvers');
const threads = require('./threads');
const douyin = require('./douyin');
const { safeName, captionTitle, 인스타이름, 겹치지않게 } = require('./filename');
const yt = require('./yterrors');

/**
 * 🔑 로그인이 필요한 콘텐츠용 쿠키 인자.
 *
 * 인스타그램·샤오홍슈 등은 로그인해야 보이는 글이 많다. yt-dlp 에 쿠키를 주면 받을 수 있다.
 * 두 가지 방식을 지원한다(사용자가 고른 쪽만 쓴다):
 *   ① cookies.txt 파일   — 가장 확실. 브라우저 확장으로 내보낸 파일을 등록.
 *   ② 브라우저에서 직접  — 편하지만 최신 크롬은 쿠키를 App-Bound 암호화해 실패할 수 있다.
 *
 * ⚠️ 쿠키는 '로그인한 나'와 같은 권한이다. 본계정 말고 **부계정 쿠키**를 권한다.
 *    쿠키 값은 이 앱이 어디로도 보내지 않는다(로컬에서 yt-dlp 에만 전달).
 */
/**
 * 🚀 **받는 속도.** 조각을 여러 개 **동시에** 받는다.
 *
 * 유튜브·인스타 영상은 대부분 수백 개 «조각(fragment)» 으로 쪼개져 온다.
 * 기본은 한 번에 하나씩이라, 조각 하나마다 왕복 지연이 그대로 쌓인다.
 * 동시에 받으면 그 지연이 겹쳐져 **체감 2~4배** 빨라진다.
 *
 * ⚠️ **aria2c 를 안 쓴다.** 경쟁사(SB)처럼 외부 다운로더를 붙이면 실행파일을
 *   하나 더 배포해야 하고(윈도우·맥 각각), 자동 업데이트 대상도 하나 늘어난다.
 *   yt-dlp 에 이미 들어 있는 기능으로 같은 효과를 낸다 — **배포할 게 늘지 않는다.**
 *
 * ⚠️ 숫자를 더 올리지 마라. 8 을 넘기면 유튜브가 429(너무 잦음)로 끊는 일이 생기고,
 *   그러면 «빨라지기는커녕 실패» 가 된다. 4 는 안전하면서 효과가 확실한 지점이다.
 */
function speedArgs() {
  return ['--concurrent-fragments', '4'];
}

function cookieArgs(job) {
  // 🎬 도우인 등 브라우저 추출 경로가 그 자리에서 얻은 세션 쿠키가 있으면 그쪽을 우선한다 —
  //   msToken 처럼 자바스크립트가 실시간으로 심는 쿠키는 사용자가 등록해 둔 쿠키파일보다 더 최신이다.
  const directCookieFile = job && job._directHeaders && job._directHeaders.cookieFile;
  if (directCookieFile && fs.existsSync(directCookieFile)) return ['--cookies', directCookieFile];
  const c = job && job.cookies;
  if (!c || !c.mode || c.mode === 'none') return [];
  if (c.mode === 'file' && c.file && fs.existsSync(c.file)) return ['--cookies', c.file];
  if (c.mode === 'browser' && c.browser) return ['--cookies-from-browser', c.browser];
  return [];
}

/**
 * 브라우저 추출(도우인 등)이 실제로 그 영상을 요청할 때 쓴 Referer/Origin/User-Agent.
 * 없으면 CDN 이 핫링크 방지(403)로 막는다 — 반드시 그 브라우저 세션과 같은 값을 써야 한다.
 */
function directHeaderArgs(job) {
  const h = job && job._directHeaders;
  if (!h) return [];
  const args = [];
  if (h.referer) args.push('--referer', h.referer);
  if (h.userAgent) args.push('--user-agent', h.userAgent);
  if (h.origin) args.push('--add-header', `Origin:${h.origin}`);
  return args;
}

/**
 * ✂️ 구간 다운로드 — 긴 영상에서 필요한 부분만.
 * 시작/끝은 "90" 또는 "1:30" 또는 "01:02:03" 형식을 받는다.
 * 끝을 비우면 끝까지, 시작을 비우면 처음부터.
 */
function sectionArgs(job) {
  const s = job && job.section;
  if (!s || (!s.start && !s.end)) return [];
  const from = (s.start || '0').trim();
  const to = (s.end || 'inf').trim();
  // --force-keyframes-at-cuts: 자른 지점이 깨지지 않게(없으면 앞부분이 검게 나올 수 있다)
  return ['--download-sections', `*${from}-${to}`, '--force-keyframes-at-cuts'];
}

/**
 * 유튜브 주소를 표준 형태(watch?v=ID)로 바꾼다.
 *
 * 쇼츠 링크는 `youtube.com/shorts/ID?si=...&feature=share` 처럼 공유 파라미터가 잔뜩 붙어 온다.
 * 그대로 넘기면 yt-dlp 가 리다이렉트를 한 번 더 타고, 파라미터에 따라 추출이 어긋나는 경우가 있다.
 * → 영상 ID 만 남겨 곧장 watch 주소로 물어본다(쇼츠·youtu.be·embed 모두 같은 영상이다).
 *
 * ⚠️ 재생목록(/playlist?list=) · 채널(/@handle/shorts) 은 건드리지 않는다 — 형태가 다르면 원본 그대로.
 */
const YT_HOST_RE = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;
const YT_ID_RE = /^[A-Za-z0-9_-]{8,}$/;

/**
 * 프로세스를 자식까지 통째로 끝낸다.
 * yt-dlp 는 서명 해독에 deno 를 따로 띄운다 → 부모만 죽이면 손자가 남아
 * 파이프를 붙들고 있고, CPU 도 계속 먹는다. 윈도우는 taskkill /T 로 트리째 정리한다.
 */
function killTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    }
    child.kill('SIGKILL');
  } catch (_) { /* 이미 끝났으면 무시 */ }
}

function safeHost(url) {
  try { return new URL(String(url)).hostname; } catch (_) { return ''; }
}

const IG_HOST_RE = /(^|\.)instagram\.com$/i;
/** 인스타면 «Video by 계정명» 대신 캡션 첫 줄을 제목으로 — 미리보기·기록·파일명이 모두 이 제목을 본다. */
function withCaptionTitle(info, url) {
  if (!info || !IG_HOST_RE.test(safeHost(url))) return info;
  const title = captionTitle(info.title, info.description);
  return title === info.title ? info : { ...info, title };
}

function canonicalYoutubeUrl(url) {
  try {
    const u = new URL(String(url));
    if (!YT_HOST_RE.test(u.hostname)) return url;
    let id = null;
    if (/youtu\.be$/i.test(u.hostname)) {
      id = u.pathname.split('/').filter(Boolean)[0] || null;
    } else {
      const m = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([^/?#]+)/);
      if (m) id = m[1];
      else if (u.pathname === '/watch') id = u.searchParams.get('v');
    }
    return id && YT_ID_RE.test(id) ? `https://www.youtube.com/watch?v=${id}` : url;
  } catch (_) {
    return url;
  }
}

/**
 * yt-dlp 래퍼: 메타데이터 조회 + 다운로드 + 진행률/취소 관리.
 * 모든 활성 다운로드 프로세스를 추적해 취소를 지원한다.
 */
function canonicalRednoteUrl(url) {
  try {
    const u = new URL(String(url));
    // 🟥 rednote.com = 샤오홍슈(小红书) 국제판 도메인. yt-dlp 는 xiaohongshu.com 추출기만 있어
    //   rednote.com 은 'Unsupported URL' 로 떨어진다. 같은 item ID 를 쓰므로 호스트만 바꿔 주면
    //   그대로 받아진다(xsec_token 등 쿼리는 반드시 유지 — 없으면 샤오홍슈가 거절).
    if (/(^|\.)rednote\.com$/i.test(u.hostname)) {
      u.hostname = 'www.xiaohongshu.com';
      return u.toString();
    }
    return url;
  } catch (_) { return url; }
}

class YtDlpEngine {
  constructor() {
    /** @type {Map<string, import('child_process').ChildProcess>} */
    this.active = new Map();
    /** 정보 조회 중인 프로세스 — '불러오는 중' 에서 취소할 수 있게 따로 추적한다. */
    this.infoProcs = new Map();
    this.infoCanceled = new Set();
    /** 유튜브 요청제한 쿨다운(main 이 userData 파일로 연결) — 없으면 쿨다운 기능만 꺼진다 */
    this.ytCooldown = null;
    /** 유튜브 다운로드는 한 번에 하나, 연속이면 5~12초 간격 */
    this.ytGate = yt.createYtGate();
    /** 차례를 기다리는 유튜브 작업 id → {canceled}. 아직 프로세스가 없어 active 로는 취소할 수 없다. */
    this.ytWaiting = new Map();
  }

  setYtCooldown(cd) { this.ytCooldown = cd; }
  /** 쿨다운 끝 시각(ms), 없으면 0 */
  ytCooldownUntil() { return this.ytCooldown ? this.ytCooldown.until() : 0; }
  clearYtCooldown() { if (this.ytCooldown) this.ytCooldown.clear(); }

  /** 쿨다운 중이면 yt-dlp 를 부르지 않고 바로 던질 오류. 사용자가 «그래도 시도» 하면(force) 통과. */
  _ytCooldownError(force) {
    const until = force ? 0 : this.ytCooldownUntil();
    if (!until) return null;
    return this._ytError(yt.ytMessage('rate_limit', until), 'rate_limit');
  }

  _ytError(message, kind) {
    return Object.assign(new Error(message), { ytKind: kind, ytCooldown: yt.BLOCK_KINDS.has(kind) });
  }

  /** 유튜브 stderr → 분류·(제한이면) 쿨다운 시작·친절한 Error. 유튜브 오류가 아니면 null. */
  _ytFromStderr(stderr) {
    if (!/\[youtube[:\]]/i.test(String(stderr || ''))) return null;
    const kind = yt.classifyYtError(stderr);
    if (kind === 'other') return null;
    let until = 0;
    if (yt.BLOCK_KINDS.has(kind)) {
      until = this.ytCooldownUntil() || (this.ytCooldown ? this.ytCooldown.start() : Date.now() + yt.COOLDOWN_MS);
    }
    return this._ytError(yt.ytMessage(kind, until), kind);
  }

  /** 공통 spawn — JSON/텍스트 stdout 을 모아서 반환 */
  _run(args, { onLine, token } = {}) {
    const { ytDlp, ffmpegDir } = getPaths();
    return new Promise((resolve, reject) => {
      // 프로세스를 띄우기 직전에 취소됐을 수도 있다 → 띄우지 않는다.
      if (token && this.infoCanceled.has(token)) {
        reject(Object.assign(new Error('취소됨'), { canceled: true }));
        return;
      }
      const child = spawn(ytDlp, [...YTDLP_BASE_ARGS, ...args], {
        windowsHide: true,
        env: envWithBin(),
      });
      // 취소를 누른 즉시 끝내려면 reject 를 쥐고 있어야 한다 —
      // 프로세스를 죽여도 손자(deno)가 파이프를 붙들고 있어 close 가 3초쯤 늦게 온다.
      if (token) this.infoProcs.set(token, { child, reject });
      let stdout = '';
      let stderr = '';
      let buf = '';
      child.stdout.on('data', (d) => {
        const text = d.toString();
        stdout += text;
        if (onLine) {
          buf += text;
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) onLine(line);
          }
        }
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', (err) => {
        if (token) this.infoProcs.delete(token);
        reject(err);
      });
      child.on('close', (code) => {
        if (token) this.infoProcs.delete(token);
        if (buf.trim() && onLine) onLine(buf.trim());
        if (code === 0) resolve({ stdout, stderr });
        else if (token && this.infoCanceled.has(token)) reject(Object.assign(new Error('취소됨'), { canceled: true }));
        else reject(new Error(stderr || `yt-dlp exited with code ${code}`));
      });
    });
  }

  /** '불러오는 중' 취소 — 돌고 있는 조회 프로세스를 끊는다. */
  cancelInfo(token) {
    if (!token) return false;
    this.infoCanceled.add(token);
    const entry = this.infoProcs.get(token);
    if (entry) {
      this.infoProcs.delete(token);
      killTree(entry.child);
      // 프로세스가 실제로 정리되는 걸 기다리지 않는다. 취소는 누른 순간 끝나야 한다.
      entry.reject(Object.assign(new Error('취소됨'), { canceled: true }));
    }
    return true;
  }

  /**
   * URL 메타데이터 조회 (단일 영상 또는 재생목록 평면 정보).
   * @returns {Promise<object>} yt-dlp -J 결과(JSON)
   */
  async getInfo(url, opts = {}) {
    url = canonicalRednoteUrl(url);   // rednote.com → xiaohongshu.com
    // 🧵 Threads 는 yt-dlp 에 추출기 자체가 없다 → 전용 리졸버로 처리.
    if (threads.shouldHandle(url)) {
      return threads.getInfoLike(url, { cookiesFile: opts.cookies?.file || null });
    }
    // 🎬 도우인: yt-dlp 가 전 세계적으로 막혀 있다(a_bogus 서명, yt-dlp#9667) → 시도할 것도 없이
    //    바로 숨긴 브라우저로 추출한다(SB Downloader 방식 이식, douyin.js 상단 주석 참고).
    if (douyin.shouldHandle(url)) {
      return douyin.getInfoLike(url);
    }
    // 인스타 등 쿠키가 막는 사이트는 외부 리졸버로 메타 조회(로그인 불필요)
    // 단, 사용자가 쿠키를 등록했다면 리졸버보다 쿠키가 더 정확하므로 yt-dlp 로 간다.
    const hasCookies = !!(opts.cookies && opts.cookies.mode && opts.cookies.mode !== 'none');
    if (!hasCookies && resolvers.shouldResolve(url)) {
      return resolvers.getInfoLike(url);
    }
    // 쇼츠·youtu.be 공유 링크는 표준 watch 주소로 바꿔서 물어본다(리다이렉트 한 번을 아낀다).
    const target = canonicalYoutubeUrl(url);
    const token = opts.token || null;
    const isYt = YT_HOST_RE.test(safeHost(target));
    if (isYt) {
      // 제한 중이면 yt-dlp 를 부르지 않는다 — 제한 중 재요청이 제한을 늘린다.
      const cdErr = this._ytCooldownError(opts.force);
      if (cdErr) throw cdErr;
    }
    const baseArgs = (extra = []) => [
      '-J',
      '--no-warnings',
      '--no-playlist', // 미리보기는 단일 항목만; 재생목록은 다운로드 시 처리
      // 응답이 없는 서버에 무한정 매달리지 않게 — 예전엔 '불러오는 중' 에서 하염없이 멈춰 있었다.
      '--socket-timeout', '15',
      '--retries', '3',
      ...extra,
      ...cookieArgs(opts),
      target,
    ];
    try {
      const { stdout } = await this._run(baseArgs(), { token });
      return withCaptionTitle(JSON.parse(stdout), url);
    } catch (err) {
      if (err.canceled || (token && this.infoCanceled.has(token))) throw err;
      // 유튜브가 요청제한·봇확인을 낸 것이면 쿨다운을 걸고 «다른 클라이언트 재시도» 없이 바로 끝낸다.
      const ytErr = isYt ? this._ytFromStderr(err.message) : null;
      if (ytErr) throw ytErr;
      /* 🔁 **막혔을 때 우회** (사장님 지시 2026-09-19 — SB 의 «받는 경로» 를 옮긴 것).
       *   페북·틱톡·X 는 yt-dlp 가 «대체로» 되지만 지역·로그인 벽에 걸리는 일이 있다.
       *   그때 빈손으로 돌려주는 대신 snapsave 로 **한 번 더** 묻는다.
       * ⚠️ 인스타는 여기 오지 않는다 — 위에서 이미 우회로 빠진다(늘 막히는 곳이라).
       * ⚠️ 쿠키를 등록한 사람도 **yt-dlp 가 실패했을 때는** 우회한다 (2026-10-08 수강생 제보).
       *   쿠키가 있어도 인스타가 응답 모양을 바꾸면 yt-dlp 가 «JSON 파싱 실패» 로 죽는다 —
       *   그때 «쿠키가 있으니 우회 안 함» 이면 로그인해 둔 사람만 영영 못 받는다.
       *   되는 동안은 쿠키 쪽(yt-dlp)이 먼저라 formats 를 잃지 않는다. */
      if (resolvers.canResolve(url)) {
        try {
          const info = await resolvers.getInfoLike(url);
          console.log(`[ytdlp] 🔁 ${resolvers.siteOf(url)?.label} — yt-dlp 가 막혀 우회로 메타를 받았습니다`);
          return info;
        } catch (e2) {
          /* 우회도 실패하면 **원래 오류**를 던진다 — 고칠 단서는 그쪽에 있다.
             다만 우회를 시도했다는 사실은 남긴다(안 남기면 "왜 우회를 안 했지"를 영원히 다시 묻는다). */
          console.warn(`[ytdlp] 🔁 우회도 실패 — ${e2.message}`);
        }
      }
      // 유튜브는 특정 플레이어 클라이언트에서만 막히는 일이 잦다(쇼츠에서 자주 났다).
      // 기본 클라이언트가 실패하면 다른 클라이언트로 딱 한 번 더 물어본다.
      if (!isYt) throw err;
      let stdout;
      try {
        ({ stdout } = await this._run(
          baseArgs(['--extractor-args', 'youtube:player_client=tv,web_safari,android']),
          { token },
        ));
      } catch (err2) {
        throw (err2.canceled ? err2 : (this._ytFromStderr(err2.message) || err2));
      }
      return withCaptionTitle(JSON.parse(stdout), url);
    } finally {
      if (token) {
        this.infoCanceled.delete(token);
        this.infoProcs.delete(token);
      }
    }
  }

  /**
   * 다운로드 실행.
   * @param {object} job
   * @param {string} job.id            고유 ID(취소용)
   * @param {string} job.url
   * @param {string} job.outputDir
   * @param {'video'|'audio'} job.mode
   * @param {number} [job.maxHeight]   video 모드 최대 화질(예: 1080). 0/undefined=최고
   * @param {string} [job.audioFormat] audio 모드 컨테이너(mp3/m4a). 기본 mp3
   * @param {boolean}[job.subtitles]   자막 다운로드(가능 시)
   * @param {boolean}[job.playlist]    재생목록 전체 다운로드
   * @param {function} onProgress      진행률 콜백
   */
  async download(job, onProgress) {
    if (job && job.url) job.url = canonicalRednoteUrl(job.url);   // rednote.com → xiaohongshu.com
    // 유튜브: 한 번에 하나 + 연속이면 간격 + 제한 중이면 yt-dlp 를 부르지 않는다. (다른 사이트는 그대로)
    if (job && YT_HOST_RE.test(safeHost(job.url))) {
      const ticket = { canceled: false };
      this.ytWaiting.set(job.id, ticket);
      const leave = () => { if (this.ytWaiting.get(job.id) === ticket) this.ytWaiting.delete(job.id); };
      return this.ytGate.run(() => {
        leave();
        const cdErr = this._ytCooldownError(job.force);   // 줄 서 있던 동안 제한이 걸렸을 수 있다 → 차례가 왔을 때 본다
        if (cdErr) throw cdErr;
        return this._download(job, onProgress);
      }, () => ticket.canceled).finally(leave);
    }
    return this._download(job, onProgress);
  }

  async _download(job, onProgress) {
    // 🧵 Threads: 숨긴 창으로 글을 열어 실제 mp4/이미지 주소를 잡아낸 뒤 **전부** 받는다.
    //   유튜브처럼 주소만 주면 되도록, 한 글에 영상·사진이 여럿이어도 모두 저장한다.
    if (threads.shouldHandle(job.url)) {
      const meta = await threads.resolve(job.url, {
        cookiesFile: job.cookies?.file || null,
        onProgress,
      });
      // 오디오 모드면 영상만 받아 mp3 로 뽑는다(사진은 의미가 없다).
      if (job.mode === 'audio' && meta.bestVideo) {
        const j = { ...job, url: meta.bestVideo, _direct: true, _threadsCode: meta.code, _threadsTitle: meta.title };
        return this._spawnDownload(j, onProgress);
      }
      const r = await threads.downloadAll(meta, job.outputDir, { onProgress });
      if (onProgress) {
        onProgress({ type: 'progress', percent: 100 });
        // 폴더로 묶였으면 어디에 들어갔는지 알려준다 — 안 그러면 저장 폴더에서 못 찾는다.
        const where = r.dir ? ` → '${path.basename(r.dir)}' 폴더` : '';
        onProgress({ type: 'stage', stage: 'done', text: `🧵 ${r.files.length}개 저장 완료${where}` });
      }
      // ⚠️ 로그인이 없으면 쓰레드가 글을 가려서 '일부만' 내려온다(실측: 4개짜리 글이 3개).
      //    진행 로그로만 알리면 완료 표시에 덮여 사라진다 → 결과에 실어 보내
      //    목록에 그대로 남게 한다. 조용히 일부만 주면 그게 전부인 줄 알게 된다.
      return {
        ok: true,
        file: r.first,
        files: r.files,
        dir: r.dir,
        partial: !!meta.restricted,
        warning: meta.restricted
          ? `일부만 받았습니다 (${r.files.length}개) — 로그인이 없어 쓰레드가 나머지를 가렸습니다. `
            + `[🔑 로그인]에서 쓰레드 로그인 후 다시 받아주세요`
          : null,
      };
    }
    // 🎬 도우인: 숨긴 브라우저로 찾은 실제 CDN 주소를 yt-dlp 에 넘겨 받는다.
    //   (영상은 yt-dlp 로, 노트(이미지 글)는 직접 저장 — SB Downloader 방식 이식)
    if (douyin.shouldHandle(job.url)) {
      const meta = await douyin.resolveWithRetry(job.url, { onProgress });
      if (meta.kind === 'photo') {
        if (onProgress) onProgress({ type: 'stage', stage: 'downloading', text: '🎬 사진 받는 중...' });
        return douyin.downloadPhotos(meta, job.outputDir);
      }
      const j = {
        ...job,
        url: meta.directUrl,
        _direct: true,
        _resolvedId: meta.id,
        _resolvedTitle: meta.title,
        _resolvedLabel: '도우인',
        // 브라우저가 실제로 그 영상을 요청할 때 쓴 Referer/Origin/UA/세션 쿠키를 그대로 재현한다.
        // 없으면 도우인 CDN 이 핫링크 방지(403)로 막는다.
        _directHeaders: { referer: meta.referer, origin: meta.origin, userAgent: meta.userAgent, cookieFile: meta.cookieFile },
      };
      try {
        return await this._spawnDownload(j, onProgress);
      } catch (err) {
        // 주소는 찾았는데 받는 단계에서 막히면(403 등) = 그 세션이 로그인 상태가 아니었을 가능성.
        // 창을 띄워 사람이 로그인/캡차를 풀게 하고 딱 한 번 더 시도한다(SB Downloader 방식).
        if (!/403|forbidden/i.test(err.message || '')) throw err;
        if (onProgress) onProgress({ type: 'stage', stage: 'resolving', text: '🎬 도우인이 막았습니다 — 창을 열어 로그인 후 다시 시도합니다' });
        const meta2 = await douyin.resolve(job.url, { visible: true, onProgress });
        if (meta2.kind === 'photo') return douyin.downloadPhotos(meta2, job.outputDir);
        return this._spawnDownload({
          ...j,
          url: meta2.directUrl,
          _resolvedTitle: meta2.title,
          _directHeaders: { referer: meta2.referer, origin: meta2.origin, userAgent: meta2.userAgent, cookieFile: meta2.cookieFile },
        }, onProgress);
      }
    }
    // 인스타 등: 로그인 없이 직접 미디어 URL로 해석 후 그 URL을 다운로드.
    //  ⚠️ 쿠키를 등록했다면 리졸버를 쓰지 않는다 — 쿠키가 있으면 yt-dlp 가
    //    비공개·로그인 전용 게시물까지 정식으로 처리하므로 그쪽이 정확하다.
    const hasCookies = !!(job.cookies && job.cookies.mode && job.cookies.mode !== 'none');
    /** 리졸버가 준 메타를 job 에 싣는다 — **바로 우회할 때와 폴백할 때가 같은 모양**이어야 한다.
     *  (두 군데서 각자 조립하면 한쪽만 라벨을 빠뜨려 파일명이 「Media 7123」 이 된다) */
    const 우회job = (meta) => ({
      ...job,
      url: meta.directUrl,
      _direct: true,
      _resolvedId: meta.shortcode,
      _resolvedTitle: meta.caption || job.title,
      _resolvedLabel: meta.label,
    });
    // ① 늘 막히는 곳(인스타) — 시도할 것도 없이 바로 우회.
    if (!hasCookies && resolvers.shouldResolve(job.url)) {
      const site = resolvers.siteOf(job.url);
      if (onProgress) onProgress({ type: 'stage', stage: 'resolving', text: `🔗 ${site ? site.label : ''} 링크 분석 중...` });
      return this._spawnDownload(우회job(await resolvers.resolve(job.url)), onProgress);
    }
    /* ② 🔁 **막혔을 때 우회**(폴백) — 페북·틱톡·X (사장님 지시 2026-09-19).
     *   yt-dlp 를 **먼저** 쓴다: 되는 동안은 화질·길이·업로더가 제대로 오고,
     *   우회로 가면 formats=[] 라 그 정보를 잃는다. 막혔을 때만 갈아탄다.
     *   쿠키를 등록한 인스타도 여기로 온다 — 쿠키로 먼저 받고, 막히면 우회(2026-10-08 수강생 제보:
     *   쿠키가 있으면 우회를 아예 안 해서 «[Instagram] JSON 파싱 실패» 로 끝났다).
     *
     * 🚨 **취소는 여기 안 온다** — `_spawnDownload` 는 사람이 멈추면 `reject` 가 아니라
     *   `resolve({ ok:false, canceled:true })` 로 «정상» 반환한다. 그래서 catch 에는
     *   진짜 실패만 들어온다. (이걸 모르고 반환값만 보고 폴백을 걸면 **사람이 멈춘 다운로드를
     *   우회로 다시 받는다** — 무엇보다 나쁜 고장이다.) */
    if (resolvers.canResolve(job.url)) {
      try {
        return await this._spawnDownload(job, onProgress);
      } catch (err) {
        const site = resolvers.siteOf(job.url);
        if (onProgress) onProgress({ type: 'stage', stage: 'resolving', text: `🔁 ${site.label} — 다른 경로로 다시 받아 봅니다...` });
        let meta;
        try {
          meta = await resolvers.resolve(job.url);
        } catch (e2) {
          // 우회도 실패 → **원래 오류**를 보여준다. 사람이 고칠 단서는 그쪽에 있다.
          console.warn(`[ytdlp] 🔁 ${site.label} 우회도 실패 — ${e2.message}`);
          throw err;
        }
        console.log(`[ytdlp] 🔁 ${site.label} — yt-dlp 가 막혀 우회로 받습니다`);
        return this._spawnDownload(우회job(meta), onProgress);
      }
    }
    return this._spawnDownload(job, onProgress);
  }

  _spawnDownload(job, onProgress) {
    const { ytDlp, ffmpegDir } = getPaths();
    const args = this._buildArgs(job, ffmpegDir);

    return new Promise((resolve, reject) => {
      // envWithBin() — 번들 바이너리(deno·ffmpeg) 폴더를 PATH 에 넣는다.
      //   예전엔 여기만 process.env 를 그대로 써서 다운로드 중 deno 를 못 찾을 수 있었다.
      const child = spawn(ytDlp, [...YTDLP_BASE_ARGS, ...args], { windowsHide: true, env: envWithBin() });
      this.active.set(job.id, child);

      let stderr = '';
      let buf = '';
      let finalFile = null;
      const handleLine = (line) => {
        const f = this._extractFinalPath(line);
        if (f) finalFile = f;
        const evt = this._parseProgress(line);
        if (evt && onProgress) onProgress(evt);
      };

      child.stdout.on('data', (d) => {
        buf += d.toString();
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) handleLine(line);
        }
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', (err) => {
        this.active.delete(job.id);
        reject(err);
      });
      child.on('close', (code) => {
        this.active.delete(job.id);
        if (code === 0) resolve({ ok: true, file: finalFile });
        else if (child.killed) resolve({ ok: false, canceled: true });
        else reject(this._ytFromStderr(stderr) || new Error(this._friendlyError(stderr, code)));
      });
    });
  }

  /**
   * 자막 미리보기용: 영상 본체 없이 **오디오만** 빠르게 받아 파일 경로 반환.
   * (재인코딩/메타데이터/썸네일 없이 원본 오디오 스트림을 그대로 저장 → 속도 우선)
   * @param {string} url
   * @param {string} outDir   ASCII 임시 폴더 권장
   * @param {function} [onProgress]
   * @returns {Promise<string>} 받은 오디오 파일 절대경로
   */
  async downloadAudioOnly(url, outDir, onProgress) {
    url = canonicalRednoteUrl(url);   // rednote.com → xiaohongshu.com
    if (YT_HOST_RE.test(safeHost(url))) {
      const cdErr = this._ytCooldownError(false);
      if (cdErr) throw cdErr;
    }
    // 늘 막히는 곳(인스타): 직접 미디어 URL로 먼저 해석
    /* ⚠️ 여기는 **폴백을 넣지 않았다** — 자막 미리보기는 실패해도 손해가 작고(영상은 따로 받는다),
         이 함수는 아래에서 직접 spawn 하는 다른 구조라 같은 폴백을 붙이면 위험이 이득보다 크다.
         페북·틱톡·X 의 미리보기가 막히면 영상을 받은 뒤 자막을 뽑으면 된다.
         (안 적어 두면 「왜 여기만 우회를 안 하지」를 나중에 다시 묻게 된다) */
    if (resolvers.shouldResolve(url)) {
      const site = resolvers.siteOf(url);
      if (onProgress) onProgress({ type: 'stage', text: `🔗 ${site ? site.label : ''} 링크 분석 중...` });
      const meta = await resolvers.resolve(url);
      url = meta.directUrl;
    }
    const { ytDlp, ffmpegDir } = getPaths();
    const id = `preview:${Date.now()}`;
    const outTemplate = path.join(outDir, 'pa-%(id)s.%(ext)s');
    const args = [
      '--newline',
      '--no-warnings',
      '--no-playlist',
      '--ffmpeg-location', ffmpegDir,
      '--restrict-filenames',
      '--no-mtime',
      '-f', 'ba/bestaudio/best',
      '-o', outTemplate,
      '--progress-template', 'DLP|%(progress._percent_str)s',
      '--print', 'after_move:FILE|%(filepath)s',
      url,
    ];
    return new Promise((resolve, reject) => {
      const child = spawn(ytDlp, [...YTDLP_BASE_ARGS, ...args], { windowsHide: true, env: envWithBin() });
      this.active.set(id, child);
      let stderr = '';
      let buf = '';
      let finalFile = null;
      child.stdout.on('data', (d) => {
        buf += d.toString();
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          if (line.startsWith('FILE|')) {
            const p = line.slice(5).trim();
            if (p && p !== 'NA') finalFile = p;
          } else if (line.startsWith('DLP|') && onProgress) {
            const pct = parseFloat((line.split('|')[1] || '').replace('%', '').trim());
            onProgress({ type: 'progress', percent: Number.isFinite(pct) ? pct : null, note: '오디오 받는 중' });
          }
        }
      });
      child.stderr.on('data', (d) => (stderr += d.toString()));
      child.on('error', (err) => { this.active.delete(id); reject(err); });
      child.on('close', (code) => {
        this.active.delete(id);
        if (code === 0 && finalFile) resolve(finalFile);
        else if (child.killed) reject(new Error('취소됨'));
        else reject(this._ytFromStderr(stderr) || new Error(this._friendlyError(stderr, code)));
      });
    });
  }

  cancel(id) {
    const ticket = this.ytWaiting.get(id);
    if (ticket) ticket.canceled = true;
    const child = this.active.get(id);
    if (!child) return !!ticket;
    child.kill('SIGKILL');
    this.active.delete(id);
    return true;
  }

  cancelAll() {
    // 대기 중인 것부터 — 받는 중인 것을 먼저 죽이면 다음 차례가 시작돼 버린다.
    for (const id of [...this.ytWaiting.keys(), ...this.active.keys()]) this.cancel(id);
  }

  _buildArgs(job, ffmpegDir) {
    // 리졸버로 이미 직접 미디어 URL을 받은 경우(_direct): 단일 프로그레시브 파일이라
    // 포맷 병합·자막·재생목록 로직을 건너뛰고, 파일명은 shortcode 기준으로 고정한다.
    const direct = !!job._direct;
    // ★ 파일명 = 영상 제목 그대로 (사장님 지시 2026-07-27).
    //   예전엔 '%(title).200B [%(id)s]' + --restrict-filenames 였다. 그러면
    //     · 공백이 전부 '_' 로 바뀌고
    //     · 한글이 통째로 지워지고 (--restrict-filenames 는 ASCII 만 남긴다)
    //     · 뒤에 [dQw4w9WgXcQ] 같은 영상 ID 가 붙었다
    //   → 제목만 쓰고, 길이는 150바이트로 잘라 윈도우 경로 길이 제한을 피한다.
    //     (파일명에 못 쓰는 문자 \ / : * ? " < > | 는 yt-dlp 가 알아서 바꿔준다)
    // 쓰레드/우회(인스타·페북·틱톡·X)는 직접 미디어 URL 이라 yt-dlp 가 제목을 모른다
    // → 우리가 잡은 제목을 쓴다.
    // 이름 규칙(끝 마침표 제거 등)은 filename.js 한 곳에만 둔다 — 사연은 거기 주석에.
    /* 🚨 **이름에 «Instagram» 을 박아 두지 않는다** (2026-09-19).
         우회가 인스타 하나였을 때는 `Instagram ${코드}` 가 맞았다. 넷으로 넓히는 순간
         **틱톡을 받아도 파일명이 「Instagram 7123…」** 이 된다 — 오류는 안 나고 이름만 거짓말한다.
         그래서 필드 이름도 `_ig*` → `_resolved*` 로 바꾸고, 라벨을 리졸버가 들고 오게 했다. */
    const safe = (s) => safeName(s, 120);
    const nameBase = direct && job._threadsCode
      ? (safe(job._threadsTitle) || `Threads ${job._threadsCode}`)
      : direct && job._resolvedId
        // 쓰레드와 같은 규칙 — 글 내용을 파일명으로. 캡션이 없을 때만 코드로 떨어진다.
        ? (safe(job._resolvedTitle) || `${job._resolvedLabel || 'Media'} ${job._resolvedId}`)
        // 인스타(yt-dlp 경로)는 yt-dlp 제목이 «Video by 계정명» 이라, 미리보기에서 캡션으로 바꾼 job.title 을 쓴다.
        : IG_HOST_RE.test(safeHost(job.url))
          ? 인스타이름(safe(captionTitle(job.title, job.description)))
          : '%(title).150B';
    /* 🗂 같은 채널에서 여러 개를 받아도 하나씩 따로 남게 (사장님 지시 2026-10-20).
         이름이 겹치면 yt-dlp 는 «이미 받았다» 며 **두 번째 영상을 조용히 건너뛴다** — 뒤에 (2)·(3) 을 붙인다. */
    const outTemplate = path.join(job.outputDir, `${겹치지않게(job.outputDir, nameBase)}.%(ext)s`);
    const args = [
      '--newline',
      '--no-warnings',
      '--ffmpeg-location', ffmpegDir,
      '--windows-filenames',   // 윈도우에서 못 쓰는 문자만 안전하게 치환(한글·공백은 유지)
      '--no-mtime',
      '-o', outTemplate,
      // 진행률을 파싱하기 쉬운 토큰으로 출력
      '--progress-template',
      'DLP|%(progress._percent_str)s|%(progress._total_bytes_estimate_str)s|%(progress._speed_str)s|%(progress._eta_str)s',
      // 최종 산출 파일 경로를 후처리 후 출력(자막 생성용)
      '--print', 'after_move:FILE|%(filepath)s',
      ...cookieArgs(job),
      ...directHeaderArgs(job),
      ...sectionArgs(job),
      ...speedArgs(),
    ];

    if (job.playlist && !direct) {
      args.push('--yes-playlist');
    } else {
      args.push('--no-playlist');
    }

    if (job.mode === 'audio') {
      const fmt = job.audioFormat || 'mp3';
      args.push('-x', '--audio-format', fmt, '--audio-quality', '0');
      // 썸네일을 커버로 임베드(mp3/m4a)
      args.push('--add-metadata');
      if (!direct) args.push('--embed-thumbnail');
    } else if (direct) {
      // 직접 URL: 단일 progressive 스트림. 병합 불필요, mp4로 리먹스만 보장.
      args.push('-f', 'b/best', '--remux-video', 'mp4', '--add-metadata');
    } else {
      const cap = job.maxHeight && job.maxHeight > 0 ? `[height<=${job.maxHeight}]` : '';
      // 최고 화질 비디오 + 최고 오디오 병합, 실패 시 단일 best
      args.push(
        '-f',
        // ★ H.264(avc1) 를 먼저 고른다 — '가장 큰 숫자'보다 '어디서나 열리는 것'이 낫다.
        //   유튜브 4K/1440p 는 AV1·VP9 로만 제공되는데,
        //     · 윈도우 탐색기가 AV1 썸네일을 못 만들어 세로 영상이 가로 아이콘으로 보이고
        //     · 브루·캡컷 등 편집기에서 못 읽거나 버벅인다.
        //   H.264 는 쇼츠 기준 1080x1920 까지 나오며 그게 쇼츠 표준 해상도다.
        //   H.264 가 아예 없는 영상은 기존대로 최고화질(AV1/VP9)로 받는다.
        `bv*[vcodec^=avc1]${cap}+ba/b[vcodec^=avc1]${cap}/bv*${cap}+ba/b${cap}/bv*+ba/b`,
        '--merge-output-format',
        'mp4',
        '--add-metadata',
        // ⚠️ '--embed-thumbnail' 을 일부러 빼놨다. 되살리지 말 것.
        //   유튜브 썸네일은 쇼츠라도 **항상 16:9(1280x720)** 인데, 그걸 커버로 박으면
        //   윈도우 탐색기가 영상 프레임 대신 그 가로 이미지를 썸네일로 쓴다.
        //   → 1080x1920 세로 영상인데도 목록에서 가로로 보인다(H.264 로 바꾼 뒤에도 그대로였다).
        //   실측 대조: 커버 없는 인스타 파일은 세로로 정상 표시, 커버가 세로(540x960)인
        //   틱톡 파일도 정상. 커버가 가로인 유튜브 파일만 가로로 보였다.
      );
      if (job.subtitles) {
        args.push('--write-subs', '--write-auto-subs', '--sub-langs', 'ko,en', '--embed-subs');
      }
    }

    // ★ 재생목록에 묶인 영상이라도 '내가 고른 그 한 개'만 받는다.
    //   유튜브에서 재생목록 안의 영상을 복사하면 주소에 &list=... 가 따라온다.
    //   --no-playlist 로도 대부분 막히지만, 믹스(RD·UL)처럼 자동 생성된 목록은
    //   주소 자체가 목록을 가리켜 그 뒤로 줄줄이 받아지는 경우가 있다.
    //   → 목록 전체를 원한 게 아니면 주소에서 아예 list 를 떼고 영상 ID 만 남긴다.
    args.push(job.playlist || direct ? job.url : canonicalYoutubeUrl(job.url));
    return args;
  }

  _extractFinalPath(line) {
    if (line.startsWith('FILE|')) {
      const p = line.slice(5).trim();
      return p && p !== 'NA' ? p : null;
    }
    return null;
  }

  _parseProgress(line) {
    if (line.startsWith('DLP|')) {
      const [, percent, total, speed, eta] = line.split('|');
      const pct = parseFloat((percent || '').replace('%', '').trim());
      return {
        type: 'progress',
        percent: Number.isFinite(pct) ? pct : null,
        total: (total || '').trim(),
        speed: (speed || '').trim(),
        eta: (eta || '').trim(),
      };
    }
    if (line.includes('[download] Destination:')) {
      return { type: 'stage', stage: 'downloading', text: line.replace('[download] Destination:', '').trim() };
    }
    if (line.includes('[Merger]') || line.includes('Merging formats')) {
      return { type: 'stage', stage: 'merging', text: '병합 중...' };
    }
    if (line.includes('[ExtractAudio]')) {
      return { type: 'stage', stage: 'extracting', text: '오디오 추출 중...' };
    }
    if (line.includes('[EmbedThumbnail]') || line.includes('[Metadata]')) {
      return { type: 'stage', stage: 'finishing', text: '마무리 중...' };
    }
    if (/has already been downloaded/.test(line)) {
      return { type: 'progress', percent: 100, note: '이미 다운로드됨' };
    }
    return null;
  }

  _friendlyError(stderr, code) {
    const s = (stderr || '').toLowerCase();
    if (s.includes('snapsave_empty') || s.includes('resolverempty')) {
      return '인스타그램 미디어를 찾을 수 없습니다(비공개 계정·삭제·잘못된 링크). 공개 게시물/릴스인지 확인하세요.';
    }
    if (s.includes('unsupported url')) return '지원하지 않는 URL 입니다.';
    if (s.includes('private video') || s.includes('login')) return '비공개/로그인이 필요한 영상입니다.';
    if (s.includes('video unavailable')) return '영상을 사용할 수 없습니다(삭제/지역 제한).';
    if (s.includes('ffmpeg')) return 'ffmpeg 오류 — 바이너리를 확인하세요.';
    if (s.includes('403') && s.includes('douyin')) return '도우인이 요청을 거부했습니다(403) — 🔑 로그인 후 다시 시도해보세요.';
    const firstErr = (stderr || '').split('\n').filter((l) => l.toUpperCase().includes('ERROR')).pop();
    return firstErr || `다운로드 실패 (code ${code})`;
  }
}

module.exports = new YtDlpEngine();
module.exports.canonicalRednoteUrl = canonicalRednoteUrl; // scripts/test-clipboard-link.js 검사용
