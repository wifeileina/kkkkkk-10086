import { DouyinMethodToFetcher, douyinFetcher } from '@ikenxuan/amagi'
import { buildPlatformRequestConfig as buildRequestConfig, createNormalizeArgs } from '../../utils/ApiClient.js'

const normalizeArgs = createNormalizeArgs('douyin')

/**
 * Compatibility wrapper for the removed amagi v5 `getDouyinData` API.
 * Keep the old call shape inside this plugin, but dispatch to v6 fetcher methods.
 *
 * @param {string} method Chinese Douyin method name used by older amagi APIs.
 * @param {string | Record<string, any>} [arg1] Cookie or request options.
 * @param {Record<string, any>} [arg2] Request options when arg1 is cookie.
 * @returns {Promise<any>}
 */
export const getDouyinData = async (method, arg1, arg2) => {
  const fetcherMethod = DouyinMethodToFetcher[method]
  if (!fetcherMethod || typeof douyinFetcher[fetcherMethod] !== 'function') {
    throw new Error(`Unsupported Douyin API method: ${method}`)
  }

  const { cookie, options } = normalizeArgs(arg1, arg2)
  return await douyinFetcher[fetcherMethod](options, cookie, buildRequestConfig())
}

/**
 * 获取抖音评论的子评论列表。
 * @param {{ aweme_id: string, comment_id: string, number: number }} params
 * @param {string} [cookie]
 * @returns {Promise<any>}
 */
export const getDouyinCommentReplies = async (params, cookie = '') => {
  if (typeof douyinFetcher.fetchCommentReplies !== 'function') {
    throw new Error('当前 amagi 版本不支持获取抖音子评论')
  }
  return await douyinFetcher.fetchCommentReplies({
    ...params,
    typeMode: 'strict'
  }, cookie, buildRequestConfig())
}
