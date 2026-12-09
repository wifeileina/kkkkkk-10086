import { KuaiShou, GetKuaishouID, KuaishouData } from '../module/platform/kuaishou/index.js'
import { Bilibili, getBilibiliID } from '../module/platform/bilibili/index.js'
import { DouYin, getDouyinID } from '../module/platform/douyin/index.js'
import { Xiaohongshu, getXiaohongshuID } from '../module/platform/xiaohongshu/index.js'
import { Config, Common, UploadRecord, wrapWithErrorHandler, downloadVideo, baseHeaders, hasPermission, permissionLabel, isCommandParse, runWithFileSendMode, TIER_SELECTION_TIMEOUT_SECONDS } from '../module/utils/index.js'
import { markParseFailed } from '../module/utils/EmojiReaction.js'
import { douyinParseQueue, bilibiliParseQueue, kuaishouParseQueue, xiaohongshuParseQueue } from '../module/utils/ConcurrencyQueue.js'
import { getStatisticsDB } from '../module/db/index.js'
import { getDouyinData } from '../module/platform/douyin/api.js'

// 用户状态存储对象
const user = {}
const douyinSelections = new Map()
const tierSelections = new Map()
// 进行中的解析任务：同一群/私聊的同一条链接复用同一个 Promise，避免重复请求与重复发送
const inflightParses = new Map()

// 档位命令：#前缀可选，支持 xk解析档位 / xk档位解析 / 解析档位 / 档位解析 / xk档位
const TIER_COMMAND_REG = /^#?(?:xk解析档位|xk档位解析|解析档位|档位解析|xk档位)/
// 批量解析命令：消息以「xk批量解析」开头，后接多个链接
const BATCH_COMMAND_REG = /^#?xk批量解析/
// 文件解析命令：本次解析强制按文件发送（不受全局「内容发送方式」影响）
const FILE_COMMAND_REG = /^#?(?:xk文件解析|xk解析文件|文件解析|解析文件|xk文件)/

// 链接尾部的解析指令（如「https://... xk解析」）：指令出现在链接之后时同样触发解析。
// 要求指令前是空白、常见分隔符或链接末尾的斜杠，避免把「无法解析的视频」这类正文误判为指令
const INLINE_CMD_BOUNDARY = '(?:^|[\\s，。,.、;；:：/])#?'
const INLINE_TIER_COMMAND_REG = new RegExp(`${INLINE_CMD_BOUNDARY}(?:xk解析档位|xk档位解析|解析档位|档位解析|xk档位)`)
const INLINE_FILE_COMMAND_REG = new RegExp(`${INLINE_CMD_BOUNDARY}(?:xk文件解析|xk解析文件|文件解析|解析文件|xk文件)`)
const INLINE_DANMAKU_COMMAND_REG = new RegExp(`${INLINE_CMD_BOUNDARY}(?:xk弹幕解析|弹幕解析)`)
const INLINE_PARSE_COMMAND_REG = new RegExp(`${INLINE_CMD_BOUNDARY}(?:xk解析|解析)`)

/**
 * 识别消息里跟在链接后面的解析指令，并写入与指令前缀入口一致的标记。
 * 平台链接规则会先于指令规则命中「链接 + 指令」的消息，这里补齐指令语义，
 * 使惰解析群放行、超限指令解析生效，并可切换档位/文件/弹幕模式。
 * @param {any} e 事件对象
 */
const applyInlineCommand = (e) => {
  const msg = String(e?.msg || '')
  if (!msg) return
  if (INLINE_TIER_COMMAND_REG.test(msg)) e._xkTierCommand = true
  if (INLINE_FILE_COMMAND_REG.test(msg)) e._xkFileCommand = true
  if (INLINE_DANMAKU_COMMAND_REG.test(msg)) e._xkForceDanmaku = true
  if (e._xkTierCommand || e._xkFileCommand || e._xkForceDanmaku || INLINE_PARSE_COMMAND_REG.test(msg)) {
    e._xkCommandParse = true
  }
}

/** 从消息中提取全部链接（兼容 JSON 卡片转义、反引号包裹与尾部标点） */
const extractBatchLinks = (msg) => {
  const matched = String(msg || '').replaceAll('\\', '').match(/https?:\/\/[^\s"'<>`]+/gi) || []
  return [...new Set(matched.map(link => link.replace(/[)）\]】.,;，。、]+$/g, '')))]
}

const getConfigValue = (value, fallback) => value ?? fallback
const isVideoToolEnabled = () => Config.app?.videoTool !== false
// 总开关关闭时只允许显式指令触发解析（xk解析 / xk档位 / xk批量解析 等），
// 裸链接、纯图片等自动触发一律跳过；返回 false 让消息继续交给其他插件
const shouldSkipByVideoTool = (e) => !isVideoToolEnabled() && !isCommandParse(e)
const isDefaultTool = () => getConfigValue(Config.app?.defaulttool, Config.app?.videoTool) !== false
// 私聊解析开关；onebot/qqbot 私聊事件字段存在差异，故兼容多种私聊标记
const isPrivateParseEnabled = () => getConfigValue(Config.app?.privateTool, true) !== false
const isPrivateEvent = e => Boolean(
  e?.isPrivate || e?.is_private || e?.message_type === 'private' || e?.isGroup === false
)

const PLATFORM_CONFIG = [
  {
    reg: /.*((www|v|jx|jingxuan|m)\.(douyin|iesdouyin)\.com|douyin\.com\/(video|note)).*/i,
    handler: 'douyin',
    enabled: Config.douyin?.switch !== false
  },
  {
    reg: /(bilibili.com|b23.tv|t.bilibili.com|bili2233.cn|^BV[1-9a-zA-Z]{10}$|^av\d+$)/i,
    handler: 'bilibili',
    enabled: Config.bilibili?.switch !== false
  },
  {
    reg: /^((.*)快手(.*)快手(.*)|(.*)v\.kuaishou(.*)|(.*)kuaishou\.com\/f\/[a-zA-Z0-9]+.*)$/,
    handler: 'kuaishou',
    enabled: Config.kuaishou?.switch !== false
  },
  {
    reg: /(xiaohongshu\.com|xhslink\.c(?:n|om))/i,
    handler: 'xiaohongshu',
    enabled: Config.xiaohongshu?.switch
  }
]

/**
 * 动态生成插件规则
 * 规则始终注册（仅按平台开关过滤），总开关在处理器入口运行时判断，支持热开关
 * @returns {Array} 返回启用的平台规则数组
 */
const generateRules = () => PLATFORM_CONFIG
  .filter(config => config.enabled)
  .map(({ reg, handler }) => ({ reg, fnc: handler }))

const findPlatformConfig = msg => PLATFORM_CONFIG.find(config => config.enabled && config.reg.test(msg || ''))
const getEventUserId = e => String(e.user_id || e.userId || e.sender?.user_id || e.sender?.userId || 'unknown')
const getEventGroupId = e => String(e.group_id || e.groupId || 'private')
const getSelectionKey = e => `${getEventGroupId(e)}:${getEventUserId(e)}`

/**
 * 撤回机器人发出的档位列表消息。
 * 档位选择超时或被使用后调用，延迟几秒执行，避免列表与回复/下载结果同时消失；
 * 适配器不支持撤回时静默忽略。
 * @param {any} e 事件对象
 * @param {string|number|(string|number)[]} messageId 消息 ID
 * @param {number} [delay=5000] 延迟毫秒
 */
const recallTierMessage = (e, messageId, delay = 5000) => {
  const id = Array.isArray(messageId) ? messageId[0] : messageId
  if (!id) return
  setTimeout(() => {
    try {
      const ret = e?.bot?.recallMsg?.(id)
      if (ret && typeof ret.catch === 'function') ret.catch(() => {})
    } catch {
      // 忽略撤回失败
    }
  }, delay)
}

const recordParseStatistics = async (e, platform) => {
  const groupId = String(e.group_id || e.groupId || 'private')
  const userId = String(e.user_id || e.userId || e.sender?.user_id || e.sender?.userId || 'unknown')
  try {
    const statisticsDB = await getStatisticsDB()
    await statisticsDB?.recordParse(groupId, userId, platform)
  } catch (error) {
    logger.error('[统计] 记录解析统计失败', error)
  }
}

export class kkkTools extends plugin {
  constructor() {
    super({
      name: 'kkkkkk-10086-视频功能',
      dsc: '视频',
      event: 'message',
      priority: isDefaultTool() ? -Infinity : Config.app.priority,
      rule: [
        // 批量解析须优先于平台链接规则，否则多个链接会被单链接规则先命中只解析第一个
        { reg: BATCH_COMMAND_REG, fnc: 'batchParse' },
        { reg: TIER_COMMAND_REG, fnc: 'tierParse' }, // 档位选择命令，须优先于平台链接规则，避免被当作普通解析
        { reg: FILE_COMMAND_REG, fnc: 'fileParse' }, // 文件解析命令：强制按文件发送
        ...generateRules(), // 动态生成的平台规则
        { reg: /^(\[图片\])?$/, fnc: 'imageQrCode' },
        { reg: /^#?\d{1,2}$/, fnc: 'selectDouyinWork' },
        { reg: /^#?(?:解析|xk解析|弹幕解析|xk弹幕解析)(?!帮助|版本|更新|删除缓存|统计|设置)/, fnc: 'prefix' }, // 解析功能规则（排除帮助/版本/更新/删除缓存/统计等指令，避免吞掉其他功能）
        { reg: /#?BGM(\d+)/, fnc: 'uploadRecord' }, // BGM上传功能规则
        { reg: /^#?第(\d{1,3})集$/, fnc: 'next' } // 选集功能规则
      ]
    })
  }

  /**
   * 统一处理不同平台的链接解析
   * @param {any} e 事件对象
   * @returns {Promise<boolean>} 处理结果
   */
  /**
   * 惰解析群：列表中的群必须带解析指令才解析，裸链接/纯图片不自动解析
   * @param {any} e 事件对象
   * @param {string} name 平台名称（仅用于日志）
   * @returns {boolean} true 表示应拦截（跳过解析）
   */
  _shouldManualParseBlock(e, name) {
    // 显式带了解析指令（经由 prefix 指令入口进入）则放行
    if (e._xkCommandParse) return false
    const advanced = Config.advanced || {}
    if (!advanced.manualParseEnabled) return false
    const groups = (advanced.manualParseGroups || []).map(g => String(g))
    if (!groups.includes(getEventGroupId(e))) return false
    // 消息本身已含解析指令时也放行（如“xk解析 链接”被平台规则先命中）
    if (/^#?(?:解析|xk解析|弹幕解析|xk弹幕解析)/.test(e.msg || '')) return false
    logger.info(`[惰解析群] 群${getEventGroupId(e)}在惰解析列表，需带指令才解析，跳过${name}自动解析`)
    return true
  }

  /**
   * 批量解析：以「xk批量解析」开头，后接多个链接，逐个链接进入对应平台解析流程。
   * 多个链接共用同一条消息，逐个串行处理（各平台内部队列仍限制并发），避免回复错乱与内存峰值叠加。
   * @param {any} e 事件对象
   * @returns {Promise<boolean>}
   */
  async batchParse(e) {
    // 批量解析权限校验（默认仅主人）
    const batchPermission = Config.advanced?.batchParsePermission || 'master'
    if (!hasPermission(e, batchPermission)) {
      await e.reply(`「xk批量解析」需要${permissionLabel(batchPermission)}权限`)
      return true
    }

    // 显式指令解析：绕过惰解析限制，并允许按「超限指令解析」权限处理超限视频
    e._xkCommandParse = true
    if (this._isPrivateParseBlocked(e, '批量解析')) return true

    const originalMsg = e.msg
    const links = extractBatchLinks(originalMsg)
    if (!links.length) {
      await e.reply('请在「xk批量解析」后附上要解析的链接，多个链接用换行或空格分隔')
      return true
    }

    let attempted = 0
    let succeeded = 0
    await this.runWithErrorHandler(e, '批量链接解析', async event => {
      try {
        for (const link of links) {
          const config = findPlatformConfig(link)
          if (!config) {
            logger.info(`[批量解析] 跳过不受支持/已关闭的链接: ${link}`)
            continue
          }
          attempted++
          // 每个链接独立判定成败，避免前一个链接的失败标记影响后续
          event._xkParseFailed = false
          event._xkParseLimited = false
          event.msg = link
          try {
            await this[`_${config.handler}`](event)
            if (!event._xkParseFailed) succeeded++
          } catch (error) {
            logger.error(`[批量解析] ${config.handler} 处理失败: ${link}`, error)
          }
        }
      } finally {
        event.msg = originalMsg
      }
      // 全部链接都失败时才标记失败（部分成功仍按成功处理）
      if (attempted > 0 && succeeded === 0) event._xkParseFailed = true
    })

    if (attempted === 0) await e.reply('未找到可解析的链接（可能平台已关闭或链接不受支持）')
    return true
  }

  async prefix(e) {
    const originalMsg = e.msg || ''
    // 命中本规则即代表用户显式使用了解析指令，标记为指令解析
    e._xkCommandParse = true
    e.msg = await Common.getReplyMessage(e)

    // xk解析档位：列出全部清晰度档位供选择下载
    if (TIER_COMMAND_REG.test(originalMsg)) {
      e._xkTierCommand = true
    }

    if (/^#?(弹幕解析|xk弹幕解析)/.test(originalMsg)) {
      e.msg = `#弹幕解析 ${e.msg}`
    }

    if (/https:\/\/aweme\.snssdk\.com\/aweme\/v1\/play/i.test(e.msg)) {
      const videoId = e.msg.match(/video_id=([^&\s]+)/)?.[1] || Date.now().toString()
      await downloadVideo(e, {
        video_url: e.msg,
        title: {
          timestampTitle: `tmp_${Date.now()}.mp4`,
          originTitle: `抖音视频_${videoId}.mp4`
        },
        headers: {
          ...baseHeaders,
          Referer: 'https://www.douyin.com'
        },
        nameParts: { description: `抖音视频_${videoId}` }
      })
      return true
    }

    // 查找匹配的平台并直接调用处理函数；无平台匹配时返回 false，不吞掉消息，让其他指令继续处理
    return await this.dispatchPlatform(e)
  }

  /**
   * 文件解析指令：本次解析强制按文件发送（不受全局「内容发送方式」影响）
   * 支持前缀：xk文件解析 / xk解析文件 / 文件解析 / 解析文件 / xk文件
   */
  async fileParse(e) {
    // 显式指令：绕过惰解析限制，并允许按「超限指令解析」权限处理超限视频
    e._xkCommandParse = true
    e._xkFileCommand = true
    e.msg = await Common.getReplyMessage(e)
    // QQ 小程序等 JSON 卡片里的链接会被转义成 https:\/\/，先去掉反斜杠再判断
    e.msg = String(e.msg || '').replaceAll('\\', '')
    return await this.dispatchPlatform(e)
  }

  /**
   * 处理直接发送的平台二维码图片
   * @param {any} e 事件对象
   * @returns {Promise<boolean>}
   */
  /**
   * xk解析档位：列出链接视频全部清晰度档位供选择下载。
   * 本规则优先级最高，直接进入档位模式，避免被普通平台链接规则抢走。
   */
  async tierParse(e) {
    const originalMsg = e.msg || ''
    e.msg = await Common.getReplyMessage(e)
    if (TIER_COMMAND_REG.test(originalMsg)) {
      e._xkTierCommand = true
    }
    // QQ 小程序等 JSON 卡片里的链接会被转义成 https:\/\/，先去掉反斜杠再判断
    e.msg = String(e.msg || '').replaceAll('\\', '')
    if (/bilibili\.com|b23\.tv|bili2233\.cn|\bBV[1-9a-zA-Z]{10}\b|\bav\d+\b/i.test(e.msg)) {
      return await this._bilibili(e)
    }
    if (/douyin\.com|iesdouyin\.com/i.test(e.msg)) {
      return await this._douyin(e)
    }
    if (/xiaohongshu\.com|xhslink\.c(?:n|om)/i.test(e.msg)) {
      return await this._xiaohongshu(e)
    }
    if (/v\.kuaishou\.com|kuaishou\.com\/f\//i.test(e.msg)) {
      return await this._kuaishou(e)
    }
    await e.reply('请发送含视频链接的「xk解析档位」指令（支持抖音 / B站 / 快手 / 小红书）')
    return true
  }

  async imageQrCode(e) {
    // 二维码图片属于自动触发解析：总开关关闭时不处理
    if (!isVideoToolEnabled()) return false
    const msg = await Common.getReplyMessage(e)
    if (!msg || msg === e.msg) return false
    e.msg = msg
    return await this.dispatchPlatform(e)
  }

  /**
   * 根据消息内容分发到对应平台处理器
   * @param {any} e 事件对象
   * @returns {Promise<boolean>}
   */
  async dispatchPlatform(e) {
    const config = findPlatformConfig(e.msg)
    if (!config) return false

    // 与上游实现一致：不再用表情「占坑 + 等待窗口」做跨机器人仲裁，表情只作为处理状态提示。
    // 同一作用域内正在解析的同一作品直接复用任务，避免重复请求和重复发送。
    const link = extractBatchLinks(e.msg)[0]
    // 没有链接时（如引用消息 + 指令）不参与去重，避免不同作品被当成同一目标
    const target = link || `event:${e.message_id || e.messageId || Math.random().toString(36).slice(2)}`
    // 不同适配器的群字段不一致；取不到群号时退化为「按消息唯一」，宁可不去重也不能跨群误合并
    const groupId = e.group_id ?? e.groupId ?? e.group?.group_id ?? e.group?.id ?? e.channel_id ?? e.guild_id
    const hasGroupId = groupId !== undefined && groupId !== null && String(groupId).trim() !== ''
    const scope = hasGroupId
      ? `group:${groupId}`
      : (e.isGroup || e.message_type === 'group'
        ? `group-event:${e.message_id || e.messageId || Math.random().toString(36).slice(2)}`
        : `private:${e.user_id || e.sender?.user_id || ''}`)
    const fingerprint = `${config.handler}:${scope}:${target}`
    const pending = inflightParses.get(fingerprint)
    if (pending) {
      logger.info(`[解析去重] 相同作品正在解析，复用当前任务: ${fingerprint}`)
      return await pending
    }

    const task = (async () => {
      // 「文件解析」指令只对本次解析覆盖发送模式；其余情况沿用全局设置
      if (e._xkFileCommand) return await runWithFileSendMode('all', () => this[config.handler](e))
      return await this[config.handler](e)
    })()
    inflightParses.set(fingerprint, task)
    try {
      return await task
    } finally {
      if (inflightParses.get(fingerprint) === task) inflightParses.delete(fingerprint)
    }
  }

  /** 私聊解析开关关闭时拦截私聊解析入口；群聊返回 false */
  _isPrivateParseBlocked(e, name) {
    if (isPrivateParseEnabled() || !isPrivateEvent(e)) return false
    logger.info(`[私聊解析] 私聊解析已关闭，跳过${name}解析`)
    return true
  }

  async runWithErrorHandler(e, businessName, fn) {
    const handler = wrapWithErrorHandler(async event => fn.call(this, event), { businessName, plugin: this })
    return await handler(e)
  }

  /**
   * 平台链接规则的统一入口：识别尾部指令，并按其要求切换发送模式。
   * @param {any} e 事件对象
   * @param {string} businessName 业务名（错误日志用）
   * @param {Function} fn 平台解析实现
   * @returns {Promise<boolean>}
   */
  async _runPlatformParse(e, businessName, fn) {
    if (e._xkFileCommand) return await runWithFileSendMode('all', () => this.runWithErrorHandler(e, businessName, fn))
    return await this.runWithErrorHandler(e, businessName, fn)
  }

  /**
   * 处理抖音链接解析
   * @param {any} e 事件对象
   * @returns {Promise<boolean>} 处理结果
   */
  async douyin(e) {
    applyInlineCommand(e)
    if (shouldSkipByVideoTool(e)) return false
    if (this._isPrivateParseBlocked(e, '抖音')) return true
    if (this._shouldManualParseBlock(e, '抖音')) return true
    return await this._runPlatformParse(e, '抖音视频解析', this._douyin)
  }

  async _douyin(e) {
    const forceBurnDanmaku = e._xkForceDanmaku || /^#?(弹幕解析|xk弹幕解析)/.test(e.msg)
    const tierMode = Boolean(e._xkTierCommand)
    // QQ 小程序等 JSON 卡片里的链接会被转义成 https:\/\/，先去掉反斜杠再提取
    const msg = String(e.msg || '').replaceAll('\\', '')
    const urlMatch = msg.match(/https?:\/\/(?:www\.|v\.|jx\.|m\.|jingxuan\.)?(douyin\.com|iesdouyin\.com)\/[^\s]+/g)
    if (urlMatch && urlMatch[0]) {
      const result = await douyinParseQueue.run(async () => {
        const iddata = await getDouyinID(urlMatch[0])
        return await new DouYin(e, iddata, { forceBurnDanmaku, tierMode }).RESOURCES(iddata)
      })
      if (result?.type === 'douyin_user_selection') {
        const key = getSelectionKey(e)
        const selection = {
          videos: result.videos,
          expiresAt: Date.now() + result.timeoutSeconds * 1000
        }
        douyinSelections.set(key, selection)
        setTimeout(() => {
          if (douyinSelections.get(key) === selection) douyinSelections.delete(key)
        }, result.timeoutSeconds * 1000)
      }
      if (result?.type === 'douyin_tier_selection' && result.tiers?.length) {
        const key = getSelectionKey(e)
        const selection = {
          aweme_id: result.aweme_id,
          tiers: result.tiers,
          messageId: result.tierMessageId,
          expiresAt: Date.now() + TIER_SELECTION_TIMEOUT_SECONDS * 1000
        }
        tierSelections.set(key, selection)
        setTimeout(() => {
          if (tierSelections.get(key) !== selection) return
          tierSelections.delete(key)
          recallTierMessage(e, selection.messageId)
        }, TIER_SELECTION_TIMEOUT_SECONDS * 1000)
      }
      await recordParseStatistics(e, 'douyin')
    }
    return true
  }

  async selectDouyinWork(e) {
    if (this._isPrivateParseBlocked(e, '抖音主页作品选择')) return true
    const key = getSelectionKey(e)

    // xk解析档位：优先处理清晰度档位选择，按序号下载指定档
    const tierSel = tierSelections.get(key)
    if (tierSel && Date.now() <= tierSel.expiresAt && tierSel.tiers.length) {
      const index = Number((e.msg || '').replace(/^#/, ''))
      const tier = tierSel.tiers[index - 1]
      if (!Number.isFinite(index) || !tier) {
        await e.reply(`请输入 1~${tierSel.tiers.length} 之间的序号`)
        return true
      }
      tierSelections.delete(key)
      // 序号已使用：5 秒后撤回档位列表，避免列表继续留在群里
      recallTierMessage(e, tierSel.messageId)
      // 档位序号选择属于显式指令解析：标记后可由全局「超限指令解析」权限绕过体积上限
      e._xkCommandParse = true
      if (tierSel.platform === 'bilibili') {
        await this.runWithErrorHandler(e, 'B站指定档位下载', async event => {
          await this._bilibili(event, tier.qn, tierSel.url)
        })
        return true
      }
      if (tierSel.platform === 'xiaohongshu') {
        await this.runWithErrorHandler(e, '小红书指定档位下载', async event => {
          await this._xiaohongshu(event, tier.url, tierSel.url)
        })
        return true
      }
      if (tierSel.platform === 'kuaishou') {
        await this.runWithErrorHandler(e, '快手指定档位下载', async event => {
          await this._kuaishou(event, tier.url, tierSel.url)
        })
        return true
      }
      const iddata = { type: 'one_work', aweme_id: tierSel.aweme_id }
      await this.runWithErrorHandler(e, '抖音指定档位下载', async event => {
        await douyinParseQueue.run(async () => {
          await new DouYin(event, iddata, { tierIndex: tier.index }).RESOURCES(iddata)
          await recordParseStatistics(event, 'douyin')
        })
      })
      return true
    }
    // 档位选择已过期：清理并撤回列表，避免残留无法再用的档位
    if (tierSel) {
      tierSelections.delete(key)
      recallTierMessage(e, tierSel.messageId)
    }

    const selection = douyinSelections.get(key)
    if (!selection) return false
    if (Date.now() > selection.expiresAt) {
      douyinSelections.delete(key)
      await e.reply('抖音主页作品选择已超时，请重新发送主页链接')
      return true
    }

    const index = Number((e.msg || '').replace(/^#/, ''))
    const target = selection.videos[index - 1]
    if (!target) {
      await e.reply(`请输入 1~${selection.videos.length} 之间的序号`)
      return true
    }

    douyinSelections.delete(key)
    const iddata = {
      type: 'one_work',
      aweme_id: target.aweme_id
    }
    await this.runWithErrorHandler(e, '抖音主页作品选择解析', async event => {
      await douyinParseQueue.run(async () => {
        await new DouYin(event, iddata).RESOURCES(iddata)
        await recordParseStatistics(event, 'douyin')
      })
    })
    return true
  }

  /**
   * 处理B站链接解析
   * @param {any} e 事件对象
   * @returns {Promise<boolean>} 处理结果
   */
  async bilibili(e) {
    applyInlineCommand(e)
    if (shouldSkipByVideoTool(e)) return false
    if (this._isPrivateParseBlocked(e, 'B站')) return true
    if (this._shouldManualParseBlock(e, 'B站')) return true
    return await this._runPlatformParse(e, 'B站视频解析', this._bilibili)
  }

  async _bilibili(e, tierQn, explicitUrl) {
    const forceBurnDanmaku = e._xkForceDanmaku || /^#?(弹幕解析|xk弹幕解析)/.test(e.msg)
    // 档位选择后 e.msg 已是序号，需用之前存下的链接，避免把序号当链接解析
    let url = (explicitUrl || e.msg || (e.message?.[0]?.data || '')).replaceAll('\\', '').trim()

    // 处理不同类型的B站链接
    if (url.includes('b23.tv')) {
      url = url.match(/(http:|https:)\/\/b23.tv\/[A-Za-z\d._?%&+\-=\/#]*/)?.[0] || url
    } else if (/bilibili\.com|bili2233\.cn/.test(url)) {
      url = url.match(/(?:https?:\/\/)?(?:www\.bilibili\.com|m\.bilibili\.com|bili2233\.cn)\/[A-Za-z\d._?%&+\-=\/#]*/)?.[0] || url
    } else if (/^BV[1-9a-zA-Z]{10}$/i.test(url) || /^av\d+$/i.test(url)) {
      url = `https://www.bilibili.com/video/${url}`
    }

    if (!url) {
      logger.warn(`未能在消息中找到有效的B站分享链接、BV号或av号: ${url}`)
      markParseFailed(e, '未找到有效的B站链接')
      return true
    }

    // 手动指定档位（xk解析档位 选择序号后）：以目标 qn 重新解析下载
    if (tierQn != null && Number.isInteger(tierQn) && tierQn > 0) {
      await bilibiliParseQueue.run(async () => {
        const id = await getBilibiliID(url)
        await new Bilibili(e, id, { forceBurnDanmaku, tierMode: false, tierQn }).RESOURCES(id)
      })
      await recordParseStatistics(e, 'bilibili')
      return true
    }

    await bilibiliParseQueue.run(async () => {
      const id = await getBilibiliID(url)
      const res = await new Bilibili(e, id, { forceBurnDanmaku, tierMode: e._xkTierCommand }).RESOURCES(id)
      if (res?.type === 'bilibili_tier_selection' && res.tiers?.length) {
        const key = getSelectionKey(e)
        const selection = {
          platform: 'bilibili',
          bvid: res.bvid,
          url,
          tiers: res.tiers,
          messageId: res.tierMessageId,
          expiresAt: Date.now() + TIER_SELECTION_TIMEOUT_SECONDS * 1000
        }
        tierSelections.set(key, selection)
        setTimeout(() => {
          if (tierSelections.get(key) !== selection) return
          tierSelections.delete(key)
          recallTierMessage(e, selection.messageId)
        }, TIER_SELECTION_TIMEOUT_SECONDS * 1000)
      }
    })
    await recordParseStatistics(e, 'bilibili')

    // 记录用户操作状态，用于选集功能
    user[e.user_id] = 'bilib'
    setTimeout(() => delete user[e.user_id], 60000)
    return true
  }

  /**
   * 处理快手链接解析
   * @param {any} e 事件对象
   * @returns {Promise<boolean>} 处理结果
   */
  async kuaishou(e) {
    applyInlineCommand(e)
    if (shouldSkipByVideoTool(e)) return false
    if (this._isPrivateParseBlocked(e, '快手')) return true
    if (this._shouldManualParseBlock(e, '快手')) return true
    return await this._runPlatformParse(e, '快手视频解析', this._kuaishou)
  }

  async _kuaishou(e, tierUrl, explicitUrl) {
    const url = (explicitUrl || e.msg).replaceAll('\\', '').match(/(https:\/\/v\.kuaishou\.com\/\w+|https:\/\/www\.kuaishou\.com\/f\/[a-zA-Z0-9]+)/g)
    if (!url) {
      logger.warn(`未能在消息中找到有效的快手链接: ${e.msg}`)
      markParseFailed(e, '未找到有效的快手链接')
      return true
    }
    await kuaishouParseQueue.run(async () => {
      const Iddata = await GetKuaishouID(url)
      const WorkData = await new KuaishouData(Iddata.type).GetData({ photoId: Iddata.photoId || Iddata.id })
      const res = await new KuaiShou(e, Iddata, {
        tierMode: Boolean(e._xkTierCommand) && !tierUrl,
        tierUrl
      }).Action(WorkData)
      if (res?.type === 'kuaishou_tier_selection' && res.tiers?.length) {
        const key = getSelectionKey(e)
        const selection = {
          platform: 'kuaishou',
          url: Array.isArray(url) ? url[0] : url,
          tiers: res.tiers,
          messageId: res.tierMessageId,
          expiresAt: Date.now() + TIER_SELECTION_TIMEOUT_SECONDS * 1000
        }
        tierSelections.set(key, selection)
        setTimeout(() => {
          if (tierSelections.get(key) !== selection) return
          tierSelections.delete(key)
          recallTierMessage(e, selection.messageId)
        }, TIER_SELECTION_TIMEOUT_SECONDS * 1000)
      }
    })
    await recordParseStatistics(e, 'kuaishou')
    return true
  }

  /**
   * 处理小红书链接解析
   * @param {any} e 事件对象
   * @returns {Promise<boolean>} 处理结果
   */
  async xiaohongshu(e) {
    applyInlineCommand(e)
    if (shouldSkipByVideoTool(e)) return false
    if (this._isPrivateParseBlocked(e, '小红书')) return true
    if (this._shouldManualParseBlock(e, '小红书')) return true
    return await this._runPlatformParse(e, '小红书笔记解析', this._xiaohongshu)
  }

  async _xiaohongshu(e, tierUrl, explicitUrl) {
    const url = (explicitUrl || e.msg).replaceAll('\\', '').match(/https?:\/\/[^\s"'<>]+/i)?.[0]
    if (!url) {
      logger.warn(`未能在消息中找到有效的小红书链接: ${e.msg}`)
      markParseFailed(e, '未找到有效的小红书链接')
      return true
    }

    await xiaohongshuParseQueue.run(async () => {
      const iddata = await getXiaohongshuID(url)
      const res = await new Xiaohongshu(e, iddata, {
        tierMode: Boolean(e._xkTierCommand) && !tierUrl,
        tierUrl
      }).XiaohongshuHandler(iddata)
      if (res?.type === 'xiaohongshu_tier_selection' && res.tiers?.length) {
        const key = getSelectionKey(e)
        const selection = {
          platform: 'xiaohongshu',
          url,
          tiers: res.tiers,
          messageId: res.tierMessageId,
          expiresAt: Date.now() + TIER_SELECTION_TIMEOUT_SECONDS * 1000
        }
        tierSelections.set(key, selection)
        setTimeout(() => {
          if (tierSelections.get(key) !== selection) return
          tierSelections.delete(key)
          recallTierMessage(e, selection.messageId)
        }, TIER_SELECTION_TIMEOUT_SECONDS * 1000)
      }
    })
    await recordParseStatistics(e, 'xiaohongshu')
    return true
  }

  /**
   * 处理BGM音频上传功能
   * @param {any} e 事件对象
   * @returns {Promise<boolean>} 处理结果
   */
  async uploadRecord(e) {
    try {
      // 获取音乐ID并验证
      const musicIdMatch = e.msg.match(/BGM(\d+)/)
      if (!musicIdMatch) {
        await e.reply('未找到有效的音乐ID')
        return false
      }

      // 获取音乐数据
      const data = await getDouyinData('音乐数据', Config.cookies.douyin, {
        music_id: musicIdMatch[1],
        typeMode: 'strict'
      })

      // 验证音乐数据
      if (!data?.data?.music_info) {
        await e.reply('获取音乐数据失败，可能是音乐ID错误或网络问题')
        return false
      }

      // 提取音乐信息
      const { title, play_url } = data.data.music_info
      const music_url = play_url.uri
      const musicInfo = `《${title}》\n${music_url}`

      await e.reply(`正在上传: ${musicInfo}`)
      await e.reply(await UploadRecord(e, music_url, 0, Config.douyin.sendHDrecord ? false : true))
      return true
    } catch (error) {
      logger.error('上传音乐记录时发生错误:', error)
      await e.reply('处理音乐时发生错误，请稍后重试')
      return false
    }
  }

  /**
   * 处理B站番剧选集功能
   * @param {any} e 事件对象
   * @returns {Promise<boolean>} 处理结果
   */
  async next(e) {
    if (user[e.user_id] === 'bilib') {
      const episode = e.msg.match(/第(\d+)集/)[1]
      global.BILIBILIOBJECT.Episode = episode
      await new Bilibili(e, global.BILIBILIOBJECT).RESOURCES(global.BILIBILIOBJECT, true)
    }
    return true
  }
}
