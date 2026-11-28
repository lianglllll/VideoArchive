const API = '/video-archive/api'
// 后端 lib/http.js 里的 API_VERSION 必须和这个一致；不一致说明前端是新的、后端还是旧的
const REQUIRED_API = 2
const $ = (selector) => document.querySelector(selector)

/**
 * 视频/封面这类「要按字节范围读」的地址，尽量走真实的 http 源。
 * 嵌在 DSH 里时页面本身是 dsh-app:// 协议，相对地址会被那条通道代理，
 * 而它不转发 Range —— 于是浏览器拿不到 MP4 末尾的 moov，卡在 0:00 黑屏。
 */
function mediaUrl(path) {
  const origin = String(state.live?.origin || '').replace(/\/+$/, '')
  if (origin && /^https?:/i.test(origin) && location.origin !== origin) return `${origin}${path}`
  return path
}

const state = {
  videos: [],
  stats: {},
  live: null,
  selected: '',
  embedded: false,
  dirty: false,
  polling: false,
  pollTimer: null,
  lastFilled: -1,
  tab: 'latest',
  games: [],
  categories: [],
  gameQuery: '',
  gameCategory: '',
  editingGame: '',
  browse: { game: '', year: '', month: '', day: '' },
  browseQuery: '',
  deps: null,
  deleting: '',
  clips: [],
  clipId: '',
  tags: { presets: [], used: [] },
  clipTypes: [],
  clipGame: '',
  clipType: '',
  clipQuery: '',
  clipSel: new Set(),
  editingClip: '',
}

/* ------------------------------------------------------------------ 工具 */
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
}

/** 把「后端还是旧版本」这类错误翻译成人话 */
function friendlyError(error) {
  const message = String(error?.message || error || '')
  if (/新版本|未知接口|stale|404/i.test(message)) {
    return '插件刚更新过，先重启一次 DSH，再点一次就能弹出文件夹选择框'
  }
  return message
}
function clock(seconds) {
  // 跟播放器一致用「向下取整」，避免 3.7 秒显示成 0:04、播放器却是 0:03
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

function bytes(size) {
  const num = Number(size) || 0
  if (num <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = num
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

function dateText(ms) {
  if (!ms) return '时间未知'
  const date = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function fullDate(ms) {
  if (!ms) return '时间未知'
  const date = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

let toastTimer = null
function toast(message, kind = '') {
  const box = $('#toast')
  box.textContent = message
  box.className = `toast ${kind}`
  box.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    box.hidden = true
  }, 3200)
}

async function api(path, options = {}) {
  const init = {
    method: options.method || 'GET',
    headers: { 'content-type': 'application/json', 'x-va': '1' },
    cache: 'no-store',
  }
  if (options.body !== undefined) init.body = JSON.stringify(options.body)
  let response
  try {
    response = await fetch(`${API}${path}`, init)
  } catch (error) {
    throw new Error('连不上插件：确认 DSH 开着，插件已加载')
  }
  const data = await response.json().catch(() => null)
  if (!data || typeof data !== 'object') throw new Error(`接口 ${path} 没返回 JSON（HTTP ${response.status}）`)
  if (!response.ok || data.ok === false) throw new Error(String(data.error || `HTTP ${response.status}`))
  return data
}

/* ------------------------------------------------------------------ 加载 */
async function load({ silent = false } = {}) {
  try {
    const [videos, live, clips, tags] = await Promise.all([
      api('/videos'),
      api('/state'),
      api('/clips').catch(() => ({ clips: [] })),
      api('/tags').catch(() => ({ presets: [], used: [] })),
    ])
    state.videos = videos.videos || []
    state.stats = videos.stats || live.stats || {}
    state.live = live
    state.clips = clips.clips || []
    state.tags = { presets: tags.presets || [], used: tags.used || [], muted: tags.muted || [] }
    for (const editor of Object.values(tagEditors)) editor?.refreshSuggest()
    state.clipTypes = Array.isArray(live.config?.clipTypes) ? live.config.clipTypes : []
    try {
      const view = await api('/games')
      state.games = view.games || []
      state.categories = view.categories || []
    } catch {
      state.games = state.games || []
      state.categories = state.categories || []
    }
    render()
    renderJobs()
    renderSettings()
    if (state.selected) refreshDetail(state.selected, { silent: true })
  } catch (error) {
    if (!silent) toast(error.message, 'err')
    $('#subtitle').textContent = error.message
  }
}

/* ------------------------------------------------------------------ 删除 */
function openDeleteModal(id) {
  const item = state.videos.find((entry) => entry.id === id)
  if (!item) return
  state.deleting = id
  $('#delName').textContent = `${item.title || item.name}${item.game ? ` · ${item.game}` : ''}`
  $('#deleteModal').hidden = false
}

function closeDeleteModal() {
  $('#deleteModal').hidden = true
  state.deleting = ''
}

async function removeVideo(withFile) {
  const id = state.deleting
  if (!id) return
  const recordButton = $('#delRecordOnly')
  const fileButton = $('#delWithFile')
  recordButton.disabled = true
  fileButton.disabled = true
  try {
    const result = await api('/remove', { method: 'POST', body: { id, withFile } })
    toast(withFile ? (result.recycled ? '已删除，文件在回收站里' : '已删除') : '已从档案移除，文件还在')
    closeDeleteModal()
    if (state.selected === id) closeDetail()
    await load({ silent: true })
  } catch (error) {
    toast(error.message, 'err')
  } finally {
    recordButton.disabled = false
    fileButton.disabled = false
  }
}

/* ------------------------------------------------------------------ 设置里的「录像文件夹」 */
let pickingFolder = false
async function pickScanFolder() {
  if (pickingFolder) return
  pickingFolder = true
  const button = $('#btnPickFolder')
  const label = button ? button.textContent : ''
  if (button) {
    button.disabled = true
    button.textContent = '等选择…'
  }
  try {
    const result = await api('/pick-folder', { method: 'POST', body: {} })
    if (result.path) {
      if (button) button.textContent = '准备中…'
      await patchConfig({ scanFolder: result.path })
      toast('存好了，正在扫这个文件夹…')
      runScanFolder(false)
    }
  } catch (error) {
    toast(friendlyError(error), 'err')
  } finally {
    pickingFolder = false
    if (button) {
      button.disabled = false
      button.textContent = label
    }
  }
}

/* ------------------------------------------------------------------ 档案目录失联横幅 */
function renderBanner() {
  const banner = $('#banner')
  if (!banner) return
  const live = state.live || {}
  const storage = live.storage
  const retry = $('#btnRetryStorage')

  // 前端（每次从磁盘读）比后端（启动时加载）新：直接提示重启，别等用户点到某个按钮才炸
  if (live.api !== REQUIRED_API) {
    banner.hidden = false
    if (retry) retry.hidden = true
    $('#bannerText').textContent = '插件已更新，请重启 DSH'
    return
  }

  const broken = storage && storage.ok === false
  if (retry) retry.hidden = false
  banner.hidden = !broken
  if (!broken) return
  const dir = storage?.dataDir || ''
  const reason = String(storage.error || '')
  if (storage.missingScanFolder) {
    $('#bannerText').textContent = `找不到录像文件夹：${storage.scanFolder || dir}`
  } else if (/ENOENT|no such file|can't create|ENOTDIR/i.test(reason)) {
    $('#bannerText').textContent = `找不到档案目录：${dir}`
  } else {
    $('#bannerText').textContent = `档案目录读不了：${dir}`
  }
}

async function retryStorage() {
  const button = $('#btnRetryStorage')
  button.disabled = true
  try {
    const result = await api('/reload', { method: 'POST', body: {} })
    toast(result.ok ? `接上了，读到 ${result.videos} 条记录` : `还是不行：${result.error}`, result.ok ? '' : 'err')
    await load({ silent: true })
  } catch (error) {
    toast(error.message, 'err')
  } finally {
    button.disabled = false
  }
}

/* ------------------------------------------------------------------ 首次引导 */
function openSetupModal() {
  const config = state.live?.config || {}
  $('#setupFolder').value = config.scanFolder || ''
  $('#setupModal').hidden = false
  setTimeout(() => $('#setupFolder').focus(), 50)
}

function closeSetupModal() {
  $('#setupModal').hidden = true
}

function maybeShowSetup() {
  const config = state.live?.config || {}
  // 档案目录不可用（盘没接、文件夹改名）时不要弹「选个文件夹」，那看起来像插件被重置了
  if (state.live?.storage && state.live.storage.ok === false) return
  if (config.scanFolder) return
  if (state.videos.length) return
  try {
    if (sessionStorage.getItem('va:setupSkipped') === '1') return
  } catch {
    /* ignore */
  }
  openSetupModal()
}

async function pickFolderNative() {
  const button = $('#setupBrowse')
  const label = button.textContent
  button.disabled = true
  button.textContent = '等选择…'
  try {
    const result = await api('/pick-folder', { method: 'POST', body: {} })
    if (result.path) $('#setupFolder').value = result.path
  } catch (error) {
    toast(friendlyError(error), 'err')
  } finally {
    button.disabled = false
    button.textContent = label
  }
}

async function saveSetup() {
  const folder = $('#setupFolder').value.trim()
  if (!folder) {
    toast('先填一个文件夹路径，或者点「选择文件夹…」', 'err')
    return
  }
  // 先关弹窗再干活：外接机械盘冷启动时建档要等盘片起转，不能让弹窗卡在那儿
  closeSetupModal()
  const button = $('#setupSave')
  if (button) button.disabled = true
  toast('正在准备档案目录（机械盘可能要几秒）…')
  try {
    await patchConfig({ scanFolder: folder })
    toast('好了，正在扫里面的视频…')
    runScanFolder(false)
  } catch (error) {
    toast(friendlyError(error), 'err')
  } finally {
    if (button) button.disabled = false
  }
}

/* ------------------------------------------------------------------ 渲染 */
function render() {
  const tab = state.tab
  const storage = state.live?.storage
  const unavailable = storage && storage.ok === false

  // 档案目录不可用时，除了设置页，其他页签一律不显示内容——读不到就别摆出一副还有数据的样子
  if (unavailable && tab !== 'settings') {
    $('#grid').hidden = true
    $('#browseView').hidden = true
    $('#gamesView').hidden = true
    $('#clipsView').hidden = true
    $('#latestView').hidden = true
    $('#settingsView').hidden = true
    const empty = $('#empty')
    empty.hidden = false
    empty.innerHTML = `<h2>档案目录不可用</h2>
      <p>${esc(storage.error || '读不到档案目录')}<br />外接盘接回来、或者文件夹改回来之后，点下面重试。</p>
      <div class="row"><button class="btn primary" id="emptyRetry">重试</button></div>`
    document.querySelector('#emptyRetry').onclick = () => retryStorage()
    document.querySelectorAll('#tabs .tab').forEach((node) => {
      node.classList.toggle('active', node.dataset.tab === state.tab)
    })
    $('#subtitle').textContent = '档案目录不可用'
    return
  }

  $('#grid').hidden = tab !== 'library'
  $('#browseView').hidden = tab !== 'browse'
  $('#gamesView').hidden = tab !== 'games'
  $('#clipsView').hidden = tab !== 'clips'
  $('#latestView').hidden = tab !== 'latest'
  $('#settingsView').hidden = tab !== 'settings'
  if (tab === 'latest') {
    $('#empty').hidden = true
    renderLatest()
  } else if (tab === 'library') {
    renderGrid()
  } else if (tab === 'browse') {
    $('#empty').hidden = true
    renderBrowse()
  } else if (tab === 'games') {
    $('#empty').hidden = true
    renderGames()
  } else if (tab === 'clips') {
    $('#empty').hidden = true
    renderClips()
  } else {
    $('#empty').hidden = true
    renderSettings()
  }
  document.querySelectorAll('#tabs .tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === state.tab)
  })
  const stats = state.stats || {}
  const parts = [`${stats.videos || 0} 个视频`]
  if (stats.totalSeconds) {
    const seconds = Number(stats.totalSeconds) || 0
    parts.push(seconds >= 3600 ? `共 ${(seconds / 3600).toFixed(1)} 小时` : `共 ${Math.max(1, Math.round(seconds / 60))} 分钟`)
  }
  if (stats.totalBytes) parts.push(bytes(stats.totalBytes))
  $('#subtitle').textContent = parts.join(' · ')

  renderBanner()

  // 设了扫描文件夹才显示「再扫一遍」
  const rescan = $('#btnRescan')
  if (rescan) rescan.hidden = !state.live?.config?.scanFolder

  // 封面读不到（缩略图丢了/盘没接）时别留个破图标
  document.querySelectorAll('#grid img, #browseView img, #gamesView img').forEach((img) => {
    img.onerror = () => {
      const box = img.parentElement
      img.remove()
      if (box && !box.querySelector('.placeholder, .no-cover')) {
        const placeholder = document.createElement('div')
        placeholder.className = 'placeholder'
        placeholder.textContent = '封面读不到'
        box.prepend(placeholder)
      }
    }
  })
}

function renderJobs() {
  const live = state.live
  const box = $('#jobs')
  const busy = !!(live && live.busy)
  if (!busy) {
    box.hidden = true
    return
  }
  box.hidden = false
  const progress = live.progress || { total: 0, done: 0 }
  const total = Math.max(progress.total || 0, 1)
  const done = Math.min(progress.done || 0, total)
  $('#jobsFill').style.width = `${Math.round((done / total) * 100)}%`
  const label = live.current ? `处理：${live.current.name}（${done}/${total}）` : `排队中…（${done}/${total}）`
  $('#jobsLabel').textContent = label
}

/** 算「处理过」：填过标题/游戏/摘要，或者已经归档挪走了 */
function isProcessed(item) {
  return Boolean(item.filled || item.movedAt)
}

function filtered(source = state.videos) {
  const list = [...source]
  list.sort((a, b) => (b.meta?.createdAt || b.mtimeMs || 0) - (a.meta?.createdAt || a.mtimeMs || 0))
  return list
}

function cardHtml(item) {
  const badge = item.missing || item.state === 'missing'
    ? '<span class="badge error">文件不在了</span>'
    : item.state === 'raw'
      ? '<span class="badge pending">缺 ffmpeg</span>'
      : item.state === 'recording'
        ? '<span class="badge pending">录制中</span>'
        : item.state === 'analyzing' || item.state === 'queued'
          ? '<span class="badge pending">入库中</span>'
          : ''

  const cover = item.cover
    ? `<img loading="lazy" src="${esc(item.cover)}" alt="" />`
    : '<div class="placeholder">还没有封面</div>'
  const tags = (item.tags || []).slice(0, 4).map((tag) => `<span class="tag">${esc(tag)}</span>`).join('')
  const summary = item.summary
    ? `<p class="summary">${esc(item.summary)}</p>`
    : '<p class="summary placeholder-text">还没写摘要，点开补两句</p>'
  return `<article class="card" data-id="${item.id}">
    <div class="cover">
      ${cover}
      ${badge}
      <span class="duration">${item.meta?.duration ? clock(item.meta.duration) : '—'}</span>
      <div class="play-hint"><span>▶</span></div>
    </div>
    <div class="card-body">
      <h3>${esc(item.title)}</h3>
      <div class="meta-line">
        ${item.game ? `<span class="game-pill">${esc(item.game)}</span>` : ''}
        <span>${dateText(item.meta?.createdAt || item.mtimeMs)}</span>
        <span>·</span>
        <span>${item.sizeText || bytes(item.size)}</span>
        ${item.state === 'missing' ? '<span>·</span><span style="color:var(--err)">文件不在了</span>' : ''}
      </div>
      ${summary}
      <div class="tags">${tags}</div>
    </div>
  </article>`
}

/* ------------------------------------------------------------------ 最新待处理录像 */
/** 待处理里最新的一条（填过标题/游戏/摘要的就不算待处理了） */
function latestPendingVideo() {
  return filtered().find((item) => !isProcessed(item)) || null
}

function renderLatest() {
  const box = $('#latestHero')
  const host = $('#latestEmbedded')
  const item = latestPendingVideo()
  if (!item) {
    if (state.embedded || state.selected) closeDetail()
    if (host) host.hidden = true
    box.hidden = false
    const hasVideos = (state.videos || []).length > 0
    box.innerHTML = `<div class="latest-empty">
      <h2>${hasVideos ? '没有待处理的录像了' : '还没有录像'}</h2>
      <p>${
        hasVideos
          ? '都填过信息、收进「游戏录像」里了。新录的会自动出现在这里。'
          : '把录像放进设置里的录像文件夹，再打开这个页面就会自动收进来。'
      }</p>
      <div class="row">
        <button class="btn primary" id="latestGoVideos">${hasVideos ? '去看看游戏录像' : '去设置'}</button>
      </div>
    </div>`
    const go = $('#latestGoVideos')
    if (go) {
      go.onclick = () => {
        state.tab = hasVideos ? 'browse' : 'settings'
        render()
      }
    }
    return
  }
  box.hidden = true
  if (host) host.hidden = false
  if (!(state.embedded && state.selected === item.id)) openDetail(item.id, { embedded: true })
}

function renderGrid() {
  const grid = $('#grid')
  const empty = $('#empty')

  if (!state.videos.length) {
    grid.innerHTML = ''
    empty.hidden = false
    const hasFolder = Boolean(state.live?.config?.scanFolder)
    empty.innerHTML = `<h2>还没有视频</h2>
      <p>${
        hasFolder
          ? '把录像放进设置里那个文件夹，然后重新打开这个页面就会自动收进来。'
          : '先去「设置」里填一个录像文件夹，之后打开这个页面就会把里面的视频自动收进来。'
      }</p>
      <div class="row"><button class="btn primary" id="emptySettings">${hasFolder ? '去设置看看' : '去设置填文件夹'}</button></div>`
    document.querySelector('#emptySettings').onclick = () => {
      state.tab = 'settings'
      render()
    }
    return
  }

  const pending = state.videos.filter((item) => !isProcessed(item))
  if (!pending.length) {
    grid.innerHTML = ''
    empty.hidden = false
    empty.innerHTML = `<h2>没有待处理的录像了</h2>
      <p>填过信息的都收在「游戏录像」里，按游戏、年月日翻。</p>
      <div class="row"><button class="btn primary" id="emptyBrowse">去游戏录像</button></div>`
    document.querySelector('#emptyBrowse').onclick = () => {
      state.tab = 'browse'
      render()
    }
    return
  }

  const list = filtered(pending)
  if (!list.length) {
    grid.innerHTML = ''
    empty.hidden = false
    empty.innerHTML = `<h2>没有匹配的录像</h2><p>换个关键词试试。</p>`
    return
  }

  empty.hidden = true
  grid.innerHTML = list.map(cardHtml).join('')
  grid.querySelectorAll('.card').forEach((card) => {
    card.onclick = () => openDetail(card.dataset.id)
  })
}

/* ------------------------------------------------------------------ 游戏录像（按 游戏 → 年 → 月 → 日 逛） */
function dayOf(ms) {
  const date = new Date(ms || Date.now())
  return {
    y: String(date.getFullYear()),
    m: String(date.getMonth() + 1).padStart(2, '0'),
    d: String(date.getDate()).padStart(2, '0'),
  }
}

function gameLabel(game) {
  return game && game !== '__none' ? game : '未设置游戏'
}

/** 游戏层：用带封面的卡片 */
function browseCard(group, level) {
  const category = level === 'game' ? (state.games || []).find((game) => game.name === group.key)?.category || '' : ''
  const cover = group.cover
    ? `<img loading="lazy" src="${esc(group.cover)}" alt="" />`
    : '<div class="no-cover">还没有封面</div>'
  const meta = [
    category ? `<span class="cat-chip">${esc(category)}</span>` : '',
    group.seconds ? `<span>${clock(group.seconds)}</span>` : '',
  ]
    .filter(Boolean)
    .join('')
  return `<article class="game-card browse-card" data-level="${level}" data-key="${esc(group.key)}">
    <div class="game-cover">
      ${cover}
      <span class="game-count">${group.count} 个视频</span>
    </div>
    <div class="game-body">
      <h3>${esc(group.label)}</h3>
      <div class="game-meta">${meta || '<span>还没填信息</span>'}</div>
    </div>
  </article>`
}

/** 年 / 月 / 日：不用大卡片，就一行一行列出来（只显示数量，不显示总时长） */
function browseRow(group, level) {
  return `<button class="browse-row" data-level="${level}" data-key="${esc(group.key)}">
    <span class="row-name">${esc(group.label)}</span>
    <span class="row-meta">${group.count} 个视频</span>
    <span class="row-arrow" aria-hidden="true">›</span>
  </button>`
}

function renderBrowse() {
  const crumbs = $('#crumbs')
  const countNode = $('#browseCount')
  const bodyNode = $('#browseBody')
  if (!crumbs || !countNode || !bodyNode) return

  const search = $('#browseSearch')
  if (search && document.activeElement !== search && search.value !== state.browseQuery) {
    search.value = state.browseQuery
  }

  if (!state.videos.length) {
    crumbs.innerHTML = '<button class="crumb current" data-crumb="root">全部游戏</button>'
    countNode.textContent = ''
    bodyNode.innerHTML = '<div class="games-empty">还没有视频。把录像放进扫描文件夹，或者点右上角 ↻ 扫一遍。</div>'
    bindCrumbs()
    return
  }

  // 搜到东西就直接列出来，不跟树状目录混在一起
  const query = String(state.browseQuery || '').trim()
  if (query) {
    const needle = query.toLowerCase()
    const hits = state.videos
      .filter((item) =>
        [item.title, item.game, item.summary, item.name, (item.tags || []).join(' '), item.folder]
          .join(' ')
          .toLowerCase()
          .includes(needle),
      )
      .sort((a, b) => (b.meta?.createdAt || b.mtimeMs || 0) - (a.meta?.createdAt || a.mtimeMs || 0))
    crumbs.innerHTML = `<button class="crumb" data-crumb="root">全部游戏</button><span class="sep">›</span><span class="crumb current">搜「${esc(query)}」</span>`
    countNode.textContent = `找到 ${hits.length} 个`
    bodyNode.innerHTML = hits.length
      ? `<div class="grid">${hits.map(cardHtml).join('')}</div>`
      : '<div class="games-empty">没有匹配的录像，换个词试试</div>'
    bindCrumbs()
    bodyNode.querySelectorAll('.card').forEach((card) => {
      card.onclick = () => openDetail(card.dataset.id)
    })
    return
  }

  const b = state.browse
  const pool = b.game ? state.videos.filter((item) => (item.game || '__none') === b.game) : state.videos

  const level = b.day ? 'videos' : b.month ? 'day' : b.year ? 'month' : b.game ? 'year' : 'game'

  const crumbList = [`<button class="crumb ${b.game ? '' : 'current'}" data-crumb="root">全部游戏</button>`]
  if (b.game) {
    crumbList.push('<span class="sep">›</span>', `<button class="crumb ${b.year ? '' : 'current'}" data-crumb="game">${esc(gameLabel(b.game))}</button>`)
  }
  if (b.year) {
    crumbList.push('<span class="sep">›</span>', `<button class="crumb ${b.month ? '' : 'current'}" data-crumb="year">${b.year}年</button>`)
  }
  if (b.month) {
    crumbList.push('<span class="sep">›</span>', `<button class="crumb ${b.day ? '' : 'current'}" data-crumb="month">${Number(b.month)}月</button>`)
  }
  if (b.day) {
    crumbList.push('<span class="sep">›</span>', `<button class="crumb current" data-crumb="day">${Number(b.day)}日</button>`)
  }

  let body = ''

  if (level === 'videos') {
    const items = pool
      .filter((item) => {
        const d = dayOf(item.meta?.createdAt || item.mtimeMs)
        return d.y === b.year && d.m === b.month && d.d === b.day
      })
      .sort((a, c) => (a.meta?.createdAt || a.mtimeMs || 0) - (c.meta?.createdAt || c.mtimeMs || 0))
    body = items.length ? `<div class="grid">${items.map(cardHtml).join('')}</div>` : '<div class="games-empty">这一天没有录像</div>'
  } else {
    const groups = new Map()
    for (const item of pool) {
      const d = dayOf(item.meta?.createdAt || item.mtimeMs)
      let key = ''
      let label = ''
      if (level === 'game') {
        key = item.game || '__none'
        label = gameLabel(key)
      } else if (level === 'year') {
        key = d.y
        label = `${d.y}年`
      } else if (level === 'month') {
        key = d.m
        label = `${Number(d.m)}月`
      } else {
        key = d.d
        label = `${Number(d.d)}日`
      }
      const group = groups.get(key) || { key, label, count: 0, seconds: 0, cover: '', lastAt: 0 }
      group.count += 1
      group.seconds += Number(item.meta?.duration) || 0
      group.lastAt = Math.max(group.lastAt, item.meta?.createdAt || item.mtimeMs || 0)
      if (!group.cover && item.cover) group.cover = item.cover
      groups.set(key, group)
    }
    const list = [...groups.values()]
    if (level === 'game') {
      // 游戏层优先用游戏自己的封面（上传的图），没有才落到第一条视频的封面
      for (const group of list) {
        const game = (state.games || []).find((item) => String(item.name) === String(group.label))
        if (game?.cover) group.cover = game.cover
      }
      list.sort((a, c) => c.count - a.count || String(a.label).localeCompare(String(c.label), 'zh'))
    } else if (level === 'day') list.sort((a, c) => Number(a.key) - Number(c.key))
    else list.sort((a, c) => Number(c.key) - Number(a.key))

    body = list.length
      ? level === 'game'
        ? `<div class="games">${list.map((group) => browseCard(group, level)).join('')}</div>`
        : `<div class="browse-rows">${list.map((group) => browseRow(group, level)).join('')}</div>`
      : '<div class="games-empty">这里还没有录像</div>'
  }

  crumbs.innerHTML = crumbList.join('')
  // 没在搜索就不显示数量提示，界面更干净
  countNode.textContent = ''
  bodyNode.innerHTML = body
  bindCrumbs()

  bodyNode.querySelectorAll('.browse-card, .browse-row').forEach((node) => {
    const lv = node.dataset.level
    const key = node.dataset.key
    node.onclick = () => {
      state.browseQuery = ''
      if (lv === 'game') state.browse = { game: key, year: '', month: '', day: '' }
      else if (lv === 'year') state.browse = { ...state.browse, year: key, month: '', day: '' }
      else if (lv === 'month') state.browse = { ...state.browse, month: key, day: '' }
      else if (lv === 'day') state.browse = { ...state.browse, day: key }
      renderBrowse()
    }
  })

  bodyNode.querySelectorAll('.card').forEach((card) => {
    card.onclick = () => openDetail(card.dataset.id)
  })
}

/** 面包屑返回：顺便把搜索清掉 */
function bindCrumbs() {
  $('#crumbs')
    .querySelectorAll('[data-crumb]')
    .forEach((node) => {
      if (node.classList.contains('current')) return
      const which = node.dataset.crumb
      node.onclick = () => {
        state.browseQuery = ''
        if (which === 'root') state.browse = { game: '', year: '', month: '', day: '' }
        else if (which === 'game') state.browse = { ...state.browse, year: '', month: '', day: '' }
        else if (which === 'year') state.browse = { ...state.browse, month: '', day: '' }
        else if (which === 'month') state.browse = { ...state.browse, day: '' }
        renderBrowse()
      }
    })
}

/* ------------------------------------------------------------------ 游戏库 */
function renderGames() {
  const view = $('#gamesView')
  const games = state.games || []
  const categories = state.categories || []

  // 骨架只建一次。输入框绝不能每次敲键就重建——否则中文输入法（还在组字）会被打断。
  if (!view.dataset.ready) {
    view.innerHTML = `<div class="games-toolbar">
        <input id="gameSearch" class="grow" placeholder="搜游戏名 / 别名" autocomplete="off" />
        <button class="btn" id="btnNewGame">＋ 新建游戏</button>
        <button class="btn ghost" id="btnCats">管理类别</button>
        <span class="spacer"></span>
        <span class="hint" id="gamesCount" style="margin:0"></span>
      </div>
      <nav class="filters" id="gameChips" style="margin-bottom:14px"></nav>
      <div id="gamesBody"></div>`
    view.dataset.ready = '1'
    const search = $('#gameSearch')
    let timer = 0
    search.oninput = (event) => {
      state.gameQuery = event.target.value
      // 输入法组字期间不重画，等 compositionend 之后再说
      if (event.isComposing) return
      clearTimeout(timer)
      timer = setTimeout(() => renderGamesBody(), 120)
    }
    search.addEventListener('compositionend', () => {
      clearTimeout(timer)
      timer = setTimeout(() => renderGamesBody(), 0)
    })
    $('#btnNewGame').onclick = () => openGameModal('')
    $('#btnCats').onclick = () => openCategoryModal()
  }

  const search = $('#gameSearch')
  if (document.activeElement !== search && search.value !== state.gameQuery) {
    search.value = state.gameQuery
  }
  $('#gamesCount').textContent = `${games.length} 个游戏 · ${categories.length} 个类别`
  renderGameChips(games, categories)
  renderGamesBody()
}

function renderGameChips(games, categories) {
  const counts = {}
  for (const game of games) {
    const key = game.category || ''
    counts[key] = (counts[key] || 0) + 1
  }
  const chips = [{ key: '', label: '全部', count: games.length }]
    .concat(categories.map((category) => ({ key: category, label: category, count: counts[category] || 0 })))
    .concat([{ key: '__none', label: '未分类', count: counts[''] || 0 }])
  const box = $('#gameChips')
  box.innerHTML = chips
    .map(
      (chip) =>
        `<button class="chip ${state.gameCategory === chip.key ? 'active' : ''}" data-gcat="${esc(chip.key)}">${esc(chip.label)}<b>${chip.count}</b></button>`,
    )
    .join('')
  box.querySelectorAll('[data-gcat]').forEach((button) => {
    button.onclick = () => {
      state.gameCategory = button.dataset.gcat
      renderGameChips(state.games || [], state.categories || [])
      renderGamesBody()
    }
  })
}

function renderGamesBody() {
  const body = $('#gamesBody')
  if (!body) return
  let list = [...(state.games || [])]
  if (state.gameCategory === '__none') list = list.filter((game) => !game.category)
  else if (state.gameCategory) list = list.filter((game) => game.category === state.gameCategory)
  const query = state.gameQuery.trim().toLowerCase()
  if (query) {
    list = list.filter((game) => [game.name, ...(game.aliases || [])].join(' ').toLowerCase().includes(query))
  }

  const cards = list
    .map(
      (game) => `<article class="game-card" data-id="${game.id}">
        <div class="game-cover">
          ${game.cover ? `<img loading="lazy" src="${esc(game.cover)}" alt="" />` : '<div class="no-cover">还没有封面</div>'}
          <span class="game-count">${game.count} 个视频</span>
        </div>
        <div class="game-body">
          <h3>${esc(game.name)}</h3>
          <div class="game-meta">
            ${game.category ? `<span class="cat-chip">${esc(game.category)}</span>` : '<span class="cat-chip none">未分类</span>'}
            <span>${clock(game.seconds || 0)}</span>
          </div>
          ${game.aliases?.length ? `<div class="game-aliases">别名：${esc(game.aliases.join('、'))}</div>` : ''}
        </div>
      </article>`,
    )
    .join('')

  body.innerHTML = list.length
    ? `<div class="games">${cards}</div>`
    : `<div class="games-empty">这里还没有游戏。<br />打开页面自动收进几个视频之后，游戏会自动出现在这里；也可以点「新建游戏」先手动建好、分好类别。</div>`

  body.querySelectorAll('.game-card').forEach((card) => {
    card.onclick = () => openGameModal(card.dataset.id)
  })
}

function openGameModal(id) {
  state.editingGame = id || ''
  const game = id ? (state.games || []).find((item) => item.id === id) : null
  $('#gName').value = game ? game.name : ''
  $('#gAliases').value = game ? (game.aliases || []).join(', ') : ''

  const categoryOptions = ['<option value="">未分类</option>']
    .concat((state.categories || []).map((category) => `<option value="${esc(category)}">${esc(category)}</option>`))
    .join('')
  $('#gCategory').innerHTML = categoryOptions
  if (game?.category) $('#gCategory').value = game.category

  $('#gMerge').innerHTML =
    '<option value="">选一个游戏…</option>' +
    (state.games || [])
      .filter((item) => item.id !== id)
      .map((item) => `<option value="${item.id}">${esc(item.name)}</option>`)
      .join('')
  $('#gMerge').disabled = !id
  $('#gMergeBtn').disabled = !id
  $('#gDelete').style.display = id ? '' : 'none'
  initGameCover(game)
  $('#gTip').textContent = game
    ? `${game.count} 个视频 · ${clock(game.seconds || 0)} · 最近 ${dateText(game.lastAt)}`
    : '新建一个游戏，之后填视频信息时可以直接选它。'
  $('#gameModal').hidden = false
  document.body.style.overflow = 'hidden'
  $('#gName').focus()
}

function closeGameModal() {
  $('#gameModal').hidden = true
  state.editingGame = ''
  document.body.style.overflow = ''
}

/* ------------------------------------------------------------------ 游戏封面 */
function paintGameCover(url, label) {
  const box = $('#gCover')
  if (!box) return
  box.innerHTML = url
    ? `<img src="${esc(url)}" alt="" />`
    : `<div class="placeholder">${esc(label || '默认')}</div>`
}

function initGameCover(game) {
  state.editingGameCover = game?.cover || ''
  paintGameCover(game?.cover || '', '默认')
  const pick = $('#gCoverPick')
  if (pick) pick.disabled = !game
  const auto = $('#gCoverAuto')
  if (auto) auto.disabled = !game
  const file = $('#gCoverFile')
  if (file) file.value = ''
}

async function uploadGameCover(file) {
  const id = state.editingGame
  if (!id || !file) return
  if (file.size > 8 * 1024 * 1024) {
    toast('图片太大了（最多 8MB）', 'err')
    return
  }
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读不了这个文件'))
    reader.readAsDataURL(file)
  })
  try {
    const result = await api('/game-cover', { method: 'POST', body: { id, data } })
    const updated = (result.view?.games || []).find((item) => item.id === id)
    state.games = result.view?.games || state.games
    state.editingGameCover = updated?.coverId || ''
    paintGameCover(updated?.cover || '', '默认')
    toast('封面换好了')
  } catch (error) {
    toast(friendlyError(error), 'err')
  }
}

async function saveGame() {
  const id = state.editingGame
  const payload = {
    name: $('#gName').value.trim(),
    category: $('#gCategory').value,
    aliases: $('#gAliases').value,
    cover: state.editingGameCover || '',
  }
  if (!payload.name) {
    toast('游戏名不能为空', 'err')
    return
  }
  try {
    if (id) {
      await api('/games', { method: 'POST', body: { action: 'update', id, patch: payload } })
    } else {
      await api('/games', { method: 'POST', body: { action: 'create', name: payload.name, category: payload.category, aliases: payload.aliases } })
    }
    toast('已保存')
    closeGameModal()
    await load({ silent: true })
  } catch (error) {
    $('#gTip').textContent = error.message
  }
}

async function mergeGame() {
  const id = state.editingGame
  const target = $('#gMerge').value
  if (!id || !target) {
    $('#gTip').textContent = '先选一个要合并进去的游戏'
    return
  }
  const fromName = (state.games || []).find((item) => item.id === id)?.name || ''
  const toName = (state.games || []).find((item) => item.id === target)?.name || ''
  if (!window.confirm(`把「${fromName}」合并到「${toName}」？下面 ${fromName} 的视频都会改成 ${toName}。`)) return
  try {
    await api('/games', { method: 'POST', body: { action: 'merge', from: id, to: target } })
    toast(`已合并到「${toName}」`)
    closeGameModal()
    await load({ silent: true })
  } catch (error) {
    $('#gTip').textContent = error.message
  }
}

async function deleteGame() {
  const id = state.editingGame
  const game = (state.games || []).find((item) => item.id === id)
  if (!game) return
  if (!window.confirm(`删除「${game.name}」？只是从游戏库里删掉，视频不会被删。`)) return
  try {
    await api('/games', { method: 'POST', body: { action: 'delete', id } })
    toast('已删除')
    closeGameModal()
    await load({ silent: true })
  } catch (error) {
    $('#gTip').textContent = error.message
  }
}

/* ------------------------------------------------------------------ 类别 */
function openCategoryModal() {
  renderCategoryList()
  $('#newCategory').value = ''
  $('#catModal').hidden = false
  document.body.style.overflow = 'hidden'
}

function closeCategoryModal() {
  $('#catModal').hidden = true
  document.body.style.overflow = ''
}

function renderCategoryList() {
  const list = $('#catList')
  const categories = state.categories || []
  if (!categories.length) {
    list.innerHTML = '<div class="hint" style="margin:0">还没有类别，先加一个。</div>'
    return
  }
  list.innerHTML = categories
    .map(
      (category) =>
        `<div class="cat-row" data-cat="${esc(category)}"><span>${esc(category)}</span><span class="row" style="gap:10px"><button class="link" data-rename="1">改名</button><button class="link" data-remove="1">删除</button></span></div>`,
    )
    .join('')

  list.querySelectorAll('.cat-row').forEach((row) => {
    const name = row.dataset.cat
    row.querySelector('[data-rename]').onclick = () => {
      const wrapper = row.querySelector('span:first-child')
      row.innerHTML = `<input class="grow" value="${esc(name)}" style="height:30px" /><span class="row" style="gap:10px"><button class="link" data-ok="1">确定</button><button class="link" data-cancel="1">取消</button></span>`
      const input = row.querySelector('input')
      input.focus()
      input.select()
      row.querySelector('[data-cancel]').onclick = () => renderCategoryList()
      row.querySelector('[data-ok]').onclick = async () => {
        try {
          await api('/categories', { method: 'POST', body: { action: 'rename', from: name, to: input.value.trim() } })
          await load({ silent: true })
          renderCategoryList()
        } catch (error) {
          toast(error.message, 'err')
        }
      }
    }
    row.querySelector('[data-remove]').onclick = async () => {
      if (!window.confirm(`删除类别「${name}」？用这个类别的游戏会回到「未分类」。`)) return
      try {
        await api('/categories', { method: 'POST', body: { action: 'remove', name } })
        await load({ silent: true })
        renderCategoryList()
      } catch (error) {
        toast(error.message, 'err')
      }
    }
  })
}

/* ------------------------------------------------------------------ 详情 */
/** 把游戏库填进详情里的下拉框；selected 指定当前值 */
function renderGameOptions(selected = '') {
  const select = $('#dGame')
  if (!select) return
  const games = state.games || []
  select.innerHTML = ['<option value="">未设置</option>']
    .concat(games.map((game) => `<option value="${esc(game.name)}">${esc(game.name)}</option>`))
    .join('')
  select.value = games.some((game) => game.name === selected) ? selected : ''
}

function openDetail(id, { embedded = false } = {}) {
  state.selected = id
  state.dirty = false
  state.embedded = embedded
  const panel = $('#detailPanel')
  const modal = $('#detail')
  if (embedded) {
    const host = $('#latestEmbedded')
    if (host && panel.parentElement !== host) host.appendChild(panel)
    panel.classList.add('embedded')
    modal.hidden = true
    document.body.style.overflow = ''
  } else {
    if (panel.parentElement !== modal) modal.appendChild(panel)
    panel.classList.remove('embedded')
    modal.hidden = false
    document.body.style.overflow = 'hidden'
    try {
      history.replaceState(null, '', `${location.pathname}${location.search}#v/${encodeURIComponent(id)}`)
    } catch {
      /* ignore */
    }
  }
  refreshDetail(id)
}

function closeDetail() {
  const panel = $('#detailPanel')
  const modal = $('#detail')
  if (panel && modal && panel.parentElement !== modal) modal.appendChild(panel)
  if (panel) panel.classList.remove('embedded')
  modal.hidden = true
  state.embedded = false
  state.selected = ''
  state.dirty = false
  const player = $('#player')
  player.pause()
  player.removeAttribute('src')
  player.load()
  delete player.dataset.id
  document.body.style.overflow = ''
  try {
    history.replaceState(null, '', `${location.pathname}${location.search}`)
  } catch {
    /* ignore */
  }
}

function refreshDetail(id) {
  const item = state.videos.find((entry) => entry.id === id)
  if (!item) {
    closeDetail()
    return
  }
  const player = $('#player')
  const src = mediaUrl(`${API}/video?id=${encodeURIComponent(id)}`)
  if (player.dataset.id !== id) {
    player.dataset.id = id
    player.src = src
    $('#playerHint').hidden = true
    player.onerror = () => {
      const hint = $('#playerHint')
      hint.hidden = false
      hint.textContent = '这个格式浏览器放不了（比如部分 mkv/flv）。点「打开文件夹」，用系统播放器看。'
    }
    // 拿不到分段读取时不会报错，只会一直 0:00 —— 超过 8 秒还没元数据就给个明确说法
    clearTimeout(player._stallTimer)
    player._stallTimer = setTimeout(() => {
      if (player.readyState >= 1) return
      const hint = $('#playerHint')
      hint.hidden = false
      hint.textContent =
        '这个视频的索引（moov）在文件末尾，当前打开方式拿不到分段读取。点右上角 ↗ 用独立窗口打开，或点下方 📂 用系统播放器看。'
    }, 8000)
    player.addEventListener('loadedmetadata', () => clearTimeout(player._stallTimer), { once: true })
  }

  // 顶部只留游戏名，文件名不再重复显示（标题为空时用占位提示）
  $('#dKicker').textContent = item.game || '未识别游戏'
  renderGameOptions(item.user?.game || '')
  if (!state.dirty) {
    $('#dTitle').value = item.user?.title || item.name
    $('#dSummary').value = item.user?.summary ?? ''
    tagEditors.detail?.set(item.user?.tags || [])
  }

  const duration = Number(item.meta?.duration) || 0
  const facts = [
    duration > 0 ? clock(duration) : '时长未知',
    item.meta?.width ? `${item.meta.width}×${item.meta.height}` : '',
    item.meta?.fps ? `${Math.round(item.meta.fps)} fps` : '',
    item.sizeText || bytes(item.size),
    item.meta?.vcodec ? String(item.meta.vcodec).toUpperCase() : '',
  ].filter(Boolean)
  $('#dFacts').innerHTML = facts.map((fact) => `<span>${esc(fact)}</span>`).join('')

  const frames = item.frames || []
  $('#frames').innerHTML = frames
    .map(
      (frame, index) =>
        `<div class="frame" data-t="${frame.t}"><img loading="lazy" src="${esc(frame.url)}" alt="" /><em>${frame.timeText}</em></div>`,
    )
    .join('')
  $('#frames')
    .querySelectorAll('.frame')
    .forEach((node) => {
      node.onclick = () => {
        player.currentTime = Number(node.dataset.t) || 0
        player.play().catch(() => {})
        $('#frames').querySelectorAll('.frame').forEach((other) => other.classList.remove('active'))
        node.classList.add('active')
      }
    })

  // 录制中就在卡片上有个「录制中」角标，这里不再重复写说明文字
}

async function saveDetail() {
  const item = state.videos.find((entry) => entry.id === state.selected)
  if (!item) return
  const wasPending = !isProcessed(item)
  try {
    const result = await api('/update', {
      method: 'POST',
      body: {
        id: item.id,
        title: $('#dTitle').value.trim(),
        summary: $('#dSummary').value.trim(),
        tags: tagEditors.detail ? tagEditors.detail.get() : [],
        game: $('#dGame').value.trim(),
      },
    })
    state.dirty = false
    if (result.moveError) toast(`已保存，但归档失败：${result.moveError}`, 'err')
    else if (result.moved) toast(`已保存，并归档到 ${result.entry?.path || '目标文件夹'}`)
    else toast(wasPending ? '已保存，已经收进「游戏录像」' : '已保存')
    await load({ silent: true })
  } catch (error) {
    toast(error.message, 'err')
  }
}

/* ------------------------------------------------------------------ 设置 */
/* ------------------------------------------------------------------ 素材空间 */
function clipTypesList() {
  const list = Array.isArray(state.clipTypes) ? state.clipTypes.filter(Boolean) : []
  return list.length ? list : ['高光', '击杀', '精彩', '失误', '教程', '剧情', '其他']
}

/** 游戏 + 素材类型 + 搜索，三个筛选条件叠加 */
function filteredClips() {
  let list = [...(state.clips || [])]
  const game = state.clipGame
  if (game === '__none') list = list.filter((clip) => !clip.game)
  else if (game) list = list.filter((clip) => clip.game === game)
  const type = state.clipType
  if (type === '__none') list = list.filter((clip) => !clip.type)
  else if (type) list = list.filter((clip) => clip.type === type)
  const query = (state.clipQuery || '').trim().toLowerCase()
  if (query) {
    list = list.filter((clip) =>
      [clip.title, clip.game, clip.type, ...(clip.tags || []), clip.sourceName].join(' ').toLowerCase().includes(query),
    )
  }
  return list
}

function renderClipChips() {
  const clips = state.clips || []
  const games = {}
  const types = {}
  for (const clip of clips) {
    const game = clip.game || ''
    games[game] = (games[game] || 0) + 1
    const type = clip.type || ''
    types[type] = (types[type] || 0) + 1
  }
  const gameKeys = Object.keys(games)
    .filter(Boolean)
    .sort((a, b) => games[b] - games[a])
  const gameChips = [{ key: '', label: '全部游戏', count: clips.length }]
    .concat(gameKeys.map((key) => ({ key, label: key, count: games[key] })))
    .concat(games[''] ? [{ key: '__none', label: '未识别游戏', count: games[''] }] : [])
  const gameBox = $('#clipGameChips')
  gameBox.innerHTML = gameChips
    .map(
      (chip) =>
        `<button class="chip ${state.clipGame === chip.key ? 'active' : ''}" data-cgame="${esc(chip.key)}">${esc(chip.label)}<b>${chip.count}</b></button>`,
    )
    .join('')
  gameBox.querySelectorAll('[data-cgame]').forEach((button) => {
    button.onclick = () => {
      state.clipGame = button.dataset.cgame
      renderClips()
    }
  })

  const known = clipTypesList()
  const typeKeys = known.filter((key) => types[key]).concat(Object.keys(types).filter((key) => key && !known.includes(key)))
  const typeChips = [{ key: '', label: '全部类型', count: clips.length }]
    .concat(typeKeys.map((key) => ({ key, label: key, count: types[key] })))
    .concat(types[''] ? [{ key: '__none', label: '未分类', count: types[''] }] : [])
  const typeBox = $('#clipTypeChips')
  typeBox.innerHTML = typeChips
    .map(
      (chip) =>
        `<button class="chip ${state.clipType === chip.key ? 'active' : ''}" data-ctype="${esc(chip.key)}">${esc(chip.label)}<b>${chip.count}</b></button>`,
    )
    .join('')
  typeBox.querySelectorAll('[data-ctype]').forEach((button) => {
    button.onclick = () => {
      state.clipType = button.dataset.ctype
      renderClips()
    }
  })
}

function renderClips() {
  const grid = $('#clipsGrid')
  const empty = $('#clipsEmpty')
  const count = $('#clipsCount')
  const all = state.clips || []
  const picked = state.clipSel || new Set()
  // 已经不在列表里的选中项清掉
  for (const id of [...picked]) if (!all.some((clip) => clip.id === id)) picked.delete(id)

  renderClipChips()
  const list = filteredClips()
  if (count) {
    count.textContent = !all.length ? '' : list.length === all.length ? `共 ${all.length} 个片段` : `${list.length} / ${all.length} 个片段`
  }

  const bulk = $('#clipsBulk')
  bulk.hidden = picked.size === 0
  if (picked.size) {
    $('#clipsBulkText').textContent = `已选 ${picked.size} 个`
    const select = $('#clipsBulkType')
    select.innerHTML = ['<option value="">设为…</option>']
      .concat(clipTypesList().map((type) => `<option value="${esc(type)}">${esc(type)}</option>`))
      .join('')
  }

  if (!list.length) {
    grid.innerHTML = ''
    empty.hidden = false
    empty.textContent = all.length ? '这个筛选下没有片段。' : '还没有片段。打开一个视频，点「素材剪辑」，拖出范围后加入素材空间。'
    return
  }
  empty.hidden = true
  grid.innerHTML = list
    .map((clip) => {
      const badge =
        clip.state === 'cutting'
          ? '<span class="badge pending">切片中</span>'
          : clip.state === 'error'
            ? '<span class="badge error">失败</span>'
            : !clip.exists
              ? '<span class="badge error">文件不在了</span>'
              : ''
      const cover = clip.cover
        ? `<img loading="lazy" src="${esc(mediaUrl(clip.cover))}" alt="" onerror="this.remove()" />`
        : '<div class="placeholder">还没有封面</div>'
      const on = picked.has(clip.id)
      const typeBadge = clip.type ? `<span class="clip-type">${esc(clip.type)}</span>` : '<span class="clip-type none">未分类</span>'
      const tags = (clip.tags || [])
        .slice(0, 4)
        .map((tag) => `<span class="tag">${esc(tag)}</span>`)
        .join('')
      return `<article class="clip-card ${on ? 'picked' : ''}" data-id="${esc(clip.id)}">
        <label class="clip-check" title="选中这个片段"><input type="checkbox" data-pick="${esc(clip.id)}" ${on ? 'checked' : ''} /></label>
        <button class="clip-cover" data-act="play" title="播放片段">${cover}${badge}<span class="clip-dur">${esc(clip.durationText)}</span></button>
        <div class="clip-body">
          <h3>${esc(clip.title)}</h3>
          <div class="clip-sub">${typeBadge}${esc(clip.game || '未识别游戏')} · ${esc(clip.rangeText)} · ${esc(clip.sizeText)}</div>
          ${tags ? `<div class="clip-tags">${tags}</div>` : ''}
          <div class="clip-src" title="${esc(clip.sourceName)}">来自 ${esc(clip.sourceName)}</div>
          <div class="clip-actions">
            <button class="btn" data-act="play">播放</button>
            <button class="btn ghost" data-act="edit">改类型</button>
            <button class="btn ghost" data-act="reveal">打开文件夹</button>
            <button class="btn ghost" data-act="copy">复制路径</button>
            <button class="btn ghost danger" data-act="delete">删除</button>
          </div>
        </div>
      </article>`
    })
    .join('')
}

function findClip(id) {
  return (state.clips || []).find((item) => item.id === id)
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text)
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  const ok = document.execCommand('copy')
  area.remove()
  if (!ok) throw new Error('复制失败')
}

/* ------------------------------------------------------------------ 标签池 */
function splitTags(value) {
  return String(value || '')
    .split(/[,，、]/)
    .map((tag) => tag.trim())
    .filter(Boolean)
}

/** 预设标签 + 库里已用过的标签，去重后给推荐标签用 */
function tagPool() {
  const out = []
  const push = (tag) => {
    const key = String(tag || '').trim()
    if (key && !out.includes(key)) out.push(key)
  }
  for (const tag of state.tags?.presets || []) push(tag)
  for (const item of state.tags?.used || []) push(item.tag)
  return out.slice(0, 60)
}

/** 三个标签编辑器实例（详情 / 剪辑面板 / 片段信息） */
const tagEditors = { detail: null, clip: null, clipEdit: null }

/**
 * 标签编辑器：选中的标签是输入框里的胶囊，回车/逗号创建，
 * 右侧显示还能加几个，下方面板是推荐标签（已选中的置灰）。
 */
function makeTagEditor({ chips, input, count, hidden, suggest, max = 10 }) {
  const box = { tags: [] }
  const chipsEl = $(chips)
  const inputEl = $(input)
  const countEl = count ? $(count) : null
  const hiddenEl = hidden ? $(hidden) : null
  const suggestEl = suggest ? $(suggest) : null

  const sync = () => {
    if (hiddenEl) {
      hiddenEl.value = box.tags.join(', ')
      hiddenEl.dispatchEvent(new Event('input', { bubbles: true }))
    }
    if (countEl) {
      const left = Math.max(0, max - box.tags.length)
      countEl.textContent = left > 0 ? `还可以添加 ${left} 个标签` : '已达上限（点标签上的 × 可删）'
    }
  }

  const renderChips = () => {
    if (!chipsEl) return
    chipsEl.innerHTML = box.tags
      .map(
        (tag) =>
          `<span class="te-chip">${esc(tag)}<button type="button" class="te-remove" data-remove="${esc(tag)}" aria-label="移除">×</button></span>`,
      )
      .join('')
    chipsEl.querySelectorAll('[data-remove]').forEach((button) => {
      button.onclick = () => remove(button.dataset.remove)
    })
  }

  const renderSuggest = () => {
    if (!suggestEl) return
    const pool = tagPool()
    if (!pool.length) {
      suggestEl.hidden = true
      suggestEl.innerHTML = ''
      return
    }
    suggestEl.hidden = false
    suggestEl.innerHTML =
      '<span class="tag-suggest-label">推荐标签：</span>' +
      pool
        .map((tag) => {
          const on = box.tags.includes(tag)
          return `<button type="button" class="tag-chip${on ? ' on' : ''}" data-suggest="${esc(tag)}"${on ? ' disabled' : ''}>${esc(tag)}</button>`
        })
        .join('')
    suggestEl.querySelectorAll('[data-suggest]').forEach((button) => {
      button.onclick = () => add(button.dataset.suggest)
    })
  }

  const render = () => {
    renderChips()
    renderSuggest()
    sync()
  }

  function add(raw) {
    const tag = String(raw || '')
      .trim()
      .replace(/^#/, '')
      .slice(0, 20)
    if (!tag) return
    if (box.tags.includes(tag)) return
    if (box.tags.length >= max) {
      toast(`最多 ${max} 个标签，点标签上的 × 先删一个`, 'err')
      return
    }
    box.tags.push(tag)
    render()
  }

  function remove(tag) {
    const index = box.tags.indexOf(tag)
    if (index >= 0) box.tags.splice(index, 1)
    render()
  }

  if (inputEl) {
    inputEl.addEventListener('keydown', (event) => {
      if (event.isComposing) return
      if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
        event.preventDefault()
        add(inputEl.value)
        inputEl.value = ''
      } else if (event.key === 'Backspace' && !inputEl.value && box.tags.length) {
        event.preventDefault()
        box.tags.pop()
        render()
      }
    })
    inputEl.addEventListener('input', () => {
      if (!/[,，]/.test(inputEl.value)) return
      const parts = inputEl.value.split(/[,，]/)
      inputEl.value = parts.pop() || ''
      for (const part of parts) add(part)
    })
    inputEl.addEventListener('blur', () => {
      if (!inputEl.value.trim()) return
      add(inputEl.value)
      inputEl.value = ''
    })
  }

  return {
    set(tags) {
      const list = Array.isArray(tags) ? tags : splitTags(tags)
      box.tags = list.map((tag) => String(tag).trim()).filter(Boolean).slice(0, max)
      render()
    },
    get() {
      return [...box.tags]
    },
    refreshSuggest() {
      renderSuggest()
    },
  }
}

function playClip(id) {
  const clip = findClip(id)
  if (!clip) return
  state.clipId = id
  $('#clipTitleText').textContent = clip.title || '片段'
  $('#clipMeta').textContent = [clip.game, clip.rangeText, clip.durationText, clip.sizeText].filter(Boolean).join(' · ')
  const video = $('#clipPlayer')
  video.src = mediaUrl(`${API}/clip?id=${encodeURIComponent(id)}`)
  $('#clipModal').hidden = false
  document.body.style.overflow = 'hidden'
}

function closeClipModal() {
  $('#clipModal').hidden = true
  const video = $('#clipPlayer')
  video.pause()
  video.removeAttribute('src')
  video.load()
  state.clipId = ''
  document.body.style.overflow = ''
}

async function clipAction(id, act) {
  const clip = findClip(id)
  if (!clip) return
  if (act === 'play') return playClip(id)
  if (act === 'edit') return openClipEdit(id)
  if (act === 'reveal') {
    try {
      await api('/clips/reveal', { method: 'POST', body: { id } })
      toast('已在资源管理器里打开')
    } catch (error) {
      toast(error.message, 'err')
    }
    return
  }
  if (act === 'copy') {
    try {
      await copyText(clip.path)
      toast('路径已复制')
    } catch {
      toast(clip.path)
    }
    return
  }
  if (act === 'delete') {
    if (!window.confirm(`删除片段「${clip.title}」？片段文件会一起删掉（原录像不动）。`)) return
    try {
      await api('/clips/remove', { method: 'POST', body: { id, withFile: true } })
      toast('已删除片段')
      await load({ silent: true })
      render()
    } catch (error) {
      toast(error.message, 'err')
    }
  }
}

/* ------------------------------------------------------------------ 片段信息 / 批量 */
function openClipEdit(id) {
  const clip = findClip(id)
  if (!clip) return
  state.editingClip = id
  $('#ceEditTitle').value = clip.title || ''
  const select = $('#ceEditType')
  select.innerHTML = ['<option value="">未分类</option>']
    .concat(clipTypesList().map((type) => `<option value="${esc(type)}">${esc(type)}</option>`))
    .join('')
  select.value = clip.type || ''
  tagEditors.clipEdit?.set(clip.tags || [])
  $('#clipEditModal').hidden = false
  document.body.style.overflow = 'hidden'
}

function closeClipEdit() {
  $('#clipEditModal').hidden = true
  state.editingClip = ''
  document.body.style.overflow = ''
}

async function saveClipEdit() {
  const id = state.editingClip
  if (!id) return
  try {
    await api('/clips/update', {
      method: 'POST',
      body: {
        id,
        patch: {
          title: $('#ceEditTitle').value.trim(),
          type: $('#ceEditType').value,
          tags: tagEditors.clipEdit ? tagEditors.clipEdit.get() : [],
        },
      },
    })
    closeClipEdit()
    toast('已保存')
    await load({ silent: true })
    render()
  } catch (error) {
    toast(error.message, 'err')
  }
}

async function bulkClips(action) {
  const ids = [...(state.clipSel || [])]
  if (!ids.length) return
  if (action === 'type') {
    const type = $('#clipsBulkType').value
    if (!type) {
      toast('先在上面选一个类型', 'err')
      return
    }
    try {
      await api('/clips/bulk', { method: 'POST', body: { ids, patch: { type } } })
      toast(`已把 ${ids.length} 个片段设为「${type}」`)
      state.clipSel = new Set()
      await load({ silent: true })
      render()
    } catch (error) {
      toast(error.message, 'err')
    }
    return
  }
  if (action === 'delete') {
    if (!window.confirm(`删除选中的 ${ids.length} 个片段？片段文件会一起删掉（原录像不动）。`)) return
    try {
      await api('/clips/bulk', { method: 'POST', body: { ids, remove: true, withFile: true } })
      toast(`已删除 ${ids.length} 个片段`)
      state.clipSel = new Set()
      await load({ silent: true })
      render()
    } catch (error) {
      toast(error.message, 'err')
    }
  }
}

/* ------------------------------------------------------------------ 素材剪辑面板 */
const ce = { id: '', duration: 0, in: 0, out: 0, rangePlaying: false }

function cePercent(seconds) {
  const total = ce.duration || 0
  if (!total) return 0
  return Math.min(100, Math.max(0, ((Number(seconds) || 0) / total) * 100))
}

function cePaint() {
  const player = $('#cePlayer')
  const from = Number(ce.in) || 0
  const to = Number(ce.out) || 0
  const a = cePercent(from)
  const b = cePercent(to)
  const sel = $('#ceSelection')
  if (sel) {
    sel.style.left = `${Math.min(a, b)}%`
    sel.style.width = `${Math.abs(b - a)}%`
    sel.classList.toggle('empty', !(to > from))
  }
  const inHandle = $('#ceInHandle')
  const outHandle = $('#ceOutHandle')
  if (inHandle) inHandle.style.left = `${a}%`
  if (outHandle) outHandle.style.left = `${b}%`
  const head = $('#cePlayhead')
  if (head && player) head.style.left = `${cePercent(player.currentTime)}%`
  const inText = $('#ceInText')
  const outText = $('#ceOutText')
  const lenText = $('#ceLen')
  if (inText) inText.textContent = ce.duration > 0 || from > 0 ? clock(from) : '—'
  if (outText) outText.textContent = to > 0 ? clock(to) : '—'
  if (lenText) lenText.textContent = to > from ? clock(to - from) : '—'
}

function openClipEditor() {
  const item = state.videos.find((entry) => entry.id === state.selected)
  if (!item) return
  ce.id = item.id
  ce.duration = Number(item.meta?.duration) || 0
  ce.in = 0
  ce.out = 0
  ce.rangePlaying = false
  const sub = $('#ceSub')
  if (sub) sub.textContent = `${item.title || item.name}${item.meta?.duration ? ` · ${clock(item.meta.duration)}` : ''}`
  const title = $('#ceTitleInput')
  if (title) title.value = ''
  const typeSelect = $('#ceType')
  if (typeSelect) {
    typeSelect.innerHTML = ['<option value="">未分类</option>']
      .concat(clipTypesList().map((type) => `<option value="${esc(type)}">${esc(type)}</option>`))
      .join('')
    typeSelect.value = clipTypesList().includes(state.clipType) ? state.clipType : ''
  }
  tagEditors.clip?.set([])
  const player = $('#cePlayer')
  player.src = mediaUrl(`${API}/video?id=${encodeURIComponent(item.id)}`)
  try {
    player.currentTime = 0
  } catch {
    /* ignore */
  }
  $('#clipEditor').hidden = false
  document.body.style.overflow = 'hidden'
  cePaint()
}

function closeClipEditor() {
  $('#clipEditor').hidden = true
  const player = $('#cePlayer')
  player.pause()
  player.removeAttribute('src')
  player.load()
  ce.id = ''
  ce.in = 0
  ce.out = 0
  ce.rangePlaying = false
  document.body.style.overflow = ''
}

function ceTimeFromEvent(event) {
  const bar = $('#ceTimeline')
  const rect = bar.getBoundingClientRect()
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
  return ratio * (ce.duration || 0)
}

function ceMark(which) {
  const player = $('#cePlayer')
  const at = Math.max(0, Number(player.currentTime) || 0)
  if (which === 'in') {
    ce.in = at
    if (ce.out && ce.out <= at) ce.out = 0
  } else {
    if (ce.in && at <= ce.in) {
      toast('出点要在入点后面', 'err')
      return
    }
    ce.out = at
  }
  cePaint()
}

function cePlayRange() {
  const player = $('#cePlayer')
  if (!(ce.out > ce.in)) {
    toast('先设入点和出点', 'err')
    return
  }
  ce.rangePlaying = true
  player.currentTime = ce.in
  player.play().catch(() => {})
}

async function ceAdd() {
  if (!(ce.out > ce.in)) {
    toast('先设入点和出点（I / O）', 'err')
    return
  }
  if (ce.duration > 1 && ce.in < 0.05 && ce.out > ce.duration - 0.05) {
    toast('现在选的是整段，拖一下两端（或按 I / O）再切', 'err')
    return
  }
  const button = $('#ceAdd')
  const label = button.textContent
  button.disabled = true
  button.textContent = '切片中…'
  try {
    await api('/clips/create', {
      method: 'POST',
      body: {
        videoId: ce.id,
        start: Number(ce.in) || 0,
        end: Number(ce.out) || 0,
        title: ($('#ceTitleInput').value || '').trim(),
        type: $('#ceType').value || '',
        tags: tagEditors.clip ? tagEditors.clip.get() : [],
      },
    })
    closeClipEditor()
    toast('切片完成，已放进素材空间')
    await load({ silent: true })
    state.tab = 'clips'
    render()
  } catch (error) {
    toast(error.message, 'err')
  } finally {
    button.disabled = false
    button.textContent = label
  }
}

function renderSettings() {
  const config = state.live?.config || {}
  $('#cfgFrames').value = String(config.frames || 6)
  const folder = String(config.scanFolder || '')
  const folderBox = $('#cfgScanFolder')
  folderBox.textContent = folder || '还没选文件夹'
  folderBox.classList.toggle('empty', !folder)
  folderBox.title = folder ? `${folder}（点一下换）` : '点一下选一个录像文件夹'
  $('#cfgScanDeep').checked = config.scanDeep === true
  $('#cfgTagPresets').value = Array.isArray(config.tagPresets) ? config.tagPresets.join(', ') : ''
  const mutedCount = Array.isArray(state.tags?.muted) ? state.tags.muted.length : 0
  $('#tagCacheHint').textContent = mutedCount ? `已清理 ${mutedCount} 个历史标签` : ''
  renderDeps()
}

/** 依赖体检：ffmpeg / 档案目录 / 录像文件夹 / Node */
async function loadDeps(force = false) {
  if (state.deps && !force) return state.deps
  try {
    state.deps = await api('/deps')
  } catch (error) {
    state.deps = { ok: false, items: [{ name: '依赖体检', ok: false, detail: error.message, fix: '' }] }
  }
  return state.deps
}

function renderDeps() {
  const box = $('#envBox')
  if (!box) return
  const deps = state.deps
  if (!deps) {
    box.textContent = '检查中…'
    loadDeps().then(renderDeps)
    return
  }
  box.innerHTML = deps.items
    .map((item) => {
      const detail = esc(item.detail || '').replace(/\n/g, '<br />')
      const fix = item.ok || !item.fix ? '' : `<div class="hint" style="margin:5px 0 0;color:inherit">${esc(item.fix).replace(/\n/g, '<br />')}</div>`
      return `<div style="margin-bottom:8px"><span class="${item.ok ? 'ok' : 'bad'}">${item.ok ? '✓' : '✗'} ${esc(item.name)}</span> ${detail}${fix}</div>`
    })
    .join('')
}

async function patchConfig(patch) {
  try {
    await api('/config', { method: 'POST', body: { patch } })
    await load({ silent: true })
  } catch (error) {
    toast(error.message, 'err')
  }
}

/** 扫一遍设定好的录像文件夹（只在打开页面时或手动点的时候跑） */
async function runScanFolder(manual) {
  const config = state.live?.config || {}
  if (!config.scanFolder) {
    if (manual) toast('先在设置里填要扫的文件夹', 'err')
    return
  }
  try {
    const result = await api('/scan-folder', { method: 'POST', body: { force: manual === true } })
    if (result.added) {
      toast(`收了 ${result.added} 个新录像`)
      startPolling()
      await load({ silent: true })
    } else if (manual) {
      toast(`扫了 ${result.scanned || 0} 个文件，没有新的`)
    }
  } catch (error) {
    if (manual) toast(error.message, 'err')
  }
}

let autoScanDone = false
function autoScanOnOpen() {
  if (autoScanDone) return
  const config = state.live?.config || {}
  // 只要设了文件夹，打开页面就收一次；没有额外的开关
  if (!config.scanFolder) return
  autoScanDone = true
  // 一分钟内扫过就不再扫：来回切页签时不反复读盘
  let last = 0
  try {
    last = Number(sessionStorage.getItem('va:lastScan') || 0)
  } catch {
    last = 0
  }
  if (Date.now() - last < 60_000) return
  try {
    sessionStorage.setItem('va:lastScan', String(Date.now()))
  } catch {
    /* ignore */
  }
  // 先让页面画完再说，别和首屏抢
  setTimeout(() => {
    if (!document.hidden) runScanFolder(false)
  }, 800)
}

/* ------------------------------------------------------------------ 轮询 */
function startPolling() {
  if (state.polling) return
  state.polling = true
  const tick = async () => {
    try {
      const live = await api('/state')
      state.live = live
      renderJobs()
      const filled = live.stats?.filled ?? 0
      if (!live.busy) {
        state.polling = false
        state.pollTimer = null
        // 队列跑完了：无条件重新拉一次列表，抽帧补上的封面和时长才会出现
        state.lastFilled = filled
        await load({ silent: true })
        renderJobs()
        return
      }
      if (filled !== state.lastFilled) {
        state.lastFilled = filled
        load({ silent: true })
      }
      state.pollTimer = setTimeout(tick, 1500)
    } catch (error) {
      state.polling = false
      state.pollTimer = null
      renderJobs()
    }
  }
  tick()
}

/* ------------------------------------------------------------------ 事件 */
function bind() {
  // 游戏录像页签里的搜索：输入法组字期间不重画，防抖后再过滤
  const browseSearch = $('#browseSearch')
  let browseTimer = 0
  browseSearch.oninput = (event) => {
    state.browseQuery = event.target.value
    if (event.isComposing) return
    clearTimeout(browseTimer)
    browseTimer = setTimeout(() => renderBrowse(), 120)
  }
  browseSearch.addEventListener('compositionend', () => {
    state.browseQuery = browseSearch.value
    clearTimeout(browseTimer)
    browseTimer = setTimeout(() => renderBrowse(), 0)
  })
  browseSearch.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      browseSearch.value = ''
      state.browseQuery = ''
      renderBrowse()
    }
  })

  $('#btnCancel').onclick = async () => {
    try {
      await api('/cancel', { method: 'POST' })
      toast('已停下，队列里的先不做了')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  document.querySelectorAll('#tabs .tab').forEach((tab) => {
    tab.onclick = () => {
      state.tab = tab.dataset.tab || 'library'
      render()
    }
  })

  document.querySelectorAll('[data-close]').forEach((node) => {
    node.onclick = () => {
      const target = node.dataset.close
      if (target === 'detail') closeDetail()
      else if (target === 'gameModal') closeGameModal()
      else if (target === 'catModal') closeCategoryModal()
      else if (target === 'deleteModal') closeDeleteModal()
      else if (target === 'clipModal') closeClipModal()
      else if (target === 'clipEditor') closeClipEditor()
      else if (target === 'clipEditModal') closeClipEdit()
    }
  })

  $('#gSave').onclick = () => saveGame()
  $('#gCoverPick').onclick = () => $('#gCoverFile').click()
  $('#gCoverFile').onchange = (event) => {
    const file = event.target.files && event.target.files[0]
    event.target.value = ''
    if (file) uploadGameCover(file)
  }
  $('#gCoverAuto').onclick = () => {
    state.editingGameCover = ''
    paintGameCover('', '默认')
  }
  $('#gMergeBtn').onclick = () => mergeGame()
  $('#gDelete').onclick = () => deleteGame()
  ;['#gName', '#gAliases'].forEach((selector) => {
    $(selector).addEventListener('keydown', (event) => {
      if (event.key === 'Enter') saveGame()
    })
  })

  $('#btnAddCategory').onclick = async () => {
    const name = $('#newCategory').value.trim()
    if (!name) return
    try {
      await api('/categories', { method: 'POST', body: { action: 'add', name } })
      $('#newCategory').value = ''
      await load({ silent: true })
      renderCategoryList()
    } catch (error) {
      toast(error.message, 'err')
    }
  }
  $('#newCategory').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') $('#btnAddCategory').click()
  })

  $('#dSave').onclick = () => saveDetail()
  $('#dRefresh').onclick = async () => {
    const id = state.selected
    if (!id) return
    const button = $('#dRefresh')
    button.disabled = true
    button.classList.add('spinning')
    try {
      const result = await api('/refresh', { method: 'POST', body: { id } })
      toast(result.duration ? `已重新读取：${clock(result.duration)}` : '读不到信息（可能文件还在写）', result.duration ? '' : 'err')
      await load({ silent: true })
    } catch (error) {
      toast(error.message, 'err')
    } finally {
      button.disabled = false
      button.classList.remove('spinning')
    }
  }
  $('#dReveal').onclick = async () => {
    try {
      await api('/reveal', { method: 'POST', body: { id: state.selected } })
      toast('已在资源管理器里打开')
    } catch (error) {
      toast(error.message, 'err')
    }
  }
  $('#dClipEditor').onclick = () => openClipEditor()
  $('#ceMarkIn').onclick = () => ceMark('in')
  $('#ceMarkOut').onclick = () => ceMark('out')
  $('#cePlayRange').onclick = () => cePlayRange()
  $('#ceClear').onclick = () => {
    ce.in = 0
    ce.out = ce.duration
    ce.rangePlaying = false
    cePaint()
  }
  $('#ceAdd').onclick = () => ceAdd()
  $('#cePlayer').addEventListener('timeupdate', () => {
    if (ce.rangePlaying && ce.out > ce.in && $('#cePlayer').currentTime >= ce.out) {
      $('#cePlayer').pause()
      ce.rangePlaying = false
    }
    cePaint()
  })
  $('#cePlayer').addEventListener('loadedmetadata', () => {
    const player = $('#cePlayer')
    if (Number.isFinite(player.duration) && player.duration > 0) ce.duration = player.duration
    // 默认把整段选上，用户拖两端往里收
    if (!(ce.out > ce.in)) ce.out = ce.duration
    cePaint()
  })
  const ceBar = $('#ceTimeline')
  let ceDragging = ''
  ceBar.addEventListener('pointerdown', (event) => {
    if (!ce.duration) return
    const handle = event.target.closest('.ce-handle')
    if (handle) {
      ceDragging = handle.dataset.handle
      try {
        ceBar.setPointerCapture(event.pointerId)
      } catch {
        /* ignore */
      }
      return
    }
    const player = $('#cePlayer')
    player.currentTime = ceTimeFromEvent(event)
    cePaint()
  })
  ceBar.addEventListener('pointermove', (event) => {
    if (!ceDragging) return
    const at = ceTimeFromEvent(event)
    if (ceDragging === 'in') ce.in = Math.min(at, ce.out > 0 ? ce.out - 0.2 : at)
    else ce.out = Math.max(at, ce.in + 0.2)
    cePaint()
  })
  const ceStopDrag = (event) => {
    if (!ceDragging) return
    ceDragging = ''
    try {
      ceBar.releasePointerCapture(event.pointerId)
    } catch {
      /* ignore */
    }
  }
  ceBar.addEventListener('pointerup', ceStopDrag)
  ceBar.addEventListener('pointercancel', ceStopDrag)
  document.addEventListener('keydown', (event) => {
    if ($('#clipEditor').hidden) return
    const tag = String(event.target?.tagName || '').toLowerCase()
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return
    if (event.key === 'i' || event.key === 'I') {
      event.preventDefault()
      ceMark('in')
    } else if (event.key === 'o' || event.key === 'O') {
      event.preventDefault()
      ceMark('out')
    } else if (event.code === 'Space') {
      event.preventDefault()
      const player = $('#cePlayer')
      if (player.paused) player.play().catch(() => {})
      else player.pause()
    }
  })
  $('#clipsGrid').onclick = (event) => {
    const card = event.target.closest('.clip-card')
    const act = event.target.closest('[data-act]')
    if (!card || !act) return
    clipAction(card.dataset.id, act.dataset.act)
  }
  $('#clipsGrid').addEventListener('change', (event) => {
    const box = event.target.closest('[data-pick]')
    if (!box) return
    const id = box.dataset.pick
    if (box.checked) state.clipSel.add(id)
    else state.clipSel.delete(id)
    renderClips()
  })
  $('#clipSearch').oninput = (event) => {
    state.clipQuery = event.target.value
    renderClips()
  }
  $('#clipsBulkApply').onclick = () => bulkClips('type')
  $('#clipsBulkDelete').onclick = () => bulkClips('delete')
  $('#clipsBulkClear').onclick = () => {
    state.clipSel = new Set()
    renderClips()
  }
  $('#ceEditSave').onclick = () => saveClipEdit()
  $('#clipReveal').onclick = () => {
    if (state.clipId) clipAction(state.clipId, 'reveal')
  }
  $('#clipCopy').onclick = () => {
    if (state.clipId) clipAction(state.clipId, 'copy')
  }
  $('#clipDelete').onclick = () => {
    const id = state.clipId
    closeClipModal()
    if (id) clipAction(id, 'delete')
  }
  $('#dDelete').onclick = () => openDeleteModal(state.selected)
  $('#delRecordOnly').onclick = () => removeVideo(false)
  $('#delWithFile').onclick = () => removeVideo(true)
  const markDirty = () => {
    state.dirty = true
  }
  ;['#dTitle', '#dSummary', '#dTags', '#dGame'].forEach((selector) => {
    $(selector).addEventListener('input', markDirty)
  })
  tagEditors.detail = makeTagEditor({
    chips: '#dTagsChips',
    input: '#dTagsInput',
    count: '#dTagsCount',
    hidden: '#dTags',
    suggest: '#dTagSuggest',
  })
  tagEditors.clip = makeTagEditor({
    chips: '#ceTagsChips',
    input: '#ceTagsInput',
    count: '#ceTagsCount',
    hidden: '#ceTags',
    suggest: '#ceTagSuggest',
  })
  tagEditors.clipEdit = makeTagEditor({
    chips: '#ceEditTagsChips',
    input: '#ceEditTagsInput',
    count: '#ceEditTagsCount',
    hidden: '#ceEditTags',
    suggest: '#ceEditTagSuggest',
  })
  $('#btnSaveTagPresets').onclick = async () => {
    const button = $('#btnSaveTagPresets')
    button.disabled = true
    const label = button.textContent
    button.textContent = '保存中…'
    try {
      await patchConfig({ tagPresets: $('#cfgTagPresets').value })
      toast('常用标签已保存')
      for (const editor of Object.values(tagEditors)) editor?.refreshSuggest()
    } catch (error) {
      toast(error.message, 'err')
    } finally {
      button.disabled = false
      button.textContent = label
    }
  }

  $('#btnClearTagCache').onclick = async () => {
    const used = (state.tags?.used || []).map((item) => item.tag)
    if (!used.length) {
      toast('没有需要清理的历史标签')
      return
    }
    if (
      !window.confirm(
        `清理 ${used.length} 个从录像/片段收集来的推荐标签？\n\n只影响「推荐标签」那一排，已经填在视频和片段上的标签不会变，随时可以点「恢复被清理的」找回。`,
      )
    ) {
      return
    }
    try {
      await patchConfig({ tagMuted: used })
      toast(`已清理 ${used.length} 个历史标签`)
      for (const editor of Object.values(tagEditors)) editor?.refreshSuggest()
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  $('#btnRestoreTagCache').onclick = async () => {
    const muted = state.tags?.muted || []
    if (!muted.length) {
      toast('没有需要恢复的标签')
      return
    }
    try {
      await patchConfig({ tagMuted: [] })
      toast(`已恢复 ${muted.length} 个标签的推荐`)
      for (const editor of Object.values(tagEditors)) editor?.refreshSuggest()
    } catch (error) {
      toast(error.message, 'err')
    }
  }

  $('#btnRescan').onclick = () => runScanFolder(true)
  $('#btnRetryStorage').onclick = () => retryStorage()
  $('#setupBrowse').onclick = () => pickFolderNative()
  $('#setupSave').onclick = () => saveSetup()
  $('#setupSkip').onclick = () => {
    try { sessionStorage.setItem('va:setupSkipped', '1') } catch {}
    closeSetupModal()
  }

  // 被嵌在 DSH 侧栏里时，给一个「弹成独立窗口」的出口：边聊边看
  if (window.self !== window.top) {
    const popout = $('#btnPopout')
    popout.hidden = false
    popout.onclick = () => {
      const origin = state.live?.origin || ''
      const url = origin ? `${origin}/video-archive/` : location.href
      const win = window.open(url, 'video-archive-window', 'popup=yes,width=1280,height=880')
      if (win) win.focus()
      else toast(`浏览器拦了新窗口，把 ${url} 复制到浏览器打开`, 'err')
    }
  }

  $('#cfgFrames').onchange = (event) => patchConfig({ frames: Number(event.target.value) })
  $('#btnPickFolder').onclick = () => pickScanFolder()
  $('#cfgScanFolder').onclick = () => pickScanFolder()
  $('#cfgScanDeep').onchange = (event) => patchConfig({ scanDeep: event.target.checked })

  $('#btnCheckEnv').onclick = async () => {
    $('#btnCheckEnv').disabled = true
    try {
      await loadDeps(true)
      renderDeps()
      toast(state.deps.ok ? '全部就绪' : '有不可用的项，看下面的「修」', state.deps.ok ? '' : 'err')
    } catch (error) {
      toast(error.message, 'err')
    } finally {
      $('#btnCheckEnv').disabled = false
    }
  }

  document.addEventListener('keydown', (event) => {
    // 输入法组字中（比如正在打中文），别让快捷键抢键，也别把 Esc 当成关窗口
    if (event.isComposing) return
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
    if (event.key === 'Escape') {
      if (!$('#deleteModal').hidden) closeDeleteModal()
      else if (!$('#detail').hidden) closeDetail()
      else if (!$('#gameModal').hidden) closeGameModal()
      else if (!$('#catModal').hidden) closeCategoryModal()
      return
    }
    if (typing) return
    if (state.selected && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const list = filtered()
      const index = list.findIndex((item) => item.id === state.selected)
      if (index < 0) return
      const next = list[index + (event.key === 'ArrowRight' ? 1 : -1)]
      if (next) {
        state.dirty = false
        state.selected = next.id
        refreshDetail(next.id)
      }
    }
  })
}

bind()
load().then(() => {
  // 支持 ?q=xxx 直接带搜索词进来（也方便收藏一条搜索结果）
  const initialQuery = new URLSearchParams(location.search).get('q')
  if (initialQuery) {
    state.browseQuery = initialQuery
    state.tab = 'browse'
    render()
  }
  applyHash()
  maybeShowSetup()
  autoScanOnOpen()
})

function applyHash() {
  const hash = String(location.hash || '')
  if (hash.startsWith('#browse')) {
    const parts = hash
      .slice('#browse'.length)
      .split('/')
      .filter(Boolean)
      .map((part) => decodeURIComponent(part))
    state.browse = { game: parts[0] || '', year: parts[1] || '', month: parts[2] || '', day: parts[3] || '' }
    state.browseQuery = ''
    state.tab = 'browse'
    render()
    return
  }
  if (hash === '#games') {
    state.tab = 'games'
    render()
    return
  }
  if (hash === '#clips') {
    state.tab = 'clips'
    render()
    return
  }
  if (hash === '#latest') {
    state.tab = 'latest'
    render()
    return
  }
  if (hash === '#settings') {
    state.tab = 'settings'
    render()
    return
  }
  const gameMatch = hash.match(/^#game\/(.+)$/)
  if (gameMatch) {
    const id = decodeURIComponent(gameMatch[1])
    if ((state.games || []).some((item) => item.id === id)) openGameModal(id)
    return
  }
  const clipMatch = hash.match(/^#clip\/(.+)$/)
  if (clipMatch) {
    const id = decodeURIComponent(clipMatch[1])
    if (state.videos.some((item) => item.id === id)) {
      openDetail(id)
      setTimeout(() => openClipEditor(), 80)
    }
    return
  }
  const match = hash.match(/^#v\/(.+)$/)
  if (match) {
    const id = decodeURIComponent(match[1])
    if (state.videos.some((item) => item.id === id)) openDetail(id)
  }
}

window.addEventListener('hashchange', applyHash)

// 每 15 秒瞄一眼后台状态；页面被藏起来（切去聊天）时完全不干活，避免抢主线程
setInterval(() => {
  if (document.hidden) return
  if (!state.polling) {
    api('/state')
      .then((live) => {
        state.live = live
        if (live.busy) startPolling()
      })
      .catch(() => {})
  }
}, 15000)

// 切走的时候把播放器松开（释放解码器和连接），切回来再按需接上，减少来回切换的卡顿
function releasePlayer() {
  const player = $('#player')
  if (!player) return
  if (!player.paused) player.pause()
  if (player.src) {
    player.removeAttribute('src')
    player.load()
  }
}

function restorePlayer() {
  if (!state.selected) return
  const player = $('#player')
  if (!player || player.src || $('#detailPanel').offsetParent === null) return
  player.src = mediaUrl(`${API}/video?id=${encodeURIComponent(state.selected)}`)
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) releasePlayer()
  else restorePlayer()
})

window.addEventListener('pagehide', releasePlayer)