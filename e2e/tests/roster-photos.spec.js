const { test, expect } = require('@playwright/test');
const support = require('./support');

// 合成 1×1 圖片，不用任何真實學生照片
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const PIXEL_URL = 'data:image/png;base64,' + PIXEL_PNG.toString('base64');

function pngFile(name) {
  return { name: name, mimeType: 'image/png', buffer: PIXEL_PNG };
}

/** 攔下照片與辨識 API；其他動作交回 support.installCloud 的假雲端。 */
async function mockPhotoApi(page, options) {
  const calls = { get: [], save: [], recognize: [] };
  const stored = (options && options.photos) || [];
  await page.route('https://script.google.com/**', async function (route) {
    const request = route.request();
    if (request.method() !== 'POST') return route.fallback();
    let body = {};
    try {
      body = JSON.parse(request.postData() || '{}');
    } catch (err) {
      return route.fallback();
    }
    if (body.action === 'getStudentPhotos') {
      calls.get.push(body);
      const payload = options && options.getError
        ? { ok: false, error: options.getError }
        : { ok: true, className: body.className, photos: stored };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
    }
    if (body.action === 'recognizeStudentPhotos') {
      calls.recognize.push(body);
      const payload = options && options.recognizeError
        ? { ok: false, error: options.recognizeError }
        : { ok: true, className: body.className, items: (options && options.recognizedItems) || [] };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
    }
    if (body.action === 'saveStudentPhotos') {
      calls.save.push(body);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, className: body.className, saved: body.photos.length, removed: 0 })
      });
    }
    return route.fallback();
  });
  return calls;
}

class RosterPage {
  constructor(page) {
    this.page = page;
    this.uploadButton = page.getByRole('button', { name: '上傳學生照片', exact: true });
    this.classFilter = page.getByLabel('篩選班級');
    this.previewDialog = page.getByRole('dialog', { name: /學生照片預覽/ });
    this.savePreviewButton = this.previewDialog.getByRole('button', { name: /^儲存.*照片$/ });
    this.cancelPreviewButton = this.previewDialog.getByRole('button', { name: '取消', exact: true });
  }

  async open() {
    await this.page.getByRole('button', { name: '教師模式', exact: true }).click();
    await expect(this.page.getByRole('heading', { name: '教師模式' })).toBeVisible();
    await expect(this.page.locator('#dbBody input[data-col="name"]').first()).toHaveValue('測生甲');
  }

  photo(name) {
    return this.page.getByRole('img', { name: name + ' 的照片' });
  }

  emptyPhoto(name) {
    return this.page.getByRole('button', { name: '上傳 ' + name + ' 的照片' });
  }

  previewSelect(indexOneBased) {
    return this.previewDialog.getByLabel('第 ' + indexOneBased + ' 張照片對應學生');
  }

  async chooseFiles(files) {
    const chooserWait = this.page.waitForEvent('filechooser');
    await this.uploadButton.click();
    const chooser = await chooserWait;
    expect(chooser.isMultiple(), '上傳照片可一次選多張').toBe(true);
    await chooser.setFiles(files);
  }
}

test.beforeEach(async function ({ page }) {
  await support.installCloud(page);
  await support.stubGoogle(page, support.TEACHER_EMAIL);
});

test('教師名單顯示學生照片，座位表不顯示也不讀照片', async function ({ page }) {
  const health = support.trackHealth(page);
  const calls = await mockPhotoApi(page, {
    photos: [{ seatNo: '01', name: '測生甲', photo: PIXEL_URL }]
  });
  await support.openApp(page);
  await expect(page.getByRole('button', { name: /01 號 測生甲/ })).toBeVisible();
  await expect(page.locator('#board img')).toHaveCount(0);
  expect(calls.get, '上課座位表不應讀學生照片').toEqual([]);

  const roster = new RosterPage(page);
  const photoResponse = page.waitForResponse(function (res) {
    return res.url().includes('script.google.com') && (res.request().postData() || '').includes('"action":"getStudentPhotos"');
  });
  await roster.open();
  expect((await photoResponse).status()).toBe(200);
  await expect(roster.photo('測生甲')).toBeVisible();
  await expect(roster.emptyPhoto('測生乙')).toHaveText('無照片');
  expect(calls.get.map(function (c) { return c.className; })).toEqual(['測試班']);
  expect(calls.get[0].idToken, '讀照片要帶教師登入憑證').toBeTruthy();
  await expect(page.locator('#board img')).toHaveCount(0);
  await support.expectHealthy(health);
});

test('成績各表的姓名旁也顯示學生照片，沒有照片的只顯示姓名', async function ({ page }) {
  const health = support.trackHealth(page);
  const calls = await mockPhotoApi(page, {
    photos: [{ seatNo: '01', name: '測生甲', photo: PIXEL_URL }]
  });
  await support.openApp(page);
  const roster = new RosterPage(page);
  await roster.open();

  await page.getByRole('button', { name: '成績', exact: true }).click();
  await expect(page.locator('#gradeTermWrap')).toContainText('測生甲');
  const termRowA = page.locator('#gradeTermWrap tr', { hasText: '測生甲' }).first();
  const termRowB = page.locator('#gradeTermWrap tr', { hasText: '測生乙' }).first();
  await expect(termRowA.locator('img.grade-photo')).toHaveCount(1);
  await expect(termRowB.locator('img.grade-photo')).toHaveCount(0);
  await expect(termRowB).toContainText('測生乙');

  await page.getByRole('button', { name: '每日加扣', exact: true }).click();
  await expect(page.locator('#sheetBody tr', { hasText: '測生甲' }).locator('img.grade-photo')).toHaveCount(1);
  await expect(page.locator('#sheetBody tr', { hasText: '測生乙' }).locator('img.grade-photo')).toHaveCount(0);

  // 同一班只讀一次照片，不因為切換分頁重複下載
  expect(calls.get.map(function (c) { return c.className; })).toEqual(['測試班']);

  // 回上課模式：座位表沒有任何照片
  await page.getByRole('button', { name: '上課模式', exact: true }).click();
  await expect(page.getByRole('button', { name: /01 號 測生甲/ })).toBeVisible();
  await expect(page.locator('#board img')).toHaveCount(0);
  await support.expectHealthy(health);
});

test('照片大小可選小／中／大並記住，成績頁點照片可放大，Esc 或點一下關閉', async function ({ page }) {
  const health = support.trackHealth(page);
  await mockPhotoApi(page, {
    photos: [{ seatNo: '01', name: '測生甲', photo: PIXEL_URL }]
  });
  await support.openApp(page);
  const roster = new RosterPage(page);
  await roster.open();

  const sizePicker = page.getByLabel('照片大小');
  await expect(sizePicker).toBeVisible();
  async function width(locator) {
    return Math.round((await locator.boundingBox()).width);
  }
  await sizePicker.selectOption({ label: '小' });
  const small = await width(roster.photo('測生甲'));
  await sizePicker.selectOption({ label: '大' });
  const large = await width(roster.photo('測生甲'));
  await sizePicker.selectOption({ label: '中' });
  const medium = await width(roster.photo('測生甲'));
  expect(small).toBeLessThan(medium);
  expect(medium).toBeLessThan(large);
  expect(medium, '預設中等尺寸不能再像以前一樣小').toBeGreaterThanOrEqual(90);

  // 選過的大小重新載入後仍保留
  await sizePicker.selectOption({ label: '大' });
  await page.reload();
  await roster.open();
  await expect(page.getByLabel('照片大小')).toHaveValue('l');

  await page.getByRole('button', { name: '成績', exact: true }).click();
  const thumb = page.locator('#gradeTermWrap tr', { hasText: '測生甲' }).first().locator('img.grade-photo');
  await expect(thumb).toHaveCount(1);
  await expect(page.locator('#photoZoom')).toBeHidden();
  await thumb.click();
  await expect(page.locator('#photoZoom')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#photoZoom')).toBeHidden();
  await thumb.click();
  await page.locator('#photoZoom').click();
  await expect(page.locator('#photoZoom')).toBeHidden();

  // 非名單／成績分頁不顯示大小選單
  await page.getByRole('button', { name: '課表', exact: true }).click();
  await expect(page.getByLabel('照片大小')).toBeHidden();
  await support.expectHealthy(health);
});

test('檔名沒有姓名時會讀取圖片內容切出多位學生，預覽確認後儲存並擋重複選擇', async function ({ page }) {
  const health = support.trackHealth(page);
  const calls = await mockPhotoApi(page, {
    photos: [],
    recognizedItems: [
      { matchedName: '測生甲', rawName: '測生甲', seatNo: '1', box_2d: [20, 10, 450, 480] },
      { matchedName: '測生乙', rawName: '測生乙', seatNo: '2', box_2d: [20, 510, 450, 980] },
      { matchedName: '', rawName: '路人丙', seatNo: '99', box_2d: [500, 10, 950, 480] }
    ]
  });
  await support.openApp(page);
  const roster = new RosterPage(page);
  await roster.open();
  await expect(roster.emptyPhoto('測生甲')).toBeVisible();

  const recResWait = page.waitForResponse(function (res) {
    return res.url().includes('script.google.com') && (res.request().postData() || '').includes('"action":"recognizeStudentPhotos"');
  });
  await roster.chooseFiles([
    pngFile('screenshot-1.png'),
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') }
  ]);
  expect((await recResWait).status()).toBe(200);

  await expect(roster.previewDialog).toBeVisible();
  await expect(roster.previewDialog).toContainText('共切出 3 張照片，已對到名單 2 位');
  await expect(roster.previewDialog).toContainText('notes.txt（不是 JPG／PNG 圖片）');
  await expect(roster.previewDialog).toContainText('讀到：路人丙（不在名單）');
  await expect(roster.previewSelect(1)).toHaveValue('測生甲');
  await expect(roster.previewSelect(2)).toHaveValue('測生乙');
  await expect(roster.previewSelect(3)).toHaveValue('');
  await expect(roster.savePreviewButton).toHaveText('儲存 2 張照片');

  // 負面情境：把第 3 張也選成「測生甲」，應阻擋重複並提示
  await roster.previewSelect(3).selectOption('測生甲');
  await roster.savePreviewButton.click();
  await expect(page.getByText('「測生甲」被選了兩張照片，請把多的一張改成「不儲存」')).toBeVisible();
  expect(calls.save).toEqual([]);

  // 改回「不儲存」再儲存
  await roster.previewSelect(3).selectOption('');
  const saveResWait = page.waitForResponse(function (res) {
    return res.url().includes('script.google.com') && (res.request().postData() || '').includes('"action":"saveStudentPhotos"');
  });
  await roster.savePreviewButton.click();
  expect((await saveResWait).status()).toBe(200);

  expect(calls.recognize).toHaveLength(1);
  expect(calls.recognize[0].image).toMatch(/^data:image\/jpeg;base64,/);
  expect(calls.save).toHaveLength(1);
  expect(calls.save[0].photos.map(function (p) { return p.name; })).toEqual(['測生甲', '測生乙']);
  expect(calls.save[0].photos[0].photo).toMatch(/^data:image\/jpeg;base64,/);
  expect(calls.save[0].photos[0].photo.length).toBeLessThan(48000);

  await expect(roster.previewDialog).toBeHidden();
  await expect(roster.photo('測生甲')).toBeVisible();
  await expect(roster.photo('測生乙')).toBeVisible();
  await expect(page.getByText('已存 2 張學生照片（只在教師名單顯示）')).toBeVisible();
  await support.expectHealthy(health);
});

test('單人照檔名本身就是學生姓名時直接對應，不必呼叫 AI', async function ({ page }) {
  const health = support.trackHealth(page);
  const calls = await mockPhotoApi(page, { photos: [] });
  await support.openApp(page);
  const roster = new RosterPage(page);
  await roster.open();

  await roster.chooseFiles([pngFile('01_測生甲.png')]);
  await expect(roster.previewDialog).toBeVisible();
  await expect(roster.previewSelect(1)).toHaveValue('測生甲');
  expect(calls.recognize, '檔名已對到單人姓名時不必送 AI').toEqual([]);

  await roster.savePreviewButton.click();
  await expect.poll(function () { return calls.save.length; }).toBe(1);
  await expect(roster.photo('測生甲')).toBeVisible();
  await support.expectHealthy(health);
});

test('選「全部班級」時不能上傳，也不讀照片', async function ({ page }) {
  const calls = await mockPhotoApi(page, { photos: [] });
  await support.openApp(page);
  const roster = new RosterPage(page);
  await roster.open();
  await expect.poll(function () { return calls.get.length; }).toBe(1);
  await roster.classFilter.selectOption('__all__');
  await roster.uploadButton.click();
  await expect(page.getByText('請先在上方「班級」選一個班，再上傳照片')).toBeVisible();
  expect(calls.get).toHaveLength(1);
  expect(calls.save).toEqual([]);
});

test('後端還沒部署照片功能時提示老師部署，不會壞掉', async function ({ page }) {
  const health = support.trackHealth(page);
  await mockPhotoApi(page, { getError: '未知的操作：getStudentPhotos', recognizeError: '未知的操作：recognizeStudentPhotos' });
  await support.openApp(page);
  const roster = new RosterPage(page);
  await roster.open();
  await expect(page.getByText('學生照片要先把新版 Code.gs 貼上 Apps Script 並部署新版本')).toBeVisible();
  await roster.chooseFiles([pngFile('801-1.png')]);
  await expect(roster.previewDialog).toContainText('請先把最新版 Code.gs 貼到 Apps Script');
  await expect(roster.savePreviewButton).toBeDisabled();
  await roster.cancelPreviewButton.click();
  await expect(roster.previewDialog).toBeHidden();
  await support.expectHealthy(health);
});
