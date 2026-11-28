import fs from 'node:fs'
import path from 'node:path'
import { ensureDir, fmtBytes, fmtClock, now, safeName, recycleFile, sha1 } from './util.js'
import { probeVideo } from './probe.js'
import { extractFrames } from './frames.js'
import { Store } from './store.js'
import { gameKey } from './games.js'

const VIDEO_EXT = new Set(['.mp4', '.mkv', '.flv', '.mov', '.avi', '.ts', '.webm', '.m4v', '.wmv', '.mpg', '.mpeg', '.m2ts'])
const SKIP_DIRS = new Set(['node_modules', 'system volume information', '$recycle.bin', '.git', '.cache'])
const MAX_DEPTH = 6

function isVideo(file) {
  return VIDEO_EXT.has(path.extname(file).toLowerCase())
}

/** 目标位置重名时自动加 (2)、(3)… */
function uniquePath(target) {
  if (!fs.existsSync(target)) return target
  const dir = path.dirname(target)
  const ext = path.extname(target)
  const base = path.basename(target, ext)
  for (let index = 2; index < 1000; index += 1) {
    const candidate = path.join(dir, `${base} (${index})${ext}`)
    if (!fs.existsSync(candidate)) return candidate
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`)
}

function walk(root, limit = MAX_DEPTH) {
  const found = []
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length) {
    const { dir, depth } = stack.pop()
    if (depth > limit) continue
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) continue
        if (entry.name.startsWith('.')) continue
        stack.push({ dir: full, depth: depth + 1 })
      } else if (entry.isFile() && isVideo(full)) {
        found.push(full)
      }
    }
  }
  return found
}

export class Archive {
  constructor({ store, ffmpeg, games = null, logger = console }) {
    this.store = store
    this.ffmpeg = ffmpeg
    this.games = games
    this.logger = logger
    this.queue = []
    this.queued = new Set()
    this.current = null
    this.running = false
    this.cancelled = false
    this.total = 0
    this.done = 0
    this.recordTimer = null
    this.retryCount = new Map()
    this.clipQueue = []
    this.clipRunning = false
    this.adoptGames()
  }

  /** 老数据里的游戏名先收进游戏库，避免同一个游戏散成好几条。 */
  adoptGames() {
    if (!this.games) return
    for (const entry of this.store.entries()) {
      const name = entry.user?.game
      if (name) this.games.ensure(name)
    }
  }

  // ------------------------------------------------------------ 生命周期
  stop() {
    if (this.recordTimer) clearInterval(this.recordTimer)
    this.recordTimer = null
    this.cancel()
  }

  // ------------------------------------------------------------ 状态
  state() {
    const stats = this.store.stats()
    const ff = this.ffmpeg.resolve()
    const config = this.store.getConfig()
    return {
      ok: true,
      busy: this.running,
      current: this.current
        ? { id: this.current.id, name: this.current.name, kind: this.current.kind }
        : null,
      progress: { total: this.total, done: this.done, pending: this.queue.length },
      stats,
      config,
      dataDir: this.store.dataDir,
      ffmpeg: { ok: ff.ok, dir: ff.dir, source: ff.source },
      at: now(),
    }
  }

  // ------------------------------------------------------------ 文件没了就清记录
  /**
   * 这个文件算「被删了」，还是「盘没挂上／文件夹改名了」？
   * 只有前者返回 true —— 后者要是也当成删除，拔一次移动盘就会把整个库清空。
   */
  isTrulyGone(entry) {
    const file = String(entry?.path || '').trim()
    if (!file) return false
    if (fs.existsSync(file)) return false
    if (!this.store.canWrite()) return false
    const scan = String(this.store.getConfig().scanFolder || '').trim()
    // 录像根目录本身都不在：多半是盘没挂上，别动
    if (scan && !fs.existsSync(scan)) return false
    const parent = path.dirname(file)
    if (parent === file) return false
    // 父目录也没了、又没设录像文件夹：没法判断是删库还是掉盘，保守起见不动
    if (!fs.existsSync(parent) && !scan) return false
    return true
  }

  /** 把一条记录连封面一起清掉。 */
  forget(id, note = '') {
    const entry = this.store.get(id)
    if (!entry) return false
    const ok = this.store.remove(id)
    if (ok) this.logger.info?.(`文件已经不在了，清掉记录：${entry.name}${note ? `（${note}）` : ''}`)
    return ok
  }

  /** 扫一遍所有条目，文件确实没了的就清掉。返回清掉的条数。 */
  reapMissing() {
    if (!this.store.canWrite()) return 0
    let removed = 0
    for (const entry of this.store.entries()) {
      if (!this.isTrulyGone(entry)) continue
      if (this.forget(entry.id)) removed += 1
    }
    if (removed) {
      this.store.flush()
      this.logger.info?.(`清掉 ${removed} 条失效记录`)
    }
    return removed
  }

  /** 打开页面时扫一遍设定的文件夹：只收还没进档案的，已经在的跳过。 */
  scanFolder({ force = false } = {}) {
    const config = this.store.getConfig()
    const folder = String(config.scanFolder || '').trim()
    if (!folder) return { ok: false, error: '还没设置要扫的文件夹' }
    const root = path.resolve(folder)
    let stat = null
    try {
      stat = fs.statSync(root)
    } catch {
      return { ok: false, error: '这个文件夹不存在' }
    }
    if (!stat.isDirectory()) return { ok: false, error: '这不是文件夹' }

    // 目录指纹缓存：这一层目录的 mtime 没变 ⇒ 没有新增/删除文件，整批跳过
    // （勾了「包括子文件夹」时子目录变化不会改根目录 mtime，所以那种情况不启用缓存）
    const stamp = { folder: root, deep: Boolean(config.scanDeep), mtimeMs: Math.round(stat.mtimeMs) }
    if (!force && !config.scanDeep) {
      const cached = this.store.getScanState() || {}
      if (cached.folder === stamp.folder && cached.deep === stamp.deep && cached.mtimeMs === stamp.mtimeMs) {
        return { ok: true, added: 0, skipped: 0, scanned: 0, folder: root, cached: true }
      }
    }

    // 勾了「包括子文件夹」就往下走三层，没勾只收这一层
    const found = []
    if (config.scanDeep) {
      const stack = [{ dir: root, depth: 0 }]
      while (stack.length) {
        const { dir, depth } = stack.pop()
        if (depth > 3) continue
        let entries = []
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const item of entries) {
          const full = path.join(dir, item.name)
          if (item.isDirectory()) {
            if (item.name.startsWith('.') || item.name === 'node_modules') continue
            stack.push({ dir: full, depth: depth + 1 })
          } else if (item.isFile() && isVideo(item.name)) {
            found.push(full)
          }
        }
      }
    } else {
      let entries = []
      try {
        entries = fs.readdirSync(root, { withFileTypes: true })
      } catch (error) {
        return { ok: false, error: `读不了这个文件夹：${error.message}` }
      }
      for (const item of entries) {
        if (item.isFile() && isVideo(item.name)) found.push(path.join(root, item.name))
      }
    }

    // 别把我们自己的档案目录当成录像收进来
    const dataRoot = this.store.dataDir.endsWith(path.sep) ? this.store.dataDir : `${this.store.dataDir}${path.sep}`
    const files = found.filter((file) => !file.startsWith(dataRoot))
    const result = this.addPaths(files)
    // 扫完再读一次目录 mtime：扫描期间若又进了新文件，下次还会再扫（朝安全的方向错）
    let after = stat
    try {
      after = fs.statSync(root)
    } catch {
      /* ignore */
    }
    this.store.setScanState({
      folder: root,
      deep: Boolean(config.scanDeep),
      mtimeMs: Math.round(after.mtimeMs),
      at: Date.now(),
    })
    return { ...result, scanned: files.length, folder: root }
  }

  /** 把指定路径的视频加进档案（只加传进来的这些，不会去看别的文件）。 */
  addPaths(paths) {
    const list = Array.isArray(paths) ? paths : [paths]
    const result = { ok: true, added: 0, skipped: 0, errors: [], entries: [] }
    for (const raw of list) {
      const file = path.resolve(String(raw || '').trim())
      if (!file) continue
      try {
        // 先按「路径是否已在库里」判断，已知文件连 stat 都省了（大目录扫起来快很多）
        const id = Store.idFor(file)
        if (this.store.get(id)) {
          result.skipped += 1
          continue
        }
        if (!isVideo(file)) {
          result.errors.push(`${path.basename(file)}：不是视频格式`)
          continue
        }
        const stat = fs.statSync(file)
        if (!stat.isFile()) {
          result.errors.push(`${file}：不是文件`)
          continue
        }
        const entry = {
          id,
          path: file,
          name: path.basename(file),
          rel: path.basename(file),
          folder: path.dirname(file),
          size: stat.size,
          mtimeMs: Math.round(stat.mtimeMs),
          state: 'queued',
          error: '',
        }
        this.store.upsert(entry)
        this.enqueue({ kind: 'meta', id, name: entry.name })
        result.added += 1
        result.entries.push({ id, name: entry.name })
      } catch (error) {
        result.errors.push(`${path.basename(file)}：${error.message}`)
      }
    }
    if (!result.added && result.errors.length) result.ok = false
    this.store.flush()
    return result
  }


  // ------------------------------------------------------------ 队列
  enqueue(job) {
    if (!job?.id) return
    if (this.queued.has(job.id) && this.queue.some((item) => item.id === job.id)) return
    this.queue.push(job)
    this.queued.add(job.id)
    this.total += 1
    this.pump()
  }

  pump() {
    if (this.running) return
    this.running = true
    this.cancelled = false
    this.loop().catch((error) => {
      this.logger.warn?.(`队列异常：${error.message}`)
      this.running = false
    })
  }

  async loop() {
    while (!this.cancelled) {
      const job = this.queue.shift()
      if (!job) break
      this.queued.delete(job.id)
      this.current = job
      try {
        await this.runMeta(job.id)
      } catch (error) {
        this.logger.warn?.(`处理 ${job.name || job.id} 失败：${error.message}`)
        this.store.upsert({ id: job.id, state: 'error', error: error.message.slice(0, 300) })
      } finally {
        this.current = null
        this.done += 1
      }
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    this.running = false
    this.store.flush()
    if (this.queue.length && !this.cancelled) this.pump()
  }

  cancel() {
    this.cancelled = true
    for (const job of this.queue) {
      this.store.upsert({ id: job.id, state: 'ready', error: '' })
    }
    this.queue = []
    this.queued.clear()
    this.total = this.done
  }

  // ------------------------------------------------------------ 单个任务
  async runMeta(id) {
    const entry = this.store.get(id)
    if (!entry) return
    if (!fs.existsSync(entry.path)) {
      if (this.isTrulyGone(entry)) this.forget(id)
      else this.store.upsert({ id, state: 'missing', error: '文件不在了' })
      return
    }
    // 没装 ffmpeg 也别报错：先存成「原始条目」，描述照样能填，装好之后再重新读取
    if (!this.ffmpeg.resolve().ok) {
      this.store.upsert({ id, state: 'raw', error: '' })
      this.store.flush()
      return
    }
    this.store.upsert({ id, state: 'analyzing', error: '' })
    const probed = await probeVideo(this.ffmpeg, entry.path)
    if (!probed.ok) {
      // 可能是 ffmpeg 被卸载/挪走了：重新找一次，确实没有就降级成「原始条目」
      if (!this.ffmpeg.resolve(true).ok) {
        this.store.upsert({ id, state: 'raw', error: '' })
        return
      }
      this.markUnfinished(id, entry, probed.error)
      return
    }
    // 时长读不到（正在写的 MP4 常见）也当成没读完，等录完再补
    if (!(Number(probed.meta.duration) > 0)) {
      this.markUnfinished(id, entry, '读不到时长，可能还在录制')
      return
    }
    const thumbDir = this.store.thumbDir(id)
    ensureDir(thumbDir)
    const frames = await extractFrames(this.ffmpeg, entry.path, thumbDir, {
      count: this.store.getConfig().frames,
      duration: probed.meta.duration,
    })
    if (!frames.ok) {
      this.store.upsert({ id, meta: probed.meta })
      this.markUnfinished(id, entry, frames.error)
      return
    }
    this.store.upsert({
      id,
      meta: probed.meta,
      frames: frames.frames,
      cover: frames.cover,
      sheet: frames.sheet,
      state: 'ready',
      error: '',
    })
    this.retryCount.delete(id)
    this.store.touch()
  }

  /** 手动重新读一遍元数据（时长不对、或者装了 ffmpeg 之后用）。 */
  async refresh(id) {
    const entry = this.store.get(id)
    if (!entry) return { ok: false, error: '没有这个视频' }
    this.ffmpeg.resolve(true)
    this.retryCount.delete(id)
    await this.runMeta(id)
    const after = this.store.get(id)
    return { ok: true, entry: after, state: after?.state || '', duration: after?.meta?.duration || 0 }
  }

  /**
   * 读不出信息时的处理：文件是最近还在变的，就当成「正在录制」，
   * 先让你填信息，过一会儿自动重试；否则才记成真错误。
   */
  markUnfinished(id, entry, message) {
    let stat = null
    try {
      stat = fs.statSync(entry.path)
    } catch {
      const current = this.store.get(id) || entry
      if (this.isTrulyGone(current)) this.forget(id)
      else this.store.upsert({ id, state: 'missing', error: '文件不在了' })
      return
    }
    const fresh = Date.now() - stat.mtimeMs < 120_000
    const tries = (this.retryCount.get(id) || 0) + 1
    this.retryCount.set(id, tries)
    if (!fresh || tries > 240) {
      this.store.upsert({ id, state: 'error', error: message })
      return
    }
    this.store.upsert({
      id,
      state: 'recording',
      error: '还在录制，录完会自动补上时长和封面',
      size: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
    })
    this.watchRecording()
  }

  /** 只为「正在录制」的条目起一个轻量定时器，录完自动补信息；没有这类条目就停掉。 */
  watchRecording() {
    if (this.recordTimer) return
    this.recordTimer = setInterval(() => {
      const pending = this.store.entries().filter((item) => item.state === 'recording')
      if (!pending.length) {
        clearInterval(this.recordTimer)
        this.recordTimer = null
        return
      }
      for (const item of pending) {
        if (!fs.existsSync(item.path)) {
          if (this.isTrulyGone(item)) this.forget(item.id)
          else this.store.upsert({ id: item.id, state: 'missing', error: '文件不在了' })
          continue
        }
        this.runMeta(item.id).catch(() => {})
      }
    }, 30_000)
    if (typeof this.recordTimer.unref === 'function') this.recordTimer.unref()
  }


  /** 保存用户改的信息。保存成功后，如果开了归档，就按当前设置挪文件。 */
  async update(id, patch) {
    const entry = this.store.get(id)
    if (!entry) return { ok: false, error: '没有这个视频' }
    const user = { ...(entry.user || {}) }
    if (patch.title !== undefined) user.title = String(patch.title).slice(0, 80)
    if (patch.game !== undefined) {
      const name = String(patch.game).trim().slice(0, 40)
      const game = name && this.games ? this.games.ensure(name) : null
      user.game = game ? game.name : name
    }
    if (patch.summary !== undefined) user.summary = String(patch.summary).slice(0, 600)
    if (patch.tags !== undefined) {
      const tags = Array.isArray(patch.tags) ? patch.tags : String(patch.tags || '').split(/[,，、]/)
      user.tags = tags.map((item) => String(item).trim().replace(/^#/, '')).filter(Boolean).slice(0, 10)
    }
    this.store.upsert({ id, user })
    return { ok: true, entry: this.store.get(id) }
  }

  // ------------------------------------------------------------ 游戏库
  /** 游戏库视图：每个游戏挂上视频数、封面、时长。 */
  /** 游戏封面：上传的图片 > 指定视频的封面 > 第一条有封面的视频 */
  gameCover(game, buckets) {
    const picked = String(game?.cover || '')
    if (picked.startsWith('file:')) {
      const name = picked.slice(5)
      return `/video-archive/api/game-cover?id=${encodeURIComponent(game.id)}&v=${encodeURIComponent(name)}`
    }
    if (picked) {
      const entry = this.store.get(picked)
      if (entry && entry.cover) return `/video-archive/api/thumb?id=${entry.id}&f=${encodeURIComponent(entry.cover)}`
    }
    return buckets.get(game.id)?.cover || ''
  }

  /** 存一张上传的游戏封面，返回存下来的文件名 */
  saveGameCover(gameId, buffer, ext) {
    const dir = path.join(this.store.dataDir, 'covers')
    ensureDir(dir)
    const name = `${gameId}-${Date.now()}.${ext}`
    fs.writeFileSync(path.join(dir, name), buffer)
    return name
  }

  /** 删掉某个游戏下不再用的封面图（按 id 前缀认） */
  dropGameCoverFiles(gameId, keep) {
    const dir = path.join(this.store.dataDir, 'covers')
    if (!fs.existsSync(dir)) return
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(`${gameId}-`) || name === keep) continue
      try {
        fs.unlinkSync(path.join(dir, name))
      } catch {
        /* ignore */
      }
    }
  }

  gamesView() {
    const buckets = new Map()
    for (const entry of this.store.entries()) {
      const name = entry.user?.game || ''
      if (!name) continue
      const game = this.games?.find(name)
      const key = game?.id || `raw:${name}`
      const bucket = buckets.get(key) || { count: 0, seconds: 0, cover: '', lastAt: 0 }
      bucket.count += 1
      bucket.seconds += Number(entry.meta?.duration) || 0
      bucket.lastAt = Math.max(bucket.lastAt, entry.meta?.createdAt || entry.mtimeMs || 0)
      if (!bucket.cover && entry.cover) bucket.cover = `/video-archive/api/thumb?id=${entry.id}&f=${encodeURIComponent(entry.cover)}`
      buckets.set(key, bucket)
    }
    const games = this.games
      ? this.games.list().map((game) => ({
          ...game,
          count: buckets.get(game.id)?.count || 0,
          seconds: buckets.get(game.id)?.seconds || 0,
          cover: this.gameCover(game, buckets),
          coverId: String(game.cover || ''),
          lastAt: buckets.get(game.id)?.lastAt || 0,
        }))
      : []
    return {
      ok: true,
      categories: this.games ? this.games.categories() : [],
      games,
      summary: this.games ? this.games.summary() : { games: 0, categories: 0, counts: {} },
    }
  }

  createGame(payload = {}) {
    if (!this.games) return { ok: false, error: '游戏库没就绪' }
    return this.games.create({ name: payload.name, category: payload.category || '', aliases: payload.aliases || [] })
  }

  updateGame(id, patch = {}) {
    if (!this.games) return { ok: false, error: '游戏库没就绪' }
    const before = this.games.get(String(id))
    if (!before) return { ok: false, error: '没有这个游戏' }
    const oldNames = [before.name, ...before.aliases]
    const result = this.games.update(String(id), patch)
    if (!result.ok) return result
    if (patch.name !== undefined && result.game.name !== before.name) {
      this.applyGameName(oldNames, result.game.name)
    }
    return result
  }

  mergeGames(fromId, toId) {
    if (!this.games) return { ok: false, error: '游戏库没就绪' }
    const result = this.games.merge(String(fromId), String(toId))
    if (!result.ok) return result
    this.applyGameName([result.from.name, ...result.from.aliases], result.to.name)
    return { ok: true, game: result.to }
  }

  removeGame(id) {
    if (!this.games) return { ok: false, error: '游戏库没就绪' }
    const view = this.gamesView().games.find((game) => game.id === String(id))
    if (!view) return { ok: false, error: '没有这个游戏' }
    if (view.count > 0) return { ok: false, error: `「${view.name}」下还有 ${view.count} 个视频，先把它们改到别的游戏再删` }
    return this.games.remove(String(id))
  }

  /** 把视频里散落的旧名字/别名统一改成新名字。 */
  applyGameName(oldNames, newName) {
    const keys = new Set(oldNames.map((name) => gameKey(name)))
    let touched = 0
    for (const entry of this.store.entries()) {
      const current = entry.user?.game || ''
      if (!current || !keys.has(gameKey(current))) continue
      const patch = { id: entry.id }
      if (entry.user?.game) patch.user = { ...entry.user, game: newName }
            this.store.upsert(patch)
      touched += 1
    }
    if (touched) {
      this.store.flush()
      this.logger.info?.(`游戏改名：${oldNames[0]} → ${newName}，影响 ${touched} 个视频`)
    }
    return touched
  }

  categories(action, payload = {}) {
    if (!this.games) return { ok: false, error: '游戏库没就绪' }
    if (action === 'add') return this.games.addCategory(payload.name)
    if (action === 'rename') return this.games.renameCategory(payload.from, payload.to)
    if (action === 'remove') return this.games.removeCategory(payload.name)
    return { ok: false, error: `不认识的类别操作：${action}` }
  }

  /** 删掉一条：withFile=true 时把文件也丢进回收站（删不掉就不删记录）。 */
  async removeVideo(id, { withFile = false } = {}) {
    const entry = this.store.get(id)
    if (!entry) return { ok: false, error: '没有这个视频' }
    let recycled = false
    if (withFile && fs.existsSync(entry.path)) {
      const result = await recycleFile(entry.path)
      if (!result.ok) return { ok: false, error: `删不掉文件：${result.error}` }
      recycled = Boolean(result.recycled)
    }
    const ok = this.store.remove(id)
    this.store.flush()
    return { ok, recycled, path: entry.path, noFile: !fs.existsSync(entry.path) }
  }

  // ------------------------------------------------------------ 素材空间（剪片段）
  /** 片段落在 <档案目录>/clips/ —— 只新增文件，原片一个字节都不碰。 */
  clipsDir() {
    return path.join(this.store.dataDir, 'clips')
  }

  /** 标签：数组或逗号串都收，去重、去 #、最多 10 个 */
  static normalizeTags(value) {
    const list = Array.isArray(value) ? value : String(value || '').split(/[,，、]/)
    const seen = new Set()
    const out = []
    for (const item of list) {
      const tag = String(item).trim().replace(/^#/, '').slice(0, 20)
      if (!tag || seen.has(tag)) continue
      seen.add(tag)
      out.push(tag)
      if (out.length >= 10) break
    }
    return out
  }

  /** 剪一段：用 -c copy 无损切，秒级完成，不重编码。 */
  async createClip({ videoId, start, end, title, type, tags } = {}) {
    const entry = this.store.get(String(videoId || ''))
    if (!entry) return { ok: false, error: '没有这个视频' }
    if (!fs.existsSync(entry.path)) return { ok: false, error: '源文件不在了' }
    if (!this.store.canWrite()) return { ok: false, error: this.store.readOnlyReason || '档案目录不可写' }

    const total = Number(entry.meta?.duration) || 0
    let from = Number(start)
    let to = Number(end)
    if (!Number.isFinite(from) || !Number.isFinite(to)) return { ok: false, error: '入点 / 出点不合法' }
    from = Math.max(0, from)
    to = Math.max(from, to)
    if (total > 0) to = Math.min(to, total)
    const length = to - from
    if (!(length >= 0.5)) return { ok: false, error: '片段太短了（至少 0.5 秒）' }

    const id = sha1(`${entry.id}:${from.toFixed(2)}:${to.toFixed(2)}:${Date.now()}`).slice(0, 12)
    const fallback = `${path.basename(entry.name, path.extname(entry.name))} ${fmtClock(from)}-${fmtClock(to)}`
    const base = safeName(String(title || '').trim() || fallback)
    ensureDir(this.clipsDir())
    const file = uniquePath(path.join(this.clipsDir(), `${base}.mp4`))

    const clip = {
      id,
      videoId: entry.id,
      sourcePath: entry.path,
      sourceName: entry.name,
      title: String(title || '').trim() || path.basename(file, '.mp4'),
      type: String(type || '').trim().slice(0, 20),
      tags: Archive.normalizeTags(tags),
      start: from,
      end: to,
      duration: length,
      file,
      rel: path.basename(file),
      state: 'cutting',
      error: '',
      createdAt: now(),
    }
    this.store.upsertClip(clip)
    this.clipQueue.push(id)
    this.pumpClips()
    return { ok: true, clip: this.store.getClip(id) }
  }

  pumpClips() {
    if (this.clipRunning) return
    this.clipRunning = true
    this.clipLoop().catch((error) => {
      this.logger.warn?.(`片段队列异常：${error.message}`)
      this.clipRunning = false
    })
  }

  async clipLoop() {
    while (this.clipQueue.length) {
      const id = this.clipQueue.shift()
      try {
        await this.cutClip(id)
      } catch (error) {
        this.store.upsertClip({ id, state: 'error', error: String(error.message || error).slice(0, 300) })
      }
    }
    this.clipRunning = false
  }

  async cutClip(id) {
    const clip = this.store.getClip(id)
    if (!clip) return
    const info = this.ffmpeg.resolve()
    if (!info.ok) {
      this.store.upsertClip({ id, state: 'error', error: '没找到 ffmpeg，切不了' })
      return
    }
    const length = Math.max(0.5, Number(clip.end) - Number(clip.start))
    const result = await this.ffmpeg.run(
      info.ffmpeg,
      [
        '-hide_banner', '-loglevel', 'error',
        '-ss', Number(clip.start).toFixed(3),
        '-i', clip.sourcePath,
        '-t', length.toFixed(3),
        '-c', 'copy',
        '-avoid_negative_ts', 'make_zero',
        '-movflags', '+faststart',
        '-y', clip.file,
      ],
      { timeoutMs: 10 * 60 * 1000 },
    )
    if (!result.ok) {
      this.store.upsertClip({ id, state: 'error', error: (result.stderr || '切片失败').slice(0, 300) })
      return
    }
    let size = 0
    try {
      size = fs.statSync(clip.file).size
    } catch {
      /* ignore */
    }
    // -c copy 只能从关键帧开始，实际长度会和请求的差一点：以切出来的文件为准
    let actual = length
    const probed = await probeVideo(this.ffmpeg, clip.file)
    if (probed.ok && Number(probed.meta.duration) > 0) actual = probed.meta.duration
    this.store.upsertClip({ id, state: 'ready', size, duration: actual, requestedDuration: length })
  }

  /** 给界面看的片段列表 */
  clipsView() {
    const videos = new Map(this.store.entries().map((item) => [item.id, item]))
    return this.store
      .clipsList()
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
      .map((clip) => {
        const source = videos.get(clip.videoId)
        const exists = Boolean(clip.file) && fs.existsSync(clip.file)
        const cover = source?.cover
          ? `/video-archive/api/thumb?id=${source.id}&f=${encodeURIComponent(source.cover)}`
          : ''
        return {
          id: clip.id,
          title: clip.title || '',
          type: clip.type || '',
          tags: Array.isArray(clip.tags) ? clip.tags : [],
          videoId: clip.videoId || '',
          sourceName: clip.sourceName || source?.name || '',
          game: source?.user?.game || '',
          category: source ? (this.games?.find(source.user?.game || '')?.category || '') : '',
          start: Number(clip.start) || 0,
          end: Number(clip.end) || 0,
          duration: Number(clip.duration) || 0,
          durationText: fmtClock(Number(clip.duration) || 0),
          rangeText: `${fmtClock(Number(clip.start) || 0)} – ${fmtClock(Number(clip.end) || 0)}`,
          size: Number(clip.size) || 0,
          sizeText: fmtBytes(Number(clip.size) || 0),
          state: clip.state || 'ready',
          error: clip.error || '',
          exists,
          path: clip.file || '',
          url: `/video-archive/api/clip?id=${clip.id}`,
          cover,
          createdAt: Number(clip.createdAt) || 0,
        }
      })
  }

  renameClip(id, patch = {}) {
    const clip = this.store.getClip(String(id || ''))
    if (!clip) return { ok: false, error: '没有这个片段' }
    const next = { id: clip.id }
    if (patch.title !== undefined) next.title = String(patch.title).slice(0, 80)
    if (patch.type !== undefined) next.type = String(patch.type).slice(0, 20)
    if (patch.tags !== undefined) next.tags = Archive.normalizeTags(patch.tags)
    this.store.upsertClip(next)
    return { ok: true, clip: this.store.getClip(clip.id) }
  }

  removeClip(id, { withFile = true } = {}) {
    const clip = this.store.getClip(String(id || ''))
    if (!clip) return { ok: false, error: '没有这个片段' }
    if (withFile && clip.file) {
      try {
        fs.rmSync(clip.file, { force: true })
      } catch {
        /* ignore */
      }
    }
    this.store.removeClip(clip.id)
    return { ok: true }
  }

  /** 标签池：设置里的常用标签 + 库里已经用过的标签（按出现次数排，去掉被屏蔽的） */
  tagsView() {
    const config = this.store.getConfig()
    const presets = Array.isArray(config.tagPresets) ? config.tagPresets : []
    const muted = new Set(Array.isArray(config.tagMuted) ? config.tagMuted : [])
    const counts = new Map()
    const bump = (value) => {
      const tag = String(value || '').trim()
      if (!tag || muted.has(tag)) return
      counts.set(tag, (counts.get(tag) || 0) + 1)
    }
    for (const entry of this.store.entries()) {
      for (const tag of entry.user?.tags || []) bump(tag)
    }
    for (const clip of this.store.clipsList()) {
      for (const tag of clip.tags || []) bump(tag)
    }
    const used = [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh'))
    return { presets, used, muted: [...muted] }
  }

  /** 给界面看的列表：去掉路径里的敏感信息也没必要，本地用，保留。 */
  list() {
    this.reapMissing()
    return this.store.entries().map((entry) => {
      const gameName = entry.user?.game ?? ''
      const game = gameName && this.games ? this.games.find(gameName) : null
      const exists = fs.existsSync(String(entry.path || ''))
      return {
        id: entry.id,
        name: entry.name,
        path: entry.path,
        exists,
        missing: !exists,
        rel: entry.rel,
        folder: entry.folder,
        size: entry.size,
        sizeText: fmtBytes(entry.size),
        mtimeMs: entry.mtimeMs,
        state: entry.state || 'ready',
        error: entry.error || '',
        meta: entry.meta || null,
        durationText: fmtClock(entry.meta?.duration || 0),
        cover: entry.cover ? `/video-archive/api/thumb?id=${entry.id}&f=${encodeURIComponent(entry.cover)}` : '',
        sheet: entry.sheet ? `/video-archive/api/thumb?id=${entry.id}&f=${encodeURIComponent(entry.sheet)}` : '',
        frames: (entry.frames || []).map((item) => ({
          t: item.t,
          timeText: fmtClock(item.t),
          url: `/video-archive/api/thumb?id=${entry.id}&f=${encodeURIComponent(item.name)}`,
        })),
        user: entry.user || null,
        title: entry.user?.title || entry.name,
        game: gameName,
        gameId: game?.id || '',
        category: game?.category || '',
        summary: entry.user?.summary ?? '',
        tags: entry.user?.tags || [],
        filled: Boolean(entry.user?.title || entry.user?.game || entry.user?.summary),
        movedAt: entry.movedAt || 0,
        movedFrom: entry.movedFrom || '',
      }
    })
  }
}
