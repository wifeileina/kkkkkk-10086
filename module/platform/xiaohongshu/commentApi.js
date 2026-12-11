import { Xhshow } from '@ikenxuan/xhshow-ts'
import { Networks } from '../../utils/Networks.js'

const COMMENT_PATH = '/api/sns/web/v2/comment/page'
const SUB_COMMENT_PATH = '/api/sns/web/v2/comment/sub/page'
const API_HOST = 'https://edith.xiaohongshu.com'
const REFERER = 'https://www.xiaohongshu.com/'
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
const IMAGE_FORMATS = 'jpg,webp,avif'

// 小红书评论接口的 X-S 签名依赖新版载荷，使用 xhshow 1.2.x 才能通过校验；
// amagi 内置的签名版本较旧且 GET 不带查询参数，直连会返回 406。
const signer = new Xhshow()

/** 发起一次带完整签名的评论接口请求；低频调用，用完立即释放 keep-alive 连接 */
const requestSignedJson = async ({ path, params, query, cookie, timeout }) => {
  const headers = {
    ...signer.signHeadersGet(path, cookie, 'xhs-pc-web', params),
    Accept: 'application/json, text/plain, */*',
    Referer: REFERER,
    'User-Agent': USER_AGENT,
    Cookie: cookie
  }
  const networks = new Networks({
    url: `${API_HOST}${path}?${query}`,
    headers,
    type: 'json',
    timeout
  })
  try {
    return (await networks.request())?.data
  } finally {
    networks.httpAgent.destroy()
    networks.httpsAgent.destroy()
  }
}

const buildCommentQuery = ({ noteId, cursor, xsecToken }) =>
  `note_id=${noteId}&cursor=${encodeURIComponent(cursor)}&top_comment_id=&image_formats=${IMAGE_FORMATS}&xsec_token=${encodeURIComponent(xsecToken)}`

const buildSubCommentQuery = ({ noteId, rootCommentId, cursor, xsecToken }) =>
  `note_id=${noteId}&root_comment_id=${encodeURIComponent(rootCommentId)}&cursor=${encodeURIComponent(cursor)}&image_formats=${IMAGE_FORMATS}&xsec_token=${encodeURIComponent(xsecToken)}`

/** 拉取一条主评论下的楼中楼（小红书只支持一层，接口会返回该主评论下的全部回复） */
const fetchSubComments = async ({ noteId, rootCommentId, xsecToken, cookie, limit, timeout }) => {
  const comments = []
  const seen = new Set()
  let cursor = ''
  for (let page = 0; page < 5 && comments.length < limit; page++) {
    const payload = await requestSignedJson({
      path: SUB_COMMENT_PATH,
      params: { note_id: noteId, root_comment_id: rootCommentId, cursor, image_formats: IMAGE_FORMATS, xsec_token: xsecToken },
      query: buildSubCommentQuery({ noteId, rootCommentId, cursor, xsecToken }),
      cookie,
      timeout
    })
    if (payload?.code !== 0) throw new Error(`小红书楼中楼接口返回 code ${payload?.code ?? '未知'}`)
    const list = payload?.data?.comments
    if (!Array.isArray(list) || !list.length) break
    for (const item of list) {
      const id = item?.id || item?.comment_id
      if (id && seen.has(id)) continue
      if (id) seen.add(id)
      comments.push(item)
      if (comments.length >= limit) break
    }
    const nextCursor = payload.data.cursor
    if (!payload.data.has_more || !nextCursor || nextCursor === cursor) break
    cursor = nextCursor
  }
  return comments.slice(0, limit)
}

/**
 * 获取小红书笔记评论（带完整签名，支持按 cursor 翻页）。
 * @param {{ noteId: string, xsecToken?: string, cookie?: string, limit?: number, subLimit?: number, subDepth?: number, timeout?: number }} options
 * @returns {Promise<Array<any>>} 评论数组
 */
export const fetchXiaohongshuComments = async ({
  noteId,
  xsecToken = '',
  cookie = '',
  limit = 20,
  subLimit = 0,
  subDepth = 0,
  timeout = 15000
}) => {
  if (!noteId) return []
  const comments = []
  const seen = new Set()
  let cursor = ''

  for (let page = 0; page < 10 && comments.length < limit; page++) {
    const payload = await requestSignedJson({
      path: COMMENT_PATH,
      params: { note_id: noteId, cursor, top_comment_id: '', image_formats: IMAGE_FORMATS, xsec_token: xsecToken },
      query: buildCommentQuery({ noteId, cursor, xsecToken }),
      cookie,
      timeout
    })
    if (payload?.code !== 0) throw new Error(`小红书评论接口返回 code ${payload?.code ?? '未知'}`)
    const list = payload?.data?.comments
    if (!Array.isArray(list) || !list.length) break
    for (const item of list) {
      const id = item?.id || item?.comment_id
      if (id && seen.has(id)) continue
      if (id) seen.add(id)
      comments.push(item)
      if (comments.length >= limit) break
    }
    const nextCursor = payload.data.cursor
    if (!payload.data.has_more || !nextCursor || nextCursor === cursor) break
    cursor = nextCursor
  }

  const topComments = comments.slice(0, limit)
  // 楼中楼：数量与深度都大于 0 时才补拉；深度用于控制是否展示下一级
  if (subLimit > 0 && subDepth > 0) {
    const enrich = async (comment) => {
      const rootId = comment.id || comment.comment_id
      if (!rootId || !(Number(comment.sub_comment_count) > 0)) return
      try {
        const fetched = await fetchSubComments({ noteId, rootCommentId: rootId, xsecToken, cookie, limit: subLimit, timeout })
        if (!fetched.length) return
        const merged = Array.isArray(comment.sub_comments) ? [...comment.sub_comments] : []
        const seenSub = new Set(merged.map(item => String(item.id || item.comment_id)))
        for (const item of fetched) {
          const id = String(item.id || item.comment_id)
          if (seenSub.has(id)) continue
          seenSub.add(id)
          merged.push(item)
        }
        comment.sub_comments = merged.slice(0, subLimit)
      } catch (error) {
        logger.warn(`[小红书] 获取评论 ${rootId} 的楼中楼失败: ${error?.message || error}`)
      }
    }
    // 控制并发，避免一次性请求过多触发风控
    for (let i = 0; i < topComments.length; i += 3) {
      await Promise.all(topComments.slice(i, i + 3).map(enrich))
    }
  }

  return topComments
}
