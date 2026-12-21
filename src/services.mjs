// systemd 服务状态：一次 `systemctl show` 批量查询多个服务，避免逐个 fork。
// 只读，不改变任何服务状态。

import { execFile } from "node:child_process"

function runFile(file, args, { timeout = 8000, maxBuffer = 512 * 1024 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout, maxBuffer, encoding: "utf8" }, (err, stdout, stderr) => {
        const out = String(stdout ?? "")
        const errOut = String(stderr ?? "")
        if (!err) {
          resolve({ ok: true, stdout: out, stderr: errOut, error: "" })
          return
        }
        resolve({
          ok: false,
          stdout: out,
          stderr: errOut,
          error: String(errOut || out || err.message || "command failed").trim().slice(0, 400),
        })
      })
    } catch (e) {
      resolve({ ok: false, stdout: "", stderr: "", error: String((e && e.message) || e) })
    }
  })
}

export function parseSystemctlShow(text) {
  const rows = []
  let cur = {}
  const flush = () => {
    if (cur.Id) rows.push(cur)
    cur = {}
  }
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) {
      flush()
      continue
    }
    const i = trimmed.indexOf("=")
    if (i <= 0) continue
    cur[trimmed.slice(0, i)] = trimmed.slice(i + 1)
  }
  flush()
  return rows
}

function parseBytes(v) {
  if (v === undefined || v === null || v === "" || v === "[not set]") return 0
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

function parsePid(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

export async function getServicesStatus(names = []) {
  const list = Array.isArray(names) ? names.filter(Boolean) : []
  if (!list.length) return []
  const r = await runFile("systemctl", [
    "show",
    ...list,
    "--property=Id,ActiveState,SubState,MainPID,MemoryCurrent,MemoryPeak,CPUUsageNSec,UnitFileState,LoadState",
    "--no-pager",
  ])
  if (!r.ok) {
    return list.map((name) => ({
      name,
      active: false,
      state: "unknown",
      subState: "",
      pid: 0,
      memoryBytes: 0,
      memoryPeakBytes: 0,
      cpuSec: 0,
      enabled: "",
      error: r.error,
    }))
  }
  const parsed = new Map()
  for (const row of parseSystemctlShow(r.stdout)) {
    const id = String(row.Id || "")
    if (id) parsed.set(id, row)
  }
  return list.map((name) => {
    const row = parsed.get(name)
    if (!row) {
      return {
        name,
        active: false,
        state: "unknown",
        subState: "",
        pid: 0,
        memoryBytes: 0,
        memoryPeakBytes: 0,
        cpuSec: 0,
        enabled: "",
        error: "systemctl 未返回该服务",
      }
    }
    const pid = parsePid(row.MainPID)
    const state = row.ActiveState || "unknown"
    return {
      name,
      active: state === "active",
      state,
      subState: row.SubState || "",
      pid,
      memoryBytes: parseBytes(row.MemoryCurrent),
      memoryPeakBytes: parseBytes(row.MemoryPeak),
      cpuSec: Math.round(parseBytes(row.CPUUsageNSec) / 1e9),
      enabled: row.UnitFileState || "",
      error: "",
    }
  })
}
