// 性能监控页面（沙盒 iframe：没有 fetch / WebSocket，只能读自己的文件 + magpie bridge）。
//
// 状态：宿主把快照写到 page/state.js（window.__MONITOR_MAGPIE_PLUGIN_STATE__），
// 这里用 <script src="state.js?t=..."> 轮询读取。
// 设置：通过 magpie.options.get/set 读写本插件在 plugins.json 里的 options。

const $ = (id) => document.getElementById(id)
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])

const PAGE_DEFAULTS = {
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
  thresholds: { cpuPct: 90, memPct: 85, diskPct: 80 },
  cgroupRoot: "/sys/fs/cgroup",
}

let currentState = null
let optsDirty = false
let currentRange = "5m"
const chartModels = new Map()

// ---- 格式化 ----

function fmtBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(2)} MB`
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function fmtRate(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${Math.round(v)} B/s`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB/s`
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(2)} MB/s`
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB/s`
}

function fmtPct(v) {
  const n = Number(v)
  return Number.isFinite(n) ? `${n.toFixed(1)}%` : "—"
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d) return `${d}天 ${h}小时`
  if (h) return `${h}小时 ${m}分`
  if (m) return `${m}分 ${s % 60}秒`
  return `${s}秒`
}

function fmtClock(tsSec, withDate = false) {
  const d = new Date((Number(tsSec) || 0) * 1000)
  if (Number.isNaN(d.getTime())) return "—"
  const p = (x) => String(x).padStart(2, "0")
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  return withDate ? `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}` : hm
}

function fmtClockSec(tsSec) {
  const d = new Date((Number(tsSec) || 0) * 1000)
  if (Number.isNaN(d.getTime())) return "—"
  const p = (x) => String(x).padStart(2, "0")
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function fmtDateTime(iso) {
  if (!iso) return "—"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  const p = (x) => String(x).padStart(2, "0")
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function levelClass(pct, warn, crit) {
  if (pct >= crit) return "crit"
  if (pct >= warn) return "warn"
  return ""
}

// ---- 趋势图（纯 SVG） ----

const CHART_W = 640
const CHART_H = 150

function niceMax(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 1
  const exp = Math.floor(Math.log10(n))
  const base = 10 ** exp
  const f = n / base
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10
  return nice * base
}

function drawChart(id, points, series, opts) {
  const el = $(id)
  if (!el) return
  el.innerHTML = ""
  if (!Array.isArray(points) || points.length < 2) {
    el.innerHTML = '<div class="empty">暂无历史数据</div>'
    chartModels.delete(id)
    return
  }

  const W = Math.max(280, Math.floor(el.clientWidth || CHART_W))
  const H = CHART_H
  const PL = 46
  const PR = 10
  const PT = 10
  const PB = 18
  const pw = W - PL - PR
  const ph = H - PT - PB

  const tMin = points[0][0]
  const tMax = points[points.length - 1][0]
  const tSpan = Math.max(1, tMax - tMin)

  let maxVal = 0
  for (const p of points) {
    for (const s of series) {
      const v = Number(p[s.idx]) || 0
      if (v > maxVal) maxVal = v
    }
  }
  const yMax = opts.fixedMax || niceMax(maxVal * 1.15) || 1

  const x = (t) => PL + ((t - tMin) / tSpan) * pw
  const y = (v) => PT + ph - Math.min(1, Math.max(0, (Number(v) || 0) / yMax)) * ph

  const parts = []
  parts.push(
    `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" preserveAspectRatio="none" role="img" aria-label="${esc(opts.label || "")}">`
  )
  // 水平网格 + y 轴标签
  const steps = 4
  for (let i = 0; i <= steps; i++) {
    const val = (yMax / steps) * i
    const yy = y(val)
    parts.push(`<line x1="${PL}" y1="${yy.toFixed(1)}" x2="${W - PR}" y2="${yy.toFixed(1)}" stroke="var(--border)" stroke-width="1"/>`)
    parts.push(
      `<text x="${PL - 5}" y="${(yy + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--muted)">${esc(opts.fmtY(val))}</text>`
    )
  }
  // x 轴时间标签
  const xTicks = [0, 0.5, 1]
  for (const f of xTicks) {
    const t = tMin + tSpan * f
    const xx = x(t)
    const anchor = f === 0 ? "start" : f === 1 ? "end" : "middle"
    parts.push(
      `<text x="${xx.toFixed(1)}" y="${H - 4}" text-anchor="${anchor}" font-size="10" fill="var(--muted)">${esc(fmtClock(t, currentRange === "24h"))}</text>`
    )
  }
  // 折线
  for (const s of series) {
    const pts = points
      .map((p) => `${x(p[0]).toFixed(1)},${y(p[s.idx]).toFixed(1)}`)
      .join(" ")
    parts.push(
      `<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>`
    )
  }
  // 悬停参考线
  parts.push(`<line class="hover-line" x1="0" y1="${PT}" x2="0" y2="${PT + ph}" stroke="var(--muted)" stroke-width="1" stroke-dasharray="3 3" style="display:none"/>`)
  parts.push("</svg>")

  el.innerHTML = parts.join("") + '<div class="chart-tip"></div>'

  const legend = series
    .map((s) => `<span style="color:${s.color}">■</span> ${esc(s.name)}`)
    .join(" · ")
  const titleEl = el.parentElement && el.parentElement.querySelector(".chart-title")
  if (titleEl && opts.baseTitle) titleEl.innerHTML = `${esc(opts.baseTitle)} <span class="small muted">${legend}</span>`

  chartModels.set(id, {
    el,
    W,
    H,
    PL,
    PR,
    PT,
    PB,
    tMin,
    tMax,
    tSpan,
    yMax,
    x,
    y,
    points,
    series,
    opts,
  })
}

function bindChartHover(id) {
  const el = $(id)
  if (!el) return
  el.addEventListener("mousemove", (e) => {
    const m = chartModels.get(id)
    if (!m) return
    const rect = el.getBoundingClientRect()
    const sx = ((e.clientX - rect.left) / rect.width) * m.W
    if (sx < m.PL || sx > m.W - m.PR) {
      hideChartHover(m)
      return
    }
    const frac = (sx - m.PL) / (m.W - m.PL - m.PR)
    const t = m.tMin + m.tSpan * frac
    let best = 0
    let bestD = Infinity
    for (let i = 0; i < m.points.length; i++) {
      const d = Math.abs(m.points[i][0] - t)
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
    const p = m.points[best]
    const px = m.x(p[0])
    const line = el.querySelector(".hover-line")
    if (line) {
      line.setAttribute("x1", px.toFixed(1))
      line.setAttribute("x2", px.toFixed(1))
      line.style.display = ""
    }
    const tip = el.querySelector(".chart-tip")
    if (tip) {
      const lines = [`<b>${esc(fmtClockSec(p[0]))}</b>`]
      for (const s of m.series) {
        lines.push(`<span style="color:${s.color}">■</span> ${esc(s.name)}: ${esc(m.opts.fmtV(p[s.idx]))}`)
      }
      tip.innerHTML = lines.join("<br>")
      tip.style.display = "block"
      const tipW = tip.offsetWidth || 120
      const left = Math.min(Math.max(0, (px / m.W) * rect.width - tipW / 2), Math.max(0, rect.width - tipW))
      tip.style.left = `${left}px`
      tip.style.top = "6px"
    }
  })
  el.addEventListener("mouseleave", () => {
    const m = chartModels.get(id)
    if (m) hideChartHover(m)
  })
}

function hideChartHover(m) {
  const line = m.el.querySelector(".hover-line")
  if (line) line.style.display = "none"
  const tip = m.el.querySelector(".chart-tip")
  if (tip) tip.style.display = "none"
}

function renderCharts(state) {
  const history = state && state.history
  const range = (history && history.ranges && history.ranges[currentRange]) || null
  const points = (range && range.points) || []

  drawChart("chartCpu", points, [{ idx: 1, name: "CPU", color: "#0f766e" }], {
    baseTitle: "CPU 使用率 (%)",
    label: "CPU 使用率",
    fixedMax: 100,
    fmtY: (v) => `${Math.round(v)}%`,
    fmtV: (v) => fmtPct(v),
  })
  drawChart("chartMem", points, [{ idx: 2, name: "内存", color: "#2563eb" }], {
    baseTitle: "内存使用率 (%)",
    label: "内存使用率",
    fixedMax: 100,
    fmtY: (v) => `${Math.round(v)}%`,
    fmtV: (v) => fmtPct(v),
  })
  drawChart(
    "chartNet",
    points,
    [
      { idx: 3, name: "下行", color: "#16a34a" },
      { idx: 4, name: "上行", color: "#d97706" },
    ],
    {
      baseTitle: "网络速率",
      label: "网络速率",
      fmtY: (v) => fmtRate(v),
      fmtV: (v) => fmtRate(v),
    }
  )
  drawChart("chartDisk", points, [{ idx: 5, name: "磁盘", color: "#7c3aed" }], {
    baseTitle: "磁盘使用率 (%)",
    label: "磁盘使用率",
    fixedMax: 100,
    fmtY: (v) => `${Math.round(v)}%`,
    fmtV: (v) => fmtPct(v),
  })
  drawChart(
    "chartIo",
    points,
    [
      { idx: 6, name: "读", color: "#2563eb" },
      { idx: 7, name: "写", color: "#dc2626" },
    ],
    {
      baseTitle: "磁盘 I/O 速率",
      label: "磁盘 I/O 速率",
      fmtY: (v) => fmtRate(v),
      fmtV: (v) => fmtRate(v),
    }
  )

  if ($("historyMeta")) {
    const stored = history ? history.storedPoints : 0
    const step = history ? history.stepMs : 0
    $("historyMeta").textContent = range
      ? `当前范围：${currentRange} · 桶宽 ${Math.round(range.bucketMs / 1000)}s · 保留原始采样 ${stored} 个（每 ${Math.round(step / 1000)}s 一次）`
      : "暂无历史数据"
  }
}

// ---- 主渲染 ----

function render(state) {
  currentState = state
  const cur = state.current || {}
  const host = state.host || {}
  const opts = state.options || PAGE_DEFAULTS
  const th = opts.thresholds || PAGE_DEFAULTS.thresholds

  const badge = $("stateBadge")
  if (state.error) {
    badge.textContent = "异常"
    badge.className = "badge red"
  } else {
    badge.textContent = "运行中"
    badge.className = "badge green"
  }

  const subParts = []
  if (host.hostname) subParts.push(host.hostname)
  if (host.kernel) subParts.push(`内核 ${host.kernel}`)
  if (host.uptimeSec) subParts.push(`运行 ${fmtDuration(host.uptimeSec)}`)
  subParts.push(`采样 ${Math.round((opts.sampleIntervalMs || 0) / 1000)}s`)
  if (state.updatedAt) subParts.push(`更新 ${fmtDateTime(state.updatedAt)}`)
  $("subtitle").textContent = subParts.join(" · ")

  const errBox = $("errorBox")
  if (state.error) {
    errBox.textContent = state.error
    errBox.classList.remove("hidden")
  } else {
    errBox.classList.add("hidden")
  }

  renderWarnings(state.warnings || [])
  renderCards(cur, th, opts)
  renderCharts(state)
  renderProcesses(cur.processes)
  renderServices(cur.services)
  renderSystem(state, host, opts)

  if (!optsDirty) fillOptions(opts)
}

function renderWarnings(list) {
  const box = $("warnings")
  if (!list || !list.length) {
    box.innerHTML = ""
    return
  }
  box.innerHTML = list
    .map((w) => `<div class="warn-item ${w.level === "error" ? "error" : ""}">${esc(w.text)}</div>`)
    .join("")
}

function renderCards(cur, th, opts) {
  const cpu = cur.cpu || {}
  const mem = cur.mem || {}
  const disks = cur.disk || []
  const net = cur.net || {}
  const io = cur.io || {}
  const load = cur.load || {}
  const pids = cur.pids || {}

  // CPU
  const cpuPct = Number(cpu.pct) || 0
  $("cpuPct").textContent = fmtPct(cpuPct)
  setBar("cpuBar", cpuPct, levelClass(cpuPct, th.cpuPct - 10, th.cpuPct))
  $("cpuCores").textContent = cpu.quotaCores
    ? `${cpu.quotaCores} 核配额 / ${cpu.cores} 核`
    : `${cpu.cores || 1} 核`
  const p = cpu.pressure || {}
  const psiEl = $("cpuPsi")
  psiEl.textContent = `some ${Number(p.some10 || 0).toFixed(1)}%`
  psiEl.title = `some ${Number(p.some10 || 0).toFixed(1)}% / full ${Number(p.full10 || 0).toFixed(1)}%`
  $("cpuThrottle").textContent = `${cpu.nrThrottled || 0} 次 / ${((cpu.throttledUsec || 0) / 1e6).toFixed(1)}s`
  const loadRow = $("cpuLoad").parentElement
  if (opts.showHostLoad) {
    loadRow.style.display = ""
    const loadEl = $("cpuLoad")
    loadEl.textContent = `${Number(load.load1 || 0).toFixed(1)} / ${Number(load.load5 || 0).toFixed(1)} / ${Number(load.load15 || 0).toFixed(1)}`
    loadEl.title = "宿主 loadavg（1/5/15 分钟，仅供参考）"
  } else {
    loadRow.style.display = "none"
  }

  // 内存
  const memPct = Number(mem.pct) || 0
  $("memPct").textContent = fmtPct(memPct)
  setBar("memBar", memPct, levelClass(memPct, th.memPct - 10, th.memPct))
  $("memUsed").textContent = mem.max > 0 ? `${fmtBytes(mem.current)} / ${fmtBytes(mem.max)}` : fmtBytes(mem.current)
  $("memDetail").textContent = `${fmtBytes(mem.anon)} / ${fmtBytes(mem.file)}`
  $("memSwap").textContent = mem.swapMax > 0 ? `${fmtBytes(mem.swapCurrent)} / ${fmtBytes(mem.swapMax)}` : fmtBytes(mem.swapCurrent)
  const ev = mem.events || {}
  $("memOom").textContent = `oom ${ev.oom || 0} · kill ${ev.oomKill || 0}`

  // 磁盘（取使用率最高的路径）
  const disk = [...disks].sort((a, b) => (b.pct || 0) - (a.pct || 0))[0] || null
  const diskPct = disk ? Number(disk.pct) || 0 : 0
  $("diskPct").textContent = disk ? fmtPct(diskPct) : "—"
  setBar("diskBar", diskPct, levelClass(diskPct, th.diskPct - 10, th.diskPct))
  $("diskUsed").textContent = disk ? `${fmtBytes(disk.used)} / ${fmtBytes(disk.total)}` : "—"
  $("diskFree").textContent = disk ? fmtBytes(disk.free) : "—"
  $("ioRate").textContent = `读 ${fmtRate(io.readBps)} · 写 ${fmtRate(io.writeBps)}`
  $("diskPath").textContent = disk ? disk.path : "—"

  // 网络
  $("netIface").textContent = net.found ? net.iface : `${net.iface || "—"}（未找到）`
  $("netRx").textContent = fmtRate(net.rxBps)
  $("netTx").textContent = fmtRate(net.txBps)
  $("netTotals").textContent = `${fmtBytes(net.rxBytes)} / ${fmtBytes(net.txBytes)}`
  $("netErrs").textContent = `${(net.rxErrs || 0) + (net.txErrs || 0)} / ${(net.rxDrop || 0) + (net.txDrop || 0)}`
  $("pidsNow").textContent = pids.max > 0 ? `${pids.current} / ${pids.max}` : `${pids.current || 0}`
}

function setBar(id, pct, cls) {
  const el = $(id)
  if (!el) return
  const v = Math.max(0, Math.min(100, Number(pct) || 0))
  el.style.width = `${v}%`
  el.className = `meter-fill ${cls || ""}`.trim()
}

function renderProcesses(proc) {
  const p = proc || {}
  $("procMeta").textContent = p.total ? `共 ${p.total} 个进程` : "—"

  const rowHtml = (r, mode) => {
    const cmd = r.cmdline && r.cmdline !== r.comm ? `<div class="cmd">${esc(r.cmdline.slice(0, 80))}</div>` : ""
    const nameCell = `<div>${esc(r.comm || "—")}</div>${cmd}`
    if (mode === "cpu") {
      return `<tr><td>${r.pid}</td><td>${nameCell}</td><td class="num">${Number(r.cpuPct || 0).toFixed(1)}%</td><td class="num">${fmtBytes(r.rssBytes)}</td></tr>`
    }
    return `<tr><td>${r.pid}</td><td>${nameCell}</td><td class="num">${fmtBytes(r.rssBytes)}</td><td class="num">${Number(r.cpuPct || 0).toFixed(1)}%</td></tr>`
  }

  const cpuRows = (p.byCpu || []).map((r) => rowHtml(r, "cpu")).join("")
  const memRows = (p.byMem || []).map((r) => rowHtml(r, "mem")).join("")
  $("procCpuTable").querySelector("tbody").innerHTML = cpuRows || '<tr><td colspan="4" class="muted">—</td></tr>'
  $("procMemTable").querySelector("tbody").innerHTML = memRows || '<tr><td colspan="4" class="muted">—</td></tr>'
}

function renderServices(list) {
  const rows = (list || [])
    .map((s) => {
      const state = s.active ? "active" : s.state || "unknown"
      const cls = s.active ? "green" : state === "failed" ? "red" : "amber"
      const sub = s.subState ? ` / ${s.subState}` : ""
      return `<tr>
        <td class="svc-name">${esc(s.name)}</td>
        <td><span class="badge ${cls}">${esc(state)}${esc(sub)}</span></td>
        <td>${s.pid || "—"}</td>
        <td class="num">${s.memoryBytes ? fmtBytes(s.memoryBytes) : "—"}</td>
        <td class="num">${s.cpuSec ? `${s.cpuSec}s` : "—"}</td>
      </tr>`
    })
    .join("")
  $("svcTable").querySelector("tbody").innerHTML = rows || '<tr><td colspan="5" class="muted">—</td></tr>'
}

function renderSystem(state, host, opts) {
  const cells = [
    ["主机名", host.hostname || "—"],
    ["内核", host.kernel || "—"],
    ["CPU 型号", host.cpuModel || "—"],
    ["核数", `${host.cores || "—"}`],
    ["运行时长", fmtDuration(host.uptimeSec)],
    ["cgroup 根目录", opts.cgroupRoot || "—"],
    ["采样间隔", `${Math.round((opts.sampleIntervalMs || 0) / 1000)} 秒`],
    ["历史保留", `${opts.historyHours || 0} 小时`],
    ["已存采样点", state.history ? `${state.history.storedPoints} 个` : "—"],
    ["版本", state.version || "—"],
  ]
  $("sysGrid").innerHTML = cells
    .map(([k, v]) => `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`)
    .join("")
  $("heartbeat").textContent = state.updatedAt ? `最后更新：${fmtDateTime(state.updatedAt)}` : ""
}

// ---- 设置表单 ----

function fillOptions(o) {
  const cfg = { ...PAGE_DEFAULTS, ...(o || {}) }
  const th = { ...PAGE_DEFAULTS.thresholds, ...(cfg.thresholds || {}) }
  $("optSampleInterval").value = cfg.sampleIntervalMs
  $("optHistoryHours").value = cfg.historyHours
  $("optDiskPaths").value = (cfg.diskPaths || []).join(", ")
  $("optNetworkInterface").value = cfg.networkInterface || ""
  $("optServices").value = (cfg.services || []).join(", ")
  $("optTopProcessCount").value = cfg.topProcessCount
  $("optThCpu").value = th.cpuPct
  $("optThMem").value = th.memPct
  $("optThDisk").value = th.diskPct
  $("optCgroupRoot").value = cfg.cgroupRoot || "/sys/fs/cgroup"
  $("optShowHostLoad").checked = Boolean(cfg.showHostLoad)
  optsDirty = false
}

function splitList(v) {
  return String(v || "")
    .split(/[\s,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function collectOptions() {
  const sampleIntervalMs = Number($("optSampleInterval").value)
  const historyHours = Number($("optHistoryHours").value)
  const topProcessCount = Number($("optTopProcessCount").value)
  const thCpu = Number($("optThCpu").value)
  const thMem = Number($("optThMem").value)
  const thDisk = Number($("optThDisk").value)
  const diskPaths = splitList($("optDiskPaths").value)
  const services = splitList($("optServices").value).map((s) => (s.includes(".") ? s : `${s}.service`))
  const networkInterface = $("optNetworkInterface").value.trim()
  const cgroupRoot = $("optCgroupRoot").value.trim()

  if (!Number.isFinite(sampleIntervalMs) || sampleIntervalMs < 1000 || sampleIntervalMs > 60000) {
    return { error: "采样间隔需在 1000–60000 毫秒之间" }
  }
  if (!Number.isFinite(historyHours) || historyHours < 1 || historyHours > 168) {
    return { error: "历史保留需在 1–168 小时之间" }
  }
  if (!diskPaths.length || diskPaths.some((p) => !p.startsWith("/"))) {
    return { error: "磁盘路径需为逗号分隔的绝对路径（例如 /）" }
  }
  if (!Number.isFinite(topProcessCount) || topProcessCount < 3 || topProcessCount > 30) {
    return { error: "进程 Top 数量需在 3–30 之间" }
  }
  for (const [v, name] of [
    [thCpu, "CPU 告警阈值"],
    [thMem, "内存告警阈值"],
    [thDisk, "磁盘告警阈值"],
  ]) {
    if (!Number.isFinite(v) || v < 1 || v > 100) return { error: `${name}需在 1–100 之间` }
  }
  if (!cgroupRoot.startsWith("/")) return { error: "cgroup 根目录必须是绝对路径" }

  const next = {
    ...(currentState && currentState.options ? currentState.options : {}),
    sampleIntervalMs: Math.trunc(sampleIntervalMs),
    historyHours: Math.trunc(historyHours),
    diskPaths,
    networkInterface,
    services,
    showHostLoad: $("optShowHostLoad").checked,
    topProcessCount: Math.trunc(topProcessCount),
    thresholds: { cpuPct: Math.trunc(thCpu), memPct: Math.trunc(thMem), diskPct: Math.trunc(thDisk) },
    cgroupRoot,
  }
  return { value: next }
}

async function saveOptions(next, note) {
  const msg = $("optMsg")
  if (!window.magpie || typeof window.magpie.options?.set !== "function") {
    msg.textContent = "当前页面没有 magpie bridge，无法保存"
    return false
  }
  msg.textContent = "正在保存…"
  try {
    await window.magpie.options.set(next)
    optsDirty = false
    msg.textContent = note || "已保存，正在应用…"
    setTimeout(loadState, 800)
    setTimeout(loadState, 2200)
    return true
  } catch (e) {
    msg.textContent = `保存失败：${e?.message ?? e}`
    return false
  }
}

// ---- state.js 读取 ----

let stateSeq = 0
function loadState() {
  const s = document.createElement("script")
  s.src = `state.js?t=${Date.now()}-${stateSeq++}`
  s.onload = () => {
    if (window.__MONITOR_MAGPIE_PLUGIN_STATE__) render(window.__MONITOR_MAGPIE_PLUGIN_STATE__)
    s.remove()
  }
  s.onerror = () => s.remove()
  document.head.appendChild(s)
}

// ---- 事件绑定 ----

function bind() {
  const rangeBtns = $("rangeBtns")
  rangeBtns.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest("[data-range]") : null
    if (!btn) return
    currentRange = btn.getAttribute("data-range") || "5m"
    updateRangeButtons()
    if (currentState) renderCharts(currentState)
  })
  updateRangeButtons()

  for (const id of ["chartCpu", "chartMem", "chartNet", "chartDisk", "chartIo"]) {
    bindChartHover(id)
  }

  $("optionsForm").addEventListener("input", () => {
    optsDirty = true
    $("optMsg").textContent = "有未保存修改"
  })

  $("optionsForm").addEventListener("submit", async (e) => {
    e.preventDefault()
    const res = collectOptions()
    if (res.error) {
      $("optMsg").textContent = res.error
      return
    }
    await saveOptions(res.value)
  })

  $("resetOptsBtn").addEventListener("click", async () => {
    await saveOptions({ ...PAGE_DEFAULTS }, "已恢复默认设置，正在应用…")
  })

  let resizeTimer = null
  window.addEventListener("resize", () => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      if (currentState) renderCharts(currentState)
    }, 250)
  })
}

function updateRangeButtons() {
  for (const btn of $("rangeBtns").querySelectorAll("[data-range]")) {
    btn.classList.toggle("active", btn.getAttribute("data-range") === currentRange)
  }
}

// ---- 启动 ----

bind()
loadState()
setInterval(loadState, 2000)

if (window.magpie && window.magpie.ready) {
  Promise.resolve(window.magpie.ready).catch(() => {})
}
