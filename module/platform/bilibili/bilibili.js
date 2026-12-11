import { Base, Render, Config, Networks, mergeFile, Common, baseHeaders, downloadFile, uploadFile, downloadVideo, processImageUrl, makeForwardMsgBatched, markParseFailed, markParseLimited, canBypassSizeLimit, overLimitHintMode, overLimitPermissionLabel, overLimitTipSuffix, isCommandParse, shouldSkipInfoGraphic, markInfoGraphicSent, pickInfoCardTemplate, resolveInfoCardLayout, applyInfoCardLayout, analyzeCoverTone, buildSizeHint, fitTitleFor, pickInfoQuote, pickInfoCardAvatar, pickCartethyiaLine } from '../../utils/index.js'
import { isImageFileSendMode, buildMediaName, sendMediaFiles, buildQualityLabel } from '../../utils/FileSend.js'
import { getTierSizeLimitBytes, getAutoSizeLimitMb, buildTierMessage } from '../../utils/ParsePermission.js'
import { tryForwardVideoMessage, rememberVideoMessage } from '../../utils/VideoForward.js'
import { getCachedData, setCachedData, runSingleFlightData, runSingleFlight } from '../../utils/ResourceCache.js'
import { bilibiliApiUrls, DynamicType, AdditionalType, wbi_sign } from '@ikenxuan/amagi'
import { getBilibiliData } from './api.js'
import { burnDanmaku } from '../common/danmaku.js'
import { bilibiliComments, checkCk, genParams, fetchBilibiliSubReplies } from './index.js'
import { formatBilibiliDynamicText, formatBilibiliVideoDescText, getHotBilibiliDanmaku } from './dynamicText.js'
import { extractBilibiliArticleImages, formatBilibiliArticleBody } from './article.js'
import { resolveCommentLimit } from '../common/commentLimit.js'
import { buildLivePhotoMessages as buildCommonLivePhotoMessages, buildLivePhotoTipMessage } from '../common/livePhoto.js'
import fs from 'fs'

/**
 * B站视频列表
 * @typedef {import('@ikenxuan/amagi').BiliVideoPlayurlIsLogin['data']['dash']['video']} videoDownloadUrlList - 视频下载地址列表
 */

/** @type {import('../../utils/Render.js').ImageData[]} */
let img

const hasBilibiliContent = (key) => Array.isArray(Config.bilibili.sendContent) && Config.bilibili.sendContent.includes(key)

// 体积超限提示尾注统一由 ParsePermission.overLimitTipSuffix() 按权限档位生成

export const getBilibiliPayload = (response) => response?.data?.data || response?.data || response?.result || response || {}
export const getBilibiliDurl = (response) => getBilibiliPayload(response)?.durl || []
export const getBilibiliDash = (response) => getBilibiliPayload(response)?.dash || {}
export const getBilibiliAcceptDescription = (response) => getBilibiliPayload(response)?.accept_description || []
export const getBilibiliVideoStream = (response) => {
  const payload = getBilibiliPayload(response)
  return payload?.durl?.[0] || payload?.dash?.video?.[0] || null
}

/** 提取文件名所需的作者与描述（B站无标签，标签留空）。 */
const buildBiliNameParts = (infoData = {}, fallbackTitle = '') => {
  const data = infoData?.data || infoData?.result || {}
  const modules = data?.item?.modules || {}
  const archive = modules?.module_dynamic?.major?.archive || {}
  return {
    author: data.owner?.name || modules?.module_author?.name || '',
    description: data.title || archive.title || data.desc || modules?.module_dynamic?.desc?.text || fallbackTitle,
    tags: []
  }
}

/** 补全协议相对地址，保证本地渲染时能加载封面 */
const normalizeBiliCover = (url) => {
  const value = String(url || '').trim()
  if (!value) return ''
  return value.startsWith('//') ? `https:${value}` : value
}

/** 从动态/专栏图片列表里取第一张作为封面 */
const firstBiliImage = (list) => {
  const first = Array.isArray(list) ? list[0] : list
  return normalizeBiliCover(first?.image_src || first?.src || first?.url || first?.cover || '')
}

/**
 * 渲染并发送 B 站评论图：条数取 numcomment，0 表示不发送。
 * @param {*} e 消息事件
 * @param {*} commentsData 评论接口原始数据
 * @param {{ type?: string, shareUrl: string, imageLength?: string|number, shareurl?: string }} options
 */
const replyBilibiliCommentCard = async (e, commentsData, options = {}) => {
  const limit = resolveCommentLimit(Config.bilibili.numcomment)
  if (limit <= 0 || !commentsData) return
  const replyMap = await fetchBilibiliSubReplies(commentsData)
  const list = (bilibiliComments(commentsData.data, replyMap) || []).slice(0, limit)
  if (!list.length) return
  await e.reply(await Render('bilibili/comment', {
    Type: options.type || '动态',
    CommentsData: list,
    CommentLength: String(list.length),
    share_url: options.shareUrl,
    ImageLength: options.imageLength ?? '',
    shareurl: options.shareurl || '动态分享链接'
  }))
}

/** 动态/专栏作者信息转信息图字段 */
const buildBiliInfoAuthor = (profileData, fallback = {}) => {
  const data = profileData?.data?.data || {}
  const card = data.card || {}
  return {
    name: card.name || fallback.name || '未知UP主',
    avatar: card.face || fallback.avatar || '',
    id: `UID ${card.mid || fallback.mid || ''}`,
    extra: [
      { label: '粉丝', value: Common.count(data.follower ?? fallback.follower ?? 0) },
      { label: '获赞', value: Common.count(data.like_num ?? fallback.like_num ?? 0) }
    ]
  }
}

/**
 * B站动态/专栏统一走信息图模板，版式横竖由配置决定。
 * @param {object} input 卡片字段
 * @returns {Promise<*>}
 */
const renderBilibiliInfoCard = async ({
  cover = '',
  kicker = 'BILIBILI · DYNAMIC',
  title = '',
  desc = '',
  descHtml = false,
  titleMeta = [],
  stats = [],
  author = null,
  qr = '',
  qrLabel = '',
  hashtags = [],
  article = false,
  saveKey = 'dynamic'
}) => {
  const template = pickInfoCardTemplate()
  const layout = resolveInfoCardLayout(template)
  const coverUrl = normalizeBiliCover(cover)
  const tone = coverUrl
    ? await analyzeCoverTone(coverUrl, {
      Referer: 'https://www.bilibili.com/',
      Cookie: Config.cookies.bilibili || ''
    })
    : { cover: '', style: '', orientation: 'landscape', light: null, dark: null, bandHex: '' }
  applyInfoCardLayout(tone, layout)
  const cardTitle = title || 'B站动态'
  const card = {
    platform: 'bilibili',
    kicker,
    brand: '小卡解析 ktxyAria',
    avatar: pickInfoCardAvatar(),
    characterLine: pickCartethyiaLine(),
    brandQuote: await pickInfoQuote(),
    title: cardTitle,
    titleSize: fitTitleFor(cardTitle, layout.file, layout.orientation || tone.orientation),
    desc,
    descHtml,
    hashtags,
    titleMeta: titleMeta.filter(Boolean),
    stats: stats.filter(Boolean),
    author,
    music: null,
    qr,
    qrLabel,
    article,
    mergeAuthorQr: true
  }
  return Render(`infoCard/${layout.file}`, { card, tone, saveId: `infoCard-${template}-bilibili-${saveKey}` })
}

export class Bilibili extends Base {
  /** @type {*} */
  type
  /** @type {*} */
  STATUS
  /** @type {boolean} */
  isVIP
  /**
   * b站数据类型
   * @type {import('./getid.js').BilibiliDataTypes[keyof import('./getid.js').BilibiliDataTypes]}
   */
  Type
  /** @type {boolean} */
  islogin
  /** @type {string} */
  downloadfilename
  /** @type {string} */
  get botadapter() {
    return this.e.bot?.adapter?.name
  }
  /**
   * @param {*} e
   * @param {*} data
   * @param {{ forceBurnDanmaku?: boolean }} [options]
   */
  constructor(e, data, options) {
    super(e)
    this.e = e
    this.isVIP = false
    this.Type = data?.type
    this.islogin = data?.USER?.STATUS === 'isLogin'
    this.downloadfilename = ''
    this.forceBurnDanmaku = options?.forceBurnDanmaku ?? false
    this.tierMode = options?.tierMode ?? false
    this.tierQn = options?.tierQn ?? null
    this.headers = this.headers || {};
    // 使用可选链和空值合并运算符
    this.headers.Referer ||= 'https://www.bilibili.com/'
    this.headers.Cookie ||= Config.cookies.bilibili || ''
  }

  /**
   * 处理B站资源的异步方法
   * @param {import('./getid.js').BilibiliId} iddata - 包含资源ID和相关数据的对象
   * @returns {Promise<boolean | void>}
   */
  async RESOURCES(iddata) {
    try {
      if (this.Type === 'undefined') {
        markParseFailed(this.e, '无法识别的B站链接')
        return true
      }
      // 解析提示不阻塞主流程：发送提示与接口请求并行
      !iddata?.Episode && Config.app.parseTip && this.e.reply('检测到B站链接，开始解析')
      switch (this.Type) {
        case 'one_video': {
          // 同一视频多群转发时复用作品数据，避免重复请求 B 站 API
          const dataKey = `bilibili:${iddata.bvid}`
          const infoData = await runSingleFlightData(dataKey, async () => {
            const cached = getCachedData(dataKey)
            if (cached) return cached
            const fresh = await this.amagi.getBilibiliData('单个视频作品数据', { bvid: iddata.bvid, typeMode: 'strict' })
            setCachedData(dataKey, fresh)
            return fresh
          })
          const biliCid = iddata.p ? (infoData.data.data.pages[iddata.p - 1]?.cid || infoData.data.data.cid) : infoData.data.data.cid
          let playUrlData
          // 有登录 cookie 即自建请求多编码 dash（含 av01/hevc），编码可用性不受是否大会员影响；
          // videopriority=true 时 qn=80 锁1080标准版控体积
          const useCookie = Config.cookies.bilibili || ''
          try {
            if (useCookie) {
              // 携带登录态直接请求：固定 fnval 请求多编码（avc1/hevc/av01），
              // 编码可用性与是否大会员无关，具体能取到的清晰度仍受账号权限限制；
              // videopriority=true 时 qn=80 锁定1080标准版控体积，否则 qn=116 尽量给高清
              const baseURL = bilibiliApiUrls.getVideoStream({ avid: infoData.data.data.aid, cid: biliCid })
              const sign = await wbi_sign(baseURL, useCookie)
              const qn = this.tierQn ?? (Config.bilibili.videopriority === true ? 80 : 116)
              playUrlData = await new Networks({
                url: `${baseURL}&qn=${qn}&fnval=4048&fourk=1&${sign}`,
                headers: this.headers
              }).getData()
            } else {
              // 无登录 cookie，走游客请求
              playUrlData = await this.amagi.getBilibiliData('单个视频下载信息数据', '', {
                avid: infoData.data.data.aid,
                cid: biliCid,
                typeMode: 'strict'
              })
            }
          } catch (error) {
            // 高画质请求失败（风控/无权限/无此画质）时降级为游客低清，避免整体解析中断
            logger.warn(`B站高画质视频流获取失败，降级为游客模式获取: ${error?.message || error}`)
            playUrlData = await this.amagi.getBilibiliData('单个视频下载信息数据', '', {
              avid: infoData.data.data.aid,
              cid: biliCid,
              typeMode: 'strict'
            })
            this.islogin = false
          }
          if (this.islogin === undefined) this.islogin = (await checkCk()).Status === 'isLogin'

          // 档位模式：仅列出全部清晰度档位，供 xk解析档位 命令选择；指定档下载时直接锁定该 qn 重新解析
          if (this.tierMode === true) {
            const tierList = buildBilibiliTierList(playUrlData)
            if (!tierList.length) {
              await this.e?.reply?.('未获取到可用的清晰度档位信息')
              return { type: 'bilibili_tier_selection', bvid: iddata.bvid, tiers: [] }
            }
            // 档位名里已含分辨率（如「流畅 360P」），第二位改为该档视频+音频的体积，避免重复分辨率
            const tierAudioUrl = getBilibiliPayload(playUrlData)?.dash?.audio?.[0]?.base_url || getBilibiliPayload(playUrlData)?.dash?.audio?.[0]?.baseUrl || ''
            const sizedTiers = await Promise.all(tierList.map(async (tier) => {
              const size = await resolveBilibiliTierSize(tier, tierAudioUrl, iddata.bvid)
              return {
                ...tier,
                sizeBytes: size.bytes,
                line: `${tier.label}${size.mb ? `  ${size.mb}MB` : ''}`
              }
            }))
            const { text, selectable } = buildTierMessage(this.e, sizedTiers, getTierSizeLimitBytes('bilibili'))
            const tierMsg = await this.e?.reply?.(text)
            return { type: 'bilibili_tier_selection', bvid: iddata.bvid, tiers: selectable, tierMessageId: tierMsg?.message_id }
          }

          const { owner, pic, title, stat, desc } = infoData.data.data
          const { name } = owner
          const { coin, like, share, view, favorite, danmaku } = stat

          this.downloadfilename = title.substring(0, 50).replace(/[\\/:*?"<>|\r\n\s]/g, ' ')

          const playUrlPayload = getBilibiliPayload(playUrlData)
          const playUrlStream = getBilibiliVideoStream(playUrlData)
          // 与实际发送保持一致的编码过滤：优先保内容时锁1080标准版，否则按配置编码取该编码码流
          const displayList = getBilibiliDash(playUrlData)?.video
          // 手动指定档位（xk解析档位 选序号后）：信息卡必须跟随实际下载的那一档。
          // 下载侧（getvideo）已按 tierQn 挑流，展示侧若仍取「最佳码流」就会出现「下载 360P 却显示 1080P」
          const tierForcedStream = this.tierQn != null && Number.isInteger(this.tierQn) && this.tierQn > 0
            ? pickBilibiliByQn(displayList, this.tierQn, Config.bilibili.videoCodec)
            : undefined
          const displayPickStream = tierForcedStream || (Config.bilibili.videopriority === true
            ? pickBilibili1080Plowest(displayList, Config.bilibili.videoCodec)
            : (pickBilibiliCodecBest(displayList, Config.bilibili.videoCodec) || playUrlStream))

          // 从已获取的播放流数据中提取分辨率与编码（无需额外请求），用于信息卡展示
          // videopriority 优先保内容模式下，展示编码跟随实际选中的 displayPickStream，避免与实际发送的编码不一致
          const biliCodecMap = { 'avc1': 'H.264', 'hev1': 'H.265', 'hevc': 'H.265', 'hvc1': 'H.265', 'hvc': 'H.265', 'av01': 'AV1' }
          const displayCodecs = displayPickStream?.codecs || playUrlStream?.codecs || ''
          const biliStreamCodec = String(displayCodecs).toLowerCase().slice(0, 4)
          const videoMeta = {
            resolution: displayPickStream?.width
              ? `${displayPickStream.width}×${displayPickStream.height}`
              : (playUrlStream?.width ? `${playUrlStream.width}×${playUrlStream.height}` : ''),
            codec: biliCodecMap[biliStreamCodec] || '',
            hdr: biliHdrLabel(displayPickStream?.id ?? playUrlStream?.id),
            size: ((displayPickStream?.size || playUrlStream?.size || 0) / (1024 * 1024)).toFixed(2),
            sizeLimit: Config.bilibili.maxAutoVideoSize || 0,
            sizeSet: '',
            sizeExceeded: false,
            volAdjusted: false,
            overLimitAllowed: canBypassSizeLimit(this.e),
            overLimitHint: overLimitHintMode(),
            overLimitPermLabel: overLimitPermissionLabel(),
            commandParse: isCommandParse(this.e)
          }

          // 构建回复内容数组
          /**
           * @type {(string | import('../../utils/Render.js').ImageData)[]}
           */
          const replyContent = []

          // 如果配置项不存在，则不显示任何内容
          const biliInfoEnabled = hasBilibiliContent('info') && (Config.bilibili?.displayContent || []).length > 0
          // 指令继续解析（如体积超限后回复「xk解析」）时，120s 内同一作品不再重复发送信息图
          const biliInfoSkip = biliInfoEnabled && shouldSkipInfoGraphic(this.e, infoData.data.data.bvid)
          if (biliInfoSkip) {
            logger.info('信息图', `指令解析：120s 内已发送过信息图，跳过重复发送 (${infoData.data.data.bvid})`)
          }
          if (biliInfoEnabled && !biliInfoSkip) {
            if (Config.bilibili.videoInfoMode === 'image') {
              // 作者资料缓存：同一 UP 主的作品被持续转发时复用其主页数据，避免重复请求作者 API
              const authorKey = `bilibili:author:${owner.mid}`
              const userProfileData = await runSingleFlightData(authorKey, async () => {
                const cachedProfile = getCachedData(authorKey)
                if (cachedProfile) return cachedProfile
                const fresh = await this.amagi.getBilibiliData('用户主页数据', { host_mid: owner.mid, typeMode: 'strict' })
                if (fresh?.data?.data?.card) setCachedData(authorKey, fresh)
                return fresh
              })
              let hotDanmaku = []
              if (Config.bilibili.showDanmakuInVideoInfo) {
                const danmakuCid = iddata.p ? (infoData.data.data.pages[iddata.p - 1]?.cid || infoData.data.data.cid) : infoData.data.data.cid
                const danmakuDuration = iddata.p ? (infoData.data.data.pages[iddata.p - 1]?.duration || infoData.data.data.duration) : infoData.data.data.duration
                hotDanmaku = getHotBilibiliDanmaku(await this.fetchVideoDanmakuList(danmakuCid, danmakuDuration), 20)
              }

              // 信息卡体积：当 DASH 流内联未提供可靠 size（游客/分享页常为 0）时，用 HEAD 请求取真实体积，避免信息图体积缺失
              const sizeStream = displayPickStream || playUrlStream
              const sizeAudioUrl = playUrlPayload?.dash?.audio?.[0]?.base_url || ''
              if ((!sizeStream?.size || Number(sizeStream.size) === 0) && sizeStream?.base_url && sizeAudioUrl) {
                try {
                  const realSize = await getvideosize(sizeStream.base_url, sizeAudioUrl, infoData.data.data.bvid)
                  if (Number(realSize) > 0) videoMeta.size = realSize
                } catch (error) {
                  logger.warn(`[B站] 信息卡获取体积失败，保持内联值: ${error?.message || error}`)
                }
              }

              const shareUrl = 'https://b23.tv/' + infoData.data.data.bvid
              // 三套版式：悬浮 / 环绕 / 瀑流 / 随机；标题卡颜色由封面像素决定
              const template = pickInfoCardTemplate()
              const layout = resolveInfoCardLayout(template)
              const tone = await analyzeCoverTone(pic, {
                Referer: 'https://www.bilibili.com/',
                Cookie: Config.cookies.bilibili || ''
              })
              // 环绕 / 瀑流的横竖由版式决定；环绕遇到横封面时整卡横向加宽
              applyInfoCardLayout(tone, layout)
              const card = {
                platform: 'bilibili',
                kicker: 'BILIBILI · VIDEO',
                brand: '小卡解析 ktxyAria',
                avatar: pickInfoCardAvatar(),
                characterLine: pickCartethyiaLine(),
                brandQuote: await pickInfoQuote(),
                title,
                titleSize: fitTitleFor(title, layout.file, layout.orientation || tone.orientation),
                desc: formatBilibiliVideoDescText(infoData.data.data.desc_v2, desc, { useDarkTheme: Common.useDarkTheme() }),
                descHtml: true,
                hashtags: [],
                titleMeta: [
                  Common.convertTimestampToDateTime(infoData.data.data.ctime),
                  videoMeta?.resolution,
                  videoMeta?.hdr,
                  videoMeta?.codec,
                  videoMeta?.size !== '' && videoMeta?.size !== undefined ? `${videoMeta.size}MB` : '',
                  infoData.data.data.bvid
                ].filter(Boolean),
                stats: [
                  { label: '点赞', value: stat.like },
                  { label: '投币', value: stat.coin },
                  { label: '收藏', value: stat.favorite },
                  { label: '分享', value: stat.share },
                  { label: '播放', value: stat.view, secondary: true },
                  { label: '评论', value: stat.reply, secondary: true },
                  { label: '弹幕', value: stat.danmaku, secondary: true }
                ].map(item => ({ ...item, value: Common.count(item.value) })),
                // B站信息图：标题与简介合并、作者与二维码合并
                mergeTitleDesc: true,
                mergeAuthorQr: true,
                author: {
                  name: userProfileData.data.data.card.name || owner.name,
                  avatar: userProfileData.data.data.card.face || owner.face,
                  id: `UID ${owner.mid}`,
                  extra: [
                    { label: '粉丝', value: Common.count(userProfileData.data.data.follower) },
                    { label: '获赞', value: Common.count(userProfileData.data.data.like_num) }
                  ]
                },
                music: null,
                danmaku: hotDanmaku,
                qr: shareUrl,
                qrLabel: '扫码查看原视频',
                hint: buildSizeHint(videoMeta)
              }
              await this.e.reply(await Render(`infoCard/${layout.file}`, { card, tone, saveId: `infoCard-${template}-bilibili` }))
            } else {
              /**
               * @type {Object.<string, any>}
               */
              const processedCover = await processImageUrl(pic, title || 'B站视频封面', 0, {
                Referer: 'https://www.bilibili.com/',
                Cookie: Config.cookies.bilibili || ''
              })
              const contentMap = {
                cover: await segment.image(processedCover),
                title: `\n📺 标题: ${title}\n`,
                author: `\n👤 作者: ${name}\n`,
                stats: this.formatVideoStats(view, danmaku, like, coin, share, favorite),
                desc: `\n\n📝 简介: ${desc}`
              }

              // 重新排序
              const fixedOrder = ['cover', 'title', 'author', 'stats', 'desc']

              fixedOrder.forEach(item => {
                if ((Config.bilibili?.displayContent || []).includes(item) && contentMap[item]) {
                  replyContent.push(contentMap[item])
                }
              })

              if (replyContent.length > 0) {
                await this.e.reply(this.mkMsg(replyContent, [
                  {
                    text: "视频链接",
                    link: 'https://b23.tv/' + infoData.data.data.bvid
                  }
                ]))
              }
            }
            markInfoGraphicSent(this.e, infoData.data.data.bvid)
          }

          let videoSize = ''
          /** @type {{ accept_description: string[], videoList: videoDownloadUrlList, selectedQuality: string }} */
          let correctList = { accept_description: [], videoList: [], selectedQuality: '未知' } // 提供默认值
          videoMeta.sizeExceeded = false
          videoMeta.volAdjusted = false

          if (this.islogin && Config.bilibili.videopriority === false && playUrlPayload.dash?.video?.length && playUrlPayload.dash?.audio?.length && this.tierQn == null) {
            /** 过滤视频流信息对象，排除清晰度重复的视频流 */
            const simplify = (playUrlPayload.dash?.video || []).filter((/** @type {{ id: number }} */ item, /** @type {any} */ index, /** @type {any[]}[]} */ self) => {
              return self.findIndex((/** @type {{ id: any }} */ t) => {
                return t.id === item.id
              }) === index
            })
            /** 替换原始的视频信息对象 */
            playUrlPayload.dash.video = simplify
            /** 给视频信息对象删除不符合条件的视频流 */
            correctList = await bilibiliProcessVideos({
              accept_description: playUrlPayload.accept_description,
              bvid: infoData.data.data.bvid,
              qn: Config.bilibili.videoQuality,
              duration: playUrlPayload.dash?.duration || infoData.data.data.duration,
              audioBandwidth: playUrlPayload.dash?.audio?.[0]?.bandwidth
            }, simplify, playUrlPayload.dash?.audio?.[0]?.base_url || '')
            playUrlPayload.dash.video = correctList.videoList
            playUrlPayload.accept_description = correctList.accept_description
            /** 获取第一个视频流的大小；探测无数据时按码率估算 */
            videoSize = await getvideosize(correctList.videoList[0]?.base_url || '', playUrlPayload.dash?.audio?.[0]?.base_url || '', infoData.data.data.bvid).catch(() => '0.00')
            if (!(Number(videoSize) > 0)) {
              const est = estimateStreamMb(correctList.videoList[0], playUrlPayload.dash?.duration || infoData.data.data.duration, playUrlPayload.dash?.audio?.[0]?.bandwidth)
              if (est > 0) videoSize = est.toFixed(2)
            }
            // 关闭「发送上限」时不标记超限，信息卡按正常发送展示
            if (correctList.allExceed && Config.bilibili.limitVideoSize !== false) videoMeta.sizeExceeded = true
            if (correctList.volAdjusted) videoMeta.volAdjusted = true
            // 体积上限下探档位后，展示所选码流的实际大小（与下载一致）
            if (correctList.volAdjusted) {
              videoMeta.size = videoSize
              videoMeta.sizeSet = correctList.volSetSizeMb ? correctList.volSetSizeMb.toFixed(2) : ''
              videoMeta.resolution = correctList.videoList[0]?.width
                ? `${correctList.videoList[0].width}×${correctList.videoList[0].height}`
                : videoMeta.resolution
            }
          } else {
            // 未进入自动选档（未登录 / videopriority / 指定档位）时优先用接口自带体积；
            // 缺失时探测真实体积，避免上传大小检查被 0 绕过而把超大视频发出去
            const inlineSize = Number(playUrlStream?.size) || 0
            if (inlineSize > 0) {
              videoSize = (inlineSize / (1024 * 1024)).toFixed(2)
            } else {
              try {
                videoSize = await getvideosize(
                  playUrlStream?.base_url || playUrlStream?.url || '',
                  playUrlPayload.dash?.audio?.[0]?.base_url || '',
                  infoData.data.data.bvid
                )
              } catch {
                videoSize = '0.00'
              }
              if (!(Number(videoSize) > 0)) {
                const est = estimateStreamMb(playUrlStream, playUrlPayload.dash?.duration || infoData.data.data.duration, playUrlPayload.dash?.audio?.[0]?.bandwidth)
                if (est > 0) videoSize = est.toFixed(2)
              }
            }
          }
          if (hasBilibiliContent('comment')) {
            const commentsData = await this.amagi.getBilibiliData('评论数据', {
              number: Config.bilibili.numcomment,
              type: 1,
              oid: infoData.data.data.aid.toString(),
              typeMode: 'strict'
            })
            const commentLimit = resolveCommentLimit(Config.bilibili.numcomment)
            const commentsdata = commentLimit > 0
              ? (bilibiliComments(commentsData.data, await fetchBilibiliSubReplies(commentsData)) || []).slice(0, commentLimit)
              : []
            if (commentsdata?.length) {
              img = await Render('bilibili/comment', {
                Type: '视频',
                CommentsData: commentsdata,
                CommentLength: Config.bilibili.realCommentCount ? Common.count(infoData.data.data.stat.reply) : String(commentsdata.length),
                share_url: 'https://b23.tv/' + infoData.data.data.bvid,
                Clarity: tierForcedStream
                  ? ((tierForcedStream.id != null && qnd[tierForcedStream.id]) || '未知')
                  : (Config.bilibili.videopriority === true || !this.islogin ? ((displayPickStream?.id != null && qnd[displayPickStream.id]) || getBilibiliAcceptDescription(playUrlData)[0] || '未知') : correctList?.selectedQuality),
                VideoSize: Config.bilibili.videopriority === true || !this.islogin ? ((playUrlStream?.size || 0) / (1024 * 1024)).toFixed(2) : videoSize,
                ImageLength: 0,
                shareurl: 'https://b23.tv/' + infoData.data.data.bvid
              })
              await this.e.reply(this.mkMsg(img, [
                {
                  text: "视频链接",
                  link: 'https://b23.tv/' + infoData.data.data.bvid
                }
              ]))
            }
          }

          let danmakuList = []
          if (this.forceBurnDanmaku || Config.bilibili.burnDanmaku) {
            const cid = iddata.p ? (infoData.data.data.pages[iddata.p - 1]?.cid || infoData.data.data.cid) : infoData.data.data.cid
            const duration = iddata.p ? (infoData.data.data.pages[iddata.p - 1]?.duration || infoData.data.data.duration) : infoData.data.data.duration
            danmakuList = await this.fetchVideoDanmakuList(cid, duration)
          }

          if (hasBilibiliContent('video')) {
            const bypassSizeLimit = canBypassSizeLimit(this.e)
            if (correctList.allExceed && Config.bilibili.limitVideoSize !== false && !bypassSizeLimit) {
              markParseLimited(this.e, '体积超限')
              await this.e.reply(`解析到的视频所有清晰度均超过 ${getAutoSizeLimitMb('bilibili', 100)}MB，已停止下载\n当前体积上限：${getAutoSizeLimitMb('bilibili', 100)}MB` + overLimitTipSuffix(), { reply: true })
            } else if (Config.upload.usefilelimit && Number(videoSize) > Number(Config.upload.filelimit) && !bypassSizeLimit) {
              markParseLimited(this.e, '超过上传大小限制')
              await this.e.reply(`设定的最大上传大小为 ${Config.upload.filelimit}MB\n当前解析到的视频大小为 ${Number(videoSize)}MB\n` + '视频太大了，还是去B站看吧~' + overLimitTipSuffix(), { reply: true })
            } else {
              await this.getvideo({
                infoData: infoData.data,
                playUrlData,
                danmakuList,
                shareKey: `bilibili:${infoData.data.data.bvid}:${biliCid}:${this.tierQn ?? 'auto'}`
              })
            }
          }
          break
        }
        case 'bangumi_video_info': {
          const videoInfo = await this.amagi.getBilibiliData('番剧基本信息数据', { [iddata.isEpid ? 'ep_id' : 'season_id']: iddata.realid, typeMode: 'strict' })
          this.islogin = (await checkCk()).Status === 'isLogin'
          this.isVIP = (await checkCk()).isVIP

          const barray = []
          const msg = []

          if (!videoInfo.data) {
            logger.warn(videoInfo.message, `错误码: ${videoInfo.code}`)
            markParseFailed(this.e, `番剧信息获取失败: ${videoInfo.message || videoInfo.code}`)
            return true
          }
          for (let i = 0; i < videoInfo.data.result.episodes.length; i++) {
            const totalEpisodes = videoInfo.data.result.episodes.length
            /** @type {string} */
            const long_title = videoInfo.data.result.episodes[i]?.long_title || ''
            /** @type {string} */
            const badge = videoInfo.data.result.episodes[i]?.badge || ''
            /** @type {string} */
            const short_link = videoInfo.data.result.episodes[i]?.short_link || ''
            barray.push({
              id: i + 1,
              totalEpisodes,
              long_title,
              badge: badge === '' ? '暂无' : badge,
              short_link
            })
            msg.push([
              `\n> ## 第${i + 1}集`,
              `\n> 标题: ${long_title}`,
              `\n> 类型: ${badge !== '预告' ? '正片' : '预告'}`,
              `\n> 🔒 播放要求: ${badge === '预告' || badge === '' ? '暂无' : badge}`,
              this.botadapter !== 'QQBot' ? `\n> 🔗 分享链接: [🔗点击查看](${short_link})\r\r` : ''
            ])
          }
          img = await Render('bilibili/bangumi', {
            saveId: 'bangumi',
            bangumiData: barray,
            title: videoInfo.data.result.title
          })
          await this.e.reply(
            this.mkMsg(this.botadapter === 'QQBot' ? `# ${videoInfo.data.result.season_title}\n---\n${msg}\r\r---\n请在60秒内输入 第?集 选择集数` : img, [
              { text: '第1集', callback: '第1集' },
              { text: '第2集', callback: '第2集' },
              { text: '第?集', input: '第' }
            ])
          )
          let Episode
          if (iddata?.Episode) {
            Episode = iddata.Episode
            // 检查是否为中文数字，如果是则转换为阿拉伯数字
            if (/^[一二三四五六七八九十百千万]+$/.test(Episode)) {
              Episode = Common.chineseToArabic(Episode).toString()
            }
            this.downloadfilename = videoInfo.data.result.episodes[Number(Episode) - 1]?.share_copy?.substring(0, 50).replace(/[\\/:*?"<>|\r\n\s]/g, ' ') || ''
            this.e.reply(`收到请求，第${Episode}集\n${this.downloadfilename}\n正在下载中`)
          } else {
            logger.debug(Episode)
            markParseFailed(this.e, '未匹配到番剧集数')
            this.e.reply('匹配内容失败，请重新发送链接再次解析')
            return true
          }
          const bangumidataBASEURL = bilibiliApiUrls.getBangumiStream({
            cid: videoInfo.data.result.episodes[Number(Episode) - 1]?.cid || 0,
            ep_id: videoInfo.data.result.episodes[Number(Episode) - 1]?.ep_id.toString() || ''
          })
          const Params = await genParams(bangumidataBASEURL)
          if (!this.islogin) await this.e.reply('B站ck未配置或已失效，无法获取视频流，可尝试【#B站登录】以配置新ck')
          const playUrlData = await new Networks({
            url: bangumidataBASEURL + Params,
            headers: this.headers
          }).getData()
          if (videoInfo.data.result.episodes[Number(Episode) - 1]?.badge === '会员' && !this.isVIP) {
            logger.warn('该CK不是大会员，无法获取视频流')
            markParseFailed(this.e, '大会员专享，当前CK无权限')
            return true
          }
          if (Config.bilibili.videoQuality === 0) {
            /** 提取出视频流信息对象，并排除清晰度重复的视频流 */
            const simplify = playUrlData.result.dash.video.filter((/** @type {{ id: number }} */ item, /** @type {any} */ index, /** @type {any[]} */ self) => {
              return self.findIndex((t) => {
                return t.id === item.id
              }) === index
            })
            /** 替换原始的视频信息对象 */
            playUrlData.result.dash.video = simplify
            /** 给视频信息对象删除不符合条件的视频流 */
            const correctList = await bilibiliProcessVideos({
              accept_description: playUrlData.result.accept_description,
              bvid: videoInfo.data.result.season_id.toString(),
              qn: Config.bilibili.videoQuality,
              duration: playUrlData.result.dash?.duration,
              audioBandwidth: playUrlData.result.dash?.audio?.[0]?.bandwidth
            }, simplify, playUrlData.result.dash.audio[0].base_url)
            if (correctList.allExceed && Config.bilibili.limitVideoSize !== false && !canBypassSizeLimit(this.e)) {
              markParseLimited(this.e, '体积超限')
              this.e.reply(`解析到的视频所有清晰度均超过 ${getAutoSizeLimitMb('bilibili', 100)}MB，已停止下载\n当前体积上限：${getAutoSizeLimitMb('bilibili', 100)}MB` + overLimitTipSuffix(), { reply: true })
              break
            }
            playUrlData.result.dash.video = correctList.videoList
            playUrlData.result.cept_description = correctList.accept_description
            await this.getvideo({
              infoData: videoInfo.data,
              playUrlData,
              shareKey: `bilibili:bangumi:${iddata.realid}:${Episode || 1}:${this.tierQn ?? 'auto'}`
            })
          } else {
            await this.getvideo({
              infoData: videoInfo.data,
              playUrlData,
              shareKey: `bilibili:bangumi:${iddata.realid}:${Episode || 1}:${this.tierQn ?? 'auto'}`
            })
          }
          break
        }
        case 'dynamic_info': {
          if (!hasBilibiliContent('dynamic')) break
          const dynamicInfo = await this.amagi.getBilibiliData('动态详情数据', { dynamic_id: iddata.dynamic_id, typeMode: 'strict' })
          const commentsData = dynamicInfo.data.data.item.type !== DynamicType.LIVE_RCMD && Config.bilibili.numcomment && Config.bilibili.numcomment > 0 && await this.amagi.getBilibiliData('评论数据', {
            type: mapping_table(dynamicInfo.data.data.item.type),
            oid: oid(dynamicInfo.data),
            number: Config.bilibili.numcomment,
            typeMode: 'strict'
          })
          const userProfileData = await this.amagi.getBilibiliData('用户主页数据', { host_mid: dynamicInfo.data.data.item.modules.module_author.mid, typeMode: 'strict' })

          switch (dynamicInfo.data.data.item.type) {
            /** 图文、纯图 */
            case DynamicType.DRAW: {
              const imgArray = []
              const tempFiles = []
              const fileItems = []
              const nameParts = buildBiliNameParts(dynamicInfo)
              const total = (dynamicInfo.data.data.item.modules.module_dynamic.major.opus.pics || []).length
              let hasGeneratedLivePhoto = false
              const pics = dynamicInfo.data.data.item.modules.module_dynamic.major.opus.pics || []

              for (const [index, item] of pics.entries()) {
                if (!item?.url) continue

                if (item.live_url) {
                  const livePhoto = await buildCommonLivePhotoMessages({
                    platform: 'bilibili',
                    staticUrl: item.url,
                    liveVideoUrl: item.live_url,
                    index,
                    headers: {
                      ...baseHeaders,
                      Referer: 'https://www.bilibili.com/'
                    }
                  })
                  tempFiles.push(...livePhoto.tempFiles)
                  hasGeneratedLivePhoto = hasGeneratedLivePhoto || livePhoto.generatedLivePhoto
                  if (livePhoto.messages.length > 0) {
                    imgArray.push(...livePhoto.messages)
                    if (isImageFileSendMode()) {
                      const baseName = buildMediaName({ ...nameParts, index, total, style: 'media' })
                      const videoSource = livePhoto.messages.find((msg) => msg?.type === 'video')?.file
                      const imageSource = livePhoto.messages.find((msg) => msg?.type === 'image')?.file
                      if (videoSource) fileItems.push({ source: videoSource, baseName, ext: '.mp4' })
                      if (imageSource) fileItems.push({ source: imageSource, baseName, ext: '.jpg' })
                    }
                    continue
                  }
                }

                const imageUrl = await processImageUrl(item.url, dynamicInfo.data.data.item.modules.module_author?.name || 'B站动态图片', index, {
                  Referer: 'https://www.bilibili.com/',
                  Cookie: Config.cookies.bilibili || ''
                })
                imgArray.push(segment.image(imageUrl))
                if (isImageFileSendMode()) {
                  fileItems.push({
                    source: imageUrl,
                    baseName: buildMediaName({ ...nameParts, index, total, style: 'media' }),
                    ext: '.jpg',
                    headers: { Referer: 'https://www.bilibili.com/', Cookie: Config.cookies.bilibili || '' }
                  })
                }
              }

              try {
                if (isImageFileSendMode()) {
                  await sendMediaFiles(this.e, fileItems)
                  if (hasGeneratedLivePhoto) await this.e.reply(await buildLivePhotoTipMessage())
                } else {
                  if (hasGeneratedLivePhoto) {
                    imgArray.push(await buildLivePhotoTipMessage())
                  }
                  if (imgArray.length === 1) await this.e.reply(imgArray[0])
                  if (imgArray.length > 1) {
                    if (['QQBot', 'KOOKBot'].includes(this.botadapter)) {
                      await this.e.reply(imgArray)
                    } else {
                      for (const forward of await makeForwardMsgBatched(this.e, imgArray, '动态图片')) await this.e.reply(forward)
                    }
                  }
                }
              } finally {
                for (const item of tempFiles) {
                  if (item?.filepath) await Common.removeFile(item.filepath, true)
                }
              }

              if (hasBilibiliContent('comment')) {
                await replyBilibiliCommentCard(this.e, commentsData, {
                  shareUrl: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
                  imageLength: dynamicInfo.data.data.item.modules?.module_dynamic?.major?.draw?.items?.length || '动态中没有附带图片'
                })
              }

              if ('topic' in dynamicInfo.data.data.item.modules.module_dynamic && dynamicInfo.data.data.item.modules.module_dynamic.topic !== null) {
                const name = dynamicInfo.data.data.item.modules.module_dynamic.topic?.name
                dynamicInfo.data.data.item.modules.module_dynamic.major.opus.summary.rich_text_nodes.unshift({
                  orig_text: name,
                  jump_url: '',
                  text: name,
                  type: 'topic'
                })
                const summary = dynamicInfo.data.data.item.modules.module_dynamic.major.opus.summary
                if (summary) {
                  summary.text = `${name}\n\n` + (summary.text || '')
                }
              }

              {
                const summary = dynamicInfo.data.data.item.modules.module_dynamic.major?.opus?.summary
                const dynamicText = summary?.text || ''
                const firstLine = String(dynamicText).split('\n').find(line => line.trim()) || 'B站图文动态'
                const stat = dynamicInfo.data.data.item.modules.module_stat
                await this.e.reply(await renderBilibiliInfoCard({
                  cover: firstBiliImage(pics),
                  kicker: 'BILIBILI · DYNAMIC',
                  title: firstLine.trim().slice(0, 60),
                  desc: formatBilibiliDynamicText(dynamicText, summary?.rich_text_nodes || [], { useDarkTheme: Common.useDarkTheme() }),
                  descHtml: true,
                  titleMeta: [
                    dynamicInfo.data.data.item.modules.module_author.pub_time,
                    `${pics.length} 张图`,
                    dynamicInfo.data.data.item.id_str
                  ],
                  stats: [
                    { label: '点赞', value: Common.count(stat.like.count) },
                    { label: '评论', value: Common.count(stat.comment.count) },
                    { label: '转发', value: Common.count(stat.forward.count) }
                  ],
                  author: buildBiliInfoAuthor(userProfileData),
                  qr: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
                  qrLabel: '扫码查看原动态',
                  saveKey: `dynamic-draw-${dynamicInfo.data.data.item.id_str}`
                }))
              }
              break
            }
            /** 纯文 */
            case DynamicType.WORD: {
              const summary = dynamicInfo.data.data.item.modules.module_dynamic.major.opus.summary
              const text = replacetext(br(summary?.text || ''), summary?.rich_text_nodes || [])

              if (dynamicInfo.data.data.item.modules.module_dynamic.additional) {
                switch (dynamicInfo.data.data.item.modules.module_dynamic.additional.type) {
                  // TODO: 动态中的额外卡片元素，
                  // see: https://github.com/SocialSisterYi/bilibili-API-collect/blob/afc4349247ff7d59ac16dfe6eec8ff2b766a74f0/docs/dynamic/all.md
                  // find: data.items[n].modules.module_dynamic.additional
                  case AdditionalType.RESERVE: {
                    break
                  }
                  case AdditionalType.COMMON:
                  case AdditionalType.GOODS:
                  case AdditionalType.VOTE:
                  case AdditionalType.UGC:
                  case AdditionalType.MATCH:
                  case AdditionalType.UPOWER_LOTTERY:
                  default: {
                    break
                  }
                }
              }

              {
                const summary = dynamicInfo.data.data.item.modules.module_dynamic.major?.opus?.summary
                const firstLine = String(summary?.text || '').split('\n').find(line => line.trim()) || 'B站纯文动态'
                const stat = dynamicInfo.data.data.item.modules.module_stat
                await this.e.reply(await renderBilibiliInfoCard({
                  kicker: 'BILIBILI · DYNAMIC',
                  title: firstLine.trim().slice(0, 60),
                  desc: text,
                  descHtml: true,
                  titleMeta: [
                    dynamicInfo.data.data.item.modules.module_author.pub_time,
                    dynamicInfo.data.data.item.id_str
                  ],
                  stats: [
                    { label: '点赞', value: Common.count(stat.like.count) },
                    { label: '评论', value: Common.count(stat.comment.count) },
                    { label: '转发', value: Common.count(stat.forward.count) }
                  ],
                  author: buildBiliInfoAuthor(userProfileData),
                  qr: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
                  qrLabel: '扫码查看原动态',
                  saveKey: `dynamic-word-${dynamicInfo.data.data.item.id_str}`
                }))
              }
              await replyBilibiliCommentCard(this.e, commentsData, {
                shareUrl: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
                imageLength: dynamicInfo.data.data.item.modules?.module_dynamic?.major?.draw?.items?.length || '动态中没有附带图片'
              })
              break
            }
            /** 转发动态 */
            case DynamicType.FORWARD: {
              const text = replacetext(
                br(dynamicInfo.data.data.item.modules.module_dynamic.desc.text),
                dynamicInfo.data.data.item.modules.module_dynamic.desc.rich_text_nodes
              )
              let data = {}
              switch (dynamicInfo.data.data.item.orig.type) {
                case DynamicType.AV: {
                  data = {
                    username: checkvip(dynamicInfo.data.data.item.orig.modules.module_author),
                    pub_action: dynamicInfo.data.data.item.orig.modules.module_author.pub_action,
                    avatar_url: dynamicInfo.data.data.item.orig.modules.module_author.face,
                    duration_text: dynamicInfo.data.data.item.orig.modules.module_dynamic.major.archive.duration_text,
                    title: dynamicInfo.data.data.item.orig.modules.module_dynamic.major.archive.title,
                    danmaku: dynamicInfo.data.data.item.orig.modules.module_dynamic.major.archive.stat.danmaku,
                    view: dynamicInfo.data.data.item.orig.modules.module_dynamic.major.archive.stat.view,
                    play: dynamicInfo.data.data.item.orig.modules.module_dynamic.major.archive.stat.play,
                    cover: dynamicInfo.data.data.item.orig.modules.module_dynamic.major.archive.cover,
                    create_time: Common.convertTimestampToDateTime(dynamicInfo.data.data.item.orig.modules.module_author.pub_ts),
                    decoration_card: generateDecorationCard(dynamicInfo.data.data.item.orig.modules.module_author.decoration_card),
                    frame: dynamicInfo.data.data.item.orig.modules.module_author.pendant.image
                  }
                  break
                }
                case DynamicType.DRAW: {
                  const summary = dynamicInfo.data.data.item.orig.modules.module_dynamic.major.opus.summary
                  data = {
                    username: checkvip(dynamicInfo.data.data.item.orig.modules.module_author),
                    create_time: Common.convertTimestampToDateTime(dynamicInfo.data.data.item.orig.modules.module_author.pub_ts),
                    avatar_url: dynamicInfo.data.data.item.orig.modules.module_author.face,
                    text: replacetext(br(summary?.text || ''), summary?.rich_text_nodes || []),
                    image_url: cover(dynamicInfo.data.data.item.orig.modules.module_dynamic.major?.opus?.pics ||
                      dynamicInfo.data.data.item.orig.modules.module_dynamic.major?.draw?.items || []),
                    decoration_card: generateDecorationCard(dynamicInfo.data.data.item.orig.modules.module_author.decoration_card),
                    frame: dynamicInfo.data.data.item.orig.modules.module_author.pendant.image
                  }
                  break
                }
                case DynamicType.WORD: {
                  const summary = dynamicInfo.data.data.item.orig.modules.module_dynamic.major.opus.summary
                  data = {
                    username: checkvip(dynamicInfo.data.data.item.orig.modules.module_author),
                    create_time: Common.convertTimestampToDateTime(dynamicInfo.data.data.item.orig.modules.module_author.pub_ts),
                    avatar_url: dynamicInfo.data.data.item.orig.modules.module_author.face,
                    text: replacetext(br(summary?.text || ''), summary?.rich_text_nodes || []),
                    decoration_card: generateDecorationCard(dynamicInfo.data.data.item.orig.modules.module_author.decoration_card),
                    frame: dynamicInfo.data.data.item.orig.modules.module_author.pendant.image
                  }
                  break
                }
                case DynamicType.LIVE_RCMD: {
                  const liveData = JSON.parse(dynamicInfo.data.data.item.orig.modules.module_dynamic.major.live_rcmd.content)
                  data = {
                    username: checkvip(dynamicInfo.data.data.item.orig.modules.module_author),
                    create_time: Common.convertTimestampToDateTime(dynamicInfo.data.data.item.orig.modules.module_author.pub_ts),
                    avatar_url: dynamicInfo.data.data.item.orig.modules.module_author.face,
                    decoration_card: generateDecorationCard(dynamicInfo.data.data.item.orig.modules.module_author.decoration_card),
                    frame: dynamicInfo.data.data.item.orig.modules.module_author.pendant.image,
                    cover: liveData.live_play_info.cover,
                    text_large: liveData.live_play_info.watched_show.text_large,
                    area_name: liveData.live_play_info.area_name,
                    title: liveData.live_play_info.title,
                    online: liveData.live_play_info.online
                  }
                  break
                }
                case DynamicType.FORWARD:
                default: {
                  logger.warn(`UP主：${userProfileData.data.data.card.name}的${logger.green('转发动态')}转发的原动态类型为「${logger.yellow(dynamicInfo.data.item.orig.type)}」暂未支持解析`)
                  break
                }
              }
              {
                const stat = dynamicInfo.data.data.item.modules.module_stat
                const outerFirstLine = String(dynamicInfo.data.data.item.modules.module_dynamic.desc?.text || '')
                  .split('\n').find(line => line.trim()) || ''
                const origType = dynamicInfo.data.data.item.orig?.type || '动态'
                await this.e.reply(await renderBilibiliInfoCard({
                  cover: data.cover || firstBiliImage(data.image_url),
                  kicker: 'BILIBILI · FORWARD',
                  title: data.title || outerFirstLine.trim().slice(0, 60) || 'B站转发动态',
                  desc: [text, data.text].filter(Boolean).join('<br><br>'),
                  descHtml: true,
                  titleMeta: [
                    dynamicInfo.data.data.item.modules.module_author.pub_time,
                    `转发自 ${origType}`,
                    dynamicInfo.data.data.item.id_str
                  ],
                  stats: [
                    { label: '点赞', value: Common.count(stat.like.count) },
                    { label: '评论', value: Common.count(stat.comment.count) },
                    { label: '转发', value: Common.count(stat.forward.count) }
                  ],
                  author: buildBiliInfoAuthor(userProfileData),
                  qr: 'https://t.bilibili.com/' + dynamicInfo.data.data.item.id_str,
                  qrLabel: '扫码查看原动态',
                  saveKey: `dynamic-forward-${dynamicInfo.data.data.item.id_str}`
                }))
              }
              break
            }
            /** 视频动态 */
            case DynamicType.AV: {
              if (dynamicInfo.data.data.item.modules.module_dynamic.major.type === 'MAJOR_TYPE_ARCHIVE') {
                const bvid = dynamicInfo.data.data.item.modules.module_dynamic.major.archive.bvid
                const INFODATA = await getBilibiliData('单个视频作品数据', '', { bvid, typeMode: 'strict' })
                await replyBilibiliCommentCard(this.e, commentsData, {
                  shareUrl: 'https://www.bilibili.com/video/' + bvid,
                  imageLength: dynamicInfo.data.data.item.modules?.module_dynamic?.major?.draw?.items?.length || '动态中没有附带图片'
                })

                const videoStat = INFODATA.data.data.stat || {}
                await this.e.reply(await renderBilibiliInfoCard({
                  cover: INFODATA.data.data.pic,
                  kicker: 'BILIBILI · DYNAMIC',
                  title: INFODATA.data.data.title || 'B站视频动态',
                  desc: formatBilibiliVideoDescText(INFODATA.data.data.desc_v2, INFODATA.data.data.desc || '', { useDarkTheme: Common.useDarkTheme() }),
                  descHtml: true,
                  titleMeta: [
                    Common.convertTimestampToDateTime(INFODATA.data.data.ctime),
                    dynamicInfo.data.data.item.modules.module_dynamic.major.archive.duration_text,
                    bvid
                  ],
                  stats: [
                    { label: '点赞', value: Common.count(videoStat.like) },
                    { label: '投币', value: Common.count(videoStat.coin) },
                    { label: '收藏', value: Common.count(videoStat.favorite) },
                    { label: '播放', value: Common.count(videoStat.view), secondary: true },
                    { label: '评论', value: Common.count(videoStat.reply), secondary: true },
                    { label: '分享', value: Common.count(videoStat.share), secondary: true }
                  ],
                  author: buildBiliInfoAuthor(userProfileData, {
                    name: INFODATA.data.data.owner?.name,
                    avatar: INFODATA.data.data.owner?.face,
                    mid: INFODATA.data.data.owner?.mid
                  }),
                  qr: 'https://www.bilibili.com/video/' + bvid,
                  qrLabel: '扫码查看原视频',
                  saveKey: `dynamic-av-${bvid}`
                }))
              }
              break
            }
            /** 直播动态 */
            case DynamicType.LIVE_RCMD: {
              const dynamicCARD = JSON.parse(dynamicInfo.data.data.item.modules.module_dynamic.major.live_rcmd.content)
              const userINFO = await getBilibiliData('用户主页数据', '', { host_mid: dynamicInfo.data.data.item.modules.module_author.mid, typeMode: 'strict' })
              await this.e.reply(await renderBilibiliInfoCard({
                cover: dynamicCARD.live_play_info.cover,
                kicker: 'BILIBILI · LIVE',
                title: dynamicCARD.live_play_info.title || 'B站直播动态',
                desc: `${dynamicCARD.live_play_info.area_name || '直播'} | 房间号: ${dynamicCARD.live_play_info.room_id || ''}`,
                titleMeta: [
                  Common.convertTimestampToDateTime(dynamicInfo.data.data.item.modules.module_author.pub_ts),
                  dynamicCARD.live_play_info.online != null ? `在线 ${Common.count(dynamicCARD.live_play_info.online)}` : ''
                ],
                stats: [],
                author: buildBiliInfoAuthor(userINFO),
                qr: 'https://live.bilibili.com/' + dynamicCARD.live_play_info.room_id,
                qrLabel: '扫码进入直播间',
                saveKey: `dynamic-live-${dynamicCARD.live_play_info.room_id}`
              }))
              break
            }
            /** 文章/专栏动态 */
            case DynamicType.ARTICLE: {
              const articleIdValue = dynamicInfo.data.data.item.basic?.rid_str ||
                dynamicInfo.data.data.item.basic?.rid?.toString?.() ||
                dynamicInfo.data.data.item.modules?.module_dynamic?.major?.article?.id?.toString?.()
              const articleId = articleIdValue ? String(articleIdValue) : ''

              if (!articleId) {
                markParseFailed(this.e, '专栏动态缺少专栏 ID')
                await this.e.reply('该专栏动态缺少专栏 ID，暂时无法解析')
                break
              }

              const [articleInfoBase, articleInfo] = await Promise.all([
                this.amagi.getBilibiliData('专栏文章基本信息', { id: articleId, typeMode: 'strict' }),
                this.amagi.getBilibiliData('专栏正文内容', { id: articleId, typeMode: 'strict' })
              ])
              const articleData = articleInfoBase.data.data
              const articleContent = articleInfo.data.data
              const stats = articleData.stats || {}
              const shareUrl = articleContent.dyn_id_str
                ? `https://www.bilibili.com/opus/${articleContent.dyn_id_str}`
                : `https://www.bilibili.com/read/cv${articleContent.id || articleId}`
              const categories = Array.isArray(articleData.categories)
                ? articleData.categories.map(item => item?.name || item).filter(Boolean)
                : []
              // 专栏正文保留原版图文排版，图片随正文一起出现在信息图里
              const articleBody = formatBilibiliArticleBody(articleContent, { useDarkTheme: Common.useDarkTheme() })

              await this.e.reply(await renderBilibiliInfoCard({
                cover: articleData.banner_url || articleData.image_urls?.[0] || '',
                kicker: 'BILIBILI · ARTICLE',
                title: articleData.title || dynamicInfo.data.data.item.modules.module_dynamic?.major?.article?.title || 'B站专栏',
                desc: articleBody || articleData.summary || '',
                descHtml: Boolean(articleBody),
                titleMeta: [
                  dynamicInfo.data.data.item.modules.module_author.pub_time ||
                    Common.convertTimestampToDateTime(dynamicInfo.data.data.item.modules.module_author.pub_ts),
                  articleData.words ? `${articleData.words} 字` : '',
                  articleId
                ],
                stats: [
                  { label: '点赞', value: Common.count(stats.like) },
                  { label: '收藏', value: Common.count(stats.favorite) },
                  { label: '评论', value: Common.count(stats.reply) },
                  { label: '播放', value: Common.count(stats.view), secondary: true },
                  { label: '分享', value: Common.count(stats.dynamic || stats.share), secondary: true }
                ],
                author: buildBiliInfoAuthor(userProfileData),
                hashtags: categories,
                qr: shareUrl,
                qrLabel: '扫码查看原专栏',
                article: true,
                saveKey: `dynamic-article-${articleId}`
              }))

              // 信息图之后补发专栏图片
              const articleImages = extractBilibiliArticleImages(articleContent)
              const processedArticleImages = await Promise.all(articleImages.map((url, index) => processImageUrl(url, articleData.title || 'B站专栏图片', index, {
                Referer: 'https://www.bilibili.com/',
                Cookie: Config.cookies.bilibili || ''
              })))
              const imageMessages = processedArticleImages.map(url => segment.image(url))

              if (isImageFileSendMode()) {
                const nameParts = {
                  author: userProfileData?.data?.data?.card?.name || '',
                  description: articleData.title || 'B站专栏',
                  tags: []
                }
                await sendMediaFiles(this.e, processedArticleImages.map((url, index) => ({
                  source: url,
                  baseName: buildMediaName({ ...nameParts, index, total: processedArticleImages.length, style: 'media' }),
                  ext: '.jpg',
                  headers: { Referer: 'https://www.bilibili.com/', Cookie: Config.cookies.bilibili || '' }
                })))
              } else {
                if (imageMessages.length === 1) await this.e.reply(imageMessages[0])
                if (imageMessages.length > 1) {
                  for (const forward of await makeForwardMsgBatched(this.e, imageMessages, '专栏图片')) await this.e.reply(forward)
                }
              }
              break
            }
            default: {
              /** @type {any} */
              const unknownItem = dynamicInfo.data.data.item
              markParseFailed(this.e, `动态类型 ${unknownItem.type} 暂未支持`)
              this.e.reply(`该动态类型「${unknownItem.type}」暂未支持解析`)
              break
            }
          }
          break
        }
        case 'live_room_detail': {
          const liveInfo = await this.amagi.getBilibiliData('直播间信息', { room_id: iddata.room_id, typeMode: 'strict' })
          const roomInitInfo = await this.amagi.getBilibiliData('直播间初始化信息', { room_id: iddata.room_id, typeMode: 'strict' })
          const userProfileData = await this.amagi.getBilibiliData('用户主页数据', { host_mid: roomInitInfo.data.data.uid, typeMode: 'strict' })

          if (roomInitInfo.data.data.live_status === 0) {
            await this.e.reply(`「${userProfileData.data.data.card.name}」\n未开播，正在休息中~`)
            return true
          }
          const img = await Render('bilibili/dynamic/DYNAMIC_TYPE_LIVE_RCMD',
            {
              image_url: [{ image_src: liveInfo.data.data.user_cover }],
              text: br(liveInfo.data.data.title),
              liveinf: br(`${liveInfo.data.data.area_name} | 房间号: ${liveInfo.data.data.room_id}`),
              username: userProfileData.data.data.card.name,
              avatar_url: userProfileData.data.data.card.face,
              frame: userProfileData.data.data.card.pendant.image,
              fans: Common.count(userProfileData.data.data.card.fans),
              create_time: liveInfo.data.data.live_time === '-62170012800' ? '获取失败' : liveInfo.data.data.live_time,
              now_time: Common.getCurrentTime(),
              share_url: 'https://live.bilibili.com/' + liveInfo.data.data.room_id,
              dynamicTYPE: '直播'
            }
          )
          await this.e.reply(img)
          break
        }
        default:
          return true
      }
    } catch (e) {
      logger.warn(`Bilibili解析错误：${e}`)
      return false
    }
  }

  /**
   * 获取B站视频弹幕列表
   * @param {number|string} cid 视频cid
   * @param {number} duration 视频时长，单位秒
   * @returns {Promise<Array<{progress:number, mode:number, fontsize:number, color:number, content:string}>>}
   */
  async fetchVideoDanmakuList(cid, duration) {
    try {
      if (!cid) return []
      const xml = await new Networks({
        url: `https://comment.bilibili.com/${cid}.xml`,
        headers: {
          ...baseHeaders,
          Referer: `https://www.bilibili.com/video/${cid}`,
          Cookie: Config.cookies.bilibili || ''
        }
      }).getData()

      const text = typeof xml === 'string' ? xml : String(xml)
      const list = []
      const regex = /<d\s+p="([^"]+)">([\s\S]*?)<\/d>/g
      let match
      while ((match = regex.exec(text))) {
        const p = match[1].split(',')
        const seconds = Number(p[0] || 0)
        if (duration && seconds > duration) continue
        list.push({
          progress: Math.max(0, seconds * 1000),
          mode: Number(p[1] || 1),
          fontsize: Number(p[2] || 25),
          color: Number(p[3] || 16777215),
          content: match[2]
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
        })
      }
      logger.debug(`[B站] 获取到 ${list.length} 条弹幕`)
      return list
    } catch (error) {
      logger.warn('[B站] 获取弹幕失败，将发送原视频', error)
      return []
    }
  }

  /**
   * 获取视频并处理的方法
   * @param {Object} videoData - 视频数据对象
   * @param {import('@ikenxuan/amagi').BiliBangumiVideoInfo | import('@ikenxuan/amagi').BiliOneWork} [videoData.infoData] - 视频信息数据
   * @param {import('@ikenxuan/amagi').BiliVideoPlayurlIsLogin | import('@ikenxuan/amagi').BiliBiliVideoPlayurlNoLogin | import('@ikenxuan/amagi').BiliBangumiVideoPlayurlIsLogin | import('@ikenxuan/amagi').BiliBangumiVideoPlayurlNoLogin} [videoData.playUrlData] - 播放URL数据
   * @param {Array<any>} [videoData.danmakuList] - 弹幕列表
   * @returns {Promise<void>}
   */
  async getvideo({ infoData, playUrlData, danmakuList = [], shareKey }) {
    /** 获取视频 => FFMPEG合成 */
    // 如果配置了视频优先，则设置为未登录状态
    if (Config.bilibili.videopriority === true) this.islogin = false

    // 根据实际返回的视频流格式选择下载分支：有 dash（视频+音频分隔）走合成下载，否则走单文件直链
    // 注意：不能仅凭 this.islogin 判断，否则有CK时playurl返回dash但videopriority强制走durl分支，会因找不到durl而失败
    const dashStream = getBilibiliDash(playUrlData)
    const hasDashStream = dashStream?.video?.length > 0 && dashStream?.audio?.length > 0

    // 有dash流则走高清（视频+音频合成）
    if (hasDashStream) {
      // 多群/多会话同一视频：优先转发已发送的消息，跳过重复下载+合成+上传
      if (shareKey && await tryForwardVideoMessage(this.e, shareKey)) {
        logger.mark('[B站] 已复用其他会话的视频消息，跳过下载/合成')
        return
      }
      // 获取视频和音频的基础URL和ID
      const isOneVideo = this.Type === 'one_video'
      const videoId = isOneVideo ? infoData && infoData.data.bvid : infoData && infoData.result.season_id
      const seasonId = isOneVideo ? infoData && infoData.data.bvid : infoData && infoData.result.season_id
      const dash = getBilibiliDash(playUrlData)
      // 优先保内容时，将1080P锁定为标准版(80)，避免取到高码率1080P+(112)/1080P60(116)导致文件偏大；
      // 同时按 videoCodec 配置优先过滤目标编码（如 h265 会取到 hev1 码流而非默认的 avc1）
      // 手动指定档位（xk解析档位 选择序号后）：直接按目标 qn 挑选码流，忽略 videopriority 与体积下探
      const selectedVideo = this.tierQn != null && Number.isInteger(this.tierQn) && this.tierQn > 0
        ? (pickBilibiliByQn(dash?.video, this.tierQn, Config.bilibili.videoCodec) || dash?.video?.[0])
        : (Config.bilibili.videopriority === true
          ? pickBilibili1080Plowest(dash?.video, Config.bilibili.videoCodec)
          : (pickBilibiliCodecBest(dash?.video, Config.bilibili.videoCodec) || dash?.video?.[0]))
      const videoUrl = selectedVideo?.base_url
      const audioUrl = dash?.audio?.[0]?.base_url
      if (!videoUrl || !audioUrl) {
        const videoStream = getBilibiliVideoStream(playUrlData)
        if (videoStream?.url) {
          await downloadVideo(this.e, { video_url: videoStream.url, title: { timestampTitle: `tmp_${Date.now()}.mp4`, originTitle: `${this.downloadfilename}.mp4` }, cacheKey: shareKey || `bilibili:${this.downloadfilename || videoStream.url}:${this.tierQn ?? 'auto'}`, nameParts: { ...buildBiliNameParts(infoData, this.downloadfilename), quality: buildBiliQualityLabel(videoStream, this.tierQn) } })
        } else {
          logger.error("无法下载视频,请配置CooKie后重试")
        }
        return
      }

      // 同一内容的视频并发转发到多群时，共享同一次下载+合成（单飞），避免重复下载、重复合成及共享路径并发写。
      // 单飞仅产出最终文件路径并返回给所有群；各群随后对同一文件上传，withVideoUploadLock 按相同文件路径串行，避免缩略图 EBUSY。
      const cacheKeyBatch = `bilibili:merge:${videoUrl}|${audioUrl}`
      const mergedFile = await runSingleFlight(cacheKeyBatch, async () => {
        const [bmp4, bmp3] = await Promise.all([
          downloadFile(videoUrl, {
            title: `Bil_V_${videoId}.mp4`,
            headers: {
              Referer: this.headers.Referer,
              Cookie: this.headers.Cookie || ''
            }
          }),
          downloadFile(audioUrl, {
            title: `Bil_A_${videoId}.mp3`,
            headers: {
              Referer: this.headers.Referer,
              Cookie: this.headers.Cookie || ''
            }
          })
        ])

        if (!bmp4.filepath || !bmp3.filepath) return null

        const resultPath = Common.tempDri.video + `Bil_Result_${seasonId}.mp4`
        const merged = await mergeFile('二合一（视频 + 音频）', {
          path: bmp4.filepath,
          path2: bmp3.filepath,
          resultPath
        })
        await Common.removeFile(bmp4.filepath, true)
        await Common.removeFile(bmp3.filepath, true)

        if (!merged?.status) return null

        let sourcePath = resultPath
        if ((this.forceBurnDanmaku || Config.bilibili.burnDanmaku) && danmakuList.length > 0) {
          const burnPath = Common.tempDri.video + `Bil_Danmaku_${seasonId}_${Date.now()}.mp4`
          const ok = await burnDanmaku('bilibili', resultPath, danmakuList, burnPath, {
            danmakuArea: Config.bilibili.danmakuArea,
            danmakuFontSize: Config.bilibili.danmakuFontSize,
            danmakuOpacity: Config.bilibili.danmakuOpacity
          })
          if (ok) {
            await Common.removeFile(resultPath, true)
            sourcePath = burnPath
          }
        }

        const stats = fs.statSync(sourcePath)
        return {
          filepath: sourcePath,
          totalBytes: Number((stats.size / (1024 * 1024)).toFixed(2))
        }
      })

      if (mergedFile) {
        const quality = buildBiliQualityLabel(selectedVideo, selectedVideo?.id)
        // 根据文件大小选择上传方式；各群基于同一文件路径上传，发送锁会按该路径串行，避免依次生成的缩略图冲突
        if (mergedFile.totalBytes > (Config.upload?.filelimit || 100)) {
          await uploadFile(this.e, { filepath: mergedFile.filepath, totalBytes: mergedFile.totalBytes, originTitle: this.downloadfilename }, '', {
            useGroupFile: true,
            nameParts: { ...buildBiliNameParts(infoData, this.downloadfilename), quality },
            onMessageSent: (id) => shareKey && rememberVideoMessage(shareKey, this.e, id)
          })
        } else {
          await uploadFile(this.e, { filepath: mergedFile.filepath, totalBytes: mergedFile.totalBytes, originTitle: this.downloadfilename }, '', {
            nameParts: { ...buildBiliNameParts(infoData, this.downloadfilename), quality },
            onMessageSent: (id) => shareKey && rememberVideoMessage(shareKey, this.e, id)
          })
        }
      }
    } else {
      /** 没登录（没配置ck）情况下直接发直链，传直链在DownLoadVideo()处理 */
      const durl = getBilibiliDurl(playUrlData)
      const hasValidUrl = durl.length > 0
      if (hasValidUrl) {
        const videoUrl = durl[0].url
        if ((this.forceBurnDanmaku || Config.bilibili.burnDanmaku) && danmakuList.length > 0) {
          const videoFile = await downloadFile(videoUrl, {
            title: `Bil_V_tmp_${Date.now()}.mp4`,
            headers: this.headers
          })
          if (videoFile.filepath) {
            const resultPath = Common.tempDri.video + `Bil_Danmaku_${Date.now()}.mp4`
            const ok = await burnDanmaku('bilibili', videoFile.filepath, danmakuList, resultPath, {
              danmakuArea: Config.bilibili.danmakuArea,
              danmakuFontSize: Config.bilibili.danmakuFontSize,
              danmakuOpacity: Config.bilibili.danmakuOpacity
            })
            await Common.removeFile(videoFile.filepath, true)
            if (ok) {
              const size = await Common.getVideoFileSize(resultPath)
              await uploadFile(this.e, { filepath: resultPath, totalBytes: size, originTitle: this.downloadfilename }, '', {
                nameParts: { ...buildBiliNameParts(infoData, this.downloadfilename), quality: buildBiliQualityLabel(durl[0], this.tierQn) },
                onMessageSent: (id) => shareKey && rememberVideoMessage(shareKey, this.e, id)
              })
              return
            }
          }
        }
        await downloadVideo(this.e, { video_url: videoUrl, title: { timestampTitle: `tmp_${Date.now()}.mp4`, originTitle: `${this.downloadfilename}.mp4` }, cacheKey: shareKey || `bilibili:${this.downloadfilename || videoUrl}:${this.tierQn ?? 'auto'}`, nameParts: { ...buildBiliNameParts(infoData, this.downloadfilename), quality: buildBiliQualityLabel(durl[0], this.tierQn) } })
      } else {
        logger.error("无法下载视频,请配置CooKie后重试")
      }
    }
  }

  /**
   * 格式化视频统计信息为三行，每行两个数据项，并保持对齐
   * @param {number} view - 播放量
   * @param {number} danmaku - 弹幕数
   * @param {number} like - 点赞数
   * @param {number} coin - 投币数
   * @param {number} share - 转发数
   * @param {number} favorite - 收藏数
   * @returns {string} 格式化后的统计信息字符串
   */
  formatVideoStats(view, danmaku, like, coin, share, favorite) {
    // 计算每个数据项的文本
    const viewText = `📊 播放量: ${Common.count(view)}`
    const danmakuText = `💬 弹幕: ${Common.count(danmaku)}`
    const likeText = `👍 点赞: ${Common.count(like)}`
    const coinText = `🪙 投币: ${Common.count(coin)}`
    const shareText = `🔄 转发: ${Common.count(share)}`
    const favoriteText = `⭐ 收藏: ${Common.count(favorite)}`

    // 找出第一列中最长的项的长度
    const firstColItems = [viewText, likeText, shareText]
    const maxFirstColLength = Math.max(...firstColItems.map(item => this.getStringDisplayWidth(item)))

    // 构建三行文本，确保第二列对齐
    const line1 = this.alignTwoColumns(viewText, danmakuText, maxFirstColLength)
    const line2 = this.alignTwoColumns(likeText, coinText, maxFirstColLength)
    const line3 = this.alignTwoColumns(shareText, favoriteText, maxFirstColLength)

    return `${line1}\n${line2}\n${line3}`
  }

  /**
   * 对齐两列文本
   * @param {string} col1 - 第一列文本
   * @param {string} col2 - 第二列文本
   * @param {number} targetLength - 目标长度
   * @returns {string} 对齐后的文本
   */
  alignTwoColumns(col1, col2, targetLength) {
    // 计算需要添加的空格数量
    const col1Width = this.getStringDisplayWidth(col1)
    const spacesNeeded = targetLength - col1Width + 5 // 5是两列之间的固定间距

    // 添加空格使两列对齐
    return col1 + ' '.repeat(spacesNeeded) + col2
  }

  /**
   * 获取字符串在显示时的实际宽度
   * 考虑到不同字符的显示宽度不同（如中文、emoji等）
   * @param {string} str - 要计算宽度的字符串
   * @returns {number} 字符串的显示宽度
   */
  getStringDisplayWidth(str) {
    let width = 0
    for (let i = 0; i < str.length; i++) {
      const code = str.codePointAt(i)
      if (!code) continue

      // 处理emoji和特殊Unicode字符
      if (code > 0xFFFF) {
        width += 2 // emoji通常占用2个字符宽度
        i++ // 跳过代理对的后半部分
      } else if ( // 处理中文字符和其他全角字符
        (code >= 0x3000 && code <= 0x9FFF) || // 中文字符范围
        (code >= 0xFF00 && code <= 0xFFEF) || // 全角ASCII、全角标点
        code === 0x2026 || // 省略号
        code === 0x2014 || // 破折号
        (code >= 0x2E80 && code <= 0x2EFF) || // CJK部首补充
        (code >= 0x3000 && code <= 0x303F) || // CJK符号和标点
        (code >= 0x31C0 && code <= 0x31EF) || // CJK笔画
        (code >= 0x3200 && code <= 0x32FF) || // 封闭式CJK字母和月份
        (code >= 0x3300 && code <= 0x33FF) || // CJK兼容
        (code >= 0xAC00 && code <= 0xD7AF) || // 朝鲜文音节
        (code >= 0xF900 && code <= 0xFAFF) || // CJK兼容表意文字
        (code >= 0xFE30 && code <= 0xFE4F)    // CJK兼容形式
      ) {
        width += 2
      } else if (code === 0x200D || (code >= 0xFE00 && code <= 0xFE0F) || (code >= 0x1F3FB && code <= 0x1F3FF)) { // emoji修饰符和连接符
        width += 0 // 这些字符不增加宽度，它们是修饰符
      } else { // 普通ASCII字符
        width += 1
      }
    }
    return width
  }

}

/**
 * 替换文本中的特殊标记为对应的HTML元素
 * @param {string} text - 原始文本内容
 * @param {any[]} rich_text_nodes - 富文本节点数组
 * @returns {string} - 替换后的文本内容
 */
export function replacetext(text, rich_text_nodes) {
  return formatBilibiliDynamicText(text, rich_text_nodes, { useDarkTheme: Common.useDarkTheme() })
}

/**
 * 拼接B站动态卡片的html字符串
 * @param {string[]} colors 颜色数组
 * @param {string} text 卡片的文字
 * @returns {string} 拼接好的html字符串
 */
export const generateGradientStyle = (colors, text) => {
  if (!colors) return ''
  const gradientString = colors.map((color) => {
    return `${color}`
  }).join(', ')

  // 返回完整的CSS样式字符串
  return `<span style="font-family: bilifont; color: transparent; background-clip: text; margin: 0 200px 0 0; font-size: 43px; background-image: linear-gradient(135deg, ${gradientString} 0%, ${gradientString} 100%); ">${text}</span>`
}

/**
 * 生成图片数组
 * @param { { img_src: string }[] } pic 一个包含图片源字符串的数组
 * @returns {Object[]} imgArray - 包含图片源地址的对象数组。
 */
export const cover = (pic) => {
  // 初始化一个空数组来存放图片对象
  const imgArray = []
  // 遍历dycrad.item.pictures数组，将每个图片的img_src存入对象，并将该对象加入imgArray
  for (const i of pic) {
    const obj = {
      image_src: i.img_src || i.src || i.url
    }
    imgArray.push(obj)
  }
  // 返回包含所有图片对象的数组
  return imgArray
}

/**
 * 生成装饰卡片的HTML字符串
 * @param {*} decorate 装饰对象，包含卡片的URL和颜色信息
 * @returns 返回装饰卡片的HTML字符串或空div字符串
 */
export const generateDecorationCard = (decorate) => {
  return decorate
    ? `<div style="display: flex; width: 500px; height: 150px; background-position: center; background-attachment: fixed; background-repeat: no-repeat; background-size: contain; align-items: center; justify-content: flex-end; background-image: url('${decorate.card_url}')">${generateGradientStyle(decorate.fan?.color_format?.colors, decorate.fan.num_str || decorate.fan.num_desc)}</div>`
    : '<div></div>'
}

/**
 * 检查用户是否为VIP会员并返回相应样式的HTML标签
 * @param {*} member - 用户对象，包含用户信息和VIP状态
 * @returns {string} 返回一个带有样式的HTML span标签，显示用户名
 */
function checkvip(member) {
  return member.vip.status === 1
    ? `<span style="color: ${member.vip.nickname_color || '#FB7299'}; font-weight: 700;">${member.name}</span>`
    : `<span style="color: ${Common.useDarkTheme() ? '#e9e9e9' : '#313131'}; font-weight: 700;">${member.name}</span>`
}

/**
 * 将文本中的换行符转换为HTML换行标签<br>
 * @param {string} data - 需要处理的文本数据
 * @returns {string} 处理后的文本，其中换行符被替换为<br>标签
 */
function br(data) {
  return (data = data.replace(/\n/g, '<br>'))  // 使用正则表达式将所有换行符\n替换为<br>标签
}

/** @type {Record<number, string>} */
const qnd = {
  6: '极速 240P',
  16: '流畅 360P',
  32: '清晰480P',
  64: '高清720P',
  74: '高帧率 720P60',
  80: '高清 1080P',
  112: '高码率 1080P+',
  116: '高帧率 1080P60',
  120: '超清 4K',
  125: '真彩色 HDR ',
  126: '杜比视界',
  127: '超高清 8K'
}

/** 信息卡 HDR 标识：B站 qn 126 为杜比视界，125 为真彩色 HDR */
const biliHdrLabel = (qn) => {
  const id = Number(qn)
  if (id === 126) return '杜比视界'
  if (id === 125) return 'HDR'
  return ''
}

/** qn → 分辨率标识（码流缺宽高时兜底） */
const biliQnResolution = (qn) => {
  const id = Number(qn) || 0
  if (id >= 120) return '4K'
  if (id >= 80) return '1080p'
  if (id >= 64) return '720p'
  if (id === 32) return '480p'
  if (id === 16) return '360p'
  return ''
}

/** 当前下载码流的清晰度标注，用于文件名末尾（如 1080p / 4K HDR） */
const buildBiliQualityLabel = (stream, qn) => {
  const id = Number(qn ?? stream?.id) || 0
  // 文件名不区分杜比视界与普通 HDR，统一标注 HDR
  const hdr = biliHdrLabel(id) ? 'HDR' : ''
  const width = Number(stream?.width) || 0
  const height = Number(stream?.height) || 0
  if (width || height) return buildQualityLabel({ width, height, hdr })
  const resolution = biliQnResolution(id)
  return `${resolution}${resolution && hdr ? ' ' : ''}${hdr}`
}

/**
 * 从播放流响应中提取全部可选的清晰度档位。
 * 登录态/游客态响应结构不同（dash.video 逐条码流 vs durl+accept_description），统一归约为 {qn, label} 列表。
 * @param {*} playUrlData - 播放流响应
 * @returns {{qn: number, label: string, height: number, baseUrl: string, sizeBytes: number}[]}
 */
const buildBilibiliTierList = (playUrlData) => {
  const payload = getBilibiliPayload(playUrlData)
  const tiers = []
  const seenQn = new Set()

  // 优先从 DASH 码流列表提取（含登录态多编码，qn 由 id 标识）
  const dashVideo = payload?.dash?.video || []
  for (const item of dashVideo) {
    const qn = Number(item?.id)
    if (!Number.isInteger(qn) || qn <= 0 || seenQn.has(qn)) continue
    seenQn.add(qn)
    tiers.push({
      qn,
      label: qnd[qn] || `清晰度${qn}`,
      height: item?.height || 0,
      baseUrl: item?.base_url || item?.baseUrl || '',
      sizeBytes: Number(item?.size) > 0 ? Number(item.size) : 0
    })
  }

  // 无 DASH（游客态 durl）时，用 accept_quality + accept_description 配对
  if (tiers.length === 0) {
    const qualityList = payload?.accept_quality || payload?.quality || []
    const descList = payload?.accept_description || []
    qualityList.forEach((rawQn, i) => {
      const qn = Number(rawQn)
      if (!Number.isInteger(qn) || qn <= 0 || seenQn.has(qn)) return
      seenQn.add(qn)
      tiers.push({
        qn,
        label: descList[i] || qnd[qn] || `清晰度${qn}`,
        height: 0,
        baseUrl: '',
        sizeBytes: 0
      })
    })
  }

  // 按 qn 升序展示（低→高）
  return tiers.sort((a, b) => a.qn - b.qn)
}

/**
 * 档位列表里的体积展示：优先用内联 size（字节），缺失时 HEAD 实测该档视频+音频总大小。
 * 都拿不到时返回空串，调用方据此不显示——避免用「360P」这类分辨率信息重复占位。
 * @param {{qn?: number, baseUrl?: string, sizeBytes?: number}} tier - 档位
 * @param {string} audioUrl - 音频流URL（各档共用）
 * @param {string} bvid - 视频BV号
 * @returns {Promise<{mb: string, bytes: number}>} 体积（MB 文本 + 字节数），取不到时为空
 */
const resolveBilibiliTierSize = async (tier, audioUrl, bvid) => {
  if (tier?.sizeBytes > 0) {
    return { mb: (tier.sizeBytes / (1024 * 1024)).toFixed(2), bytes: tier.sizeBytes }
  }
  if (!tier?.baseUrl) return { mb: '', bytes: 0 }
  try {
    const size = Number(await getvideosize(tier.baseUrl, audioUrl, bvid))
    return size > 0 ? { mb: String(size), bytes: Math.round(size * 1024 * 1024) } : { mb: '', bytes: 0 }
  } catch (error) {
    logger.debug(`[B站] 档位体积获取失败(qn=${tier?.qn}): ${error?.message || error}`)
    return { mb: '', bytes: 0 }
  }
}

/**
 * 在码流列表中按 qn 选定对应档位（tierQn）。
 * 找不到精确 qn 时取最接近且更高的档；无更高档则取最高。
 * @param {Array<{id?: number}>} videoList - DASH码流列表
 * @param {number} tierQn - 目标 qn
 * @param {string} [codec] - 目标编码，优先在匹配编码内挑选
 * @returns {{id?: number}|undefined}
 */
const pickBilibiliByQn = (videoList = [], tierQn, codec) => {
  if (!Array.isArray(videoList) || videoList.length === 0) return undefined
  const codecFilter = { h264: ['avc1', 'avc'], h265: ['hev1', 'hevc', 'hvc1', 'hvc'], av1: ['av01'] }
  const wanted = codecFilter[codec]
  let pool = videoList
  if (wanted?.length) {
    const matched = videoList.filter(v => {
      const c = String(v?.codecs || '').toLowerCase()
      return wanted.some(prefix => c.startsWith(prefix))
    })
    if (matched.length > 0) pool = matched
  }
  const withQn = pool.filter(v => typeof v?.id === 'number')
  if (withQn.length === 0) return pool[0]
  const exact = withQn.find(v => v.id === tierQn)
  if (exact) return exact
  const higher = withQn.filter(v => v.id > tierQn).sort((a, b) => a.id - b.id)
  if (higher.length > 0) return higher[0]
  return withQn.reduce((max, v) => (v.id > max.id ? v : max))
}

/**
 * 根据动态类型映射到对应的数字ID
 * @param {*} type - 动态类型字符串
 * @returns {number} 对应的数字ID
 */
function mapping_table(type) {
  /** @type {Record<string, string[]>} */
  const typeMap = {
    1: ['DYNAMIC_TYPE_AV', 'DYNAMIC_TYPE_PGC', 'DYNAMIC_TYPE_UGC_SEASON'],
    11: ['DYNAMIC_TYPE_DRAW'],
    12: ['DYNAMIC_TYPE_ARTICLE'],
    17: ['DYNAMIC_TYPE_LIVE_RCMD', 'DYNAMIC_TYPE_FORWARD', 'DYNAMIC_TYPE_WORD', 'DYNAMIC_TYPE_COMMON_SQUARE'],
    19: ['DYNAMIC_TYPE_MEDIALIST']
  }
  for (const key in typeMap) {
    if (typeMap[key] && typeMap[key].includes(type)) {
      return parseInt(key, 10)
    }
  }
  return 1
}

/**
 * @param {import ('@ikenxuan/amagi').BiliDynamicInfo<DynamicType>} dynamicINFO 
 * @returns 
 */
const oid = (dynamicINFO) => {
  switch (dynamicINFO.data.item.type) {
    case 'DYNAMIC_TYPE_WORD':
    case 'DYNAMIC_TYPE_FORWARD': {
      return dynamicINFO.data.item.id_str
    }
    default: {
      return dynamicINFO.data.item.basic?.comment_id_str ||
        dynamicINFO.data.item.basic?.rid_str ||
        dynamicINFO.data.item.id_str
    }
  }
}

/**
 * 检出符合大小的视频流信息对象
 * @param {Object} qualityOptions - 视频质量选项
 * @param {number} [qualityOptions.qn] - qn值，视频清晰度标识
 * @param {number} [qualityOptions.maxAutoVideoSize] - 可接受的最大视频文件大小，单位：MB
 * @param {string} qualityOptions.bvid - 视频BV号
 * @param {string[]} qualityOptions.accept_description - 视频流清晰度列表
 * @param {videoDownloadUrlList} videoList - 包含所有清晰度的视频流信息对象
 * @param {string} audioUrl - 音频流地址
 * @returns {Promise<{ accept_description: string[]; videoList: videoDownloadUrlList; selectedQuality: string; allExceed?: boolean; volAdjusted?: boolean; volSetSizeMb?: number }>} 包含处理后的视频列表和清晰度描述的对象
 * @property {string[]} returns.accept_description - 处理后的清晰度描述列表
 * @property {Object[]} returns.videoList - 处理后的视频流信息对象列表
 * @property {string} returns.selectedQuality - 选中的视频画质值
 * @property {boolean} returns.allExceed - 所有清晰度是否均超过体积上限
 * @property {boolean} returns.volAdjusted - 体积上限下探是否已自动下调档位
 * @property {number} returns.volSetSizeMb - 设定档位的体积（MB）
 */
/**
 * 根据码流带宽与视频时长估算体积（MB）。
 * B站 dash 返回的 bandwidth 单位为 bit/s，估算值用于接口未给出体积或探测失败时兜底。
 * @param {{ bandwidth?: number }} video 视频码流
 * @param {number} duration 时长（秒）
 * @param {number} [audioBandwidth] 音频码率（bit/s）
 * @returns {number}
 */
const estimateStreamMb = (video, duration, audioBandwidth = 0) => {
  const bandwidth = Number(video?.bandwidth) || 0
  const seconds = Number(duration) || 0
  if (bandwidth <= 0 || seconds <= 0) return 0
  const totalBits = (bandwidth + (Number(audioBandwidth) || 0)) * seconds
  return Number((totalBits / 8 / (1024 * 1024)).toFixed(2))
}

export const bilibiliProcessVideos = async (qualityOptions, videoList, audioUrl) => {
  // 如果不是自动选择模式，直接根据配置的清晰度选择视频
  if (qualityOptions.qn !== 0 && Config.bilibili.videoQuality !== 0) {
    /** @type {number} */
    const targetQuality = qualityOptions.qn || Config.bilibili.videoQuality || 80

    // 尝试找到完全匹配的清晰度
    let matchedVideo = videoList.find(video => video?.id === targetQuality)

    // 如果没有完全匹配的清晰度，找最接近的
    if (!matchedVideo) {
      // 按照清晰度ID排序
      const sortedVideos = [...videoList].sort((a, b) => a.id - b.id)

      // 找到小于目标清晰度的最大值
      const lowerVideos = sortedVideos.filter(video => video.id < targetQuality)
      const higherVideos = sortedVideos.filter(video => video.id > targetQuality)

      if (lowerVideos.length > 0) {
        // 有小于目标清晰度的，取最大的
        matchedVideo = lowerVideos[lowerVideos.length - 1]
      } else if (higherVideos.length > 0) {
        // 没有小于目标清晰度的，取最小的
        matchedVideo = higherVideos[0]
      } else {
        // 如果都没有，取第一个（应该不会发生）
        matchedVideo = sortedVideos[0]
      }
    }

    // 体积上限下探：仅「发送上限」开启时对指定画质做下探；关闭后按所选画质直接下载
    let volAdjusted = false
    let volSetSizeMb = 0
    if (matchedVideo && videoList.length > 1 && Config.bilibili.limitVideoSize !== false) {
      const vpLimit = qualityOptions?.maxAutoVideoSize || getAutoSizeLimitMb('bilibili', 100)
      const vpLimitBytes = vpLimit * 1024 * 1024
      try {
        const matchSize = await getvideosize(matchedVideo.base_url, audioUrl, qualityOptions.bvid)
        const matchMeasured = parseFloat(matchSize) || 0
        // 探测无数据时用码率 × 时长估算，避免把超限档位当成「0MB」直接下载
        const matchMb = matchMeasured > 0
          ? matchMeasured
          : estimateStreamMb(matchedVideo, qualityOptions.duration, qualityOptions.audioBandwidth)
        const matchBytes = matchMb * 1024 * 1024
        if (matchMb > 0 && matchBytes > vpLimitBytes) {
          volSetSizeMb = matchMb
          // 取所有体积不超过限制的码流中 id 最高的一档；全部超限时取 id 最低的一档兜底
          const sizes = await Promise.all(videoList.map(async (video) => {
            const size = await getvideosize(video.base_url, audioUrl, qualityOptions.bvid).catch(() => '0')
            const measured = parseFloat(size) || 0
            return measured > 0
              ? measured
              : estimateStreamMb(video, qualityOptions.duration, qualityOptions.audioBandwidth)
          }))
          const candidates = videoList.map((video, index) => ({ video, size: sizes[index] }))
          const fit = candidates.filter(c => c.size > 0 && c.size <= vpLimit)
          const pool = fit.length ? fit : candidates
          const pick = fit.length
            ? pool.reduce((a, b) => (b.video.id > a.video.id ? b : a))
            : pool.reduce((a, b) => (b.video.id < a.video.id ? b : a))
          matchedVideo = pick.video
          volAdjusted = true
        }
      } catch (error) {
        logger.warn(`[B站] 体积上限下探档位失败，保持原档位: ${error?.message || error}`)
      }
    }

    // 更新视频列表和清晰度描述
    /** @type {string} */
    const matchedQuality = (matchedVideo?.id && qnd[matchedVideo?.id]) || qualityOptions.accept_description[0] || '未知'
    qualityOptions.accept_description = [matchedQuality]
    videoList = matchedVideo ? [matchedVideo] : []

    return {
      accept_description: qualityOptions.accept_description,
      videoList,
      selectedQuality: matchedQuality,
      allExceed: false,
      volAdjusted: volAdjusted || false,
      volSetSizeMb: volSetSizeMb || 0
    }
  }

  // 自动选择逻辑（videoQuality === 0）
  /** @type {Record<number, string>} */
  const results = {}
  logger.info('开始获取视频大小...')

  // 各档位体积互不依赖，并行探测，避免多档位串行 HEAD 拉长解析耗时
  await Promise.all(videoList.map(async (video) => {
    const estimateMb = estimateStreamMb(video, qualityOptions.duration, qualityOptions.audioBandwidth)
    try {
      const size = await getvideosize(video.base_url, audioUrl, qualityOptions.bvid)
      const measured = parseFloat(size) || 0
      if (measured > 0) {
        results[video.id] = size
        logger.info(`视频ID ${video.id} (${qnd[video.id]}) 大小: ${size}`)
      } else if (estimateMb > 0) {
        results[video.id] = estimateMb.toFixed(2)
        logger.info(`视频ID ${video.id} (${qnd[video.id]}) 体积无数据，按码率估算: ${estimateMb}MB`)
      } else {
        results[video.id] = '999999MB'
      }
    } catch (error) {
      if (estimateMb > 0) {
        results[video.id] = estimateMb.toFixed(2)
        logger.warn(`视频ID ${video.id} 体积探测失败，按码率估算 ${estimateMb}MB: ${error?.message || error}`)
      } else {
        logger.error(`获取视频ID ${video.id} 大小时出错:`, error)
        // 无任何数据可用，设置大值确保不会被选中
        results[video.id] = '999999MB'
      }
    }
  }))

  logger.info('所有视频大小结果:', results)

  // 将结果对象的值转换为数字，并找到最接近但不超过 qualityOptions.maxAutoVideoSize 或 Config.bilibili.maxAutoVideoSize 的值
  // 关闭「发送上限」时仍按该上限向下选择档位，只是超限时不再拦截发送
  const limitMb = Number(qualityOptions?.maxAutoVideoSize || getAutoSizeLimitMb('bilibili', 100))
  const maxSize = limitMb > 0 ? limitMb : Infinity
  logger.info('最大允许大小:', maxSize, 'MB')

  /** @type {number | null} */
  let closestId = null
  let smallestDifference = Infinity
  /** @type {number | null} */
  let largestUnderLimit = null // 新增：记录小于限制的最大视频ID
  /** @type {boolean} */
  let allExceed = false // 所有清晰度均超过体积上限

  Object.entries(results).forEach(([id, sizeStr]) => {
    /** @type {number} */
    const idNum = Number(id)
    /** @type {string} */
    const sizeStrVal = sizeStr
    /** @type {number} */
    const size = parseFloat(sizeStrVal.replace('MB', ''))
    logger.info(`检查视频ID ${idNum} (${qnd[idNum]}), 大小: ${size}MB`)

    // 体积探测失败（0）不参与选档，避免被当成「0MB」选中最高画质
    if (size > 0 && size <= maxSize) {
      // 记录小于限制的最大视频ID
      if (largestUnderLimit === null) {
        // 第一次找到符合条件的视频，直接记录
        largestUnderLimit = Number(idNum)
      } else {
        // 已经有记录，比较大小
        /** @type {number} */
        const currentSize = parseFloat(results[largestUnderLimit]?.replace('MB', '') || '0')
        if (size > currentSize) {
          largestUnderLimit = Number(idNum)
        }
      }

      // 计算与最大限制的差值
      const difference = maxSize - size
      if (difference < smallestDifference) {
        smallestDifference = difference
        closestId = Number(idNum)
      }
    }
  })


  // 如果没有找到最接近的，但有小于限制的视频，选择最大的那个
  if (closestId === null && largestUnderLimit !== null) {
    closestId = largestUnderLimit
  }

  // HDR优先：HDR(125)体积通常比4K(120)更小但观感更优，只要HDR体积在限制内则优先选中
  const hdrSizeStr = results[125]
  if (hdrSizeStr !== undefined) {
    const hdrSize = parseFloat(String(hdrSizeStr).replace('MB', '') || '0')
    if (hdrSize > 0 && hdrSize <= maxSize) {
      logger.info(`HDR档(id=125)体积 ${hdrSize}MB <= ${maxSize}MB，优先选中HDR`)
      closestId = 125
    }
  }

  logger.info('选中的视频ID:', closestId)

  /** @type {string} */
  let selectedQuality = '' // 添加选中的画质值变量

  if (closestId !== null) {
    // 找到最接近但不超过文件大小限制的视频清晰度
    /** @type {string} */
    const closestQuality = qnd[Number(closestId)] || '未知'
    // 更新 OBJECT.DATA.data.accept_description
    qualityOptions.accept_description = qualityOptions.accept_description.filter(desc => desc === closestQuality)
    if (qualityOptions.accept_description.length === 0) {
      qualityOptions.accept_description = [closestQuality]
    }
    // 找到对应的视频对象
    const video = videoList.find(video => video.id === Number(closestId))
    if (video) {
      // 更新 OBJECT.DATA.data.dash.video 数组
      videoList = [video]
    }
    selectedQuality = closestQuality // 设置选中的画质值
  } else {
    // 所有清晰度均超过体积上限：标记 allExceed，仍保留最低画质供兜底，由下载层拦截
    allExceed = true
    // 兜底取 id 最小的码流（不依赖接口返回顺序）
    const lowestVideo = [...videoList].sort((a, b) => Number(a.id) - Number(b.id))[0]
    if (lowestVideo) {
      videoList = [lowestVideo]
    }
    // 更新 OBJECT.DATA.data.accept_description 为最低画质的描述
    const lastDescription = [...qualityOptions.accept_description].pop()
    if (lastDescription) {
      qualityOptions.accept_description = [lastDescription]
      selectedQuality = lastDescription // 设置选中的画质值
    }
  }

  logger.warn('最终选中的画质:', selectedQuality)
  return {
    accept_description: qualityOptions.accept_description,
    videoList,
    selectedQuality, // 添加选中的画质值到返回对象
    allExceed: allExceed || false,
    volAdjusted: false,
    volSetSizeMb: 0
  }
}

/**
 * [bilibili] 获取视频和音频的总大小
 * @param {string} videourl - 视频流URL
 * @param {string} audiourl - 音频流URL
 * @param {string} bvid - 视频BV号
 * @returns  返回视频和音频总大小(MB),保留2位小数
 */
export const getvideosize = async (videourl, audiourl, bvid) => {
  const headers = {
    ...baseHeaders,
    Referer: `https://api.bilibili.com/video/${bvid}`,
    Cookie: Config.cookies.bilibili
  }
  const videoheaders = await new Networks({ url: videourl, headers }).getHeaders()
  // 无音频流（单文件直链）时不再空 URL 请求
  const audioheaders = audiourl ? await new Networks({ url: audiourl, headers }).getHeaders() : {}
  // 部分 CDN 忽略 Range 返回 200（只有 content-length），需要兜底，否则体积会算成 0
  const readBytes = (h) => {
    const rangeSize = h?.['content-range']?.match(/\/(\d+)/)?.[1]
    if (rangeSize) return parseInt(rangeSize, 10)
    const length = parseInt(h?.['content-length'] || '0', 10)
    return Number.isFinite(length) && length > 0 ? length : 0
  }

  const videoSize = readBytes(videoheaders)
  const audioSize = readBytes(audioheaders)

  const videoSizeInMB = (videoSize / (1024 * 1024)).toFixed(2)
  const audioSizeInMB = (audioSize / (1024 * 1024)).toFixed(2)

  const totalSizeInMB = parseFloat(videoSizeInMB) + parseFloat(audioSizeInMB)
  return totalSizeInMB.toFixed(2)
}

/**
 * [bilibili] 按各平台通用 videoCodec 规则，在 DASH 码流中优先取用户所选编码下的 1080P 最低档（标准版80）
 * 编码过滤：avc1/avc/h264 → h264；hev1/hevc/h265 → h265；av01 → av1。
 * 规则：先按配置编码过滤可用码流（无该编码时保留全部），再取 id<=80 中的最高档；
 * 若过滤后全部高于80（如仅1080P+/1080P60），则取 id 最小的档，尽量控制体积。
 * @param {Array<{id?: number, codecs?: string}>} [videoList] - DASH视频码流列表
 * @param {('h264'|'h265'|'av1'|'auto')} [codec='auto'] - 目标编码，默认 auto 不过滤
 * @returns {{base_url?: string, id?: number}|undefined} 选中的码流
 */
/**
 * 按配置编码过滤并返回该编码下的第一个码流，与「优先保内容」开关解耦。
 * 用于 videopriority 关闭时也让 videoCodec 配置生效；匹配不到目标编码时
 * 返回 undefined，由调用方回退到默认码流。
 * @param {Array<{id?: number, codecs?: string}>} [videoList] - DASH视频码流列表
 * @param {('h264'|'h265'|'av1'|'auto')} [codec] - 目标编码
 * @returns {{base_url?: string, id?: number}|undefined}
 */
export const pickBilibiliCodecBest = (videoList = [], codec) => {
  if (!Array.isArray(videoList) || videoList.length === 0) return undefined
  const codecFilter = { h264: ['avc1', 'avc'], h265: ['hev1', 'hevc', 'hvc1', 'hvc'], av1: ['av01'] }
  const wanted = codecFilter[codec]
  if (!wanted?.length) return undefined
  const matched = videoList.filter(v => {
    const c = String(v?.codecs || '').toLowerCase()
    return wanted.some(prefix => c.startsWith(prefix))
  })
  if (matched.length === 0) return undefined
  const withId = matched.filter(v => typeof v?.id === 'number')
  if (withId.length === 0) return matched[0]
  return withId.reduce((max, v) => (v.id > max.id ? v : max))
}

export const pickBilibili1080Plowest = (videoList = [], codec = 'auto') => {
  if (!Array.isArray(videoList) || videoList.length === 0) return undefined

  // 按配置编码过滤（仅在明确指定编码时生效）
  const codecFilter = { h264: ['avc1', 'avc'], h265: ['hev1', 'hevc', 'hvc1', 'hvc'], av1: ['av01'] }
  const wanted = codecFilter[codec]
  let pool = videoList
  if (wanted?.length) {
    const matched = videoList.filter(v => {
      const c = String(v?.codecs || '').toLowerCase()
      return wanted.some(prefix => c.startsWith(prefix))
    })
    if (matched.length > 0) pool = matched
  }

  const withId = pool.filter(v => typeof v?.id === 'number')
  if (withId.length === 0) return pool[0]

  // 优先：id<=80 的档位中取最高的
  const underOrEqual = withId.filter(v => v.id <= 80)
  if (underOrEqual.length > 0) {
    return underOrEqual.reduce((max, v) => (v.id > max.id ? v : max))
  }

  // 全部高于80：取 id 最低的档，尽量控制体积
  return withId.reduce((min, v) => (v.id < min.id ? v : min))
}
