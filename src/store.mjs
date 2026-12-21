// 文件系统辅助：定位 magpie 配置目录、读本插件 options、把状态原子写入 page/state.js。
// 页面在沙盒 iframe 里不能 fetch，只能靠 <script src="state.js"> 轮询读取。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const PLUGIN_DIR_NAME = "monitor-magpie-plugin"
export const PACKAGE_NAME = "monitor-magpie-plugin"
export const PAGE_STATE_KEY = "__MONITOR_MAGPIE_PLUGIN_STATE__"

export function isOurSpec(spec) {
  const s = String(spec ?? "").toLowerCase()
  return s.includes(PLUGIN_DIR_NAME) || s.includes(PACKAGE_NAME)
}

export function resolveCfgDir(env = process.env) {
  const explicit = typeof env.AG_CONFIG_DIR === "string" ? env.AG_CONFIG_DIR.trim() : ""
  if (explicit) return explicit
  const mg = typeof env.MAGPIE_CONFIG_DIR === "string" ? env.MAGPIE_CONFIG_DIR.trim() : ""
  if (mg) return mg
  const xdg = typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : ""
  if (xdg) return join(xdg, "magpie")
  return join(homedir(), ".config", "magpie")
}

function ensureDir(dir, mode) {
  try {
    mkdirSync(dir, { recursive: true, mode })
  } catch {}
}

function writeAtomic(file, text, mode) {
  ensureDir(dirname(file), mode === 0o600 ? 0o700 : undefined)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  writeFileSync(tmp, text, { encoding: "utf8", mode })
  try {
    if (mode) chmodSync(tmp, mode)
    renameSync(tmp, file)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw e
  }
}

// 读 plugins.json 里本插件条目的 options。
export function readPluginOptions(cfgDir) {
  try {
    const raw = JSON.parse(readFileSync(join(String(cfgDir), "plugins.json"), "utf8"))
    if (!raw || !Array.isArray(raw.plugins)) return null
    const mine = raw.plugins.find((x) => x && isOurSpec(x.spec))
    if (!mine) return null
    return mine.options && typeof mine.options === "object" && !Array.isArray(mine.options) ? mine.options : null
  } catch {
    return null
  }
}

// 把状态写成 page/state.js（原子写）。内容未变时跳过。写失败返回 false，不抛。
export function publishPageState(pluginDir, payload) {
  try {
    const file = join(pluginDir, "page", "state.js")
    const text = `window.${PAGE_STATE_KEY} = ${JSON.stringify(payload)};\n`
    const prev = existsSync(file) ? readFileSync(file, "utf8") : ""
    if (prev === text) return true
    writeAtomic(file, text)
    return true
  } catch {
    return false
  }
}

export function stateDirFor(cfgDir) {
  return join(String(cfgDir || ""), PLUGIN_DIR_NAME)
}

export function readJsonFile(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))
    return raw && typeof raw === "object" ? raw : null
  } catch {
    return null
  }
}

export function writeJsonFile(file, value) {
  try {
    writeAtomic(file, JSON.stringify(value) + "\n")
    return true
  } catch {
    return false
  }
}

export function readTextFile(file) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

export { writeAtomic }
