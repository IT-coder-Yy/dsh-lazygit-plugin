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
        let body
        try { body = response.request().postDataJSON() }
        catch { assert.fail('浏览器 get-summary 无法解析 JSON 请求') }
        return body?.action === 'get-summary' && body.sessionId === sessionId
      }),
      button.click(),
    ])
    assert.equal(summary.status(), 200, '浏览器 get-summary 请求失败')
    let result
    try { result = await summary.json() }
    catch { assert.fail('浏览器 get-summary 无法解析 JSON 响应') }
    assert.ok(result?.ok === true, '浏览器 get-summary 读取 Git 状态失败')
    const topLevel = result.data?.topLevel
    assert.ok(typeof topLevel === 'string' && resolve(topLevel) === repo, '浏览器 get-summary 仓库目录不匹配')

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
