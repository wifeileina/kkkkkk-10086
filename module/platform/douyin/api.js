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
