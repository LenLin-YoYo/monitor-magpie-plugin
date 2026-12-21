// 采样循环核心：把每次采样的瞬时值变成速率，维护内存环形历史，做降采样。
// 纯逻辑 + 可注入的指标读取函数，方便单测。

import {
  computeProcessRates,
  readCpuPressure,
  readCpuStat,
  readDisk,
  readIo,
  readLoadAvg,
  readMemory,
  readNetwork,
  readPids,
  readProcesses,
  readSystemInfo,
  round,
  topProcesses,
} from "./metrics.mjs"
import { getServicesStatus } from "./services.mjs"

const HISTORY_RANGES = [
  { key: "5m", ms: 5 * 60 * 1000, bucketMs: 5000 },
  { key: "1h", ms: 60 * 60 * 1000, bucketMs: 30000 },
  { key: "6h", ms: 6 * 60 * 60 * 1000, bucketMs: 120000 },
  { key: "24h", ms: 24 * 60 * 60 * 1000, bucketMs: 600000 },
]

const SERVICES_INTERVAL_MS = 15000

function safe(fn, fallback) {
  try {
    return fn()
  } catch {
    return fallback
  }
}

function rate(delta, dtSec) {
  if (!(dtSec > 0)) return 0
  const d = Number(delta)
  if (!Number.isFinite(d) || d <= 0) return 0
  return d / dtSec
}

// 把一个时间窗口内的点按 bucketMs 分桶求平均。
// points: [{ ts, cpuPct, memPct, rxBps, txBps, diskPct, ioReadBps, ioWriteBps }]
export function downsample(points, now, windowMs, bucketMs) {
  const start = now - windowMs
  const buckets = new Map()
  for (const p of points) {
    if (p.ts < start || p.ts > now) continue
    const idx = Math.floor((p.ts - start) / bucketMs)
    let b = buckets.get(idx)
    if (!b) {
      b = { tsSum: 0, n: 0, cpu: 0, mem: 0, rx: 0, tx: 0, disk: 0, ior: 0, iow: 0 }
      buckets.set(idx, b)
    }
    b.tsSum += p.ts
    b.n += 1
    b.cpu += p.cpuPct
    b.mem += p.memPct
    b.rx += p.rxBps
    b.tx += p.txBps
    b.disk += p.diskPct
    b.ior += p.ioReadBps
    b.iow += p.ioWriteBps
  }
  const keys = [...buckets.keys()].sort((a, b) => a - b)
  return keys.map((k) => {
    const b = buckets.get(k)
    const n = b.n || 1
    // [tsSec, cpuPct, memPct, rxBps, txBps, diskPct, ioReadBps, ioWriteBps]
    return [
      Math.round(b.tsSum / n / 1000),
      round(b.cpu / n, 1),
      round(b.mem / n, 1),
      Math.round(b.rx / n),
      Math.round(b.tx / n),
      round(b.disk / n, 1),
      Math.round(b.ior / n),
      Math.round(b.iow / n),
    ]
  })
}

export function buildHistoryRanges(points, now, historyHours) {
  const maxMs = Math.max(1, historyHours) * 60 * 60 * 1000
  const ranges = {}
  for (const r of HISTORY_RANGES) {
    const windowMs = Math.min(r.ms, maxMs)
    // 历史时长比窗口短时，把桶宽缩到 windowMs/目标点数，避免图上一根柱子
    const target = 180
    const bucketMs = Math.max(1000, Math.min(r.bucketMs, Math.floor(windowMs / 30) || r.bucketMs))
    ranges[r.key] = {
      windowMs,
      bucketMs,
      points: downsample(points, now, windowMs, bucketMs),
    }
  }
  return ranges
}

export function makeWarnings(current, thresholds) {
  const out = []
  if (!current) return out
  const th = thresholds || {}
  if (th.cpuPct && current.cpu && current.cpu.pct >= th.cpuPct) {
    out.push({ level: "warn", key: "cpu", text: `CPU 使用率 ${current.cpu.pct}% ≥ ${th.cpuPct}%` })
  }
  if (th.memPct && current.mem && current.mem.pct >= th.memPct) {
    out.push({ level: "warn", key: "mem", text: `内存使用率 ${current.mem.pct}% ≥ ${th.memPct}%` })
  }
  if (th.diskPct) {
    for (const d of current.disk || []) {
      if (d.pct >= th.diskPct) {
        out.push({ level: "warn", key: `disk:${d.path}`, text: `磁盘 ${d.path} 使用率 ${d.pct}% ≥ ${th.diskPct}%` })
      }
    }
  }
  for (const s of current.services || []) {
    if (!s.active) out.push({ level: "error", key: `svc:${s.name}`, text: `服务 ${s.name} 未运行（${s.state}）` })
  }
  return out
}

export class Collector {
  constructor(cfg, deps = {}) {
    this.cfg = cfg
    this.deps = {
      readCpuStat,
      readCpuPressure,
      readMemory,
      readDisk,
      readNetwork,
      readIo,
      readLoadAvg,
      readPids,
      readProcesses,
      readSystemInfo,
      getServicesStatus,
      ...deps,
    }
    this.prev = null
    this.ring = []
    this.maxPoints = Math.max(60, Math.ceil((cfg.historyHours * 3600 * 1000) / cfg.sampleIntervalMs) + 60)
    this.host = null
    this.services = []
    this.lastServicesAt = 0
    this.lastError = ""
  }

  resetHistory() {
    this.ring = []
  }

  pushPoint(point) {
    this.ring.push(point)
    if (this.ring.length > this.maxPoints) this.ring.splice(0, this.ring.length - this.maxPoints)
  }

  async sample(now = Date.now()) {
    const cfg = this.cfg
    const deps = this.deps
    if (!this.host) {
      this.host = safe(() => deps.readSystemInfo(), {
        hostname: "",
        kernel: "",
        cores: 1,
        cpuModel: "",
        uptimeSec: 0,
        hostTotalMem: 0,
      })
    }

    const cpuStat = safe(() => deps.readCpuStat(cfg.cgroupRoot), {
      usageUsec: 0,
      userUsec: 0,
      systemUsec: 0,
      nrPeriods: 0,
      nrThrottled: 0,
      throttledUsec: 0,
      quotaCores: 0,
    })
    const cpuPressure = safe(() => deps.readCpuPressure(cfg.cgroupRoot), {
      some10: 0,
      some60: 0,
      some300: 0,
      full10: 0,
      full60: 0,
      full300: 0,
    })
    const mem = safe(() => deps.readMemory(cfg.cgroupRoot), {
      current: 0,
      max: 0,
      pct: 0,
      anon: 0,
      file: 0,
      kernel: 0,
      slab: 0,
      shmem: 0,
      swapCurrent: 0,
      swapMax: 0,
      swapPct: 0,
      events: { low: 0, high: 0, max: 0, oom: 0, oomKill: 0 },
    })
    const disk = safe(() => deps.readDisk(cfg.diskPaths), [])
    const net = safe(() => deps.readNetwork(cfg.networkInterface), {
      iface: cfg.networkInterface,
      found: false,
      rxBytes: 0,
      txBytes: 0,
      rxPackets: 0,
      txPackets: 0,
      rxErrs: 0,
      rxDrop: 0,
      txErrs: 0,
      txDrop: 0,
    })
    const io = safe(() => deps.readIo(cfg.cgroupRoot), { rbytes: 0, wbytes: 0, rios: 0, wios: 0, devices: 0 })
    const load = safe(() => deps.readLoadAvg(), { load1: 0, load5: 0, load15: 0, procsRunning: 0, procsTotal: 0 })
    const pids = safe(() => deps.readPids(cfg.cgroupRoot), { current: 0, max: 0 })

    const procList = safe(() => deps.readProcesses(), [])
    const prev = this.prev
    const dtSec = prev ? (now - prev.ts) / 1000 : 0

    let cpuPct = 0
    let rxBps = 0
    let txBps = 0
    let ioReadBps = 0
    let ioWriteBps = 0
    if (prev && dtSec > 0) {
      // usage_usec 差值（微秒）/ 墙钟（微秒） = 占满 1 核的比例；×100 得百分比。
      // 容器有 N 核配额时理论上可超过 100%，这里按配额上限封顶避免偶发尖刺。
      cpuPct = rate(Math.max(0, cpuStat.usageUsec - prev.cpuUsageUsec), dtSec * 1e6) * 100
      rxBps = rate(Math.max(0, net.rxBytes - prev.netRxBytes), dtSec)
      txBps = rate(Math.max(0, net.txBytes - prev.netTxBytes), dtSec)
      ioReadBps = rate(Math.max(0, io.rbytes - prev.ioRbytes), dtSec)
      ioWriteBps = rate(Math.max(0, io.wbytes - prev.ioWbytes), dtSec)
    }
    cpuPct = round(Math.min(cpuPct, 100 * Math.max(1, this.host.cores) * 8), 1)

    const procRows = computeProcessRates(prev ? prev.procs : [], procList, dtSec)
    const processes = topProcesses(procRows, cfg.topProcessCount)

    // 服务状态每 15 秒批量查一次
    if (now - this.lastServicesAt >= SERVICES_INTERVAL_MS || !this.services.length) {
      this.lastServicesAt = now
      const list = await deps.getServicesStatus(cfg.services)
      if (Array.isArray(list)) this.services = list
    }

    this.prev = {
      ts: now,
      cpuUsageUsec: cpuStat.usageUsec,
      netRxBytes: net.rxBytes,
      netTxBytes: net.txBytes,
      ioRbytes: io.rbytes,
      ioWbytes: io.wbytes,
      procs: procList,
    }

    const diskPct = disk.length ? disk[0].pct : 0
    if (dtSec > 0) {
      this.pushPoint({
        ts: now,
        cpuPct,
        memPct: mem.pct,
        rxBps: Math.round(rxBps),
        txBps: Math.round(txBps),
        diskPct,
        ioReadBps: Math.round(ioReadBps),
        ioWriteBps: Math.round(ioWriteBps),
      })
    }

    const current = {
      ts: now,
      cpu: {
        pct: cpuPct,
        cores: this.host.cores,
        quotaCores: cpuStat.quotaCores,
        userUsec: cpuStat.userUsec,
        systemUsec: cpuStat.systemUsec,
        nrPeriods: cpuStat.nrPeriods,
        nrThrottled: cpuStat.nrThrottled,
        throttledUsec: cpuStat.throttledUsec,
        pressure: cpuPressure,
      },
      mem,
      disk,
      net: {
        iface: net.iface,
        found: net.found,
        rxBps: Math.round(rxBps),
        txBps: Math.round(txBps),
        rxBytes: net.rxBytes,
        txBytes: net.txBytes,
        rxPackets: net.rxPackets,
        txPackets: net.txPackets,
        rxErrs: net.rxErrs,
        rxDrop: net.rxDrop,
        txErrs: net.txErrs,
        txDrop: net.txDrop,
      },
      io: {
        readBps: Math.round(ioReadBps),
        writeBps: Math.round(ioWriteBps),
        rbytes: io.rbytes,
        wbytes: io.wbytes,
        rios: io.rios,
        wios: io.wios,
        devices: io.devices,
      },
      load: {
        ...load,
        source: "proc/loadavg",
        note: "容器内可能是宿主机负载，仅供参考",
      },
      pids,
      processes,
      services: this.services,
    }

    return current
  }

  buildPayload(current, version) {
    const cfg = this.cfg
    return {
      updatedAt: new Date(current.ts).toISOString(),
      version,
      host: this.host,
      options: {
        sampleIntervalMs: cfg.sampleIntervalMs,
        historyHours: cfg.historyHours,
        diskPaths: [...cfg.diskPaths],
        networkInterface: cfg.networkInterface,
        services: [...cfg.services],
        showHostLoad: cfg.showHostLoad,
        topProcessCount: cfg.topProcessCount,
        thresholds: { ...cfg.thresholds },
        cgroupRoot: cfg.cgroupRoot,
      },
      current,
      history: {
        stepMs: cfg.sampleIntervalMs,
        storedPoints: this.ring.length,
        ranges: buildHistoryRanges(this.ring, current.ts, cfg.historyHours),
      },
      warnings: makeWarnings(current, cfg.thresholds),
      error: this.lastError || "",
    }
  }
}

export const _internal = { HISTORY_RANGES, SERVICES_INTERVAL_MS }
