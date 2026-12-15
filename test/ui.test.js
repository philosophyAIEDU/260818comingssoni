// playwright 는 전역 설치본도 허용 (npm i -g playwright)
function loadPlaywright() {
  for (const m of ['playwright', '/opt/node22/lib/node_modules/playwright']) {
    try { return require(m); } catch (e) { /* 다음 후보 */ }
  }
  throw new Error('playwright 를 찾을 수 없습니다. `npm i -D playwright` 후 다시 실행하세요.');
}
const { chromium } = loadPlaywright();
const fs = require('fs');
const BASE = process.env.BASE || 'http://127.0.0.1:8765';
const errs = [];
let pass = 0, fail = 0;

/* 활성 시즌은 배포가 아니라 시계가 고른다(js/config.js). 테스트는 시즌0(프로세스 이코노미)의
 * 날짜·기준값을 갈아끼워 쓰므로, 실제 날짜가 시즌 경계를 넘는 순간 그 값들이 엉뚱한 시즌에
 * 얹혀서 통째로 깨진다. 아래 컨텍스트들이 config를 어떻게 고쳐 쓰든 시즌은 항상 시즌0으로
 * 못박는다 — 시즌 선택 자체는 logic 테스트에서 따로 검증한다.
 *
 * lockAt도 함께 지운다. 시즌0의 잠금 시각이 지나고 나면 인증 화면이 아예 열리지 않아
 * (그게 맞는 동작이다) 아래 테스트가 전부 빈 화면을 보게 된다. 잠금 동작 자체는
 * logic 테스트와 별도 확인에서 본다. */
const NO_AWARD_POPUP = "\ntry { localStorage.setItem(CS.CONFIG.storagePrefix + '.awardSeen', '9999-12-31'); } catch (e) {}\n";
const pinSeason = (body, opts) => body
  .replace('CS.pickSeason(CS.seasonNowKST(), CS.seasonOverride)',
    "CS.pickSeason(CS.seasonNowKST(), 's1')")
  .replace(/lockAt: '[^']*'/g, 'lockAt: null')
  // 이번 주 시상 축하 카드는 화면 전체를 덮는 팝업이라, 그걸 보는 테스트 말고는 "이미 봤음"으로 둔다.
  + ((opts && opts.awardPopup) ? '' : NO_AWARD_POPUP);
const t = (n, c, x) => c ? (pass++, console.log('  ok  ', n)) : (fail++, console.log('  FAIL', n, x === undefined ? '' : JSON.stringify(x)));


/** [인증하기]를 누르고, 결과 팝업이 뜨면 [확인]으로 닫는다 */
async function submitAndClose(pg) {
  await pg.click('#submitBtn');
  await pg.waitForSelector('#resultPopup[open]', { timeout: 8000 });
  await pg.click('#resultPopup [data-ok]');
  await pg.waitForFunction(() => !document.getElementById('resultPopup').open, null, { timeout: 5000 });
}

(async () => {
  const browser = await chromium.launch();
  /* PC도 메뉴 하나 = 화면 하나(js/tabs.js)라, 넓은 화면 검사에서 다른 화면(피드·내 현황 등)의 요소를 다룰 때는
   * 사람이 메뉴를 누르듯 그 화면을 먼저 연다. 휴대폰 폭 검사는 탭 동작 자체를 보니 건드리지 않는다. */
  const openPaneOf = (pg, sel) => pg.evaluate((s) => {
    if (innerWidth < 900 || !window.CS || !CS.Tabs) return;
    let el = null; try { el = document.querySelector(s); } catch (e) { return; }
    const pane = el && el.closest('.pane');
    if (pane && !pane.classList.contains('active')) CS.Tabs.activate(pane.dataset.pane, { push: false, keepScroll: true });
  }, sel).catch(() => {});
  const autoPane = (pg) => {
    for (const k of ['click', 'fill', 'selectOption', 'isVisible', 'check', 'hover', 'focus', 'type', 'press', 'dispatchEvent', 'setInputFiles']) {
      const orig = pg[k].bind(pg);
      pg[k] = async (sel, ...rest) => { if (typeof sel === 'string') await openPaneOf(pg, sel); return orig(sel, ...rest); };
    }
    // page.locator(…)로 고른 것도 그 동작 전에 화면을 연다(하위 locator·first·nth도 같은 뿌리 선택자로)
    const ACTS = new Set(['click', 'fill', 'selectOption', 'isVisible', 'isHidden', 'isDisabled', 'isEnabled', 'check', 'hover', 'focus', 'press', 'type', 'waitFor', 'boundingBox', 'screenshot', 'scrollIntoViewIfNeeded', 'dblclick', 'tap']);
    const wrapLoc = (loc, root) => new Proxy(loc, {
      get(target, prop) {
        const v = target[prop];
        if (typeof v !== 'function') return v;
        if (ACTS.has(prop)) return async (...a) => { await openPaneOf(pg, root); return v.apply(target, a); };
        if (['locator', 'first', 'last', 'nth', 'filter', 'getByText', 'getByRole'].includes(prop)) return (...a) => wrapLoc(v.apply(target, a), root);
        return v.bind(target);
      }
    });
    const origLocator = pg.locator.bind(pg);
    pg.locator = (sel, opts) => wrapLoc(origLocator(sel, opts), sel);
    const origWait = pg.waitForSelector.bind(pg);
    pg.waitForSelector = async (sel, opts) => {
      const until = Date.now() + ((opts && opts.timeout) || 30000);
      if (opts && opts.state && opts.state !== 'visible') return origWait(sel, opts);
      for (;;) {
        await openPaneOf(pg, sel);
        try { return await origWait(sel, Object.assign({}, opts, { timeout: 250 })); } catch (e) { if (Date.now() > until) throw e; }
      }
    };
    return pg;
  };
  const rawNewPage = (c) => { const np = c.newPage.bind(c); c.newPage = async () => autoPane(await np()); return c; };
  // 공지·안내의 추천 콘텐츠 카드(최신 목록)와 이용 통계 전송은 Netlify 함수를 부른다. 정적 테스트 서버엔 함수가 없으니
  // 모든 컨텍스트에서 대신 답해 둔다(각 기능은 test/content-ui·analytics 테스트가 검증).
  const rawNewContext = browser.newContext.bind(browser);
  browser.newContext = async (opts) => {
    const c = rawNewPage(await rawNewContext(opts));
    await c.route((u) => u.pathname === '/.netlify/functions/content-library', (r) => r.fulfill({ json: { videos: [], columns: [] } }));
    await c.route((u) => u.pathname === '/.netlify/functions/track', (r) => r.fulfill({ status: 204 })); // 이용 통계(test/content-ui·analytics가 검증)
    return c;
  };
  const ctx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  // 오늘(실행일)이 챌린지 기간 한가운데가 되도록 config 만 갈아끼워 실제 코드를 그대로 검증
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
  const shift = (n) => { const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const START = shift(-8), END = shift(19);
  await ctx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${START}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${END}'`)
               // 이 컨텍스트는 챌린지가 이미 8일 지난 상태에서 참가자를 새로 만들기 때문에,
               // 실제 킥아웃 기준(6회)이면 등록하자마자 킥아웃이 확정돼 집계가 얼어붙는다.
               // 킥아웃 동결 자체는 logic 테스트에서 따로 검증하므로 여기서는 기준을 높여 둔다.
               .replace(/kickoutThreshold: \d+/, 'kickoutThreshold: 60')
               .replace(/riskThreshold: \d+/, 'riskThreshold: 40')
               // 테스트는 네트워크·구글 로그인 없이 돌도록 localStorage 백엔드로 고정
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });

  const page = await ctx.newPage();
  /* 바깥에서 받아오는 것(웹폰트 CDN 등)이 막힌 환경에서도 테스트는 돌아야 한다.
   * 못 받아오면 폰트가 시스템 것으로 물러날 뿐, 우리 코드의 오류가 아니다. */
  const ourError = (t) => !/ERR_TUNNEL_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED|net::ERR_/.test(t);
  page.on('console', (m) => { if (m.type() === 'error' && ourError(m.text())) errs.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  // 삭제 등 confirm() 대화상자는 기본적으로 수락(승인)해서 실제 동작을 검증한다.
  page.on('dialog', (d) => d.accept());

  // ── 운영진 화면: 명단 등록 ──
  await page.goto(BASE + '/admin.html');
  await page.waitForTimeout(400);
  await page.click('button[data-tab="roster"]');
  await page.fill('#bulkNames', '소니\n커밍쏜\n책읽는고래\n밤톨\n소니');
  await page.click('#bulkAdd');
  await page.waitForTimeout(400);
  const rosterMsg = await page.textContent('#rosterMsg');
  t('일괄 등록 메시지', /4명 등록 완료/.test(rosterMsg), rosterMsg.trim());
  t('명단 표 4행', (await page.locator('#rosterTable tbody tr').count()) === 4);
  t('참여중 카운트', /참여중 4명/.test(await page.textContent('#rosterCount')));

  // 명단 관리 — 이메일도 이름처럼 표에서 바로 수정 가능
  const emailInputs = page.locator('#rosterTable tbody tr td input[data-editemail]');
  await emailInputs.first().fill('bamtol@example.com');
  await emailInputs.first().dispatchEvent('change');
  await page.waitForTimeout(300);
  t('이메일 수정 완료 메시지', /이메일을 수정했습니다/.test(await page.textContent('#rosterMsg')));
  t('명단 표에 수정한 이메일이 반영됨',
    (await page.locator('#rosterTable tbody tr td input[data-editemail]').first().inputValue()) === 'bamtol@example.com');
  await emailInputs.first().fill('이상한값');
  await emailInputs.first().dispatchEvent('change');
  await page.waitForTimeout(300);
  t('잘못된 이메일 형식은 거부됨', /올바른 메일 주소/.test(await page.textContent('#rosterMsg')));

  // 명단 관리 — 전화번호도 이메일처럼 표에서 바로 수정 가능(문자 자동 발송용)
  const phoneInputs = page.locator('#rosterTable tbody tr td input[data-editphone]');
  t('전화번호 칸 기본값은 비어 있음', (await phoneInputs.first().inputValue()) === '');
  await phoneInputs.first().fill('010-1234-5678');
  await phoneInputs.first().dispatchEvent('change');
  await page.waitForTimeout(300);
  t('전화번호 수정 완료 메시지', /전화번호를 수정했습니다/.test(await page.textContent('#rosterMsg')));
  t('명단 표에 수정한 전화번호가 반영됨',
    (await page.locator('#rosterTable tbody tr td input[data-editphone]').first().inputValue()) === '010-1234-5678');

  // 명단 관리 — 카톡방 참여 여부를 드롭다운(미정/O/X)으로 표시
  const kakaoSelects = page.locator('#rosterTable tbody tr td select[data-editkakao]');
  t('카톡방 참여 여부 드롭다운 기본값은 미정', (await kakaoSelects.first().inputValue()) === '');
  await kakaoSelects.first().selectOption('O');
  await page.waitForTimeout(300);
  t('카톡방 참여 여부 수정 완료 메시지', /카톡방 참여 여부를 수정했습니다/.test(await page.textContent('#rosterMsg')));
  t('명단 표에 수정한 카톡방 참여 여부가 반영됨(새로고침 후에도 유지)',
    (await page.locator('#rosterTable tbody tr td select[data-editkakao]').first().inputValue()) === 'O');

  // 명단 관리 — 카톡방 참여 여부로 필터링(미참여자만 보기 등)
  await kakaoSelects.nth(1).selectOption('X'); // 두 번째 사람(소니)을 미참여로 표시
  await page.waitForTimeout(300);

  await page.selectOption('#rosterKakaoFilter', 'X');
  await page.waitForTimeout(200);
  t('미참여(X) 필터 적용 시 1명만 표시', (await page.locator('#rosterTable tbody tr').count()) === 1);
  t('미참여 필터로 걸러진 사람이 실제로 X로 표시해 둔 사람',
    (await page.locator('#rosterTable tbody tr td input[data-rename]').first().inputValue()) === '소니');

  await page.selectOption('#rosterKakaoFilter', 'O');
  await page.waitForTimeout(200);
  t('참여(O) 필터 적용 시 1명만 표시', (await page.locator('#rosterTable tbody tr').count()) === 1);

  await page.selectOption('#rosterKakaoFilter', 'unset');
  await page.waitForTimeout(200);
  t('미정 필터 적용 시 나머지 2명 표시', (await page.locator('#rosterTable tbody tr').count()) === 2);

  await page.selectOption('#rosterKakaoFilter', '');
  await page.waitForTimeout(200);
  t('필터를 전체 보기로 되돌리면 4명 모두 표시', (await page.locator('#rosterTable tbody tr').count()) === 4);

  // ── 참가자 화면: 인증 제출 ──
  await page.goto(BASE + '/index.html');
  await page.waitForTimeout(400);
  // 넓은 화면은 위 머리 대신 왼쪽 사이드바 머리에 로고·서비스 이름(휴대폰은 위 머리 — 아래 휴대폰 검사)
  t('브랜드 로고 노출', await page.isVisible('.sn-brand img') && /독서/.test(await page.textContent('.sn-brand-name')));
  t('브랜드명 반영', (await page.textContent('#brandTitle')).includes('퍼스널메이커스'));

  // ── 배너: "오늘의 범위" 접이식 (이 컨텍스트는 오늘이 9일차) ──
  // 오늘 띠는 평소 한 줄(일차 · 날짜 · 마감까지)만 보이고, 누르면 오늘 읽을 분량이 펼쳐진다(드롭다운)
  t('오늘 띠는 기본으로 접혀 한 줄 요약만 보임',
    !(await page.locator('#todayRangeFold').evaluate((el) => el.open)) && !(await page.isVisible('#todayRangeText'))
    && await page.isVisible('#dayLabel') && await page.isVisible('#countdown'));
  t('한 줄 요약에 일차·날짜·마감까지가 담김',
    /\d+ \/ \d+일차/.test(await page.textContent('#dayLabel')) && /\d{2}:\d{2}:\d{2}/.test(await page.textContent('#countdown')));
  await page.click('#todayRangeFold summary');
  await page.waitForTimeout(150);
  t('누르면 오늘 읽을 분량(9일차)이 펼쳐짐',
    (await page.textContent('#todayRangeText')).includes('세컨드 크리에이터'),
    await page.textContent('#todayRangeText'));
  t('오늘 회차에는 "오늘" 표시가 붙음', (await page.textContent('#rangeDayLabel')).includes('9일차')
    && (await page.textContent('#rangeDayLabel')).includes('오늘'));

  // ── 배너: "오늘의 범위" ◀▶로 다른 날짜의 범위도 넘겨볼 수 있음 ──
  await page.click('#rangeNextDay');
  await page.waitForTimeout(150);
  t('다음(▶) 클릭 시 10일차 범위로 이동', (await page.textContent('#todayRangeText')).includes('스티브 잡스가 말하는 애플'));
  t('다른 날짜로 이동하면 "오늘" 표시가 사라짐', !(await page.textContent('#rangeDayLabel')).includes('오늘'));
  await page.click('#rangePrevDay');
  await page.click('#rangePrevDay');
  await page.waitForTimeout(150);
  t('이전(◀) 두 번 클릭 시 8일차 범위로 이동', (await page.textContent('#todayRangeText')).includes('오케스트라형'));

  const opts = await page.locator('#participant option').count();
  t('드롭다운 채워짐 (5 = 안내 + 4명)', opts === 5, opts);
  await page.selectOption('#participant', { label: '커밍쏜' });
  await page.fill('#sentence', '과정을 팔면 결과를 기다리는 시간마저 팬이 된다.');
  await page.fill('#reflection', '결과가 나오기 전에도 보여줄 것이 있다는 말이 위로가 됐다.');
  // 두 항목 중 하나라도 비면: 팝업으로 무엇이 빠졌는지 알리고, 닫으면 빈 칸으로
  await page.fill('#reflection', '');
  await page.click('#submitBtn');
  await page.waitForSelector('#resultPopup[open]', { timeout: 5000 });
  t('빈 칸이 있으면 실패 팝업', (await page.getAttribute('#resultPopup', 'data-kind')) === 'bad'
    && /인증하지 못했어요/.test(await page.textContent('#resultPopupTitle')) && /읽고 느낀 점/.test(await page.textContent('#resultPopupBody')),
    await page.textContent('#resultPopupBody'));
  t('실패 팝업은 확인 버튼에 초점', await page.evaluate(() => document.activeElement && document.activeElement.matches('#resultPopup [data-ok]')));
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('resultPopup').open, null, { timeout: 5000 });
  t('팝업을 닫으면 비어 있는 칸(느낀 점)으로 초점', await page.evaluate(() => document.activeElement && document.activeElement.id === 'reflection'));
  t('위쪽 안내에도 같은 내용이 남음', /읽고 느낀 점/.test(await page.textContent('#formMsg')));
  await page.fill('#reflection', '결과가 나오기 전에도 보여줄 것이 있다는 말이 위로가 됐다.');
  await page.click('#submitBtn');
  await page.waitForSelector('#resultPopup[open]', { timeout: 5000 });
  t('제출 성공 팝업', (await page.getAttribute('#resultPopup', 'data-kind')) === 'ok' && /인증이 저장되었습니다/.test(await page.textContent('#resultPopupBody')),
    await page.textContent('#resultPopupBody'));
  await page.mouse.click(5, 5); // 바깥(어두운 곳)을 눌러도 닫힘
  await page.waitForFunction(() => !document.getElementById('resultPopup').open, null, { timeout: 5000 });
  t('바깥을 누르면 팝업이 닫힘', true);
  await page.waitForTimeout(300);
  t('제출 성공 메시지', /인증이 저장되었습니다/.test(await page.textContent('#formMsg')));
  t('인증하면 이 기기의 이용현황이 그 멤버(참여자 ID·시즌)로 이어짐', await page.evaluate(() => {
    const m = JSON.parse(localStorage.getItem('personalmakers.analytics.member') || 'null');
    return !!m && m.p === document.getElementById('participant').value && m.s === CS.CONFIG.seasonId;
  }));
  t('버튼이 수정 모드로', (await page.textContent('#submitBtn')).includes('수정'));
  t('나의 현황 노출', await page.isVisible('#myCard'));
  t('인증 1건', (await page.textContent('#stVerified')) === '1');
  t('최근 기록에 문장 표시', (await page.textContent('#myEntries')).includes('과정을 팔면'));

  // 재방문 시 같은 아이디를 다시 고르면 기존 제출 내용이 복원되는지
  // (아이디 자동 기억은 없앴으므로 매번 직접 선택한다)
  await page.reload();
  await page.waitForTimeout(500);
  t('재방문 시 드롭다운은 비어 있음(자동 선택 없음)', (await page.locator('#participant').inputValue()) === '');
  await page.selectOption('#participant', { label: '커밍쏜' });
  await page.waitForTimeout(300);
  t('재방문 시 제출완료 안내', /제출 완료/.test(await page.textContent('#formMsg')));
  t('입력값 복원', (await page.inputValue('#sentence')).includes('과정을 팔면'));

  // 같은 날 재제출 → 덮어쓰기
  await page.fill('#sentence', '팬이 되는 순간을 함께 만든다.');
  await submitAndClose(page);
  await page.waitForTimeout(400);
  t('수정 후에도 인증 1건', (await page.textContent('#stVerified')) === '1');

  // 두 번째 참가자 제출
  await page.selectOption('#participant', { label: '밤톨' });
  await page.waitForTimeout(300);
  t('참가자 전환 시 폼 비워짐', (await page.inputValue('#sentence')) === '');
  await page.fill('#sentence', '읽는다는 건 버티는 일이다.');
  await page.fill('#reflection', '오늘은 30분만 읽었다.');
  await submitAndClose(page);
  await page.waitForTimeout(400);

  // ── 참가자 화면: 삭제 버튼 제거 & 전체 진행현황 ──
  t('삭제 버튼 없음', (await page.locator('#resetBtn').count()) === 0);
  t('인증하기 버튼만 남음', (await page.textContent('#submitBtn')).includes('인증'));
  // 전체 진행현황은 참여자 화면에서 숨겼다(요청) — 집계 로직은 그대로라, 숨김을 확인한 뒤 잠시 펼쳐 놓고 검증한다.
  t('참여자 화면에서 전체 진행현황은 숨김', await page.isHidden('#overallCard'));
  const showOverall = (pg) => pg.evaluate(() => { document.getElementById('overallCard').hidden = false; });
  await showOverall(page);
  const overallRows = await page.locator('#overallTable tbody tr').count();
  t('전체 진행현황 행 4개', overallRows === 4, overallRows);
  t('전체 진행현황에 참가자 이름 노출', (await page.textContent('#overallTable')).includes('밤톨'));
  t('평균 인증률 타일 제거됨', (await page.locator('#ovAvgRate').count()) === 0);
  t('킥아웃 위험 인원 라벨로 변경', (await page.textContent('#overallStats')).includes('킥아웃 위험 인원'));

  // ── 전체 진행현황: "전일 인증 완료 인원" 타일 + 클릭 시 명단 펼치기 ──
  t('전일 누락·지각 라벨로 표시', (await page.textContent('#overallStats')).includes('전일 누락 · 지각 인원'));
  t('전일 인증률 라벨로 표시', (await page.textContent('#overallStats')).includes('전일 인증률'));
  await page.click('#ovPrevMissTile');
  await page.waitForTimeout(150);
  const ovDetailText = await page.textContent('#ovDetail');
  t('누락·지각 타일 클릭 시 미제출/지각이 나뉘어 노출',
    ovDetailText.includes('미제출') && ovDetailText.includes('지각'), ovDetailText);
  await page.click('#ovPrevMissTile');
  await page.waitForTimeout(150);
  t('같은 타일 재클릭 시 명단 다시 숨김', await page.isHidden('#ovDetail'));
  await page.click('#ovRiskTile');
  await page.waitForTimeout(150);
  t('킥아웃 위험 타일 클릭 시 명단 영역 노출(0명이어도 안내문 표시)',
    (await page.textContent('#ovDetail')).includes('킥아웃 위험 인원'));
  await page.click('#ovRiskTile');
  await page.waitForTimeout(150);

  // ── 전체 진행현황: 참여자별 상세는 접혔다 펼 수 있고, 이름순/역순/인증률순 정렬 가능 ──
  t('참여자별 상세는 기본적으로 접혀 있음', !(await page.locator('#overallTableFold').evaluate((el) => el.open)));
  await page.click('#overallTableFold summary');
  await page.waitForTimeout(150);
  t('클릭하면 펼쳐짐', await page.locator('#overallTableFold').evaluate((el) => el.open));

  const overallNames = () => page.locator('#overallTable tbody tr td:first-child').allTextContents();
  t('기본 정렬(인증률순)', JSON.stringify(await overallNames()) === JSON.stringify(['밤톨', '커밍쏜', '소니', '책읽는고래']),
    await overallNames());
  await page.selectOption('#ovSortSelect', 'name-asc');
  await page.waitForTimeout(150);
  t('이름순 정렬', JSON.stringify(await overallNames()) === JSON.stringify(['밤톨', '소니', '책읽는고래', '커밍쏜']),
    await overallNames());
  await page.selectOption('#ovSortSelect', 'name-desc');
  await page.waitForTimeout(150);
  t('이름 역순 정렬', JSON.stringify(await overallNames()) === JSON.stringify(['커밍쏜', '책읽는고래', '소니', '밤톨']),
    await overallNames());
  await page.selectOption('#ovSortSelect', 'rate');
  await page.waitForTimeout(150);

  // ── 인증 피드: 따로 [전체 보기]를 누를 필요 없이 피드 탭이 처음부터 전체 날짜를 보여 준다 ──
  t('[전체 보기] 버튼은 없앰', (await page.locator('#feedTabs').count()) === 0);
  t('피드는 기본이 전체 날짜', (await page.locator('#feedDateSelect').inputValue()) === '');
  t('날짜 고르기에 오늘이 들어 있음',
    (await page.locator('#feedDateSelect option').allTextContents()).some((x) => x.startsWith('오늘')));
  t('인증 피드(날짜별 보기)에 카톡방 공유 안내 문구 노출',
    (await page.locator('.feed-card .hint').allTextContents())
      .some((t2) => t2.includes('퍼메스 독서 멤버십 단톡방')));
  const feedAllPage = await ctx.newPage();
  await feedAllPage.goto(BASE + '/feed-all.html');
  await feedAllPage.waitForTimeout(400);
  t('전체 보기 페이지에 인증 카드 노출', (await feedAllPage.locator('#allFeedList .feed-item').count()) >= 2);
  t('전체 보기 페이지 건수 표시', /\d+건/.test(await feedAllPage.textContent('#feedCount')));
  t('전체 보기 페이지에도 카톡방 공유 안내 문구 노출',
    (await feedAllPage.locator('.feed-card .hint').allTextContents())
      .some((t2) => t2.includes('퍼메스 독서 멤버십 단톡방')));
  t('날짜별 그룹 헤더 노출', (await feedAllPage.locator('.all-feed-date-heading').count()) >= 1);
  // 한 줄에 4장이 들어가면 카드가 좁아 본문이 열 글자씩 끊긴다 — 넓은 화면에서도 최대 3장.
  await feedAllPage.setViewportSize({ width: 1440, height: 900 });
  await feedAllPage.waitForTimeout(200);
  // 스레드처럼 한 줄에 한 글 — 넓은 화면에서도 카드 여러 장을 나란히 놓아 본문을 좁히지 않는다
  const faLayout = await feedAllPage.evaluate(() => {
    const items = [...document.querySelectorAll('.all-feed-grid .feed-item')].map((e) => e.getBoundingClientRect());
    const list = document.querySelector('#allFeedList').getBoundingClientRect();
    return { lefts: new Set(items.map((r) => Math.round(r.left))).size, listW: Math.round(list.width) };
  });
  t('전체 보기는 넓은 화면에서도 한 줄에 한 글(스레드형)', faLayout.lefts === 1, faLayout);
  t('전체 보기 글 폭이 읽기 좋은 너비(≤ 680px)로 가운데', faLayout.listW <= 680 && faLayout.listW >= 500, faLayout);
  t('전체 보기에서도 느낀 점이 바로 보임(펼치지 않아도)',
    await feedAllPage.locator('.all-feed-grid .feed-reflect').first().isVisible());
  // 버튼(엄지척·복사)은 글 아래 한 줄 — 본문 옆에 세로 기둥을 세워 폭을 빼앗지 않는다
  const gridActs = await feedAllPage.locator('.all-feed-grid .feed-item').first().evaluate((it) => {
    const acts = it.querySelector('.feed-acts').getBoundingClientRect();
    const body = it.querySelector('.feed-main').getBoundingClientRect();
    const up = it.querySelector('.upvote-btn').getBoundingClientRect();
    const copy = it.querySelector('.share-btn').getBoundingClientRect();
    const nick = it.querySelector('.feed-top').getBoundingClientRect();
    const ava = it.querySelector('.post-ava').getBoundingClientRect();
    return { below: acts.top >= body.bottom - 1, sameRow: Math.abs(up.top - copy.top) < 2, upFirst: up.left < copy.left,
      bodyRight: Math.round(it.getBoundingClientRect().right - body.right), lineUp: Math.abs(body.left - nick.left) < 1.5,
      avaLeft: ava.right <= body.left };
  });
  t('전체 보기: 버튼은 본문 아래 한 줄(엄지척 → 복사)', gridActs.below && gridActs.sameRow && gridActs.upFirst, gridActs);
  t('전체 보기: 스레드처럼 동그라미는 왼쪽 칸, 이름·본문은 같은 선에서 오른쪽 끝까지',
    gridActs.lineUp && gridActs.avaLeft && gridActs.bodyRight <= 1, gridActs);
  // 회귀 테스트: 그리드 카드 안에서도(넓은 화면이어도 카드 자체가 좁아서) 작성자 이름이
  // 폭 0으로 눌려 안 보이던 문제가 있었다 — 첫 카드의 이름이 실제로 보이는 너비를 갖는지 확인.
  const firstNickBox = await feedAllPage.locator('#allFeedList .feed-nick').first().boundingBox();
  t('전체 보기 그리드 카드에서도 작성자 이름이 보임(너비 0으로 눌리지 않음)',
    !!firstNickBox && firstNickBox.width > 10, firstNickBox);
  await feedAllPage.close();

  // ── 인증 피드(스레드형): 인상 깊은 구절과 느낀 점이 둘 다 바로 보인다 ──
  const bomtolQuoteCard = page.locator('#socialFeedList .feed-item', { hasText: '밤톨' });
  t('인상 깊은 구절은 펼치지 않아도 바로 보임',
    (await bomtolQuoteCard.locator('.feed-quote').textContent()).includes('읽는다는 건 버티는 일이다'));
  t('느낀 점도 누르지 않고 바로 보임',
    await bomtolQuoteCard.locator('.feed-reflect').isVisible()
    && (await bomtolQuoteCard.locator('.feed-reflect').textContent()).includes('오늘은 30분만 읽었다'));
  t('짧은 글에는 [더 보기]가 붙지 않음', !(await bomtolQuoteCard.locator('.post-more').isVisible()));
  t('작성자 머리글자 동그라미가 붙음',
    (await bomtolQuoteCard.locator('.post-ava').textContent()).trim() === '밤');

  // ── 엄지척: 본인 글은 추천 불가, 남의 글은 추천/취소 가능 (날짜별 보기, 현재 선택: 밤톨) ──
  const bamtolCard = page.locator('#socialFeedList .feed-item', { hasText: '밤톨' });
  t('본인 글 엄지척 비활성', await bamtolCard.locator('.upvote-btn').isDisabled());
  const otherCard = page.locator('#socialFeedList .feed-item', { hasText: '커밍쏜' });
  const upvoteBtn = otherCard.locator('.upvote-btn');
  await upvoteBtn.click();
  await page.waitForTimeout(400);
  t('엄지척 1로 증가', (await upvoteBtn.textContent()).trim() === '1');
  await upvoteBtn.click();
  await page.waitForTimeout(400);
  t('엄지척 취소되어 0으로', (await upvoteBtn.textContent()).trim() === '0');

  // ── 명예의 전당은 전일 기준이라, 오늘 받은 추천은 올라오지 않는다 ──
  // (전일 기준 순위·펼치기 동작은 아래 전용 컨텍스트에서 따로 검증한다)
  await upvoteBtn.click(); // 커밍쏜을 다시 추천해 '오늘의 1등'으로 만든다
  await page.waitForTimeout(400);
  t('엄지척 다시 1로', (await upvoteBtn.textContent()).trim() === '1');
  await page.click('#feedRefresh');
  await page.waitForTimeout(400);
  const fameNames = await page.locator('#hallOfFameList .who').allTextContents();
  t('오늘 추천은 명예의 전당(전일 기준)에 오르지 않음', !fameNames.includes('커밍쏜'), fameNames);
  t('전일 기록이 없으면 안내 문구 표시',
    (await page.textContent('#hallOfFameList')).includes('없습니다'), await page.textContent('#hallOfFameList'));

  // ── 아이콘: 이모지 대신 선 아이콘, 복사·엄지척 버튼은 가로로 나란히 ──
  {
    const card = page.locator('#socialFeedList .feed-item').first();
    t('복사 버튼이 이모지가 아니라 선 아이콘',
      (await card.locator('.share-btn svg.ico').count()) === 1
      && !(await card.locator('.share-btn').textContent()).includes('\u{1F4CB}'));
    t('엄지척 버튼도 선 아이콘', (await card.locator('.upvote-btn svg.ico').count()) === 1);
    const acts = await card.evaluate((it) => {
      const copy = it.querySelector('.share-btn').getBoundingClientRect();
      const up = it.querySelector('.upvote-btn').getBoundingClientRect();
      const main = it.querySelector('.feed-main').getBoundingClientRect();
      return {
        sameRow: Math.abs(copy.top - up.top) < 2,
        copyRight: copy.left > up.left,
        below: up.top >= main.bottom - 1,
        lineUp: Math.abs(main.left - it.querySelector('.feed-top').getBoundingClientRect().left) < 1.5
          && Math.abs(up.left - main.left) < 12,
        bodyRight: Math.round(it.getBoundingClientRect().right - main.right),
      };
    });
    t('두 버튼이 본문 아래 한 줄로 나란히', acts.sameRow && acts.below, acts);
    t('엄지척 다음에 복사', acts.copyRight, acts);
    t('스레드처럼 이름·본문·버튼이 같은 왼쪽 선, 본문은 오른쪽 끝까지(버튼 기둥 없음)',
      acts.lineUp && acts.bodyRight <= 1, acts);
    t('새로고침·날짜 이동 버튼도 선 아이콘',
      (await page.locator('#feedRefresh svg.ico').count()) === 1
      && (await page.locator('#famePrevDate svg.ico').count()) === 1
      && (await page.locator('#participantToggle svg.ico').count()) === 1);
  }

  // ── 피드 머리: 제목 줄 오른쪽 위에 새로고침·날짜·정렬, 그 아래 화면 폭 전체 이름 검색 → 바로 글 ──
  {
    const stacked = await page.evaluate(() => {
      const bar = document.querySelector('.feed-toolbar').getBoundingClientRect();
      const search = document.querySelector('#feedSearch').getBoundingClientRect();
      const head = document.querySelector('.feed-head').getBoundingClientRect();
      const title = document.querySelector('.feed-head h2').getBoundingClientRect();
      const r = (sel) => document.querySelector(sel).getBoundingClientRect();
      const inHead = (x) => x.top < search.top && x.left > title.right && x.right <= head.right + 1;
      const list = r('#socialFeedList');
      return {
        refreshTop: inHead(r('#feedRefresh')), dateTop: inHead(r('#feedDateSelect')), sortTop: inHead(r('#feedSortSelect')),
        sortSmall: r('#feedSortSelect').height <= 32,
        searchFull: search.width >= bar.width * 0.95,
        listRightBelow: list.top - search.bottom < 24,
        countHidden: !document.querySelector('#feedCount').getClientRects().length,
      };
    });
    t('새로고침·날짜·정렬이 모두 제목 줄 오른쪽 위', stacked.refreshTop && stacked.dateTop && stacked.sortTop && stacked.sortSmall, stacked);
    t('이름 검색은 화면 폭 전체, 그 바로 아래에 글', stacked.searchFull && stacked.listRightBelow, stacked);
    t('제목 옆 건수 표시는 숨김', stacked.countHidden, stacked);
    t('새로고침은 글자 없이 아이콘만',
      (await page.locator('#feedRefresh').textContent()).trim() === ''
      && (await page.locator('#feedRefresh svg.ico').count()) === 1);
    t('검색창 안에 돋보기 아이콘이 붙음',
      (await page.locator('.field-icon > svg.ico').count()) === 1);
  }

  // ── 인증 피드: 이름으로 찾기 ──
  await page.fill('#feedSearch', '밤');
  await page.waitForTimeout(300);
  const searched = await page.locator('#socialFeedList .feed-nick').allTextContents();
  t('이름을 검색하면 그 사람 글만 남음',
    searched.length === 1 && searched[0].includes('밤톨'), searched);
  t('검색 중에는 건수가 "N명 / 전체명"으로 표시됨',
    /\d+[명건] \/ \d+[명건]/.test(await page.textContent('#feedCount')), await page.textContent('#feedCount'));
  await page.fill('#feedSearch', 'ㅋㅁ');
  await page.waitForTimeout(300);
  t('초성으로도 찾을 수 있음',
    (await page.locator('#socialFeedList .feed-nick').allTextContents()).some((n) => n.includes('커밍쏜')),
    await page.locator('#socialFeedList .feed-nick').allTextContents());
  await page.fill('#feedSearch', 'zzzz');
  await page.waitForTimeout(300);
  t('맞는 이름이 없으면 안내 문구',
    (await page.textContent('#socialFeedList')).includes('맞는 이름이'),
    await page.textContent('#socialFeedList'));
  await page.fill('#feedSearch', '');
  await page.waitForTimeout(300);
  t('검색어를 지우면 전체가 다시 보임',
    (await page.locator('#socialFeedList .feed-nick').count()) === 2);

  // ── 인증 피드: 추천순 / 최신순 정렬 + 1등 배너 제거 ──
  t('중복이던 "👑 1등" 배너 제거됨', (await page.locator('#todayWinnerBadge').count()) === 0);
  t('피드 정렬 기본값은 많이 읽은 순',
    (await page.locator('#feedSortSelect').inputValue()) === 'views',
    await page.locator('#feedSortSelect').inputValue());
  const feedOrder = () => page.locator('#socialFeedList .feed-nick').allTextContents();
  // 이 시점에 커밍쏜만 👍 1표(밤톨 0표), 작성 순서는 커밍쏜 → 밤톨
  t('많이 읽은 순: 읽은 기록이 없으면 추천순과 같음(커밍쏜이 맨 위)',
    (await feedOrder())[0].includes('커밍쏜'), await feedOrder());
  await page.selectOption('#feedSortSelect', 'likes');
  await page.waitForTimeout(300);
  t('추천순: 표를 받은 커밍쏜이 맨 위',
    (await feedOrder())[0].includes('커밍쏜'), await feedOrder());
  await page.selectOption('#feedSortSelect', 'recent');
  await page.waitForTimeout(300);
  t('최신순: 나중에 올린 밤톨이 맨 위',
    (await feedOrder())[0].includes('밤톨'), await feedOrder());
  t('최신순에서도 1등에게는 왕관이 그대로 붙음',
    (await page.locator('#socialFeedList .feed-nick').allTextContents()).some((n) => n.includes('👑')),
    await feedOrder());
  await page.selectOption('#feedSortSelect', 'likes');
  await page.waitForTimeout(300);
  t('다시 추천순으로 되돌릴 수 있음', (await feedOrder())[0].includes('커밍쏜'), await feedOrder());


  // ── 인증글 텍스트 복사 ──
  const shareBtn = otherCard.locator('[data-share]');
  t('복사 버튼에 인증 내용이 담겨 있음',
    (await shareBtn.getAttribute('data-nickname')) === '커밍쏜'
    && !!(await shareBtn.getAttribute('data-sentence')));
  t('버튼 라벨이 텍스트 복사로 표시됨', (await shareBtn.textContent()).includes('텍스트 복사'));

  await page.evaluate(() => {
    window.__copiedText = null;
    navigator.clipboard.writeText = (text) => { window.__copiedText = text; return Promise.resolve(); };
  });
  await shareBtn.click();
  await page.waitForTimeout(300);
  const copiedText = await page.evaluate(() => window.__copiedText);
  t('클립보드에 인증 내용이 텍스트로 복사됨',
    !!copiedText && copiedText.includes('커밍쏜') && copiedText.includes('팬이 되는 순간'), copiedText);
  t('복사된 텍스트가 요청한 형식(참여자/인상 깊었던 내용/책을 읽고 느낀 점)을 따름',
    !!copiedText
    && /참여자\s*:\s*커밍쏜님/.test(copiedText)
    && copiedText.includes('인상 깊었던 내용 : 팬이 되는 순간')
    && copiedText.includes('책을 읽고 느낀 점 :'), copiedText);
  t('복사 완료 버튼 표시', (await shareBtn.textContent()).includes('복사 완료'));

  // ── 운영진 화면: 현황 ──
  await page.goto(BASE + '/admin.html');
  await page.waitForTimeout(500);
  t('오늘 인증 2명', (await page.textContent('#kToday')) === '2', await page.textContent('#kToday'));
  t('참여중 4명', (await page.textContent('#kTotal')) === '4');
  t('오늘 인증률 50%', (await page.textContent('#kTodayRate')) === '50%', await page.textContent('#kTodayRate'));
  t('킥아웃 위험 인원 KPI 라벨 (위험군과 실제 킥아웃 대상을 함께 집계)',
    (await page.locator('.stat.bad .k', { hasText: '킥아웃 위험 인원' }).count()) > 0);

  const cols = await page.locator('#matrix thead th').count();
  t('매트릭스 열 = 3 + 28일', cols === 31, cols);
  t('매트릭스 행 4', (await page.locator('#matrix tbody tr').count()) === 4);
  const oCells = await page.locator('#matrix .cell-o').count();
  t('인증 셀 2개', oCells === 2, oCells);

  // 셀 클릭 → 상세
  await page.locator('#matrix .cell-o').first().click();
  await page.waitForTimeout(300);
  const detail = await page.textContent('#cellDetail');
  t('셀 상세에 제출 내용', /읽는다는 건|팬이 되는 순간/.test(detail), detail.slice(0, 120));

  // 면제 등록 토글 — 미인증(X)이었던 날을 면제로 바꾸면 그 셀이 P로 바뀌고 미인증 수가 줄어야 함
  const xCell = page.locator('#matrix .cell-x').first();
  const xPid = await xCell.getAttribute('data-pid');
  const xDate = await xCell.getAttribute('data-date');
  const xRow = page.locator('#matrix tbody tr').filter({ has: page.locator(`.cell[data-pid="${xPid}"]`) });
  const missedBefore = Number(await xRow.locator('td.num').first().textContent());
  await xCell.click();
  await page.waitForTimeout(300);
  await page.click('#toggleExempt');
  await page.waitForTimeout(400);
  const exemptedCell = page.locator(`#matrix .cell[data-pid="${xPid}"][data-date="${xDate}"]`);
  t('면제 등록 시 해당 날짜가 면제(P)로 바뀜', (await exemptedCell.getAttribute('class')).includes('cell-p'));
  const missedAfter = Number(await xRow.locator('td.num').first().textContent());
  t('면제 등록 시 미인증 수가 1 줄어듦', missedAfter === missedBefore - 1, `${missedBefore} -> ${missedAfter}`);
  // 참여자에게는 '통과'로만 보이니, 운영진 화면에서 누가 · 몇 건 · 어느 날짜를 · 언제 면제했는지 본다
  const exemptBox = (await page.textContent('#exemptSummary')).replace(/\s+/g, ' ');
  t('운영진: 면제 현황에 이름·건수·날짜가 잡힘',
    /\d+명 · \d+건/.test(await page.textContent('#exemptTotal')) && exemptBox.includes('1건') && exemptBox.includes('등록'),
    exemptBox);

  // 회귀 테스트: 면제 저장이 실패하면 반드시 눈에 띄는 오류가 떠야 함(성공한 줄 알고 넘어가
  // 실제로 반영이 안 됐던 사례가 있었음) — 저장을 실패시켜 그 경로를 검증한다.
  await exemptedCell.click();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    CS.Store.updateParticipant = () => Promise.reject(new Error('테스트: 저장 실패 시뮬레이션'));
  });
  let exemptFailAlert = '';
  page.once('dialog', (d) => { exemptFailAlert = d.message(); });
  await page.click('#toggleExempt');
  await page.waitForTimeout(300);
  t('면제 저장 실패 시 알림 메시지가 표시됨', exemptFailAlert.includes('면제 상태 변경 실패'), exemptFailAlert);
  t('면제 저장 실패 시 상태는 그대로 유지됨(면제로 잘못 바뀌지 않음)',
    (await exemptedCell.getAttribute('class')).includes('cell-p'));
  await page.reload();
  await page.waitForTimeout(400); // Store.updateParticipant 목(mock) 원복

  // 공지문 — 날짜별로 미리 작성/저장 (최대 30일치)
  await page.click('button[data-tab="report"]');
  await page.waitForTimeout(300);
  const notice = await page.inputValue('#noticeOut');
  t('공지문 자동 생성됨', notice.length > 60 && notice.includes('퍼스널메이커스 독서 챌린지'), notice.slice(0, 80));
  t('저장 전에는 자동 생성 상태 표시', /자동 생성/.test(await page.textContent('#noticeStatus')));

  const noticeDateVal = await page.inputValue('#noticeDate');
  const tomorrow = await page.evaluate((d) => {
    const dt = new Date(d + 'T00:00:00Z'); dt.setUTCDate(dt.getUTCDate() + 1); return dt.toISOString().slice(0, 10);
  }, noticeDateVal);

  await page.fill('#noticeOut', '내일은 아침 일찍 인증해 주세요! (미리 써 둔 공지)');
  await page.click('#noticeSave');
  await page.waitForTimeout(300);
  t('공지문 저장 완료 메시지', /저장했습니다/.test(await page.textContent('#noticeMsg')));
  t('저장 후 상태가 저장됨으로 바뀜', /저장됨/.test(await page.textContent('#noticeStatus')));
  t('저장된 공지 1일치로 표시', /저장된 공지 1일치/.test(await page.textContent('#noticeSavedCount')));

  // 다른 날짜로 옮기면 그 날짜는 아직 자동 생성 문구(저장 안 한 상태)
  await page.fill('#noticeDate', tomorrow);
  await page.dispatchEvent('#noticeDate', 'change');
  await page.waitForTimeout(200);
  t('다른 날짜는 자동 생성 문구로 표시', /자동 생성/.test(await page.textContent('#noticeStatus')));

  // 다시 저장했던 날짜로 돌아오면 저장한 내용이 그대로 보임(새로고침 없이도 유지)
  await page.fill('#noticeDate', noticeDateVal);
  await page.dispatchEvent('#noticeDate', 'change');
  await page.waitForTimeout(200);
  t('저장했던 날짜로 돌아오면 내용 유지',
    (await page.inputValue('#noticeOut')).includes('미리 써 둔 공지'));

  await page.reload();
  await page.waitForTimeout(500);
  await page.click('button[data-tab="report"]');
  await page.waitForTimeout(300);
  t('새로고침 후에도 저장한 공지 유지',
    (await page.inputValue('#noticeOut')).includes('미리 써 둔 공지'));

  await page.click('#noticeDelete');
  await page.waitForTimeout(300);
  t('삭제 후 자동 생성 문구로 되돌아감', /자동 생성/.test(await page.textContent('#noticeStatus')));
  t('삭제 후 저장된 공지 0건', /저장된 공지 없음/.test(await page.textContent('#noticeSavedCount')));

  // 공지문 여러 날짜 한 번에 넣기 — 하루치마다 "====" 줄로 나뉜 글을 붙여 넣어 날짜별로 저장
  {
    const WD = ['일', '월', '화', '수', '목', '금', '토'];
    const ko = (iso) => { const d = new Date(iso + 'T00:00:00Z'); return `${d.getUTCFullYear()}년 ${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일(${WD[d.getUTCDay()]})`; };
    const day = (n) => `📖 퍼스널메이커스 독서 멤버십 ${n}일차 공지\n${ko(shift(-8 + n - 1))}\n\n${n}일차 본문입니다.\n\n[필로소피]\n${n}일차 필로소피`;
    const sep = '\n\n==================================================\n\n';
    // 기존에 저장해 둔 날짜(2일차)가 하나 있으면 "덮어씀"으로 보여야 한다
    await page.fill('#noticeDate', shift(-7));
    await page.dispatchEvent('#noticeDate', 'change');
    await page.fill('#noticeOut', '예전에 저장해 둔 2일차 공지');
    await page.click('#noticeSave');
    await page.waitForTimeout(300);

    await page.click('#noticeBatch summary');
    await page.fill('#noticeBatchText', '```\n' + [day(1), day(2), day(3), `📖 날짜 없음`].join(sep)
      + sep + `📖 퍼스널메이커스 독서 멤버십 9일차 공지\n${ko(shift(-5))}\n일차가 안 맞는 공지` + '\n```');
    await page.click('#noticeBatchPreview');
    await page.waitForTimeout(200);
    const prev = await page.textContent('#noticeBatchList');
    t('미리보기: 읽은 날짜 수와 건너뛰는 건수', prev.includes('4일치를 저장합니다') && prev.includes('건너뛰는 1건'), prev);
    t('미리보기: 이미 저장된 날짜는 "덮어씀", 새 날짜는 "새로"', prev.includes('덮어씀') && prev.includes('새로'), prev);
    t('미리보기: 날짜가 없는 덩어리는 이유와 함께 저장 안 함 표시', prev.includes('날짜(예: 2026년 10월 21일)를 찾지 못했습니다') && prev.includes('저장 안 함'), prev);
    t('미리보기: 날짜와 "N일차"가 안 맞으면 경고', prev.includes('글엔 9일차'), prev);

    await page.click('#noticeBatchSave'); // confirm()은 자동 수락
    await page.waitForTimeout(800);
    t('모두 저장 완료 메시지', /4일치 공지문을 모두 저장했습니다/.test(await page.textContent('#noticeBatchMsg')), await page.textContent('#noticeBatchMsg'));
    t('저장된 공지 개수가 늘어남', /저장된 공지 4일치/.test(await page.textContent('#noticeSavedCount')), await page.textContent('#noticeSavedCount'));
    for (const [n, iso] of [[1, shift(-8)], [2, shift(-7)], [3, shift(-6)]]) {
      await page.fill('#noticeDate', iso);
      await page.dispatchEvent('#noticeDate', 'change');
      await page.waitForTimeout(150);
      const out = await page.inputValue('#noticeOut');
      t(`${n}일차 날짜에 그 공지가 그대로 저장됨(필로소피 문단 포함)`,
        out.startsWith(`📖 퍼스널메이커스 독서 멤버십 ${n}일차 공지`) && out.includes(`${n}일차 필로소피`) && !out.includes('=====') && !out.includes('```'), out);
    }
    t('덮어쓴 날짜는 새 내용으로 바뀜', !(await page.inputValue('#noticeOut')).includes('예전에 저장'), null);

    // 이 시즌 공지 기간 밖 날짜는 저장하지 않고 이유를 알려 준다
    await page.fill('#noticeBatchText', `📖 먼 훗날 공지\n2099년 1월 1일(목)\n본문`);
    await page.click('#noticeBatchPreview');
    await page.waitForTimeout(200);
    const far = await page.textContent('#noticeBatchList');
    t('공지 기간 밖 날짜는 건너뜀', far.includes('공지 기간') && far.includes('0일치를 저장합니다'), far);
    await page.fill('#noticeBatchText', '');
  }

  // 제출 기록 필터
  await page.click('button[data-tab="entries"]');
  await page.waitForTimeout(300);
  await page.fill('#fKeyword', '버티는');
  await page.click('#applyFilter');
  await page.waitForTimeout(300);
  const ec = await page.locator('#entryList .entry').count();
  t('검색어 필터 1건', ec === 1, ec);

  // 제출 기록 삭제 — 확인창(confirm)을 거쳐 해당 건만 지워지고 목록에서 사라짐
  t('삭제 버튼 노출', (await page.locator('#entryList [data-delentry]').count()) === 1);
  await page.click('#entryList [data-delentry]');
  await page.waitForTimeout(300);
  t('삭제 후 검색 결과 0건(빈 목록 안내)',
    (await page.textContent('#entryList')).includes('조건에 맞는 제출 기록이 없습니다'));
  await page.fill('#fKeyword', '');
  await page.click('#applyFilter');
  await page.waitForTimeout(300);
  t('필터 해제 후에도 삭제된 건은 다시 나타나지 않음',
    !(await page.textContent('#entryList')).includes('버티는'));

  // 알림 메일 탭 — 이름·메일 일괄 등록
  await page.click('button[data-tab="notify"]');
  await page.waitForTimeout(200);
  await page.fill('#notifyEmailInput',
    '홍길동, reader1@example.com\n김철수, reader2@example.com\n홍길동, reader1@example.com\n이상한값');
  await page.click('#notifyAddBtn');
  await page.waitForTimeout(300);
  t('일괄 등록 메시지(등록/중복/오류 구분)',
    /2건 등록 완료/.test(await page.textContent('#notifyMsg')) &&
    /중복 1건/.test(await page.textContent('#notifyMsg')) &&
    /형식 오류 1건/.test(await page.textContent('#notifyMsg')),
    await page.textContent('#notifyMsg'));
  // 목록이 길어 접이식으로 감쌌으므로, 표를 만지는 검증 전에 펼쳐 둔다
  await page.locator('#notifyListFold summary').click();
  await page.waitForTimeout(200);
  t('등록된 메일 주소 목록은 접이식으로 접혀 있다가 펼칠 수 있음',
    await page.locator('#notifyListFold').evaluate((el) => el.open));
  t('메일 주소 2건 등록됨', /2명/.test(await page.textContent('#notifyCount')));
  t('이름이 목록에 표시됨', (await page.textContent('#notifyTable')).includes('홍길동'));
  // [명단 관리]와 마찬가지로 이름 가나다순 — 김철수(ㄱ)가 홍길동(ㅎ)보다 먼저 나와야 함
  const notifyNames = await page.locator('#notifyTable tbody tr td:first-child').allTextContents();
  t('알림 메일 목록이 이름 가나다순으로 정렬됨',
    notifyNames.indexOf('김철수') < notifyNames.indexOf('홍길동'), notifyNames);

  // 특정 대상에게 안내 메일 작성 — 이름 검색 + 선택
  await page.fill('#customMailSearch', '홍길동');
  await page.waitForTimeout(150);
  t('이름 검색 결과에 대상 표시', (await page.textContent('#customMailResults')).includes('reader1@example.com'));
  await page.click('#customMailResults [data-pickmail]');
  await page.waitForTimeout(100);
  t('대상 선택 시 폼 표시', await page.isVisible('#customMailForm'));
  t('받는 사람에 이름·메일 표시', (await page.textContent('#customMailTarget')).includes('홍길동')
    && (await page.textContent('#customMailTarget')).includes('reader1@example.com'));
  t('본문에 받는 사람 이름 초안 채움', (await page.inputValue('#customMailBody')).includes('홍길동님'));

  // Gmail 새 작성창 자동으로 열기 — 실제로 새 탭을 열진 않고 window.open 호출만 가로채서 확인한다.
  await page.evaluate(() => {
    window.__openedGmailUrl = null;
    window.open = (url) => { window.__openedGmailUrl = url; return null; };
  });
  await page.click('#customMailGmailBtn');
  await page.waitForTimeout(200);
  const gmailUrl = await page.evaluate(() => window.__openedGmailUrl);
  t('Gmail로 작성하기 클릭 시 Gmail 작성 URL이 열림',
    !!gmailUrl && gmailUrl.startsWith('https://mail.google.com/mail/?'), gmailUrl);
  const gmailParams = new URL(gmailUrl).searchParams;
  t('Gmail URL에 받는 사람 이메일 포함', gmailParams.get('to') === 'reader1@example.com', gmailUrl);
  t('Gmail URL에 제목 포함', gmailParams.get('su').includes('안내드립니다'), gmailUrl);
  t('Gmail URL에 본문 포함', gmailParams.get('body').includes('홍길동님'), gmailUrl);
  t('Gmail 작성창 연 안내 메시지 표시', /Gmail 작성창을 새 탭으로 열었습니다/.test(await page.textContent('#customMailMsg')));

  // 발송 서버 없이, 제목+본문을 클립보드로 복사해서 직접 보내는 방식
  await page.evaluate(() => {
    window.__copiedMailText = null;
    navigator.clipboard.writeText = (text) => { window.__copiedMailText = text; return Promise.resolve(); };
  });
  await page.fill('#customMailBody', '안녕하세요, 홍길동님,\n\n테스트 본문입니다.');
  await page.click('#customMailCopyBtn');
  await page.waitForTimeout(200);
  const copiedMail = await page.evaluate(() => window.__copiedMailText);
  t('제목 + 본문 복사하기 클릭 시 클립보드에 담김',
    !!copiedMail && copiedMail.includes('테스트 본문입니다'), copiedMail);
  t('복사 완료 안내 메시지 표시', /복사했습니다/.test(await page.textContent('#customMailMsg')));

  await page.click('#customMailCancelBtn');
  await page.waitForTimeout(100);
  t('취소 시 폼 다시 숨김', !(await page.isVisible('#customMailForm')));

  await page.fill('#customMailSearch', '존재하지않는이름');
  await page.waitForTimeout(150);
  t('일치하는 이름 없을 때 안내', (await page.textContent('#customMailResults')).includes('일치하는 이름이 없습니다'));
  await page.fill('#customMailSearch', '');

  await page.click('[data-delmail]');
  await page.waitForTimeout(300);
  t('메일 주소 삭제 후 1건 남음', /1명/.test(await page.textContent('#notifyCount')));

  // ── 회귀 테스트: 공지문(notices) 로딩이 실패해도 알림 메일 등 나머지 탭은 정상 동작해야 함
  //    (공지문 기능을 추가하며 refresh()의 이 부분을 try/catch로 감싸지 않아, 여기서 예외가 나면
  //    이후의 refreshNotify() 호출이 아예 실행되지 않아 알림 메일 목록이 통째로 사라졌던 회귀 버그) ──
  const errsBeforeNoticeFail = errs.length;
  await page.evaluate(() => {
    window.__noticeReads = 0;
    CS.Store.listNotices = () => { window.__noticeReads++; return Promise.reject(new Error('테스트: 공지문 컬렉션 접근 실패 시뮬레이션')); };
  });
  await page.click('button[data-tab="roster"]');
  await page.waitForTimeout(200);
  await page.locator('#rosterTable [data-exemptdate]').first().fill(shift(0));
  await page.locator('#rosterTable [data-addexempt]').first().click();
  await page.waitForTimeout(400); // 이 클릭이 refresh() 전체를 다시 실행시킨다
  t('[명단 관리]에서 면제일을 추가하면 칩으로 표시됨',
    (await page.locator('#rosterTable .chips .chip').count()) > 0);
  await page.click('button[data-tab="notify"]');
  await page.waitForTimeout(200);
  t('공지문 로딩이 실패해도 알림 메일 목록은 그대로 보임',
    /1명/.test(await page.textContent('#notifyCount')) && (await page.textContent('#notifyTable')).includes('홍길동'));
  // 공지문·알림 메일 목록은 화면을 열 때 한 번만 읽는다 — 명단을 고친 뒤에는 다시 읽지 않는다(Firebase 무료 읽기 한도 절약)
  t('명단을 고쳐도 공지문 목록을 다시 읽지 않음', (await page.evaluate(() => window.__noticeReads)) === 0);
  // 방금 콘솔에 찍힌 console.error는 이 테스트가 의도적으로 유발한 것이라 전체 "JS 오류" 집계에서 제외한다.
  errs.length = errsBeforeNoticeFail;

  // 데이터 탭
  await page.click('button[data-tab="data"]');
  await page.waitForTimeout(200);
  t('저장소 표기', (await page.textContent('#backendTag')).includes('localStorage'));

  // ── 참가자 화면: 문구/구조 점검 (진행 중 상태) ──
  await page.goto(BASE + '/index.html');
  await page.waitForTimeout(400);
  t('브랜드 서브타이틀 제거됨', (await page.locator('#brandSub').count()) === 0);
  const sentencePh = await page.getAttribute('#sentence', 'placeholder');
  t('예시 placeholder에 중복 안내문 없음', sentencePh.startsWith('예)'), sentencePh.slice(0, 30));
  const rulesCard = page.locator('.wrap section.card', { hasText: '안내 · 챌린지 규칙' });
  const rulesText = await rulesCard.textContent();
  t('참여 아이디 안내 문구 삭제됨', !rulesText.includes('참여 아이디는 드롭다운'));
  t('킥아웃 요청 기한 3일로 변경', rulesText.includes('3일 전'));
  // 규칙은 접어 두고, 마감 시각과 OT 링크만 밖에 둔다(카드가 너무 길어졌다).
  t('마감 시각은 접지 않고 늘 보임',
    (await rulesCard.locator('.rule-key').textContent()).includes('23:59'));
  t('나머지 규칙은 기본으로 접혀 있음', !(await page.locator('#ruleFold').evaluate((el) => el.open)));
  const rulesLis = await rulesCard.locator('ul.muted li').count();
  t('접힌 규칙 4개(날짜 선택·지각 안내 포함)', rulesLis === 4, rulesLis);
  t('접힘 요약에 항목 수 표시',
    /나머지 규칙 4가지 보기/.test(await page.locator('#ruleFold summary').textContent()),
    await page.locator('#ruleFold summary').textContent());
  await page.click('#ruleFold summary');
  await page.waitForTimeout(150);
  t('클릭하면 펼쳐짐', await page.locator('#ruleFold').evaluate((el) => el.open));
  t('예전 날짜의 인증글도 고칠 수 있다는 안내 문구 노출', rulesText.includes('이미 낸 인증글을 나중에 다시 고칠 수 있습니다'));
  t('인증할 날짜 필드에도 과거 인증 수정 안내가 붙음',
    (await page.locator('label[for="certifyDate"] .sub').textContent()).includes('이미 낸 인증도 고칠 수 있어요'));
  t('전체 진행현황 3개 지표만 노출', (await page.locator('#overallStats .stat').count()) === 3);

  // ── 참가자 화면: 챌린지 시작 전(before) 상태의 안내 위치 ──
  const beforeCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await beforeCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(4)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(32)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  const beforePage = await beforeCtx.newPage();
  await beforePage.goto(BASE + '/index.html');
  await beforePage.waitForTimeout(400);
  t('시작 전: D-day/OT 안내 배너는 더 이상 노출되지 않음(요청에 따라 제거)',
    (await beforePage.textContent('#phaseNote')).trim() === '');
  t('시작 전에도 오늘의 범위를 볼 수 있음(다른 날짜의 범위도 미리 볼 수 있도록)',
    await beforePage.isVisible('#todayRangeFold'));
  t('시작 전 기본값은 1일차(다가올 첫 회차)', (await beforePage.textContent('#rangeDayLabel')).includes('1일차'));
  t('시작 전에는 이전 버튼이 비활성(1일차가 처음)', await beforePage.isDisabled('#rangePrevDay'));
  t('연습 기간 날짜는 "연습 (날짜)" 형식으로 일자가 먼저 오지 않음(연습 라벨이 앞에 옴)',
    /^연습 \(\d+\/\d+/.test((await beforePage.locator('#certifyDate option:checked').textContent()).trim()));
  t('안내 규칙 카드가 책 소개와 배너 사이에 위치',
    await beforePage.evaluate(() => {
      const intro = document.querySelector('section.intro');
      // 휴대폰 탭(js/tabs.js) 때문에 카드는 main 바로 아래가 아니라 탭 묶음(.pane) 안에 있다
      const rules = [...document.querySelectorAll('main.wrap .pane > section.card')]
        .find((s) => s.textContent.includes('안내 · 챌린지 규칙'));
      const banner = document.querySelector('section.banner');
      if (!intro || !rules || !banner) return false;
      const pos = (a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
      return !!(pos(intro, rules) && pos(rules, banner));
    }));
  await beforeCtx.close();

  // ── 참가자 화면: 챌린지 종료 후(after)에는 phaseNote가 더 이상 노출되지 않음 ──
  const afterCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await afterCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-30)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(-2)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  const afterPage = await afterCtx.newPage();
  await afterPage.goto(BASE + '/index.html');
  await afterPage.waitForTimeout(400);
  t('종료 후: phaseNote 안내문 사라짐', (await afterPage.textContent('#phaseNote')).trim() === '');
  t('종료 후에도 오늘의 범위를 볼 수 있음(지난 회차를 돌아볼 수 있도록)',
    await afterPage.isVisible('#todayRangeFold'));
  t('종료 후 기본값은 마지막 회차', (await afterPage.textContent('#rangeDayLabel')).includes('28일차'));
  t('종료 후에는 다음 버튼이 비활성(마지막 회차)', await afterPage.isDisabled('#rangeNextDay'));
  await afterCtx.close();

  // ── 참가자 화면: 인증할 날짜 드롭다운 & 지각 백필은 계속 미인증 ──
  const dayCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await dayCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-5)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(19)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  const dayPage = await dayCtx.newPage();

  await dayPage.goto(BASE + '/admin.html');
  await dayPage.waitForTimeout(400);
  await dayPage.click('button[data-tab="roster"]');
  await dayPage.fill('#bulkNames', '지각이');
  await dayPage.click('#bulkAdd');
  await dayPage.waitForTimeout(300);

  await dayPage.goto(BASE + '/index.html');
  await dayPage.waitForTimeout(400);
  const dayOptCount = await dayPage.locator('#certifyDate option').count();
  t('인증 날짜 드롭다운에 여러 날짜 존재', dayOptCount >= 5, dayOptCount);
  t('날짜 드롭다운 기본값 = 오늘', (await dayPage.locator('#certifyDate option:checked').textContent()).includes('오늘'));
  t('진행 중 날짜는 "N일차 (날짜)" 형식으로 일자가 먼저 옴',
    /^\d+일차 \(\d+\/\d+/.test((await dayPage.locator('#certifyDate option:checked').textContent()).trim()));
  t('오늘 선택 시 지각 경고 숨김', await dayPage.isHidden('#certifyDateWarn'));

  await dayPage.selectOption('#participant', { label: '지각이' });
  await dayPage.waitForTimeout(300);

  // 목록 맨 앞(가장 이른 날짜, 즉 과거)을 선택 → 지각 경고가 바로 보여야 함
  await dayPage.selectOption('#certifyDate', { index: 0 });
  await dayPage.waitForTimeout(200);
  t('과거 날짜 선택 시 지각 경고 노출', await dayPage.isVisible('#certifyDateWarn'));
  const pastDateValue = await dayPage.inputValue('#certifyDate');

  await dayPage.fill('#sentence', '늦게라도 기록 남김');
  await dayPage.fill('#reflection', '지각이지만 남겨봄');
  await submitAndClose(dayPage);
  await dayPage.waitForTimeout(400);
  t('지각 제출 안내 메시지', /미인증\(X\)으로 집계/.test(await dayPage.textContent('#formMsg')));
  t('피드에 지각 배지 노출', (await dayPage.textContent('#socialFeedList')).includes('지각'));

  await dayPage.goto(BASE + '/admin.html');
  await dayPage.waitForTimeout(500);
  const lateRow = dayPage.locator('#matrix tbody tr', { hasText: '지각이' });
  const lateCell = lateRow.locator(`.cell[data-date="${pastDateValue}"]`);
  t('지각 백필은 운영진 매트릭스에서도 미인증(X)으로 집계',
    (await lateCell.getAttribute('class')).includes('cell-x'));

  // ── 오늘 이전에 이미 제출한 인증글도 다시 골라서 수정할 수 있어야 함 ──
  //    (참여자 문의: "오늘 이전에 제출한 것도 수정 가능할까요?") ──
  await dayPage.goto(BASE + '/index.html');
  await dayPage.waitForTimeout(400);
  await dayPage.selectOption('#participant', { label: '지각이' });
  await dayPage.waitForTimeout(300);
  await dayPage.selectOption('#certifyDate', pastDateValue);
  await dayPage.waitForTimeout(300);
  t('과거 날짜를 다시 선택하면 그때 제출한 내용이 그대로 불러와짐',
    (await dayPage.inputValue('#sentence')) === '늦게라도 기록 남김'
    && (await dayPage.inputValue('#reflection')) === '지각이지만 남겨봄');
  t('과거 인증 재선택 시 버튼이 수정 모드로 표시됨', (await dayPage.textContent('#submitBtn')).includes('수정'));

  await dayPage.fill('#sentence', '늦었지만 다시 고쳐 씀');
  await submitAndClose(dayPage);
  await dayPage.waitForTimeout(400);
  t('과거 인증글 수정 후 안내 메시지', /인증이 저장되었습니다/.test(await dayPage.textContent('#formMsg')));

  await dayPage.goto(BASE + '/feed-all.html');
  await dayPage.waitForTimeout(400);
  t('과거 인증글을 고친 내용이 피드에 반영됨(새 글로 쌓이지 않고 덮어씀)',
    (await dayPage.textContent('#allFeedList')).includes('늦었지만 다시 고쳐 씀'));

  // ── 전체 보기: 날짜별 그룹핑 + 추천(👍) 많은순 정렬 (이 컨텍스트엔 과거·오늘 두 날짜가 있음) ──
  await dayPage.goto(BASE + '/index.html');
  await dayPage.waitForTimeout(400);
  await dayPage.selectOption('#participant', { label: '지각이' });
  await dayPage.waitForTimeout(300); // certifyDate 기본값은 오늘 — 그대로 제출
  await dayPage.fill('#sentence', '오늘은 제때 제출');
  await dayPage.fill('#reflection', '늦지 않게 남겼다');
  await submitAndClose(dayPage);
  await dayPage.waitForTimeout(400);

  await dayPage.goto(BASE + '/feed-all.html');
  await dayPage.waitForTimeout(400);
  const dateHeadings = await dayPage.locator('.all-feed-date-heading').allTextContents();
  t('전체 보기에서 날짜별로(최소 2개) 그룹으로 나뉨', dateHeadings.length >= 2, dateHeadings);

  const todayCard = dayPage.locator('#allFeedList .feed-item', { hasText: '오늘은 제때 제출' });
  await todayCard.locator('.upvote-btn').click();
  await dayPage.waitForTimeout(300);
  await dayPage.selectOption('#allFeedSort', 'likes');
  await dayPage.waitForTimeout(300);
  const firstCardText = await dayPage.locator('#allFeedList .feed-item').first().textContent();
  t('추천(👍) 많은순 정렬 시 추천받은 글이 맨 위로', firstCardText.includes('오늘은 제때 제출'), firstCardText);

  // ── 전체 보기: 사람별로 보기 + 인증 기록 TXT 다운로드
  //    (나중에 한꺼번에 모아 보거나 이중으로 백업해 두고 싶다는 요청에 따른 기능) ──
  await dayPage.goto(BASE + '/admin.html');
  await dayPage.waitForTimeout(400);
  await dayPage.click('button[data-tab="roster"]');
  await dayPage.fill('#bulkNames', '다른사람');
  await dayPage.click('#bulkAdd');
  await dayPage.waitForTimeout(300);

  await dayPage.goto(BASE + '/index.html');
  await dayPage.waitForTimeout(400);
  await dayPage.selectOption('#participant', { label: '다른사람' });
  await dayPage.waitForTimeout(300);
  await dayPage.fill('#sentence', '다른사람의 오늘 인증');
  await dayPage.fill('#reflection', '다른사람 소감');
  await submitAndClose(dayPage);
  await dayPage.waitForTimeout(400);

  await dayPage.goto(BASE + '/feed-all.html');
  await dayPage.waitForTimeout(400);
  const personOptions = await dayPage.locator('#allFeedPerson option').allTextContents();
  t('사람별로 보기 드롭다운에 참가자 이름 노출',
    personOptions.includes('지각이') && personOptions.includes('다른사람'), personOptions);
  t('전체 선택 상태에서는 다운로드 버튼 비활성', await dayPage.isDisabled('#allFeedDownloadBtn'));

  await dayPage.selectOption('#allFeedPerson', { label: '지각이' });
  await dayPage.waitForTimeout(300);
  t('사람별로 보기 선택 시 그 사람 건수만 표시',
    (await dayPage.textContent('#feedCount')) === '2건', await dayPage.textContent('#feedCount'));
  t('선택한 사람 외의 글은 보이지 않음',
    !(await dayPage.textContent('#allFeedList')).includes('다른사람의 오늘 인증'));
  t('사람 선택 시 다운로드 버튼 활성화', !(await dayPage.isDisabled('#allFeedDownloadBtn')));

  // 헤드리스 브라우저에 따라 download 속성의 한글 파일명을 그대로 보고하지 않을 수 있어
  // (실제로 이 샌드박스의 크로미움은 "download"로 뭉개서 보고함) 브라우저가 보고하는
  // suggestedFilename 대신, 우리 코드가 실제로 설정한 <a download> 속성값을 직접 확인한다.
  const filenamePromise = dayPage.evaluate(() => new Promise((resolve) => {
    const orig = document.body.appendChild.bind(document.body);
    document.body.appendChild = (el) => {
      if (el.tagName === 'A' && el.download) resolve(el.download);
      return orig(el);
    };
  }));
  const [dl] = await Promise.all([
    dayPage.waitForEvent('download'),
    dayPage.click('#allFeedDownloadBtn')
  ]);
  const dlFilename = await filenamePromise;
  t('다운로드 파일명에 이름 포함 및 .txt 확장자', dlFilename.includes('지각이') && dlFilename.endsWith('.txt'), dlFilename);
  const dlText = fs.readFileSync(await dl.path(), 'utf-8');
  t('다운로드한 텍스트에 두 건의 인증 내용이 모두 포함됨',
    dlText.includes('늦었지만 다시 고쳐 씀') && dlText.includes('오늘은 제때 제출'), dlText.slice(0, 200));
  t('다운로드한 텍스트에 다른 사람의 글은 포함되지 않음', !dlText.includes('다른사람의 오늘 인증'));

  await dayCtx.close();

  // ── 운영진 화면: 명단 시트(CSV) 업로드 — 참가자 명단 + 알림 메일 수신자에 동시 등록
  //    (참가자·메일 수는 이후 나오지 않으므로 마지막에 실행) ──
  await page.goto(BASE + '/admin.html');
  await page.waitForTimeout(400);
  await page.click('button[data-tab="roster"]');
  const csvContent = '이름,이메일,전화번호\n글벗,csvreader1@example.com,010-1111-2222\n책모임,csvreader2@example.com,010-3333-4444\n';
  await page.setInputFiles('#rosterCsvInput', {
    name: 'roster.csv', mimeType: 'text/csv', buffer: Buffer.from(csvContent, 'utf-8')
  });
  await page.click('#rosterCsvUploadBtn');
  await page.waitForTimeout(400);
  const csvMsg = await page.textContent('#rosterCsvMsg');
  t('CSV 업로드 결과 메시지(참여자·알림 메일 동시 등록)',
    /참여자 2명 등록/.test(csvMsg) && /알림 메일 2건 등록/.test(csvMsg), csvMsg.trim());
  t('CSV 업로드 결과 메시지에 전화번호 채움 건수도 표시됨', /전화번호 2건 채움/.test(csvMsg), csvMsg.trim());
  // 이름 칸은 인라인 수정용 <input>이라 textContent에는 잡히지 않으므로 값을 직접 읽는다.
  const rosterNames = await page.locator('#rosterTable tbody tr td input[data-rename]').evaluateAll(
    (els) => els.map((e) => e.value));
  t('CSV로 올린 이름이 명단 표에 추가됨', rosterNames.includes('글벗') && rosterNames.includes('책모임'), rosterNames);
  // 이름+이메일이 함께 있는 CSV라 명단 표의 이메일 칸에도 자동으로 채워져야 함
  const rosterEmails = await page.locator('#rosterTable tbody tr td input[data-editemail]').evaluateAll(
    (els) => els.map((e) => e.value));
  t('CSV로 올린 이메일이 명단 표 이메일 칸에도 채워짐',
    rosterEmails.includes('csvreader1@example.com') && rosterEmails.includes('csvreader2@example.com'), rosterEmails);
  // 세 번째 열(전화번호)도 명단 표의 전화번호 칸에 채워져야 함
  const rosterPhones = await page.locator('#rosterTable tbody tr td input[data-editphone]').evaluateAll(
    (els) => els.map((e) => e.value));
  t('CSV로 올린 전화번호가 명단 표 전화번호 칸에도 채워짐',
    rosterPhones.includes('010-1111-2222') && rosterPhones.includes('010-3333-4444'), rosterPhones);
  await page.click('button[data-tab="notify"]');
  await page.waitForTimeout(200);
  t('CSV로 올린 메일이 알림 메일 목록에도 추가됨', (await page.textContent('#notifyTable')).includes('csvreader1@example.com'));

  await page.click('button[data-tab="roster"]');
  await page.waitForTimeout(200);

  // ── 엑셀(.xlsx) 업로드 — 라이브러리(SheetJS)가 없을 때도 안전하게 안내 메시지로 처리됨
  //    (이 샌드박스는 CDN이 막혀 있어 실제로도 이 경로를 타지만, 어느 환경에서든 같은 결과가 나오도록
  //    window.XLSX를 명시적으로 지워서 테스트한다. CDN 로드 실패는 이 시나리오에서 당연히
  //    발생하는 네트워크 오류라 전체 "JS 오류" 집계에서는 제외한다) ──
  const errsBeforeXlsxFail = errs.length;
  await page.evaluate(() => { delete window.XLSX; });
  await page.setInputFiles('#rosterCsvInput', {
    name: 'roster.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from('dummy', 'utf-8')
  });
  await page.click('#rosterCsvUploadBtn');
  // CDN 접속 시도 자체가 네트워크 타임아웃까지 걸릴 수 있어 넉넉히 폴링해서 기다린다.
  await page.waitForFunction(
    () => (document.getElementById('rosterCsvMsg').textContent || '').includes('라이브러리'),
    { timeout: 15000 }
  ).catch(() => {});
  t('엑셀 라이브러리 미탑재 시 안내 메시지로 안전 처리', /라이브러리/.test(await page.textContent('#rosterCsvMsg')));
  errs.length = errsBeforeXlsxFail;

  // ── 엑셀(.xlsx) 업로드 — 라이브러리가 있을 때의 파싱·등록 로직 검증
  //    (SheetJS 자체의 바이너리 파싱은 외부 라이브러리 영역이라 테스트하지 않고,
  //    XLSX.read/sheet_to_json 결과를 흉내 내어 그 다음 처리 로직만 검증한다) ──
  await page.evaluate(() => {
    window.XLSX = {
      read: () => ({ SheetNames: ['Sheet1'], Sheets: { Sheet1: {} } }),
      utils: {
        sheet_to_json: () => [
          ['이름', '이메일'],
          ['엑셀참여', 'excelreader1@example.com'],
          ['엑셀모임', 'excelreader2@example.com']
        ]
      }
    };
  });
  await page.setInputFiles('#rosterCsvInput', {
    name: 'roster.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from('dummy', 'utf-8')
  });
  await page.click('#rosterCsvUploadBtn');
  await page.waitForTimeout(400);
  const xlsxMsg = await page.textContent('#rosterCsvMsg');
  t('엑셀 업로드 결과 메시지(참여자·알림 메일 동시 등록)',
    /참여자 2명 등록/.test(xlsxMsg) && /알림 메일 2건 등록/.test(xlsxMsg), xlsxMsg.trim());
  const rosterNames2 = await page.locator('#rosterTable tbody tr td input[data-rename]').evaluateAll(
    (els) => els.map((e) => e.value));
  t('엑셀로 올린 이름이 명단 표에 추가됨(제목 줄 자동 건너뜀)',
    rosterNames2.includes('엑셀참여') && rosterNames2.includes('엑셀모임'), rosterNames2);

  // ── [명단 관리]: [알림 메일] 목록의 이름·메일을 이용해 비어 있는 이메일 칸 채우기 ──
  await page.click('button[data-tab="notify"]');
  await page.waitForTimeout(200);
  await page.fill('#notifyEmailInput', '소니, sony-sync@example.com');
  await page.click('#notifyAddBtn');
  await page.waitForTimeout(300);

  await page.click('button[data-tab="roster"]');
  await page.waitForTimeout(200);
  const nickInputsBeforeSync = page.locator('#rosterTable tbody tr td input[data-rename]');
  const nickValuesBeforeSync = await nickInputsBeforeSync.evaluateAll((els) => els.map((e) => e.value));
  const sonyIdx = nickValuesBeforeSync.indexOf('소니');
  const emailInputsAll = page.locator('#rosterTable tbody tr td input[data-editemail]');
  t('동기화 전에는 소니 이메일이 비어 있음', (await emailInputsAll.nth(sonyIdx).inputValue()) === '');

  await page.click('#syncEmailFromNotify');
  await page.waitForTimeout(400);
  t('이메일 채우기 완료 메시지', /명의 이메일을 채웠습니다/.test(await page.textContent('#syncEmailMsg')));
  const nickValuesAfterSync = await page.locator('#rosterTable tbody tr td input[data-rename]').evaluateAll(
    (els) => els.map((e) => e.value));
  const sonyIdxAfter = nickValuesAfterSync.indexOf('소니');
  t('[알림 메일] 목록의 이메일이 명단 관리 이메일 칸에 채워짐',
    (await page.locator('#rosterTable tbody tr td input[data-editemail]').nth(sonyIdxAfter).inputValue())
      === 'sony-sync@example.com');

  // ── 전체 보기: 전체 일정을 다 인증하고 나면 TXT 다운로드에 1일차~마지막 날 라벨과
  //    완주 축하 안내가 포함됨 (짧은(3일) 챌린지 컨텍스트에서 전 일정 인증) ──
  const finishCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await finishCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-2)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(0)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  const finishPage = await finishCtx.newPage();

  await finishPage.goto(BASE + '/admin.html');
  await finishPage.waitForTimeout(400);
  await finishPage.click('button[data-tab="roster"]');
  await finishPage.fill('#bulkNames', '완주자');
  await finishPage.click('#bulkAdd');
  await finishPage.waitForTimeout(300);

  await finishPage.goto(BASE + '/index.html');
  await finishPage.waitForTimeout(400);
  const finishDateCount = await finishPage.locator('#certifyDate option').count();
  t('짧은(3일) 챌린지 컨텍스트에 3일치 날짜 존재', finishDateCount === 3, finishDateCount);
  await finishPage.selectOption('#participant', { label: '완주자' });
  await finishPage.waitForTimeout(300);
  for (let i = 0; i < finishDateCount; i++) {
    await finishPage.selectOption('#certifyDate', { index: i });
    await finishPage.waitForTimeout(150);
    await finishPage.fill('#sentence', `${i + 1}일차 인상 깊은 문장`);
    await finishPage.fill('#reflection', `${i + 1}일차 느낀 점`);
    await submitAndClose(finishPage);
    await finishPage.waitForTimeout(300);
  }

  await finishPage.goto(BASE + '/feed-all.html');
  await finishPage.waitForTimeout(400);
  await finishPage.selectOption('#allFeedPerson', { label: '완주자' });
  await finishPage.waitForTimeout(300);
  t('전체 일정을 인증하면 그 사람 건수가 전체 일수와 같음',
    (await finishPage.textContent('#feedCount')) === '3건', await finishPage.textContent('#feedCount'));

  const [finishDl] = await Promise.all([
    finishPage.waitForEvent('download'),
    finishPage.click('#allFeedDownloadBtn')
  ]);
  const finishText = fs.readFileSync(await finishDl.path(), 'utf-8');
  t('완주 시 다운로드 텍스트에 1일차~3일차 라벨이 모두 포함됨',
    finishText.includes('1일차') && finishText.includes('2일차') && finishText.includes('3일차'),
    finishText.slice(0, 400));
  t('완주 시 다운로드 텍스트에 완주 축하 안내 포함',
    finishText.includes('전체 완주하셨습니다'), finishText.slice(0, 200));

  await finishCtx.close();

  // ── 나의 현황: 인증 / 미인증 / 면제 3가지가 모두 보이고, 면제는 미인증과 구분된다 ──
  const exemptCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await exemptCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-5)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(20)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  {
    // 5일 확정 중 1일 인증 / 2일 면제 / 2일 미인증
    const parts = [{ id: 'e0', nickname: '면제받은이', email: '', kakaoJoined: '',
      exemptDates: [shift(-4), shift(-3)], createdAt: shift(-5) + 'T00:00:00.000Z' }];
    const d = shift(-5);
    const subs = [{ id: 'es0', participantId: 'e0', nickname: '면제받은이', date: d,
      sentence: '문장', reflection: '느낀 점', upvotes: 0, upvotedBy: [],
      createdAt: `${d}T05:00:00.000Z`, updatedAt: `${d}T05:00:00.000Z` }];
    await exemptCtx.addInitScript(({ parts, subs }) => {
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify(subs));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts, subs });

    const ep = await exemptCtx.newPage();
    await ep.goto(BASE + '/index.html');
    await ep.waitForTimeout(600);
    await ep.fill('#participantSearch', '면제받은이');
    await ep.waitForTimeout(200);
    await ep.press('#participantSearch', 'Enter');
    await ep.waitForTimeout(600);

    // 참여자 화면에서 면제는 따로 세지 않고 '통과'로 본다(요청) — 면제 칸·범례는 숨기고, 인증 칸에 합쳐 센다
    t('면제 칸은 참여자 화면에서 숨김', await ep.isHidden('#stExempt'));
    t('면제는 미인증에 섞이지 않음(미인증 2)', (await ep.textContent('#stMissed')) === '2',
      await ep.textContent('#stMissed'));
    t('면제 2일은 통과로 인증 칸에 합쳐짐(1 + 2 = 3)', (await ep.textContent('#stVerified')) === '3',
      await ep.textContent('#stVerified'));
    t('인증률도 통과 기준(3 / 5 = 60%)', (await ep.textContent('#stRate')) === '60%', await ep.textContent('#stRate'));
    t('범례에 면제(P)는 없음', !(await ep.textContent('.legend')).includes('면제'), await ep.textContent('.legend'));
    const strip = await ep.locator('#myStrip .cell').allTextContents();
    t('스트립에 P가 찍히지 않고 통과(O)로 보임', !strip.includes('P') && strip.filter((c) => c === 'O').length === 3, strip.slice(0, 6));
    const entriesText = (await ep.textContent('#myEntries')).replace(/\s+/g, ' ');
    t('내 기록 목록에서 면제일은 "통과"로', (entriesText.match(/통과/g) || []).length === 2 && !entriesText.includes('면제'), entriesText);
  }
  await exemptCtx.close();

  // ── 알림 메일 탭: 표 머리글로 오름/내림 정렬, 긴 메일 목록은 접이식 ──
  const sortCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await sortCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-9)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(18)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  {
    const plan = [['성실이', 9], ['가나다', 5], ['하나둘', 3], ['마바사', 2]];
    const parts = plan.map(([n], i) => ({
      id: 'p' + i, nickname: n, email: `${'zyxw'[i]}${i}@ex.com`, kakaoJoined: '',
      createdAt: shift(-9) + 'T00:00:00.000Z',
    }));
    // 킥아웃 통보 대상 2명(킥아웃일이 서로 달라야 날짜 정렬을 확인할 수 있다)
    parts.push({ id: 'k0', nickname: '아웃하나', email: 'a0@ex.com', kakaoJoined: '',
      status: 'out', outDate: shift(-5), kickReason: 'kickout', createdAt: shift(-9) + 'T00:00:00.000Z' });
    parts.push({ id: 'k1', nickname: '아웃둘', email: 'a1@ex.com', kakaoJoined: '',
      status: 'out', outDate: shift(-2), kickReason: 'kickout', createdAt: shift(-9) + 'T00:00:00.000Z' });
    const subs = [];
    plan.forEach(([n, done], i) => {
      for (let d = 0; d < done; d++) {
        const date = shift(-9 + d);
        subs.push({
          id: `s${i}_${d}`, participantId: 'p' + i, nickname: n, date,
          sentence: '문장', reflection: '느낀 점', upvotes: 0, upvotedBy: [],
          createdAt: `${date}T05:00:00.000Z`, updatedAt: `${date}T05:00:00.000Z`,
        });
      }
    });
    const mails = [['하늘', 'sky@ex.com', 3], ['가람', 'garam@ex.com', 1], ['바다', 'sea@ex.com', 2]]
      .map(([n, e, i]) => ({ id: 'm' + i, name: n, email: e, createdAt: `2026-08-2${i}T10:00:00.000Z` }));
    await sortCtx.addInitScript(({ parts, subs, mails }) => {
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify(subs));
      localStorage.setItem(K + '.notifyEmails', JSON.stringify(mails));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts, subs, mails });

    const sp = await sortCtx.newPage();
    await sp.goto(BASE + '/admin.html');
    await sp.waitForTimeout(700);
    await sp.click('button[data-tab="notify"]');
    await sp.waitForTimeout(400);
    const colOf = (sel, n) => sp.locator(`${sel} tbody tr td:nth-child(${n})`).allTextContents();

    t('giftMissLimit이 없는 시즌에는 선물 대상자 섹션이 숨겨짐', !(await sp.isVisible('#giftSection')));
    t('등록된 메일 주소 목록은 접힌 채로 시작',
      !(await sp.locator('#notifyListFold').evaluate((el) => el.open)));
    await sp.click('#notifyListFold summary');
    await sp.waitForTimeout(200);

    t('메일 목록 기본은 이름 오름차순',
      JSON.stringify(await colOf('#notifyTable', 1)) === JSON.stringify(['가람', '바다', '하늘']),
      await colOf('#notifyTable', 1));
    await sp.click('#notifyTable th[data-sortkey="name"]');
    await sp.waitForTimeout(200);
    t('같은 머리글을 다시 누르면 내림차순',
      JSON.stringify(await colOf('#notifyTable', 1)) === JSON.stringify(['하늘', '바다', '가람']),
      await colOf('#notifyTable', 1));
    t('정렬 중인 머리글에 방향 표시(aria-sort)',
      (await sp.locator('#notifyTable th[data-sortkey="name"]').getAttribute('aria-sort')) === 'descending');
    await sp.click('#notifyTable th[data-sortkey="email"]');
    await sp.waitForTimeout(200);
    t('다른 열을 누르면 그 열 오름차순으로 시작',
      JSON.stringify(await colOf('#notifyTable', 2))
        === JSON.stringify(['garam@ex.com', 'sea@ex.com', 'sky@ex.com']),
      await colOf('#notifyTable', 2));

    t('미인증 경고는 기본이 미인증 많은 순',
      (await colOf('#missedWarnTable', 2))[0].startsWith('6'), await colOf('#missedWarnTable', 2));
    await sp.click('#missedWarnTable th[data-sortkey="missed"]');
    await sp.waitForTimeout(200);
    t('미인증 열을 누르면 적은 순으로 뒤집힘',
      (await colOf('#missedWarnTable', 2))[0].startsWith('4'), await colOf('#missedWarnTable', 2));

    const kickDates = await colOf('#kickoutNoticeTable', 2);
    t('킥아웃 통보는 기본이 최근 킥아웃 순', kickDates.length === 2, kickDates);
    await sp.click('#kickoutNoticeTable th[data-sortkey="outDate"]');
    await sp.waitForTimeout(200);
    t('킥아웃일 열을 누르면 순서가 뒤집힘',
      JSON.stringify(await colOf('#kickoutNoticeTable', 2)) === JSON.stringify(kickDates.slice().reverse()),
      await colOf('#kickoutNoticeTable', 2));
  }
  await sortCtx.close();

  // ── 운영진: 킥아웃 동결 / 명단 상태 필터 / 통보 메일 발송 기록 ──
  const adminCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await adminCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-9)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(18)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  {
    // 인증 일수: 성실이 9(미인증 0) / 위험이 5(4) / 대상이 3(6→동결) / 아웃이 0(킥아웃 처리됨)
    const plan = [['성실이', 9], ['위험이', 5], ['대상이', 3], ['아웃이', 0]];
    const parts = plan.map(([n], i) => ({
      id: 'p' + i, nickname: n, email: `${i}@ex.com`, kakaoJoined: '',
      createdAt: shift(-9) + 'T00:00:00.000Z',
    }));
    parts[3].status = 'out'; parts[3].outDate = shift(-4); parts[3].kickReason = 'kickout';
    const subs = [];
    plan.forEach(([n, done], i) => {
      for (let d = 0; d < done; d++) {
        const date = shift(-9 + d);
        subs.push({
          id: `s${i}_${d}`, participantId: 'p' + i, nickname: n, date,
          sentence: '문장', reflection: '느낀 점', upvotes: 0, upvotedBy: [],
          createdAt: `${date}T05:00:00.000Z`, updatedAt: `${date}T05:00:00.000Z`,
        });
      }
    });
    await adminCtx.addInitScript(({ parts, subs }) => {
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify(subs));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts, subs });

    const ap = await adminCtx.newPage();
    ap.on('dialog', (d) => d.accept());
    await ap.goto(BASE + '/admin.html');
    await ap.waitForTimeout(700);

    const mrows = await ap.locator('#matrix tbody tr').evaluateAll((trs) => trs.map((tr) => ({
      name: tr.querySelector('.name').textContent.replace(/\s+/g, ' ').trim(),
      missed: tr.children[1].textContent.trim(),
      cells: [...tr.querySelectorAll('.cell')].map((c) => c.textContent.trim()).join(''),
    })));
    const target = mrows.find((r) => r.name.startsWith('대상이'));
    t('킥아웃 기준에 닿으면 미인증이 더 쌓이지 않음', target.missed === '6', target);
    t('킥아웃 확정일 다음 날부터는 셀이 비어 있음(집계 정지)',
      /^OOOXXXXXX\.*$/.test(target.cells.replace(/·/g, '.')), target.cells);
    t('매트릭스에 집계가 멈춘 날짜를 적어 줌', target.name.includes('이후 집계 멈춤'), target.name);

    // 명단: 상태로 보기
    await ap.click('button[data-tab="roster"]');
    await ap.waitForTimeout(400);
    const rosterNames = () => ap.locator('#rosterTable tbody tr td:first-child input')
      .evaluateAll((els) => els.map((e) => e.value));
    t('명단이 심한 순(아웃 → 킥아웃 → 위험 → 참여중)으로 정렬됨',
      JSON.stringify(await rosterNames()) === JSON.stringify(['아웃이', '대상이', '위험이', '성실이']),
      await rosterNames());
    await ap.selectOption('#rosterStatusFilter', 'risk');
    await ap.waitForTimeout(300);
    t('위험만 보기', JSON.stringify(await rosterNames()) === JSON.stringify(['위험이']), await rosterNames());
    await ap.selectOption('#rosterStatusFilter', 'kickout');
    await ap.waitForTimeout(300);
    t('킥아웃 대상만 보기', JSON.stringify(await rosterNames()) === JSON.stringify(['대상이']), await rosterNames());
    await ap.selectOption('#rosterStatusFilter', 'out');
    await ap.waitForTimeout(300);
    t('아웃만 보기', JSON.stringify(await rosterNames()) === JSON.stringify(['아웃이']), await rosterNames());

    // 통보 메일 발송 기록
    await ap.click('button[data-tab="notify"]');
    await ap.waitForTimeout(500);
    t('보내기 전에는 미발송으로 표시',
      (await ap.textContent('#kickoutNoticeTable')).includes('미발송'));
    await ap.click('[data-kicksent]');
    await ap.waitForTimeout(600);
    const sentText = (await ap.textContent('#kickoutNoticeTable')).replace(/\s+/g, ' ');
    t('보냄 표시를 누르면 보낸 날짜가 기록됨', /보냄 · \d+\/\d+\(.\)/.test(sentText), sentText);
    await ap.click('[data-kickmail]');
    await ap.waitForTimeout(400);
    t('이미 보낸 사람은 메일 작성 시 경고',
      (await ap.textContent('#kickoutNoticeMsg')).includes('이미'),
      await ap.textContent('#kickoutNoticeMsg'));
    await ap.click('[data-kickunsent]');
    await ap.waitForTimeout(600);
    t('보냄 취소로 기록을 지울 수 있음',
      (await ap.textContent('#kickoutNoticeTable')).includes('미발송'));
  }
  await adminCtx.close();

  // ── 킥아웃 위험 인원: 이름만이 아니라 누적 미인증 횟수까지 ──
  const riskCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await riskCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-9)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(18)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  {
    // 확정된 날(어제까지) 9일 중 며칠을 인증했는지로 미인증 횟수를 만든다.
    const plan = [['성실이', 9], ['적게한이', 5], ['더적게', 3], ['거의안함', 2]];
    const parts = plan.map(([n], i) => ({
      id: 'p' + i, nickname: n, email: '', kakaoJoined: '', createdAt: shift(-9) + 'T00:00:00.000Z',
    }));
    const subs = [];
    plan.forEach(([n, done], i) => {
      for (let d = 0; d < done; d++) {
        const date = shift(-9 + d);
        subs.push({
          id: `s${i}_${d}`, participantId: 'p' + i, nickname: n, date,
          sentence: '문장', reflection: '느낀 점', upvotes: 0, upvotedBy: [],
          createdAt: `${date}T05:00:00.000Z`, updatedAt: `${date}T05:00:00.000Z`,
        });
      }
    });
    await riskCtx.addInitScript(({ parts, subs }) => {
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify(subs));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts, subs });

    const rp = await riskCtx.newPage();
    await rp.goto(BASE + '/index.html');
    await rp.waitForTimeout(600);
    await showOverall(rp);
    await rp.click('#ovRiskTile');
    await rp.waitForSelector('#ovDetail:not([hidden])');

    const chips = (await rp.locator('#ovDetail .ov-chip').allTextContents())
      .map((c) => c.replace(/\s+/g, ''));
    t('킥아웃 위험 명단에 누적 미인증 횟수가 함께 표시됨',
      chips.every((c) => /\d+회$/.test(c)) && chips.length > 0, chips);
    t('9일 다 인증한 사람은 위험 명단에 없음', !chips.some((c) => c.startsWith('성실이')), chips);
    t('누락이 많은 사람이 위로', chips[0].startsWith('거의안함'), chips);
    // 킥아웃이 확정되면 그 날에서 집계가 멈추므로 미인증은 기준(6회)을 넘지 않는다
    t('누락 횟수는 킥아웃 기준에서 멈춤(최대 6회)',
      chips.every((c) => Number(c.match(/(\d+)회$/)[1]) <= 6), chips);
    t('가장 많이 누락한 사람이 킥아웃 기준까지 찍힘', chips[0] === '거의안함6회', chips);
    t('킥아웃 대상(6회 이상)은 따로 표시됨',
      (await rp.locator('#ovDetail .ov-chip.out').count()) === 2,
      await rp.locator('#ovDetail .ov-chip.out').allTextContents());
    t('기준(위험 4회 / 킥아웃 6회)이 안내에 적혀 있음',
      (await rp.textContent('#ovDetail')).includes('4회 이상'));
  }
  await riskCtx.close();

  // ── 참여 아이디: 검색창 + 드롭다운을 한 칸으로 합친 콤보박스 ──
  const comboCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await comboCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-5)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(19)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  {
    const names = ['필로소피', '피리부는소년', '김보화', '이지예', '나간사람'];
    const parts = names.map((n, i) => ({
      id: 'p' + i, nickname: n, email: '', kakaoJoined: '',
      status: n === '나간사람' ? 'out' : 'active', createdAt: shift(-5) + 'T00:00:00.000Z',
    }));
    await comboCtx.addInitScript(({ parts }) => {
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify([]));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts });

    const cp = await comboCtx.newPage();
    await cp.goto(BASE + '/index.html');
    await cp.waitForTimeout(500);
    const listNames = () => cp.locator('#participantListbox .combo-option').allTextContents();

    t('검색창과 이름 선택이 한 칸으로 합쳐짐(별도 select는 화면에서 감춤)',
      (await cp.locator('#participantCombo #participantSearch').count()) === 1
      && (await cp.locator('#participant').evaluate((el) => el.classList.contains('sr-only'))));
    t('목록은 처음엔 닫혀 있음', await cp.locator('#participantListbox').isHidden());

    await cp.click('#participantToggle');
    await cp.waitForSelector('#participantListbox:not([hidden])');
    t('▾ 를 누르면 전체 명단이 열림', (await listNames()).length === 5, await listNames());
    t('아웃한 사람은 (아웃)으로 표시', (await listNames()).some((n) => n.includes('(아웃)')), await listNames());

    await cp.fill('#participantSearch', 'ㅍㄹ');
    await cp.waitForTimeout(200);
    t('초성으로 좁혀짐',
      JSON.stringify(await listNames()) === JSON.stringify(['피리부는소년', '필로소피']), await listNames());

    await cp.press('#participantSearch', 'Enter');
    await cp.waitForTimeout(400);
    t('Enter로 짚고 있던 사람이 선택됨', (await cp.inputValue('#participantSearch')) === '피리부는소년');
    t('선택되면 목록이 닫힘', await cp.locator('#participantListbox').isHidden());
    t('선택되면 나의 현황 카드가 열림', !(await cp.locator('#myCard').isHidden()));

    await cp.fill('#participantSearch', '피');
    await cp.waitForTimeout(200);
    await cp.press('#participantSearch', 'ArrowDown');
    await cp.press('#participantSearch', 'Enter');
    await cp.waitForTimeout(400);
    t('방향키로 다음 사람을 짚어 고를 수 있음', (await cp.inputValue('#participantSearch')) === '필로소피');

    // 이름을 다 쳐도 목록이 제멋대로 닫히지 않고, Enter로 확정할 때 '선택 완료'가 뜬다.
    await cp.fill('#participantSearch', '');
    await cp.waitForTimeout(150);
    await cp.type('#participantSearch', '김보화', { delay: 20 });
    await cp.waitForTimeout(300);
    t('이름을 다 쳐도 목록이 열려 있음(자동으로 닫히지 않음)',
      !(await cp.locator('#participantListbox').isHidden()));
    t('정확히 친 이름이 짚어져 있음',
      (await cp.locator('#participantListbox .combo-option.active').textContent()) === '김보화');
    t('확정 전에는 선택 완료 표시가 없음', await cp.locator('#participantPicked').isHidden());
    await cp.press('#participantSearch', 'Enter');
    await cp.waitForTimeout(400);
    t('Enter로 확정되면 선택 완료 표시가 나타남',
      (await cp.textContent('#participantPicked')).includes('김보화')
      && (await cp.locator('#participant').inputValue()) === 'p2');
    t('확정되면 입력칸에 선택됨 표시가 붙음',
      await cp.locator('#participantCombo').evaluate((el) => el.classList.contains('picked')));
    await cp.fill('#participantSearch', '김');
    await cp.waitForTimeout(200);
    t('다시 입력을 시작하면 선택 완료 표시가 사라짐', await cp.locator('#participantPicked').isHidden());

    await cp.fill('#participantSearch', '이지');
    await cp.waitForTimeout(200);
    await cp.click('#participantListbox .combo-option');
    await cp.waitForTimeout(400);
    t('목록을 눌러서도 고를 수 있음', (await cp.inputValue('#participantSearch')) === '이지예');
    t('클릭으로 골라도 선택 완료 표시가 뜸',
      (await cp.textContent('#participantPicked')).includes('이지예'));

    await cp.fill('#participantSearch', 'zzz');
    await cp.waitForTimeout(200);
    t('맞는 이름이 없으면 안내 문구',
      (await cp.textContent('#participantListbox')).includes('검색 결과가 없습니다'));
    await cp.press('#participantSearch', 'Escape');
    await cp.waitForTimeout(150);
    t('Esc로 목록을 닫을 수 있음', await cp.locator('#participantListbox').isHidden());
  }
  await comboCtx.close();

  // ── 전체 진행현황: 전일(어제 24시 마감 확정) 기준 인증률·완료 인원 ──
  const prevCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await prevCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-5)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(19)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  {
    const yest = shift(-1);
    const onTime = `${yest}T10:00:00.000Z`;          // 어제 마감(15:00Z) 전 → 인증(O)
    const tooLate = `${shift(0)}T02:00:00.000Z`;     // 어제 마감 후 → 지각이라 미인증(X)
    // 어제: 정시 3명 / 지각 1명 / 미제출 2명(마루·오늘만) → 완료 3명, 인증률 3÷6 = 50%
    const parts = ['가온', '나린', '다솜', '라온', '마루', '오늘만'].map((n, i) => ({
      id: 'p' + i, nickname: n, email: '', kakaoJoined: '', createdAt: shift(-5) + 'T00:00:00.000Z',
    }));
    const mk = (i, date, createdAt) => ({
      id: `s${i}_${date}`, participantId: 'p' + i, nickname: parts[i].nickname, date,
      sentence: '문장', reflection: '느낀 점', upvotes: 0, upvotedBy: [], createdAt, updatedAt: createdAt,
    });
    const subs = [mk(0, yest, onTime), mk(1, yest, onTime), mk(2, yest, onTime), mk(3, yest, tooLate)];
    // '마루'(p4)는 어제 미제출. '오늘만'(p5)은 오늘만 인증 — 전일 집계에 섞이면 안 된다.
    subs.push(mk(5, today, `${today}T01:00:00.000Z`));
    await prevCtx.addInitScript(({ parts, subs }) => {
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify(subs));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts, subs });

    const prevPage = await prevCtx.newPage();
    await prevPage.goto(BASE + '/index.html');
    await prevPage.waitForTimeout(500);

    t('전일 누락·지각 인원 = 지각 1명 + 미제출 2명 = 3명',
      (await prevPage.textContent('#ovPrevMiss')) === '3', await prevPage.textContent('#ovPrevMiss'));
    t('전일 인증률 = 3÷6 = 50% (지각·미제출은 모두 분모에 포함)',
      (await prevPage.textContent('#ovPrevRate')) === '50%', await prevPage.textContent('#ovPrevRate'));
    t('안내 문구에 기준 날짜(어제)가 표시됨',
      (await prevPage.textContent('#ovPrevDateLabel')) === `${Number(yest.slice(5, 7))}/${Number(yest.slice(8, 10))}(${'일월화수목금토'[new Date(yest + 'T00:00:00Z').getUTCDay()]})`,
      await prevPage.textContent('#ovPrevDateLabel'));

    await showOverall(prevPage);
    await prevPage.click('#ovPrevMissTile');
    await prevPage.waitForSelector('#ovDetail:not([hidden])');
    const prevNames = await prevPage.textContent('#ovDetail');
    t('어제 정시 인증자는 누락·지각 명단에 없음',
      !prevNames.includes('가온') && !prevNames.includes('나린') && !prevNames.includes('다솜'), prevNames);
    t('어제 지각 제출자가 지각으로 표시', /지각 1명[^\n]*라온/.test(prevNames.replace(/\s+/g, ' ')), prevNames);
    t('어제 미제출자가 미제출로 표시', /미제출 2명[^\n]*마루/.test(prevNames.replace(/\s+/g, ' ')), prevNames);
    t('오늘만 인증한 사람도 어제는 미제출로 잡힘', prevNames.includes('오늘만'), prevNames);
  }
  await prevCtx.close();

  // ── 명예의 전당: 전일(어제) 인증글을 추천(👍) 많은 순으로 1~10위 ──
  // 추천은 한 브라우저당 1표만 누를 수 있어 UI로는 득표차를 만들 수 없으므로 저장소를 직접 심는다.
  const fameCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await fameCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-5)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(19)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  {
    const yest = shift(-1);
    const onTime = `${yest}T10:00:00.000Z`;      // 어제 마감(15:00Z) 전
    const tooLate = `${today}T02:00:00.000Z`;    // 어제 마감 후 → 지각
    // 어제 12명(11표~0표) + 지각 1명(몰표) + 오늘 1명(몰표)
    const rows = [
      ['일번', 11], ['이번', 10], ['삼번', 9], ['사번', 8], ['오번', 7],
      ['육번', 6], ['칠번', 5], ['팔번', 4], ['구번', 3], ['십번', 2],
      ['십일번', 1], ['영표', 0],
    ];
    const parts = rows.map(([n], i) => ({ id: 'p' + i, nickname: n, email: '', kakaoJoined: '', createdAt: shift(-5) + 'T00:00:00.000Z' }));
    const subs = rows.map(([n, v], i) => ({
      id: 's' + i, participantId: 'p' + i, nickname: n, date: yest,
      sentence: `${n}의 어제 인상 깊은 내용`, reflection: `${n}의 어제 느낀 점`,
      upvotes: v, upvotedBy: [], createdAt: onTime, updatedAt: onTime,
    }));
    parts.push({ id: 'pL', nickname: '지각왕', email: '', kakaoJoined: '', createdAt: shift(-5) + 'T00:00:00.000Z' });
    subs.push({ id: 'sL', participantId: 'pL', nickname: '지각왕', date: yest,
      sentence: '지각 문장', reflection: '지각 느낀 점', upvotes: 99, upvotedBy: [],
      createdAt: tooLate, updatedAt: tooLate });
    // 그저께 순위(일자별 보기 확인용) — 일번이 그날은 2표로 1등
    subs.push({ id: 'sD2', participantId: 'p0', nickname: '일번', date: shift(-2),
      sentence: '일번의 그저께 인상 깊은 내용', reflection: '일번의 그저께 느낀 점', upvotes: 2, upvotedBy: [],
      createdAt: `${shift(-2)}T10:00:00.000Z`, updatedAt: `${shift(-2)}T10:00:00.000Z` });
    parts.push({ id: 'pT', nickname: '오늘왕', email: '', kakaoJoined: '', createdAt: shift(-5) + 'T00:00:00.000Z' });
    subs.push({ id: 'sT', participantId: 'pT', nickname: '오늘왕', date: today,
      sentence: '오늘 문장', reflection: '오늘 느낀 점', upvotes: 98, upvotedBy: [],
      createdAt: `${today}T01:00:00.000Z`, updatedAt: `${today}T01:00:00.000Z` });

    await fameCtx.addInitScript(({ parts, subs }) => {
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify(subs));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts, subs });

    const famePage = await fameCtx.newPage();
    await famePage.goto(BASE + '/index.html');
    await famePage.waitForSelector('#hallOfFameList [data-fame]');

    const names = await famePage.locator('#hallOfFameList .who').allTextContents();
    t('명예의 전당은 5위까지 보임', names.length === 5, names.length);
    t('명예의 전당이 전일 추천 많은 순서대로 줄 세워짐',
      JSON.stringify(names) === JSON.stringify(['일번', '이번', '삼번', '사번', '오번']), names);
    t('6위 이하는 잘림', !names.includes('육번') && !names.includes('십일번'), names);
    t('추천 0표인 사람은 순위에 오르지 않음', !names.includes('영표'), names);
    t('어제 지각 제출은 몰표를 받아도 명예의 전당에서 제외', !names.includes('지각왕'), names);
    t('오늘 글은 전일 순위에 섞이지 않음', !names.includes('오늘왕'), names);

    const cnts = await famePage.locator('#hallOfFameList .cnt').allTextContents();
    t('순위 옆에 실제 추천 수가 함께 표시됨',
      cnts[0].replace(/\s/g, '') === '1등·11' && cnts[1].replace(/\s/g, '') === '2등·10', cnts);
    t('추천 수 옆 엄지척이 이모지가 아니라 선 아이콘',
      (await famePage.locator('#hallOfFameList .cnt svg.ico').count()) === 5);
    t('등수가 1등부터 순서대로 매겨짐', cnts[0].startsWith('1등') && cnts[4].startsWith('5등'), cnts);
    // 날짜는 박아 넣은 값이 아니라 '어제'를 그때그때 계산해서 넣는다 — 매일 저절로 넘어간다.
    const expectDate = `${Number(yest.slice(5, 7))}/${Number(yest.slice(8, 10))}`
      + `(${'일월화수목금토'[new Date(yest + 'T00:00:00Z').getUTCDay()]})에`;
    t('안내 문구의 기준 날짜가 어제로 자동 계산됨',
      (await famePage.textContent('#fameDateLabel')) === expectDate,
      await famePage.textContent('#fameDateLabel'));
    t('안내 문구 워딩',
      (await famePage.textContent('.fame-card .hint')).replace(/\s+/g, ' ').trim()
      === `${expectDate} 올라온 인증글 중 추천을 많이 받은 분들입니다. 이름을 클릭하면 그 사람의 인상 깊은 내용과 느낀 점을 볼 수 있습니다. 오늘 순위는 인증 피드에서 확인해주세요.`,
      await famePage.textContent('.fame-card .hint'));

    await famePage.click('#hallOfFameList [data-fame="삼번"]');
    await famePage.waitForSelector('#fameDetail');
    const fameText = await famePage.textContent('#fameDetail');
    // 펼친 기록은 목록 맨 아래가 아니라 '삼번' 줄 바로 아래(같은 li 안)에 들어가야 한다
    t('펼친 기록이 클릭한 이름 바로 아래에 들어감',
      await famePage.locator('#hallOfFameList li', { has: famePage.locator('[data-fame="삼번"]') })
        .locator('#fameDetail').count() === 1);
    const openIdx = (await famePage.locator('#hallOfFameList .who').allTextContents()).indexOf('삼번');
    t('펼쳐도 순위 목록의 이름 순서는 그대로', openIdx === 2, openIdx);
    t('이름을 누르면 인상 깊은 내용이 펼쳐짐', fameText.includes('삼번의 어제 인상 깊은 내용'), fameText);
    t('이름을 누르면 느낀 점도 함께 펼쳐짐', fameText.includes('삼번의 어제 느낀 점'), fameText);
    t('펼친 내용에 항목 라벨이 붙음',
      fameText.includes('인상 깊은 내용') && fameText.includes('느낀 점'), fameText);
    await famePage.click('#hallOfFameList [data-fame="삼번"]');
    await famePage.waitForTimeout(150);
    t('다시 누르면 접힘', (await famePage.locator('#fameDetail').count()) === 0);

    // ── 명예의 전당: 일자별로 넘겨 보기 ──
    t('명예의 전당 날짜 이동이 보이고 기본은 어제',
      await famePage.isVisible('#fameDateNav') && (await famePage.textContent('#fameNavLabel')).includes('어제'),
      await famePage.textContent('#fameNavLabel'));
    t('어제가 가장 최근이라 다음(▶)은 비활성', await famePage.isDisabled('#fameNextDate'));
    await famePage.click('#famePrevDate');
    await famePage.waitForTimeout(250);
    const prevNames = await famePage.locator('#hallOfFameList .who').allTextContents();
    t('◀ 누르면 그저께 순위로 바뀜', JSON.stringify(prevNames) === JSON.stringify(['일번']), prevNames);
    t('지난 날짜에서는 "전일" 대신 "Top 5"', (await famePage.textContent('#fameTag')).trim() === 'Top 5');
    await famePage.click('#hallOfFameList [data-fame="일번"]');
    await famePage.waitForSelector('#fameDetail');
    t('지난 날짜 순위에서도 이름을 누르면 그날 쓴 글이 펼쳐짐',
      (await famePage.textContent('#fameDetail')).includes('일번의 그저께 느낀 점'));
    await famePage.click('#fameNextDate');
    await famePage.waitForTimeout(250);
    t('▶ 누르면 다시 어제 순위', (await famePage.locator('#hallOfFameList .who').count()) === 5
      && (await famePage.textContent('#fameTag')).trim() === '전일 Top 5');
  }
  await fameCtx.close();

  // ── 운영진: 미인증 경고 메일 (자동 발송 없이, 작성 후 복사해서 직접 보냄) ──
  const warnCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await warnCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-4)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(19)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  const warnPage = await warnCtx.newPage();

  await warnPage.goto(BASE + '/admin.html');
  await warnPage.waitForTimeout(400);
  await warnPage.click('button[data-tab="roster"]');
  await warnPage.fill('#bulkNames', '미인증자\n등록만됨');
  await warnPage.click('#bulkAdd');
  await warnPage.waitForTimeout(300);
  // 둘 다 아무 것도 제출하지 않은 채로 두면 지난 며칠이 모두 미인증(X)으로 쌓인다.

  await warnPage.click('button[data-tab="notify"]');
  await warnPage.waitForTimeout(200);
  await warnPage.fill('#notifyEmailInput', '미인증자, warntest@example.com');
  await warnPage.click('#notifyAddBtn');
  await warnPage.waitForTimeout(300);

  t('미인증 경고 메일 목록에 미인증자가 표시됨',
    (await warnPage.locator('#missedWarnTable').textContent()).includes('미인증자'));
  const warnRow = warnPage.locator('#missedWarnTable tbody tr', { hasText: '미인증자' });
  t('미인증 횟수가 N/6(킥아웃 기준) 형식으로 표시됨',
    /\d+\/6/.test(await warnRow.textContent()), await warnRow.textContent());
  t('참여자 이메일이 없으면 알림 메일 목록에서 대신 찾아 표시됨',
    (await warnRow.textContent()).includes('warntest@example.com'));

  const unregRow = warnPage.locator('#missedWarnTable tbody tr', { hasText: '등록만됨' });
  t('이메일을 어디서도 못 찾으면 안내 문구가 뜨고 작성 버튼이 없음',
    (await unregRow.textContent()).includes('이메일 없음')
    && (await unregRow.locator('[data-warnmail]').count()) === 0);

  await warnRow.locator('[data-warnmail]').click();
  await warnPage.waitForTimeout(200);
  t('메일 작성 클릭 시 작성창이 해당 사람으로 채워짐',
    (await warnPage.textContent('#customMailTarget')).includes('warntest@example.com'));
  t('제목에 현재 미인증 횟수가 자동으로 채워짐',
    /현재 \d+회 미인증/.test(await warnPage.inputValue('#customMailSubject')),
    await warnPage.inputValue('#customMailSubject'));
  t('본문에 킥아웃 기준(6회) 안내가 채워짐', (await warnPage.inputValue('#customMailBody')).includes('6회'));

  // 자동 발송 없이 복사해서 직접 보내는 방식 — 클립보드 복사 동작을 확인한다.
  await warnPage.evaluate(() => {
    window.__copiedWarnText = null;
    navigator.clipboard.writeText = (text) => { window.__copiedWarnText = text; return Promise.resolve(); };
  });
  await warnPage.click('#customMailCopyBtn');
  await warnPage.waitForTimeout(200);
  const copiedWarnText = await warnPage.evaluate(() => window.__copiedWarnText);
  t('미인증 경고 메일도 복사하기로 클립보드에 담김',
    !!copiedWarnText && copiedWarnText.includes('6회') && copiedWarnText.includes('미인증'), copiedWarnText);

  await warnCtx.close();

  // ── 운영진: 킥아웃 처리 → 그 이름으로 인증 차단 + 킥아웃 통보 메일 ──
  const koCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await koCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    // 10일 전 시작으로 잡아서, 제출 기록 없이도 자연히 킥아웃 기준(6회)을 넘기게 한다.
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-10)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(19)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  const koPage = await koCtx.newPage();
  koPage.on('dialog', (d) => d.accept());

  await koPage.goto(BASE + '/admin.html');
  await koPage.waitForTimeout(400);
  await koPage.click('button[data-tab="roster"]');
  await koPage.fill('#bulkNames', '킥대상');
  await koPage.click('#bulkAdd');
  await koPage.waitForTimeout(300);

  // 명단 표의 이름 칸은 <input value="..."> 라서 hasText(텍스트 콘텐츠 기준)로는 못 찾는다 —
  // 이 컨텍스트에는 참가자를 한 명만 등록했으니 첫 행을 그대로 쓴다.
  const koRow = koPage.locator('#rosterTable tbody tr').first();
  t('제출 없이 10일 지나면 저절로 킥아웃 대상(6회 이상)이 됨',
    (await koRow.textContent()).includes('킥아웃 대상'), await koRow.textContent());
  t('킥아웃 대상자 행에는 "킥아웃 처리" 버튼이 뜸', (await koRow.locator('[data-kickout]').count()) === 1);
  t('아직 처리 전이라 일반 "아웃 처리" 버튼은 없음', (await koRow.locator('[data-toggle]').count()) === 0);

  // 이메일을 먼저 등록해 둬야 아래 킥아웃 통보 메일에서 대상으로 잡힌다
  await koRow.locator('input[data-editemail]').fill('kicktest@example.com');
  await koRow.locator('input[data-editemail]').dispatchEvent('change');
  await koPage.waitForTimeout(300);

  // 전화번호도 등록해 둬야 "문자도 함께 보내기" 버튼이 나타난다
  await koRow.locator('input[data-editphone]').fill('010-1234-5678');
  await koRow.locator('input[data-editphone]').dispatchEvent('change');
  await koPage.waitForTimeout(300);

  await koRow.locator('[data-kickout]').click(); // confirm()은 위에서 자동 수락
  await koPage.waitForTimeout(300);

  const koRow2 = koPage.locator('#rosterTable tbody tr').first();
  t('킥아웃 처리 후에는 "킥아웃" 배지로 구분됨(일반 "아웃"이 아니라)',
    (await koRow2.locator('.tag', { hasText: '킥아웃' }).textContent()) === '킥아웃',
    await koRow2.textContent());
  t('킥아웃 처리 후 버튼은 "복귀"로 바뀜', (await koRow2.locator('[data-toggle]', { hasText: '복귀' }).count()) === 1);

  await koPage.click('button[data-tab="notify"]');
  await koPage.waitForTimeout(200);
  const kickNoticeRow = koPage.locator('#kickoutNoticeTable tbody tr', { hasText: '킥대상' });
  t('킥아웃 통보 메일 목록에 방금 처리한 사람이 표시됨', await kickNoticeRow.count() === 1);
  t('킥아웃 통보 메일 목록에 등록한 이메일이 표시됨',
    (await kickNoticeRow.textContent()).includes('kicktest@example.com'));

  await kickNoticeRow.locator('[data-kickmail]').click();
  await koPage.waitForTimeout(200);
  t('메일 작성 클릭 시 작성창이 해당 사람으로 채워짐',
    (await koPage.textContent('#customMailTarget')).includes('kicktest@example.com'));
  t('킥아웃 통보 메일 제목에 "참여 종료 안내"가 들어감',
    (await koPage.inputValue('#customMailSubject')).includes('참여 종료 안내'),
    await koPage.inputValue('#customMailSubject'));
  const kickBody = await koPage.inputValue('#customMailBody');
  t('본문에 이름과 킥아웃 기준(6회) 안내가 채워짐',
    kickBody.includes('킥대상') && kickBody.includes('6회'), kickBody);
  t('본문에 다음 챌린지 재신청 안내가 채워짐', kickBody.includes('다음 챌린지'), kickBody);
  t('본문에 발신 서명이 채워짐', kickBody.includes('퍼스널메이커스 드림'), kickBody);

  // 전화번호가 있는 대상이라 "문자도 함께 보내기" 버튼이 나타나야 한다(자동 발송 없이, 실제로 즉시 보냄)
  t('전화번호가 있는 대상이면 문자도 함께 보내기 버튼이 보임', await koPage.isVisible('#customMailSmsBtn'));

  const smsCall = await koPage.evaluate(() => {
    window.confirm = () => true; // 발송 전 확인창은 항상 수락
    return new Promise((resolve) => {
      window.fetch = (url, opts) => {
        resolve({ url, body: JSON.parse(opts.body) });
        return Promise.resolve({ ok: true, json: async () => ({ sent: true }) });
      };
      document.getElementById('customMailSmsBtn').click();
    });
  });
  t('문자도 함께 보내기 클릭 시 send-sms 함수를 호출함', smsCall.url === '/.netlify/functions/send-sms', smsCall.url);
  t('문자 발송 요청에 전화번호·제목·본문이 담김',
    smsCall.body.to === '010-1234-5678' && smsCall.body.subject.includes('참여 종료 안내') && smsCall.body.text.includes('6회'),
    smsCall.body);
  await koPage.waitForTimeout(200);
  t('문자 발송 성공 메시지 표시', /문자를 보냈습니다/.test(await koPage.textContent('#customMailMsg')));

  // 실패 응답이 오면 실패 메시지를 보여 준다
  await koPage.evaluate(() => {
    window.fetch = () => Promise.resolve({ ok: false, status: 403, json: async () => ({ error: '등록된 참여자 전화번호로만 보낼 수 있습니다.' }) });
  });
  await koPage.click('#customMailSmsBtn');
  await koPage.waitForTimeout(200);
  t('문자 발송 실패 시 안내 메시지 표시',
    (await koPage.textContent('#customMailMsg')).includes('등록된 참여자 전화번호로만 보낼 수 있습니다'),
    await koPage.textContent('#customMailMsg'));

  await koPage.evaluate(() => {
    window.__copiedKickText = null;
    navigator.clipboard.writeText = (text) => { window.__copiedKickText = text; return Promise.resolve(); };
  });
  await koPage.click('#customMailCopyBtn');
  await koPage.waitForTimeout(200);
  const copiedKickText = await koPage.evaluate(() => window.__copiedKickText);
  t('킥아웃 통보 메일도 복사하기로 클립보드에 담김',
    !!copiedKickText && copiedKickText.includes('6회'), copiedKickText);

  // ── 킥아웃 통보 메일 문구 편집(저장 → 다음부터 그 문구로 채워짐 → 기본값으로 되돌리기) ──
  t('편집창에 기본 문구가 자리표시자({{이름}} 등)와 함께 채워짐',
    (await koPage.inputValue('#kickoutTemplateBody')).includes('{{이름}}'),
    await koPage.inputValue('#kickoutTemplateBody'));
  t('아직 저장 전이라 기본 문구 사용 중이라는 안내', /기본 문구/.test(await koPage.textContent('#kickoutTemplateStatus')));

  await koPage.fill('#kickoutTemplateSubject', '[커스텀] {{이름}}님 안내');
  await koPage.fill('#kickoutTemplateBody', '{{이름}}님, 커스텀 문구입니다. 기준: {{킥아웃기준}}회.');
  await koPage.click('#kickoutTemplateSave');
  await koPage.waitForTimeout(300);
  t('저장 완료 메시지 표시', /저장했습니다/.test(await koPage.textContent('#kickoutTemplateMsg')));
  t('저장 후에는 저장된 문구 사용 중이라는 안내로 바뀜',
    /저장된 문구 사용 중/.test(await koPage.textContent('#kickoutTemplateStatus')));

  // 새로 [메일 작성]을 누르면 저장한 문구가 참여자 이름·킥아웃 기준으로 치환되어 채워져야 한다
  await kickNoticeRow.locator('[data-kickmail]').click();
  await koPage.waitForTimeout(200);
  t('저장한 제목 문구가 이름 치환되어 채워짐',
    (await koPage.inputValue('#customMailSubject')) === '[커스텀] 킥대상님 안내',
    await koPage.inputValue('#customMailSubject'));
  t('저장한 본문 문구가 이름·킥아웃 기준 모두 치환되어 채워짐',
    (await koPage.inputValue('#customMailBody')) === '킥대상님, 커스텀 문구입니다. 기준: 6회.',
    await koPage.inputValue('#customMailBody'));

  await koPage.click('#kickoutTemplateReset');
  await koPage.waitForTimeout(300);
  t('기본값으로 되돌리기 완료 메시지 표시', /되돌렸습니다/.test(await koPage.textContent('#kickoutTemplateMsg')));
  t('되돌린 후에는 다시 기본 문구 사용 중 안내', /기본 문구/.test(await koPage.textContent('#kickoutTemplateStatus')));
  t('되돌린 후 편집창도 기본 문구로 돌아옴',
    (await koPage.inputValue('#kickoutTemplateBody')).includes('{{이름}}')
    && !(await koPage.inputValue('#kickoutTemplateBody')).includes('커스텀'),
    await koPage.inputValue('#kickoutTemplateBody'));

  // ── 미인증 5회 자동 경고 메일 문구 편집(실제 발송은 Netlify 예약 함수가 함 — 여기선 문구만 관리) ──
  t('자동 경고 기준 횟수(5)가 안내에 표시됨', (await koPage.textContent('#autoWarnN')) === '5');
  t('아직 자동 발송 실행 전이라는 안내 표시',
    /아직 자동 발송이 실행된 적 없습니다/.test(await koPage.textContent('#missed5LastRun')));
  const missed5DefaultBody = await koPage.inputValue('#missed5TemplateBody');
  t('편집창에 기본 문구가 자리표시자와 함께 채워짐',
    ['{{이름}}', '{{자동경고기준}}', '{{킥아웃기준}}', '{{앱주소}}'].every((ph) => missed5DefaultBody.includes(ph)),
    missed5DefaultBody);
  t('아직 저장 전이라 기본 문구 사용 중이라는 안내', /기본 문구/.test(await koPage.textContent('#missed5TemplateStatus')));

  await koPage.fill('#missed5TemplateSubject', '[커스텀 경고] {{이름}}님');
  await koPage.fill('#missed5TemplateBody', '{{이름}}님, 자동경고기준 {{자동경고기준}}회 · 킥아웃기준 {{킥아웃기준}}회 · {{앱주소}}');
  await koPage.click('#missed5TemplateSave');
  await koPage.waitForTimeout(300);
  t('저장 완료 메시지 표시', /저장했습니다/.test(await koPage.textContent('#missed5TemplateMsg')));
  t('저장 후에는 저장된 문구 사용 중이라는 안내로 바뀜',
    /저장된 문구 사용 중/.test(await koPage.textContent('#missed5TemplateStatus')));

  // 새로고침해도(다른 탭 이동 후 복귀) 저장한 문구가 유지되는지 확인
  await koPage.click('button[data-tab="roster"]');
  await koPage.waitForTimeout(150);
  await koPage.click('button[data-tab="notify"]');
  await koPage.waitForTimeout(200);
  t('탭을 이동했다 돌아와도 저장한 문구가 유지됨',
    (await koPage.inputValue('#missed5TemplateSubject')) === '[커스텀 경고] {{이름}}님',
    await koPage.inputValue('#missed5TemplateSubject'));

  await koPage.click('#missed5TemplateReset');
  await koPage.waitForTimeout(300);
  t('기본값으로 되돌리기 완료 메시지 표시', /되돌렸습니다/.test(await koPage.textContent('#missed5TemplateMsg')));
  t('되돌린 후에는 다시 기본 문구 사용 중 안내', /기본 문구/.test(await koPage.textContent('#missed5TemplateStatus')));
  t('되돌린 후 편집창도 기본 문구로 돌아옴',
    (await koPage.inputValue('#missed5TemplateBody')).includes('{{이름}}')
    && !(await koPage.inputValue('#missed5TemplateBody')).includes('자동경고기준 {{자동경고기준}}회 · 킥아웃기준'),
    await koPage.inputValue('#missed5TemplateBody'));

  // 킥아웃된 이름으로는 인증 화면에서도 더 이상 제출할 수 없어야 한다
  await koPage.goto(BASE + '/index.html');
  await koPage.waitForTimeout(400);
  await koPage.click('#participantToggle');
  await koPage.waitForSelector('#participantListbox:not([hidden])');
  const koNames = await koPage.locator('#participantListbox .combo-option').allTextContents();
  t('인증 화면 이름 목록에 (킥아웃) 표시가 붙음', koNames.some((n) => n.includes('킥대상') && n.includes('(킥아웃)')), koNames);
  await koPage.locator('#participantListbox .combo-option', { hasText: '킥대상' }).click();
  await koPage.waitForTimeout(200);
  t('킥아웃된 이름을 고르면 인증 버튼이 잠김', await koPage.isDisabled('#submitBtn'));
  t('킥아웃된 이름을 고르면 안내 문구가 뜸',
    (await koPage.textContent('#formMsg')).includes('참여가 종료된'));

  // 버튼 잠금을 우회해도(예: 확장프로그램 등) 실제 저장 단계에서 한 번 더 막혀야 한다
  await koPage.evaluate(() => { document.getElementById('submitBtn').disabled = false; });
  await koPage.fill('#sentence', '테스트 문장');
  await koPage.fill('#reflection', '테스트 느낀 점');
  await submitAndClose(koPage);
  await koPage.waitForTimeout(300);
  t('버튼을 강제로 풀어도 제출 시점에 다시 막힘',
    (await koPage.textContent('#formMsg')).includes('참여가 종료된'));

  await koCtx.close();

  // ── 미인증 5회 자동 경고 메일: "지금 이미 5회인 사람" 자동 발송에서 제외하기 ──
  const m5Ctx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await m5Ctx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-9)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(18)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  {
    // 확정된 날(어제까지) 9일 중 며칠을 인증했는지로 미인증 횟수를 정확히 맞춘다(9 - done = missed).
    const plan = [
      ['오회대상', 4, {}],                                      // missed=5, 활성, 미경고 → 목록에 뜨고 제외 가능해야 함
      ['삼회대상', 6, {}],                                      // missed=3 → 목록에 안 뜸
      ['이미경고완료', 4, { warned5At: '2026-01-01' }],          // missed=5지만 이미 경고 → 목록에 안 뜸
      ['아웃된사람', 4, { status: 'out', outDate: shift(18) }]   // missed=5지만 아웃 → 목록에 안 뜸
    ];
    const parts = plan.map(([n, , extra], i) => Object.assign({
      id: 'p' + i, nickname: n, email: '', kakaoJoined: '', createdAt: shift(-9) + 'T00:00:00.000Z'
    }, extra));
    const subs = [];
    plan.forEach(([n, done], i) => {
      for (let d = 0; d < done; d++) {
        const date = shift(-9 + d);
        subs.push({
          id: `s${i}_${d}`, participantId: 'p' + i, nickname: n, date,
          sentence: '문장', reflection: '느낀 점', upvotes: 0, upvotedBy: [],
          createdAt: `${date}T05:00:00.000Z`, updatedAt: `${date}T05:00:00.000Z`
        });
      }
    });
    await m5Ctx.addInitScript(({ parts, subs }) => {
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify(subs));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts, subs });
  }
  const m5Page = await m5Ctx.newPage();
  m5Page.on('dialog', (d) => d.accept());

  await m5Page.goto(BASE + '/admin.html');
  await m5Page.waitForTimeout(400);
  await m5Page.click('button[data-tab="notify"]');
  await m5Page.waitForTimeout(300);

  const m5TableText = await m5Page.textContent('#missed5CurrentTable');
  t('지금 정확히 5회인 사람만 "자동 발송 제외" 목록에 뜸', m5TableText.includes('오회대상'), m5TableText);
  t('3회인 사람은 목록에 안 뜸', !m5TableText.includes('삼회대상'), m5TableText);
  t('이미 경고 보낸 사람은(같은 5회여도) 목록에 안 뜸', !m5TableText.includes('이미경고완료'), m5TableText);
  t('아웃된 사람은(같은 5회여도) 목록에 안 뜸', !m5TableText.includes('아웃된사람'), m5TableText);
  t('제외 대상이 있으면 버튼이 보임', await m5Page.isVisible('#missed5CurrentExcludeBtn'));

  await m5Page.click('#missed5CurrentExcludeBtn'); // confirm()은 위에서 자동 수락
  await m5Page.waitForTimeout(400);

  t('제외 처리 완료 메시지 표시', /제외했습니다/.test(await m5Page.textContent('#missed5CurrentMsg')));
  t('처리 후에는 목록에서 사라짐(다음부턴 새로 5회 되는 사람만)',
    (await m5Page.textContent('#missed5CurrentTable')).includes('지금 정확히 5회인 사람이 없습니다'));
  t('처리 후에는 버튼도 다시 숨겨짐', !(await m5Page.isVisible('#missed5CurrentExcludeBtn')));

  await m5Ctx.close();

  // ── 🎁 선물 대상자: giftMissLimit 미만으로 놓친 사람만, 아웃은 빼고 ──
  // 시즌0에는 giftMissLimit이 없으니(위 sortCtx에서 섹션이 숨겨진 걸 봤다) 여기서 값을 심어 켠다.
  const giftCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await giftCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace(/startDate: '[^']+'/, `startDate: '${shift(-5)}'`)
               .replace(/endDate: '[^']+'/, `endDate: '${shift(22)}'`)
               .replace('kickoutEnabled: true,', 'kickoutEnabled: true, giftMissLimit: 3,')
               .replace(/kickoutThreshold: \d+/, 'kickoutThreshold: 60')
               .replace(/riskThreshold: \d+/, 'riskThreshold: 40')
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  {
    // 오늘 -5 ~ 오늘 -1 = 지난 5일. (오늘은 아직 안 지났으니 누락이 아니다)
    const plan = [['다받음', 5, ''], ['둘놓침', 3, 'two@ex.com'], ['셋놓침', 2, 'three@ex.com'], ['아웃됨', 5, 'out@ex.com']];
    const parts = plan.map(([n, , e], i) => ({
      id: 'g' + i, nickname: n, email: e, kakaoJoined: '', createdAt: shift(-5) + 'T00:00:00.000Z',
      ...(n === '아웃됨' ? { status: 'out', outDate: shift(-1), kickReason: 'manual' } : {})
    }));
    const subs = [];
    plan.forEach(([n, done], i) => {
      for (let d = 0; d < done; d++) {
        const date = shift(-5 + d);
        subs.push({ id: `gs${i}_${d}`, participantId: 'g' + i, nickname: n, date, sentence: '문장',
          reflection: '느낀 점', upvotes: 0, upvotedBy: [], createdAt: `${date}T05:00:00.000Z`, updatedAt: `${date}T05:00:00.000Z` });
      }
    });
    const mails = [{ id: 'gm', name: '다받음', email: 'all@ex.com', createdAt: '2026-08-20T10:00:00.000Z' }];
    await giftCtx.addInitScript(({ parts, subs, mails }) => {
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify(subs));
      localStorage.setItem(K + '.notifyEmails', JSON.stringify(mails));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts, subs, mails });
    const gp = await giftCtx.newPage();
    await gp.goto(BASE + '/admin.html');
    await gp.waitForTimeout(700);
    await gp.click('button[data-tab="notify"]');
    await gp.waitForTimeout(400);
    t('giftMissLimit이 있으면 선물 대상자 섹션이 보임', await gp.isVisible('#giftSection'));
    const names = await gp.locator('#giftTable tbody tr td:nth-child(1)').allTextContents();
    t('누락 3회 미만인 사람만 대상(0회·2회), 3회는 빠지고 아웃은 빠짐',
      JSON.stringify(names) === JSON.stringify(['다받음', '둘놓침']), names);
    t('대상자 수 표시', (await gp.textContent('#giftCount')).trim() === '2명', await gp.textContent('#giftCount'));
    const emails = await gp.locator('#giftTable tbody tr td:nth-child(4)').allTextContents();
    t('참여자 이메일이 비면 알림 메일 목록에서 같은 이름으로 찾음',
      JSON.stringify(emails) === JSON.stringify(['all@ex.com', 'two@ex.com']), emails);
    const hint = await gp.textContent('#giftHint');
    t('기간 중에는 "오늘까지 기준"과 남은 날을 알려줌', /오늘\(.*까지 기준/.test(hint) && /22일/.test(hint), hint);
    t('기준을 넘긴 사람 수도 알려줌', /1명/.test(hint), hint);
    await gp.click('#giftTable th[data-sortkey="missed"]');
    await gp.waitForTimeout(200);
    const names2 = await gp.locator('#giftTable tbody tr td:nth-child(1)').allTextContents();
    t('누락 머리글을 누르면 많은 순으로 뒤집힘', names2[0] === '둘놓침', names2);
    await gp.evaluate(() => {
      navigator.clipboard.writeText = (text) => { window.__copiedGiftText = text; return Promise.resolve(); };
    });
    await gp.click('#giftCopy');
    await gp.waitForTimeout(200);
    const copied = await gp.evaluate(() => window.__copiedGiftText);
    t('이름·이메일 복사 — 한 줄에 "이름 <이메일>", 정렬 순서 그대로',
      copied === '둘놓침 <two@ex.com>\n다받음 <all@ex.com>', copied);
    // 운영진 화면은 미니멀 스타일(admin.css)을 쓴다 — 참여자 화면에는 붙지 않는다.
    t('운영진 화면에 admin 스타일 적용', await gp.evaluate(() => document.body.classList.contains('admin')
      && [...document.styleSheets].some((s) => (s.href || '').endsWith('css/admin.css'))));
  }
  await giftCtx.close();

  // ── 시즌 1(꿈과 돈) 실제 설정으로: 라이브 날 발제문 · 정리본 시즌의 운영진 화면 ──
  // 오늘이 7일차(첫 라이브)가 되도록 시즌 1 날짜만 옮긴다. pinSeason 대신 's2'로 고정.
  const s2Route = (start, end, grade) => async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace('CS.pickSeason(CS.seasonNowKST(), CS.seasonOverride)', "CS.pickSeason(CS.seasonNowKST(), 's2')")
               // 실제 시계로는 s2가 10/21 02:00에 잠겼다 — 진행 중인 시즌처럼 보이게 잠금을 푼다
               .replace("lockAt: '2026-10-21T02:00'", 'lockAt: null')
               .replace("startDate: '2026-09-21'", `startDate: '${start}'`)
               .replace("endDate: '2026-10-18'", `endDate: '${end}'`)
               .replace("gradeFrom: '2026-09-22'", `gradeFrom: '${grade}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: body + NO_AWARD_POPUP, headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  };
  const s2Ctx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await s2Ctx.route('**/js/config.js', s2Route(shift(-6), shift(21), shift(-5)));
  {
    const parts = [
      { id: 'q0', nickname: '멤버하나', email: 'one@ex.com', kakaoJoined: '', createdAt: shift(-6) + 'T00:00:00.000Z' },
      { id: 'q1', nickname: '연속둘', email: 'two@ex.com', kakaoJoined: '', seasonStreak: 2, createdAt: shift(-6) + 'T00:00:00.000Z' }
    ];
    const subs2 = [{ id: 'q1s', participantId: 'q1', nickname: '연속둘', date: shift(0), sentence: '문장', reflection: '느낌', upvotes: 0, upvotedBy: [],
      createdAt: `${shift(0)}T05:00:00.000Z`, updatedAt: `${shift(0)}T05:00:00.000Z` }];
    await s2Ctx.addInitScript(({ parts, subs2 }) => {
      const K = 'comingsoon.reading.s2';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify(subs2));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts, subs2 });
    const ap = await s2Ctx.newPage();
    ap.on('pageerror', (e) => errs.push('pageerror(s2): ' + e.message));
    await ap.goto(BASE + '/index.html');
    await ap.waitForTimeout(600);
    // 연속 참여 배지: seasonStreak 2인 사람만 이름 옆에 🔥2
    const feedNicks = await ap.locator('#socialFeedList .feed-nick').allInnerTexts();
    t('피드 이름 옆에 연속 배지 🔥2', feedNicks.some((x) => x.includes('연속둘') && x.includes('🔥 2')), feedNicks);
    await showOverall(ap);
    await ap.click('#overallTableFold summary');
    await ap.waitForTimeout(300);
    const statusCells = await ap.locator('#overallTable tbody td:first-child').allInnerTexts();
    t('전체 진행현황 표에도 배지가 붙고 1시즌째는 안 붙음',
      statusCells.some((x) => x.includes('연속둘🔥 2')) && !statusCells.some((x) => x.includes('멤버하나🔥')), statusCells);
    await ap.fill('#participantSearch', '연속');
    await ap.waitForTimeout(200);
    t('이름 고르기 목록에도 배지', /🔥 2/.test(await ap.textContent('#participantListbox')));
    // 내 기록 내보내기: 고르면 [내 기록 전체 복사]가 보이고, 복사 내용이 블로그용 글 형태
    await ap.locator('#participantListbox .combo-option').first().click();
    await ap.waitForTimeout(500);
    t('기록이 있으면 [내 기록 전체 복사]가 보임', await ap.isVisible('#myCopyAll'));
    await ap.evaluate(() => { navigator.clipboard.writeText = (x) => { window.__mine = x; return Promise.resolve(); }; });
    await ap.click('#myCopyAll');
    await ap.waitForTimeout(200);
    const mine = await ap.evaluate(() => window.__mine || '');
    t('복사 내용: 책·이름·일차·문장·느낀 점', /『꿈과 돈』 28일 독서 기록 — 연속둘/.test(mine) && /7일차/.test(mine) && mine.includes('“문장”') && mine.includes('느낌'), mine);
    // 이 샌드박스 크로미움은 한글 파일명을 "download"로 보고하므로 <a download> 값을 직접 본다(위 피드 다운로드 테스트와 같은 방식).
    const namePromise = ap.evaluate(() => new Promise((resolve) => {
      const orig = document.body.appendChild.bind(document.body);
      document.body.appendChild = (el) => { if (el.tagName === 'A' && el.download) resolve(el.download); return orig(el); };
    }));
    const [dl] = await Promise.all([ap.waitForEvent('download'), ap.click('#mySaveAll')]);
    const saved = await namePromise;
    t('텍스트 파일로 저장 — 파일명', saved === '꿈과 돈_독서기록_연속둘.txt', saved);
    t('저장한 파일 내용도 같은 글', fs.readFileSync(await dl.path(), 'utf-8').includes('“문장”'));
    await ap.click('#todayRangeFold summary');
    await ap.waitForTimeout(200);
    t('라이브 날(7일차) 오늘의 범위에 발제문이 붙음', await ap.isVisible('#todayRangeText .prompt-box'));
    t('발제문 첫 질문이 보임', (await ap.textContent('#todayRangeText .prompt-box')).includes('기능을 파니까'));
    await ap.click('#rangeNextDay');
    await ap.waitForTimeout(200);
    t('다음 날(8일차)에는 발제문이 없음', !(await ap.isVisible('#todayRangeText .prompt-box')));
    await ap.click('#rangePrevDay'); await ap.click('#rangePrevDay');
    await ap.waitForTimeout(200);
    t('지난 날(6일차)에도 발제문 없음', !(await ap.isVisible('#todayRangeText .prompt-box')));

    const adp = await s2Ctx.newPage();
    adp.on('pageerror', (e) => errs.push('pageerror(s2 admin): ' + e.message));
    await adp.goto(BASE + '/admin.html');
    await adp.waitForTimeout(700);
    await adp.click('button[data-tab="roster"]');
    await adp.waitForTimeout(300);
    const streakVals = await adp.locator('#rosterTable input[data-editstreak]').evaluateAll((els) => els.map((e) => e.value));
    t('운영진 명단에 "연속" 칸이 있고 값이 맞음', streakVals.includes('2') && streakVals.includes('1'), streakVals);
    await adp.click('button[data-tab="report"]');
    await adp.waitForTimeout(300);
    t('운영진 공지문 탭에 발제문 4주치가 보임', (await adp.locator('#promptList textarea').count()) === 4);
    t('발제문 문구에 앱 주소와 회차가 들어감',
      /1주차 발제문/.test(await adp.inputValue('#promptText0')) && /personalmakersbook/.test(await adp.inputValue('#promptText0')));
    await adp.click('button[data-tab="notify"]');
    await adp.waitForTimeout(400);
    t('정리본 시즌에는 누락 5회 안내 섹션이 정리본 문구로 보임',
      await adp.isVisible('#missed5Section') && /정리본/.test(await adp.textContent('#missed5Head')));
    t('킥아웃 통보 섹션은 숨겨짐', !(await adp.isVisible('#kickoutMailSection')));
    t('누락 5회 안내 기본 문구가 정리본 문구', /정리본/.test(await adp.inputValue('#missed5TemplateBody')));
    t('선물 대상자 섹션에 정리본 발송 버튼이 있음', await adp.isVisible('#giftSendBtn'));
    t('정리본 발송 제목이 기본값(시즌 설정 문구)으로 채워짐', /정리본|요약본/.test(await adp.inputValue('#giftMailSubject')));
    // 킥아웃 없는 시즌에서는 "1/Infinity"처럼 기준이 붙지 않고 "1회"로만 보여야 한다.
    const warnText = await adp.textContent('#missedWarnTable');
    t('킥아웃 없는 시즌의 미인증 안내 표에 Infinity가 보이지 않음', !/Infinity/.test(warnText), warnText);
  }
  await s2Ctx.close();

  // ── 회고 세션: 종료 다음 날 ~ retroUntil 사이에는 앱이 회고 안내를 띄운다 ──
  const retroCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await retroCtx.route('**/js/config.js', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    body = body.replace('CS.pickSeason(CS.seasonNowKST(), CS.seasonOverride)', "CS.pickSeason(CS.seasonNowKST(), 's2')")
               // 실제 시계로는 s2가 10/21 02:00에 잠겼다 — 진행 중인 시즌처럼 보이게 잠금을 푼다
               .replace("lockAt: '2026-10-21T02:00'", 'lockAt: null')
               .replace("startDate: '2026-09-21'", `startDate: '${shift(-30)}'`)
               .replace("endDate: '2026-10-18'", `endDate: '${shift(-3)}'`)
               .replace("gradeFrom: '2026-09-22'", `gradeFrom: '${shift(-29)}'`)
               .replace("retroUntil: '2026-10-20'", `retroUntil: '${shift(2)}'`)
               .replace(/backend: '[^']+'/, `backend: 'local'`);
    await route.fulfill({ response: res, body: body + NO_AWARD_POPUP, headers: { ...res.headers(), 'content-type': 'application/javascript' } });
  });
  {
    const rp = await retroCtx.newPage();
    rp.on('pageerror', (e) => errs.push('pageerror(retro): ' + e.message));
    await rp.goto(BASE + '/index.html');
    await rp.waitForTimeout(600);
    t('자산화 기간 안내가 보임', await rp.isVisible('#phaseNote .note.retro'));
    t('자산화 안내에 기간과 할 일(복사·블로그)이 적힘',
      /자산화/.test(await rp.textContent('#phaseNote')) && /블로그/.test(await rp.textContent('#phaseNote'))
      && /내 기록 전체 복사/.test(await rp.textContent('#phaseNote')));
    t('자산화 기간에는 제출이 잠김', await rp.isDisabled('#submitBtn'));
  }
  await retroCtx.close();

  // 모바일 뷰포트에서 가로 스크롤 없는지 + 한글 텍스트가 이상하게(글자 하나씩) 줄바꿈되지 않는지
  const m = await ctx.newPage();
  await m.setViewportSize({ width: 360, height: 780 }); // 실제 좁은 안드로이드 기기 폭 기준
  await m.goto(BASE + '/index.html');
  await m.waitForTimeout(400);
  const overflow = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  t('모바일 가로 오버플로 없음', overflow <= 1, overflow);
  t('본문 word-break: keep-all 적용(단어 중간이 아니라 띄어쓰기 기준 줄바꿈)',
    (await m.evaluate(() => getComputedStyle(document.body).wordBreak)) === 'keep-all');
  const feedNickWS = await m.evaluate(() => {
    const el = document.querySelector('#socialFeedList .feed-nick');
    return el && getComputedStyle(el).whiteSpace;
  });
  t('좁은 화면에서 피드 이름이 "커…" 처럼 뭉개지지 않고 한 줄을 다 씀(white-space: normal)',
    feedNickWS === 'normal', feedNickWS);

  // ── 휴대폰 하단 탭(js/tabs.js): 인증 / 피드 / 명예의 전당 / 내 현황 ──
  {
    const vis = (sel) => m.isVisible(sel);
    t('휴대폰: 하단 탭바가 보임', await vis('#tabbar'));
    t('휴대폰: 처음엔 [인증] 탭 — 인증 폼만 보이고 피드는 숨김', await vis('#certifyCard') && !(await vis('.feed-card')));
    t('휴대폰: [인증] 탭에서 오늘 띠가 인증 폼보다 위에 옴(매일 여는 화면)',
      await m.evaluate(() => document.querySelector('.banner').getBoundingClientRect().top
        < document.querySelector('#certifyCard').getBoundingClientRect().top));
    await m.click('#tabbar [data-go="feed"]');
    await m.waitForTimeout(150);
    t('휴대폰: [피드] 탭 — 피드가 보이고 인증 폼은 숨김', await vis('.feed-card') && !(await vis('#certifyCard')));
    t('휴대폰: 지금 탭이 주소(#feed)에 남음', (await m.evaluate(() => location.hash)) === '#feed');
    t('휴대폰: 누른 탭에 aria-current', (await m.getAttribute('#tabbar [data-go="feed"]', 'aria-current')) === 'page');
    t('휴대폰: 하단 탭은 다섯 칸(공지·피드·＋인증·명예의 전당·내 현황), ＋가 가운데',
      JSON.stringify(await m.$$eval('#tabbar [data-go]', (els) => els.map((e) => e.dataset.go)))
        === JSON.stringify(['info', 'feed', 'certify', 'fame', 'me']));
    await m.click('#tabbar [data-go="info"]');
    await m.waitForTimeout(150);
    t('휴대폰: [공지·안내] 탭 — 책 소개와 규칙이 보이고 인증 폼은 숨김',
      await vis('section.intro') && await vis('#ruleList') === false && await vis('#ruleHeading') && !(await vis('#certifyCard')));
    t('휴대폰: [공지·안내] 탭 주소는 #info', (await m.evaluate(() => location.hash)) === '#info');
    await m.click('#tabbar [data-go="fame"]');
    await m.waitForTimeout(150);
    t('휴대폰: [명예의 전당] 탭 — 명예의 전당만(전체 진행현황은 숨김)',
      await vis('.fame-card') && !(await vis('#overallStats')) && !(await vis('.feed-card')));
    await m.click('#tabbar [data-go="me"]');
    await m.waitForTimeout(150);
    t('휴대폰: [내 현황] — 맨 위에 "본인 확인하기" 이름 드롭다운, 고르기 전엔 안내 한 줄',
      await vis('#meWho') && await vis('#myEmpty') && !(await vis('#myCard')));
    t('휴대폰: 이름 고르러 [인증] 탭으로 보내던 버튼은 없앰', (await m.locator('#myEmptyGo').count()) === 0);
    await m.selectOption('#meWho', { label: '커밍쏜' });
    await m.waitForTimeout(400);
    t('휴대폰: 이름을 고르면 그 자리에서 내 기록이 열림', await vis('#myCard') && !(await vis('#myEmpty')));
    t('휴대폰: 고른 이름이 인증 폼의 이름 칸에도 그대로 맞춰짐',
      (await m.locator('#participant option:checked').textContent()).includes('커밍쏜'));
    t('휴대폰: 링과 겹치는 숫자 칸 줄은 숨김(글을 줄여 간단하게)', !(await vis('#myCard .stats')));
    // 성취감 — 맨 위 완주율 링 · 인증 수 · 연속 · 다음 목표 한 줄, 그리고 SNS용 인증 카드 이미지
    t('휴대폰: [내 현황] 맨 위에 완주율(%)이 크게 보임',
      await vis('#myHero .hero-ring') && /^\d+%$/.test((await m.textContent('#heroPct')).trim()),
      await m.textContent('#heroPct'));
    t('휴대폰: 링 옆 숫자는 인증 수·연속 둘뿐', (await m.locator('#myHero .hero-nums p').count()) === 2
      && /\/\d+일 인증/.test(await m.textContent('#myHero .hero-nums')));
    const nextLine = (await m.textContent('#myHero .hero-next')).trim();
    t('휴대폰: 다음 목표는 짧은 한 줄', nextLine.length > 3 && nextLine.length <= 20, nextLine);
    const hintTxt = (await m.textContent('#myHint')).trim();
    t('휴대폰: 배지 글자 목록 없음 · 아래 안내는 없거나(킥아웃 시즌만) 짧은 한 줄',
      (await m.locator('#myHero .hero-badges').count()) === 0 && (!(await vis('#myHint')) || hintTxt.length <= 24), hintTxt);
    await m.click('#myCardShare');
    await m.waitForSelector('#cardPreview img');
    const cardSize = await m.evaluate(() => new Promise((res) => {
      const im = new Image(); im.onload = () => res([im.naturalWidth, im.naturalHeight]);
      im.src = document.querySelector('#cardPreview img').src;
    }));
    t('인증 카드: 1080×1350(인스타 4:5) 이미지로 만들어짐', cardSize[0] === 1080 && cardSize[1] === 1350, cardSize);
    const cardName = m.evaluate(() => new Promise((resolve) => {
      const orig = document.body.appendChild.bind(document.body);
      document.body.appendChild = (el) => { if (el.tagName === 'A' && el.download) resolve(el.download); return orig(el); };
    }));
    const [cardDl] = await Promise.all([m.waitForEvent('download'), m.click('#cardPreview [data-cp="save"]')]);
    t('인증 카드: [저장]으로 PNG가 내려받아짐', /인증카드_커밍쏜_\d{4}-\d{2}-\d{2}\.png$/.test(await cardName)
      && fs.readFileSync(await cardDl.path()).slice(1, 4).toString() === 'PNG', await cardName);
    await m.click('#cardPreview [data-cp="close"]');
    t('인증 카드: [닫기]로 미리보기가 닫힘', (await m.locator('#cardPreview').count()) === 0);
    await m.click('#tabbar [data-go="certify"]');
    await m.waitForTimeout(150);
    await m.selectOption('#participant', { label: '커밍쏜' });
    await m.waitForTimeout(300);
    await m.fill('#sentence', '휴대폰에서 남긴 문장');
    await m.fill('#reflection', '탭 화면에서도 잘 된다');
    await m.click('#submitBtn');
    await m.waitForSelector('#resultPopup[open]', { timeout: 5000 });
    await m.waitForTimeout(300);
    t('휴대폰: 인증 결과는 화면 한가운데 팝업으로', await vis('#resultPopup') && /인증 완료/.test(await m.textContent('#resultPopupTitle')));
    t('휴대폰: 인증 직후 팝업 안에 "다른 분들 글 보기 · 내 현황 보기" 바로가기', await vis('#resultPopup .quick-go'));
    t('휴대폰: 인증 직후 "오늘 인증 카드 만들기" 버튼도 바로 뜸', await vis('#resultPopup .quick-go [data-card]'));
    const box = await m.locator('#resultPopup').boundingBox();
    t('휴대폰: 팝업이 화면 안에 다 들어옴', box && box.x >= 0 && box.x + box.width <= 360 + 1 && box.y >= 0, box);
    await m.click('#resultPopup .quick-go [data-go="me"]');
    t('휴대폰: 바로가기를 누르면 팝업이 닫힘', !(await m.evaluate(() => document.getElementById('resultPopup').open)));
    await m.waitForTimeout(200);
    t('휴대폰: 바로가기로 [내 현황] — 이름을 골랐으니 내 기록 카드가 보임', await vis('#myCard') && !(await vis('#myEmpty')));
    // ── 남의 글 읽기(스레드형) — 360px 폰에서 본문 폭·줄바꿈·긴 글 접기 ──
    await m.click('#tabbar [data-go="certify"]');
    await m.waitForTimeout(150);
    const LONG = '오늘 읽은 부분은 순서를 거꾸로 하라고 말한다. 매출보다 신용이 먼저라는 이야기다.\n\n'
      + '그래서 이번 주에는 내 강의 소개 페이지에서 무료로 먼저 보여 줄 것을 세 가지 정해 보려고 한다. '
      + '첫째, 강의 첫 회차 전체 공개. 둘째, 수강생 후기 원문 그대로. 셋째, 내가 실패했던 기록.\n\n'
      + '이게 신용을 쌓는 첫걸음이 될 수 있을까? 해 보고 다음 주에 다시 적어 보겠다. 끝까지 읽어 주셔서 고맙습니다.';
    await m.fill('#sentence', '“돈을 벌지 말고 신용을 벌어라.”');
    await m.fill('#reflection', LONG);
    await submitAndClose(m);
    await m.waitForTimeout(500);
    await m.click('#tabbar [data-go="feed"]'); // 숨어 있던 탭이 열리는 순간 긴 글 접기를 다시 잰다
    await m.waitForTimeout(250);
    const mine = m.locator('#socialFeedList .feed-item', { hasText: '커밍쏜' });
    const read = await mine.evaluate((it) => {
      const body = it.querySelector('.post-body');
      let mid = 0;
      const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      const r = document.createRange();
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        let prev = null;
        for (let i = 0; i < n.length; i++) {
          r.setStart(n, i); r.setEnd(n, i + 1);
          const rc = r.getClientRects()[0];
          if (!rc) continue;
          if (prev !== null && rc.top > prev + 2 && /[가-힣]/.test(n.data[i - 1]) && /[가-힣]/.test(n.data[i])) mid++;
          prev = rc.top;
        }
      }
      const nick = getComputedStyle(it.querySelector('.feed-nick'));
      return { bodyW: Math.round(body.getBoundingClientRect().width), mid,
        fs: parseFloat(getComputedStyle(body).fontSize), lh: getComputedStyle(body).lineHeight,
        nickFs: nick.fontSize, nickW: nick.fontWeight, timeFs: getComputedStyle(it.querySelector('.feed-time')).fontSize,
        ava: Math.round(it.querySelector('.post-ava').getBoundingClientRect().width),
        quote: it.querySelector('.feed-quote').textContent };
    });
    t('휴대폰: 남의 글 본문 폭이 넉넉함(360px 폰에서 270px 이상 — 예전 205px)', read.bodyW >= 270, read);
    t('휴대폰: 한글 단어가 줄 끝에서 중간에 끊기지 않음', read.mid === 0, read);
    t('휴대폰: 남의 글 본문 글자 15px 이상', read.fs >= 15, read);
    t('스레드 앱과 같은 치수: 본문 15px/22.5px, 이름 15px 600, 시간 15px, 동그라미 40px',
      read.fs === 15 && read.lh === '22.5px' && read.nickFs === '15px' && read.nickW === '600'
      && read.timeFs === '15px' && read.ava === 40, read);
    t('따옴표를 쳐서 올린 문장에 따옴표가 두 겹으로 붙지 않음', read.quote === '돈을 벌지 말고 신용을 벌어라.', read.quote);
    t('휴대폰: 긴 글은 접히고 [더 보기]가 붙음(숨은 탭에서 그려졌어도)', await mine.locator('.post-more').isVisible());
    await mine.locator('.post-more').click();
    await m.waitForTimeout(150);
    t('[더 보기]를 누르면 글 끝까지 펼쳐짐',
      !(await mine.locator('.post-more').isVisible()) && await mine.locator('.post-body').evaluate((b) => b.scrollHeight <= b.clientHeight + 1));
    // 회귀 테스트: 피드는 2분마다(또는 화면 복귀 시) 통째로 다시 그려지는데, 그때 펼쳐 둔 글이
    // 저절로 접혀 버리던 문제가 있었다 — [새로고침]도 같은 경로로 다시 그린다.
    await m.click('#feedRefresh');
    await m.waitForTimeout(400);
    t('피드가 다시 그려져도 펼쳐 둔 긴 글은 계속 펼쳐져 있음',
      !(await mine.locator('.post-more').isVisible()) && await mine.locator('.post-body').evaluate((b) => b.classList.contains('open')));
    // ── 글꼴·안내 글씨: 스레드와 같은 시스템 글꼴, 한 문장 이상인 안내는 14px 이상 ──
    const ty = await m.evaluate(() => {
      const fs = (sel) => { const el = document.querySelector(sel); return el ? parseFloat(getComputedStyle(el).fontSize) : 0; };
      return {
        family: getComputedStyle(document.body).fontFamily,
        webfont: !!document.querySelector('link[href*="pretendard"]'),
        rules: fs('#ruleList li'), ruleKey: fs('.rule-key'), hint: fs('#certifyCard > .hint'),
        desc: fs('#introDesc'), note: fs('.form-note'),
      };
    });
    t('글꼴: 스레드와 같은 시스템 글꼴(system-ui)을 쓰고 웹폰트를 따로 받지 않음',
      ty.family.startsWith('system-ui') && !ty.webfont, ty);
    t('안내·공지 글씨가 14px 이상(규칙·마감·안내·책 소개·응원 문구)',
      [ty.rules, ty.ruleKey, ty.hint, ty.desc, ty.note].every((n) => n >= 14), ty);
    await m.click('#tabbar [data-go="me"]');
    await m.waitForTimeout(150);
    const mo = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    t('휴대폰: 탭 화면에서도 가로 오버플로 없음', mo <= 1, mo);
    const m2 = await ctx.newPage();
    await m2.setViewportSize({ width: 390, height: 844 });
    await m2.goto(BASE + '/index.html#fame');
    await m2.waitForTimeout(400);
    t('휴대폰: 주소에 #fame이 있으면 그 탭으로 열림', await m2.isVisible('.fame-card') && !(await m2.isVisible('#certifyCard')));
    await m2.close();
    const d = await ctx.newPage();
    await d.setViewportSize({ width: 1280, height: 900 });
    await d.goto(BASE + '/index.html#feed');
    await d.waitForTimeout(400);
    t('넓은 화면: 탭바 없이 네 묶음이 모두 이어서 보임(주소에 #feed가 있어도)',
      !(await d.isVisible('#tabbar')) && await d.isVisible('#certifyCard') && await d.isVisible('.feed-card')
      && await d.isVisible('.fame-card'));
    await d.close();
  }

  // ── 이름 칸에 보이는 이름으로 저장 (실제 제보: 김현우로 썼는데 김정은으로 저장됨) ──
  // "김"+Enter로 첫 줄(김정은)이 골라진 뒤, 칸을 지우고 "김현우"를 쳤지만 목록을 누르지 않은 경우.
  {
    const nCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
    await nCtx.route('**/js/config.js', async (route) => {
      const res = await route.fetch();
      const body = (await res.text())
        .replace(/startDate: '[^']+'/, `startDate: '${shift(-3)}'`)
        .replace(/endDate: '[^']+'/, `endDate: '${shift(20)}'`)
        .replace(/backend: '[^']+'/, `backend: 'local'`);
      await route.fulfill({ response: res, body: pinSeason(body), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
    });
    await nCtx.addInitScript(({ today }) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify([
        { id: 'jeu', nickname: '김정은', status: 'active' }, { id: 'hw', nickname: '김현우', status: 'active' }]));
      // 김정은은 오늘 이미 인증했다 — 예전엔 이 글이 김현우가 쓴 글로 덮어써질 수 있었다
      localStorage.setItem(K + '.submissions', JSON.stringify([{ id: 'je1', participantId: 'jeu', nickname: '김정은', date: today,
        sentence: '김정은의 문장', reflection: '김정은의 느낀 점', upvotes: 0, upvotedBy: [], createdAt: `${today}T01:00:00.000Z`, updatedAt: `${today}T01:00:00.000Z` }]));
    }, { today });
    const n = await nCtx.newPage();
    n.on('pageerror', (e) => errs.push('pageerror(name): ' + e.message));
    await n.goto(BASE + '/index.html');
    await n.waitForTimeout(600);
    await n.click('#participantSearch');
    await n.keyboard.type('김');
    await n.keyboard.press('Enter');
    await n.waitForTimeout(300);
    t('"김"+Enter는 첫 줄(김정은)을 고름(재현 준비)', (await n.inputValue('#participantSearch')) === '김정은');
    // 덜 친 이름으로는 저장하지 않는다
    await n.fill('#participantSearch', '김현');
    await n.fill('#sentence', '김현우의 문장');
    await n.fill('#reflection', '김현우의 느낀 점');
    await submitAndClose(n);
    await n.waitForTimeout(400);
    const stored = () => n.evaluate(() => JSON.parse(localStorage.getItem('comingsoon.reading.v1.submissions')));
    t('이름 칸이 정확한 이름이 아니면 저장하지 않고 다시 고르라고 안내',
      (await n.textContent('#formMsg')).includes('아직 선택되지 않았습니다') && (await stored()).length === 1, await n.textContent('#formMsg'));
    // 정확히 "김현우"를 쳤지만 목록은 누르지 않고 바로 인증
    await n.fill('#participantSearch', '김현우');
    await n.fill('#sentence', '김현우의 문장');
    await n.fill('#reflection', '김현우의 느낀 점');
    await submitAndClose(n);
    await n.waitForTimeout(500);
    const after = await stored();
    t('이름 칸에 보이는 사람(김현우) 이름으로 저장됨',
      after.some((x) => x.participantId === 'hw' && x.nickname === '김현우' && x.sentence === '김현우의 문장'), after);
    t('먼저 골라졌던 사람(김정은)의 글은 그대로',
      after.some((x) => x.id === 'je1' && x.participantId === 'jeu' && x.sentence === '김정은의 문장'), after);
    t('저장 안내도 김현우 님으로', (await n.textContent('#formMsg')).includes('김현우 님'), await n.textContent('#formMsg'));
    await nCtx.close();
  }

  // ── 이번 주 인기 게시자 · 메신저 ──
  // 시계를 고정해 요일별 동작을 본다: 발표 당일(일) 축하 카드 · 다음 날엔 글만 · 수상자 없는 주에도
  // 지난 수상자 유지 · 시즌이 끝나면 주간 수상 기록. 시즌: 8/31(월) ~ 9/22(화)
  {
    const KST = (d, hh = 12) => new Date(`${d}T${String(hh).padStart(2, '0')}:00:00+09:00`);
    const wCtx = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
    await wCtx.clock.setFixedTime(KST('2026-09-13')); // 일요일 — 2주차(9/7~9/12) 발표일
    await wCtx.route('**/js/config.js', async (route) => {
      const res = await route.fetch();
      const body = (await res.text())
        .replace(/startDate: '[^']+'/, "startDate: '2026-08-31'")
        .replace(/endDate: '[^']+'/, "endDate: '2026-09-22'")
        .replace(/backend: '[^']+'/, `backend: 'local'`);
      await route.fulfill({ response: res, body: pinSeason(body, { awardPopup: true }), headers: { ...res.headers(), 'content-type': 'application/javascript' } });
    });
    const parts = ['인기왕', '전달왕', '보통'].map((n, i) => ({ id: 'w' + i, nickname: n, status: 'active', createdAt: '2026-08-31T00:00:00.000Z' }));
    const sub = (id, pid, date, upvotedBy, copiedBy) => ({
      id, participantId: pid, nickname: parts.find((p) => p.id === pid).nickname, date, sentence: '문장', reflection: '느낀 점',
      upvotes: upvotedBy.length, upvotedBy, copiedBy, createdAt: `${date}T05:00:00.000Z`, updatedAt: `${date}T05:00:00.000Z`
    });
    const subs = [
      sub('a1', 'w0', '2026-09-07', ['c1', 'c2', 'c3'], ['w1']),
      sub('a2', 'w0', '2026-09-09', ['c1', 'c2'], []),
      sub('b1', 'w1', '2026-09-10', ['c1'], []),
      sub('c1', 'w2', '2026-09-11', ['c4'], ['w1']),
      sub('c2', 'w2', '2026-09-06', ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], ['w0']), // 일요일 — 어느 주에도 안 셈
      sub('t1', 'w2', '2026-09-13', [], []),
      sub('d1', 'w2', '2026-09-21', ['c9'], [])  // 마지막 주(9/21~9/22) 인기 게시자 = 보통
    ];
    await wCtx.addInitScript(({ parts, subs }) => {
      if (sessionStorage.getItem('seeded')) return; // 다시 불러와도 복사 기록이 지워지지 않게 한 번만 심는다
      sessionStorage.setItem('seeded', '1');
      const K = 'comingsoon.reading.v1';
      localStorage.setItem(K + '.participants', JSON.stringify(parts));
      localStorage.setItem(K + '.submissions', JSON.stringify(subs));
      localStorage.setItem(K + '.meta', JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }, { parts, subs });
    const w = await wCtx.newPage();
    w.on('pageerror', (e) => errs.push('pageerror(weekly): ' + e.message));
    w.on('dialog', (d) => d.accept());
    await w.goto(BASE + '/index.html');
    await w.waitForTimeout(600);

    // 발표 당일(일요일): 두 상을 한 장에 담은 축하 카드가 화면 가득 — 메달 중앙에는 수상 부문
    t('발표 당일 처음 들어오면 축하 카드가 뜸', await w.isVisible('#awardModal'));
    t('넘기지 않고 한 장에 모두 보임', (await w.locator('#awardModal .award-card').count()) === 1);
    const winners = w.locator('#awardModal .award-winner');
    t('두 상(인기 게시자 · 메신저)의 메달이 나란히', (await winners.count()) === 2, await winners.count());
    t('인기 게시자 메달: 부문 문구와 이름',
      (await winners.nth(0).locator('.award-label').textContent()) === '인기 게시자'
      && (await winners.nth(0).textContent()).includes('인기 게시자') && (await winners.nth(0).textContent()).includes('인기왕님'),
      await winners.nth(0).textContent());
    t('메신저 메달: 부문 문구와 이름',
      (await winners.nth(1).locator('.award-label').textContent()) === '메신저'
      && (await winners.nth(1).textContent()).includes('메신저') && (await winners.nth(1).textContent()).includes('전달왕님'),
      await winners.nth(1).textContent());
    const msgs = await w.textContent('#awardModal .award-msgs');
    t('요청 문구 그대로 두 축하 문구가 함께 보임',
      msgs.includes('이번 주의 인기 게시자로 인기왕님이 선정되셨습니다. 1주일간 3분에게 좋아요를 받으셨습니다. 앞으로도 좋은 인사이트 공유해주세요. 감사합니다. 인기왕님')
      && msgs.includes('이번 주의 메신저로 전달왕님이 선정되셨습니다. 1주일간 2분의 글을 공유해주셨습니다. 덕분에 좋은 글을 함께 볼 수 있었습니다. 감사합니다 전달왕님.'), msgs);
    t('지난주 밖(일요일) 글의 엄지척은 세지 않음', !msgs.includes('보통님'), msgs);
    t('시즌 중에는 축하 카드에 시즌 기록이 붙지 않음', !(await w.isVisible('#awardModal .award-history')));
    const vp = w.viewportSize();
    const [b0, b1] = [await winners.nth(0).boundingBox(), await winners.nth(1).boundingBox()];
    t('두 메달이 같은 줄에 나란히, 화면 안에 들어옴',
      !!b0 && !!b1 && Math.abs(b0.y - b1.y) < 2 && b0.x >= 0 && b1.x + b1.width <= vp.width && b1.y + b1.height <= vp.height, [b0, b1]);
    await w.click('#awardModal .award-close');
    await w.waitForTimeout(200);
    t('닫기를 누르면 사라짐', !(await w.isVisible('#awardModal')));

    // 인증 피드 맨 위에는 누가 받았는지 글로 남는다
    const feedBox = async () => ((await w.isVisible('#weeklyAwards')) ? w.textContent('#weeklyAwards') : '');
    let box = await feedBox();
    t('인증 피드 맨 위에 이번 주 수상자가 글로 적힘',
      box.includes('2주차') && box.includes('이번 주 인기 게시자 인기왕님') && box.includes('3분에게 좋아요')
      && box.includes('이번 주 메신저 전달왕님') && box.includes('2분의 글 공유'), box);
    // 피드를 먼저 — 시상 소식은 한 줄 드롭다운으로 접혀 있고, 새 소식이면 주황 N
    await w.click('#tabbar [data-go="feed"]').catch(() => {});
    t('시상 소식은 처음엔 접혀 있음(피드가 바로 보임)', await w.isVisible('#weeklyAwards .award-toggle')
      && !(await w.isVisible('#awardPanel')) && (await w.getAttribute('#weeklyAwards .award-toggle', 'aria-expanded')) === 'false');
    t('새 소식이면 주황 N 표시', await w.isVisible('#weeklyAwards .award-new')
      && (await w.$eval('#weeklyAwards .award-new', (e) => getComputedStyle(e).backgroundColor)) === 'rgb(255, 122, 26)');
    t('접힌 줄에 몇 주차인지', (await w.textContent('#weeklyAwards .award-toggle')).includes('2주차'));
    await w.click('#weeklyAwards .award-toggle');
    t('누르면 쫙 펼쳐짐 · N 사라짐', await w.isVisible('#awardPanel') && (await w.getAttribute('#weeklyAwards .award-toggle', 'aria-expanded')) === 'true'
      && (await w.locator('#weeklyAwards .award-new').count()) === 0);
    await w.click('#weeklyAwards .award-toggle');
    t('다시 누르면 닫힘', !(await w.isVisible('#awardPanel')));
    // 수상자를 누르면 그 글로 — 인기 게시자 = 그 주 가장 추천 많은 글(a1), 메신저 = 그 주 가장 최근 글(b1)
    await w.click('#weeklyAwards .award-toggle');
    await w.click('#weeklyAwards .award-line-link >> nth=0');
    await w.waitForTimeout(900);
    const landed = await w.evaluate(() => {
      const el = document.querySelector('#socialFeedList [data-post="a1"]');
      const r = el && el.getBoundingClientRect();
      return { found: !!el, top: r && Math.round(r.top), inView: !!r && r.top >= 0 && r.bottom <= innerHeight, flash: !!el && el.classList.contains('post-flash'), focus: document.activeElement === el, date: document.querySelector('#feedDateSelect').value };
    });
    t('인기 게시자를 누르면 그 글(그 주 가장 추천 많은 글)로 이동 · 잠깐 빛남', landed.found && landed.inView && landed.flash && landed.focus && landed.date === '2026-09-07', landed);
    await w.click('#weeklyAwards .award-line-link >> nth=1');
    await w.waitForTimeout(900);
    t('메신저를 누르면 그 사람의 그 주 글로 이동', await w.evaluate(() => {
      const el = document.querySelector('#socialFeedList [data-post="b1"]');
      const r = el && el.getBoundingClientRect();
      return !!el && r.top >= 0 && r.bottom <= innerHeight && document.querySelector('#feedDateSelect').value === '2026-09-10';
    }));
    await w.reload();
    await w.waitForTimeout(600);
    t('같은 날 다시 들어와도 또 뜨지 않음', !(await w.isVisible('#awardModal')));
    t('한 번 펼쳐 본 소식이면 N 없음 · 다시 접힌 채', (await w.locator('#weeklyAwards .award-new').count()) === 0 && !(await w.isVisible('#awardPanel')));
    await w.click('#weeklyAwards .award-toggle');
    await w.click('#weeklyAwards [data-award-open]');
    await w.waitForTimeout(400);
    t('피드의 [축하 카드 보기]로 다시 볼 수 있음', await w.isVisible('#awardModal'));
    await w.keyboard.press('Escape');
    await w.waitForTimeout(200);
    t('Esc로도 닫힘', !(await w.isVisible('#awardModal')));
    // 휴대폰 폭에서도 두 메달이 한 줄에 나란히
    await w.setViewportSize({ width: 360, height: 740 });
    // 좁은 화면에선 피드가 다른 탭에 있어 버튼이 가려지므로 직접 누른다(카드 배치만 본다)
    await w.evaluate(() => document.querySelector('#weeklyAwards [data-award-open]').click());
    await w.waitForTimeout(500);
    const [m0, m1] = [await winners.nth(0).boundingBox(), await winners.nth(1).boundingBox()];
    t('휴대폰(360px)에서도 두 메달이 한 줄에, 화면 안에',
      !!m0 && !!m1 && Math.abs(m0.y - m1.y) < 2 && m0.x >= 0 && m1.x + m1.width <= 360 && m1.y + m1.height <= 740, [m0, m1]);
    await w.keyboard.press('Escape');
    await w.setViewportSize(vp);

    // 다음 날(월요일): 카드는 발표 당일에만 — 처음 들어온 기기라도 뜨지 않고, 피드 글은 그대로
    const freshVisit = async (day) => {
      await w.clock.setFixedTime(KST(day));
      await w.evaluate(() => localStorage.removeItem('comingsoon.reading.v1.awardSeen'));
      await w.reload();
      await w.waitForTimeout(600);
    };
    await freshVisit('2026-09-14');
    t('발표 다음 날엔 처음 들어와도 축하 카드가 안 뜸', !(await w.isVisible('#awardModal')));
    t('다음 날에도 피드에는 이번 주 수상자가 그대로', (await feedBox()).includes('이번 주 인기 게시자 인기왕님'), await feedBox());

    // 다음 일요일: 3주차(9/14~9/19)는 엄지척·복사가 없어 수상자 없음 → 카드 없이 2주차 수상자를 계속 보여 줌
    await freshVisit('2026-09-20');
    t('수상자가 없는 주의 발표일엔 카드가 안 뜸', !(await w.isVisible('#awardModal')));
    t('지난 소식 그대로면 N 없음', (await w.locator('#weeklyAwards .award-new').count()) === 0);
    box = await feedBox();
    t('다음 수상자가 나올 때까지 지난 수상자를 계속 적어 둠', box.includes('2주차') && box.includes('인기왕님'), box);

    // 시즌이 화요일(9/22)에 끝남 → 마지막 주(9/21~9/22)는 다음 날(9/23) 발표 + 시즌 전체 기록
    await freshVisit('2026-09-23');
    t('시즌이 끝난 다음 날 마지막 주 축하 카드가 뜸', await w.isVisible('#awardModal')
      && (await w.textContent('#awardModal .award-winner')).includes('보통님'), await w.isVisible('#awardModal'));
    const hist = await w.textContent('#awardModal .award-history');
    t('마지막 축하 카드에 주간 수상 기록(1~4주차)이 함께',
      ['1주차', '2주차', '3주차', '4주차'].every((x) => hist.includes(x)) && hist.includes('인기왕님') && hist.includes('전달왕님'), hist);
    await w.keyboard.press('Escape');
    await w.waitForTimeout(200);
    box = await feedBox();
    t('시즌이 끝나면 피드 맨 위가 주간 수상 기록으로 바뀜',
      box.includes('주간 수상 기록') && box.includes('2주차') && box.includes('🏆 인기 게시자 인기왕님')
      && box.includes('💌 메신저 전달왕님') && box.includes('4주차') && box.includes('🏆 인기 게시자 보통님'), box);
    t('수상자가 없는 주는 "없음"으로 표시', (await w.textContent('#weeklyAwards .award-history li')).includes('없음'),
      await w.textContent('#weeklyAwards .award-history li'));
    t('시즌 기록으로 바뀌면 새 소식 N', await w.isVisible('#weeklyAwards .award-new'));
    await w.click('#weeklyAwards .award-toggle');
    await w.click('#weeklyAwards .award-history .award-name-link >> text=보통님');
    await w.waitForTimeout(900);
    t('주간 기록의 이름을 눌러도 그 글로 이동', await w.evaluate(() => {
      const el = document.querySelector('#socialFeedList [data-post="d1"]');
      const r = el && el.getBoundingClientRect();
      return !!el && r.top >= 0 && r.bottom <= innerHeight;
    }));
    await w.selectOption('#feedDateSelect', '');
    await w.waitForTimeout(300);

    // 이름을 고른 기기에서 남의 글을 [텍스트 복사]하면 그 글에 복사한 사람이 남는다
    await w.evaluate(() => { navigator.clipboard.writeText = () => Promise.resolve(); });
    await w.selectOption('#participant', { label: '보통' });
    await w.waitForTimeout(400);
    await w.locator('#socialFeedList .share-btn[data-id="a2"]').click();
    await w.waitForTimeout(300);
    await w.locator('#socialFeedList .share-btn[data-id="t1"]').click(); // 본인 글
    await w.waitForTimeout(300);
    const stored = await w.evaluate(() => JSON.parse(localStorage.getItem('comingsoon.reading.v1.submissions')));
    t('남의 글을 복사하면 그 글에 복사한 사람이 기록됨',
      JSON.stringify(stored.find((s) => s.id === 'a2').copiedBy) === JSON.stringify(['w2']), stored.find((s) => s.id === 'a2'));
    t('본인 글 복사는 기록하지 않음', !(stored.find((s) => s.id === 't1').copiedBy || []).length, stored.find((s) => s.id === 't1'));
    t('고른 이름은 이 기기에 기억됨(전체 보기 창에서도 같은 이름으로 셈)',
      (await w.evaluate(() => localStorage.getItem('comingsoon.reading.v1.me'))) === 'w2');
    await wCtx.close();
  }

  await page.screenshot({ path: (process.env.SHOT_DIR || '.') + '/admin.png', fullPage: true });
  await m.screenshot({ path: (process.env.SHOT_DIR || '.') + '/mobile.png', fullPage: true });

  console.log('\nJS 오류:', errs.length ? errs : '없음');
  console.log(`결과: ${pass} pass / ${fail} fail`);
  await browser.close();
  process.exit(fail || errs.length ? 1 : 0);
})();
