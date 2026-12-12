import { baseHeaders } from '../../utils/index.js'

/**
 * @typedef {object} DouyinDataTypes
 * @property {'one_work'} one_work - 单个视频
 * @property {'work_comments'} work_comments
 * @property {'user_mix_videos'} user_mix_videos
 * @property {'user_dynamic'} user_dynamic
 * @property {'user_profile'} user_profile
 * @property {'live_room_detail'} live_room_detail
 * @property {'liveroom_def'} liveroom_def
 * @property {'emoji_list'} emoji_list
 * @property {'music_work'} music_work
 * @property {'suggest_words'} suggest_words
 * @property {'search_info'} search_info
 * @property {'undefined'} undefined
 */

/**
 * @typedef {Object.<string, any>} DouyinIdData
 * @property {DouyinDataTypes[keyof DouyinDataTypes]} type
 * @property {boolean} [is_mp4] - 该作品是否为视频
 */

/**
 * 解析抖音分享链接，返回作品ID对象
 * @param {string} url 分享链接
 * @param {boolean} [log=true] 是否记录日志
 * @returns {Promise<DouyinIdData>} 成功返回作品信息对象，失败返回true（已回复错误）或空对象
 */
/**
 * 解析抖音短链：只读 302 响应的 Location 头，逐跳跟随，不下载落地页内容。
 * 原实现走 getLongLink 会完整拉取跳转后的分享页（实测约 500ms），
 * 这里仅取跳转地址（实测约 100ms），首次解析启动快约 400ms。
 * @param {string} url 短链
 * @param {number} [maxHops] 最多跟随跳数
 * @returns {Promise<string>} 长链接；解析失败时返回原链接
 */
const resolveShortLink = async (url, maxHops = 3) => {
  let current = url
  for (let hop = 0; hop < maxHops; hop++) {
    // 短链跳转偶发瞬时 DNS 失败（ENOTFOUND/EAI_AGAIN），重试一次再放弃
    let location = ''
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(current, {
          method: 'GET',
          redirect: 'manual',
          headers: baseHeaders,
          signal: AbortSignal.timeout(5000)
        })
        location = res.headers.get('location') || ''
        break
      } catch {
        if (attempt === 1) return current
      }
    }
    if (!location) return current
    try {
      current = new URL(location, current).href
    } catch {
      return current
    }
    // 已经不在短链域名上，说明拿到了最终地址
    if (!/v\.(?:douyin|iesdouyin)\.com/i.test(current)) break
  }
  return current
}

export const getDouyinID = async (url, log = true) => {
  /** @type {DouyinIdData} */
  let result = { type: 'undefined' }
  let longLink = url
  try {
    // 仅短链（v.douyin.com / v.iesdouyin.com）需要解析长链接；
    // 完整链接（www.douyin.com/video/*、live/*、modal_id=* 等）直接进入 URL 匹配，避免冗余整页请求拖慢解析启动
    if (/v\.(?:douyin|iesdouyin)\.com/i.test(url)) {
      longLink = await resolveShortLink(url)

      // 处理获取长链接失败的情况
      if (!longLink || longLink === '') {
        logger.error('获取抖音长链接失败，请稍后再试')
        return { type: 'undefined' }
      }

      if (longLink === url) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 5000)
        try {
          const response = await fetch(longLink, { redirect: 'follow', signal: controller.signal })
          if (response.url && response.url !== url) longLink = response.url
        } catch {
          // 兜底重定向失败则保持原链接，交由后续 URL 匹配处理
        }
        clearTimeout(timer)
      }
    }

    /**
     * 统一的URL模式匹配表 [类型名称, 匹配函数, 提取函数]
     * @typedef {[string, (url: string) => boolean, (url: string) => DouyinIdData]} UrlPattern
     * @type {UrlPattern[]}
     */
    const urlPatterns = [
      // 直播间链接
      [
        'live_webcast',
        (url) => url.includes('webcast.amemv.com'),
        (url) => {
          const sec_uid = /sec_user_id=([^&]+)/.exec(url)
          return {
            type: 'live_room_detail',
            sec_uid: sec_uid?.[1]
          }
        }
      ],
      [
        'live_direct',
        (url) => url.includes('live.douyin.com'),
        (url) => ({
          type: 'live_room_detail',
          room_id: url.split('/').pop()
        })
      ],
      // 视频作品链接
      [
        'work',
        (url) => /(?:video|article|note)\/\d+/.test(url),
        (url) => ({
          type: 'one_work',
          aweme_id: url.match(/(?:video|article|note)\/(\d+)/)?.[1],
          // 链接类型仅用于选择解析链路（笔记走 note 分享页，视频走 video 分享页），
          // 作品真实类型仍以接口返回数据为准
          link_type: /note\/\d+/.test(url) ? 'note' : 'video'
        })
      ],
      // 图集/幻灯片作品链接 (slides)
      [
        'slides',
        (url) => /slides\/\d+/.test(url), // 匹配 /slides/ 后跟数字的模式
        (url) => ({
          type: 'one_work',
          aweme_id: url.match(/slides\/(\d+)/)?.[1],
          is_mp4: false,
          link_type: 'slides'
        })
      ],
      [
        'modal',
        (url) => /modal_id=(\d+)/.test(url),
        (url) => ({
          type: 'one_work',
          aweme_id: url.match(/modal_id=(\d+)/)?.[1],
          is_mp4: true
        })
      ],
      // 用户主页链接
      [
        'user',
        (url) => /https:\/\/(?:www\.douyin\.com|www\.iesdouyin\.com)\/(?:share\/)?user\/\S+/.test(url),
        (url) => ({
          type: 'user_dynamic',
          sec_uid: url.match(/user\/([a-zA-Z0-9_-]+)\b/)?.[1]
        })
      ],
      // 音乐作品链接
      [
        'music',
        (url) => /music\/\d+/.test(url),
        (url) => ({
          type: 'music_work',
          music_id: url.match(/music\/(\d+)/)?.[1]
        })
      ]
    ]

    // 统一的链接处理逻辑 - 适配新的数组结构
    for (const [name, test, extract] of urlPatterns) {
      if (test(longLink)) {
        result = extract(longLink)
        if (log) logger.info(`[抖音链接] 类型: ${name}`, result)
        break
      }
    }
  } catch (error) {
    logger.error(`[抖音链接] 解析失败:`, error)
  }
  // 处理未匹配到任何模式的情况
  if (result.type === 'undefined' && log) {
    logger.warn(`[抖音链接] 无法识别的链接: ${longLink}`)
  }
  return result
}
