;(function () {
  'use strict'

  var app = document.getElementById('app')
  var HISTORY_KEY = 'cinebox-lan-search-history'
  var MODE_KEY = 'cinebox-lan-search-mode'
  var AUTO_NEXT_KEY = 'cinebox-lan-auto-next'
  var PAGE_SIZE = 20
  var HOME_SIZE = 12
  /** 找片看每页 30 条：和展示端列表页一致，缓存库单页上限 100 */
  var BROWSE_SIZE = 30
  /** 距底部这么多像素就预取下一页 */
  var BROWSE_LOAD_AHEAD = 600
  /** 滚过这么多像素浮出「回到顶部」 */
  var BACK_TOP_AT = 600
  var APP_TITLE = '映盒影院'
  var HLS_SCRIPT = '/assets/hls.min.js'
  /**
   * 访问保护（D-01）：服务端开了 PIN 时，先过登录页再渲染路由。
   * 不改开关的状态存在内存里 —— 页面一刷新就重新问一次服务端，和 cookie 的实际状态对齐。
   */
  var AUTH = { enabled: false, authenticated: true }

  var MODE_HINTS = {
    local: '在已收录的片库里检索，秒出结果',
    online: '实时向支持检索的采集站点发起请求，可能需要几秒'
  }

  var ICONS = {
    search:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.3-3.3"></path></svg>',
    back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"></path></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"></path></svg>',
    chevron:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"></path></svg>',
    refresh:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><path d="M21 3v6h-6"></path></svg>',
    film: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"></path></svg>',
    up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"></path><path d="m5 12 7-7 7 7"></path></svg>',
    heart:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z"></path></svg>',
    wifi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12.55a11 11 0 0 1 14 0"></path><path d="M8.5 16.1a6 6 0 0 1 7 0"></path><path d="M12 20h.01"></path></svg>'
  }

  var ERROR_TEXT = {
    CACHE_UNAVAILABLE: '片库缓存还没准备好，请稍后再试',
    SEARCH_FAILED: '检索失败，请稍后重试',
    LATEST_FAILED: '读取最新收录失败',
    CATEGORIES_FAILED: '读取分类失败，请稍后重试',
    BROWSE_FAILED: '读取视频列表失败，请稍后重试',
    DETAIL_FAILED: '读取播放信息失败',
    DOWNLOADS_FAILED: '读取下载中心失败，请稍后重试',
    NOT_FOUND: '这个视频不在片库里',
    ADULT_HIDDEN: '这个视频被标记为 18+，当前设置下不可见',
    INVALID_INPUT: '请输入关键词',
    FORBIDDEN: '播放地址没有被授权，请重新打开播放页',
    UPSTREAM_FAILED: '播放源暂时连不上，换一条线路试试',
    TIMEOUT: '请求超时，请重试'
  }

  var renderSeq = 0
  var cleanup = null
  var toastTimer = 0
  var hlsPromise = null
  var modeValue = readStoredMode()

  /* ── 基础工具 ── */

  function icon(name) {
    return ICONS[name] || ''
  }

  function esc(value) {
    return String(value === null || value === undefined ? '' : value).replace(
      /[&<>"']/g,
      function (character) {
        return {
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;'
        }[character]
      }
    )
  }

  function safeUrl(value) {
    var text = String(value === null || value === undefined ? '' : value).trim()
    if (!text) return ''
    try {
      var url = new URL(text)
      return url.protocol === 'http:' || url.protocol === 'https:' ? text : ''
    } catch (error) {
      return ''
    }
  }

  // 远程封面统一走本服务的 /api/image：桌面端开了代理时，网页端的封面也经代理去取
  function imageUrl(raw) {
    var url = safeUrl(raw)
    return url ? '/api/image?u=' + encodeURIComponent(url) : ''
  }

  function isHls(value) {
    var text = String(value || '').trim()
    if (!text) return false
    try {
      var url = new URL(text)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
      if (url.pathname.toLowerCase().endsWith('.m3u8')) return true
    } catch (error) {
      // 退回正则
    }
    return /\.m3u8(?:[?#]|$)/i.test(text)
  }

  function formatCount(value) {
    var number = Number(value)
    if (!Number.isFinite(number)) return '0'
    try {
      return new Intl.NumberFormat('zh-CN').format(number)
    } catch (error) {
      return String(number)
    }
  }

  /** 秒数 -> `mm:ss` / `h:mm:ss`（续播 chip、继续观看卡片的「看到 12:34」） */
  function clockText(seconds) {
    var total = Math.max(0, Math.floor(Number(seconds) || 0))
    var hours = Math.floor(total / 3600)
    var minutes = Math.floor((total % 3600) / 60)
    var rest = total % 60
    var pad = function (value) {
      return String(value).padStart(2, '0')
    }
    return hours > 0 ? hours + ':' + pad(minutes) + ':' + pad(rest) : pad(minutes) + ':' + pad(rest)
  }

  function formatDate(value) {
    var text = String(value || '').trim()
    if (!text) return ''
    var date = new Date(text.indexOf(' ') > 0 ? text.replace(' ', 'T') : text)
    if (Number.isNaN(date.getTime())) return text
    return (
      date.getFullYear() +
      '.' +
      String(date.getMonth() + 1).padStart(2, '0') +
      '.' +
      String(date.getDate()).padStart(2, '0')
    )
  }

  function metaLine(item) {
    var parts = [
      item.note,
      item.vodClass,
      item.sourceCount > 1 ? item.sourceCount + ' 个来源' : '',
      formatDate(item.latestTime)
    ]
    return unique(parts).join(' · ')
  }

  function metaShort(item) {
    return item.note || item.vodClass || (item.sourceCount > 1 ? item.sourceCount + ' 个来源' : '')
  }

  function unique(values) {
    var seen = Object.create(null)
    return values.filter(function (value) {
      var text = String(value === null || value === undefined ? '' : value).trim()
      if (!text || seen[text]) return false
      seen[text] = true
      return true
    })
  }

  function picOf(item) {
    var candidates = []
    if (item) {
      candidates.push(item.pic)
      if (Array.isArray(item.picCandidates)) candidates = candidates.concat(item.picCandidates)
    }
    for (var index = 0; index < candidates.length; index += 1) {
      var url = safeUrl(candidates[index])
      if (url) return url
    }
    return ''
  }

  function initialOf(item) {
    var name = String((item && item.name) || '?').trim()
    return esc(name.slice(0, 1) || '?')
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  function highlight(text, keyword) {
    var raw = String(text === null || text === undefined ? '' : text)
    var words = String(keyword || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 8)
    if (words.length === 0) return esc(raw)
    var expression = new RegExp('(' + words.map(escapeRegExp).join('|') + ')', 'gi')
    return raw
      .split(expression)
      .map(function (part, index) {
        return index % 2 === 1 ? '<mark>' + esc(part) + '</mark>' : esc(part)
      })
      .join('')
  }

  function closestFrom(event, selector) {
    var target = event.target
    return target && target.closest ? target.closest(selector) : null
  }

  function errorText(error, fallback) {
    var code = (error && error.payload && error.payload.error) || (error && error.message) || ''
    return ERROR_TEXT[code] || fallback || '出了点问题，请稍后重试'
  }

  function readStoredMode() {
    try {
      return localStorage.getItem(MODE_KEY) === 'online' ? 'online' : 'local'
    } catch (error) {
      return 'local'
    }
  }

  function storeMode(mode) {
    try {
      localStorage.setItem(MODE_KEY, mode)
    } catch (error) {
      // 隐私模式下忽略
    }
  }

  function readHistory() {
    try {
      var raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]')
      if (!Array.isArray(raw)) return []
      return raw
        .filter(function (item) {
          return typeof item === 'string' && item.trim()
        })
        .slice(0, 10)
    } catch (error) {
      return []
    }
  }

  function writeHistory(items) {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, 10)))
    } catch (error) {
      // 忽略
    }
  }

  function pushHistory(keyword) {
    var key = keyword.toLowerCase()
    var items = readHistory().filter(function (item) {
      return item.toLowerCase() !== key
    })
    items.unshift(keyword)
    writeHistory(items)
  }

  function readAutoNext() {
    try {
      return localStorage.getItem(AUTO_NEXT_KEY) !== '0'
    } catch (error) {
      return true
    }
  }

  function storeAutoNext(value) {
    try {
      localStorage.setItem(AUTO_NEXT_KEY, value ? '1' : '0')
    } catch (error) {
      // 忽略
    }
  }

  function showToast(text) {
    var element = document.querySelector('.toast')
    if (!element) {
      element = document.createElement('div')
      element.className = 'toast'
      document.body.appendChild(element)
    }
    element.textContent = text
    element.classList.add('is-show')
    window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(function () {
      element.classList.remove('is-show')
    }, 2200)
  }

  /* ── 路由 ── */

  function parseRoute() {
    var raw = window.location.hash.replace(/^#/, '') || '/'
    var queryIndex = raw.indexOf('?')
    var path = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw
    var params = new URLSearchParams(queryIndex >= 0 ? raw.slice(queryIndex + 1) : '')
    if (path === '/' || path === '') return { name: 'home', params: params }
    if (path === '/search') return { name: 'search', params: params }
    if (path === '/browse') return { name: 'browse', params: params }
    if (path === '/downloads') return { name: 'downloads', params: params }
    if (path === '/favorites') return { name: 'favorites', params: params }
    var match = /^\/play\/(\d+)$/.exec(path)
    if (match) return { name: 'play', id: Number(match[1]), params: params }
    return { name: 'notfound', params: params }
  }

  function navigate(path) {
    var target = path.charAt(0) === '#' ? path : '#' + path
    if (window.location.hash === target) {
      renderRoute()
      return
    }
    window.location.hash = target
  }

  function renderRoute() {
    if (!AUTH.authenticated) {
      renderLogin()
      return
    }
    if (cleanup) {
      try {
        cleanup()
      } catch (error) {
        // 清理失败不影响下一页
      }
      cleanup = null
    }
    var token = ++renderSeq
    var route = parseRoute()
    window.scrollTo(0, 0)
    if (route.name === 'home') renderHome(token)
    else if (route.name === 'search') renderSearch(route, token)
    else if (route.name === 'browse') renderBrowse(route, token)
    else if (route.name === 'downloads') renderDownloads(route, token)
    else if (route.name === 'favorites') renderFavorites(route, token)
    else if (route.name === 'play') renderPlay(route, token)
    else renderNotFound()
  }

  function setCleanup(fn) {
    cleanup = fn
  }

  function bindBack() {
    var button = document.getElementById('back-btn')
    if (!button) return
    button.addEventListener('click', function () {
      if (window.history.length > 1) window.history.back()
      else navigate('/')
    })
  }

  /* ── 数据请求 ── */

  function getJson(path, params) {
    var search = new URLSearchParams()
    if (params) {
      Object.keys(params).forEach(function (key) {
        var value = params[key]
        if (value !== undefined && value !== null) search.set(key, String(value))
      })
    }
    var query = search.toString()
    var url = query ? path + '?' + query : path
    return fetch(url, { headers: { Accept: 'application/json' } }).then(function (response) {
      return response
        .json()
        .catch(function () {
          return null
        })
        .then(function (data) {
          // 没登录 / 会话过期：直接回登录页，别让每个调用点各弹一次错
          if (response.status === 401 && data && data.error === 'UNAUTHORIZED') {
            requireLogin()
            var denied = new Error('UNAUTHORIZED')
            denied.status = 401
            throw denied
          }
          if (!response.ok || !data) {
            var error = new Error((data && data.error) || 'HTTP_' + response.status)
            error.status = response.status
            error.payload = data
            throw error
          }
          if (data.ok === false) {
            var failed = new Error(data.error || 'REQUEST_FAILED')
            failed.payload = data
            throw failed
          }
          return data
        })
    })
  }

  /* ── 访问保护：PIN 登录页（D-01） ── */

  /** 会话失效时从任意请求回到登录页（顺便丢掉在途请求的回调） */
  function requireLogin() {
    if (!AUTH.enabled) return
    AUTH.authenticated = false
    renderLogin()
  }

  /** 输入 PIN：4–6 位数字，错了清空重输，连错 5 次由服务端给 429 冷却 */
  function renderLogin() {
    if (cleanup) {
      try {
        cleanup()
      } catch (error) {
        // 清理失败不影响登录页
      }
      cleanup = null
    }
    renderSeq += 1
    window.scrollTo(0, 0)
    document.title = '输入 PIN · ' + APP_TITLE
    app.className = 'app is-login'
    app.innerHTML =
      '<main class="login-page">' +
      '<form class="login-card" id="login-form" novalidate>' +
      '<span class="login-brand" aria-hidden="true">' +
      icon('film') +
      '</span>' +
      '<h1 class="login-title">输入 PIN 继续</h1>' +
      '<p class="login-desc">局域网影院开了访问保护，输入电脑上设置的 4–6 位数字 PIN。</p>' +
      '<input id="login-pin" class="login-input" type="password" inputmode="numeric" maxlength="6" placeholder="••••••" autocomplete="current-password" aria-label="PIN" />' +
      '<p class="login-error" id="login-error" role="alert"></p>' +
      '<button type="submit" class="login-btn" id="login-submit">进入片库</button>' +
      '<p class="login-tip">PIN 在电脑上的「控制台 › 共享 › 访问保护」里设置或重置。</p>' +
      '</form>' +
      '</main>'

    var form = document.getElementById('login-form')
    var input = document.getElementById('login-pin')
    var submit = document.getElementById('login-submit')
    var errorBox = document.getElementById('login-error')
    var cooldownTimer = null
    if (!form || !input || !submit || !errorBox) return

    function stopCooldown() {
      if (cooldownTimer) {
        window.clearInterval(cooldownTimer)
        cooldownTimer = null
      }
      submit.disabled = false
      input.disabled = false
      submit.textContent = '进入片库'
    }

    function startCooldown(seconds) {
      var left = seconds
      if (cooldownTimer) window.clearInterval(cooldownTimer)
      submit.disabled = true
      input.disabled = true
      var tick = function () {
        if (left <= 0) {
          stopCooldown()
          return
        }
        submit.textContent = '再等 ' + left + ' 秒'
        left -= 1
      }
      tick()
      cooldownTimer = window.setInterval(tick, 1000)
    }

    input.addEventListener('input', function () {
      var digits = input.value.replace(/\D/g, '').slice(0, 6)
      if (digits !== input.value) input.value = digits
      errorBox.textContent = ''
    })

    form.addEventListener('submit', function (event) {
      event.preventDefault()
      var pin = input.value
      if (!/^\d{4,6}$/.test(pin)) {
        errorBox.textContent = 'PIN 是 4–6 位数字'
        input.focus()
        return
      }
      submit.disabled = true
      submit.textContent = '正在验证…'
      fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ pin: pin })
      })
        .then(function (response) {
          return response
            .json()
            .catch(function () {
              return null
            })
            .then(function (data) {
              return { ok: response.ok, status: response.status, data: data }
            })
        })
        .then(function (result) {
          if (result.ok) {
            AUTH.authenticated = true
            AUTH.enabled = true
            app.className = 'app'
            renderRoute()
            return
          }
          // 服务端已经关掉鉴权（比如电脑上刚点了关闭）：直接进去
          if (result.data && result.data.error === 'AUTH_DISABLED') {
            AUTH.authenticated = true
            AUTH.enabled = false
            app.className = 'app'
            renderRoute()
            return
          }
          if (result.status === 429) {
            errorBox.textContent = '输错次数太多，等一分钟再试'
            startCooldown(60)
            return
          }
          stopCooldown()
          errorBox.textContent = 'PIN 不对，再试一次'
          input.value = ''
          input.focus()
        })
        .catch(function () {
          stopCooldown()
          errorBox.textContent = '连不上电脑上的服务，确认它还开着'
        })
    })

    input.focus()
  }

  /* ── 通用片段 ── */

  function navLinkHtml(view, href, label, current) {
    var active = view === current
    return (
      '<a class="topbar-nav-link' +
      (active ? ' is-active' : '') +
      '" href="' +
      href +
      '"' +
      (active ? ' aria-current="page"' : '') +
      '>' +
      label +
      '</a>'
    )
  }

  function topbarHtml(options) {
    var back =
      options && options.back
        ? '<button type="button" class="icon-btn" id="back-btn" aria-label="返回">' +
          icon('back') +
          '</button>'
        : ''
    // 导航只在推荐 / 找片看 / 下载中心这三个展示页出现：搜索 / 播放页左边已经有「返回」，
    // 手机上再塞几个入口会把标题栏挤爆。
    var current = options && options.nav ? options.nav : ''
    var nav = current
      ? '<nav class="topbar-nav" aria-label="浏览">' +
        navLinkHtml('home', '#/', '推荐', current) +
        navLinkHtml('browse', '#/browse', '找片看', current) +
        navLinkHtml('favorites', '#/favorites', '收藏', current) +
        navLinkHtml('downloads', '#/downloads', '下载', current) +
        '</nav>'
      : ''
    return (
      '<header class="topbar"><div class="topbar-left">' +
      back +
      '<a class="brand" href="#/" aria-label="映盒影院首页"><span class="brand-mark" aria-hidden="true">映</span><span class="brand-text"><strong>映盒影院</strong><span class="brand-sub">局域网影院</span></span></a>' +
      '</div>' +
      nav +
      '<span class="lan-pill"><i aria-hidden="true"></i>LAN</span></header>'
    )
  }

  function searchPanelHtml(value, mode) {
    return (
      '<div class="search-panel"><form class="search-form" id="search-form" role="search" novalidate>' +
      '<span class="search-form-icon" aria-hidden="true">' +
      icon('search') +
      '</span>' +
      '<input id="search-input" type="search" name="q" enterkeyhint="search" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="60" placeholder="搜索片名…" aria-label="搜索关键词" value="' +
      esc(value) +
      '" />' +
      '<button class="search-submit" type="submit">搜索</button>' +
      '</form>' +
      '<div class="mode-row"><div class="mode-switch" role="group" aria-label="检索范围">' +
      '<button type="button" class="mode-btn' +
      (mode === 'local' ? ' is-active' : '') +
      '" data-mode="local" aria-pressed="' +
      (mode === 'local') +
      '">本地片库</button>' +
      '<button type="button" class="mode-btn' +
      (mode === 'online' ? ' is-active' : '') +
      '" data-mode="online" aria-pressed="' +
      (mode === 'online') +
      '">在线检索</button>' +
      '</div><p class="mode-hint">' +
      MODE_HINTS[mode] +
      '</p></div></div>'
    )
  }

  function bindSearch(options) {
    var form = document.getElementById('search-form')
    var input = document.getElementById('search-input')
    if (!form || !input) return
    var hint = form.parentElement.querySelector('.mode-hint')
    var mode = options.mode

    var setMode = function (next) {
      mode = next
      modeValue = next
      storeMode(next)
      form.parentElement.querySelectorAll('.mode-btn').forEach(function (button) {
        var active = button.dataset.mode === next
        button.classList.toggle('is-active', active)
        button.setAttribute('aria-pressed', String(active))
      })
      if (hint) hint.textContent = MODE_HINTS[next]
    }

    form.parentElement.querySelectorAll('.mode-btn').forEach(function (button) {
      button.addEventListener('click', function () {
        var next = button.dataset.mode === 'online' ? 'online' : 'local'
        if (next === mode) return
        setMode(next)
        if (options.onModeChange) options.onModeChange(next, input.value.trim())
      })
    })

    form.addEventListener('submit', function (event) {
      event.preventDefault()
      var keyword = input.value.trim().replace(/\s+/g, ' ').slice(0, 60)
      if (!keyword) {
        form.classList.add('is-empty')
        window.setTimeout(function () {
          form.classList.remove('is-empty')
        }, 600)
        input.focus()
        return
      }
      pushHistory(keyword)
      if (options.onSubmit) options.onSubmit(keyword, mode)
      else navigate('/search?q=' + encodeURIComponent(keyword) + '&mode=' + mode)
    })
  }

  function historyHtml() {
    var items = readHistory()
    if (items.length === 0) return ''
    return (
      '<div class="history" id="history"><span class="history-label">最近搜索</span>' +
      items
        .map(function (word) {
          return (
            '<button type="button" class="history-chip" data-word="' +
            esc(word) +
            '">' +
            esc(word) +
            '</button>'
          )
        })
        .join('') +
      '<button type="button" class="history-clear" id="history-clear">清空</button></div>'
    )
  }

  function bindHistory() {
    var box = document.getElementById('history')
    if (!box) return
    box.addEventListener('click', function (event) {
      var target = closestFrom(event, 'button')
      if (!target) return
      if (target.id === 'history-clear') {
        writeHistory([])
        box.remove()
        return
      }
      var word = target.dataset.word
      if (!word) return
      var input = document.getElementById('search-input')
      if (input) {
        input.value = word
        input.focus()
      }
      var form = document.getElementById('search-form')
      if (!form) return
      if (typeof form.requestSubmit === 'function') form.requestSubmit()
      else form.dispatchEvent(new Event('submit', { cancelable: true }))
    })
  }

  function stateBoxHtml(options) {
    var action = options.action
      ? '<button type="button" class="ghost-btn" id="' +
        esc(options.action.id) +
        '">' +
        esc(options.action.label) +
        '</button>'
      : ''
    return (
      '<div class="state-box"><span class="state-icon" aria-hidden="true">' +
      icon(options.icon || 'film') +
      '</span><h3>' +
      esc(options.title) +
      '</h3><p>' +
      esc(options.desc || '') +
      '</p>' +
      action +
      '</div>'
    )
  }

  function posterSkeletons(count) {
    var html = ''
    for (var index = 0; index < count; index += 1) {
      html +=
        '<div class="poster-card is-skeleton" aria-hidden="true"><span class="poster-frame sk"></span><span class="sk-line sk"></span><span class="sk-line short sk"></span></div>'
    }
    return html
  }

  function rowSkeletons(count) {
    var html = ''
    for (var index = 0; index < count; index += 1) {
      html +=
        '<div class="result-row is-skeleton" aria-hidden="true"><span class="result-cover sk"></span><span class="result-body"><span class="sk-line sk"></span><span class="sk-line short sk"></span><span class="sk-line sk"></span></span></div>'
    }
    return html
  }

  function coverHtml(item, variant) {
    var pic = imageUrl(picOf(item))
    var image = pic
      ? '<img src="' +
        esc(pic) +
        '" alt="" loading="lazy" referrerpolicy="no-referrer" data-cover-id="' +
        item.id +
        '" />'
      : ''
    if (variant === 'row') {
      return (
        '<span class="result-cover"><span class="poster-fallback" aria-hidden="true">' +
        initialOf(item) +
        '</span>' +
        image +
        '</span>'
      )
    }
    return (
      '<span class="poster-frame"><span class="poster-fallback" aria-hidden="true">' +
      initialOf(item) +
      '</span>' +
      image +
      '<span class="poster-play" aria-hidden="true">' +
      icon('play') +
      '</span></span>'
    )
  }

  function bindCoverImages(root, items) {
    var byId = {}
    items.forEach(function (item) {
      byId[item.id] = item
    })
    root.querySelectorAll('img[data-cover-id]').forEach(function (img) {
      var item = byId[img.dataset.coverId]
      if (!item) return
      var candidates = []
      var raw = [item.pic].concat(Array.isArray(item.picCandidates) ? item.picCandidates : [])
      raw.forEach(function (value) {
        var url = imageUrl(value)
        if (url && candidates.indexOf(url) < 0) candidates.push(url)
      })
      var index = Math.max(0, candidates.indexOf(img.getAttribute('src') || ''))
      img.addEventListener('load', function () {
        img.classList.add('is-loaded')
      })
      img.addEventListener('error', function () {
        index += 1
        if (index < candidates.length) {
          img.src = candidates[index]
          return
        }
        img.remove()
      })
      if (img.complete && img.naturalWidth > 0) img.classList.add('is-loaded')
    })
  }

  function appendHtml(container, html, items) {
    var holder = document.createElement('div')
    holder.innerHTML = html
    bindCoverImages(holder, items)
    while (holder.firstChild) container.appendChild(holder.firstChild)
  }

  /** 首页「最近收录」和找片看共用同一张海报卡 */
  function posterCardHtml(item) {
    return (
      '<a class="poster-card" href="#/play/' +
      item.id +
      '" aria-label="' +
      esc(item.name) +
      '">' +
      coverHtml(item) +
      '<span class="poster-name">' +
      esc(item.name) +
      '</span><span class="poster-meta">' +
      esc(metaShort(item)) +
      '</span></a>'
    )
  }

  /* ── 首页 ── */

  function renderHome(token) {
    document.title = APP_TITLE + ' · 局域网影院'
    var mode = modeValue
    app.innerHTML =
      topbarHtml({ nav: 'home' }) +
      '<main class="page home">' +
      '<section class="home-hero">' +
      '<p class="eyebrow">同一局域网 · 扫码即看</p>' +
      '<h1>今晚，看点什么？</h1>' +
      '<p class="hero-desc">搜索映盒影院里的片库，或者直接向采集站点发起在线检索。选中的视频会直接在浏览器里播放。</p>' +
      searchPanelHtml('', mode) +
      historyHtml() +
      '</section>' +
      '<section class="browse-entry" id="browse-entry" hidden>' +
      '<div class="section-head"><h2>找片看</h2><a class="section-link" href="#/browse">全部视频 <span aria-hidden="true">›</span></a></div>' +
      '<div class="type-chips" id="home-types"></div>' +
      '</section>' +
      '<section class="latest-section" id="recent-section" aria-labelledby="recent-title" hidden>' +
      '<div class="section-head"><h2 id="recent-title">继续观看</h2><span class="section-meta" id="recent-meta"></span></div>' +
      '<div class="card-grid" id="recent-grid"></div>' +
      '</section>' +
      '<section class="latest-section" aria-labelledby="latest-title">' +
      '<div class="section-head"><h2 id="latest-title">最近收录</h2><span class="section-meta" id="latest-meta">正在读取片库…</span></div>' +
      '<div class="card-grid" id="latest-grid">' +
      posterSkeletons(6) +
      '</div>' +
      '</section>' +
      '<footer class="page-foot"><span><strong>映盒影院</strong> · 局域网影院</span><span>内容来自本片库 · 请在同一局域网内使用</span></footer>' +
      '</main>'
    bindSearch({ mode: mode })
    bindHistory()
    loadHomeTypes(token)
    loadRecentRail(token)

    var grid = document.getElementById('latest-grid')
    var meta = document.getElementById('latest-meta')
    if (!grid) return
    getJson('/api/latest', { page: 1, pageSize: HOME_SIZE })
      .then(function (data) {
        if (token !== renderSeq) return
        var items = Array.isArray(data.items) ? data.items : []
        if (items.length === 0) {
          grid.innerHTML = ''
          grid.insertAdjacentHTML(
            'afterend',
            stateBoxHtml({
              icon: 'film',
              title: '片库还是空的',
              desc: '先在映盒影院控制台采集一些视频，再回到这里刷新。',
              action: { id: 'reload-home', label: '重新加载' }
            })
          )
          var button = document.getElementById('reload-home')
          if (button) button.addEventListener('click', renderRoute)
          if (meta) meta.textContent = ''
          return
        }
        grid.innerHTML = items.map(posterCardHtml).join('')
        bindCoverImages(grid, items)
        if (meta) meta.textContent = '最新 ' + formatCount(items.length) + ' 部'
      })
      .catch(function (error) {
        if (token !== renderSeq) return
        grid.innerHTML = ''
        // 断网时（装机后从主屏幕打开、家里 Wi-Fi 没连上）给一句能看懂的提示，而不是「读取片库失败」：
        // 浏览器报 navigator.onLine=false 是最直接的信号；拿不到时再看错误码 ——
        // 网络层失败（fetch 直接 reject）没有 status，service worker 的离线兜底给的是 504
        var offline =
          (typeof navigator !== 'undefined' && navigator.onLine === false) ||
          (error && (error.status === undefined || error.status === 504))
        grid.insertAdjacentHTML(
          'afterend',
          stateBoxHtml({
            icon: 'film',
            title: offline ? '连不上电脑上的服务' : '读取片库失败',
            desc: offline
              ? '手机现在没联网，或者电脑上的局域网服务没在运行。连回同一个 Wi-Fi 后点「重新加载」。'
              : errorText(error, '请稍后重试'),
            action: { id: 'reload-home', label: '重新加载' }
          })
        )
        var button = document.getElementById('reload-home')
        if (button) button.addEventListener('click', renderRoute)
        if (meta) meta.textContent = ''
      })
  }

  /**
   * 首页「继续观看」（D-03）：桌面端的观看进度和网页端共用一份，手机看到一半的片子
   * 回到首页就在第一条；点卡片直接进播放页，播放页会自己接着上次的位置。
   */
  function loadRecentRail(token) {
    var section = document.getElementById('recent-section')
    var grid = document.getElementById('recent-grid')
    var meta = document.getElementById('recent-meta')
    if (!section || !grid) return
    getJson('/api/recent', { limit: 12 })
      .then(function (data) {
        if (token !== renderSeq) return
        var items = Array.isArray(data.items) ? data.items : []
        if (items.length === 0) return
        grid.innerHTML = items.map(recentCardHtml).join('')
        bindCoverImages(
          grid,
          items.map(function (entry) {
            return entry.video
          })
        )
        if (meta) meta.textContent = formatCount(items.length) + ' 部没看完'
        section.hidden = false
      })
      .catch(function () {
        // 进度读不到就整块不渲染，不影响首页其它内容
      })
  }

  /** 「继续观看」的卡片：海报卡加一条进度和「看到 mm:ss」 */
  function recentCardHtml(entry) {
    var video = entry.video
    var percent =
      entry.duration > 0 ? Math.min(99, Math.max(1, Math.round((entry.position / entry.duration) * 100))) : 0
    return (
      '<a class="poster-card is-recent" href="#/play/' +
      video.id +
      '?resume=1" aria-label="' +
      esc(video.name) +
      '">' +
      coverHtml(video) +
      '<span class="poster-progress" aria-hidden="true"><i style="width:' +
      percent +
      '%"></i></span>' +
      '<span class="poster-name">' +
      esc(video.name) +
      '</span><span class="poster-meta">' +
      esc(recentMetaText(entry)) +
      '</span></a>'
    )
  }

  function recentMetaText(entry) {
    var parts = []
    if (entry.episodeName) parts.push(entry.episodeName)
    parts.push('看到 ' + clockText(entry.position))
    if (entry.duration > entry.position) {
      parts.push('剩 ' + clockText(Math.max(0, entry.duration - entry.position)))
    }
    return parts.join(' · ')
  }

  /** 首页的「找片看」快捷入口：分类读取失败就整块不出现，不影响其它内容 */
  function loadHomeTypes(token) {
    getJson('/api/categories')
      .then(function (data) {
        if (token !== renderSeq) return
        var categories = Array.isArray(data.categories) ? data.categories : []
        var tops = categories.filter(function (row) {
          return row.parentId === null
        })
        var box = document.getElementById('browse-entry')
        var chips = document.getElementById('home-types')
        if (!box || !chips || tops.length === 0) return
        chips.innerHTML =
          '<a class="type-chip" href="#/browse">全部</a>' +
          tops
            .map(function (top) {
              return (
                '<a class="type-chip" href="#/browse?cat=' +
                encodeURIComponent(top.id) +
                '">' +
                esc(top.name) +
                '</a>'
              )
            })
            .join('')
        box.hidden = false
      })
      .catch(function () {
        // 分类接口不可用时首页照常显示，只是没有这个入口
      })
  }

  /* ── 找片看（分类 + 视频列表） ── */

  function sortCategories(rows) {
    return rows.slice().sort(function (left, right) {
      return (Number(left.sortOrder) || 0) - (Number(right.sortOrder) || 0)
    })
  }

  /**
   * 初始选中：链接里的分类优先，只认两级（一级分类或它的直接子分类）。
   * 分类被删 / 隐藏 / 层级更深时退回「全部」，和展示端列表页同一套口径。
   */
  function resolveBrowseSelection(categories, initialCat) {
    var byId = Object.create(null)
    categories.forEach(function (row) {
      byId[row.id] = row
    })
    var initial = initialCat ? byId[initialCat] : null
    if (!initial) return { topId: null, subId: null }
    if (initial.parentId === null) return { topId: initial.id, subId: null }
    var parent = byId[initial.parentId]
    if (!parent || parent.parentId !== null) return { topId: null, subId: null }
    return { topId: parent.id, subId: initial.id }
  }

  function renderBrowse(route, token) {
    var initialCat = String(route.params.get('cat') || '').trim()
    document.title = '找片看 · ' + APP_TITLE
    app.innerHTML =
      topbarHtml({ nav: 'browse' }) +
      '<main class="page page-browse">' +
      '<header class="browse-head" id="browse-head"><div class="browse-head-inner">' +
      '<div class="browse-head-top"><p class="browse-eyebrow">找片看</p>' +
      '<h1 class="browse-title" id="browse-title">全部视频</h1>' +
      '<span class="browse-meta">按更新时间排序</span></div>' +
      '<nav class="browse-types" id="browse-types" aria-label="视频类型" hidden></nav>' +
      '<nav class="browse-subs" id="browse-subs" aria-label="视频子类型" hidden></nav>' +
      '</div></header>' +
      '<div id="browse-state" hidden></div>' +
      '<div class="browse-grid card-grid" id="browse-grid">' +
      posterSkeletons(9) +
      '</div>' +
      '<div class="browse-footer" id="browse-footer"></div>' +
      '</main>' +
      '<button type="button" class="backtop" id="backtop" aria-label="回到顶部" title="回到顶部" hidden>' +
      icon('up') +
      '</button>'

    var grid = document.getElementById('browse-grid')
    var state = document.getElementById('browse-state')
    var footer = document.getElementById('browse-footer')
    var typeBox = document.getElementById('browse-types')
    var subBox = document.getElementById('browse-subs')
    var titleBox = document.getElementById('browse-title')
    if (!grid || !state || !footer || !typeBox || !subBox || !titleBox) return

    var categories = []
    var tops = []
    var selection = { topId: null, subId: null }
    var filterCat = ''
    /** 这个分类的视频全部是 18+、而桌面端设置里隐藏了 18+：空状态要说清楚原因 */
    var hiddenByAdult = false
    /** 切换分类时递增：旧请求的响应直接丢弃 */
    var generation = 0
    var page = 0
    var loading = false
    var failed = false
    var exhausted = false
    var itemCount = 0
    var seen = Object.create(null)
    var fillFrame = 0
    var scrollFrame = 0

    var findCategory = function (id) {
      for (var index = 0; index < categories.length; index += 1) {
        if (categories[index].id === id) return categories[index]
      }
      return null
    }

    var subsOf = function (topId) {
      return sortCategories(
        categories.filter(function (row) {
          return row.parentId === topId
        })
      )
    }

    var clearState = function () {
      state.hidden = true
      state.innerHTML = ''
    }

    var showState = function (options) {
      grid.innerHTML = ''
      state.hidden = false
      state.innerHTML = stateBoxHtml({
        icon: options.icon || 'film',
        title: options.title,
        desc: options.desc || '',
        action: options.actionId
          ? { id: options.actionId, label: options.actionLabel || '重新加载' }
          : null
      })
      if (!options.actionId) return
      var button = document.getElementById(options.actionId)
      if (button) button.addEventListener('click', options.onAction || renderRoute)
    }

    var showEmpty = function () {
      if (hiddenByAdult) {
        showState({
          icon: 'film',
          title: '这个分类的内容全部是 18+',
          desc: '映盒影院设置里关闭了 18+ 内容，所以这里不显示；在桌面端的「设置 › 内容」里打开「显示 18+ 内容」后就会出现在这里。',
          actionId: 'browse-all',
          actionLabel: '看看全部视频',
          onAction: function () {
            select({ topId: null, subId: null })
          }
        })
        return
      }
      if (filterCat) {
        showState({
          icon: 'film',
          title: '这个分类下还没有视频',
          desc: '换一个类型看看，或者去映盒影院控制台采集一些视频。',
          actionId: 'browse-all',
          actionLabel: '看看全部视频',
          onAction: function () {
            select({ topId: null, subId: null })
          }
        })
        return
      }
      showState({
        icon: 'film',
        title: '片库里还没有视频',
        desc: '先在映盒影院控制台采集一些视频，再回到这里刷新。',
        actionId: 'browse-reload',
        actionLabel: '重新加载',
        onAction: function () {
          startFilter(filterCat)
        }
      })
    }

    var updateFooter = function () {
      if (failed && itemCount > 0) {
        footer.innerHTML =
          '<button type="button" class="ghost-btn" id="browse-retry">加载失败，点击重试</button>'
        var retry = document.getElementById('browse-retry')
        if (retry) {
          retry.addEventListener('click', function () {
            failed = false
            void loadPage(page + 1, true)
          })
        }
        return
      }
      if (loading && itemCount > 0) {
        footer.innerHTML =
          '<span class="browse-foot-text"><span class="spinner is-small"></span>正在加载…</span>'
        return
      }
      if (exhausted && itemCount > 0) {
        footer.innerHTML = '<span class="browse-foot-text">已经全部加载</span>'
        return
      }
      footer.innerHTML = ''
    }

    var maybeFill = function () {
      if (loading || failed || exhausted || itemCount === 0) return
      if (grid.getBoundingClientRect().bottom - window.innerHeight < BROWSE_LOAD_AHEAD) {
        void loadPage(page + 1, true)
      }
    }

    var scheduleFill = function () {
      if (fillFrame) return
      fillFrame = window.requestAnimationFrame(function () {
        fillFrame = 0
        maybeFill()
      })
    }

    var loadPage = function (nextPage, append) {
      if (loading || exhausted) return
      loading = true
      failed = false
      var myGeneration = generation
      if (!append) {
        itemCount = 0
        seen = Object.create(null)
        grid.innerHTML = posterSkeletons(9)
        clearState()
      }
      updateFooter()
      getJson('/api/browse', { cat: filterCat, page: nextPage, pageSize: BROWSE_SIZE })
        .then(function (data) {
          if (token !== renderSeq || myGeneration !== generation) return
          var items = Array.isArray(data.items) ? data.items : []
          // 采集 / 隐藏会让 offset 分页错位，按视频 id 去重
          var fresh = items.filter(function (item) {
            var key = String(item.id)
            if (seen[key]) return false
            seen[key] = true
            return true
          })
          if (!append) grid.innerHTML = ''
          if (!append) hiddenByAdult = data.hiddenByAdult === true
          if (fresh.length > 0) {
            appendHtml(grid, fresh.map(posterCardHtml).join(''), fresh)
          }
          itemCount += fresh.length
          page = nextPage
          // 不统计总数：这一页不满 30 条就是到底
          exhausted = items.length < BROWSE_SIZE
          if (itemCount === 0) showEmpty()
        })
        .catch(function (error) {
          if (token !== renderSeq || myGeneration !== generation) return
          failed = true
          if (itemCount === 0) {
            showState({
              icon: 'film',
              title: '读取片库失败',
              desc: errorText(error, '片库可能正在初始化，请稍后重试。'),
              actionId: 'browse-reload',
              actionLabel: '重新加载',
              onAction: function () {
                startFilter(filterCat)
              }
            })
          }
        })
        .finally(function () {
          if (token !== renderSeq || myGeneration !== generation) return
          loading = false
          updateFooter()
          scheduleFill()
        })
    }

    var startFilter = function (cat) {
      filterCat = cat
      hiddenByAdult = false
      generation += 1
      page = 0
      loading = false
      failed = false
      exhausted = false
      itemCount = 0
      seen = Object.create(null)
      clearState()
      grid.innerHTML = posterSkeletons(9)
      footer.innerHTML = ''
      void loadPage(1, false)
    }

    var paintTitle = function () {
      var top = selection.topId ? findCategory(selection.topId) : null
      var sub = selection.subId ? findCategory(selection.subId) : null
      if (!top) {
        titleBox.textContent = '全部视频'
      } else if (!sub) {
        titleBox.textContent = top.name
      } else {
        titleBox.innerHTML =
          '<span class="browse-title-parent">' +
          esc(top.name) +
          '</span><span class="browse-title-sep">/</span>' +
          esc(sub.name)
      }
      var label = !top ? '全部视频' : !sub ? top.name : top.name + ' / ' + sub.name
      document.title = label + ' · ' + APP_TITLE
    }

    var chipHtml = function (label, active, attribute) {
      return (
        '<button type="button" class="browse-chip' +
        (active ? ' is-active' : '') +
        '" aria-pressed="' +
        active +
        '" ' +
        attribute +
        '>' +
        esc(label) +
        '</button>'
      )
    }

    var paintChips = function () {
      typeBox.hidden = tops.length === 0
      typeBox.innerHTML =
        chipHtml('全部', selection.topId === null, 'data-all="1"') +
        tops
          .map(function (top) {
            return chipHtml(top.name, selection.topId === top.id, 'data-top="' + esc(top.id) + '"')
          })
          .join('')
      var subs = selection.topId ? subsOf(selection.topId) : []
      subBox.hidden = subs.length === 0
      subBox.innerHTML =
        subs.length === 0
          ? ''
          : chipHtml('全部', selection.subId === null, 'data-sub=""') +
            subs
              .map(function (sub) {
                return chipHtml(
                  sub.name,
                  selection.subId === sub.id,
                  'data-sub="' + esc(sub.id) + '"'
                )
              })
              .join('')
    }

    var syncHash = function () {
      var cat = selection.subId || selection.topId || ''
      var next = '#/browse' + (cat ? '?cat=' + encodeURIComponent(cat) : '')
      try {
        window.history.replaceState(null, '', next)
      } catch (error) {
        // 个别内嵌浏览器不支持 replaceState：地址栏不同步，但不影响使用
      }
    }

    var select = function (next) {
      if (selection.topId === next.topId && selection.subId === next.subId) return
      selection = next
      syncHash()
      paintTitle()
      paintChips()
      window.scrollTo(0, 0)
      startFilter(next.subId || next.topId || '')
    }

    typeBox.addEventListener('click', function (event) {
      var button = closestFrom(event, 'button')
      if (!button) return
      if (button.hasAttribute('data-all')) {
        select({ topId: null, subId: null })
        return
      }
      var topId = button.getAttribute('data-top')
      if (topId) select({ topId: topId, subId: null })
    })

    subBox.addEventListener('click', function (event) {
      var button = closestFrom(event, 'button')
      if (!button || !button.hasAttribute('data-sub') || !selection.topId) return
      select({ topId: selection.topId, subId: button.getAttribute('data-sub') || null })
    })

    var syncChrome = function () {
      var y = window.scrollY || window.pageYOffset || 0
      var head = document.getElementById('browse-head')
      if (head) head.classList.toggle('is-compact', y > 96)
      var backtop = document.getElementById('backtop')
      if (backtop) {
        var show = y > BACK_TOP_AT
        backtop.hidden = !show
        backtop.classList.toggle('is-show', show)
      }
    }

    var onScroll = function () {
      if (scrollFrame) return
      scrollFrame = window.requestAnimationFrame(function () {
        scrollFrame = 0
        syncChrome()
        maybeFill()
      })
    }
    window.addEventListener('scroll', onScroll, { passive: true })

    var backtop = document.getElementById('backtop')
    if (backtop) {
      backtop.addEventListener('click', function () {
        var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
        window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' })
      })
    }

    setCleanup(function () {
      window.removeEventListener('scroll', onScroll)
      if (fillFrame) window.cancelAnimationFrame(fillFrame)
      if (scrollFrame) window.cancelAnimationFrame(scrollFrame)
    })

    getJson('/api/categories')
      .then(function (data) {
        if (token !== renderSeq) return
        categories = Array.isArray(data.categories) ? data.categories : []
        tops = sortCategories(
          categories.filter(function (row) {
            return row.parentId === null
          })
        )
        if (tops.length === 0) {
          showState({
            icon: 'film',
            title: '还没有可展示的视频分类',
            desc: '去映盒影院控制台的「分类」建好分类并绑定在线分类后，这里就会出现。',
            actionId: 'browse-reload',
            actionLabel: '重新加载',
            onAction: function () {
              renderRoute()
            }
          })
          return
        }
        selection = resolveBrowseSelection(categories, initialCat)
        // 链接里的分类失效时顺手把地址栏改回「全部」
        syncHash()
        paintTitle()
        paintChips()
        startFilter(selection.subId || selection.topId || '')
      })
      .catch(function (error) {
        if (token !== renderSeq) return
        showState({
          icon: 'film',
          title: '分类读取失败',
          desc: errorText(error, '分类数据可能正在初始化，稍后再试一次。'),
          actionId: 'browse-reload',
          actionLabel: '重新加载',
          onAction: function () {
            renderRoute()
          }
        })
      })
  }

  /* ── 搜索结果 ── */

  function resultRowHtml(item, keyword) {
    var extras = []
    if (item.intro) {
      extras.push('<span class="result-intro">' + esc(item.intro) + '</span>')
    }
    if (item.vodActor) {
      extras.push('<span class="result-actor">主演：' + esc(item.vodActor) + '</span>')
    }
    return (
      '<a class="result-row" href="#/play/' +
      item.id +
      '">' +
      coverHtml(item, 'row') +
      '<span class="result-body"><span class="result-title">' +
      highlight(item.name, keyword) +
      '</span><span class="result-meta">' +
      esc(metaLine(item)) +
      '</span>' +
      extras.join('') +
      '</span>' +
      '<span class="result-go" aria-hidden="true">' +
      icon('chevron') +
      '</span></a>'
    )
  }

  function renderSearch(route, token) {
    var keyword = String(route.params.get('q') || '')
      .trim()
      .slice(0, 60)
    var mode = route.params.get('mode') === 'online' ? 'online' : 'local'
    if (!keyword) {
      navigate('/')
      return
    }
    modeValue = mode
    storeMode(mode)
    document.title = keyword + ' · ' + APP_TITLE
    app.innerHTML =
      topbarHtml({ back: true }) +
      '<main class="page page-search">' +
      searchPanelHtml(keyword, mode) +
      '<div id="result-summary"></div><div id="site-report"></div>' +
      '<div class="result-list" id="result-list">' +
      rowSkeletons(5) +
      '</div><div id="load-more-wrap"></div>' +
      '<footer class="page-foot"><span><strong>映盒影院</strong> · 局域网影院</span><span>内容来自本片库 · 请在同一局域网内使用</span></footer>' +
      '</main>'
    bindBack()
    bindSearch({
      mode: mode,
      onSubmit: function (word, nextMode) {
        navigate('/search?q=' + encodeURIComponent(word) + '&mode=' + nextMode)
      },
      onModeChange: function (nextMode, currentText) {
        var word = currentText || keyword
        if (word) navigate('/search?q=' + encodeURIComponent(word) + '&mode=' + nextMode)
      }
    })

    var list = document.getElementById('result-list')
    var summary = document.getElementById('result-summary')
    var report = document.getElementById('site-report')
    var moreWrap = document.getElementById('load-more-wrap')
    if (!list) return

    var page = 1
    var itemCount = 0
    var total = 0
    var loading = false
    var exhausted = false
    var seenIds = Object.create(null)

    var updateMore = function () {
      if (!moreWrap) return
      if (exhausted || itemCount === 0) {
        moreWrap.innerHTML = ''
        return
      }
      moreWrap.innerHTML =
        '<div class="load-more"><button type="button" class="ghost-btn" id="load-more"' +
        (loading ? ' disabled' : '') +
        '>' +
        (loading ? '正在加载…' : '加载更多') +
        '</button></div>'
      var button = document.getElementById('load-more')
      if (button) {
        button.addEventListener('click', function () {
          if (!loading) void load(page + 1, true)
        })
      }
    }

    var setSummary = function (data) {
      if (!summary) return
      var sites = Array.isArray(data.sites) ? data.sites : []
      if (mode === 'online') {
        var failed = sites.filter(function (site) {
          return !site.ok
        }).length
        var tags = ['<span class="summary-tag is-online">' + icon('wifi') + ' 在线检索</span>']
        if (data.siteCount) {
          tags.push(
            '<span class="summary-tag">' + formatCount(data.siteCount) + ' 个站点参与</span>'
          )
        } else {
          tags.push('<span class="summary-tag">没有可用站点</span>')
        }
        if (data.queued) {
          tags.push(
            '<span class="summary-tag">已触发 ' + formatCount(data.queued) + ' 个后台任务</span>'
          )
        }
        if (data.truncated) tags.push('<span class="summary-tag">结果较多，只显示前 200 条</span>')
        summary.innerHTML =
          '<strong>' + formatCount(data.total || 0) + '</strong><span>条结果</span>' + tags.join('')
        if (report && sites.length > 0) {
          var rows = sites
            .map(function (site) {
              var name = site.siteName || site.siteId || '站点'
              var detail = site.ok
                ? site.recordCount > site.count
                  ? '返回 ' +
                    formatCount(site.count) +
                    ' 条，站点报告共 ' +
                    formatCount(site.recordCount) +
                    ' 条'
                  : '返回 ' + formatCount(site.count) + ' 条'
                : '请求失败（' + esc(site.error || '未知错误') + '）'
              return (
                '<li class="' +
                (site.ok ? '' : 'is-failed') +
                '">' +
                esc(name) +
                '：' +
                detail +
                '</li>'
              )
            })
            .join('')
          report.innerHTML =
            '<details class="site-report"><summary>分站结果（' +
            formatCount(sites.length - failed) +
            ' / ' +
            formatCount(sites.length) +
            ' 成功）</summary><ul>' +
            rows +
            '</ul></details>'
        }
        return
      }
      summary.innerHTML =
        '<strong>' +
        formatCount(data.total || 0) +
        '</strong><span>条结果</span><span class="summary-tag">本地片库</span>'
    }

    var load = function (nextPage, append) {
      if (loading) return
      loading = true
      if (!append) {
        list.innerHTML = rowSkeletons(5)
        if (summary) {
          summary.innerHTML =
            '<span class="summary-tag">' +
            (mode === 'online' ? '正在检索在线站点…' : '正在检索…') +
            '</span>'
        }
        if (report) report.innerHTML = ''
        if (moreWrap) moreWrap.innerHTML = ''
      } else if (moreWrap) {
        moreWrap.innerHTML =
          '<div class="load-more"><button type="button" class="ghost-btn" disabled>正在加载…</button></div>'
      }

      getJson('/api/search', {
        q: keyword,
        mode: mode,
        page: nextPage,
        pageSize: PAGE_SIZE
      })
        .then(function (data) {
          if (token !== renderSeq) return
          var items = Array.isArray(data.items) ? data.items : []
          // 采集 / 删除会让 offset 分页错位，按视频 id 去重，避免同一行出现两次
          var fresh = items.filter(function (item) {
            var key = String(item.id)
            if (seenIds[key]) return false
            seenIds[key] = true
            return true
          })
          page = nextPage
          if (!append) list.innerHTML = ''
          if (fresh.length === 0 && !append) {
            list.innerHTML = stateBoxHtml({
              icon: 'search',
              title: '没有找到相关视频',
              desc:
                mode === 'online'
                  ? '换一个关键词试试，或者切到本地片库。'
                  : '换一个关键词试试，片名里可能没有这几个字。'
            })
          } else {
            appendHtml(
              list,
              fresh
                .map(function (item) {
                  return resultRowHtml(item, keyword)
                })
                .join(''),
              fresh
            )
          }
          itemCount += fresh.length
          total = Number(data.total) || itemCount
          setSummary(data)
          var size = Number(data.pageSize) || PAGE_SIZE
          if (mode === 'online') exhausted = true
          else exhausted = items.length < size || (total > 0 && itemCount >= total)
          updateMore()
        })
        .catch(function (error) {
          if (token !== renderSeq) return
          if (!append) list.innerHTML = ''
          list.insertAdjacentHTML(
            'afterbegin',
            stateBoxHtml({
              icon: 'search',
              title: '检索失败',
              desc: errorText(error, '请稍后重试'),
              action: { id: 'retry-search', label: '重新检索' }
            })
          )
          var retry = document.getElementById('retry-search')
          if (retry) {
            retry.addEventListener('click', function () {
              void load(1, false)
            })
          }
          if (summary) summary.innerHTML = ''
          if (report) report.innerHTML = ''
        })
        .finally(function () {
          loading = false
          if (token === renderSeq) updateMore()
        })
    }

    void load(1, false)
  }

  /* ── 下载中心（本机缓存） ── */

  /** 字节数：缓存包普遍是几百 MB，GB 以上再给两位小数 */
  function formatSize(bytes) {
    var value = Number(bytes) || 0
    if (value <= 0) return '未知大小'
    if (value >= 1024 * 1024 * 1024) return (value / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
    if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + ' MB'
    return Math.max(1, Math.round(value / 1024)) + ' KB'
  }

  function cacheInitial(title) {
    var text = String(title || '').trim()
    return text ? text.slice(0, 1) : '缓'
  }

  /** 按 videoId 聚合成组：同一部视频的多集收成一张卡，单集直接平铺 */
  function cacheGroups(items) {
    var groups = []
    var byVideo = {}
    items.forEach(function (item) {
      var key = String(item.videoId)
      var group = byVideo[key]
      if (!group) {
        group = { videoId: item.videoId, title: item.title, items: [] }
        byVideo[key] = group
        groups.push(group)
      }
      group.items.push(item)
    })
    groups.forEach(function (group) {
      // 线路 + 集号：同一部剧从多条线路缓存时也按线路归拢，播放页的缓存线路用同一顺序
      group.items.sort(function (a, b) {
        return (
          (a.lineIndex || 0) - (b.lineIndex || 0) || (a.episodeIndex || 0) - (b.episodeIndex || 0)
        )
      })
      group.size = group.items.reduce(function (sum, item) {
        return sum + (Number(item.size) || 0)
      }, 0)
      group.latest = group.items.reduce(function (latest, item) {
        return item.updatedAt > latest ? item.updatedAt : latest
      }, '')
      group.newest = group.items.reduce(function (newest, item) {
        return item.updatedAt > newest.updatedAt ? item : newest
      }, group.items[0])
    })
    return groups
  }

  function cacheEpisodeOf(item) {
    var episode = String(item.episodeName || '').trim()
    return episode && episode !== item.title ? episode : ''
  }

  function cacheMetaOf(item) {
    return unique([item.sourceName, formatSize(item.size), formatDate(item.updatedAt)]).join(' · ')
  }

  function cachePlayHref(item) {
    return '#/play/' + item.videoId + '?cache=' + encodeURIComponent(item.id)
  }

  function cacheRowHtml(item, grouped) {
    var title = grouped ? item.episodeName || '正片' : item.title
    var episode = grouped ? '' : cacheEpisodeOf(item)
    return (
      '<a class="cache-row" href="' +
      cachePlayHref(item) +
      '">' +
      '<span class="cache-play" aria-hidden="true">' +
      icon('play') +
      '</span>' +
      '<span class="cache-body"><span class="cache-title">' +
      esc(title) +
      (episode ? '<span class="cache-ep"> · ' + esc(episode) + '</span>' : '') +
      '</span><span class="cache-meta">' +
      esc(cacheMetaOf(item)) +
      '</span></span>' +
      '<span class="cache-go" aria-hidden="true">' +
      icon('chevron') +
      '</span></a>'
    )
  }

  function cacheGroupCardHtml(group) {
    return (
      '<a class="cache-group" href="#/downloads?video=' +
      group.videoId +
      '">' +
      '<span class="cache-cover" aria-hidden="true">' +
      esc(cacheInitial(group.title)) +
      '</span>' +
      '<span class="cache-body"><span class="cache-group-title-row"><span class="cache-title">' +
      esc(group.title) +
      '</span><span class="cache-badge">共 ' +
      formatCount(group.items.length) +
      ' 集</span></span><span class="cache-meta">' +
      esc(unique([formatSize(group.size), '最近更新 ' + formatDate(group.latest)]).join(' · ')) +
      '</span><span class="cache-hint">最近缓存：' +
      esc(group.newest.episodeName || '正片') +
      '</span></span>' +
      '<span class="cache-go" aria-hidden="true">' +
      icon('chevron') +
      '</span></a>'
    )
  }

  function cacheEmptyHtml(title, desc, action) {
    return stateBoxHtml({ icon: 'film', title: title, desc: desc, action: action })
  }

  /**
   * 我的收藏（D-03）：和桌面端收藏页是同一张表 —— 手机上点的心形，电脑上打开就在；
   * 反过来也一样。已删除 / 隐藏 / 18+ 的收藏由主进程按展示端口径过滤掉。
   */
  function renderFavorites(route, token) {
    document.title = '我的收藏 · ' + APP_TITLE
    app.innerHTML =
      topbarHtml({ nav: 'favorites' }) +
      '<main class="page page-favorites">' +
      '<section class="favorites-hero"><p class="eyebrow">两端一致</p><h1>我的收藏</h1>' +
      '<p class="hero-desc">在电脑上或手机上收藏的片子都在这儿；点开直接播，进度也会接着上次。</p>' +
      '<p class="favorites-meta" id="favorites-meta">正在读取收藏…</p></section>' +
      '<div id="favorites-body"><div class="state-box"><span class="spinner"></span><p>正在读取收藏…</p></div></div>' +
      '</main>'

    var body = document.getElementById('favorites-body')
    var meta = document.getElementById('favorites-meta')
    if (!body) return

    getJson('/api/favorites')
      .then(function (data) {
        if (token !== renderSeq) return
        var items = Array.isArray(data.items) ? data.items : []
        if (items.length === 0) {
          body.innerHTML = stateBoxHtml({
            icon: 'film',
            title: '还没有收藏',
            desc: '在播放页点一下心形，手机和电脑上都会记着。',
            action: { id: 'favorites-home', label: '去首页看看' }
          })
          var homeButton = document.getElementById('favorites-home')
          if (homeButton) {
            homeButton.addEventListener('click', function () {
              navigate('/')
            })
          }
          if (meta) meta.textContent = '共 0 部'
          return
        }
        body.innerHTML = '<div class="card-grid">' + items.map(posterCardHtml).join('') + '</div>'
        bindCoverImages(body, items)
        if (meta) meta.textContent = '共 ' + formatCount(items.length) + ' 部'
      })
      .catch(function (error) {
        if (token !== renderSeq) return
        body.innerHTML = stateBoxHtml({
          icon: 'film',
          title: '读取收藏失败',
          desc: errorText(error, '请稍后重试'),
          action: { id: 'favorites-reload', label: '重新加载' }
        })
        var reload = document.getElementById('favorites-reload')
        if (reload) reload.addEventListener('click', renderRoute)
        if (meta) meta.textContent = ''
      })
  }

  function renderDownloads(route, token) {
    document.title = '下载中心 · ' + APP_TITLE
    var rawVideo = route.params.get('video')
    var videoId = rawVideo === null ? 0 : Number(rawVideo)
    var grouped = Number.isSafeInteger(videoId) && videoId > 0
    app.innerHTML =
      topbarHtml({ nav: 'downloads' }) +
      '<main class="page page-downloads">' +
      (grouped
        ? '<a class="cache-back" href="#/downloads">' + icon('back') + ' 返回列表</a>'
        : '<section class="downloads-hero"><p class="eyebrow">本机缓存</p><h1>下载中心</h1>' +
          '<p class="hero-desc">已经缓存到这台电脑的剧集，点开就能直接播放，占用的是局域网带宽，不走外网。</p>' +
          '<p class="downloads-meta" id="downloads-meta">正在读取缓存记录…</p></section>') +
      '<div id="downloads-body"><div class="state-box"><span class="spinner"></span><p>正在读取缓存记录…</p></div></div>' +
      '</main>'

    var body = document.getElementById('downloads-body')
    if (!body) return
    var meta = document.getElementById('downloads-meta')

    getJson('/api/downloads', grouped ? { video: videoId } : null)
      .then(function (data) {
        if (token !== renderSeq) return
        var items = Array.isArray(data.items) ? data.items : []
        if (grouped) {
          renderCacheGroup(body, items)
          return
        }
        if (items.length === 0) {
          body.innerHTML = cacheEmptyHtml(
            '还没有缓存任何视频',
            '在桌面版播放页点「缓存本集」，缓存完成后这里就能直接播放。',
            { id: 'downloads-home', label: '回到首页' }
          )
          var homeButton = document.getElementById('downloads-home')
          if (homeButton) {
            homeButton.addEventListener('click', function () {
              navigate('/')
            })
          }
          if (meta) meta.textContent = '共 0 部 · 0 集'
          return
        }
        var groups = cacheGroups(items)
        var totalBytes = groups.reduce(function (sum, group) {
          return sum + group.size
        }, 0)
        body.innerHTML =
          '<div class="cache-list">' +
          groups
            .map(function (group) {
              return group.items.length >= 2
                ? cacheGroupCardHtml(group)
                : cacheRowHtml(group.items[0], false)
            })
            .join('') +
          '</div>'
        if (meta) {
          meta.textContent =
            '共 ' +
            formatCount(groups.length) +
            ' 部 · ' +
            formatCount(items.length) +
            ' 集 · ' +
            formatSize(totalBytes)
        }
      })
      .catch(function (error) {
        if (token !== renderSeq) return
        body.innerHTML = cacheEmptyHtml(
          '读取下载中心失败',
          errorText(error, '请确认桌面版的局域网影院仍在运行，然后重试。'),
          { id: 'downloads-retry', label: '重新读取' }
        )
        var retry = document.getElementById('downloads-retry')
        if (retry) {
          retry.addEventListener('click', function () {
            renderDownloads(route, ++renderSeq)
          })
        }
        if (meta) meta.textContent = ''
      })
  }

  function renderCacheGroup(body, items) {
    if (items.length === 0) {
      body.innerHTML = cacheEmptyHtml(
        '这个视频的缓存已经不在了',
        '它可能在电脑上被删除，或者下载记录被清理了。',
        { id: 'downloads-back', label: '返回列表' }
      )
      var backButton = document.getElementById('downloads-back')
      if (backButton) {
        backButton.addEventListener('click', function () {
          navigate('/downloads')
        })
      }
      return
    }
    var group = cacheGroups(items)[0]
    document.title = group.title + ' · 下载中心 · ' + APP_TITLE
    body.innerHTML =
      '<section class="cache-group-head"><h1>' +
      esc(group.title) +
      '</h1><p class="cache-meta">共 ' +
      formatCount(group.items.length) +
      ' 集 · ' +
      formatSize(group.size) +
      ' · 最近更新 ' +
      esc(formatDate(group.latest)) +
      '</p></section><div class="cache-list">' +
      group.items
        .map(function (item) {
          return cacheRowHtml(item, true)
        })
        .join('') +
      '</div>'
  }

  /* ── 播放页 ── */

  function episodeLabel(name, index) {
    var text = String(name || '').trim()
    var numbered = text.match(/第\s*(\d+)\s*[集话期回]/)
    var plain = text.match(/^(\d+)$/)
    var digits = (numbered && numbered[1]) || (plain && plain[1]) || ''
    if (digits) return { number: String(Number(digits)).padStart(2, '0'), caption: '' }
    return { number: String(index + 1).padStart(2, '0'), caption: text }
  }

  function renderPlay(route, token) {
    document.title = '播放 · ' + APP_TITLE
    app.innerHTML =
      topbarHtml({ back: true }) +
      '<main class="page page-play"><div class="state-box" id="play-loading"><span class="spinner"></span><p>正在读取播放信息…</p></div></main>'
    bindBack()
    // 详情和本机缓存分开取：视频已经从片库消失、但电脑上还留着缓存时，也能直接播缓存
    var detail = getJson('/api/video/' + route.id)
      .then(function (data) {
        return data.video || null
      })
      .catch(function () {
        return null
      })
    var cached = getJson('/api/downloads', { video: route.id })
      .then(function (data) {
        return Array.isArray(data.items) ? data.items : []
      })
      .catch(function () {
        return []
      })
    // 续播位置（D-03）：和桌面端共用一份观看记录，读不到就当作从头播
    var saved = getJson('/api/progress', { video: route.id })
      .then(function (data) {
        return data && data.progress ? data : null
      })
      .catch(function () {
        return null
      })
    Promise.all([detail, cached, saved]).then(function (results) {
      if (token !== renderSeq) return
      var video = results[0]
      var items = results[1]
      var progressInfo = results[2]
      if (!video && items.length === 0) {
        app.innerHTML =
          topbarHtml({ back: true }) +
          '<main class="page page-play">' +
          stateBoxHtml({
            icon: 'film',
            title: '无法打开这个视频',
            desc: '它可能已经被删除，或者片库正在清理缓存。',
            action: { id: 'play-back', label: '回到首页' }
          }) +
          '</main>'
        bindBack()
        var button = document.getElementById('play-back')
        if (button) {
          button.addEventListener('click', function () {
            navigate('/')
          })
        }
        return
      }
      if (!video) {
        video = {
          id: route.id,
          name: (items[0] && items[0].title) || '本机缓存',
          pic: '',
          picCandidates: [],
          note: '本机缓存',
          intro: '',
          vodActor: '',
          vodClass: '',
          year: '',
          area: '',
          sourceCount: 0,
          sources: []
        }
      }
      renderPlayDetail(route, video, items, progressInfo)
    })
  }

  function renderPlayDetail(route, video, cachedItems, progressInfo) {
    var lines = []
    ;(video.sources || []).forEach(function (source) {
      ;(source.lines || []).forEach(function (line, lineIndex) {
        // 网页播放器只认 m3u8：mp4 / flv / 分享页这类直链直接不显示。
        // 先记下采集里的原始集下标再过滤 —— 续播按这个下标对齐桌面端的进度记录。
        var episodes = (line.episodes || [])
          .map(function (episode, epIndex) {
            return {
              name: episode.name,
              url: episode.url,
              episodeIndex: epIndex,
              sourceId: Number(source.id) || 0,
              lineIndex: lineIndex
            }
          })
          .filter(function (episode) {
            return safeUrl(episode.url) && isHls(episode.url)
          })
        if (episodes.length === 0) return
        lines.push({
          key: String(source.id) + '-' + lineIndex,
          sourceName: source.siteName || '来源',
          flag: line.flag || '默认线路',
          episodes: episodes
        })
      })
    })

    // 本机缓存排在最前面：缓存过的集直接读电脑上的缓存包，比走外网稳
    var cachedEpisodes = (cachedItems || [])
      .slice()
      .sort(function (a, b) {
        return (
          (a.lineIndex || 0) - (b.lineIndex || 0) || (a.episodeIndex || 0) - (b.episodeIndex || 0)
        )
      })
      .filter(function (item) {
        return (
          item && typeof item.playUrl === 'string' && item.playUrl.indexOf('/api/cached/') === 0
        )
      })
      .map(function (item) {
        return {
          name: item.episodeName || '正片',
          url: item.playUrl,
          local: true,
          recordId: item.id,
          episodeIndex: typeof item.episodeIndex === 'number' ? item.episodeIndex : 0,
          sourceId: typeof item.sourceId === 'number' ? item.sourceId : 0,
          lineIndex: typeof item.lineIndex === 'number' ? item.lineIndex : 0
        }
      })
    if (cachedEpisodes.length > 0) {
      lines.unshift({
        key: 'cache',
        sourceName: '本机缓存',
        flag: '本地缓存',
        episodes: cachedEpisodes,
        local: true
      })
    }

    if (lines.length === 0) {
      app.innerHTML =
        topbarHtml({ back: true }) +
        '<main class="page page-play">' +
        stateBoxHtml({
          icon: 'film',
          title: '这个视频还没有 m3u8 线路',
          desc: '采集站暂时没有提供可播放的 m3u8 地址，可以过一会儿再试。',
          action: { id: 'play-back', label: '回到首页' }
        }) +
        '</main>'
      bindBack()
      var backButton = document.getElementById('play-back')
      if (backButton) {
        backButton.addEventListener('click', function () {
          navigate('/')
        })
      }
      return
    }

    var requestedKey = route.params.get('line') || ''
    var requestedCache = route.params.get('cache') || ''
    var requestedEpRaw = route.params.get('ep')
    var requestedEp = requestedEpRaw === null ? 0 : Number(requestedEpRaw)
    var cacheIndex = function (item) {
      if (!requestedCache || !item || !item.episodes) return -1
      for (var position = 0; position < item.episodes.length; position += 1) {
        if (item.episodes[position].recordId === requestedCache) return position
      }
      return -1
    }
    var line = lines.find(function (item) {
      return item.key === requestedKey
    })
    if (!line && requestedCache) {
      // 下载中心点进来：直接落到这条缓存集所属的线路
      line = lines.find(function (item) {
        return cacheIndex(item) >= 0
      })
    }
    if (!line) line = lines[0]
    var index =
      Number.isInteger(requestedEp) && requestedEp >= 0 && requestedEp < line.episodes.length
        ? requestedEp
        : 0
    // 同一集可能来自不同线路，按记录 id 定位比按集号可靠
    var cachedPosition = cacheIndex(line)
    if (cachedPosition >= 0) index = cachedPosition
    /**
     * 续播（D-03）：桌面端「打开视频时自动续播」打开时，普通入口也接着上次；
     * 关掉时只有「继续观看」入口（带 ?resume=1）才跳。用户在地址里明确指定了集数就不抢。
     */
    var fromRail = route.params.get('resume') === '1'
    var resumeAt = 0
    if (
      progressInfo &&
      progressInfo.progress &&
      (progressInfo.autoResume === true || fromRail) &&
      requestedEpRaw === null &&
      !requestedCache
    ) {
      var saved = progressInfo.progress
      var savedLine = lines.find(function (item) {
        return (
          !item.local &&
          Number(item.key.split('-')[0]) === Number(saved.sourceId) &&
          Number(item.key.split('-')[1]) === Number(saved.lineIndex)
        )
      })
      if (savedLine) {
        var position = savedLine.episodes.findIndex(function (episode) {
          return episode.episodeIndex === saved.episodeIndex
        })
        if (position >= 0) {
          line = savedLine
          index = position
          resumeAt = Number(saved.position) || 0
        }
      }
    }
    var autoNext = readAutoNext()
    var poster = imageUrl(picOf(video))
    var intro = String(video.intro || '')
    var metaParts = unique([
      video.note,
      video.year,
      video.area,
      video.vodClass,
      video.sourceCount ? video.sourceCount + ' 个站点来源' : ''
    ])
    var infoRows = []
    if (video.vodActor) {
      infoRows.push('<div><dt>主演</dt><dd>' + esc(video.vodActor) + '</dd></div>')
    }
    if (video.vodClass) {
      infoRows.push('<div><dt>类型</dt><dd>' + esc(video.vodClass) + '</dd></div>')
    }
    if (video.year || video.area) {
      infoRows.push(
        '<div><dt>年份</dt><dd>' + esc(unique([video.year, video.area]).join(' · ')) + '</dd></div>'
      )
    }
    infoRows.push(
      '<div><dt>来源</dt><dd>' +
        esc(video.sourceCount ? video.sourceCount + ' 个站点' : '—') +
        '</dd></div>'
    )

    app.innerHTML =
      topbarHtml({ back: true }) +
      '<main class="page page-play"><div class="play-layout"><div class="play-main">' +
      '<div class="stage" id="stage">' +
      '<video id="video" controls playsinline webkit-playsinline preload="metadata"' +
      (poster ? ' poster="' + esc(poster) + '"' : '') +
      '></video>' +
      '<div class="stage-spinner" id="stage-spinner"><span class="spinner"></span></div>' +
      '<div class="stage-error" id="stage-error" hidden><p id="stage-error-text"></p><button type="button" class="ghost-btn" id="retry-btn">重新加载</button></div>' +
      '</div>' +
      '<div class="play-head"><div><h1>' +
      esc(video.name) +
      '</h1><p class="play-sub" id="play-sub">' +
      esc(metaParts.join(' · ')) +
      '</p></div><div class="play-actions">' +
      '<button type="button" class="ghost-btn heart-btn" id="fav-btn" aria-pressed="false">' +
      icon('heart') +
      ' <span id="fav-label">收藏</span></button>' +
      '<button type="button" class="ghost-btn" id="reload-btn">' +
      icon('refresh') +
      ' 刷新</button></div></div>' +
      '<div class="play-resume" id="resume-chip" hidden><span id="resume-text"></span>' +
      '<button type="button" id="resume-restart">从头播放</button></div>' +
      (intro
        ? '<div class="play-intro"><h2>简介</h2><p class="intro-text' +
          (intro.length > 120 ? ' is-clamped' : '') +
          '" id="intro-text">' +
          esc(intro) +
          '</p>' +
          (intro.length > 120
            ? '<button type="button" class="intro-toggle" id="intro-toggle">展开</button>'
            : '') +
          '</div>'
        : '') +
      '</div><aside class="play-side">' +
      '<section class="panel"><div class="panel-head"><h2>线路</h2><span>' +
      formatCount(lines.length) +
      ' 条 · 仅 m3u8</span></div><div class="line-list" id="line-list"></div></section>' +
      '<section class="panel"><div class="panel-head"><h2>选集</h2><span id="ep-count"></span></div><div class="episode-grid" id="episode-grid"></div></section>' +
      '<label class="switch-row"><span>自动连播</span><input type="checkbox" id="auto-next"' +
      (autoNext ? ' checked' : '') +
      ' /><i class="switch"></i></label>' +
      '<section class="panel"><div class="panel-head"><h2>信息</h2></div><dl class="info-list">' +
      infoRows.join('') +
      '</dl></section>' +
      '</aside></div></main>'

    bindBack()

    var videoEl = document.getElementById('video')
    var spinner = document.getElementById('stage-spinner')
    var errorBox = document.getElementById('stage-error')
    var errorTextEl = document.getElementById('stage-error-text')
    var lineList = document.getElementById('line-list')
    var episodeGrid = document.getElementById('episode-grid')
    var playSub = document.getElementById('play-sub')
    if (!videoEl || !lineList || !episodeGrid) return

    var hls = null
    var loadToken = 0
    var failureCount = 0

    var lineLabel = function (item) {
      if (item.local) return '本机缓存'
      var base = item.flag || '默认线路'
      var count = lines.filter(function (other) {
        return (other.flag || '默认线路') === base
      }).length
      return count > 1 ? item.sourceName + ' · ' + base : base
    }

    var showSpinner = function (show) {
      if (spinner) spinner.hidden = !show
    }

    var hideError = function () {
      if (errorBox) errorBox.hidden = true
    }

    var showError = function (message) {
      if (errorTextEl) errorTextEl.textContent = message
      if (errorBox) errorBox.hidden = false
      showSpinner(false)
    }

    var updateHash = function () {
      var next =
        '#/play/' + video.id + '?line=' + encodeURIComponent(line.key) + '&ep=' + String(index)
      try {
        window.history.replaceState(null, '', next)
      } catch (error) {
        // 某些内嵌浏览器不支持 replaceState，忽略即可
      }
    }

    var updateSubtitle = function () {
      var episode = line.episodes[index]
      var extra = unique([video.note, episode && episode.name, line.local ? '本机缓存' : '']).join(
        ' · '
      )
      if (playSub) playSub.textContent = extra || metaParts.join(' · ')
      document.title =
        video.name + (episode && episode.name ? ' · ' + episode.name : '') + ' · ' + APP_TITLE
    }

    var paintLines = function () {
      lineList.innerHTML = lines
        .map(function (item) {
          return (
            '<button type="button" class="chip' +
            (item.key === line.key ? ' is-active' : '') +
            '" data-line="' +
            esc(item.key) +
            '">' +
            esc(lineLabel(item)) +
            '</button>'
          )
        })
        .join('')
    }

    var paintEpisodes = function () {
      episodeGrid.innerHTML = line.episodes
        .map(function (episode, epIndex) {
          var label = episodeLabel(episode.name, epIndex)
          return (
            '<button type="button" class="episode' +
            (epIndex === index ? ' is-active' : '') +
            '" data-ep="' +
            epIndex +
            '" title="' +
            esc(episode.name || '') +
            '"><span>' +
            label.number +
            '</span>' +
            (label.caption ? '<small>' + esc(label.caption) + '</small>' : '') +
            '</button>'
          )
        })
        .join('')
      var count = document.getElementById('ep-count')
      if (count) count.textContent = formatCount(line.episodes.length) + ' 集'
      var active = episodeGrid.querySelector('.episode.is-active')
      if (active) {
        episodeGrid.scrollTop = Math.max(0, active.offsetTop - episodeGrid.offsetTop - 40)
      }
    }

    var playVideo = function () {
      var result = videoEl.play()
      if (result && typeof result.catch === 'function') {
        result.catch(function () {
          // 浏览器拦截自动播放时，用户点播放键即可
        })
      }
    }

    var loadHls = function () {
      if (window.Hls) return Promise.resolve(window.Hls)
      if (hlsPromise) return hlsPromise
      hlsPromise = new Promise(function (resolve) {
        var script = document.createElement('script')
        script.src = HLS_SCRIPT
        script.async = true
        script.onload = function () {
          if (window.Hls) {
            resolve(window.Hls)
          } else {
            hlsPromise = null
            resolve(null)
          }
        }
        script.onerror = function () {
          hlsPromise = null
          resolve(null)
        }
        document.head.appendChild(script)
      })
      return hlsPromise
    }

    var loadEpisode = function (autoplay) {
      var currentToken = ++loadToken
      var episode = line.episodes[index]
      if (!episode) return
      hideError()
      showSpinner(true)
      if (hls) {
        try {
          hls.destroy()
        } catch (error) {
          // 已销毁
        }
        hls = null
      }
      videoEl.pause()
      videoEl.removeAttribute('src')
      videoEl.load()
      updateSubtitle()
      var local = Boolean(episode.local) && episode.url.indexOf('/api/cached/') === 0
      if (!local && !isHls(episode.url)) {
        showError('这条线路不是 m3u8，暂时无法播放。')
        return
      }
      // 本机缓存包直接按同源地址取，不用再走第三方代理
      var src = local ? episode.url : '/api/play.m3u8?u=' + encodeURIComponent(episode.url)
      // 注意：Chromium 对 canPlayType('application/vnd.apple.mpegurl') 也返回 'maybe'，
      // 但实际播不了 HLS，所以先用 hls.js 的 MSE 能力判断，原生 HLS 只做兜底。
      loadHls().then(function (Hls) {
        if (currentToken !== loadToken) return
        if (Hls && typeof Hls.isSupported === 'function' && Hls.isSupported()) {
          var instance = new Hls({ enableWorker: true, backBufferLength: 90 })
          hls = instance
          instance.on(Hls.Events.MANIFEST_PARSED, function () {
            if (currentToken !== loadToken) return
            showSpinner(false)
            if (autoplay) playVideo()
          })
          instance.on(Hls.Events.ERROR, function (_event, data) {
            if (currentToken !== loadToken || !data || !data.fatal) return
            if (failureCount < 1) {
              failureCount += 1
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                instance.startLoad()
                return
              }
              if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                instance.recoverMediaError()
                return
              }
            }
            showError('这条线路播放失败，换一条线路或稍后重试。')
          })
          instance.attachMedia(videoEl)
          instance.on(Hls.Events.MEDIA_ATTACHED, function () {
            if (currentToken === loadToken) instance.loadSource(src)
          })
          return
        }
        if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
          videoEl.src = src
          videoEl.load()
          if (autoplay) playVideo()
          return
        }
        showError('当前浏览器不支持 HLS 播放，请使用 Safari 或新版 Chrome。')
      })
    }

    /* ── 续播 / 进度上报（D-03）：写进和桌面端同一份观看记录 ── */

    var resumeChip = document.getElementById('resume-chip')
    var resumeText = document.getElementById('resume-text')
    var pendingStart = resumeAt

    var hideResumeChip = function () {
      if (resumeChip) resumeChip.hidden = true
    }

    /** 这一集当前的对齐信息：sourceId / lineIndex / 原始集下标都要和桌面端一致 */
    var currentProgress = function () {
      var episode = line.episodes[index]
      if (!episode) return null
      var duration = Number.isFinite(videoEl.duration) ? videoEl.duration : 0
      var position = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0
      return {
        videoId: video.id,
        sourceId: line.local ? Number(episode.sourceId) || 0 : Number(line.key.split('-')[0]) || 0,
        lineIndex: line.local
          ? Number(episode.lineIndex) || 0
          : Number(line.key.split('-')[1]) || 0,
        episodeIndex:
          typeof episode.episodeIndex === 'number' ? episode.episodeIndex : index,
        episodeName: episode.name || '',
        position: position,
        duration: duration
      }
    }

    /**
     * 上报一次进度。`final` 时用 keepalive / sendBeacon —— 关页面那一瞬间普通 fetch 会被掐掉。
     * 没读到时长（还没起播）就不写，免得把进度冲成 0。
     */
    var reportProgress = function (options) {
      var payload = currentProgress()
      if (!payload) return
      var finished = options && options.finished === true
      if (options && options.reset === true) payload.reset = true
      if (finished) payload.finished = true
      if (!payload.duration && !finished) return
      if (finished) payload.position = payload.duration
      var body = JSON.stringify(payload)
      var final = options && options.final === true
      try {
        if (final && navigator.sendBeacon) {
          navigator.sendBeacon('/api/progress', new Blob([body], { type: 'application/json' }))
          return
        }
      } catch (error) {
        // sendBeacon 不可用就退回 fetch
      }
      fetch('/api/progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        keepalive: final === true
      }).catch(function () {
        // 离线 / 服务停了：进度丢了就丢了，不打扰用户
      })
    }

    var reportTimer = window.setInterval(function () {
      if (!videoEl.paused && !videoEl.ended) reportProgress()
    }, 10000)

    videoEl.addEventListener('pause', function () {
      if (videoEl.ended) return
      reportProgress()
    })
    // pagehide 是 window / document 上的事件，挂在 video 上收不到
    window.addEventListener('pagehide', function () {
      reportProgress({ final: true })
    })

    if (resumeChip && resumeText) {
      if (resumeAt > 5) {
        resumeText.textContent = '已从 ' + clockText(resumeAt) + ' 继续播放'
      }
      var restart = document.getElementById('resume-restart')
      if (restart) {
        restart.addEventListener('click', function () {
          pendingStart = 0
          try {
            videoEl.currentTime = 0
          } catch (error) {
            // 忽略
          }
          hideResumeChip()
          reportProgress({ reset: true })
        })
      }
    }

    videoEl.addEventListener('loadedmetadata', function () {
      showSpinner(false)
      if (pendingStart > 5 && (!videoEl.duration || pendingStart < videoEl.duration - 10)) {
        try {
          videoEl.currentTime = pendingStart
          if (resumeChip && resumeText) {
            resumeText.textContent = '已从 ' + clockText(pendingStart) + ' 继续播放'
            resumeChip.hidden = false
          }
        } catch (error) {
          // 个别流不让 seek：当从头播
        }
      }
      pendingStart = 0
    })
    videoEl.addEventListener('playing', function () {
      hideError()
      showSpinner(false)
    })
    videoEl.addEventListener('waiting', function () {
      if (!videoEl.paused) showSpinner(true)
    })
    videoEl.addEventListener('error', function () {
      if (!videoEl.currentSrc) return
      showError('视频加载失败，可能是线路失效或网络异常。')
    })
    videoEl.addEventListener('ended', function () {
      reportProgress({ finished: true })
      if (!autoNext || index + 1 >= line.episodes.length) return
      index += 1
      paintEpisodes()
      updateHash()
      failureCount = 0
      loadEpisode(true)
    })

    /* ── 收藏：和桌面端收藏页同一张表 ── */

    var favButton = document.getElementById('fav-btn')
    var favLabel = document.getElementById('fav-label')
    if (favButton && favLabel) {
      var setFavorited = function (favorited) {
        favButton.classList.toggle('is-on', favorited)
        favButton.setAttribute('aria-pressed', favorited ? 'true' : 'false')
        favButton.setAttribute('title', favorited ? '取消收藏' : '添加到我的收藏')
        favLabel.textContent = favorited ? '已收藏' : '收藏'
      }
      getJson('/api/favorites', { video: video.id })
        .then(function (data) {
          setFavorited(data.favorited === true)
        })
        .catch(function () {
          // 读不到就按未收藏显示，点了再试
        })
      favButton.addEventListener('click', function () {
        favButton.disabled = true
        fetch('/api/favorites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ videoId: video.id })
        })
          .then(function (response) {
            return response.json().catch(function () {
              return null
            })
          })
          .then(function (data) {
            if (!data || data.ok !== true) {
              showToast('收藏失败，稍后再试')
              return
            }
            setFavorited(data.favorited === true)
            showToast(data.favorited ? '已加入我的收藏' : '已取消收藏')
          })
          .catch(function () {
            showToast('收藏失败，检查一下网络')
          })
          .then(function () {
            favButton.disabled = false
          })
      })
    }

    lineList.addEventListener('click', function (event) {
      var button = closestFrom(event, 'button[data-line]')
      if (!button) return
      var next = lines.find(function (item) {
        return item.key === button.dataset.line
      })
      if (!next || next === line) return
      line = next
      index = 0
      failureCount = 0
      paintLines()
      paintEpisodes()
      updateHash()
      loadEpisode(true)
    })

    episodeGrid.addEventListener('click', function (event) {
      var button = closestFrom(event, 'button[data-ep]')
      if (!button) return
      var next = Number(button.dataset.ep)
      if (!Number.isInteger(next) || next < 0 || next >= line.episodes.length) return
      if (next === index) return
      index = next
      failureCount = 0
      paintEpisodes()
      updateHash()
      loadEpisode(true)
    })

    var autoNextInput = document.getElementById('auto-next')
    if (autoNextInput) {
      autoNextInput.addEventListener('change', function () {
        autoNext = autoNextInput.checked
        storeAutoNext(autoNext)
      })
    }

    var retryButton = document.getElementById('retry-btn')
    if (retryButton) {
      retryButton.addEventListener('click', function () {
        failureCount = 0
        loadEpisode(true)
      })
    }
    var reloadButton = document.getElementById('reload-btn')
    if (reloadButton) {
      reloadButton.addEventListener('click', function () {
        failureCount = 0
        loadEpisode(true)
        showToast('正在重新加载播放线路')
      })
    }

    var introText = document.getElementById('intro-text')
    var introToggle = document.getElementById('intro-toggle')
    if (introText && introToggle) {
      introToggle.addEventListener('click', function () {
        var clamped = introText.classList.toggle('is-clamped')
        introToggle.textContent = clamped ? '展开' : '收起'
      })
    }

    setCleanup(function () {
      loadToken += 1
      window.clearInterval(reportTimer)
      // 离开播放页 / 换路由：把最后位置补报一次，桌面端「继续观看」才停在离开的地方
      reportProgress({ final: true })
      if (hls) {
        try {
          hls.destroy()
        } catch (error) {
          // 已销毁
        }
        hls = null
      }
      try {
        videoEl.pause()
      } catch (error) {
        // 忽略
      }
      videoEl.removeAttribute('src')
      videoEl.load()
    })

    paintLines()
    paintEpisodes()
    updateSubtitle()
    loadEpisode(true)
  }

  function renderNotFound() {
    document.title = '页面不存在 · ' + APP_TITLE
    app.innerHTML =
      topbarHtml() +
      '<main class="page">' +
      stateBoxHtml({
        icon: 'film',
        title: '页面不存在',
        desc: '这个地址没有对应的内容。',
        action: { id: 'go-home', label: '回到首页' }
      }) +
      '</main>'
    var button = document.getElementById('go-home')
    if (button) {
      button.addEventListener('click', function () {
        navigate('/')
      })
    }
  }

  /**
   * 启动：先问服务端「要不要 PIN / 我登了没有」，再渲染当前路由 ——
   * 先渲染首页再跳登录页会闪一屏片库，也能看到不该看到的封面。
   */
  function boot() {
    registerServiceWorker()
    getJson('/api/auth')
      .then(function (data) {
        AUTH.enabled = data.authEnabled === true
        AUTH.authenticated = data.authenticated === true
        app.className = 'app'
        renderRoute()
      })
      .catch(function () {
        // /api/auth 自己挂了（服务刚重启 / 网络断了）：按不鉴权处理，让页面显示自己的错误态
        renderRoute()
      })
  }

  /**
   * PWA（D-02）：注册最小 service worker。
   * 浏览器只在「安全上下文」里允许注册 —— https、localhost / 127.0.0.1 才算；
   * 局域网里直接 http://192.168.x.x:8090 访问时注册会直接失败，这里先判掉，
   * 免得每台手机的 console 里都多一条报错（iOS 的主屏幕体验不依赖 SW，仍然可用）。
   */
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return
    var host = window.location.hostname
    var secure =
      window.location.protocol === 'https:' ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '[::1]'
    if (!secure) return
    navigator.serviceWorker.register('/sw.js').catch(function () {
      // 注册失败不影响正常使用，只是没有离线壳
    })
  }

  window.addEventListener('hashchange', renderRoute)
  boot()
})()
