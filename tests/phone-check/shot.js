// Phone-width smoke test: log in as superadmin, visit dashboard
// + clients + server + users + settings, screenshot at 390px, and
// measure horizontal overflow.
// Usage: node shot.js <base-url> <username> <password>
// Chromium comes from Playwright's own download (the Meta
// Chromium in this VM refuses headless startup outside its
// sandbox). Screenshots go to tests/phone-check/ in the repo
// working tree for the report (gitignored via *.png? no —
// they are kept out of the repo by writing to /tmp instead;
// see run-phone-check.sh).
const { chromium } = require('playwright-core');

async function visit(page, url, path, shot, label) {
  await page.goto(`${url}${path}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  console.log(`${label} scrollWidth @390:`, await page.evaluate(() => document.documentElement.scrollWidth));
  await page.screenshot({ path: `/tmp/pwtest/${shot}` });
}

(async () => {
  const [url, username, password] = process.argv.slice(2);
  const browser = await chromium.launch({
    // The full Chrome binary (Playwright's headless shell is a
    // separate download; the full build works headless too).
    executablePath: process.env.CHROME_PATH || `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux/chrome`,
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE ERROR:', m.text()); });
  page.on('pageerror', (e) => console.log('PAGE ERROR:', e.message));

  await page.goto(`${url}/login`, { waitUntil: 'networkidle' });
  await page.fill('#username', username);
  await page.fill('#password', password);
  await page.click('button[type="submit"]');
  await page.waitForURL('**/', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(1500);
  console.log('after login url:', page.url());
  console.log('dashboard scrollWidth @390:', await page.evaluate(() => document.documentElement.scrollWidth));
  await page.screenshot({ path: '/tmp/pwtest/dashboard-390.png' });

  await visit(page, url, '/clients', 'clients-390.png', 'clients');
  console.log(
    'clients table container:',
    JSON.stringify(await page.evaluate(() => {
      const el = document.querySelector('.overflow-x-auto');
      return el ? { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth } : null;
    })),
  );
  console.log('clients body text:', (await page.textContent('body')).slice(0, 300).replace(/\s+/g, ' '));

  await visit(page, url, '/server', 'server-390.png', 'server');

  await visit(page, url, '/users', 'users-390.png', 'users');
  console.log(
    'users table container:',
    JSON.stringify(await page.evaluate(() => {
      const el = document.querySelector('.overflow-x-auto');
      return el ? { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth } : null;
    })),
  );
  console.log('users body text:', (await page.textContent('body')).slice(0, 300).replace(/\s+/g, ' '));

  await visit(page, url, '/settings', 'settings-390.png', 'settings');
  console.log('settings body text:', (await page.textContent('body')).slice(0, 300).replace(/\s+/g, ' '));

  await visit(page, url, '/account', 'account-390.png', 'account');
  console.log('account body text:', (await page.textContent('body')).slice(0, 300).replace(/\s+/g, ' '));

  // Forgot-password is a public page (no login needed): with no
  // SMTP configured in this test setup it shows the CLI-token
  // form. Visit it plain and with ?username=&token= prefill.
  await visit(page, url, '/forgot-password', 'forgot-password-390.png', 'forgot-password');
  console.log('forgot-password body text:', (await page.textContent('body')).slice(0, 300).replace(/\s+/g, ' '));
  await visit(page, url, '/forgot-password?username=boss&token=abc123', 'forgot-password-prefill-390.png', 'forgot-password-prefill');
  console.log(
    'forgot-password prefill:',
    JSON.stringify(await page.evaluate(() => ({
      username: document.querySelector('#username')?.value ?? null,
      token: document.querySelector('#token')?.value ?? null,
    }))),
  );
  await browser.close();
})().catch((e) => { console.error('SHOT FAILED:', e.message); process.exit(1); });
