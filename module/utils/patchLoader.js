// 插件内覆写框架消息节流：给 loader.checkLimit 的节流 key 增加群维度，并放行/限制解析类消息。
// 注意：此文件正常不会被 bot 更新覆盖（仅插件自身），lib 源文件保持不动。
// 效果：
//   1. 同一用户把同一内容发到多个不同群时，不再被 loader.js 静默丢弃，各群都能进入解析；
//   2. 同一群瞬间连发多个不同链接时，不被框架的 groupCD / singleCD 拦截，逐条进入解析；
//   3. 相同链接 5 秒内重复发送不再解析；
//   4. 单群 5 秒窗口内最多放行 5 条解析类消息，超出部分直接丢弃，避免瞬间大量任务。
import cfg from '../../../../lib/config/config.js'
import PluginsLoader from '../../../../lib/plugins/loader.js'

/** 解析类消息特征：平台链接或解析指令（含链接尾部指令场景） */
const PARSE_MESSAGE_RE = /(?:douyin\.com|iesdouyin\.com|bilibili\.com|b23\.tv|bili2233\.cn|kuaishou\.com|xhslink\.|xiaohongshu\.com)|^#?(?:xk批量解析|xk解析档位|xk档位解析|解析档位|档位解析|xk档位|xk文件解析|xk解析文件|文件解析|解析文件|xk文件|xk解析|弹幕解析|xk弹幕解析)/i

const isParseMessage = (e) => {
  const text = `${e?.msg || ''} ${e?.raw_message || ''}`.replaceAll('\\', '')
  return PARSE_MESSAGE_RE.test(text)
}

/** 相同内容去重窗口：解析类消息 5 秒内重复发送不再解析；其他消息沿用框架的 1 秒 */
const PARSE_DEDUP_WINDOW_MS = 5000
const DEFAULT_DEDUP_WINDOW_MS = 1000
/** 单群解析突发限制：5 秒窗口内最多放行 5 条解析类消息 */
const GROUP_PARSE_BURST_LIMIT = 5
const GROUP_PARSE_BURST_WINDOW_MS = 5000
/** @type {Map<string, number[]>} 群 → 最近放行时间戳列表 */
const groupParseBurst = new Map()

/** 尝试占用单群解析名额；超出突发上限返回 false */
const takeGroupParseSlot = (groupId) => {
  const key = String(groupId ?? '')
  const now = Date.now()
  const recent = (groupParseBurst.get(key) || []).filter((time) => now - time < GROUP_PARSE_BURST_WINDOW_MS)
  if (recent.length >= GROUP_PARSE_BURST_LIMIT) {
    groupParseBurst.set(key, recent)
    return false
  }
  recent.push(now)
  groupParseBurst.set(key, recent)
  return true
}

if (!PluginsLoader.__kkk_msgThrottleGroupPatched__) {
  PluginsLoader.__kkk_msgThrottleGroupPatched__ = true

  PluginsLoader.checkLimit = function (e, config) {
    /** 禁言中 */
    if (
      e.group &&
      (e.group.mute_left > 0 || (e.group.all_muted && !e.group.is_admin && !e.group.is_owner))
    )
      return false
    if (!e.message || e.isPrivate) return true

    config ||= cfg.getGroup(e.self_id, e.group_id)

    const parseMessage = isParseMessage(e)
    // 解析类消息不受群/个人冷却限制：同一用户瞬间连发多个不同链接时需逐条解析。
    if (!parseMessage) {
      if (config.groupCD && this.groupCD[e.group_id]) return false
      if (config.singleCD && this.singleCD[`${e.group_id}.${e.user_id}`]) return false
    }

    // key 增加群维度：跨群同内容并发不再互相节流丢弃；同群重复仍被拦截。
    // 解析类消息按「群 + 内容」去重（同一群内任何人重复发同一链接都拦截 5 秒）；
    // 其他消息保持「群 + 用户 + 内容」，沿用框架原有的按人去重语义。
    // 优先用 raw_message 做内容签名，缺失时退回 msg / message_id，避免多条消息塌缩成同一个 key。
    const signature = e.raw_message || e.msg || e.message_id || ''
    const scope = parseMessage ? (e.group_id || '') : `${e.group_id || ''}:${e.user_id}`
    const msgId = `${e.self_id}:${scope}:${signature}`
    if (this.msgThrottle[msgId]) return false

    // 解析类消息：单群 5 秒内最多放行 5 条，超出直接丢弃（重复链接已在上方去重）
    if (parseMessage && !takeGroupParseSlot(e.group_id)) return false

    this.msgThrottle[msgId] = true
    setTimeout(
      () => delete this.msgThrottle[msgId],
      parseMessage ? PARSE_DEDUP_WINDOW_MS : DEFAULT_DEDUP_WINDOW_MS
    )

    return true
  }

  logger.mark('[kkkkkk-10086] 已注入 loader.checkLimit：节流 key 增加群维度，链接 5 秒去重，单群 5 秒最多 5 条解析')
}