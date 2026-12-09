import Config from './Config.js'

/** 平台 API 公共请求配置（超时 / UA / 代理），供各平台 api.js 复用 */
export const buildPlatformRequestConfig = () => ({
  timeout: Config.request?.timeout || 15000,
  headers: {
    'User-Agent': Config.request?.['User-Agent']
  },
  proxy: Config.request?.proxy?.switch
    ? {
      host: Config.request.proxy.host,
      port: Number(Config.request.proxy.port),
      protocol: Config.request.proxy.protocol,
      auth: Config.request.proxy.auth
    }
    : false
})

/**
 * 生成平台 API 参数归一化函数：兼容「cookie 字符串 + options」与「options」两种调用形态。
 * @param {'douyin'|'bilibili'|'kuaishou'|'xiaohongshu'} cookieKey
 * @returns {(arg1?: string | Record<string, any>, arg2?: Record<string, any>) => { cookie: string, options: Record<string, any> }}
 */
export const createNormalizeArgs = (cookieKey) => (arg1, arg2) => {
  if (typeof arg1 === 'string') {
    return {
      cookie: arg1,
      options: arg2 || {}
    }
  }
  return {
    cookie: Config.cookies?.[cookieKey] || '',
    options: arg1 || {}
  }
}
