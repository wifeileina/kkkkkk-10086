// ==================== 核心功能模块 ====================
export { default as Version } from './Version.js'
export { Render } from './Render.js'
export { default as Config } from './Config.js'
export { default as Common } from './Common.js'

// ==================== 网络相关模块 ====================
export { Networks, baseHeaders, getRemoteFileSize } from './Networks.js'

// ==================== 工具函数 ====================
export { mergeFile, getMediaDuration, getMediaFrameRate, loopVideoWithTransition } from './FFmpeg.js'
export { default as UploadRecord } from './UploadRecord.js'
export * from './ParsePermission.js'
export * from './FileSend.js'
export * from './CacheManager.js'
export * from './ImageHelper.js'
export * from './EmojiReaction.js'
export * from './InfoCard.js'
export { makeForwardMsg, makeForwardMsgBatched, buildForwardTitle, MAX_FORWARD_NODES, MAX_FORWARD_MESSAGES, MAX_FORWARD_BYTES } from './ForwardMsg.js'
export * from './ErrorHandler/index.js'

// ==================== 基础类 ====================
export * from './Base.js'
