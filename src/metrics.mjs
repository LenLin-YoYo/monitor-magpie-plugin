// 指标采集：以 cgroup v2 为主（容器自身视角），/proc 为辅。
//
// 说明：容器里的 /proc/loadavg 往往来自 lxcfs，反映的是宿主机负载，
// 不能当作本容器的 CPU 压力；因此 CPU 使用率以 cgroup cpu.stat 的
// usage_usec 增量 / 墙钟时间 计算，loadavg 只作为「宿主机负载（参考）」展示。
//
// 所有函数都不抛异常，失败返回空值或 error 字符串，避免拖崩插件宿主。

import { readFileSync, readdirSync, statfsSync } from "node:fs"
import os from "node:os"
import { join } from "node:path"

const CLK_TCK = 100

function readText(file, maxBytes = 256 * 1024) {
  try {
    return readFileSync(file, { encoding: "utf8" })
  } catch {
    return ""
  }
}

export function readKeyValues(text) {
  const out = {}
  for (const line of String(text || "").split("\n")) {
    const i = line.indexOf(" ")
    if (i <= 0) continue
    const k = line.slice(0, i).trim()
    const v = line.slice(i + 1).trim()
    if (!k) continue
    out[k] = v
  }
  return out
}

function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function round(v, digits = 1) {
  const p = 10 ** digits
  return Math.round((Number(v) || 0) * p) / p
}

// ---- CPU（cgroup v2） ----

export function readCpuStat(cgroupRoot) {
  const map = readKeyValues(readText(join(cgroupRoot, "cpu.stat")))
  const maxText = readText(join(cgroupRoot, "cpu.max")).trim()
  let quotaCores = 0
  if (maxText) {
    const parts = maxText.split(/\s+/)
    if (parts[0] && parts[0] !== "max" && parts[1]) {
      const q = num(parts[0], 0)
      const period = num(parts[1], 0)
      if (q > 0 && period > 0) quotaCores = q / period
    }
  }
  let usageUsec = num(map.usage_usec)
  let userUsec = num(map.user_usec)
  let systemUsec = num(map.system_usec)
  if (!usageUsec) {
    // 非 cgroup v2 环境兜底：用 /proc/stat 的总 CPU 时间近似
    const line = readText("/proc/stat").split("\n").find((l) => l.startsWith("cpu "))
    if (line) {
      const cols = line.trim().split(/\s+/).slice(1).map((x) => num(x))
      const idle = (cols[3] || 0) + (cols[4] || 0)
      const total = cols.reduce((a, b) => a + b, 0)
      userUsec = (cols[0] || 0) * 10000
      systemUsec = (cols[2] || 0) * 10000
      usageUsec = Math.max(0, total - idle) * 10000
    }
  }
  return {
    usageUsec,
    userUsec,
    systemUsec,
    nrPeriods: num(map.nr_periods),
    nrThrottled: num(map.nr_throttled),
    throttledUsec: num(map.throttled_usec),
    quotaCores,
  }
}

export function readCpuPressure(cgroupRoot) {
  const lines = readText(join(cgroupRoot, "cpu.pressure")).split("\n")
  const out = { some10: 0, some60: 0, some300: 0, full10: 0, full60: 0, full300: 0 }
  for (const line of lines) {
    const m = /^(some|full)\s+(.*)$/.exec(line.trim())
    if (!m) continue
    const kind = m[1]
    const kv = {}
    for (const part of m[2].split(/\s+/)) {
      const eq = part.indexOf("=")
      if (eq > 0) kv[part.slice(0, eq)] = num(part.slice(eq + 1))
    }
    out[`${kind}10`] = round(kv.avg10 ?? 0, 2)
    out[`${kind}60`] = round(kv.avg60 ?? 0, 2)
    out[`${kind}300`] = round(kv.avg300 ?? 0, 2)
  }
  return out
}

// ---- 内存（cgroup v2） ----

export function readMemory(cgroupRoot) {
  const curText = readText(join(cgroupRoot, "memory.current")).trim()
  const maxText = readText(join(cgroupRoot, "memory.max")).trim()
  const stat = readKeyValues(readText(join(cgroupRoot, "memory.stat")))
  const events = readKeyValues(readText(join(cgroupRoot, "memory.events")))
  const swapCur = readText(join(cgroupRoot, "memory.swap.current")).trim()
  const swapMaxText = readText(join(cgroupRoot, "memory.swap.max")).trim()

  const current = curText ? num(curText) : 0
  const max = maxText && maxText !== "max" ? num(maxText) : 0
  const swapCurrent = swapCur ? num(swapCur) : 0
  const swapMax = swapMaxText && swapMaxText !== "max" ? num(swapMaxText) : 0

  let anon = num(stat.anon)
  let file = num(stat.file)
  let kernel = num(stat.kernel)
  let slab = num(stat.slab)
  let shmem = num(stat.shmem)
  let inactiveFile = num(stat.inactive_file)
  let activeFile = num(stat.active_file)
  let used = current
  let total = max
  let swapUsed = swapCurrent
  let swapTotal = swapMax

  if (!current || !max) {
    // 非 cgroup v2 环境兜底：/proc/meminfo
    const mi = readMeminfo()
    total = total || mi.memTotal
    used = used || Math.max(0, mi.memTotal - mi.memAvailable)
    swapTotal = swapTotal || mi.swapTotal
    swapUsed = swapUsed || Math.max(0, mi.swapTotal - mi.swapFree)
    anon = anon || used
    file = file || mi.cached
    kernel = kernel || 0
    inactiveFile = inactiveFile || mi.inactiveFile
  }

  return {
    current: used,
    max: total,
    pct: total > 0 ? round((used / total) * 100, 1) : 0,
    anon,
    file,
    kernel,
    slab,
    shmem,
    inactiveFile,
    activeFile,
    swapCurrent: swapUsed,
    swapMax: swapTotal,
    swapPct: swapTotal > 0 ? round((swapUsed / swapTotal) * 100, 1) : 0,
    events: {
      low: num(events.low),
      high: num(events.high),
      max: num(events.max),
      oom: num(events.oom),
      oomKill: num(events.oom_kill),
    },
  }
}

export function readMeminfo() {
  const kv = {}
  for (const line of readText("/proc/meminfo").split("\n")) {
    const m = /^([A-Za-z_()]+):\s+(\d+)\s+kB/.exec(line)
    if (m) kv[m[1]] = num(m[2]) * 1024
  }
  return {
    memTotal: kv.MemTotal || 0,
    memAvailable: kv.MemAvailable || kv.MemFree || 0,
    swapTotal: kv.SwapTotal || 0,
    swapFree: kv.SwapFree || 0,
    cached: kv.Cached || 0,
    inactiveFile: (kv.Inactive || 0) * 0,
  }
}

// ---- 磁盘 ----

export function readDisk(paths = ["/"]) {
  const out = []
  for (const p of paths) {
    try {
      const st = statfsSync(p)
      const bsize = num(st.bsize)
      const total = num(st.blocks) * bsize
      const free = num(st.bavail) * bsize
      const used = Math.max(0, total - free)
      out.push({
        path: p,
        total,
        used,
        free,
        pct: total > 0 ? round((used / total) * 100, 1) : 0,
      })
    } catch (e) {
      out.push({
        path: p,
        total: 0,
        used: 0,
        free: 0,
        pct: 0,
        error: String((e && e.message) || e),
      })
    }
  }
  return out
}

// ---- 网络 ----

export function parseNetDev(text) {
  const rows = {}
  const lines = String(text || "").split("\n")
  for (const line of lines) {
    const i = line.indexOf(":")
    if (i <= 0) continue
    const name = line.slice(0, i).trim()
    if (!name || name === "Inter-|" || name.startsWith("face")) continue
    const cols = line.slice(i + 1).trim().split(/\s+/).map((x) => num(x))
    if (cols.length < 16) continue
    rows[name] = {
      rxBytes: cols[0],
      rxPackets: cols[1],
      rxErrs: cols[2],
      rxDrop: cols[3],
      txBytes: cols[8],
      txPackets: cols[9],
      txErrs: cols[10],
      txDrop: cols[11],
    }
  }
  return rows
}

export function readNetwork(iface) {
  const all = parseNetDev(readText("/proc/net/dev"))
  const row = all[iface]
  if (!row) {
    return {
      iface,
      found: false,
      rxBytes: 0,
      txBytes: 0,
      rxPackets: 0,
      txPackets: 0,
      rxErrs: 0,
      rxDrop: 0,
      txErrs: 0,
      txDrop: 0,
    }
  }
  return { iface, found: true, ...row }
}

// ---- IO（cgroup v2，多设备求和） ----

export function readIo(cgroupRoot) {
  const text = readText(join(cgroupRoot, "io.stat"))
  const out = { rbytes: 0, wbytes: 0, rios: 0, wios: 0, devices: 0 }
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 2) continue
    let any = false
    for (const part of parts.slice(1)) {
      const eq = part.indexOf("=")
      if (eq <= 0) continue
      const k = part.slice(0, eq)
      const v = num(part.slice(eq + 1))
      if (k === "rbytes") out.rbytes += v
      else if (k === "wbytes") out.wbytes += v
      else if (k === "rios") out.rios += v
      else if (k === "wios") out.wios += v
      else continue
      any = true
    }
    if (any) out.devices += 1
  }
  return out
}

// ---- 其它 ----

export function readLoadAvg() {
  const text = readText("/proc/loadavg").trim()
  const parts = text.split(/\s+/)
  return {
    load1: num(parts[0]),
    load5: num(parts[1]),
    load15: num(parts[2]),
    procsRunning: num(parts[3]?.split("/")[0]),
    procsTotal: num(parts[3]?.split("/")[1]),
  }
}

export function readPids(cgroupRoot) {
  const cur = readText(join(cgroupRoot, "pids.current")).trim()
  const max = readText(join(cgroupRoot, "pids.max")).trim()
  let current = cur ? num(cur) : 0
  if (!current) {
    try {
      current = readdirSync("/proc").filter((n) => /^\d+$/.test(n)).length
    } catch {}
  }
  return {
    current,
    max: max && max !== "max" ? num(max) : 0,
  }
}

export function readSystemInfo() {
  const cpuinfo = readText("/proc/cpuinfo")
  const m = /^model name\s*:\s*(.+)$/m.exec(cpuinfo)
  let uptimeSec = 0
  try {
    uptimeSec = Math.round(num(os.uptime()))
  } catch {}
  let hostTotalMem = 0
  const meminfo = readText("/proc/meminfo")
  const mm = /^MemTotal:\s+(\d+)\s+kB/m.exec(meminfo)
  if (mm) hostTotalMem = num(mm[1]) * 1024
  return {
    hostname: safeHostname(),
    kernel: safeRelease(),
    cores: Math.max(1, num(os.cpus()?.length, 1)),
    cpuModel: m ? m[1].trim() : "",
    uptimeSec,
    hostTotalMem,
  }
}

function safeHostname() {
  try {
    return os.hostname()
  } catch {
    return ""
  }
}

function safeRelease() {
  try {
    return os.release()
  } catch {
    return ""
  }
}

// ---- 进程 ----

function parseProcStat(text) {
  // /proc/[pid]/stat: comm 在括号里，可能含空格和括号，按最后一个 ')' 切分。
  const s = String(text || "")
  const open = s.indexOf("(")
  const close = s.lastIndexOf(")")
  if (open < 0 || close < open) return null
  const comm = s.slice(open + 1, close)
  const rest = s.slice(close + 2).trim().split(/\s+/)
  if (rest.length < 22) return null
  // rest[0] = state (field 3), 所以 field N 对应 rest[N-3]
  const utime = num(rest[11])
  const stime = num(rest[12])
  const starttime = num(rest[19])
  const rssPages = num(rest[21])
  return { comm, utime, stime, starttime, rssPages }
}

export function redactCmdline(text) {
  let s = String(text || "")
  // 抹掉命令行里的常见凭据：--token xxx / --token=xxx / token=xxx / password=xxx 等。
  s = s.replace(
    /(--?(?:token|password|passwd|secret|auth|apikey|api-key)(?:=|\s+))([^\s"']+)/gi,
    "$1***"
  )
  s = s.replace(/\b(token|password|passwd|secret|apikey|api_key|auth)(=)([^\s&"']+)/gi, "$1$2***")
  return s
}

export function readProcesses(procRoot = "/proc") {
  let entries = []
  try {
    entries = readdirSync(procRoot)
  } catch {
    return []
  }
  const pageSize = 4096
  const out = []
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    const stat = parseProcStat(readText(join(procRoot, name, "stat"), 4096))
    if (!stat) continue
    const cmdline = redactCmdline(readText(join(procRoot, name, "cmdline"), 4096).replace(/\0/g, " ").trim())
    out.push({
      pid,
      comm: stat.comm,
      cmdline: cmdline.slice(0, 160),
      utime: stat.utime,
      stime: stat.stime,
      starttime: stat.starttime,
      rssBytes: stat.rssPages * pageSize,
    })
  }
  return out
}

export function computeProcessRates(prevList, curList, dtSec) {
  const prev = new Map()
  for (const p of prevList || []) prev.set(p.pid, p)
  const dt = dtSec > 0 ? dtSec : 0
  const rows = []
  for (const p of curList || []) {
    const old = prev.get(p.pid)
    let cpuPct = 0
    if (old && old.starttime === p.starttime && dt > 0) {
      const ticks = Math.max(0, p.utime + p.stime - (old.utime + old.stime))
      cpuPct = (ticks / CLK_TCK / dt) * 100
    }
    rows.push({
      pid: p.pid,
      comm: p.comm,
      cmdline: p.cmdline,
      cpuPct: round(cpuPct, 1),
      rssBytes: p.rssBytes,
    })
  }
  return rows
}

export function topProcesses(rows, count = 8) {
  const byCpu = [...rows].sort((a, b) => b.cpuPct - a.cpuPct || b.rssBytes - a.rssBytes).slice(0, count)
  const byMem = [...rows].sort((a, b) => b.rssBytes - a.rssBytes || b.cpuPct - a.cpuPct).slice(0, count)
  return {
    total: rows.length,
    byCpu,
    byMem,
  }
}

export function round2(v) {
  return round(v, 2)
}

export { round }
