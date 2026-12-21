// 模拟 magpie 插件宿主加载本插件：调用默认导出函数，等待状态写出，检查页面状态。
// 不依赖本机真的装了 systemd 服务，只验证插件能加载、能采样、能发布状态。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const tmp = mkdtempSync(join(tmpdir(), "monitor-magpie-check-"))
process.env.AG_CONFIG_DIR = tmp

const opts = {
  sampleIntervalMs: 1000,
  historyHours: 1,
  diskPaths: ["/"],
  networkInterface: "eth0",
  services: [],
  showHostLoad: true,
  topProcessCount: 5,
  thresholds: { cpuPct: 90, memPct: 85, diskPct: 80 },
  cgroupRoot: "/sys/fs/cgroup",
}
writeFileSync(
  join(tmp, "plugins.json"),
  JSON.stringify({
    plugins: [{ spec: "github:LenLin-YoYo/monitor-magpie-plugin", options: opts }],
  })
)

const logs = []
const input = {
  client: {
    app: {
      log: async ({ body }) => {
        logs.push(body)
      },
    },
  },
}

const { default: plugin } = await import("../index.mjs")
await plugin(input, opts)

const stateFile = new URL("../page/state.js", import.meta.url)
let state = null
const deadline = Date.now() + 8000
while (Date.now() < deadline) {
  if (existsSync(stateFile)) {
    const m = /= (\{.*\});?\s*$/s.exec(readFileSync(stateFile, "utf8").trim())
    if (m) {
      try {
        const s = JSON.parse(m[1])
        if (s && s.current && s.history && s.history.storedPoints >= 1) {
          state = s
          break
        }
      } catch {}
    }
  }
  await new Promise((r) => setTimeout(r, 200))
}

const ok = Boolean(
  state &&
    state.current &&
    state.current.cpu &&
    state.current.mem &&
    state.current.disk &&
    state.current.disk.length &&
    state.current.net &&
    state.current.processes &&
    state.current.processes.total > 0 &&
    state.current.processes.byCpu.length > 0 &&
    state.current.processes.byMem.length > 0 &&
    state.history &&
    state.history.ranges &&
    state.history.ranges["5m"] &&
    state.history.ranges["5m"].points.length > 0
)

console.log(
  JSON.stringify(
    {
      ok,
      logs: logs.map((l) => `${l.level}: ${l.message}`),
      state: state && {
        host: state.host,
        cpu: { pct: state.current.cpu.pct, cores: state.current.cpu.cores },
        mem: { current: state.current.mem.current, max: state.current.mem.max, pct: state.current.mem.pct },
        disk: state.current.disk,
        net: { iface: state.current.net.iface, rxBps: state.current.net.rxBps, txBps: state.current.net.txBps },
        processes: {
          total: state.current.processes.total,
          topCpu: state.current.processes.byCpu.slice(0, 3).map((p) => `${p.comm}(${p.pid}) ${p.cpuPct}%`),
          topMem: state.current.processes.byMem.slice(0, 3).map((p) => `${p.comm}(${p.pid}) ${p.rssBytes}`),
        },
        history: {
          stored: state.history.storedPoints,
          points5m: state.history.ranges["5m"].points.length,
        },
        warnings: state.warnings,
      },
    },
    null,
    2
  )
)

const rt = globalThis[Symbol.for("magpie.monitor-magpie-plugin.runtime")]
if (rt && typeof rt.dispose === "function") rt.dispose()
rmSync(tmp, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
