import { execFileSync } from 'node:child_process'
import { readdir, readFile, readlink } from 'node:fs/promises'
import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Process-level CPU accounting for one search. JavaScript profiles only see
// sampled V8 time inside instrumented isolates; this pass measures the full
// user+system CPU of every process in the editor's tree, including native
// helpers such as ripgrep, Chromium infrastructure and non-Electron editors.

export const categories = ['frontend', 'node', 'main', 'native-search', 'native-editor', 'chromium', 'other', 'unattributed'] as const
export type Category = typeof categories[number]

export interface ProcessStat { pid: number; ppid: number; comm: string; startTicks: number; ownTicks: number; childTicks: number }
export interface ProcessIdentity { comm: string; argv: string[]; exe: string; runAsNode: boolean; isApplication?: boolean }

export function parseStat(text: string): ProcessStat {
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  if (open < 0 || close < open) throw new Error(`Invalid /proc stat: ${text.slice(0, 80)}`)
  const pid = Number(text.slice(0, open).trim())
  // Fields after the command name start at field 3 (state).
  const fields = text.slice(close + 2).trim().split(/\s+/)
  const number = (field: number) => {
    const value = Number(fields[field - 3])
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid /proc stat field ${field}: ${text.slice(0, 80)}`)
    return value
  }
  return { pid, ppid: number(4), comm: text.slice(open + 1, close), startTicks: number(22), ownTicks: number(14) + number(15), childTicks: number(16) + number(17) }
}

// Chromium rewrites child process titles, so /proc/<pid>/cmdline can be one
// space-joined string instead of NUL-separated arguments.
const argValue = (argv: string[], name: string) => argv.join(' ').match(new RegExp(`(?:^|\\s)${name}=(\\S+)`))?.[1]

// Native (non-Electron) editors and their main executable names.
const nativeEditorExecutables: Record<string, RegExp> = { zed: /^zed/, rscode: /^rscode$/ }

export function classifyProcess(identity: ProcessIdentity, editor: string): { category: Category; role: string } {
  const { argv, comm, runAsNode } = identity
  const exe = basename(identity.exe || argv[0] || comm)
  const type = argValue(argv, '--type')
  if (comm === 'rg' || exe === 'rg' || basename(argv[0]?.split(' ')[0] ?? '') === 'rg') return { category: 'native-search', role: 'ripgrep' }
  if (type === 'renderer') return { category: 'frontend', role: 'renderer' }
  if (type === 'utility') {
    const subType = argValue(argv, '--utility-sub-type') ?? 'unknown'
    return subType === 'node.mojom.NodeService' ? { category: 'node', role: 'utility node' } : { category: 'chromium', role: `utility ${subType}` }
  }
  if (type) return { category: 'chromium', role: type }
  if (/crashpad/i.test(exe) || /crashpad/i.test(comm)) return { category: 'chromium', role: 'crashpad' }
  if (runAsNode || ['node', 'nodejs'].includes(exe)) return { category: 'node', role: 'node child' }
  const native = nativeEditorExecutables[editor]
  if (native?.test(exe)) return { category: 'native-editor', role: editor }
  // RSCode runs VS Code's unchanged extension host on its bundled Bun JavaScript runtime.
  if (editor === 'rscode' && exe === 'bun') return { category: 'node', role: 'bun extension host' }
  if (!native && identity.isApplication) return { category: 'main', role: 'electron main' }
  return { category: 'other', role: comm }
}

export interface TrackedProcess {
  key: string
  stat: ProcessStat
  baseline: { ownTicks: number; childTicks: number }
  last: ProcessStat
  preexisting: boolean
  identity?: ProcessIdentity
}

export interface ProcessCpuResult {
  protocol: 'proc-stat-tree-v1'
  ticksPerSecond: number
  pollIntervalMs: number
  polls: number
  wallMs: number
  totalMs: number
  categories: Record<Category, number>
  processes: { pid: number; ppid: number; comm: string; role: string; category: Category; argv: string[]; cpuMs: number; preexisting: boolean; exited: boolean }[]
  reapedChildren: { parentPid: number; parentRole: string; cpuMs: number; category: Category; childRoles: string[] }[]
}

let ticksPerSecond: number | undefined
export const clockTicks = () => ticksPerSecond ??= Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim())

const keyOf = (stat: ProcessStat) => `${stat.pid}:${stat.startTicks}`

export async function scanTree(rootPid: number): Promise<Map<string, ProcessStat>> {
  const stats: ProcessStat[] = []
  let entries: string[]
  try { entries = await readdir('/proc') } catch { return new Map() }
  await Promise.all(entries.filter(entry => /^\d+$/.test(entry)).map(async entry => {
    try { stats.push(parseStat(await readFile(`/proc/${entry}/stat`, 'utf8'))) } catch { /* The process exited during the scan. */ }
  }))
  return selectTree(stats, rootPid)
}

export function selectTree(stats: ProcessStat[], rootPid: number): Map<string, ProcessStat> {
  const children = new Map<number, ProcessStat[]>()
  for (const stat of stats) children.set(stat.ppid, [...(children.get(stat.ppid) ?? []), stat])
  const result = new Map<string, ProcessStat>()
  const root = stats.find(stat => stat.pid === rootPid)
  if (!root) return result
  const visit = (stat: ProcessStat) => {
    result.set(keyOf(stat), stat)
    for (const child of children.get(stat.pid) ?? []) if (child.pid !== stat.pid) visit(child)
  }
  visit(root)
  return result
}

async function readIdentity(stat: ProcessStat, applicationExecutables: string[]): Promise<ProcessIdentity> {
  const [argv, exe, environ] = await Promise.all([
    readFile(`/proc/${stat.pid}/cmdline`, 'utf8').then(text => text.split('\0').filter(Boolean)).catch(() => [] as string[]),
    readlink(`/proc/${stat.pid}/exe`).catch(() => ''),
    readFile(`/proc/${stat.pid}/environ`, 'utf8').catch(() => ''),
  ])
  const cleanExe = exe.replace(/ \(deleted\)$/, '')
  return { comm: stat.comm, argv, exe: cleanExe, runAsNode: environ.split('\0').includes('ELECTRON_RUN_AS_NODE=1'), isApplication: applicationExecutables.includes(cleanExe) }
}

export function summarizeProcessCpu(tracked: TrackedProcess[], finalKeys: Set<string>, editor: string, wallMs: number, polls: number, pollIntervalMs: number, hz: number): ProcessCpuResult {
  const ms = (ticks: number) => ticks * 1000 / hz
  const classified = new Map(tracked.map(process => [process.key, classifyProcess(process.identity ?? { comm: process.last.comm, argv: [], exe: '', runAsNode: false }, editor)]))
  const totals = Object.fromEntries(categories.map(category => [category, 0])) as Record<Category, number>
  const processes = tracked.map(process => {
    const { category, role } = classified.get(process.key)!
    const cpuMs = ms(Math.max(0, process.last.ownTicks - process.baseline.ownTicks))
    totals[category] += cpuMs
    return { pid: process.last.pid, ppid: process.last.ppid, comm: process.last.comm, role, category, argv: (process.identity?.argv ?? []).slice(0, 12).map(arg => arg.slice(0, 200)), cpuMs, preexisting: process.preexisting, exited: !finalKeys.has(process.key) }
  })
  // A reaped child's CPU moves into its parent's cutime/cstime. Ticks not seen
  // directly (the tail after the last poll, or children that lived between polls)
  // are attributed to the category of the parent's observed exited children.
  const reapedChildren: ProcessCpuResult['reapedChildren'] = []
  for (const parent of tracked) {
    const reapedTicks = parent.last.childTicks - parent.baseline.childTicks
    if (reapedTicks <= 0) continue
    const exitedChildren = tracked.filter(child => child.last.ppid === parent.last.pid && !finalKeys.has(child.key) && child.key !== parent.key)
    const observedLifetimeTicks = exitedChildren.reduce((sum, child) => sum + child.last.ownTicks + child.last.childTicks, 0)
    const remainder = reapedTicks - observedLifetimeTicks
    if (remainder <= 0) continue
    const childCategories = [...new Set(exitedChildren.map(child => classified.get(child.key)!.category))]
    const category: Category = childCategories.length === 1 ? childCategories[0] : 'unattributed'
    totals[category] += ms(remainder)
    reapedChildren.push({ parentPid: parent.last.pid, parentRole: classified.get(parent.key)!.role, cpuMs: ms(remainder), category, childRoles: [...new Set(exitedChildren.map(child => classified.get(child.key)!.role))] })
  }
  const totalMs = Object.values(totals).reduce((sum, value) => sum + value, 0)
  return { protocol: 'proc-stat-tree-v1', ticksPerSecond: hz, pollIntervalMs, polls, wallMs, totalMs, categories: totals, processes: processes.sort((a, b) => b.cpuMs - a.cpuMs), reapedChildren }
}

export interface QuietOptions { windowMs: number; maxTicksPerWindow: number; timeoutMs: number }
// After the visible result, searches can keep running (for example ripgrep
// streaming remaining matches). The window ends once the tree is quiet again.
export const defaultQuiet: QuietOptions = { windowMs: 500, maxTicksPerWindow: 5, timeoutMs: 20000 }

const treeTicks = (snapshot: Map<string, ProcessStat>) => [...snapshot.values()].reduce((sum, stat) => sum + stat.ownTicks + stat.childTicks, 0)

export async function measureProcessCpu<T>(rootPid: number, editor: string, applicationExecutables: string[], action: () => Promise<T>, quiet: QuietOptions = defaultQuiet, pollIntervalMs = 20): Promise<{ actionResult: T; cpu: ProcessCpuResult & { actionMs: number; quietMs: number } }> {
  const hz = clockTicks()
  const tracked = new Map<string, TrackedProcess>()
  const observe = async (snapshot: Map<string, ProcessStat>, preexisting: boolean) => {
    const added: TrackedProcess[] = []
    for (const [key, stat] of snapshot) {
      const existing = tracked.get(key)
      if (existing) { existing.last = stat; continue }
      const process: TrackedProcess = { key, stat, baseline: preexisting ? { ownTicks: stat.ownTicks, childTicks: stat.childTicks } : { ownTicks: 0, childTicks: 0 }, last: stat, preexisting }
      tracked.set(key, process)
      added.push(process)
    }
    await Promise.all(added.map(async process => { process.identity = await readIdentity(process.stat, applicationExecutables) }))
  }
  await observe(await scanTree(rootPid), true)
  if (!tracked.size) throw new Error(`Process tree root ${rootPid} is not running`)
  const started = performance.now()
  let actionDone = false
  let actionEnded = 0
  let quietAt = 0
  let polls = 0
  let latest = new Map<string, ProcessStat>()
  let window: { started: number; ticks: number } | undefined
  let failure: Error | undefined
  const poller = (async () => {
    while (!quietAt) {
      await delay(pollIntervalMs)
      latest = await scanTree(rootPid)
      await observe(latest, false)
      polls++
      if (!latest.size) { failure = new Error('Editor process exited during CPU measurement'); return }
      if (!actionDone) continue
      const now = performance.now()
      if (!window) { window = { started: now, ticks: treeTicks(latest) }; continue }
      if (now - window.started < quiet.windowMs) continue
      if (treeTicks(latest) - window.ticks <= quiet.maxTicksPerWindow) { quietAt = now; return }
      if (now - actionEnded > quiet.timeoutMs) { failure = new Error(`Process tree did not become quiet within ${quiet.timeoutMs} ms after search`); return }
      window = { started: now, ticks: treeTicks(latest) }
    }
  })()
  let actionResult: T
  try { actionResult = await action() } catch (error) { quietAt = -1; await poller; throw error }
  actionDone = true
  actionEnded = performance.now()
  await poller
  if (failure) throw failure
  const cpu = summarizeProcessCpu([...tracked.values()], new Set(latest.keys()), editor, quietAt - started, polls, pollIntervalMs, hz)
  return { actionResult, cpu: { ...cpu, actionMs: actionEnded - started, quietMs: quietAt - actionEnded } }
}
