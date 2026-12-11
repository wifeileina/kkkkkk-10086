/**
 * 评论数量配置解析。
 *
 * 配置面板里的 num() 会把空值归一成 0，而 0 在评论语义里是「不发送评论图」。
 * 因此这里不能用 `|| 5`：否则用户明确填 0 会被重新拉回默认值 5。
 * 只跳过 null / undefined，保留 0；旧配置名作为兜底。
 *
 * @param {...any} values 按优先级排列的配置值
 * @returns {number}
 */
const DEFAULT_COMMENT_LIMIT = 5

export const resolveCommentLimit = (...values) => {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue
    const limit = Number(value)
    if (Number.isFinite(limit)) return Math.max(0, Math.trunc(limit))
  }
  return DEFAULT_COMMENT_LIMIT
}
