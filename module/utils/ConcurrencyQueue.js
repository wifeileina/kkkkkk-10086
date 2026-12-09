/**
 * 简单并发控制队列
 * 用于限制同一平台 API 的同时请求数，避免因 Cookie/IP 限流而静默失败。
 * 超出并发上限的任务自动排队，等待有槽位后执行。
 */
import fs from 'node:fs'
import os from 'node:os'
import Config from './Config.js'

export class ConcurrencyQueue {
  /**
   * @param {() => number} [getMaxConcurrency] 动态获取最大并发数的函数
   */
  constructor(getMaxConcurrency) {
    this.getMaxConcurrency = getMaxConcurrency || (() => 2)
    this.active = 0
    this.waiting = []
  }

  /** 当前生效的最大并发数 */
  get maxConcurrency() {
    return Math.max(1, Math.floor(this.getMaxConcurrency()))
  }

  /**
   * 执行一个任务，超出并发上限时排队等待
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  async run(task) {
    // 槽位可能在等待期间被新任务占用，唤醒后需重新判断，避免实际并发超过上限
    while (this.active >= this.maxConcurrency) {
      await new Promise(resolve => this.waiting.push(resolve))
    }
    this.active++
    try {
      return await task()
    } finally {
      this.active--
      const next = this.waiting.shift()
      if (next) next()
    }
  }

  /** 当前排队中的任务数 */
  get pending() {
    return this.waiting.length
  }
}

/**
 * 读取单平台解析并发数配置的通用函数
 * @param {string} platform Config 中对应的平台key（douyin/bilibili/kuaishou/xiaohongshu）
 * @returns {number}
 */
function readPlatformParseConcurrency(platform) {
  try {
    const conf = Config?.[platform]
    const value = Number(conf?.parseConcurrency ?? conf?.concurrency ?? 2)
    return Number.isFinite(value) && value > 0 ? value : 2
  } catch {
    return 2
  }
}

/** 各平台独立解析并发队列，全局单例。
 * 每个平台独立排队，互不阻塞，避免跨平台请求串行等待。 */
export const douyinParseQueue = new ConcurrencyQueue(() => readPlatformParseConcurrency('douyin'))
export const bilibiliParseQueue = new ConcurrencyQueue(() => readPlatformParseConcurrency('bilibili'))
export const kuaishouParseQueue = new ConcurrencyQueue(() => readPlatformParseConcurrency('kuaishou'))
export const xiaohongshuParseQueue = new ConcurrencyQueue(() => readPlatformParseConcurrency('xiaohongshu'))

/** 单个合成任务的峰值内存估算（ffmpeg 重编码 + 图片/视频 Buffer 拼装） */
const COMPOSE_MEMORY_PER_TASK = 512 * 1024 * 1024
/** 预留给 Bot 本体与系统的内存 */
const COMPOSE_MEMORY_RESERVE = 512 * 1024 * 1024
/** 自动模式下的并发上限，避免内存充足时开太多 ffmpeg */
const COMPOSE_CONCURRENCY_MAX = 4

/**
 * 读取系统当前可用内存（Linux 优先 MemAvailable，其他平台退回 os.freemem）。
 * @returns {number} 字节
 */
const readAvailableMemory = () => {
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8')
    const matched = meminfo.match(/MemAvailable:\s+(\d+)\s+kB/)
    if (matched) return Number(matched[1]) * 1024
  } catch {
    // 非 Linux 或读取失败，退回 os.freemem
  }
  return os.freemem()
}

/**
 * 多任务实况并发（多个群/多个链接之间的合成并发；单个图集内部仍串行）：
 * - advanced.livePhotoConcurrency > 0：使用固定值；
 * - 否则（默认 0）：按「当前可用内存 - 预留」/ 单任务估算自动决定，并受 CPU 核数与上限约束。
 * @returns {number}
 */
const readComposeConcurrency = () => {
  try {
    const configured = Number(Config?.advanced?.livePhotoConcurrency)
    if (Number.isFinite(configured) && configured > 0) return Math.max(1, Math.floor(configured))
    const usable = Math.max(0, readAvailableMemory() - COMPOSE_MEMORY_RESERVE)
    const byMemory = Math.floor(usable / COMPOSE_MEMORY_PER_TASK)
    const byCpu = Math.max(1, os.cpus().length - 1)
    return Math.max(1, Math.min(COMPOSE_CONCURRENCY_MAX, byMemory, byCpu))
  } catch {
    return 1
  }
}

/** 实况图合成队列，全局单例。
 * ffmpeg 重编码（libx264 + xfade/scale2ref）与「图片+视频」大 Buffer 拼装属高内存/高 CPU 操作。
 * 并发按机器可用内存动态计算（每次取任务时读取），内存紧张时自动退回 1，避免把宿主拖入 OOM。 */
export const livePhotoComposeQueue = new ConcurrencyQueue(readComposeConcurrency)