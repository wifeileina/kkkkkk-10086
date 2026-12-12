import fs from 'fs'
import Config from './module/utils/Config.js'
import Common from './module/utils/Common.js'
import Version from './module/utils/Version.js'

// 注入框架消息节流群维度修复（只覆写运行时方法，不改 lib 源文件，bot 更新不会覆盖）
await import('./module/utils/patchLoader.js')

// 初始化数据库
const { initAllDatabases } = await import('./module/db/index.js')
await initAllDatabases()

// 定义需要创建的目录
const dirs = [
  Common.tempDri.images,
  Common.tempDri.video
]

// 并行创建所有目录
Promise.all(dirs.map(dir => Common.mkdir(dir)))
  .then(() => logger.info('所有目录创建成功'))
  .catch(e => logger.error('创建目录失败', e))

// 确保Config完全初始化后再加载apps
/** @type {Record<string, any>} */
let apps = {}

// 加载apps
const files = fs.readdirSync(`${Version.pluginPath}/apps`).filter(file => file.endsWith('.js'))
/** @type {Promise<any>[]} */
let ret = []
files.forEach(file => {
  ret.push(import(`./apps/${file}`))
})
const results = await Promise.allSettled(ret)
files.forEach((fileName, index) => {
  if (!fileName) return

  const name = fileName.replace('.js', '')
  const result = results[index]

  if (result?.status !== 'fulfilled') {
    logger.error(`载入插件错误：${logger.red(name)}`)
    if (result?.status === 'rejected') {
      logger.error(result.reason)
    }
    return
  }
  const moduleKeys = Object.keys(result.value || {})
  const firstKey = moduleKeys[0]
  if (moduleKeys.length > 0 && firstKey && result.value?.[firstKey]) {
    apps[name] = result.value[firstKey]
  }
})

export { apps }

// 预热抖音分享页所需的匿名 ttwid：首次解析时省掉一次注册往返（约 400ms）。
// 后台执行，不阻塞插件启动，失败也不影响后续按需注册。
import('./module/platform/douyin/sharePage.js')
  .then(mod => mod.ensureTtwid())
  .catch(() => { })

// 预热渲染后端 Chromium：首次出图需冷启动约 4~5 秒（实测 4.9s → 后续 0.33s），
// 后台提前启动可让第一条解析不再等待浏览器启动。
// 走 browserInit() 而非 createBrowser()，该方法自带单飞锁，与首次真实渲染并发时不会重复启动。
import('../../lib/puppeteer/puppeteer.js')
  .then(mod => mod.default?.browserInit?.())
  .catch(() => { })

logger.info('---------- ₍˄·͈༝·͈˄*₎◞ ̑̑ -----------')
logger.info('kkkkkk-10086初始化~')
logger.info('Created By ikenxuan')
logger.info('交流群：795874649')
logger.info('---------------------------------')

if (Config.app.APIServer) {
  const { startPluginServer } = await import('./module/server/index.js')
  startPluginServer()
}
