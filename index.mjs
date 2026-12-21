// monitor-magpie-plugin
//
// 只读服务器性能监控看板（原生 magpie 插件页）：
//   - 采样容器自身 cgroup v2 指标（CPU / 内存 / IO / PSI / PIDs）+ /proc（网络、负载）+ statfs（磁盘）
//   - 每 15 秒批量查询一次 systemd 服务状态
//   - 进程 Top 排行（CPU / 内存）
//   - 内存环形历史 + 面板按时间范围降采样，不写数据库、不新增端口
//   - 状态原子写入 page/state.js，页面用 <script src="state.js"> 轮询读取

import { dirname } from "node:path"
import { fileURLToPath } from "node:url"

import { Collector } from "./src/collector.mjs"
import { normalizeConfig, optionsForState } from "./src/config.mjs"
import { publishPageState, readPluginOptions, resolveCfgDir } from "./src/store.mjs"

const VERSION = "0.1.3"
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const RUNTIME_KEY = Symbol.for("magpie.monitor-magpie-plugin.runtime")
const OPTIONS_POLL_MS = 1000
const HEARTBEAT_MS = 5000

function makeLog(input) {
  return (level, message) => {
    try {
      const logFn = input && input.client && input.client.app && input.client.app.log
      if (typeof logFn === "function") {
        void logFn({
          body: { service: "monitor-magpie-plugin", level, message: String(message) },
        })
        return
      }
    } catch {}
    try {
      console.error(`[monitor-magpie-plugin] ${level}: ${message}`)
    } catch {}
  }
}

export default async function MonitorPlugin(input, options) {
  const log = makeLog(input)
  const cfgDir = resolveCfgDir()

  const prev = globalThis[RUNTIME_KEY]
  if (prev && typeof prev.dispose === "function") {
    try {
      prev.dispose()
    } catch {}
  }

  const rt = {
    cfgDir,
    log,
    opts: normalizeConfig({}),
    optsValid: true,
    lastCfgJson: "",
    collector: null,
    sampleTimer: null,
    optionsTimer: null,
    sampling: false,
    disposed: false,
    lastWrite: 0,
    lastStable: "",
    lastError: "",
    current: null,
  }
  globalThis[RUNTIME_KEY] = rt

  function publish(force = false) {
    try {
      if (!rt.current) return
      const payload = rt.collector.buildPayload(rt.current, VERSION)
      const stable = JSON.stringify({ ...payload, updatedAt: "" })
      const now = Date.now()
      if (!force && stable === rt.lastStable && now - rt.lastWrite < HEARTBEAT_MS) return
      if (publishPageState(PLUGIN_DIR, payload)) {
        rt.lastStable = stable
        rt.lastWrite = now
      }
    } catch (e) {
      rt.log("warn", `写入页面状态失败：${(e && e.message) || e}`)
    }
  }

  function applyOptions(raw) {
    const cfg = normalizeConfig(raw)
    const sameInterval = rt.opts.sampleIntervalMs === cfg.sampleIntervalMs
    const sameHistory = rt.opts.historyHours === cfg.historyHours
    rt.opts = cfg
    if (!rt.collector) {
      rt.collector = new Collector(cfg)
    } else {
      rt.collector.cfg = cfg
      if (!sameHistory) {
        rt.collector.maxPoints = Math.max(
          60,
          Math.ceil((cfg.historyHours * 3600 * 1000) / cfg.sampleIntervalMs) + 60
        )
        rt.collector.resetHistory()
      }
    }
    if (!sameInterval) setupSampleTimer()
  }

  async function sampleOnce() {
    if (rt.disposed || rt.sampling) return
    rt.sampling = true
    try {
      const current = await rt.collector.sample(Date.now())
      rt.current = current
      rt.collector.lastError = ""
      publish(false)
    } catch (e) {
      rt.lastError = `采样失败：${(e && e.message) || e}`
      rt.collector.lastError = rt.lastError
      rt.log("warn", rt.lastError)
    } finally {
      rt.sampling = false
    }
  }

  function setupSampleTimer() {
    if (rt.sampleTimer) {
      clearInterval(rt.sampleTimer)
      rt.sampleTimer = null
    }
    rt.sampleTimer = setInterval(() => {
      void sampleOnce()
    }, rt.opts.sampleIntervalMs)
    if (rt.sampleTimer.unref) rt.sampleTimer.unref()
  }

  function pollOptions() {
    if (rt.disposed) return
    try {
      const raw = readPluginOptions(rt.cfgDir)
      if (!raw) return
      const json = JSON.stringify(raw)
      if (json === rt.lastCfgJson) return
      rt.lastCfgJson = json
      try {
        applyOptions(raw)
        rt.optsValid = true
        if (rt.lastError.startsWith("插件选项无效")) rt.lastError = ""
      } catch (e) {
        rt.optsValid = false
        rt.lastError = `插件选项无效：${(e && e.message) || e}`
        rt.log("error", rt.lastError)
      }
    } catch {}
  }

  rt.dispose = () => {
    rt.disposed = true
    if (rt.sampleTimer) {
      clearInterval(rt.sampleTimer)
      rt.sampleTimer = null
    }
    if (rt.optionsTimer) {
      clearInterval(rt.optionsTimer)
      rt.optionsTimer = null
    }
  }

  const initialRaw =
    options && typeof options === "object" && !Array.isArray(options)
      ? options
      : readPluginOptions(cfgDir) || {}
  rt.lastCfgJson = JSON.stringify(initialRaw)
  try {
    applyOptions(initialRaw)
    rt.optsValid = true
  } catch (e) {
    rt.optsValid = false
    applyOptions({})
    rt.lastError = `插件选项无效：${(e && e.message) || e}`
    rt.log("error", rt.lastError)
  }

  // 首次采样同步跑一小步，让页面尽快有数据；不阻塞宿主加载超时（20s）。
  void sampleOnce()
  setupSampleTimer()

  rt.optionsTimer = setInterval(pollOptions, OPTIONS_POLL_MS)
  if (rt.optionsTimer.unref) rt.optionsTimer.unref()

  return {}
}

export const _internal = { VERSION, normalizeConfig, optionsForState }
