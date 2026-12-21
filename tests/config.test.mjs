import test from "node:test"
import assert from "node:assert/strict"

import { DEFAULTS, normalizeConfig, optionsForState } from "../src/config.mjs"

test("默认配置", () => {
  const cfg = normalizeConfig({}, {})
  assert.equal(cfg.sampleIntervalMs, 5000)
  assert.equal(cfg.historyHours, 24)
  assert.deepEqual(cfg.diskPaths, ["/"])
  assert.equal(cfg.networkInterface, "eth0")
  assert.equal(cfg.showHostLoad, true)
  assert.equal(cfg.topProcessCount, 8)
  assert.deepEqual(cfg.thresholds, { cpuPct: 90, memPct: 85, diskPct: 80 })
  assert.equal(cfg.cgroupRoot, "/sys/fs/cgroup")
  assert.ok(cfg.services.includes("magpie.service"))
  assert.ok(cfg.services.includes("xray.service"))
})

test("选项解析：数字夹取、列表、服务名补全", () => {
  const cfg = normalizeConfig(
    {
      sampleIntervalMs: 999999,
      historyHours: 0,
      diskPaths: "/, /var/log",
      networkInterface: "eth0",
      services: "magpie, xray.service",
      showHostLoad: false,
      topProcessCount: 100,
      thresholds: { cpuPct: 0, memPct: 200, diskPct: 75 },
      cgroupRoot: "/sys/fs/cgroup",
    },
    {}
  )
  assert.equal(cfg.sampleIntervalMs, 60000)
  assert.equal(cfg.historyHours, 1)
  assert.deepEqual(cfg.diskPaths, ["/", "/var/log"])
  assert.deepEqual(cfg.services, ["magpie.service", "xray.service"])
  assert.equal(cfg.showHostLoad, false)
  assert.equal(cfg.topProcessCount, 30)
  assert.deepEqual(cfg.thresholds, { cpuPct: 1, memPct: 100, diskPct: 75 })
})

test("环境变量兜底", () => {
  const cfg = normalizeConfig(
    {},
    {
      MONITOR_SAMPLE_INTERVAL_MS: "3000",
      MONITOR_HISTORY_HOURS: "6",
      MONITOR_DISK_PATHS: "/,/tmp",
      MONITOR_NETWORK_INTERFACE: "ens3",
      MONITOR_SERVICES: "a.service,b.service",
      MONITOR_TOP_PROCESS_COUNT: "5",
    }
  )
  assert.equal(cfg.sampleIntervalMs, 3000)
  assert.equal(cfg.historyHours, 6)
  assert.deepEqual(cfg.diskPaths, ["/", "/tmp"])
  assert.equal(cfg.networkInterface, "ens3")
  assert.deepEqual(cfg.services, ["a.service", "b.service"])
  assert.equal(cfg.topProcessCount, 5)
})

test("非法值抛错", () => {
  assert.throws(() => normalizeConfig({ diskPaths: ["relative/path"] }, {}), /diskPaths/)
  assert.throws(() => normalizeConfig({ services: ["bad name!"] }, {}), /services/)
  assert.throws(() => normalizeConfig({ networkInterface: "eth0;rm" }, {}), /networkInterface/)
  assert.throws(() => normalizeConfig({ cgroupRoot: "relative" }, {}), /cgroupRoot/)
})

test("optionsForState 输出副本", () => {
  const cfg = normalizeConfig({}, {})
  const o = optionsForState(cfg)
  o.diskPaths.push("/tmp")
  assert.deepEqual(cfg.diskPaths, ["/"])
  assert.equal(o.sampleIntervalMs, DEFAULTS.sampleIntervalMs)
})
