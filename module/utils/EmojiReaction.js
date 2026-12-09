import Config from './Config.js'

const PLATFORM_EMOJI_IDS = {
  // QQ 群聊「贴表情」区分两类：
  //   - 小表情ID（如 424/324/76）：直接用　emoji_id 传入（你的 NapCat 只认这类，424 已实测可贴出）
  //   - Unicode 十进制码点（如 128064=👀 / 128077=👍）：需带 emoji_type="2"，仅在支持该字段的实现上才可用
  qq: {
    EYES: 424,
    PROCESSING: 366,
    SUCCESS: 389,
    ERROR: 5 // 流泪/哭泣：解析失败专用标记，与成功表情 389 互斥（实测群消息回应日志中 emoji_id=5 即该表情）
  },
  discord: {
    EYES: '👀',
    PROCESSING: '⏳',
    SUCCESS: '✅',
    ERROR: '❌'
  },
  other: {
    EYES: 128064, // 👀
    PROCESSING: 366,
    SUCCESS: 389,
    ERROR: 5 // 流泪/哭泣
  }
}

const EMOJI_TYPES = ['EYES', 'PROCESSING', 'SUCCESS', 'ERROR']

const getMessageId = (event) => event?.message_id || event?.messageId || event?.message?.id

const getContact = (event) => event?.contact || event?.group || event?.friend

const getPlatform = (event) => {
  const adapter = event?.bot?.adapter
  return adapter?.platform || adapter?.name || adapter || 'other'
}

const platformEmojiGroup = (event) => {
  const platform = String(getPlatform(event)).toLowerCase()
  if (platform.includes('discord')) return PLATFORM_EMOJI_IDS.discord
  if (platform.includes('qq') || platform.includes('onebot') || platform.includes('lagrange') || platform.includes('napcat')) return PLATFORM_EMOJI_IDS.qq
  return PLATFORM_EMOJI_IDS.other
}

const platformDefaultEmojiId = (event, type) => {
  const group = platformEmojiGroup(event)
  return group[type] ?? PLATFORM_EMOJI_IDS.other[type]
}

// 可自定义的结果表情：配置值支持语义别名（跨平台自适应）或原始表情ID / Unicode 码点
const CONFIG_EMOJI_OVERRIDES = { ERROR: 'parseFailedEmoji' }

const resolveEmojiValue = (event, raw) => {
  const value = raw === undefined || raw === null ? '' : String(raw).trim()
  if (!value) return null
  if (EMOJI_TYPES.includes(value)) return platformDefaultEmojiId(event, value)
  const num = Number(value)
  return Number.isNaN(num) ? value : num
}

export const getEmojiId = (event, type) => {
  const configKey = CONFIG_EMOJI_OVERRIDES[type]
  if (configKey) {
    const custom = resolveEmojiValue(event, Config.app?.[configKey])
    if (custom !== null) return custom
  }
  return platformDefaultEmojiId(event, type)
}

const setByBotMethod = async (event, emojiId, isSet) => {
  const bot = event?.bot
  const messageId = getMessageId(event)
  const contact = getContact(event)

  if (typeof bot?.setMsgReaction === 'function' && contact && messageId) {
    await bot.setMsgReaction(contact, messageId, emojiId, isSet)
    return true
  }

  if (typeof bot?.sendApi === 'function' && messageId) {
    const params = {
      message_id: messageId,
      emoji_id: emojiId,
      set: isSet
    }
    // 仅 Unicode 码点(>=1000)才需要 emoji_type="2"，小表情ID(<1000，如424)按原样直传、不加 emoji_type，
    // 否则 NapCat 会报「不支持上面的emoji」（实测 424 直接传即可贴出）
    const num = Number(emojiId)
    if (!Number.isNaN(num) && num >= 1000) params.emoji_type = '2'
    await bot.sendApi('set_msg_emoji_like', params)
    return true
  }

  return false
}

export const setEmojiReaction = async (event, emojiId, isSet = true) => {
  if (!Config.app.EmojiReply) return false
  if (!event || event.isPrivate || event.is_private || !getMessageId(event)) return false

  try {
    return await setByBotMethod(event, emojiId, isSet)
  } catch (error) {
    logger.debug(`[EmojiReaction] 设置表情回应失败（已忽略）: ${error?.message || error}`)
    return false
  }
}

/**
 * 解析结果标记：供各平台解析器在返回前打标，由 wrapWithErrorHandler 在流程结束时读取，
 * 决定把 PROCESSING 换成 SUCCESS(成功) 还是 ERROR(哭泣，失败)。
 *   markParseFailed  —— 解析失败/出错（作品不存在、接口拿不到数据、不支持的类型等）：不贴成功表情，改贴哭泣
 *   markParseLimited —— 规则限制导致的停止解析（体积超限、上传大小限制等）：不算失败，保持原成功表情
 * 注意两者互斥，后调用者生效（避免先标记失败又被规则限制覆盖）。
 */
export const markParseFailed = (event, reason) => {
  if (!event) return
  event._xkParseFailed = true
  event._xkParseLimited = false
  if (reason) event._xkParseFailedReason = reason
}

export const markParseLimited = (event, reason) => {
  if (!event) return
  event._xkParseLimited = true
  event._xkParseFailed = false
  if (reason) event._xkParseLimitedReason = reason
}

export const isParseFailed = event => Boolean(event?._xkParseFailed) && !event?._xkParseLimited

export class EmojiReactionManager {
  constructor (event) {
    this.event = event
    this.emojiIds = new Set()
  }

  getPlatformEmojiId (type) {
    return getEmojiId(this.event, type)
  }

  normalizeEmojiId (emojiId) {
    return typeof emojiId === 'string' && EMOJI_TYPES.includes(emojiId)
      ? this.getPlatformEmojiId(emojiId)
      : emojiId
  }

  async add (emojiId) {
    const actualEmojiId = this.normalizeEmojiId(emojiId)
    const success = await setEmojiReaction(this.event, actualEmojiId, true)
    if (success) this.emojiIds.add(actualEmojiId)
    return success
  }

  async remove (emojiId) {
    const actualEmojiId = this.normalizeEmojiId(emojiId)
    const success = await setEmojiReaction(this.event, actualEmojiId, false)
    if (success) this.emojiIds.delete(actualEmojiId)
    return success
  }

  async replace (oldEmojiId, newEmojiId, delayMs = 2000) {
    const addSuccess = await this.add(newEmojiId)
    await new Promise(resolve => setTimeout(resolve, delayMs))
    await this.remove(oldEmojiId)
    return addSuccess
  }

  async clearAll () {
    let count = 0
    for (const emojiId of this.emojiIds) {
      if (await setEmojiReaction(this.event, emojiId, false)) count++
    }
    this.emojiIds.clear()
    return count
  }

  has (emojiId) {
    return this.emojiIds.has(this.normalizeEmojiId(emojiId))
  }

  count () {
    return this.emojiIds.size
  }
}
