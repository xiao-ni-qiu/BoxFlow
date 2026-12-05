# 安全策略

## 支持范围

| 版本 | 是否接收安全更新 |
| --- | --- |
| 1.4.x（当前 1.4.5） | 是 |
| 更早版本 | 否，请先升级 |

1.4.3 是功能定稿版，后续版本只做缺陷修复与依赖升级（当前 1.4.5），都会落在这条支持线上。

## 报告漏洞

**请不要开公开 Issue。** 请任选一种方式：

1. GitHub 私密报告：[Security → Report a vulnerability](https://github.com/xiao-ni-qiu/BoxFlow/security/advisories/new)（推荐，支持加密与协作修复）
2. 私信维护者 [@xiao-ni-qiu](https://github.com/xiao-ni-qiu)

报告里请尽量包含：影响版本、复现步骤、影响面（能否读取/篡改数据、是否需要本地访问），以及你认为可行的修复方向。收到后会在 7 天内确认，修复发布后会在 Release Notes 中致谢（除非你希望匿名）。

## 已知安全设计

BoxFlow 是本地单机应用，没有账号体系与自建云服务，攻击面主要集中在这几处，设计上已做如下约束：

| 面 | 措施 |
| --- | --- |
| MCP HTTP 服务 | 仅绑定 `127.0.0.1`，不监听局域网；每个请求校验随机生成的 Bearer 令牌；令牌存于 `%APPDATA%\boxflow\mcp-connection.json`，可在设置页一键重置 |
| stdio 桥 | 只读取本机发现文件拿端口与令牌，不开放新入口；进程由客户端自行拉起，不常驻 |
| 渲染进程 | 开启 `contextIsolation`，关闭 `nodeIntegration`；只能调用 preload 白名单里的 IPC 通道；禁用 `will-navigate` 与新窗口 |
| 数据库与文件 | 仅主进程可访问；IPC 与 MCP 的入参全部做 schema 校验后才进 service 层；附件路径做归一化校验防目录穿越 |
| 导入文件 | 解析 `.xlsx` / CSV 时限制字段长度与行数，异常内容按非法数据处理，不执行任何公式 |
| 凭据存储 | AI 的 API Key、WebDAV 应用密码用系统密钥（DPAPI）加密后落在 `ai.json` / `webdav.json`，不以明文进 `settings.json`，也不回传界面 |
| 外网访问 | 只有三处出网且都由用户显式触发：立创商城检索、调用用户自配的模型服务、WebDAV 备份。域名走白名单（`*.szlcsc.com` 等），不接收任意 URL |
| 自动更新 | 不内置自动更新（`publish: null`），避免引入签名与分发链路的额外风险；升级靠手动下载安装包 |
| 打包产物 | 显式关闭 Electron 的 asar 完整性校验 fuse（否则部分环境会静默退出），代价是失去对安装目录篡改的检测；本地单机软件按此信任模型处理 |

## 不属于安全问题的情形

- 已获得你本机文件系统访问权限的攻击者能读取数据库 —— 这是本地应用的固有前提；
- 你自己把 `mcp-connection.json` 里的令牌贴到公开渠道，导致被本机进程调用；
- 你用未做代码签名的安装包，SmartScreen 提示后仍选择运行；
- 使用第三方修改版安装包导致的行为异常。

## 依赖漏洞

依赖安全告警请直接开 Issue 并注明 `security` 标签（不涉及利用细节的可以公开讨论）。本项目通过 `npm audit` 关注传递依赖，升级会在 CHANGELOG 中注明。

### 当前已知告警（v1.4.5）

`npm audit` 当前共 15 条（1 critical / 4 high / 10 moderate），分两类：

**随成品分发、需要关注的运行时依赖**

| 依赖 | 级别 | 判断 |
| --- | --- | --- |
| `electron` 33.x | high | ASAR 完整性校验可被本地绕过、macOS 的 `moveToApplicationsFolder` AppleScript 注入。前者前提是攻击者已能改写安装目录内文件，与本地应用信任模型一致，且本项目已在 `electron-builder.yml` 关闭该校验；后者只影响 macOS 构建，本项目当前只发 Windows。修复需升级 Electron 35+，列入后续版本 |
| `zod` 3.23 | high | 校验超大集合时才可能耗尽内存；本项目所有 schema 都在本地进程内、入参规模可控（单条物料 / 单次批量 / 单次 BOM 行），暴露面极小。升级 zod 4 属破坏性变更，需单独回归 |
| `exceljs` → `uuid` | moderate | 触发条件是构造带 `buf` 参数的 v3/v5/v6 调用；本项目只用 exceljs 读写本地表格，不调用该路径 |

**仅存在于开发与打包链路（devDependencies），不随成品分发**

| 依赖 | 级别 | 判断 |
| --- | --- | --- |
| `cross-spawn` | critical | Windows 上 spawn `.bat` 时的命令注入，来自 electron-builder 的打包脚本；受影响场景是构建机执行不可信参数，最终用户不接触 |
| `vite` / `esbuild` / `extract-zip` | high | 开发服务器路径穿越、依赖预构建 `.map` 读取、解压不可信压缩包时的符号链接穿越；都发生在 `npm run dev` 或打包阶段 |
| `minimatch` / `app-builder-lib` / `dmg-builder` / `electron-builder-*` | moderate | glob 模式 DoS 与打包工具链内部依赖，不进入安装包 |

处理计划：这些修复大多需要跨大版本升级（Electron 35+、zod 4、vite 6+），会在后续的维护版本集中处理，并补充导入解析与 MCP 入参的边界测试。当前版本的实际暴露面是「本机可信环境 + 回环 MCP + 本地文件解析」，上述告警不改变这一判断。
