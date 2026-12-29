# Antigravity Token Monitor

实时监控 **Google Antigravity** 单次调用、当前会话、今日、**本周配额重置周期**以及**按项目维度**的 Token 消耗与缓存命中率的 MCP App 插件。

## 核心特性

- **多维度实时统计**：支持查看「最近单次调用」「当前会话累计」「今日」「本周期（自定义 7 天重置周期）」「全部」多档汇总。
- **自定义周额度重置周期**：适配 Antigravity 个人账号独立的 7 天重置周期，在面板内即可随时设置重置星期与精确时间（`HH:MM`），自动计算当前周期起止时间与剩余倒计时，持久化保存至本地配置。
- **按项目监测与消耗分布**：
  - 顶部双下拉联动筛选（项目筛选 + 会话筛选）。
  - 独立「按项目消耗分布」排行面板，随时间范围自动切换，直观呈现各项目占比、会话数、调用步数、总 Token 与缓存命中率。
  - 支持点击项目行一键筛选，并支持原地自定义项目显示名称。
- **真实会话名称识别**：优先通过 Antigravity 本地 `ConversationService` 读取真实会话标题与项目归属，离线环境下自动优雅降级至本地日志解析。
- **可视化趋势与明细**：内置每步 Token 堆叠柱状图（缓存命中 / 新增输入 / 输出）叠加缓存命中率折线图，以及单次调用明细表与 5 秒自动刷新。

## 目录结构

```text
token-monitor/
├── plugin.json          # Antigravity 插件清单
├── mcp_config.json      # MCP Server 启动配置
├── assets/
│   └── logo.svg         # 插件图标
├── server/
│   └── index.mjs        # MCP Server（日志解析、周期统计、项目聚合、配置持久化）
└── ui/
    └── app.html         # MCP App 交互面板（单文件内嵌）
```

## 安装与使用

1. 将本仓库克隆到 Antigravity 插件目录：

```bash
# Windows
git clone https://github.com/Qrispoon/Antigravity-token-monitor.git "%USERPROFILE%\.gemini\config\plugins\token-monitor"

# macOS / Linux
git clone https://github.com/Qrispoon/Antigravity-token-monitor.git ~/.gemini/config/plugins/token-monitor
```

2. 在 Antigravity 中打开 **Plugins Manager**，启用 **Token 监控** 插件（如已启用可开关一次以重载）。
3. 在侧边栏或对话中调用 `Token 监控` 即可打开实时面板。

## 配置说明

插件配置保存在 `~/.gemini/antigravity/plugin_data/token-monitor/config.json`（无需手动编写，可直接在 UI 中修改）：

```json
{
  "weeklyReset": {
    "dayOfWeek": 6,
    "hour": 13,
    "minute": 0
  },
  "projectNames": {
    "<project-id>": "自定义项目名"
  }
}
```

- `dayOfWeek`：`0` = 周日，`1` = 周一，…，`6` = 周六。
- `hour` / `minute`：本地时区的重置时刻（24 小时制）。

## 运行要求

- Node.js 18+（使用原生 `fs` / `fetch`，无第三方运行时依赖）
- Google Antigravity
