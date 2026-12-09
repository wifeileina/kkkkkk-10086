import { BilibiliMethodToFetcher, bilibiliFetcher, getEnglishMethodName } from '@ikenxuan/amagi'
import { buildPlatformRequestConfig as buildRequestConfig, createNormalizeArgs } from '../../utils/ApiClient.js'

const normalizeArgs = createNormalizeArgs('bilibili')

/**
 * Compatibility wrapper for the removed amagi v5 `getBilibiliData` API.
 * Keep the old call shape inside this plugin, but dispatch to v6 fetcher methods.
 *
 * @param {string} method Chinese Bilibili method name used by older amagi APIs.
 * @param {string | Record<string, any>} [arg1] Cookie or request options.
 * @param {Record<string, any>} [arg2] Request options when arg1 is cookie.
 * @returns {Promise<any>}
 */
export const getBilibiliData = async (method, arg1, arg2) => {
  const fetcherMethod = getEnglishMethodName('bilibili', method) || BilibiliMethodToFetcher[method]
  if (!fetcherMethod || typeof bilibiliFetcher[fetcherMethod] !== 'function') {
    throw new Error(`Unsupported Bilibili API method: ${method}`)
  }

  const { cookie, options } = normalizeArgs(arg1, arg2)
  return await bilibiliFetcher[fetcherMethod](options, cookie, buildRequestConfig())
}
