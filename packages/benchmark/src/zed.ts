import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import Tesseract from 'tesseract.js'
import type { Editor } from './launch.ts'
import { scanTree } from './processCpu.ts'
import type { SearchResultSample } from './adapters.ts'

// Zed and RSCode are native GPUI applications without a DOM or inspector, so their
// search is driven through X11 input and observed from captured screen frames. A
// private Xvfb display isolates input focus, clipboard and pixels from other runs.

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)
export const screen = { width: 1280, height: 800 }
export const frameRate = 60
// Mirror the DOM adapters: the matching state must persist for two more frames.
export const stableFrames = 3

export const zedSettings = {
  telemetry: { diagnostics: false, metrics: false },
  auto_update: false,
  cursor_blink: false,
  enable_language_server: false,
  disable_ai: true,
  show_edit_predictions: false,
  restore_on_startup: 'none',
  session: { trust_all_worktrees: true },
  // The results multibuffer is verified by its file header; the project panel
  // would otherwise reveal the selected file name independently of results.
  project_panel: { starts_open: false },
}

// RSCode is a Rust/GPUI port of VS Code: it reads VS Code user settings from
// <user-data-dir>/User/settings.json. Its built-in Git extension would otherwise
// scan the fixture repository in the background while CPU is measured.
export const rscodeSettings = {
  'telemetry.telemetryLevel': 'off',
  'update.mode': 'none',
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'security.workspace.trust.enabled': false,
  'workbench.startupEditor': 'none',
  'editor.cursorBlinking': 'solid',
  'chat.disableAIFeatures': true,
  'git.enabled': false,
  // The fixture's .vscode/extensions.json would otherwise raise a notification toast.
  'extensions.ignoreRecommendations': true,
}

// `isolateHome`: RSCode also writes shared state below $HOME (~/.vscode-gpui-shared), so it gets a temporary HOME.
interface NativeProfile { settingsPath: string; settings: object; args: (root: string, workspace: string) => string[]; logPath: string; isolateHome?: boolean }
const nativeProfiles: Record<string, NativeProfile> = {
  // With --user-data-dir, Zed reads settings from <dir>/config instead of XDG_CONFIG_HOME.
  zed: { settingsPath: 'profile/config/settings.json', settings: zedSettings, args: (root, workspace) => ['--user-data-dir', `${root}/profile`, workspace], logPath: 'profile/logs/Zed.log' },
  rscode: { settingsPath: 'profile/User/settings.json', settings: rscodeSettings, args: (root, workspace) => ['--user-data-dir', `${root}/profile`, '--extensions-dir', `${root}/extensions`, '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--new-window', workspace], logPath: 'profile/logs', isolateHome: true },
}
export const nativeEditors = new Set(Object.keys(nativeProfiles))
export const nativeArgs = (id: string, root: string, workspace: string) => nativeProfiles[id].args(root, workspace)

export interface Frame { time: number; hash: string; raw?: string }
export interface CaretBox { x0: number; y0: number; x1: number; y1: number }

// Some text-input carets blink regardless of settings (RSCode's Search view input
// toggles a 1 px bar every 500 ms). Returns the changed box when two frames differ
// only by such a thin vertical bar; any other difference returns undefined.
export function caretChange(a: Buffer, b: Buffer, width = screen.width): CaretBox | undefined {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue
    const x = i % width, y = (i - x) / width
    if (x < x0) x0 = x
    if (x > x1) x1 = x
    if (y < y0) y0 = y
    if (y > y1) y1 = y
    if (x1 - x0 > 2 || y1 - y0 > 40) return undefined
  }
  return x1 >= 0 && y1 - y0 >= 6 ? { x0, y0, x1, y1 } : undefined
}

export function maskBoxes(pixels: Buffer, boxes: CaretBox[], width = screen.width): Buffer {
  if (!boxes.length) return pixels
  const masked = Buffer.from(pixels)
  for (const box of boxes) for (let y = box.y0; y <= box.y1; y++) masked.fill(0, y * width + box.x0, y * width + box.x1 + 1)
  return masked
}

const containsBox = (outer: CaretBox, inner: CaretBox) => outer.x0 <= inner.x0 && outer.y0 <= inner.y0 && outer.x1 >= inner.x1 && outer.y1 >= inner.y1
const sha1 = (pixels: Buffer) => createHash('sha1').update(pixels).digest('hex')
export interface FrameRun { hash: string; start: number; frames: Frame[] }

export function frameRuns(frames: Frame[]): FrameRun[] {
  const runs: FrameRun[] = []
  for (const frame of frames) {
    const last = runs.at(-1)
    if (last && last.hash === frame.hash) last.frames.push(frame)
    else runs.push({ hash: frame.hash, start: frame.time, frames: [frame] })
  }
  return runs
}

export const normalizeOcr = (text: string) => text.toLowerCase().replace(/\s+/g, '')

// Smallest edit distance between `needle` and any substring of `haystack`.
export function substringDistance(needle: string, haystack: string): number {
  let previous = new Array(haystack.length + 1).fill(0)
  for (let i = 1; i <= needle.length; i++) {
    const current = [i]
    for (let j = 1; j <= haystack.length; j++) current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (needle[i - 1] === haystack[j - 1] ? 0 : 1))
    previous = current
  }
  return Math.min(...previous)
}

// OCR can misread single glyphs (for example "Model" as "Mode1"), so both the
// query and the expected file header allow roughly one error per ten characters.
export const ocrMatches = (expected: string, text: string) => {
  const needle = normalizeOcr(expected)
  return substringDistance(needle, normalizeOcr(text)) <= Math.floor(needle.length / 10)
}

export function verifyOcr(text: string, query: string, expectedPath: string): { ok: boolean; resultText?: string } {
  const expectedName = expectedPath.split('/').at(-1)!
  if (!text.split('\n').some(line => ocrMatches(query, line))) return { ok: false }
  const line = text.split('\n').find(candidate => ocrMatches(expectedName, candidate))
  return line ? { ok: true, resultText: line.trim() } : { ok: false }
}

export const pgm = (pixels: Buffer, width = screen.width, height = screen.height) => Buffer.concat([Buffer.from(`P5\n${width} ${height}\n255\n`), pixels])

let ocrWorker: Promise<Tesseract.Worker> | undefined
const ocr = async (pixels: Buffer) => {
  ocrWorker ??= Tesseract.createWorker('eng', Tesseract.OEM.LSTM_ONLY, { langPath: require('@tesseract.js-data/eng').langPath, gzip: true, cacheMethod: 'none' })
  const { data } = await (await ocrWorker).recognize(pgm(pixels))
  return data.text
}
export async function closeOcr() {
  const worker = ocrWorker
  ocrWorker = undefined
  await (await worker)?.terminate()
}

// Frames are grouped by a canonical hash: the pixels with every learned blinking-caret
// box masked, so the caret phase never decides a screen state. A caret box is learned
// when consecutive frames differ only by a thin vertical bar (see caretChange).
class FrameRecorder {
  frames: Frame[] = []
  states = new Map<string, Buffer>()
  carets: CaretBox[] = []
  private raw = new Map<string, Buffer>()
  private canonical = new Map<string, string>()
  private previous: { raw: string; pixels: Buffer } | undefined
  private process: ChildProcess
  private pending: Buffer = Buffer.alloc(0)
  private error: Error | undefined
  constructor(display: string) {
    const size = screen.width * screen.height
    this.process = spawn('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'x11grab', '-draw_mouse', '0', '-framerate', String(frameRate), '-video_size', `${screen.width}x${screen.height}`, '-i', display, '-pix_fmt', 'gray', '-f', 'rawvideo', '-flush_packets', '1', '-'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    this.process.stderr!.on('data', data => { stderr += data })
    this.process.on('error', error => { this.error = error })
    this.process.on('exit', code => { if (code && !this.error) this.error = new Error(`ffmpeg x11grab exited ${code}: ${stderr.slice(-500)}`) })
    this.process.stdout!.on('data', (data: Buffer) => {
      const time = performance.now()
      this.pending = this.pending.length ? Buffer.concat([this.pending, data]) : data
      while (this.pending.length >= size) {
        const pixels = this.pending.subarray(0, size)
        this.pending = this.pending.subarray(size)
        const raw = sha1(pixels)
        let stored = this.raw.get(raw)
        if (!stored) {
          if (this.raw.size > 500) { this.error = new Error('Screen never settled: more than 500 distinct frames'); continue }
          stored = Buffer.from(pixels)
          this.raw.set(raw, stored)
        }
        if (this.previous && this.previous.raw !== raw) {
          const caret = caretChange(this.previous.pixels, stored)
          if (caret && !this.carets.some(box => containsBox(box, caret))) { this.carets.push(caret); this.rehash() }
        }
        this.frames.push({ time, hash: this.canonical.get(raw) ?? this.canonicalize(raw, stored), raw })
        this.previous = { raw, pixels: stored }
      }
    })
  }
  private canonicalize(raw: string, pixels: Buffer) {
    const hash = sha1(maskBoxes(pixels, this.carets))
    this.canonical.set(raw, hash)
    if (!this.states.has(hash)) this.states.set(hash, pixels)
    return hash
  }
  private rehash() {
    this.canonical.clear()
    this.states.clear()
    for (const [raw, pixels] of this.raw) this.canonicalize(raw, pixels)
    for (const frame of this.frames) frame.hash = this.canonical.get(frame.raw!)!
  }
  check() { if (this.error) throw this.error }
  async firstFrame(timeoutMs = 10000) {
    const deadline = performance.now() + timeoutMs
    while (!this.frames.length) {
      this.check()
      if (performance.now() > deadline) throw new Error('Screen recorder produced no frames')
      await delay(10)
    }
  }
  // Resolves when the newest frame state has lasted at least `stableMs`.
  async stable(stableMs: number, timeoutMs: number, since = 0) {
    const deadline = performance.now() + timeoutMs
    while (performance.now() < deadline) {
      this.check()
      const runs = frameRuns(this.frames.filter(frame => frame.time >= since))
      const last = runs.at(-1)
      if (last && last.frames.at(-1)!.time - last.start >= stableMs) return last
      await delay(20)
    }
    throw new Error(`Screen did not settle within ${timeoutMs} ms`)
  }
  async stop() {
    if (this.process.exitCode === null && this.process.signalCode === null) {
      const exited = new Promise(resolve => this.process.once('exit', resolve))
      this.process.kill('SIGTERM')
      await exited
    }
  }
}

async function startXvfb(): Promise<{ display: string; process: ChildProcess }> {
  const process = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', `${screen.width}x${screen.height}x24`, '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'], detached: true })
  let output = ''
  let stderr = ''
  process.stderr!.on('data', data => { stderr += data })
  const display = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Xvfb did not report a display: ${stderr.slice(-500)}`)), 10000)
    ;(process.stdio[3] as NodeJS.ReadableStream).on('data', data => {
      output += data
      const match = output.match(/^(\d+)\n/)
      if (match) { clearTimeout(timer); resolve(`:${match[1]}`) }
    })
    process.on('error', error => { clearTimeout(timer); reject(error) })
    process.on('exit', code => { clearTimeout(timer); reject(new Error(`Xvfb exited ${code}: ${stderr.slice(-500)}`)) })
  })
  return { display, process }
}

const killTree = async (pid: number) => {
  for (const stat of [...(await scanTree(pid)).values()].reverse()) {
    try { process.kill(stat.pid, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
}

async function treeTicks(pid: number) {
  return [...(await scanTree(pid)).values()].reduce((sum, stat) => sum + stat.ownTicks + stat.childTicks, 0)
}

// Startup readiness: the window is mapped and the worktree scan has gone quiet.
export async function waitForIdle(pid: number, timeoutMs: number, windowMs = 500, maxTicksPerWindow = 5, windows = 2, name = 'Editor') {
  const started = performance.now()
  let quiet = 0
  let previous = await treeTicks(pid)
  while (performance.now() - started < timeoutMs) {
    await delay(windowMs)
    const current = await treeTicks(pid)
    if (current === 0) throw new Error(`${name} exited while waiting for idle`)
    quiet = current - previous <= maxTicksPerWindow ? quiet + 1 : 0
    previous = current
    if (quiet >= windows) return performance.now() - started
  }
  throw new Error(`${name} did not become idle within ${timeoutMs} ms`)
}

// Concatenate every log file below a profile log path (a file or a directory tree).
async function readLogs(path: string): Promise<string> {
  const entries = await readdir(path, { withFileTypes: true, recursive: true }).catch(() => undefined)
  if (!entries) return readFile(path, 'utf8').catch(() => '')
  const files = entries.filter(entry => entry.isFile()).map(entry => `${entry.parentPath}/${entry.name}`).sort()
  return (await Promise.all(files.map(async file => `### ${file.slice(path.length + 1)}\n${await readFile(file, 'utf8').catch(() => '')}`))).join('\n')
}

export async function launchNative(editor: Editor, logPath: string, startupTimeout = 120000) {
  const profile = nativeProfiles[editor.id]
  if (!profile) throw new Error(`No native adapter for ${editor.id}`)
  const root = await mkdtemp(`${tmpdir()}/search-benchmark-${editor.id}-`)
  const env: NodeJS.ProcessEnv = { ...process.env, ZED_ALLOW_EMULATED_GPU: '1' }
  for (const name of ['CONFIG', 'DATA', 'CACHE', 'STATE']) {
    env[`XDG_${name}_HOME`] = `${root}/${name}`
    await mkdir(`${root}/${name}`)
  }
  if (profile.isolateHome) env.HOME = root
  await mkdir(dirname(`${root}/${profile.settingsPath}`), { recursive: true })
  await writeFile(`${root}/${profile.settingsPath}`, JSON.stringify(profile.settings, null, 2))
  const executable = resolve(`.tmp/apps/${editor.id}/${editor.binary}`)
  const workspace = resolve('.tmp/fixture')
  let xvfb: Awaited<ReturnType<typeof startXvfb>> | undefined
  let child: ChildProcess | undefined
  let output = ''
  const helpers = new Set<ChildProcess>()
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    process.off('SIGINT', interrupted)
    process.off('SIGTERM', interrupted)
    for (const helper of helpers) helper.kill('SIGKILL')
    if (child?.pid) {
      const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => child!.once('exit', () => resolve()))
      await killTree(child.pid)
      await exited
    }
    if (xvfb?.process.pid) { try { process.kill(-xvfb.process.pid, 'SIGKILL') } catch { /* Already stopped. */ } }
    const editorLog = await readLogs(`${root}/${profile.logPath}`)
    try { await writeFile(logPath, `${output}\n--- ${profile.logPath} ---\n${editorLog}`) } finally { await rm(root, { recursive: true, force: true }) }
  }
  const interrupted = () => { void close().finally(() => process.exit(130)) }
  process.once('SIGINT', interrupted)
  process.once('SIGTERM', interrupted)
  try {
    xvfb = await startXvfb()
    const display = xvfb.display
    env.DISPLAY = display
    const x = (command: string, args: string[]) => execFileAsync(command, args, { env: { ...process.env, DISPLAY: display }, timeout: 15000 })
    child = spawn(executable, profile.args(root, workspace), { env, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout!.on('data', data => { output += data })
    child.stderr!.on('data', data => { output += data })
    const pid = child.pid!
    const { stdout } = await x('xdotool', ['search', '--sync', '--onlyvisible', '--pid', String(pid)]).catch(error => { throw new Error(`${editor.name} window did not appear: ${String(error)}; ${output.slice(-1000)}`) })
    const windowId = stdout.trim().split('\n')[0]
    const readiness = await waitForIdle(pid, startupTimeout, 500, 5, 2, editor.name)
    await x('xdotool', ['windowfocus', '--sync', windowId])
    const key = async (...keys: string[]) => { await x('xdotool', ['key', '--clearmodifiers', ...keys]) }
    const setClipboard = async (text: string) => {
      // xclip keeps serving the selection until another owner replaces it.
      const xclip = spawn('xclip', ['-selection', 'clipboard', '-loops', '1'], { env: { ...process.env, DISPLAY: display }, stdio: ['pipe', 'ignore', 'ignore'] })
      helpers.add(xclip)
      xclip.on('exit', () => helpers.delete(xclip))
      xclip.stdin!.end(text)
      await delay(100)
    }
    const screenshot = async (path: string) => { await execFileAsync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-f', 'x11grab', '-draw_mouse', '0', '-video_size', `${screen.width}x${screen.height}`, '-i', display, '-frames:v', '1', path]) }
    const search = async (query: string, expectedPath: string, timeoutMs = 30000): Promise<SearchResultSample & { method: string; frames: number; ocrChecks: number; maskedCarets: CaretBox[]; timeline: { atMs: number; frames: number }[] }> => {
      if (child!.exitCode !== null) throw new Error(`${editor.name} exited before search`)
      const recorder = new FrameRecorder(display)
      try {
        await recorder.firstFrame()
        await key('ctrl+shift+f')
        await recorder.stable(300, 10000)
        await key('ctrl+a', 'BackSpace')
        await recorder.stable(500, 10000)
        await setClipboard(query)
        const inputAt = performance.now()
        await key('ctrl+v')
        const ocrCache = new Map<string, string>()
        const deadline = inputAt + timeoutMs
        while (performance.now() < deadline) {
          // Zed shows a busy icon beside the match count and RSCode a progress bar
          // until the search ends, so the boundary is the first state after input that stays unchanged
          // for a second and whose pixels show the query and expected file.
          // Latency is taken at that state's third frame, like the DOM adapters.
          const settled = await recorder.stable(1000, Math.max(1, deadline - performance.now()), inputAt)
          let text = ocrCache.get(settled.hash)
          if (text === undefined) { text = await ocr(recorder.states.get(settled.hash)!); ocrCache.set(settled.hash, text) }
          const verified = verifyOcr(text, query, expectedPath)
          if (verified.ok && settled.frames.length >= stableFrames) {
            const timeline = frameRuns(recorder.frames.filter(frame => frame.time > inputAt && frame.time <= settled.frames[stableFrames - 1].time)).slice(-100).map(item => ({ atMs: Math.round((item.start - inputAt) * 10) / 10, frames: item.frames.length }))
            return { query, milliseconds: settled.frames[stableFrames - 1].time - inputAt, resultText: verified.resultText!, rows: 0, method: 'x11-frames-ocr', frames: recorder.frames.length, ocrChecks: ocrCache.size, maskedCarets: recorder.carets, timeline }
          }
          if (settled.frames.at(-1)!.time - settled.start >= 3000) throw new Error(`Search completion timeout: settled screen does not show ${expectedPath}: ${JSON.stringify(text.slice(0, 1500))}`)
          await delay(200)
        }
        throw new Error(`Search completion timeout after ${timeoutMs} ms`)
      } finally { await recorder.stop() }
    }
    return { root, editorId: editor.id, pid, executable, display, readiness, search, screenshot, close }
  } catch (error) { await close(); throw error }
}
