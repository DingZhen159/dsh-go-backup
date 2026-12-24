import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeBackup, CATEGORIES, listBackups, restoreBackup } from './backup.js'

export const name = 'local-backup-guard'

const STATE_KEY = 'backup-guard'
const STRIP_ID = 'backup-reminder'
const PANEL_ID = 'backup-guide'
const POLL_MS = 15_000
const CHECK_MS = 6 * 60 * 60 * 1000
const RETRY_MS = 30 * 60 * 1000
const FAIL_RETRY_MS = 15 * 60 * 1000
const FETCH_MS = 10_000
const DEFAULT_UPDATE_URL = 'https://dl.chimneys.ai/update.json'
const SCHEDULE_TICK_MS = 5 * 60 * 1000
const SCHEDULE_CHOICES = [
  { value: 'off', label: '关闭', desc: '不自动定时备份' },
  { value: 'daily', label: '每天', desc: '每天自动全部备份一次', ms: 24 * 60 * 60 * 1000 },
  { value: '3d', label: '每 3 天', desc: '每 3 天自动全部备份一次', ms: 3 * 24 * 60 * 60 * 1000 },
  { value: 'weekly', label: '每周', desc: '每周自动全部备份一次', ms: 7 * 24 * 60 * 60 * 1000 },
]

const ALL_KEYS = CATEGORIES.map((c) => c.key)

function diagnosticsPath() {
  const home = process.env.DSH_HOME || '/root/.dsh'
  return process.env.DSH_BACKUP_DIAGNOSTICS || join(home, 'dsh-app', 'diagnostics.md')
}

function updateUrl() {
  return process.env.DSH_BACKUP_UPDATE_URL || DEFAULT_UPDATE_URL
}

/** 读 App 写的诊断快照头，拿当前 App 版本（基础版本 + 构建号）。读不到返回空。 */
async function readCurrent() {
  try {
    const text = await readFile(diagnosticsPath(), 'utf8')
    const m = /^- App：(\d+\.\d+\.\d+)(?:\+(\d+))?/m.exec(text)
    if (!m) return { version: '', build: '' }
    return { version: m[1], build: m[2] || '' }
  } catch {
    return { version: '', build: '' }
  }
}

/** 解析 "2.3.2+12231113" / "v2.3.2" 这类版本串。 */
function parseVer(raw) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:\+(\d+))?/.exec(String(raw || '').trim())
  if (!m) return null
  return {
    base: `${m[1]}.${m[2]}.${m[3]}`,
    nums: [+m[1], +m[2], +m[3]],
    build: m[4] ? +m[4] : 0,
  }
}

function isNewer(a, b) {
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i]
  return a.build > b.build
}

async function fetchLatest(signal) {
  const timeout = AbortSignal.timeout(FETCH_MS)
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout
  const res = await fetch(updateUrl(), { signal: sig, headers: { accept: 'application/json' } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json()
  const raw = typeof data?.version === 'string' ? data.version : typeof data?.tag === 'string' ? data.tag : ''
  const parsed = parseVer(raw)
  if (!parsed) throw new Error('更新清单格式不对')
  return parsed
}

function pad(n) {
  return String(n).padStart(2, '0')
}

function fmtTime(ms) {
  const d = new Date(ms)
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function fmtSize(bytes) {
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`
  if (bytes >= 1048576) return `${Math.max(1, Math.round(bytes / 1048576))} MB`
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${bytes} B`
}

function backupLabel(name) {
  const m = /^dsh-go备份-(全量|自选)-(\d{8})-(\d{6})\.tar\.gz$/.exec(name)
  if (m) {
    const [, kind, d, t] = m
    return `${kind} · ${d.slice(4, 6)}-${d.slice(6, 8)} ${t.slice(0, 2)}:${t.slice(2, 4)}`
  }
  return name.replace(/\.tar\.gz$/, '').slice(0, 28)
}

function panelView() {
  return {
    type: 'stack',
    children: [
      {
        type: 'callout',
        tone: { $: 'data.tone' },
        text: { $: 'data.tip' },
      },
      {
        type: 'keyValue',
        items: [
          { label: '当前版本', value: { $: 'data.version' } },
          { label: '最新版本', value: { $: 'data.latest' } },
          { label: '备份状态', value: { $: 'data.status' } },
          { label: '上次备份', value: { $: 'data.lastBackup' } },
          { label: '上次检查', value: { $: 'data.checkedAt' } },
        ],
      },
      {
        type: 'text',
        text: '自选要备份的内容：',
      },
      {
        type: 'options',
        id: 'pick',
        multi: true,
        options: CATEGORIES.map((c) => ({ label: c.label, description: c.desc, value: c.key })),
        selected: { $: 'data.selected' },
      },
      {
        type: 'text',
        text: '定时备份：',
      },
      {
        type: 'options',
        id: 'schedule',
        options: SCHEDULE_CHOICES.map((c) => ({ label: c.label, description: c.desc, value: c.value })),
        selected: { $: 'data.schedule' },
      },
      {
        type: 'keyValue',
        items: [
          { label: '下次定时备份', value: { $: 'data.nextBackup' } },
        ],
      },
      {
        type: 'text',
        tone: 'muted',
        text: '定时备份会把全部数据打包，存到 下载 › DSH-Go › backups，保留最近 5 份；凭据和令牌不会放进包。',
      },
      {
        type: 'text',
        tone: 'muted',
        text: '每 6 小时检查新版本，发现新版本会先自动全部备份。发送前确认窗需在插件详情开启「发送前检查消息」。',
      },
      {
        type: 'actions',
        items: [
          { label: '全量备份', action: 'backup-all', icon: 'downloads', style: 'primary' },
          { label: '备份所选', action: 'backup-selected', icon: 'check' },
        ],
      },
      {
        type: 'actions',
        items: [
          { label: '检查新版本', action: 'check-now', icon: 'refresh' },
          { label: '我已备份', action: 'done', icon: 'done' },
          { label: '打开设置', action: 'open-settings', icon: 'settings' },
        ],
      },
      {
        type: 'text',
        text: '最近备份：',
      },
      {
        type: 'list',
        items: { $: 'data.backups' },
      },
      {
        type: 'text',
        tone: 'muted',
        text: { $: 'data.restoreHint' },
      },
      {
        type: 'confirm',
        id: 'restore-confirm',
        confirmLabel: '恢复备份',
        cancelLabel: '先不恢复',
      },
    ],
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const storage = ctx.dshGo.storage

    // 内存态；onBeforeSend 有 300ms 预算，只读这里。
    const state = {
      version: '',
      build: '',
      acked: '',
      reminded: '',
      latest: '',
      checkedAt: 0,
      lastAttemptAt: 0,
      backedFor: [],
      autoTryVersion: '',
      autoTryAt: 0,
      lastBackup: '',
      lastBackupAt: 0,
      lastFullAt: 0,
      selected: [...ALL_KEYS],
      loaded: false,
      schedule: 'daily',
      pendingRestore: '',
      backups: [],
      restoreHint: '点上面的备份可选中；恢复前会先自动备份当前数据。',
    }

    let backingUp = false
    let checking = false
    let lifeAbort = null

    let saving = Promise.resolve()
    function saveState() {
      const data = {
        acked: state.acked,
        reminded: state.reminded,
        latest: state.latest,
        checkedAt: state.checkedAt,
        lastAttemptAt: state.lastAttemptAt,
        backedFor: state.backedFor.slice(-10),
        autoTryVersion: state.autoTryVersion,
        autoTryAt: state.autoTryAt,
        lastBackup: state.lastBackup,
        lastBackupAt: state.lastBackupAt,
        lastFullAt: state.lastFullAt,
        selected: state.selected,
        schedule: state.schedule,
      }
      saving = saving.then(() => storage.set(STATE_KEY, data)).catch(() => {})
      return saving
    }

    const ready = (async () => {
      try {
        const saved = await storage.get(STATE_KEY)
        if (saved && typeof saved === 'object') {
          state.acked = typeof saved.acked === 'string' ? saved.acked : ''
          state.reminded = typeof saved.reminded === 'string' ? saved.reminded : ''
          state.latest = typeof saved.latest === 'string' ? saved.latest : ''
          state.checkedAt = Number(saved.checkedAt) || 0
          state.lastAttemptAt = Number(saved.lastAttemptAt) || 0
          state.backedFor = Array.isArray(saved.backedFor)
            ? saved.backedFor.filter((x) => typeof x === 'string').slice(-10)
            : []
          state.autoTryVersion = typeof saved.autoTryVersion === 'string' ? saved.autoTryVersion : ''
          state.autoTryAt = Number(saved.autoTryAt) || 0
          state.lastBackup = typeof saved.lastBackup === 'string' ? saved.lastBackup : ''
          state.lastBackupAt = Number(saved.lastBackupAt) || 0
          state.lastFullAt = Number(saved.lastFullAt) || state.lastBackupAt || 0
          state.selected = Array.isArray(saved.selected)
            ? saved.selected.filter((k) => ALL_KEYS.includes(k))
            : [...ALL_KEYS]
          state.schedule = SCHEDULE_CHOICES.some((c) => c.value === saved.schedule) ? saved.schedule : 'daily'
        }
      } catch {
        /* 存储不可用时只保留内存态 */
      }
      const cur = await readCurrent()
      state.version = cur.version
      state.build = cur.build
      // 首次安装以当前版本为基线，只在之后版本变化时提醒。
      if (state.version && !state.acked && !state.backedFor.includes(state.version)) {
        state.acked = state.version
        await saveState()
      }
      state.loaded = true
    })()

    async function refreshState() {
      await ready
      const cur = await readCurrent()
      if (!cur.version) return
      if (cur.version !== state.version || cur.build !== state.build) {
        state.version = cur.version
        state.build = cur.build
      }
    }

    function currentParsed() {
      if (!state.version) return null
      return parseVer(state.version + (state.build ? `+${state.build}` : ''))
    }

    const pendingUpgrade = () => {
      if (!state.latest || !state.version) return false
      return isNewer(parseVer(state.latest), currentParsed())
    }

    // 已经升级到新版本，但用户还没点「我已备份」。
    const awaitingAck = () =>
      !!(state.loaded && state.version && state.acked && state.acked !== state.version)

    async function maybeAutoBackup() {
      if (!pendingUpgrade()) return { backed: false }
      if (state.backedFor.includes(state.latest)) return { backed: true }
      if (state.autoTryVersion === state.latest && Date.now() - state.autoTryAt < RETRY_MS) {
        return { backed: false, skipped: true }
      }
      if (backingUp) return { backed: false, busy: true }
      backingUp = true
      try {
        const r = await makeBackup({ categories: [...ALL_KEYS], kind: 'full' })
        state.lastBackup = r.name
        state.lastBackupAt = Date.now()
        state.lastFullAt = state.lastBackupAt
        if (!state.backedFor.includes(state.latest)) {
          state.backedFor = [...state.backedFor, state.latest].slice(-10)
        }
        state.autoTryVersion = ''
        state.autoTryAt = 0
        await saveState()
        return { backed: true, name: r.name }
      } catch (error) {
        state.autoTryVersion = state.latest
        state.autoTryAt = Date.now()
        await saveState()
        return { backed: false, error: String(error?.message || error) }
      } finally {
        backingUp = false
      }
    }

    async function checkUpdate(force = false) {
      await ready
      if (checking) return { busy: true }
      if (force) {
        // 手动检查时允许立即重试上次失败的自动备份。
        state.autoTryVersion = ''
        state.autoTryAt = 0
      } else {
        const failedLast = state.lastAttemptAt > state.checkedAt
        const last = Math.max(state.checkedAt, state.lastAttemptAt)
        if (last && Date.now() - last < (failedLast ? FAIL_RETRY_MS : CHECK_MS)) return { skipped: true }
      }
      checking = true
      state.lastAttemptAt = Date.now()
      try {
        const latest = await fetchLatest(lifeAbort?.signal)
        state.checkedAt = Date.now()
        state.latest = latest.base
        await saveState()
        const newer = isNewer(latest, currentParsed())
        let backed = false
        if (newer) {
          const r = await maybeAutoBackup()
          backed = !!r.backed
        }
        return { ok: true, newer, latest: latest.base, backed }
      } catch (error) {
        await saveState()
        return { ok: false, error: String(error?.message || error) }
      } finally {
        checking = false
      }
    }

    function stripPayload() {
      if (!state.version) return null
      if (pendingUpgrade()) {
        if (backingUp) return { text: `新版本 ${state.latest} · 正在备份`, icon: 'downloads', tone: 'warn' }
        if (state.backedFor.includes(state.latest)) {
          return { text: `新版本 ${state.latest} · 已自动备份`, icon: 'done', tone: 'good' }
        }
        return { text: `新版本 ${state.latest} · 建议手动备份`, icon: 'warning', tone: 'warn' }
      }
      if (awaitingAck()) {
        if (state.backedFor.includes(state.version)) {
          return { text: `已升级 ${state.version} · 已有备份`, icon: 'done', tone: 'good' }
        }
        return { text: `新版本 ${state.version} · 建议先备份`, icon: 'warning', tone: 'warn' }
      }
      return null
    }

    function panelData() {
      const version = state.version || '未知'
      const newer = pendingUpgrade()
      const backed = newer && state.backedFor.includes(state.latest)
      let latest = '还没检查'
      if (state.latest) latest = newer ? `${state.latest} 可用` : `已是最新（${state.latest}）`
      let status
      let tip
      let tone
      if (!state.version) {
        status = '未读到 App 版本'
        tip = '读不到当前版本，可点「检查新版本」或稍后再试。'
        tone = 'warn'
      } else if (newer) {
        if (backingUp) {
          status = '发现新版本，正在自动备份'
          tip = '发现新版本，正在自动全部备份。'
          tone = 'info'
        } else if (backed) {
          status = '发现新版本，已自动备份'
          tip = '已自动备份全部数据。下载安装后如有问题，可用备份恢复。'
          tone = 'good'
        } else if (state.autoTryVersion === state.latest) {
          status = '自动备份失败，请手动备份'
          tip = '新版本自动备份失败，请点「全部备份」手动备份。'
          tone = 'bad'
        } else {
          status = '发现新版本，等待自动备份'
          tip = '发现新版本，即将自动全部备份。'
          tone = 'warn'
        }
      } else if (awaitingAck()) {
        if (state.backedFor.includes(state.version)) {
          status = '新版本已安装，升级前已备份'
          tip = '已升级并保留了升级前的备份。确认新版本正常后可点「我已备份」记录。'
          tone = 'good'
        } else {
          status = '已安装新版本，建议先备份'
          tip = '新版本已安装。还没有这个版本的备份，建议先备份。'
          tone = 'warn'
        }
      } else if (state.latest) {
        status = '已是最新版本'
        tip = '已是最新版本，未发现需要备份的更新。'
        tone = 'info'
      } else {
        status = '还没检查更新'
        tip = '还没检查更新，可点「检查新版本」。'
        tone = 'info'
      }
      return {
        version,
        latest,
        status,
        tip,
        tone,
        lastBackup: state.lastBackup || '还没有',
        checkedAt: state.checkedAt ? fmtTime(state.checkedAt) : '还没检查',
        schedule: state.schedule,
        selected: state.selected,
        nextBackup: nextBackupText(),
        backups: state.backups,
        restoreHint: state.restoreHint,
      }
    }

    async function refreshBackups() {
      const rows = await listBackups()
      state.backups = rows.slice(0, 12).map((r) => ({
        title: backupLabel(r.name),
        subtitle: `${fmtSize(r.bytes)} · 点按选中`,
        trailing: r.name === state.pendingRestore ? '已选中' : '选择',
        icon: 'archive',
        tone: r.name === state.pendingRestore ? 'info' : 'muted',
        action: { id: 'restore-ask', args: { name: r.name } },
      }))
      if (!state.pendingRestore) {
        state.restoreHint = state.backups.length
          ? '点上面的备份可选中；恢复前会先自动备份当前数据。'
          : '还没有备份，先点「全量备份」做一份。'
      }
    }

    function scheduleMs() {
      const c = SCHEDULE_CHOICES.find((x) => x.value === state.schedule)
      return c && c.ms ? c.ms : 0
    }

    function nextBackupText() {
      const ms = scheduleMs()
      if (!ms) return '已关闭'
      if (!state.lastFullAt) return '尽快'
      const at = state.lastFullAt + ms
      return fmtTime(at)
    }

    async function maybeScheduledBackup() {
      const ms = scheduleMs()
      if (!ms) return { skipped: true }
      if (backingUp) return { busy: true }
      if (state.lastFullAt && Date.now() - state.lastFullAt < ms) return { skipped: true }
      backingUp = true
      try {
        const r = await makeBackup({ categories: [...ALL_KEYS], kind: 'full' })
        state.lastBackup = r.name
        state.lastBackupAt = Date.now()
        state.lastFullAt = state.lastBackupAt
        await saveState()
        return { backed: true, name: r.name }
      } catch (error) {
        // 失败也记时间，避免每 5 分钟狂试把手机存储写满。
        state.lastFullAt = Date.now()
        await saveState()
        return { backed: false, error: String(error?.message || error) }
      } finally {
        backingUp = false
      }
    }

    const startBackup = (categories, kind) => ({
      pending: { label: '正在备份', timeoutMs: 60_000 },
      result: async (signal) => {
        if (signal?.aborted) return { toast: '备份已取消' }
        if (backingUp) return { toast: '正在自动备份，稍后再试' }
        backingUp = true
        try {
          const r = await makeBackup({ categories, kind })
          state.lastBackup = r.name
          state.lastBackupAt = Date.now()
          const isFull = kind !== 'selected' && ALL_KEYS.every((k) => categories.includes(k))
          if (isFull) {
            state.lastFullAt = state.lastBackupAt
            // 手动全量备份也算给待更新版本备过份，避免再自动备一份。
            if (pendingUpgrade() && !state.backedFor.includes(state.latest)) {
              state.backedFor = [...state.backedFor, state.latest].slice(-10)
            }
          }
          await saveState()
          await refreshBackups()
          const mb = Math.max(1, Math.round(r.bytes / 1048576))
          return {
            toast: `已备份到 下载 › DSH-Go › backups（${mb} MB）`,
            type: 'patch',
            id: PANEL_ID,
            data: { backups: state.backups, restoreHint: state.restoreHint },
          }
        } catch (error) {
          const msg = String(error?.message || error).replace(/\s+/g, ' ').slice(0, 24)
          return { toast: `备份失败：${msg}` }
        } finally {
          backingUp = false
        }
      },
    })

    // 后台：每 6 小时查一次更新清单，发现新版本就自动全部备份。
    function startBackground() {
      let stopped = false
      lifeAbort = new AbortController()
      const boot = async () => {
        await ready
        if (!stopped) await checkUpdate(false)
      }
      void boot()
      const timer = setInterval(() => {
        if (!stopped) void checkUpdate(false)
      }, CHECK_MS)
      const schedTimer = setInterval(() => {
        if (!stopped) void maybeScheduledBackup()
      }, SCHEDULE_TICK_MS)
      schedTimer.unref?.()
      timer.unref?.()
      return () => {
        stopped = true
        clearInterval(timer)
        clearInterval(schedTimer)
        lifeAbort?.abort()
      }
    }
    if (typeof ctx.effect === 'function') ctx.effect(startBackground)
    else startBackground()

    ctx.dshGo.strip(STRIP_ID, (scope, emit) => {
      let stopped = false
      let lastPayload = ''
      let busy = false
      const tick = async () => {
        if (busy || stopped) return
        busy = true
        try {
          await refreshState()
          const payload = stripPayload()
          const key = JSON.stringify(payload)
          if (key !== lastPayload) {
            lastPayload = key
            emit(payload || { text: '' })
          }
        } catch {
          /* 下一轮再试 */
        } finally {
          busy = false
        }
      }
      void tick()
      const timer = setInterval(() => void tick(), POLL_MS)
      return () => {
        stopped = true
        clearInterval(timer)
      }
    })

    ctx.dshGo.panel(PANEL_ID, {
      view: () => panelView(),
      data: async (scope, emit) => {
        let stopped = false
        let busy = false
        let lastKey = ''
        const push = async () => {
          if (busy || stopped) return
          busy = true
          try {
            await refreshState()
            await refreshBackups()
            const data = panelData()
            const key = JSON.stringify(data)
            if (!stopped && key !== lastKey) {
              lastKey = key
              emit(data)
            }
          } catch {
            /* 下一轮再试 */
          } finally {
            busy = false
          }
        }
        void push()
        const timer = setInterval(() => void push(), POLL_MS)
        return () => {
          stopped = true
          clearInterval(timer)
        }
      },
      actions: {
        schedule: async (scope, event) => {
          const v = event?.value?.value
          const choice = SCHEDULE_CHOICES.find((c) => c.value === v)
          if (!choice) return { toast: '不认识的定时选项' }
          state.schedule = choice.value
          await saveState()
          if (choice.value !== 'off') void maybeScheduledBackup()
          return {
            toast: choice.value === 'off' ? '定时备份已关闭' : `定时备份：${choice.label}`,
            patch: { schedule: state.schedule, nextBackup: nextBackupText() },
          }
        },
        pick: async (scope, event) => {
          const values = Array.isArray(event?.value?.values)
            ? event.value.values.filter((k) => ALL_KEYS.includes(k))
            : []
          state.selected = values
          await saveState()
          return { type: 'patch', id: PANEL_ID, data: { selected: values } }
        },
        'restore-ask': async (scope, event) => {
          const name = String(event?.value?.name || '')
          if (!name) return { toast: '没认出这个备份' }
          state.pendingRestore = name
          state.restoreHint = `已选中「${backupLabel(name)}」。点「恢复备份」会先自动备份当前数据，再覆盖同名文件。`
          await refreshBackups()
          return { type: 'patch', id: PANEL_ID, data: { backups: state.backups, restoreHint: state.restoreHint } }
        },
        'restore-confirm': async (scope, event) => {
          if (!event?.value?.confirmed) {
            state.pendingRestore = ''
            await refreshBackups()
            return { type: 'patch', id: PANEL_ID, data: { backups: state.backups, restoreHint: state.restoreHint } }
          }
          if (!state.pendingRestore) return { toast: '先点选一个备份' }
          const name = state.pendingRestore
          return {
            pending: { label: '正在恢复备份', timeoutMs: 60_000 },
            result: async (signal) => {
              if (signal?.aborted) return { toast: '恢复已取消' }
              if (backingUp) return { toast: '正在自动备份，稍后再试' }
              backingUp = true
              let phase = 'pre'
              try {
                // 恢复是覆盖式写入，先给当前数据留一份可回滚的全量备份。
                const pre = await makeBackup({ categories: [...ALL_KEYS], kind: 'full', keep: name })
                state.lastBackup = pre.name
                state.lastBackupAt = Date.now()
                state.lastFullAt = state.lastBackupAt
                phase = 'restore'
                await restoreBackup(name)
                state.pendingRestore = ''
                state.restoreHint = `已从「${backupLabel(name)}」恢复；请重启引擎，恢复前的数据已另存一份备份。`
                await saveState()
                await refreshBackups()
                return {
                  toast: '已恢复，重启引擎后生效',
                  type: 'patch',
                  id: PANEL_ID,
                  data: { backups: state.backups, restoreHint: state.restoreHint, lastBackup: state.lastBackup },
                }
              } catch (error) {
                const msg = String(error?.message || error).replace(/\s+/g, ' ')
                return { toast: `${phase === 'pre' ? '恢复前备份失败' : '恢复失败'}：${msg.slice(0, 20)}` }
              } finally {
                backingUp = false
              }
            },
          }
        },
        'backup-all': () => startBackup([...ALL_KEYS], 'full'),
        'backup-selected': () => {
          const picked = state.selected.filter((k) => ALL_KEYS.includes(k))
          if (picked.length === 0) return { toast: '先勾选要备份的内容' }
          const kind = ALL_KEYS.every((k) => picked.includes(k)) ? 'full' : 'selected'
          return startBackup(picked, kind)
        },
        done: async () => {
          await refreshState()
          const v = state.version
          if (!v) return { toast: '没读到版本号，稍后再试' }
          state.acked = v
          state.reminded = v
          // 如果正在提示新版本，相当于用户确认已自行处理，先记下来。
          if (pendingUpgrade() && !state.backedFor.includes(state.latest)) {
            state.backedFor = [...state.backedFor, state.latest].slice(-10)
          }
          await saveState()
          return { toast: '已记录，下次更新前再提醒' }
        },
        'open-settings': () => ({ open: 'settings' }),
        'check-now': () => ({
          pending: { label: '正在检查', timeoutMs: 60_000 },
          result: async (signal) => {
            if (signal?.aborted) return { toast: '已取消' }
            const r = await checkUpdate(true)
            if (r.busy) return { toast: '正在检查，稍等' }
            if (!r.ok) {
              const msg = String(r.error || '未知错误').replace(/\s+/g, ' ').slice(0, 20)
              return { toast: `检查失败：${msg}` }
            }
            if (r.newer) {
              if (r.backed) return { toast: `发现 ${r.latest}，已自动备份` }
              return { toast: `发现 ${r.latest}，请手动备份` }
            }
            return { toast: `已是最新版本 ${state.version}` }
          },
        }),
      },
    })

    // 发消息前弹一次原生确认窗（需用户在插件详情授权「发送前检查消息」）。
    ctx.dshGo.onBeforeSend(async () => {
      // 发送前读一次诊断快照，确保刚升级后不用等轮询也能弹窗。
      const cur = await readCurrent()
      if (cur.version && (cur.version !== state.version || cur.build !== state.build)) {
        state.version = cur.version
        state.build = cur.build
      }
      if (!awaitingAck()) return { allow: true }
      if (state.reminded === state.version) return { allow: true }
      state.reminded = state.version
      void saveState()
      const v = state.version
      const backed = state.backedFor.includes(v)
      return {
        allow: true,
        confirmPrompt: backed
          ? `DSH Go 已升级到 ${v}。升级前已自动备份，如有异常可用备份恢复；可在「dsh-go备份」里再手动备份一份。`
          : `DSH Go 已更新到 ${v}。新版本可能不稳定，建议先备份对话和设置，再继续使用。在「dsh-go备份」里可以一键备份。`,
      }
    })

    // App 回前台时刷新版本状态，并按 6 小时间隔决定是否再查更新。
    ctx.dshGo.onEvent('app.foreground', () => {
      void refreshState().then(() => maybeScheduledBackup())
      void checkUpdate(false)
    })
  })
}
