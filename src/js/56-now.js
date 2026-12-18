/* ============================================================
   7.1 现在：今天总览（提醒时间线 + 今日待办）
   ============================================================ */
function renderNowPage(){
  if (!byId('p-now')) return;
  var today = new Date();
  var nowStr = pad2(today.getHours()) + ':' + pad2(today.getMinutes());
  var todayStr = wTodayStr();

  /* 上半段：今天会响的提醒 */
  var reminderRows = [];
  if (reminderData) {
    reminderRows = reminderData.items
      .filter(function(item){
        return reminderOccursOnDate(item, today) && !reminderOffCycleToday(item, today);
      })
      .map(function(item){
        var key = reminderOccurrenceKey(item, today);
        return {
          item: item,
          done: !!reminderData.completedOccurrences[key] ||
            !!reminderData.handledOccurrences[key],
          passed: String(item.time) <= nowStr
        };
      })
      .sort(function(a, b){ return String(a.item.time).localeCompare(String(b.item.time)); });
  }
  setTxt('now-reminder-count', reminderRows.length + ' 条');
  var reminderList = byId('now-reminder-list');
  if (reminderList) {
    reminderList.innerHTML = reminderRows.length ? reminderRows.map(function(row){
      var item = row.item;
      return '<div class="now-reminder-item' +
        (row.done ? ' done' : '') + (row.passed ? ' passed' : '') + '"' +
        actionAttrs('openNowView', ['reminder']) + '>' +
        '<span class="now-time">' + escHtml(item.time) + '</span>' +
        '<span class="now-copy"><b>' + escHtml(item.title) + '</b>' +
        '<small>' + escHtml(reminderRuleText(item)) + '</small></span></div>';
    }).join('') : '<div class="now-empty">今天没有会响的提醒</div>';
  }

  /* 下半段：今日待办 */
  var todoRows = [];
  if (todoData) {
    todoRows = todosForDate(todayStr)
      .map(function(item){ return { item: item, done: todoIsDone(item, todayStr) }; })
      .sort(function(a, b){ return (a.done ? 1 : 0) - (b.done ? 1 : 0); });
  }
  setTxt('now-todo-count', todoRows.length + ' 件');
  var todoList = byId('now-todo-list');
  if (todoList) {
    todoList.innerHTML = todoRows.length ? todoRows.map(function(row){
      var item = row.item;
      return '<div class="now-todo-item' + (row.done ? ' done' : '') + '"' +
        actionAttrs('openNowView', ['todo']) + '>' +
        '<button class="now-check"' + actionAttrs('toggleTodo', [item.id]) +
        ' aria-label="切换完成">' + (row.done ? '✓' : '') + '</button>' +
        '<span class="now-copy"><b>' + escHtml(item.title) + '</b>' +
        '<small>' + escHtml(todoRepeatText(item)) + '</small></span></div>';
    }).join('') : '<div class="now-empty">今天没有待办</div>';
  }
}
