'use strict';
/** 진단 전용(배포 제외) — 로그인 안 한 «손님» 으로 샤오홍슈를 열면 web_session 이 생기는가.
 *  생기면 rednote.com 을 checkUrls 에 넣은 판정이 손님을 로그인으로 오판해 창이 바로 닫힌다. */
const { app, BrowserWindow, session } = require('electron');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

app.whenReady().then(async () => {
  const ses = session.fromPartition('diag-xhs-guest-' + Date.now()); // 빈 임시 세션
  const win = new BrowserWindow({ show: false, webPreferences: { session: ses } });
  await win.loadURL('https://www.xiaohongshu.com/explore', { userAgent: UA }).catch((e) => console.log('load err', e.message));
  await new Promise((r) => setTimeout(r, 15000));
  console.log('url:', win.webContents.getURL());
  for (const url of ['https://www.xiaohongshu.com', 'https://www.rednote.com']) {
    const names = (await ses.cookies.get({ url })).map((c) => c.name);
    console.log(url, names.join(','), names.includes('web_session') ? '  ⚠️ web_session 있음' : '  (web_session 없음)');
  }
  app.quit();
});
