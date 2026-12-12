import { Base, Config, UploadRecord, Networks, Render, Common, downloadFile, downloadVideo, uploadFile, baseHeaders, processImageUrl, makeForwardMsg, makeForwardMsgBatched, buildForwardTitle, getRemoteFileSize, markParseFailed, markParseLimited, canBypassSizeLimit, overLimitHintMode, overLimitPermissionLabel, isCommandParse, shouldSkipInfoGraphic, markInfoGraphicSent, isImageFileSendMode, buildMediaName, sendMediaFiles, shouldArchiveMedia, getTierSizeLimitBytes, getAutoSizeLimitMb, buildTierMessage, buildQualityLabel, pickInfoCardTemplate, resolveInfoCardLayout, applyInfoCardLayout, analyzeCoverTone, buildSizeHint, fitTitleFor, pickInfoQuote, pickInfoCardAvatar, pickCartethyiaLine } from '../../utils/index.js'
import { getCachedData, setCachedData, runSingleFlightData } from '../../utils/ResourceCache.js'
import { getFirstUrl, getDouyinQualityHeight, getDouyinQualityRatio, getDouyinMusicUrl, getDouyinLiveVideoUrl, isDouyinClipVideo, getDouyinClipVideoUrl } from './utils.js'
import { parseDouyinViaSharePage, fetchDouyinSlidesInfo } from './sharePage.js'
import { fetchDouyinDetailViaBrowser } from './webapi.js'
import { markdown } from '@karinjs/md-html'
import { burnDanmaku } from '../common/danmaku.js'
import { buildLivePhotoMessages, buildLivePhotoTipMessage } from '../common/livePhoto.js'
import { douyinComments } from './index.js'
import { resolveCommentLimit } from '../common/commentLimit.js'
import { getDouyinWorkCoverUrl, isDouyinArticle, isDouyinVideo, parseJsonSafely } from './workType.js'
import { getDouyinData } from './api.js'
import fs from 'fs'

/**
 * @typedef {Object} PlayAddress
 * @property {number} data_size - 视频数据大小(字节)
 * @property {string} file_cs - 文件校验信息
 * @property {string} file_hash - 文件哈希值
 * @property {number} height - 视频高度
 * @property {string} uri - 视频URI
 * @property {string} url_key - URL密钥
 * @property {string[]} url_list - URL列表
 * @property {number} width - 视频宽度
 */

/**
 * @typedef {Object} dyVideo
 * @property {number} FPS - 帧率
 * @property {string} HDR_bit - HDR比特信息
 * @property {string} HDR_type - HDR类型
 * @property {number} bit_rate - 比特率
 * @property {string} format - 视频格式
 * @property {string} gear_name - 清晰度名称
 * @property {number} is_bytevc1 - 是否使用bytevc1编码
 * @property {number} is_h265 - 是否使用h265编码
 * @property {PlayAddress} play_addr - 播放地址信息
 * @property {number} quality_type - 清晰度类型
 * @property {string} video_extra - 额外视频信息
 */

const formatVideoDuration = (duration) => {
  const seconds = Math.floor((duration || 0) / 1000)
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`
}
const formatVideoStats = (statistics = {}) => [
  `\n点赞：${Common.count(statistics.digg_count)}`,
  `评论：${Common.count(statistics.comment_count)}`,
  `收藏：${Common.count(statistics.collect_count)}`,
  `分享：${Common.count(statistics.share_count)}`,
  statistics.recommend_count !== undefined ? `推荐：${Common.count(statistics.recommend_count)}` : ''
].filter(Boolean).join('\n')

const hasDouyinContent = (key) => Array.isArray(Config.douyin.sendContent) && Config.douyin.sendContent.includes(key)

/** Render 多页时返回数组，展开后放入消息列表，避免合并转发里出现嵌套数组 */
const pushRenderedMessages = (list, rendered) => {
  if (Array.isArray(rendered)) list.push(...rendered)
  else list.push(rendered)
}

/**
 * 下载图集内插入的独立视频片段，并按普通视频构造消息（不参与实况合成）。
 * 下载失败返回 null，由调用方回退成静态图。
 */
const buildDouyinClipVideo = async (item, headers, nameParts, index, total) => {
  const clipUrl = getDouyinClipVideoUrl(item)
  if (!clipUrl) return null
  const clipFile = await downloadFile(clipUrl, { title: `Douyin_tmp_V_${Date.now()}.mp4`, headers })
  if (!clipFile?.filepath) return null
  return {
    file: clipFile,
    message: segment.video(Config.upload.videoSendMode === 'base64'
      ? `base64://${fs.readFileSync(clipFile.filepath).toString('base64')}`
      : `file://${clipFile.filepath}`),
    fileItem: isImageFileSendMode()
      ? { source: clipFile.filepath, baseName: buildMediaName({ ...nameParts, index, total, style: 'media' }), ext: '.mp4' }
      : null
  }
}

const normalizeForwardText = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

/** 提取转发/文件名所需的作者、描述与标签（文件名规则与转发标题一致）。 */
const buildDouyinNameParts = (aweme = {}) => {
  const description = normalizeForwardText(aweme.desc)
  const tags = []
  const addTag = (value) => {
    const tag = normalizeForwardText(String(value ?? '').replace(/^#+/, ''))
    if (tag && !tags.includes(tag)) tags.push(tag)
  }

  for (const item of aweme.text_extra || []) {
    if (item?.hashtag_name) addTag(item.hashtag_name)
  }

  // 兼容分享页/降级数据没有 text_extra 的情况，从作品描述中提取 #标签。
  const cleanDescription = description
    .replace(/#\s*([^\s#]+)/g, (_, tag) => {
      addTag(tag)
      return ' '
    })
    .replace(/\s+/g, ' ')
    .trim()

  return {
    author: normalizeForwardText(aweme.author?.nickname).replace(/^@+/, ''),
    description: cleanDescription || normalizeForwardText(aweme.preview_title),
    tags
  }
}

/** 构造合辑转发标题：@作者 作品描述 #标签，空字段不保留多余空格。 */
const buildDouyinForwardTitle = (aweme = {}) => buildForwardTitle(buildDouyinNameParts(aweme))

/**
 * 作者统计（粉丝 / 获赞）缓存。
 * 作品详情与分享页数据里的 author 通常不带这两项，需要按 sec_uid 补一次用户主页数据；
 * 按作者缓存 10 分钟，避免同一作者被频繁解析时反复请求（容易触发风控）。
 */
const AUTHOR_STATS_TTL = 10 * 60 * 1000
const authorStatsCache = new Map()

/**
 * 补全作者统计：优先用作品数据自带的粉丝 / 获赞，缺失时请求用户主页数据。
 * 请求失败只记 debug 日志，保持「无法获取」，不影响解析流程。
 * @param {Record<string, any>} author 作品作者信息
 * @returns {Promise<{follower_count: number|null, total_favorited: number|null}>}
 */
const resolveDouyinAuthorStats = async (author = {}) => {
  const stats = {
    follower_count: author.follower_count ?? null,
    total_favorited: author.total_favorited ?? null
  }
  if (stats.follower_count != null && stats.total_favorited != null) return stats
  const secUid = author.sec_uid
  if (!secUid) return stats
  const cached = authorStatsCache.get(secUid)
  if (cached && Date.now() - cached.at < AUTHOR_STATS_TTL) return cached.stats
  try {
    const res = await getDouyinData('用户主页数据', { sec_uid: secUid, typeMode: 'strict' })
    const user = res?.data?.user || {}
    const next = {
      follower_count: user.follower_count ?? stats.follower_count,
      total_favorited: user.total_favorited ?? stats.total_favorited
    }
    // 上限保护：长时间运行后缓存不无限增长
    if (authorStatsCache.size >= 200) authorStatsCache.clear()
    authorStatsCache.set(secUid, { stats: next, at: Date.now() })
    return next
  } catch (error) {
    logger.debug(`[抖音] 作者统计获取失败（忽略）: ${error?.message || error}`)
    return stats
  }
}

/**
 * 图文信息图：用首图当封面，字段与视频信息图保持一致。
 * 仅在开启 info 且需要发图时调用；失败只记录日志，不影响图片发送。
 */
const sendDouyinImageInfoCard = async (e, aweme = {}) => {
  const awemeId = aweme.aweme_id
  if (!hasDouyinContent('info') || !awemeId || shouldSkipInfoGraphic(e, awemeId)) return
  try {
    const images = Array.isArray(aweme.images) ? aweme.images : []
    if (!images.length) return
    const displayContent = Config.douyin.displayContent || ['cover', 'title', 'author', 'stats']
    const first = images[0] || {}
    const coverUrl = first.url_list?.[2] || first.url_list?.[1] || first.url_list?.[0] || ''
    const template = pickInfoCardTemplate()
    const layout = resolveInfoCardLayout(template)
    const tone = displayContent.includes('cover') && coverUrl
      ? await analyzeCoverTone(coverUrl, {
        Referer: 'https://www.douyin.com/',
        Cookie: Config.cookies.douyin || ''
      })
      : { cover: '', style: '', orientation: 'landscape', light: null, dark: null, bandHex: '' }
    // 环绕 / 瀑流的横竖由版式决定；环绕遇到横封面时整卡横向加宽
    applyInfoCardLayout(tone, layout)

    const desc = aweme.desc || aweme.preview_title || ''
    const hashtags = [...new Set((desc.match(/#[^\s#]+/g) || []).map((h) => h.slice(1)))]
    const cleanDesc = desc.replace(/#[^\s#]+/g, '').replace(/[ \t]+/g, ' ').trim()
    const cardTitle = displayContent.includes('title') ? (cleanDesc || aweme.preview_title || '无标题') : ''
    const statistics = aweme.statistics || {}
    const author = aweme.author || {}
    // 粉丝 / 获赞只在展示作者信息时才补取，不展示就不额外请求
    const authorStats = displayContent.includes('author') ? await resolveDouyinAuthorStats(author) : null
    const music = aweme.music
    const card = {
      platform: 'douyin',
      kicker: 'DOUYIN · IMAGE',
      brand: '小卡解析 ktxyAria',
      avatar: pickInfoCardAvatar(),
      characterLine: pickCartethyiaLine(),
      brandQuote: await pickInfoQuote(),
      title: cardTitle,
      titleSize: fitTitleFor(cardTitle, layout.file, layout.orientation || tone.orientation),
      desc: '',
      descHtml: false,
      hashtags: displayContent.includes('title') ? hashtags : [],
      titleMeta: [
        Common.convertTimestampToDateTime(aweme.create_time),
        `${images.length} 张图`,
        awemeId
      ].filter(Boolean),
      stats: displayContent.includes('stats')
        ? [
          { label: '点赞', value: statistics.digg_count },
          { label: '评论', value: statistics.comment_count },
          { label: '收藏', value: statistics.collect_count },
          { label: '分享', value: statistics.share_count }
        ].map(item => ({ ...item, value: Common.count(item.value) }))
        : [],
      author: displayContent.includes('author')
        ? {
          name: author.nickname || '无法获取',
          avatar: getFirstUrl(author.avatar_thumb) || getFirstUrl(author.avatar_larger),
          id: `抖音号 ${author.unique_id || author.short_id || '无法获取'}`,
          extra: [
            { label: '粉丝', value: Common.count(authorStats?.follower_count) },
            { label: '获赞', value: Common.count(authorStats?.total_favorited) }
          ]
        }
        : null,
      music: music
        ? {
          title: music.title,
          author: music.author,
          cover: getFirstUrl(music.cover_hd) || getFirstUrl(music.cover_large) || getFirstUrl(music.cover_thumb)
        }
        : null,
      qr: '',
      qrLabel: '',
      mergeAuthorQr: true
    }
    await e.reply(await Render(`infoCard/${layout.file}`, { card, tone, saveId: `infoCard-${template}-douyin-image-${awemeId}` }))
    markInfoGraphicSent(e, awemeId)
  } catch (error) {
    logger.error(`[抖音信息图] 图文封面生成失败: ${error?.message || error}`)
  }
}

/** 合并转发里客户端拉取失败的错误特征（DNS/连接异常、客户端上传图片资源失败等） */
const FORWARD_FETCH_ERROR_RE = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|socket hang up|getaddrinfo|上传转发消息资源失败|上传.*资源失败|资源上传失败|UploadResources/i

/** 把合并转发中的远程图片直链改成本机下载后的 base64，规避客户端侧无法解析图床域名 */
const localizeForwardImages = async (msgs) => {
  let changed = false
  // 并行下载，避免多图图集逐张等待过久
  const localized = await Promise.all(msgs.map(async (msg) => {
    // 转发元素两种形态：segment.image() 的 { type, file } 与适配器转换后的 { type, data: { file } }
    const file = msg?.file ?? msg?.data?.file
    if (msg?.type === 'image' && typeof file === 'string' && /^https?:\/\//i.test(file)) {
      // 抖音图床直链需要来源页与 CK，否则本机下载也可能失败
      const local = await processImageUrl(file, 'forward', undefined, {
        Referer: 'https://www.douyin.com/',
        Cookie: Config.cookies.douyin || ''
      }, 'base64')
      if (local !== file && local.startsWith('base64://')) {
        changed = true
        return segment.image(local)
      }
    }
    return msg
  }))
  return { msgs: localized, changed }
}

/** 从单条/多条合并转发的返回结果中取出第一条失败信息（e.reply 会吞异常成 { error: [err] }） */
const pickForwardError = (status) => {
  const list = Array.isArray(status) ? status : [status]
  for (const item of list) {
    const failed = item?.error?.[0] || item?.error
    if (failed) return failed
  }
  return null
}

/**
 * 发送合并转发：客户端（NapCat 等）自行拉取图片直链失败时，
 * 回退为本机下载图片并以 base64 重发，避免解析结果因客户端网络问题整条丢失。
 * 注意：框架的 e.reply 会把发送异常吞成 { error: [err] } 而不抛出，故两种失败形态都要识别。
 * @param {(msgs: Array) => Promise<*>} send 构造并发送合并转发的函数
 * @param {Array} msgs 消息元素数组
 */
const replyForwardWithImageFallback = async (send, msgs) => {
  const dispatch = async (input) => {
    try {
      return await send(input)
    } catch (error) {
      return { error: [error] }
    }
  }

  const status = await dispatch(msgs)
  const failed = pickForwardError(status)
  if (!failed) return status

  const reason = String(failed?.message || failed)
  if (!FORWARD_FETCH_ERROR_RE.test(reason)) return status

  const { msgs: localized, changed } = await localizeForwardImages(msgs)
  if (!changed) return status
  logger.warn(`[抖音] 客户端拉取图片直链失败，已改为本机下载后重发: ${reason}`)
  return await dispatch(localized)
}

/** 码流高度 → ratio 参数（体积上限下探档位后按实际选中码流换算） */
const getDouyinHeightRatio = (height) => {
  if (height >= 1900) return '2160p'
  if (height >= 1400) return '1440p'
  if (height >= 1000) return '1080p'
  if (height >= 700) return '720p'
  if (height >= 500) return '540p'
  return '480p'
}

/** 码流高度 → 展示用的清晰度标签 */
const getDouyinHeightLabel = (height) => {
  if (height >= 1900) return '4K'
  if (height >= 1400) return '2K'
  if (height >= 1000) return '1080P'
  if (height >= 700) return '720P'
  if (height >= 500) return '540P'
  if (height > 0) return '流畅'
  return '未知'
}

/** 当前下载码流的清晰度标注（配置固定档位时按目标高度换算），用于文件名末尾 */
const resolveDouyinQualityLabel = (video, sourceIndex, { forced = false, adjusted = false } = {}) => {
  if (!video) return ''
  const selected = video?.bit_rate?.[sourceIndex]
  const play = selected?.play_addr
  const cfgQuality = Config.douyin?.videoQuality
  const targetHeight = getDouyinQualityHeight(cfgQuality)
  const sourceHeight = video.height || play?.height || 0
  // 手动指定档位或体积下探后，以实际选中码流为准；只有固定画质档才按目标高度换算
  const cfgFixed = !forced && !adjusted &&
    cfgQuality && cfgQuality !== 'adapt' && cfgQuality !== 'hdr' && targetHeight > 0 && sourceHeight > 0
  const height = cfgFixed ? Math.min(targetHeight, sourceHeight) : (play?.height || sourceHeight)
  const width = play?.width || video.width || 0
  const hdr = selected?.HDR_type || selected?.hdr_type || play?.hdr_type
  return buildQualityLabel({ width, height, hdr: hdr ? 'HDR' : '' })
}

/** 从作品详情提取全部清晰度档位列表（排除 dash 流、无体积的无效档） */
const buildDouyinTierList = (aweme) => {
  const src = aweme?.video
  const seen = new Set()
  const tiers = []
  for (const [i, it] of (src?.bit_rate || []).entries()) {
    if (it?.format === 'dash') continue
    const dataSize = it?.play_addr?.data_size || 0
    if (!(dataSize > 0)) continue
    const stream = it?.play_addr
    const h = stream?.height || 0
    const w = stream?.width || 0
    // 相同分辨率且相同体积的重复档（同一清晰度多编码）合并为一条，避免列表重复
    const dedupKey = `${w}x${h}:${Math.round(dataSize / 1024)}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    const gear = String(it?.gear_name || '').trim()
    const label = gear || getDouyinHeightLabel(h)
    const sizeMb = (dataSize / (1024 * 1024)).toFixed(1)
    const hdr = Boolean(it?.hdr_type || it?.play_addr?.hdr_type || it?.HDR_type)
    tiers.push({
      index: i, // 原始 bit_rate 下标，用于指定档下载
      label,
      width: w,
      height: h,
      sizeBytes: dataSize,
      sizeMb,
      hdr,
      line: `${label}${hdr ? ' (HDR)' : ''}  ${w}×${h}  ${sizeMb}MB`
    })
  }
  // 按体积升序展示（小→大），下载仍按 index 定位到原始码流
  return tiers
}

export class DouYin extends Base {
  /** @type {import('./getid.js').DouyinDataTypes[keyof import('./getid.js').DouyinDataTypes]} */
  type
  /** @type {boolean | undefined} */
  is_mp4
  /** @type {boolean} */
  is_slides
  /**
   * @typedef {Object} ExtendedDouyinIdData
   * @property {import('./getid.js').DouyinDataTypes[keyof import('./getid.js').DouyinDataTypes]} type
   * @property {boolean | undefined} is_mp4
   */

  /**
   * @param {*} e
   * @param {import('./getid.js').DouyinIdData & ExtendedDouyinIdData} iddata
   * @param {{ forceBurnDanmaku?: boolean }} [options]
   */
  constructor (e, iddata, options) {
    super(e)
    this.e = e
    this.type = iddata?.type
    this.is_mp4 = iddata?.is_mp4
    this.is_slides = false
    this.forceBurnDanmaku = options?.forceBurnDanmaku ?? false
    this.tierMode = options?.tierMode ?? false
    this.tierIndex = options?.tierIndex ?? null
    this.hasProcessedLiveImage = false
  }

  async handleArticleWork (VideoData) {
    const aweme = VideoData.data.aweme_detail
    const content = parseJsonSafely(aweme.article_info?.article_content)
    const feData = parseJsonSafely(aweme.article_info?.fe_data)
    const articleHtml = markdown(content.markdown || aweme.desc || '', {})
    const authorStats = await resolveDouyinAuthorStats(aweme.author || {})

    const img = await Render('douyin/article-work', {
      title: aweme.article_info?.article_title || aweme.desc || '抖音文章',
      html: articleHtml,
      images: feData.image_list || [],
      read_time: feData.read_time || 0,
      dianzan: Common.count(aweme.statistics?.digg_count),
      pinglun: Common.count(aweme.statistics?.comment_count),
      shouchang: Common.count(aweme.statistics?.collect_count),
      share: Common.count(aweme.statistics?.share_count),
      create_time: Common.convertTimestampToDateTime(aweme.create_time),
      avater_url: getFirstUrl(aweme.author?.avatar_thumb) || getFirstUrl(aweme.author?.avatar_larger),
      username: aweme.author?.nickname || '无法获取',
      douyin_id: aweme.author?.unique_id || aweme.author?.short_id || '无法获取',
      total_favorited: Common.count(authorStats.total_favorited),
      following_count: Common.count(aweme.author?.following_count),
      follower_count: Common.count(authorStats.follower_count),
      share_url: aweme.share_url || `https://www.douyin.com/article/${aweme.aweme_id}`
    })
    await this.e.reply(img)
    return true
  }

  /**
   * @param {import('./getid.js').DouyinIdData} data 抖音数据
   * @returns {Promise<*>}
   */
  async RESOURCES (data) {
    try {
      // 并发安全：解析状态改为方法局部变量，避免多会话并发解析同一作品时互相串扰
      let mp4size = ''
      let mp4sizeExceeded = false
      let mp4sizeLimit = 0
      let mp4sizeSet = ''
      let volumeAdjusted = false
      let parsedDataSize = 0
      let img
      if (this.type === 'undefined') {
        markParseFailed(this.e, '无法识别的抖音链接')
        return true
      }
      if (Config.app.parseTip) {
        try {
          if (typeof this.e?.reply === 'function') this.e.reply('检测到抖音链接，开始解析')
        } catch { /* 提示失败不应阻塞解析 */ }
      }
      switch (this.type) {
        case 'one_work': {
          // 同一作品多群转发时复用平台解析结果，避免重复请求聚合/评论 API（限流与延迟主因）
          const dataKey = `douyin:${data.aweme_id}`
          const VideoData = await runSingleFlightData(dataKey, async () => {
            const cached = getCachedData(dataKey)
            if (cached) return cached

            const cookie = Config.cookies.douyin || ''
            // 按链接类型排定链路顺序，避免对明显不匹配的接口发无效请求：
            // slides 链接只可能是图集；视频/笔记作品走 slidesinfo 必定空返回。
            const linkType = data.link_type || 'video'
            const slidesFirst = linkType === 'slides'
            const mainShareTypes = linkType === 'note' ? ['note'] : ['video']
            const backupShareTypes = linkType === 'note' ? ['video'] : ['note']

            // 链路 A：slidesinfo 接口（图集 / 合辑）
            // 纯 HTTP + 匿名 ttwid 即可，返回的 images[] 原生带 clip_type/video。
            const trySlidesInfo = async () => {
              try {
                const slidesData = await fetchDouyinSlidesInfo(data.aweme_id, cookie)
                if (slidesData?.data?.aweme_detail) {
                  setCachedData(dataKey, slidesData)
                  return slidesData
                }
              } catch (error) {
                logger.debug(`[抖音] slidesinfo 解析失败: ${error?.message || error}`)
              }
              return null
            }

            // 链路 B：分享页 SSR（视频 / 笔记）
            const trySharePage = async (pageTypes) => {
              try {
                const shareData = await parseDouyinViaSharePage(data.aweme_id, cookie, pageTypes)
                if (shareData?.data?.aweme_detail) {
                  setCachedData(dataKey, shareData)
                  return shareData
                }
              } catch (error) {
                logger.debug(`[抖音] 分享页解析失败: ${error?.message || error}`)
              }
              return null
            }

            // 分享页把图集归一化为 is_slides:false，且 images[] 丢失 clip_type / video 字段，
            // 实况图会被当成静态图发出。因此分享页拿到 aweme_type=68（图文/图集）时，
            // 必须改用 slidesinfo 的原始数据补全；slidesinfo 无数据（纯图文笔记）时沿用分享页结果。
            const enrichGallery = async (shareData) => {
              const detail = shareData?.data?.aweme_detail
              const isGallery = detail?.aweme_type === 68 && Array.isArray(detail.images) && detail.images.length > 0
              if (!isGallery || linkType === 'note') return shareData
              const slidesData = await trySlidesInfo()
              return slidesData || shareData
            }

            // 解析方式可在锅巴「高级设置 → 抖音解析方式」里启用与排序：
            // HTTP = slidesinfo 图集接口 + 分享页 SSR；浏览器 = 无头浏览器（可绕 Argus 风控）
            const useHttp = Config.advanced?.douyinParseHttp !== false
            const useBrowser = Config.advanced?.douyinParseBrowser !== false
            // 两个都关掉时按 HTTP 处理，避免抖音完全无法解析
            const httpEnabled = useHttp || !useBrowser
            const browserEnabled = useBrowser || !useHttp
            const browserFirst = Config.advanced?.douyinParseOrder === 'browser'

            // HTTP 链路：先走与链接类型匹配的主链路，再走另一条；
            // 分享页备用路径单独放最后，避免常见的图集/视频作品多付一次页面请求
            const tryHttpChain = async () => {
              if (!httpEnabled) return null
              const primary = slidesFirst
                ? await trySlidesInfo()
                : await enrichGallery(await trySharePage(mainShareTypes))
              if (primary) return primary

              const secondary = slidesFirst
                ? await trySharePage(mainShareTypes)
                : await trySlidesInfo()
              if (secondary) return secondary

              if (!slidesFirst) {
                const tertiary = await trySharePage(backupShareTypes)
                if (tertiary) return tertiary
              }
              return null
            }

            // 浏览器链路：携带 UIFID，可绕过部分风控；默认用完即关，
            // 如需常驻加速可开启高级设置里的实验性选项 douyinBrowserKeepAlive
            const tryBrowser = async () => {
              if (!browserEnabled) return null
              try {
                const browserData = await fetchDouyinDetailViaBrowser(data.aweme_id)
                if (browserData?.data?.aweme_detail != null) {
                  browserData._source = 'browser'
                  setCachedData(dataKey, browserData)
                  return browserData
                }
              } catch (error) {
                logger.debug(`[抖音] 浏览器解析失败: ${error?.message || error}`)
              }
              return null
            }

            const steps = browserFirst
              ? [[tryBrowser, '浏览器'], [tryHttpChain, 'HTTP']]
              : [[tryHttpChain, 'HTTP'], [tryBrowser, '浏览器']]
            for (let i = 0; i < steps.length; i++) {
              const [step, name] = steps[i]
              const result = await step()
              if (result) return result
              if (i === 0) {
                logger.debug(`[抖音] ${name} 解析未取到数据，继续尝试 ${steps[i + 1][1]}: ${data.aweme_id}`)
              }
            }
            throw new Error('所有解析链路均未取到作品详情')
          })
          if (VideoData.data.aweme_detail === null) {
            throw new Error('获取作品详情失败，可能是因为该作品已被删除或设置为私密。')
          }
          const isArticle = isDouyinArticle(VideoData.data.aweme_detail)
          const isVideo = isDouyinVideo(VideoData.data.aweme_detail)
          if (typeof this.is_mp4 !== 'boolean') this.is_mp4 = isVideo

          // 档位模式：仅解析并列出全部清晰度档位，供 xk解析档位 命令选择
          if (this.tierMode === true) {
            if (!isVideo) {
              await this.e?.reply?.('该作品不是视频，没有可选的清晰度档位')
              return { type: 'douyin_tier_selection', aweme_id: data.aweme_id, tiers: [] }
            }
            const tierList = buildDouyinTierList(VideoData.data.aweme_detail)
            if (!tierList.length) {
              markParseFailed(this.e, '未获取到清晰度档位')
              await this.e?.reply?.('未获取到可用的清晰度档位信息')
              return { type: 'douyin_tier_selection', aweme_id: data.aweme_id, tiers: [] }
            }
            const { text, selectable } = buildTierMessage(this.e, tierList, getTierSizeLimitBytes('douyin'))
            const tierMsg = await this.e?.reply?.(text)
            return { type: 'douyin_tier_selection', aweme_id: data.aweme_id, tiers: selectable, tierMessageId: tierMsg?.message_id }
          }
          // 评论走 Web 接口，与作品详情是否降级（浏览器/分享页）无关
          const commentLimit = resolveCommentLimit(Config.douyin.numcomment)
          const CommentsData = commentLimit <= 0
            ? { data: { comments: [] } }
            : await runSingleFlightData(`${dataKey}:comments`, async () => {
              const cached = getCachedData(`${dataKey}:comments`)
              if (cached) return cached
              const fresh = await this.amagi.getDouyinData('评论数据', {
                aweme_id: data.aweme_id,
                number: commentLimit,
                typeMode: 'strict'
              })
              setCachedData(`${dataKey}:comments`, fresh)
              return fresh
            }).catch((error) => {
              logger.warn(`[抖音] 评论获取失败: ${error?.message || error}`)
              return null
            })
          this.is_slides = VideoData.data.aweme_detail.is_slides === true
          let g_video_url = ''
          let g_title

          /** 图集 */
          let imagenum = 0
          const image_res = []
          if (!isVideo && !isArticle && hasDouyinContent('image')) {
            // 图文也用首图生成一张信息图作为封面
            await sendDouyinImageInfoCard(this.e, VideoData.data.aweme_detail)
            switch (true) {
              // 图集
              case this.is_slides === false && VideoData.data.aweme_detail.images !== null: {
                const image_data = []
                const imageres = []
                let image_url = ''
                // 使用可选链和空值合并操作符确保安全访问
                const images = VideoData.data.aweme_detail.images || []
                const hasLiveImage = images.some(item => (item.clip_type ?? 2) !== 2)
                const title = VideoData.data.aweme_detail.preview_title.substring(0, 50).replace(/[\\/:*?"<>|\r\n]/g, ' ')
                g_title = title

                if (hasLiveImage) {
                  const processedImages = []
                  const temp = []
                  let hasGeneratedLivePhoto = false
                  let bgmContext = null
                  const nameParts = buildDouyinNameParts(VideoData.data.aweme_detail)
                  const fileItems = []
                  const mergeMode = Config.douyin.liveImageMergeMode || 'independent'
                  const musicUrl = getDouyinMusicUrl(VideoData.data.aweme_detail.music)
                  const liveimgbgm = musicUrl
                    ? await downloadFile(musicUrl, {
                      title: `Douyin_tmp_A_${Date.now()}.mp3`,
                      headers: {
                        ...this.headers,
                        Referer: 'https://www.douyin.com/',
                        Cookie: ''
                      }
                    })
                    : null
                  if (liveimgbgm?.filepath) temp.push(liveimgbgm)

                  for (const [index, imageItem] of images.entries()) {
                    imagenum++
                    if (imageItem.clip_type === 2 || imageItem.clip_type === undefined) {
                      image_url = imageItem.url_list?.[2] || imageItem.url_list?.[1] || imageItem.url_list?.[0] || ''
                      const processedImageUrl = await processImageUrl(image_url, g_title, index, {
                        Referer: 'https://www.douyin.com/',
                        Cookie: Config.cookies.douyin || ''
                      })
                      processedImages.push(segment.image(processedImageUrl))
                      if (isImageFileSendMode()) {
                        fileItems.push({
                          source: processedImageUrl,
                          baseName: buildMediaName({ ...nameParts, index, total: images.length, style: 'media' }),
                          ext: '.jpg',
                          headers: { Referer: 'https://www.douyin.com/', Cookie: Config.cookies.douyin || '' }
                        })
                      }
                      continue
                    }

                    // 图集内插入的独立视频片段：按普通视频发送，不能当实况合成
                    if (isDouyinClipVideo(imageItem)) {
                      const clipVideo = await buildDouyinClipVideo(imageItem, {
                        ...this.headers,
                        Referer: 'https://www.douyin.com/',
                        Cookie: ''
                      }, nameParts, index, images.length)
                      if (clipVideo) {
                        temp.push(clipVideo.file)
                        processedImages.push(clipVideo.message)
                        if (clipVideo.fileItem) fileItems.push(clipVideo.fileItem)
                        continue
                      }
                      // 下载失败时退回静态图，避免误进实况合成
                      const fallbackUrl = await processImageUrl(
                        imageItem.url_list?.[2] || imageItem.url_list?.[1] || imageItem.url_list?.[0] || '',
                        g_title, index, { Referer: 'https://www.douyin.com/', Cookie: Config.cookies.douyin || '' }
                      )
                      processedImages.push(segment.image(fallbackUrl))
                      continue
                    }

                    const livePhoto = await buildLivePhotoMessages({
                      platform: 'douyin',
                      staticUrl: imageItem.url_list?.[0] || imageItem.url_list?.[2] || imageItem.url_list?.[1],
                      liveVideoUrl: getDouyinLiveVideoUrl(imageItem),
                      index,
                      total: images.length,
                      headers: {
                        ...this.headers,
                        Referer: 'https://www.douyin.com/',
                        Cookie: ''
                      },
                      bgmPath: liveimgbgm?.filepath,
                      mergeMode,
                      context: bgmContext,
                      loopCount: 3
                    })
                    bgmContext = livePhoto.context || bgmContext
                    temp.push(...livePhoto.tempFiles)
                    hasGeneratedLivePhoto = hasGeneratedLivePhoto || livePhoto.generatedLivePhoto

                    if (livePhoto.messages.length > 0) {
                      processedImages.push(...livePhoto.messages)
                    } else if (imageItem.url_list?.[0]) {
                      const imageUrl = await processImageUrl(imageItem.url_list[0], g_title, index, {
                        Referer: 'https://www.douyin.com/',
                        Cookie: Config.cookies.douyin || ''
                      })
                      processedImages.push(segment.image(imageUrl))
                    }
                    if (isImageFileSendMode()) {
                      // 实况图与其视频同属一组，共用同一序号后缀
                      const baseName = buildMediaName({ ...nameParts, index, total: images.length, style: 'media' })
                      const videoSource = livePhoto.messages.find((item) => item?.type === 'video')?.file
                      const imageSource = livePhoto.messages.find((item) => item?.type === 'image')?.file
                      if (videoSource) fileItems.push({ source: videoSource, baseName, ext: '.mp4' })
                      if (imageSource) {
                        fileItems.push({ source: imageSource, baseName, ext: '.jpg' })
                      } else if (imageItem.url_list?.[0]) {
                        fileItems.push({
                          source: imageItem.url_list[0],
                          baseName,
                          ext: '.jpg',
                          headers: { Referer: 'https://www.douyin.com/', Cookie: Config.cookies.douyin || '' }
                        })
                      }
                    }
                  }

                  if (isImageFileSendMode()) {
                    try {
                      await sendMediaFiles(this.e, fileItems)
                      if (hasGeneratedLivePhoto) await this.e.reply(await buildLivePhotoTipMessage())
                    } finally {
                      for (const item of temp) await Common.removeFile(item.filepath, true)
                    }
                    this.hasProcessedLiveImage = true
                    break
                  }

                  if (hasGeneratedLivePhoto) pushRenderedMessages(processedImages, await buildLivePhotoTipMessage())
                  const forwardTitle = buildDouyinForwardTitle(VideoData.data.aweme_detail)
                  try {
                    await replyForwardWithImageFallback(async (msgs) => {
                      const statuses = []
                      for (const forward of await makeForwardMsgBatched(this.e, msgs, forwardTitle, undefined, undefined, { titleOnce: true })) statuses.push(await this.e.reply(forward))
                      return statuses
                    }, processedImages)
                  } finally {
                    for (const item of temp) await Common.removeFile(item.filepath, true)
                  }
                  this.hasProcessedLiveImage = true
                  break
                }

                for (const [index, imageItem] of images.entries()) {
                  // 获取图片地址，优先使用第三个URL，其次使用第二个URL
                  image_url = imageItem.url_list[2] || imageItem.url_list[1] || ''

                  // 处理标题，去除特殊字符
                  const processedImageUrl = await processImageUrl(image_url, title, index, {
                    Referer: 'https://www.douyin.com/',
                    Cookie: Config.cookies.douyin || ''
                  })
                  imageres.push(segment.image(processedImageUrl))
                  imagenum++

                  if (Config.app.removeCache === false) {
                    Common.mkdir(`${Common.tempDri.images}${g_title}`)
                    const path = `${Common.tempDri.images}${g_title}/${index + 1}.png`
                    await new Networks({ url: image_url, type: 'arraybuffer' }).getData().then((data) => fs.promises.writeFile(path, data))
                  }
                }
                if (isImageFileSendMode()) {
                  const nameParts = buildDouyinNameParts(VideoData.data.aweme_detail)
                  const fileItems = imageres.map((item, index) => ({
                    source: item?.file,
                    baseName: buildMediaName({ ...nameParts, index, total: imageres.length, style: 'media' }),
                    ext: '.jpg',
                    headers: { Referer: 'https://www.douyin.com/', Cookie: Config.cookies.douyin || '' }
                  }))
                  // 图集 BGM 默认不单独发文件；只有图集会被打包时，才随压缩包一起发送
                  const musicUrl = getDouyinMusicUrl(VideoData.data.aweme_detail.music)
                  if (hasDouyinContent('bgm') && musicUrl && shouldArchiveMedia(fileItems)) {
                    fileItems.push({
                      source: musicUrl,
                      baseName: buildMediaName(nameParts),
                      ext: '.mp3',
                      headers: { Referer: 'https://www.douyin.com/', Cookie: Config.cookies.douyin || '' }
                    })
                    this.bgmIncludedInArchive = true
                  }
                  await sendMediaFiles(this.e, fileItems)
                  break
                }
                // 只有一张图时不再走合并转发：标题与图片合成一条消息
                if (imageres.length === 1) {
                  const { msgs } = await localizeForwardImages([imageres[0]])
                  await this.e.reply([buildDouyinForwardTitle(VideoData.data.aweme_detail), ...msgs])
                  break
                }
                const forwardTitle = buildDouyinForwardTitle(VideoData.data.aweme_detail)
                await replyForwardWithImageFallback(async (msgs) => {
                  const forward = await makeForwardMsg(this.e, msgs, forwardTitle)
                  image_data.push(forward)
                  image_res.push(image_data)
                  return await this.e.reply(forward)
                }, imageres)
                break
              }
              // 合辑
              case VideoData.data.aweme_detail.is_slides === true && VideoData.data.aweme_detail.images !== null: {
                const images = []
                const temp = []
                let hasGeneratedLivePhoto = false
                let bgmContext = null
                const mergeMode = Config.douyin.liveImageMergeMode || 'independent'
                const musicUrl = getDouyinMusicUrl(VideoData.data.aweme_detail.music)
                const liveimgbgm = musicUrl
                  ? await downloadFile(musicUrl, {
                    title: `Douyin_tmp_A_${Date.now()}.mp3`,
                    headers: {
                      ...this.headers,
                      Referer: 'https://www.douyin.com/',
                      Cookie: ''
                    }
                  })
                  : null
                if (liveimgbgm?.filepath) temp.push(liveimgbgm)

                const images1 = VideoData.data.aweme_detail.images || []
                if (!images1.length) {
                  logger.debug('未获取到合辑的图片数据')
                }
                g_title = VideoData.data.aweme_detail.preview_title?.substring(0, 50).replace(/[\\/:*?"<>|\r\n]/g, ' ') || '抖音图集'
                const buildOneLiveImage = async (index) => {
                  const item = images1[index]
                  // 静态图片，clip_type为2或undefined
                  if (item.clip_type === 2 || item.clip_type === undefined) {
                    if (item.url_list[0]) {
                      const processedImageUrl = await processImageUrl(item.url_list[0], VideoData.data.aweme_detail.preview_title || '抖音图集', imagenum++, {
                        Referer: 'https://www.douyin.com/',
                        Cookie: Config.cookies.douyin || ''
                      })
                      return [segment.image(processedImageUrl)]
                    }
                    return []
                  }

                  // 合辑内插入的独立视频片段：按普通视频发送，不能当实况合成
                  if (isDouyinClipVideo(item)) {
                    const clipVideo = await buildDouyinClipVideo(item, {
                      ...this.headers,
                      Referer: 'https://www.douyin.com/',
                      Cookie: ''
                    }, buildDouyinNameParts(VideoData.data.aweme_detail), index, images1.length)
                    if (clipVideo) {
                      temp.push(clipVideo.file)
                      return [clipVideo.message]
                    }
                    // 下载失败时退回静态图，避免误进实况合成
                    if (item.url_list?.[0]) {
                      const fallbackUrl = await processImageUrl(item.url_list[0], g_title, index, {
                        Referer: 'https://www.douyin.com/',
                        Cookie: Config.cookies.douyin || ''
                      })
                      return [segment.image(fallbackUrl)]
                    }
                    return []
                  }

                  const livePhoto = await buildLivePhotoMessages({
                    platform: 'douyin',
                    staticUrl: item.url_list?.[0] || item.url_list?.[2] || item.url_list?.[1],
                    liveVideoUrl: getDouyinLiveVideoUrl(item),
                    index,
                    total: images1.length,
                    headers: {
                      ...this.headers,
                      Referer: 'https://www.douyin.com/',
                      Cookie: ''
                    },
                    bgmPath: liveimgbgm?.filepath,
                    mergeMode,
                    context: bgmContext,
                    loopCount: 3
                  })
                  bgmContext = livePhoto.context || bgmContext
                  temp.push(...livePhoto.tempFiles)
                  hasGeneratedLivePhoto = hasGeneratedLivePhoto || livePhoto.generatedLivePhoto

                  if (livePhoto.messages.length > 0) return livePhoto.messages
                  if (item.url_list?.[0]) {
                    const imageUrl = await processImageUrl(item.url_list[0], g_title, index, {
                      Referer: 'https://www.douyin.com/',
                      Cookie: Config.cookies.douyin || ''
                    })
                    return [segment.image(imageUrl)]
                  }
                  return []
                }

                // 并行合成实况图，但按原始下标写回，保证最终发图顺序不变。
                // 连续 BGM 模式存在 bgmContext 前序依赖，必须串行，故并发放 1。
                const poolSize = mergeMode === 'continuous' ? 1 : Math.max(1, Number(Config.douyin.liveImageConcurrency) || 2)
                const built = new Array(images1.length)
                let poolCursor = 0
                const runLivePhotoWorker = async () => {
                  while (poolCursor < images1.length) {
                    const idx = poolCursor++
                    built[idx] = await buildOneLiveImage(idx)
                  }
                }
                await Promise.all(Array.from({ length: Math.min(poolSize, images1.length) }, () => runLivePhotoWorker()))
                images.push(...built.flat())
                if (isImageFileSendMode()) {
                  const nameParts = buildDouyinNameParts(VideoData.data.aweme_detail)
                  const fileItems = []
                  built.forEach((group, index) => {
                    const baseName = buildMediaName({ ...nameParts, index, total: built.length, style: 'media' })
                    for (const item of group || []) {
                      if (!item?.file) continue
                      fileItems.push({ source: item.file, baseName, ext: item.type === 'video' ? '.mp4' : '.jpg' })
                    }
                  })
                  try {
                    await sendMediaFiles(this.e, fileItems)
                    if (hasGeneratedLivePhoto) await this.e.reply(await buildLivePhotoTipMessage())
                  } finally {
                    for (const item of temp) await Common.removeFile(item.filepath, true)
                  }
                  this.hasProcessedLiveImage = true
                  break
                }
                if (hasGeneratedLivePhoto) pushRenderedMessages(images, await buildLivePhotoTipMessage())
                // 只有一张图时标题与图片合成一条消息
                if (images.length === 1 && images[0]?.type === 'image') {
                  const { msgs } = await localizeForwardImages([images[0]])
                  await this.e.reply([buildDouyinForwardTitle(VideoData.data.aweme_detail), ...msgs])
                  for (const item of temp) await Common.removeFile(item.filepath, true)
                  this.hasProcessedLiveImage = true
                  break
                }
                const forwardTitle = buildDouyinForwardTitle(VideoData.data.aweme_detail)
                try {
                  await replyForwardWithImageFallback(async (msgs) => {
                    const statuses = []
                    for (const forward of await makeForwardMsgBatched(this.e, msgs, forwardTitle, 10, undefined, { titleOnce: true })) statuses.push(await this.e.reply(forward))
                    return statuses
                  }, images)
                } catch (error) {
                  logger.error(error)
                } finally {
                  for (const item of temp) {
                    await Common.removeFile(item.filepath, true)
                  }
                }
                this.hasProcessedLiveImage = true
                break
              }
            }
          }

          /** 背景音乐 */
          if (!isArticle && VideoData.data.aweme_detail.music && hasDouyinContent('bgm') && !this.hasProcessedLiveImage) {
            const music = VideoData.data.aweme_detail.music
            const music_url = getDouyinMusicUrl(music) // BGM link
            if (this.is_mp4 === false && Config.app.removeCache === false && music_url !== undefined) {
              try {
                const path = Common.tempDri.images + `${g_title}/BGM.mp3`
                await new Networks({ url: music_url, type: 'arraybuffer' }).getData().then((data) => fs.promises.writeFile(path, data))
              } catch (error) {
                logger.error(error)
              }
            }
            const haspath = music_url && this.is_mp4 === false && music_url !== undefined
            if (haspath) {
              // 图集 BGM 不单独按文件发送；已随压缩包发送时跳过，否则按普通音频发送
              if (!this.bgmIncludedInArchive) {
                await this.e.reply(await UploadRecord(this.e, music_url, 0, Config.douyin.sendHDrecord ? false : true))
              }
            }
          }

          /** 视频 */
          let FPS
          const sendvideofile = true
          let video = null
          let cover = ''
          let sourceIndex = 0
          volumeAdjusted = false
          mp4sizeSet = ''
          // 手动指定档位（xk解析档位 选择序号后）：锁定该码流，跳过自动选档与体积下探
          const tierForced = this.tierIndex != null && Number.isInteger(this.tierIndex) && this.tierIndex >= 0
          if (isVideo) {
            // 视频地址特殊判断：play_addr_h264、play_addr、
            // 并发安全：取本事件副本，避免后续就地改写 video.bit_rate 污染单飞共享缓存中的同一对象
            const srcVideo = VideoData.data.aweme_detail.video
            video = srcVideo && Array.isArray(srcVideo.bit_rate)
              ? { ...srcVideo, bit_rate: [...srcVideo.bit_rate] }
              : srcVideo
            // 手动指定档位时直接定位到该码流，并让下载/展示跟随所选档
            if (tierForced) {
              sourceIndex = Math.min(this.tierIndex, (video?.bit_rate?.length || 1) - 1)
              volumeAdjusted = true
              mp4sizeExceeded = false
            }
            FPS = video.bit_rate[sourceIndex]?.FPS || '获取失败' // FPS
            if (Config.douyin.autoResolution && !tierForced) {
              logger.debug(`开始排除不符合条件的视频分辨率；\n
              共拥有${logger.yellow(video.bit_rate.length)}个视频源\n
              视频ID：${logger.green(VideoData.data.aweme_detail.aweme_id)}\n
              分享链接：${logger.green(VideoData.data.aweme_detail.share_url)}
              `)
              // 体积上限：保留完整码流列表，由下方统一下探逻辑在确定 sourceIndex 后选择能发出的档位，避免提前折叠
              mp4sizeLimit = getAutoSizeLimitMb('douyin', 100)
              mp4sizeExceeded = false
            }
            // 视频地址按适配器分支：
            // - QQBot：官方 bot 用裸请求抓取视频 URL，私有 CDN 长链会 403，故用 aweme.snssdk.com 无签名 play 直链（kkk 原方式）
            // - OneBot 等：平台 API 下载带 Referer，能正常拉取 CDN 长链，用 astr 的 getLongLink() 跟随重定向得到可下载直链
            if (tierForced === false) {
            if (Config.douyin.videoQuality === 'hdr' && video.bit_rate?.length) {
              // 优先选择 HDR 码流（hdr_type 非 0），无 HDR 源时回退首条，避免解析失败
              const hdrIndex = video.bit_rate.findIndex(item => item.hdr_type || item.play_addr?.hdr_type)
              if (hdrIndex >= 0) sourceIndex = hdrIndex
            } else if (Config.douyin.videoQuality && Config.douyin.videoQuality !== 'adapt') {
              // 按画质配置从 bit_rate 选取高度最接近目标档的码流；匹配不到则保持默认首条，避免越级
              const target = getDouyinQualityHeight(Config.douyin.videoQuality)
              if (target && video.bit_rate?.length) {
                let best = { d: Infinity, i: sourceIndex }
                for (let i = 0; i < video.bit_rate.length; i++) {
                  const h = video.bit_rate[i]?.play_addr?.height || 0
                  if (h <= 0) continue
                  const d = Math.abs(h - target)
                  if (d < best.d) best = { d, i }
                }
                sourceIndex = best.i
              }
              // 记录设定档位体积（下调前所选码流），供信息图显示“实际解析体积 设定档位体积/限制体积”
              mp4sizeSet = ((video.bit_rate[sourceIndex]?.play_addr?.data_size || 0) / (1024 * 1024)).toFixed(2)
            } else if (video.bit_rate?.length) {
              // 自动画质：先取最高清晰度档，再由下方统一下探逻辑按体积上限自动下调
              let best = { h: -1, size: -1, i: sourceIndex }
              for (let i = 0; i < video.bit_rate.length; i++) {
                const stream = video.bit_rate[i]?.play_addr
                if (!stream) continue
                const h = stream.height || 0
                const size = stream.data_size || 0
                if (h > best.h || (h === best.h && size > best.size)) best = { h, size, i }
              }
              if (best.i !== sourceIndex) sourceIndex = best.i
            }
            // 体积上限下探：开启「自动解析分辨率」时，sourceIndex（hdr/具体档/自动画质）确定后，
            // 若所选码流超过体积上限则自动下调到上限内最高清晰度档位；
            // 关闭「发送上限」时仍按上限下探，只是全部档位超限时继续下载（不拦截）
            if (Config.douyin.autoResolution && video.bit_rate?.length) {
              mp4sizeLimit = getAutoSizeLimitMb('douyin', 100)
              const vpLimitBytes = mp4sizeLimit * 1024 * 1024
              const candidates = video.bit_rate.filter(item => item.format !== 'dash' && (item.play_addr?.data_size || 0) > 0)
              const chosenBytes = video.bit_rate[sourceIndex]?.play_addr?.data_size || 0
              if (candidates.length && chosenBytes > vpLimitBytes) {
                const fit = candidates.filter(c => (c.play_addr?.data_size || 0) <= vpLimitBytes)
                const pool = fit.length ? fit : candidates
                const byRes = (c) => (c.play_addr?.height || 0) || (c.play_addr?.width || 0) || 0
                const pick = fit.length
                  ? pool.reduce((a, b) => (byRes(b) > byRes(a) ? b : a))
                  : pool.reduce((a, b) => ((b.play_addr?.data_size || 0) < (a.play_addr?.data_size || 0) ? b : a))
                const realIdx = video.bit_rate.indexOf(pick)
                if (realIdx >= 0) {
                  sourceIndex = realIdx
                  volumeAdjusted = true
                  // 仅开启「发送上限」时才标记超限拦截；关闭时继续下载最小档
                  mp4sizeExceeded = fit.length === 0 && Config.douyin.limitVideoSize !== false
                }
              }
            }
            }
            // 体积上限下探档位后，下载与展示均跟随实际选中码流：ratio 按所选码流高度换算，OneBot 直接走所选码流 CDN 直链
            let playRatio = getDouyinQualityRatio(Config.douyin.videoQuality)
            if (volumeAdjusted) {
              playRatio = getDouyinHeightRatio(video.bit_rate[sourceIndex]?.play_addr?.height || 0)
            }
            const rb = (video.bit_rate && video.bit_rate.length ? video.bit_rate[sourceIndex].play_addr : null) || video.play_addr_h264 || video.play_addr
            if (this.botadapter === 'QQBot') {
              const playUri = rb?.uri || video.play_addr?.uri || ''
              g_video_url = `https://aweme.snssdk.com/aweme/v1/play/?video_id=${playUri}&ratio=${playRatio}&line=0`
            } else {
              // OneBot：配置了具体画质档时用 aweme play 的 ratio 参数强制清晰度（bit_rate 各档 height 多为相同值/缺失，按高度挑档不可靠）；
              // 未配置具体档（adapt/hdr）或体积上限已下探档位则沿用所选码流 CDN 签名长链，最大化兼容
              const configuredQ = Config.douyin.videoQuality
              const useRatioEndpoint = playRatio && configuredQ && configuredQ !== 'adapt' && configuredQ !== 'hdr' && !volumeAdjusted && rb?.uri
              if (useRatioEndpoint) {
                g_video_url = `https://aweme.snssdk.com/aweme/v1/play/?video_id=${rb.uri}&ratio=${playRatio}&line=0`
              } else {
                g_video_url = await new Networks({
                  url: rb?.url_list?.[1] || rb?.url_list?.[0],
                  headers: {
                    ...this.headers,
                    Referer: rb?.url_list?.[0] || 'https://www.douyin.com/',
                    Cookie: ''
                  }
                }).getLongLink()
              }
            }
            // 优先静态高清封面：animated/dynamic cover 多为低分辨率动图，容易糊
            cover = getFirstUrl(video.cover_original_scale) || getFirstUrl(video.origin_cover) || getFirstUrl(video.cover) || getFirstUrl(video.animated_cover) || getFirstUrl(video.dynamic_cover)

            const title = VideoData.data.aweme_detail.preview_title.substring(0, 80).replace(/[\\/:\*\?"<>\|\r\n]/g, ' ') // video title
            g_title = title
            // 文件大小：配置了具体画质档时按目标档与原画高的比例折算展示，避免仍显示为最高档大小
            const szQ = Config.douyin?.videoQuality
            const szQH = getDouyinQualityHeight(szQ)
            const szSrcH = video.height || 0
            const szFixed = szQ && szQ !== 'adapt' && szQ !== 'hdr' && szQH > 0 && szSrcH > 0
            const szScale = szFixed ? Math.min(1, szQH / szSrcH) : 1
            // 体积上限下探档位后，直接采用所选码流的实际大小
            mp4size = (((video.bit_rate[sourceIndex]?.play_addr?.data_size || 0) * (volumeAdjusted ? 1 : szScale)) / (1024 * 1024)).toFixed(2)
            // 实际解析体积（字节）：分享页降级等 data_size 缺失时为 0，需远程探测补充用于体积展示
            parsedDataSize = video.bit_rate?.[sourceIndex]?.play_addr?.data_size || 0
            if (!parsedDataSize && g_video_url) {
              const probed = await getRemoteFileSize(g_video_url, {
                ...baseHeaders,
                Referer: g_video_url
              })
              if (probed > 0) {
                parsedDataSize = probed
                mp4size = (probed / (1024 * 1024)).toFixed(2)
              }
            }
            // 兜底体积拦截：码流体积缺失（如分享页降级）时以探测到的真实体积判定，避免超大视频绕过上限被发出
            if (Config.douyin.limitVideoSize !== false && !mp4sizeExceeded && mp4sizeLimit > 0 && parsedDataSize > mp4sizeLimit * 1024 * 1024) {
              mp4sizeExceeded = true
            }
            logger.info('视频地址', `https://aweme.snssdk.com/aweme/v1/play/?video_id=${VideoData.data.aweme_detail.video.play_addr.uri}&ratio=1080p&line=0`)
          }

          // 指令继续解析（如体积超限后回复「xk解析」）时，120s 内同一作品不再重复发送信息图
          const infoGraphicEnabled = isVideo && hasDouyinContent('info')
          const infoGraphicSkip = infoGraphicEnabled && shouldSkipInfoGraphic(this.e, VideoData.data.aweme_detail?.aweme_id)
          if (infoGraphicSkip) {
            logger.info('信息图', `指令解析：120s 内已发送过信息图，跳过重复发送 (${VideoData.data.aweme_detail?.aweme_id})`)
          }
          if (infoGraphicEnabled && !infoGraphicSkip) {
            const aweme = VideoData.data.aweme_detail
            const statistics = aweme.statistics || {}
            const displayContent = Config.douyin.displayContent || ['cover', 'title', 'author', 'stats']
            if (Config.douyin.videoInfoMode === 'text') {
              const processedCover = await processImageUrl(cover, aweme.desc || g_title || '抖音视频封面', 0, {
                Referer: 'https://www.douyin.com/',
                Cookie: Config.cookies.douyin || ''
              })
              const contentMap = {
                cover: segment.image(processedCover),
                title: `\n标题：${aweme.desc || g_title}\n`,
                author: `\n作者：${aweme.author?.nickname || '无法获取'}\n`,
                stats: formatVideoStats(statistics)
              }
              const replyContent = []
              for (const item of ['cover', 'title', 'author', 'stats']) {
                if (displayContent.includes(item) && contentMap[item]) replyContent.push(contentMap[item])
              }
              if (replyContent.length) await this.e.reply(replyContent)
            } else {
              // 作者资料直接取自已解析到的作品详情(aweme.author,浏览器解析已带完整作者统计)，
              // 不再额外请求易被抖音风控的「用户主页数据」接口，避免每次解析都因接口失败报 WARN
              const authorOf = aweme.author || {}
              // 粉丝 / 获赞只在展示作者信息时才补取
              const authorStats = displayContent.includes('author')
                ? await resolveDouyinAuthorStats(authorOf)
                : null
              const userProfileView = {
                ip_location: authorOf.ip_location,
                follower_count: Common.count(authorStats?.follower_count),
                total_favorited: Common.count(authorStats?.total_favorited),
                aweme_count: Common.count(authorOf.aweme_count)
              }
              const musicInfo = aweme.music
                ? {
                  author: aweme.music.author,
                  title: aweme.music.title,
                  cover: getFirstUrl(aweme.music.cover_hd) || getFirstUrl(aweme.music.cover_large) || getFirstUrl(aweme.music.cover_thumb)
                }
                : undefined
              const selectedVideo = video.bit_rate?.[sourceIndex]
              // 展示实际选中码流/目标档的宽高，使信息图与实际下载的清晰度一致。
              // 配置了具体画质档时直接按目标档等比换算（bit_rate 各档 height 不可靠，避免误显示为原画最高档）
              const cfgQ = Config.douyin?.videoQuality
              const qH = getDouyinQualityHeight(cfgQ)
              const sh = selectedVideo?.play_addr?.height
              const srcH = video.height || sh || 0
              const cfgFixed = cfgQ && cfgQ !== 'adapt' && cfgQ !== 'hdr' && qH > 0 && srcH > 0
              // 体积上限下探档位后，分辨率展示所选码流的实际宽高，与下载一致
              const showH = volumeAdjusted
                ? ((sh && sh > 0) ? sh : srcH)
                : (cfgFixed ? Math.min(qH, srcH) : ((sh && sh > 0) ? sh : video.height))
              const showW = volumeAdjusted
                ? (selectedVideo?.play_addr?.width || video.width)
                : (cfgFixed
                  ? Math.round((video.width || srcH) * showH / srcH)
                  : (selectedVideo?.play_addr?.width || video.width))
              const videoInfo = video
                ? {
                  duration: formatVideoDuration(video.duration),
                  // 展示实际选中码流的宽高，与下载一致的清晰度，避免仍显示最高档
                  width: showW,
                  height: showH,
                  ratio: video.ratio,
                  isHdr: (() => {
                    const src = video.bit_rate
                    const hdrOf = (item) => item?.HDR_type || item?.hdr_type || item?.play_addr?.hdr_type
                    return hdrOf(video.bit_rate?.[sourceIndex]) || src?.some(hdrOf) || false
                  })(),
                  size: mp4size,
                  sizeExceeded: mp4sizeExceeded,
                  sizeLimit: mp4sizeLimit,
                  sizeSet: mp4sizeSet,
                  volumeAdjusted,
                  overLimitAllowed: canBypassSizeLimit(this.e),
                  overLimitHint: overLimitHintMode(),
                  overLimitPermLabel: overLimitPermissionLabel(),
                  commandParse: isCommandParse(this.e)
                }
                : undefined
              const desc = aweme.desc || g_title
              // 从标题中提取 #话题 标签（# 后跟随非空格非#的连续字符），正文去掉标签保持整洁
              const hashtags = [...new Set((desc.match(/#[^\s#]+/g) || []).map((h) => h.slice(1)))]
              const cleanDesc = desc.replace(/#[^\s#]+/g, '').replace(/[ \t]+/g, ' ').trim()
              // 三套版式：悬浮 / 环绕 / 瀑流 / 随机；标题卡颜色由封面像素决定
              const template = pickInfoCardTemplate()
              const layout = resolveInfoCardLayout(template)
              const useCover = displayContent.includes('cover')
              const tone = useCover
                ? await analyzeCoverTone(cover, {
                  Referer: 'https://www.douyin.com/',
                  Cookie: Config.cookies.douyin || ''
                })
                : { cover: '', style: '', orientation: 'landscape', light: null, dark: null, bandHex: '' }
              // 环绕 / 瀑流的横竖由版式决定；环绕遇到横封面时整卡横向加宽
              applyInfoCardLayout(tone, layout)
              const cardTitle = displayContent.includes('title') ? (cleanDesc || g_title || '无标题') : ''
              const titleSize = fitTitleFor(cardTitle, layout.file, layout.orientation || tone.orientation)
              const card = {
                platform: 'douyin',
                kicker: 'DOUYIN · VIDEO',
                brand: '小卡解析 ktxyAria',
                avatar: pickInfoCardAvatar(),
                characterLine: pickCartethyiaLine(),
                brandQuote: await pickInfoQuote(),
                title: cardTitle,
                titleSize,
                desc: '',
                descHtml: false,
                hashtags,
                titleMeta: [
                  Common.convertTimestampToDateTime(aweme.create_time),
                  videoInfo?.duration ? `时长 ${videoInfo.duration}` : '',
                  videoInfo?.width ? `${videoInfo.width}×${videoInfo.height}` : '',
                  videoInfo?.size !== '' && videoInfo?.size !== undefined ? `${videoInfo.size}MB` : '',
                  videoInfo?.isHdr ? 'HDR' : '',
                  aweme.aweme_id
                ].filter(Boolean),
                stats: displayContent.includes('stats')
                  ? [
                    { label: '点赞', value: statistics.digg_count },
                    { label: '评论', value: statistics.comment_count },
                    { label: '收藏', value: statistics.collect_count },
                    { label: '分享', value: statistics.share_count }
                  ].map(item => ({ ...item, value: Common.count(item.value) }))
                  : [],
                author: displayContent.includes('author')
                  ? {
                    name: aweme.author?.nickname || '无法获取',
                    avatar: getFirstUrl(aweme.author?.avatar_thumb) || getFirstUrl(aweme.author?.avatar_larger),
                    id: `抖音号 ${aweme.author?.unique_id || aweme.author?.short_id || '无法获取'}`,
                    extra: [
                      { label: '粉丝', value: userProfileView.follower_count },
                      { label: '获赞', value: userProfileView.total_favorited }
                    ]
                  }
                  : null,
                music: musicInfo
                  ? { title: musicInfo.title, author: musicInfo.author, cover: musicInfo.cover }
                  : null,
                qr: '',
                qrLabel: '',
                // 抖音没有二维码时不会合并；以后补上二维码会自动与作者信息合并
                mergeAuthorQr: true,
                hint: buildSizeHint(videoInfo)
              }
              const videoInfoImg = await Render(`infoCard/${layout.file}`, { card, tone, saveId: `infoCard-${template}-douyin` })
              await this.e.reply(videoInfoImg)
            }
            markInfoGraphicSent(this.e, aweme.aweme_id)
          }

          // 体积超限导致不发视频（自动解析场景）：属规则限制停止解析，不算失败，保持成功表情
          if (isVideo && hasDouyinContent('video') && sendvideofile && mp4sizeExceeded && !canBypassSizeLimit(this.e)) {
            markParseLimited(this.e, '体积超限')
          }

          /** 发送视频：自动解析超限仅出信息图；手动指令(xk解析)强制下载发送 */
          if (isVideo && hasDouyinContent('video') && sendvideofile && (!mp4sizeExceeded || canBypassSizeLimit(this.e))) {
            let danmakuList = []
            const sendOriginalVideo = async () => {
              await downloadVideo(
                this.e,
                {
                  video_url: g_video_url,
                  fileSizeBytes: parsedDataSize,
                  title: {
                    timestampTitle: `tmp_${Date.now()}.mp4`,
                    originTitle: `${g_title}.mp4`
                  },
                  headers: {
                    ...baseHeaders,
                    Referer: g_video_url,
                    Cookies: ''
                  },
                  // 缓存 key 带上档位下标，避免指定档位下载时复用其它档位的缓存文件
                  cacheKey: `douyin:${VideoData.data.aweme_detail?.aweme_id || g_video_url}:${this.tierIndex ?? 'auto'}`,
                  nameParts: {
                    ...buildDouyinNameParts(VideoData.data.aweme_detail),
                    quality: resolveDouyinQualityLabel(video, sourceIndex, { forced: tierForced, adjusted: volumeAdjusted })
                  }
                },
                {
                  message_id: this.e.message_id
                }
              )
            }

            if (this.forceBurnDanmaku || Config.douyin.burnDanmaku) {
              try {
                const danmakuData = await this.amagi.getDouyinData('弹幕数据', {
                  aweme_id: data.aweme_id,
                  duration: video.duration,
                  typeMode: 'strict'
                })
                danmakuList = danmakuData?.data?.danmaku_list || danmakuData?.danmaku_list || []
                logger.debug(`[抖音] 获取到 ${danmakuList.length} 条弹幕`)
              } catch (error) {
                logger.warn('[抖音] 获取弹幕失败，将发送原视频', error)
              }
            }

            if ((this.forceBurnDanmaku || Config.douyin.burnDanmaku) && danmakuList.length > 0) {
              const videoFile = await downloadFile(g_video_url, {
                title: `Douyin_V_tmp_${Date.now()}.mp4`,
                headers: {
                  ...baseHeaders,
                  Referer: 'https://www.douyin.com'
                }
              })
              if (videoFile.filepath) {
                const resultPath = Common.tempDri.video + `Douyin_Danmaku_${Date.now()}.mp4`
                const ok = await burnDanmaku('douyin', videoFile.filepath, danmakuList, resultPath, {
                  danmakuArea: Config.douyin.danmakuArea,
                  danmakuFontSize: Config.douyin.danmakuFontSize,
                  danmakuOpacity: Config.douyin.danmakuOpacity
                })
                await Common.removeFile(videoFile.filepath, true)
                if (ok) {
                  const size = await Common.getVideoFileSize(resultPath)
                  await uploadFile(this.e, { filepath: resultPath, totalBytes: size, originTitle: g_title }, '', {
                    nameParts: {
                      ...buildDouyinNameParts(VideoData.data.aweme_detail),
                      quality: resolveDouyinQualityLabel(video, sourceIndex, { forced: tierForced, adjusted: volumeAdjusted })
                    }
                  })
                } else {
                  await sendOriginalVideo()
                }
              } else {
                await sendOriginalVideo()
              }
            } else {
              await sendOriginalVideo()
            }
          }

          if (isArticle) {
            await this.handleArticleWork(VideoData)
          }

          if (hasDouyinContent('comment') && commentLimit > 0) {
            const EmojiData = await this.amagi.getDouyinData('Emoji数据', { typeMode: 'strict' })
            const list = Emoji(EmojiData.data)
            const commentsArray = CommentsData ? await douyinComments(CommentsData, list) : null
            if (!commentsArray?.jsonArray?.length) {
              const total = Number(VideoData.data.aweme_detail.statistics?.comment_count) || 0
              // 接口失败/降级取不到评论时，不能误报成「没有评论」
              await this.e.reply(CommentsData && total <= 0 ? '这个作品没有评论 ~' : '评论获取失败，请稍后重试 ~')
            } else {
              const img = await Render('douyin/comment',
                {
                  Type: isArticle ? '文章' : isVideo ? '视频' : this.is_slides ? '合辑' : '图集',
                  CommentsData: commentsArray,
                  CommentLength: Config.douyin.realCommentCount ? VideoData.data.aweme_detail.statistics.comment_count : commentsArray.jsonArray?.length ?? 0,
                  share_url: this.is_mp4
                    ? `https://aweme.snssdk.com/aweme/v1/play/?video_id=${VideoData.data.aweme_detail.video.play_addr.uri}&ratio=1080p&line=0`
                    : VideoData.data.aweme_detail.share_url,
                  Title: g_title,
                  VideoSize: mp4size,
                  VideoFPS: FPS,
                  ImageLength: imagenum
                }
              )
              await this.e.reply(img)
            }
          }
          return true
        }

        case 'user_dynamic': {
          const UserVideoListData = await this.amagi.getDouyinData('用户主页视频列表数据', {
            sec_uid: data.sec_uid,
            typeMode: 'strict'
          })
          const UserInfoData = await this.amagi.getDouyinData('用户主页数据', {
            sec_uid: data.sec_uid,
            typeMode: 'strict'
          })

          const awemeList = UserVideoListData?.data?.aweme_list || UserVideoListData?.aweme_list || []
          const user = UserInfoData?.data?.user || {}
          const timeoutSeconds = 120
          const displayVideos = awemeList.slice(0, 16).map((aweme, index) => {
            const isVideo = isDouyinVideo(aweme)
            return {
              aweme_id: aweme.aweme_id,
              index: index + 1,
              title: aweme.desc || aweme.item_title || '无标题',
              cover: getDouyinWorkCoverUrl(aweme),
              duration: aweme.video?.duration || 0,
              create_time: Common.convertTimestampToDateTime(aweme.create_time),
              is_top: aweme.is_top === 1,
              is_video: isVideo,
              type_text: isVideo ? '视频' : isDouyinArticle(aweme) ? '文章' : '图集',
              statistics: {
                like_count: Common.count(aweme.statistics?.digg_count),
                comment_count: Common.count(aweme.statistics?.comment_count),
                share_count: Common.count(aweme.statistics?.share_count),
                collect_count: Common.count(aweme.statistics?.collect_count)
              },
              music: aweme.music
                ? {
                  title: aweme.music.title || '',
                  author: aweme.music.author || ''
                }
                : undefined
            }
          })

          const img = await Render('douyin/user_profile', {
            user: {
              head_image: user.cover_and_head_image_info?.profile_cover_list?.[0]?.cover_url?.url_list?.[0] || '',
              nickname: user.nickname || '未知用户',
              short_id: user.unique_id || user.short_id || '无法获取',
              avatar: user.avatar_larger?.url_list?.[0] || user.avatar_thumb?.url_list?.[0] || '',
              signature: user.signature || '这个用户很懒，还没有签名',
              follower_count: Common.count(user.follower_count),
              following_count: Common.count(user.following_count),
              total_favorited: Common.count(user.total_favorited),
              verified: Boolean(user.custom_verify || user.enterprise_verify_reason),
              ip_location: user.ip_location || ''
            },
            videos: displayVideos,
            timeoutSeconds
          })
          img && await this.e.reply(img)
          if (!displayVideos.length) return true
          return {
            type: 'douyin_user_selection',
            timeoutSeconds,
            videos: displayVideos.map(item => ({
              aweme_id: item.aweme_id,
              title: item.title,
              index: item.index
            }))
          }
        }
        case 'music_work': {
          const MusicData = await this.amagi.getDouyinData('音乐数据', {
            music_id: data.music_id,
            typeMode: 'strict'
          })
          const sec_uid = MusicData.data.music_info.sec_uid
          const UserData = await this.amagi.getDouyinData('用户主页数据', { sec_uid, typeMode: 'strict' })
          // if (userdata.status_code === 2) {
          //   const new_userdata = await getDouyinData('搜索数据', { query: data.music_info.author })
          //   if (new_userdata.data[0].type === 4 && new_userdata.data[0].card_unique_name === 'user') {
          //     userdata = { user: new_userdata.data[0].user_list[0].user_info }
          //   }
          //   const search_data = new_userdata
          // }
          if (!MusicData.data.music_info.play_url) {
            markParseFailed(this.e, '音乐未提供下载链接')
            await this.e.reply('解析错误！该音乐抖音未提供下载链接，无法下载', { reply: true })
            return true
          }
          img = await Render('douyin/musicinfo',
            {
              image_url: MusicData.data.music_info.cover_hd.url_list[0],
              desc: MusicData.data.music_info.title,
              music_id: MusicData.data.music_info.id,
              create_time: Time(0),
              user_count: Common.count(MusicData.data.music_info.user_count),
              avater_url: MusicData.data.music_info.avatar_large?.url_list[0] || UserData.data.user.avatar_larger.url_list[0],
              fans: UserData.data.user.mplatform_followers_count || UserData.data.user.follower_count,
              following_count: UserData.data.user.following_count,
              total_favorited: UserData.data.user.total_favorited,
              user_shortid: UserData.data.user.unique_id === '' ? UserData.data.user.short_id : UserData.data.user.unique_id,
              share_url: MusicData.data.music_info.play_url.uri,
              username: MusicData.data.music_info?.original_musician_display_name || MusicData.data.music_info.owner_nickname === '' ? MusicData.data.music_info.author : MusicData.data.music_info.owner_nickname
            }
          )
          await this.e.reply(
            this.mkMsg(
              [
                ...img,
                `\n正在上传 ${MusicData.data.music_info.title}\n`,
                `作曲: ${MusicData.data.music_info.original_musician_display_name || MusicData.data.music_info.owner_nickname === '' ? MusicData.data.music_info.author : MusicData.data.music_info.owner_nickname}\n`,
                `music_id: ${MusicData.data.music_info.id}\n`,
                `BGM_Id: ${data.music_id}`
              ],
              [{ text: '音乐文件', link: MusicData.data.music_info.play_url.uri }]
            )
          )
          await this.e.reply(await UploadRecord(this.e, MusicData.data.music_info.play_url.uri, 0, Config.douyin.sendHDrecord ? false : true))
          return true
        }
        case 'live_room_detail': {
          const UserInfoData = await this.amagi.getDouyinData('用户主页数据', {
            sec_uid: data.sec_uid,
            typeMode: 'strict'
          })
          if (UserInfoData.data.user.live_status === 1) {
            // 直播中
            const live_data = await this.amagi.getDouyinData('直播间信息数据', { sec_uid: UserInfoData.data.user.sec_uid, typeMode: 'strict' })
            const room_data = JSON.parse(UserInfoData.data.user.room_data)
            const img = await Render('douyin/live',
              {
                image_url: [{ image_src: live_data.data.data[0].cover?.url_list[0] }],
                text: live_data.data.data[0].title,
                liveinf: `${live_data.data.partition_road_map.partition.title} | 房间号: ${room_data.owner.web_rid}`,
                在线观众: Common.count(Number(live_data.data.data[0].room_view_stats?.display_value)),
                总观看次数: Common.count(Number(live_data.data.data[0].stats?.total_user_str)),
                username: UserInfoData.data.user.nickname,
                avater_url: UserInfoData.data.user.avatar_larger.url_list[0],
                fans: Common.count(UserInfoData.data.user.follower_count),
                create_time: Common.convertTimestampToDateTime(new Date().getTime()),
                now_time: Common.convertTimestampToDateTime(new Date().getTime()),
                share_url: 'https://live.douyin.com/' + room_data.owner.web_rid,
                dynamicTYPE: '直播间信息'
              }
            )
            await this.e.reply(img)
          } else {
            await this.e.reply(`「${UserInfoData.data.user.nickname}」\n未开播，正在休息中~`)
          }
          return true
        }
        default:
          break
      }
    } catch (e) {
      logger.warn(`抖音解析错误：${e?.stack || e}`)
      return false
    }
  }

}

/**
 * 处理抖音视频数据，根据大小限制筛选合适的视频
 * @param {dyVideo[]} videos - 视频数组
 * @param {number} filelimit - 文件大小限制(MB)
 * @returns {dyVideo[]} 处理后的视频数组，只包含一个最合适的视频
 */
export const douyinProcessVideos = (videos, filelimit) => {
  const sizeLimitBytes = filelimit * 1024 * 1024 // 将 MB 转换为字节
  logger.debug(videos)
  // 过滤掉 format 为 'dash' 的视频，并且过滤出小于等于大小限制的视频
  const validVideos = videos.filter(video => video.format !== 'dash' && video.play_addr.data_size <= sizeLimitBytes)

  if (validVideos.length > 0) {
    // 如果有符合条件的视频，找到 data_size 最大的视频
    return [validVideos.reduce((maxVideo, currentVideo) => {
      return currentVideo.play_addr.data_size > maxVideo.play_addr.data_size ? currentVideo : maxVideo
    })]
  } else {
    // 如果没有符合条件的视频，返回 data_size 最小的那个视频（排除 'dash' 格式）
    const allValidVideos = videos.filter(video => video.format !== 'dash')
    return [allValidVideos.reduce((minVideo, currentVideo) => {
      return currentVideo.play_addr.data_size < minVideo.play_addr.data_size ? currentVideo : minVideo
    })]
  }
}

/**
 * 传递整数，返回x小时后的时间
 * @param {number} delay - 延迟的小时数
 * @returns {string} - 返回格式化后的时间字符串
 */
function Time (delay) {
  const currentDate = new Date()
  currentDate.setHours(currentDate.getHours() + delay)

  const year = currentDate.getFullYear().toString()
  const month = (currentDate.getMonth() + 1).toString()
  const day = String(currentDate.getDate()).padStart(2, '0')
  const hours = String(currentDate.getHours()).padStart(2, '0')
  const minutes = String(currentDate.getMinutes()).padStart(2, '0')
  const seconds = String(currentDate.getSeconds()).padStart(2, '0')

  return `${year}/${month}/${day} ${hours}:${minutes}:${seconds}`
}

/**
 * 处理抖音表情数据
 * @param {import('@ikenxuan/amagi').DyEmojiList} data 表情数据对象
 * @returns {Array<{name: string, url: string | undefined}>} 处理后的表情数组,包含name和url属性
 */
export const Emoji = (data) => {
  const ListArray = []

  for (const i of data.emoji_list) {
    const display_name = i.display_name
    const url = i.emoji_url.url_list[0]

    const Objject = {
      name: display_name,
      url
    }
    ListArray.push(Objject)
  }
  return ListArray
}
