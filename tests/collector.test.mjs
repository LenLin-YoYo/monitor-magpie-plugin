import test from "node:test"
import assert from "node:assert/strict"

import { Collector, buildHistoryRanges, downsample, makeWarnings } from "../src/collector.mjs"

function fakeCfg(over = {}) {
  return {
    sampleIntervalMs: 5000,
    historyHours: 24,
    diskPaths: ["/"],
    networkInterface: "eth0",
    services: ["magpie.service"],
    showHostLoad: true,
    topProcessCount: 8,
    thresholds: { cpuPct: 90, memPct: 85, diskPct: 80 },
    cgroupRoot: "/sys/fs/cgroup",
    ...over,
  }
}

function fakeDeps(seq) {
  let step = 0
  const cur = () => seq[Math.min(step, seq.length - 1)]
  const deps = {
    readCpuStat: () => cur().cpu,
    readCpuPressure: () => ({ some10: 1, some60: 2, some300: 3, full10: 0.5, full60: 0.5, full300: 0.5 }),
    readMemory: () => cur().mem,
    readDisk: () => [{ path: "/", total: 1000, used: 850, free: 150, pct: 85 }],
    readNetwork: () => cur().net,
    readIo: () => cur().io,
    readLoadAvg: () => ({ load1: 1.5, load5: 1.2, load15: 1, procsRunning: 1, procsTotal: 50 }),
    readPids: () => ({ current: 50, max: 128 }),
    readProcesses: () => cur().procs,
    readSystemInfo: () => ({ hostname: "h", kernel: "k", cores: 1, cpuModel: "m", uptimeSec: 100, hostTotalMem: 1000 }),
    getServicesStatus: async () => [{ name: "magpie.service", active: true, state: "active", subState: "running", pid: 1, memoryBytes: 10, memoryPeakBytes: 10, cpuSec: 1, enabled: "enabled", error: "" }],
  }
  Object.defineProperty(deps, "step", {
    get: () => step,
    set: (v) => {
      step = Number(v) || 0
    },
  })
  return deps
}

test("采样：第二次采样算出 CPU / 网络 / IO 速率，并写入历史", async () => {
  const seq = [
    {
      cpu: { usageUsec: 1_000_000, userUsec: 0, systemUsec: 0, nrPeriods: 0, nrThrottled: 0, throttledUsec: 0, quotaCores: 0 },
      mem: { current: 100, max: 1000, pct: 10, anon: 50, file: 20, kernel: 5, slab: 1, shmem: 0, swapCurrent: 0, swapMax: 0, swapPct: 0, events: { low: 0, high: 0, max: 0, oom: 0, oomKill: 0 } },
      net: { iface: "eth0", found: true, rxBytes: 1000, txBytes: 2000, rxPackets: 1, txPackets: 1, rxErrs: 0, rxDrop: 0, txErrs: 0, txDrop: 0 },
      io: { rbytes: 100, wbytes: 200, rios: 1, wios: 1, devices: 1 },
      procs: [{ pid: 10, comm: "p", cmdline: "p", utime: 100, stime: 0, starttime: 1, rssBytes: 1000 }],
    },
    {
      cpu: { usageUsec: 2_000_000, userUsec: 0, systemUsec: 0, nrPeriods: 0, nrThrottled: 0, throttledUsec: 0, quotaCores: 0 },
      mem: { current: 900, max: 1000, pct: 90, anon: 50, file: 20, kernel: 5, slab: 1, shmem: 0, swapCurrent: 0, swapMax: 0, swapPct: 0, events: { low: 0, high: 0, max: 0, oom: 0, oomKill: 0 } },
      net: { iface: "eth0", found: true, rxBytes: 11000, txBytes: 22000, rxPackets: 1, txPackets: 1, rxErrs: 0, rxDrop: 0, txErrs: 0, txDrop: 0 },
      io: { rbytes: 1100, wbytes: 2200, rios: 1, wios: 1, devices: 1 },
      procs: [{ pid: 10, comm: "p", cmdline: "p", utime: 600, stime: 0, starttime: 1, rssBytes: 1000 }],
    },
  ]
  const deps = fakeDeps(seq)
  const col = new Collector(fakeCfg(), deps)
  const t0 = 1_000_000
  const a = await col.sample(t0)
  assert.equal(a.cpu.pct, 0)
  assert.equal(col.ring.length, 0)
  deps.step = 1
  const b = await col.sample(t0 + 5000)
  assert.equal(b.cpu.pct, 20) // 1s CPU / 5s = 20%
  assert.equal(b.net.rxBps, 2000) // 10000 / 5
  assert.equal(b.net.txBps, 4000)
  assert.equal(b.io.readBps, 200)
  assert.equal(b.io.writeBps, 400)
  assert.equal(b.processes.byCpu[0].pid, 10)
  assert.equal(b.processes.byCpu[0].cpuPct, 100) // 5s CPU / 5s = 100%
  assert.equal(col.ring.length, 1)
  const payload = col.buildPayload(b, "0.1.0")
  assert.equal(payload.history.ranges["5m"].points.length, 1)
  assert.equal(payload.warnings.length, 2) // mem 90% + disk 85%
})

test("downsample 分桶平均", () => {
  const now = 100_000
  const points = [
    { ts: 90_000, cpuPct: 10, memPct: 20, rxBps: 100, txBps: 100, diskPct: 50, ioReadBps: 0, ioWriteBps: 0 },
    { ts: 92_000, cpuPct: 30, memPct: 40, rxBps: 300, txBps: 300, diskPct: 50, ioReadBps: 0, ioWriteBps: 0 },
    { ts: 99_000, cpuPct: 90, memPct: 80, rxBps: 900, txBps: 900, diskPct: 60, ioReadBps: 0, ioWriteBps: 0 },
  ]
  // 窗口 80_000–100_000；桶索引 floor((ts-80_000)/10_000)：
  // 90_000→1, 92_000→1, 99_000→1 全落在桶 1，所以只有一个桶
  const out = downsample(points, now, 20_000, 10_000)
  assert.equal(out.length, 1)
  assert.equal(out[0][1], 43.3) // (10 + 30 + 90) / 3
  assert.equal(out[0][5], 53.3)
  // 桶宽 5s：90_000/92_000 同桶，99_000 单独一桶
  const out2 = downsample(points, now, 20_000, 5_000)
  assert.equal(out2.length, 2)
  assert.equal(out2[0][1], 20)
  assert.equal(out2[1][1], 90)
  assert.equal(out2[1][5], 60)
})

test("buildHistoryRanges 输出 4 个范围", () => {
  const now = 10_000_000
  const points = []
  for (let t = now - 3 * 3600 * 1000; t <= now; t += 5000) {
    points.push({ ts: t, cpuPct: 5, memPct: 50, rxBps: 100, txBps: 200, diskPct: 60, ioReadBps: 10, ioWriteBps: 20 })
  }
  const ranges = buildHistoryRanges(points, now, 24)
  assert.deepEqual(Object.keys(ranges), ["5m", "1h", "6h", "24h"])
  assert.ok(ranges["5m"].points.length > 0)
  assert.ok(ranges["24h"].points.length > 0)
  assert.ok(ranges["24h"].points.length <= 200)
})

test("makeWarnings 阈值与未运行服务", () => {
  const cur = {
    cpu: { pct: 95 },
    mem: { pct: 50 },
    disk: [{ path: "/", pct: 85 }],
    services: [{ name: "xray.service", active: false, state: "failed" }],
  }
  const w = makeWarnings(cur, { cpuPct: 90, memPct: 85, diskPct: 80 })
  assert.equal(w.length, 3)
  assert.ok(w.some((x) => x.key === "cpu"))
  assert.ok(w.some((x) => x.key === "disk:/"))
  assert.ok(w.some((x) => x.key === "svc:xray.service" && x.level === "error"))
})
