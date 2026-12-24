# hermes-acctoken-usage

ACCTOKEN 中转站（acctoken.com）的额度与用量插件，给 [Hermes Agent](https://hermes-agent.nousresearch.com/docs) 用：

- **状态栏芯片（会话）**：`总量 3.7M · 本轮 3.6M · 上下文 11% · 缓存 98%`（整合自 [tokstat](https://github.com/heerey525/tokstat)，MIT）
- **状态栏芯片（账户）**：`ACCTOKEN ¥46.09 · 今日 ~¥0.97`，悬停看明细，点击进详情页
- **详情页**（`/acctoken-usage`）：余额卡、今日 / 近 7 天花费、当前会话 token、7 天柱状图、按模型占比
- **工具** `acctoken_usage`：问 Hermes「我 ACCTOKEN 余额还剩多少」直接查

## 仓库结构

```
plugin.yaml                # 插件清单（声明 acctoken_usage 工具）
__init__.py                # Hermes SDK 工具
dashboard/
  manifest.json            # 后端路由声明
  plugin_api.py            # GET /api/plugins/acctoken-usage/summary
desktop/
  plugin.js                # 桌面插件：会话 token 芯片 + 余额芯片 + 页面
```

## 安装

```bash
# 1. 后端 + 工具
mkdir -p ~/.hermes/plugins/acctoken-usage/dashboard
cp plugin.yaml __init__.py ~/.hermes/plugins/acctoken-usage/
cp dashboard/manifest.json dashboard/plugin_api.py ~/.hermes/plugins/acctoken-usage/dashboard/

# 2. 桌面端
mkdir -p ~/.hermes/desktop-plugins/acctoken-usage
cp desktop/plugin.js ~/.hermes/desktop-plugins/acctoken-usage/

# 3. 启用后端
hermes plugins enable acctoken-usage
```

然后在 Hermes 桌面按 `⌘K` → **Reload desktop plugins**。
如果之前装过 tokstat，建议卸载（`hermes plugins remove tokstat`）避免状态栏出现两份 token 统计。

API key 从 `HERMES_CUSTOM_ACCTOKEN_API_KEY` 读取（`~/.hermes/.env`）。

## 数据来源

- **可用额度 / 总额度 / 累计已用**：平台 API（精确，实时）
  - `GET /v1/dashboard/billing/subscription` → `hard_limit_usd`（总额度）
  - `GET /v1/dashboard/billing/usage` → `total_usage`（美分，累计已用）
  - 余额 = 总额度 − 已用（平台 ¥ 与 $ 1:1 计价）
- **今日 / 近 7 天花费**：后端每次刷新记录「累计已用」快照（`~/.hermes/plugin-data/acctoken-usage/snapshots.json`），
  用每日差分得到精确值。快照未覆盖全天时，用 Hermes `state.db` 的本地用量按平台价格估算（标注 `estimate`）。
- **按模型**：`state.db` 的 `session_model_usage` 按天/模型聚合，价格来自 `/api/pricing`（峰谷计价按调用时间近似）。
  只包含 Hermes 自己的调用，其他客户端不计入。
- **会话 token 统计**：监听 `session.usage` / `message.start` / `message.complete` 事件（来自 tokstat）。

## 使用

- 状态栏右侧芯片：左边是会话 token（总量 / 本轮 / 上下文 / 缓存），右边是 ACCTOKEN 余额；悬停看明细，点击余额芯片进 `/acctoken-usage` 详情页。
- 问 Hermes「我 ACCTOKEN 余额还剩多少」会调用 `acctoken_usage` 工具。
- 改后端代码后重载：`hermes plugins disable acctoken-usage && hermes plugins enable acctoken-usage`。

## 已知限制

- 平台 API 不支持按日期区间查询（`start_date`/`end_date` 被忽略），今日/近 7 天只能靠本地快照积累；
  刚装的第一天「今日」显示本地估算，快照覆盖全天（次日）起变为精确值。
- `urllib.urlopen` 在 Hermes 插件宿主里会被拦成 `Connection refused`，后端改用 `http.client` 直连。

## 致谢

会话 token 统计部分来自 [tokstat](https://github.com/heerey525/tokstat)（MIT License，© heerey525）。
