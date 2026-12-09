// Shared helpers for the browser E2E scripts (see e2e-full.mjs).
// Prereqs: `npm i puppeteer-core` next to these scripts, a local Chrome
// (set CHROME_PATH to override) and the packaged backend listening on the
// platform port (bun server.js with ACDE_APP_DATA/ACDE_APP_SOCKETS set).
import puppeteer from 'puppeteer-core';

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
export const BASE = 'http://acde.local/';
export const ADMIN = { name: 'Admin', email: 'admin@acde.local', password: 'acde-smoke-pass' };
export const WORKSPACE = 'Smoke Workspace';

export async function launch() {
  return puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    protocolTimeout: 240000,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-proxy-server',
      '--host-resolver-rules=MAP acde.local 127.0.0.1:3000, MAP localhost 127.0.0.1:3000',
    ],
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function bodyText(page) {
  return page.evaluate(() => document.body?.innerText || '');
}

async function clickButton(page, re) {
  return page.evaluate(reSrc => {
    const re = new RegExp(reSrc, 'i');
    const b = [...document.querySelectorAll('button')].find(x => re.test(x.innerText || x.getAttribute('aria-label') || ''));
    if (b) { b.click(); return true; }
    return false;
  }, re.source);
}

export async function ensureAuth(page, log = console.log) {
  for (let round = 0; round < 3; round++) {
    const txt = await bodyText(page);
    if (await page.$('input[name="name"]')) {
      log('ui: signup form');
      await page.type('input[name="name"]', ADMIN.name);
      await page.type('input[name="email"]', ADMIN.email);
      await page.type('input[name="password"]', ADMIN.password);
      await clickButton(page, /Sign up/);
      await sleep(5000);
      continue;
    }
    if (/Set up your workspace/i.test(txt)) {
      log('ui: workspace step');
      const inp = await page.$('input[name="workspaceName"]') || await page.$('input');
      await inp.click({ clickCount: 3 });
      await inp.type(WORKSPACE);
      await clickButton(page, /Continue/);
      await sleep(6000);
      continue;
    }
    if (/Sign in/i.test(txt) && await page.$('input[name="email"], input[type="email"]')) {
      log('api: login');
      const res = await page.evaluate(async (email, password) => {
        const r = await fetch('/api/authenticate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
        return { status: r.status, body: (await r.text()).slice(0, 150) };
      }, ADMIN.email, ADMIN.password);
      log('login status:', JSON.stringify(res));
      await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 120000 });
      await sleep(5000);
      continue;
    }
    if (/My App|Applications|Create new application|Drag and drop a component/i.test(txt)) {
      log('ui: logged in, url =', page.url());
      return true;
    }
    // unknown state: wait and retry
    log('ui: unknown state, waiting. url =', page.url(), 'text =', txt.slice(0, 120).replace(/\s+/g, ' '));
    await sleep(3000);
  }
  throw new Error('ensureAuth failed: ' + (await bodyText(page)).slice(0, 300));
}

export async function gotoApps(page) {
  await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 120000 });
  await sleep(3000);
}

if (process.argv[2] === 'run') {
  const browser = await launch();
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('console', m => { if (m.type() === 'error') console.log('[console]', m.text().slice(0, 140)); });
  await gotoApps(page);
  await ensureAuth(page);
  await sleep(2000);
  const info = await page.evaluate(() => ({
    url: location.href,
    bodyText: document.body?.innerText.slice(0, 900),
    buttons: [...document.querySelectorAll('button')].map(b => (b.innerText || b.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 40),
  }));
  console.log(JSON.stringify(info, null, 2));
  await page.screenshot({ path: 'shot-02-home.png' });
  await browser.close();
  console.log('DONE');
}
