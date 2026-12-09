/**
 * 抖音平台共享纯函数：主解析、分享页降级、推送共用，避免多份重复实现。
 */

/** 从 url_list 中取第一个可用地址 */
export const getFirstUrl = (data) => Array.isArray(data?.url_list) ? data.url_list.find(Boolean) || '' : ''

/** 画质档位 → 目标视频高度 */
export const getDouyinQualityHeight = (quality) => {
  const map = { '540p': 540, '720p': 720, '1080p': 1080, '2k': 1440, '4k': 2160 }
  return map[quality]
}

/** 画质档位 → aweme play 接口的 ratio 参数 */
export const getDouyinQualityRatio = (quality) => {
  const map = { '540p': '540p', '720p': '720p', '1080p': '1080p', '2k': '1440p', '4k': '2160p' }
  return map[quality] || '1080p'
}

/** 作品 BGM 地址：优先 play_url，其次 extra.original_song_url */
export const getDouyinMusicUrl = (music) => {
  if (!music) return ''
  if (music.play_url?.uri) return music.play_url.uri
  try {
    return JSON.parse(music.extra || '{}')?.original_song_url || ''
  } catch {
    return ''
  }
}

/** 实况图视频地址（无签名 play 接口） */
export const getDouyinLiveVideoUrl = (imageItem) => {
  const uri = imageItem?.video?.play_addr_h264?.uri || imageItem?.video?.play_addr?.uri
  return uri ? `https://aweme.snssdk.com/aweme/v1/play/?video_id=${uri}&ratio=1080p&line=0` : ''
}
