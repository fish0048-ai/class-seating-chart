/**
 * 班級座位表 — Google Apps Script 後端
 * 以「座位／成績」那份試算表為資料庫。課表是另一份檔案，這裡不會寫入。
 */

const SHEETS = {
  STUDENTS: '學生',
  CONFIG: '班級設定',
  HISTORY: '操作紀錄',
  HELP: '使用說明',
  CLOUD: '雲端資料',
  GRADES: '成績',
  DAILY: '每日加扣',
  CONDUCT: '常規紀錄'
};

const CLOUD_CHUNK = 45000;

const HEADERS = {
  STUDENTS: ['班級', '座號', '姓名', '分數', '列', '欄', '備註', '組別', '性別'],
  CONFIG: ['班級', '列數', '欄數', '版本', '更新時間'],
  HISTORY: ['時間', '班級', '類型', '座號', '姓名', '分數變化', '新分數', '詳情', '可復原', '已復原'],
  GRADES: ['班級', '座號', '姓名', '類型', '項目', '日期', '分數', '滿分', '狀態'],
  DAILY: ['班級', '日期', '座號', '姓名', '加扣分'],
  CONDUCT: ['班級', '日期', '時間', '座號', '姓名', '規範', '扣分']
};

/** 你的座位表／成績資料庫（Google 試算表 ID）。課表不在這份裡。 */
const SPREADSHEET_ID = '1AES93Jv8l65YI2LQ-scVRPqYSLFxtVOD-UqIU99gQSA';

/** 上課課表試算表（只讀）。請與 docs/config.js 的 timetableId 保持一致。 */
const TIMETABLE_SPREADSHEET_ID = '13VrWBx6hoKpUON_JNxIrynH_gyRV8HnhUt0MMscjkWg';

/** 只有這些 Google 帳號能讀寫資料；其他帳號一律拒絕。 */
const TEACHER_EMAILS = ['chunhsinkuo@kcis.hc.edu.tw', 'chiajungtu@kcis.hc.edu.tw'];

/**
 * Google Cloud「網頁應用程式」OAuth 用戶端 ID（結尾 .apps.googleusercontent.com）。
 * 與 docs/config.js 的 googleClientId 相同。還沒填時仍會檢查 Google 登入信箱。
 */
const GOOGLE_CLIENT_ID = '556988999591-tc3b8orn6ov3guinfiq5p0c9u6g0n802.apps.googleusercontent.com';

function googleClientId_() {
  var fromCode = String(GOOGLE_CLIENT_ID || '').trim();
  if (fromCode) return fromCode;
  try {
    return String(PropertiesService.getScriptProperties().getProperty('GOOGLE_CLIENT_ID') || '').trim();
  } catch (err) {
    return '';
  }
}

function teacherEmailList_() {
  return TEACHER_EMAILS.map(function (email) {
    return String(email || '').trim().toLowerCase();
  }).filter(Boolean);
}

function externalRequestHint_() {
  return '後端還沒允許「連線至外部服務」。請打開成績庫試算表 → 擴充功能 → Apps Script，上方選函式 authorizeScript 按執行，在權限畫面允許連線。完成後「部署 → 管理部署 → 編輯」選新版本（網址不要換）。';
}

function fetchTokenInfo_(idToken) {
  try {
    return UrlFetchApp.fetch(
      'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken),
      { muteHttpExceptions: true, followRedirects: true }
    );
  } catch (err) {
    var msg = String(err && err.message ? err.message : err);
    if (/UrlFetchApp|external_request|外部/i.test(msg)) {
      throw new Error(externalRequestHint_());
    }
    throw err;
  }
}

/** 老師在 Apps Script 編輯器按一次「執行」，允許驗證 Google 登入。 */
function authorizeScript() {
  try {
    UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=ping', {
      muteHttpExceptions: true,
      followRedirects: true
    });
    // 存檔後延遲寫出成績工作表要用時間觸發器
    ScriptApp.getProjectTriggers();
    SpreadsheetApp.getUi().alert(
      '已允許連線外部服務與觸發器。\n\n請再到 Apps Script「部署 → 管理部署 → 編輯」，版本選「新版本」，執行身分「我」、對象「任何人」。網址不要換。'
    );
  } catch (err) {
    SpreadsheetApp.getUi().alert(
      '授權還沒完成：' + String(err && err.message ? err.message : err) +
      '\n\n請再按執行並允許權限。若學校管理員禁止 Apps Script 連外網，請請資訊組開放「連線至外部服務」。'
    );
  }
}

function verifyIdToken_(idToken) {
  idToken = String(idToken || '').trim();
  if (!idToken) throw new Error('請先用 Google 帳號登入');

  // 快取到憑證到期，背景輪詢不必每次都打 Google tokeninfo
  var cache = CacheService.getScriptCache();
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken);
  var cacheKey = 'idtok:' + Utilities.base64EncodeWebSafe(digest).substring(0, 80);
  var cached = cache.get(cacheKey);
  if (cached) {
    try {
      var hit = JSON.parse(cached);
      if (hit && hit.email && (!hit.exp || hit.exp * 1000 > Date.now())) return hit;
    } catch (ignore) {}
  }

  var res = fetchTokenInfo_(idToken);
  var data = {};
  try {
    data = JSON.parse(res.getContentText() || '{}');
  } catch (err) {
    throw new Error('無法確認 Google 登入，請再登入一次');
  }
  if (data.error || data.error_description) {
    throw new Error('登入已過期，請再按一次 Google 登入');
  }
  var expectedAud = googleClientId_();
  if (expectedAud && String(data.aud || '') !== expectedAud) {
    throw new Error('登入憑證與這個座位表不符');
  }
  if (String(data.email_verified) !== 'true' && data.email_verified !== true) {
    throw new Error('這個 Google 帳號尚未驗證信箱');
  }
  var email = String(data.email || '').trim().toLowerCase();
  if (!email) throw new Error('Google 登入沒有信箱');
  var exp = Number(data.exp) || 0;
  var user = {
    email: email,
    teacher: teacherEmailList_().indexOf(email) >= 0,
    exp: exp
  };
  var ttl = exp ? Math.floor(exp - Date.now() / 1000) : 300;
  ttl = Math.min(3600, ttl);
  if (ttl > 0) {
    try {
      cache.put(cacheKey, JSON.stringify(user), ttl);
    } catch (cacheErr) {}
  }
  return user;
}

function verifyAuthPayload_(idToken) {
  var user = verifyIdToken_(idToken);
  return { ok: true, email: user.email, teacher: user.teacher };
}

/**
 * 網頁前端會呼叫這個 API（都要教師 idToken）。
 * POST { "action": "getStore" | "getStoreMeta" | "putStore" | "getTimetable" | "repairGroups", "idToken": "..." }
 * GET  ?action=getStore&idToken=...&callback=seatCb123（JSONP 備援）
 */
function doGet(e) {
  e = e || { parameter: {} };
  if (e.parameter && e.parameter.assignment) {
    return HtmlService.createHtmlOutput('作業檢核已停用，請洽老師。').setTitle('作業檢核');
  }
  return apiResponse_(handleRequest_(collectParams_(e)), e);
}

function doPost(e) {
  var body = {};
  try {
    if (e && e.postData && e.postData.contents) {
      body = JSON.parse(e.postData.contents);
    }
  } catch (err) {
    return apiResponse_({ ok: false, error: 'JSON 格式錯誤' }, e);
  }
  var params = collectParams_(e);
  Object.keys(params).forEach(function (key) {
    if (body[key] === undefined) {
      body[key] = params[key];
    }
  });
  return apiResponse_(handleRequest_(body), e);
}

function collectParams_(e) {
  return (e && e.parameter) ? e.parameter : {};
}

function parseMaybeJson_(value) {
  if (typeof value !== 'string') {
    return value;
  }
  var text = value.trim();
  if (!text) {
    return value;
  }
  if (text.charAt(0) === '{' || text.charAt(0) === '[') {
    try {
      return JSON.parse(text);
    } catch (err) {
      return value;
    }
  }
  return value;
}

function handleRequest_(req) {
  try {
    req = req || {};
    var action = String(req.action || 'getStore');
    if (action === 'verifyAuth') {
      return verifyAuthPayload_(req.idToken);
    }
    if (/^hw[A-Z]/.test(action)) {
      return { ok: false, error: '作業檢核已停用' };
    }
    var user = verifyIdToken_(req.idToken);
    // 整包資料含全部學生成績：讀與寫都只開放教師帳號
    if (!user || !user.teacher) {
      throw new Error('這個帳號沒有權限，請改用教師 Google 帳號登入');
    }
    var payload = parseMaybeJson_(req.payload);
    switch (action) {
      case 'getStore':
        return getCloudStore();
      case 'getStoreMeta':
        return getCloudStoreMeta();
      case 'getTimetable':
        return getTimetableApi_(req.fresh === true || req.fresh === 'true' || req.fresh === '1');
      case 'putStore':
        return putCloudStore(req.store || payload);
      case 'repairGroups':
        return repairGroupsApi_();
      case 'readClassroomHandouts':
        return readClassroomHandoutsApi_(req.url || (payload && payload.url));
      case 'readClassroomCourse':
        return readClassroomCourseApi_(req.className || (payload && payload.className));
      case 'listClassroomTopics':
        return listClassroomTopicsApi_(req.classNames);
      case 'createClassroomWork':
        return createClassroomWorkApi_(req);
      case 'writeClassroomGrades':
        return writeClassroomDraftGradesApi_(req);
      case 'startHandoutCheck':
        return startHandoutCheckApi_(req.className, req.title, req.recheck === true || req.recheck === 'true');
      case 'getHandoutCheck':
        return refreshHandoutCheckApi_(req.className, req.title);
      case 'getHandoutAuto':
        return handoutAutoStatusApi_();
      case 'setHandoutAuto':
        return setHandoutAutoApi_(req.on === true || req.on === 'true');
      case 'runHandoutAuto':
        return runHandoutAutoApi_();
      case 'setAiAuto':
        return setAiAutoApi_(req.on === true || req.on === 'true');
      case 'setHandoutSkip':
        return setHandoutSkipApi_(req.titles);
      case 'runAiAuto':
        return runAiAutoApi_();
      case 'getStudentPhotos':
        return getStudentPhotosApi_(req.className);
      case 'saveStudentPhotos':
        return saveStudentPhotosApi_(req.className, req.photos);
      case 'recognizeStudentPhotos':
        return recognizeStudentPhotosApi_(req.className, req.image, req.students);
      default:
        return { ok: false, error: '未知的操作：' + action };
    }
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

function apiResponse_(data, e) {
  var output = JSON.stringify(data);
  var callback = e && e.parameter && e.parameter.callback;
  if (callback && /^[A-Za-z_][A-Za-z0-9_]*$/.test(callback)) {
    return ContentService
      .createTextOutput(callback + '(' + output + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(output)
    .setMimeType(ContentService.MimeType.JSON);
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('座位表')
    .addItem('開啟座位表網頁', 'openSeatingApp')
    .addItem('授權連線外部服務（驗證登入）', 'authorizeScript')
    .addItem('初始化／修復工作表', 'setupSheets')
    .addItem('立即更新成績／學生工作表', 'refreshReadableSheets')
    .addToUi();
}

function openSeatingApp() {
  const html = HtmlService.createHtmlOutput(
    '<div style="font-family:sans-serif;padding:12px;line-height:1.6;">' +
    '<p>這個 Apps Script 現在是<strong>試算表資料庫 API</strong>。</p>' +
    '<p>座位表畫面請放到 GitHub Pages，平板開 GitHub 網址。</p>' +
    '<p>學生、分數、座位請直接在本試算表的「學生」工作表查看與修改，然後在網頁按「同步」。</p>' +
    '</div>'
  )
    .setWidth(440)
    .setHeight(200);
  SpreadsheetApp.getUi().showModalDialog(html, '座位表');
}

function setupSheets() {
  ensureSheets_(getSs_());
  SpreadsheetApp.getActive().toast('工作表已就緒', '座位表');
}

function getSs_() {
  if (SPREADSHEET_ID) {
    return SpreadsheetApp.openById(SPREADSHEET_ID);
  }
  return SpreadsheetApp.getActiveSpreadsheet();
}

/**
 * 學生大頭照：只給教師名單頁看。存在獨立工作表，不放進整包雲端資料，座位表不會載入。
 * 照片是網頁縮好的小 JPEG（data URL），一格試算表上限 5 萬字。
 */
var PHOTO_SHEET_ = '學生照片';
var PHOTO_HEADERS_ = ['班級', '座號', '姓名', '照片', '更新時間'];
var PHOTO_MAX_CHARS_ = 48000;

function photoSheet_(create) {
  var ss = getSs_();
  var sh = ss.getSheetByName(PHOTO_SHEET_);
  if (!sh && create) {
    sh = ss.insertSheet(PHOTO_SHEET_);
    sh.getRange(1, 1, 1, PHOTO_HEADERS_.length).setValues([PHOTO_HEADERS_]);
    sh.setFrozenRows(1);
    sh.getRange('B:B').setNumberFormat('@');
  }
  return sh;
}

function getStudentPhotosApi_(className) {
  var cn = String(className || '').trim();
  if (!cn) throw new Error('請指定班級');
  var sh = photoSheet_(false);
  var photos = [];
  if (sh && sh.getLastRow() >= 2) {
    sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues().forEach(function (r) {
      if (String(r[0]).trim() !== cn || !r[3]) return;
      photos.push({ seatNo: String(r[1]).trim(), name: String(r[2]).trim(), photo: String(r[3]) });
    });
  }
  return { ok: true, className: cn, photos: photos };
}

/** 同班同姓名就更新；photo 空白＝刪掉那位的照片。 */
function saveStudentPhotosApi_(className, list) {
  var cn = String(className || '').trim();
  if (!cn) throw new Error('請指定班級');
  list = parseMaybeJson_(list);
  if (!Array.isArray(list) || !list.length) throw new Error('沒有要存的照片');
  if (list.length > 80) throw new Error('一次最多存 80 張照片');
  var clean = list.map(function (p) {
    var name = String((p && p.name) || '').trim();
    var photo = String((p && p.photo) || '');
    if (!name) throw new Error('照片缺少姓名');
    if (photo && (photo.length > PHOTO_MAX_CHARS_ || !/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(photo))) {
      throw new Error(name + ' 的照片格式不對或太大');
    }
    return { seatNo: String((p && p.seatNo) || '').trim(), name: name, photo: photo };
  });
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = photoSheet_(true);
    var last = sh.getLastRow();
    var width = PHOTO_HEADERS_.length;
    var rows = last >= 2 ? sh.getRange(2, 1, last - 1, width).getValues() : [];
    var index = {};
    rows.forEach(function (r, i) {
      if (String(r[0]).trim() === cn) index[String(r[2]).trim()] = i;
    });
    var now = new Date();
    var saved = 0;
    var removed = 0;
    clean.forEach(function (p) {
      var i = index[p.name];
      if (!p.photo) {
        if (i != null && rows[i]) {
          rows[i] = null;
          removed++;
        }
        return;
      }
      var row = [cn, p.seatNo, p.name, p.photo, now];
      if (i != null && rows[i]) {
        rows[i] = row;
      } else {
        index[p.name] = rows.length;
        rows.push(row);
      }
      saved++;
    });
    var keep = rows.filter(Boolean);
    if (last >= 2) sh.getRange(2, 1, last - 1, width).clearContent();
    if (keep.length) sh.getRange(2, 1, keep.length, width).setValues(keep);
    return { ok: true, className: cn, saved: saved, removed: removed };
  } finally {
    lock.releaseLock();
  }
}

function studentPhotoDetectPrompt_(className, students) {
  var roster = (Array.isArray(students) ? students : []).slice(0, 80).map(function (s) {
    var seat = String((s && s.seatNo) || '').trim();
    var name = String((s && s.name) || '').trim();
    return name ? (seat ? seat + ' ' + name : name) : '';
  }).filter(Boolean).join('、');
  return [
    '你是國中教師名單照片辨識助手。這張圖片可能是「多格學生照片卡截圖」（每格上方是學生大頭照，下方印有中文姓名、英文名、學號、#座號），也可能是單一位學生的照片。',
    roster ? ('本班（' + className + '）名單：' + roster + '。') : ('班級：' + className + '。'),
    '請由上而下、由左而右找出圖片裡每一位學生的大頭照與對應姓名：',
    '1. box_2d：固定為 [ymin, xmin, ymax, xmax]，數值為 0 到 1000 的整數（左上角 [0,0]，右下角 [1000,1000]）。',
    '2. box_2d 只框住該位學生的「大頭照圖片方框」本身（頭像與肩膀的照片區域），絕對不要把下方的中文姓名、英文姓名、學號、#座號文字框進去，也不要框到隔壁同學或卡片外框。',
    '3. rawName：圖片上印的中文姓名（沒印中文姓名就填 ""）。',
    '4. seatNo：圖片上印的座號數字，例如 #16 填 "16"（沒印座號就填 ""，不要把 H 開頭學號當座號）。',
    '5. matchedName：若圖片上的中文姓名（可同時參考座號）對應本班名單中的某位學生，請填「名單上完全一致的姓名」（例如小字筆畫模糊但明顯是名單裡那位，就用名單寫法）；若明顯不在本班名單，或圖片完全沒有姓名文字，matchedName 填 ""，不要硬湊成別的名字。',
    '只回傳 JSON：{"items":[{"matchedName":"","rawName":"","seatNo":"","box_2d":[0,0,1000,1000]}]}'
  ].join('\n');
}

/** 讀取圖片裡的學生照片位置與對應姓名（支援整頁多格照片卡或單張照片）。 */
function recognizeStudentPhotosApi_(className, imageDataUrl, students) {
  var cn = String(className || '').trim();
  if (!cn) throw new Error('請指定班級');
  var apiKey = String(PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY') || '').trim();
  if (!apiKey) {
    throw new Error('AI_NO_KEY：還沒設定 Gemini 金鑰。請到 Apps Script「專案設定 → 指令碼屬性」新增 GEMINI_API_KEY');
  }
  var rawImg = String(imageDataUrl || '').trim();
  var m = rawImg.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+\/=]+)$/);
  if (!m) throw new Error('圖片格式不正確，請用 JPG、PNG 或 WebP');
  if (m[2].length > 5000000) throw new Error('圖片太大，請縮小後再試');
  var roster = parseMaybeJson_(students);
  var parts = [
    { text: studentPhotoDetectPrompt_(cn, roster) },
    { inline_data: { mime_type: m[1], data: m[2] } }
  ];
  var reply = callGemini_(apiKey, parts);
  var clean = String(reply || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  var parsed;
  try {
    parsed = JSON.parse(clean);
  } catch (err) {
    throw new Error('AI 回傳格式無法解析，請再試一次');
  }
  var list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : []);
  var items = [];
  list.slice(0, 60).forEach(function (it) {
    if (!it || !Array.isArray(it.box_2d) || it.box_2d.length < 4) return;
    var ymin = Math.max(0, Math.min(1000, Math.round(Number(it.box_2d[0]))));
    var xmin = Math.max(0, Math.min(1000, Math.round(Number(it.box_2d[1]))));
    var ymax = Math.max(0, Math.min(1000, Math.round(Number(it.box_2d[2]))));
    var xmax = Math.max(0, Math.min(1000, Math.round(Number(it.box_2d[3]))));
    if (!isFinite(ymin) || !isFinite(xmin) || !isFinite(ymax) || !isFinite(xmax)) return;
    if (ymin > ymax) { var ty = ymin; ymin = ymax; ymax = ty; }
    if (xmin > xmax) { var tx = xmin; xmin = xmax; xmax = tx; }
    if (ymax - ymin < 20 || xmax - xmin < 20) return;
    items.push({
      matchedName: String(it.matchedName || '').trim(),
      rawName: String(it.rawName || '').trim(),
      seatNo: String(it.seatNo || '').replace(/^#/, '').trim(),
      box_2d: [ymin, xmin, ymax, xmax]
    });
  });
  return { ok: true, className: cn, items: items };
}

var TIMETABLE_CACHE_SECS_ = 600;
var TIMETABLE_CACHE_PART_ = 90000;

/** 課表很少變：快取 10 分鐘。CacheService 單筆上限 100KB，所以分段存。 */
function getTimetableApi_(fresh) {
  var cache = CacheService.getScriptCache();
  if (!fresh) {
    try {
      var count = Number(cache.get('tt:n') || 0);
      if (count > 0) {
        var keys = [];
        for (var i = 0; i < count; i++) keys.push('tt:' + i);
        var parts = cache.getAll(keys);
        var text = '';
        var complete = keys.every(function (k) {
          if (parts[k] == null) return false;
          text += parts[k];
          return true;
        });
        if (complete) {
          var hit = JSON.parse(text);
          hit.cached = true;
          return hit;
        }
      }
    } catch (ignore) {}
  }
  var data = readTimetable_();
  try {
    var json = JSON.stringify(data);
    var n = Math.ceil(json.length / TIMETABLE_CACHE_PART_);
    if (n <= 20) {
      var entries = { 'tt:n': String(n) };
      for (var j = 0; j < n; j++) entries['tt:' + j] = json.substr(j * TIMETABLE_CACHE_PART_, TIMETABLE_CACHE_PART_);
      cache.putAll(entries, TIMETABLE_CACHE_SECS_);
    }
  } catch (ignore2) {}
  return data;
}

/** 欄名含這些科名的「學習講義」是別科的，不匯入（老師教理化）。 */
const HANDOUT_OTHER_SUBJECTS_ = /公民|地理|歷史|社會|國文|國語|英文|英語|數學|本土語|閩南語|客語|健康|體育|音樂|美術|視覺|表演|童軍|家政|輔導|資訊|生科|科技/;

function spreadsheetIdFromUrl_(url) {
  var s = String(url || '').trim();
  var m = s.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{20,}$/.test(s) ? s : '';
}

/** 「9月17日」「2026/9/17」→ YYYY-MM-DD；沒寫年份時取最接近今天、不超過今天 60 天後的那一年。 */
function classroomDueDate_(text, now) {
  var s = String(text || '').trim();
  var y = 0;
  var m;
  var d;
  var full = s.match(/(\d{4})\s*[\/\-年]\s*(\d{1,2})\s*[\/\-月]\s*(\d{1,2})/);
  var md = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日?/) || s.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (full) {
    y = Number(full[1]); m = Number(full[2]); d = Number(full[3]);
  } else if (md) {
    m = Number(md[1]); d = Number(md[2]);
    now = now || new Date();
    y = now.getFullYear();
    var limit = new Date(now.getTime() + 60 * 86400000);
    if (new Date(y, m - 1, d) > limit) y -= 1;
  } else {
    return '';
  }
  var dt = new Date(y, m - 1, d);
  if (isNaN(dt.getTime()) || dt.getMonth() !== m - 1 || dt.getDate() !== d) return '';
  return y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

/**
 * 解析 Google Classroom 匯出的成績表：一欄是「801-01」這種班級座號，
 * 標題列有作業名稱、上一列是期限、下一列是滿分。只挑理化的「學習講義」欄。
 * 回傳的分數以「801-01」為鍵；不含姓名與 email。
 */
function parseClassroomHandouts_(values, now) {
  values = values || [];
  var codeRe = /^(\d{3})-(\d{1,2})$/;
  var codeCol = -1;
  values.some(function (row) {
    return (row || []).some(function (cell, c) {
      if (codeRe.test(String(cell || '').trim())) {
        codeCol = c;
        return true;
      }
      return false;
    });
  });
  if (codeCol < 0) return { classCodes: [], students: 0, columns: [] };
  var students = [];
  values.forEach(function (row, r) {
    var mm = String((row || [])[codeCol] || '').trim().match(codeRe);
    if (mm) students.push({ r: r, code: mm[1] + '-' + ('0' + mm[2]).slice(-2), cls: mm[1] });
  });
  var classCodes = [];
  students.forEach(function (s) {
    if (classCodes.indexOf(s.cls) < 0) classCodes.push(s.cls);
  });
  var titleRow = -1;
  for (var r = 0; r < students[0].r; r++) {
    if ((values[r] || []).some(function (cell) { return /學習講義/.test(String(cell || '')); })) {
      titleRow = r;
      break;
    }
  }
  var columns = [];
  if (titleRow >= 0) {
    (values[titleRow] || []).forEach(function (cell, c) {
      var title = String(cell || '').replace(/\s+/g, ' ').trim();
      if (!/學習講義/.test(title) || HANDOUT_OTHER_SUBJECTS_.test(title)) return;
      var maxRaw = Number(String(((values[titleRow + 1] || [])[c]) || '').trim());
      var scores = {};
      var filled = 0;
      students.forEach(function (s) {
        var raw = String(((values[s.r] || [])[c]) || '').trim();
        var n = raw === '' ? NaN : Number(raw);
        if (isFinite(n)) {
          scores[s.code] = n;
          filled += 1;
        } else if (/已繳|已交|繳交|turned\s*in|submitted/i.test(raw) && !/未繳|缺交|missing/i.test(raw)) {
          // 交了但還沒打分數
          scores[s.code] = 'submitted';
          filled += 1;
        } else {
          scores[s.code] = '';
        }
      });
      columns.push({
        title: title.slice(0, 80),
        dueDate: classroomDueDate_(titleRow > 0 ? (values[titleRow - 1] || [])[c] : '', now),
        max: isFinite(maxRaw) && maxRaw > 0 ? maxRaw : 100,
        filled: filled,
        scores: scores
      });
    });
  }
  return { classCodes: classCodes, students: students.length, columns: columns };
}

/** 讀老師指定的 Classroom 成績表（只讀，絕不寫入那份試算表）。 */
function readClassroomHandoutsApi_(url) {
  var id = spreadsheetIdFromUrl_(url);
  if (!id) throw new Error('網址看起來不是 Google 試算表，請貼上 Classroom 成績表的網址');
  if (id === SPREADSHEET_ID || id === TIMETABLE_SPREADSHEET_ID) {
    throw new Error('這是成績庫或課表，不是 Classroom 成績表');
  }
  var ss;
  try {
    ss = SpreadsheetApp.openById(id);
  } catch (err) {
    // 不帶 Google 原始英文訊息：前端看到 "permission" 會誤判成 /exec 部署設定問題
    throw new Error('打不開這份 Classroom 成績表。請確認網址正確，而且部署 Apps Script 的教師帳號在瀏覽器裡能直接開啟這個檔案');
  }
  var best = null;
  ss.getSheets().some(function (sh) {
    var range = sh.getDataRange();
    var parsed = parseClassroomHandouts_(range ? range.getDisplayValues() : [], new Date());
    if (!parsed.students) return false;
    parsed.sheetName = sh.getName();
    if (!best || parsed.columns.length > best.columns.length) best = parsed;
    return parsed.columns.length > 0;
  });
  if (!best) throw new Error('這份試算表找不到「801-01」這種班級座號，請確認是 Classroom 匯出的成績表');
  best.ok = true;
  best.title = ss.getName();
  return best;
}

/** Classroom 學生帳號的姓名（通常姓氏就是「801-01」）→「801-01」；認不出回空字串。 */
function classroomSeatCode_(profile) {
  profile = profile || {};
  var name = profile.name || {};
  var tries = [name.familyName, name.fullName, name.givenName];
  for (var i = 0; i < tries.length; i++) {
    var m = String(tries[i] || '').match(/(?:^|\D)(\d{3})-(\d{1,2})(?!\d)/);
    if (m) return m[1] + '-' + ('0' + m[2]).slice(-2);
  }
  return '';
}

/**
 * 是否為「真的打 0 分」（遲交扣光、交紙本太晚等），不是標缺交自動帶的 0。
 * 跟 Classroom 畫面一致：分數「已發還」後就不再標缺交，所以已繳交或已發還的 0 都算已評分；
 * 交紙本的學生沒有上傳檔、也可能沒按繳交，不能用這兩點排除。
 * 「草稿 • 缺交」只有 draft 0（沒有 assignedGrade），空白退回標缺交也沒有發還分數，都不會進來。
 */
function classroomRealZeroGrade_(sub) {
  if (!sub || sub.assignedGrade == null || !isFinite(Number(sub.assignedGrade))) return false;
  if (Number(sub.assignedGrade) !== 0) return false;
  return sub.state === 'TURNED_IN' || sub.state === 'RETURNED';
}

/**
 * 照老師在 Classroom 學生作業頁看的三種狀態判斷：
 * 已繳交（TURNED_IN）＝已繳；有發還／草稿分數就記分數，沒有記 'submitted'；
 * 已發還且分數 > 0，或「真的 0 分」＝已繳＋分數；
 * 標缺交（草稿 0、或空白繳交後退回標缺交）＝未繳。
 * AI 名單另用 everTurnedIn 區分「缺交」（曾按繳交）與「未繳」（從頭沒交）。
 */
function classroomScore_(sub) {
  if (!sub) return '';
  if (sub.state === 'TURNED_IN') {
    if (sub.assignedGrade != null && isFinite(Number(sub.assignedGrade))) return Number(sub.assignedGrade);
    return sub.draftGrade != null && isFinite(Number(sub.draftGrade)) ? Number(sub.draftGrade) : 'submitted';
  }
  if (sub.assignedGrade != null && isFinite(Number(sub.assignedGrade))) {
    if (Number(sub.assignedGrade) > 0) return Number(sub.assignedGrade);
    if (classroomRealZeroGrade_(sub)) return 0;
  }
  // 只有草稿且 > 0（例如交紙本先打分還沒發還）；草稿 0＝缺交自動帶的，當未繳
  if (sub.draftGrade != null && isFinite(Number(sub.draftGrade)) && Number(sub.draftGrade) > 0) {
    return Number(sub.draftGrade);
  }
  return '';
}

/**
 * AI 檢查要不要略過（已有分數）：
 * 缺交／空白退回的 0 不算已打完；真的發還 0（有檔）或分數 > 0 才略過。
 */
function classroomAiAlreadyGraded_(sub) {
  if (!sub) return false;
  if (sub.assignedGrade != null && isFinite(Number(sub.assignedGrade))) {
    if (Number(sub.assignedGrade) > 0) return true;
    if (classroomRealZeroGrade_(sub)) return true;
  }
  if (Number(sub.draftGrade) > 0) return true;
  return false;
}

/**
 * 把 Classroom API 的名單、作業、繳交狀態整理成和 parseClassroomHandouts_ 一樣的格式（分數規則見 classroomScore_）。
 * 沒指派給某位學生的作業，那位學生不列入。
 */
function classroomCourseColumns_(students, courseWork, submissions) {
  var codeOf = {};
  var classCodes = [];
  var unmatched = 0;
  (students || []).forEach(function (s) {
    var code = classroomSeatCode_(s.profile);
    if (!code) {
      unmatched += 1;
      return;
    }
    codeOf[s.userId] = code;
    var cls = code.slice(0, 3);
    if (classCodes.indexOf(cls) < 0) classCodes.push(cls);
  });
  var subsByWork = {};
  (submissions || []).forEach(function (sub) {
    if (!sub || !sub.courseWorkId) return;
    (subsByWork[sub.courseWorkId] = subsByWork[sub.courseWorkId] || []).push(sub);
  });
  var columns = [];
  (courseWork || []).forEach(function (cw) {
    var title = String((cw && cw.title) || '').replace(/\s+/g, ' ').trim();
    if (!/學習講義/.test(title) || HANDOUT_OTHER_SUBJECTS_.test(title)) return;
    var scores = {};
    var filled = 0;
    (subsByWork[cw.id] || []).forEach(function (sub) {
      var code = codeOf[sub.userId];
      if (!code) return;
      scores[code] = classroomScore_(sub);
      if (scores[code] !== '') filled += 1;
    });
    var due = cw.dueDate && cw.dueDate.year
      ? cw.dueDate.year + '-' + ('0' + cw.dueDate.month).slice(-2) + '-' + ('0' + cw.dueDate.day).slice(-2)
      : '';
    var max = Number(cw.maxPoints);
    columns.push({
      title: title.slice(0, 80),
      dueDate: due,
      max: isFinite(max) && max > 0 ? max : 100,
      filled: filled,
      scores: scores
    });
  });
  return { classCodes: classCodes, students: Object.keys(codeOf).length, unmatched: unmatched, columns: columns };
}

function classroomListAll_(fn, key) {
  var out = [];
  var token = '';
  for (var guard = 0; guard < 50; guard++) {
    var res = fn(token) || {};
    out = out.concat(res[key] || []);
    token = res.nextPageToken || '';
    if (!token) break;
  }
  return out;
}

/** 直接從 Classroom 讀這班的學習講義（只讀；要先在 Apps Script「服務」加入 Google Classroom API）。 */
function readClassroomCourseApi_(className) {
  var cn = String(className || '').trim();
  if (!/^\d{3}$/.test(cn)) throw new Error('班級名稱要是三位數，例如 801');
  if (typeof Classroom === 'undefined') {
    throw new Error('CLASSROOM_SERVICE_OFF：Apps Script 還沒加入 Google Classroom API 服務');
  }
  // 不帶 Google 原始英文訊息：前端看到 permission 字樣會誤判成 /exec 部署問題
  try {
    return readClassroomCourseInner_(cn);
  } catch (err) {
    var msg = String(err && err.message ? err.message : err);
    if (/^CLASSROOM_/.test(msg)) throw err;
    throw new Error('CLASSROOM_DENIED：讀不到 Classroom，請在 Apps Script 執行 authorizeClassroom 並按允許；若仍不行，可能是學校限制 Classroom API');
  }
}

function readClassroomCourseInner_(cn) {
  var courses = classroomListAll_(function (token) {
    return Classroom.Courses.list({ teacherId: 'me', courseStates: ['ACTIVE'], pageSize: 100, pageToken: token || undefined });
  }, 'courses');
  var matched = courses.filter(function (c) {
    return (String(c.name || '') + ' ' + String(c.section || '')).indexOf(cn) >= 0;
  });
  if (!matched.length) throw new Error('CLASSROOM_NO_COURSE：Classroom 找不到名稱含「' + cn + '」的課程');
  var best = { classCodes: [], students: 0, unmatched: 0, columns: [], skippedByTeacher: [] };
  var byTitle = {};
  var skip = handoutSkipSet_();
  matched.forEach(function (course) {
    var work = classroomListAll_(function (token) {
      return Classroom.Courses.CourseWork.list(course.id, { courseWorkStates: ['PUBLISHED'], pageSize: 100, pageToken: token || undefined });
    }, 'courseWork').filter(function (cw) {
      return /學習講義/.test(String(cw.title || '')) && !HANDOUT_OTHER_SUBJECTS_.test(String(cw.title || ''));
    }).filter(function (cw) {
      var title = handoutTitleKey_(cw.title);
      if (!skip[title]) return true;
      if (best.skippedByTeacher.indexOf(title) < 0) best.skippedByTeacher.push(title);
      return false;
    });
    if (!work.length) return;
    var students = classroomListAll_(function (token) {
      return Classroom.Courses.Students.list(course.id, { pageSize: 100, pageToken: token || undefined });
    }, 'students');
    // 只剩少數幾份要更新時逐份讀繳交紀錄（老師勾了不更新的就不讀）；很多份時一次讀整門課比較省次數
    var subs = [];
    if (work.length <= 5) {
      work.forEach(function (cw) {
        subs = subs.concat(classroomListAll_(function (token) {
          return Classroom.Courses.CourseWork.StudentSubmissions.list(course.id, cw.id, { pageSize: 100, pageToken: token || undefined });
        }, 'studentSubmissions'));
      });
    } else {
      subs = classroomListAll_(function (token) {
        return Classroom.Courses.CourseWork.StudentSubmissions.list(course.id, '-', { pageSize: 1000, pageToken: token || undefined });
      }, 'studentSubmissions');
    }
    var parsed = classroomCourseColumns_(students, work, subs);
    parsed.classCodes.forEach(function (code) {
      if (best.classCodes.indexOf(code) < 0) best.classCodes.push(code);
    });
    best.students = Math.max(best.students, parsed.students);
    best.unmatched = Math.max(best.unmatched, parsed.unmatched);
    parsed.columns.forEach(function (col) {
      var prev = byTitle[col.title];
      if (!prev || col.filled > prev.filled) byTitle[col.title] = col;
    });
  });
  best.columns = Object.keys(byTitle).map(function (t) { return byTitle[t]; }).sort(function (a, b) {
    return String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999'));
  });
  best.ok = true;
  best.source = 'classroom';
  best.title = matched.map(function (c) { return c.name; }).join('、');
  return best;
}

/* ===== 學習講義自動更新：工作天（週一～五）早上 7 點，觸發器讀 Classroom 寫進作業欄 ===== */

var HANDOUT_AUTO_FN_ = 'autoUpdateHandouts';
var HANDOUT_AUTO_LAST_KEY_ = 'HANDOUT_AUTO_LAST';
/** 自動更新只新增最近這幾天內到期（或還沒到期）的講義；更早的請在網站手動匯入。 */
var HANDOUT_AUTO_NEW_DAYS_ = 45;

function handoutAutoTriggers_() {
  return ScriptApp.getProjectTriggers().filter(function (t) {
    return t.getHandlerFunction() === HANDOUT_AUTO_FN_;
  });
}

var HANDOUT_AUTO_UPDATE_KEY_ = 'HANDOUT_AUTO_UPDATE';
var HANDOUT_AUTO_AI_KEY_ = 'HANDOUT_AUTO_AI';
var HANDOUT_AI_LAST_KEY_ = 'HANDOUT_AI_LAST';
var HANDOUT_AI_SOURCE_KEY_ = 'HANDOUT_AI_SOURCE';
var HANDOUT_AI_FN_ = 'autoQueueHandoutChecks';
/** 自動 AI 檢查只排最近這幾天內到期（或還沒到期）的學習講義。 */
var HANDOUT_AI_RECENT_DAYS_ = 30;

function readJsonProp_(key) {
  try {
    return JSON.parse(PropertiesService.getScriptProperties().getProperty(key) || 'null');
  } catch (ignore) {
    return null;
  }
}

/** 7 點的同一個觸發器做兩件事：更新學習講義、排 AI 檢查（各自開關）。舊版只有觸發器沒有旗標時當作開了更新。 */
function handoutAutoFlags_() {
  var props = PropertiesService.getScriptProperties();
  var u = props.getProperty(HANDOUT_AUTO_UPDATE_KEY_);
  return {
    update: u === '1' || (u == null && handoutAutoTriggers_().length > 0),
    ai: props.getProperty(HANDOUT_AUTO_AI_KEY_) === '1'
  };
}

function syncHandoutAutoTrigger_(flags) {
  var props = PropertiesService.getScriptProperties();
  props.setProperty(HANDOUT_AUTO_UPDATE_KEY_, flags.update ? '1' : '0');
  props.setProperty(HANDOUT_AUTO_AI_KEY_, flags.ai ? '1' : '0');
  handoutAutoTriggers_().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  if (flags.update || flags.ai) {
    ScriptApp.newTrigger(HANDOUT_AUTO_FN_).timeBased().atHour(7).nearMinute(0).everyDays(1)
      .inTimezone('Asia/Taipei').create();
  }
}

/** 老師勾了「不更新」的學習講義標題（指令碼屬性 HANDOUT_SKIP）：Classroom 更新與自動 AI 檢查都略過。 */
var HANDOUT_SKIP_KEY_ = 'HANDOUT_SKIP';

function handoutTitleKey_(title) {
  return String(title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function handoutSkipList_() {
  var list = readJsonProp_(HANDOUT_SKIP_KEY_);
  return Array.isArray(list) ? list.map(handoutTitleKey_).filter(Boolean) : [];
}

function handoutSkipSet_() {
  var set = {};
  handoutSkipList_().forEach(function (t) { set[t] = true; });
  return set;
}

function setHandoutSkipApi_(titles) {
  var list = [];
  (Array.isArray(titles) ? titles : []).forEach(function (t) {
    var key = handoutTitleKey_(t);
    if (key && list.indexOf(key) < 0) list.push(key);
  });
  PropertiesService.getScriptProperties().setProperty(HANDOUT_SKIP_KEY_, JSON.stringify(list.slice(0, 300)));
  return handoutAutoStatusApi_();
}

function handoutAutoStatusApi_() {
  var flags = handoutAutoFlags_();
  return {
    ok: true,
    on: flags.update,
    aiOn: flags.ai,
    last: readJsonProp_(HANDOUT_AUTO_LAST_KEY_),
    aiLast: readJsonProp_(HANDOUT_AI_LAST_KEY_),
    aiQueued: ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === HANDOUT_AI_FN_; }),
    skip: handoutSkipList_()
  };
}

function setHandoutAutoApi_(on) {
  var flags = handoutAutoFlags_();
  flags.update = !!on;
  syncHandoutAutoTrigger_(flags);
  return handoutAutoStatusApi_();
}

function setAiAutoApi_(on) {
  if (on && !PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY')) {
    throw new Error('AI_NO_KEY：還沒設定 Gemini 金鑰。請到 Apps Script「專案設定 → 指令碼屬性」新增 GEMINI_API_KEY');
  }
  var flags = handoutAutoFlags_();
  flags.ai = !!on;
  syncHandoutAutoTrigger_(flags);
  return handoutAutoStatusApi_();
}

/** 觸發器每天呼叫；週末不跑。先更新學習講義，AI 檢查另開一個 1 分鐘後的觸發器跑（各有 6 分鐘上限）。 */
function autoUpdateHandouts() {
  var weekday = Number(Utilities.formatDate(new Date(), 'Asia/Taipei', 'u'));
  if (weekday > 5) return;
  var flags = handoutAutoFlags_();
  if (flags.update) runHandoutAuto_('auto');
  if (flags.ai) scheduleAiQueue_('auto', flags.update ? 60 * 1000 : 1000);
}

function scheduleAiQueue_(source, ms) {
  PropertiesService.getScriptProperties().setProperty(HANDOUT_AI_SOURCE_KEY_, source);
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === HANDOUT_AI_FN_) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger(HANDOUT_AI_FN_).timeBased().after(ms).create();
}

/** 一次性觸發器：把各班最近的學習講義排進 AI 檢查。 */
function autoQueueHandoutChecks() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === HANDOUT_AI_FN_) ScriptApp.deleteTrigger(t);
  });
  runAiQueue_(PropertiesService.getScriptProperties().getProperty(HANDOUT_AI_SOURCE_KEY_) || 'auto');
}

/** 網站「現在檢查一次」：讀 Classroom 要幾分鐘，排一個馬上跑的觸發器就回來。 */
function runAiAutoApi_() {
  if (!PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY')) {
    throw new Error('AI_NO_KEY：還沒設定 Gemini 金鑰。請到 Apps Script「專案設定 → 指令碼屬性」新增 GEMINI_API_KEY');
  }
  scheduleAiQueue_('manual', 1000);
  return handoutAutoStatusApi_();
}

/** 這班 Classroom 裡最近（到期日在 HANDOUT_AI_RECENT_DAYS_ 天內或還沒到期；沒期限看建立日）的學習講義標題。 */
function classroomRecentHandouts_(cn) {
  if (typeof Classroom === 'undefined') throw new Error('CLASSROOM_SERVICE_OFF：Apps Script 還沒加入 Google Classroom API 服務');
  var oldest = taipeiTime_(new Date(Date.now() - HANDOUT_AI_RECENT_DAYS_ * 86400000), 'yyyy-MM-dd');
  var dueOf = {};
  var skip = handoutSkipSet_();
  classroomListAll_(function (token) {
    return Classroom.Courses.list({ teacherId: 'me', courseStates: ['ACTIVE'], pageSize: 100, pageToken: token || undefined });
  }, 'courses').filter(function (c) {
    return (String(c.name || '') + ' ' + String(c.section || '')).indexOf(cn) >= 0;
  }).forEach(function (course) {
    classroomListAll_(function (token) {
      return Classroom.Courses.CourseWork.list(course.id, { courseWorkStates: ['PUBLISHED'], pageSize: 100, pageToken: token || undefined });
    }, 'courseWork').forEach(function (cw) {
      var title = String(cw.title || '').replace(/\s+/g, ' ').trim();
      if (!/學習講義/.test(title) || HANDOUT_OTHER_SUBJECTS_.test(title)) return;
      if (skip[handoutTitleKey_(title)]) return;
      var due = classroomDueKey_(cw);
      var recent = due ? due >= oldest : String(cw.creationTime || '').slice(0, 10) >= oldest;
      if (recent) dueOf[title] = due || '9999';
    });
  });
  return Object.keys(dueOf).sort(function (a, b) { return dueOf[a].localeCompare(dueOf[b]); });
}

/** 各班最近的學習講義都排進 AI 檢查（只送新繳交、沒分數、有照片的；檢查過且照片沒換的沿用）。 */
function runAiQueue_(source) {
  var started = Date.now();
  var result = { at: new Date().toISOString(), source: source, items: [], errors: [] };
  var props = PropertiesService.getScriptProperties();
  // 排隊時會刪除、新增「AI作業檢查」的列；每分鐘的檢查器用列號寫回結果，所以先等它停、並擋住它
  for (var w = 0; w < 6; w++) {
    var runningAt = Number(props.getProperty(AI_CHECK_RUNNING_KEY_) || 0);
    if (!runningAt || Date.now() - runningAt > 6 * 60 * 1000) break;
    Utilities.sleep(15000);
  }
  props.setProperty(AI_CHECK_RUNNING_KEY_, String(Date.now()));
  try {
    if (!PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY')) throw new Error('還沒設定 Gemini 金鑰');
    var loaded = getCloudStore();
    var names = loaded.store ? Object.keys(loaded.store.classes || {}).filter(function (cn) {
      return /^\d{3}$/.test(cn);
    }).sort() : [];
    var outOfTime = false;
    names.forEach(function (cn) {
      if (outOfTime) return;
      var titles = [];
      try {
        titles = classroomRecentHandouts_(cn);
      } catch (err) {
        result.errors.push(cn + '：' + String(err && err.message ? err.message : err).replace(/^CLASSROOM_[A-Z_]+：/, ''));
        return;
      }
      titles.forEach(function (title) {
        if (outOfTime) return;
        if (Date.now() - started > 4.5 * 60 * 1000) {
          outOfTime = true;
          result.errors.push('讀 Classroom 時間不夠，' + cn + ' 從「' + title + '」以後的講義下次再排');
          return;
        }
        try {
          var q = queueHandoutCheck_(cn, title, false);
          result.items.push({ className: cn, title: q.title, toCheck: q.toCheck, reused: q.reused });
        } catch (err) {
          result.errors.push(cn + '「' + title + '」：' + String(err && err.message ? err.message : err).replace(/^CLASSROOM_[A-Z_]+：/, ''));
        }
      });
    });
    if (result.items.some(function (it) { return it.toCheck > 0; })) ensureAiCheckTrigger_();
  } catch (err) {
    result.errors.push(String(err && err.message ? err.message : err));
  } finally {
    props.deleteProperty(AI_CHECK_RUNNING_KEY_);
  }
  result.errors = result.errors.slice(0, 10);
  try {
    PropertiesService.getScriptProperties().setProperty(HANDOUT_AI_LAST_KEY_, JSON.stringify(result).slice(0, 8000));
  } catch (ignore) {}
  return result;
}

/** 網站「現在試跑一次」。 */
function runHandoutAutoApi_() {
  var result = runHandoutAuto_('manual');
  var status = handoutAutoStatusApi_();
  status.result = result;
  return status;
}

/** 刪除作業欄時記的標題（removedCols 的值是「時間｜標題」）；自動更新不會再把它建回來。 */
function removedHomeworkTitles_(book) {
  var titles = {};
  var rm = (book && book.removedCols) || {};
  Object.keys(rm).forEach(function (id) {
    var v = String(rm[id] || '');
    var at = v.indexOf('｜');
    if (at >= 0) titles[v.slice(at + 1).trim()] = true;
  });
  return titles;
}

function seatAliasKeysGs_(seatNo) {
  var raw = String(seatNo == null ? '' : seatNo).trim();
  var keys = [raw];
  if (/^\d+$/.test(raw)) {
    var n = String(Number(raw));
    keys.push(n, n.length < 2 ? '0' + n : n);
  }
  return keys.filter(function (k, i) { return k !== '' && keys.indexOf(k) === i; });
}

/**
 * 把一班的 Classroom 學習講義寫進雲端資料。
 * 與前端 api.js importClassroomHandouts 成對（改一邊要改另一邊；僅 Classroom 更新／自動更新用，AI 檢查不走這條）：
 * 有分數＝已繳＋分數；已繳未打分＝已繳（網站已有分數就保留）；空白＝未繳；整欄空白先跳過。
 * 有變動的欄記 classroomAt，網站舊分頁存檔時不會用舊紀錄蓋回去。
 */
function applyHandoutColumns_(store, cn, columns, stamp) {
  var room = store.classes && store.classes[cn];
  var report = { className: cn, created: [], updated: [], blank: [], skipped: [], changed: false };
  if (!room) return report;
  var seatOf = {};
  (room.students || []).forEach(function (s) {
    seatAliasKeysGs_(s.seatNo).forEach(function (k) { seatOf[k] = String(s.seatNo); });
  });
  store.grades = store.grades || {};
  var book = store.grades[cn] = store.grades[cn] || {};
  if (!Array.isArray(book.homeworks)) book.homeworks = [];
  var removedTitles = removedHomeworkTitles_(book);
  var removedIds = book.removedCols || {};
  var today = taipeiTime_(new Date(), 'yyyy-MM-dd');
  var oldest = taipeiTime_(new Date(Date.now() - HANDOUT_AUTO_NEW_DAYS_ * 86400000), 'yyyy-MM-dd');
  columns.forEach(function (col) {
    var title = String(col.title || '').trim().slice(0, 80);
    if (!title) return;
    var hasAny = Object.keys(col.scores || {}).some(function (k) {
      var v = col.scores[k];
      return (typeof v === 'number' && isFinite(v)) || v === 'submitted';
    });
    if (!hasAny) {
      report.blank.push(title);
      return;
    }
    var due = /^\d{4}-\d{2}-\d{2}$/.test(String(col.dueDate || '')) ? String(col.dueDate) : '';
    var hit = book.homeworks.filter(function (h) {
      return h && !removedIds[String(h.id)] && String(h.title || '').trim() === title;
    })[0];
    if (!hit) {
      if (removedTitles[title] || (due && due < oldest)) {
        report.skipped.push(title);
        return;
      }
      hit = {
        id: 'h' + Date.now() + Math.floor(Math.random() * 100000),
        title: title,
        date: due || today,
        dueDate: due || today,
        max: clampInt_(col.max || 100, 1, 200, 100),
        excluded: false,
        records: {}
      };
      book.homeworks.push(hit);
      report.created.push(title);
    }
    var before = JSON.stringify([hit.records || {}, hit.dueDate, hit.max]);
    hit.records = hit.records || {};
    if (due) hit.dueDate = due;
    hit.max = clampInt_(col.max || hit.max || 100, 1, 200, 100);
    Object.keys(col.scores || {}).forEach(function (key) {
      var seat = seatOf[String(key)];
      if (!seat) return;
      var v = col.scores[key];
      var prev = hit.records[seat];
      // 交紙本（老師依留言填了紙本繳交日）：保留日期，Classroom 沒繳交紀錄也不改回未繳
      var paper = prev && prev.paper && prev.status === 'submitted' ? prev : null;
      if (typeof v === 'number' && isFinite(v)) {
        hit.records[seat] = paper
          ? { status: 'submitted', score: v, submittedAt: paper.submittedAt, paper: true }
          : { status: 'submitted', score: v };
      } else if (v === 'submitted') {
        if (!(prev && prev.status === 'submitted' && typeof prev.score === 'number' && isFinite(prev.score)) && !paper) {
          hit.records[seat] = { status: 'submitted' };
        }
      } else if (!paper) {
        hit.records[seat] = { status: 'missing' };
      }
    });
    if (JSON.stringify([hit.records, hit.dueDate, hit.max]) !== before) {
      hit.classroomAt = stamp;
      report.changed = true;
      if (report.created.indexOf(title) < 0) report.updated.push(title);
    }
  });
  return report;
}

/** 讀各班 Classroom（慢，不拿鎖），再拿鎖把有變動的寫進雲端資料。結果記在指令碼屬性，網站設定頁會顯示。 */
function runHandoutAuto_(source) {
  var result = { at: new Date().toISOString(), source: source, classes: [], errors: [] };
  try {
    var loaded = getCloudStore();
    var names = loaded.store ? Object.keys(loaded.store.classes || {}).filter(function (cn) {
      return /^\d{3}$/.test(cn);
    }).sort() : [];
    if (!names.length) result.errors.push('雲端還沒有班級');
    var reads = {};
    var teacherSkipped = {};
    names.forEach(function (cn) {
      try {
        var sheet = readClassroomCourseApi_(cn);
        var codes = sheet.classCodes || [];
        if (codes.length && codes.indexOf(cn) < 0) {
          result.errors.push(cn + '：Classroom 課程裡是 ' + codes.join('、') + ' 班的學生，已略過');
          return;
        }
        teacherSkipped[cn] = (sheet.skippedByTeacher || []).length;
        reads[cn] = (sheet.columns || []).map(function (col) {
          var scores = {};
          Object.keys(col.scores || {}).forEach(function (code) {
            var m = code.match(/^(\d{3})-(\d+)$/);
            if (m && m[1] === cn) scores[m[2]] = col.scores[code];
          });
          return { title: col.title, dueDate: col.dueDate, max: col.max, scores: scores };
        });
      } catch (err) {
        result.errors.push(cn + '：' + String(err && err.message ? err.message : err).replace(/^CLASSROOM_[A-Z_]+：/, ''));
      }
    });
    if (Object.keys(reads).length) {
      withLock_(function () {
        var ss = getSs_();
        var sheet = ensureCloudSheet_(ss);
        var json = readCloudChunks_(sheet);
        if (!json) return;
        var store = JSON.parse(json);
        var stamp = new Date().toISOString();
        var changed = false;
        Object.keys(reads).forEach(function (cn) {
          var rep = applyHandoutColumns_(store, cn, reads[cn], stamp);
          if (rep.changed) changed = true;
          result.classes.push({
            className: cn,
            created: rep.created,
            updated: rep.updated,
            blank: rep.blank.length,
            skipped: rep.skipped,
            teacherSkipped: teacherSkipped[cn] || 0
          });
        });
        if (changed) {
          store.updatedAt = stamp;
          writeCloudChunks_(sheet, JSON.stringify(store), store.updatedAt);
          noteStoreUpdated_(store.updatedAt);
          scheduleReadableSync_(ss, store);
        }
      });
    }
  } catch (err) {
    result.errors.push(String(err && err.message ? err.message : err));
  }
  result.errors = result.errors.slice(0, 10);
  try {
    PropertiesService.getScriptProperties().setProperty(HANDOUT_AUTO_LAST_KEY_, JSON.stringify(result).slice(0, 8000));
  } catch (ignore) {}
  return result;
}

/**
 * 在編輯器執行，看 Classroom 實際回傳的繳交狀態（只列座號與統計，不列姓名）。
 * 要查別班就把下面的 '801' 改掉再執行。
 */
function diagnoseClassroom() {
  var cn = '801';
  var courses = classroomListAll_(function (token) {
    return Classroom.Courses.list({ teacherId: 'me', courseStates: ['ACTIVE'], pageSize: 100, pageToken: token || undefined });
  }, 'courses').filter(function (c) {
    return (String(c.name || '') + ' ' + String(c.section || '')).indexOf(cn) >= 0;
  });
  Logger.log('版本 2026-12-24｜' + cn + ' 對到課程：' + courses.map(function (c) { return c.name; }).join('、'));
  courses.forEach(function (course) {
    var students = classroomListAll_(function (token) {
      return Classroom.Courses.Students.list(course.id, { pageSize: 100, pageToken: token || undefined });
    }, 'students');
    var codeOf = {};
    students.forEach(function (s) { codeOf[s.userId] = classroomSeatCode_(s.profile) || '?'; });
    var work = classroomListAll_(function (token) {
      return Classroom.Courses.CourseWork.list(course.id, { courseWorkStates: ['PUBLISHED'], pageSize: 100, pageToken: token || undefined });
    }, 'courseWork').filter(function (cw) {
      return /學習講義/.test(String(cw.title || '')) && !HANDOUT_OTHER_SUBJECTS_.test(String(cw.title || ''));
    });
    Logger.log('學生 ' + students.length + ' 人；學習講義 ' + work.length + ' 份');
    work.forEach(function (cw) {
      var subs = classroomListAll_(function (token) {
        return Classroom.Courses.CourseWork.StudentSubmissions.list(course.id, cw.id, { pageSize: 100, pageToken: token || undefined });
      }, 'studentSubmissions');
      var graded = 0;
      var turnedIn = 0;
      var assigned = [];
      var siteMissing = [];
      subs.forEach(function (sub) {
        var code = codeOf[sub.userId];
        if (!code || code === '?') return;
        if (sub.assignedGrade != null) graded += 1;
        else if (sub.state === 'TURNED_IN') turnedIn += 1;
        else assigned.push(code.slice(-2) + (sub.draftGrade != null ? '(草稿' + sub.draftGrade + '分)' : ''));
        if (classroomScore_(sub) === '') {
          var files = ((sub.assignmentSubmission && sub.assignmentSubmission.attachments) || []).length;
          siteMissing.push(code.slice(-2) + '(' + sub.state +
            (sub.assignedGrade != null ? '、發還' + sub.assignedGrade : '') +
            (sub.draftGrade != null ? '、草稿' + sub.draftGrade : '') +
            (classroomFirstTurnIn_(sub) ? '、曾按繳交' : '') + (files ? '、檔案' + files : '') + ')');
        }
      });
      Logger.log('【' + cw.title + '】已評分 ' + graded + '、已繳交 ' + turnedIn + '、已指派 ' + assigned.length +
        '：' + (assigned.join(' ') || '無') + '｜網站算未繳 ' + siteMissing.length + '：' + (siteMissing.join(' ') || '無'));
    });
  });
}

/**
 * 在編輯器執行，查單一學生某份講義在 Classroom 的完整繳交紀錄（不列姓名）。
 * 要查別人就改下面三個值再執行。
 */
function diagnoseSeat() {
  var cn = '804';
  var seat = '42';
  var titleKey = '暑假';
  var code = cn + '-' + ('0' + seat).slice(-2);
  var courses = classroomListAll_(function (token) {
    return Classroom.Courses.list({ teacherId: 'me', courseStates: ['ACTIVE'], pageSize: 100, pageToken: token || undefined });
  }, 'courses').filter(function (c) {
    return (String(c.name || '') + ' ' + String(c.section || '')).indexOf(cn) >= 0;
  });
  Logger.log('查 ' + code + '「' + titleKey + '」｜對到課程：' + courses.map(function (c) { return c.name; }).join('、'));
  courses.forEach(function (course) {
    var students = classroomListAll_(function (token) {
      return Classroom.Courses.Students.list(course.id, { pageSize: 100, pageToken: token || undefined });
    }, 'students');
    var mine = students.filter(function (s) { return classroomSeatCode_(s.profile) === code; });
    var noCode = students.filter(function (s) { return !classroomSeatCode_(s.profile); }).length;
    Logger.log('名單 ' + students.length + ' 人；座號是 ' + code + ' 的帳號 ' + mine.length + ' 個；姓名看不出座號 ' + noCode + ' 人');
    var ids = {};
    mine.forEach(function (s, i) {
      ids[s.userId] = '帳號' + (i + 1);
      var n = (s.profile && s.profile.name) || {};
      Logger.log('帳號' + (i + 1) + '：姓氏欄「' + String(n.familyName || '').replace(/[^\d\-]/g, '') + '…」');
    });
    var work = classroomListAll_(function (token) {
      return Classroom.Courses.CourseWork.list(course.id, { courseWorkStates: ['PUBLISHED'], pageSize: 100, pageToken: token || undefined });
    }, 'courseWork').filter(function (cw) { return String(cw.title || '').indexOf(titleKey) >= 0; });
    work.forEach(function (cw) {
      var subs = classroomListAll_(function (token) {
        return Classroom.Courses.CourseWork.StudentSubmissions.list(course.id, cw.id, { pageSize: 100, pageToken: token || undefined });
      }, 'studentSubmissions');
      var hit = subs.filter(function (sub) { return ids[sub.userId]; });
      Logger.log('【' + cw.title + '】期限 ' + JSON.stringify(cw.dueDate || null) + '；這位學生的繳交物件 ' + hit.length + ' 個');
      hit.forEach(function (sub) {
        var hist = (sub.submissionHistory || []).map(function (h) {
          if (h.stateHistory) {
            var who = h.stateHistory.actorUserId === sub.userId ? '學生' : (h.stateHistory.actorUserId ? '老師' : '?');
            return h.stateHistory.state + '(' + who + ' ' + String(h.stateHistory.stateTimestamp || '').slice(0, 16) + ')';
          }
          if (h.gradeHistory) return (/DRAFT/.test(h.gradeHistory.gradeChangeType) ? '草稿' : '發還') + '分數=' + (h.gradeHistory.pointsEarned || 0);
          return '?';
        });
        var parsed = classroomCourseColumns_(mine, [cw], [sub]);
        var files = (sub.assignmentSubmission && sub.assignmentSubmission.attachments) || [];
        Logger.log(ids[sub.userId] + '：目前狀態 ' + sub.state + '；附件 ' + files.length + ' 個；late=' + !!sub.late +
          '；已發還分數 ' + sub.assignedGrade + '；草稿分數 ' + sub.draftGrade +
          '；紀錄：' + (hist.join(' → ') || '沒有紀錄欄位') +
          '｜網站判斷：' + JSON.stringify(parsed.columns[0] && parsed.columns[0].scores[code]));
      });
    });
  });
}

/** 在 Apps Script 編輯器執行一次，允許「讀取 Classroom 課程、名單與作業」權限。 */
function authorizeClassroom() {
  if (typeof Classroom === 'undefined') {
    throw new Error('請先在左側「服務」按＋，加入 Google Classroom API，再執行一次');
  }
  var res = Classroom.Courses.list({ teacherId: 'me', courseStates: ['ACTIVE'], pageSize: 50 });
  var courses = (res && res.courses) || [];
  Logger.log('已允許 Classroom。找到 ' + courses.length + ' 門課程：' + courses.map(function (c) { return c.name; }).join('、'));
  if (courses.length) {
    var topics = classroomTopics_(courses[0].id).map(function (t) { return t.name; });
    Logger.log('「' + courses[0].name + '」的主題：' + (topics.join('、') || '（還沒有主題）'));
  }
}

/* ===== 從網站在 Classroom 新增作業（只新增作業與主題，不改、不刪既有內容） ===== */

function classroomCoursesForClass_(cn) {
  if (typeof Classroom === 'undefined') throw new Error('CLASSROOM_SERVICE_OFF：Apps Script 還沒加入 Google Classroom API 服務');
  return classroomListAll_(function (token) {
    return Classroom.Courses.list({ teacherId: 'me', courseStates: ['ACTIVE'], pageSize: 100, pageToken: token || undefined });
  }, 'courses').filter(function (c) {
    return (String(c.name || '') + ' ' + String(c.section || '')).indexOf(cn) >= 0;
  });
}

function classroomTopics_(courseId) {
  return classroomListAll_(function (token) {
    return Classroom.Courses.Topics.list(courseId, { pageSize: 100, pageToken: token || undefined });
  }, 'topic');
}

/** 各班對到的課程與現有主題（給網站的選單用）。 */
function listClassroomTopicsApi_(classNames) {
  var out = [];
  (classNames || []).forEach(function (cn) {
    cn = String(cn || '').trim();
    if (!/^\d{3}$/.test(cn)) return;
    try {
      classroomCoursesForClass_(cn).forEach(function (course) {
        out.push({
          className: cn,
          courseId: course.id,
          courseName: course.name,
          topics: classroomTopics_(course.id).map(function (t) { return t.name; })
        });
      });
    } catch (err) {
      var msg = String(err && err.message ? err.message : err);
      if (/^CLASSROOM_/.test(msg)) throw err;
      throw new Error('CLASSROOM_DENIED：讀不到 Classroom 主題，請在 Apps Script 執行 authorizeClassroom 並按允許');
    }
  });
  return { ok: true, courses: out };
}

/** 台灣時間 YYYY-MM-DD HH:mm → Classroom 要的 UTC dueDate／dueTime。 */
function classroomDueFromTaipei_(dateKey, timeText) {
  var d = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!d) return null;
  var t = String(timeText || '23:59').match(/^(\d{1,2}):(\d{2})$/) || [null, '23', '59'];
  var utc = new Date(Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]) - 8, Number(t[2])));
  return {
    dueDate: { year: utc.getUTCFullYear(), month: utc.getUTCMonth() + 1, day: utc.getUTCDate() },
    dueTime: { hours: utc.getUTCHours(), minutes: utc.getUTCMinutes() }
  };
}

function cleanLinks_(links) {
  return (links || []).map(function (u) { return String(u || '').trim(); })
    .filter(function (u, i, arr) { return /^https?:\/\/\S+$/i.test(u) && arr.indexOf(u) === i; })
    .slice(0, 20);
}

/**
 * 在各班的 Classroom 課程建立同一份作業。courseIds 可指定每班用哪個課程（一班對到多個課程時）。
 * 主題用名稱比對，沒有就新建。回傳每班的作業連結。
 */
function createClassroomWorkApi_(body) {
  body = body || {};
  var title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!title) throw new Error('請填作業標題');
  var due = classroomDueFromTaipei_(body.dueDate, body.dueTime);
  if (!due) throw new Error('請填繳交期限');
  var links = cleanLinks_(body.links);
  var topicName = String(body.topic || '').trim().slice(0, 100);
  var maxPoints = Math.max(1, Math.min(1000, Number(body.maxPoints) || 100));
  var publish = body.state !== 'DRAFT';
  var picks = body.courseIds || {};
  var created = [];
  var errors = [];
  (body.classNames || []).forEach(function (cn) {
    cn = String(cn || '').trim();
    try {
      var courses = classroomCoursesForClass_(cn);
      var course = courses.filter(function (c) { return picks[cn] && c.id === picks[cn]; })[0] || courses[0];
      if (!course) {
        errors.push(cn + '：Classroom 找不到名稱含「' + cn + '」的課程');
        return;
      }
      var topicId = '';
      if (topicName) {
        var hit = classroomTopics_(course.id).filter(function (t) { return String(t.name || '').trim() === topicName; })[0];
        topicId = hit ? hit.topicId : Classroom.Courses.Topics.create({ name: topicName }, course.id).topicId;
      }
      var work = {
        title: title,
        workType: 'ASSIGNMENT',
        state: publish ? 'PUBLISHED' : 'DRAFT',
        maxPoints: maxPoints,
        dueDate: due.dueDate,
        dueTime: due.dueTime
      };
      var desc = String(body.description || '').trim().slice(0, 30000);
      if (desc) work.description = desc;
      if (links.length) work.materials = links.map(function (u) { return { link: { url: u } }; });
      if (topicId) work.topicId = topicId;
      var res = Classroom.Courses.CourseWork.create(work, course.id);
      created.push({ className: cn, courseName: course.name, title: res.title || title, link: res.alternateLink || '', state: res.state || work.state });
    } catch (err) {
      var msg = String(err && err.message ? err.message : err);
      errors.push(cn + '：' + (/^CLASSROOM_/.test(msg)
        ? msg.replace(/^CLASSROOM_[A-Z_]+：/, '')
        : '建立失敗，請在 Apps Script 執行 authorizeClassroom 重新允許「管理作業與主題」權限'));
    }
  });
  if (!created.length && errors.length) throw new Error('CLASSROOM_DENIED：' + errors.join('；'));
  return { ok: true, created: created, errors: errors, linksUsed: links.length };
}

function seatTwo_(seat) {
  var s = String(seat == null ? '' : seat).trim();
  return /^\d+$/.test(s) ? ('0' + Number(s)).slice(-2) : s;
}

/**
 * 把網站算好的分數（百分制）寫成 Classroom 草稿分數，老師自己在 Classroom 按「發還」。
 * Google 只讓程式改「同一個專案建立的作業」（網站「新增 Classroom 作業」建的）；已發還分數的不覆蓋。
 * 作業滿分不是 100 時依比例換算。
 */
function writeClassroomDraftGradesApi_(body) {
  body = body || {};
  var cn = String(body.className || '').trim();
  var want = String(body.title || '').replace(/\s+/g, ' ').trim();
  var scores = body.scores || {};
  if (!/^\d{3}$/.test(cn) || !want) throw new Error('請選班級與講義');
  var seats = Object.keys(scores).filter(function (k) { return isFinite(Number(scores[k])); });
  if (!seats.length) throw new Error('沒有要寫入的分數');
  var found = null;
  var notOurs = false;
  classroomCoursesForClass_(cn).forEach(function (course) {
    if (found) return;
    classroomListAll_(function (token) {
      return Classroom.Courses.CourseWork.list(course.id, { courseWorkStates: ['PUBLISHED'], pageSize: 100, pageToken: token || undefined });
    }, 'courseWork').forEach(function (cw) {
      if (found || String(cw.title || '').replace(/\s+/g, ' ').trim() !== want) return;
      if (cw.associatedWithDeveloper) found = { course: course, cw: cw };
      else notOurs = true;
    });
  });
  if (!found) {
    throw new Error(notOurs
      ? 'CLASSROOM_NOT_OURS：Classroom 的「' + want + '」不是用網站「新增 Classroom 作業」建立的，Google 不讓程式寫分數，請用輸入用清單在 Classroom 手動輸入'
      : 'CLASSROOM_NO_COURSE：Classroom 找不到 ' + cn + ' 班已發布的「' + want + '」');
  }
  var course = found.course;
  var cw = found.cw;
  var max = Number(cw.maxPoints) || 100;
  var seatOf = {};
  classroomListAll_(function (token) {
    return Classroom.Courses.Students.list(course.id, { pageSize: 100, pageToken: token || undefined });
  }, 'students').forEach(function (s) {
    var code = classroomSeatCode_(s.profile);
    if (code && code.slice(0, 3) === cn) seatOf[s.userId] = code.slice(4);
  });
  var subBySeat = {};
  classroomListAll_(function (token) {
    return Classroom.Courses.CourseWork.StudentSubmissions.list(course.id, cw.id, { pageSize: 100, pageToken: token || undefined });
  }, 'studentSubmissions').forEach(function (sub) {
    var seat = seatOf[sub.userId];
    if (seat) subBySeat[seat] = sub;
  });
  var report = {
    ok: true, className: cn, title: cw.title, courseName: course.name, maxPoints: max,
    written: 0, same: 0, returned: [], noSubmission: [], failed: []
  };
  seats.forEach(function (raw) {
    var seat = seatTwo_(raw);
    var sub = subBySeat[seat];
    if (!sub) {
      report.noSubmission.push(seat);
      return;
    }
    if (sub.assignedGrade != null) {
      report.returned.push(seat);
      return;
    }
    var pts = Math.round(Math.max(0, Math.min(100, Number(scores[raw]))) * max / 100 * 10) / 10;
    if (sub.draftGrade != null && Number(sub.draftGrade) === pts) {
      report.same += 1;
      return;
    }
    try {
      Classroom.Courses.CourseWork.StudentSubmissions.patch({ draftGrade: pts }, course.id, cw.id, sub.id, { updateMask: 'draftGrade' });
      report.written += 1;
    } catch (err) {
      var msg = String(err && err.message ? err.message : err);
      report.failed.push(seat + (/ProjectPermissionDenied|developer project/i.test(msg) ? '（不是網站建立的作業）' : ''));
    }
  });
  report.failed = report.failed.slice(0, 40);
  return report;
}

/* ===== AI 檢查學習講義（Gemini；只讀 Classroom 與雲端硬碟，結果寫在成績庫的「AI作業檢查」工作表） ===== */

var AI_CHECK_SHEET_ = 'AI作業檢查';
var AI_CHECK_HEADERS_ = ['班級', '講義', '座號', '狀態', '寫完', '錯題原因', '照片清楚', 'AI 說明',
  '繳交時間', '繳交日', '期限日', 'Classroom 分數', '檔案', '嘗試次數', '檢查時間', '問題照片'];
var AI_CHECK_JOB_KEY_ = 'AI_CHECK_JOB';
var AI_CHECK_RUNNING_KEY_ = 'AI_CHECK_RUNNING';
// 最新最強優先（Gemini 4：Carbon 最強 → Neon 又快又強 → Helium 省額度），再退到 3.x 備援。
// 2.5／2.0 系列官方已淘汰或關閉，不再使用。GEMINI_MODEL 屬性可手動覆寫（會排在最前面）。
var AI_MODELS_ = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-helium', 'gemini-3.8-flash', 'gemini-flash-latest'];
var AI_MIN_GAP_MS_ = 7000;
var AI_MAX_BYTES_ = 15 * 1024 * 1024;

function taipeiTime_(d, fmt) {
  return Utilities.formatDate(d, 'Asia/Taipei', fmt || 'yyyy-MM-dd HH:mm');
}

/** Classroom 的期限是 UTC；換成台灣日期。沒有時間只有日期時直接用那天。 */
function classroomDueKey_(cw) {
  var dd = cw && cw.dueDate;
  if (!dd || !dd.year) return '';
  function pad(n) { return ('0' + n).slice(-2); }
  if (!cw.dueTime) return dd.year + '-' + pad(dd.month) + '-' + pad(dd.day);
  var t = cw.dueTime;
  return taipeiTime_(new Date(Date.UTC(dd.year, dd.month - 1, dd.day, t.hours || 0, t.minutes || 0)), 'yyyy-MM-dd');
}

/** 學生繳交紀錄裡所有「按繳交」時間（ISO），由早到晚。 */
function classroomTurnInTimes_(sub) {
  return (sub && sub.submissionHistory || []).filter(function (h) {
    return h && h.stateHistory && h.stateHistory.state === 'TURNED_IN' && h.stateHistory.stateTimestamp;
  }).map(function (h) { return String(h.stateHistory.stateTimestamp); }).sort();
}

/** 學生第一次按「繳交」的時間（ISO）；沒按過回空字串。 */
function classroomFirstTurnIn_(sub) {
  var times = classroomTurnInTimes_(sub);
  return times[0] || '';
}

/**
 * 目前仍算「有繳交」的時間：只有 Classroom 狀態是 TURNED_IN 才算。
 * 老師退回空白後狀態變回已指派／已退回時回空（網站視為缺交）；
 * 學生再按繳交後用「最近一次」繳交時間算遲交。
 */
function classroomActiveTurnIn_(sub) {
  if (!sub || sub.state !== 'TURNED_IN') return '';
  var times = classroomTurnInTimes_(sub);
  return times.length ? times[times.length - 1] : (sub.updateTime ? String(sub.updateTime) : '');
}

/** 讀這班這份講義：每位學生的繳交時間、Classroom 分數與上傳的檔案（不含姓名）。 */
function classroomHandoutTargets_(className, title) {
  var cn = String(className || '').trim();
  var want = String(title || '').replace(/\s+/g, ' ').trim();
  if (!/^\d{3}$/.test(cn) || !want) throw new Error('請選班級與講義');
  if (typeof Classroom === 'undefined') throw new Error('CLASSROOM_SERVICE_OFF：Apps Script 還沒加入 Google Classroom API 服務');
  var courses = classroomListAll_(function (token) {
    return Classroom.Courses.list({ teacherId: 'me', courseStates: ['ACTIVE'], pageSize: 100, pageToken: token || undefined });
  }, 'courses').filter(function (c) {
    return (String(c.name || '') + ' ' + String(c.section || '')).indexOf(cn) >= 0;
  });
  for (var i = 0; i < courses.length; i++) {
    var course = courses[i];
    var cw = classroomListAll_(function (token) {
      return Classroom.Courses.CourseWork.list(course.id, { courseWorkStates: ['PUBLISHED'], pageSize: 100, pageToken: token || undefined });
    }, 'courseWork').filter(function (w) {
      return String(w.title || '').replace(/\s+/g, ' ').trim() === want;
    })[0];
    if (!cw) continue;
    var codeOf = {};
    classroomListAll_(function (token) {
      return Classroom.Courses.Students.list(course.id, { pageSize: 100, pageToken: token || undefined });
    }, 'students').forEach(function (s) {
      var code = classroomSeatCode_(s.profile);
      if (code && code.slice(0, 3) === cn) codeOf[s.userId] = code.slice(4);
    });
    var students = [];
    classroomListAll_(function (token) {
      return Classroom.Courses.CourseWork.StudentSubmissions.list(course.id, cw.id, { pageSize: 100, pageToken: token || undefined });
    }, 'studentSubmissions').forEach(function (sub) {
      var seat = codeOf[sub.userId];
      if (!seat) return;
      var files = ((sub.assignmentSubmission && sub.assignmentSubmission.attachments) || []).filter(function (a) {
        return a && a.driveFile && a.driveFile.id;
      }).map(function (a) {
        return { id: a.driveFile.id, title: String(a.driveFile.title || '').slice(0, 80), link: a.driveFile.alternateLink || '' };
      });
      students.push({
        seat: seat,
        state: sub.state || '',
        // 缺交標 0 分不算已打完，補交後「檢查新繳交的」才會再查
        graded: classroomAiAlreadyGraded_(sub),
        grade: sub.assignedGrade != null ? sub.assignedGrade : (sub.draftGrade != null ? '草稿 ' + sub.draftGrade : ''),
        // 只認目前仍是已繳交；退回／標缺交後清空，再交才用最近一次時間
        turnedInAt: classroomActiveTurnIn_(sub),
        everTurnedIn: !!classroomFirstTurnIn_(sub),
        files: files
      });
    });
    students.sort(function (a, b) { return Number(a.seat) - Number(b.seat); });
    return { courseName: course.name, title: cw.title, dueKey: classroomDueKey_(cw), students: students };
  }
  throw new Error('CLASSROOM_NO_COURSE：Classroom 找不到 ' + cn + ' 班的「' + want + '」');
}

function aiCheckSheet_() {
  var sheet = ensureSheetWithHeaders_(getSs_(), AI_CHECK_SHEET_, AI_CHECK_HEADERS_);
  // 純文字，日期與座號才不會被試算表自動轉格式
  sheet.getRange(1, 1, sheet.getMaxRows(), AI_CHECK_HEADERS_.length).setNumberFormat('@');
  return sheet;
}

function aiCheckRows_(sheet) {
  var last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, AI_CHECK_HEADERS_.length).getValues().map(function (row, i) {
    return { rowIndex: i + 2, values: row };
  });
}

function aiCheckKeyOf_(values) {
  return String(values[0]) + '|' + String(values[1]);
}

/** 開始檢查：列出全班、先跑一小段，其餘交給每分鐘的觸發器慢慢跑（配合免費額度）。 */
function aiFileIds_(json) {
  try {
    return (JSON.parse(String(json || '[]')) || []).map(function (f) { return f.id; }).join(',');
  } catch (err) {
    return '';
  }
}

/**
 * 讀 Classroom 更新名單。recheck 不是 true 時，之前 AI 檢查過、照片沒換、繳交時間也沒變的沿用舊結果；
 * 新繳交、換照片、被退回後再交的會重新送 AI（省額度）。
 * 老師把空白退回並在 Classroom 標缺交後，改記「缺交」，不再沿用「沒有檔案先算有交」；
 * 學生再按繳交後，「檢查新繳交的」會重送 AI。
 */
function startHandoutCheckApi_(className, title, recheck) {
  if (!PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY')) {
    throw new Error('AI_NO_KEY：還沒設定 Gemini 金鑰。請到 Apps Script「專案設定 → 指令碼屬性」新增 GEMINI_API_KEY');
  }
  var q = queueHandoutCheck_(className, title, recheck);
  var props = PropertiesService.getScriptProperties();
  props.setProperty(AI_CHECK_JOB_KEY_, JSON.stringify({ className: q.className, title: q.title, startedAt: taipeiTime_(new Date()), lastError: '' }));
  props.deleteProperty(AI_CHECK_RUNNING_KEY_);
  if (q.toCheck) {
    ensureAiCheckTrigger_();
    processHandoutCheck_(10000);
  }
  var result = getHandoutCheckApi_(q.className, q.title);
  result.reused = q.reused;
  result.newChecks = q.toCheck;
  return result;
}

/** 每分鐘的檢查觸發器（重建一個）；沒有觸發器權限時，只能靠網頁按「重新整理」時順便跑。 */
function ensureAiCheckTrigger_() {
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) {
      if (t.getHandlerFunction() === 'runHandoutCheck') ScriptApp.deleteTrigger(t);
    });
    ScriptApp.newTrigger('runHandoutCheck').timeBased().everyMinutes(1).create();
  } catch (ignore) {}
}

/** 讀 Classroom 把這班這份講義的名單寫進「AI作業檢查」（待檢查的交給每分鐘觸發器）；回傳要新送 AI 的人數。 */
function queueHandoutCheck_(className, title, recheck) {
  var target = classroomHandoutTargets_(className, title);
  var cn = String(className).trim();
  var key = cn + '|' + target.title;
  var sheet = aiCheckSheet_();
  var rows = aiCheckRows_(sheet);
  var prevBySeat = {};
  for (var r = rows.length - 1; r >= 0; r--) {
    if (aiCheckKeyOf_(rows[r].values) !== key) continue;
    prevBySeat[String(rows[r].values[2])] = rows[r].values;
    sheet.deleteRow(rows[r].rowIndex);
  }
  var now = taipeiTime_(new Date());
  var reused = 0;
  var add = target.students.map(function (s) {
    // 只送「目前仍是已繳交、還沒打完分數、有上傳檔案」的人給 AI。
    // 曾按繳交→退回／標缺交＝「缺交」；從頭沒按過＝「未繳」（畫面都可能寫缺交，這裡要分開）
    var status = s.graded ? '已有分數'
      : s.turnedInAt ? (s.files.length ? '待檢查' : '沒有檔案')
        : (s.everTurnedIn ? '缺交' : (s.files.length ? '未按繳交' : '未繳'));
    var filesJson = JSON.stringify(s.files);
    var turnedAt = s.turnedInAt ? taipeiTime_(new Date(s.turnedInAt)) : '';
    var turnedKey = s.turnedInAt ? taipeiTime_(new Date(s.turnedInAt), 'yyyy-MM-dd') : '';
    var verdict = ['', '', '', ''];
    var problems = '';
    var checkedAt = now;
    var prev = prevBySeat[String(s.seat)];
    // 沿用條件：同一組檔案＋同一筆繳交時間（退回後再交即使照片相同也要重查）
    if (status === '待檢查' && !recheck && prev && /^(通過|未通過|需確認|讀取失敗)$/.test(String(prev[3])) &&
        aiFileIds_(prev[12]) === aiFileIds_(filesJson) &&
        String(prev[8] || '') === turnedAt) {
      status = String(prev[3]);
      verdict = [prev[4], prev[5], prev[6], prev[7]];
      problems = String(prev[15] || '');
      checkedAt = String(prev[14] || now);
      reused += 1;
    }
    return [cn, target.title, s.seat, status, verdict[0], verdict[1], verdict[2], verdict[3],
      turnedAt, turnedKey,
      target.dueKey, s.grade === '' ? '' : String(s.grade), filesJson, '0', checkedAt, problems];
  });
  if (add.length) sheet.getRange(sheet.getLastRow() + 1, 1, add.length, AI_CHECK_HEADERS_.length).setValues(add);
  var toCheck = add.filter(function (row) { return row[3] === '待檢查'; }).length;
  return { className: cn, title: target.title, toCheck: toCheck, reused: reused, students: add.length };
}

/** 觸發器每分鐘呼叫：檢查還沒檢查的學生，全部做完就移除觸發器。 */
function runHandoutCheck() {
  processHandoutCheck_(240000);
}

function processHandoutCheck_(budgetMs) {
  var started = Date.now();
  var props = PropertiesService.getScriptProperties();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    var runningAt = Number(props.getProperty(AI_CHECK_RUNNING_KEY_) || 0);
    if (runningAt && Date.now() - runningAt < 6 * 60 * 1000) return;
    props.setProperty(AI_CHECK_RUNNING_KEY_, String(Date.now()));
  } finally {
    lock.releaseLock();
  }
  var job = {};
  try {
    job = JSON.parse(props.getProperty(AI_CHECK_JOB_KEY_) || '{}');
    var apiKey = String(props.getProperty('GEMINI_API_KEY') || '').trim();
    var sheet = aiCheckSheet_();
    var pending = aiCheckRows_(sheet).filter(function (row) { return row.values[3] === '待檢查'; });
    // 至少檢查一位；過了預算就不再開始下一位（一位最多約 1 分鐘，觸發器上限 6 分鐘）
    for (var i = 0; i < pending.length; i++) {
      if (i > 0 && Date.now() - started > budgetMs) break;
      var lastCall = Number(props.getProperty('AI_LAST_CALL') || 0);
      var wait = lastCall + AI_MIN_GAP_MS_ - Date.now();
      if (wait > 0) Utilities.sleep(wait);
      var row = pending[i];
      var v = row.values.slice();
      props.setProperty('AI_LAST_CALL', String(Date.now()));
      try {
        var verdict = checkHandoutFiles_(apiKey, String(v[1]), JSON.parse(String(v[12] || '[]')));
        v[3] = verdict.status;
        v[4] = verdict.allAnswered;
        v[5] = verdict.reasons;
        v[6] = verdict.readable;
        v[7] = verdict.note;
        v[15] = verdict.problemFiles || '';
        job.lastError = '';
      } catch (err) {
        var msg = String(err && err.message ? err.message : err);
        if (/^AI_RATE/.test(msg)) {
          job.lastError = 'AI 免費額度暫時用完，會自動等一下再繼續';
          break;
        }
        if (/^AI_(BAD_KEY|DENIED)/.test(msg)) {
          job.lastError = msg.replace(/^AI_[A-Z_]+：/, '');
          break;
        }
        v[13] = String(Number(v[13] || 0) + 1);
        if (Number(v[13]) >= 3) {
          v[3] = '讀取失敗';
          v[7] = safeAiText_(msg.replace(/^AI_[A-Z_]+：/, ''));
        }
      }
      v[14] = taipeiTime_(new Date());
      sheet.getRange(row.rowIndex, 1, 1, AI_CHECK_HEADERS_.length).setValues([v]);
    }
    var left = aiCheckRows_(sheet).some(function (row) { return row.values[3] === '待檢查'; });
    if (!left) {
      try {
        ScriptApp.getProjectTriggers().forEach(function (t) {
          if (t.getHandlerFunction() === 'runHandoutCheck') ScriptApp.deleteTrigger(t);
        });
      } catch (ignore) {}
    }
  } finally {
    props.setProperty(AI_CHECK_JOB_KEY_, JSON.stringify(job));
    props.deleteProperty(AI_CHECK_RUNNING_KEY_);
  }
}

/** 給網頁看的文字：去掉英文權限字眼（前端會誤判成 /exec 權限問題），限制長度。 */
function safeAiText_(text) {
  return String(text || '').replace(/permission|access denied|does not have/ig, '').slice(0, 200);
}

/** 讀學生上傳的照片／PDF（只讀），交給 AI 判斷。 */
function checkHandoutFiles_(apiKey, title, files) {
  var parts = [{ text: handoutCheckPrompt_(title) }];
  var total = 0;
  var skipped = 0;
  var sent = 0;
  (files || []).slice(0, 8).forEach(function (f, i) {
    var blob = handoutFileBlob_(f.id);
    if (!blob) {
      skipped += 1;
      return;
    }
    var size = blob.getBytes().length;
    if (total + size > AI_MAX_BYTES_) {
      skipped += 1;
      return;
    }
    total += size;
    sent += 1;
    parts.push({ text: '第 ' + (i + 1) + ' 張：' });
    parts.push({ inline_data: { mime_type: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) } });
  });
  if (!sent) {
    return { status: '讀取失敗', allAnswered: '', reasons: '', readable: '否', note: '上傳的檔案不是照片或 PDF，或打不開' };
  }
  var verdict = aiVerdict_(callGemini_(apiKey, parts));
  if (skipped) verdict.note = (verdict.note ? verdict.note + '；' : '') + '有 ' + skipped + ' 個檔案太大或格式不支援，沒有檢查';
  return verdict;
}

function handoutFileBlob_(id) {
  var file;
  try {
    file = DriveApp.getFileById(id);
  } catch (err) {
    return null;
  }
  var mime = String(file.getMimeType() || '');
  if (/^application\/vnd\.google-apps\./.test(mime)) {
    try { return file.getAs('application/pdf'); } catch (err) { return null; }
  }
  if (!/^image\//.test(mime) && mime !== 'application/pdf') return null;
  if (/^image\//.test(mime) && file.getSize() > 4 * 1024 * 1024) {
    var small = driveThumbnail_(id);
    if (small) return small;
  }
  return file.getBlob();
}

/** 很大的手機照片改用雲端硬碟產生的 2000px 縮圖，字跡仍看得清楚、也不會超過 AI 上傳上限。 */
function driveThumbnail_(id) {
  try {
    var auth = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() };
    var meta = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?fields=thumbnailLink',
      { headers: auth, muteHttpExceptions: true });
    if (meta.getResponseCode() !== 200) return null;
    var link = JSON.parse(meta.getContentText()).thumbnailLink;
    if (!link) return null;
    var img = UrlFetchApp.fetch(link.replace(/=s\d+$/, '=s2000'), { headers: auth, muteHttpExceptions: true });
    return img.getResponseCode() === 200 ? img.getBlob().setContentType('image/jpeg') : null;
  } catch (err) {
    return null;
  }
}

function handoutCheckPrompt_(title) {
  return [
    '你是國中理化老師的助教。下面是學生把紙本作業「' + title + '」拍照或掃描後上傳的檔案（可能有好幾頁）。',
    '只根據看得到的內容判斷，不要猜，也不要評分答案對錯。',
    '【最重要】寧可放過、不要冤枉：字跡、角度、光線讓你拿不定時，仍把 all_answered、corrections_ok 設為 true，confident 設為 false；不要把「好像空白」「好像沒寫原因」寫進 missing／wrong_without_reason。只有非常確定才標問題。',
    '請檢查：',
    '1. readable：只有完全看不出作答（嚴重模糊、全黑、空白頁）才＝false；略糊但還看得出字＝true，並把 confident 設 false。',
    '2. same_handout：上傳的是不是這份講義（明顯是別份作業或無關照片＝false）。',
    '3. all_answered：每一個需要學生作答的格子、空格、題目是否都有寫答案。只有非常確定是空白、只寫題號、明顯沒寫完才＝false，並把題號列到 missing；拿不定就＝true、missing 留空。',
    '   例題、好題示例也要學生寫。只有已經印好答案或解析的地方、標題與說明文字不用寫。',
    '   上傳的檔案依序標成「第 1 張、第 2 張…」。missing 與 wrong_without_reason 的每一項寫成「第N張 頁碼或位置 題號」。',
    '4. 找出被標成錯的題目（紅筆打叉、圈起來、旁邊有改正、明顯改過答案）。wrong_count＝錯題數；不確定有沒有打叉就當沒有錯題。',
    '5. 每一題錯題旁邊（或講義的訂正區）是否有寫「錯誤原因」（為什麼錯、哪個觀念錯；只寫正確答案不算）。只有非常確定缺原因才列入 wrong_without_reason。',
    '6. corrections_ok：所有錯題都有寫錯誤原因＝true；沒有錯題也＝true；拿不定＝true。',
    '7. confident：照片角度、字跡讓你沒把握時＝false（此時 all_answered／corrections_ok 仍應為 true）。',
    '8. note：用繁體中文一兩句話。都沒問題就寫「都有寫完、錯題都有原因」；沒把握就寫「把握較低，建議抽查」。不要寫學生姓名。',
    '9. problem_files：只有非常確定有問題（沒寫完、錯題沒寫原因、完全看不清楚）的第幾張；拿不定就是 []。',
    '只回傳 JSON：{"readable":true,"same_handout":true,"all_answered":true,"missing":[],"wrong_count":0,"wrong_without_reason":[],"corrections_ok":true,"confident":true,"note":"","problem_files":[]}'
  ].join('\n');
}

/** 呼叫 Gemini；模型名稱會隨時間更新，找不到就換下一個並記住能用的。 */
function callGemini_(apiKey, parts) {
  var props = PropertiesService.getScriptProperties();
  // GEMINI_MODEL 手動覆寫 → 預設清單（最新最強優先）→ 上次成功的（放最後，避免舊快取蓋掉新模型）
  var models = [props.getProperty('GEMINI_MODEL')].concat(AI_MODELS_).concat([props.getProperty('AI_MODEL_OK')])
    .filter(function (m, i, arr) { return m && arr.indexOf(m) === i; });
  var rateLimited = false;
  var lastDenied = null;
  var body = JSON.stringify({
    contents: [{ role: 'user', parts: parts }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json' }
  });
  for (var i = 0; i < models.length; i++) {
    var res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + models[i] + ':generateContent', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': apiKey },
      payload: body,
      muteHttpExceptions: true
    });
    var code = res.getResponseCode();
    if (code === 200) {
      props.setProperty('AI_MODEL_OK', models[i]);
      var data = JSON.parse(res.getContentText());
      var cand = (data.candidates || [])[0];
      return ((cand && cand.content && cand.content.parts) || []).map(function (p) { return p.text || ''; }).join('');
    }
    if (code === 404) continue;
    var text = res.getContentText();
    // 最新模型這組金鑰可能還沒開放或額度是 0：換下一個較舊的試，全部都被限流才算額度用完
    if (code === 429) {
      rateLimited = true;
      continue;
    }
    var modelDenied = (code === 400 || code === 403) &&
      /model/i.test(text) && !/API_KEY_INVALID|API key not valid|API_KEY_EXPIRED|API_KEY_SERVICE_BLOCKED|SERVICE_DISABLED|HTTP_REFERRER_BLOCKED|IP_ADDRESS_BLOCKED/i.test(text);
    if (modelDenied && i < models.length - 1) {
      lastDenied = models[i] + ' HTTP ' + code + ' ' + text;
      continue;
    }
    props.setProperty('AI_LAST_ERROR_RAW', (models[i] + ' HTTP ' + code + ' ' + text).slice(0, 2000));
    throw new Error(geminiErrorText_(code, text));
  }
  if (rateLimited) throw new Error('AI_RATE：額度暫時用完');
  if (lastDenied) props.setProperty('AI_LAST_ERROR_RAW', lastDenied.slice(0, 2000));
  throw new Error('AI_ERROR：找不到可用的 Gemini 模型，請在指令碼屬性加 GEMINI_MODEL 指定模型名稱');
}

/** Gemini 拒絕的原因翻成老師看得懂的中文（原文另存在指令碼屬性 AI_LAST_ERROR_RAW）。 */
function geminiErrorText_(code, text) {
  var err = {};
  try { err = JSON.parse(text).error || {}; } catch (ignore) {}
  var reasons = (err.details || []).map(function (d) { return d && d.reason; }).filter(Boolean).join(',');
  var all = String(err.status || '') + ' ' + reasons + ' ' + String(err.message || text || '');
  if (/API_KEY_INVALID|API key not valid|API_KEY_EXPIRED/i.test(all)) {
    return 'AI_BAD_KEY：Gemini 金鑰不正確或已過期，請到 AI Studio 重新複製，貼到指令碼屬性 GEMINI_API_KEY';
  }
  if (/free tier is not available|set up billing/i.test(all)) {
    return 'AI_DENIED：這組金鑰所屬的專案不能用 Gemini 免費方案（學校帳號常見）。請改用個人 Gmail 到 AI Studio 建立新專案與金鑰，或替這個專案設定付款改用付費方案';
  }
  if (/HTTP_REFERRER_BLOCKED|IP_ADDRESS_BLOCKED|ANDROID_APP_BLOCKED|IOS_APP_BLOCKED/i.test(all)) {
    return 'AI_DENIED：這組金鑰設了「應用程式限制」（只允許某些網站），Apps Script 呼叫會被擋。請到 Google Cloud「憑證」把這組金鑰的應用程式限制改成「無」';
  }
  if (/API_KEY_SERVICE_BLOCKED/i.test(all)) {
    return 'AI_DENIED：這組金鑰設了「API 限制」，沒有勾 Generative Language API。請到 Google Cloud「憑證」把它加進允許的 API，或改成不限制';
  }
  if (/SERVICE_DISABLED|has not been used in project|is disabled/i.test(all)) {
    return 'AI_DENIED：金鑰所屬的專案還沒啟用 Generative Language API。請到 Google Cloud 主控台啟用後等幾分鐘再試，或直接在 AI Studio 重新建立金鑰';
  }
  if (/location is not supported|FAILED_PRECONDITION/i.test(all)) {
    return 'AI_DENIED：Gemini 免費方案在這個地區或帳號不能用，請改用個人帳號在 AI Studio 申請的金鑰';
  }
  if (code === 403) {
    return 'AI_DENIED：Google 拒絕這組金鑰使用 Gemini。請在 Apps Script 執行 testGemini 看原因；若是學校帳號申請的金鑰，請改用個人帳號在 AI Studio 申請';
  }
  return 'AI_ERROR：AI 回應錯誤（HTTP ' + code + (err.status ? '，' + err.status : '') + '）';
}

/** AI 回覆 → 工作表一列要寫的內容。 */
function aiVerdict_(text) {
  var raw = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  var j;
  try {
    j = JSON.parse(raw);
  } catch (err) {
    var m = raw.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('AI_ERROR：AI 回覆看不懂');
    j = JSON.parse(m[0]);
  }
  function list(a) { return (Array.isArray(a) ? a : []).map(String).filter(Boolean).slice(0, 12).join('、'); }
  var readable = j.readable !== false && j.same_handout !== false;
  var answered = j.all_answered === true;
  var reasonsOk = j.corrections_ok === true;
  var pass = readable && answered && reasonsOk;
  // 沒把握寧可給通過（不扣分、不標需確認）；舊列「需確認」仍可由前端顯示
  var status = !pass ? '未通過' : '通過';
  var wrongCount = Number(j.wrong_count) || 0;
  var missingReasons = list(j.wrong_without_reason);
  var note = safeAiText_(j.note || '');
  if (j.same_handout === false && note.indexOf('講義') < 0) note = '上傳的好像不是這份講義。' + note;
  if (pass && j.confident === false && note.indexOf('把握') < 0) {
    note = (note ? note + '；' : '') + '把握較低，建議抽查';
  }
  var problemFiles = (Array.isArray(j.problem_files) ? j.problem_files : []).map(Number)
    .filter(function (n) { return n >= 1 && n <= 8; });
  return {
    status: status,
    problemFiles: pass ? '' : problemFiles.join(','),
    allAnswered: answered ? '是' : ('否' + (list(j.missing) ? '：' + list(j.missing) : '')),
    reasons: wrongCount ? (reasonsOk ? '錯 ' + wrongCount + ' 題都有原因' : '缺原因：' + (missingReasons || '有錯題沒寫')) : (reasonsOk ? '沒有錯題' : '缺原因'),
    readable: readable ? '是' : '否',
    note: note
  };
}

function getHandoutCheckApi_(className, title) {
  var cn = String(className || '').trim();
  var want = String(title || '').replace(/\s+/g, ' ').trim();
  var props = PropertiesService.getScriptProperties();
  var job = {};
  try { job = JSON.parse(props.getProperty(AI_CHECK_JOB_KEY_) || '{}'); } catch (ignore) {}
  var sheet = getSs_().getSheetByName(AI_CHECK_SHEET_);
  var rows = sheet ? aiCheckRows_(sheet).filter(function (row) {
    return String(row.values[0]) === cn && String(row.values[1]).replace(/\s+/g, ' ').trim() === want;
  }) : [];
  var students = rows.map(function (row) {
    var v = row.values;
    var files = [];
    try { files = JSON.parse(String(v[12] || '[]')); } catch (ignore) {}
    var problems = String(v[15] || '').split(',').map(Number).filter(Boolean);
    return {
      seat: String(v[2]).replace(/^'/, ''), status: String(v[3]), allAnswered: String(v[4]), reasons: String(v[5]),
      readable: String(v[6]), note: safeAiText_(v[7]), turnedInAt: String(v[8]), turnedKey: String(v[9]),
      dueKey: String(v[10]), classroomGrade: String(v[11]),
      files: files.map(function (f, i) {
        return { id: f.id, title: f.title, link: f.link, no: i + 1, problem: problems.indexOf(i + 1) >= 0 };
      }),
      checkedAt: String(v[14])
    };
  });
  var pending = students.filter(function (s) { return s.status === '待檢查'; }).length;
  var sameJob = job.className === cn && String(job.title || '').replace(/\s+/g, ' ').trim() === want;
  return {
    ok: true,
    className: cn,
    title: want,
    students: students,
    pending: pending,
    startedAt: sameJob ? job.startedAt || '' : '',
    lastError: sameJob ? safeAiText_(job.lastError || '') : ''
  };
}

/** 網頁按「重新整理」時：還有沒檢查的就順便跑一小段（觸發器失效時也能慢慢做完）。 */
function refreshHandoutCheckApi_(className, title) {
  var props = PropertiesService.getScriptProperties();
  var lastCall = Number(props.getProperty('AI_LAST_CALL') || 0);
  var result = getHandoutCheckApi_(className, title);
  // 觸發器在跑就不要在這次請求裡呼叫 AI（會卡住網頁其他存檔）；觸發器失效 5 分鐘以上才補跑一位
  var hasTrigger = false;
  try {
    hasTrigger = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'runHandoutCheck'; });
  } catch (ignore) {}
  var idle = Date.now() - lastCall;
  if (result.pending && (hasTrigger ? idle > 5 * 60 * 1000 : idle > 90 * 1000)) {
    processHandoutCheck_(10000);
    result = getHandoutCheckApi_(className, title);
  }
  return result;
}

/** 在編輯器執行：確認 Gemini 金鑰能用、用的是哪個模型。 */
function testGemini() {
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('指令碼屬性沒有 GEMINI_API_KEY');
  Logger.log('金鑰長度 ' + key.trim().length + '，開頭 ' + key.trim().slice(0, 4) + '…');
  try {
    var text = callGemini_(key.trim(), [{ text: '只回傳 JSON：{"ok":true,"msg":"金鑰可以用"}' }]);
    Logger.log('成功｜模型：' + PropertiesService.getScriptProperties().getProperty('AI_MODEL_OK') + '｜回覆：' + text);
  } catch (err) {
    Logger.log('失敗：' + String(err && err.message || err).replace(/^AI_[A-Z_]+：/, ''));
    Logger.log('Google 原始回覆：' + (PropertiesService.getScriptProperties().getProperty('AI_LAST_ERROR_RAW') || '（沒有）'));
  }
}

/** 從另一份「上課課表」試算表讀取最新內容（只讀，不寫入）。 */
function readTimetable_() {
  var id = String(TIMETABLE_SPREADSHEET_ID || '').trim();
  if (!id) throw new Error('尚未設定課表試算表 ID');
  var ss;
  try {
    ss = SpreadsheetApp.openById(id);
  } catch (err) {
    throw new Error('打不開課表試算表，請確認部署帳號有權限開啟該檔：' + (err && err.message ? err.message : err));
  }
  var sheets = ss.getSheets().map(function (sh) {
    var range = sh.getDataRange();
    var values = range ? range.getDisplayValues() : [];
    return {
      name: sh.getName(),
      gid: String(sh.getSheetId()),
      values: values
    };
  }).filter(function (sheet) {
    return sheet.values && sheet.values.length;
  });
  if (!sheets.length) throw new Error('課表試算表目前是空的');
  return {
    ok: true,
    title: ss.getName() || '上課課表',
    url: ss.getUrl(),
    source: 'google',
    fetchedAt: new Date().toISOString(),
    sheets: sheets
  };
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function getCloudStore() {
  var ss = getSs_();
  var sheet = ensureCloudSheet_(ss);
  // 拿鎖讀，避免讀到 putStore 寫到一半的分段
  var json = withLock_(function () { return readCloudChunks_(sheet); });
  if (json) {
    try {
      var store = JSON.parse(json);
      healStoreGroupsInPlace_(ss, store);
      healStoreGroupsFromHistory_(store);
      return { ok: true, empty: false, store: store };
    } catch (err) {
      throw new Error('雲端資料損壞，請從備份還原');
    }
  }
  return { ok: true, empty: true, store: null };
}

var STORE_AT_CACHE_KEY_ = 'storeUpdatedAt';

function noteStoreUpdated_(at) {
  try {
    CacheService.getScriptCache().put(STORE_AT_CACHE_KEY_, String(at || ''), 21600);
  } catch (ignore) {}
}

function getCloudStoreMeta() {
  var cached = null;
  try { cached = CacheService.getScriptCache().get(STORE_AT_CACHE_KEY_); } catch (ignore) {}
  if (cached) return { ok: true, empty: false, updatedAt: cached };
  var ss = getSs_();
  var sheet = ss.getSheetByName(SHEETS.CLOUD);
  if (!sheet) return { ok: true, empty: true, updatedAt: '' };
  var at = String(sheet.getRange(2, 3).getValue() || '').trim();
  if (at) {
    noteStoreUpdated_(at);
    return { ok: true, empty: false, updatedAt: at };
  }
  var json = readCloudChunks_(sheet);
  if (!json) return { ok: true, empty: true, updatedAt: '' };
  try {
    at = String((JSON.parse(json) || {}).updatedAt || '');
  } catch (err) {
    at = '';
  }
  if (at) {
    try { sheet.getRange(2, 3).setValue(at); } catch (ignore) {}
  }
  return { ok: true, empty: false, updatedAt: at };
}

function putCloudStore(store) {
  if (!store || typeof store !== 'object') {
    throw new Error('沒有可儲存的資料');
  }
  return withLock_(function () {
    var ss = getSs_();
    ensureSheetsOnce_(ss);
    var sheet = ensureCloudSheet_(ss);
    var existing = null;
    try {
      var json = readCloudChunks_(sheet);
      existing = json ? JSON.parse(json) : null;
    } catch (readErr) {
      existing = null;
    }
    if (existing) {
      store = mergeProtectCloudStore_(store, existing);
    }
    healStoreGroupsInPlace_(ss, store);
    healStoreGroupsFromHistory_(store);
    store.updatedAt = new Date().toISOString();
    writeCloudChunks_(sheet, JSON.stringify(store), store.updatedAt);
    noteStoreUpdated_(store.updatedAt);
    scheduleReadableSync_(ss, store);
    return { ok: true, updatedAt: store.updatedAt };
  });
}

/** 工作表結構改了就調這個版本，讓 ensureSheets_ 再跑一次。 */
const SHEETS_SCHEMA_VERSION = '2026-10-14';

function ensureSheetsOnce_(ss) {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('SHEETS_READY') === SHEETS_SCHEMA_VERSION) return;
  ensureSheets_(ss);
  props.setProperty('SHEETS_READY', SHEETS_SCHEMA_VERSION);
}

function syncReadableNow_(ss, store) {
  syncVisibleRoster_(ss, store);
  try {
    syncReadableGrades_(ss, store);
  } catch (gradeErr) {}
  try {
    syncReadableConduct_(ss, store);
  } catch (conductErr) {}
}

/** 「常規紀錄」工作表：給人看的副本，每筆一列（已刪除的不列），依班級、日期、時間排。 */
function syncReadableConduct_(ss, store) {
  var sheet = ensureSheetWithHeaders_(ss, SHEETS.CONDUCT, HEADERS.CONDUCT);
  var nameOf = {};
  var classes = (store && store.classes) || {};
  Object.keys(classes).forEach(function (cn) {
    ((classes[cn] && classes[cn].students) || []).forEach(function (s) {
      nameOf[cn + '|' + seatNoValue_(s.seatNo)] = s.name || '';
    });
  });
  var rows = [];
  var conduct = (store && store.conduct) || {};
  Object.keys(conduct).sort().forEach(function (cn) {
    (Array.isArray(conduct[cn]) ? conduct[cn] : []).filter(function (r) {
      return r && !r.deleted && r.date;
    }).sort(function (a, b) {
      return String(a.date + a.at).localeCompare(String(b.date + b.at));
    }).forEach(function (r) {
      var at = r.at ? new Date(r.at) : null;
      rows.push([
        cn,
        String(r.date),
        at && !isNaN(at.getTime()) ? Utilities.formatDate(at, 'Asia/Taipei', 'HH:mm') : '',
        String(r.seatNo || ''),
        nameOf[cn + '|' + seatNoValue_(r.seatNo)] || '',
        String(r.name || ''),
        -(Number(r.points) || 0)
      ]);
    });
  });
  // 日期、座號維持文字，避免被試算表自動轉成日期或數字
  sheet.getRange(2, 1, Math.max(rows.length, 1), 4).setNumberFormat('@');
  rewriteSheetBody_(sheet, HEADERS.CONDUCT, rows);
}

/**
 * 「學生／班級設定／成績／每日加扣」是給人看的副本，整張重寫很慢。
 * 存檔時只排一個約 1 分鐘後的觸發器，連續存檔只會重寫一次。
 */
function scheduleReadableSync_(ss, store) {
  var props = PropertiesService.getScriptProperties();
  var pendingAt = Number(props.getProperty('READABLE_TRIGGER_AT') || 0);
  if (pendingAt && Date.now() - pendingAt < 10 * 60 * 1000) return;
  try {
    deleteReadableTriggers_();
    ScriptApp.newTrigger('refreshReadableSheets').timeBased().after(60 * 1000).create();
    props.setProperty('READABLE_TRIGGER_AT', String(Date.now()));
  } catch (err) {
    // 還沒授權觸發器時退回立即寫出
    syncReadableNow_(ss, store);
  }
}

function deleteReadableTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'refreshReadableSheets') ScriptApp.deleteTrigger(t);
  });
}

/** 觸發器或選單呼叫：依雲端資料重寫「學生／班級設定／成績／每日加扣」。 */
function refreshReadableSheets() {
  var props = PropertiesService.getScriptProperties();
  props.deleteProperty('READABLE_TRIGGER_AT');
  try { deleteReadableTriggers_(); } catch (ignore) {}
  withLock_(function () {
    var ss = getSs_();
    ensureSheets_(ss);
    var json = readCloudChunks_(ensureCloudSheet_(ss));
    if (!json) return;
    syncReadableNow_(ss, JSON.parse(json));
  });
}

/**
 * 老師可在 Apps Script 編輯器選這個函式按「執行」，
 * 從「學生」工作表的「組別」欄把分組寫回雲端 JSON。
 */
function repairGroupsFromStudentSheet() {
  var result = repairGroupsApi_();
  return result && result.message ? result.message : '已嘗試還原分組';
}

function repairGroupsApi_() {
  return withLock_(function () {
    var ss = getSs_();
    ensureSheets_(ss);
    var sheet = ensureCloudSheet_(ss);
    var json = readCloudChunks_(sheet);
    if (!json) throw new Error('雲端還沒有資料');
    var store = JSON.parse(json);
    var fromSheet = healStoreGroupsInPlace_(ss, store);
    var fromHistory = healStoreGroupsFromHistory_(store);
    if (!fromSheet && !fromHistory) {
      return {
        ok: false,
        message: '學生表組別欄與操作紀錄都找不到可還原的分組。請到試算表「檔案 → 版本紀錄」找回有組別的版本，或重新分組。',
        store: store
      };
    }
    store.updatedAt = new Date().toISOString();
    writeCloudChunks_(sheet, JSON.stringify(store), store.updatedAt);
    noteStoreUpdated_(store.updatedAt);
    syncVisibleRoster_(ss, store);
    return {
      ok: true,
      message: '已還原分組（學生表：' + (fromSheet ? '有' : '無') + '，操作紀錄：' + (fromHistory ? '有' : '無') + '）。請重新整理座位表。',
      fromSheet: fromSheet,
      fromHistory: fromHistory,
      updatedAt: store.updatedAt,
      store: store
    };
  });
}

function countAssignMap_(assign) {
  return Object.keys(assign || {}).length;
}

function healStoreGroupsInPlace_(ss, store) {
  if (!store || !store.classes) return false;
  var needsHeal = Object.keys(store.classes).some(function (cn) {
    var room = store.classes[cn];
    if (!room || !(room.students || []).length) return false;
    var groups = room.groups || {};
    if (groups.clearedAt) return false;
    return countAssignMap_(groups.assign || {}) === 0;
  });
  // 讀整張「學生」工作表很慢；分組都在時就不必讀
  if (!needsHeal) return false;
  var sheet = ss.getSheetByName(SHEETS.STUDENTS);
  if (!sheet || sheet.getLastRow() < 2) return false;
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS.STUDENTS.length).getValues();
  var byClass = {};
  values.forEach(function (row) {
    var cn = String(row[0] || '').trim();
    var seat = String(row[1] || '').trim();
    var gid = parseInt(row[7], 10);
    if (!cn || !seat || !isFinite(gid) || gid < 1) return;
    if (!byClass[cn]) byClass[cn] = {};
    byClass[cn][seat] = gid;
  });
  var changed = false;
  Object.keys(byClass).forEach(function (cn) {
    var room = store.classes[cn];
    if (!room) return;
    room.groups = room.groups || { size: 4, assign: {}, scores: {} };
    room.groups.assign = room.groups.assign || {};
    if (countAssignMap_(room.groups.assign) > 0) return;
    if (room.groups.clearedAt) return;
    var assign = byClass[cn];
    if (!countAssignMap_(assign)) return;
    room.groups.assign = assign;
    room.groups.size = room.groups.size || 4;
    room.groups.scores = room.groups.scores || {};
    changed = true;
  });
  return changed;
}

function healStoreGroupsFromHistory_(store) {
  if (!store || !store.classes) return false;
  var changed = false;
  Object.keys(store.classes).forEach(function (cn) {
    var room = store.classes[cn];
    if (!room) return;
    room.groups = room.groups || { size: 4, assign: {}, scores: {} };
    room.groups.assign = room.groups.assign || {};
    if (countAssignMap_(room.groups.assign) > 0) return;
    if (room.groups.clearedAt) return;
    var assign = {};
    (store.history || []).forEach(function (item) {
      if (!item || item.undone) return;
      if (String(item.className || '') !== cn) return;
      if (item.lab) return;
      var gid = parseInt(item.groupId, 10);
      if (!isFinite(gid) || gid < 1) return;
      var seats = (item.seatNos && item.seatNos.length) ? item.seatNos : [];
      seats.forEach(function (seat) {
        var key = String(seat || '').trim();
        if (key) assign[key] = gid;
      });
    });
    if (!countAssignMap_(assign)) return;
    room.groups.assign = assign;
    room.groups.size = room.groups.size || 4;
    room.groups.scores = room.groups.scores || {};
    changed = true;
  });
  return changed;
}

function countCloudScoreMap_(scores) {
  var n = 0;
  Object.keys(scores || {}).forEach(function (seat) {
    var v = scores[seat];
    if (v === '' || v == null) return;
    n += 1;
  });
  return n;
}

function countCloudBookScores_(book) {
  var n = 0;
  if (!book) return 0;
  ['yellow', 'morning', 'exams', 'labs', 'practicals', 'quizzes'].forEach(function (key) {
    (book[key] || []).forEach(function (col) {
      n += countCloudScoreMap_(col && col.scores);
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

function mergeCloudScoreMap_(localScores, remoteScores) {
  var out = {};
  Object.keys(localScores || {}).forEach(function (seat) {
    var v = localScores[seat];
    if (v === '' || v == null) return;
    out[String(seat)] = v;
  });
  Object.keys(remoteScores || {}).forEach(function (seat) {
    var rv = remoteScores[seat];
    if (rv === '' || rv == null) return;
    if (!Object.prototype.hasOwnProperty.call(out, seat)) out[String(seat)] = rv;
  });
  return out;
}

function mergeCloudGradeColumns_(localList, remoteList, fillEmptyScores) {
  var local = JSON.parse(JSON.stringify(localList || []));
  var byId = {};
  local.forEach(function (col, idx) {
    if (col && col.id) byId[String(col.id)] = idx;
  });
  (remoteList || []).forEach(function (remoteCol) {
    if (!remoteCol || !remoteCol.id) return;
    var id = String(remoteCol.id);
    if (!Object.prototype.hasOwnProperty.call(byId, id)) {
      local.push(JSON.parse(JSON.stringify(remoteCol)));
      byId[id] = local.length - 1;
      return;
    }
    var cur = local[byId[id]];
    // Classroom 自動更新過的作業欄：雲端那份比較新時，以雲端的繳交紀錄為準（舊分頁存檔不蓋回去）
    if (remoteCol.classroomAt && String(remoteCol.classroomAt) > String(cur.classroomAt || '')) {
      cur.records = JSON.parse(JSON.stringify(remoteCol.records || {}));
      cur.classroomAt = remoteCol.classroomAt;
      if (remoteCol.dueDate) cur.dueDate = remoteCol.dueDate;
      if (remoteCol.max) cur.max = remoteCol.max;
      return;
    }
    if (!fillEmptyScores) return;
    if (remoteCol.scores) cur.scores = mergeCloudScoreMap_(cur.scores, remoteCol.scores);
    if (remoteCol.records) {
      cur.records = cur.records || {};
      Object.keys(remoteCol.records).forEach(function (seat) {
        if (!cur.records[seat]) cur.records[seat] = JSON.parse(JSON.stringify(remoteCol.records[seat]));
      });
    }
  });
  return local;
}

/**
 * 學科競試算平時考試（課堂考卷），不算段考。前端 api.js 的 moveContestToQuiz_ 是同一套；
 * 合併後一定要套用，不然舊分頁段考裡同 id 的欄會被補回來，變成兩份。
 */
function moveCloudContestToQuiz_(book) {
  if (!book || !Array.isArray(book.exams)) return book;
  var isContest = function (col) { return col && /學科競試/.test(String(col.title || '')); };
  var contest = book.exams.filter(isContest);
  if (!contest.length) return book;
  book.exams = book.exams.filter(function (col) { return !isContest(col); });
  if (!Array.isArray(book.yellow)) book.yellow = [];
  contest.forEach(function (col) {
    var hit = book.yellow.filter(function (y) { return y && String(y.id) === String(col.id); })[0];
    if (hit) hit.scores = mergeCloudScoreMap_(hit.scores || {}, col.scores || {});
    else book.yellow.push(col);
  });
  return book;
}

/**
 * 已刪除的成績欄 id（removedCols）。合併會把另一邊仍有的欄補回來，所以兩邊的刪除紀錄要合併，
 * 再把這些 id 從所有成績類別排除（前端 api.js 的 applyRemovedCols_ 是同一套）。
 */
function removeCloudDeletedCols_(book) {
  if (!book) return book;
  var rm = {};
  Object.keys(book.removedCols && typeof book.removedCols === 'object' ? book.removedCols : {}).forEach(function (id) {
    if (id) rm[String(id)] = String(book.removedCols[id] || '1');
  });
  book.removedCols = rm;
  if (!Object.keys(rm).length) return book;
  ['yellow', 'morning', 'exams', 'labs', 'practicals', 'homeworks'].forEach(function (key) {
    if (Array.isArray(book[key])) {
      book[key] = book[key].filter(function (col) { return !(col && rm[String(col.id)]); });
    }
  });
  return book;
}

function mergeCloudGradeBook_(localBook, remoteBook) {
  var merged = mergeCloudGradeBookRaw_(localBook, remoteBook);
  merged.removedCols = Object.assign({},
    (remoteBook && remoteBook.removedCols) || {},
    (localBook && localBook.removedCols) || {});
  return moveCloudContestToQuiz_(removeCloudDeletedCols_(merged));
}

function mergeCloudGradeBookRaw_(localBook, remoteBook) {
  localBook = localBook || {};
  remoteBook = remoteBook || {};
  var lc = countCloudBookScores_(localBook);
  var rc = countCloudBookScores_(remoteBook);
  var fillEmpty = rc > 0 && (lc === 0 || (rc > lc && (rc - lc) >= 3 && lc * 2 < rc));
  return {
    rules: localBook.rules || remoteBook.rules,
    yellow: mergeCloudGradeColumns_(localBook.yellow || localBook.quizzes, remoteBook.yellow || remoteBook.quizzes, fillEmpty),
    morning: mergeCloudGradeColumns_(localBook.morning, remoteBook.morning, fillEmpty),
    exams: mergeCloudGradeColumns_(localBook.exams, remoteBook.exams, fillEmpty),
    labs: mergeCloudGradeColumns_(localBook.labs, remoteBook.labs, fillEmpty),
    practicals: mergeCloudGradeColumns_(localBook.practicals, remoteBook.practicals, fillEmpty),
    homeworks: mergeCloudGradeColumns_(localBook.homeworks, remoteBook.homeworks, fillEmpty)
  };
}

function dayCloudWeight_(day) {
  var w = 0;
  ((day && day.students) || []).forEach(function (s) {
    w += Math.abs(Number(s.score) || 0);
  });
  return w;
}

function mergeCloudDailyLists_(localList, remoteList) {
  var byDate = {};
  (remoteList || []).forEach(function (day) {
    if (day && day.date) byDate[day.date] = day;
  });
  (localList || []).forEach(function (day) {
    if (!day || !day.date) return;
    var prev = byDate[day.date];
    if (!prev || dayCloudWeight_(day) >= dayCloudWeight_(prev)) byDate[day.date] = day;
  });
  return Object.keys(byDate).sort().map(function (d) { return byDate[d]; });
}

/** 後端最後一道防護：本機空成績／缺班級／空每日紀錄時，保留雲端舊資料。 */
function mergeProtectCloudStore_(incoming, existing) {
  if (!incoming || !existing) return incoming || existing;
  var store = incoming;
  store.grades = store.grades || {};
  Object.keys(existing.grades || {}).forEach(function (cn) {
    if (!store.grades[cn]) {
      store.grades[cn] = existing.grades[cn];
      return;
    }
    store.grades[cn] = mergeCloudGradeBook_(store.grades[cn], existing.grades[cn]);
  });
  Object.keys(store.grades).forEach(function (cn) {
    removeCloudDeletedCols_(store.grades[cn]);
    moveCloudContestToQuiz_(store.grades[cn]);
  });
  store.daily = store.daily || {};
  Object.keys(existing.daily || {}).forEach(function (cn) {
    if (!store.daily[cn] || !store.daily[cn].length) {
      if ((existing.daily[cn] || []).length) store.daily[cn] = existing.daily[cn];
    } else {
      store.daily[cn] = mergeCloudDailyLists_(store.daily[cn], existing.daily[cn]);
    }
  });
  store.classes = store.classes || {};
  Object.keys(existing.classes || {}).forEach(function (cn) {
    if (!store.classes[cn]) {
      store.classes[cn] = existing.classes[cn];
      return;
    }
    var lroom = store.classes[cn];
    var rroom = existing.classes[cn];
    lroom.groups = lroom.groups || { size: 4, assign: {}, scores: {} };
    rroom.groups = rroom.groups || { size: 4, assign: {}, scores: {} };
    if (countAssignMap_(lroom.groups.assign) === 0 && countAssignMap_(rroom.groups.assign) > 0) {
      if (lroom.groups.clearedAt) {
        lroom.groups.assign = {};
        lroom.groups.scores = {};
      } else {
        lroom.groups.assign = rroom.groups.assign;
        lroom.groups.size = lroom.groups.size || rroom.groups.size || 4;
        lroom.groups.scores = Object.assign({}, rroom.groups.scores || {}, lroom.groups.scores || {});
      }
    }
    lroom.lab = lroom.lab || { assign: {}, scores: {} };
    rroom.lab = rroom.lab || { assign: {}, scores: {} };
    if (countAssignMap_(lroom.lab.assign) === 0 && countAssignMap_(rroom.lab.assign) > 0) {
      lroom.lab.assign = rroom.lab.assign;
      lroom.lab.scores = Object.assign({}, rroom.lab.scores || {}, lroom.lab.scores || {});
    }
  });
  mergeCloudLiveScores_(store, existing);
  if ((!store.mockExam || !store.mockExam.byClass || !Object.keys(store.mockExam.byClass).length) &&
      existing.mockExam && existing.mockExam.byClass && Object.keys(existing.mockExam.byClass).length) {
    store.mockExam = existing.mockExam;
  }
  store.lessonLog = mergeCloudLessonLog_(store.lessonLog, existing.lessonLog);
  store.scheduleChanges = mergeCloudScheduleChanges_(store.scheduleChanges, existing.scheduleChanges);
  store.substitutes = mergeCloudSubstitutes_(store.substitutes, existing.substitutes);
  store.classroomSources = mergeCloudClassroomSources_(store.classroomSources, existing.classroomSources);
  if ((!store.hwMissing || !Object.keys(store.hwMissing).length) && existing.hwMissing) {
    store.hwMissing = existing.hwMissing;
  }
  store.lotteryCounts = mergeCloudLotteryCounts_(store.lotteryCounts, existing.lotteryCounts);
  store.conduct = mergeCloudConduct_(store.conduct, existing.conduct);
  if (!store.conductRules || !Array.isArray(store.conductRules.items) ||
      (existing.conductRules && String(existing.conductRules.updatedAt || '') > String(store.conductRules.updatedAt || ''))) {
    if (existing.conductRules && Array.isArray(existing.conductRules.items)) store.conductRules = existing.conductRules;
  }
  return store;
}

/** 常規紀錄：各班依 id 合併、較新的蓋舊的（刪除是墓碑），舊分頁沒有這欄也不會清掉。 */
function mergeCloudConduct_(local, remote) {
  var out = {};
  [remote, local].forEach(function (src) {
    if (!src || typeof src !== 'object') return;
    Object.keys(src).forEach(function (cn) {
      (Array.isArray(src[cn]) ? src[cn] : []).forEach(function (rec) {
        if (!rec || !rec.id) return;
        out[cn] = out[cn] || {};
        var prev = out[cn][rec.id];
        if (!prev || String(rec.updatedAt || '') >= String(prev.updatedAt || '')) out[cn][rec.id] = rec;
      });
    });
  });
  var res = {};
  Object.keys(out).forEach(function (cn) {
    res[cn] = Object.keys(out[cn]).map(function (id) { return out[cn][id]; }).sort(function (a, b) {
      return String(a.at || '').localeCompare(String(b.at || ''));
    });
  });
  return res;
}

/** 各班累計被抽次數：兩邊取較大值，舊分頁沒有這欄也不會清掉。 */
function mergeCloudLotteryCounts_(local, remote) {
  var out = {};
  [remote, local].forEach(function (src) {
    if (!src || typeof src !== 'object') return;
    Object.keys(src).forEach(function (cn) {
      var counts = src[cn];
      if (!counts || typeof counts !== 'object') return;
      out[cn] = out[cn] || {};
      Object.keys(counts).forEach(function (key) {
        var n = Math.floor(Number(counts[key]));
        if (isFinite(n) && n > 0) out[cn][key] = Math.max(out[cn][key] || 0, Math.min(n, 9999));
      });
    });
  });
  return out;
}

function mergeCloudLessonPack_(localPack, remotePack) {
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
  Object.keys(byId).forEach(function (id) { merged[id] = byId[id]; });
  Object.keys(byDate).forEach(function (date) {
    var entry = byDate[date];
    var id = String(entry.id || '');
    if (!id) merged['date:' + date] = entry;
    else if (!merged[id]) merged[id] = entry;
  });
  var entries = Object.keys(merged).map(function (k) { return merged[k]; });
  entries.sort(function (a, b) {
    return String(b.date).localeCompare(String(a.date)) || String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });
  if (entries.length > 200) entries = entries.slice(0, 200);
  var current = String(localPack.current || '').trim() || String(remotePack.current || '').trim();
  var updatedAt = localPack.updatedAt || '';
  if ((remotePack.updatedAt || '') > updatedAt) updatedAt = remotePack.updatedAt;
  return {
    current: current.slice(0, 80),
    updatedAt: updatedAt,
    entries: entries,
    events: mergeCloudLessonEvents_(localPack.events, remotePack.events)
  };
}

function mergeCloudLessonEvents_(localList, remoteList) {
  var byId = {};
  function take(item) {
    if (!item || typeof item !== 'object') return;
    var id = String(item.id || '').trim();
    var className = String(item.className || '').trim();
    var date = String(item.date || '').trim();
    var period = String(item.period || '').trim();
    if (!id || !className || !date || !period) return;
    var type = String(item.type || '').trim().toLowerCase();
    if (type !== 'lab') type = 'exam';
    var norm = {
      id: id,
      className: className,
      type: type,
      date: date,
      period: period,
      note: String(item.note || '').trim().slice(0, 80),
      done: !!item.done,
      deleted: !!item.deleted,
      createdAt: String(item.createdAt || ''),
      updatedAt: String(item.updatedAt || item.createdAt || '')
    };
    var prev = byId[id];
    if (!prev || String(norm.updatedAt || '') >= String(prev.updatedAt || '')) byId[id] = norm;
  }
  (remoteList || []).forEach(take);
  (localList || []).forEach(take);
  var out = Object.keys(byId).map(function (id) { return byId[id]; });
  out.sort(function (a, b) {
    return String(a.date).localeCompare(String(b.date)) ||
      String(a.period).localeCompare(String(b.period)) ||
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
  if (out.length > 120) out = out.slice(0, 120);
  return out;
}

function mergeCloudLessonLog_(localLog, remoteLog) {
  localLog = localLog && typeof localLog === 'object' ? localLog : {};
  remoteLog = remoteLog && typeof remoteLog === 'object' ? remoteLog : {};
  var out = {};
  var names = {};
  Object.keys(localLog).forEach(function (cn) { names[cn] = true; });
  Object.keys(remoteLog).forEach(function (cn) { names[cn] = true; });
  Object.keys(names).forEach(function (cn) {
    out[cn] = mergeCloudLessonPack_(localLog[cn], remoteLog[cn]);
  });
  return out;
}

function mergeCloudScheduleChanges_(localList, remoteList) {
  var byId = {};
  function take(item) {
    if (!item || typeof item !== 'object') return;
    var id = String(item.id || '').trim();
    var className = String(item.className || '').trim();
    var fromPeriod = String(item.fromPeriod || '').trim();
    var toPeriod = String(item.toPeriod || '').trim();
    if (!id || !className || !fromPeriod || !toPeriod) return;
    var fromDay = Number(item.fromDay);
    var toDay = Number(item.toDay);
    if (!isFinite(fromDay) || fromDay < 0 || fromDay > 4) fromDay = 0;
    if (!isFinite(toDay) || toDay < 0 || toDay > 4) toDay = 0;
    var weekStart = String(item.weekStart || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) return;
    var toWeekStart = String(item.toWeekStart || item.weekStart || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(toWeekStart)) toWeekStart = weekStart;
    var norm = {
      id: id,
      weekStart: weekStart,
      toWeekStart: toWeekStart,
      className: className,
      fromDay: fromDay,
      fromPeriod: fromPeriod,
      toDay: toDay,
      toPeriod: toPeriod,
      note: String(item.note || '').trim().slice(0, 120),
      deleted: !!item.deleted,
      createdAt: String(item.createdAt || ''),
      updatedAt: String(item.updatedAt || item.createdAt || '')
    };
    var prev = byId[id];
    if (!prev || String(norm.updatedAt || '') >= String(prev.updatedAt || '')) byId[id] = norm;
  }
  (remoteList || []).forEach(take);
  (localList || []).forEach(take);
  var out = Object.keys(byId).map(function (id) { return byId[id]; });
  out.sort(function (a, b) {
    return String(b.weekStart).localeCompare(String(a.weekStart)) ||
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
  if (out.length > 80) out = out.slice(0, 80);
  return out;
}

/** 各班 Classroom 成績表網址：較新的 updatedAt 為準；舊分頁沒有這份設定時保留雲端的。 */
function mergeCloudClassroomSources_(local, remote) {
  var ok = function (x) { return x && typeof x === 'object' && x.urls && typeof x.urls === 'object'; };
  if (!ok(local)) return ok(remote) ? remote : { urls: {}, updatedAt: '' };
  if (!ok(remote)) return local;
  return String(local.updatedAt || '') >= String(remote.updatedAt || '') ? local : remote;
}

/** 代課：kind in＝我代別人、out＝別人代我、off＝學生活動停課（periods 多節）。所有欄位都要保留，舊分頁沒有代課資料也不能清掉雲端。 */
function mergeCloudSubstitutes_(localList, remoteList) {
  var byId = {};
  function take(item) {
    if (!item || typeof item !== 'object') return;
    var id = String(item.id || '').trim();
    if (!id) return;
    var kind = String(item.kind || '').trim();
    var periods = [];
    (Array.isArray(item.periods) ? item.periods : []).forEach(function (p) {
      p = String(p == null ? '' : p).trim().slice(0, 20);
      if (p && periods.indexOf(p) < 0) periods.push(p);
    });
    if (periods.length > 20) periods = periods.slice(0, 20);
    var period = String(item.period || '').trim().slice(0, 20);
    if (kind === 'off') {
      if (!periods.length && period) periods = [period];
      period = periods[0] || '';
    }
    var norm = {
      id: id,
      kind: kind === 'in' || kind === 'out' || kind === 'off' ? kind : '',
      date: normalizeCloudHwDueDate_(item.date),
      period: period,
      periods: kind === 'off' ? periods : [],
      className: String(item.className || '').trim().slice(0, 20),
      teacher: String(item.teacher || '').trim().slice(0, 20),
      note: String(item.note || '').trim().slice(0, 120),
      deleted: !!item.deleted,
      createdAt: String(item.createdAt || ''),
      updatedAt: String(item.updatedAt || item.createdAt || '')
    };
    if (!norm.deleted && (!norm.kind || !norm.date || !norm.period ||
        (norm.kind !== 'off' && !norm.className))) return;
    var prev = byId[id];
    if (!prev || String(norm.updatedAt || '') >= String(prev.updatedAt || '')) byId[id] = norm;
  }
  (Array.isArray(remoteList) ? remoteList : []).forEach(take);
  (Array.isArray(localList) ? localList : []).forEach(take);
  var out = Object.keys(byId).map(function (id) { return byId[id]; });
  out.sort(function (a, b) {
    return String(b.date).localeCompare(String(a.date)) ||
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
  if (out.length > 200) out = out.slice(0, 200);
  return out;
}

/** 缺交作業繳交期限：只接受 YYYY-MM-DD，並用回推日期擋非法日。 */
function normalizeCloudHwDueDate_(raw) {
  var s = String(raw == null ? '' : raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  var y = Number(s.slice(0, 4));
  var m = Number(s.slice(5, 7));
  var d = Number(s.slice(8, 10));
  var dt = new Date(y, m - 1, d);
  if (isNaN(dt.getTime())) return '';
  var key = dt.getFullYear() + '-' +
    String(dt.getMonth() + 1).padStart(2, '0') + '-' +
    String(dt.getDate()).padStart(2, '0');
  return key === s ? s : '';
}

function classCloudAbsSum_(room) {
  var sum = 0;
  ((room && room.students) || []).forEach(function (s) {
    sum += Math.abs(Number(s.score) || 0);
  });
  return sum;
}

function mergeCloudLiveScores_(local, remote) {
  var localDate = local.scoreDate || '';
  var remoteDate = remote.scoreDate || '';
  if (localDate && remoteDate && localDate > remoteDate) return;
  Object.keys(remote.classes || {}).forEach(function (cn) {
    var lroom = local.classes && local.classes[cn];
    var rroom = remote.classes[cn];
    if (!lroom || !rroom) return;
    if (localDate && remoteDate && localDate !== remoteDate) return;
    if (!(classCloudAbsSum_(rroom) > 0 && classCloudAbsSum_(lroom) === 0)) return;
    var bySeat = {};
    (rroom.students || []).forEach(function (s) {
      bySeat[String(s.seatNo)] = Number(s.score) || 0;
    });
    (lroom.students || []).forEach(function (s) {
      var key = String(s.seatNo);
      if (Object.prototype.hasOwnProperty.call(bySeat, key)) s.score = bySeat[key];
    });
  });
}

function ensureCloudSheet_(ss) {
  var sheet = ss.getSheetByName(SHEETS.CLOUD);
  if (!sheet) {
    sheet = ss.insertSheet(SHEETS.CLOUD);
    sheet.getRange(1, 1, 1, 2).setValues([['說明', '這是系統資料庫，請勿手動改這裡。要看分數請打開「成績」和「每日加扣」工作表。']]);
  }
  return sheet;
}

function writeCloudChunks_(sheet, json, updatedAt) {
  var n = Math.max(1, Math.ceil(String(json).length / CLOUD_CHUNK));
  var last = sheet.getLastRow();
  if (last > 2) {
    sheet.getRange(3, 1, last - 2, 1).clearContent();
  }
  // C2 存更新時間，讓 getStoreMeta 不必下載整包就能判斷有沒有新資料
  sheet.getRange(2, 1, 1, 3).setValues([['chunkCount', n, String(updatedAt || '')]]);
  var rows = [];
  var i;
  for (i = 0; i < n; i++) {
    rows.push([String(json).substr(i * CLOUD_CHUNK, CLOUD_CHUNK)]);
  }
  sheet.getRange(3, 1, rows.length, 1).setValues(rows);
}

function readCloudChunks_(sheet) {
  var n = Number(sheet.getRange(2, 2).getValue()) || 0;
  if (n <= 0) {
    n = Number(sheet.getRange(2, 1).getValue()) || 0;
  }
  if (n <= 0) return '';
  var values = sheet.getRange(3, 1, n, 1).getValues();
  var out = '';
  var i;
  for (i = 0; i < values.length; i++) {
    out += String(values[i][0] || '');
  }
  return out;
}

function groupIdOf_(room, seatNo) {
  var assign = room && room.groups && room.groups.assign;
  if (!assign) return '';
  var gid = assign[String(seatNo)];
  return gid ? String(gid) : '';
}

/** 把 JSON 裡的班級／學生同步到「學生」「班級設定」，方便在試算表後台直接看到。 */
function syncVisibleRoster_(ss, store) {
  var classes = (store && store.classes) || {};
  var names = Object.keys(classes).sort();
  var studentRows = [];
  var configRows = [];
  names.forEach(function (cn) {
    var room = classes[cn] || {};
    var className = String(room.className || cn || '').trim();
    if (!className) return;
    (room.students || []).forEach(function (s) {
      if (!s) return;
      var seatNo = String(s.seatNo || '').trim();
      var name = String(s.name || '').trim();
      if (!seatNo || !name) return;
      studentRows.push([
        className,
        seatNo,
        name,
        Number(s.score) || 0,
        s.row == null || s.row === '' ? '' : Number(s.row) + 1,
        s.col == null || s.col === '' ? '' : Number(s.col) + 1,
        s.note || '',
        groupIdOf_(room, seatNo),
        genderLabelOf_(s.gender)
      ]);
    });
    configRows.push([
      className,
      Number(room.rows) || 6,
      Number(room.cols) || 7,
      Number(room.version) || 1,
      room.updatedAt ? new Date(room.updatedAt) : new Date()
    ]);
  });
  var studentSheet = ss.getSheetByName(SHEETS.STUDENTS);
  var configSheet = ss.getSheetByName(SHEETS.CONFIG);
  if (!studentSheet || !configSheet) return;
  var lastS = studentSheet.getLastRow();
  if (lastS >= 2) {
    studentSheet.getRange(2, 1, lastS - 1, HEADERS.STUDENTS.length).clearContent();
  }
  if (studentRows.length) {
    studentSheet.getRange(2, 1, studentRows.length, HEADERS.STUDENTS.length).setValues(studentRows);
  }
  var lastC = configSheet.getLastRow();
  if (lastC >= 2) {
    configSheet.getRange(2, 1, lastC - 1, HEADERS.CONFIG.length).clearContent();
  }
  if (configRows.length) {
    configSheet.getRange(2, 1, configRows.length, HEADERS.CONFIG.length).setValues(configRows);
  }
}

/** 把成績簿與每日加扣寫成可讀工作表，老師打開試算表就能看到分數。 */
function syncReadableGrades_(ss, store) {
  var gradeSheet = ensureSheetWithHeaders_(ss, SHEETS.GRADES, HEADERS.GRADES);
  var dailySheet = ensureSheetWithHeaders_(ss, SHEETS.DAILY, HEADERS.DAILY);
  var classes = (store && store.classes) || {};
  var books = (store && store.grades) || {};
  Object.keys(books).forEach(function (cn) {
    removeCloudDeletedCols_(books[cn]);
    moveCloudContestToQuiz_(books[cn]);
  });
  var daily = (store && store.daily) || {};
  var names = Object.keys(classes);
  Object.keys(books).forEach(function (cn) {
    if (names.indexOf(cn) < 0) names.push(cn);
  });
  names.sort();
  var gradeRows = [];
  var dailyRows = [];
  var kinds = [
    { key: 'yellow', label: '課堂考卷' },
    { key: 'morning', label: '早自習小考' },
    { key: 'exams', label: '段考' },
    { key: 'labs', label: '實作評量' },
    { key: 'practicals', label: '實作成績' }
  ];
  names.forEach(function (cn) {
    var room = classes[cn] || {};
    var className = String(room.className || cn || '').trim();
    if (!className) return;
    var roster = (room.students || []).slice().sort(function (a, b) {
      return seatNoValue_(a.seatNo) - seatNoValue_(b.seatNo);
    });
    var nameBySeat = {};
    roster.forEach(function (s) {
      nameBySeat[String(s.seatNo)] = String(s.name || '');
    });
    var book = books[cn] || {};
    kinds.forEach(function (kind) {
      (book[kind.key] || []).forEach(function (col) {
        var title = (String((col && col.title) || '').trim() || '未命名') + (col && col.excluded ? '（暫不計算）' : '');
        var date = String((col && col.date) || '');
        var max = col && col.max != null ? col.max : 100;
        var scores = (col && col.scores) || {};
        roster.forEach(function (s) {
          var seat = String(s.seatNo || '');
          var raw = scores[seat];
          if (raw === undefined || raw === null || raw === '') raw = scores[String(Number(seat))];
          gradeRows.push([
            className,
            seat,
            s.name || '',
            kind.label,
            title,
            date,
            gradeCell_(raw),
            max,
            gradeStatus_(raw)
          ]);
        });
      });
    });
    (book.homeworks || []).forEach(function (col) {
      var title = (String((col && col.title) || '').trim() || '作業') + (col && col.excluded ? '（暫不計算）' : '');
      var date = String((col && col.dueDate) || (col && col.date) || '');
      var max = col && col.max != null ? col.max : 100;
      var records = (col && col.records) || {};
      roster.forEach(function (s) {
        var seat = String(s.seatNo || '');
        var rec = records[seat] || records[String(Number(seat))] || {};
        var status = rec.status === 'submitted' ? '已繳' : (rec.status === 'missing' ? '未繳' : '');
        var score = rec.score === undefined || rec.score === null || rec.score === '' ? '' : rec.score;
        gradeRows.push([
          className,
          seat,
          s.name || '',
          '作業',
          title,
          date,
          score,
          max,
          status || (score === '' ? '未登錄' : '已繳')
        ]);
      });
    });
    (daily[cn] || []).forEach(function (day) {
      var dayDate = String((day && day.date) || '');
      (day && day.students ? day.students : []).forEach(function (s) {
        dailyRows.push([
          className,
          dayDate,
          String(s.seatNo || ''),
          s.name || nameBySeat[String(s.seatNo)] || '',
          Number(s.score) || 0
        ]);
      });
    });
  });
  rewriteSheetBody_(gradeSheet, HEADERS.GRADES, gradeRows);
  rewriteSheetBody_(dailySheet, HEADERS.DAILY, dailyRows);
}

function gradeCell_(raw) {
  if (raw === 'leave' || raw === '請假') return '請假';
  if (raw === undefined || raw === null || raw === '') return '';
  return raw;
}

function gradeStatus_(raw) {
  if (raw === 'leave' || raw === '請假') return '請假';
  if (raw === undefined || raw === null || raw === '') return '未登錄';
  return '已登錄';
}

function rewriteSheetBody_(sheet, headers, rows) {
  var last = sheet.getLastRow();
  var cols = Math.max(headers.length, sheet.getLastColumn() || headers.length);
  if (last >= 2) {
    sheet.getRange(2, 1, last - 1, cols).clearContent();
  }
  if (rows && rows.length) {
    sheet.getRange(2, 1, rows.length, headers.length).setValues(rows);
  }
}

function ensureSheets_(ss) {
  ensureSheetWithHeaders_(ss, SHEETS.STUDENTS, HEADERS.STUDENTS);
  ensureSheetWithHeaders_(ss, SHEETS.CONFIG, HEADERS.CONFIG);
  ensureSheetWithHeaders_(ss, SHEETS.HISTORY, HEADERS.HISTORY);
  ensureSheetWithHeaders_(ss, SHEETS.GRADES, HEADERS.GRADES);
  ensureSheetWithHeaders_(ss, SHEETS.DAILY, HEADERS.DAILY);
  ensureSheetWithHeaders_(ss, SHEETS.CONDUCT, HEADERS.CONDUCT);
  ensureCloudSheet_(ss);
  ensureHelpSheet_(ss);

  const studentSheet = ss.getSheetByName(SHEETS.STUDENTS);
  if (studentSheet.getLastRow() < 2) {
    seedSampleData_(ss);
  }
}

function ensureSheetWithHeaders_(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  const existing = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
  const mismatch = headers.some(function (title, i) {
    return String(existing[i] || '') !== title;
  });
  if (mismatch) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function ensureHelpSheet_(ss) {
  let sheet = ss.getSheetByName(SHEETS.HELP);
  if (!sheet) {
    sheet = ss.insertSheet(SHEETS.HELP);
  }
  if (sheet.getLastRow() > 0) {
    var probe = String(sheet.getRange(1, 1).getValue() || '') + String(sheet.getRange(8, 1).getValue() || '');
    if (probe.indexOf('成績在哪裡看') >= 0) return;
    sheet.clear();
  }
  const lines = [
    ['班級座位表使用說明'],
    [''],
    ['一、在試算表輸入學生'],
    ['1. 開啟「學生」工作表。'],
    ['2. 每一列填：班級、座號、姓名。分數可留 0。'],
    ['3. 「列」「欄」可空白，系統會依座號自動排座位。'],
    ['4. 同一個班級請使用相同的班級名稱，例如：301。'],
    ['5. 從網頁「設定與上傳」匯入的名單，也會寫進「學生」與「班級設定」。'],
    [''],
    ['二、成績在哪裡看'],
    ['1. 「學生」工作表的「分數」只是今天的上課加扣，不是學期成績。'],
    ['2. 「雲端資料」是系統備份，請不要改、也不用從這裡找分數。'],
    ['3. 考卷、作業、段考請看「成績」工作表。'],
    ['4. 每天的上課加扣紀錄請看「每日加扣」工作表。'],
    ['5. 違反上課規範（常規扣分）請看「常規紀錄」工作表；常規扣分直接從平時成績扣。'],
    ['6. 分數是從座位表網頁存檔後寫進來的；若這幾張表是空的，請到網頁教師模式改一筆再同步。'],
    [''],
    ['三、發布網頁給平板使用'],
    ['1. 上方選單：擴充功能 > Apps Script。'],
    ['2. 部署 > 新增部署作業 > 類型選「網頁應用程式」。'],
    ['3. 執行身分：我。'],
    ['4. 存取權：任何人（含匿名）或貴校 Google 帳號。'],
    ['5. 把網址加到平板主畫面，即可當座位表 App 使用。'],
    [''],
    ['四、網頁功能'],
    ['上傳名單：設定裡可上傳 CSV／Excel，欄位為班級、座號、姓名。'],
    ['拖放：按住學生卡片拖到其他座位，可對調或移到空位。'],
    ['抽籤：隨機抽出一位（可設定本堂不重複）。'],
    ['加分／扣分：先選分數，再點學生。小組加分會加進每位組員的平時成績。'],
    ['分組：上課模式可隨機或手動分組，並設定每組人數。'],
    ['復原：撤銷上一筆加扣分。'],
    ['存檔：把目前座位與分數寫回試算表。'],
    ['同步：從試算表拉取最新資料，方便換平板繼續用。'],
    [''],
    ['五、跨載具同步'],
    ['所有資料存在這份試算表。不同平板開同一個網頁網址，'],
    ['按「同步」或「存檔」後即可看到同一份座位與分數。']
  ];
  sheet.getRange(1, 1, lines.length, 1).setValues(lines);
  sheet.setColumnWidth(1, 640);
  sheet.getRange('A1').setFontSize(16).setFontWeight('bold');
}

function seedSampleData_(ss) {
  const sampleNames = [
    '陳安安', '林冠宇', '黃詩涵', '張承恩', '吳品萱',
    '劉子豪', '蔡宜庭', '楊柏宇', '許雅琪', '周子翔',
    '羅欣怡', '簡廷偉'
  ];
  const students = sampleNames.map(function (name, i) {
    const seatNo = String(i + 1).padStart(2, '0');
    const row = Math.floor(i / 6) + 1;
    const col = (i % 6) + 1;
    return ['範例班', seatNo, name, 0, row, col, '', '', ''];
  });
  ss.getSheetByName(SHEETS.STUDENTS)
    .getRange(2, 1, students.length, HEADERS.STUDENTS.length)
    .setValues(students);
  ss.getSheetByName(SHEETS.CONFIG)
    .getRange(2, 1, 1, HEADERS.CONFIG.length)
    .setValues([['範例班', 4, 6, 1, new Date()]]);
}

function clampInt_(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, n));
}

function seatNoValue_(seatNo) {
  const n = parseInt(String(seatNo).replace(/\D/g, ''), 10);
  return isFinite(n) ? n : 0;
}

/** 雲端 JSON 的 M／F → 學生表顯示「男／女」。 */
function genderLabelOf_(raw) {
  var t = String(raw == null ? '' : raw).trim().toUpperCase();
  if (t === 'M' || t === '男' || t === '男生') return '男';
  if (t === 'F' || t === '女' || t === '女生') return '女';
  return '';
}
