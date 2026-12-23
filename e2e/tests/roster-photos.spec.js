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

/** 攔下照片 API；其他動作交回 support.installCloud 的假雲端。 */
async function mockPhotoApi(page, options) {
  const calls = { get: [], save: [] };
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

test('上傳照片依檔名對名單，對不到與相近不明的不會存', async function ({ page }) {
  const health = support.trackHealth(page);
  const calls = await mockPhotoApi(page, { photos: [] });
  const dialogs = [];
  page.on('dialog', function (dialog) { dialogs.push(dialog.message()); });
  await support.openApp(page);
  const roster = new RosterPage(page);
  await roster.open();
  await expect(roster.emptyPhoto('測生甲')).toBeVisible();

  await roster.chooseFiles([
    pngFile('01_測生甲.png'),
    pngFile('測生己.png'),
    pngFile('99_路人.png'),
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') }
  ]);

  await expect.poll(function () { return calls.save.length; }).toBe(1);
  const sent = calls.save[0];
  expect(sent.className).toBe('測試班');
  expect(sent.photos).toHaveLength(1);
  expect(sent.photos[0].name).toBe('測生甲');
  expect(sent.photos[0].seatNo).toBe('01');
  expect(sent.photos[0].photo).toMatch(/^data:image\/jpeg;base64,/);
  expect(sent.photos[0].photo.length).toBeLessThan(48000);

  expect(dialogs).toHaveLength(1);
  expect(dialogs[0]).toContain('依姓名對到 1 張');
  expect(dialogs[0]).toContain('測生己.png（名單沒有這位學生）');
  expect(dialogs[0]).toContain('99_路人.png');
  expect(dialogs[0]).toContain('notes.txt（不是 JPG／PNG 圖片）');
  expect(dialogs[0]).toContain('座位表不會顯示');

  await expect(roster.photo('測生甲')).toBeVisible();
  await expect(page.getByText('已存 1 張學生照片（只在教師名單顯示）')).toBeVisible();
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
  await mockPhotoApi(page, { getError: '未知的操作：getStudentPhotos' });
  await support.openApp(page);
  const roster = new RosterPage(page);
  await roster.open();
  await expect(page.getByText('學生照片要先把新版 Code.gs 貼上 Apps Script 並部署新版本')).toBeVisible();
  await expect(page.locator('#dbBody img')).toHaveCount(0);
  await support.expectHealthy(health);
});
