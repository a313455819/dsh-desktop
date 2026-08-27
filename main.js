const { app, BrowserWindow, dialog, shell } = require('electron')
const { spawn } = require('child_process')
const http = require('http')
const path = require('path')

// DSH 继续使用 WSL 中已有的用户数据、profile 和插件。
const DSH_URL = 'http://127.0.0.1:3080'
const WSL_DISTRO = process.env.DSH_WSL_DISTRO || 'Ubuntu-22.04'  // 发行版名可用环境变量 DSH_WSL_DISTRO 覆盖
const START_TIMEOUT_MS = 120000
const CLEANUP_TIMEOUT_MS = 10000
const POLL_INTERVAL_MS = 500
const PID_FILE = '/tmp/deepseek-harness-desktop.pid'
const PGID_FILE = '/tmp/deepseek-harness-desktop-pgids'
const LOG_FILE = '/tmp/deepseek-harness-desktop.log'
const CLEANUP_LOG_FILE = '/tmp/deepseek-harness-desktop-cleanup.log'

// 用独立会话运行 DSH，使 DSH、MCP 和 Node 子进程可以统一回收。
const START_COMMAND = `
set -e
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy
cd "$HOME"
NODE_DIR="$(ls -dt "$HOME"/.local/share/pi-node/node-v*-linux-x64/bin 2>/dev/null | head -1)"
if [ -x "$NODE_DIR/node" ]; then export PATH="$NODE_DIR:$PATH"; fi
DSH_BIN="$(ls -t "$HOME"/.npm/_npx/*/node_modules/.bin/dsh 2>/dev/null | head -1)"
if [ ! -x "$DSH_BIN" ]; then
  echo "ERROR: dsh binary not found in npx cache" >&2
  exit 1
fi
rm -f "${PID_FILE}"
export DSH_BIN
exec setsid bash -lc 'echo $$ > "${PID_FILE}"; exec "$DSH_BIN" web --no-open >> "${LOG_FILE}" 2>&1'
`.trim()

// 先优雅停止 3080 服务和整个进程树，等待 3 秒后再强制结束。
const STOP_COMMAND = `
set +e
PID_FILE="${PID_FILE}"
PGID_FILE="${PGID_FILE}"
rm -f "$PGID_FILE"
exec >> "${CLEANUP_LOG_FILE}" 2>&1
echo "[$(date '+%F %T')] cleanup started"

children_of() {
  ps -eo pid=,ppid= | awk -v parent="$1" '$2 == parent {print $1}'
}

port_pids() {
  fuser -n tcp 3080 2>/dev/null | awk '{ for (i = 1; i <= NF; i++) if ($i ~ /^[0-9]+$/) print $i }'
}

kill_tree() {
  local signal="$1"
  local parent="$2"
  local child
  for child in $(children_of "$parent"); do
    kill_tree "$signal" "$child"
  done
  kill -"$signal" "$parent" 2>/dev/null
}

kill_process_tree() {
  local parent="$1"
  local process_group
  [ -z "$parent" ] && return
  [ "$parent" = "$$" ] && return
  # 先记录进程组：杀掉主进程后 ps 就查不到 pgid，进程组会漏杀。
  process_group="$(ps -o pgid= -p "$parent" 2>/dev/null | tr -d ' ')"
  # 组长进程把 pgid 记进文件，KILL 兜底阶段即使主进程已死也能按组补杀
  if [ "$process_group" = "$parent" ] && [ "$process_group" != "" ]; then
    echo "$process_group" >> "$PGID_FILE"
  fi
  # 1) 子进程自叶子向根递归结束（kill_tree 内变量全部 local，递归不会覆盖父层 PID）
  kill_tree TERM "$parent"
  # 2) 主进程是进程组组长（setsid 启动的 dsh 满足 pgid == pid）时结束整个进程组，
  #    兜住主进程先死后重新挂到 init 的子进程
  if [ "$process_group" = "$parent" ] && [ "$process_group" != "" ]; then
    kill -TERM -- -"$process_group" 2>/dev/null
  fi
  # 3) 最后单独结束主进程兜底
  kill -TERM "$parent" 2>/dev/null
}

force_process_tree() {
  local parent="$1"
  local process_group
  [ -z "$parent" ] && return
  [ "$parent" = "$$" ] && return
  # 同 kill_process_tree：先取 pgid，再递归杀树、杀进程组、最后杀主进程
  process_group="$(ps -o pgid= -p "$parent" 2>/dev/null | tr -d ' ')"
  if [ "$process_group" = "$parent" ] && [ "$process_group" != "" ]; then
    echo "$process_group" >> "$PGID_FILE"
  fi
  kill_tree KILL "$parent"
  if [ "$process_group" = "$parent" ] && [ "$process_group" != "" ]; then
    kill -KILL -- -"$process_group" 2>/dev/null
  fi
  kill -KILL "$parent" 2>/dev/null
}

for pid in $(port_pids); do
  echo "TERM port pid=$pid"
  kill_process_tree "$pid"
done
if [ -s "$PID_FILE" ]; then
  echo "TERM pid file=$(cat "$PID_FILE")"
  kill_process_tree "$(cat "$PID_FILE")"
fi

sleep 3

for pid in $(port_pids); do
  echo "KILL port pid=$pid"
  force_process_tree "$pid"
done
if [ -s "$PID_FILE" ]; then
  echo "KILL pid file=$(cat "$PID_FILE")"
  force_process_tree "$(cat "$PID_FILE")"
fi
if [ -s "$PGID_FILE" ]; then
  while read -r pgid; do
    [ -z "$pgid" ] && continue
    echo "KILL group -$pgid"
    kill -KILL -- -"$pgid" 2>/dev/null
  done < "$PGID_FILE"
fi

rm -f "$PID_FILE" "$PGID_FILE"
echo "[$(date '+%F %T')] cleanup finished"
exit 0
`.trim()

let mainWindow
let backendProcess
let backendFailure
let isQuitting = false
let cleanupFinished = false
let cleanupPromise

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  // 第二个实例不能调用 app.quit，否则会触发全局 DSH 清理。
  app.exit(0)
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
}

function spawnWslBash(script, options = {}) {
  const command = process.platform === 'win32' ? 'wsl.exe' : 'bash'
  const args = process.platform === 'win32'
    ? ['-d', WSL_DISTRO, '-e', 'bash', '-lc', script]
    : ['-lc', script]
  return spawn(command, args, {
    windowsHide: true,
    ...options
  })
}

function checkServer() {
  return new Promise((resolve) => {
    const request = http.get(`${DSH_URL}/`, (response) => {
      response.resume()
      resolve(response.statusCode >= 200 && response.statusCode < 500)
    })
    request.setTimeout(1500, () => {
      request.destroy()
      resolve(false)
    })
    request.on('error', () => resolve(false))
  })
}

function startDshService() {
  backendFailure = undefined
  backendProcess = spawnWslBash(START_COMMAND, {
    stdio: ['ignore', 'ignore', 'pipe']
  })

  let errorText = ''
  backendProcess.stderr?.on('data', (chunk) => {
    errorText += chunk.toString()
  })
  backendProcess.once('error', (error) => {
    backendFailure = error
  })
  backendProcess.once('exit', (code, signal) => {
    if (!isQuitting && code !== 0) {
      backendFailure = new Error(
        errorText.trim() || `WSL 后台命令退出，代码 ${code ?? '未知'}，信号 ${signal ?? '未知'}`,
      )
    }
    backendProcess = undefined
  })
}

async function waitForServer() {
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (await checkServer()) return true
    if (backendFailure) throw backendFailure
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(`等待 ${DSH_URL} 超时，请检查 WSL 日志：${LOG_FILE}`)
}

function executeCleanupCommand() {
  return new Promise((resolve) => {
    const cleanupProcess = spawnWslBash(STOP_COMMAND, {
      stdio: 'ignore'
    })
    const timer = setTimeout(() => {
      if (!cleanupProcess.killed) cleanupProcess.kill()
      resolve()
    }, CLEANUP_TIMEOUT_MS)
    cleanupProcess.once('error', () => {
      clearTimeout(timer)
      resolve()
    })
    cleanupProcess.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function cleanupDshProcesses() {
  if (cleanupPromise) return cleanupPromise
  cleanupPromise = (async () => {
    await executeCleanupCommand()
    if (backendProcess && !backendProcess.killed) backendProcess.kill()
    backendProcess = undefined
  })()
  return cleanupPromise
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#111827',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  // 外部链接交给系统浏览器，应用页面继续留在桌面窗口中。
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(DSH_URL)) shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.on('closed', () => {
    mainWindow = undefined
  })
}

async function launch() {
  createWindow()
  await mainWindow.loadFile(path.join(__dirname, 'loading.html'))

  try {
    // 已有服务直接复用；关闭窗口时按桌面版约定统一回收 3080 相关进程。
    if (!(await checkServer())) startDshService()
    await waitForServer()
    if (mainWindow && !mainWindow.isDestroyed()) await mainWindow.loadURL(DSH_URL)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'DeepSeek Harness 启动失败',
      message,
      detail: `未修改现有配置和插件。后台日志：${LOG_FILE}`,
      buttons: ['打开日志目录', '退出']
    }).then(({ response }) => {
      if (response === 0) shell.openPath(`\\\\wsl$\\${WSL_DISTRO}\\tmp`)
    })
    app.quit()
  }
}

app.setAppUserModelId('ai.deepseek.harness.desktop')
if (hasSingleInstanceLock) app.whenReady().then(launch)

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => {
  if (cleanupFinished) return
  event.preventDefault()
  if (isQuitting) return
  isQuitting = true
  void cleanupDshProcesses().finally(() => {
    cleanupFinished = true
    app.exit(0)
  })
})
