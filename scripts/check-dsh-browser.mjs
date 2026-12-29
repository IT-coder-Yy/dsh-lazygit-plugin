import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

/** Exercise the real Web UI using the smoke test's disposable session and repository. */
export async function checkBrowser({ entryUrl, sessionId, repo }) {
  const requireBrowser = createRequire(join(resolve(process.env.DSH_BROWSER_DIR), 'package.json'))
  const { chromium } = requireBrowser('playwright-core')
  const browser = await chromium.launch({ executablePath: process.env.DSH_BROWSER_EXECUTABLE, headless: true })
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1600, height: 980 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(90_000)
    const { origin } = new URL(entryUrl)
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    // The notice remains visible with a disabled button while DSH saves the choice.
    const welcome = page.getByRole('button', { name: /^(继续|Continue)$/, disabled: false })
    await page.addLocatorHandler(welcome, () => welcome.click())
    // Navigation errors can contain the login token.
    await page.goto(entryUrl, { waitUntil: 'domcontentloaded' }).catch(() => assert.fail('DSH 浏览器登录失败'))

    const button = page.locator('.gg-workbench-action:visible')
    const session = page.getByText('Git Compatibility Test', { exact: true }).first()
    await session.or(button).first().waitFor()
    // DSH may select a blank session without displaying its title in the sidebar.
    if (await session.isVisible()) await session.click()
    const [summary] = await Promise.all([
      page.waitForResponse(response => {
        if (new URL(response.url()).pathname !== '/lazygit' || response.request().method() !== 'POST') return false
        const body = response.request().postDataJSON()
        return body.action === 'get-summary' && body.sessionId === sessionId
      }),
      button.click(),
    ])
    assert.equal(summary.status(), 200)
    const result = await summary.json()
    assert.equal(result.ok, true, '浏览器应能读取当前会话的 Git 状态')
    assert.equal(resolve(result.data.topLevel), repo)

    const panel = page.locator('.gg-workbench')
    await panel.locator('.gg-file-path').filter({ hasText: 'file.txt' }).click()
    await panel.locator('.gg-review-line.added').filter({ hasText: 'changed' }).waitFor()
    await panel.locator('#gg-tab-proposal').click()
    await panel.locator('.gg-chat-toggle').click()
    await panel.locator('.gg-side-chat').getByRole('textbox').waitFor()
    await panel.locator('.gg-workbench-close').click()
    await panel.waitFor({ state: 'hidden' })
    console.log('浏览器登录、Git 按钮、工作台开关、仓库选择、文件差异与侧聊输入框通过。')
  } finally {
    await browser.close()
  }
}
