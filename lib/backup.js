import { mkdir, stat, readdir, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'

export function backupRoot() {
  return process.env.DSH_BACKUP_DIR || '/sdcard/Download/DSH-Go/backups'
}

export const CATEGORIES = [
  { key: 'chats', label: '对话记录', desc: '会话、归档与搜索索引', underHome: ['sessions', 'storages'] },
  { key: 'workspace', label: '工作区', desc: '/root/workspace 里的文件', workspace: true },
  { key: 'attachments', label: '附件', desc: '聊天里收发的图片和文件', underHome: ['attachments'] },
  {
    key: 'config',
    label: '设置与插件',
    desc: '配置文件、插件、技能、人设与酒馆数据',
    underHome: [
      'profiles/web/cordis.patch.yml',
      'profiles/web/package.json',
      'profiles/web/pnpm-lock.yaml',
      'dsh-go/plugins',
      'dsh-go/plugin-storage',
      'dsh-go/agents/hive',
      'dsh-aliyun-quota',
      'llm-deepseek',
      'media/dsh-media',
      'office-kit',
      'skills',
      'companion',
      'jailbreak-workflow',
      'redteam',
      'AGENTS.md',
      'prompt-inject.md',
    ],
  },
]

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/**
 * 把选中类别的数据打成一个 tar.gz 到手机下载目录。
 * 凭据、登录态和令牌不放进压缩包；可重装的 node_modules 也排除。
 */
export async function makeBackup({ categories, home = process.env.DSH_HOME || '/root/.dsh', workspace = '/root/workspace' } = {}) {
  const picked = new Set(
    Array.isArray(categories) && categories.length > 0 ? categories : CATEGORIES.map((c) => c.key),
  )
  const includes = []
  const add = (p) => {
    if (existsSync(p) && !includes.includes(p)) includes.push(p)
  }
  for (const cat of CATEGORIES) {
    if (!picked.has(cat.key)) continue
    if (cat.workspace) add(workspace)
    for (const rel of cat.underHome ?? []) add(join(home, rel))
  }
  if (includes.length === 0) throw new Error('没有选中任何备份内容')

  const root = backupRoot()
  await mkdir(root, { recursive: true })
  const name = `dsh-go备份-${stamp()}.tar.gz`
  const file = join(root, name)

  const args = ['-czf', file, '--exclude=node_modules', '--exclude=__pycache__', '--exclude=.git']
  for (const p of includes) args.push('-C', '/', p.replace(/^\//, ''))

  const code = await new Promise((resolve) => {
    const child = spawn('tar', args, { stdio: 'ignore' })
    child.on('error', () => resolve(-1))
    child.on('exit', (c) => resolve(c ?? -1))
  })
  if (code !== 0) {
    await unlink(file).catch(() => {})
    throw new Error('tar 打包失败')
  }
  const st = await stat(file)
  const list = (await readdir(root))
    .filter((n) => /^dsh-go(备份|[-_]backup)-.*\.tar\.gz$/.test(n))
    .sort()
  // 只保留最近 5 份，避免把手机存储塞满。
  for (const old of list.slice(0, Math.max(0, list.length - 5))) {
    await unlink(join(root, old)).catch(() => {})
  }
  return { file, name, bytes: st.size, count: picked.size }
}
