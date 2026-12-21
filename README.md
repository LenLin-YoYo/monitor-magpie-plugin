# monitor-magpie-plugin

只读的服务器性能监控看板，作为 **magpie 原生插件页** 运行。

- 挂在现有 magpie 面板侧栏，**不新增端口、不新增域名、不新增进程**。
- 不引入 npm 依赖、不建数据库、不调用外部服务。
- 采样数据保存在内存环形缓冲中，面板状态通过 `page/state.js` 原子写入。

## 功能

| 模块 | 内容 |
| --- | --- |
| CPU | 容器 cgroup `cpu.stat` 使用率、核数/配额、CPU PSI 压力、限流次数、宿主 loadavg（可隐藏） |
| 内存 | cgroup `memory.current` / `memory.max`、百分比、anon/file/kernel/slab、swap、OOM 事件 |
| 磁盘 | `statfs` 读取配置路径的总量/已用/剩余/百分比，cgroup `io.stat` 读写速率 |
| 网络 | `/proc/net/dev` 指定接口的实时上下行速率、累计字节、错误/丢包 |
| 进程 Top | 扫描 `/proc` 计算进程 CPU%（两次采样差值）与 RSS，分别输出 CPU 排行和内存排行 |
| 服务状态 | 每 15 秒一次 `systemctl show` 批量查询配置的服务，显示状态/PID/内存/CPU 时间 |
| 趋势图 | 纯 SVG 绘制 CPU、内存、网络、磁盘使用率、磁盘 I/O；支持 5m / 1h / 6h / 24h 切换和悬停数值 |
| 告警 | CPU / 内存 / 磁盘阈值高亮 + 未运行服务提示 |
| 设置 | 面板内修改采样间隔、历史时长、磁盘路径、网络接口、服务列表、Top 数量、阈值等 |

## 指标口径

**以 cgroup v2 为主，`/proc` 为辅**：

- CPU 使用率 = `cpu.stat` 的 `usage_usec` 增量 / 墙钟时间 × 100（100% = 占满 1 核；有配额时按配额展示）。
- 容器内 `/proc/loadavg` 可能来自 lxcfs，显示的是**宿主机负载**，因此单独标注「宿主负载（参考）」，不参与容器 CPU 压力判断。
- 内存以 `memory.current` / `memory.max` 为准；没有 cgroup v2 时回退 `/proc/meminfo`。
- 磁盘 I/O 对 `io.stat` 中所有设备求和；网络读取 `/proc/net/dev` 的指定接口。

## 安装

```bash
magpie plugin add github:LenLin-YoYo/monitor-magpie-plugin
```

然后在 magpie 面板侧栏打开「性能监控」。

更新插件（版本号不变时 `plugin add` 不会刷新）：

```bash
magpie plugin rm monitor-magpie-plugin
magpie plugin add github:LenLin-YoYo/monitor-magpie-plugin
```

## 选项

可在面板「采样设置」中修改，也可用命令行：

```bash
magpie plugin options monitor-magpie-plugin \
  '{"sampleIntervalMs":5000,"historyHours":24,"diskPaths":["/"],"networkInterface":"eth0","services":["magpie.service","xray.service","cloudflared-magpie.service","cftunnel.service","tunnelurl.service","ssh.service"],"showHostLoad":true,"topProcessCount":8,"thresholds":{"cpuPct":90,"memPct":85,"diskPct":80},"cgroupRoot":"/sys/fs/cgroup"}'
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `sampleIntervalMs` | `5000` | 采样间隔（1000–60000 毫秒） |
| `historyHours` | `24` | 历史保留时长（1–168 小时） |
| `diskPaths` | `["/"]` | 要监控的磁盘挂载路径（最多 8 个） |
| `networkInterface` | `"eth0"` | 要监控的网络接口 |
| `services` | 6 个默认服务 | 要查询的 systemd 服务列表（最多 20 个） |
| `showHostLoad` | `true` | 是否在 CPU 卡片显示宿主 loadavg（参考值） |
| `topProcessCount` | `8` | 进程 Top 排行数量（3–30） |
| `thresholds` | `{cpuPct:90,memPct:85,diskPct:80}` | 告警阈值（1–100） |
| `cgroupRoot` | `"/sys/fs/cgroup"` | cgroup v2 挂载根目录 |

环境变量兜底（选项未在 `plugins.json` 设置时生效）：
`MONITOR_SAMPLE_INTERVAL_MS`、`MONITOR_HISTORY_HOURS`、`MONITOR_DISK_PATHS`、`MONITOR_NETWORK_INTERFACE`、`MONITOR_SERVICES`、`MONITOR_SHOW_HOST_LOAD`、`MONITOR_TOP_PROCESS_COUNT`、`MONITOR_THRESHOLDS`、`MONITOR_CGROUP_ROOT`。

## 数据与刷新

- 采样循环在插件宿主进程内运行；每次采样原子写入 `page/state.js`。
- 页面每 2 秒通过 `<script src="state.js?t=...">` 轮询，不需要 fetch/WebSocket。
- 历史点格式：`[tsSec, cpuPct, memPct, rxBps, txBps, diskPct, ioReadBps, ioWriteBps]`。
- 写 `state.js` 前按范围降采样（5m / 1h / 6h / 24h），避免文件过大。

## 目录结构

```text
monitor-magpie-plugin/
├── package.json
├── index.mjs
├── src/
│   ├── config.mjs      # 选项默认值/校验
│   ├── metrics.mjs     # cgroup / proc / statfs 指标读取与解析
│   ├── services.mjs    # systemctl show 批量查询
│   ├── collector.mjs   # 采样循环核心、速率、环形历史、降采样、告警
│   └── store.mjs       # 配置目录解析、plugins.json 读取、state.js 原子写入
├── page/
│   ├── index.html
│   ├── app.js
│   ├── style.css
│   └── icon.svg
├── tests/
├── scripts/check.mjs
├── README.md
├── CHANGELOG.md
└── LICENSE
```

## 开发与测试

```bash
npm test          # node --test tests/*.test.mjs
npm run check     # 模拟宿主加载并检查 state.js
```

## 安全说明

- 插件只读：不启动/停止/重启任何服务，不修改系统配置。
- 不监听端口、不发起网络请求；除 `systemctl show` 外不执行外部命令。
- 页面显示的数据仅为本机性能指标和进程命令行（截断，并对 `--token` / `--password` / `secret` / `auth` 等参数值做脱敏），不包含凭据。
