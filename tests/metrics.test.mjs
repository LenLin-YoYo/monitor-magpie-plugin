import test from "node:test"
import assert from "node:assert/strict"

import {
  computeProcessRates,
  parseNetDev,
  readKeyValues,
  redactCmdline,
  round,
  topProcesses,
} from "../src/metrics.mjs"

test("readKeyValues 解析 cgroup 键值", () => {
  const kv = readKeyValues("usage_usec 123\nuser_usec 100\nsystem_usec 23\n")
  assert.equal(kv.usage_usec, "123")
  assert.equal(kv.system_usec, "23")
})

test("parseNetDev 解析接口计数", () => {
  const text = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 100 2 0 0 0 0 0 0 100 2 0 0 0 0 0 0
  eth0: 938869195 733844 1 2 0 0 0 0 409456662 471217 3 4 0 0 0 0
`
  const rows = parseNetDev(text)
  assert.equal(rows.eth0.rxBytes, 938869195)
  assert.equal(rows.eth0.txBytes, 409456662)
  assert.equal(rows.eth0.rxErrs, 1)
  assert.equal(rows.eth0.txDrop, 4)
  assert.equal(rows.lo.rxPackets, 2)
  assert.equal(rows["Inter-|"], undefined)
})

test("computeProcessRates 按 tick 增量算 CPU%，识别 PID 复用", () => {
  const prev = [
    { pid: 10, comm: "a", cmdline: "a", utime: 100, stime: 50, starttime: 1000, rssBytes: 1000 },
    { pid: 11, comm: "b", cmdline: "b", utime: 0, stime: 0, starttime: 2000, rssBytes: 2000 },
  ]
  const cur = [
    { pid: 10, comm: "a", cmdline: "a", utime: 150, stime: 60, starttime: 1000, rssBytes: 1200 },
    { pid: 11, comm: "b", cmdline: "b", utime: 500, stime: 0, starttime: 9999, rssBytes: 2000 },
    { pid: 12, comm: "c", cmdline: "c", utime: 10, stime: 0, starttime: 3000, rssBytes: 3000 },
  ]
  const rows = computeProcessRates(prev, cur, 1)
  const a = rows.find((r) => r.pid === 10)
  assert.equal(a.cpuPct, 60) // (60 ticks / 100) / 1s * 100
  const b = rows.find((r) => r.pid === 11)
  assert.equal(b.cpuPct, 0) // starttime 变化视为新进程
  const c = rows.find((r) => r.pid === 12)
  assert.equal(c.cpuPct, 0)
})

test("topProcesses 分别按 CPU 与内存排序", () => {
  const rows = [
    { pid: 1, comm: "a", cpuPct: 1, rssBytes: 100 },
    { pid: 2, comm: "b", cpuPct: 50, rssBytes: 10 },
    { pid: 3, comm: "c", cpuPct: 2, rssBytes: 500 },
  ]
  const top = topProcesses(rows, 2)
  assert.equal(top.total, 3)
  assert.deepEqual(top.byCpu.map((r) => r.pid), [2, 3])
  assert.deepEqual(top.byMem.map((r) => r.pid), [3, 1])
})

test("round 保留位数", () => {
  assert.equal(round(1.2345, 1), 1.2)
  assert.equal(round(1.25, 1), 1.3)
})

test("redactCmdline 抹掉命令行凭据", () => {
  const out = redactCmdline("/usr/local/bin/cloudflared tunnel run --token eyJhIjoiZmNmZCI6Ii --protocol http2")
  assert.equal(out, "/usr/local/bin/cloudflared tunnel run --token *** --protocol http2")
  assert.equal(redactCmdline("app --password=abc --user=bob"), "app --password=*** --user=bob")
  assert.equal(redactCmdline("app token=xyz&x=1"), "app token=***&x=1")
  assert.equal(redactCmdline("/usr/bin/xray run -config /etc/xray.json"), "/usr/bin/xray run -config /etc/xray.json")
})
