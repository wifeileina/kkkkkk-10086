import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'
import Common from './Common.js'
import Config from './Config.js'

/**
 * 渲染前图片本地化。
 *
 * 背景：Yunzai 渲染使用 pageGotoParams.waitUntil = 'load'，即等页面内所有图片下载完才截图。
 * 评论图 / 信息图里的头像、封面、表情包都是平台 CDN 上的新 URL（浏览器缓存基本命中不了），
 * 实测单张评论图渲染耗时 5s+，全部花在等这些图片上。
 *
 * 做法：渲染前把这些图片并发下载到本地磁盘，模板引用 file:// 地址，
 * 页面 load 事件几乎瞬间触发；下载失败的图片保留原 URL，行为与改动前一致。
 */

/**
 * 模板中以 <img src> 消费的字段名白名单。
 * 只本地化这些字段，避免误伤 share_url、title 等文本字段。
 */
const IMAGE_FIELDS = new Set([
  'avatar', // 信息图作者头像 / B站评论头像
  'cover', // 信息图封面 / BGM 封面
  'userimageurl', // 抖音、快手评论头像
  'commentimage', // 抖音、快手评论图片
  'sticker', // 评论表情
  'img_src', // B站评论图片
  'frame', // B站头像框
  'icon_big_vip', // B站大会员图标
  'image', // 小红书用户头像
  'url_default' // 小红书评论图片
])

/** 按图片域名匹配 Referer，缺失会让部分 CDN 返回 403 */
const REFERER_RULES = [
  [/douyinpic\.com|douyinstatic\.com|byteimg\.com|snssdk\.com|douyin\.com/i, 'https://www.douyin.com/'],
  [/hdslb\.com|bilibili\.com|bilivideo\.com/i, 'https://www.bilibili.com/'],
  [/xhscdn\.com|xiaohongshu\.com/i, 'https://www.xiaohongshu.com/'],
  [/kuaishou\.com|kwimgs\.com|yximgs\.com|gifshow\.com|chenzhongtech\.com/i, 'https://www.kuaishou.com/']
]

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

// 注意：Common → Base → Render → 本模块 存在循环依赖，
// 模块顶层不能访问 Common.tempDri（此时 Common 尚未初始化完成），改为调用时解析
const getCacheDir = () => path.join(Common.tempDri.default, 'render-img')
const MAX_FILE_AGE_MS = 24 * 60 * 60 * 1000
const MAX_CACHE_BYTES = 200 * 1024 * 1024
/** 单张图片下载超时；超时或失败的图片回退为原 URL，由页面自行加载 */
const FETCH_TIMEOUT_MS = 6000
/** 整体预下载超时，避免个别慢图拖住渲染 */
const TOTAL_TIMEOUT_MS = 12000
/** 单张图片体积上限，超过则跳过（保留远程引用），避免表情包大图拖慢 */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024
const CONCURRENCY = 8

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const getReferer = (url) => {
  for (const [pattern, referer] of REFERER_RULES) {
    if (pattern.test(url)) return referer
  }
  return ''
}

const getExt = (url, contentType = '') => {
  const fromUrl = /\.(jpe?g|png|webp|gif|avif)(?:$|\?)/i.exec(url)?.[1]
  if (fromUrl) return `.${fromUrl.toLowerCase().replace('jpeg', 'jpg')}`
  if (/png/i.test(contentType)) return '.png'
  if (/webp/i.test(contentType)) return '.webp'
  if (/gif/i.test(contentType)) return '.gif'
  if (/avif/i.test(contentType)) return '.avif'
  return '.jpg'
}

const cacheKey = url => crypto.createHash('md5').update(url).digest('hex')

/** 删除过期缓存并按总量裁剪（只在首次渲染时执行一次，之后按间隔执行） */
let lastCleanup = 0
const cleanupCache = async () => {
  const now = Date.now()
  if (now - lastCleanup < 10 * 60 * 1000) return
  lastCleanup = now
  const cacheDir = getCacheDir()
  try {
    const entries = await fs.promises.readdir(cacheDir, { withFileTypes: true })
    const files = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const filePath = path.join(cacheDir, entry.name)
      try {
        const stat = await fs.promises.stat(filePath)
        if (now - stat.mtimeMs > MAX_FILE_AGE_MS) {
          await fs.promises.unlink(filePath).catch(() => { })
          continue
        }
        files.push({ filePath, size: stat.size, mtime: stat.mtimeMs })
      } catch { /* 文件已被并发删除 */ }
    }
    // 总量超限时按最久未访问优先删除
    let total = files.reduce((sum, item) => sum + item.size, 0)
    if (total <= MAX_CACHE_BYTES) return
    files.sort((a, b) => a.mtime - b.mtime)
    for (const item of files) {
      if (total <= MAX_CACHE_BYTES) break
      await fs.promises.unlink(item.filePath).catch(() => { })
      total -= item.size
    }
  } catch { /* 缓存目录不存在等情况忽略 */ }
}

/** 下载单张图片到缓存目录，返回 file:// 地址；失败返回空字符串 */
const downloadOne = async (url) => {
  const key = cacheKey(url)
  const cacheDir = getCacheDir()
  // 命中缓存：任意扩展名存在即直接复用
  try {
    const entries = await fs.promises.readdir(cacheDir)
    const hit = entries.find(name => name.startsWith(`${key}.`))
    if (hit) {
      const filePath = path.join(cacheDir, hit)
      // 刷新 mtime，供 LRU 裁剪参考
      await fs.promises.utimes(filePath, new Date(), new Date()).catch(() => { })
      return pathToFileURL(filePath).href
    }
  } catch { /* 首次运行目录不存在 */ }

  try {
    const referer = getReferer(url)
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        ...(referer ? { Referer: referer } : {})
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    if (!res.ok) return ''
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) return ''

    await fs.promises.mkdir(cacheDir, { recursive: true }).catch(() => { })
    const filePath = path.join(cacheDir, `${key}${getExt(url, res.headers.get('content-type') || '')}`)
    await fs.promises.writeFile(filePath, buf)
    return pathToFileURL(filePath).href
  } catch {
    return ''
  }
}

/** 受限并发执行 */
const runPool = async (items, worker) => {
  const queue = items.slice()
  const runners = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift()
      await worker(item)
    }
  })
  await Promise.all(runners)
}

/** 递归收集待本地化的字段（跳过循环引用） */
const collect = (node, out, seen) => {
  if (!node || typeof node !== 'object') return
  if (seen.has(node)) return
  seen.add(node)

  if (Array.isArray(node)) {
    for (const item of node) collect(item, out, seen)
    return
  }

  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'string' && IMAGE_FIELDS.has(key) && /^https?:\/\//i.test(value)) {
      out.push({ owner: node, key, url: value })
    } else if (value && typeof value === 'object') {
      collect(value, out, seen)
    }
  }
}

/**
 * 把渲染数据里的远程图片并发下载到本地，并就地替换为 file:// 地址。
 * @param {Record<string, any>} data 渲染数据（会被就地修改）
 * @returns {Promise<() => void>} 还原函数，渲染结束后调用可恢复原始 URL
 */
export const preloadRenderImages = async (data) => {
  const noop = () => { }
  // 配置关闭时不做任何处理
  if (Config.advanced?.renderImagePreload === false) return noop
  if (!data || typeof data !== 'object') return noop

  const targets = []
  collect(data, targets, new Set())
  if (!targets.length) return noop

  // 去重后下载，同一 URL 只请求一次
  const urls = [...new Set(targets.map(item => item.url))]
  const resolved = new Map()

  await fs.promises.mkdir(getCacheDir(), { recursive: true }).catch(() => { })
  await cleanupCache()

  const task = (async () => {
    await runPool(urls, async url => {
      const local = await downloadOne(url)
      if (local) resolved.set(url, local)
    })
  })()
  // 整体超时保护：超时后未完成的图片保留远程 URL
  await Promise.race([task, sleep(TOTAL_TIMEOUT_MS)])

  const restoreItems = []
  for (const { owner, key, url } of targets) {
    const local = resolved.get(url)
    if (!local) continue
    restoreItems.push({ owner, key, origin: owner[key] })
    owner[key] = local
  }

  if (restoreItems.length) {
    logger.debug?.(`[渲染] 图片本地化 ${restoreItems.length}/${urls.length} 张`)
  }

  return () => {
    for (const { owner, key, origin } of restoreItems) owner[key] = origin
  }
}

export default preloadRenderImages
