// 集成测试：用临时配置目录加载插件，验证能采样并写出 page/state.js。
import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const tmp = mkdtempSync(join(tmpdir(), "monitor-plugin-integration-"))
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

function writePlugins(extra = {}) {
  writeFileSync(
    join(tmp, "plugins.json"),
    JSON.stringify({
      plugins: [{ spec: "github:LenLin-YoYo/monitor-magpie-plugin", options: { ...opts, ...extra } }],
    })
  )
}

test("插件加载、采样并发布 state.js", async () => {
  try {
    writePlugins()
    const { default: plugin } = await import("../index.mjs")
    await plugin({ client: { app: { log: async () => {} } } }, opts)

    const stateFile = new URL("../page/state.js", import.meta.url)
    let state = null
    const deadline = Date.now() + 9000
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
    assert.ok(state, "应写出 state.js 并包含历史点")
    assert.ok(state.current.cpu)
    assert.ok(state.current.mem)
    assert.ok(Array.isArray(state.current.disk) && state.current.disk.length > 0)
    assert.ok(state.current.net)
    assert.ok(state.current.processes.total > 0)
    assert.ok(state.current.processes.byCpu.length > 0)
    assert.ok(state.current.processes.byMem.length > 0)
    assert.ok(state.history.ranges["5m"].points.length > 0)
    assert.ok(state.history.ranges["24h"])
    assert.equal(state.options.sampleIntervalMs, 1000)
  } finally {
    const rt = globalThis[Symbol.for("magpie.monitor-magpie-plugin.runtime")]
    if (rt && typeof rt.dispose === "function") rt.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})
