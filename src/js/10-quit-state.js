/* ============================================================
   3. 状态加载（本 app 存档 → 旧版游戏存档只读迁移）
   ============================================================ */
function loadState(){
  var d = storeGet(AKEY, null);
  if (d && typeof d.quitDate === 'number' && d.quitDate > 0) {
    S = d;
    normalizeQuitHistory();
    normalizeSmokeState();
    return true;
  }

  // 首次运行：从旧游戏存档里只读取 quitDate，不碰旧存档
  var old = storeGet(QKEY, null);
  var legacy = old && old.registration && old.registration.quitDate;
  if (legacy > 0 && legacy <= Date.now()) {
    S = { quitDate: legacy, quitHistory: [] };
    normalizeSmokeState();
    saveS();
    return true;
  }
  return false;
}

function normalizeQuitHistory(){
  if (!Array.isArray(S.quitHistory)) S.quitHistory = [];
  S.quitHistory = S.quitHistory.filter(function(item){
    return item && Number(item.startedAt) > 0 && Number(item.endedAt) > 0 &&
      Number(item.durationMs) >= 0;
  }).slice(-100);
}

function normalizeSmokeState(){
  if (typeof S.smokeStart !== 'number' || !(S.smokeStart > 0)) S.smokeStart = 0;
  S.smokeCount = Math.max(0, Math.floor(Number(S.smokeCount) || 0));
  S.smokeView = !!S.smokeView;
  S.yanView = S.yanView === 'drink' ? 'drink' : 'quit';
}

function renderQuitPage(){
  var pillTxt = byId('yan-pill-txt');
  if (pillTxt) pillTxt.textContent = S.yanView === 'drink' ? '酒' : '烟';
  var quitPanel = byId('yan-quit-panel');
  var drinkPanel = byId('yan-drink-panel');
  if (quitPanel) quitPanel.classList.toggle('off', S.yanView === 'drink');
  if (drinkPanel) drinkPanel.classList.toggle('off', S.yanView !== 'drink');
  document.body.dataset.yan = S.yanView;
  var brand = byId('quit-brand-txt');
  if (brand) brand.textContent = '烟酒';
  var breakBtn = byId('btn-break');
  if (breakBtn) breakBtn.hidden = S.yanView === 'drink';
  var recordBox = byId('quit-record');
  if (recordBox && S.yanView === 'drink') recordBox.hidden = true;
  var segButtons = bySelector('#yan-seg button');
  each(segButtons, function(btn){
    var args = JSON.parse(btn.getAttribute('data-args'));
    btn.classList.toggle('on', !!args[0] === !!S.smokeView);
  });
  if (S.yanView === 'drink') {
    renderAlcoholPage();
    return;
  }
  var quitBlock = byId('quit-textblock');
  var smokeBlock = byId('smoke-textblock');
  if (quitBlock) quitBlock.classList.toggle('off', !!S.smokeView);
  if (smokeBlock) smokeBlock.classList.toggle('off', !S.smokeView);
  if (S.smokeView) renderSmoke();
  else renderQuit();
}

/* 右上角“烟 / 酒”：切换整个烟酒页的两个大视图 */
function toggleYanView(){
  S.yanView = S.yanView === 'drink' ? 'quit' : 'drink';
  saveS();
  renderQuitPage();
  fitClock();
}

/* 烟的页面：切换戒烟计时 / 抽烟统计 */
function setYanSmokeView(flag){
  S.smokeView = !!flag;
  saveS();
  renderQuitPage();
  fitClock();
}
function toggleSmokeView(){
  setYanSmokeView(!S.smokeView);
}

/* ============================================================
   4. 戒烟渲染
   ============================================================ */
function currentStageIdx(ms){
  var idx = -1;
  for (var i = 0; i < STAGES.length; i++) if (ms >= STAGES[i].ms) idx = i;
  return idx;
}

function setCurHead(label, badge){
  var el = byId('cur-t');
  if (!el) return;
  var html = '<span class="cdot"></span>' + label + '<em>' + badge + '</em>';
  if (el.getAttribute('data-h') !== html) {
    el.innerHTML = html;
    el.setAttribute('data-h', html);
  }
}

function renderQuit(){
  setTxt('quit-kicker', '戒烟时间');
  if (!S.quitDate) {
    renderQuitRecord(0);
    setClockValues(0, true);
    setCurHead('等待设置', '0/' + STAGES.length);
    byId('cur-d').textContent = '先设置你开始戒烟的时间。';
    setTxt('quit-hero-title', '从今天开始');
    setTxt('quit-hero-sub', '先设置戒烟起点，之后每次打开都会看到身体恢复的进度。');
    byId('next-t').textContent = STAGES[0].d;
    byId('next-v').textContent = '--';
    byId('barfill').style.width = '0%';
    applyClockProgress(0);
    if (lastStageIdx !== -1) { lastStageIdx = -1; renderStageList(-1); }
    return;
  }
  var now = Date.now();
  var ms = Math.max(0, now - S.quitDate);
  renderQuitRecord(ms);
  setClockValues(ms);
  setTxt('quit-hero-title', '身体正在回来');

  var idx = currentStageIdx(ms);

  // 当前身体状况
  if (idx >= 0) {
    setCurHead('戒烟 ' + STAGES[idx].t, (idx + 1) + '/' + STAGES.length);
    byId('cur-d').textContent = STAGES[idx].d;
    setTxt('quit-hero-sub', STAGES[idx].d);
  } else {
    setCurHead('刚刚开始', '0/' + STAGES.length);
    byId('cur-d').textContent = '身体仍在代谢尼古丁，先坚持住最初的 20 分钟。';
    setTxt('quit-hero-sub', '身体仍在代谢尼古丁，先坚持住最初的 20 分钟。');
  }

  // 下一阶段
  var next = STAGES[idx + 1];
  var curMs = idx >= 0 ? STAGES[idx].ms : 0;
  if (next) {
    byId('next-t').textContent = next.d;
    byId('next-v').textContent = fmtGapShort(next.ms - ms);
    var span = next.ms - curMs;
    var pct = span > 0 ? Math.min(1, Math.max(0, (ms - curMs) / span)) : 0;
    byId('barfill').style.width = (pct * 100).toFixed(2) + '%';
    setClockDayProgress(now);
  } else {
    byId('next-t').textContent = '全部阶段已达成，身体已接近从不吸烟者水平';
    byId('next-v').textContent = '已完成';
    byId('barfill').style.width = '100%';
    setClockDayProgress(now);
  }

  if (idx !== lastStageIdx) {
    lastStageIdx = idx;
    renderStageList(idx);
  }
}

function quitRecordDuration(ms){
  var minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes >= 1440) return Math.floor(minutes / 1440) + ' 天';
  if (minutes >= 60) return Math.floor(minutes / 60) + ' 小时';
  return Math.max(1, minutes) + ' 分钟';
}

function quitRecordDate(ms){
  var d = new Date(ms);
  return d.getFullYear() + '.' + pad2(d.getMonth() + 1) + '.' + pad2(d.getDate());
}

function renderQuitRecord(currentMs){
  var box = byId('quit-record');
  if (!box) return;
  if (!S.quitDate) {
    box.innerHTML = '';
    box.hidden = true;
    return;
  }
  normalizeQuitHistory();
  var history = S.quitHistory || [];
  box.hidden = false;
  if (!history.length) {
    box.innerHTML = '<b>你第一次走这么远</b>';
    return;
  }
  var longest = history.slice().sort(function(a, b){
    return Number(b.durationMs) - Number(a.durationMs);
  })[0];
  var last = history.slice().sort(function(a, b){
    return Number(b.endedAt) - Number(a.endedAt);
  })[0];
  if (currentMs >= Number(longest.durationMs)) {
    box.innerHTML = '<b>你第一次走这么远</b>';
  } else {
    box.innerHTML = '<b>最久 ' + quitRecordDuration(longest.durationMs) +
      '</b><small>' + quitRecordDate(last.endedAt) + '</small>';
  }
}

/* 五套皮肤共用的时间数字：天/时/分/秒，unset 时全部显示 -- */
function setClockValues(ms, unset){
  if (unset) {
    setTxt('r-d', '--'); setTxt('r-h', '--'); setTxt('r-m', '--'); setTxt('r-s', '--');
    setTxt('e-d', '--'); setTxt('e-h', '--'); setTxt('e-m', '--'); setTxt('e-s', '--');
    setTxt('f-d', '--'); setTxt('f-h', '--'); setTxt('f-m', '--'); setTxt('f-s', '--');
    setTxt('n-d', '--'); setTxt('n-h', '--'); setTxt('n-m', '--'); setTxt('n-s', '--');
    updateFlip('0', '00', '00', '00');
    if (lastDLen !== -1) { lastDLen = -1; fitClock(); }
    return;
  }
  ms = Math.max(0, Number(ms) || 0);
  var s = Math.floor(ms / 1000);
  var d = Math.floor(s / 86400);
  var h = Math.floor((s % 86400) / 3600);
  var m = Math.floor((s % 3600) / 60);
  var sec = s % 60;
  var hh = pad2(h), mm = pad2(m), ss = pad2(sec);
  setTxt('r-d', '' + d); setTxt('r-h', hh); setTxt('r-m', mm); setTxt('r-s', ss);
  setTxt('e-d', '' + d); setTxt('e-h', hh); setTxt('e-m', mm); setTxt('e-s', ss);
  setTxt('f-d', '' + d); setTxt('f-h', hh); setTxt('f-m', mm); setTxt('f-s', ss);
  setTxt('n-d', '' + d); setTxt('n-h', hh); setTxt('n-m', mm); setTxt('n-s', ss);
  var dl = String(d).length;
  var roundDay = document.querySelector('.roundday');
  if (roundDay) roundDay.dataset.len = dl >= 5 ? '5' : (dl === 4 ? '4' : '');
  if (dl !== lastDLen) { lastDLen = dl; fitClock(); }   // 位数变化时重算字号
  updateFlip('' + d, hh, mm, ss);
}

/* 抽烟统计视图：同一套皮肤，时钟从统计起点开始计 */
function renderSmoke(){
  setTxt('quit-kicker', '抽烟统计');
  setTxt('quit-hero-title', '这段时间抽了多少');
  var start = Number(S.smokeStart) > 0 ? S.smokeStart : 0;
  var count = Math.max(0, Math.floor(Number(S.smokeCount) || 0));
  var now = Date.now();
  if (!start) {
    setClockValues(0, true);
    applyClockProgress(0);
    setTxt('quit-hero-sub', '先设置统计起点，破戒会自动 +1 根。');
    var c1 = byId('smoke-count');
    if (c1 && c1.textContent !== String(count)) c1.textContent = String(count);
    var m1 = byId('smoke-meta');
    if (m1 && m1.textContent !== '尚未设置起点，到 ⋮ 里开始统计') m1.textContent = '尚未设置起点，到 ⋮ 里开始统计';
    renderSmokeRecord(0);
    return;
  }
  var ms = Math.max(0, now - start);
  setClockValues(ms);
  setTxt('quit-hero-sub', '破戒时自动 +1，起点与数量可在设置里调整。');
  var s = Math.floor(ms / 1000);
  var days = Math.max(1, Math.floor(s / 86400) + (s % 86400 > 0 ? 1 : 0));
  var avg = count > 0 ? (count / days).toFixed(1) : '0';
  var meta = '从 ' + quitRecordDate(start) + ' 开始 · 平均每天 ' + avg + ' 根';
  var c2 = byId('smoke-count');
  if (c2 && c2.textContent !== String(count)) c2.textContent = String(count);
  var m2 = byId('smoke-meta');
  if (m2 && m2.textContent !== meta) m2.textContent = meta;
  renderSmokeRecord(ms);
  setClockDayProgress(now);
}

/* 抽烟统计视图右上角的记录：共几根 + 起点日期 */
function renderSmokeRecord(ms){
  var box = byId('quit-record');
  if (!box) return;
  var start = Number(S.smokeStart) > 0 ? S.smokeStart : 0;
  var count = Math.max(0, Math.floor(Number(S.smokeCount) || 0));
  if (!start) {
    box.innerHTML = '<b>尚未开始统计</b>';
    box.hidden = false;
    return;
  }
  box.innerHTML = '<b>共 ' + count + ' 根</b><small>自 ' + quitRecordDate(start) + '</small>';
}

function setTxt(id, v){
  var el = byId(id);
  if (el && el.textContent !== v) el.textContent = v;
}

/* 环形/轨迹皮肤：从戒烟那一刻起每 24 小时走一圈，
   与倒计时的时分秒一致（戒烟时刻为空，满 24 小时走满，随后重新开始） */
function setClockDayProgress(now){
  now = Number(now) || Date.now();
  var base = S.smokeView && Number(S.smokeStart) > 0 ? S.smokeStart : S.quitDate;
  if (!base || base <= 0) { applyClockProgress(0); return; }
  var since = Math.max(0, now - base);
  var lapStart = base + Math.floor(since / 86400000) * 86400000;
  applyClockProgress((now - lapStart) / 86400000);
}

function applyClockProgress(pct){
  pct = Math.min(1, Math.max(0, Number(pct) || 0));
  var clocks = byId('clocks');
  if (clocks) clocks.style.setProperty('--stage', pct);

  var rings = [{ id: 'round-ring', radius: 128 }];
  each(rings, function(item){
    var ring = byId(item.id);
    if (!ring) return;
    var circumference = 2 * Math.PI * item.radius;
    ring.setAttribute('stroke-dasharray', circumference.toFixed(2));
    ring.setAttribute('stroke-dashoffset', (circumference * (1 - pct)).toFixed(2));
  });

  var wind = byId('enso-ring');
  if (wind) {
    var windLength = wind.getTotalLength();
    wind.setAttribute('stroke-dasharray', windLength.toFixed(2));
    wind.setAttribute('stroke-dashoffset', (windLength * (1 - pct)).toFixed(2));
  }

  var angle = pct * Math.PI * 2;
  ['orbit-dot', 'orbit-glow'].forEach(function(id){
    var dot = byId(id);
    if (!dot) return;
    dot.setAttribute('cx', (140 + Math.cos(angle) * 128).toFixed(2));
    dot.setAttribute('cy', (140 + Math.sin(angle) * 128).toFixed(2));
  });

  var flow = byId('flow-track');
  var flowDot = byId('flow-dot');
  if (flow && flowDot) {
    var length = flow.getTotalLength();
    var point = flow.getPointAtLength(length * pct);
    flowDot.setAttribute('cx', point.x.toFixed(2));
    flowDot.setAttribute('cy', point.y.toFixed(2));
  }
}

function renderStageList(idx){
  var html = '';
  for (var i = 0; i < STAGES.length; i++) {
    var cls = i === idx ? 'srow now' : (i < idx ? 'srow past' : 'srow');
    html += '<div class="' + cls + '"><div class="st">' + STAGES[i].t + '</div><div class="sd">' + STAGES[i].d + '</div></div>';
  }
  byId('stagelist').innerHTML = html;
}
