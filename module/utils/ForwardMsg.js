import fs from 'node:fs'
import Config from './Config.js'

// QQ 合并转发单条上限 100 个节点，标题（description）本身占 1 个节点，
// 故每批最多塞 99 条消息，超过则拆分出下一个合并转发。
export const MAX_FORWARD_NODES = 100
export const MAX_FORWARD_MESSAGES = MAX_FORWARD_NODES - 1

// OneBot/QQBot 适配器在发送合并转发时，会把节点里带 file/base64 的段内联转成 base64 字符串。
// 多个大体积本地视频（如实况图）会让单个转发帧超过 NapCat 反向 WS 的 100MB maxPayload 而断开。
// 因此除按条数限外，还需按估算字节预算切批，保证任一帧都远低于 100MB。
export const MAX_FORWARD_BYTES = 40 * 1024 * 1024

const estimateWeight = (msg) => {
  const files = new Set()
  const walk = (o) => {
    if (!o || typeof o !== 'object') return
    if (typeof o.file === 'string' && o.file) files.add(o.file)
    for (const k of Object.keys(o)) {
      if (k !== 'file') walk(o[k])
    }
  }
  walk(msg)
  let weight = Buffer.byteLength(JSON.stringify(msg ?? ''))
  for (const file of files) {
    let local = file
    if (local.startsWith('file://')) local = local.slice('file://'.length)
    if (local.startsWith('base64://')) {
      weight += Buffer.byteLength(local) * 0.75 // base64 字符串 → 原始字节
    } else {
      try {
        const stat = fs.statSync(local)
        if (stat.isFile()) weight += stat.size
      } catch { /* 远程/不存在时以 JSON 长度计 */ }
    }
  }
  return weight
}

const makeBatches = (list, limit, byteLimit) => {
  if (list.length <= limit && list.reduce((a, m) => a + estimateWeight(m), 0) <= byteLimit) {
    return [list]
  }
  const weights = list.map(estimateWeight)
  const batches = []
  let cur = []
  let curSize = 0
  for (let i = 0; i < list.length; i++) {
    const msg = list[i]
    const w = weights[i]
    if ((cur.length >= limit) || (cur.length && curSize + w > byteLimit)) {
      batches.push(cur)
      cur = []
      curSize = 0
    }
    cur.push(msg)
    curSize += w
  }
  if (cur.length) batches.push(cur)
  return batches
}

/** 默认转发身份：与已停用的示例插件「合并转发自定义昵称」保持一致 */
const DEFAULT_FORWARD_NAME = '小卡'
const DEFAULT_FORWARD_UIN = '2821678322'

/**
 * 合并转发节点的显示身份。
 * - app.fakeForward 开启：使用触发者身份（群名片 / 昵称 + QQ 号，头像随 QQ 号）；
 * - 未开启：使用默认身份（默认昵称 + 默认 QQ 号头像）。
 * @param {*} e 消息事件
 * @returns {{name: string, uin: string}}
 */
const resolveForwardIdentity = (e) => {
  if (Config.app?.fakeForward === true) {
    const uin = String(e?.user_id ?? e?.sender?.user_id ?? '').trim()
    if (uin) {
      const name = String(e?.sender?.card || e?.sender?.nickname || e?.nickname || uin).trim() || uin
      return { name, uin }
    }
  }
  return { name: DEFAULT_FORWARD_NAME, uin: DEFAULT_FORWARD_UIN }
}

/**
 * 构造带昵称 / 头像的转发节点。
 * OneBotv11 适配器按 node.nickname / node.user_id 生成每条节点的展示身份，
 * 自定义 user_id 即对应 QQ 头像，因此这里显式写入身份而不是交给框架匿名处理。
 */
const buildForwardNodes = (e, msgs, dec) => {
  const identity = resolveForwardIdentity(e)
  const time = Math.floor(Date.now() / 1000)
  const nodes = []
  if (dec) nodes.push({ message: dec })
  for (const message of Array.isArray(msgs) ? msgs : [msgs]) nodes.push({ message })
  return nodes.map((node) => ({
    ...node,
    nickname: identity.name,
    user_id: identity.uin,
    time
  }))
}

/** 转成适配器可发送的转发元素；适配器自带 makeForwardMsg 时优先复用 */
const toForwardElement = (e, nodes) => {
  if (e?.group?.makeForwardMsg) return e.group.makeForwardMsg(nodes)
  if (e?.friend?.makeForwardMsg) return e.friend.makeForwardMsg(nodes)
  return { type: 'node', data: nodes }
}

/**
 * 按 QQ 合并转发上限分批构造转发消息（同时按条数与字节预算切批）
 * @param {*} e 消息事件（或 Bot 实例）
 * @param {Array} msgs 消息元素数组
 * @param {string} dec 转发描述（标题）
 * @param {number} [limit] 每批最大消息条数，默认 99（标题节点外留 1 位）
 * @param {number} [byteLimit] 每批最大估算字节，默认 40MB
 * @param {{titleOnce?: boolean}} [options] 标题是否只放在第一批，默认 false
 * @returns {Promise<Array>} 合并转发元素数组，每个元素可直接 e.reply / sendMsg
 */
export const makeForwardMsg = (e, msgs, dec) => toForwardElement(e, buildForwardNodes(e, msgs, dec))

/**
 * 构造合并转发标题：@作者 描述 #标签，空字段自动省略。
 * 抖音与小红书的转发标题格式一致，统一在此实现，避免平台各自维护。
 * @param {{ author?: string, description?: string, tags?: string[] }} nameParts
 * @returns {string}
 */
export const buildForwardTitle = ({ author, description, tags } = {}) => {
  const list = Array.isArray(tags) ? tags : []
  return [`@${author || '未知用户'}`, description, list.map((tag) => `#${tag}`).join(' ')]
    .filter(Boolean)
    .join(' ')
}

export const makeForwardMsgBatched = async (e, msgs, dec, limit = MAX_FORWARD_MESSAGES, byteLimit = MAX_FORWARD_BYTES, options = {}) => {
  const list = Array.isArray(msgs) ? msgs : [msgs]
  const batches = makeBatches(list, limit, byteLimit)
  const total = batches.length
  const result = []
  for (let i = 0; i < total; i++) {
    const chunk = batches[i]
    const batchName = options.titleOnce ? '合辑内容' : dec
    const batchLabel = total > 1 ? `${batchName} (${i + 1}/${total})` : null
    const title = options.titleOnce ? (i === 0 ? dec : undefined) : (batchLabel ? batchLabel : dec)
    const messages = options.titleOnce && batchLabel ? [batchLabel, ...chunk] : chunk
    result.push(await toForwardElement(e, buildForwardNodes(e, messages, title)))
  }
  return result
}