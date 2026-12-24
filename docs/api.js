(function (global) {
  var KEY = 'class-seating-v1';

  function nowIso() {
    return new Date().toISOString();
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function clampInt(value, min, max, fallback) {
    var n = parseInt(value, 10);
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  var rollNotice = null;

  function formatDateKey_(d) {
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function todayKey_() {
    return formatDateKey_(new Date());
  }

  function scoreDateFromNow_(now) {
    var d = now ? new Date(now.getTime()) : new Date();
    if (d.getHours() >= 22) d.setDate(d.getDate() + 1);
    return formatDateKey_(d);
  }

  function localDateKeyFromIso_(iso) {
    var d = iso ? new Date(iso) : new Date();
    if (isNaN(d.getTime())) return todayKey_();
    return formatDateKey_(d);
  }

  function inferScoreDate_(store) {
    var latest = '';
    Object.keys(store.classes || {}).forEach(function (cn) {
      var iso = store.classes[cn] && store.classes[cn].updatedAt;
      if (!iso) return;
      var key = localDateKeyFromIso_(iso);
      if (!latest || key > latest) latest = key;
    });
    return latest || todayKey_();
  }

  function takeRollNotice_() {
    var notice = rollNotice;
    rollNotice = null;
    return notice;
  }

  function withRoll_(data, store) {
    var notice = takeRollNotice_();
    data.activeDate = store.scoreDate || scoreDateFromNow_();
    data.rolled = !!(notice && notice.rolled);
    data.closedDate = notice && notice.closedDate ? notice.closedDate : '';
    return data;
  }

  function makeDayRecord_(room, date, inProgress) {
    var summary = summarizeStudents_(room.students);
    return {
      date: date,
      settledAt: inProgress ? '' : nowIso(),
      inProgress: !!inProgress,
      students: (room.students || []).map(function (s) {
        return { seatNo: s.seatNo, name: s.name, score: Number(s.score) || 0 };
      }),
      total: summary.total,
      plusCount: summary.plusCount,
      minusCount: summary.minusCount,
      zeroCount: summary.zeroCount,
      average: summary.average
    };
  }

  function settleClassDate_(store, className, date) {
    var room = ensureClass(store, className);
    store.daily = store.daily || {};
    store.daily[className] = store.daily[className] || [];
    var already = store.daily[className].some(function (item) {
      return item.date === date;
    });
    var hasScore = (room.students || []).some(function (s) {
      return Number(s.score) !== 0;
    });
    if (hasScore) {
      var record = makeDayRecord_(room, date, false);
      store.daily[className] = store.daily[className].filter(function (item) {
        return item.date !== date;
      });
      store.daily[className].push(record);
      if (!already) {
        addHistory(store, {
          className: className,
          type: '每日結算',
          seatNo: '',
          name: '',
          delta: 0,
          newScore: 0,
          detail: date + ' 晚上10點自動存檔，總分 ' + record.total,
          undoable: false
        });
      }
    }
    room.students.forEach(function (s) {
      s.score = 0;
    });
    autoPlace(room);
    room.updatedAt = nowIso();
    store.classes[className] = room;
  }

  function ensureRolledScores_(store) {
    var active = scoreDateFromNow_();
    if (!store.scoreDate) store.scoreDate = inferScoreDate_(store);
    if (store.scoreDate === active) return false;
    var closed = store.scoreDate;
    Object.keys(store.classes || {}).forEach(function (cn) {
      settleClassDate_(store, cn, closed);
    });
    store.scoreDate = active;
    rollNotice = { rolled: true, closedDate: closed, activeDate: active };
    return true;
  }

  function summarizeStudents_(students) {
  var total = 0;
  var plusCount = 0;
  var minusCount = 0;
  var zeroCount = 0;
  (students || []).forEach(function (s) {
    var score = Number(s.score) || 0;
    total += score;
    if (score > 0) plusCount += 1;
    else if (score < 0) minusCount += 1;
    else zeroCount += 1;
  });
  var n = (students || []).length;
  return {
    total: total,
    plusCount: plusCount,
    minusCount: minusCount,
    zeroCount: zeroCount,
    average: n ? Math.round((total / n) * 10) / 10 : 0
  };
}

  var GRADE_LISTS_ = {
    yellow: { key: 'yellow', title: '課堂考卷' },
    morning: { key: 'morning', title: '早自習小考' },
    exam: { key: 'exams', title: '段考' },
    lab: { key: 'labs', title: '實作評量' },
    practical: { key: 'practicals', title: '實作成績' },
    homework: { key: 'homeworks', title: '作業' }
  };

  function defaultGradeRules_() {
    return {
      termUsualWeight: 60,
      termExamWeight: 40,
      classBonusMax: 10,
      holidays: []
    };
  }

  function ensureGrades_(store, className) {
    store.grades = store.grades || {};
    if (!store.grades[className]) store.grades[className] = {};
    var book = store.grades[className];
    book.rules = Object.assign({}, defaultGradeRules_(), book.rules || {});
    if (!Array.isArray(book.yellow) || (!book.yellow.length && Array.isArray(book.quizzes) && book.quizzes.length)) {
      book.yellow = Array.isArray(book.quizzes) ? book.quizzes : [];
    }
    if (!Array.isArray(book.morning)) book.morning = [];
    if (!Array.isArray(book.exams)) book.exams = [];
    if (!Array.isArray(book.labs)) book.labs = [];
    if (!Array.isArray(book.practicals)) book.practicals = [];
    if (!Array.isArray(book.homeworks)) book.homeworks = [];
    applyRemovedCols_(book);
    moveContestToQuiz_(book);
    return book;
  }

  function isContestTitle_(title) {
    return /學科競試/.test(String(title || ''));
  }

  /**
   * 學科競試算平時考試（課堂考卷），不算段考。
   * 雲端合併會把另一邊仍在段考的同 id 欄補回來，所以每次讀寫都要套用這條規則（Code.gs 同一套）。
   */
  function moveContestToQuiz_(book) {
    if (!book || !Array.isArray(book.exams)) return false;
    var contest = book.exams.filter(function (col) { return col && isContestTitle_(col.title); });
    if (!contest.length) return false;
    book.exams = book.exams.filter(function (col) { return !(col && isContestTitle_(col.title)); });
    if (!Array.isArray(book.yellow)) book.yellow = [];
    contest.forEach(function (col) {
      var hit = book.yellow.filter(function (y) { return y && String(y.id) === String(col.id); })[0];
      if (hit) {
        hit.scores = mergeScoreMapPreserve_(hit.scores || {}, col.scores || {});
      } else {
        book.yellow.push(col);
      }
    });
    return true;
  }

  function normalizeScoreMap_(raw) {
    var scores = {};
    Object.keys(raw || {}).forEach(function (seatNo) {
      var v = raw[seatNo];
      if (v === 'leave' || v === '請假') {
        scores[String(seatNo)] = 'leave';
        return;
      }
      var n = Number(v);
      if (isFinite(n)) scores[String(seatNo)] = n;
    });
    return scores;
  }

  function countScoreMap_(scores) {
    var n = 0;
    Object.keys(scores || {}).forEach(function (seat) {
      var v = scores[seat];
      if (v === '' || v == null) return;
      n += 1;
    });
    return n;
  }

  function countBookScores_(book) {
    var n = 0;
    if (!book) return 0;
    ['yellow', 'morning', 'exams', 'labs', 'practicals'].forEach(function (key) {
      (book[key] || []).forEach(function (col) {
        n += countScoreMap_(col && col.scores);
      });
    });
    (book.homeworks || []).forEach(function (col) {
      Object.keys((col && col.records) || {}).forEach(function (seat) {
        var rec = col.records[seat] || {};
        if (rec.status || rec.score != null || rec.submittedAt) n += 1;
      });
    });
    return n;
  }

  function mergeScoreMapPreserve_(localScores, remoteScores) {
    var out = Object.assign({}, normalizeScoreMap_(localScores));
    Object.keys(remoteScores || {}).forEach(function (seat) {
      var rv = remoteScores[seat];
      if (rv === '' || rv == null) return;
      if (!Object.prototype.hasOwnProperty.call(out, seat) || out[seat] === '' || out[seat] == null) {
        if (rv === 'leave' || rv === '請假') out[String(seat)] = 'leave';
        else if (isFinite(Number(rv))) out[String(seat)] = Number(rv);
      }
    });
    return out;
  }

  function mergeGradeColumnsPreserve_(localList, remoteList, fillEmptyScores) {
    var local = (localList || []).map(function (col) {
      return {
        id: String(col.id || ''),
        title: col.title,
        date: col.date,
        dueDate: col.dueDate,
        max: col.max,
        excluded: !!col.excluded,
        hideMissing: col.hideMissing ? true : undefined,
        classroomAt: col.classroomAt || undefined,
        scores: Object.assign({}, col.scores || {}),
        records: col.records ? JSON.parse(JSON.stringify(col.records)) : undefined
      };
    });
    var byId = {};
    local.forEach(function (col, idx) { if (col.id) byId[col.id] = idx; });
    (remoteList || []).forEach(function (remoteCol) {
      var id = String((remoteCol && remoteCol.id) || '');
      if (!id) return;
      if (!Object.prototype.hasOwnProperty.call(byId, id)) {
        local.push(JSON.parse(JSON.stringify(remoteCol)));
        byId[id] = local.length - 1;
        return;
      }
      var cur = local[byId[id]];
      if (remoteCol.classroomAt && String(remoteCol.classroomAt) > String(cur.classroomAt || '')) {
        cur.records = JSON.parse(JSON.stringify(remoteCol.records || {}));
        cur.classroomAt = remoteCol.classroomAt;
        if (remoteCol.dueDate) cur.dueDate = remoteCol.dueDate;
        if (remoteCol.max) cur.max = remoteCol.max;
        return;
      }
      if (!fillEmptyScores) return;
      if (remoteCol.scores) {
        cur.scores = mergeScoreMapPreserve_(cur.scores, remoteCol.scores);
      }
      if (remoteCol.records) {
        cur.records = cur.records || {};
        Object.keys(remoteCol.records).forEach(function (seat) {
          if (!cur.records[seat]) cur.records[seat] = JSON.parse(JSON.stringify(remoteCol.records[seat]));
        });
      }
    });
    return local;
  }

  function mergeGradeBookPreserve_(localBook, remoteBook) {
    localBook = localBook || {};
    remoteBook = remoteBook || {};
    var lc = countBookScores_(localBook);
    var rc = countBookScores_(remoteBook);
    var fillEmpty = rc > 0 && (lc === 0 || (rc > lc && (rc - lc) >= 3 && lc * 2 < rc));
    var out = {
      rules: localBook.rules || remoteBook.rules,
      yellow: mergeGradeColumnsPreserve_(localBook.yellow, remoteBook.yellow, fillEmpty),
      morning: mergeGradeColumnsPreserve_(localBook.morning, remoteBook.morning, fillEmpty),
      exams: mergeGradeColumnsPreserve_(localBook.exams, remoteBook.exams, fillEmpty),
      labs: mergeGradeColumnsPreserve_(localBook.labs, remoteBook.labs, fillEmpty),
      practicals: mergeGradeColumnsPreserve_(localBook.practicals, remoteBook.practicals, fillEmpty),
      homeworks: mergeGradeColumnsPreserve_(localBook.homeworks, remoteBook.homeworks, fillEmpty)
    };
    if (remoteBook.quizzes && (!out.yellow || !out.yellow.length)) out.yellow = remoteBook.quizzes;
    out.removedCols = Object.assign({}, normalizeRemovedCols_(remoteBook.removedCols), normalizeRemovedCols_(localBook.removedCols));
    applyRemovedCols_(out);
    moveContestToQuiz_(out);
    return out;
  }

  function dayScoreWeight_(day) {
    var w = 0;
    ((day && day.students) || []).forEach(function (s) {
      w += Math.abs(Number(s.score) || 0);
    });
    return w;
  }

  function mergeDailyListsPreserve_(localList, remoteList) {
    var byDate = {};
    (remoteList || []).forEach(function (day) {
      if (day && day.date) byDate[day.date] = day;
    });
    (localList || []).forEach(function (day) {
      if (!day || !day.date) return;
      var prev = byDate[day.date];
      if (!prev || dayScoreWeight_(day) >= dayScoreWeight_(prev)) byDate[day.date] = day;
    });
    return Object.keys(byDate).sort().map(function (d) { return byDate[d]; });
  }

  function countLessonEntries_(log) {
    var n = 0;
    Object.keys(log || {}).forEach(function (cn) {
      var pack = log[cn] || {};
      if (pack.current) n += 1;
      n += (pack.entries || []).length;
    });
    return n;
  }

  function mergeLessonPackProtect_(localPack, remotePack) {
    localPack = localPack || { current: '', updatedAt: '', entries: [] };
    remotePack = remotePack || { current: '', updatedAt: '', entries: [] };
    var byId = {};
    var byDate = {};
    function take(entry) {
      if (!entry || !entry.date || !entry.progress) return;
      var id = String(entry.id || '');
      var date = String(entry.date);
      if (id) {
        var prev = byId[id];
        if (!prev || String(entry.createdAt || '') >= String(prev.createdAt || '')) byId[id] = entry;
      }
      var prevDate = byDate[date];
      if (!prevDate || String(entry.createdAt || '') >= String(prevDate.createdAt || '')) {
        byDate[date] = entry;
      }
    }
    (remotePack.entries || []).forEach(take);
    (localPack.entries || []).forEach(take);
    var merged = {};
    Object.keys(byId).forEach(function (id) {
      merged[id] = byId[id];
    });
    Object.keys(byDate).forEach(function (date) {
      var entry = byDate[date];
      var id = String(entry.id || '');
      if (!id) {
        merged['date:' + date] = entry;
        return;
      }
      if (!merged[id]) merged[id] = entry;
    });
    var entries = Object.keys(merged).map(function (k) { return merged[k]; });
    entries.sort(function (a, b) {
      return String(b.date).localeCompare(String(a.date)) || String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
    if (entries.length > 200) entries = entries.slice(0, 200);
    var current = String(localPack.current || '').trim() || String(remotePack.current || '').trim();
    var updatedAt = localPack.updatedAt || '';
    if ((remotePack.updatedAt || '') > updatedAt) updatedAt = remotePack.updatedAt;
    if (!updatedAt) updatedAt = nowIso();
    return {
      current: current.slice(0, 80),
      updatedAt: updatedAt,
      entries: entries,
      events: mergeLessonEventsProtect_(localPack.events, remotePack.events, '')
    };
  }

  function mergeLessonLogProtect_(localLog, remoteLog) {
    localLog = localLog && typeof localLog === 'object' ? localLog : {};
    remoteLog = remoteLog && typeof remoteLog === 'object' ? remoteLog : {};
    var out = {};
    var names = {};
    Object.keys(localLog).forEach(function (cn) { names[cn] = true; });
    Object.keys(remoteLog).forEach(function (cn) { names[cn] = true; });
    Object.keys(names).forEach(function (cn) {
      out[cn] = mergeLessonPackProtect_(localLog[cn], remoteLog[cn]);
    });
    return out;
  }

  /** 上傳前保護：避免本機空成績／空每日紀錄把雲端舊資料蓋掉。 */
  function mergeProtectStore_(local, remote) {
    if (!local || !remote) return local || remote;
    local.grades = local.grades || {};
    Object.keys(remote.grades || {}).forEach(function (cn) {
      if (!local.grades[cn]) {
        local.grades[cn] = clone(remote.grades[cn]);
        return;
      }
      local.grades[cn] = mergeGradeBookPreserve_(local.grades[cn], remote.grades[cn]);
    });
    local.daily = local.daily || {};
    Object.keys(remote.daily || {}).forEach(function (cn) {
      if (!local.daily[cn] || !local.daily[cn].length) {
        if ((remote.daily[cn] || []).length) local.daily[cn] = clone(remote.daily[cn]);
      } else {
        local.daily[cn] = mergeDailyListsPreserve_(local.daily[cn], remote.daily[cn]);
      }
    });
    local.classes = local.classes || {};
    Object.keys(remote.classes || {}).forEach(function (cn) {
      if (!local.classes[cn]) {
        local.classes[cn] = clone(remote.classes[cn]);
        return;
      }
      var lroom = local.classes[cn];
      var rroom = remote.classes[cn];
      lroom.groups = preferFilledGroups_(
        normalizeGroups(lroom.groups, lroom.students),
        normalizeGroups(rroom.groups, lroom.students)
      );
      lroom.lab = preferFilledLab_(
        normalizeLab(lroom.lab, lroom.students),
        normalizeLab(rroom.lab, lroom.students)
      );
    });
    if (!scoreHold_) {
      mergeLiveScoresProtect_(local, remote);
    }
    if ((!local.mockExam || !local.mockExam.byClass || !Object.keys(local.mockExam.byClass).length) &&
        remote.mockExam && remote.mockExam.byClass && Object.keys(remote.mockExam.byClass).length) {
      local.mockExam = clone(remote.mockExam);
    }
    local.lessonLog = mergeLessonLogProtect_(local.lessonLog, remote.lessonLog);
    local.scheduleChanges = mergeScheduleChangesProtect_(local.scheduleChanges, remote.scheduleChanges);
    local.substitutes = mergeSubstitutesProtect_(local.substitutes, remote.substitutes);
    local.classroomSources = newerClassroomSources_(local.classroomSources, remote.classroomSources);
    local.hwMissing = mergeHwMissingProtect_(local.hwMissing, remote.hwMissing);
    local.lotteryCounts = mergeLotteryCounts_(local.lotteryCounts, remote.lotteryCounts);
    local.conduct = mergeConduct_(local.conduct, remote.conduct);
    local.conductRules = newerConductRules_(local.conductRules, remote.conductRules);
    return local;
  }

  function classAbsScoreSum_(room) {
    var sum = 0;
    ((room && room.students) || []).forEach(function (s) {
      sum += Math.abs(Number(s.score) || 0);
    });
    return sum;
  }

  /** 同日加扣：本機全 0、雲端有分，且不是換日時，避免座位改動把加扣蓋成空白。 */
  function mergeLiveScoresProtect_(local, remote) {
    var localDate = local.scoreDate || '';
    var remoteDate = remote.scoreDate || '';
    if (localDate && remoteDate && localDate > remoteDate) return;
    Object.keys(remote.classes || {}).forEach(function (cn) {
      var lroom = local.classes && local.classes[cn];
      var rroom = remote.classes[cn];
      if (!lroom || !rroom) return;
      if (localDate && remoteDate && localDate !== remoteDate) return;
      var lSum = classAbsScoreSum_(lroom);
      var rSum = classAbsScoreSum_(rroom);
      if (rSum > 0 && lSum === 0) {
        var bySeat = {};
        (rroom.students || []).forEach(function (s) {
          bySeat[String(s.seatNo)] = Number(s.score) || 0;
        });
        (lroom.students || []).forEach(function (s) {
          var key = String(s.seatNo);
          if (Object.prototype.hasOwnProperty.call(bySeat, key)) s.score = bySeat[key];
        });
      }
      if (rroom.groups && rroom.groups.scores) {
        var gRemote = Object.keys(rroom.groups.scores).reduce(function (n, k) {
          return n + Math.abs(Number(rroom.groups.scores[k]) || 0);
        }, 0);
        var gLocal = lroom.groups && lroom.groups.scores
          ? Object.keys(lroom.groups.scores).reduce(function (n, k) {
            return n + Math.abs(Number(lroom.groups.scores[k]) || 0);
          }, 0)
          : 0;
        if (gRemote > 0 && gLocal === 0) {
          lroom.groups = lroom.groups || { size: rroom.groups.size || 0, assign: {}, scores: {} };
          lroom.groups.scores = Object.assign({}, rroom.groups.scores, lroom.groups.scores || {});
        }
      }
      if (rroom.lab && rroom.lab.scores) {
        var labSum = Object.keys(rroom.lab.scores).reduce(function (n, k) {
          return n + Math.abs(Number(rroom.lab.scores[k]) || 0);
        }, 0);
        var localLabSum = lroom.lab && lroom.lab.scores
          ? Object.keys(lroom.lab.scores).reduce(function (n, k) {
            return n + Math.abs(Number(lroom.lab.scores[k]) || 0);
          }, 0)
          : 0;
        if (labSum > 0 && localLabSum === 0) {
          lroom.lab = lroom.lab || { assign: {}, scores: {} };
          lroom.lab.scores = Object.assign({}, rroom.lab.scores, lroom.lab.scores || {});
        }
      }
    });
  }

  function normalizeGradeColumns_(list) {
    return (list || []).map(function (raw) {
      return {
        id: String(raw.id || ('g' + Date.now())),
        title: String(raw.title || '').trim() || '未命名',
        date: String(raw.date || todayKey_()),
        max: clampInt(raw.max, 1, 200, 100),
        excluded: !!raw.excluded,
        scores: normalizeScoreMap_(raw.scores)
      };
    });
  }

  var GRADE_BOOK_KEYS_ = ['yellow', 'morning', 'exams', 'labs', 'practicals', 'homeworks'];

  /** 已刪除的成績欄 id（含刪除時間）。合併時一律排除，避免另一邊仍有的舊欄被補回來。 */
  function normalizeRemovedCols_(raw) {
    var out = {};
    Object.keys(raw && typeof raw === 'object' ? raw : {}).forEach(function (id) {
      if (id) out[String(id)] = String(raw[id] || '1');
    });
    return out;
  }

  function applyRemovedCols_(book) {
    if (!book) return;
    book.removedCols = normalizeRemovedCols_(book.removedCols);
    var rm = book.removedCols;
    if (!Object.keys(rm).length) return;
    GRADE_BOOK_KEYS_.forEach(function (key) {
      if (Array.isArray(book[key])) {
        book[key] = book[key].filter(function (col) { return !(col && rm[String(col.id)]); });
      }
    });
  }

  function replaceGradeListIfSafe_(incoming, existing) {
    if (!incoming) return existing;
    if (!incoming.length && (existing || []).length) return existing;
    var normalized = normalizeGradeColumns_(incoming);
    var exById = {};
    (existing || []).forEach(function (col) {
      if (col && col.id) exById[String(col.id)] = col;
    });
    return normalized.map(function (col) {
      var prev = exById[String(col.id)];
      if (!prev) return col;
      var ic = countScoreMap_(col.scores);
      var ec = countScoreMap_(prev.scores);
      if (ec > 0 && ic === 0) {
        col.scores = Object.assign({}, normalizeScoreMap_(prev.scores));
      } else if (ec > ic && (ec - ic) >= 3 && ic * 2 < ec) {
        col.scores = mergeScoreMapPreserve_(col.scores, prev.scores);
      }
      return col;
    });
  }

  function replaceHomeworkListIfSafe_(incoming, existing) {
    if (!incoming) return existing;
    if (!incoming.length && (existing || []).length) return existing;
    var normalized = normalizeHomeworkColumns_(incoming);
    var exById = {};
    (existing || []).forEach(function (col) {
      if (col && col.id) exById[String(col.id)] = col;
    });
    return normalized.map(function (col) {
      var prev = exById[String(col.id)];
      if (!prev) return col;
      var ic = Object.keys(col.records || {}).length;
      var ec = Object.keys(prev.records || {}).length;
      if (ec > 0 && ic === 0) {
        col.records = JSON.parse(JSON.stringify(prev.records || {}));
      } else if (ec > ic && (ec - ic) >= 3 && ic * 2 < ec) {
        col.records = col.records || {};
        Object.keys(prev.records || {}).forEach(function (seat) {
          if (!col.records[seat]) col.records[seat] = JSON.parse(JSON.stringify(prev.records[seat]));
        });
      }
      return col;
    });
  }

  function normalizeHolidayList_(value) {
    var text = Array.isArray(value) ? value.join(',') : String(value || '');
    var out = [];
    text.split(/[,\s;]+/).forEach(function (item) {
      var key = String(item || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(key) && out.indexOf(key) < 0) out.push(key);
    });
    return out;
  }

  function normalizeHomeworkColumns_(list) {
    return (list || []).map(function (raw) {
      var records = {};
      Object.keys(raw.records || {}).forEach(function (seatNo) {
        var rec = raw.records[seatNo] || {};
        var item = { status: rec.status === 'submitted' ? 'submitted' : 'missing' };
        if (item.status === 'submitted') {
          if (rec.score !== '' && rec.score != null && isFinite(Number(rec.score))) {
            item.score = Number(rec.score);
          }
          if (rec.submittedAt) item.submittedAt = String(rec.submittedAt);
          // 學生交紙本、老師依 Classroom 留言填的日期（submittedAt）；Classroom 更新不會把它改回未繳
          if (rec.paper) item.paper = true;
        }
        records[String(seatNo)] = item;
      });
      var col = {
        id: String(raw.id || ('h' + Date.now())),
        title: String(raw.title || '').trim() || '作業',
        date: String(raw.date || todayKey_()),
        dueDate: String(raw.dueDate || raw.date || todayKey_()),
        max: clampInt(raw.max, 1, 200, 100),
        excluded: !!raw.excluded,
        records: records
      };
      // 座位表不顯示這份作業的缺交（只影響上課模式，教師「缺交作業」清單與成績都照舊）
      if (raw.hideMissing) col.hideMissing = true;
      // Classroom 更新時間：雲端合併時較新的那份繳交紀錄為準（Code.gs mergeCloudGradeColumns_）
      if (raw.classroomAt) col.classroomAt = String(raw.classroomAt);
      return col;
    });
  }

  function gradebookResult_(className, book) {
    return wrap({
      ok: true,
      className: className,
      rules: clone(book.rules),
      yellow: clone(book.yellow || []),
      morning: clone(book.morning || []),
      exams: clone(book.exams || []),
      labs: clone(book.labs || []),
      practicals: clone(book.practicals || []),
      homeworks: clone(book.homeworks || []),
      conduct: memStore ? clone(activeConduct_(memStore, className)) : [],
      hwMissing: memStore ? derivedHwMissingMap_(memStore) : undefined
    });
  }

  function wrap(result) {
    return Promise.resolve(result);
  }

  var memStore = null;
  var hydrated = false;
  var saveTimer = null;
  var lastPushAt = '';
  var lastSyncedAt_ = '';
  var scoreHold_ = false;
  var holdMerged_ = 0;
  var cloudError = '';
  var cloudSaving = false;
  var SCORE_HOLD_KEY = 'class-seating-score-hold';

  function cloudOn() {
    return typeof CloudStore !== 'undefined' && CloudStore.enabled();
  }

  function normalizeLoadedStore_(parsed) {
    if (!parsed || !parsed.classes) return null;
    if (!parsed.daily) parsed.daily = {};
    if (!parsed.history) parsed.history = [];
    if (!parsed.grades) parsed.grades = {};
    Object.keys(parsed.grades).forEach(function (cn) {
      applyRemovedCols_(parsed.grades[cn]);
      moveContestToQuiz_(parsed.grades[cn]);
    });
    parsed.mockExam = normalizeMockExam_(parsed.mockExam);
    parsed.lessonLog = normalizeLessonLog_(parsed.lessonLog);
    parsed.scheduleChanges = normalizeScheduleChanges_(parsed.scheduleChanges);
    parsed.substitutes = normalizeSubstitutes_(parsed.substitutes);
    parsed.classroomSources = normalizeClassroomSources_(parsed.classroomSources);
    parsed.hwMissing = normalizeHwMissing_(parsed.hwMissing);
    parsed.lotteryCounts = normalizeLotteryCounts_(parsed.lotteryCounts);
    parsed.conduct = normalizeConduct_(parsed.conduct);
    parsed.conductRules = normalizeConductRules_(parsed.conductRules);
    return parsed;
  }

  /** 上課規範（全部班級共用）：每項有名稱與扣幾分。 */
  var DEFAULT_CONDUCT_RULES_ = [
    { id: 'talk', name: '上課講話', points: 1 },
    { id: 'sleep', name: '睡覺', points: 1 },
    { id: 'nobook', name: '未帶課本／講義', points: 1 },
    { id: 'late', name: '遲到', points: 1 },
    { id: 'leave', name: '離開座位', points: 1 },
    { id: 'disrespect', name: '不尊重他人', points: 2 },
    { id: 'other', name: '做其他科', points: 1 }
  ];

  function normalizeConductRules_(raw) {
    var src = raw && Array.isArray(raw.items) ? raw.items : null;
    var seen = {};
    var items = (src || DEFAULT_CONDUCT_RULES_).map(function (item, i) {
      var name = String((item && item.name) || '').trim().slice(0, 20);
      var id = String((item && item.id) || '').trim().slice(0, 40) || ('r' + Date.now() + i);
      var points = Math.max(1, Math.min(20, Math.round(Number(item && item.points) || 1)));
      if (!name || seen[id]) return null;
      seen[id] = true;
      return { id: id, name: name, points: points };
    }).filter(Boolean).slice(0, 30);
    return { items: items, updatedAt: String((raw && raw.updatedAt) || '') };
  }

  function newerConductRules_(local, remote) {
    var hasL = local && Array.isArray(local.items);
    var hasR = remote && Array.isArray(remote.items);
    if (!hasL) return normalizeConductRules_(hasR ? remote : null);
    if (!hasR) return normalizeConductRules_(local);
    return normalizeConductRules_(String(local.updatedAt || '') >= String(remote.updatedAt || '') ? local : remote);
  }

  /** 常規紀錄：各班一筆一筆（刪除留墓碑），扣分直接扣平時成績，不動座位卡上的加扣分。 */
  function normalizeConductRecord_(raw, cn) {
    raw = raw || {};
    var id = String(raw.id || '').trim();
    var date = String(raw.date || '');
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    return {
      id: id,
      className: String(raw.className || cn || ''),
      seatNo: String(raw.seatNo || '').trim(),
      ruleId: String(raw.ruleId || ''),
      name: String(raw.name || '').trim().slice(0, 20) || '違反規範',
      points: Math.max(0, Math.min(20, Number(raw.points) || 0)),
      date: date,
      at: String(raw.at || ''),
      deleted: !!raw.deleted,
      updatedAt: String(raw.updatedAt || raw.at || '')
    };
  }

  function normalizeConduct_(raw) {
    var out = {};
    if (!raw || typeof raw !== 'object') return out;
    Object.keys(raw).forEach(function (cn) {
      out[cn] = mergeConductList_([], raw[cn], cn);
    });
    return out;
  }

  function mergeConductList_(a, b, cn) {
    var byId = {};
    (a || []).concat(b || []).forEach(function (item) {
      var rec = normalizeConductRecord_(item, cn);
      if (!rec) return;
      var prev = byId[rec.id];
      if (!prev || String(rec.updatedAt) >= String(prev.updatedAt)) byId[rec.id] = rec;
    });
    return Object.keys(byId).map(function (id) { return byId[id]; }).sort(function (x, y) {
      return String(x.at).localeCompare(String(y.at));
    });
  }

  function mergeConduct_(local, remote) {
    var out = normalizeConduct_(local);
    var other = normalizeConduct_(remote);
    Object.keys(other).forEach(function (cn) {
      out[cn] = mergeConductList_(out[cn], other[cn], cn);
    });
    return out;
  }

  function activeConduct_(store, cn) {
    return ((store.conduct || {})[cn] || []).filter(function (r) { return r && !r.deleted; });
  }

  /** 各班每人（或 'g:組號'）累計被抽中的次數，跨節、跨裝置保留。 */
  function normalizeLotteryCounts_(raw) {
    var out = {};
    if (!raw || typeof raw !== 'object') return out;
    Object.keys(raw).forEach(function (cn) {
      var src = raw[cn];
      if (!cn || !src || typeof src !== 'object') return;
      var counts = {};
      Object.keys(src).forEach(function (key) {
        var n = Math.floor(Number(src[key]));
        if (key && isFinite(n) && n > 0) counts[String(key)] = Math.min(n, 9999);
      });
      out[String(cn)] = counts;
    });
    return out;
  }

  /** 兩台裝置各自累加時取較大值（只會少算、不會多算）。 */
  function mergeLotteryCounts_(a, b) {
    var out = normalizeLotteryCounts_(a);
    var other = normalizeLotteryCounts_(b);
    Object.keys(other).forEach(function (cn) {
      out[cn] = out[cn] || {};
      Object.keys(other[cn]).forEach(function (key) {
        out[cn][key] = Math.max(out[cn][key] || 0, other[cn][key]);
      });
    });
    return out;
  }

  function emptyMockExam_() {
    return { meta: {}, byClass: {} };
  }

  function emptyLessonLog_() {
    return {};
  }

  function emptyScheduleChanges_() {
    return [];
  }

  function emptyHwMissing_() {
    return {};
  }

  function normalizeHwSeatList_(seats) {
    var seen = {};
    var out = [];
    (Array.isArray(seats) ? seats : String(seats || '').split(/[,，\s]+/)).forEach(function (raw) {
      var seat = String(raw == null ? '' : raw).trim();
      if (!seat) return;
      if (/^\d+$/.test(seat)) seat = seat.padStart(2, '0');
      if (seen[seat]) return;
      seen[seat] = true;
      out.push(seat);
    });
    out.sort(function (a, b) {
      return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0) || String(a).localeCompare(String(b));
    });
    return out;
  }

  function normalizeHwDueDate_(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
    var d = new Date(s.slice(0, 4), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
    if (isNaN(d.getTime())) return '';
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    var key = y + '-' + m + '-' + day;
    return key === s ? s : '';
  }

  function normalizeHwMissingItem_(raw, className) {
    raw = raw || {};
    var id = String(raw.id || '').trim();
    if (!id) id = 'HM' + Date.now() + String(Math.floor(Math.random() * 1000));
    return {
      id: id,
      className: String(raw.className || className || '').trim(),
      title: String(raw.title || '').trim().slice(0, 60) || '缺交作業',
      seats: normalizeHwSeatList_(raw.seats),
      note: String(raw.note || '').trim().slice(0, 120),
      dueDate: normalizeHwDueDate_(raw.dueDate),
      deleted: !!raw.deleted,
      createdAt: String(raw.createdAt || nowIso()),
      updatedAt: String(raw.updatedAt || raw.createdAt || nowIso())
    };
  }

  function normalizeHwMissing_(raw) {
    if (!raw || typeof raw !== 'object') return emptyHwMissing_();
    var out = {};
    Object.keys(raw).forEach(function (cn) {
      var list = Array.isArray(raw[cn]) ? raw[cn] : [];
      var byId = {};
      list.forEach(function (item) {
        var norm = normalizeHwMissingItem_(item, cn);
        if (!norm.className) return;
        var prev = byId[norm.id];
        if (!prev || String(norm.updatedAt || '') >= String(prev.updatedAt || '')) byId[norm.id] = norm;
      });
      var items = Object.keys(byId).map(function (id) { return byId[id]; });
      items.sort(function (a, b) {
        return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      });
      if (items.length > 40) items = items.slice(0, 40);
      out[String(cn)] = items;
    });
    return out;
  }

  function mergeHwMissingProtect_(localMap, remoteMap) {
    localMap = localMap && typeof localMap === 'object' ? localMap : {};
    remoteMap = remoteMap && typeof remoteMap === 'object' ? remoteMap : {};
    var names = {};
    Object.keys(localMap).forEach(function (cn) { names[cn] = true; });
    Object.keys(remoteMap).forEach(function (cn) { names[cn] = true; });
    var out = {};
    Object.keys(names).forEach(function (cn) {
      var byId = {};
      ((remoteMap[cn] || []).concat(localMap[cn] || [])).forEach(function (item) {
        var norm = normalizeHwMissingItem_(item, cn);
        if (!norm.id) return;
        var prev = byId[norm.id];
        if (!prev || String(norm.updatedAt || '') >= String(prev.updatedAt || '')) byId[norm.id] = norm;
      });
      out[cn] = Object.keys(byId).map(function (id) { return byId[id]; }).sort(function (a, b) {
        return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      });
      if (out[cn].length > 40) out[cn] = out[cn].slice(0, 40);
    });
    return normalizeHwMissing_(out);
  }

  function mondayKeyFromDate_(date) {
    var d = date instanceof Date ? new Date(date.getTime()) : new Date();
    if (isNaN(d.getTime())) d = new Date();
    var day = d.getDay();
    var diff = day === 0 ? -6 : 1 - day;
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() + diff);
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }

  function normalizeScheduleChange_(raw) {
    raw = raw || {};
    var id = String(raw.id || '').trim();
    if (!id) id = 'SC' + Date.now() + String(Math.floor(Math.random() * 1000));
    var weekStart = String(raw.weekStart || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) weekStart = mondayKeyFromDate_(new Date());
    var toWeekStart = String(raw.toWeekStart || raw.weekStart || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(toWeekStart)) toWeekStart = weekStart;
    var fromDay = Number(raw.fromDay);
    var toDay = Number(raw.toDay);
    if (!isFinite(fromDay) || fromDay < 0 || fromDay > 4) fromDay = 0;
    if (!isFinite(toDay) || toDay < 0 || toDay > 4) toDay = 0;
    return {
      id: id,
      weekStart: weekStart,
      toWeekStart: toWeekStart,
      className: String(raw.className || '').trim(),
      fromDay: fromDay,
      fromPeriod: String(raw.fromPeriod || '').trim(),
      toDay: toDay,
      toPeriod: String(raw.toPeriod || '').trim(),
      note: String(raw.note || '').trim().slice(0, 120),
      deleted: !!raw.deleted,
      createdAt: String(raw.createdAt || nowIso()),
      updatedAt: String(raw.updatedAt || raw.createdAt || nowIso())
    };
  }

  function normalizeScheduleChanges_(raw) {
    var list = Array.isArray(raw) ? raw : [];
    var byId = {};
    list.forEach(function (item) {
      var norm = normalizeScheduleChange_(item);
      if (!norm.className || !norm.fromPeriod || !norm.toPeriod) return;
      if (!norm.deleted &&
          norm.weekStart === norm.toWeekStart &&
          norm.fromDay === norm.toDay &&
          norm.fromPeriod === norm.toPeriod) return;
      var prev = byId[norm.id];
      if (!prev || String(norm.updatedAt || '') >= String(prev.updatedAt || '')) byId[norm.id] = norm;
    });
    var out = Object.keys(byId).map(function (id) { return byId[id]; });
    out.sort(function (a, b) {
      return String(b.weekStart).localeCompare(String(a.weekStart)) ||
        String(b.toWeekStart || '').localeCompare(String(a.toWeekStart || '')) ||
        String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
    if (out.length > 80) out = out.slice(0, 80);
    return out;
  }

  function activeScheduleChanges_(list) {
    return normalizeScheduleChanges_(list).filter(function (item) { return !item.deleted; });
  }

  function mergeScheduleChangesProtect_(localList, remoteList) {
    var byId = {};
    (remoteList || []).concat(localList || []).forEach(function (item) {
      var norm = normalizeScheduleChange_(item);
      if (!norm.id || !norm.className) return;
      var prev = byId[norm.id];
      if (!prev || String(norm.updatedAt || norm.createdAt || '') >= String(prev.updatedAt || prev.createdAt || '')) {
        byId[norm.id] = norm;
      }
    });
    return normalizeScheduleChanges_(Object.keys(byId).map(function (id) { return byId[id]; }));
  }

  function normalizeSubDate_(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
    var d = new Date(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
    if (isNaN(d.getTime())) return '';
    var key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
    return key === s ? s : '';
  }

  function normalizeSubstitute_(raw) {
    raw = raw || {};
    var id = String(raw.id || '').trim();
    if (!id) id = 'SB' + Date.now() + String(Math.floor(Math.random() * 1000));
    var kind = String(raw.kind || '').trim();
    var periods = [];
    (Array.isArray(raw.periods) ? raw.periods : []).forEach(function (p) {
      p = String(p == null ? '' : p).trim().slice(0, 20);
      if (p && periods.indexOf(p) < 0) periods.push(p);
    });
    if (periods.length > 20) periods = periods.slice(0, 20);
    var period = String(raw.period || '').trim().slice(0, 20);
    if (kind === 'off') {
      if (!periods.length && period) periods = [period];
      period = periods[0] || '';
    }
    return {
      id: id,
      kind: kind === 'in' || kind === 'out' || kind === 'off' ? kind : '',
      date: normalizeSubDate_(raw.date),
      period: period,
      periods: kind === 'off' ? periods : [],
      className: String(raw.className || '').trim().slice(0, 20),
      teacher: String(raw.teacher || '').trim().slice(0, 20),
      note: String(raw.note || '').trim().slice(0, 120),
      deleted: !!raw.deleted,
      createdAt: String(raw.createdAt || nowIso()),
      updatedAt: String(raw.updatedAt || raw.createdAt || nowIso())
    };
  }

  function normalizeSubstitutes_(raw) {
    var list = Array.isArray(raw) ? raw : [];
    var byId = {};
    list.forEach(function (item) {
      var norm = normalizeSubstitute_(item);
      if (!norm.deleted && (!norm.kind || !norm.date || !norm.period ||
          (norm.kind !== 'off' && !norm.className))) return;
      var prev = byId[norm.id];
      if (!prev || String(norm.updatedAt || '') >= String(prev.updatedAt || '')) byId[norm.id] = norm;
    });
    var out = Object.keys(byId).map(function (id) { return byId[id]; });
    out.sort(function (a, b) {
      return String(b.date).localeCompare(String(a.date)) ||
        String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
    if (out.length > 200) out = out.slice(0, 200);
    return out;
  }

  function activeSubstitutes_(list) {
    return normalizeSubstitutes_(list).filter(function (item) { return !item.deleted; });
  }

  /** 各班 Google Classroom 成績表網址（學習講義匯入用）。 */
  function normalizeClassroomSources_(raw) {
    var urls = {};
    var src = raw && raw.urls && typeof raw.urls === 'object' ? raw.urls : {};
    Object.keys(src).forEach(function (cn) {
      var url = String(src[cn] || '').trim().slice(0, 500);
      if (cn && url) urls[String(cn)] = url;
    });
    return { urls: urls, updatedAt: String((raw && raw.updatedAt) || '') };
  }

  function newerClassroomSources_(local, remote) {
    var hasL = local && local.urls;
    var hasR = remote && remote.urls;
    if (!hasL) return normalizeClassroomSources_(hasR ? remote : null);
    if (!hasR) return normalizeClassroomSources_(local);
    return normalizeClassroomSources_(String(local.updatedAt || '') >= String(remote.updatedAt || '') ? local : remote);
  }

  function mergeSubstitutesProtect_(localList, remoteList) {
    return normalizeSubstitutes_((remoteList || []).concat(localList || []));
  }

  function normalizeLessonEntry_(raw, className) {
    raw = raw || {};
    var id = String(raw.id || '').trim();
    if (!id) id = 'L' + Date.now() + String(Math.floor(Math.random() * 1000));
    return {
      id: id,
      className: String(raw.className || className || ''),
      date: String(raw.date || '').trim(),
      progress: String(raw.progress || '').trim().slice(0, 80),
      note: String(raw.note || '').trim().slice(0, 200),
      createdAt: String(raw.createdAt || nowIso())
    };
  }

  function normalizeLessonEvent_(raw, className) {
    raw = raw || {};
    var id = String(raw.id || '').trim();
    if (!id) id = 'E' + Date.now() + String(Math.floor(Math.random() * 1000));
    var type = String(raw.type || '').trim().toLowerCase();
    if (type === '實驗' || type === 'lab' || type === 'experiment') type = 'lab';
    else type = 'exam';
    var date = String(raw.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) date = '';
    return {
      id: id,
      className: String(raw.className || className || '').trim(),
      type: type,
      date: date,
      period: String(raw.period || '').trim(),
      note: String(raw.note || '').trim().slice(0, 80),
      done: !!raw.done,
      deleted: !!raw.deleted,
      createdAt: String(raw.createdAt || nowIso()),
      updatedAt: String(raw.updatedAt || raw.createdAt || nowIso())
    };
  }

  function normalizeLessonEvents_(raw, className) {
    var list = Array.isArray(raw) ? raw : [];
    var byId = {};
    list.forEach(function (item) {
      var norm = normalizeLessonEvent_(item, className);
      if (!norm.className || !norm.date || !norm.period) return;
      var prev = byId[norm.id];
      if (!prev || String(norm.updatedAt || '') >= String(prev.updatedAt || '')) byId[norm.id] = norm;
    });
    var out = Object.keys(byId).map(function (id) { return byId[id]; });
    out.sort(function (a, b) {
      return String(a.date).localeCompare(String(b.date)) ||
        String(a.period).localeCompare(String(b.period)) ||
        String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
    if (out.length > 120) out = out.slice(0, 120);
    return out;
  }

  function activeLessonEvents_(list) {
    return (list || []).filter(function (item) { return item && !item.deleted; });
  }

  function mergeLessonEventsProtect_(localList, remoteList, className) {
    var byId = {};
    (remoteList || []).concat(localList || []).forEach(function (item) {
      var norm = normalizeLessonEvent_(item, className);
      if (!norm.id || !norm.className) return;
      var prev = byId[norm.id];
      if (!prev || String(norm.updatedAt || '') >= String(prev.updatedAt || '')) byId[norm.id] = norm;
    });
    return normalizeLessonEvents_(Object.keys(byId).map(function (id) { return byId[id]; }), className);
  }

  function normalizeLessonLog_(raw) {
    if (!raw || typeof raw !== 'object') return emptyLessonLog_();
    var out = {};
    Object.keys(raw).forEach(function (cn) {
      var src = raw[cn] || {};
      var entries = Array.isArray(src.entries) ? src.entries.map(function (item) {
        return normalizeLessonEntry_(item, cn);
      }).filter(function (item) {
        return item.date && item.progress;
      }) : [];
      entries.sort(function (a, b) {
        return String(b.date).localeCompare(String(a.date)) || String(b.createdAt).localeCompare(String(a.createdAt));
      });
      if (entries.length > 200) entries = entries.slice(0, 200);
      out[String(cn)] = {
        current: String(src.current || '').trim().slice(0, 80),
        updatedAt: String(src.updatedAt || ''),
        entries: entries,
        events: normalizeLessonEvents_(src.events, cn)
      };
    });
    return out;
  }

  function ensureLessonClass_(store, className) {
    store.lessonLog = normalizeLessonLog_(store.lessonLog);
    if (!store.lessonLog[className]) {
      store.lessonLog[className] = { current: '', updatedAt: '', entries: [], events: [] };
    }
    if (!Array.isArray(store.lessonLog[className].events)) {
      store.lessonLog[className].events = [];
    }
    return store.lessonLog[className];
  }

  function normalizeMockExam_(raw) {
    if (!raw || typeof raw !== 'object') return emptyMockExam_();
    var meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
    var byClass = {};
    Object.keys(raw.byClass || {}).forEach(function (cn) {
      var src = raw.byClass[cn] || {};
      var dest = {};
      Object.keys(src).forEach(function (seat) {
        var row = src[seat] || {};
        dest[String(seat)] = {
          className: String(row.className || cn),
          seatNo: String(row.seatNo || seat),
          name: String(row.name || ''),
          combo: String(row.combo || ''),
          points: row.points == null ? '' : String(row.points),
          writing: row.writing == null ? '' : String(row.writing),
          classRank: row.classRank == null ? '' : String(row.classRank),
          schoolRank: row.schoolRank == null ? '' : String(row.schoolRank),
          levels: row.levels && typeof row.levels === 'object' ? row.levels : {}
        };
      });
      if (Object.keys(dest).length) byClass[String(cn)] = dest;
    });
    return { meta: meta, byClass: byClass };
  }

  function readLegacyLocal_() {
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return null;
      return normalizeLoadedStore_(JSON.parse(raw));
    } catch (err) {
      return null;
    }
  }

  function clearLegacyLocal_() {
    try { localStorage.removeItem(KEY); } catch (err) {}
  }

  function loadStore() {
    if (!memStore) {
      memStore = { classes: {}, history: [], daily: {}, grades: {}, scoreDate: scoreDateFromNow_() };
    }
    if (!memStore.daily) memStore.daily = {};
    if (!memStore.history) memStore.history = [];
    if (!memStore.grades) memStore.grades = {};
    if (!memStore.mockExam) memStore.mockExam = emptyMockExam_();
    if (!memStore.lessonLog) memStore.lessonLog = emptyLessonLog_();
    if (!memStore.scheduleChanges) memStore.scheduleChanges = emptyScheduleChanges_();
    if (!memStore.substitutes) memStore.substitutes = [];
    if (!memStore.classroomSources) memStore.classroomSources = normalizeClassroomSources_(null);
    if (!memStore.hwMissing) memStore.hwMissing = emptyHwMissing_();
    if (hydrated && ensureRolledScores_(memStore)) saveStore(memStore);
    return memStore;
  }

  function saveStore(store, opts) {
    opts = opts || {};
    memStore = store;
    if (!hydrated) return;
    if (typeof GoogleAuth !== 'undefined' && GoogleAuth.isSignedIn && GoogleAuth.isSignedIn() && !GoogleAuth.isTeacher()) {
      return;
    }
    if (opts.cloud === false) {
      scoreHold_ = true;
      persistScoreHold_(store);
      notifyCloud_('held');
      return;
    }
    store.updatedAt = nowIso();
    if (!cloudOn()) {
      try {
        localStorage.setItem(KEY, JSON.stringify(store));
      } catch (err) {}
      scoreHold_ = false;
      clearScoreHold_();
      return;
    }
    scheduleCloudSave_();
  }

  function notifyCloud_(phase) {
    try {
      document.dispatchEvent(new CustomEvent('seat-cloud', { detail: { phase: phase || '' } }));
    } catch (err) {}
  }

  function markSynced_(store) {
    lastSyncedAt_ = (store && store.updatedAt) || '';
    lastPushAt = lastSyncedAt_;
    scoreHold_ = false;
    clearScoreHold_();
  }

  function clearScoreHold_() {
    try { localStorage.removeItem(SCORE_HOLD_KEY); } catch (err) {}
    try { sessionStorage.removeItem(SCORE_HOLD_KEY); } catch (err) {}
  }

  function persistScoreHold_(store) {
    try {
      localStorage.setItem(SCORE_HOLD_KEY, JSON.stringify({
        baseUpdatedAt: lastSyncedAt_,
        store: store
      }));
    } catch (err) {}
  }

  function readScoreHoldRaw_() {
    try {
      return localStorage.getItem(SCORE_HOLD_KEY) || sessionStorage.getItem(SCORE_HOLD_KEY);
    } catch (err) {
      return null;
    }
  }

  function historyKey_(item) {
    return [item.time, item.className, item.type, item.seatNo, item.delta].join('|');
  }

  /** 把暫存裡雲端還沒有的加扣分紀錄，重播到較新的雲端資料上。 */
  function replayHeldScores_(remote, held) {
    var seen = {};
    (remote.history || []).forEach(function (item) {
      if (item) seen[historyKey_(item)] = item;
    });
    var replayed = 0;
    (held.history || []).forEach(function (item) {
      if (!item) return;
      var key = historyKey_(item);
      var existing = seen[key];
      if (existing) {
        if (item.undone && !existing.undone) existing.undone = true;
        return;
      }
      var room = remote.classes[String(item.className || '')];
      if (!room) return;
      if (item.type === '重製加扣分') {
        room.students.forEach(function (s) { s.score = 0; });
        ensureGroups(room).scores = {};
        ensureLab(room).scores = {};
      } else if (item.undoable || item.type === '復原') {
        var delta = Number(item.delta) || 0;
        if (!delta) return;
        var seats = (item.seatNos && item.seatNos.length) ? item.seatNos.map(String) : [String(item.seatNo || '')];
        room.students.forEach(function (s) {
          if (seats.indexOf(String(s.seatNo)) >= 0) s.score = (Number(s.score) || 0) + delta;
        });
        if (item.groupId) {
          var pack = item.lab ? ensureLab(room) : ensureGroups(room);
          var gid = String(item.groupId);
          pack.scores[gid] = (Number(pack.scores[gid]) || 0) + delta;
        }
      } else {
        return;
      }
      remote.history.push(item);
      seen[key] = item;
      replayed++;
    });
    if (remote.history.length > 800) remote.history = remote.history.slice(-800);
    return replayed;
  }

  function restoreScoreHold_(remote) {
    try {
      var raw = readScoreHoldRaw_();
      if (!raw) return remote;
      var hold = JSON.parse(raw);
      var held = hold && hold.store ? normalizeLoadedStore_(hold.store) : null;
      if (!held) {
        clearScoreHold_();
        return remote;
      }
      var remoteAt = (remote && remote.updatedAt) || '';
      if (hold.baseUpdatedAt && remoteAt && hold.baseUpdatedAt !== remoteAt) {
        remote.lotteryCounts = mergeLotteryCounts_(remote.lotteryCounts, held.lotteryCounts);
        remote.conduct = mergeConduct_(remote.conduct, held.conduct);
        var count = replayHeldScores_(remote, held);
        if (!count) {
          scoreHold_ = false;
          clearScoreHold_();
          return remote;
        }
        scoreHold_ = true;
        persistScoreHold_(remote);
        holdMerged_ = count;
        return remote;
      }
      scoreHold_ = true;
      persistScoreHold_(held);
      return held;
    } catch (err) {
      return remote;
    }
  }

  function scheduleCloudSave_() {
    if (!cloudOn() || !hydrated || !memStore) return;
    cloudSaving = true;
    notifyCloud_('saving');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      pushCloud_(memStore).catch(function () {});
    }, 400);
  }

  function pushCloud_(store, attempt) {
    if (!cloudOn() || !store) return Promise.resolve();
    attempt = attempt || 1;
    cloudSaving = true;
    notifyCloud_('saving');
    // 後端 putCloudStore 會讀舊資料並 mergeProtect，這裡不再先 getStore
    // （先前 get+put 兩次往返，冷啟動常逾時／404）
    lastPushAt = nowIso();
    store.updatedAt = lastPushAt;
    return CloudStore.putStore(store).then(function (data) {
      if (!data) return data;
      cloudSaving = false;
      cloudError = '';
      if (data.updatedAt) {
        store.updatedAt = data.updatedAt;
      }
      markSynced_(store);
      notifyCloud_('ok');
      return data;
    }).catch(function (err) {
      var msg = err && err.message ? err.message : '雲端存檔失敗';
      if (/另一台已有較新/.test(msg)) {
        cloudSaving = false;
        return Promise.reject(err);
      }
      if (attempt < 3) {
        return new Promise(function (resolve, reject) {
          setTimeout(function () {
            pushCloud_(store, attempt + 1).then(resolve, reject);
          }, 900 * attempt);
        });
      }
      cloudSaving = false;
      cloudError = msg;
      notifyCloud_('error');
      return Promise.reject(err);
    });
  }

  function hydrateFromCloud_() {
    if (!cloudOn()) {
      return Promise.reject(Object.assign(new Error('尚未連上雲端資料庫。請到教師模式 → 設定與上傳，貼上 Apps Script 網址。'), { code: 'NO_CLOUD' }));
    }
    return CloudStore.getStore().then(function (data) {
      var remote = data && data.store ? normalizeLoadedStore_(data.store) : null;
      cloudError = '';
      if (remote) {
        memStore = remote;
        hydrated = true;
        lastSyncedAt_ = remote.updatedAt || '';
        lastPushAt = lastSyncedAt_;
        clearLegacyLocal_();
        memStore = restoreScoreHold_(memStore);
        healGroupsFromHistoryLocal_(memStore);
        if (ensureRolledScores_(memStore)) saveStore(memStore);
        return memStore;
      }
      memStore = hasClasses_(memStore) ? memStore : (readLegacyLocal_() || seedStore());
      hydrated = true;
      return pushCloud_(memStore).then(function () {
        clearLegacyLocal_();
        return memStore;
      });
    });
  }

  var storeMetaUnsupported_ = false;

  /** 只問雲端更新時間；後端還沒部署 getStoreMeta 時退回整包比對。 */
  function peekCloudChanged_() {
    if (storeMetaUnsupported_ || typeof CloudStore.getStoreMeta !== 'function') {
      return Promise.resolve(true);
    }
    return CloudStore.getStoreMeta().then(function (data) {
      var remoteAt = String((data && data.updatedAt) || '');
      if (!remoteAt) return !(data && data.empty);
      if (remoteAt === lastPushAt) return false;
      var localAt = lastSyncedAt_ || (memStore && memStore.updatedAt) || '';
      return !localAt || remoteAt > localAt;
    }, function (err) {
      var msg = err && err.message ? err.message : String(err || '');
      if (msg.indexOf('未知的操作') >= 0) {
        storeMetaUnsupported_ = true;
        return true;
      }
      throw err;
    });
  }

  function pullFullIfNewer_(className) {
    return CloudStore.getStore().then(function (data) {
      var remote = data && data.store ? normalizeLoadedStore_(data.store) : null;
      if (!remote || !remote.updatedAt) {
        return { changed: false, cloud: cloudStatusPayload_() };
      }
      var localAt = lastSyncedAt_ || (memStore && memStore.updatedAt) || '';
      if (!localAt || remote.updatedAt > localAt) {
        if (remote.updatedAt === lastPushAt) {
          return { changed: false, cloud: cloudStatusPayload_() };
        }
        memStore = remote;
        lastSyncedAt_ = remote.updatedAt;
        lastPushAt = remote.updatedAt;
        cloudError = '';
        var names = classNames(memStore);
        var target = className && memStore.classes[className] ? className : (names[0] || '範例班');
        return Object.assign(payload(memStore, target), {
          changed: true,
          cloud: cloudStatusPayload_()
        });
      }
      return { changed: false, cloud: cloudStatusPayload_() };
    });
  }

  function healGroupsFromHistoryLocal_(store) {
    if (!store || !store.classes) return false;
    var changed = false;
    Object.keys(store.classes).forEach(function (cn) {
      var room = store.classes[cn];
      if (!room) return;
      room.groups = room.groups || emptyGroups(4);
      room.groups.assign = room.groups.assign || {};
      if (Object.keys(room.groups.assign).length) return;
      if (room.groups.clearedAt) return;
      var assign = {};
      (store.history || []).forEach(function (item) {
        if (!item || item.undone) return;
        if (String(item.className || '') !== cn) return;
        if (item.lab) return;
        var gid = parseInt(item.groupId, 10);
        if (!isFinite(gid) || gid < 1) return;
        (item.seatNos || []).forEach(function (seat) {
          var key = String(seat || '').trim();
          if (key) assign[key] = gid;
        });
      });
      if (!Object.keys(assign).length) return;
      room.groups.assign = assign;
      changed = true;
    });
    return changed;
  }

  function hasClasses_(store) {
    return !!(store && store.classes && Object.keys(store.classes).length);
  }

  function seedStore() {
    var names = ['陳安安', '林冠宇', '黃詩涵', '張承恩', '吳品萱', '劉子豪', '蔡宜庭', '楊柏宇', '許雅琪', '周子翔', '羅欣怡', '簡廷偉'];
    var students = names.map(function (name, i) {
      return {
        seatNo: String(i + 1).padStart(2, '0'),
        name: name,
        score: 0,
        row: Math.floor(i / 6),
        col: i % 6,
        note: ''
      };
    });
    return {
      classes: {
        '範例班': {
          className: '範例班',
          rows: 4,
          cols: 6,
          version: 1,
          updatedAt: nowIso(),
          students: students
        }
      },
      history: [],
      daily: {},
      grades: {},
      scoreDate: scoreDateFromNow_()
    };
  }

  function cloudStatusPayload_() {
    return {
      enabled: cloudOn(),
      url: cloudOn() ? CloudStore.url() : '',
      sheetUrl: typeof CloudStore !== 'undefined' ? CloudStore.spreadsheetUrl() : '',
      hydrated: hydrated,
      saving: cloudSaving,
      scoreHold: scoreHold_,
      error: cloudError,
      updatedAt: memStore && memStore.updatedAt ? memStore.updatedAt : '',
      localOnly: !cloudOn()
    };
  }

  function bootstrapPayload_(store) {
    var names = classNames(store);
    return Object.assign(payload(store, names[0] || '範例班'), { cloud: cloudStatusPayload_() });
  }

  function classNames(store) {
    return Object.keys(store.classes).sort();
  }

  /** 讀卡檔的班級代碼（01）對網頁班級（801）；只有唯一一班尾碼相符才算。 */
  function matchReadCardClass_(names, code) {
    var raw = String(code == null ? '' : code).trim();
    if (!raw) return '';
    if (names.indexOf(raw) >= 0) return raw;
    if (!/^\d+$/.test(raw)) return '';
    var n = Number(raw);
    var hits = names.filter(function (cn) {
      return /^\d{3,}$/.test(cn) && Number(cn.slice(-2)) === n;
    });
    return hits.length === 1 ? hits[0] : '';
  }

  function emptyGroups(size) {
    return { size: clampInt(size, 2, 12, 4), assign: {}, scores: {} };
  }

  /** 學生性別：只接受明確的男／女（或 M／F），其他一律空白。 */
  function normalizeStudentGender_(raw) {
    var t = String(raw == null ? '' : raw).trim();
    if (!t) return '';
    var low = t.toLowerCase();
    if (/^(m|male|男|男生|boy)$/i.test(low)) return 'M';
    if (/^(f|female|女|女生|girl)$/i.test(low)) return 'F';
    if (t === '男') return 'M';
    if (t === '女') return 'F';
    return '';
  }

  function seatAliasKeys_(seatNo) {
    var raw = String(seatNo == null ? '' : seatNo).trim();
    var keys = [];
    function add(k) {
      if (k !== '' && keys.indexOf(k) < 0) keys.push(k);
    }
    add(raw);
    if (/^\d+$/.test(raw)) {
      var n = String(Number(raw));
      add(n);
      add(n.length < 2 ? ('0' + n) : n);
    }
    return keys;
  }

  function countAssign_(assign) {
    return Object.keys(assign || {}).length;
  }

  function preferFilledGroups_(incoming, existing) {
    incoming = incoming || emptyGroups(4);
    existing = existing || emptyGroups(4);
    // 老師明確清除分組時，允許空分組蓋過雲端舊分組
    if (incoming.clearedAt && countAssign_(incoming.assign) === 0) {
      return {
        size: incoming.size || existing.size || 4,
        assign: {},
        scores: {},
        clearedAt: String(incoming.clearedAt)
      };
    }
    if (countAssign_(incoming.assign) > 0) return incoming;
    if (countAssign_(existing.assign) > 0) {
      return {
        size: incoming.size || existing.size || 4,
        assign: Object.assign({}, existing.assign),
        scores: Object.assign({}, existing.scores || {}, incoming.scores || {})
      };
    }
    return incoming;
  }

  function preferFilledLab_(incoming, existing) {
    incoming = incoming || emptyLab();
    existing = existing || emptyLab();
    if (countAssign_(incoming.assign) > 0) return incoming;
    if (countAssign_(existing.assign) > 0) {
      return {
        assign: Object.assign({}, existing.assign),
        scores: Object.assign({}, existing.scores || {}, incoming.scores || {})
      };
    }
    return incoming;
  }

  function normalizeGroups(raw, students) {
    raw = raw || {};
    var size = clampInt(raw.size, 2, 12, 4);
    var seatCanon = {};
    (students || []).forEach(function (s) {
      var canon = String(s.seatNo);
      seatAliasKeys_(canon).forEach(function (k) { seatCanon[k] = canon; });
    });
    var assign = {};
    Object.keys(raw.assign || {}).forEach(function (seat) {
      var canon = seatCanon[String(seat)];
      if (!canon && /^\d+$/.test(String(seat))) canon = seatCanon[String(Number(seat))];
      if (!canon) return;
      var gid = parseInt(raw.assign[seat], 10);
      if (gid >= 1 && gid <= 40) assign[canon] = gid;
    });
    var used = {};
    Object.keys(assign).forEach(function (seat) {
      used[String(assign[seat])] = true;
    });
    var scores = {};
    Object.keys(raw.scores || {}).forEach(function (gid) {
      if (!used[String(gid)]) return;
      scores[String(gid)] = Number(raw.scores[gid]) || 0;
    });
    var out = { size: size, assign: assign, scores: scores };
    if (raw.clearedAt && !Object.keys(assign).length) {
      out.clearedAt = String(raw.clearedAt);
    }
    return out;
  }

  function ensureGroups(classroom) {
    classroom.groups = normalizeGroups(classroom.groups, classroom.students);
    return classroom.groups;
  }

  function groupIdOf(room, seatNo) {
    var assign = room && room.groups && room.groups.assign;
    if (!assign) return 0;
    return parseInt(assign[String(seatNo)], 10) || 0;
  }

  function groupMembers(room, gid) {
    gid = parseInt(gid, 10);
    if (!gid) return [];
    var assign = (room.groups && room.groups.assign) || {};
    return (room.students || []).filter(function (s) {
      return parseInt(assign[String(s.seatNo)], 10) === gid;
    });
  }

  function emptyLab() {
    return { assign: {}, scores: {} };
  }

  function normalizeLab(raw, students) {
    raw = raw || {};
    var seatCanon = {};
    (students || []).forEach(function (s) {
      var canon = String(s.seatNo);
      seatAliasKeys_(canon).forEach(function (k) { seatCanon[k] = canon; });
    });
    var assign = {};
    Object.keys(raw.assign || {}).forEach(function (seat) {
      var canon = seatCanon[String(seat)];
      if (!canon && /^\d+$/.test(String(seat))) canon = seatCanon[String(Number(seat))];
      if (!canon) return;
      var gid = parseInt(raw.assign[seat], 10);
      if (gid >= 1 && gid <= 6) assign[canon] = gid;
    });
    var scores = {};
    var i;
    for (i = 1; i <= 6; i++) {
      var key = String(i);
      scores[key] = Number((raw.scores || {})[key]) || 0;
    }
    return { assign: assign, scores: scores };
  }

  function ensureLab(classroom) {
    classroom.lab = normalizeLab(classroom.lab, classroom.students);
    return classroom.lab;
  }

  function groupIdFromPack(pack, seatNo) {
    var assign = pack && pack.assign;
    if (!assign) return 0;
    return parseInt(assign[String(seatNo)], 10) || 0;
  }

  function membersFromPack(room, pack, gid) {
    gid = parseInt(gid, 10);
    if (!gid) return [];
    var assign = (pack && pack.assign) || {};
    return (room.students || []).filter(function (s) {
      return parseInt(assign[String(s.seatNo)], 10) === gid;
    });
  }

  function ensureClass(store, className) {
    if (!store.classes[className]) {
      store.classes[className] = {
        className: className,
        rows: 6,
        cols: 7,
        version: 1,
        updatedAt: nowIso(),
        students: [],
        groups: emptyGroups(4),
        lab: emptyLab()
      };
    }
    var room = store.classes[className];
    if (!Array.isArray(room.students)) room.students = [];
    if (!room.groups) room.groups = emptyGroups(4);
    if (!room.lab) room.lab = emptyLab();
    return room;
  }

  function autoPlace(classroom) {
    var taken = {};
    if (!classroom || !Array.isArray(classroom.students)) {
      if (classroom) classroom.students = [];
      return classroom;
    }
    classroom.students.forEach(function (s) {
      if (s.row == null || s.col == null || s.row < 0 || s.col < 0 || s.row >= classroom.rows || s.col >= classroom.cols) {
        s.row = null;
        s.col = null;
        return;
      }
      var key = s.row + ',' + s.col;
      if (taken[key]) {
        s.row = null;
        s.col = null;
      } else {
        taken[key] = true;
      }
    });
    classroom.students.forEach(function (s) {
      if (s.row != null && s.col != null) return;
      for (var r = 0; r < classroom.rows && s.row == null; r++) {
        for (var c = 0; c < classroom.cols; c++) {
          if (!taken[r + ',' + c]) {
            s.row = r;
            s.col = c;
            taken[r + ',' + c] = true;
            break;
          }
        }
      }
    });
    classroom.students.sort(function (a, b) {
      return parseInt(String(a.seatNo).replace(/\D/g, ''), 10) - parseInt(String(b.seatNo).replace(/\D/g, ''), 10);
    });
    return classroom;
  }

  function plusHitsForClass_(store, className) {
    var active = store.scoreDate || scoreDateFromNow_();
    var hits = {};
    (store.history || []).forEach(function (item) {
      if (!item || item.undone) return;
      if (String(item.className || '') !== String(className || '')) return;
      if (item.type !== '加分' && item.type !== '小組加分') return;
      if ((Number(item.delta) || 0) <= 0) return;
      var day = String(item.time || '').slice(0, 10);
      if (day !== active) return;
      var seats = (item.seatNos && item.seatNos.length) ? item.seatNos : [item.seatNo];
      seats.forEach(function (sn) {
        sn = String(sn || '');
        if (!sn) return;
        hits[sn] = (Number(hits[sn]) || 0) + 1;
      });
    });
    return hits;
  }

  /**
   * 缺交作業一律由成績簿作業欄產生（手動名單已停用）：
   * 期限已過（今天 > 期限）且不是「已繳交」的學生才算缺交；勾了「暫不計」或已刪除的作業不列入。
   */
  function derivedHwMissingForClass_(store, cn) {
    var book = store && store.grades && store.grades[cn];
    var room = store && store.classes && store.classes[cn];
    if (!book || !room) return [];
    var removed = (book && book.removedCols) || {};
    var today = todayKey_();
    var out = [];
    (book.homeworks || []).forEach(function (col) {
      if (!col || col.excluded || removed[String(col.id)]) return;
      var due = String(col.dueDate || col.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(due) || due >= today) return;
      var seats = [];
      (room.students || []).forEach(function (s) {
        var rec = null;
        seatAliasKeys_(s.seatNo).some(function (k) {
          if (col.records && col.records[k]) {
            rec = col.records[k];
            return true;
          }
          return false;
        });
        if (!rec || rec.status !== 'submitted') {
          var seat = String(s.seatNo || '').trim();
          seats.push(/^\d+$/.test(seat) ? seat.padStart(2, '0') : seat);
        }
      });
      if (!seats.length) return;
      out.push({
        id: 'gb-' + col.id,
        className: cn,
        title: String(col.title || '作業'),
        seats: seats,
        dueDate: due,
        note: '',
        source: 'gradebook',
        hideOnBoard: !!col.hideMissing,
        deleted: false,
        createdAt: '',
        updatedAt: ''
      });
    });
    out.sort(function (a, b) { return String(a.dueDate).localeCompare(String(b.dueDate)); });
    return out;
  }

  function derivedHwMissingMap_(store) {
    var map = {};
    classNames(store).forEach(function (cn) {
      map[cn] = derivedHwMissingForClass_(store, cn);
    });
    return map;
  }

  function payload(store, className) {
    var room = ensureClass(store, className);
    autoPlace(room);
    ensureGroups(room);
    ensureLab(room);
    return withRoll_({
      ok: true,
      classNames: classNames(store),
      classroom: clone(room),
      lessonLog: store.lessonLog || emptyLessonLog_(),
      scheduleChanges: activeScheduleChanges_(store.scheduleChanges),
      substitutes: activeSubstitutes_(store.substitutes),
      hwMissing: derivedHwMissingMap_(store),
      plusHits: plusHitsForClass_(store, className),
      lotteryCounts: clone(((store.lotteryCounts || {})[className]) || {}),
      conductToday: activeConduct_(store, className).filter(function (r) {
        return r.date === (store.scoreDate || scoreDateFromNow_());
      })
    }, store);
  }

  function persistRoom(store, classroom, bump, skipCloud) {
    autoPlace(classroom);
    ensureGroups(classroom);
    ensureLab(classroom);
    if (bump) classroom.version = (Number(classroom.version) || 1) + 1;
    classroom.updatedAt = nowIso();
    store.classes[classroom.className] = classroom;
    saveStore(store, skipCloud ? { cloud: false } : {});
  }

  function addHistory(store, item) {
    store.history = store.history || [];
    store.history.push({
      time: nowIso(),
      className: item.className,
      type: item.type,
      seatNo: item.seatNo,
      name: item.name,
      delta: item.delta || 0,
      newScore: item.newScore,
      detail: item.detail || '',
      undoable: item.undoable === true,
      undone: false,
      groupId: item.groupId ? String(item.groupId) : '',
      seatNos: Array.isArray(item.seatNos) ? item.seatNos.map(String) : [],
      causeSeatNo: item.causeSeatNo ? String(item.causeSeatNo) : '',
      causeName: item.causeName ? String(item.causeName) : '',
      lab: item.lab === true
    });
    if (store.history.length > 800) store.history = store.history.slice(-800);
  }

  function normalize(state) {
    var className = String(state.className || '').trim();
    if (!className) throw new Error('缺少班級名稱');
    var students = (state.students || []).map(function (s) {
      return {
        seatNo: String(s.seatNo || '').trim(),
        name: String(s.name || '').trim(),
        score: Number(s.score) || 0,
        row: s.row === null || s.row === undefined || s.row === '' ? null : Number(s.row),
        col: s.col === null || s.col === undefined || s.col === '' ? null : Number(s.col),
        note: String(s.note || ''),
        gender: normalizeStudentGender_(s.gender)
      };
    }).filter(function (s) { return s.seatNo && s.name; });
    return {
      className: className,
      rows: clampInt(state.rows, 1, 20, 6),
      cols: clampInt(state.cols, 1, 16, 7),
      version: Number(state.version) || 1,
      updatedAt: state.updatedAt || nowIso(),
      students: students,
      groups: normalizeGroups(state.groups, students),
      lab: normalizeLab(state.lab, students)
    };
  }

  global.SeatDB = {
    getBootstrapData: function () {
      if (hydrated) {
        return wrap(bootstrapPayload_(loadStore()));
      }
      if (!cloudOn()) {
        memStore = readLegacyLocal_() || seedStore();
        hydrated = true;
        cloudError = '尚未連上雲端資料庫';
        return wrap(bootstrapPayload_(memStore));
      }
      return hydrateFromCloud_().then(function (store) {
        return bootstrapPayload_(store);
      });
    },
    cloudStatus: function () {
      return cloudStatusPayload_();
    },
    takeHoldMerged: function () {
      var n = holdMerged_;
      holdMerged_ = 0;
      return n;
    },
    connectCloud: function (url, className) {
      if (typeof CloudStore === 'undefined') {
        return Promise.reject(new Error('雲端模組尚未載入'));
      }
      url = String(url || '').trim();
      if (!url || url.indexOf('/exec') < 0) {
        return Promise.reject(new Error('請貼上結尾是 /exec 的網頁應用程式網址'));
      }
      CloudStore.setUrl(url);
      hydrated = false;
      cloudError = '';
      return hydrateFromCloud_().then(function (store) {
        var names = classNames(store);
        var current = className && store.classes[className] ? className : (names[0] || '範例班');
        return Object.assign(payload(store, current), { cloud: cloudStatusPayload_() });
      });
    },
    repairGroups: function (className) {
      if (!cloudOn()) {
        return Promise.reject(new Error('尚未連上雲端'));
      }
      return CloudStore.request('repairGroups', {}).then(function (data) {
        if (data && data.store) {
          memStore = normalizeLoadedStore_(data.store) || data.store;
          hydrated = true;
          lastSyncedAt_ = (memStore && memStore.updatedAt) || '';
          lastPushAt = lastSyncedAt_;
          healGroupsFromHistoryLocal_(memStore);
        } else {
          return hydrateFromCloud_().then(function () {
            return data;
          });
        }
        var names = classNames(memStore);
        var current = className && memStore.classes[className] ? className : (names[0] || '範例班');
        return Object.assign(payload(memStore, current), {
          cloud: cloudStatusPayload_(),
          repair: data
        });
      });
    },
    flushCloud: function (opts) {
      opts = opts || {};
      if (!cloudOn() || !memStore || !hydrated) {
        return wrap(cloudStatusPayload_());
      }
      if (opts.pendingOnly && !saveTimer) {
        return wrap(cloudStatusPayload_());
      }
      if (opts.skipHeld && scoreHold_) {
        clearTimeout(saveTimer);
        saveTimer = null;
        cloudSaving = false;
        notifyCloud_('held');
        return wrap(cloudStatusPayload_());
      }
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        return cloudStatusPayload_();
      });
    },
    pullIfNewer: function (className) {
      if (!cloudOn() || !hydrated || cloudSaving || scoreHold_) {
        return wrap({ changed: false, cloud: cloudStatusPayload_() });
      }
      return peekCloudChanged_().then(function (maybeChanged) {
        if (!maybeChanged) return { changed: false, cloud: cloudStatusPayload_() };
        return pullFullIfNewer_(className);
      });
    },
    loadClassroom: function (className) {
      var store = loadStore();
      return wrap(payload(store, String(className || '').trim() || classNames(store)[0]));
    },
    saveClassroomState: function (state) {
      var store = loadStore();
      var className = String((state && state.className) || '').trim();
      var current = className && store.classes[className] ? store.classes[className] : null;
      var classroom = normalize(state);
      if (current) {
        classroom.groups = preferFilledGroups_(
          normalizeGroups(classroom.groups, classroom.students),
          normalizeGroups(current.groups, classroom.students)
        );
        classroom.lab = preferFilledLab_(
          normalizeLab(classroom.lab, classroom.students),
          normalizeLab(current.lab, classroom.students)
        );
      }
      persistRoom(store, classroom, true);
      addHistory(store, { className: classroom.className, type: '存檔', detail: '一鍵存檔', undoable: false });
      saveStore(store);
      return wrap(payload(store, classroom.className));
    },
    saveLayout: function (state) {
      var store = loadStore();
      var incoming = normalize(state);
      var current = ensureClass(store, incoming.className);
      var scores = {};
      current.students.forEach(function (s) { scores[String(s.seatNo)] = s.score; });
      incoming.rows = current.rows;
      incoming.cols = current.cols;
      incoming.version = current.version;
      incoming.students.forEach(function (s) {
        if (Object.prototype.hasOwnProperty.call(scores, String(s.seatNo))) s.score = scores[String(s.seatNo)];
      });
      incoming.groups = normalizeGroups(state.groups || current.groups, incoming.students);
      incoming.lab = normalizeLab(state.lab || current.lab, incoming.students);
      persistRoom(store, incoming, false);
      return wrap(payload(store, incoming.className));
    },
    saveGroups: function (body) {
      var store = loadStore();
      var className = String(body.className || '').trim();
      if (!className) throw new Error('缺少班級名稱');
      var room = ensureClass(store, className);
      room.groups = normalizeGroups(body.groups, room.students);
      persistRoom(store, room, false);
      addHistory(store, {
        className: className,
        type: Object.keys(room.groups.assign || {}).length ? '分組' : '清除分組',
        detail: room.groups.clearedAt ? '已清除分組並可同步到雲端' : '更新分組',
        undoable: false
      });
      saveStore(store);
      return wrap(payload(store, className));
    },
    saveLab: function (body) {
      var store = loadStore();
      var className = String(body.className || '').trim();
      if (!className) throw new Error('缺少班級名稱');
      var room = ensureClass(store, className);
      room.lab = normalizeLab(body.lab, room.students);
      persistRoom(store, room, false);
      return wrap(payload(store, className));
    },
    applyScoreChange: function (body) {
      var store = loadStore();
      var className = String(body.className || '').trim();
      var seatNo = String(body.seatNo || '').trim();
      var delta = Number(body.delta);
      if (!className || !seatNo || !isFinite(delta) || delta === 0) throw new Error('加扣分資料不完整');
      var room = ensureClass(store, className);
      var useLab = body.lab === true;
      var pack = useLab ? ensureLab(room) : ensureGroups(room);
      var student = room.students.filter(function (s) { return String(s.seatNo) === seatNo; })[0];
      if (!student) throw new Error('找不到座號 ' + seatNo);
      var gid = body.applyGroup ? groupIdFromPack(pack, seatNo) : 0;
      if (useLab && gid && (gid < 1 || gid > 6)) gid = 0;
      var members = gid ? membersFromPack(room, pack, gid) : [student];
      if (!members.length) members = [student];
      members.forEach(function (s) {
        s.score = (Number(s.score) || 0) + delta;
      });
      var seatNos = members.map(function (s) { return String(s.seatNo); });
      if (gid) {
        pack.scores[String(gid)] = (Number(pack.scores[String(gid)]) || 0) + delta;
      }
      persistRoom(store, room, false, true);
      var causeSeatNo = '';
      var causeName = '';
      if (gid) {
        if (Object.prototype.hasOwnProperty.call(body, 'causeSeatNo')) {
          causeSeatNo = String(body.causeSeatNo || '').trim();
        } else {
          causeSeatNo = seatNo;
        }
        var cause = causeSeatNo
          ? room.students.filter(function (s) { return String(s.seatNo) === causeSeatNo; })[0]
          : null;
        if (cause) {
          causeSeatNo = String(cause.seatNo);
          causeName = cause.name;
        } else {
          causeSeatNo = '';
          causeName = '';
        }
      }
      var groupLabel = gid ? ((useLab ? '實驗第' : '第') + gid + '組') : '';
      addHistory(store, {
        className: className,
        type: gid ? (delta > 0 ? '小組加分' : '小組扣分') : (delta > 0 ? '加分' : '扣分'),
        seatNo: seatNo,
        name: gid ? groupLabel : student.name,
        delta: delta,
        newScore: gid ? (Number(pack.scores[String(gid)]) || 0) : student.score,
        detail: body.detail
          ? String(body.detail)
          : (gid
            ? (members.map(function (s) { return s.name; }).join('、') + ' 各 ' + (delta > 0 ? '+' : '') + delta)
            : ((delta > 0 ? '+' : '') + delta)),
        undoable: true,
        groupId: gid || '',
        seatNos: seatNos,
        causeSeatNo: causeSeatNo,
        causeName: causeName,
        lab: useLab
      });
      saveStore(store, { cloud: false });
      var data = payload(store, className);
      data.changedSeatNos = seatNos;
      data.groupId = gid || 0;
      data.lab = useLab;
      return wrap(data);
    },
    undoLastAction: function (className) {
      var store = loadStore();
      className = String(className || '').trim();
      var history = store.history || [];
      var idx = -1;
      for (var i = history.length - 1; i >= 0; i--) {
        if (history[i].className === className && history[i].undoable && !history[i].undone) {
          idx = i;
          break;
        }
      }
      if (idx < 0) throw new Error('沒有可復原的加扣分');
      var item = history[idx];
      var room = ensureClass(store, className);
      var pack = item.lab ? ensureLab(room) : ensureGroups(room);
      var seatNos = (item.seatNos && item.seatNos.length) ? item.seatNos.map(String) : [String(item.seatNo)];
      var touched = [];
      seatNos.forEach(function (sn) {
        var s = room.students.filter(function (stu) { return String(stu.seatNo) === sn; })[0];
        if (s) {
          s.score = (Number(s.score) || 0) - Number(item.delta || 0);
          touched.push(s);
        }
      });
      if (!touched.length) throw new Error('找不到要復原的學生');
      if (item.groupId) {
        var gidKey = String(item.groupId);
        pack.scores[gidKey] = (Number(pack.scores[gidKey]) || 0) - Number(item.delta || 0);
      }
      item.undone = true;
      persistRoom(store, room, false, true);
      addHistory(store, {
        className: className,
        type: '復原',
        seatNo: item.seatNo,
        name: item.name || touched[0].name,
        delta: -Number(item.delta || 0),
        newScore: touched[0].score,
        detail: item.groupId ? ('復原' + (item.name || ('第' + item.groupId + '組'))) : '復原',
        undoable: false,
        groupId: item.groupId || '',
        seatNos: seatNos,
        lab: item.lab === true
      });
      saveStore(store, { cloud: false });
      var data = payload(store, className);
      data.undone = {
        seatNo: item.seatNo,
        name: item.name || touched[0].name,
        reversedDelta: -Number(item.delta || 0),
        seatNos: seatNos,
        groupId: item.groupId || 0
      };
      return wrap(data);
    },
    resetScores: function (className) {
      var store = loadStore();
      className = String(className || '').trim();
      if (!className) throw new Error('缺少班級名稱');
      var room = ensureClass(store, className);
      room.students.forEach(function (s) {
        s.score = 0;
      });
      ensureGroups(room);
      room.groups.scores = {};
      ensureLab(room);
      room.lab.scores = {};
      (store.history || []).forEach(function (item) {
        if (item.className === className && item.undoable) item.undone = true;
      });
      persistRoom(store, room, true, true);
      addHistory(store, {
        className: className,
        type: '重製加扣分',
        seatNo: '',
        name: '',
        delta: 0,
        newScore: 0,
        detail: '本班分數全部歸零',
        undoable: false
      });
      saveStore(store, { cloud: false });
      return wrap(payload(store, className));
    },
    saveSettings: function (body) {
      var store = loadStore();
      var className = String(body.className || '').trim();
      if (!className) throw new Error('請輸入班級名稱');
      var room = ensureClass(store, className);
      room.rows = clampInt(body.rows, 1, 20, 6);
      room.cols = clampInt(body.cols, 1, 16, 7);
      persistRoom(store, room, true);
      return wrap(payload(store, className));
    },
    upsertStudents: function (body) {
      var store = loadStore();
      var className = String(body.className || '').trim();
      if (!className) throw new Error('請輸入班級名稱');
      var incoming = body.students || [];
      if (!incoming.length) throw new Error('請至少輸入一位學生');
      var room = ensureClass(store, className);
      var bySeat = {};
      room.students.forEach(function (s) { bySeat[String(s.seatNo)] = s; });
      incoming.forEach(function (raw) {
        var seatNo = String(raw.seatNo || '').trim();
        var name = String(raw.name || '').trim();
        if (!seatNo || !name) return;
        var gender = normalizeStudentGender_(raw.gender);
        if (bySeat[seatNo]) {
          bySeat[seatNo].name = name;
          if (raw.score !== undefined && raw.score !== '') {
            bySeat[seatNo].score = Number(raw.score) || 0;
          }
          if (gender) bySeat[seatNo].gender = gender;
          else if (bySeat[seatNo].gender) {
            bySeat[seatNo].gender = normalizeStudentGender_(bySeat[seatNo].gender);
          }
        } else {
          bySeat[seatNo] = {
            seatNo: seatNo,
            name: name,
            score: Number(raw.score) || 0,
            row: null,
            col: null,
            note: String(raw.note || ''),
            gender: gender
          };
        }
      });
      room.students = Object.keys(bySeat).map(function (k) { return bySeat[k]; });
      persistRoom(store, room, true);
      return wrap(payload(store, className));
    },
    clearClassStudents: function (className) {
      var store = loadStore();
      className = String(className || '').trim();
      if (!className) throw new Error('缺少班級名稱');
      var room = ensureClass(store, className);
      room.students = [];
      persistRoom(store, room, true);
      return wrap(payload(store, className));
    },
    logLottery: function (body) {
      var store = loadStore();
      var cn = String((body && body.className) || '').trim();
      var key = String((body && body.drawKey) || '').trim();
      if (!cn || !key) return wrap({ ok: true });
      store.lotteryCounts = normalizeLotteryCounts_(store.lotteryCounts);
      store.lotteryCounts[cn] = store.lotteryCounts[cn] || {};
      store.lotteryCounts[cn][key] = (store.lotteryCounts[cn][key] || 0) + 1;
      saveStore(store, { cloud: false });
      return wrap({ ok: true, className: cn, lotteryCounts: clone(store.lotteryCounts[cn]) });
    },
    listRecords: function () {
      var store = loadStore();
      var rows = [];
      classNames(store).forEach(function (cn) {
        ensureClass(store, cn).students.forEach(function (s) {
          rows.push({
            className: cn,
            seatNo: s.seatNo,
            name: s.name,
            score: Number(s.score) || 0
          });
        });
      });
      return wrap(withRoll_({ ok: true, rows: rows, classNames: classNames(store) }, store));
    },
    listSchoolOverview: function () {
      var store = loadStore();
      var active = store.scoreDate || scoreDateFromNow_();
      var names = classNames(store);
      var classes = names.map(function (cn) {
        var room = ensureClass(store, cn);
        var days = ((store.daily || {})[cn] || []).slice();
        var live = makeDayRecord_(room, active, true);
        if (!days.some(function (item) { return item.date === active; })) days.push(live);
        days.sort(function (a, b) {
          return String(a.date).localeCompare(String(b.date));
        });
        var rawBook = (store.grades && store.grades[cn]) || {};
        return {
          className: cn,
          students: (room.students || []).map(function (s) {
            return {
              className: cn,
              seatNo: s.seatNo,
              name: s.name,
              score: Number(s.score) || 0
            };
          }),
          days: clone(days),
          gradebook: {
            yellow: clone(rawBook.yellow || rawBook.quizzes || []),
            morning: clone(rawBook.morning || []),
            exams: clone(rawBook.exams || []),
            labs: clone(rawBook.labs || []),
            practicals: clone(rawBook.practicals || []),
            homeworks: clone(rawBook.homeworks || []),
            conduct: clone(activeConduct_(store, cn)),
            rules: Object.assign({}, defaultGradeRules_(), rawBook.rules || {})
          }
        };
      });
      return wrap({ ok: true, classNames: names, classes: classes });
    },
    getConductRules: function () {
      var store = loadStore();
      return wrap({ ok: true, conductRules: normalizeConductRules_(store.conductRules) });
    },
    saveConductRules: function (body) {
      var store = loadStore();
      var items = (body && body.items) || [];
      if (!items.length) throw new Error('至少要有一項規範');
      store.conductRules = normalizeConductRules_({ items: items, updatedAt: nowIso() });
      saveStore(store);
      return wrap({ ok: true, conductRules: store.conductRules });
    },
    /** 記一筆違反規範；回傳這週同一項第幾次（累犯提醒用）與今天這位學生的紀錄。 */
    addConduct: function (body) {
      body = body || {};
      var store = loadStore();
      var cn = String(body.className || '').trim();
      var seat = String(body.seatNo || '').trim();
      if (!cn || !seat) throw new Error('缺少班級或座號');
      var rule = normalizeConductRules_(store.conductRules).items.filter(function (r) { return r.id === body.ruleId; })[0];
      if (!rule) throw new Error('找不到這項規範，請到設定重新整理規範清單');
      var date = store.scoreDate || scoreDateFromNow_();
      var at = nowIso();
      var rec = normalizeConductRecord_({
        id: 'cd' + Date.now() + Math.floor(Math.random() * 1000),
        className: cn, seatNo: seat, ruleId: rule.id, name: rule.name, points: rule.points,
        date: date, at: at, updatedAt: at
      }, cn);
      store.conduct = normalizeConduct_(store.conduct);
      store.conduct[cn] = (store.conduct[cn] || []).concat([rec]);
      // 和加扣分一樣先暫存在這台，按「立即同步」或換機前才上傳
      saveStore(store, { cloud: false });
      var monday = mondayKeyFromDate_(new Date(date + 'T12:00:00'));
      var mine = activeConduct_(store, cn).filter(function (r) { return String(r.seatNo) === seat; });
      return wrap({
        ok: true,
        record: clone(rec),
        weekCount: mine.filter(function (r) { return r.ruleId === rule.id && r.date >= monday && r.date <= date; }).length,
        conductToday: clone(activeConduct_(store, cn).filter(function (r) { return r.date === date; }))
      });
    },
    deleteConduct: function (body) {
      body = body || {};
      var store = loadStore();
      var cn = String(body.className || '').trim();
      var id = String(body.id || '').trim();
      store.conduct = normalizeConduct_(store.conduct);
      var hit = false;
      store.conduct[cn] = (store.conduct[cn] || []).map(function (r) {
        if (r.id !== id) return r;
        hit = true;
        return Object.assign({}, r, { deleted: true, updatedAt: nowIso() });
      });
      if (!hit) throw new Error('找不到這筆紀錄');
      saveStore(store);
      return wrap({ ok: true, conduct: clone(activeConduct_(store, cn)) });
    },
    listConduct: function (className) {
      var store = loadStore();
      var cn = String(className || '').trim();
      return wrap({ ok: true, className: cn, conduct: clone(activeConduct_(store, cn)) });
    },
    listGroupDeductions: function (className) {
      var store = loadStore();
      className = String(className || '').trim();
      var room = className ? ensureClass(store, className) : null;
      var bySeat = {};
      if (room) {
        (room.students || []).forEach(function (s) {
          bySeat[String(s.seatNo)] = s;
        });
      }
      var rows = [];
      (store.history || []).forEach(function (item) {
        if (!item || item.undone) return;
        if (className && item.className !== className) return;
        if (item.type !== '小組扣分') return;
        var delta = Number(item.delta) || 0;
        if (delta >= 0) return;
        var causeSeatNo = '';
        var causeName = '';
        if (item.causeSeatNo != null && String(item.causeSeatNo) !== '') {
          causeSeatNo = String(item.causeSeatNo);
          causeName = String(item.causeName || '');
        } else if (item.causeSeatNo === '') {
          causeSeatNo = '';
          causeName = '';
        } else {
          causeSeatNo = String(item.seatNo || '');
          causeName = '';
        }
        if (causeSeatNo && !causeName && bySeat[causeSeatNo]) {
          causeName = bySeat[causeSeatNo].name;
        }
        rows.push({
          time: item.time,
          className: item.className,
          groupId: String(item.groupId || ''),
          groupName: item.name || (item.groupId ? ('第' + item.groupId + '組') : '小組'),
          delta: delta,
          causeSeatNo: causeSeatNo,
          causeName: causeName,
          members: item.detail || ''
        });
      });
      rows.reverse();
      return wrap({ ok: true, rows: rows });
    },
    saveRecords: function (body) {
      var store = loadStore();
      var incoming = (body && body.rows) || [];
      var mode = (body && body.mode) || 'all';
      var targetClass = String((body && body.className) || '').trim();
      var grouped = {};
      incoming.forEach(function (raw) {
        var className = String(raw.className || '').trim();
        var seatNo = String(raw.seatNo || '').trim();
        var name = String(raw.name || '').trim();
        if (!className || !seatNo || !name) return;
        if (mode === 'class' && targetClass && className !== targetClass) return;
        if (!grouped[className]) grouped[className] = [];
        grouped[className].push({
          seatNo: seatNo,
          name: name,
          score: isFinite(Number(raw.score)) ? Number(raw.score) : 0
        });
      });
      var names = Object.keys(grouped);
      if (mode === 'class') {
        if (!targetClass) throw new Error('缺少班級名稱');
        if (!grouped[targetClass] || !grouped[targetClass].length) {
          throw new Error('這個班請至少保留一位學生');
        }
        names = [targetClass];
      } else if (!names.length) {
        throw new Error('請至少保留一位學生');
      }

      names.forEach(function (cn) {
        var room = ensureClass(store, cn);
        var pos = {};
        room.students.forEach(function (s) {
          pos[String(s.seatNo)] = {
            row: s.row,
            col: s.col,
            note: s.note || '',
            gender: normalizeStudentGender_(s.gender)
          };
        });
        room.students = grouped[cn].map(function (s) {
          var old = pos[s.seatNo] || {};
          return {
            seatNo: s.seatNo,
            name: s.name,
            score: s.score,
            row: old.row == null ? null : old.row,
            col: old.col == null ? null : old.col,
            note: old.note || '',
            gender: old.gender || ''
          };
        });
        persistRoom(store, room, true);
      });

      if (mode === 'all') {
        Object.keys(store.classes).forEach(function (cn) {
          if (!grouped[cn]) delete store.classes[cn];
        });
        saveStore(store);
      }

      var stay = targetClass && store.classes[targetClass] ? targetClass : names[0];
      return wrap(payload(store, stay));
    },
    listDaily: function (className) {
      var store = loadStore();
      className = String(className || '').trim();
      var room = ensureClass(store, className);
      var active = store.scoreDate || scoreDateFromNow_();
      var days = ((store.daily || {})[className] || []).slice();
      var live = makeDayRecord_(room, active, true);
      live.count = room.students.length;
      var hasActive = days.some(function (item) { return item.date === active; });
      if (!hasActive) days.push(live);
      days.sort(function (a, b) {
        return String(b.date).localeCompare(String(a.date));
      });
      return wrap(withRoll_({
        ok: true,
        className: className,
        activeDate: active,
        today: live,
        days: days
      }, store));
    },
    settleToday: function (className) {
      var store = loadStore();
      className = String(className || '').trim();
      if (!className) throw new Error('缺少班級名稱');
      return wrap(withRoll_(payload(store, className), store));
    },
    getClassStats: function (className) {
      var store = loadStore();
      className = String(className || '').trim();
      var room = ensureClass(store, className);
      var active = store.scoreDate || scoreDateFromNow_();
      var days = ((store.daily || {})[className] || []).slice().sort(function (a, b) {
        return String(a.date).localeCompare(String(b.date));
      });

      function seatKey_(seatNo) {
        var raw = String(seatNo == null ? '' : seatNo).trim();
        var digits = raw.replace(/\D/g, '');
        if (digits) return String(parseInt(digits, 10));
        return raw;
      }

      var totals = {};
      function ensureTotal_(seatNo, name) {
        var key = seatKey_(seatNo);
        if (!key) return null;
        if (!totals[key]) {
          totals[key] = {
            seatNo: seatNo,
            name: name || '',
            settledTotal: 0,
            todayScore: 0,
            daysScored: 0
          };
        } else if (name) {
          totals[key].name = name;
          totals[key].seatNo = seatNo || totals[key].seatNo;
        }
        return totals[key];
      }

      room.students.forEach(function (s) {
        var item = ensureTotal_(s.seatNo, s.name);
        if (item) item.todayScore = Number(s.score) || 0;
      });
      days.forEach(function (day) {
        if (!day || String(day.date) === String(active)) return;
        (day.students || []).forEach(function (s) {
          var item = ensureTotal_(s.seatNo, s.name);
          if (!item) return;
          item.settledTotal += Number(s.score) || 0;
          if (Number(s.score)) item.daysScored += 1;
        });
      });
      var students = Object.keys(totals).map(function (key) {
        var item = totals[key];
        item.grand = item.settledTotal + item.todayScore;
        return item;
      }).sort(function (a, b) {
        return b.grand - a.grand;
      });
      var today = summarizeStudents_(room.students);
      today.date = active;
      var settledTotal = days.reduce(function (sum, day) {
        if (!day || String(day.date) === String(active)) return sum;
        return sum + (Number(day.total) || 0);
      }, 0);
      var recentDays = days.filter(function (day) {
        return day && String(day.date) !== String(active);
      }).slice(-7).reverse();
      return wrap(withRoll_({
        ok: true,
        className: className,
        activeDate: active,
        today: today,
        settledDays: days.filter(function (day) {
          return day && String(day.date) !== String(active);
        }).length,
        settledTotal: settledTotal,
        grandTotal: settledTotal + today.total,
        studentCount: room.students.length,
        recentDays: recentDays,
        students: students
      }, store));
    },
    getClassroomSources: function () {
      var store = loadStore();
      return wrap({ ok: true, classroomSources: normalizeClassroomSources_(store.classroomSources) });
    },
    saveClassroomSources: function (body) {
      var store = loadStore();
      store.classroomSources = normalizeClassroomSources_({ urls: (body && body.urls) || {}, updatedAt: nowIso() });
      saveStore(store);
      var result = { ok: true, classroomSources: store.classroomSources };
      if (!cloudOn() || !hydrated) return wrap(result);
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        result.synced = true;
        return result;
      }).catch(function (err) {
        result.synced = false;
        result.cloudError = err && err.message ? err.message : '雲端同步失敗';
        return result;
      });
    },
    readClassroomHandouts: function (url) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端，無法讀取 Classroom 成績表'));
      return CloudStore.readClassroomHandouts(url);
    },
    listClassroomTopics: function (body) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端，無法讀 Classroom'));
      return CloudStore.classroomWork('listClassroomTopics', body);
    },
    createClassroomWork: function (body) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端，無法建立 Classroom 作業'));
      return CloudStore.classroomWork('createClassroomWork', body);
    },
    /** 分數寫成 Classroom 草稿（只限網站建立的作業）。 */
    writeClassroomGrades: function (body) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端，無法寫入 Classroom'));
      return CloudStore.classroomWork('writeClassroomGrades', body);
    },
    /**
     * 紙本繳交日（老師看 Classroom 留言後填）：記成已繳交＋繳交日＋紙本；清空日期就改回
     * Classroom 的狀態（有按繳交＝已繳交未評，沒有＝未繳交）。已有的分數保留。
     */
    setHandoutPaper: function (body) {
      body = body || {};
      var store = loadStore();
      var cn = String(body.className || '').trim();
      var title = String(body.title || '').trim();
      var date = String(body.date || '').trim();
      if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期格式不對');
      var room = cn && store.classes && store.classes[cn];
      if (!room) throw new Error('網站上找不到班級 ' + cn);
      var book = ensureGrades_(store, cn);
      var hit = book.homeworks.filter(function (h) { return h && String(h.title || '').trim() === title; })[0];
      if (!hit) throw new Error('網站上找不到作業「' + title + '」');
      var aliases = seatAliasKeys_(body.seat);
      var stu = (room.students || []).filter(function (s) {
        return seatAliasKeys_(s.seatNo).some(function (k) { return aliases.indexOf(k) >= 0; });
      })[0];
      if (!stu) throw new Error('名單沒有 ' + body.seat + ' 號');
      hit.records = hit.records || {};
      var key = Object.keys(hit.records).filter(function (k) { return aliases.indexOf(k) >= 0; })[0] || String(stu.seatNo);
      var prev = hit.records[key] || {};
      var score = typeof prev.score === 'number' && isFinite(prev.score) ? prev.score : null;
      var rec;
      if (date) {
        rec = { status: 'submitted', submittedAt: date, paper: true };
      } else {
        rec = { status: body.turned || score != null ? 'submitted' : 'missing' };
      }
      if (score != null && rec.status === 'submitted') rec.score = score;
      hit.records[key] = rec;
      // 老師在網站改的：舊分頁存檔時不會被雲端較舊的 Classroom 紀錄蓋掉
      hit.classroomAt = nowIso();
      book.homeworks = normalizeHomeworkColumns_(book.homeworks);
      saveStore(store);
      return gradebookResult_(cn, book);
    },
    /** 學習講義自動更新（工作天早上 7 點）：查狀態、開關、現在試跑一次。 */
    getHandoutAuto: function () {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端'));
      return CloudStore.classroomWork('getHandoutAuto', {});
    },
    setHandoutAuto: function (on) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端'));
      return CloudStore.classroomWork('setHandoutAuto', { on: !!on });
    },
    runHandoutAuto: function () {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端'));
      return CloudStore.classroomWork('runHandoutAuto', {});
    },
    /** 工作天早上 7 點自動 AI 檢查最近的學習講義：開關、現在排一次。 */
    /** 老師勾了「不更新」的學習講義標題（Classroom 更新與自動 AI 檢查都略過）。 */
    setHandoutSkip: function (titles) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端'));
      return CloudStore.classroomWork('setHandoutSkip', { titles: titles || [] });
    },
    setAiAuto: function (on) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端'));
      return CloudStore.classroomWork('setAiAuto', { on: !!on });
    },
    runAiAuto: function () {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端'));
      return CloudStore.classroomWork('runAiAuto', {});
    },
    /** 學生大頭照只在教師名單頁讀寫，不進整包資料，座位表不會載入。 */
    getStudentPhotos: function (className) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端，無法讀學生照片'));
      return CloudStore.request('getStudentPhotos', { className: className }).then(function (data) {
        if (!data || data.ok === false || data.error) throw new Error((data && data.error) || '讀不到學生照片');
        return data;
      });
    },
    saveStudentPhotos: function (body) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端，無法存學生照片'));
      body = body || {};
      return CloudStore.request('saveStudentPhotos', {
        className: body.className,
        photos: body.photos || []
      }).then(function (data) {
        if (!data || data.ok === false || data.error) throw new Error((data && data.error) || '學生照片沒有存成功');
        return data;
      });
    },
    recognizeStudentPhotos: function (body) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端，無法辨識學生照片'));
      body = body || {};
      return CloudStore.request('recognizeStudentPhotos', {
        className: body.className,
        image: body.image,
        students: body.students || []
      }).then(function (data) {
        if (!data || data.ok === false || data.error) throw new Error((data && data.error) || '無法辨識照片裡的學生');
        return data;
      });
    },
    startHandoutCheck: function (body) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端，無法使用 AI 檢查'));
      return CloudStore.handoutCheck('startHandoutCheck', body);
    },
    getHandoutCheck: function (body) {
      if (!cloudOn()) return Promise.reject(new Error('尚未連上雲端，無法使用 AI 檢查'));
      return CloudStore.handoutCheck('getHandoutCheck', body);
    },
    readClassroomCourse: function (className) {
      if (!cloudOn()) return Promise.reject(new Error('CLASSROOM_SERVICE_OFF：尚未連上雲端'));
      return CloudStore.readClassroomCourse(className);
    },
    /**
     * 學習講義寫進作業欄（僅「從 Classroom 更新」／自動更新）：同名欄更新、沒有就新增。
     * 分數＝已繳交＋分數；'submitted'＝已繳交未打分；空白＝未繳交。整欄空白先跳過。
     * 與 Code.gs applyHandoutColumns_ 規則成對，改一邊要改另一邊。AI 檢查不走這條路。
     */
    importClassroomHandouts: function (body) {
      body = body || {};
      var store = loadStore();
      var cn = String(body.className || '').trim();
      var room = cn && store.classes && store.classes[cn];
      if (!room) throw new Error('網站上找不到班級 ' + cn);
      var seatOf = {};
      (room.students || []).forEach(function (s) {
        seatAliasKeys_(s.seatNo).forEach(function (k) { seatOf[k] = String(s.seatNo); });
      });
      var book = ensureGrades_(store, cn);
      var report = {
        ok: true, className: cn, created: 0, updated: 0,
        submitted: 0, pending: 0, missing: 0, kept: 0, blankColumns: [], unknownSeats: []
      };
      (body.columns || []).forEach(function (col) {
        var title = String((col && col.title) || '').trim().slice(0, 80);
        if (!title) return;
        var hasAny = Object.keys(col.scores || {}).some(function (key) {
          var v = col.scores[key];
          return (typeof v === 'number' && isFinite(v)) || v === 'submitted';
        });
        // 整欄空白多半是還沒批改：先跳過，不建立也不改既有紀錄
        if (!hasAny) {
          report.blankColumns.push(title);
          return;
        }
        var hit = book.homeworks.filter(function (h) { return h && String(h.title || '').trim() === title; })[0];
        if (hit) report.updated += 1; else report.created += 1;
        if (!body.dryRun) {
          var due = /^\d{4}-\d{2}-\d{2}$/.test(String(col.dueDate || '')) ? String(col.dueDate) : '';
          if (!hit) {
            hit = {
              id: 'h' + Date.now() + Math.floor(Math.random() * 100000),
              title: title,
              date: due || todayKey_(),
              dueDate: due || todayKey_(),
              max: clampInt(col.max || 100, 1, 200, 100),
              records: {}
            };
            book.homeworks.push(hit);
          } else {
            if (due) hit.dueDate = due;
            hit.max = clampInt(col.max || hit.max || 100, 1, 200, 100);
            hit.records = hit.records || {};
          }
        }
        Object.keys(col.scores || {}).forEach(function (key) {
          var seat = seatOf[String(key)];
          if (!seat) {
            var label = cn + ' ' + key + ' 號';
            if (report.unknownSeats.indexOf(label) < 0) report.unknownSeats.push(label);
            return;
          }
          var v = col.scores[key];
          var rec;
          var prev = hit && hit.records && hit.records[seat];
          var paper = prev && prev.paper && prev.status === 'submitted' ? prev : null;
          if (typeof v === 'number' && isFinite(v)) {
            rec = { status: 'submitted', score: v };
            if (paper) {
              rec.paper = true;
              rec.submittedAt = paper.submittedAt;
            }
            report.submitted += 1;
          } else if (v === 'submitted') {
            // Classroom 還沒打分數時，保留網站已有的分數（例如 AI 檢查依繳交日期給的分）
            if (prev && prev.status === 'submitted' && typeof prev.score === 'number' && isFinite(prev.score)) {
              rec = prev;
              report.submitted += 1;
              report.kept += 1;
            } else {
              rec = paper || { status: 'submitted' };
              report.pending += 1;
            }
          } else if (paper) {
            // 交紙本（老師填了紙本繳交日）：Classroom 沒繳交紀錄也不算未繳
            rec = paper;
            report.submitted += 1;
            report.kept += 1;
          } else {
            rec = { status: 'missing' };
            report.missing += 1;
          }
          if (!body.dryRun) hit.records[seat] = rec;
        });
        if (!body.dryRun) hit.classroomAt = nowIso();
      });
      if (body.dryRun) return wrap(report);
      book.homeworks = normalizeHomeworkColumns_(book.homeworks);
      saveStore(store);
      // background：先寫進網站就回來，雲端在背景同步（不用等整包上傳）
      if (!cloudOn() || !hydrated || body.background) return wrap(report);
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        report.synced = true;
        return report;
      }).catch(function (err) {
        report.synced = false;
        report.cloudError = err && err.message ? err.message : '雲端同步失敗';
        return report;
      });
    },
    getGradebook: function (className) {
      var store = loadStore();
      className = String(className || '').trim();
      var book = ensureGrades_(store, className);
      return gradebookResult_(className, book);
    },
    /**
     * 網站在 Classroom 建立作業後，馬上在那幾班建同名作業欄（已有同名欄就不動），
     * AI 檢查選單立刻看得到；之後 Classroom 更新會以標題對到同一欄。
     */
    ensureHomeworkColumns: function (body) {
      body = body || {};
      var store = loadStore();
      var title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!title) throw new Error('缺少作業標題');
      var due = /^\d{4}-\d{2}-\d{2}$/.test(String(body.dueDate || '')) ? String(body.dueDate) : todayKey_();
      var max = clampInt(body.max || 100, 1, 200, 100);
      var sharedId = 'h' + Date.now() + Math.floor(Math.random() * 100000);
      var added = [];
      (body.classNames || []).forEach(function (cn) {
        cn = String(cn || '').trim();
        if (!cn || !store.classes || !store.classes[cn]) return;
        var book = ensureGrades_(store, cn);
        var exists = book.homeworks.some(function (h) { return h && String(h.title || '').trim() === title; });
        if (exists) return;
        book.homeworks.push({ id: sharedId, title: title, date: due, dueDate: due, max: max, records: {} });
        book.homeworks = normalizeHomeworkColumns_(book.homeworks);
        added.push(cn);
      });
      if (added.length) saveStore(store);
      return wrap({ ok: true, title: title, added: added });
    },
    addGradeColumn: function (body) {
      var store = loadStore();
      var className = String((body && body.className) || '').trim();
      var type = String((body && body.type) || 'yellow');
      if (!GRADE_LISTS_[type]) type = 'yellow';
      if (!className) throw new Error('缺少班級名稱');
      var meta = GRADE_LISTS_[type];
      var title = String((body && body.title) || meta.title).trim() || meta.title;
      var date = String((body && body.date) || todayKey_());
      var max = clampInt((body && body.max) || 100, 1, 200, 100);
      var dueDate = String((body && body.dueDate) || date);
      var sharedId = 'g' + Date.now() + Math.floor(Math.random() * 1000);
      var targets = classNames(store).filter(function (cn) {
        return cn && cn.indexOf('範例') < 0;
      });
      if (targets.indexOf(className) < 0) targets.push(className);
      targets.forEach(function (cn) {
        var book = ensureGrades_(store, cn);
        var list = type === 'homework' ? book.homeworks : book[meta.key];
        var exists = (list || []).some(function (col) { return col && col.id === sharedId; });
        if (exists) return;
        var item = {
          id: sharedId,
          title: title,
          date: date,
          max: max
        };
        if (type === 'homework') {
          item.dueDate = dueDate;
          item.records = {};
          book.homeworks.push(item);
        } else {
          item.scores = {};
          book[meta.key].push(item);
        }
      });
      saveStore(store);
      return gradebookResult_(className, ensureGrades_(store, className)).then(function (data) {
        data.sharedId = sharedId;
        data.sharedClasses = targets;
        data.sharedCount = targets.length;
        return data;
      });
    },
    /**
     * 刪除成績欄（全校各班同 id）。記進 removedCols，前後端合併都會排除，雲端舊資料不會再把它補回來。
     * dryRun 只回報會刪幾班、幾筆分數，給確認視窗用。
     */
    deleteGradeColumn: function (body) {
      var store = loadStore();
      var className = String((body && body.className) || '').trim();
      var type = String((body && body.type) || 'yellow');
      if (!GRADE_LISTS_[type]) type = 'yellow';
      var id = String((body && body.id) || '');
      if (!id) throw new Error('缺少欄位');
      var key = GRADE_LISTS_[type].key;
      var targets = classNames(store).filter(function (cn) {
        return cn && cn.indexOf('範例') < 0;
      });
      if (className && targets.indexOf(className) < 0) targets.push(className);
      var removed = 0;
      var scoreCount = 0;
      var title = '';
      targets.forEach(function (cn) {
        var book = ensureGrades_(store, cn);
        var hit = (book[key] || []).filter(function (item) { return item && String(item.id) === id; })[0];
        if (!hit) return;
        removed += 1;
        title = title || String(hit.title || '');
        scoreCount += type === 'homework'
          ? Object.keys(hit.records || {}).filter(function (s) { return hit.records[s] && hit.records[s].status; }).length
          : countScoreMap_(hit.scores);
      });
      if (body && body.dryRun) {
        return wrap({ ok: true, title: title, classCount: removed, scoreCount: scoreCount });
      }
      var at = nowIso();
      // 作業欄記下標題（時間｜標題），Classroom 自動更新才不會把刪掉的講義再建回來
      var mark = type === 'homework' && title ? at + '｜' + title.slice(0, 80) : at;
      targets.forEach(function (cn) {
        var book = ensureGrades_(store, cn);
        book.removedCols[id] = mark;
        applyRemovedCols_(book);
      });
      saveStore(store);
      var result = null;
      return gradebookResult_(className || targets[0] || '', ensureGrades_(store, className || targets[0] || '範例班')).then(function (data) {
        result = data;
        result.sharedCount = removed;
        if (!cloudOn() || !hydrated) return result;
        clearTimeout(saveTimer);
        saveTimer = null;
        return pushCloud_(memStore).then(function () {
          result.synced = true;
          return result;
        }).catch(function (err) {
          result.synced = false;
          result.cloudError = err && err.message ? err.message : '雲端同步失敗';
          return result;
        });
      });
    },
    /** 成績欄「暫不計算」：全校各班同 id 一起切換，平均與總分都不算這欄。 */
    setGradeColumnExcluded: function (body) {
      var store = loadStore();
      var className = String((body && body.className) || '').trim();
      var type = String((body && body.type) || 'yellow');
      if (!GRADE_LISTS_[type]) type = 'yellow';
      var id = String((body && body.id) || '');
      if (!id) throw new Error('缺少欄位');
      var key = GRADE_LISTS_[type].key;
      var excluded = !!(body && body.excluded);
      var changed = 0;
      classNames(store).forEach(function (cn) {
        var book = ensureGrades_(store, cn);
        (book[key] || []).forEach(function (col) {
          if (col && String(col.id) === id) {
            col.excluded = excluded;
            changed += 1;
          }
        });
      });
      saveStore(store);
      var result = null;
      return gradebookResult_(className, ensureGrades_(store, className || '範例班')).then(function (data) {
        result = data;
        result.sharedCount = changed;
        if (!cloudOn() || !hydrated) return result;
        clearTimeout(saveTimer);
        saveTimer = null;
        return pushCloud_(memStore).then(function () {
          result.synced = true;
          return result;
        }).catch(function (err) {
          result.synced = false;
          result.cloudError = err && err.message ? err.message : '雲端同步失敗';
          return result;
        });
      });
    },
    /** 某份作業的缺交「座位表不顯示」：只改這個班的作業欄，不影響成績與教師缺交清單。 */
    setHomeworkMissingHidden: function (body) {
      var store = loadStore();
      var className = String((body && body.className) || '').trim();
      var id = String((body && body.id) || '').replace(/^gb-/, '');
      if (!className || !id) throw new Error('缺少班級或作業');
      var hidden = !!(body && body.hidden);
      var book = ensureGrades_(store, className);
      var hit = null;
      (book.homeworks || []).forEach(function (col) {
        if (col && String(col.id) === id) hit = col;
      });
      if (!hit) throw new Error('找不到這份作業');
      if (hidden) hit.hideMissing = true;
      else delete hit.hideMissing;
      saveStore(store);
      var result = null;
      return gradebookResult_(className, book).then(function (data) {
        result = data;
        if (!cloudOn() || !hydrated) return result;
        clearTimeout(saveTimer);
        saveTimer = null;
        return pushCloud_(memStore).then(function () {
          result.synced = true;
          return result;
        }).catch(function (err) {
          result.synced = false;
          result.cloudError = err && err.message ? err.message : '雲端同步失敗';
          return result;
        });
      });
    },
    saveGradebook: function (body) {
      var store = loadStore();
      var className = String((body && body.className) || '').trim();
      if (!className) throw new Error('缺少班級名稱');
      var book = ensureGrades_(store, className);
      if (body.rules) {
        book.rules = {
          termUsualWeight: clampInt(body.rules.termUsualWeight, 0, 100, 60),
          termExamWeight: clampInt(body.rules.termExamWeight, 0, 100, 40),
          classBonusMax: clampInt(body.rules.classBonusMax, 0, 30, 10),
          holidays: normalizeHolidayList_(body.rules.holidays)
        };
      }
      if (body.yellow) book.yellow = replaceGradeListIfSafe_(body.yellow, book.yellow);
      if (body.morning) book.morning = replaceGradeListIfSafe_(body.morning, book.morning);
      if (body.exams) book.exams = replaceGradeListIfSafe_(body.exams, book.exams);
      if (body.labs) book.labs = replaceGradeListIfSafe_(body.labs, book.labs);
      if (body.practicals) book.practicals = replaceGradeListIfSafe_(body.practicals, book.practicals);
      if (body.homeworks) book.homeworks = replaceHomeworkListIfSafe_(body.homeworks, book.homeworks);
      applyRemovedCols_(book);
      saveStore(store);
      return gradebookResult_(className, book);
    },
    importReadCardScores: function (body) {
      body = body || {};
      var type = GRADE_LISTS_[body.type] && body.type !== 'homework' ? body.type : 'exam';
      var key = GRADE_LISTS_[type].key;
      var title = String(body.title || '').trim();
      if (!title) throw new Error('缺少成績欄名稱');
      var store = loadStore();
      var names = classNames(store).filter(function (cn) { return cn && cn.indexOf('範例') < 0; });
      var report = { ok: true, type: type, title: title, classes: [], unmatchedClasses: [], missingSeats: [], nameMismatch: [], written: 0 };
      var plan = [];
      (body.groups || []).forEach(function (group) {
        var cn = matchReadCardClass_(names, group && group.classCode);
        if (!cn) {
          report.unmatchedClasses.push(String((group && group.classCode) || ''));
          return;
        }
        var students = (store.classes[cn] && store.classes[cn].students) || [];
        var entries = [];
        (group.rows || []).forEach(function (row) {
          var aliases = seatAliasKeys_(row && row.seatNo);
          var stu = students.filter(function (s) { return aliases.indexOf(String(s.seatNo)) >= 0; })[0];
          if (!stu) {
            report.missingSeats.push(cn + ' ' + String(row && row.seatNo) + ' 號');
            return;
          }
          var fileName = String((row && row.name) || '').replace(/\s+/g, '');
          var rosterName = String(stu.name || '').replace(/\s+/g, '');
          if (fileName && rosterName && fileName !== rosterName) report.nameMismatch.push(cn + ' ' + stu.seatNo + ' 號');
          var score = row.score === 'leave' ? 'leave' : Number(row.score);
          if (score !== 'leave' && !isFinite(score)) return;
          entries.push({ seatNo: String(stu.seatNo), score: score });
        });
        plan.push({ className: cn, entries: entries });
        report.classes.push({ className: cn, count: entries.length });
      });
      if (body.dryRun) return wrap(report);
      if (!plan.length) throw new Error('檔案裡的班級對不到網頁上的班級');
      var date = String(body.date || todayKey_());
      var max = clampInt(body.max || 100, 1, 200, 100);
      var sharedId = '';
      names.forEach(function (cn) {
        if (sharedId) return;
        var hit = (ensureGrades_(store, cn)[key] || []).filter(function (col) { return col && String(col.title || '') === title; })[0];
        if (hit && hit.id) sharedId = String(hit.id);
      });
      if (!sharedId) sharedId = 'g' + Date.now() + Math.floor(Math.random() * 1000);
      function columnFor(cn) {
        var list = ensureGrades_(store, cn)[key];
        var col = list.filter(function (c) { return c && String(c.id) === sharedId; })[0] ||
          list.filter(function (c) { return c && String(c.title || '') === title; })[0];
        if (!col) {
          col = { id: sharedId, title: title, date: date, max: max, scores: {} };
          list.push(col);
        }
        if (!col.scores) col.scores = {};
        return col;
      }
      names.forEach(columnFor);
      plan.forEach(function (item) {
        var col = columnFor(item.className);
        item.entries.forEach(function (entry) {
          seatAliasKeys_(entry.seatNo).forEach(function (k) { delete col.scores[k]; });
          col.scores[entry.seatNo] = entry.score;
          report.written += 1;
        });
      });
      saveStore(store);
      return wrap(report);
    },
    getLessonLog: function () {
      var store = loadStore();
      return wrap({
        ok: true,
        lessonLog: store.lessonLog || emptyLessonLog_(),
        classNames: classNames(store)
      });
    },
    saveLessonEvent: function (body) {
      var store = loadStore();
      var className = String((body && body.className) || '').trim();
      if (!className) throw new Error('請先選班級');
      var item = normalizeLessonEvent_(body || {}, className);
      item.deleted = false;
      if (!item.date) throw new Error('請選日期');
      if (!item.period) throw new Error('請選節次');
      item.className = className;
      item.updatedAt = nowIso();
      if (!item.createdAt) item.createdAt = item.updatedAt;
      var pack = ensureLessonClass_(store, className);
      pack.events = normalizeLessonEvents_(pack.events, className);
      var found = false;
      pack.events = pack.events.map(function (old) {
        if (old.id !== item.id) return old;
        found = true;
        return item;
      });
      if (!found) pack.events.push(item);
      pack.events = normalizeLessonEvents_(pack.events, className);
      pack.updatedAt = nowIso();
      store.lessonLog = normalizeLessonLog_(store.lessonLog);
      saveStore(store);
      var result = { ok: true, lessonLog: store.lessonLog, className: className, item: item };
      if (!cloudOn() || !hydrated) return wrap(result);
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        result.lessonLog = memStore.lessonLog || result.lessonLog;
        result.synced = true;
        return result;
      }).catch(function (err) {
        result.synced = false;
        result.cloudError = err && err.message ? err.message : '雲端同步失敗';
        return result;
      });
    },
    deleteLessonEvent: function (body) {
      var store = loadStore();
      var className = String((body && body.className) || '').trim();
      var id = String((body && body.id) || '').trim();
      if (!className || !id) throw new Error('缺少要刪的考試／實驗');
      var pack = ensureLessonClass_(store, className);
      pack.events = normalizeLessonEvents_(pack.events, className).map(function (item) {
        if (item.id !== id) return item;
        return Object.assign({}, item, { deleted: true, updatedAt: nowIso() });
      });
      pack.updatedAt = nowIso();
      store.lessonLog = normalizeLessonLog_(store.lessonLog);
      saveStore(store);
      var result = { ok: true, lessonLog: store.lessonLog, className: className };
      if (!cloudOn() || !hydrated) return wrap(result);
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        result.lessonLog = memStore.lessonLog || result.lessonLog;
        result.synced = true;
        return result;
      }).catch(function (err) {
        result.synced = false;
        result.cloudError = err && err.message ? err.message : '雲端同步失敗';
        return result;
      });
    },
    getScheduleChanges: function () {
      var store = loadStore();
      return wrap({
        ok: true,
        scheduleChanges: activeScheduleChanges_(store.scheduleChanges),
        substitutes: activeSubstitutes_(store.substitutes),
        weekStart: mondayKeyFromDate_(new Date())
      });
    },
    saveSubstitute: function (body) {
      var store = loadStore();
      var item = normalizeSubstitute_(body || {});
      item.deleted = false;
      if (!item.kind) throw new Error('請選代課種類');
      if (!item.date) throw new Error('請選日期');
      if (!item.period) throw new Error(item.kind === 'off' ? '請至少勾一節' : '請選節次');
      if (item.kind !== 'off' && !item.className) throw new Error('請填班級');
      item.updatedAt = nowIso();
      store.substitutes = normalizeSubstitutes_(store.substitutes);
      var found = false;
      store.substitutes = store.substitutes.map(function (old) {
        if (old.id !== item.id) return old;
        found = true;
        if (body && !body.createdAt) item.createdAt = old.createdAt || item.createdAt;
        return item;
      });
      if (!found) store.substitutes.unshift(item);
      store.substitutes = normalizeSubstitutes_(store.substitutes);
      saveStore(store);
      var result = { ok: true, substitutes: activeSubstitutes_(store.substitutes), item: item };
      if (!cloudOn() || !hydrated) return wrap(result);
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        result.substitutes = activeSubstitutes_(memStore.substitutes);
        result.synced = true;
        return result;
      }).catch(function (err) {
        result.synced = false;
        result.cloudError = err && err.message ? err.message : '雲端同步失敗';
        return result;
      });
    },
    deleteSubstitute: function (body) {
      var store = loadStore();
      var id = String((body && body.id) || '').trim();
      if (!id) throw new Error('缺少要刪的代課');
      store.substitutes = normalizeSubstitutes_(store.substitutes);
      var found = false;
      store.substitutes = store.substitutes.map(function (item) {
        if (item.id !== id) return item;
        found = true;
        return Object.assign({}, item, { deleted: true, updatedAt: nowIso() });
      });
      if (!found) {
        store.substitutes.unshift(normalizeSubstitute_({ id: id, deleted: true, updatedAt: nowIso() }));
      }
      store.substitutes = normalizeSubstitutes_(store.substitutes);
      saveStore(store);
      var result = { ok: true, substitutes: activeSubstitutes_(store.substitutes) };
      if (!cloudOn() || !hydrated) return wrap(result);
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        result.substitutes = activeSubstitutes_(memStore.substitutes);
        result.synced = true;
        return result;
      }).catch(function (err) {
        result.synced = false;
        result.cloudError = err && err.message ? err.message : '雲端同步失敗';
        return result;
      });
    },
    saveScheduleChange: function (body) {
      var store = loadStore();
      var item = normalizeScheduleChange_(body || {});
      item.deleted = false;
      if (!item.className) throw new Error('請選班級');
      if (!item.fromPeriod || !item.toPeriod) throw new Error('請選原來與調到的節次');
      if (item.weekStart === item.toWeekStart &&
          item.fromDay === item.toDay &&
          item.fromPeriod === item.toPeriod) {
        throw new Error('原來與調到的節次不能相同');
      }
      item.updatedAt = nowIso();
      if (!item.createdAt) item.createdAt = item.updatedAt;
      store.scheduleChanges = normalizeScheduleChanges_(store.scheduleChanges);
      var found = false;
      store.scheduleChanges = store.scheduleChanges.map(function (old) {
        if (old.id !== item.id) return old;
        found = true;
        return item;
      });
      if (!found) store.scheduleChanges.unshift(item);
      store.scheduleChanges = normalizeScheduleChanges_(store.scheduleChanges);
      saveStore(store);
      var result = { ok: true, scheduleChanges: activeScheduleChanges_(store.scheduleChanges), item: item };
      if (!cloudOn() || !hydrated) return wrap(result);
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        result.scheduleChanges = activeScheduleChanges_(memStore.scheduleChanges);
        result.synced = true;
        return result;
      }).catch(function (err) {
        result.synced = false;
        result.cloudError = err && err.message ? err.message : '雲端同步失敗';
        return result;
      });
    },
    deleteScheduleChange: function (body) {
      var store = loadStore();
      var id = String((body && body.id) || '').trim();
      if (!id) throw new Error('缺少要刪的調課');
      store.scheduleChanges = normalizeScheduleChanges_(store.scheduleChanges);
      var found = false;
      store.scheduleChanges = store.scheduleChanges.map(function (item) {
        if (item.id !== id) return item;
        found = true;
        return Object.assign({}, item, { deleted: true, updatedAt: nowIso() });
      });
      if (!found) {
        store.scheduleChanges.unshift(normalizeScheduleChange_({
          id: id,
          className: '-',
          fromPeriod: '-',
          toPeriod: '--',
          weekStart: mondayKeyFromDate_(new Date()),
          deleted: true,
          updatedAt: nowIso()
        }));
      }
      store.scheduleChanges = normalizeScheduleChanges_(store.scheduleChanges);
      saveStore(store);
      var result = { ok: true, scheduleChanges: activeScheduleChanges_(store.scheduleChanges) };
      if (!cloudOn() || !hydrated) return wrap(result);
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        result.scheduleChanges = activeScheduleChanges_(memStore.scheduleChanges);
        result.synced = true;
        return result;
      }).catch(function (err) {
        result.synced = false;
        result.cloudError = err && err.message ? err.message : '雲端同步失敗';
        return result;
      });
    },
    getHwMissing: function (className) {
      var store = loadStore();
      var cn = String(className || '').trim();
      var map = derivedHwMissingMap_(store);
      return wrap({
        ok: true,
        hwMissing: map,
        items: cn ? (map[cn] || []) : [],
        className: cn,
        classNames: classNames(store)
      });
    },
    saveLessonProgress: function (body) {
      var store = loadStore();
      var className = String((body && body.className) || '').trim();
      if (!className) throw new Error('請先選班級');
      var progress = String((body && body.progress) || '').trim().slice(0, 80);
      if (!progress) throw new Error('請填目前進度，例如第 3 冊 Ch.2');
      var date = String((body && body.date) || todayKey_()).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) date = todayKey_();
      var note = String((body && body.note) || '').trim().slice(0, 200);
      var pack = ensureLessonClass_(store, className);
      pack.current = progress;
      pack.updatedAt = nowIso();
      var existing = pack.entries.filter(function (item) { return item.date === date; })[0];
      if (existing) {
        existing.progress = progress;
        existing.note = note;
      } else {
        pack.entries.unshift(normalizeLessonEntry_({
          date: date,
          progress: progress,
          note: note,
          createdAt: nowIso()
        }, className));
      }
      store.lessonLog = normalizeLessonLog_(store.lessonLog);
      saveStore(store);
      var result = {
        ok: true,
        lessonLog: store.lessonLog,
        className: className
      };
      if (!cloudOn() || !hydrated) return wrap(result);
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        result.lessonLog = memStore.lessonLog || result.lessonLog;
        result.synced = true;
        return result;
      }).catch(function (err) {
        result.synced = false;
        result.cloudError = err && err.message ? err.message : '雲端同步失敗';
        return result;
      });
    },
    deleteLessonEntry: function (body) {
      var store = loadStore();
      var className = String((body && body.className) || '').trim();
      var id = String((body && body.id) || '').trim();
      if (!className || !id) throw new Error('缺少要刪的紀錄');
      var pack = ensureLessonClass_(store, className);
      pack.entries = pack.entries.filter(function (item) { return item.id !== id; });
      store.lessonLog = normalizeLessonLog_(store.lessonLog);
      saveStore(store);
      var result = { ok: true, lessonLog: store.lessonLog, className: className };
      if (!cloudOn() || !hydrated) return wrap(result);
      clearTimeout(saveTimer);
      saveTimer = null;
      return pushCloud_(memStore).then(function () {
        result.lessonLog = memStore.lessonLog || result.lessonLog;
        result.synced = true;
        return result;
      }).catch(function (err) {
        result.synced = false;
        result.cloudError = err && err.message ? err.message : '雲端同步失敗';
        return result;
      });
    },
    exportJSON: function () {
      return JSON.stringify(loadStore());
    },
    importJSON: function (text) {
      var parsed = normalizeLoadedStore_(JSON.parse(text));
      if (!parsed) throw new Error('備份檔格式不正確');
      memStore = parsed;
      hydrated = true;
      saveStore(memStore);
      var self = this;
      return this.flushCloud().then(function () {
        return self.getBootstrapData();
      });
    },
    exportCSV: function (className) {
      var store = loadStore();
      var room = ensureClass(store, className);
      var lines = ['班級,座號,姓名,分數'];
      room.students.forEach(function (s) {
        lines.push([room.className, s.seatNo, s.name, s.score].join(','));
      });
      return '\uFEFF' + lines.join('\r\n');
    }
  };
})(window);
