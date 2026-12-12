import { Networks, getRemoteFileSize } from '../../utils/Networks.js'

import { Config } from '../../utils/index.js'
import { getFirstUrl, getDouyinQualityHeight, getDouyinQualityRatio } from './utils.js'

/**
 * 抖音分享页 HTML 解析（Web API 403 时的降级链路）
 * 与其他解析器同构：请求 www.iesdouyin.com/share/video/{id}/
 * 页面，正则提取 window._ROUTER_DATA 内嵌的 SSR 数据，不依赖官方 Web API，
 * 天然绕开 a_bogus 签名风控。
 */

const SHARE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'

const TTWID_REGISTER_URL = 'https://ttwid.bytedance.com/ttwid/union/register/'

/** 进程内记忆已注册的 ttwid，避免每次解析都重新注册 */
let ttwidCached = ''

const getShareHeaders = (cookie = '') => ({
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'User-Agent': SHARE_UA,
  Referer: 'https://www.iesdouyin.com/',
  ...(cookie ? { Cookie: cookie } : {})
})

const getTtwidRegisterHeaders = () => ({
  'Content-Type': 'application/json',
  'User-Agent': SHARE_UA,
  Referer: 'https://www.iesdouyin.com/',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  Origin: 'https://www.iesdouyin.com'
})

/**
 * 从 Set-Cookie 响应头中提取指定 cookie 值
 * @param {string[]} setCookieHeaders
 * @param {string} name
 * @returns {string}
 */
const extractCookie = (setCookieHeaders, name) => {
  for (const header of setCookieHeaders || []) {
    const match = String(header).match(new RegExp(`(?:^|;)\\s*${name}=([^;]+)`))
    if (match) return match[1]
  }
  return ''
}

/**
 * 注册匿名 ttwid token（抖音风控的匿名设备标识）
 * 带进程内缓存，成功注册一次后后续直接复用
 * @param {string} [existingCookie] 已有 cookie，优先沿用其中的 ttwid
 * @returns {Promise<string>} 完整的 Cookie 头（含 ttwid）
 */
/** 把 ttwid 合并进 Cookie 头；已有同名项时保持原值不重复 */
const withTtwid = (baseCookie, ttwid) => {
  if (!ttwid) return baseCookie
  if (extractCookie([baseCookie], 'ttwid')) return baseCookie
  return baseCookie ? `${baseCookie}; ttwid=${ttwid}` : `ttwid=${ttwid}`
}

export const ensureTtwid = async (existingCookie = '') => {
  const baseCookie = existingCookie || ''
  const existingTtwid = extractCookie([baseCookie], 'ttwid') || ttwidCached
  if (existingTtwid) {
    ttwidCached = existingTtwid
    // 缓存命中时必须把 ttwid 拼回 Cookie 头：
    // 此前直接返回 baseCookie（常为空串）会导致后续请求不带 ttwid，抖音返回不含 _ROUTER_DATA 的空壳页
    return withTtwid(baseCookie, existingTtwid)
  }

  try {
    const networks = new Networks({
      url: TTWID_REGISTER_URL,
      headers: getTtwidRegisterHeaders(),
      method: 'POST',
      body: JSON.stringify({
        region: 'cn',
        aid: 1768,
        needFid: false,
        service: 'www.iesdouyin.com',
        union: true,
        fid: ''
      }),
      timeout: 10000,
      maxRetries: 1
    })
    const resp = await networks.request()
    const setCookieHeaders = resp?.headers?.['set-cookie'] || []
    const ttwid = extractCookie(setCookieHeaders, 'ttwid')
    if (ttwid) {
      ttwidCached = ttwid
      logger.debug(`[抖音分享页] ttwid 注册成功`)
      return withTtwid(baseCookie, ttwid)
    }
    logger.debug('[抖音分享页] ttwid 注册未返回 cookie，将匿名请求')
    return baseCookie
  } catch (error) {
    logger.debug(`[抖音分享页] ttwid 注册失败（忽略，继续匿名请求）: ${error?.message || error}`)
    return baseCookie
  }
}

/**
 * 从分享页 HTML 中提取 _ROUTER_DATA 内嵌 JSON
 * @param {string} html
 * @returns {Object|null}
 */
const extractRouterData = (html) => {
  if (!html) return null
  const match = html.match(/window\._ROUTER_DATA\s*=\s*(.*?)<\/script>/s)
  if (!match || !match[1]) return null
  try {
    return JSON.parse(match[1].trim())
  } catch (error) {
    logger.debug(`[抖音分享页] _ROUTER_DATA JSON 解析失败: ${error?.message || error}`)
    return null
  }
}

/**
 * 提取作品数据（兼容视频页 video_(id)/page 与笔记页 note_(id)/page）
 * @param {Object} routerData
 * @returns {Object|null} 原始 VideoData
 */
const pickVideoData = (routerData) => {
  if (!routerData) return null
  const loader = routerData.loaderData || {}
  for (const key of ['video_(id)/page', 'note_(id)/page']) {
    const page = loader[key]
    const itemList = page?.videoInfoRes?.item_list
    if (Array.isArray(itemList) && itemList.length) return itemList[0]
  }
  return null
}

/** 分享页降级链路的清晰度梯度（ratio → 短边标称高度，与 douyin.js 的 getDouyinQualityHeight 同一套换算） */
const QUALITY_LADDER = [
  { ratio: '2160p', height: 2160 },
  { ratio: '1440p', height: 1440 },
  { ratio: '1080p', height: 1080 },
  { ratio: '720p', height: 720 },
  { ratio: '540p', height: 540 }
]

/**
 * 按清晰度梯度实测各档真实体积，构造与 Web API 同构的 bit_rate。
 * 分享页 SSR 数据不含 data_size，直接填 0 会让 maxAutoVideoSize 上限判断失效（超大视频被照常发出），
 * 因此逐个 ratio 探测 play 直链体积；同体积视为同一档（低清晰度请求会被服务端回退到最高可用档）去重。
 * @param {string} playUri 视频 uri
 * @param {number} srcW 原画宽
 * @param {number} srcH 原画高
 * @returns {Promise<Array>} bit_rate 数组；探测全失败时返回空数组，由上层远程探测兜底
 */
/**
 * 单档体积探测的超时预算。
 * 该探测只用于档位展示体积与「体积上限自动降档」判断，不该拖长解析：
 * 实测 CDN 单档 600~2100ms 波动，取 1200ms 上限，超时档位视为不可用（自动降级时跳过该档）。
 */
const PROBE_TIMEOUT_MS = 1200
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const buildProbedBitRate = async (playUri, srcW, srcH) => {
  if (!playUri) return []
  const shortSide = srcW > 0 && srcH > 0 ? Math.min(srcW, srcH) : 0
  const ladder = QUALITY_LADDER.filter(item => !shortSide || item.height <= shortSide)
  // 各档位探测互不依赖，并发执行：串行时 4~5 档累计 2s 以上，是分享页链路的主要耗时来源
  const sizes = await Promise.all(ladder.map(item => {
    const url = `https://aweme.snssdk.com/aweme/v1/play/?video_id=${playUri}&ratio=${item.ratio}&line=0`
    return Promise.race([
      getRemoteFileSize(url, { Referer: 'https://www.douyin.com/' }),
      sleep(PROBE_TIMEOUT_MS).then(() => 0)
    ]).then(size => ({ item, url, size }))
  }))

  const probed = []
  const seen = new Set()
  for (const { item, url, size } of sizes) {
    if (!(size > 0)) continue
    const key = Math.round(size / 1024)
    if (seen.has(key)) continue
    seen.add(key)
    probed.push({
      FPS: 30,
      play_addr: {
        uri: playUri,
        url_list: [url, url, url],
        data_size: size,
        width: srcH > 0 ? Math.round((srcW || srcH) * item.height / srcH) : 0,
        height: item.height
      }
    })
  }
  if (probed.length) {
    logger.debug(`[抖音分享页] 实测清晰度档位 ${probed.length} 个：${probed.map(i => `${(i.play_addr.data_size / (1024 * 1024)).toFixed(1)}MB`).join(' / ')}`)
  }
  return probed
}

/**
 * 将分享页的精简 VideoData 适配转换为 amagi 兼容的 aweme_detail 结构
 * 缺失字段（music/bit_rate/article_info 等）用安全默认值，保证上游渲染逻辑不崩
 * @param {Object} raw 分享页 VideoData
 * @returns {Promise<Object>} aweme_detail 兼容结构
 */
const normalizeAwemeDetail = async (raw) => {
  const rawVideo = raw?.video
  const rawVideoUri = rawVideo?.play_addr?.uri || ''
  const hasImages = Array.isArray(raw?.images) && raw.images.length > 0
  // 图文作品的 video.play_addr 实为背景音乐（完整URL/.mp3），非真实视频流，
  // 若仍当作视频会导致下载音乐文件冒充 mp4 发送（rich media transfer failed）
  const isMusicOnlyVideo = hasImages && (/^https?:/i.test(rawVideoUri) || /\.mp3/i.test(rawVideoUri))
  const video = isMusicOnlyVideo ? null : (rawVideo || {})
  const playUrl = video?.play_addr?.url_list?.find(Boolean) || ''
  const playUri = video?.play_addr?.uri || ''
  const durationMs = video?.duration || 0
  const statistics = raw?.statistics || {}

  // 无签名 play 端点：视频直链，配合 Range 探测/直下；ratio 跟随画质配置
  const ratio = getDouyinQualityRatio(Config.douyin?.videoQuality)
  const playEndpoint = playUri
    ? `https://aweme.snssdk.com/aweme/v1/play/?video_id=${playUri}&ratio=${ratio}&line=0`
    : playUrl
  // 兼容上游 url_list[2] 取值习惯，重复填充同一有效地址
  const playUrlList = [playEndpoint, playEndpoint, playEndpoint]

  // 按画质配置等比换算展示宽高，仅当原画高于目标档时才下调，源无尺寸则缺省
  const srcW = video?.width || 0
  const srcH = video?.height || 0
  const targetH = getDouyinQualityHeight(Config.douyin?.videoQuality)
  const renderWh = srcH > 0 && targetH && targetH < srcH
    ? { w: Math.round((srcW || srcH) * targetH / srcH), h: targetH }
    : { w: srcW, h: srcH }

  // 实测各清晰度档真实体积，使 maxAutoVideoSize 体积上限逻辑在降级链路同样生效
  const probedBitRate = video ? await buildProbedBitRate(playUri, srcW, srcH) : []

  const author = raw?.author || {}

  const aweme = {
    aweme_id: raw?.aweme_id || '',
    desc: raw?.desc || '',
    create_time: raw?.create_time || Math.floor(Date.now() / 1000),
    share_url: raw?.share_url || `https://www.douyin.com/video/${raw?.aweme_id || ''}`,
    preview_title: raw?.desc || '抖音视频',
    is_slides: false,
    aweme_type: video ? 0 : 68,
    images: raw?.images?.length ? raw.images : null,
    author: {
      nickname: author?.nickname || '未知用户',
      unique_id: author?.unique_id || '',
      short_id: author?.short_id || '',
      sec_uid: author?.sec_uid || '',
      avatar_thumb: { url_list: [getFirstUrl(author?.avatar_thumb), getFirstUrl(author?.avatar_medium)].filter(Boolean) },
      avatar_larger: { url_list: [getFirstUrl(author?.avatar_medium), getFirstUrl(author?.avatar_thumb)].filter(Boolean) }
    },
    statistics: {
      digg_count: statistics?.digg_count ?? 0,
      comment_count: statistics?.comment_count ?? 0,
      collect_count: statistics?.collect_count ?? 0,
      share_count: statistics?.share_count ?? 0,
      play_count: statistics?.play_count ?? 0
    },
    music: null,
    article_info: null,
    video: video
      ? {
        ...video,
        duration: durationMs,
        play_addr: video?.play_addr || { uri: playUri, url_list: playUrlList },
        play_addr_h264: { url_list: playUrlList },
        // 构造与 Web API 结构一致的 bit_rate：优先用实测档位；探测全失败时退回单档占位（体积未知，交由上层远程探测兜底）
        bit_rate: probedBitRate.length
          ? probedBitRate
          : [{
              FPS: 30,
              play_addr: {
                uri: playUri,
                url_list: playUrlList,
                data_size: 0,
                // 补展示宽高，使信息图与实际选中的清晰度一致；无目标档/源无尺寸时以 renderWh 兜底
                width: renderWh.w,
                height: renderWh.h
              }
            }],
        animated_cover: video?.cover || { url_list: [] },
        dynamic_cover: video?.cover || { url_list: [] },
        cover_original_scale: video?.cover || { url_list: [] },
        cover: video?.cover || { url_list: [] },
        origin_cover: video?.cover || { url_list: [] }
      }
      : null
  }
  return aweme
}

/**
 * 通过分享页解析抖音作品（视频 / 笔记）
 * 依次尝试 video 页与 note 页：笔记作品在 video 页拿不到 SSR 数据。
 * @param {string} awemeId 作品 ID
 * @param {string} [cookie] 现有 Cookie
 * @param {string[]} [pageTypes] 分享页类型尝试顺序，默认先 video 后 note；
 *   笔记作品只在 note 页有 SSR 数据，按链接类型传入可少发一次无效请求
 * @returns {Promise<{ data: { aweme_detail: Object } }>} amagi 兼容结构
 */
export const parseDouyinViaSharePage = async (awemeId, cookie = '', pageTypes = ['video', 'note']) => {
  const cookieWithTtwid = await ensureTtwid(cookie)
  const headers = getShareHeaders(cookieWithTtwid)

  let lastError = null
  for (const type of pageTypes) {
    try {
      const networks = new Networks({
        url: `https://www.iesdouyin.com/share/${type}/${awemeId}/`,
        headers,
        timeout: 15000,
        maxRetries: 1,
        type: 'text'
      })
      const html = await networks.getData()
      const raw = pickVideoData(extractRouterData(html))
      if (!raw) throw new Error(`分享页(${type})未找到作品数据`)

      const awemeDetail = await normalizeAwemeDetail(raw)
      logger.mark(`[抖音分享页] 解析成功: ${awemeId} (${awemeDetail.author?.nickname || '未知作者'})`)
      // _source 标记用于上游判断数据来源（多群并发单飞时也能正确识别）
      return { data: { aweme_detail: awemeDetail }, _source: 'sharePage' }
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`分享页解析失败: ${lastError?.message || '未找到作品数据'} (${awemeId})`)
}

/**
 * 通过 slidesinfo 接口解析图集 / 合辑（含实况与视频片段）
 *
 * 该接口只需匿名 ttwid，不需要 a_bogus 签名，返回的 images[] 原生带
 * clip_type 与 video 字段，是目前判断「图集里插入的视频片段」最可靠的数据源。
 * 视频 / 笔记作品会返回空列表，由分享页链路处理。
 * @param {string} awemeId 作品 ID
 * @param {string} [cookie] 现有 Cookie
 * @returns {Promise<{ data: { aweme_detail: Object } } | null>} 无图集数据时返回 null
 */
export const fetchDouyinSlidesInfo = async (awemeId, cookie = '') => {
  const cookieWithTtwid = await ensureTtwid(cookie)
  const params = new URLSearchParams({
    reflow_source: 'reflow_page',
    web_id: '1',
    device_id: '1',
    aweme_ids: `[${awemeId}]`,
    request_source: '200'
  })

  const networks = new Networks({
    url: `https://www.iesdouyin.com/web/api/v2/aweme/slidesinfo/?${params}`,
    headers: {
      'User-Agent': SHARE_UA,
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: `https://www.iesdouyin.com/share/slides/${awemeId}/`,
      // 使用 slides 页作为 Referer 才能命中该接口，缺失时返回空列表
      ...(cookieWithTtwid ? { Cookie: cookieWithTtwid } : {})
    },
    timeout: 15000,
    maxRetries: 1,
    type: 'text'
  })

  const text = await networks.getData()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    return null
  }

  const detail = json?.aweme_details?.[0]
  // 视频 / 笔记作品该接口返回空数组，交给分享页链路
  if (!detail) return null
  // 图集数据可能缺少分享页归一化时补的字段，只做必要兜底
  if (!Array.isArray(detail.images) || !detail.images.length) return null

  detail.preview_title = detail.preview_title || detail.desc || '抖音图集'
  logger.mark(`[抖音图集] 解析成功: ${awemeId} (${detail.author?.nickname || '未知作者'}, ${detail.images.length} 项)`)
  return { data: { aweme_detail: detail }, _source: 'slidesinfo' }
}
