/**
 * 基于仓库根目录 latest.json 的自更新：
 * 读取最新版本号与更新说明 → 与当前版本比较 → 下载便携 exe →
 * 立即由 PowerShell 助手替换当前 exe 并重启（与手动更新相同的替换/回滚流程）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { GITHUB_REPO } from '../../shared/branding'
import { isNewerVersion } from '../../shared/semver'
import type { LatestUpdateInfo } from '../../shared/types'
import { applyUpdateOnStartup, currentPortableExe } from './applyUpdate'
import { currentVersion } from './selfUpdate'
import { getSettings } from './settings'
import { updateAssetName } from './updateTrust'
import { downloadUpdatePayload } from './updateDownload'
import { updateDownloadCandidates } from './updateSources'
import { atomicUpdateJson, updateMarker, validateUpdatePayload, type UpdateTransaction } from './updateTransaction'
import { logScope } from './launcherLog'

const updateLog = logScope('self-update')

export type LatestProgress = (done: number, total: number, text?: string) => void

/** 远端 latest.json 的结构（notes 可为数组或字符串，url 缺省时按版本拼 Release 地址） */
interface LatestJson {
  version?: unknown
  notes?: unknown
  url?: unknown
  sha256?: unknown
  size?: unknown
}

function assetUrlOf(version: string): string {
  return `https://github.com/${GITHUB_REPO}/releases/download/v${version}/${updateAssetName(version)}`
}

function notesOf(value: unknown): string {
  const list = Array.isArray(value) ? value : [value]
  return list.map((item) => String(item ?? '').trim()).filter(Boolean).join('\n')
}

async function fetchLatestJson(): Promise<LatestJson | null> {
  const urls = [
    `https://fastly.jsdelivr.net/gh/${GITHUB_REPO}@main/latest.json`,
    `https://gh-proxy.com/https://raw.githubusercontent.com/${GITHUB_REPO}/main/latest.json`,
    `https://ghproxy.net/https://raw.githubusercontent.com/${GITHUB_REPO}/main/latest.json`,
    `https://cdn.jsdelivr.net/gh/${GITHUB_REPO}@main/latest.json`,
    `https://raw.githubusercontent.com/${GITHUB_REPO}/main/latest.json`,
    `https://raw.githubusercontent.com/${GITHUB_REPO}/master/latest.json`
  ]
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 6_000)
  const reasons: string[] = []
  try {
    const tasks = urls.map(async (url) => {
      try {
        const res = await fetch(url, { signal: controller.signal, cache: 'no-store' })
        if (!res.ok) {
          await res.body?.cancel().catch(() => {})
          throw new Error(`HTTP ${res.status}`)
        }
        return JSON.parse((await res.text()).replace(/^\uFEFF/, '')) as LatestJson
      } catch (error) {
        reasons.push(`${url} → ${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
    })
    return await Promise.any(tasks)
  } catch {
    updateLog.warn(`读取 latest.json 失败（镜像均不可用）：${reasons.join(' | ')}`)
    return null
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/** 远端版本高于当前版本时返回更新信息，否则返回 null（网络失败一律静默） */
export async function checkLatestJson(): Promise<LatestUpdateInfo | null> {
  const json = await fetchLatestJson()
  if (!json) return null
  const version = String(json.version ?? '').trim().replace(/^v/i, '')
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    updateLog.info(`latest.json 版本号无效：${version}`)
    return null
  }
  const current = currentVersion()
  if (!isNewerVersion(version, current)) return null
  const info: LatestUpdateInfo = {
    version,
    current,
    notes: notesOf(json.notes),
    url: String(json.url ?? '').trim() || assetUrlOf(version),
    sha256: /^[a-f\d]{64}$/i.test(String(json.sha256 ?? '')) ? String(json.sha256).toLowerCase() : '',
    size: Number(json.size) > 0 ? Number(json.size) : 0
  }
  return info
}

/** HEAD 探测更新包大小；失败返回 0（仅影响进度显示） */
async function headSize(url: string): Promise<number> {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(15_000) })
    const size = Number(res.headers.get('content-length') ?? 0)
    await res.body?.cancel().catch(() => {})
    return Number.isFinite(size) && size > 0 ? size : 0
  } catch {
    return 0
  }
}

/**
 * 立刻更新：下载并校验新 exe → 写入更新事务 → 启动替换助手后退出，
 * 助手等待本进程结束后覆盖 exe 并重新启动（当前版本号随新 exe 更新，不会重复提示）。
 */
export async function installLatestUpdate(info: LatestUpdateInfo, progress?: LatestProgress): Promise<void> {
  if (!/^[a-f\d]{64}$/i.test(info.sha256)) throw new Error('latest.json 缺少 sha256 校验值，已取消更新')
  const exe = currentPortableExe()
  if (!exe) throw new Error('当前运行形态不支持自更新（仅便携版 exe）')
  const assetName = updateAssetName(info.version)
  const dest = path.join(path.dirname(exe), 'WCL-update', info.version, assetName)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.rmSync(dest, { force: true })
  const size = info.size || await headSize(info.url)
  progress?.(0, size, '正在选择下载线路…')
  const controller = new AbortController()
  // 无进展看门狗：连接被墙或线路挂住时 60 秒内必定退出并给出明确原因，不会无限停在“准备更新”
  let last = Date.now()
  let seen = -1
  const watchdog = setInterval(() => {
    if (Date.now() - last >= 60_000) controller.abort(new Error('更新下载超时：60 秒没有收到数据，请检查网络后重试'))
  }, 5_000)
  try {
    await downloadUpdatePayload(
      { urls: updateDownloadCandidates(info.url, getSettings()), dest, sha256: info.sha256, size: size || undefined },
      (done, total) => {
        if (done !== seen) {
          seen = done
          last = Date.now()
        }
        const mb = (bytes: number) => (bytes / 1048576).toFixed(1)
        progress?.(done, total || size, `正在下载更新 ${mb(done)} MB / ${mb(total || size)} MB`)
      },
      controller.signal
    )
  } finally {
    clearInterval(watchdog)
  }
  progress?.(size, size, '正在校验更新包…')
  const stat = fs.statSync(dest)
  const release = { version: info.version, publishedAt: '', body: info.notes, assetUrl: info.url, assetSize: stat.size, assetName }
  const transaction: UpdateTransaction = {
    schema: 1,
    id: randomUUID(),
    target: path.resolve(exe),
    file: path.resolve(dest),
    sha256: info.sha256,
    size: stat.size,
    from: currentVersion(),
    release,
    mode: 'upgrade'
  }
  await validateUpdatePayload(transaction)
  atomicUpdateJson(updateMarker(path.resolve(exe)), transaction)
  progress?.(stat.size, stat.size, '正在替换启动器并重启…')
  updateLog.info(`开始替换启动器 exe：${info.version}`)
  await applyUpdateOnStartup()
  // applyUpdateOnStartup 已在替换助手启动后退出进程；走到这里说明助手启动失败
  throw new Error('更新助手启动失败，当前启动器已保留')
}

export function launcherVersion(): string {
  return app.getVersion()
}
