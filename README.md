# LVCE search benchmark

Compare text-search behavior in desktop LVCE Editor, VS Code, Cursor, Eclipse Theia, Zed, and RSCode. The benchmark measures query-to-visible-result latency, total search CPU split into native (for example ripgrep), Node.js and frontend processes, frontend/backend sampled JavaScript, Chromium style recalculation and paint duration, and Paint Profiler command instructions. Charts from `main` are published at https://levivilet.github.io/lvce-search-benchmark/.

## Run

Linux x64, Node 24.15+, Git, `tar`, `dpkg-deb`, `ripgrep` (`rg`), and Electron system libraries are required. Zed and RSCode additionally need `Xvfb`, `xdotool`, `xclip`, `ffmpeg`, and a Vulkan driver (Mesa lavapipe from `mesa-vulkan-drivers` works without a GPU). RSCode also needs WebKitGTK 4.1 (`libwebkit2gtk-4.1-0`) and one of its fallback UI fonts, for example `fonts-dejavu-core`. Editor binaries are pinned with SHA256 checksums in `config/editors.lock.json`. Theia's official Linux AppImage is extracted during setup, so FUSE is not required. The benchmark fixture is the VS Code source tree at tag 1.39.0, commit `9df03c6d6ce97c6645c5846f6dfa2a6a7d276515`. Setup downloads about 900 MB. No fixture dependencies are installed or executed.

```sh
npm ci
npm run setup
xvfb-run -a npm run benchmark -- --repeats 5
npm run report
# Serve site/ with any static HTTP server.
```

Use `--editor lvce`, `--editor vscode`, `--editor cursor`, `--editor theia`, `--editor zed`, or `--editor rscode`; use `--mode latency`, `--mode cpu`, `--mode profile`, `--mode render`, or `--mode paint` for focused diagnosis. Zed and RSCode support only `latency` and `cpu`. These options overwrite `results/results.json`. Raw JSON, Chromium `.cpuprofile` files, rendering traces, screenshots, and application logs are retained in `results/`; `site/raw/` publishes them alongside the charts.

## Protocol

Each trial launches the same source fixture in a fresh editor profile, with separate Chromium user data and XDG config/data/cache/state directories. Cursor starts its classic workspace window with onboarding disabled through its supported CLI flags and gets a temporary `HOME`; RSCode also gets a temporary `HOME` because it writes shared state below it; other editors keep the actual home directory. The editor process tree is stopped and its profile removed on completion, launch failure, timeout, or editor crash. Runs use Xvfb and do not control an existing desktop editor. Third-party extensions, updates, and telemetry are disabled where supported.

The fixed queries are `export class QuickOpenModel` and `export interface IEditorOptions`; each has a pinned expected source path. A trial opens the editor's workspace text-search UI, enters one query, and records the visible-result update. Completion requires the exact current query in the input, an expected fixture result whose highlight contains the query, no visible busy indicator, and stable result rows across animation frames. Stale results, missing expected paths, crashes, and timeouts fail the trial. This measures a query-qualified visible update, not exhaustive filesystem-search completion or physical display latency. Each measurement mode runs separately; CPU polling, profile, trace, and paint instrumentation do not affect the latency pass.

The comparison uses the same tracked source tree and literal queries with each editor’s default search options. Editor-native case handling, exclusions, and search algorithms remain in effect and can differ. Order alternates across repetitions. The operating-system cache is not flushed, so these are warm machine-cache measurements, not cold disk-cache results.

### Process CPU: native, Node.js, and frontend

The `cpu` pass runs after a warmup search for the other benchmark query, because repeating an identical query can be answered without searching again (Theia does not rerun ripgrep for it). Every 20 ms it reads Linux `/proc` user+system CPU for every process in the editor's process tree, from query input until the tree uses at most 50 ms of CPU in a 500 ms window (so ripgrep work that continues after the first visible result is included). A tree that does not become quiet within 20 seconds fails the trial. Processes are classified from their command line and environment:

- Native: ripgrep and other native child processes, native editors (Zed, RSCode), and Chromium GPU, network, storage, and zygote processes.
- Node.js: Electron main, Electron utility processes running Node.js (extension host, search process, shared process), and `ELECTRON_RUN_AS_NODE` or `node` child processes such as Theia's backend. RSCode's VS Code extension host runs on Bun and is counted here as well. Electron main also runs Chromium browser-process code on the same thread.
- Frontend: renderer processes, including the web workers they host.

Short-lived children are measured from their last observation plus the CPU their parent reaps after they exit; reaped time without an observed exited child is reported as unattributed. Kernel accounting has 10 ms resolution per process. The poller runs outside the measured tree but shares the machine. Raw per-process CPU, roles, and arguments are retained in `results.json`.

### Zed

Zed is a native GPUI application without a DOM or V8 inspector, so only latency and process CPU apply. Each trial starts a private Xvfb display (1280×800) and a fresh Zed profile (`--user-data-dir`) with telemetry, auto-update, AI features, language servers, and cursor blinking disabled, worktree trust granted, and the project panel closed. Startup is ready once the window is mapped and the process tree is idle. `xdotool` opens project search and pastes the query; Zed searches as you type by default. `ffmpeg` captures 60 fps grayscale frames, and the trial ends at the first post-input screen state that stays unchanged for one second and whose OCR text (tesseract.js with bundled English data) shows the query and the expected file header. Latency runs from just before the paste keystroke is dispatched to that state's third frame, matching the DOM adapters' two-extra-frames rule; frame timing has about 17 ms resolution. Zed shows a busy icon beside the match count until its search finishes, so the settled state corresponds to the DOM adapters' no-busy rule. Zed renders through Mesa lavapipe (software Vulkan), so its rendering CPU is part of its native process time; Electron editors run with GPU disabled.

### RSCode

[RSCode](https://github.com/rokartur/rscode) is a Rust/GPUI port of VS Code and uses the Zed adapter's private display, X11 input, frame capture and OCR verification. Each trial launches the release's native `rscode` binary with a fresh VS Code profile (`--user-data-dir`, `--extensions-dir`, `--disable-extensions`) and a temporary `HOME`; telemetry, updates, AI features, workspace trust prompts, extension recommendations and the built-in Git extension are disabled and `editor.cursorBlinking` is `solid`. `Ctrl+Shift+F` focuses the Search view, which searches as you type through ripgrep. Its Search view input caret blinks regardless of settings, so when consecutive frames differ only by a thin vertical bar (at most 3 px wide and 7–41 px tall) that box is masked from the frame state; any other pixel change still starts a new state. Masked boxes are recorded in each sample as `maskedCarets`.

### JavaScript profiles

Profiling runs separately with V8 sampling at 1 ms. After the warmup search, VS Code must expose its lazy TextMate worker before target membership is frozen. Cursor's profiled startup must expose its terminal host, and backend process membership must settle too. Missing readiness fails the trial. The measured search still rejects any process or target membership changes:

- Frontend includes discovered Chromium page, worker, iframe, and service-worker isolates, deduplicated by V8 isolate ID.
- Renderer JavaScript reports the identified top-level application page isolate. Workers and iframes are excluded from this submetric but included in the broader frontend total.
- Backend includes Electron main and every live utility created by `utilityProcess.fork`. Theia's forked backend process is instrumented too.
- Node worker threads, standalone child processes, native ripgrep, Chromium browser, GPU, and other native CPU time are not measured. These are sampled JavaScript estimates, not total search cost or instruction counts.

Missing profiles or changed target/process membership invalidate the trial; they never produce synthetic zeros. A valid profile with only idle samples can report zero JavaScript time. Raw profiles retain each process's identity, interval, and sample count.

### Paint measurements

The separate render pass traces Chromium `UpdateLayoutTree` durations for main-frame CSS style recalculation and main-frame `Paint` event durations. Event counts and duration totals are reported in milliseconds. Missing style or paint evidence fails the measurement. Tracing adds overhead. GPU is disabled, so results exclude GPU rasterization, compositing, and physical display latency.

The paint pass uses Chromium Paint Profiler to collect exact command method names from final content-layer snapshots after matching results are visible. Charts report the average, minimum, and maximum command counts and command types across available snapshots. This is a final snapshot, not cumulative paint work while results update. Missing methods in an available snapshot count as zero; unavailable snapshots and failed trials are excluded and raw evidence is retained.

## Validation and CI

```sh
npm run type-check
npm run lint
npx playwright install --with-deps chromium
npm test
```

Tests cover result completion, stale/incomplete searches, invalid profiles and traces, process CPU classification and reaped-child attribution, Zed/RSCode frame/OCR verification, blinking-caret masking, aggregation, paint instruction accounting, and failure reporting. Every pull request must pass `Check` and `Desktop search benchmark (six editors)`, which runs real desktop latency, process CPU, profiling, rendering, and paint trials for all six editors and both queries (Zed and RSCode: latency and process CPU). Main runs five repetitions, publishes raw results, builds the report, and deploys Pages only after successful benchmarking.
