/**
 * 同一视频被多个群/私聊同时解析时，第一个会话正常上传后，
 * 其余会话优先复用该消息（OneBot 的 forward_*_single_msg），避免重复下载与上传。
 * 不支持该动作的适配器会自动回退到原有上传逻辑。
 */

const SHARE_TTL_MS = 5 * 60 * 1000
const UNSUPPORTED_TTL_MS = 10 * 60 * 1000
const MAX_SHARES = 100

/** cacheKey -> { messageId, scope: { type, id }, botKey, expiresAt } */
const shares = new Map()
/** botKey -> 不支持转发的时间戳 */
const unsupportedUntil = new Map()

const getBotKey = (e) => String(e?.self_id ?? e?.bot?.uin ?? e?.bot?.self_id ?? '')
const getGroupId = (e) => e?.group_id ?? e?.groupId ?? e?.group?.group_id ?? e?.group?.id ?? e?.channel_id ?? e?.guild_id
const getUserId = (e) => e?.user_id ?? e?.sender?.user_id ?? e?.friend?.user_id ?? e?.friend?.id

const nonEmpty = (value) => value !== undefined && value !== null && String(value).trim() !== ''

const resolveScope = (e) => {
  const groupId = getGroupId(e)
  if (nonEmpty(groupId)) return { type: 'group', id: String(groupId) }
  const userId = getUserId(e)
  if (nonEmpty(userId)) return { type: 'private', id: String(userId) }
  return null
}

const pruneShares = () => {
  const now = Date.now()
  for (const [key, share] of shares) {
    if (share.expiresAt <= now) shares.delete(key)
  }
  while (shares.size > MAX_SHARES) {
    const oldest = shares.keys().next().value
    shares.delete(oldest)
  }
}

/**
 * 记录一次成功发送的视频消息，供其他会话转发复用。
 * @param {string} cacheKey 视频缓存 key（含档位）
 * @param {*} e 发送成功的事件
 * @param {string|number} messageId 视频消息 ID
 */
export const rememberVideoMessage = (cacheKey, e, messageId) => {
  if (!cacheKey || !nonEmpty(messageId)) return
  const scope = resolveScope(e)
  if (!scope) return
  shares.set(String(cacheKey), {
    messageId,
    scope,
    botKey: getBotKey(e),
    expiresAt: Date.now() + SHARE_TTL_MS
  })
  pruneShares()
}

const isApiSuccess = (res) => {
  if (res === false || res === null || res === undefined) return false
  if (res === true) return true
  if (typeof res === 'object') {
    if (res.status === 'ok' || res.retcode === 0 || res.success === true) return true
    return res.message_id != null || res.data?.message_id != null
  }
  return true
}

const isUnsupportedError = (error) => /unsupported|not\s*supported|not\s*implemented|unimplemented|invalid\s*action|bad\s*action|不支持|未实现|未知\s*action/i.test(String(error?.message || error || ''))

/** 数字 ID 转回数字，其余保持字符串 */
const toParamId = (id) => /^\d+$/.test(id) ? Number(id) : id

/**
 * 尝试把已发送的视频消息转发到当前会话。
 * @param {*} e 当前事件
 * @param {string} cacheKey 视频缓存 key
 * @returns {Promise<boolean>} 是否已通过转发完成发送
 */
export const tryForwardVideoMessage = async (e, cacheKey) => {
  if (!cacheKey) return false
  const key = String(cacheKey)
  const share = shares.get(key)
  if (!share) return false
  if (share.expiresAt <= Date.now()) {
    shares.delete(key)
    return false
  }

  const target = resolveScope(e)
  if (!target) return false
  // 同一会话不转发（正常发送即可）
  if (target.type === share.scope.type && target.id === share.scope.id) return false

  const botKey = getBotKey(e)
  if (share.botKey && botKey && share.botKey !== botKey) return false
  if ((unsupportedUntil.get(botKey) || 0) > Date.now()) return false
  if (typeof e?.bot?.sendApi !== 'function') return false

  const action = target.type === 'group' ? 'forward_group_single_msg' : 'forward_friend_single_msg'
  const params = target.type === 'group'
    ? { group_id: toParamId(target.id), message_id: share.messageId }
    : { user_id: toParamId(target.id), message_id: share.messageId }

  try {
    const res = await e.bot.sendApi(action, params)
    if (isApiSuccess(res)) {
      logger.debug(`[视频转发] 复用已发送视频 ${share.messageId} -> ${target.type}:${target.id}`)
      return true
    }
    const reason = typeof res === 'object' ? JSON.stringify(res) : String(res)
    if (isUnsupportedError(reason)) {
      unsupportedUntil.set(botKey, Date.now() + UNSUPPORTED_TTL_MS)
      logger.info(`[视频转发] 适配器不支持 ${action}，后续回退普通上传`)
    }
    logger.debug(`[视频转发] 转发未成功，回退普通上传: ${reason}`)
    return false
  } catch (error) {
    if (isUnsupportedError(error)) {
      unsupportedUntil.set(botKey, Date.now() + UNSUPPORTED_TTL_MS)
      logger.info(`[视频转发] 适配器不支持 ${action}，后续回退普通上传`)
    }
    logger.debug(`[视频转发] 转发失败，回退普通上传: ${error?.message || error}`)
    return false
  }
}
