import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { classifyProcess, measureProcessCpu, parseStat, selectTree, summarizeProcessCpu, type ProcessStat, type TrackedProcess } from '../src/processCpu.ts'
import { caretChange, frameRuns, maskBoxes, nativeArgs, nativeEditors, ocrMatches, pgm, rscodeSettings, substringDistance, verifyOcr } from '../src/zed.ts'
import { render, renderCpuBreakdown } from '../../report/src/render.ts'

const stat = (pid: number, ppid: number, comm: string, ownTicks: number, childTicks = 0, startTicks = pid): ProcessStat => ({ pid, ppid, comm, startTicks, ownTicks, childTicks })
const identity = (argv: string[], extra: Partial<{ comm: string; exe: string; runAsNode: boolean; isApplication: boolean }> = {}) => ({ comm: 'code', argv, exe: '/apps/code', runAsNode: false, isApplication: true, ...extra })

test('proc stat parsing handles command names with spaces and parentheses', () => {
  const fields = Array.from({ length: 50 }, (_, index) => index + 3)
  fields[4 - 3] = 7 // ppid
  fields[14 - 3] = 11; fields[15 - 3] = 4 // utime, stime
  fields[16 - 3] = 20; fields[17 - 3] = 5 // cutime, cstime
  fields[22 - 3] = 999 // start time
  const parsed = parseStat(`42 (Web Content (x)) S ${fields.slice(1).join(' ')}`)
  assert.deepEqual(parsed, { pid: 42, ppid: 7, comm: 'Web Content (x)', startTicks: 999, ownTicks: 15, childTicks: 25 })
  assert.throws(() => parseStat('garbage'), /Invalid/)
})

test('process tree selection includes only descendants of the editor', () => {
  const tree = selectTree([stat(1, 0, 'init', 0), stat(10, 1, 'code', 0), stat(11, 10, 'code', 0), stat(12, 11, 'rg', 0), stat(20, 1, 'other', 0)], 10)
  assert.deepEqual([...tree.values()].map(item => item.pid).sort(), [10, 11, 12])
  assert.equal(selectTree([stat(1, 0, 'init', 0)], 10).size, 0)
})

test('processes are classified into frontend, Node.js and native groups', () => {
  assert.deepEqual(classifyProcess(identity(['/apps/code --type=renderer --lang=en']), 'vscode'), { category: 'frontend', role: 'renderer' })
  assert.deepEqual(classifyProcess(identity(['/apps/code', '--type=utility', '--utility-sub-type=node.mojom.NodeService']), 'vscode'), { category: 'node', role: 'utility node' })
  assert.deepEqual(classifyProcess(identity(['/apps/code --type=utility --utility-sub-type=network.mojom.NetworkService']), 'vscode'), { category: 'chromium', role: 'utility network.mojom.NetworkService' })
  assert.deepEqual(classifyProcess(identity(['/apps/code --type=gpu-process']), 'vscode'), { category: 'chromium', role: 'gpu-process' })
  assert.deepEqual(classifyProcess(identity(['/apps/code', '/workspace']), 'vscode'), { category: 'main', role: 'electron main' })
  assert.deepEqual(classifyProcess(identity(['/apps/code', 'backend.js'], { runAsNode: true }), 'theia'), { category: 'node', role: 'node child' })
  assert.deepEqual(classifyProcess(identity(['/usr/bin/rg', '--json'], { comm: 'rg', exe: '/usr/bin/rg', isApplication: false }), 'lvce'), { category: 'native-search', role: 'ripgrep' })
  assert.deepEqual(classifyProcess(identity(['/apps/zed-editor', '/workspace'], { comm: 'zed-editor', exe: '/apps/zed-editor' }), 'zed'), { category: 'native-editor', role: 'zed' })
  assert.deepEqual(classifyProcess(identity(['git', 'status'], { comm: 'git', exe: '/usr/bin/git', isApplication: false }), 'zed'), { category: 'other', role: 'git' })
  assert.deepEqual(classifyProcess(identity(['/apps/rscode', '/workspace'], { comm: 'rscode', exe: '/apps/rscode' }), 'rscode'), { category: 'native-editor', role: 'rscode' })
  assert.deepEqual(classifyProcess(identity(['/apps/bun', 'bootstrap-exthost.js'], { comm: 'bun', exe: '/apps/bun', isApplication: false }), 'rscode'), { category: 'node', role: 'bun extension host' })
  assert.deepEqual(classifyProcess(identity(['/usr/bin/rg', '--json'], { comm: 'rg', exe: '/usr/bin/rg', isApplication: false }), 'rscode'), { category: 'native-search', role: 'ripgrep' })
})

test('RSCode launches natively with an isolated VS Code profile and no blinking editor cursor', () => {
  assert.deepEqual([...nativeEditors].sort(), ['rscode', 'zed'])
  const args = nativeArgs('rscode', '/tmp/root', '/workspace')
  assert.equal(args.at(-1), '/workspace')
  assert.equal(args[args.indexOf('--user-data-dir') + 1], '/tmp/root/profile')
  assert.equal(args[args.indexOf('--extensions-dir') + 1], '/tmp/root/extensions')
  assert(args.includes('--disable-extensions'))
  assert.equal(rscodeSettings['editor.cursorBlinking'], 'solid')
  assert.equal(rscodeSettings['git.enabled'], false)
  assert.deepEqual(nativeArgs('zed', '/tmp/root', '/workspace'), ['--user-data-dir', '/tmp/root/profile', '/workspace'])
})

test('CPU summary subtracts baselines and attributes reaped child time to exited child categories', () => {
  const tracked = (key: string, first: ProcessStat, last: ProcessStat, preexisting: boolean, argv: string[], extra = {}): TrackedProcess => ({ key, stat: first, last, preexisting, baseline: preexisting ? { ownTicks: first.ownTicks, childTicks: first.childTicks } : { ownTicks: 0, childTicks: 0 }, identity: identity(argv, extra) })
  const processes = [
    tracked('1', stat(1, 0, 'code', 100, 50), stat(1, 0, 'code', 110, 90), true, ['/apps/code']),
    tracked('2', stat(2, 1, 'code', 0), stat(2, 1, 'code', 30), true, ['/apps/code --type=renderer']),
    // ripgrep observed while running (25 ticks); the parent later reaps 35 ticks.
    tracked('3', stat(3, 1, 'rg', 5), stat(3, 1, 'rg', 25), false, ['rg', '--json'], { comm: 'rg', exe: '/usr/bin/rg', isApplication: false }),
    tracked('4', stat(4, 2, 'code', 0, 0), stat(4, 2, 'code', 5, 0), true, ['/apps/code --type=utility --utility-sub-type=node.mojom.NodeService']),
  ]
  const result = summarizeProcessCpu(processes, new Set(['1', '2', '4']), 'vscode', 1000, 10, 20, 100)
  assert.equal(result.categories.main, 100)
  assert.equal(result.categories.frontend, 300)
  assert.equal(result.categories.node, 50)
  assert.equal(result.categories['native-search'], 250 + 150)
  assert.deepEqual(result.reapedChildren, [{ parentPid: 1, parentRole: 'electron main', cpuMs: 150, category: 'native-search', childRoles: ['ripgrep'] }])
  assert.equal(result.totalMs, 100 + 300 + 50 + 400)
  // Reaped time without any observed exited child cannot be classified.
  const unobserved = summarizeProcessCpu([tracked('1', stat(1, 0, 'code', 0, 0), stat(1, 0, 'code', 0, 7), true, ['/apps/code'])], new Set(['1']), 'vscode', 1000, 10, 20, 100)
  assert.equal(unobserved.categories.unattributed, 70)
})

test('process CPU measurement includes a short-lived child process and waits for the tree to become quiet', { timeout: 30000 }, async () => {
  const busy = 'const end = Date.now() + 400; while (Date.now() < end) {}'
  const parent = spawn(process.execPath, ['-e', `process.stdin.once('data', () => { const child = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(busy)}]); child.on('exit', () => console.log('done')) })`], { stdio: ['pipe', 'pipe', 'inherit'] })
  try {
    await new Promise(resolve => setTimeout(resolve, 300))
    const { cpu } = await measureProcessCpu(parent.pid!, 'test', [], async () => {
      parent.stdin!.write('go\n')
      await once(parent.stdout!, 'data')
    }, { windowMs: 200, maxTicksPerWindow: 5, timeoutMs: 5000 })
    assert(cpu.categories.node >= 250, JSON.stringify(cpu))
    assert(cpu.processes.some(item => item.role === 'node child' && item.exited))
    assert(cpu.quietMs >= 200)
    assert.equal(cpu.protocol, 'proc-stat-tree-v1')
  } finally { parent.kill('SIGKILL') }
})

test('screen frame runs group consecutive identical frames', () => {
  const runs = frameRuns([{ time: 0, hash: 'a' }, { time: 16, hash: 'a' }, { time: 33, hash: 'b' }, { time: 50, hash: 'a' }])
  assert.deepEqual(runs.map(run => [run.hash, run.start, run.frames.length]), [['a', 0, 2], ['b', 33, 1], ['a', 50, 1]])
  assert.equal(pgm(Buffer.alloc(6), 3, 2).toString('latin1', 0, 11), 'P5\n3 2\n255\n')
})

test('a blinking input caret is detected and masked, other changes are not', () => {
  const width = 20, height = 50
  const base = Buffer.alloc(width * height, 10)
  const withCaret = Buffer.from(base)
  for (let y = 5; y <= 22; y++) withCaret[y * width + 7] = 200
  const box = caretChange(base, withCaret, width)
  assert.deepEqual(box, { x0: 7, y0: 5, x1: 7, y1: 22 })
  assert(maskBoxes(base, [box!], width).equals(maskBoxes(withCaret, [box!], width)))
  assert.equal(maskBoxes(base, [], width), base)
  // A wide change (new result rows), a tiny dot and a tall line are not carets.
  const wide = Buffer.from(base); wide.fill(200, 3 * width, 3 * width + 10)
  assert.equal(caretChange(base, wide, width), undefined)
  const dot = Buffer.from(base); dot[3 * width + 3] = 200
  assert.equal(caretChange(base, dot, width), undefined)
  const tall = Buffer.from(base); for (let y = 0; y < 45; y++) tall[y * width + 2] = 200
  assert.equal(caretChange(base, tall, width), undefined)
  assert.equal(caretChange(base, Buffer.from(base), width), undefined)
  // A caret plus any other change is a real screen change.
  const caretAndRow = Buffer.from(withCaret); caretAndRow[40 * width + 15] = 200
  assert.equal(caretChange(base, caretAndRow, width), undefined)
})

test('OCR verification tolerates single-glyph errors but requires the expected file header', () => {
  assert.equal(substringDistance('abc', 'xxabcxx'), 0)
  assert.equal(substringDistance('abc', 'xxabxx'), 1)
  assert(ocrMatches('export class QuickOpenModel', 'X | export class QuickOpentodel| Maw'))
  assert(!ocrMatches('quickOpenModel.ts', 'export class QuickOpenModel'))
  const query = 'export class QuickOpenModel'
  const expectedPath = 'src/vs/base/parts/quickopen/browser/quickOpenModel.ts'
  assert.deepEqual(verifyOcr(`X | ${query}|\nv  quickOpenModel.ts src/vs/base/parts/quickopen/browser/ Open File\n488 export class`, query, expectedPath), { ok: true, resultText: 'v  quickOpenModel.ts src/vs/base/parts/quickopen/browser/ Open File' })
  // The query alone (still searching) is not a result.
  assert.deepEqual(verifyOcr(`X | ${query}|\nSearching...`, query, expectedPath), { ok: false })
  assert.deepEqual(verifyOcr('v  quickOpenModel.ts src/vs/base/parts/quickopen/browser/', query, expectedPath), { ok: false })
})

test('report shows the CPU breakdown by group and marks modes an editor does not support', () => {
  const processCpu = (categories: Record<string, number>) => ({ totalMs: Object.values(categories).reduce((sum, value) => sum + value, 0), wallMs: 900, categories })
  const report = {
    created: 'today', repeats: 1, fixture: { commit: 'abc' },
    editors: [{ id: 'lvce', name: 'LVCE Editor', version: '1' }, { id: 'zed', name: 'Zed', version: 'v1' }],
    trials: [
      { editor: 'lvce', mode: 'cpu', status: 'passed', query: 'q', processCpu: processCpu({ 'native-search': 300, main: 20, node: 30, frontend: 50, chromium: 10 }) },
      { editor: 'zed', mode: 'cpu', status: 'passed', query: 'q', processCpu: processCpu({ 'native-editor': 700 }) },
      { editor: 'zed', mode: 'latency', status: 'passed', query: 'q', sample: { milliseconds: 1400 } },
    ],
  }
  const breakdown = renderCpuBreakdown(report)
  assert(breakdown.includes('Where does search CPU go?'))
  assert(breakdown.includes('<td>LVCE Editor</td><td>1</td><td>410</td><td>310</td><td>50</td><td>50</td>'))
  assert(breakdown.includes('<td>Zed</td><td>1</td><td>700</td><td>700</td><td>0</td><td>0</td>'))
  const html = render(report)
  assert(html.includes('Search CPU, all processes'))
  assert(html.includes('Not measured'))
  assert(html.includes('LVCE Editor × Zed'))
})
