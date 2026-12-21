# Changelog

## 0.1.4 — 2026-12-21

- 进一步压缩卡片文字：MB 保留 1 位小数，宿主 loadavg 用 `1/5/15` 紧凑格式，减少窄卡片折行。

## 0.1.3 — 2026-12-21

- 修正 `state.version` 仍写死为 0.1.0 的问题，与 package.json 同步。

## 0.1.2 — 2026-12-21

- 优化 CPU 卡片排版：PSI 只显示 some 10s（完整 some/full 放到 title），宿主 loadavg 缩短为 1 位小数，避免窄卡片折行。

## 0.1.1 — 2026-12-21

- 进程命令行脱敏：抹掉 `--token` / `--password` / `secret` / `auth` 等参数值，避免 `cloudflared --token` 之类的凭据出现在页面状态中。

## 0.1.0 — 2026-12-21

- 首个版本：只读服务器性能监控看板（magpie 原生插件页）。
- 指标：容器 cgroup v2 CPU / 内存 / IO / PSI / PIDs，`/proc/net/dev` 网络，`statfs` 磁盘，`/proc/loadavg` 宿主负载（标注参考）。
- 进程 Top 排行：扫描 `/proc` 计算进程 CPU% 与 RSS，输出 CPU 排行和内存排行。
- 服务状态：每 15 秒批量 `systemctl show`，显示 active/subState/PID/内存/CPU 时间。
- 历史：内存环形缓冲 + 5m/1h/6h/24h 降采样；`page/state.js` 原子写入，页面 `<script>` 轮询。
- 页面：纯 SVG 趋势图（CPU、内存、网络、磁盘使用率、磁盘 I/O），阈值告警，采样设置表单。
- 无 npm 依赖、不监听端口、不写数据库。
