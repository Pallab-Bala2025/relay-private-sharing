// Optional UI smoke test: install Playwright locally, or set RELAY_PLAYWRIGHT_PATH.
// Run with the server started: node scripts/browser-check.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require(process.env.RELAY_PLAYWRIGHT_PATH || 'playwright');

(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.RELAY_BROWSER_PATH ? { executablePath: process.env.RELAY_BROWSER_PATH } : {}) });
  const errors = [];
  const base = process.env.RELAY_TEST_URL || 'http://localhost:3000';
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1100 }, acceptDownloads: true });
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1, acceptDownloads: true });
  const pc = await desktop.newPage();
  const phone = await mobile.newPage();
  for (const page of [pc, phone]) page.on('pageerror', error => errors.push(error.message));
  await fs.mkdir('test-results', { recursive: true });
  try {
    await pc.goto(base);
    await pc.getByRole('heading', { name: 'Your files. A little closer.' }).waitFor();
    await phone.goto(base);
    await pc.getByText('Connected to the shared space', { exact: true }).waitFor();
    await phone.getByText('Connected to the shared space', { exact: true }).waitFor();
    assert.equal(await pc.locator('#create-room').count(), 0);
    const pdf = Buffer.from('%PDF-1.7\nRelay browser transfer test\n%%EOF');
    await pc.locator('#file-input').setInputFiles({ name: 'Project overview.pdf', mimeType: 'application/pdf', buffer: pdf });
    await pc.getByRole('button', { name: 'Download Project overview.pdf' }).waitFor();
    await pc.locator('#upload-progress').waitFor({ state: 'hidden' });
    await phone.getByRole('button', { name: 'Download Project overview.pdf' }).waitFor();
    assert.equal(await phone.getByRole('button', { name: 'Remove Project overview.pdf' }).count(), 0);
    assert.equal(new URL(phone.url()).hash, '');
    const downloadPromise = phone.waitForEvent('download');
    await phone.getByRole('button', { name: 'Download Project overview.pdf' }).click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), 'Project overview.pdf');
    assert.deepEqual(await fs.readFile(await download.path()), pdf);
    await phone.reload();
    await phone.getByRole('button', { name: 'Download Project overview.pdf' }).waitFor();
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    await phone.locator('#file-input').setInputFiles({ name: 'Weekend memories.png', mimeType: 'image/png', buffer: image });
    await phone.getByRole('button', { name: 'Download Weekend memories.png' }).waitFor();
    await phone.locator('#upload-progress').waitFor({ state: 'hidden' });
    await pc.getByRole('button', { name: 'Download Weekend memories.png' }).waitFor();
    assert.equal(await pc.getByRole('button', { name: 'Remove Weekend memories.png' }).count(), 0);
    await pc.getByRole('button', { name: 'Images', exact: true }).click();
    assert.equal(await pc.locator('.file-row').count(), 1);
    await pc.getByRole('button', { name: 'Videos', exact: true }).click();
    await pc.getByRole('heading', { name: 'Nothing in this category yet.' }).waitFor();
    await pc.getByRole('button', { name: 'All files', exact: true }).click();
    assert.equal(await pc.locator('.file-row').count(), 2);
    const reverseDownload = pc.waitForEvent('download');
    await pc.getByRole('button', { name: 'Download Weekend memories.png' }).click();
    assert.deepEqual(await fs.readFile(await (await reverseDownload).path()), image);
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Mobile page should not overflow horizontally');
    await pc.evaluate(() => window.scrollTo(0, 0));
    await phone.evaluate(() => window.scrollTo(0, 0));
    await pc.screenshot({ path: path.join('test-results', 'desktop.png'), fullPage: true });
    await phone.screenshot({ path: path.join('test-results', 'mobile.png'), fullPage: true });
    await phone.getByRole('button', { name: 'Remove Weekend memories.png' }).click();
    await phone.getByRole('button', { name: 'Download Weekend memories.png' }).waitFor({ state: 'detached' });
    await pc.getByRole('button', { name: 'Download Weekend memories.png' }).waitFor({ state: 'detached' });
    await pc.reload();
    await pc.getByRole('button', { name: 'Remove Project overview.pdf' }).click();
    await phone.getByRole('button', { name: 'Download Project overview.pdf' }).waitFor({ state: 'detached' });
    assert.deepEqual(errors, [], 'No uncaught browser errors');
    console.log('PASS: No-link sharing, automatic desktop → phone and phone → desktop updates, exact downloads, uploader-only removal, reload recovery, filters, mobile layout, and no browser errors.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
