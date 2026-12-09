import sharp from 'sharp'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import Config from './Config.js'
import Version from './Version.js'
import { Networks, baseHeaders } from './Networks.js'

// 封面一律完整展示（不裁切），高度 = 宽度 ÷ 宽高比，标题卡始终压在封面底部。
// 采样区域因此统一取整张图底部、约等于标题卡高度的那一条，和 CSS 里标题卡背后一致。
const COVER_BAND_PX = 360
const COVER_MARGIN_X = 0.05

const DARK_TEXT = [0x26, 0x21, 0x1a]
const LIGHT_TEXT = [0xf2, 0xf2, 0xf2]
const CREAM = [0xfd, 0xfc, 0xf8]
const DARK_BG = [0x1b, 0x1b, 0x1b]

const SOLID_LIGHT = {
  bg: '#fdfcf8', ink: '#26211a', soft: '#7f7668', line: '#e6dfd0', gold: '#8a6529'
}
const SOLID_DARK = {
  bg: '#1b1b1b', ink: '#f2f2f2', soft: 'rgba(242,242,242,.66)', line: '#333333', gold: '#cfcfcf'
}

// 底部品牌行的一句文案：优先进外部一言接口，失败或限频时用本地文案兜底
const BRAND_QUOTES = [
  '愿你出走半生，归来仍是少年。',
  '生活明朗，万物可爱。',
  '慢慢来，比较快。',
  '心有猛虎，细嗅蔷薇。',
  '星光不问赶路人，时光不负有心人。',
  '热爱可抵岁月漫长。',
  '且听风吟，静待花开。',
  '所见皆山海，所遇皆温柔。',
  '山高路远，看世界，也找自己。',
  '保持热爱，奔赴山海。',
  '万事胜意，来日方长。',
  '以欢喜心，慢度日常。',
  '人间烟火气，最抚凡人心。',
  '愿有岁月可回首，且以深情共白头。',
  '前路漫漫亦灿灿。'
]

// 一言接口：优先 hitokoto，备用其它公开接口，逐个尝试
const QUOTE_ENDPOINTS = [
  { url: 'https://v1.hitokoto.cn/?encode=text' },
  { url: 'https://international.v1.hitokoto.cn/?encode=text' },
  { url: 'https://api.xygeng.cn/one', json: true },
  { url: 'https://v2.jinrishici.com/one.json', json: true }
]
const QUOTE_WINDOW_MS = 60 * 1000
const QUOTE_MAX_PER_WINDOW = 2
const QUOTE_CACHE_TTL_MS = 5 * 60 * 1000
const QUOTE_REQUEST_TIMEOUT_MS = 2000

let quoteWindow = { start: 0, count: 0 }
let quoteCache = { text: '', at: 0 }
let quotePending = null

const pickLocalQuote = () => BRAND_QUOTES[Math.floor(Math.random() * BRAND_QUOTES.length)]

const normalizeQuote = (text) => String(text ?? '')
  .replace(/<[^>]*>/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 60)

const requestRemoteQuote = async () => {
  const deadline = Date.now() + 3000
  for (const endpoint of QUOTE_ENDPOINTS) {
    if (Date.now() > deadline) break
    try {
      const res = await fetch(endpoint.url, {
        signal: AbortSignal.timeout(QUOTE_REQUEST_TIMEOUT_MS),
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/plain, application/json' }
      })
      if (!res.ok) continue
      const raw = await res.text()
      const quote = normalizeQuote(endpoint.json ? JSON.parse(raw)?.data?.content : raw)
      if (quote) return quote
    } catch {
      // 失败直接换下一个接口
    }
  }
  return ''
}

const canRequestRemoteQuote = (now) => {
  if (now - quoteWindow.start >= QUOTE_WINDOW_MS) quoteWindow = { start: now, count: 0 }
  if (quoteWindow.count >= QUOTE_MAX_PER_WINDOW) return false
  quoteWindow.count++
  return true
}

/**
 * 取一句底部文案：每分钟最多请求 1~2 次外部接口，其余用本地文案混合；
 * 请求失败或并发时直接跳过，不拖慢出图。
 */
export const pickInfoQuote = async () => {
  const now = Date.now()
  if (quoteCache.text && now - quoteCache.at < QUOTE_CACHE_TTL_MS) {
    return Math.random() < 0.5 ? quoteCache.text : pickLocalQuote()
  }
  if (quotePending || !canRequestRemoteQuote(now)) return pickLocalQuote()
  quotePending = requestRemoteQuote()
    .then((text) => {
      if (text) quoteCache = { text, at: Date.now() }
      return text
    })
    .catch(() => '')
    .finally(() => {
      quotePending = null
    })
  const remote = await quotePending
  return remote || pickLocalQuote()
}

// 内置的两张机器头像：默认随机选一张
const INFO_CARD_AVATARS = ['bot-avatar.png', 'bot-avatar-2.png']
const INFO_CARD_IMAGE_DIR = 'resources/template/infoCard/images'

/**
 * 信息图顶部头像：默认随机使用内置头像；
 * 可在 app.infoCardAvatar 填文件名、绝对路径或 http(s) 链接自定义。
 */
export const pickInfoCardAvatar = () => {
  const custom = String(Config.app?.infoCardAvatar ?? '').trim()
  if (custom && custom !== 'random') {
    if (/^(https?:|data:|file:)/i.test(custom)) return custom
    const target = /^([a-zA-Z]:[\\/]|\/)/.test(custom)
      ? custom
      : join(Version.pluginPath, INFO_CARD_IMAGE_DIR, custom)
    return pathToFileURL(target).href
  }
  const name = INFO_CARD_AVATARS[Math.floor(Math.random() * INFO_CARD_AVATARS.length)]
  return pathToFileURL(join(Version.pluginPath, INFO_CARD_IMAGE_DIR, name)).href
}

// 卡提希娅台词（取自游戏内语音与官方档案），每次随机一句放在昵称后
const CARTETHYIA_LINES = [
  '流风冠冕，已没入汪洋。你，就是呼唤这把剑的人吗？',
  '属于骑士的故事开始了！',
  '这把剑，将循你的意志而动。',
  '要和我结伴冒险吗？',
  '我的剑术又精进了！',
  '感觉到了吗？属于风的频率……正回荡在你我的联结之间。',
  '即便身处命运的漩涡，我也有想要坚持的事。',
  '不必再踟蹰，当音符响起，我们已走完向前的第一步。',
  '今天要讲的故事是……正义的骑士，大战邪恶的鸣式！骑士卡提希娅，获胜！',
  '我仍旧不讨厌人们渴望幸福的祈祷。',
  '愿你内心最深处的渴望，能得偿所愿。',
  '我喜欢人们的笑容！',
  '好香呀——',
  '小睡一会儿……是梦啊。'
]

export const pickCartethyiaLine = () => CARTETHYIA_LINES[Math.floor(Math.random() * CARTETHYIA_LINES.length)]

const srgb = (v) => {
  const c = v / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
const luminance = (r, g, b) => 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b)
const contrast = (a, b) => {
  const hi = Math.max(a, b)
  const lo = Math.min(a, b)
  return (hi + 0.05) / (lo + 0.05)
}
const mix = (bg, scrim, a) => [
  a * scrim[0] + (1 - a) * bg[0],
  a * scrim[1] + (1 - a) * bg[1],
  a * scrim[2] + (1 - a) * bg[2]
]
const rgba = (rgb, a) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`
const toHex = (rgb) => '#' + rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('')

/**
 * 标题视觉长度：中文按 1，西文/数字按 0.55，空白按 0.35 估算。
 * @param {string} text
 * @returns {number}
 */
const visualLength = (text) => {
  let n = 0
  for (const ch of String(text || '')) {
    if (/\s/.test(ch)) {
      n += 0.35
    } else if (/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch)) {
      n += 1
    } else {
      n += 0.55
    }
  }
  return n
}

/**
 * 按标题长度选标题字号：越长越小，但不低于下限（保持明显大于作者/说明文字），
 * 超过最后一档仍放不下时由模板的 3 行截断出现省略号。
 * @param {string} text 标题
 * @param {number} max 最大字号
 * @param {number} min 最小字号（下限）
 * @returns {number}
 */
export const fitTitleSize = (text, max = 64, min = 44) => {
  const n = visualLength(text)
  const steps = [0, 6, 12, 18, 24].map(d => Math.max(min, max - d))
  const thresholds = [12, 18, 26, 36]
  if (n <= thresholds[0]) return steps[0]
  if (n <= thresholds[1]) return steps[1]
  if (n <= thresholds[2]) return steps[2]
  if (n <= thresholds[3]) return steps[3]
  return steps[4]
}

/**
 * 按模板文件 + 版式方向选标题字号：环绕（左侧封面）左栏较窄，字号上限相应更小。
 * @param {string} text 标题
 * @param {'poster'|'bento'} template 模板
 * @param {'portrait'|'landscape'} orientation 版式方向
 * @returns {number}
 */
export const fitTitleFor = (text, template, orientation) => {
  // 悬浮不分横竖，标题全宽；环绕封面在左侧，标题列更窄，字号降一档
  if (template === 'poster' || orientation !== 'portrait') return fitTitleSize(text, 64, 44)
  return fitTitleSize(text, 52, 40)
}

/**
 * 三种信息图版式：悬浮（侵入式，通用）+ 环绕（左侧封面）+ 瀑流（顶部封面）。
 * 版式决定布局，封面方向只影响内容比例，任意封面都能套用。
 */
const INFO_CARD_LAYOUTS = {
  poster: { file: 'poster', orientation: null },
  'bento-portrait': { file: 'bento', orientation: 'portrait' },
  'bento-landscape': { file: 'bento', orientation: 'landscape' }
}
const INFO_CARD_TEMPLATES = Object.keys(INFO_CARD_LAYOUTS)

/**
 * 读取高级设置里的信息图模板。poster / bento-portrait / bento-landscape 固定；
 * random / bento（旧值）/ 未设置时在三套版式中随机。
 * @returns {'poster'|'bento-portrait'|'bento-landscape'}
 */
export const pickInfoCardTemplate = () => {
  const configured = Config.advanced?.infoGraphicTemplate
  if (INFO_CARD_TEMPLATES.includes(configured)) return configured
  return INFO_CARD_TEMPLATES[Math.floor(Math.random() * INFO_CARD_TEMPLATES.length)]
}

/**
 * 把模板名解析成渲染文件与强制布局方向。
 * 环绕 / 瀑流的横竖由配置决定，不再跟随封面实际方向。
 * @param {'poster'|'bento-portrait'|'bento-landscape'} template
 * @returns {{file: 'poster'|'bento', orientation: 'portrait'|'landscape'|null}}
 */
export const resolveInfoCardLayout = (template) => INFO_CARD_LAYOUTS[template] || INFO_CARD_LAYOUTS.poster

/**
 * 把版式应用到封面色调对象：强制横竖，并在竖版遇到横封面时横向加宽整张卡片。
 * 左栏宽度按「横封面高度约 480px」推算，让封面上下最多留约 1/5 空白；
 * 竖封面保持在最适配的 520px 左栏，不做模糊填充。
 * @param {*} tone analyzeCoverTone 的返回值
 * @param {{file: 'poster'|'bento', orientation: 'portrait'|'landscape'|null}} layout
 * @returns {*}
 */
export const applyInfoCardLayout = (tone, layout) => {
  if (!tone) return tone
  if (layout.orientation) tone.orientation = layout.orientation
  const aspect = Number(tone.aspect) || 0
  let cardWidth = 1440
  let coverCol = 520
  if (layout.file === 'bento' && layout.orientation === 'portrait' && aspect >= 1.02) {
    // 横封面：加宽整张卡片，左封面栏同步变宽，封面按原比例放大
    coverCol = Math.min(900, Math.max(520, Math.round(480 * aspect)))
    cardWidth = 1440 + (coverCol - 520)
  }
  tone.cardWidth = cardWidth
  tone.coverCol = coverCol
  tone.style = `${tone.style || ''};--ic-width:${cardWidth}px;--ic-col:${coverCol}px`
  return tone
}

/**
 * 体积超限提示：把各平台模板里重复的文案判断收敛到一处。
 * @param {*} video 信息图的 video 数据
 * @returns {{text: string, tone: 'warn'|'muted'}|null}
 */
export const buildSizeHint = (video) => {
  if (!video || !video.sizeExceeded) return null
  if (video.overLimitAllowed) return { text: '已按指令强制下载超限视频', tone: 'muted' }
  if (video.overLimitHint === 'plain') return { text: '体积超限，已停止下载', tone: 'warn' }
  if (video.overLimitHint === 'all') return { text: '体积超限，继续下载请引用回复：xk解析', tone: 'warn' }
  if (video.overLimitHint === 'command') {
    return { text: `体积超限，继续下载请引用回复：xk解析 权限：${video.overLimitPermLabel}`, tone: 'warn' }
  }
  return null
}

const solveScrim = (cells, scrim, textLum) => {
  for (let a = 0.2; a <= 0.751; a += 0.05) {
    const ok = cells.every((cell) => {
      const m = mix(cell, scrim, a)
      return contrast(luminance(m[0], m[1], m[2]), textLum) >= 4.5
    })
    if (ok) return Number(a.toFixed(2))
  }
  return null
}

const minContrast = (cells, scrim, a, textLum) => Math.min(
  ...cells.map((cell) => {
    const m = mix(cell, scrim, a)
    return contrast(luminance(m[0], m[1], m[2]), textLum)
  })
)

const lightStyle = (decision) => {
  if (decision.mode === 'light') {
    const a = decision.alpha
    return {
      bg: rgba(CREAM, a), ink: '#26211a', soft: 'rgba(38,33,26,.62)',
      line: rgba(CREAM, Math.min(1, a + 0.35)), gold: '#8a6529'
    }
  }
  return { ...SOLID_LIGHT }
}

const darkStyle = (decision) => {
  if (decision.mode === 'dark') {
    const a = decision.alpha
    return {
      bg: rgba(DARK_BG, a), ink: '#f2f2f2', soft: 'rgba(242,242,242,.70)',
      line: 'rgba(242,242,242,.22)', gold: '#cfcfcf'
    }
  }
  return { ...SOLID_DARK }
}

/**
 * 深浅色只跟时间主题走：浅色主题恒用奶油系，深色主题恒用深色系。
 * 封面只决定遮罩透明度；深浅两套都保持半透明毛玻璃，
 * 透明度封顶 0.62，避免退化成实色卡。
 */
const decide = (cells, theme) => {
  const lums = cells.map(c => luminance(c[0], c[1], c[2])).sort((a, b) => a - b)
  const pct = (q) => lums[Math.min(lums.length - 1, Math.max(0, Math.floor(q * (lums.length - 1))))]
  const mean = lums.reduce((a, b) => a + b, 0) / lums.length
  const std = Math.sqrt(lums.reduce((a, b) => a + (b - mean) ** 2, 0) / lums.length)
  const range = pct(0.95) - pct(0.05)
  const highVar = range > 0.45 || std > 0.2

  const textLum = theme === 'dark' ? luminance(...LIGHT_TEXT) : luminance(...DARK_TEXT)
  const scrim = theme === 'dark' ? DARK_BG : CREAM
  const CAP = 0.62
  let alpha = highVar ? CAP : solveScrim(cells, scrim, textLum)
  if (alpha === null || alpha > CAP) alpha = CAP
  return { mode: theme, alpha, minContrast: minContrast(cells, scrim, alpha, textLum) }
}

const defaultTone = () => ({
  cover: '',
  orientation: 'landscape',
  aspect: 0.653,
  style: [
    `--lt-bg:${SOLID_LIGHT.bg}`, `--lt-ink:${SOLID_LIGHT.ink}`, `--lt-soft:${SOLID_LIGHT.soft}`,
    `--lt-line:${SOLID_LIGHT.line}`, `--lt-gold:${SOLID_LIGHT.gold}`,
    `--dk-bg:${SOLID_DARK.bg}`, `--dk-ink:${SOLID_DARK.ink}`, `--dk-soft:${SOLID_DARK.soft}`,
    `--dk-line:${SOLID_DARK.line}`, `--dk-gold:${SOLID_DARK.gold}`,
    '--ic-cover-ar:0.653', '--ic-cover-h:1440px', '--ic-bento-cover-h:1440px', '--ic-title-hi:rgba(255,255,255,0.35)'
  ].join(';')
})

const buildStyle = (light, dark) => [
  `--lt-bg:${light.bg}`, `--lt-ink:${light.ink}`, `--lt-soft:${light.soft}`,
  `--lt-line:${light.line}`, `--lt-gold:${light.gold}`,
  `--dk-bg:${dark.bg}`, `--dk-ink:${dark.ink}`, `--dk-soft:${dark.soft}`,
  `--dk-line:${dark.line}`, `--dk-gold:${dark.gold}`
].join(';')

/**
 * 纯程序分析封面：按悬浮封面的可见区域取样标题卡背后色带，
 * 算相对亮度 / WCAG 对比度，得出浅色、暗色两套标题卡样式。
 * 不做任何识别或推理，只做像素统计；失败时返回实色卡。
 * @param {string} url 封面地址
 * @param {Record<string, string>} [headers] 平台请求头（Referer / Cookie）
 * @returns {Promise<{cover: string, style: string, light: object, dark: object, bandHex: string}>}
 */
export const analyzeCoverTone = async (url, headers = {}) => {
  if (!url) return { ...defaultTone(), light: null, dark: null, bandHex: '' }
  try {
    const nets = new Networks({
      url,
      type: 'arraybuffer',
      timeout: 15000,
      headers: { ...baseHeaders, ...headers }
    })
    const raw = await nets.getData()
    const buffer = Buffer.from(raw)

    // 先按 EXIF 方向摆正，后续裁切坐标才和浏览器显示一致
    const normalized = await sharp(buffer).rotate().jpeg({ quality: 92 }).toBuffer()
    const meta = await sharp(normalized).metadata()
    if (!meta.width || !meta.height) throw new Error('封面尺寸无效')

    // 区分横/竖只是给模板记录方向（标题字号档位用），布局本身都按封面比例撑高
    const orientation = meta.height > meta.width * 1.02 ? 'portrait' : 'landscape'
    const aspect = meta.width / meta.height

    // 封面不裁切：悬浮与瀑流封面左右各留 40px 底色。
    // 瀑流固定置顶，因此任意封面都按 1360 宽计算并限高 1440；环绕交给左栏自适应。
    const posterW = 1440 - 40 * 2
    const fullH = Math.round(posterW / aspect)
    const coverH = orientation === 'portrait' ? Math.min(fullH, 1440) : fullH
    const bentoCoverH = Math.min(fullH, 1440)

    // 封面完整显示：取整图底部与标题卡等高的那条带
    const margin = Math.round(meta.width * COVER_MARGIN_X)
    const bandFrac = Math.min(0.5, COVER_BAND_PX / coverH)
    const bandH = Math.max(1, Math.round(meta.height * bandFrac))
    const top = meta.height - bandH
    const left = margin
    const bandW = Math.max(1, meta.width - margin * 2)

    const { data, info } = await sharp(normalized)
      .extract({ left, top, width: bandW, height: bandH })
      .resize(48, 24, { fit: 'fill' })
      .raw()
      .toBuffer({ resolveWithObject: true })

    const cells = []
    for (let cy = 0; cy < 24; cy += 8) {
      for (let cx = 0; cx < 48; cx += 8) {
        let r = 0, g = 0, b = 0, n = 0
        for (let y = cy; y < cy + 8; y++) {
          for (let x = cx; x < cx + 8; x++) {
            const i = (y * info.width + x) * info.channels
            r += data[i]; g += data[i + 1]; b += data[i + 2]; n++
          }
        }
        cells.push([r / n, g / n, b / n])
      }
    }

    const light = lightStyle(decide(cells, 'light'))
    const dark = darkStyle(decide(cells, 'dark'))

    // 不重复压缩：原图不超过画布宽度时直接用已摆正的 JPEG，超过才缩放
    const display = meta.width > 1440
      ? await sharp(normalized)
        .resize({ width: 1440 })
        .jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: '4:4:4' })
        .toBuffer()
      : normalized

    // 封面不裁切：横封面按宽度撑高；竖封面限高，完整图居中显示，两侧用模糊封面填充
    const mean = cells.reduce((acc, c) => [acc[0] + c[0], acc[1] + c[1], acc[2] + c[2]], [0, 0, 0])
      .map(v => v / cells.length)

    // 毛玻璃高光：取色带里最亮的 1/4 区块，提亮后作为玻璃高光色
    const sorted = [...cells].sort((a, b) => luminance(...b) - luminance(...a))
    const bright = sorted.slice(0, Math.max(1, Math.round(sorted.length * 0.25)))
    const brightMean = bright
      .reduce((acc, c) => [acc[0] + c[0], acc[1] + c[1], acc[2] + c[2]], [0, 0, 0])
      .map(v => v / bright.length)
    const highlight = brightMean.map(v => Math.min(255, Math.round(v + (255 - v) * 0.35)))

    return {
      cover: `data:image/jpeg;base64,${display.toString('base64')}`,
      style: `${buildStyle(light, dark)};--ic-cover-ar:${aspect.toFixed(4)};--ic-cover-h:${coverH}px;--ic-bento-cover-h:${bentoCoverH}px;--ic-title-hi:${rgba(highlight, 0.5)}`,
      light,
      dark,
      orientation,
      aspect,
      bandHex: toHex(mean)
    }
  } catch (error) {
    logger.debug(`[信息图] 封面亮度分析失败，回退实色卡: ${error?.message || error}`)
    return { ...defaultTone(), cover: url, light: null, dark: null, bandHex: '' }
  }
}
