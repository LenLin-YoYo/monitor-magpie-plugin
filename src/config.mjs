// 插件选项：默认值、校验与归一化。
// 面板通过 magpie.options.set() 写入 plugins.json；插件每秒读一次，变更后热生效。

export const DEFAULTS = {
  sampleIntervalMs: 5000,
  historyHours: 24,
  diskPaths: ["/"],
  networkInterface: "eth0",
  services: [
    "magpie.service",
    "xray.service",
    "cloudflared-magpie.service",
    "cftunnel.service",
    "tunnelurl.service",
    "ssh.service",
  ],
  showHostLoad: true,
  topProcessCount: 8,
  thresholds: {
    cpuPct: 90,
    memPct: 85,
    diskPct: 80,
  },
  cgroupRoot: "/sys/fs/cgroup",
}

const SERVICE_RE = /^[A-Za-z0-9_.@-]+\.service$/
const IFACE_RE = /^[A-Za-z0-9_.:-]{1,32}$/

function str(v) {
  return typeof v === "string" ? v.trim() : ""
}

function pick(raw, key, envKey, env) {
  const r = raw && typeof raw === "object" ? raw : {}
  if (Object.prototype.hasOwnProperty.call(r, key) && r[key] !== undefined && r[key] !== null) {
    return r[key]
  }
  const e = env && typeof env === "object" ? env[envKey] : undefined
  if (e !== undefined && e !== null && e !== "") return e
  return undefined
}

function boolValue(v, fallback) {
  if (typeof v === "boolean") return v
  const s = String(v ?? "").trim().toLowerCase()
  if (["1", "true", "yes", "on"].includes(s)) return true
  if (["0", "false", "no", "off"].includes(s)) return false
  return fallback
}

function clampInt(v, min, max, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function parseDiskPaths(v) {
  let list
  if (Array.isArray(v)) list = v
  else if (typeof v === "string" && v.trim()) list = v.split(/[\s,，;；]+/)
  else list = DEFAULTS.diskPaths
  const out = []
  for (const item of list) {
    const s = str(item)
    if (!s || !s.startsWith("/")) continue
    if (s.includes("\0")) continue
    if (!out.includes(s)) out.push(s)
    if (out.length >= 8) break
  }
  if (!out.length) throw new Error("diskPaths 至少需要一个绝对路径（例如 /）")
  return out
}

function parseServices(v) {
  let list
  if (Array.isArray(v)) list = v
  else if (typeof v === "string" && v.trim()) list = v.split(/[\s,，;；]+/)
  else list = DEFAULTS.services
  const out = []
  for (const item of list) {
    let s = str(item)
    if (!s) continue
    if (!s.includes(".")) s = `${s}.service`
    if (!SERVICE_RE.test(s)) throw new Error(`services 里有非法服务名：${s}`)
    if (!out.includes(s)) out.push(s)
    if (out.length >= 20) break
  }
  return out
}

export function normalizeConfig(raw, env = process.env) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}

  const sampleIntervalMs = clampInt(
    pick(r, "sampleIntervalMs", "MONITOR_SAMPLE_INTERVAL_MS", env),
    1000,
    60000,
    DEFAULTS.sampleIntervalMs
  )
  const historyHours = clampInt(
    pick(r, "historyHours", "MONITOR_HISTORY_HOURS", env),
    1,
    168,
    DEFAULTS.historyHours
  )

  const diskPaths = parseDiskPaths(pick(r, "diskPaths", "MONITOR_DISK_PATHS", env))

  let networkInterface = str(pick(r, "networkInterface", "MONITOR_NETWORK_INTERFACE", env))
  if (!networkInterface) networkInterface = DEFAULTS.networkInterface
  if (!IFACE_RE.test(networkInterface)) throw new Error(`networkInterface 非法：${networkInterface}`)

  const services = parseServices(pick(r, "services", "MONITOR_SERVICES", env))

  const showHostLoad = boolValue(pick(r, "showHostLoad", "MONITOR_SHOW_HOST_LOAD", env), DEFAULTS.showHostLoad)

  const topProcessCount = clampInt(
    pick(r, "topProcessCount", "MONITOR_TOP_PROCESS_COUNT", env),
    3,
    30,
    DEFAULTS.topProcessCount
  )

  const thRaw = pick(r, "thresholds", "MONITOR_THRESHOLDS", env)
  const th = thRaw && typeof thRaw === "object" && !Array.isArray(thRaw) ? thRaw : {}
  const thresholds = {
    cpuPct: clampInt(th.cpuPct, 1, 100, DEFAULTS.thresholds.cpuPct),
    memPct: clampInt(th.memPct, 1, 100, DEFAULTS.thresholds.memPct),
    diskPct: clampInt(th.diskPct, 1, 100, DEFAULTS.thresholds.diskPct),
  }

  let cgroupRoot = str(pick(r, "cgroupRoot", "MONITOR_CGROUP_ROOT", env))
  if (!cgroupRoot) cgroupRoot = DEFAULTS.cgroupRoot
  if (!cgroupRoot.startsWith("/")) throw new Error("cgroupRoot 必须是绝对路径")

  return {
    sampleIntervalMs,
    historyHours,
    diskPaths,
    networkInterface,
    services,
    showHostLoad,
    topProcessCount,
    thresholds,
    cgroupRoot,
  }
}

export function optionsForState(cfg) {
  return {
    sampleIntervalMs: cfg.sampleIntervalMs,
    historyHours: cfg.historyHours,
    diskPaths: [...cfg.diskPaths],
    networkInterface: cfg.networkInterface,
    services: [...cfg.services],
    showHostLoad: cfg.showHostLoad,
    topProcessCount: cfg.topProcessCount,
    thresholds: { ...cfg.thresholds },
    cgroupRoot: cfg.cgroupRoot,
  }
}
