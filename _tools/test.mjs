import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appPath = path.join(root, 'quit-app.html');
const csvPath = path.join(root, '_local-data', '导出数据.csv');
const browserPath = 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe';
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-app-test-'));

class Cdp {
  constructor(url) {
    this.nextId = 1;
    this.pending = new Map();
    this.ws = new WebSocket(url);
  }

  async open() {
    await Promise.race([new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    }), new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error('CDP websocket open timeout')), 5000);
    })]);
    const onMessage = raw => {
      if (process.env.BU_TEST_DEBUG) console.error('CDP <-', raw.slice(0, 240));
      const message = JSON.parse(raw);
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    };
    this.ws.addEventListener('message', event => {
      const raw = event.data;
      if (typeof raw === 'string') onMessage(raw);
      else if (typeof raw.text === 'function') raw.text().then(onMessage);
      else onMessage(Buffer.from(raw).toString('utf8'));
    });
    this.ws.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
  }

  call(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 10000);
      this.pending.set(id, {
        resolve(value) {
          clearTimeout(timer);
          resolve(value);
        },
        reject(error) {
          clearTimeout(timer);
          reject(error);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
      if (process.env.BU_TEST_DEBUG) console.error('CDP ->', id, method);
    });
  }

  close() {
    this.ws.close();
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForApp(cdp) {
  for (let i = 0; i < 80; i++) {
    try {
      const result = await cdp.call('Runtime.evaluate', {
        expression: "document.readyState === 'complete' && typeof window.goPage === 'function'",
        returnByValue: true
      });
      if (result.result.value === true) return;
    } catch {}
    await delay(100);
  }
  throw new Error('App did not finish loading');
}

async function evaluate(cdp, expression) {
  const result = await cdp.call('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

function startBrowser() {
  const appUrl = pathToFileURL(appPath).href;
  const child = spawn(browserPath, [
    '--headless=new',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--allow-file-access-from-files',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    appUrl
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Browser did not start:\n${stderr}`)), 15000);
    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (!match) return;
      clearTimeout(timer);
      resolve({ child, port: Number(match[1]) });
    });
    child.once('error', reject);
    child.once('exit', code => {
      if (stderr.includes('DevTools listening on')) return;
      clearTimeout(timer);
      reject(new Error(`Browser exited before DevTools was ready (code ${code}):\n${stderr}`));
    });
  });
}

async function pageSocket(port) {
  for (let i = 0; i < 80; i++) {
    const tabs = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1000)
    }).then(r => r.json()).catch(() => []);
    const tab = tabs.find(item => item.type === 'page' && item.url.startsWith('file:'));
    if (tab) return tab.webSocketDebuggerUrl;
    await delay(100);
  }
  throw new Error('Could not find app page');
}

function staticChecks() {
  const html = fs.readFileSync(appPath, 'utf8');
  assert.equal(html.includes('__APP_STYLES__'), false, 'style placeholder remains');
  assert.equal(html.includes('__APP_SCRIPTS__'), false, 'script placeholder remains');
  assert.doesNotMatch(html, /\son(?:click|change|input|submit)=/i, 'inline event handler remains');
  assert.doesNotMatch(html, /<script\s+[^>]*src=/i, 'external script found');
  assert.doesNotMatch(html, /<link\s+[^>]*href=/i, 'external stylesheet found');

  const registryMatch = html.match(/var APP_ACTION_NAMES = \{([\s\S]*?)\n\};/);
  assert.ok(registryMatch, 'APP_ACTION_NAMES registry missing');
  const registered = new Set(
    [...registryMatch[1].matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:\s*true\s*,?/gm)].map(match => match[1])
  );
  const used = new Set();
  for (const match of html.matchAll(/\bdata-(?:change-)?action="([A-Za-z_$][\w$]*)"/g)) used.add(match[1]);
  for (const match of html.matchAll(/\bactionAttrs\('([A-Za-z_$][\w$]*)'/g)) used.add(match[1]);
  const unregistered = [...used].filter(name => !registered.has(name)).sort();
  assert.deepEqual(unregistered, [], `unregistered app actions: ${unregistered.join(', ')}`);
}

async function run() {
  staticChecks();
  console.log('Starting headless browser...');
  const { child, port } = await startBrowser();
  let cdp;
  try {
    cdp = new Cdp(await pageSocket(port));
    console.log('Connecting to app...');
    await cdp.open();
    await delay(150);
    await waitForApp(cdp);
    await delay(150);
    console.log('Running regression checks...');

    await evaluate(cdp, 'localStorage.clear(); true');
    await cdp.call('Page.reload', { ignoreCache: true });
    await waitForApp(cdp);
    await delay(300);
    const missingActionFunctions = await evaluate(cdp, `Object.keys(APP_ACTION_NAMES).filter(function(name){
      return typeof window[name] !== 'function';
    }).sort()`);
    assert.deepEqual(missingActionFunctions, [], `missing action functions: ${missingActionFunctions.join(', ')}`);

    if (process.env.BU_TEST_DEBUG) {
      const dom = await evaluate(cdp, `['p-home','p-fitness','p-water','p-meals','p-quit','p-todo','p-reminder','p-ledger'].map(function(id){
        var el = document.getElementById(id);
        return { id: id, found: !!el, tag: el && el.tagName, classList: !!(el && el.classList), className: el && el.className };
      })`);
      console.error('DOM', JSON.stringify(dom));
      const loopDiag = await evaluate(cdp, `(function(){
        var out = [];
        each(['p-home'], function(id, index){
          var section = byId(id);
          out.push({
            id: id,
            type: typeof section,
            tag: section && section.tagName,
            classListType: section && typeof section.classList,
            toggleType: section && section.classList && typeof section.classList.toggle
          });
        });
        return out;
      })()`);
      console.error('LOOP', JSON.stringify(loopDiag));
    }

    const navigation = await evaluate(cdp, `(function(){
      goPage(0);
      moveByHorizontalSwipe(-1);
      var homeLocked = page === 0;
      goPage(8);
      moveByHorizontalSwipe(-1);
      var wrappedForward = page === 1;
      goPage(1);
      moveByHorizontalSwipe(1);
      var wrappedBackward = page === 8;
      S.quitDate = Date.now() - 3600000;
      saveS();
      goPage(5);
      goNowView('today');
      moveByHorizontalSwipe(-1);
      var nowSwipeNext = page === 6 && nowView === 'today' &&
        byId('p-ledger').classList.contains('on');
      goPage(5);
      goNowView('today');
      moveByHorizontalSwipe(1);
      var nowSwipePrev = page === 4 && nowView === 'today' &&
        byId('p-quit').classList.contains('on');
      goPage(5);
      goNowView('today');
      byId('p-now').querySelector('.now-tabs [data-now-view="reminder"]').click();
      var nowTapReminder = page === 5 && nowView === 'reminder' &&
        byId('p-reminder').classList.contains('on') &&
        !byId('p-todo').classList.contains('on');
      byId('p-reminder').querySelector('.now-tabs [data-now-view="todo"]').click();
      var nowTapTodo = page === 5 && nowView === 'todo' &&
        byId('p-todo').classList.contains('on') &&
        !byId('p-reminder').classList.contains('on');
      byId('p-todo').querySelector('.now-tabs [data-now-view="today"]').click();
      var nowTapWrap = page === 5 && nowView === 'today' &&
        byId('p-now').classList.contains('on');
      goPage(6);
      moveByHorizontalSwipe(-1);
      var countdownNext = page === 8 &&
        byId('page-pager').querySelector('button.on').textContent.trim() === '盼';
      var pagerLabels = Array.prototype.map.call(
        byId('page-pager').querySelectorAll('button'),
        function(btn){ return btn.textContent.trim(); }
      );
      S.quitDate = Date.now() - 3600000;
      saveS();
      renderQuit();
      goPage(4);
      var breakRect = byId('btn-break').getBoundingClientRect();
      var quitRecordRect = byId('quit-record').getBoundingClientRect();
      var pagerRect = byId('page-pager').getBoundingClientRect();
      var controlsSeparate = breakRect.bottom < pagerRect.top;
      var quitRecordBesideBreak = quitRecordRect.width > 0 &&
        quitRecordRect.right <= breakRect.left + 1;
      var activeQuickLabel = byId('page-pager').querySelector('button.on').textContent.trim();
      var homeFootnoteRemoved = !document.querySelector('.home-footnote');
      var dragTarget = document.createElement('span');
      var dragRow = document.createElement('div');
      dragRow.setAttribute('data-drag-kind', 'todo');
      dragRow.setAttribute('data-drag-state', 'active');
      dragRow.setAttribute('data-drag-id', 'gesture-test');
      dragRow.appendChild(dragTarget);
      goPage(5);
      var handledBack = handleBackNavigation() && page === 0;
      return {
        homeLocked: homeLocked,
        wrappedForward: wrappedForward,
        wrappedBackward: wrappedBackward,
        nowSwipeNext: nowSwipeNext,
        nowSwipePrev: nowSwipePrev,
        nowTapReminder: nowTapReminder,
        nowTapTodo: nowTapTodo,
        nowTapWrap: nowTapWrap,
        countdownNext: countdownNext,
        handledBack: handledBack,
        pagerLabels: pagerLabels,
        controlsSeparate: controlsSeparate,
        quitRecordBesideBreak: quitRecordBesideBreak,
        activeQuickLabel: activeQuickLabel,
        homeFootnoteRemoved: homeFootnoteRemoved,
        dragOwnsHorizontalGesture: targetOwnsHorizontalGesture(dragTarget),
        plainOwnsHorizontalGesture: targetOwnsHorizontalGesture(document.body)
      };
    })()`);
    assert.deepEqual(navigation, {
      homeLocked: true,
      wrappedForward: true,
      wrappedBackward: true,
      nowSwipeNext: true,
      nowSwipePrev: true,
      nowTapReminder: true,
      nowTapTodo: true,
      nowTapWrap: true,
      countdownNext: true,
      handledBack: true,
      pagerLabels: ['练', '水', '饭', '烟', '今', '账', '盼'],
      controlsSeparate: true,
      quitRecordBesideBreak: true,
      activeQuickLabel: '烟',
      homeFootnoteRemoved: true,
      dragOwnsHorizontalGesture: true,
      plainOwnsHorizontalGesture: false
    });

    await cdp.call('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true
    });
    const homeFit = await evaluate(cdp, `(function(){
      goPage(0);
      var home = byId('p-home');
      var cards = home.querySelectorAll('.home-grid .home-card');
      return {
        clientHeight: home.clientHeight,
        scrollHeight: home.scrollHeight,
        cardHeight: cards[0] ? Math.round(cards[0].getBoundingClientRect().height) : 0
      };
    })()`);
    await cdp.call('Emulation.clearDeviceMetricsOverride');
    assert.ok(homeFit.scrollHeight <= homeFit.clientHeight + 1,
      `home requires scrolling: ${homeFit.scrollHeight} > ${homeFit.clientHeight}`);
    assert.ok(homeFit.cardHeight <= 120);

    const meals = await evaluate(cdp, `(function(){
      goPage(3);
      var active = byId('p-meals').classList.contains('on') &&
        document.body.dataset.page === 'meals';
      var pagerLabel = byId('page-pager').querySelector('button.on').textContent.trim();
      var inlineBackfillRemoved = !document.querySelector('.meal-backfill-btn');
      byId('btn-meal-menu').click();
      var menuHasBackfill = !!byId('sheet').querySelector('[data-action="openMealBackfill"]');
      closeSheet();
      var classifications = {
        breakfast: mealTypeForDate(new Date(2026, 10, 9, 6, 30)),
        lunch: mealTypeForDate(new Date(2026, 10, 9, 11, 30)),
        tea: mealTypeForDate(new Date(2026, 10, 9, 15, 10)),
        dinner: mealTypeForDate(new Date(2026, 10, 9, 19, 0)),
        late: mealTypeForDate(new Date(2026, 10, 9, 23, 10))
      };
      var regularWindows = {
        breakfastStart: mealIsRegular('breakfast', new Date(2026, 10, 9, 6, 30)),
        breakfastEnd: mealIsRegular('breakfast', new Date(2026, 10, 9, 9, 0)),
        breakfastLate: mealIsRegular('breakfast', new Date(2026, 10, 9, 9, 30)),
        lunchStart: mealIsRegular('lunch', new Date(2026, 10, 9, 11, 30)),
        lunchEnd: mealIsRegular('lunch', new Date(2026, 10, 9, 13, 0)),
        lunchLate: mealIsRegular('lunch', new Date(2026, 10, 9, 13, 10)),
        dinnerStart: mealIsRegular('dinner', new Date(2026, 10, 9, 17, 30)),
        dinnerEnd: mealIsRegular('dinner', new Date(2026, 10, 9, 19, 30)),
        dinnerLate: mealIsRegular('dinner', new Date(2026, 10, 9, 20, 0))
      };
      var nextLunch = mealNextTargetAt(new Date(2026, 10, 9, 10, 0), []);
      var nextBreakfast = mealNextTargetAt(new Date(2026, 10, 9, 19, 0), [{
        date: '2026-11-09', type: 'dinner'
      }]);
      var currentWindow = mealCountdownTargetAt(new Date(2026, 10, 9, 12, 10), []);
      var now = new Date();
      var todayAt = function(hour, minute){
        return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute);
      };
      recordMealAt(todayAt(12, 5));
      var sheetTitle = byId('sheet').querySelector('h3').textContent.trim();
      var hasEvaluation = byId('sheet').querySelectorAll('.meal-feedback-state').length === 1;
      var hasTip = byId('sheet').querySelectorAll('.meal-tip-card').length === 1;
      var gapMentioned = byId('sheet').querySelector('.meal-feedback-detail').textContent.indexOf('更早的用餐记录') >= 0;
      var foodEditorInSheet = !!byId('sheet').querySelector('.meal-food-editor');
      var foodInputInSheet = !!byId('meal-food-input');
      byId('meal-food-input').value = '粥、鸡蛋';
      byId('sheet').querySelector('[data-action="saveMealFoods"]').click();
      var foodSheetClosed = !byId('sheet').classList.contains('on');
      var foodsStored = JSON.parse(localStorage.getItem(MKEY)).records.filter(function(r){
        return r.foods && r.foods.indexOf('粥') >= 0 && r.foods.indexOf('鸡蛋') >= 0;
      }).length;
      var menuSynced = JSON.parse(localStorage.getItem(MKEY)).menu.indexOf('粥') >= 0;
      recordMealAt(todayAt(15, 10));
      closeSheet();
      recordMealAt(todayAt(23, 10));
      closeSheet();
      var intervalGood = mealMomentReview('lunch', todayAt(11, 30), {
        createdAt: todayAt(8, 0).toISOString()
      });
      var intervalShort = mealMomentReview('lunch', todayAt(11, 30), {
        createdAt: todayAt(10, 45).toISOString()
      });
      var intervalWaitLunch = mealCountdownTargetAt(new Date(2026, 10, 9, 11, 30), [{
        type: 'breakfast', createdAt: '2026-11-09T09:00:00'
      }]);
      var windowOkLunch = mealCountdownTargetAt(new Date(2026, 10, 9, 12, 30), [{
        type: 'breakfast', createdAt: '2026-11-09T09:00:00'
      }]);
      var intervalDinner = mealCountdownTargetAt(new Date(2026, 10, 9, 15, 0), [{
        type: 'lunch', createdAt: '2026-11-09T14:00:00'
      }]);
      var lateButOk = mealMomentReview('lunch', new Date(2026, 10, 9, 13, 30), {
        type: 'breakfast', createdAt: '2026-11-09T09:30:00'
      });
      var backfillDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      openMealBackfill();
      byId('meal-backfill-date').value = mealDateKey(backfillDay);
      byId('meal-backfill-time').value = '18:00';
      saveMealBackfill();
      var backfillTitle = byId('sheet').querySelector('h3').textContent.trim();
      closeSheet();
      openMealDay(wTodayStr());
      var dayRows = byId('sheet').querySelectorAll('.meal-day-row').length;
      var dayGoodDots = byId('sheet').querySelectorAll('.meal-day-dot.good').length;
      var dayWarnDots = byId('sheet').querySelectorAll('.meal-day-dot.warn').length;
      var dayHasDetail = !!byId('sheet').querySelector('.meal-day-row p');
      var dayRowsEditable = byId('sheet').querySelectorAll('.meal-day-row[data-action="openMealFoodEditor"]').length;
      var dayFoodShown = byId('sheet').textContent.indexOf('粥') >= 0;
      closeSheet();
      var parseFoods = mealParseFoods('粥、鸡蛋，豆浆;牛奶').length;
      var menuRows = byId('meal-menu-list').querySelectorAll('.meal-menu-row').length;
      var menuHasPorridge = byId('meal-menu-list').textContent.indexOf('粥') >= 0;
      var menuMealCounts = /共 \\d+ 次/.test(byId('meal-menu-list').textContent) &&
        /午餐 \\d+/.test(byId('meal-menu-list').textContent);
      openAddMealMenuItem();
      byId('meal-menu-new-name').value = '清蒸鱼';
      saveMealMenuItem();
      var menuAfterAdd = JSON.parse(localStorage.getItem(MKEY)).menu.indexOf('清蒸鱼') >= 0;
      var menuRowsAfterAdd = byId('meal-menu-list').querySelectorAll('.meal-menu-row').length;
      var backfillRecord = mealData.records.filter(function(r){ return r.backfill; })[0];
      mealData.menu = mealData.menu.concat(['牛肉面', '三明治', '沙拉', '汉堡', '意面', '寿司']);
      openMealFoodEditor(backfillRecord.id, mealDateKey(backfillDay));
      var picker = byId('sheet').querySelector('.meal-menu-picker');
      var topChips = picker ? picker.querySelectorAll('.meal-menu-top .meal-food-chip').length : 0;
      var more = picker ? picker.querySelector('.meal-menu-more') : null;
      var moreExists = !!more;
      var moreCollapsed = !more || !more.open;
      var moreChips = more ? more.querySelectorAll('.meal-food-chip').length : 0;
      if (more) more.querySelector('summary').click();
      var moreExpanded = !!more && more.open && moreChips >= 1;
      var moreChip = more ? more.querySelector('.meal-food-chip') : null;
      var moreChipText = moreChip ? moreChip.textContent : '';
      if (moreChip) moreChip.click();
      var chipToggleKeepsOpen = !!more && more.open;
      var chipToggledOn = !!(moreChip && moreChip.classList.contains('on'));
      var inputHasChip = byId('meal-food-input').value.indexOf(moreChipText) >= 0;
      byId('meal-food-input').value = '米饭、青菜';
      byId('sheet').querySelector('[data-action="saveMealFoods"]').click();
      var backfillFoodsSaved = (function(){
        var r = mealData.records.filter(function(item){ return item.id === backfillRecord.id; })[0];
        return r && r.foods.indexOf('米饭') >= 0;
      })();
      closeSheet();
      var stored = JSON.parse(localStorage.getItem('meals_app_v1'));
      var rowCount = byId('meal-list').querySelectorAll('.meal-entry').length;
      var regularDot = byId('meal-list').querySelector('.meal-entry[data-regular="true"] .meal-entry-dot');
      var irregularDots = byId('meal-extra-list').querySelectorAll('.meal-entry[data-regular="false"] .meal-entry-dot');
      var typeStripCount = byId('meal-type-strip').querySelectorAll('.meal-type-chip').length;
      var extraBox = byId('meal-extra-box');
      var extraCount = byId('meal-extra-list').querySelectorAll('.meal-entry').length;
      var deleteButton = !!byId('meal-list').querySelector('[data-action="deleteMealRecord"]');
      var homeCopy = byId('home-meal-copy').textContent.trim();
      var timerText = byId('meal-next-timer').textContent.trim();
      var nextWindowText = byId('meal-next-window').textContent.trim();
      var noTomorrowPrompt = !byId('meal-next-time');
      var progressWidth = byId('meal-next-progress').style.width;
      var mealTodayBox = document.querySelector('.meal-today');
      var mealButtonRect = document.querySelector('.meal-record-btn').getBoundingClientRect();
      var mealButtonStyle = getComputedStyle(document.querySelector('.meal-record-btn'));
      var recordsOpenByDefault = mealTodayBox.open;
      mealTodayBox.querySelector('summary').click();
      var recordsCanCollapse = !mealTodayBox.open;
      mealTodayBox.querySelector('summary').click();
      var todayGrade = mealDayGrade(todayAt(12, 0));
      mealCalendarOffset = 0;
      renderMealCalendar();
      var calendarDayClickable = !!document.querySelector('.meal-cal-day[data-action="openMealDay"]');
      var todayCell = byId('meal-calendar-grid').querySelector('.meal-cal-day.today');
      var calendarRedX = !!todayCell.querySelector('.meal-cal-status.red') &&
        !todayCell.querySelector('.meal-cal-status.none');
      var calendarLateDot = !!todayCell.querySelector('.meal-cal-late');
      var savedRecords = mealData.records.slice();
      var fake = function(type, regular, date){
        return { type: type, regular: regular, date: date, createdAt: date + 'T12:00:00.000Z' };
      };
      mealData.records = [fake('breakfast', true, '2026-11-01'), fake('lunch', true, '2026-11-01'), fake('dinner', true, '2026-11-01')];
      var gradeGreen = mealDayGrade(new Date(2026, 10, 1)).grade;
      mealData.records = [fake('breakfast', true, '2026-11-02'), fake('lunch', true, '2026-11-02'), fake('dinner', false, '2026-11-02')];
      var gradeYellow = mealDayGrade(new Date(2026, 10, 2)).grade;
      mealData.records = [fake('breakfast', false, '2026-11-03'), fake('tea', false, '2026-11-03')];
      var gradeNone = mealDayGrade(new Date(2026, 10, 3)).grade;
      mealData.records = savedRecords;
      goPage(0);
      var homeCards = Array.prototype.map.call(document.querySelector('.home-grid').querySelectorAll('.home-card'), function(card){
        return Math.round(card.getBoundingClientRect().height);
      });
      var allHomeCardsEqual = new Set(homeCards).size === 1;
      return {
        active: active,
        pagerLabel: pagerLabel,
        inlineBackfillRemoved: inlineBackfillRemoved,
        menuHasBackfill: menuHasBackfill,
        classifications: classifications,
        regularWindows: regularWindows,
        nextLunchType: nextLunch.type,
        nextLunchRemain: nextLunch.target.getTime() - new Date(2026, 10, 9, 10, 0).getTime(),
        nextBreakfastTomorrow: nextBreakfast.tomorrow && nextBreakfast.type === 'breakfast',
        currentWindowMode: currentWindow.currentWindow,
        currentWindowType: currentWindow.type,
        currentWindowRemain: currentWindow.target.getTime() - new Date(2026, 10, 9, 12, 10).getTime(),
        sheetTitle: sheetTitle,
        hasEvaluation: hasEvaluation,
        hasTip: hasTip,
        gapMentioned: gapMentioned,
        foodEditorInSheet: foodEditorInSheet,
        foodInputInSheet: foodInputInSheet,
        foodSheetClosed: foodSheetClosed,
        foodsStored: foodsStored,
        menuSynced: menuSynced,
        parseFoods: parseFoods,
        menuRows: menuRows,
        menuHasPorridge: menuHasPorridge,
        menuMealCounts: menuMealCounts,
        menuAfterAdd: menuAfterAdd,
        menuRowsAfterAdd: menuRowsAfterAdd,
        dayRowsEditable: dayRowsEditable,
        dayFoodShown: dayFoodShown,
        topChips: topChips,
        moreExists: moreExists,
        moreCollapsed: moreCollapsed,
        moreChips: moreChips,
        moreExpanded: moreExpanded,
        chipToggleKeepsOpen: chipToggleKeepsOpen,
        chipToggledOn: chipToggledOn,
        inputHasChip: inputHasChip,
        backfillFoodsSaved: backfillFoodsSaved,
        intervalGoodGap: intervalGood.gapMinutes,
        intervalGoodTitle: intervalGood.title,
        intervalShortGap: intervalShort.gapMinutes,
        intervalShortTitle: intervalShort.title,
        intervalWaitLunchType: intervalWaitLunch.type,
        intervalWaitLunchWait: intervalWaitLunch.intervalWait,
        intervalWaitLunchRemain: intervalWaitLunch.target.getTime() - new Date(2026, 10, 9, 11, 30).getTime(),
        intervalWaitLunchHint: intervalWaitLunch.hint,
        windowOkLunchMode: windowOkLunch.currentWindow,
        windowOkLunchRemain: windowOkLunch.target.getTime() - new Date(2026, 10, 9, 12, 30).getTime(),
        intervalDinnerRemain: intervalDinner.target.getTime() - new Date(2026, 10, 9, 15, 0).getTime(),
        intervalDinnerHint: intervalDinner.hint,
        lateButOkTitle: lateButOk.title,
        lateButOkRegular: lateButOk.regular,
        dayRows: dayRows,
        dayGoodDots: dayGoodDots,
        dayWarnDots: dayWarnDots,
        dayHasDetail: dayHasDetail,
        calendarDayClickable: calendarDayClickable,
        backfillTitle: backfillTitle,
        storedRecords: stored.records.length,
        rowCount: rowCount,
        regularDotColor: regularDot ? getComputedStyle(regularDot).backgroundColor : '',
        irregularDotCount: irregularDots.length,
        irregularDotColor: irregularDots.length ? getComputedStyle(irregularDots[0]).backgroundColor : '',
        typeStripCount: typeStripCount,
        extraBoxHidden: extraBox.hidden,
        extraBoxOpen: extraBox.open,
        extraCount: extraCount,
        deleteButton: deleteButton,
        homeCopy: homeCopy,
        timerText: timerText,
        nextWindowText: nextWindowText,
        noTomorrowPrompt: noTomorrowPrompt,
        progressWidth: progressWidth,
        recordsOpenByDefault: recordsOpenByDefault,
        recordsCanCollapse: recordsCanCollapse,
        mealButtonSquare: mealButtonRect.width > mealButtonRect.height * 2 &&
          mealButtonStyle.borderRadius !== '50%',
        todayGrade: todayGrade.grade,
        todayLate: todayGrade.late,
        calendarRedX: calendarRedX,
        calendarLateDot: calendarLateDot,
        gradeGreen: gradeGreen,
        gradeYellow: gradeYellow,
        gradeNone: gradeNone,
        allHomeCardsEqual: allHomeCardsEqual
      };
    })()`);
    assert.equal(meals.active, true);
    assert.equal(meals.pagerLabel, '饭');
    assert.equal(meals.inlineBackfillRemoved, true);
    assert.equal(meals.menuHasBackfill, true);
    assert.deepEqual(meals.classifications, {
      breakfast: 'breakfast',
      lunch: 'lunch',
      tea: 'tea',
      dinner: 'dinner',
      late: 'late'
    });
    assert.deepEqual(meals.regularWindows, {
      breakfastStart: true,
      breakfastEnd: true,
      breakfastLate: false,
      lunchStart: true,
      lunchEnd: true,
      lunchLate: false,
      dinnerStart: true,
      dinnerEnd: true,
      dinnerLate: false
    });
    assert.equal(meals.nextLunchType, 'lunch');
    assert.equal(meals.nextLunchRemain, 1.5 * 3600000);
    assert.equal(meals.nextBreakfastTomorrow, true);
    assert.equal(meals.currentWindowMode, true);
    assert.equal(meals.currentWindowType, 'lunch');
    assert.equal(meals.currentWindowRemain, 50 * 60000);
    assert.equal(meals.sheetTitle, '午餐 · 12:05');
    assert.equal(meals.hasEvaluation, true);
    assert.equal(meals.hasTip, true);
    assert.equal(meals.gapMentioned, true);
    assert.equal(meals.foodEditorInSheet, true);
    assert.equal(meals.foodInputInSheet, true);
    assert.equal(meals.foodSheetClosed, true);
    assert.equal(meals.foodsStored, 1);
    assert.equal(meals.menuSynced, true);
    assert.equal(meals.parseFoods, 4);
    assert.ok(meals.menuRows >= 1);
    assert.equal(meals.menuHasPorridge, true);
    assert.equal(meals.menuMealCounts, true);
    assert.equal(meals.menuAfterAdd, true);
    assert.equal(meals.menuRowsAfterAdd, meals.menuRows + 1);
    assert.ok(meals.dayRowsEditable >= 1);
    assert.equal(meals.dayFoodShown, true);
    assert.equal(meals.topChips, 5);
    assert.equal(meals.moreExists, true);
    assert.equal(meals.moreCollapsed, true);
    assert.ok(meals.moreChips >= 1);
    assert.equal(meals.moreExpanded, true);
    assert.equal(meals.chipToggleKeepsOpen, true);
    assert.equal(meals.chipToggledOn, true);
    assert.equal(meals.inputHasChip, true);
    assert.equal(meals.backfillFoodsSaved, true);
    assert.equal(meals.intervalGoodGap, 210);
    assert.equal(meals.intervalGoodTitle, '吃得规律');
    assert.equal(meals.intervalShortGap, 45);
    assert.equal(meals.intervalShortTitle, '间隔有点近');
    assert.equal(meals.intervalWaitLunchType, 'lunch');
    assert.equal(meals.intervalWaitLunchWait, true);
    assert.equal(meals.intervalWaitLunchRemain, 60 * 60000);
    assert.ok(meals.intervalWaitLunchHint.indexOf('早餐到午餐') >= 0);
    assert.equal(meals.windowOkLunchMode, true);
    assert.equal(meals.windowOkLunchRemain, 30 * 60000);
    assert.equal(meals.intervalDinnerRemain, 3.5 * 3600000);
    assert.ok(meals.intervalDinnerHint.indexOf('午餐到晚餐') >= 0);
    assert.equal(meals.lateButOkTitle, '时间略晚，间隔合适');
    assert.equal(meals.lateButOkRegular, false);
    assert.ok(meals.dayRows >= 3);
    assert.ok(meals.dayGoodDots >= 1);
    assert.ok(meals.dayWarnDots >= 2);
    assert.equal(meals.dayHasDetail, true);
    assert.equal(meals.calendarDayClickable, true);
    assert.equal(meals.backfillTitle, '补记 · 晚餐 · 18:00');
    assert.equal(meals.storedRecords, 4);
    assert.equal(meals.rowCount, 1);
    assert.equal(meals.regularDotColor, 'rgb(72, 172, 124)');
    assert.equal(meals.irregularDotCount, 2);
    assert.equal(meals.irregularDotColor, 'rgb(210, 167, 68)');
    assert.equal(meals.typeStripCount, 3);
    assert.equal(meals.extraBoxHidden, false);
    assert.equal(meals.extraBoxOpen, false);
    assert.equal(meals.extraCount, 2);
    assert.equal(meals.deleteButton, true);
    assert.equal(meals.homeCopy, '今天 3 顿 · 最近 夜宵');
    assert.match(meals.timerText, /^\d{2}:\d{2}:\d{2}$/);
    assert.match(meals.nextWindowText, /^理想 \d{2}:\d{2}–\d{2}:\d{2}$/);
    assert.equal(meals.noTomorrowPrompt, true);
    assert.match(meals.progressWidth, /^\d+(?:\.\d+)?%$/);
    assert.equal(meals.recordsOpenByDefault, true);
    assert.equal(meals.recordsCanCollapse, true);
    assert.equal(meals.mealButtonSquare, true);
    assert.equal(meals.todayGrade, 'red');
    assert.equal(meals.todayLate, true);
    assert.equal(meals.calendarRedX, true);
    assert.equal(meals.calendarLateDot, true);
    assert.equal(meals.gradeGreen, 'green');
    assert.equal(meals.gradeYellow, 'yellow');
    assert.equal(meals.gradeNone, 'none');
    assert.equal(meals.allHomeCardsEqual, true);

    const alcohol = await evaluate(cdp, `(function(){
      S.yanView = 'drink';
      saveS();
      goPage(4);
      var active = byId('p-quit').classList.contains('on') &&
        document.body.dataset.page === 'quit' &&
        !byId('yan-drink-panel').classList.contains('off') &&
        byId('yan-quit-panel').classList.contains('off');
      var pagerLabel = byId('page-pager').querySelector('button.on').textContent.trim();
      var brandLabel = byId('quit-brand-txt').textContent;
      var hintLabel = byId('yan-hint').textContent;
      var pillRemoved = !document.getElementById('btn-yan-pill');
      var todayCollapsed = !byId('alcohol-today-records').open;
      var calculated = alcoholGramsFor(500, 4.5);
      openAlcoholRecordForm();
      pickAlcoholType('beer');
      byId('alcohol-abv').value = '4.5';
      byId('alcohol-volume').value = '500';
      updateAlcoholFormPreview();
      var preview = byId('alcohol-form-grams').textContent.trim();
      saveAlcoholRecord();
      var feedback = byId('sheet').textContent;
      var feedbackHasWarning = byId('sheet').querySelectorAll('.alcohol-feedback-tip').length === 1;
      closeSheet();
      var stored = JSON.parse(localStorage.getItem(ALKEY));
      var knowledgeText = byId('yan-drink-panel').querySelector('.alcohol-knowledge').textContent;
      var soberDuration = byId('alcohol-sober-duration').textContent.trim();
      var soberStage = byId('alcohol-sober-stage').textContent.trim();
      var soberRing = byId('alcohol-sober-ring');
      var soberProgress = soberRing ? parseFloat(soberRing.style.strokeDashoffset) || 0 : 0;
      var soberRingPct = byId('alcohol-sober-ring-pct').textContent.trim();
      openAlcoholRecoveryStages();
      var recoveryStageRows = byId('sheet').querySelectorAll('.alcohol-stage-row').length;
      closeSheet();
      var today = new Date();
      var todayKey = alcoholDateKey(today);
      var monthPrefix = todayKey.slice(0, 7);
      var monthGrams = alcoholTotals(stored.records.filter(function(record){
        return record.date.indexOf(monthPrefix) === 0;
      })).grams;
      var calendarRow = Array.prototype.find.call(
        byId('alcohol-calendar-grid').querySelectorAll('[data-action="openAlcoholDay"]'),
        function(button){ return button.getAttribute('data-args') === JSON.stringify([todayKey]); }
      );
      openAlcoholDay(todayKey);
      var dayRows = byId('sheet').querySelectorAll('.alcohol-day-row').length;
      closeSheet();
      var past = new Date();
      past.setDate(past.getDate() - 40);
      var pastKey = alcoholDateKey(past);
      openAlcoholBackfillForm();
      byId('alcohol-backfill-date').value = pastKey;
      byId('alcohol-backfill-time').value = '20:15';
      pickAlcoholType('wine');
      byId('alcohol-abv').value = '12';
      byId('alcohol-volume').value = '200';
      saveAlcoholBackfill();
      var backfillFeedback = byId('sheet').textContent;
      closeSheet();
      byId('btn-set').click();
      var menuBackfillLabel = byId('sheet').querySelector('[data-action="openAlcoholBackfillForm"] b').textContent.trim();
      closeSheet();
      var storedAfterBackfill = JSON.parse(localStorage.getItem(ALKEY));
      var backfilled = storedAfterBackfill.records.filter(function(record){
        return record.backfill && record.date === pastKey;
      })[0];
      return {
        active: active,
        pagerLabel: pagerLabel,
        brandLabel: brandLabel, hintLabel: hintLabel, pillRemoved: pillRemoved,
        todayCollapsed: todayCollapsed,
        calculated: calculated,
        preview: preview,
        feedbackHasTip: feedbackHasWarning && feedback.indexOf('纯酒精') >= 0,
        feedbackHasStandardUnit: feedback.indexOf('标准杯') >= 0,
        stored: stored.records.length,
        summary: byId('alcohol-today-grams').textContent.trim(),
        monthSummary: byId('alcohol-month-grams').textContent.trim(),
        monthGrams: monthGrams,
        knowledgeRows: byId('yan-drink-panel').querySelectorAll('.alcohol-knowledge div').length,
        knowledgeHasBodyEffect: knowledgeText.indexOf('反应速度') >= 0 &&
          knowledgeText.indexOf('急性酒精中毒') >= 0,
        soberDuration: soberDuration,
        soberStage: soberStage,
        soberProgress: soberProgress,
        soberRingPct: soberRingPct,
        recoveryStageRows: recoveryStageRows,
        recoveryStagesLabel: byId('yan-drink-panel').querySelector('[data-action="openAlcoholRecoveryStages"]').textContent.trim(),
        menuLabel: byId('btn-set').textContent.trim(),
        menuBackfillLabel: menuBackfillLabel,
        listRows: byId('alcohol-list').querySelectorAll('.alcohol-record').length,
        calendarFound: !!calendarRow,
        dayRows: dayRows,
        backfillStored: !!backfilled,
        backfillType: backfilled && backfilled.type,
        backfillTime: backfilled && backfilled.time,
        backfillGrams: backfilled && backfilled.alcoholGrams,
        backfillFeedback: backfillFeedback.indexOf('已补记') >= 0
      };
    })()`);
    assert.equal(alcohol.active, true);
    assert.equal(alcohol.pagerLabel, '烟');
    assert.equal(alcohol.brandLabel, '酒');
    assert.equal(alcohol.hintLabel, '轻触');
    assert.equal(alcohol.pillRemoved, true);
    assert.equal(alcohol.todayCollapsed, true);
    assert.equal(alcohol.calculated, 17.75);
    assert.equal(alcohol.preview, '约 17.8 g 纯酒精');
    assert.equal(alcohol.feedbackHasTip, true);
    assert.equal(alcohol.feedbackHasStandardUnit, false);
    assert.equal(alcohol.stored, 1);
    assert.equal(alcohol.summary, '17.8');
    assert.equal(alcohol.monthSummary, '17.8');
    assert.equal(alcohol.monthGrams, 17.75);
    assert.equal(alcohol.knowledgeRows, 4);
    assert.equal(alcohol.knowledgeHasBodyEffect, true);
    assert.notEqual(alcohol.soberDuration, '还没有记录');
    assert.equal(alcohol.soberStage, '刚刚停下');
    assert.ok(alcohol.soberProgress >= 0);
    assert.match(alcohol.soberRingPct, /^\d+%$/);
    assert.equal(alcohol.recoveryStageRows, 7);
    assert.equal(alcohol.recoveryStagesLabel, '查看全部身体状态');
    assert.equal(alcohol.menuLabel, '⋮');
    assert.equal(alcohol.menuBackfillLabel, '补记饮酒记录');
    assert.equal(alcohol.listRows, 1);
    assert.equal(alcohol.calendarFound, true);
    assert.equal(alcohol.dayRows, 1);
    assert.equal(alcohol.backfillStored, true);
    assert.equal(alcohol.backfillType, 'wine');
    assert.equal(alcohol.backfillTime, '20:15');
    assert.equal(alcohol.backfillGrams, 18.94);
    assert.equal(alcohol.backfillFeedback, true);

    const countdown = await evaluate(cdp, `(function(){
      goPage(8);
      var active = byId('p-countdown').classList.contains('on') &&
        document.body.dataset.page === 'countdown';
      var pagerLabel = byId('page-pager').querySelector('button.on').textContent.trim();
      var brandLabel = byId('quit-brand-txt').textContent;
      var hintLabel = byId('yan-hint').textContent;
      var pillRemoved = !document.getElementById('btn-yan-pill');
      var defaults = countdownData.items.length;
      var groups = countdownData.groups.length;
      var chunjieSolar = countdownSolarDate({ calendar: 'lunar', month: 1, day: 1 }, 2026);
      var lunarOk = chunjieSolar && chunjieSolar.year === 2026 &&
        chunjieSolar.month === 2 && chunjieSolar.day === 17;
      var lunarLabelOk = cdLunarDateLabel(1, 1) === '农历 正月初一' &&
        cdLunarDateLabel(1, 15) === '农历 正月十五' &&
        cdLunarDateLabel(8, 15) === '农历 八月十五' &&
        cdLunarDateLabel(1, 5) === '农历 正月初五' &&
        cdLunarDateLabel(1, 21) === '农历 正月廿一';
      var addTop = !!document.querySelector('.cd-add-top');
      var bottomAddRemoved = !document.querySelector('.countdown-add');
      var now2026 = new Date(2026, 11, 2);
      var festivalOcc = countdownOccurrence(
        { id: 't1', name: '元旦', calendar: 'solar', month: 1, day: 1, groupId: 'festival' }, now2026);
      var eventOcc = countdownOccurrence(
        { id: 't2', name: '旧事件', calendar: 'solar', month: 1, day: 1, groupId: 'event' }, now2026);
      var chunjieOcc = countdownOccurrence(
        { id: 't3', name: '春节', calendar: 'lunar', month: 1, day: 1, groupId: 'festival' }, now2026);
      var monthLabelOk = countdownDateLabel(
        { id: 't4', name: '测试', calendar: 'solar', month: 12, day: 28, groupId: 'birthday' },
        new Date(2026, 11, 28)
      ) === '公历 12月28日';
      var onceLabelOk = countdownDateLabel(
        { id: 't5', name: '未来事件', calendar: 'solar', month: 5, day: 1, year: 2027, groupId: 'event' },
        new Date(2027, 4, 1)
      ) === '2027年 公历 5月1日';
      var lunarSolarLabelOk = countdownDateLabel(
        { id: 't7', name: '春节', calendar: 'lunar', month: 1, day: 1, groupId: 'festival' },
        new Date(2026, 1, 17)
      ) === '公历 2月17日 · 农历 正月初一';
      var event2027 = countdownOccurrence(
        { id: 't6', name: '考试', calendar: 'solar', month: 6, day: 7, year: 2027, groupId: 'event' }, now2026);
      var heroDays = byId('countdown-next-days').textContent.trim();
      var heroHasNumber = /^[0-9]+$/.test(heroDays);
      var listRows = byId('countdown-list').querySelectorAll('.cd-row').length;
      var homeCopy = byId('home-countdown-copy').textContent.trim();
      openCountdownAddForm();
      byId('cd-name').value = '给妈妈过生日';
      setCountdownGroup('birthday');
      byId('cd-month').value = '12';
      byId('cd-day').value = '28';
      saveCountdownItem();
      var afterAdd = countdownData.items.length;
      var stored = JSON.parse(localStorage.getItem(COUNTDOWN_KEY));
      var added = stored.items.filter(function(it){ return it.name === '给妈妈过生日'; })[0];
      openCountdownAddForm();
      var yearHiddenForYearly = byId('cd-year-cell').style.display === 'none';
      setCountdownGroup('event');
      var yearShownForOnce = byId('cd-year-cell').style.display !== 'none' &&
        !!document.getElementById('cd-year');
      byId('cd-name').value = '高考';
      byId('cd-month').value = '6';
      byId('cd-day').value = '7';
      byId('cd-year').value = '2027';
      saveCountdownItem();
      var eventStored = JSON.parse(localStorage.getItem(COUNTDOWN_KEY)).items
        .filter(function(it){ return it.name === '高考'; })[0];
      var eventFuture = eventStored && eventStored.year === 2027 &&
        countdownOccurrence(eventStored, now2026).state === 'future';
      var birthdayItem = countdownData.items.filter(function(it){ return it.name === '给妈妈过生日'; })[0];
      birthdayItem.pinned = true;
      saveCountdownState();
      renderCountdownPage();
      var firstRowName = byId('countdown-list').querySelector('.cd-row .cd-main b').textContent.trim();
      var firstRowTag = byId('countdown-list').querySelector('.cd-row .cd-tag').textContent.trim();
      birthdayItem.hidden = true;
      saveCountdownState();
      renderCountdownPage();
      var pinnedGoneFromMain = Array.prototype.every.call(
        byId('countdown-list').querySelectorAll('.cd-row .cd-main b'),
        function(b){ return b.textContent.trim() !== '给妈妈过生日'; }
      );
      var hiddenBoxVisible = byId('cd-hidden').style.display !== 'none' &&
        byId('cd-hidden').textContent.indexOf('给妈妈过生日') >= 0;
      var hiddenCount = byId('cd-hidden-list').querySelectorAll('.cd-row').length;
      birthdayItem.pinned = false;
      birthdayItem.hidden = false;
      saveCountdownState();
      renderCountdownPage();
      var filterBtn = byId('btn-cd-filter');
      var filterBtnExists = !!filterBtn;
      filterBtn.click();
      var filterSheetOpen = byId('sheet').classList.contains('on');
      var birthdayFilterBtn = Array.prototype.filter.call(
        byId('sheet').querySelectorAll('[data-action="setCountdownFilter"]'),
        function(btn){ return JSON.parse(btn.getAttribute('data-args'))[0] === 'birthday'; }
      )[0];
      birthdayFilterBtn.click();
      var birthdayRows = byId('countdown-list').querySelectorAll('.cd-row');
      var filterApplied = countdownData.filterGroupId === 'birthday' &&
        birthdayRows.length > 0 &&
        Array.prototype.every.call(birthdayRows, function(row){
          return row.querySelector('.cd-tag').textContent.indexOf('生日') >= 0;
        }) &&
        byId('btn-cd-filter').textContent.indexOf('生日') >= 0;
      var filteredCount = birthdayRows.length;
      setCountdownFilter('');
      var filterCleared = countdownData.filterGroupId === '' &&
        byId('countdown-list').querySelectorAll('.cd-row').length > filteredCount &&
        byId('btn-cd-filter').textContent.indexOf('全部') >= 0;
      openCountdownGroups();
      var groupRows = byId('sheet').querySelectorAll('.cd-group-list .settings-row').length;
      closeSheet();
      openCountdownGroupForm();
      byId('cd-group-name').value = '纪念日';
      setCountdownGroupKind('yearly');
      saveCountdownGroup();
      var groups2 = countdownData.groups.length;
      var hasJinian = countdownData.groups.some(function(g){ return g.name === '纪念日'; });
      toggleYanView();
      var hintQuit = byId('yan-hint').textContent;
      var quitPanelVisible = !byId('yan-quit-panel').classList.contains('off');
      toggleYanView();
      var hintDrink = byId('yan-hint').textContent;
      return {
        active: active, pagerLabel: pagerLabel,
        defaults: defaults, groups: groups, lunarOk: lunarOk,
        festivalDays: festivalOcc.days, festivalState: festivalOcc.state,
        eventState: eventOcc.state, chunjieDays: chunjieOcc.days,
        heroHasNumber: heroHasNumber, listRows: listRows, homeCopy: homeCopy,
        heroDays: heroDays, heroUnit: byId('countdown-next-unit').textContent.trim(),
        heroName: byId('countdown-next-name').textContent.trim(),
        monthLabelOk: monthLabelOk, onceLabelOk: onceLabelOk, lunarSolarLabelOk: lunarSolarLabelOk,
        event2027Future: event2027 && event2027.state === 'future',
        yearHiddenForYearly: yearHiddenForYearly, yearShownForOnce: yearShownForOnce,
        eventStoredYear: eventStored && eventStored.year, eventFuture: eventFuture,
        lunarLabelOk: lunarLabelOk, addTop: addTop, bottomAddRemoved: bottomAddRemoved,
        firstRowName: firstRowName, firstRowTag: firstRowTag,
        pinnedGoneFromMain: pinnedGoneFromMain, hiddenBoxVisible: hiddenBoxVisible,
        hiddenCount: hiddenCount,
        filterBtnExists: filterBtnExists, filterSheetOpen: filterSheetOpen,
        filterApplied: filterApplied, filterCleared: filterCleared,
        afterAdd: afterAdd, added: !!added, addedGroup: added && added.groupId,
        groupRows: groupRows, groups2: groups2, hasJinian: hasJinian,
        hintQuit: hintQuit, quitPanelVisible: quitPanelVisible, hintDrink: hintDrink,
        brandLabel: brandLabel, hintLabel: hintLabel, pillRemoved: pillRemoved
      };
    })()`);
    assert.equal(countdown.active, true);
    assert.equal(countdown.pagerLabel, '盼');
    assert.equal(countdown.defaults, 10);
    assert.equal(countdown.groups, 3);
    assert.equal(countdown.lunarOk, true);
    assert.equal(countdown.lunarLabelOk, true);
    assert.equal(countdown.addTop, true);
    assert.equal(countdown.bottomAddRemoved, true);
    assert.equal(countdown.festivalDays, 30);
    assert.equal(countdown.festivalState, 'future');
    assert.equal(countdown.eventState, 'past');
    assert.equal(countdown.chunjieDays, 66);
    assert.equal(countdown.monthLabelOk, true);
    assert.equal(countdown.onceLabelOk, true);
    assert.equal(countdown.lunarSolarLabelOk, true);
    assert.equal(countdown.event2027Future, true);
    assert.equal(countdown.heroHasNumber, true, 'hero=' + countdown.heroDays + ' ' + countdown.heroUnit + ' ' + countdown.heroName);
    assert.ok(countdown.listRows >= 10, 'listRows=' + countdown.listRows);
    assert.ok(countdown.homeCopy.indexOf('下一个') >= 0 || countdown.homeCopy.indexOf('今天') >= 0);
    assert.equal(countdown.afterAdd, 11);
    assert.equal(countdown.added, true);
    assert.equal(countdown.addedGroup, 'birthday');
    assert.equal(countdown.yearHiddenForYearly, true);
    assert.equal(countdown.yearShownForOnce, true);
    assert.equal(countdown.eventStoredYear, 2027);
    assert.equal(countdown.eventFuture, true);
    assert.equal(countdown.firstRowName, '给妈妈过生日');
    assert.ok(countdown.firstRowTag.indexOf('置顶') >= 0);
    assert.equal(countdown.pinnedGoneFromMain, true);
    assert.equal(countdown.hiddenBoxVisible, true);
    assert.equal(countdown.hiddenCount, 1);
    assert.equal(countdown.filterBtnExists, true);
    assert.equal(countdown.filterSheetOpen, true);
    assert.equal(countdown.filterApplied, true);
    assert.equal(countdown.filterCleared, true);
    assert.ok(countdown.groupRows >= 3);
    assert.equal(countdown.groups2, 4);
    assert.equal(countdown.hasJinian, true);
    assert.equal(countdown.hintQuit, '轻触');
    assert.equal(countdown.quitPanelVisible, true);
    assert.equal(countdown.hintDrink, '轻触');
    assert.equal(countdown.brandLabel, '酒');
    assert.equal(countdown.hintLabel, '轻触');
    assert.equal(countdown.pillRemoved, true);

    const settingsPage = await evaluate(cdp, `(function(){
      var originalNative = window.AppNative;
      var calls = 0;
      var cleanupCalls = 0;
      window.AppNative = {
        checkForUpdates: function(){ calls++; },
        cleanupOldBackups: function(keep){ cleanupCalls++; return keep === 2 ? 2 : -1; }
      };
      byId('btn-app-settings').click();
      var opened = byId('p-settings').classList.contains('on') &&
        document.body.dataset.page === 'settings';
      byId('btn-home-layout-honeycomb').click();
      var honeycombApplied = document.querySelector('.home-grid').getAttribute('data-layout') === 'honeycomb' &&
        byId('home-layout-honeycomb-state').textContent.trim() === '使用中';
      var honeycombSaved = JSON.parse(localStorage.getItem(HOME_LAYOUT_KEY)) === 'honeycomb';
      var countdownHiddenInHoneycomb = getComputedStyle(document.querySelector('.countdown-card')).display === 'none';
      var tileClip = getComputedStyle(document.querySelector('.home-grid .home-card')).clipPath.indexOf('polygon') === 0;
      var honeyGridRect = document.querySelector('.home-grid').getBoundingClientRect();
      var honeyCardRect = document.querySelector('.home-grid .home-card').getBoundingClientRect();
      var honeycombAdaptive = Math.abs(honeyCardRect.width / honeyGridRect.width - .4) < .015 &&
        Math.abs(honeyGridRect.height / honeyGridRect.width - 1.134) < .03;
      byId('btn-home-layout-facet').click();
      var facetApplied = document.querySelector('.home-grid').getAttribute('data-layout') === 'facet' &&
        byId('home-layout-facet-state').textContent.trim() === '使用中';
      var facetClip = getComputedStyle(document.querySelector('.home-grid .home-card')).clipPath.indexOf('polygon') === 0;
      var countdownHiddenInFacet = getComputedStyle(document.querySelector('.countdown-card')).display === 'none';
      byId('btn-home-layout-classic').click();
      var classicRestored = document.querySelector('.home-grid').getAttribute('data-layout') === 'classic';
      var emptyCard = document.querySelector('.home-grid .home-card-empty');
      var fitnessCard = document.querySelector('.home-grid .fitness-card');
      var countdownCard = document.querySelector('.home-grid .countdown-card');
      var nowCard = document.querySelector('.home-grid .now-card');
      var emptyNormal = !!emptyCard &&
        Math.abs(emptyCard.getBoundingClientRect().width - fitnessCard.getBoundingClientRect().width) < 1 &&
        Math.abs(emptyCard.getBoundingClientRect().height - fitnessCard.getBoundingClientRect().height) < 1;
      var nowCardOk = !!nowCard &&
        nowCard.querySelector('.home-icon').textContent.trim() === '今' &&
        nowCard.querySelector('b').textContent.trim() === '今天';
      var countdownBesideEmpty = countdownCard.nextElementSibling === emptyCard &&
        countdownCard.getBoundingClientRect().left < emptyCard.getBoundingClientRect().left &&
        Math.abs(countdownCard.getBoundingClientRect().top - emptyCard.getBoundingClientRect().top) < 1 &&
        countdownCard.querySelector('.home-icon').textContent.trim() === '盼' &&
        countdownCard.querySelector('b').textContent.trim() === '期盼' &&
        Math.abs(countdownCard.getBoundingClientRect().width - emptyCard.getBoundingClientRect().width) < 1 &&
        Math.abs(countdownCard.getBoundingClientRect().height - emptyCard.getBoundingClientRect().height) < 1;
      var dataActions = byId('p-settings').querySelectorAll('[data-action="exportAppBackup"], [data-action="chooseAppBackup"]').length;
      var cleanupButton = byId('p-settings').querySelector('[data-action="requestCleanupOldBackups"]');
      cleanupButton.click();
      var cleanupConfirmOpened = byId('sheet').classList.contains('on');
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      byId('p-settings').querySelector('[data-action="openAboutSheet"]').click();
      var aboutOpened = byId('sheet').classList.contains('on');
      var changelogCount = byId('sheet').querySelectorAll('.changelog-entry').length;
      var aboutVersion = byId('sheet').querySelector('.about-current b').textContent.trim();
      var updateBackupExposed = typeof window.exportUpdateBackup === 'function';
      closeSheet();
      byId('p-settings').querySelector('[data-action="checkAppUpdate"]').click();
      var handledBack = handleBackNavigation();
      var returnedHome = !settingsOpen && page === 0 && byId('p-home').classList.contains('on');
      window.AppNative = originalNative;
      return {
        opened: opened,
        honeycombApplied: honeycombApplied,
        honeycombSaved: honeycombSaved,
        countdownHiddenInHoneycomb: countdownHiddenInHoneycomb,
        tileClip: tileClip,
        honeycombAdaptive: honeycombAdaptive,
        facetApplied: facetApplied,
        facetClip: facetClip,
        countdownHiddenInFacet: countdownHiddenInFacet,
        classicRestored: classicRestored,
        emptyNormal: emptyNormal,
        nowCardOk: nowCardOk,
        countdownBesideEmpty: countdownBesideEmpty,
        dataActions: dataActions,
        cleanupButton: !!cleanupButton,
        cleanupConfirmOpened: cleanupConfirmOpened,
        cleanupCalls: cleanupCalls,
        aboutOpened: aboutOpened,
        changelogCount: changelogCount,
        aboutVersion: aboutVersion,
        updateBackupExposed: updateBackupExposed,
        updateCalls: calls,
        handledBack: handledBack,
        returnedHome: returnedHome
      };
    })()`);
    assert.deepEqual(settingsPage, {
      opened: true,
      honeycombApplied: true,
      honeycombSaved: true,
      countdownHiddenInHoneycomb: true,
      tileClip: true,
      honeycombAdaptive: true,
      facetApplied: true,
      facetClip: true,
      countdownHiddenInFacet: true,
      classicRestored: true,
      emptyNormal: true,
      nowCardOk: true,
      countdownBesideEmpty: true,
      dataActions: 2,
      cleanupButton: true,
      cleanupConfirmOpened: true,
      cleanupCalls: 1,
      aboutOpened: true,
      changelogCount: 89,
      aboutVersion: '6.1.4',
      updateBackupExposed: true,
      updateCalls: 1,
      handledBack: true,
      returnedHome: true
    });

    const visitStats = await evaluate(cdp, `(function(){
      var originalNative = window.AppNative;
      window.AppNative = {
        getAppVisitStats: function(){ return '{"total":128,"today":3}'; }
      };
      renderVisitStats();
      var text = byId('home-visit-count').textContent.trim();
      var copyText = byId('home-visit-copy').textContent.trim();
      var visible = !byId('home-visit-stats').hidden;
      var belowTitle = !!byId('home-visit-stats').closest('.home-hero');
      var homeMarkRestored = document.querySelector('.home-mark') &&
        document.querySelector('.home-mark').textContent.indexOf('补') >= 0 &&
        document.querySelector('.home-mark').textContent.indexOf('人生难求圆满') >= 0;
      var copyBelowCount = byId('home-visit-count').nextElementSibling === byId('home-visit-copy');
      window.AppNative = originalNative;
      renderVisitStats();
      return {
        text: text,
        copyText: copyText,
        belowTitle: belowTitle,
        homeMarkRestored: homeMarkRestored,
        copyBelowCount: copyBelowCount,
        yBankSize: Object.keys(VISIT_Y_COPY).length,
        yAllFive: Object.keys(VISIT_Y_COPY).every(function(key){
          return VISIT_Y_COPY[key].length === 5;
        }),
        visible: visible,
        previewVisible: !byId('home-visit-stats').hidden,
        previewHasText: byId('home-visit-count').textContent.indexOf('此间相逢 ') === 0
      };
    })()`);
    assert.equal(visitStats.text, '此间相逢 128 次 · 今日 3 次');
    assert.ok(visitStats.copyText.length > 0);
    assert.equal(visitStats.belowTitle, true);
    assert.equal(visitStats.homeMarkRestored, true);
    assert.equal(visitStats.copyBelowCount, true);
    assert.equal(visitStats.yBankSize, 20);
    assert.equal(visitStats.yAllFive, true);
    assert.equal(visitStats.visible, true);
    assert.equal(visitStats.previewVisible, true);
    assert.equal(visitStats.previewHasText, true);

    const quitRecord = await evaluate(cdp, `(function(){
      var original = JSON.parse(JSON.stringify(S));
      var now = Date.now();
      S.quitDate = now - 5 * 86400000;
      S.quitHistory = [{
        startedAt: now - 30 * 86400000,
        endedAt: now - 20 * 86400000,
        durationMs: 10 * 86400000
      }];
      renderQuit();
      var historical = byId('quit-record').textContent;
      S.quitHistory = [{
        startedAt: now - 10 * 86400000,
        endedAt: now - 8 * 86400000,
        durationMs: 2 * 86400000
      }];
      renderQuit();
      var currentLongest = byId('quit-record').textContent;
      S.quitHistory = [];
      renderQuit();
      var firstJourney = byId('quit-record').textContent;
      S = original;
      saveS();
      renderQuit();
      return {
        historical: historical,
        currentLongest: currentLongest,
        firstJourney: firstJourney
      };
    })()`);
    assert.ok(quitRecord.historical.indexOf('最久 10 天') >= 0);
    assert.ok(quitRecord.historical.indexOf('上次破戒') < 0);
    assert.ok(/\d{4}\.\d{2}\.\d{2}/.test(quitRecord.historical));
    assert.ok(quitRecord.currentLongest.indexOf('你第一次走这么远') >= 0);
    assert.ok(quitRecord.firstJourney.indexOf('你第一次走这么远') >= 0);

    const smokeView = await evaluate(cdp, `(function(){
      var original = JSON.parse(JSON.stringify(S));
      S.yanView = 'quit';
      S.smokeStart = Date.now() - 2 * 86400000 - 3600000;
      S.smokeCount = 5;
      S.smokeView = true;
      renderQuitPage();
      var brandSmoke = byId('quit-brand-txt').textContent;
      var hintSmoke = byId('yan-hint').textContent;
      var countText = byId('smoke-count').textContent;
      var metaText = byId('smoke-meta').textContent;
      var smokeVisible = !byId('smoke-textblock').classList.contains('off');
      var quitHidden = byId('quit-textblock').classList.contains('off');
      var recordTop = byId('quit-record').textContent;
      var startBefore = S.smokeStart;
      var beforeBreak = S.smokeCount;
      doBreak();
      var afterBreak = S.smokeCount;
      var startKept = S.smokeStart === startBefore;
      toggleSmokeView();
      var brandQuit = byId('quit-brand-txt').textContent;
      var hintQuit = byId('yan-hint').textContent;
      var smokeHidden = byId('smoke-textblock').classList.contains('off');
      var quitVisible = !byId('quit-textblock').classList.contains('off');
      toggleSmokeView();
      var backHint = byId('yan-hint').textContent;
      S = original;
      saveS();
      renderQuitPage();
      return {
        brandSmoke: brandSmoke, hintSmoke: hintSmoke, countText: countText, metaText: metaText,
        smokeVisible: smokeVisible, quitHidden: quitHidden, recordTop: recordTop,
        beforeBreak: beforeBreak, afterBreak: afterBreak, startKept: startKept,
        brandQuit: brandQuit, hintQuit: hintQuit, smokeHidden: smokeHidden, quitVisible: quitVisible,
        backHint: backHint
      };
    })()`);
    assert.equal(smokeView.brandSmoke, '烟');
    assert.equal(smokeView.hintSmoke, '轻触');
    assert.equal(smokeView.countText, '5');
    assert.ok(smokeView.metaText.indexOf('平均每天') >= 0);
    assert.equal(smokeView.smokeVisible, true);
    assert.equal(smokeView.quitHidden, true);
    assert.ok(smokeView.recordTop.indexOf('共 5 根') >= 0);
    assert.equal(smokeView.afterBreak, smokeView.beforeBreak + 1);
    assert.equal(smokeView.startKept, true);
    assert.equal(smokeView.brandQuit, '烟');
    assert.equal(smokeView.hintQuit, '轻触');
    assert.equal(smokeView.smokeHidden, true);
    assert.equal(smokeView.quitVisible, true);
    assert.equal(smokeView.backHint, '轻触');

    const workout = await evaluate(cdp, `(function(){
      startWorkoutFromPlan('plan_default');
      var active = activeWorkout();
      if (!active) return { error: 'workout did not start' };
      active.startAt = Date.now() - 5000;
      ['back', 'chest', 'legs'].forEach(function(id){
        for (var i = 0; i < 4; i++) completeWorkoutSet(id);
      });
      ['run', 'hill'].forEach(function(id){
        startTimedExercise(id);
        completeTimedExercise(id);
      });
      var last = fit.sessions[fit.sessions.length - 1];
      openWorkoutPlan('plan_default');
      var planList = byId('plan-list');
      var planRows = planList ? planList.querySelectorAll('.plan-row') : [];
      var planNames = Array.prototype.map.call(planRows, function(row){
        return row.querySelector('.plan-name').textContent.trim();
      });
      var planListHeight = planList ? planList.getBoundingClientRect().height : 0;
      var initialOrder = planDraft.map(function(item){ return item.exerciseId; });
      movePlanItem(planDraft[1].itemId, -1);
      var reordered = planDraft.map(function(item){ return item.exerciseId; });
      addExerciseToPlan('back');
      var duplicateId = planDraft[planDraft.length - 1].itemId;
      adjustPlanSets(duplicateId, -2);
      var duplicateCount = planDraft.filter(function(item){ return item.exerciseId === 'back'; }).length;
      saveWorkoutPlan();
      var savedPlan = findWorkoutPlan('plan_default');
      var savedOrder = savedPlan.items.map(function(item){ return item.exerciseId; });
      var duplicateItems = savedPlan.items.filter(function(item){ return item.exerciseId === 'back'; });
      startWorkoutFromPlan('plan_default');
      var duplicateSession = activeWorkout();
      var duplicatePlanItems = duplicateSession.plan.filter(function(item){ return item.exerciseId === 'back'; });
      var chestId = duplicateSession.plan[0].itemId;
      for (var ci = 0; ci < 4; ci++) completeWorkoutSet(chestId);
      var activeExNames = Array.prototype.map.call(byId('active-ex-list').querySelectorAll('.fit-ex'), function(el){
        return el.querySelector('.fit-ex-head b').textContent.trim();
      });
      var activeExDone = Array.prototype.map.call(byId('active-ex-list').querySelectorAll('.fit-ex.done .fit-ex-head b'), function(el){
        return el.textContent.trim();
      });
      completeWorkoutSet(duplicatePlanItems[0].itemId);
      var firstDuplicateDone = recordsForPlanItem(duplicateSession, duplicatePlanItems[0]).length;
      var secondDuplicateDone = recordsForPlanItem(duplicateSession, duplicatePlanItems[1]).length;
      discardWorkout();
      return {
        activeEnded: fit.activeSessionId === null,
        ended: !!last.endAt,
        setCount: last.sets.filter(function(r){ return r.kind === 'set'; }).length,
        durationCount: last.sets.filter(function(r){ return r.kind === 'duration'; }).length,
        elapsedRecorded: last.sets.every(function(r){ return r.elapsed > 0; }),
        stored: !!JSON.parse(localStorage.getItem('fitness_app_v1')).sessions.length,
        planRows: planRows.length,
        planNames: planNames,
        planListHeight: planListHeight,
        reorderWorked: reordered[0] === initialOrder[1] && reordered[1] === initialOrder[0],
        reorderSaved: savedOrder[0] === initialOrder[1] && savedOrder[1] === initialOrder[0],
        duplicateCount: duplicateCount,
        duplicateIdsUnique: duplicateItems.length === 2 && duplicateItems[0].itemId !== duplicateItems[1].itemId,
        duplicateRecordsIndependent: firstDuplicateDone === 1 && secondDuplicateDone === 0,
        doneAtBottom: activeExDone.length === 1 &&
          activeExNames[activeExNames.length - 1] === activeExDone[0] &&
          activeExNames[0] === duplicateSession.plan[1].name,
        incompleteFirst: activeExNames[0] === duplicateSession.plan[1].name
      };
    })()`);
    assert.equal(workout.error, undefined);
    assert.equal(workout.activeEnded, true);
    assert.equal(workout.ended, true);
    assert.equal(workout.setCount, 12);
    assert.equal(workout.durationCount, 2);
    assert.equal(workout.elapsedRecorded, true);
    assert.equal(workout.stored, true);
    assert.ok(workout.planRows >= 5);
    assert.ok(workout.planListHeight > 0);
    assert.ok(workout.planNames.some(function(name){ return name.indexOf('背') === 0; }));
    assert.equal(workout.reorderWorked, true);
    assert.equal(workout.reorderSaved, true);
    assert.equal(workout.duplicateCount, 2);
    assert.equal(workout.duplicateIdsUnique, true);
    assert.equal(workout.duplicateRecordsIndependent, true);
    assert.equal(workout.doneAtBottom, true, 'workout order: ' + JSON.stringify(workout));
    assert.equal(workout.incompleteFirst, true);

    const calendarDots = await evaluate(cdp, `(function(){
      var sample = document.createElement('button');
      sample.className = 'fit-day trained cheat today';
      sample.textContent = '1';
      byId('cal-grid').appendChild(sample);
      var box = getComputedStyle(sample);
      var blue = getComputedStyle(sample, '::before');
      var yellow = getComputedStyle(sample, '::after');
      var result = {
        transparent: box.backgroundColor === 'rgba(0, 0, 0, 0)',
        todayBorder: box.borderTopColor,
        blueDot: blue.backgroundColor,
        yellowDot: yellow.backgroundColor
      };
      sample.remove();
      return result;
    })()`);
    assert.equal(calendarDots.transparent, true);
    assert.equal(calendarDots.blueDot, 'rgb(95, 158, 199)');
    assert.equal(calendarDots.yellowDot, 'rgb(226, 179, 75)');
    assert.notEqual(calendarDots.todayBorder, 'rgba(0, 0, 0, 0)');

    const todo = await evaluate(cdp, `(function(){
      var today = wTodayStr();
      var yesterday = new Date(Date.now() - 86400000);
      var tomorrow = new Date(Date.now() + 86400000);
      var overdueDate = yesterday.getFullYear() + '-' + pad2(yesterday.getMonth() + 1) + '-' + pad2(yesterday.getDate());
      var futureDate = tomorrow.getFullYear() + '-' + pad2(tomorrow.getMonth() + 1) + '-' + pad2(tomorrow.getDate());
      todoData.items = [
        { id: 'overdue', title: '逾期一次', repeat: 'once', date: overdueDate, createdDate: overdueDate, done: false, doneDates: {} },
        { id: 'pastDone', title: '昨天完成', repeat: 'once', date: overdueDate, createdDate: overdueDate, done: true, doneDates: {} },
        { id: 'expiredCustom', title: '结束的自定义', repeat: 'custom', dates: [overdueDate], createdDate: overdueDate, done: false, doneDates: {} },
        { id: 'futureOnce', title: '未来一次', repeat: 'once', date: futureDate, createdDate: today, done: false, doneDates: {} },
        { id: 'daily', title: '每天一次', repeat: 'daily', createdDate: overdueDate, done: false, doneDates: {} }
      ];
      saveTodoState();
      var before = todosForDate(today).map(function(item){ return item.id; }).sort();
      toggleTodo('daily');
      var after = todosForDate(today).map(function(item){ return item.id; }).sort();
      var completedToday = todosForDate(today).some(function(item){
        return item.id === 'daily' && todoIsDone(item, today);
      });
      renderTodoPage();
      var initialArchived = todoArchivedItems().map(function(item){ return item.id; }).sort();
      restoreTodo('overdue');
      var restored = todoData.items.some(function(item){ return item.id === 'overdue' && item.date === today; });
      permanentDeleteTodo('pastDone');
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      var permanentRemoved = !todoData.archived.some(function(item){ return item.id === 'pastDone'; });
      deleteTodo('overdue');
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      byId('btn-todo-menu').click();
      var todoMenuOpened = byId('sheet').classList.contains('on') &&
        !!byId('sheet').querySelector('[data-action="openReminderSettings"]');
      var todoBottomReminderRemoved = !byId('p-todo').querySelector('.todo-reminder');
      closeSheet();
      return {
        before: before,
        after: after,
        completedToday: completedToday,
        archived: initialArchived,
        restored: restored,
        permanentRemoved: permanentRemoved,
        finalArchived: todoArchivedItems().map(function(item){ return item.id; }).sort(),
        archiveCollapsed: byId('todo-archive-box').open === false,
        archiveCount: byId('todo-archive-count').textContent,
        todoMenuOpened: todoMenuOpened,
        todoBottomReminderRemoved: todoBottomReminderRemoved
      };
    })()`);
    assert.deepEqual(todo.before, ['daily']);
    assert.deepEqual(todo.after, ['daily']);
    assert.equal(todo.completedToday, true);
    assert.deepEqual(todo.archived, ['expiredCustom', 'overdue', 'pastDone']);
    assert.equal(todo.restored, true);
    assert.equal(todo.permanentRemoved, true);
    assert.deepEqual(todo.finalArchived, ['expiredCustom', 'overdue']);
    assert.equal(todo.archiveCollapsed, true);
    assert.equal(todo.archiveCount, '2 项');
    assert.equal(todo.todoMenuOpened, true);
    assert.equal(todo.todoBottomReminderRemoved, true);

    const todoEdit = await evaluate(cdp, `(function(){
      var today = wTodayStr();
      var beforeCount = todoData.items.length;
      var editButtonsRemoved = byId('todo-list').querySelectorAll('.todo-edit').length === 0;
      var clickableRows = byId('todo-list').querySelectorAll('.todo-item[data-action="editTodo"]').length;
      var archiveEditable = byId('todo-archive-list').querySelectorAll('[data-action="editTodo"]').length > 0;
      document.querySelector('.todo-item[data-action="editTodo"]').click();
      byId('todo-name').value = '每天一次（已编辑）';
      saveTodoItem();
      var edited = todoData.items.filter(function(item){ return item.id === 'daily'; })[0];
      return {
        count: todoData.items.length,
        beforeCount: beforeCount,
        title: edited && edited.title,
        completionPreserved: !!(edited && edited.doneDates && edited.doneDates[today]),
        sheetClosed: !byId('sheet').classList.contains('on'),
        editingCleared: editingTodoId === null,
        editButtonsRemoved: editButtonsRemoved,
        clickableRows: clickableRows,
        archiveEditable: archiveEditable
      };
    })()`);
    assert.equal(todoEdit.count, todoEdit.beforeCount);
    assert.equal(todoEdit.title, '每天一次（已编辑）');
    assert.equal(todoEdit.completionPreserved, true);
    assert.equal(todoEdit.sheetClosed, true);
    assert.equal(todoEdit.editingCleared, true);
    assert.equal(todoEdit.editButtonsRemoved, true);
    assert.ok(todoEdit.clickableRows > 0);
    assert.equal(todoEdit.archiveEditable, false);

    const todoReminderSkip = await evaluate(cdp, `(function(){
      var today = wTodayStr();
      var savedItems = todoData.items;
      todoData.items = [
        { id: 'r1', title: '提醒甲', repeat: 'daily', createdDate: today, done: false, doneDates: {} }
      ];
      todoData.reminder.enabled = true;
      var now = new Date();
      todoData.reminder.hour = now.getHours();
      todoData.reminder.minute = now.getMinutes();
      todoData.reminder.lastNotified = '';
      saveTodoState();
      var notifiedCount = 0;
      var prevNotification = window.Notification;
      window.Notification = function(){ notifiedCount++; };
      window.Notification.permission = 'granted';
      toggleTodo('r1');
      checkTodoReminder();
      var skipWhenAllDone = notifiedCount === 0;
      var lastNotifiedAfterSkip = todoData.reminder.lastNotified === today;
      toggleTodo('r1');
      todoData.reminder.lastNotified = '';
      saveTodoState();
      checkTodoReminder();
      var notifyWhenPending = notifiedCount === 1;
      window.Notification = prevNotification;
      todoData.items = savedItems;
      saveTodoState();
      return {
        skipWhenAllDone: skipWhenAllDone,
        lastNotifiedAfterSkip: lastNotifiedAfterSkip,
        notifyWhenPending: notifyWhenPending
      };
    })()`);
    assert.equal(todoReminderSkip.skipWhenAllDone, true);
    assert.equal(todoReminderSkip.lastNotifiedAfterSkip, true);
    assert.equal(todoReminderSkip.notifyWhenPending, true);

    const nowPage = await evaluate(cdp, `(function(){
      var today = wTodayStr();
      var savedTodoItems = todoData.items;
      var savedReminderItems = reminderData.items;
      reminderData.items = [
        { id: 'nr1', title: '喝水提醒', mode: 'daily', time: '23:59', createdAt: new Date().toISOString() },
        { id: 'nr2', title: '吃药提醒', mode: 'daily', time: '00:01', createdAt: new Date().toISOString() }
      ];
      saveReminderState(false);
      todoData.items = [
        { id: 'nt1', title: '跑步', repeat: 'daily', createdDate: today, done: false, doneDates: {} }
      ];
      saveTodoState();
      goPage(5);
      goNowView('today');
      var reminderRows = byId('now-reminder-list').querySelectorAll('.now-reminder-item').length;
      var firstTime = byId('now-reminder-list').querySelector('.now-reminder-item .now-time').textContent.trim();
      var firstTitle = byId('now-reminder-list').querySelector('.now-reminder-item .now-copy b').textContent.trim();
      var todoRows = byId('now-todo-list').querySelectorAll('.now-todo-item').length;
      var todoTitle = byId('now-todo-list').querySelector('.now-todo-item .now-copy b').textContent.trim();
      var tabActive = document.querySelector('.now-tabs [data-now-view].on').getAttribute('data-now-view');
      var nowTabs = byId('p-now').querySelector('.now-tabs');
      var tabsClickable = nowTabs.querySelectorAll('button[data-action="goNowView"]').length === 3 &&
        nowTabs.querySelectorAll('[data-now-view]').length === 3;
      var bodyPage = document.body.dataset.page;
      var pNowOn = byId('p-now').classList.contains('on');
      var pTodoOff = !byId('p-todo').classList.contains('on');
      var homeCopy = byId('home-now-copy').textContent.trim();
      var timeFont = getComputedStyle(byId('now-reminder-list').querySelector('.now-time')).fontFamily;
      var nowCopyFont = getComputedStyle(byId('now-todo-list').querySelector('.now-copy b')).fontFamily;
      var fontsDiffer = timeFont !== nowCopyFont;
      var reminderRow = byId('now-reminder-list').querySelector('.now-reminder-item');
      reminderRow.click();
      var rowClickKeepsView = page === 5 && nowView === 'today';
      var reminderDone = reminderData.completedOccurrences['nr2|' + today + '|00:01'] === true ||
        reminderData.handledOccurrences['nr2|' + today + '|00:01'] === true;
      var reminderStruck = byId('now-reminder-list').querySelector('.now-reminder-item.done') !== null;
      reminderRow = byId('now-reminder-list').querySelector('.now-reminder-item');
      reminderRow.click();
      var reminderRestored = !(reminderData.completedOccurrences['nr2|' + today + '|00:01'] ||
        reminderData.handledOccurrences['nr2|' + today + '|00:01']);
      var reminderRowNormal = byId('now-reminder-list').querySelectorAll('.now-reminder-item.done').length === 0;
      byId('now-todo-list').querySelector('.now-todo-item').click();
      var todoClickKeepsView = page === 5 && nowView === 'today';
      var doneAfterClick = todoIsDone(todoData.items.filter(function(it){ return it.id === 'nt1'; })[0], today);
      var listRefreshed = byId('now-todo-list').querySelector('.now-todo-item.done') !== null;
      openNowView('reminder');
      var openReminderOk = page === 5 && nowView === 'reminder' &&
        byId('p-reminder').classList.contains('on') &&
        !byId('p-now').classList.contains('on') &&
        !byId('p-todo').classList.contains('on');
      openNowView('todo');
      var openTodoOk = page === 5 && nowView === 'todo' &&
        byId('p-todo').classList.contains('on') &&
        !byId('p-now').classList.contains('on') &&
        !byId('p-reminder').classList.contains('on');
      openNowView('today');
      goNowView('reminder');
      var reminderPageOn = byId('p-reminder').classList.contains('on');
      var tabsOnReminder = byId('p-reminder').querySelector('.now-tabs [data-now-view].on').getAttribute('data-now-view') === 'reminder';
      todoData.items = savedTodoItems;
      saveTodoState();
      reminderData.items = savedReminderItems;
      saveReminderState(false);
      return {
        reminderRows: reminderRows,
        firstTime: firstTime,
        firstTitle: firstTitle,
        todoRows: todoRows,
        todoTitle: todoTitle,
        tabActive: tabActive,
        tabsClickable: tabsClickable,
        rowClickKeepsView: rowClickKeepsView,
        todoClickKeepsView: todoClickKeepsView,
        bodyPage: bodyPage,
        pNowOn: pNowOn,
        pTodoOff: pTodoOff,
        homeCopy: homeCopy,
        fontsDiffer: fontsDiffer,
        reminderDone: reminderDone,
        reminderStruck: reminderStruck,
        reminderRestored: reminderRestored,
        reminderRowNormal: reminderRowNormal,
        doneAfterClick: doneAfterClick,
        listRefreshed: listRefreshed,
        openReminderOk: openReminderOk,
        openTodoOk: openTodoOk,
        reminderPageOn: reminderPageOn,
        tabsOnReminder: tabsOnReminder
      };
    })()`);
    assert.equal(nowPage.reminderRows, 2);
    assert.equal(nowPage.firstTime, '00:01');
    assert.equal(nowPage.firstTitle, '吃药提醒');
    assert.equal(nowPage.todoRows, 1);
    assert.equal(nowPage.todoTitle, '跑步');
    assert.equal(nowPage.tabActive, 'today');
    assert.equal(nowPage.tabsClickable, true);
    assert.equal(nowPage.rowClickKeepsView, true);
    assert.equal(nowPage.todoClickKeepsView, true);
    assert.equal(nowPage.bodyPage, 'now');
    assert.equal(nowPage.pNowOn, true);
    assert.equal(nowPage.pTodoOff, true);
    assert.ok(nowPage.homeCopy.indexOf('今天') === 0, 'homeCopy=' + nowPage.homeCopy);
    assert.equal(nowPage.fontsDiffer, true);
    assert.equal(nowPage.reminderDone, true);
    assert.equal(nowPage.reminderStruck, true);
    assert.equal(nowPage.reminderRestored, true);
    assert.equal(nowPage.reminderRowNormal, true);
    assert.equal(nowPage.doneAfterClick, true);
    assert.equal(nowPage.listRefreshed, true);
    assert.equal(nowPage.openReminderOk, true);
    assert.equal(nowPage.openTodoOk, true);
    assert.equal(nowPage.reminderPageOn, true);
    assert.equal(nowPage.tabsOnReminder, true);

    const reminders = await evaluate(cdp, `(function(){
      reminderData = reminderDefaultState();
      saveReminderState();
      function add(mode){
        openReminderForm();
        byId('reminder-title').value = '提醒-' + mode;
        setReminderMode(mode);
        byId('reminder-time').value = '09:37';
        if (mode === 'once') {
          var tomorrow = new Date(Date.now() + 86400000);
          byId('reminder-date').value = tomorrow.getFullYear() + '-' + pad2(tomorrow.getMonth() + 1) + '-' + pad2(tomorrow.getDate());
        }
        if (mode === 'custom') {
          var customDay = new Date(Date.now() + 2 * 86400000);
          reminderDraftDates = [customDay.getFullYear() + '-' + pad2(customDay.getMonth() + 1) + '-' + pad2(customDay.getDate())];
        }
        if (mode === 'weekly') setReminderWeekday(new Date().getDay());
        if (mode === 'monthly') byId('reminder-month-day').value = '15';
        if (mode === 'yearly') {
          byId('reminder-year-month').value = '10';
          refreshReminderYearDays();
          byId('reminder-year-day').value = '20';
        }
        saveReminder();
      }
      add('once');
      add('daily');
      add('weekdays');
      add('weekends');
      add('custom');
      add('weekly');
      add('monthly');
      add('yearly');
      var weekly = reminderData.items.filter(function(item){ return item.mode === 'weekly'; })[0];
      var weekdaysItem = reminderData.items.filter(function(item){ return item.mode === 'weekdays'; })[0];
      var weekendsItem = reminderData.items.filter(function(item){ return item.mode === 'weekends'; })[0];
      var customItem = reminderData.items.filter(function(item){ return item.mode === 'custom'; })[0];
      var weekdaysNext = reminderNextDate(weekdaysItem);
      var weekendsNext = reminderNextDate(weekendsItem);
      var customNext = reminderNextDate(customItem);
      var weekdaysOnWeekend = reminderOccursOnDate(weekdaysItem, new Date(2026, 10, 14));
      var weekendsOnSaturday = reminderOccursOnDate(weekendsItem, new Date(2026, 10, 14));
      var weekdaysOnMonday = reminderOccursOnDate(weekdaysItem, new Date(2026, 10, 16));
      var customOccursOnNext = !!customNext && reminderOccursOnDate(customItem, new Date(customNext));
      var reminderEditButtonsRemoved = byId('reminder-list').querySelectorAll('.reminder-edit').length === 0;
      var weeklyRow = byId('reminder-list').querySelector('[data-drag-id="' + weekly.id + '"]');
      weeklyRow.click();
      byId('reminder-title').value = '提醒-每周（已编辑）';
      saveReminder();
      var edited = reminderItemById(weekly.id);
      var dailyItem = reminderData.items.filter(function(item){ return item.mode === 'daily'; })[0];
      var yearlyItem = reminderData.items.filter(function(item){ return item.mode === 'yearly'; })[0];
      var yearlyKey = reminderOccurrenceKey(yearlyItem, new Date());
      reminderData.completedOccurrences[yearlyKey] = true;
      renderReminderPage();
      var yearlyRow = byId('reminder-list').querySelector('[data-drag-id="' + yearlyItem.id + '"]');
      var nonReminderDayDefaultStruck = !reminderOccursOnDate(yearlyItem, new Date()) &&
        !!yearlyRow && yearlyRow.classList.contains('inactive-today') &&
        getComputedStyle(yearlyRow.querySelector('.reminder-copy b')).textDecorationLine.indexOf('line-through') >= 0;
      delete reminderData.completedOccurrences[yearlyKey];
      var staleDate = new Date();
      staleDate.setDate(staleDate.getDate() - 1);
      var staleKey = weekly.id + '|' + staleDate.getFullYear() + '-' +
        pad2(staleDate.getMonth() + 1) + '-' + pad2(staleDate.getDate()) + '|' + weekly.time;
      reminderData.completedOccurrences[staleKey] = true;
      pruneCompletedReminderOccurrences(reminderData.completedOccurrences);
      var staleCompletionRemoved = !reminderData.completedOccurrences[staleKey];
      renderReminderPage();
      var dailyKey = reminderOccurrenceKey(dailyItem, new Date());
      reminderData.handledOccurrences[dailyKey] = true;
      renderReminderPage();
      var snoozedRowStillNormal = !byId('reminder-list').querySelector('[data-drag-id="' + dailyItem.id + '"]').classList.contains('done-today');
      reminderData.completedOccurrences[dailyKey] = true;
      renderReminderPage();
      var completedDailyRow = byId('reminder-list').querySelector('[data-drag-id="' + dailyItem.id + '"]');
      var completedTodayStruck = completedDailyRow.classList.contains('done-today') &&
        getComputedStyle(completedDailyRow.querySelector('.reminder-copy b')).textDecorationLine.indexOf('line-through') >= 0;
      var tomorrowDate = new Date();
      tomorrowDate.setDate(tomorrowDate.getDate() + 1);
      var restoredTomorrow = !reminderCompletedForDate(dailyItem, tomorrowDate);
      delete reminderData.handledOccurrences[dailyKey];
      delete reminderData.completedOccurrences[dailyKey];
      renderReminderPage();
      var rows = reminderSortedItems();
      byId('btn-reminder-menu').click();
      var reminderMenuOpened = byId('sheet').classList.contains('on') &&
        !!byId('sheet').querySelector('[data-action="toggleReminderHomeNotice"]');
      var reminderBottomSettingsRemoved = !byId('p-reminder').querySelector('.reminder-settings');
      closeSheet();
      var savedNoticeItems = reminderData.items.slice();
      var tomorrow = new Date(Date.now() + 86400000);
      var tomorrowText = tomorrow.getFullYear() + '-' + pad2(tomorrow.getMonth() + 1) + '-' + pad2(tomorrow.getDate());
      reminderData.items = [{
        id: 'future_notice', title: '明天提醒', mode: 'once', time: '09:00',
        date: tomorrowText, createdAt: new Date().toISOString()
      }];
      renderHomeNotice();
      var futureNoticeHidden = byId('home-notice').hidden;
      var futureNoticeCleared = byId('home-notice').innerHTML === '' &&
        getComputedStyle(byId('home-notice')).display === 'none' &&
        byId('home-notice').getBoundingClientRect().height === 0;
      reminderData.items = [
        { id: 'due_notice', title: '已到点提醒', mode: 'daily', time: '00:00', createdAt: new Date().toISOString() },
        { id: 'due_notice_2', title: '另一条到点提醒', mode: 'daily', time: '00:01', createdAt: new Date().toISOString() }
      ];
      renderHomeNotice();
      var homeNoticeVisible = !byId('home-notice').hidden;
      var allNoticeRows = byId('home-notice').querySelectorAll('.home-notice-row').length;
      var homeNoticeHeight = byId('home-notice').getBoundingClientRect().height;
      var dueKey = reminderOccurrenceKey(reminderData.items[0], new Date());
      var dueKey2 = reminderOccurrenceKey(reminderData.items[1], new Date());
      reminderData.handledOccurrences[dueKey] = true;
      renderHomeNotice();
      var partialHandledRows = byId('home-notice').querySelectorAll('.home-notice-row').length;
      reminderData.handledOccurrences[dueKey2] = true;
      renderHomeNotice();
      var handledNoticeHidden = byId('home-notice').hidden;
      delete reminderData.handledOccurrences[dueKey];
      delete reminderData.handledOccurrences[dueKey2];
      renderHomeNotice();
      document.querySelector('.home-notice-close').click();
      var xCompleted = reminderData.handledOccurrences[dueKey] === true &&
        reminderData.completedOccurrences[dueKey] === true;
      var remainingNoticeRows = byId('home-notice').querySelectorAll('.home-notice-row').length;
      renderReminderPage();
      var xStruckRow = byId('reminder-list').querySelector('[data-drag-id="due_notice"]');
      var xStruck = !!xStruckRow && xStruckRow.classList.contains('done-today');
      var xCompletedHelper = reminderCompletedForDate(reminderItemById('due_notice'), new Date());
      var xDailyCollapsed = !!reminderData.groupCollapsed.active.daily;
      delete reminderData.handledOccurrences[dueKey];
      delete reminderData.completedOccurrences[dueKey];
      renderReminderPage();
      var returnedNextCycle = !byId('home-notice').hidden;
      toggleReminderHomeNotice();
      var homeNoticeHidden = byId('home-notice').hidden;
      var savedOff = JSON.parse(localStorage.getItem(RKEY)).homeNoticeEnabled === false;
      toggleReminderHomeNotice();
      reminderData.items = savedNoticeItems;
      renderReminderPage();
      var yesterday = new Date(Date.now() - 86400000);
      reminderData.items.push({
        id: 'completed_once',
        title: '已经结束',
        mode: 'once',
        time: '08:00',
        date: yesterday.getFullYear() + '-' + pad2(yesterday.getMonth() + 1) + '-' + pad2(yesterday.getDate()),
        createdAt: new Date().toISOString()
      });
      renderReminderPage();
      var autoArchived = reminderData.archived.some(function(item){ return item.id === 'completed_once'; });
      deleteReminder(edited.id);
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      var manuallyArchived = reminderData.archived.some(function(item){ return item.id === edited.id; });
      restoreReminder(edited.id);
      var restored = reminderData.items.some(function(item){ return item.id === edited.id; });
      var oldOnceDate = '2001-02-03';
      var oldOnce = {
        id: 'restore_old_once', title: '旧的一次提醒', mode: 'once', time: '09:00',
        date: oldOnceDate, createdAt: new Date().toISOString(),
        archivedAt: Date.now(), archiveReason: 'completed'
      };
      reminderData.archived.push(oldOnce);
      restoreReminder(oldOnce.id);
      var restoredOldOnce = reminderData.items.filter(function(item){
        return item.id === oldOnce.id;
      })[0];
      var oldOnceDateUnchanged = !!restoredOldOnce && restoredOldOnce.date === oldOnceDate;
      var oldOnceStaysActive = !!restoredOldOnce && restoredOldOnce.restoredPastOnce === true;
      if (restoredOldOnce) {
        reminderData.items = reminderData.items.filter(function(item){ return item.id !== oldOnce.id; });
      }
      reminderData.archived.push({
        id: 'archive_temp', title: '临时归档', mode: 'daily', time: '09:00',
        createdAt: new Date().toISOString(), archivedAt: Date.now(), archiveReason: 'deleted'
      });
      permanentDeleteReminder('archive_temp');
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      var permanentlyRemoved = !reminderData.archived.some(function(item){ return item.id === 'archive_temp'; });
      var activeGroupLabels = Array.prototype.map.call(
        byId('reminder-list').querySelectorAll('.reminder-group-head span'),
        function(node){ return node.textContent.replace(/[▸▾]/g, '').trim(); }
      );
      var archiveGroupLabels = Array.prototype.map.call(
        byId('reminder-archive-list').querySelectorAll('.reminder-group-head span'),
        function(node){ return node.textContent.replace(/[▸▾]/g, '').trim(); }
      );
      toggleReminderGroup('active', 'daily');
      var activeGroupCollapsed = reminderData.groupCollapsed.active.daily === true &&
        byId('reminder-list').querySelectorAll('.reminder-group.collapsed').length === 1;
      toggleReminderGroup('active', 'daily');
      toggleReminderGroup('archived', 'once');
      var archiveGroupCollapsed = reminderData.groupCollapsed.archived.once === true;
      toggleReminderGroup('archived', 'once');
      reminderData.items.push({
        id: 'confirm_once', title: '确认完成测试', mode: 'once', time: '12:00',
        date: '2099-01-01', createdAt: new Date().toISOString()
      });
      var originalNativeForConfirm = window.AppNative;
      window.AppNative = {
        consumeConfirmedReminderIds: function(){ return '["confirm_once"]'; }
      };
      applyConfirmedReminders();
      var confirmedArchived = reminderData.archived.some(function(item){
        return item.id === 'confirm_once' && item.archiveReason === 'completed';
      });
      reminderData.archived = reminderData.archived.filter(function(item){ return item.id !== 'confirm_once'; });
      window.AppNative = originalNativeForConfirm;
      saveReminderState(false);
      renderReminderPage();
      return {
        count: reminderData.items.length,
        modes: reminderData.items.map(function(item){ return item.mode; }).sort(),
        title: edited && edited.title,
        dailyRule: dailyItem && reminderRuleText(dailyItem),
        weekdaysRule: weekdaysItem && reminderRuleText(weekdaysItem),
        weekendsRule: weekendsItem && reminderRuleText(weekendsItem),
        customRule: customItem && reminderRuleText(customItem),
        weekdaysNextWeekday: !!weekdaysNext && weekdaysNext.getDay() >= 1 && weekdaysNext.getDay() <= 5,
        weekendsNextWeekend: !!weekendsNext && (weekendsNext.getDay() === 0 || weekendsNext.getDay() === 6),
        customOccursOnNext: customOccursOnNext,
        weekdaysOnWeekend: weekdaysOnWeekend,
        weekendsOnSaturday: weekendsOnSaturday,
        weekdaysOnMonday: weekdaysOnMonday,
        snoozedRowStillNormal: snoozedRowStillNormal,
        completedTodayStruck: completedTodayStruck,
        restoredTomorrow: restoredTomorrow,
        nonReminderDayDefaultStruck: nonReminderDayDefaultStruck,
        staleCompletionRemoved: staleCompletionRemoved,
        allHaveNext: rows.every(function(row){ return !!row.next; }),
        orderValid: rows.every(function(row, index){
          return index === 0 || rows[index - 1].ts <= row.ts;
        }),
        stored: JSON.parse(localStorage.getItem(RKEY)).items.length,
        futureNoticeHidden: futureNoticeHidden,
        futureNoticeCleared: futureNoticeCleared,
        homeNoticeVisible: homeNoticeVisible,
        allNoticeRows: allNoticeRows,
        homeNoticeHeight: homeNoticeHeight,
        partialHandledRows: partialHandledRows,
        handledNoticeHidden: handledNoticeHidden,
        xCompleted: xCompleted,
        xStruck: xStruck,
        xCompletedHelper: xCompletedHelper,
        xDailyCollapsed: xDailyCollapsed,
        xRowFound: !!xStruckRow,
        remainingNoticeRows: remainingNoticeRows,
        returnedNextCycle: returnedNextCycle,
        homeNoticeHidden: homeNoticeHidden,
        savedOff: savedOff,
        compactCards: document.querySelectorAll('.home-grid .home-card.compact').length,
        autoArchived: autoArchived,
        manuallyArchived: manuallyArchived,
        restored: restored,
        oldOnceDateUnchanged: oldOnceDateUnchanged,
        oldOnceStaysActive: oldOnceStaysActive,
        permanentlyRemoved: permanentlyRemoved,
        archiveCount: byId('reminder-archive-count').textContent,
        activeGroupLabels: activeGroupLabels,
        archiveGroupLabels: archiveGroupLabels,
        activeGroupCollapsed: activeGroupCollapsed,
        archiveGroupCollapsed: archiveGroupCollapsed,
        confirmedArchived: confirmedArchived,
        reminderMenuOpened: reminderMenuOpened,
        reminderBottomSettingsRemoved: reminderBottomSettingsRemoved,
        reminderEditButtonsRemoved: reminderEditButtonsRemoved,
        reminderRowEditable: !!weeklyRow && weeklyRow.getAttribute('data-action') === 'editReminder',
        reminderArchiveEditable: byId('reminder-archive-list').querySelectorAll('[data-action="editReminder"]').length > 0
      };
    })()`);
    assert.equal(reminders.count, 8);
    assert.deepEqual(reminders.modes, ['custom', 'daily', 'monthly', 'once', 'weekdays', 'weekends', 'weekly', 'yearly']);
    assert.equal(reminders.title, '提醒-每周（已编辑）');
    assert.equal(reminders.dailyRule, '每天');
    assert.equal(reminders.weekdaysRule, '工作日');
    assert.equal(reminders.weekendsRule, '周末');
    assert.equal(reminders.customRule, '自定义 · 1 个日期');
    assert.equal(reminders.weekdaysNextWeekday, true);
    assert.equal(reminders.weekendsNextWeekend, true);
    assert.equal(reminders.customOccursOnNext, true);
    assert.equal(reminders.weekdaysOnWeekend, false);
    assert.equal(reminders.weekendsOnSaturday, true);
    assert.equal(reminders.weekdaysOnMonday, true);
    assert.equal(reminders.snoozedRowStillNormal, true);
    assert.equal(reminders.completedTodayStruck, true);
    assert.equal(reminders.restoredTomorrow, true);
    assert.equal(reminders.nonReminderDayDefaultStruck, true);
    assert.equal(reminders.staleCompletionRemoved, true);
    assert.equal(reminders.allHaveNext, true);
    assert.equal(reminders.orderValid, true);
    assert.equal(reminders.stored, 8);
    assert.equal(reminders.futureNoticeHidden, true);
    assert.equal(reminders.futureNoticeCleared, true);
    assert.equal(reminders.homeNoticeVisible, true);
    assert.equal(reminders.allNoticeRows, 2);
    assert.ok(reminders.homeNoticeHeight > 90);
    assert.equal(reminders.partialHandledRows, 1);
    assert.equal(reminders.handledNoticeHidden, true);
    assert.equal(reminders.xCompleted, true, JSON.stringify(reminders));
    assert.equal(reminders.xStruck, true, JSON.stringify(reminders));
    assert.equal(reminders.remainingNoticeRows, 1);
    assert.equal(reminders.returnedNextCycle, true);
    assert.equal(reminders.homeNoticeHidden, true);
    assert.equal(reminders.savedOff, true);
    assert.equal(reminders.compactCards, 0);
    assert.equal(reminders.autoArchived, true);
    assert.equal(reminders.manuallyArchived, true);
    assert.equal(reminders.restored, true);
    assert.equal(reminders.oldOnceDateUnchanged, true);
    assert.equal(reminders.oldOnceStaysActive, true);
    assert.equal(reminders.permanentlyRemoved, true);
    assert.equal(reminders.archiveCount, '1 条');
    assert.deepEqual(reminders.activeGroupLabels, ['仅一次', '每天', '工作日', '周末', '自定义', '每周', '每月', '每年']);
    assert.deepEqual(reminders.archiveGroupLabels, ['仅一次']);
    assert.equal(reminders.activeGroupCollapsed, true);
    assert.equal(reminders.archiveGroupCollapsed, true);
    assert.equal(reminders.confirmedArchived, true);
    assert.equal(reminders.reminderMenuOpened, true);
    assert.equal(reminders.reminderBottomSettingsRemoved, true);
    assert.equal(reminders.reminderEditButtonsRemoved, true);
    assert.equal(reminders.reminderRowEditable, true);
    assert.equal(reminders.reminderArchiveEditable, false);

    const earlyConfirm = await evaluate(cdp, `(function(){
      var originalReminders = JSON.parse(JSON.stringify(reminderData));
      reminderData = reminderDefaultState();
      reminderData.items.push({
        id: 'early_daily', title: '提前确认', mode: 'daily', time: '23:59', createdAt: new Date().toISOString()
      });
      reminderData.items.push({
        id: 'early_weekly', title: '周确认', mode: 'weekly', weekday: new Date().getDay(), time: '08:00', createdAt: new Date().toISOString()
      });
      renderReminderPage();
      var hasConfirmButton = !!byId('reminder-list').querySelector('.reminder-check[data-action="confirmReminderOccurrence"]');
      var next = reminderNextDate(reminderData.items[0]);
      var key = reminderOccurrenceKey(reminderData.items[0], next);
      var originalNext = new Date(next);
      confirmReminderOccurrence('early_daily');
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      var item = reminderItemById('early_daily');
      var after = reminderNextDate(item);
      var nativeItemsAfter = reminderData.items.map(reminderNativeItem);
      var weeklyItem = reminderItemById('early_weekly');
      var wNext = reminderNextDate(weeklyItem);
      weeklyItem.skipNextKey = reminderOccurrenceKey(weeklyItem, wNext);
      var wAfter = reminderNextDate(weeklyItem);
      var handledSet = reminderData.handledOccurrences[key] === true;
      reminderData = JSON.parse(JSON.stringify(originalReminders));
      saveReminderState(false);
      renderReminderPage();
      return {
        hasConfirmButton: hasConfirmButton,
        skipped: !!item && item.skipNextKey === key,
        nextSkipped: !!after && after.getTime() > originalNext.getTime(),
        handled: handledSet,
        nativeCarriesSkip: nativeItemsAfter[0] && nativeItemsAfter[0].skipNextKey === key,
        weeklySkip: wAfter.getTime() > wNext.getTime()
      };
    })()`);
    assert.equal(earlyConfirm.hasConfirmButton, true);
    assert.equal(earlyConfirm.skipped, true);
    assert.equal(earlyConfirm.nextSkipped, true);
    assert.equal(earlyConfirm.handled, true);
    assert.equal(earlyConfirm.nativeCarriesSkip, true);
    assert.equal(earlyConfirm.weeklySkip, true);

    const notificationDialog = await evaluate(cdp, `(function(){
      reminderData.items.push({
        id: 'dialog_once', title: '通知正文提醒', mode: 'once', time: '12:00',
        date: '2099-01-01', createdAt: new Date().toISOString()
      });
      renderReminderPage();
      openNotificationActionDialog('standalone', 'dialog_once', '通知正文提醒', 777);
      var opened = byId('sheet').classList.contains('on') &&
        byId('sheet').querySelector('.snooze-title').textContent === '通知正文提醒';
      var snoozeAction = byId('sheet').querySelector('[data-action="openSnoozeDialog"]');
      snoozeAction.click();
      var snoozeOpened = !!byId('snooze-minutes');
      closeSheet();
      openNotificationActionDialog('standalone', 'dialog_once', '通知正文提醒', 777);
      confirmNotificationAction('standalone', 'dialog_once', 777);
      var archived = reminderData.archived.some(function(item){
        return item.id === 'dialog_once' && item.archiveReason === 'completed';
      });
      reminderData.archived = reminderData.archived.filter(function(item){
        return item.id !== 'dialog_once';
      });
      saveReminderState(false);
      renderReminderPage();
      return { opened: opened, snoozeOpened: snoozeOpened, archived: archived, closed: !byId('sheet').classList.contains('on') };
    })()`);
    assert.deepEqual(notificationDialog, {
      opened: true,
      snoozeOpened: true,
      archived: true,
      closed: true
    });

    const dragActions = await evaluate(cdp, `(function(){
      todoData.items.push({
        id: 'drag_todo', title: '拖拽待办', repeat: 'once', date: wTodayStr(),
        createdDate: wTodayStr(), done: false, doneDates: {}
      });
      applyDragGestureAction('todo', 'active', 'drag_todo', 'left');
      var todoArchived = todoData.archived.some(function(item){ return item.id === 'drag_todo'; });
      applyDragGestureAction('todo', 'archive', 'drag_todo', 'right');
      var todoRestored = todoData.items.some(function(item){ return item.id === 'drag_todo'; });
      applyDragGestureAction('todo', 'active', 'drag_todo', 'left');
      applyDragGestureAction('todo', 'archive', 'drag_todo', 'left');
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      var todoDeleted = !todoData.archived.some(function(item){ return item.id === 'drag_todo'; });

      reminderData.items.push({
        id: 'drag_reminder', title: '拖拽提醒', mode: 'daily', time: '09:00',
        createdAt: new Date().toISOString()
      });
      applyDragGestureAction('reminder', 'active', 'drag_reminder', 'left');
      var reminderArchived = reminderData.archived.some(function(item){ return item.id === 'drag_reminder'; });
      applyDragGestureAction('reminder', 'archive', 'drag_reminder', 'right');
      var reminderRestored = reminderData.items.some(function(item){ return item.id === 'drag_reminder'; });
      applyDragGestureAction('reminder', 'active', 'drag_reminder', 'left');
      applyDragGestureAction('reminder', 'archive', 'drag_reminder', 'left');
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      var reminderDeleted = !reminderData.archived.some(function(item){ return item.id === 'drag_reminder'; });
      return {
        todoArchived: todoArchived,
        todoRestored: todoRestored,
        todoDeleted: todoDeleted,
        reminderArchived: reminderArchived,
        reminderRestored: reminderRestored,
        reminderDeleted: reminderDeleted,
        activeHint: dragHintFor('todo', 'active', 'left'),
        restoreHint: dragHintFor('reminder', 'archive', 'right'),
        deleteHint: dragHintFor('reminder', 'archive', 'left')
      };
    })()`);
    assert.deepEqual(dragActions, {
      todoArchived: true,
      todoRestored: true,
      todoDeleted: true,
      reminderArchived: true,
      reminderRestored: true,
      reminderDeleted: true,
      activeHint: '松开归档',
      restoreHint: '松开移回',
      deleteHint: '松开彻底删除'
    });

    const customTomorrow = new Date(Date.now() + 86400000);
    const customTomorrowStr = customTomorrow.getFullYear() + '-' +
      String(customTomorrow.getMonth() + 1).padStart(2, '0') + '-' +
      String(customTomorrow.getDate()).padStart(2, '0');
    const conversions = await evaluate(cdp, `(function(){
      todoData.items.push({
        id: 'convert_todo_src', title: '转换待办', repeat: 'daily',
        createdDate: wTodayStr(), done: false, doneDates: {}
      });
      convertTodoToReminder('convert_todo_src');
      var todoArchived = todoData.archived.some(function(item){
        return item.id === 'convert_todo_src' && item.archiveReason === 'converted';
      });
      var createdReminder = reminderData.items.filter(function(item){ return item.title === '转换待办'; })[0];
      var reminderCreated = !!createdReminder;
      if (createdReminder) reminderData.items = reminderData.items.filter(function(item){ return item.id !== createdReminder.id; });
      todoData.archived = todoData.archived.filter(function(item){ return item.id !== 'convert_todo_src'; });

      reminderData.items.push({
        id: 'convert_reminder_src', title: '转换提醒', mode: 'daily', time: '09:00',
        createdAt: new Date().toISOString()
      });
      convertReminderToTodo('convert_reminder_src');
      var reminderArchived = reminderData.archived.some(function(item){
        return item.id === 'convert_reminder_src' && item.archiveReason === 'converted';
      });
      var createdTodo = todoData.items.filter(function(item){ return item.title === '转换提醒'; })[0];
      var todoCreated = !!createdTodo;
      if (createdTodo) todoData.items = todoData.items.filter(function(item){ return item.id !== createdTodo.id; });
      reminderData.archived = reminderData.archived.filter(function(item){ return item.id !== 'convert_reminder_src'; });
      var tomorrow = new Date(Date.now() + 86400000);
      var dayAfter = new Date(Date.now() + 172800000);
      var futureOne = tomorrow.getFullYear() + '-' + pad2(tomorrow.getMonth() + 1) + '-' + pad2(tomorrow.getDate());
      var futureTwo = dayAfter.getFullYear() + '-' + pad2(dayAfter.getMonth() + 1) + '-' + pad2(dayAfter.getDate());
      todoData.items.push({
        id: 'convert_custom_src', title: '多日期待办', repeat: 'custom',
        dates: [futureOne, futureTwo], createdDate: wTodayStr(), done: false, doneDates: {}
      });
      var beforeCustom = reminderData.items.length;
      convertTodoToReminder('convert_custom_src');
      var customCreatedCount = reminderData.items.length - beforeCustom;
      var customCreatedReminder = reminderData.items.filter(function(item){
        return item.title === '多日期待办';
      })[0];
      if (customCreatedReminder) {
        reminderData.items = reminderData.items.filter(function(item){
          return item.id !== customCreatedReminder.id;
        });
      }
      todoData.archived = todoData.archived.filter(function(item){
        return item.id !== 'convert_custom_src';
      });
      saveTodoState();
      saveReminderState(false);
      renderTodoPage();
      renderReminderPage();
      return {
        todoArchived: todoArchived,
        reminderCreated: reminderCreated,
        reminderArchived: reminderArchived,
        todoCreated: todoCreated,
        customCreatedCount: customCreatedCount,
        customCreatedMode: customCreatedReminder && customCreatedReminder.mode,
        customCreatedDatesKept: !!customCreatedReminder &&
          (customCreatedReminder.dates || []).length === 2
      };
    })()`);
    assert.deepEqual(conversions, {
      todoArchived: true,
      reminderCreated: true,
      reminderArchived: true,
      todoCreated: true,
      customCreatedCount: 1,
      customCreatedMode: 'custom',
      customCreatedDatesKept: true
    });

    const typography = await evaluate(cdp, `(function(){
      var size = function(selector){ return getComputedStyle(document.querySelector(selector)).fontSize; };
      var savedRecords = wd.todayRecords;
      wd.todayRecords = [{ time: '08:00', amount: 200 }];
      renderWater();
      var waterRecord = size('.ramt');
      wd.todayRecords = savedRecords;
      renderWater();
      return {
        waterBody: size('#water-hero-sub'),
        fitBody: size('.fit-desc'),
        todoBody: size('.todo-sub'),
        reminderBody: size('.reminder-sub'),
        todoCard: size('.todo-copy b'),
        reminderCard: size('.reminder-copy b'),
        homeCardLabel: size('.home-card b'),
        pageTitle: size('.fit-title'),
        waterQuick: size('.qbtn'),
        waterInput: size('#w-input'),
        waterRecord: waterRecord,
        waterFont: getComputedStyle(document.querySelector('.qbtn')).fontFamily,
        commonFont: getComputedStyle(document.querySelector('.todo-add')).fontFamily,
        todoTitleWrap: getComputedStyle(document.querySelector('.todo-copy b')).whiteSpace,
        reminderTitleWrap: getComputedStyle(document.querySelector('.reminder-copy b')).whiteSpace
      };
    })()`);
    assert.equal(typography.waterBody, '13px');
    assert.equal(typography.fitBody, '13px');
    assert.equal(typography.todoBody, '13px');
    assert.equal(typography.reminderBody, '13px');
    assert.equal(typography.todoCard, '14px');
    assert.equal(typography.reminderCard, '14px');
    assert.equal(typography.homeCardLabel, '16px');
    assert.equal(typography.pageTitle, '27px');
    assert.equal(typography.waterQuick, '13px');
    assert.equal(typography.waterInput, '14px');
    assert.equal(typography.waterRecord, '13px');
    assert.equal(typography.waterFont, typography.commonFont);
    assert.equal(typography.todoTitleWrap, 'normal');
    assert.equal(typography.reminderTitleWrap, 'normal');

    const snooze = await evaluate(cdp, `(function(){
      var originalNative = window.AppNative;
      var calls = [];
      window.AppNative = {
        scheduleSnoozeNotification: function(type, id, title, minutes){
          calls.push({ type: type, id: id, title: title, minutes: minutes });
          return true;
        }
      };
      openSnoozeDialog('todo', 'todo_daily', '今晚的待办');
      byId('snooze-minutes').value = '17';
      saveSnooze();
      reminderData.items.push({
        id: 'snooze_once', title: '测试提醒', mode: 'once', time: '09:00',
        date: '2099-01-01', createdAt: new Date().toISOString()
      });
      var occurrenceKey = 'snooze_once|2099-01-01|09:00';
      openSnoozeDialog('standalone', 'snooze_once', '测试提醒', occurrenceKey);
      byId('snooze-minutes').value = '30';
      saveSnooze();
      var snoozedArchived = reminderData.archived.some(function(item){
        return item.id === 'snooze_once' && item.archiveReason === 'snoozed';
      });
      reminderData.archived = reminderData.archived.filter(function(item){
        return item.id !== 'snooze_once';
      });
      saveReminderState(false);
      renderReminderPage();
      window.AppNative = originalNative;
      return {
        calls: calls,
        sheetClosed: !byId('sheet').classList.contains('on'),
        occurrenceHandled: reminderData.handledOccurrences[occurrenceKey] === true,
        snoozedArchived: snoozedArchived
      };
    })()`);
    assert.deepEqual(snooze.calls, [
      { type: 'todo', id: 'todo_daily', title: '今晚的待办', minutes: 17 },
      { type: 'standalone', id: 'snooze_once', title: '测试提醒', minutes: 30 }
    ]);
    assert.equal(snooze.sheetClosed, true);
    assert.equal(snooze.occurrenceHandled, true);
    assert.equal(snooze.snoozedArchived, true);

    const csv = fs.readFileSync(csvPath, 'utf8');
    const ledger = await evaluate(cdp, `(function(){
      ledgerData = ledgerDefaultState();
      saveLedgerState();
      var first = importLedgerCsvText(${JSON.stringify(csv)});
      var second = importLedgerCsvText(${JSON.stringify(csv)});
      var total = 0, count = 0, childCount = 0;
      ledgerData.books.forEach(function(book){
        if (book.parentId) childCount++;
        book.records.forEach(function(record){ total += record.amount; count++; });
      });
      var parentIds = ledgerData.books.filter(function(book){
        return ledgerData.books.some(function(child){ return child.parentId === book.id; });
      }).map(function(book){ return book.id; });
      var rootCount = ledgerData.books.filter(function(book){ return !book.parentId; }).length;
      var visibleRows = byId('ledger-tree').querySelectorAll('.ledger-tree-row').length;
      var initialRecordRows = byId('ledger-list').querySelectorAll('.ledger-record').length;
      var recentAboveAdd = !!(byId('ledger-record-box').compareDocumentPosition(document.querySelector('.ledger-actions')) & Node.DOCUMENT_POSITION_FOLLOWING);
      var searchBelowAdd = !!(document.querySelector('.ledger-actions').compareDocumentPosition(document.querySelector('.ledger-search-box')) & Node.DOCUMENT_POSITION_FOLLOWING);
      var eventTreeDefaultCollapsed = byId('ledger-tree').hidden &&
        byId('ledger-tree-head').getAttribute('aria-expanded') === 'false';
      byId('ledger-tree-head').click();
      var eventTreeCanOpen = !byId('ledger-tree').hidden;
      byId('ledger-tree-head').click();
      var eventTreeCanClose = byId('ledger-tree').hidden;
      var recordHead = byId('ledger-record-box').querySelector('.ledger-record-head');
      recordHead.click();
      var expandedRecordRows = byId('ledger-list').querySelectorAll('.ledger-record').length;
      recordHead.click();
      var hiddenRecordRows = byId('ledger-list').querySelectorAll('.ledger-record').length;
      recordHead.click();
      var previewRecordRowsAgain = byId('ledger-list').querySelectorAll('.ledger-record').length;
      var eventFont = getComputedStyle(byId('ledger-tree').querySelector('.ledger-tree-select')).fontSize;
      var monthFont = getComputedStyle(byId('ledger-month-list').querySelector('.ledger-month-row b')).fontSize;
      var pieSegments = Math.max(0, byId('ledger-category-pie').querySelectorAll('circle').length - 1);
      var categoryRows = byId('ledger-category-list').querySelectorAll('.ledger-category-row').length;
      var eventMonths = byId('ledger-event-month-list').querySelectorAll('.ledger-event-month-row').length;
      var monthsBox = document.querySelector('.ledger-months-box');
      var monthsDefaultCollapsed = !monthsBox.open;
      monthsBox.querySelector('summary').click();
      var monthsCanOpen = monthsBox.open;
      monthsBox.querySelector('summary').click();
      var monthsCanClose = !monthsBox.open;
      var recordEditButtonsRemoved = byId('ledger-list').querySelectorAll('button[data-action="editLedgerRecord"]').length === 0;
      var recordRowsEditable = byId('ledger-list').querySelectorAll('.ledger-record[data-action="editLedgerRecord"]').length > 0;
      var recordDeleteButtons = byId('ledger-list').querySelectorAll('[data-action="deleteLedgerRecord"]').length > 0;
      openLedgerMonthReport('2026-09');
      var reportHasPie = byId('sheet').querySelectorAll('.ledger-pie').length === 1;
      closeSheet();
      editLedgerTag('路费');
      byId('ledger-tag-edit').value = '交通';
      saveLedgerTagEdit();
      var editedTag = ledgerData.tags.indexOf('交通') >= 0 && ledgerData.tags.indexOf('路费') < 0;
      var recordsRenamed = ledgerAllEntries().some(function(entry){ return entry.record.tag === '交通'; });
      deleteLedgerTag('交通');
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      var deletedTag = ledgerData.tags.indexOf('交通') < 0;
      var recordsPreserved = ledgerAllEntries().some(function(entry){ return entry.record.tag === '交通'; });
      closeSheet();
      var searchCounts = {};
      ['2026-09', '交通', '高铁', '305.00'].forEach(function(query){
        ledgerSearchQuery = query;
        if (byId('ledger-search')) byId('ledger-search').value = query;
        renderLedgerPage();
        searchCounts[query] = byId('ledger-list').querySelectorAll('.ledger-record').length;
      });
      var searchRows = byId('ledger-list').querySelectorAll('.ledger-record').length;
      var searchCountText = byId('ledger-record-count').textContent;
      ledgerSearchQuery = '';
      if (byId('ledger-search')) byId('ledger-search').value = '';
      renderLedgerPage();
      openLedgerSettingsPage();
      var settingsOpened = byId('p-ledger-settings').classList.contains('on') &&
        document.body.dataset.page === 'ledger-settings';
      var settingsPage = byId('p-ledger-settings');
      var settingsGroupFlex = getComputedStyle(settingsPage.querySelector('.settings-group')).flexShrink;
      var settingsOverflow = getComputedStyle(settingsPage).overflowY;
      var settingsChildButton = !!settingsPage.querySelector('[data-action="openLedgerChildBookSheet"]');
      var settingsScrollable = settingsPage.scrollHeight > settingsPage.clientHeight;
      settingsPage.scrollTop = 60;
      var settingsScrollWorks = settingsPage.scrollTop > 0;
      settingsPage.scrollTop = 0;
      renameCurrentLedgerEvent();
      byId('ledger-event-name-edit').value = '旅行';
      saveLedgerEventName();
      var renamedRoot = !!currentLedgerBook() && currentLedgerBook().name === '旅行';
      var rootId = ledgerRootBook(currentLedgerBook()).id;
      archiveCurrentLedgerEvent();
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      var archivedEvent = archivedLedgerRoots().some(function(book){ return book.id === rootId; });
      var archiveButtonShown = !!byId('ledger-settings-archive').querySelector('[data-action="restoreLedgerEvent"]');
      restoreLedgerEvent(rootId);
      var restoredEvent = currentLedgerBook() && currentLedgerBook().id === rootId;
      var childBook = ledgerData.books.filter(function(book){ return !!book.parentId; })[0];
      ledgerData.selectedId = childBook.id;
      archiveCurrentLedgerEvent();
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      var childArchived = ledgerIsArchived(childBook) &&
        archivedLedgerRoots().some(function(book){ return book.id === childBook.id; });
      var parentSelectedAfterChildArchive = currentLedgerBook() &&
        currentLedgerBook().id === childBook.parentId;
      restoreLedgerEvent(childBook.id);
      var childRestored = !ledgerIsArchived(childBook) &&
        currentLedgerBook() && currentLedgerBook().id === childBook.id;
      var allExportCount = buildLedgerCsv(true).count;
      closeLedgerSettingsPage();
      return {
        first: first,
        second: second,
        total: Math.round(total * 100) / 100,
        count: count,
        childCount: childCount,
        allCollapsed: parentIds.every(function(id){ return ledgerCollapsed[id] === true; }),
        visibleRows: visibleRows,
        rootCount: rootCount,
        initialRecordRows: initialRecordRows,
        recentAboveAdd: recentAboveAdd,
        searchBelowAdd: searchBelowAdd,
        eventTreeDefaultCollapsed: eventTreeDefaultCollapsed,
        eventTreeCanOpen: eventTreeCanOpen,
        eventTreeCanClose: eventTreeCanClose,
        expandedRecordRows: expandedRecordRows,
        hiddenRecordRows: hiddenRecordRows,
        previewRecordRowsAgain: previewRecordRowsAgain,
        eventFont: eventFont,
        monthFont: monthFont,
        pieSegments: pieSegments,
        categoryRows: categoryRows,
        eventMonths: eventMonths,
        monthsDefaultCollapsed: monthsDefaultCollapsed,
        monthsCanOpen: monthsCanOpen,
        monthsCanClose: monthsCanClose,
        recordEditButtonsRemoved: recordEditButtonsRemoved,
        recordRowsEditable: recordRowsEditable,
        recordDeleteButtons: recordDeleteButtons,
        reportHasPie: reportHasPie,
        editedTag: editedTag,
        recordsRenamed: recordsRenamed,
        deletedTag: deletedTag,
        recordsPreserved: recordsPreserved,
        searchRows: searchRows,
        searchCounts: searchCounts,
        searchCountText: searchCountText,
        settingsOpened: settingsOpened,
        settingsGroupFlex: settingsGroupFlex,
        settingsOverflow: settingsOverflow,
        settingsChildButton: settingsChildButton,
        settingsScrollable: settingsScrollable,
        settingsScrollWorks: settingsScrollWorks,
        renamedRoot: renamedRoot,
        archivedEvent: archivedEvent,
        archiveButtonShown: archiveButtonShown,
        restoredEvent: restoredEvent,
        childArchived: childArchived,
        parentSelectedAfterChildArchive: parentSelectedAfterChildArchive,
        childRestored: childRestored,
        allExportCount: allExportCount
      };
    })()`);
    assert.equal(ledger.first.imported, 118);
    assert.equal(ledger.first.skipped, 0);
    assert.equal(ledger.second.imported, 0);
    assert.equal(ledger.second.skipped, 118);
    assert.equal(ledger.total, 12449.6);
    assert.equal(ledger.count, 118);
    assert.equal(ledger.childCount, 10);
    assert.equal(ledger.allCollapsed, true);
    assert.equal(ledger.visibleRows, ledger.rootCount);
    assert.equal(ledger.initialRecordRows, 3);
    assert.equal(ledger.recentAboveAdd, true);
    assert.equal(ledger.searchBelowAdd, true);
    assert.equal(ledger.eventTreeDefaultCollapsed, true);
    assert.equal(ledger.eventTreeCanOpen, true);
    assert.equal(ledger.eventTreeCanClose, true);
    assert.ok(ledger.expandedRecordRows > 3);
    assert.equal(ledger.hiddenRecordRows, 0);
    assert.equal(ledger.previewRecordRowsAgain, 3);
    assert.equal(ledger.eventFont, '13px');
    assert.equal(ledger.monthFont, '13px');
    assert.ok(ledger.pieSegments > 0);
    assert.ok(ledger.categoryRows > 0);
    assert.ok(ledger.eventMonths > 0);
    assert.equal(ledger.monthsDefaultCollapsed, true);
    assert.equal(ledger.monthsCanOpen, true);
    assert.equal(ledger.monthsCanClose, true);
    assert.equal(ledger.recordEditButtonsRemoved, true);
    assert.equal(ledger.recordRowsEditable, true);
    assert.equal(ledger.recordDeleteButtons, true);
    assert.equal(ledger.reportHasPie, true);
    assert.equal(ledger.editedTag, true);
    assert.equal(ledger.recordsRenamed, true);
    assert.equal(ledger.deletedTag, true);
    assert.equal(ledger.recordsPreserved, true);
    assert.ok(ledger.searchRows > 0);
    assert.ok(ledger.searchRows < ledger.count);
    assert.ok(ledger.searchCounts['2026-09'] > 0);
    assert.ok(ledger.searchCounts['交通'] > 0);
    assert.ok(ledger.searchCounts['高铁'] > 0);
    assert.ok(ledger.searchCounts['305.00'] > 0);
    assert.ok(ledger.searchCountText.indexOf('/ 118') >= 0);
    assert.equal(ledger.settingsOpened, true);
    assert.equal(ledger.settingsGroupFlex, '0');
    assert.equal(ledger.settingsOverflow, 'auto');
    assert.equal(ledger.settingsChildButton, true);
    assert.equal(ledger.settingsScrollable, true);
    assert.equal(ledger.settingsScrollWorks, true);
    assert.equal(ledger.renamedRoot, true);
    assert.equal(ledger.archivedEvent, true);
    assert.equal(ledger.archiveButtonShown, true);
    assert.equal(ledger.restoredEvent, true);
    assert.equal(ledger.childArchived, true);
    assert.equal(ledger.parentSelectedAfterChildArchive, true);
    assert.equal(ledger.childRestored, true);
    assert.equal(ledger.allExportCount, 118);

    await evaluate(cdp, `(function(){
      S.quitDate = Date.now() - 86400000;
      saveS();
      wd.dailyGoal = 2345;
      wd.todayRecords = [{ time: '08:00', amount: 300 }];
      wSave();
      saveWorkout();
      saveTodoState();
      saveReminderState();
      saveLedgerState();
      saveMealState();
      saveAlcoholState();
      saveCountdownState();
      setHomeLayout('facet');
      var backup = appBackupPayload();
      backup.data.water.dailyGoal = 2600;
      receiveAppBackup(JSON.stringify(backup));
      document.querySelector('[data-action="resolveAppConfirm"][data-args="[true]"]').click();
      return true;
    })()`);
    await delay(500);
    await waitForApp(cdp);
    const restored = await evaluate(cdp, `(function(){
      var water = JSON.parse(localStorage.getItem('water_tracker_data'));
      var fitness = JSON.parse(localStorage.getItem('fitness_app_v1'));
      var todo = JSON.parse(localStorage.getItem('todo_app_v1'));
      var reminders = JSON.parse(localStorage.getItem('reminder_app_v1'));
      var ledger = JSON.parse(localStorage.getItem('ledger_app_v1'));
      var meals = JSON.parse(localStorage.getItem('meals_app_v1'));
      var alcohol = JSON.parse(localStorage.getItem('alcohol_app_v1'));
      var countdown = JSON.parse(localStorage.getItem('countdown_app_v1'));
      var quit = JSON.parse(localStorage.getItem('quit_app_v1'));
      var previous = JSON.parse(localStorage.getItem('bu_pre_restore_v1'));
      return {
        homeLayout: localStorage.getItem(HOME_LAYOUT_KEY) ? JSON.parse(localStorage.getItem(HOME_LAYOUT_KEY)) : '',
        waterGoal: water.dailyGoal,
        fitnessSessions: fitness.sessions.length,
        todoItems: todo.items.length,
        todoArchived: todo.archived.length,
        reminderItems: reminders.items.length,
        reminderArchived: reminders.archived.length,
        ledgerRecords: ledger.books.reduce(function(sum, book){ return sum + book.records.length; }, 0),
        mealRecords: meals.records.length,
        alcoholRecords: alcohol.records.length,
        countdownItems: countdown.items.length,
        quitDate: quit.quitDate,
        previousGoal: previous.data.water.dailyGoal,
        previousReminders: previous.data.reminders.items.length,
        previousMeals: previous.data.meals.records.length,
        previousAlcohol: previous.data.alcohol.records.length,
        previousCountdown: previous.data.countdown.items.length,
        previousHomeLayout: previous.data.settings.homeLayout,
        previousReminderArchived: previous.data.reminders.archived.length,
        previousTodoArchived: previous.data.todo.archived.length
      };
    })()`);
    assert.equal(restored.waterGoal, 2600);
    assert.equal(restored.homeLayout, 'facet');
    assert.equal(restored.fitnessSessions, 1);
    assert.equal(restored.todoItems, 2);
    assert.equal(restored.todoArchived, 2);
    assert.equal(restored.reminderItems, 8);
    assert.equal(restored.reminderArchived, 1);
    assert.equal(restored.ledgerRecords, 118);
    assert.equal(restored.mealRecords, 4);
    assert.equal(restored.alcoholRecords, 2);
    assert.equal(restored.countdownItems, 12);
    assert.ok(restored.quitDate > 0);
    assert.equal(restored.previousGoal, 2345);
    assert.equal(restored.previousReminders, 8);
    assert.equal(restored.previousMeals, 4);
    assert.equal(restored.previousAlcohol, 2);
    assert.equal(restored.previousCountdown, 12);
    assert.equal(restored.previousHomeLayout, 'facet');
    assert.equal(restored.previousReminderArchived, 1);
    assert.equal(restored.previousTodoArchived, 2);

    const countdownMigration = await evaluate(cdp, `(function(){
      localStorage.setItem(COUNTDOWN_KEY, JSON.stringify({
        schemaVersion: 1,
        filterGroupId: '',
        groups: [{ id: 'festival', name: '节日', kind: 'yearly', builtin: true }],
        items: [{ id: 'cd_yuandan', name: '元旦', calendar: 'solar', month: 1, day: 1, groupId: 'festival', builtin: true }]
      }));
      loadCountdownState();
      var afterLoad = countdownData.items.filter(function(it){ return it.id === 'cd_dongzhi'; }).length;
      var savedVersion = JSON.parse(localStorage.getItem(COUNTDOWN_KEY)).schemaVersion;
      countdownData.items = countdownData.items.filter(function(it){ return it.id !== 'cd_dongzhi'; });
      saveCountdownState();
      loadCountdownState();
      var afterDelete = countdownData.items.some(function(it){ return it.id === 'cd_dongzhi'; });
      return { afterLoad: afterLoad, savedVersion: savedVersion, afterDelete: afterDelete };
    })()`);
    assert.equal(countdownMigration.afterLoad, 1);
    assert.equal(countdownMigration.savedVersion, 2);
    assert.equal(countdownMigration.afterDelete, false);

    const legacyQuit = Date.now() - 48 * 3600000;
    await evaluate(cdp, `(function(){
      localStorage.removeItem(AKEY);
      localStorage.removeItem(LKEY);
      localStorage.setItem(QKEY, JSON.stringify({ registration: { quitDate: ${legacyQuit} } }));
      localStorage.setItem(LOLDKEY, JSON.stringify({
        events: [{
          id: 'legacy_event',
          name: '旧账本',
          records: [{ id: 'legacy_record', amount: 12.5, tag: '旧分类', date: '2026-10-01', note: '迁移测试' }]
        }]
      }));
      return true;
    })()`);
    await cdp.call('Page.reload', { ignoreCache: true });
    await waitForApp(cdp);
    await delay(300);
    const migrations = await evaluate(cdp, `(function(){
      var currentLedger = JSON.parse(localStorage.getItem(LKEY));
      return {
        quitDate: JSON.parse(localStorage.getItem(AKEY)).quitDate,
        quitSchema: JSON.parse(localStorage.getItem(AKEY)).schemaVersion,
        ledgerMigrated: !!(currentLedger && currentLedger.migrated),
        ledgerRecords: currentLedger.books.reduce(function(sum, book){ return sum + book.records.length; }, 0),
        oldLedgerPreserved: !!localStorage.getItem(LOLDKEY),
        oldQuitPreserved: !!localStorage.getItem(QKEY)
      };
    })()`);
    assert.equal(migrations.quitDate, legacyQuit);
    assert.equal(migrations.quitSchema, 2);
    assert.equal(migrations.ledgerMigrated, true);
    assert.equal(migrations.ledgerRecords, 1);
    assert.equal(migrations.oldLedgerPreserved, true);
    assert.equal(migrations.oldQuitPreserved, true);

    console.log('APP TESTS OK');
    console.log('navigation, meals, workout, todo, reminders, ledger CSV, backup restore, legacy migration');
  } finally {
    if (cdp) cdp.close();
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
    } else {
      child.kill('SIGKILL');
    }
    await delay(800);
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    } catch (error) {
      if (process.env.BU_TEST_DEBUG) console.error('Profile cleanup skipped:', error.message);
    }
  }
}

run().then(
  () => process.exit(0),
  error => {
    console.error(error.stack || error);
    process.exit(1);
  }
);

