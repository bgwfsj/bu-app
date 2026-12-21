/* ============================================================
   5.5 倒计时：日子倒计时 + 分组 + 农历换算
   ============================================================ */
var COUNTDOWN_DEFAULT_GROUPS = [
  { id: 'festival', name: '节日', kind: 'yearly' },
  { id: 'birthday', name: '生日', kind: 'yearly' },
  { id: 'event', name: '事件', kind: 'once' }
];
var COUNTDOWN_DEFAULT_ITEMS = [
  { id: 'cd_yuandan', name: '元旦', calendar: 'solar', month: 1, day: 1, groupId: 'festival' },
  { id: 'cd_chunjie', name: '春节', calendar: 'lunar', month: 1, day: 1, groupId: 'festival' },
  { id: 'cd_qingming', name: '清明', calendar: 'solar', month: 4, day: 5, groupId: 'festival' },
  { id: 'cd_wuyi', name: '五一', calendar: 'solar', month: 5, day: 1, groupId: 'festival' },
  { id: 'cd_guoqing', name: '十一', calendar: 'solar', month: 10, day: 1, groupId: 'festival' },
  { id: 'cd_dongzhi', name: '冬至', calendar: 'solar', month: 12, day: 22, groupId: 'festival' },
  { id: 'cd_shengdan', name: '圣诞节', calendar: 'solar', month: 12, day: 25, groupId: 'festival' },
  { id: 'cd_wansheng', name: '万圣节', calendar: 'solar', month: 10, day: 31, groupId: 'festival' },
  { id: 'cd_duanwu', name: '端午节', calendar: 'lunar', month: 5, day: 5, groupId: 'festival' },
  { id: 'cd_zhongqiu', name: '中秋节', calendar: 'lunar', month: 8, day: 15, groupId: 'festival' }
];

/* 农历数据表：1900–2100 年，每个字记录闰月与大小月 */
var CD_LUNAR_INFO = [
0x04bd8,0x04ae0,0x0a570,0x054d5,0x0d260,0x0d950,0x16554,0x056a0,0x09ad0,0x055d2,
0x04ae0,0x0a5b6,0x0a4d0,0x0d250,0x1d255,0x0b540,0x0d6a0,0x0ada2,0x095b0,0x14977,
0x04970,0x0a4b0,0x0b4b5,0x06a50,0x06d40,0x1ab54,0x02b60,0x09570,0x052f2,0x04970,
0x06566,0x0d4a0,0x0ea50,0x06e95,0x05ad0,0x02b60,0x186e3,0x092e0,0x1c8d7,0x0c950,
0x0d4a0,0x1d8a6,0x0b550,0x056a0,0x1a5b4,0x025d0,0x092d0,0x0d2b2,0x0a950,0x0b557,
0x06ca0,0x0b550,0x15355,0x04da0,0x0a5b0,0x14573,0x052b0,0x0a9a8,0x0e950,0x06aa0,
0x0aea6,0x0ab50,0x04b60,0x0aae4,0x0a570,0x05260,0x0f263,0x0d950,0x05b57,0x056a0,
0x096d0,0x04dd5,0x04ad0,0x0a4d0,0x0d4d4,0x0d250,0x0d558,0x0b540,0x0b6a0,0x195a6,
0x095b0,0x049b0,0x0a974,0x0a4b0,0x0b27a,0x06a50,0x06d40,0x0af46,0x0ab60,0x09570,
0x04af5,0x04970,0x064b0,0x074a3,0x0ea50,0x06b58,0x055c0,0x0ab60,0x096d5,0x092e0,
0x0c960,0x0d954,0x0d4a0,0x0da50,0x07552,0x056a0,0x0abb7,0x025d0,0x092d0,0x0cab5,
0x0a950,0x0b4a0,0x0baa4,0x0ad50,0x055d9,0x04ba0,0x0a5b0,0x15176,0x052b0,0x0a930,
0x07954,0x06aa0,0x0ad50,0x05b52,0x04b60,0x0a6e6,0x0a4e0,0x0d260,0x0ea65,0x0d530,
0x05aa0,0x076a3,0x096d0,0x04afb,0x04ad0,0x0a4d0,0x1d0b6,0x0d250,0x0d520,0x0dd45,
0x0b5a0,0x056d0,0x055b2,0x049b0,0x0a577,0x0a4b0,0x0aa50,0x1b255,0x06d20,0x0ada0,
0x14b63,0x09370,0x049f8,0x04970,0x064b0,0x168a6,0x0ea50,0x06b20,0x1a6c4,0x0aae0,
0x092e0,0x0d2e3,0x0c960,0x0d557,0x0d4a0,0x0da50,0x05d55,0x056a0,0x0a6d0,0x055d4,
0x052d0,0x0a9b8,0x0a950,0x0b4a0,0x0b6a6,0x0ad50,0x055a0,0x0aba4,0x0a5b0,0x052b0,
0x0b273,0x06930,0x07337,0x06aa0,0x0ad50,0x14b55,0x04b60,0x0a570,0x054e4,0x0d160,
0x0e968,0x0d520,0x0daa0,0x16aa6,0x056d0,0x04ae0,0x0a9d4,0x0a2d0,0x0d150,0x0f252,
0x0d520
];

function cdLunarLeapMonth(year){
  return year >= 1900 && year <= 2100 ? (CD_LUNAR_INFO[year - 1900] & 0xf) : 0;
}
function cdLunarLeapDays(year){
  return cdLunarLeapMonth(year) ? ((CD_LUNAR_INFO[year - 1900] & 0x10000) ? 30 : 29) : 0;
}
function cdLunarMonthDays(year, month){
  return (CD_LUNAR_INFO[year - 1900] & (0x10000 >> month)) ? 30 : 29;
}
function cdLunarYearDays(year){
  var sum = 348;
  for (var bit = 0x8000; bit > 0x8; bit >>= 1) {
    sum += (CD_LUNAR_INFO[year - 1900] & bit) ? 1 : 0;
  }
  return sum + cdLunarLeapDays(year);
}
function cdLunarToSolar(year, month, day, isLeap){
  if (year < 1900 || year > 2100 || month < 1 || month > 12) return null;
  if (isLeap && cdLunarLeapMonth(year) !== month) isLeap = false;
  var maxDay = isLeap ? cdLunarLeapDays(year) : cdLunarMonthDays(year, month);
  if (day < 1 || day > maxDay) return null;
  var offset = 0;
  for (var y = 1900; y < year; y++) offset += cdLunarYearDays(y);
  var leapMonth = cdLunarLeapMonth(year);
  if (isLeap) {
    for (var m = 1; m <= month; m++) offset += cdLunarMonthDays(year, m);
  } else {
    for (var m = 1; m < month; m++) offset += cdLunarMonthDays(year, m);
    if (leapMonth > 0 && month > leapMonth) offset += cdLunarLeapDays(year);
  }
  offset += day - 1;
  var t = new Date(1900, 0, 31);
  t.setDate(t.getDate() + offset);
  return { year: t.getFullYear(), month: t.getMonth() + 1, day: t.getDate() };
}

var CD_LUNAR_MONTH_NAMES = ['', '正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
var CD_LUNAR_DAY_UNITS = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
function cdLunarDateLabel(month, day){
  var mName = CD_LUNAR_MONTH_NAMES[month] || (month + '月');
  var dName;
  if (day === 10) dName = '初十';
  else if (day === 20) dName = '二十';
  else if (day === 30) dName = '三十';
  else {
    var tens = Math.floor(day / 10);
    var ones = day % 10;
    dName = (tens === 0 ? '初' : (tens === 1 ? '十' : '廿')) + CD_LUNAR_DAY_UNITS[ones];
  }
  return '农历 ' + mName + '月' + dName;
}

var countdownData = null;
var countdownDraftCalendar = 'solar';
var countdownDraftGroupId = 'festival';
var countdownDraftGroupKind = 'yearly';
var countdownDraftYear = 0;
var countdownDraftPinned = false;
var countdownDraftHidden = false;
var countdownEditingItemId = null;
var countdownEditingGroupId = null;

function countdownDefaultState(){
  return {
    schemaVersion: 2,
    filterGroupId: '',
    groups: COUNTDOWN_DEFAULT_GROUPS.map(function(g){
      return { id: g.id, name: g.name, kind: g.kind, builtin: true };
    }),
    items: COUNTDOWN_DEFAULT_ITEMS.map(function(item){
      return { id: item.id, name: item.name, calendar: item.calendar, month: item.month, day: item.day, groupId: item.groupId, builtin: true };
    })
  };
}

function normalizeCountdownState(data){
  var out = countdownDefaultState();
  var legacy = !data || Number(data.schemaVersion || 0) < 2;
  if (data && Array.isArray(data.groups)) {
    out.groups = data.groups.map(function(g, index){
      return {
        id: String(g && g.id) || ('cdg_' + index),
        name: String(g && g.name || '分组').slice(0, 12),
        kind: g && g.kind === 'once' ? 'once' : 'yearly',
        builtin: !!g && !!g.builtin
      };
    });
    if (!out.groups.length) out.groups = countdownDefaultState().groups;
  }
  if (data && Array.isArray(data.items)) {
    out.items = data.items.filter(function(item){
      return item && String(item.name) && item.month >= 1 && item.month <= 12 &&
        item.day >= 1 && item.day <= 31;
    }).map(function(item, index){
      var groupOk = out.groups.some(function(g){ return g.id === item.groupId; });
      return {
        id: String(item.id) || ('cdi_' + index),
        name: String(item.name).slice(0, 20),
        calendar: item.calendar === 'lunar' ? 'lunar' : 'solar',
        month: Math.round(item.month),
        day: Math.round(item.day),
        year: Number(item.year) >= 1900 && Number(item.year) <= 2100 ? Math.round(Number(item.year)) : 0,
        groupId: groupOk ? item.groupId : out.groups[0].id,
        builtin: !!item.builtin,
        pinned: !!item.pinned,
        hidden: !!item.hidden
      };
    });
  }
  if (legacy && !out.items.some(function(it){ return it.id === 'cd_dongzhi'; })) {
    out.items.push({ id: 'cd_dongzhi', name: '冬至', calendar: 'solar', month: 12, day: 22, groupId: 'festival', builtin: true });
  }
  var filterId = String(data && data.filterGroupId || '');
  if (filterId && out.groups.some(function(g){ return g.id === filterId; })) {
    out.filterGroupId = filterId;
  } else {
    out.filterGroupId = '';
  }
  return out;
}

function loadCountdownState(){
  countdownData = normalizeCountdownState(storeGet(COUNTDOWN_KEY, null));
  saveCountdownState();
}
function saveCountdownState(){
  if (!countdownData) countdownData = countdownDefaultState();
  countdownData.schemaVersion = 2;
  storeSet(COUNTDOWN_KEY, countdownData);
}

function countdownGroupMeta(id){
  if (!countdownData) return null;
  for (var i = 0; i < countdownData.groups.length; i++) {
    if (countdownData.groups[i].id === id) return countdownData.groups[i];
  }
  return countdownData.groups[0] || null;
}

function countdownFilterId(){
  return countdownData && countdownData.filterGroupId ? countdownData.filterGroupId : '';
}

function countdownSolarDate(item, year){
  if (item.calendar === 'lunar') return cdLunarToSolar(year, item.month, item.day, false);
  var maxDay = new Date(year, item.month, 0).getDate();
  if (item.day < 1 || item.day > maxDay) return null;
  return { year: year, month: item.month, day: item.day };
}

function countdownOccurrence(item, now){
  var group = countdownGroupMeta(item.groupId);
  var yearly = !group || group.kind === 'yearly';
  var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  var year = yearly ? now.getFullYear() : (Number(item.year) || now.getFullYear());
  var start = countdownSolarDate(item, year);
  if (!start) {
    if (!yearly) return null;
    var nextYear = countdownSolarDate(item, now.getFullYear() + 1);
    if (!nextYear) return null;
    start = nextYear;
  }
  var candidate = new Date(start.year, start.month - 1, start.day);
  var days = Math.round((candidate.getTime() - today.getTime()) / 86400000);
  if (days >= 0) {
    return { item: item, group: group, date: candidate, days: days, state: days === 0 ? 'today' : 'future' };
  }
  if (yearly) {
    var next = countdownSolarDate(item, now.getFullYear() + 1);
    if (!next) return null;
    var nextDate = new Date(next.year, next.month - 1, next.day);
    return {
      item: item, group: group, date: nextDate,
      days: Math.round((nextDate.getTime() - today.getTime()) / 86400000),
      state: 'future'
    };
  }
  return { item: item, group: group, date: candidate, days: days, state: 'past' };
}

function countdownDateLabel(item, date){
  var solar = '公历 ' + (date.getMonth() + 1) + '月' + date.getDate() + '日';
  var label = item.calendar === 'lunar' ?
    solar + ' · ' + cdLunarDateLabel(item.month, item.day) :
    solar;
  var group = countdownGroupMeta(item.groupId);
  if (group && group.kind === 'once' && Number(item.year) >= 1900) {
    label = item.year + '年 ' + label;
  }
  return label;
}

function countdownSorted(){
  var now = new Date();
  var rows = [];
  each(countdownData.items, function(item){
    if (item.hidden) return;
    if (countdownFilterId() && item.groupId !== countdownFilterId()) return;
    var occ = countdownOccurrence(item, now);
    if (!occ) return;
    occ.order = occ.state === 'today' ? 0 : (occ.state === 'future' ? 1 : 2);
    rows.push(occ);
  });
  rows.sort(function(a, b){
    var pinA = a.item.pinned ? 1 : 0;
    var pinB = b.item.pinned ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
    if (a.order !== b.order) return a.order - b.order;
    if (a.days !== b.days) return a.days - b.days;
    return String(a.item.name).localeCompare(String(b.item.name), 'zh-CN');
  });
  return rows;
}

function countdownHiddenRows(){
  var now = new Date();
  var rows = [];
  each(countdownData.items, function(item){
    if (!item.hidden) return;
    if (countdownFilterId() && item.groupId !== countdownFilterId()) return;
    var occ = countdownOccurrence(item, now);
    if (!occ) return;
    occ.order = occ.state === 'today' ? 0 : (occ.state === 'future' ? 1 : 2);
    rows.push(occ);
  });
  rows.sort(function(a, b){
    if (a.order !== b.order) return a.order - b.order;
    if (a.days !== b.days) return a.days - b.days;
    return String(a.item.name).localeCompare(String(b.item.name), 'zh-CN');
  });
  return rows;
}

function countdownNearest(){
  var rows = countdownSorted();
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].state === 'today' || rows[i].state === 'future') return rows[i];
  }
  return null;
}

function countdownRowHtml(occ){
  var stateHtml;
  if (occ.state === 'today') {
    stateHtml = '<span class="cd-state today"><b>今天</b><i>就是它</i></span>';
  } else if (occ.state === 'past') {
    stateHtml = '<span class="cd-state past"><b>' + Math.abs(occ.days) + '</b><i>天前</i></span>';
  } else {
    stateHtml = '<span class="cd-state"><b>' + occ.days + '</b><i>天后</i></span>';
  }
  var groupName = occ.group ? occ.group.name : '未分组';
  if (occ.item.pinned && !occ.item.hidden) groupName = '置顶 · ' + groupName;
  return '<button type="button" class="cd-row' + (occ.state === 'today' ? ' today' : '') +
    (occ.state === 'past' ? ' past' : '') + '"' + actionAttrs('openCountdownEditForm', [occ.item.id]) + '>' +
    stateHtml +
    '<span class="cd-main"><b>' + escHtml(occ.item.name) + '</b>' +
    '<small>' + escHtml(countdownDateLabel(occ.item, occ.date)) + '</small></span>' +
    '<em class="cd-tag">' + escHtml(groupName) + '</em></button>';
}

function renderCountdownPage(){
  if (!countdownData) return;
  var filterBtn = byId('btn-cd-filter');
  if (filterBtn) {
    var fid = countdownFilterId();
    var fg = fid ? countdownGroupMeta(fid) : null;
    filterBtn.textContent = fg ? fg.name : '全部';
    filterBtn.classList.toggle('on', !!fg);
  }
  var nearest = countdownNearest();
  var nextBox = byId('countdown-next');
  if (nextBox) {
    if (!nearest) {
      byId('countdown-next-days').textContent = '--';
      byId('countdown-next-unit').textContent = '天后';
      byId('countdown-next-name').textContent = '还没有日子';
    } else if (nearest.state === 'today') {
      byId('countdown-next-days').textContent = '今天';
      byId('countdown-next-unit').textContent = '';
      byId('countdown-next-name').textContent = nearest.item.name;
    } else {
      byId('countdown-next-days').textContent = String(nearest.days);
      byId('countdown-next-unit').textContent = '天后';
      byId('countdown-next-name').textContent = nearest.item.name;
    }
  }
  var list = byId('countdown-list');
  if (list) {
    var rows = countdownSorted();
    list.innerHTML = rows.length ? rows.map(countdownRowHtml).join('') :
      '<div class="cd-empty">还没有日子<br>把期待的日子，一个一个放进来。</div>';
  }
  var hiddenBox = byId('cd-hidden');
  var hiddenList = byId('cd-hidden-list');
  if (hiddenBox && hiddenList) {
    var hiddenRows = countdownHiddenRows();
    if (!hiddenRows.length) {
      hiddenBox.style.display = 'none';
    } else {
      hiddenBox.style.display = '';
      var summary = hiddenBox.querySelector('summary');
      if (summary) summary.textContent = '收起来的 ' + hiddenRows.length + ' 个日子';
      hiddenList.innerHTML = hiddenRows.map(countdownRowHtml).join('');
    }
  }
  renderDashboard();
}

function openCountdownMenu(){
  openSheet(
    '<h3>期盼</h3>' +
    '<p>日子分组决定倒计时的方式：每年重复，还是只等一次。</p>' +
    '<div class="settings-group cd-menu-group">' +
      '<button class="settings-row" data-action="openCountdownGroups">' +
        '<span><b>分组管理</b><small>节日、生日每年倒计时；事件只倒计时一次</small></span><em>管理 ›</em>' +
      '</button>' +
    '</div>' +
    '<div class="row"><button class="ghost" style="flex:1"' + actionAttrs('closeSheet') + '>关闭</button></div>'
  );
}

function openCountdownFilter(){
  if (!countdownData) return;
  var fid = countdownFilterId();
  var rows = [{ id: '', name: '全部' }].concat(countdownData.groups.map(function(g){
    return {
      id: g.id,
      name: g.name,
      count: countdownData.items.filter(function(it){ return it.groupId === g.id; }).length
    };
  }));
  openSheet(
    '<h3>筛选日子</h3>' +
    '<p>只看某个分组的日子，其他分组暂时隐藏；再选全部就恢复。</p>' +
    '<div class="settings-group cd-filter-list">' + rows.map(function(r){
      var active = fid === r.id;
      return '<button class="settings-row' + (active ? ' on' : '') + '"' +
        actionAttrs('setCountdownFilter', [r.id]) + '>' +
        '<span><b>' + escHtml(r.name) + '</b>' +
        '<small>' + (r.id ? (r.count + ' 个日子') : '显示所有分组') + '</small></span>' +
        (active ? '<em>当前 ›</em>' : '') + '</button>';
    }).join('') + '</div>' +
    '<div class="row"><button class="ghost" style="flex:1"' + actionAttrs('closeSheet') + '>关闭</button></div>'
  );
}

function setCountdownFilter(id){
  if (!countdownData) return;
  var ok = !id || countdownData.groups.some(function(g){ return g.id === id; });
  countdownData.filterGroupId = ok ? (id || '') : '';
  saveCountdownState();
  closeSheet();
  renderCountdownPage();
}

function countdownGroupChips(){
  return countdownData.groups.map(function(g){
    return '<button type="button" class="' + (countdownDraftGroupId === g.id ? 'on' : '') + '"' +
      actionAttrs('setCountdownGroup', [g.id]) + '>' + escHtml(g.name) +
      '<small>' + (g.kind === 'once' ? '仅一次' : '每年') + '</small></button>';
  }).join('');
}

function openCountdownAddForm(){
  countdownEditingItemId = null;
  countdownDraftCalendar = 'solar';
  countdownDraftGroupId = countdownData.groups[0] ? countdownData.groups[0].id : 'festival';
  countdownDraftYear = new Date().getFullYear();
  countdownDraftPinned = false;
  countdownDraftHidden = false;
  openSheet(
    '<h3>添加日子</h3>' +
    '<p>选择公历或农历，再填上月份和日期。</p>' +
    '<label class="todo-form-label">名字</label>' +
    '<input class="todo-form-input" id="cd-name" type="text" maxlength="20" placeholder="给这个日子起个名字">' +
    '<label class="todo-form-label">分组</label>' +
    '<div class="cd-group-pick" id="cd-group-pick">' + countdownGroupChips() + '</div>' +
    '<label class="todo-form-label">历法</label>' +
    '<div class="cd-cal-pick" id="cd-cal-pick">' +
      '<button type="button"' + actionAttrs('setCountdownCalendar', ['solar']) + '>公历</button>' +
      '<button type="button"' + actionAttrs('setCountdownCalendar', ['lunar']) + '>农历</button>' +
    '</div>' +
    '<div class="cd-flag-pick" id="cd-flag-pick">' +
      '<button type="button"' + actionAttrs('toggleCountdownFlag', ['pinned']) + '>置顶</button>' +
      '<button type="button"' + actionAttrs('toggleCountdownFlag', ['hidden']) + '>收起来</button>' +
    '</div>' +
    '<div class="alcohol-form-row" id="cd-date-row">' +
      '<div id="cd-year-cell" style="display:none"><label class="todo-form-label">年</label><input class="todo-form-input" id="cd-year" type="number" inputmode="numeric" min="1900" max="2100" value="' + countdownDraftYear + '"></div>' +
      '<div><label class="todo-form-label">月</label><input class="todo-form-input" id="cd-month" type="number" inputmode="numeric" min="1" max="12" value="1"></div>' +
      '<div><label class="todo-form-label">日</label><input class="todo-form-input" id="cd-day" type="number" inputmode="numeric" min="1" max="31" value="1"></div>' +
    '</div>' +
    '<div class="row"><button class="ghost"' + actionAttrs('closeSheet') + '>取消</button>' +
    '<button class="primary"' + actionAttrs('saveCountdownItem') + '>保存</button></div>'
  );
  renderCountdownFormState();
}

function openCountdownEditForm(id){
  var item = null;
  each(countdownData.items, function(it){ if (it.id === id) item = it; });
  if (!item) return;
  countdownEditingItemId = item.id;
  countdownDraftCalendar = item.calendar;
  countdownDraftGroupId = item.groupId;
  countdownDraftYear = Number(item.year) >= 1900 ? Number(item.year) : new Date().getFullYear();
  countdownDraftPinned = !!item.pinned;
  countdownDraftHidden = !!item.hidden;
  openSheet(
    '<h3>编辑日子</h3>' +
    '<p>改一改名字、日期或分组，保存后倒计时会重新计算。</p>' +
    '<label class="todo-form-label">名字</label>' +
    '<input class="todo-form-input" id="cd-name" type="text" maxlength="20" value="' + escHtml(item.name) + '">' +
    '<label class="todo-form-label">分组</label>' +
    '<div class="cd-group-pick" id="cd-group-pick">' + countdownGroupChips() + '</div>' +
    '<label class="todo-form-label">历法</label>' +
    '<div class="cd-cal-pick" id="cd-cal-pick">' +
      '<button type="button"' + actionAttrs('setCountdownCalendar', ['solar']) + '>公历</button>' +
      '<button type="button"' + actionAttrs('setCountdownCalendar', ['lunar']) + '>农历</button>' +
    '</div>' +
    '<div class="cd-flag-pick" id="cd-flag-pick">' +
      '<button type="button"' + actionAttrs('toggleCountdownFlag', ['pinned']) + '>置顶</button>' +
      '<button type="button"' + actionAttrs('toggleCountdownFlag', ['hidden']) + '>收起来</button>' +
    '</div>' +
    '<div class="alcohol-form-row" id="cd-date-row">' +
      '<div id="cd-year-cell" style="display:none"><label class="todo-form-label">年</label><input class="todo-form-input" id="cd-year" type="number" inputmode="numeric" min="1900" max="2100" value="' + countdownDraftYear + '"></div>' +
      '<div><label class="todo-form-label">月</label><input class="todo-form-input" id="cd-month" type="number" inputmode="numeric" min="1" max="12" value="' + item.month + '"></div>' +
      '<div><label class="todo-form-label">日</label><input class="todo-form-input" id="cd-day" type="number" inputmode="numeric" min="1" max="31" value="' + item.day + '"></div>' +
    '</div>' +
    '<div class="row"><button class="ghost"' + actionAttrs('deleteCountdownItem') + '>删除</button>' +
    '<button class="primary"' + actionAttrs('saveCountdownItem') + '>保存</button></div>'
  );
  renderCountdownFormState();
}

function renderCountdownFormState(){
  var picks = byId('cd-group-pick');
  if (picks) picks.innerHTML = countdownGroupChips();
  var cals = byId('cd-cal-pick');
  if (cals) {
    each(cals.querySelectorAll('button'), function(btn){
      var args = JSON.parse(btn.getAttribute('data-args'));
      btn.classList.toggle('on', countdownDraftCalendar === args[0]);
    });
  }
  var groupHint = byId('cd-group-hint');
  var g = countdownGroupMeta(countdownDraftGroupId);
  if (groupHint) {
    groupHint.textContent = g ? (g.kind === 'once' ? '只倒计时一次，过了就显示已过。' : '每年都会重新倒计时。') : '';
  }
  var yearCell = byId('cd-year-cell');
  if (yearCell) {
    yearCell.style.display = g && g.kind === 'once' ? '' : 'none';
  }
  var dateRow = byId('cd-date-row');
  if (dateRow) dateRow.classList.toggle('three', g && g.kind === 'once');
  var flags = byId('cd-flag-pick');
  if (flags) {
    each(flags.querySelectorAll('button'), function(btn){
      var args = JSON.parse(btn.getAttribute('data-args'));
      var on = args[0] === 'pinned' ? countdownDraftPinned : countdownDraftHidden;
      btn.classList.toggle('on', !!on);
    });
  }
}

function setCountdownCalendar(cal){
  countdownDraftCalendar = cal === 'lunar' ? 'lunar' : 'solar';
  renderCountdownFormState();
}
function setCountdownGroup(id){
  if (countdownGroupMeta(id)) {
    countdownDraftGroupId = id;
    renderCountdownFormState();
  }
}
function toggleCountdownFlag(flag){
  if (flag === 'pinned') countdownDraftPinned = !countdownDraftPinned;
  else if (flag === 'hidden') countdownDraftHidden = !countdownDraftHidden;
  renderCountdownFormState();
}

function saveCountdownItem(){
  var name = String(byId('cd-name') ? byId('cd-name').value : '').trim();
  if (!name) { toast('给这个日子起个名字'); return; }
  var month = intIn(byId('cd-month').value, 1, 12);
  var day = intIn(byId('cd-day').value, 1, 31);
  if (month === null || day === null) { toast('请输入有效的月份和日期'); return; }
  var group = countdownGroupMeta(countdownDraftGroupId);
  if (!group) { toast('请选择一个分组'); return; }
  var year = 0;
  if (group.kind === 'once') {
    year = intIn(byId('cd-year') ? byId('cd-year').value : '', 1900, 2100);
    if (year === null) { toast('请输入有效的年份（1900–2100）'); return; }
  }
  var solarCheck = countdownSolarDate(
    { calendar: countdownDraftCalendar, month: month, day: day },
    group.kind === 'once' ? year : new Date().getFullYear()
  );
  if (!solarCheck) { toast('这个日子在这一年不存在'); return; }
  if (countdownEditingItemId) {
    each(countdownData.items, function(item){
      if (item.id === countdownEditingItemId) {
        item.name = name;
        item.calendar = countdownDraftCalendar;
        item.month = month;
        item.day = day;
        item.year = group.kind === 'once' ? year : 0;
        item.pinned = countdownDraftPinned;
        item.hidden = countdownDraftHidden;
        item.groupId = group.id;
        item.builtin = false;
      }
    });
  } else {
    countdownData.items.push({
      id: 'cdi_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
      name: name,
      calendar: countdownDraftCalendar,
      month: month,
      day: day,
      year: group.kind === 'once' ? year : 0,
      pinned: countdownDraftPinned,
      hidden: countdownDraftHidden,
      groupId: group.id,
      builtin: false
    });
  }
  saveCountdownState();
  closeSheet();
  renderCountdownPage();
  toast('已保存 · ' + name);
}

function deleteCountdownItem(){
  var id = countdownEditingItemId;
  if (!id) return;
  var item = null;
  each(countdownData.items, function(it){ if (it.id === id) item = it; });
  if (!item) return;
  appConfirm('删除「' + item.name + '」？这个日子之后不再倒计时。', function(){
    countdownData.items = countdownData.items.filter(function(it){ return it.id !== id; });
    saveCountdownState();
    closeSheet();
    renderCountdownPage();
    toast('已删除');
  }, { title: '删除日子', confirmLabel: '删除' });
}

function openCountdownGroups(){
  var rows = countdownData.groups.map(function(g){
    var count = countdownData.items.filter(function(it){ return it.groupId === g.id; }).length;
    return '<button class="settings-row" data-action="openCountdownGroupForm" data-args=' +
      JSON.stringify([g.id]).replace(/"/g, '&quot;') + '>' +
      '<span><b>' + escHtml(g.name) + '</b>' +
      '<small>' + (g.kind === 'once' ? '仅一次 · ' : '每年 · ') + count + ' 个日子</small></span>' +
      '<em>编辑 ›</em></button>';
  }).join('');
  openSheet(
    '<h3>日子分组</h3>' +
    '<p>节日、生日每年都会重新倒计时；事件只倒计时一次。</p>' +
    '<div class="settings-group cd-group-list">' + rows +
      '<button class="settings-row" data-action="openCountdownGroupForm">' +
        '<span><b>新增分组</b><small>自己定义一个分组，选择每年或仅一次</small></span><em>新增 ›</em>' +
      '</button>' +
    '</div>' +
    '<div class="row"><button class="ghost" style="flex:1"' + actionAttrs('closeSheet') + '>关闭</button></div>'
  );
}

function openCountdownGroupForm(id){
  countdownEditingGroupId = id || null;
  var group = id ? countdownGroupMeta(id) : null;
  countdownDraftGroupKind = group ? group.kind : 'yearly';
  var deleteRow = '';
  if (group && !group.builtin) {
    deleteRow = '<div class="row"><button class="ghost"' + actionAttrs('deleteCountdownGroup') + '>删除分组</button></div>';
  }
  openSheet(
    '<h3>' + (group ? '编辑分组' : '新增分组') + '</h3>' +
    '<p>' + (group ? '改名字或倒计时方式。' : '分组决定倒计时方式，日子必须属于一个分组。') + '</p>' +
    '<label class="todo-form-label">分组名</label>' +
    '<input class="todo-form-input" id="cd-group-name" type="text" maxlength="12" value="' + (group ? escHtml(group.name) : '') + '" placeholder="例如：纪念日">' +
    '<label class="todo-form-label">倒计时方式</label>' +
    '<div class="cd-kind-pick" id="cd-kind-pick">' +
      '<button type="button"' + actionAttrs('setCountdownGroupKind', ['yearly']) + '>每年重复</button>' +
      '<button type="button"' + actionAttrs('setCountdownGroupKind', ['once']) + '>仅一次</button>' +
    '</div>' +
    '<div class="row"><button class="ghost"' + actionAttrs('closeSheet') + '>取消</button>' +
    '<button class="primary"' + actionAttrs('saveCountdownGroup') + '>保存</button></div>' +
    deleteRow
  );
  renderCountdownGroupFormState();
}

function renderCountdownGroupFormState(){
  var pick = byId('cd-kind-pick');
  if (!pick) return;
  each(pick.querySelectorAll('button'), function(btn){
    btn.classList.toggle('on', countdownDraftGroupKind === JSON.parse(btn.getAttribute('data-args'))[0]);
  });
}
function setCountdownGroupKind(kind){
  countdownDraftGroupKind = kind === 'once' ? 'once' : 'yearly';
  renderCountdownGroupFormState();
}

function saveCountdownGroup(){
  var name = String(byId('cd-group-name') ? byId('cd-group-name').value : '').trim();
  if (!name) { toast('给分组起个名字'); return; }
  var id = countdownEditingGroupId;
  if (id && countdownGroupMeta(id)) {
    var g = countdownGroupMeta(id);
    g.name = name;
    g.kind = countdownDraftGroupKind;
    if (g.builtin && countdownDraftGroupKind === 'once' && g.id === 'festival') {
      // 内置节日组保持每年，避免默认节日变成一次性
      g.kind = 'yearly';
    }
  } else {
    countdownData.groups.push({
      id: 'cdg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
      name: name,
      kind: countdownDraftGroupKind,
      builtin: false
    });
  }
  saveCountdownState();
  closeSheet();
  openCountdownGroups();
  toast('分组已保存');
}

function deleteCountdownGroup(){
  var id = countdownEditingGroupId;
  var group = id ? countdownGroupMeta(id) : null;
  if (!group || group.builtin) { toast('内置分组不能删除'); return; }
  var count = countdownData.items.filter(function(it){ return it.groupId === id; }).length;
  appConfirm(
    '删除分组「' + group.name + '」' + (count ? ('，该分组下的 ' + count + ' 个日子也会一起删除') : '') + '？',
    function(){
      countdownData.groups = countdownData.groups.filter(function(g){ return g.id !== id; });
      countdownData.items = countdownData.items.filter(function(it){ return it.groupId !== id; });
      saveCountdownState();
      closeSheet();
      openCountdownGroups();
      toast('分组已删除');
    },
    { title: '删除分组', confirmLabel: '删除' }
  );
}

function initCountdown(){
  loadCountdownState();
  renderCountdownPage();
}
