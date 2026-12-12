import Client, { bilibiliErrorCodeMap } from '@ikenxuan/amagi'
import { getBilibiliData as fetchBilibiliData } from '../platform/bilibili/api.js'
import { getDouyinData as fetchDouyinData } from '../platform/douyin/api.js'
import { Networks, baseHeaders } from './Networks.js'
import { createTempVideoTitle } from './DownloadSupport.js'
import { canBypassSizeLimit } from './ParsePermission.js'
import { markParseFailed } from './EmojiReaction.js'
import { getCachedVideo, setCachedVideo, runSingleFlight } from './ResourceCache.js'
import { tryForwardVideoMessage, rememberVideoMessage } from './VideoForward.js'
import { mergeFile } from './FFmpeg.js'
import cfg from '../../../../lib/config/config.js'
import { Render } from './Render.js'
import Version from './Version.js'
import Config from './Config.js'
import Common from './Common.js'
import axios from 'axios'
import fs from 'fs'
import path from 'node:path'
import { isFileSendMode, buildMediaName, sendLocalFile, toFileUrl } from './FileSend.js'

// QQBot（官方 bot）会上传前自己抓取视频 URL 转 base64（裸请求、无平台特定请求头）。
// 抖音等平台直链对裸请求会返回 403，故发送前用同样方式探测该 URL 能否公开抓取；
// 抓不了则退回本地下载后上传本地文件（SDK 直接读本地文件，不经过网络，不会 403）。
const isUrlBareFetchable = async (url) => {
  try {
    const res = await axios.get(String(url || ''), {
      responseType: 'arraybuffer',
      timeout: 12000,
      maxRedirects: 5,
      decompress: true
    })
    return res.status >= 200 && res.status < 300
  } catch {
    return false
  }
}

// 同一视频并发转发到多群时，NapCat 端会按视频内容生成同一张缩略图并读写同一路径，
// 无论走 URL 直发还是本地文件上传都会撞 Windows 文件锁（EBUSY），因此按视频内容标识串行化真正的发送步骤
const videoUploadLocks = new Map()
const withVideoUploadLock = (key, fn) => {
  const prev = videoUploadLocks.get(key) || Promise.resolve()
  const cur = prev.then(fn, fn)
  const tail = cur.catch(() => {})
  videoUploadLocks.set(key, tail)
  return cur.finally(() => {
    if (videoUploadLocks.get(key) === tail) videoUploadLocks.delete(key)
  })
}

// URL 直发与本地文件上传对同一视频会命中同一张缩略图，必须共用同一把锁，故统一按视频链接作 key
const videoLockKey = (videoUrl, fallbackPath) => (videoUrl ? `video:${videoUrl}` : `file:${fallbackPath}`)

// EBUSY：NapCat 同视频缩略图并发撞锁；rich media transfer failed：QQ 富媒体上传瞬时失败/风控——两者都可短重试
const isRetriableVideoError = (error) =>
  /EBUSY|resource busy or locked|rich media transfer failed/i.test(String(error?.message || error))

// 串行 + 短重试地发送视频段。e.reply 会把错误吞成 { error: [err] } 而不抛出，
// 因此「抛出的异常」和「被吞进返回值的错误」两种失败形态都要识别并重试。
const sendVideoWithRetry = async (lockKey, sendFn) => {
  return await withVideoUploadLock(lockKey, async () => {
    for (let attempt = 0; ; attempt++) {
      let status
      try {
        status = await sendFn()
      } catch (error) {
        if (!isRetriableVideoError(error) || attempt >= 3) throw error
        logger.warn(`视频发送遇上传占用/富媒体失败，${attempt + 1}秒后重试`)
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)))
        continue
      }
      if (status?.message_id) return status
      const swallowed = status?.error?.[0] || status?.error
      if (isRetriableVideoError(swallowed) && attempt < 3) {
        logger.warn(`视频发送遇上传占用/富媒体失败，${attempt + 1}秒后重试`)
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)))
        continue
      }
      return status
    }
  })
}

// 群文件上传大文件可能远超适配器默认超时（OneBotv11 为 60s），超时会 terminate 整条连接；
// 上传期间临时放宽该适配器超时，用引用计数保证并发上传不会互相提前还原
const adapterTimeoutBumps = new WeakMap()
const bumpAdapterTimeout = (adapter, timeout) => {
  if (!adapter || typeof adapter.timeout !== 'number') return () => {}
  const state = adapterTimeoutBumps.get(adapter) || { count: 0, base: adapter.timeout }
  if (state.count === 0) state.base = adapter.timeout
  state.count++
  adapterTimeoutBumps.set(adapter, state)
  adapter.timeout = Math.max(state.base, timeout)
  return () => {
    state.count--
    if (state.count <= 0) {
      adapterTimeoutBumps.delete(adapter)
      adapter.timeout = state.base
    }
  }
}

const buildApiErrorImage = async (platform, method, err) => {
  const error = err?.error || err?.data || {}
  return await Render('other/handlerError', {
    type: 'business_error',
    platform,
    method,
    timestamp: new Date().toLocaleString('zh-CN', { hour12: false }),
    frameworkVersion: Version.BotVersion,
    pluginVersion: Version.version,
    triggerCommand: error.requestUrl || error.request_url || '',
    error: {
      name: error.name || error.errorCode || error.code || 'APIError',
      message: error.message || error.errorDescription || err?.message || 'API 请求失败',
      stack: error.stack || error.amagiMessage || '',
      businessName: method
    }
  })
}

/**
 * 统计每个平台使用最多的机器人 ID 和使用次数
 * @typedef {Object} PlatformBotStats
 * @property {string} botId 机器人 ID
 * @property {number} count 使用次数
 */

/**
 * 上传文件选项
 * @typedef {Object} uploadFileOptions
 * @property {boolean} [useGroupFile] 是否使用群文件上传
 * @property {string} [message_id] 消息ID，如果有，则将使用该消息ID制作回复元素
 * @property {boolean} [active] 是否为主动消息
 * @property {Object} [activeOption] 主动消息参数
 * @property {string} activeOption.uin 机器人账号
 * @property {string} activeOption.group_id 群号
 * @property {boolean} [forceLocal] 是否强制下载到本地后发送
 */

/**
 * 文件名选项
 * @typedef {Object} title
 * @property {string} [originTitle] 文件名：自定义
 * @property {string} [timestampTitle] 文件名：tmp + 时间戳
 */

/**
 * 下载文件选项
 * @typedef {Object} downloadFileOptions
 * @property {string} video_url 视频链接
 * @property {title} title 文件名
 * @property {string} [filetype] 下载文件类型，默认为'.mp4'
 * @property {import('axios').AxiosRequestConfig['headers']} [headers] 自定义请求头，将使用该请求头下载文件
 * @property {boolean} [isLiveStream] 是否为直播流
 * @property {number} [liveStreamMaxSize] 直播流最大下载大小(字节)
 */

/**
 * 文件信息
 * @typedef {Object} fileInfo
 * @property {string} filepath 视频文件的绝对路径
 * @property {number} totalBytes 视频文件大小
 * @property {string} [originTitle] 文件名：自定义
 * @property {string} [timestampTitle] 文件名：tmp + 时间戳
 */

/**
 * HTTP请求方法类型
 * @typedef {'GET'|'POST'|'PUT'|'DELETE'|'PATCH'|'HEAD'|'OPTIONS'} Method
 */

/**
 * 表示HTTP请求方法的请求头类型
 * @typedef {Object} MethodsHeaders
 * @remarks
 * 这是一个部分类型，将HTTP方法映射到对应的AxiosHeaders类型
 * @property {import('axios').AxiosHeaders} [get] GET方法请求头
 * @property {import('axios').AxiosHeaders} [post] POST方法请求头
 * @property {import('axios').AxiosHeaders} [put] PUT方法请求头
 * @property {import('axios').AxiosHeaders} [delete] DELETE方法请求头
 * @property {import('axios').AxiosHeaders} [patch] PATCH方法请求头
 * @property {import('axios').AxiosHeaders} [head] HEAD方法请求头
 * @property {import('axios').AxiosHeaders} [options] OPTIONS方法请求头
 * @property {import('axios').AxiosHeaders} common 通用请求头
 */

/**
 * 下载文件配置选项
 * @typedef {Object} downLoadFileOptions
 * @property {string} title 文件名
 * @property {import('axios').RawAxiosRequestHeaders & import('./index.js').MethodsHeaders | import('axios').AxiosHeaders} [headers] 用于下载文件的请求头
 * @property {boolean} [isLiveStream] 是否为直播流
 * @property {number} [liveStreamMaxSize] 直播流最大下载大小(字节)
 * @default {}
 */

export class Base {
  /** @type {import('axios').AxiosRequestConfig['headers']} */
  headers
  /** @type {ReturnType<typeof Client>} */
  amagi
  /**
   * @param {*} e 消息对象
   */
  constructor(e) {
    this.e = e
    /** @type {import('axios').AxiosRequestConfig['headers']} */
    this.headers = baseHeaders
    const client = Client({
      cookies: {
        douyin: Config.cookies.douyin,
        bilibili: Config.cookies.bilibili,
        kuaishou: Config.cookies.kuaishou,
        xiaohongshu: Config.cookies.xiaohongshu
      },
      request: {
        timeout: Config.request?.timeout || 15000,
        headers: { 'User-Agent': Config.request?.['User-Agent'] || this.headers?.['User-Agent'] },
        proxy: Config.request?.proxy?.switch ? {
          host: Config.request.proxy.host,
          port: parseInt(Config.request.proxy.port),
          protocol: Config.request.proxy.protocol,
          auth: Config.request.proxy.auth
        } : false
      }
    })

    // 使用Proxy包装amagi客户端
    this.amagi = new Proxy(client, {
      get(/** @type {ReturnType<typeof Client>} */ target, /** @type {keyof ReturnType<typeof Client>} */ prop) {
        const method = prop === 'getBilibiliData'
          ? fetchBilibiliData
          : prop === 'getDouyinData'
            ? fetchDouyinData
            : target[prop]
        if (typeof method === 'function') {
          return async (/** @type {any} */ ...args) => {
            const result = await Function.prototype.apply.call(method, target, args)

            // 返回值检查逻辑
            if (!result) {
              logger.warn(`Amagi API调用 (${String(prop)}) 返回了空值`)
              return result
            }

            // 检查抖音数据返回结构
            if (prop === 'getDouyinData' && (result.code !== 200)) {
              /** @type {import('@ikenxuan/amagi').ApiResponse<import('@ikenxuan/amagi').APIErrorType<'douyin'>>} */
              const err = result
              // 聚合接口失败通常可由分享页降级成功，群聊不提前发错误图，避免"先报错图、后解析成功"，交由降级链路处理
              if (Object.keys(e).length === 0) {
                const img = await buildApiErrorImage('douyin', String(prop), err)
                await sendMasterMessage('douyin', img)
              }
              throw new Error(err.message)
            }

            // 检查哔哩哔哩数据返回结构
            if (prop === 'getBilibiliData' && result.code in bilibiliErrorCodeMap) {
              /** @type {import('@ikenxuan/amagi').ApiResponse<import('@ikenxuan/amagi').APIErrorType<'bilibili'>>} */
              const err = result
              const voucher = err?.data?.data?.v_voucher || err?.error?.data?.data?.v_voucher
              if (err.code === -352 && voucher && Object.keys(e).length !== 0) {
                const riskError = new Error(err.message || 'B站风控验证')
                Object.assign(riskError, {
                  code: err.code,
                  platform: 'bilibili',
                  data: err.data || err.error,
                  rawError: err
                })
                throw riskError
              }
              const img = await buildApiErrorImage('bilibili', String(prop), err)
              if (Object.keys(e).length === 0) {
                await sendMasterMessage('bilibili', img)
                throw new Error(err.message)
              }
              await e.reply(img)
              throw new Error(err.message)
            }
            return result
          }
        }
        return method
      }
    })
  }

  /**
   * 获取适配器名称
   * @returns {string} 返回适配器名称，如 'ICQQ', 'LagrangeCore', 'QQBot', 'OneBotv11' 等
   */
  get botadapter() {
    // 定义不同机器人版本对应的适配器检查规则
    const adapters = {
      // Miao-Yunzai 版本的适配器检查规则
      'Miao-Yunzai': {
        'ICQQ': () => this.e?.bot?.online_status !== 0,
        'LagrangeCore': () => this.e?.bot?.adapter === 'LagrangeCore',
        'QQBot': () => this.e?.bot?.adapter === 'QQBot',
        'OneBotv11': () => this.e?.bot?.adapter === 'OneBotv11'
      },
      // TRSS-Yunzai 版本的适配器检查规则
      'TRSS-Yunzai': {
        'ICQQ': () => this.e?.bot?.adapter?.name === 'ICQQ',
        'QQBot': () => this.e?.bot?.adapter?.name === 'QQBot',
        'OneBotv11': () => this.e?.bot?.adapter?.name === 'OneBotv11',
        'LagrangeCore': () => this.e?.bot?.adapter?.name === 'Lagrange',
        'KOOKBot': () => this.e?.bot?.adapter?.name === 'KOOKBot'
      }
    }

    // 特殊处理 TRSS-Yunzai 的 OneBotv11 情况
    if (Version.BotName === 'TRSS-Yunzai' && this?.e?.bot?.adapter?.name === 'OneBotv11') {
      // 判断是否为 Lagrange.OneBot 版本
      return this.e?.bot?.version?.app_name === 'Lagrange.OneBot' ? 'Lagrange.OneBot' : 'OneBotv11'
    }

    // 查找匹配的适配器，优先使用对应版本的适配器检查规则，如果没有则使用 Miao-Yunzai 的规则
    const botAdapters = adapters[Version.BotName] || adapters['Miao-Yunzai']
    // 遍历适配器检查规则，返回第一个匹配的适配器名称
    for (const [adapterName, checkFn] of Object.entries(botAdapters)) {
      if (checkFn()) {
        return adapterName
      }
    }

    // 默认返回 ICQQ
    return 'ICQQ'
  }

  /**
   * 处理转发消息
   * @param {*} forwardmsg - 转发消息内容
   * @returns {*} 处理后的消息或null
   */
  resultMsg(forwardmsg) {
    // Miao-Yunzai的处理
    if (Version.BotName === 'Miao-Yunzai') {
      return this.botadapter === 'OneBotv11' ? null : forwardmsg
    }

    // TRSS-Yunzai的处理
    if (Version.BotName === 'TRSS-Yunzai') {
      // 这些适配器支持转发消息
      const supportedAdapters = ['ICQQ', 'LagrangeCore', 'QQBot', 'OneBotv11']
      return supportedAdapters.includes(this.botadapter) ? forwardmsg : null
    }

    // 其他情况默认返回转发消息
    return forwardmsg
  }

  /**
   *
   * @param {Array<any>|string} msg 消息
   * @param {Array<any>} btns 按钮数组
   * @returns
   */
  mkMsg(msg, btns = []) {
    if (!Array.isArray(msg)) {
      msg = [msg]
    }
    if (btns.length > 0) {
      const buttonResult = this.mkbutton(btns)
      if (buttonResult) {
        return [...msg, buttonResult]
      } else return msg
    } else return msg.flat(Infinity)
  }

  /**
   * 创建按钮
   * @param {Array<any>} btn - 按钮数组
   * @returns {Object|null} 返回按钮对象或null
   */
  // cSpell:ignore mkbutton
  mkbutton(btn) {
    // Miao-Yunzai和yunzai的处理
    if (['Miao-Yunzai', 'yunzai'].includes(Version.BotName)) {
      // 只有QQBot适配器且markdown配置允许时才创建按钮
      if (this.botadapter === 'QQBot' && this.e.bot.config?.markdown?.type !== 0) {
        return Bot?.Button(btn)
      }
      return null
    }

    // TRSS-Yunzai的处理
    if (Version.BotName === 'TRSS-Yunzai') {
      return segment.button(btn)
    }

    // 其他情况返回null
    return null
  }

}

/**
 * 统计推送列表中每个平台使用最多的机器人
 * @param {import('./Config.js').PushlistConfig} pushList 推送列表配置
 * @returns {{douyin: PlatformBotStats, bilibili: PlatformBotStats}} 返回每个平台使用最多的机器人统计
 */
export const statBotId = (pushList) => {
  const platformBotCount = {
    douyin: new Map(),
    bilibili: new Map()
  }

  // 统计抖音平台机器人使用次数
  pushList.douyin?.forEach(item => {
    item.group_id.forEach(gid => {
      const botId = gid.split(':')[1]
      platformBotCount.douyin.set(botId, (platformBotCount.douyin.get(botId) ?? 0) + 1)
    })
  })

  // 统计B站平台机器人使用次数
  pushList.bilibili?.forEach(item => {
    item.group_id.forEach(gid => {
      const botId = gid.split(':')[1]
      platformBotCount.bilibili.set(botId, (platformBotCount.bilibili.get(botId) ?? 0) + 1)
    })
  })

  // 获取抖音平台使用最多的机器人
  let douyinMaxCount = 0
  let douyinMostFrequentBot = ''
  platformBotCount.douyin.forEach((count, botId) => {
    if (count > douyinMaxCount) {
      douyinMaxCount = count
      douyinMostFrequentBot = botId
    }
  })

  // 获取B站平台使用最多的机器人
  let biliMaxCount = 0
  let biliMostFrequentBot = ''
  platformBotCount.bilibili.forEach((count, botId) => {
    if (count > biliMaxCount) {
      biliMaxCount = count
      biliMostFrequentBot = botId
    }
  })

  return {
    douyin: {
      botId: douyinMostFrequentBot,
      count: douyinMaxCount
    },
    bilibili: {
      botId: biliMostFrequentBot,
      count: biliMaxCount
    }
  }
}

/**
 * 发送错误消息给主人
 * @param {'douyin'|'bilibili'} platform 平台名称
 * @param {*} img 错误图片
 */
const sendMasterMessage = async (platform, img) => {
  if (Version.BotName === 'TRSS-Yunzai') {
    await Bot?.sendMasterMsg(['推送任务出错！请即时解决以消除警告', img])
  } else {
    const botId = statBotId(Config.pushlist)
    const masterList = cfg.masterQQ
    for (const masterQQ of masterList) {
      await Bot?.[botId[platform].botId]?.pickFriend(masterQQ)?.sendMsg(['推送任务出错！请即时解决以消除警告', img])
    }
  }
}

/**
 * 直接发送远端视频地址。
 * @param {*} e 消息事件
 * @param {string} videoUrl 视频直链
 * @param {uploadFileOptions} [options] 上传参数
 * @returns {Promise<boolean>}
 */
const sendVideoUrl = async (e, videoUrl, options, onSent) => {
  if (!videoUrl) return false
  const isActiveMessage = options?.active && options?.activeOption
  const target = isActiveMessage && options?.activeOption?.uin
    ? Bot?.[options.activeOption.uin]?.pickGroup(options.activeOption.group_id)
    : e.isGroup ? e.group : e.friend

  try {
    const videoMessage = segment.video(videoUrl)
    // 走 target.sendMsg 而非 e.reply：框架的 e.reply 会把失败在 loader 层打成 ERROR 级「发送消息错误」，
    // 而 URL 直发失败（如抖音直链对裸抓取返回 403）是可恢复的——随后会回退本地下载上传，故自行捕获并降噪
    const send = isActiveMessage
      ? () => target?.sendMsg(videoMessage || videoUrl)
      : () => (target?.sendMsg ? target.sendMsg(videoMessage || videoUrl) : e.reply(videoMessage || videoUrl))
    const status = await sendVideoWithRetry(videoLockKey(videoUrl, videoUrl), send)
    if (status?.message_id) {
      try { onSent?.(status.message_id) } catch { /* 忽略 */ }
      return true
    }
    return false
  } catch (error) {
    logger.debug(`视频URL直发失败，回退本地下载上传: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/**
 * 上传视频文件
 * @param {*} e 消息事件
 * @param {fileInfo} file 包含本地视频文件信息的对象
 * @param {string} videoUrl 视频直链，无则传空字符串
 * @param {uploadFileOptions} [options] 上传参数
 * @returns {Promise<boolean>}
 */
export const uploadFile = async (e, file, videoUrl, options) => {
  // 文件发送模式：视频/合并结果直接按文件发送，文件名沿用「@作者-描述 #标签」规则
  if (isFileSendMode()) {
    const ext = path.extname(file.filepath) || '.mp4'
    const baseName = options?.fileName || buildMediaName(options?.nameParts || {})
    const fileName = `${baseName}${ext}`
    return await sendLocalFile(e, {
      filepath: file.filepath,
      fileName,
      active: options?.active,
      activeOption: options?.activeOption
    })
  }

  let newFileSize = file.totalBytes
  const isActiveMessage = options?.active && options?.activeOption

  // 视频压缩处理
  if (Config.upload?.compress && file.totalBytes > (Config.upload.compresstrigger || 100)) {
    const duration = await mergeFile('获取指定视频文件时长', { path: file.filepath, resultPath: '' })
    logger.warn(logger.yellow(`视频大小 (${file.totalBytes} MB) 触发压缩条件，正在压缩...`))

    // 发送压缩提示消息
    const compressMsg = `视频大小 (${file.totalBytes} MB) 触发压缩条件，正在压缩至${Config.upload.compressvalue} MB...`
    const msg1 = isActiveMessage && options?.activeOption
      ? await Bot?.[options.activeOption.uin]?.pickGroup(options.activeOption.group_id)?.sendMsg(compressMsg)
      : await e.reply(compressMsg)

    const startTime = Date.now()
    const targetBitrate = Common.calculateBitrate(Config.upload.compresstrigger || 80, Number(duration)) * 0.75
    const compressedPath = await mergeFile('压缩视频', {
      path: file.filepath,
      targetBitrate,
      resultPath: `${Common.tempDri.video}tmp_${Date.now()}.mp4`
    })
    file.filepath = String(compressedPath)

    newFileSize = await Common.getVideoFileSize(file.filepath)
    const compressTime = ((Date.now() - startTime) / 1000).toFixed(1)

    logger.debug(`压缩完成: ${file.totalBytes.toFixed(1)}MB → ${newFileSize.toFixed(1)}MB`)

    // 发送压缩结果消息
    const resultMsg = [`压缩完成: ${newFileSize.toFixed(1)}MB，耗时: ${compressTime}秒`, segment.reply(msg1.message_id)]
    if (isActiveMessage && options?.activeOption) {
      await Bot?.[options.activeOption.uin]?.pickGroup(options.activeOption.group_id)?.sendMsg(resultMsg)
    } else {
      await e.reply(resultMsg)
    }
  }

  // 获取适配器信息
  const base = new Base(e)
  const botAdapter = base.botadapter

  // 特殊处理
  if (Version.BotName === 'TRSS-Yunzai' && botAdapter === 'LagrangeCore') {
    logger.warn('TRSS-Yunzai & Lagrange插件暂不支持上传视频，请使用ws链接Lagrange.Onebot')
    return false
  }

  // 视频消息硬性体积上限：超过后 send_msg 必然失败/超时（NapCat 会 terminate 连接），
  // 故无论「使用群文件上传」开关是否开启，一律强制改走群文件，避免大文件走消息上传被卡死
  const msgSizeLimit = ['LagrangeCore', 'Lagrange.OneBot', 'OneBotv11', 'OneBot11', 'ICQQ'].includes(botAdapter) ? 102 : 75
  const useGroupFile = newFileSize > msgSizeLimit
    || options?.useGroupFile === true
    || (Config.upload?.usegroupfile && newFileSize > (Config.upload.groupfilevalue || 100))
  if (options) options.useGroupFile = useGroupFile

  // 文件处理
  let File
  const useBase64Video = Config.upload.videoSendMode === 'base64' || Config.upload.sendbase64
  // 群文件展示名沿用命名规则，避免把临时文件名 tmp_xxx.mp4 发出去
  const ext = path.extname(file.filepath) || '.mp4'
  const groupFileName = options?.fileName ? `${options.fileName}${ext}` : `${buildMediaName(options?.nameParts || {})}${ext}`
  if (useBase64Video && !useGroupFile) {
    File = `base64://${fs.readFileSync(file.filepath).toString('base64')}`
    logger.mark(`已开启base64转换...`)
  } else if (useGroupFile) {
    // OneBot 协议端（NapCat 等）常运行在另一台机器/系统上，读不到 Bot 侧本地路径，
    // 需先转成本框架的 HTTP 文件服务地址；ICQQ 与本进程同机，可直接用本地路径。
    // 大文件由协议端经 server.url 下载，耗时可能超过框架默认的 1 分钟保留时间，这里放宽到 10 分钟
    File = ['OneBotv11', 'OneBot11', 'Lagrange.OneBot'].includes(botAdapter)
      ? await toFileUrl(e, file.filepath, groupFileName, { time: 10 * 60 * 1000 })
      : file.filepath
  } else {
    File = `file://${file.filepath}`
  }
  Common.registerVideoPreview(file.filepath, Boolean(Config.app.removeCache))

  try {
    const msgType = isActiveMessage ? '主动' : '被动'
    const uploadType = useGroupFile ? '群文件' : '消息'
    logger.mark(`${msgType}消息: ${newFileSize.toFixed(1)}MB 通过${uploadType}上传`)

    const target = isActiveMessage && options?.activeOption?.uin
      ? Bot?.[options.activeOption.uin]?.pickGroup(options.activeOption.group_id)
      : e.isGroup ? e.group : e.friend

    if (useGroupFile) {
      // 群文件上传不重试：NapCat 的 upload_group_file 返回失败时可能已经传完了一部分，
      // 重试会向群里重复发送同一文件，故失败即报错
      return await withVideoUploadLock(videoLockKey(videoUrl, file.filepath), async () => {
        // 群文件上传大文件耗时可能远超适配器默认 60s 超时；一旦超时适配器会 terminate 整条连接
        // （日志表现为「请求超时」+ 后续回包变「未知消息」），故上传期间临时放宽该适配器超时
        const releaseTimeout = bumpAdapterTimeout(e?.bot?.adapter, 600000)
        try {
          await (botAdapter === 'ICQQ'
            ? target.fs?.upload(File)
            : ['LagrangeCore', 'OneBotv11', 'Lagrange.OneBot'].includes(botAdapter)
              ? target.sendFile?.(File, groupFileName)
              : target.sendMsg?.(segment.file(File, groupFileName)))
          return true
        } finally {
          releaseTimeout()
        }
      })
    } else {
      // 与 URL 直发共用同一把锁；e.reply 会吞掉错误，故重试逻辑需识别被吞的错误（见 sendVideoWithRetry）
      const status = await sendVideoWithRetry(
        videoLockKey(videoUrl, file.filepath),
        () => isActiveMessage ? target?.sendMsg(segment.video(File) || videoUrl) : e.reply(segment.video(File) || videoUrl)
      )
      // 重试后仍未发出：属真实发送失败（非体积等规则限制），标记解析失败以便贴哭泣表情
      if (!status?.message_id) {
        markParseFailed(e, '视频发送失败')
        return false
      }
      // 记录消息 ID，供其他群/会话直接转发复用，避免重复上传
      try { options?.onMessageSent?.(status.message_id) } catch { /* 忽略 */ }
      return true
    }
  } catch (error) {
    if (options && options.active === false) {
      await e.reply('视频文件上传失败' + JSON.stringify(error, null, 2))
    }
    logger.error('视频文件上传错误,' + String(error))
    markParseFailed(e, '视频发送失败')
    return false
  } finally {
    Config.app.removeCache && logger.info(`文件 ${file.filepath} 将在 ${Config.app.cacheRetentionMinutes || 10} 分钟后删除`) && setTimeout(() => Common.removeFile(file.filepath), (Config.app.cacheRetentionMinutes || 10) * 60 * 1000)
  }
}

/**
 * 下载视频并上传到群
 * @param {*} e 事件
 * @param {downloadFileOptions} downloadOpt 下载参数
 * @param {uploadFileOptions} [uploadOpt] 上传参数
 * @returns {Promise<boolean>}
 */
export const downloadVideo = async (e, downloadOpt, uploadOpt) => {
  const cacheKey = downloadOpt.cacheKey
  // 多群/多会话同一视频：优先转发已发送的消息，避免重复下载与上传
  if (!uploadOpt?.active && !uploadOpt?.activeOption && cacheKey && await tryForwardVideoMessage(e, cacheKey)) {
    logger.mark(`[视频转发] 已复用其他会话的视频消息，跳过下载/上传: ${cacheKey}`)
    return true
  }
  // 获取文件大小（仅用于大小限制判断，失败不阻断后续发送）
  // 命中已下载文件缓存时直接复用缓存体积，省去一次 HEAD 探测
  const cachedVideo = cacheKey ? getCachedVideo(cacheKey) : null
  const cachedSizeMb = cachedVideo?.filepath ? Number(cachedVideo.totalBytes) : 0
  // 平台接口已给出精确体积（抖音 data_size / 小红书 stream.size）时直接复用，省去一次 HEAD 往返
  const knownBytes = Number(downloadOpt.fileSizeBytes) || 0
  let fileSize = 0
  let fileSizeInMB = '0.00'
  if (cachedSizeMb > 0) {
    fileSizeInMB = cachedSizeMb.toFixed(2)
    fileSize = parseInt(parseFloat(fileSizeInMB).toFixed(2))
  } else if (knownBytes > 0) {
    fileSizeInMB = (knownBytes / (1024 * 1024)).toFixed(2)
    fileSize = parseInt(parseFloat(fileSizeInMB).toFixed(2))
  } else {
    try {
      const fileHeaders = await new Networks({ url: downloadOpt.video_url, headers: downloadOpt.headers ?? baseHeaders }).getHeaders()
      const fileSizeContent = fileHeaders['content-range']?.match(/\/(\d+)/)?.[1]
        ? parseInt(fileHeaders['content-range'].match(/\/(\d+)/)[1], 10)
        : parseInt(fileHeaders['content-length'] || '0', 10)
      fileSizeInMB = (fileSizeContent / (1024 * 1024)).toFixed(2)
      fileSize = parseInt(parseFloat(fileSizeInMB).toFixed(2))
    } catch (error) {
      logger.warn('获取视频大小失败，跳过大小限制检查:', error)
    }
  }

  if (Config.upload.usefilelimit && Config.upload.filelimit && fileSize > Config.upload.filelimit && !canBypassSizeLimit(e)) {
    const message = `视频：「${downloadOpt.title.originTitle ?? 'Error: 文件名获取失败'}」大小 (${fileSizeInMB} MB) 超出最大限制（设定值：${Config.upload.filelimit} MB），已取消上传`
    if (uploadOpt?.active && uploadOpt?.activeOption) {
      await Bot?.[uploadOpt.activeOption.uin]?.pickGroup(uploadOpt.activeOption.group_id)?.sendMsg(message)
    } else {
      await e.reply(message)
    }
    return false
  }

  const botAdapter = new Base(e).botadapter
  // 超过视频消息硬性上限的影片走 URL 直发会长时间无回包（NapCat 抓取+上传需数分钟），
  // 触发 60s 超时被误判失败、terminate 连接，随后又本地重下重发造成重复与延迟；
  // 故已知超限时直接跳过 URL 直发，走本地下载 + 群文件上传
  const msgSizeLimit = ['LagrangeCore', 'Lagrange.OneBot', 'OneBotv11', 'OneBot11', 'ICQQ'].includes(botAdapter) ? 102 : 75
  const oversize = fileSize > msgSizeLimit
  const canSendRemoteVideo = downloadOpt.video_url && !uploadOpt?.forceLocal && !Config.upload.compress && !oversize && !isFileSendMode() && (botAdapter === 'QQBot' || Config.upload.videoSendMode === 'url')

  // 抖音视频下载源：无签名 play 直链(aweme.snssdk.com) 或 CDN 签名长链(douyinvod/ixigua/vod.bytedance)，
  // 桌面 UA + 空 Cookie 会被 403，需移动端 UA + douyin 来源页 Referer + 抖音 Cookie 才能本地抓取
  const isDouyinPlay = /(?:aweme\.snssdk\.com\/aweme\/v1\/(?:play|playwm)\/|(?:^|\.)douyinvod\d*\.com\/|(?:^|\.)ixigua\.com\/|(?:^|\.)vod\.bytedance\.com\/)/i.test(downloadOpt.video_url || '')

  // 下载选项提前构建，URL 直发成功后也用于后台写缓存
  const buildDownloadOpt = () => {
    const headers = isDouyinPlay
      ? {
          Accept: '*/*',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
          Referer: 'https://www.douyin.com/',
          Cookie: Config.cookies.douyin || ''
        }
      : (downloadOpt.headers || /** @type {any} */ (baseHeaders))
    return {
      title: Config.app.removeCache ? (downloadOpt.title.timestampTitle || 'temp') : processFilename(downloadOpt.title.originTitle || 'video', 50),
      headers,
      isLiveStream: downloadOpt.isLiveStream,
      liveStreamMaxSize: downloadOpt.liveStreamMaxSize
    }
  }

  // QQBot 需自抓视频URL上传，先裸探测能否公开抓取；抓不了（如抖音防盗链403）则退回本地下载
  const urlFetchable = botAdapter !== 'QQBot' || await isUrlBareFetchable(downloadOpt.video_url)
  if (botAdapter === 'QQBot') logger.debug(`[URL直发] 裸探测 ${downloadOpt.video_url} => ${urlFetchable ? '可抓取' : '不可抓取(回退本地)'}`)
  const urlSent = canSendRemoteVideo && urlFetchable && await sendVideoUrl(
    e,
    downloadOpt.video_url,
    uploadOpt,
    (messageId) => rememberVideoMessage(cacheKey, e, messageId)
  )

  if (urlSent) {
    logger.mark(`视频大小 (${fileSizeInMB} MB) 已通过URL发送，跳过本地下载`)
    // URL 直发成功：缓存视频直链（不落地本地文件），多群转发的同一视频直接复用链接发送
    if (cacheKey && !getCachedVideo(cacheKey)) {
      setCachedVideo(cacheKey, { url: downloadOpt.video_url })
      logger.debug(`[缓存] 已缓存视频链接供多群分发复用: ${cacheKey}`)
    }
    return true
  }

  // 下载文件（同一视频二次转发时复用已下载文件，避免重复平台请求与重复下载）
  let res
  if (cacheKey) {
    const cached = getCachedVideo(cacheKey)
    if (cached?.filepath) {
      res = { filepath: cached.filepath, totalBytes: cached.totalBytes, ...downloadOpt.title }
      logger.debug(`[缓存命中] ${cacheKey} 复用已下载文件`)
    } else if (cached?.url && canSendRemoteVideo) {
      // 命中缓存的视频链接：优先复用链接直发，避免重复本地下载；链接失效时回退本地下载
      const urlReused = await sendVideoUrl(
        e,
        cached.url,
        uploadOpt,
        (messageId) => rememberVideoMessage(cacheKey, e, messageId)
      )
      if (urlReused) {
        logger.mark(`命中缓存视频链接，已直接复用发送，跳过本地下载`)
        return true
      }
      logger.debug(`[缓存] 复用的视频链接发送失败，回退本地下载: ${cacheKey}`)
      const downloaded = await runSingleFlight(cacheKey, () => downloadFile(downloadOpt.video_url, buildDownloadOpt()))
      res = { ...downloaded, ...downloadOpt.title }
      res.totalBytes = Number((res.totalBytes / (1024 * 1024)).toFixed(2))
      setCachedVideo(cacheKey, { filepath: res.filepath, totalBytes: res.totalBytes })
      logger.debug(`[真实下载] ${cacheKey} 未命中缓存，已真实下载`)
    } else {
      const downloaded = await runSingleFlight(cacheKey, () => downloadFile(downloadOpt.video_url, buildDownloadOpt()))
      res = { ...downloaded, ...downloadOpt.title }
      res.totalBytes = Number((res.totalBytes / (1024 * 1024)).toFixed(2))
      setCachedVideo(cacheKey, { filepath: res.filepath, totalBytes: res.totalBytes })
      logger.debug(`[真实下载] ${cacheKey} 未命中缓存，已真实下载`)
    }
  } else {
    res = await downloadFile(downloadOpt.video_url, buildDownloadOpt())
    res = { ...res, ...downloadOpt.title }
    res.totalBytes = Number((res.totalBytes / (1024 * 1024)).toFixed(2))
  }

  // 视频大小判断
  const useGroupFile = res.totalBytes > (['LagrangeCore', 'Lagrange.OneBot', 'OneBotv11', 'OneBot11', 'ICQQ'].includes(botAdapter) ? 102 : 75)
  // 上传视频
  return await uploadFile(e, res, downloadOpt.video_url, {
    ...uploadOpt,
    useGroupFile,
    nameParts: downloadOpt.nameParts,
    fileName: downloadOpt.fileName,
    onMessageSent: (messageId) => rememberVideoMessage(cacheKey, e, messageId)
  })
}

/**
 * 异步下载文件的函数
 * @param {string} videoUrl 下载地址
 * @param {downLoadFileOptions} opt 配置选项，包括标题、请求头、直播流选项等
 * @returns {Promise<fileInfo>} 返回一个包含文件路径和总字节数的对象
 */
export const downloadFile = async (videoUrl, opt) => {
  const startTime = Date.now()
  // 每个下载请求使用独立的工作文件名，避免多群并发时互相覆盖
  const extension = String(opt.title).match(/\.[a-z0-9]{1,10}$/i)?.[0] || '.mp4'
  const workTitle = createTempVideoTitle(extension)
  const { filepath, totalBytes } = await new Networks({
    url: videoUrl,
    headers: opt.headers ?? baseHeaders,
    filepath: Common.tempDri.video + workTitle,
    timeout: 30000
  }).downloadStream((downloadedBytes, totalBytes, isLiveStream) => {
    // 计算基础数据
    const elapsed = Math.max(0.1, (Date.now() - startTime) / 1000)
    const downloaded = Math.max(0, downloadedBytes || 0)
    const speedNum = downloaded / elapsed / 1048576
    const speed = speedNum >= 0.1 ? speedNum.toFixed(1) : speedNum.toFixed(2)
    const dlMB = (downloaded / 1048576).toFixed(1)
    const color = Version.BotName === 'TRSS-Yunzai' ? (/** @type {string} */ c) => logger.hex(c) : (/** @type {string} */ c) => /** @type {import('chalk').Chalk} */(logger)?.chalk?.hex(c)
    const barLen = 45
    const isValidTotal = typeof totalBytes === 'number' && !isNaN(totalBytes) && isFinite(totalBytes) && totalBytes > 1 && totalBytes !== -1

    if (!isValidTotal) {
      // 未知大小：显示脉冲式进度条
      const pulse = Math.sin(elapsed * 2) * 0.5 + 0.5
      const fillCount = Math.floor(pulse * barLen * 0.6) + Math.floor(barLen * 0.2)
      const anim = '█'.repeat(fillCount) + '░'.repeat(barLen - fillCount)
      logger.info(`⬇️  ${opt.title} [${anim}] ${color('#00BFFF')(dlMB)} MB | ${speed} MB/s 下载中...\r`)
    } else {
      // 已知大小：显示百分比进度条
      const pct = Math.min(100, Math.max(0, downloaded / totalBytes * 100))
      const fill = Math.floor(pct / 100 * barLen)
      const bar = `[${'█'.repeat(Math.max(0, fill))}${'░'.repeat(Math.max(0, barLen - fill))}]`
      const totalMB = (totalBytes / 1048576).toFixed(1)
      if (isLiveStream) {
        // 直播流：橙色进度条
        logger.info(`⬇️  ${opt.title} ${color('#FFA500')(bar)} ${color('#FFA500')(pct.toFixed(1) + '%')} ${dlMB}/${totalMB} MB | ${speed} MB/s 直播流\r`)
      } else {
        // 普通文件：红→绿渐变进度条
        const hex = `#${Math.floor(255 - 255 * pct / 100).toString(16).padStart(2, '0')}${Math.floor(255 * pct / 100).toString(16).padStart(2, '0')}00`
        // 计算剩余时间，防止速度过快/过慢导致异常
        const remainingBytes = Math.max(0, totalBytes - downloaded)
        const remain = speedNum > 0.01 && remainingBytes > 0 ? remainingBytes / (speedNum * 1048576) : 0
        const time = remain > 3600 ? `${Math.floor(remain / 3600)}h ${Math.floor((remain % 3600) / 60)}min` : remain > 60 ? `${Math.floor(remain / 60)}min ${Math.floor(remain % 60)}s` : remain > 0 ? `${Math.floor(remain)}s` : '0s'
        logger.info(`⬇️  ${opt.title} ${color(hex)(bar)} ${color(hex)(pct.toFixed(1) + '%')} ${dlMB}/${totalMB} MB | ${speed} MB/s 剩余: ${time}\r`)
      }
    }
  }, 0, {
    isLiveStream: opt.isLiveStream,
    liveStreamMaxSize: opt.liveStreamMaxSize
  })

  return { filepath, totalBytes }
}

/**
 * 处理文件名长度，保留文件扩展名
 * @param {string} filename 原始文件名
 * @param {number} [maxLength=50] 最大长度（不包括扩展名）
 * @returns {string} 处理后的文件名
 */
const processFilename = (filename, maxLength = 50) => {
  const lastDotIndex = filename.lastIndexOf('.')
  const hasExtension = lastDotIndex > 0 && lastDotIndex < filename.length - 1

  if (!hasExtension) {
    return filename.substring(0, maxLength).replace(/[\\/:*?"<>|\r\n\s]/g, ' ')
  }

  const nameWithoutExt = filename.substring(0, lastDotIndex)
  const extension = filename.substring(lastDotIndex)
  const processedName = nameWithoutExt.substring(0, maxLength).replace(/[\\/:*?"<>|\r\n\s]/g, ' ')

  return processedName + '...' + extension
}
