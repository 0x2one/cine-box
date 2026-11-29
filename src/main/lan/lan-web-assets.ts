import { createHash } from 'crypto'
import appJs from '../../lanweb/lan.js?raw'
import appCss from '../../lanweb/lan.css?raw'
import indexHtml from '../../lanweb/index.html?raw'
import hlsJs from 'hls.js/dist/hls.min.js?raw'
import appleTouchUrl from '../../lanweb/icons/apple-touch-icon.png?inline'
import icon192Url from '../../lanweb/icons/icon-192.png?inline'
import icon512Url from '../../lanweb/icons/icon-512.png?inline'
import maskableUrl from '../../lanweb/icons/maskable-512.png?inline'

export interface LanAsset {
  /** 文本资源直接给字符串，图标这类二进制给 Buffer */
  body: string | Buffer
  type: string
  cache: string
}

/**
 * CSS / JS 的地址带内容 hash：
 * - 修网页样式时，浏览器不会继续用旧的 `/assets/lan.css` 缓存；
 * - 资源内容不变时 hash 不变，可以长缓存。
 * service worker 的缓存名也用这个 hash：换了资源就是新缓存，旧缓存 activate 时删掉。
 */
const assetVersion = createHash('sha1').update(appCss).update(appJs).digest('hex').slice(0, 8)

/** `?inline` 拿到的 data URL 拆出图片字节 */
function dataUrlBytes(dataUrl: string): Buffer {
  const comma = dataUrl.indexOf(',')
  return Buffer.from(comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl, 'base64')
}

/** 网页端是纯静态的（不进 renderer 构建）：以字符串内联进主进程，打包后可直接从内存服务 */
export const LAN_HTML = indexHtml
  .replace('/assets/lan.css', `/assets/lan.css?v=${assetVersion}`)
  .replace('/assets/lan.js', `/assets/lan.js?v=${assetVersion}`)

/**
 * PWA manifest（D-02）：手机「添加到主屏幕」之后按 standalone 打开，没有浏览器地址栏。
 * `display: standalone` + 背景 / 主题色跟页面一致，启动那一下不会闪白。
 */
export const LAN_MANIFEST = `${JSON.stringify(
  {
    id: '/',
    name: '映盒影院 · 局域网影院',
    short_name: '映盒影院',
    description: '同一局域网内用手机或电脑浏览器搜索、按分类找片、播放片库。',
    lang: 'zh-CN',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#0b0e13',
    theme_color: '#0b0e13',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      // maskable：Android 会按自己的形状裁切，内容压在中间安全区，外圈是品牌蓝
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }
    ]
  },
  null,
  2
)}\n`

/**
 * 最小 service worker：
 * - 安装时把壳（首页 + 带 hash 的 CSS / JS + manifest + 图标）放进缓存；
 * - 之后所有同源 GET 走「网络优先、失败回缓存」，`/api/*` 永远走网络 ——
 *   数据要新，而且带 PIN 的响应绝对不能落进缓存；
 * - 缓存名带资源 hash，`activate` 时删掉旧缓存；`skipWaiting` + `clients.claim()`
 *   让新版本立刻接管，不会锁死在旧 JS 上。
 */
export const LAN_SERVICE_WORKER = `/* 映盒影院 · 局域网影院 service worker（缓存名跟着资源 hash 走） */
const CACHE = 'cinebox-lan-${assetVersion}'
const SHELL = [
  '/',
  '/assets/lan.css?v=${assetVersion}',
  '/assets/lan.js?v=${assetVersion}',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png'
]

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => {})
  )
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  // 旧缓存要删两遍：新 SW 接管的一瞬间，旧 SW 还在跑它在途的请求，
  // 那些请求会把已经删掉的旧缓存重新写出来，所以 claim 之后再扫一遍。
  const prune = () =>
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE && key.startsWith('cinebox-lan-'))
            .map((key) => caches.delete(key))
        )
      )
  event.waitUntil(
    prune()
      .then(() => self.clients.claim())
      .then(() => new Promise((resolve) => setTimeout(resolve, 1000)))
      .then(prune)
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  // 接口（含 PIN 鉴权、封面代理、播放分片）不进缓存，永远走网络
  if (url.pathname.startsWith('/api/')) return
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone()
          caches
            .open(CACHE)
            .then((cache) => cache.put(request, copy))
            .catch(() => {})
        }
        return response
      })
      .catch(() =>
        caches.match(request).then((hit) => hit || new Response('', { status: 504 }))
      )
  )
})
`

export const LAN_ASSETS: Record<string, LanAsset> = {
  '/assets/lan.css': {
    body: appCss,
    type: 'text/css; charset=utf-8',
    cache: 'no-cache'
  },
  '/assets/lan.js': {
    body: appJs,
    type: 'text/javascript; charset=utf-8',
    cache: 'no-cache'
  },
  // 手机浏览器只在播放页按需加载（iOS 原生 HLS 时根本不会用到），单独给长缓存
  '/assets/hls.min.js': {
    body: hlsJs,
    type: 'text/javascript; charset=utf-8',
    cache: 'public, max-age=86400'
  },
  // PWA：manifest、service worker 与图标（D-02）
  '/manifest.webmanifest': {
    body: LAN_MANIFEST,
    type: 'application/manifest+json; charset=utf-8',
    cache: 'no-cache'
  },
  '/sw.js': {
    body: LAN_SERVICE_WORKER,
    type: 'text/javascript; charset=utf-8',
    // 每次导航都要回来问一次，否则改了 SW 浏览器还拿着旧的那份
    cache: 'no-cache'
  },
  '/icons/icon-192.png': {
    body: dataUrlBytes(icon192Url),
    type: 'image/png',
    cache: 'public, max-age=604800'
  },
  '/icons/icon-512.png': {
    body: dataUrlBytes(icon512Url),
    type: 'image/png',
    cache: 'public, max-age=604800'
  },
  '/icons/maskable-512.png': {
    body: dataUrlBytes(maskableUrl),
    type: 'image/png',
    cache: 'public, max-age=604800'
  },
  '/icons/apple-touch-icon.png': {
    body: dataUrlBytes(appleTouchUrl),
    type: 'image/png',
    cache: 'public, max-age=604800'
  }
}
