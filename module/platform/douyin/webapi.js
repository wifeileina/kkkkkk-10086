import puppeteer from 'puppeteer'
import fs from 'node:fs'
import os from 'node:os'
import { newInjectedPage } from 'fingerprint-injector'
import { Config } from '../../utils/index.js'

/**
 * 抖音 Web API 详情请求模块（浏览器方案）。
 *
 * 背景：抖音 Web API（/aweme/v1/web/aweme/detail/）新增 ArgusSecurityPlugin 风控，
 * 对所有请求校验 UIFID 设备令牌。UIFID 必须由浏览器内的 webmssdk JS 动态生成再烙进签名，
 * 纯 HTTP（含旧 a_bogus [0,1,14]、新版 [0,1,8]、ttwid、甚至复制完整登录 cookie）均返回
 * 403「Uifid Not Found」，常见的媒体解析插件同样无法绕过。
 *
 * 可行方案：用无头浏览器打开抖音首页，让 webmssdk 生成 UIFID 等风控 cookie，再在页面上下文中
 * 直接 fetch detail 接口（credentials:'include' 带页面完整 cookie 与上下文），即可拿到完整
 * aweme_detail——含动图/实况图所需的 images[].clip_type 与 images[].video 字段。
 *
 * 输出沿用原契约 { data: { aweme_detail } }，供 douyin.js 直接消费，无需改动上层。
 */

const DOUYIN_HOME = 'https://www.douyin.com/'

/**
 * 全局浏览器解析串行闸（防风控）。
 * 同一时刻只允许一个浏览器解析存活，其余请求排队等待。
 * 设计上：一个完成解析后，其余同作品直接复用缓存数据/文件发送，而非各自重复请求平台接口，
 * 从而避免多群并发重复请求被抖音限流静默失败。
 */
let browserGate = Promise.resolve()
const runExclusive = (task) => {
  const run = browserGate.then(task)
  browserGate = run.then(() => {}, () => {})
  return run
}

/**
 * 浏览器单例 + 就绪页面。
 *
 * 默认（按需模式）：抖音解析主链路是纯 HTTP（slidesinfo + 分享页 SSR），本模块仅作兜底，
 * 解析结束立即关闭浏览器，不占常驻内存。
 *
 * 实验性常驻模式（advanced.douyinBrowserKeepAlive = true）：浏览器与已初始化页面一直保留，
 * 兜底解析可直接复用页面（省掉「启动 Chromium + 打开首页 + 固定等待」约 6~9 秒），代价是约 1GB 常驻内存。
 * 常驻下的兜底：
 * - 页面空闲超过 PAGE_FREEZE_MS 用 CDP 冻结，暂停首页视频与轮询，CPU 降到接近 0（内存不释放）；
 * - 内存看门狗每分钟检查：仅在浏览器进程组 RSS 自身超过 MEMORY_LIMIT_MB 时关闭释放。
 *   系统整体内存紧张由 swap 兜底，不因此中断常驻浏览器。
 */
let sharedBrowser = null
let sharedPage = null
let freezeTimer = null
let memoryTimer = null

/**
 * 是否启用「浏览器常驻」实验性模式（高级设置 → 实验性）。
 * 关闭（默认）：仅作兜底，解析结束立即关闭浏览器，不占常驻内存；
 * 开启：浏览器与就绪页面常驻，兜底解析可复用页面。
 */
const isKeepAlive = () => Config.advanced?.douyinBrowserKeepAlive === true

const PAGE_FREEZE_MS = 60 * 1000
/** 常驻页面「指纹注入 + 抖音首页就绪」实测约 1GB，仅在自身异常膨胀时释放 */
const MEMORY_LIMIT_MB = 1400
const MEMORY_CHECK_MS = 60 * 1000

const launchBrowser = async () => {
  const executablePath = getChromeExecutablePath()
  return puppeteer.launch({
    headless: 'new',
    ...(executablePath ? { executablePath } : {}),
    protocolTimeout: 60000,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--mute-audio',
      '--window-size=800,600',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-extensions',
      '--disable-notifications',
      '--disable-translate',
      '--renderer-process-limit=1',
      '--autoplay-policy=user-gesture-required',
      '--js-flags=--max-old-space-size=512'
    ],
    ignoreDefaultArgs: ['--enable-automation']
  })
}

/** 统计浏览器进程组（主进程 + 全部子进程）的 RSS 总和，仅 Linux 可读 /proc；其它平台返回 null。 */
const getBrowserRssMb = (rootPid) => {
  if (process.platform !== 'linux' || !rootPid) return null
  try {
    const children = new Map()
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
        if (!children.has(ppid)) children.set(ppid, [])
        children.get(ppid).push(Number(pid))
      } catch { /* 进程已退出 */ }
    }
    let totalKb = 0
    const stack = [rootPid]
    while (stack.length) {
      const pid = stack.pop()
      for (const child of children.get(pid) || []) stack.push(child)
      try {
        const match = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+) kB/)
        if (match) totalKb += Number(match[1])
      } catch { /* 进程已退出 */ }
    }
    return Math.round(totalKb / 1024)
  } catch {
    return null
  }
}

const closePage = async () => {
  const page = sharedPage
  sharedPage = null
  if (page && !page.isClosed()) await page.close().catch(() => {})
}

const closeBrowser = async () => {
  if (freezeTimer) { clearTimeout(freezeTimer); freezeTimer = null }
  if (memoryTimer) { clearInterval(memoryTimer); memoryTimer = null }
  const browser = sharedBrowser
  sharedBrowser = null
  await closePage()
  if (browser) await browser.close().catch(() => {})
}

/** 内存看门狗：仅常驻模式启用；无解析任务在跑时，浏览器自身进程组 RSS 超阈值才释放。 */
const startMemoryWatch = () => {
  if (memoryTimer || !isKeepAlive()) return
  memoryTimer = setInterval(() => {
    if (!sharedBrowser || activeBrowserParses > 0) return
    const rss = getBrowserRssMb(sharedBrowser.process()?.pid)
    if (rss && rss > MEMORY_LIMIT_MB) {
      globalThis.logger?.info?.(`[抖音] 浏览器占用 ${rss}MB 超过 ${MEMORY_LIMIT_MB}MB，释放常驻实例`)
      closeBrowser()
    }
  }, MEMORY_CHECK_MS)
  if (memoryTimer.unref) memoryTimer.unref()
}

/** 取单例浏览器；不存在则启动（常驻模式下同时开启内存看门狗）。 */
const getSharedBrowser = async () => {
  if (!sharedBrowser) {
    sharedBrowser = await launchBrowser()
    startMemoryWatch()
  }
  return sharedBrowser
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 冻结/唤醒常驻页面：冻结后首页视频与轮询停止，显著降低 CPU。 */
const setPageFrozen = async (frozen) => {
  if (!sharedPage || sharedPage.isClosed()) return
  try {
    const client = await sharedPage.createCDPSession()
    await client.send('Page.setWebLifecycleState', { state: frozen ? 'frozen' : 'active' }).catch(() => {})
    await client.detach().catch(() => {})
  } catch { /* 页面正在销毁等情况忽略 */ }
}

/** 空闲一段时间后冻结页面（仅常驻模式，有新任务会先唤醒）。 */
const scheduleFreeze = () => {
  if (!isKeepAlive()) return
  if (freezeTimer) clearTimeout(freezeTimer)
  freezeTimer = setTimeout(() => {
    freezeTimer = null
    if (activeBrowserParses === 0) setPageFrozen(true)
  }, PAGE_FREEZE_MS)
  if (freezeTimer.unref) freezeTimer.unref()
}

/**
 * 取一个已完成 webmssdk 初始化的页面。
 * - 复用常驻页面：跳过 goto 与固定等待，解析只需一次 fetch；
 * - 页面不存在/已崩溃/已关闭：新建页面并重新初始化。
 */
const ensureReadyPage = async () => {
  const browser = await getSharedBrowser()
  if (sharedPage && !sharedPage.isClosed()) {
    await setPageFrozen(false)
    return sharedPage
  }

  await closePage()
  const page = await newInjectedPage(browser, {
    fingerprintOptions: {
      devices: ['desktop'],
      operatingSystems: [getOperatingSystem()]
    }
  })

  try {
    // 页面崩溃或被浏览器回收时立即失效，下次取页面会重建，而不是复用坏页面
    const dropPage = () => {
      if (sharedPage === page) sharedPage = null
    }
    page.on('error', dropPage)
    page.on('close', dropPage)

    // 注意：为让页面 webmssdk 完整初始化并包装全局 fetch（自动追加 a_bogus/UIFID），
    // 这里不启用请求拦截，否则可能破坏 SDK 或提前发请求导致 403。
    try {
      await page.goto(DOUYIN_HOME, { timeout: 60000, waitUntil: 'domcontentloaded' })
    } catch (error) {
      // 机器负载高时首页偶发加载超时，重试一次；仍失败则关闭页面并交给上层降级
      await page.goto(DOUYIN_HOME, { timeout: 60000, waitUntil: 'domcontentloaded' }).catch(() => { throw error })
    }
    // 等待 webmssdk 完成 UIFID 生成与 fetch 签名包装（固定等待与验证探针一致）
    await sleep(5000)
    // 首页会自动播放推荐视频，暂停后常驻更省 CPU
    await page.evaluate(() => { for (const v of document.querySelectorAll('video')) { try { v.pause() } catch { } } }).catch(() => {})
  } catch (error) {
    await page.close().catch(() => {})
    throw error
  }

  sharedPage = page
  return page
}

const getOperatingSystem = () => {
  const platform = os.platform()
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'macos'
  return 'linux'
}

const getChromeExecutablePath = () => {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean)
  return candidates.find(item => fs.existsSync(item))
}

/** 页面内用完整风控 cookie 请求详情，返回完整 aweme_detail（可结构化克隆）。 */
const fetchDetailInPage = (page, awemeId) => page.evaluate(async (awemeId) => {
  const url = `https://www.douyin.com/aweme/v1/web/aweme/detail/?device_platform=webapp&aid=6383&channel=channel_pc_web&aweme_id=${awemeId}`
  const resp = await fetch(url, { credentials: 'include' })
  let json = null
  try { json = await resp.json() } catch { json = null }
  const detail = json?.aweme_detail || null
  return {
    status: resp.status,
    status_code: json?.status_code,
    aweme_id: detail?.aweme_id || null,
    detail
  }
})

/** 当前正在进行的浏览器解析数（用于并发时避免关闭仍被他人使用的共享浏览器） */
let activeBrowserParses = 0

/**
 * 请求详情；把页面异常（detached Frame、页面崩溃等）也收成结果，
 * 这样常驻页面的偶发失效可以走「重建页面重试」而不是直接降级。
 */
const tryFetchDetail = async (page, awemeId) => {
  try {
    return await Promise.race([
      fetchDetailInPage(page, awemeId),
      sleep(30000).then(() => ({ __timeout: true }))
    ])
  } catch (error) {
    return { __error: error?.message || String(error) }
  }
}

const isFetchFailed = (result, awemeId) => Boolean(
  !result ||
  result.__timeout ||
  result.__error ||
  result.status !== 200 ||
  result.status_code !== 0 ||
  String(result.aweme_id) !== String(awemeId)
)

/**
 * 通过无头浏览器获取完整 aweme_detail（携带 UIFID，可绕过 Argus 风控）。
 * 失败或超时时抛出异常，由上层降级到分享页解析。
 * 全程走「全局串行闸 + 浏览器与就绪页面常驻」，同一时刻仅一个 Chromium 存活，
 * 多群并发仅浏览器取数串行，其余复用缓存数据/文件发送，避免限流与内存峰值。
 * @param {string} awemeId 作品 ID
 * @returns {Promise<{ data: { aweme_detail: Object } }>}
 */
export const fetchDouyinDetailViaBrowser = (awemeId) => runExclusive(async () => {
  activeBrowserParses++
  try {
    let page = await ensureReadyPage()
    let result = await tryFetchDetail(page, awemeId)

    // 常驻页面签名过期、或被浏览器回收（detached Frame）时：重建页面后重试一次
    if (isFetchFailed(result, awemeId)) {
      await closePage()
      page = await ensureReadyPage()
      result = await tryFetchDetail(page, awemeId)
    }

    if (result?.__error) throw new Error(`浏览器(详情)请求异常: ${result.__error}`)
    if (result?.__timeout) throw new Error('浏览器(详情)请求超时')
    if (result?.status !== 200 || result?.status_code !== 0) throw new Error(`浏览器(详情)风控失败 status=${result?.status} code=${result?.status_code}`)
    if (!result?.detail || String(result.aweme_id) !== String(awemeId)) throw new Error('浏览器(详情)未匹配到目标作品')

    return { data: { aweme_detail: result.detail } }
  } catch (error) {
    // 重建页面后仍失败：释放整个浏览器，避免损坏状态被后续任务复用
    if (activeBrowserParses === 1) await closeBrowser()
    throw error
  } finally {
    activeBrowserParses--
    if (isKeepAlive()) {
      // 常驻模式：仅空闲后冻结页面省 CPU，浏览器与页面保留
      scheduleFreeze()
    } else if (activeBrowserParses === 0) {
      // 按需模式（默认）：本次兜底结束即释放，不占用常驻内存
      await closeBrowser()
    }
  }
})