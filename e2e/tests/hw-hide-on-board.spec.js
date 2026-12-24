const { test, expect } = require('@playwright/test');
const support = require('./support');

/** 合成資料：今天往前推幾天的日期（台北）。 */
function daysAgo(n) {
  const d = new Date(support.taipeiDate() + 'T12:00:00+08:00');
  d.setDate(d.getDate() - n);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function homework(id, title, due, records, extra) {
  return Object.assign({ id: id, title: title, date: due, dueDate: due, max: 100, records: records }, extra || {});
}

/** 兩份過期作業：甲兩份都缺交，乙只缺第二份。 */
function seedTwoHomeworks(hideFirst) {
  return function (store) {
    store.grades['測試班'] = {
      homeworks: [
        homework('h1', '學習講義 9-1', daysAgo(6), { '01': { status: 'missing' }, '02': { status: 'submitted', score: 90 } }, hideFirst ? { hideMissing: true } : {}),
        homework('h2', '學習講義 9-2', daysAgo(4), { '01': { status: 'missing' }, '02': { status: 'missing' } })
      ]
    };
  };
}

/** 頁面物件：缺交提醒、座位卡缺交標示與教師缺交清單。 */
class HwHidePage {
  constructor(page) {
    this.page = page;
    this.remindDialog = page.getByRole('dialog', { name: /缺交作業/ });
    this.remindOk = page.getByRole('button', { name: '知道了' });
    this.banner = page.locator('#hwMissingBanner');
    this.teacherTabMissing = page.getByRole('button', { name: '缺交作業', exact: true });
  }

  async open(mutate) {
    await support.installCloud(this.page, { mutate: mutate });
    await support.stubGoogle(this.page, support.TEACHER_EMAIL);
    await support.openApp(this.page);
  }

  seatCard(name) {
    return this.page.getByRole('button', { name: new RegExp(name) }).first();
  }

  hideCheckbox(title) {
    return this.page.locator('#missingList .missing-item', { hasText: title }).getByRole('checkbox', { name: /座位表不顯示/ });
  }

  async dismissRemind() {
    await expect(this.remindDialog).toBeVisible();
    await this.remindOk.click();
    await expect(this.remindDialog).toBeHidden();
  }

  async goTeacherMissing() {
    await this.page.getByRole('button', { name: '教師模式', exact: true }).click();
    await this.teacherTabMissing.click();
    await expect(this.page.locator('#missingList')).toContainText('學習講義 9-2');
  }

  async backToBoard() {
    await this.page.getByRole('button', { name: '上課模式', exact: true }).click();
    await expect(this.seatCard('測生甲')).toBeVisible();
  }
}

test('勾「座位表不顯示」後，座位卡與缺交條不再列那份作業，其他作業照常顯示', async function ({ page }) {
  const health = support.trackHealth(page);
  const hw = new HwHidePage(page);
  await hw.open(seedTwoHomeworks(false));
  await hw.dismissRemind();
  await expect(hw.seatCard('測生甲')).toContainText('學習講義 9-1');
  await expect(hw.seatCard('測生甲')).toContainText('學習講義 9-2');
  await expect(hw.banner).toContainText('學習講義 9-1');

  await hw.goTeacherMissing();
  await expect(hw.hideCheckbox('學習講義 9-1')).not.toBeChecked();
  await hw.hideCheckbox('學習講義 9-1').check();
  await expect(page.getByText('座位表不再顯示這份作業的缺交')).toBeVisible();
  // 教師清單仍列出，只是標示為座位表不顯示
  await expect(page.locator('#missingList')).toContainText('學習講義 9-1');
  await expect(hw.hideCheckbox('學習講義 9-1')).toBeChecked();

  await hw.backToBoard();
  await expect(hw.seatCard('測生甲')).not.toContainText('學習講義 9-1');
  await expect(hw.seatCard('測生甲')).toContainText('學習講義 9-2');
  await expect(hw.seatCard('測生乙')).toContainText('學習講義 9-2');
  await expect(hw.banner).not.toContainText('學習講義 9-1');
  await expect(hw.banner).toContainText('學習講義 9-2');
  await support.expectTappable(hw.seatCard('測生甲'));
  await support.expectHealthy(health);
});

test('取消勾選後座位表恢復顯示', async function ({ page }) {
  const health = support.trackHealth(page);
  const hw = new HwHidePage(page);
  await hw.open(seedTwoHomeworks(true));
  await hw.dismissRemind();
  await expect(hw.seatCard('測生甲')).not.toContainText('學習講義 9-1');

  await hw.goTeacherMissing();
  await expect(hw.hideCheckbox('學習講義 9-1')).toBeChecked();
  await hw.hideCheckbox('學習講義 9-1').uncheck();
  await expect(page.getByText('座位表恢復顯示這份作業的缺交')).toBeVisible();

  await hw.backToBoard();
  await expect(hw.seatCard('測生甲')).toContainText('學習講義 9-1');
  await expect(hw.banner).toContainText('學習講義 9-1');
  await support.expectHealthy(health);
});

test('進班提醒不列已設為座位表不顯示的作業', async function ({ page }) {
  const health = support.trackHealth(page);
  const hw = new HwHidePage(page);
  await hw.open(seedTwoHomeworks(true));
  await expect(hw.remindDialog).toBeVisible();
  await expect(hw.remindDialog).toContainText('學習講義 9-2');
  await expect(hw.remindDialog).not.toContainText('學習講義 9-1');
  await hw.remindOk.click();
  await support.expectHealthy(health);
});

test('只有一份缺交作業且被隱藏時，不跳提醒也沒有缺交條', async function ({ page }) {
  const health = support.trackHealth(page);
  const hw = new HwHidePage(page);
  await hw.open(function (store) {
    store.grades['測試班'] = {
      homeworks: [homework('h1', '學習講義 9-1', daysAgo(6), { '01': { status: 'missing' }, '02': { status: 'missing' } }, { hideMissing: true })]
    };
  });
  await expect(hw.seatCard('測生甲')).toBeVisible();
  await expect(hw.remindDialog).toBeHidden();
  await expect(hw.seatCard('測生甲')).not.toContainText('學習講義 9-1');
  await expect(hw.banner).toBeHidden();
  await support.expectTappable(hw.seatCard('測生甲'));
  await support.expectHealthy(health);
});
