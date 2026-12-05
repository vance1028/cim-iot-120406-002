# 两栋保障房共用新风机：管段反转诊断与住户披露联调

本地 Node.js（仅内置库，要求 Node 22.14.0）诊断服务，对接仓库自带的双协议设备台架
（`bench/device.mjs`，TCP 回环）与 `data/` 合成班次资料。目标是让维修人员用
**实际发出的试调命令**和**真正回来的观测**回答：风向反转能定位/维护到哪一段，
以及它与住户端持续闷热的关系，同时守住住户授权边界。

## 快速开始

```bash
npm test            # 37 个测试：台架协议、时钟对齐、隐私护栏、诊断判定、HTTP、真实台架联调
npm run integrate   # 端到端联调：进程内启动全部台架，跑历史班次核查 + 两轮新试调闭环
npm run serve       # 启动本地 HTTP 诊断服务，默认 127.0.0.1:7390（PORT 可改）
```

`npm run integrate` 会在 `reports/` 生成：

- `联调诊断报告.md` —— 完整维修报告（历史班次核查 + 新同意/新试调联调结果）；
- `阶段一-班次核查报告.md` —— 仅基于 `data/shift.json` 的历史班次结论快照；
- `diagnosis.json` —— 结构化诊断结果（试调重建、证据分级、支管评估、批次核查、隐私台账）。

联调自检 34 项 invariant 全部通过时退出码为 0。

## 结论速览（来自 data/shift.json 的实际数据）

- **可维护到：a+b 共用公共管段（`duct-public` 测点所在段）+ a 支管入口至 u11/u12/u13
  接入点（含阀向 1 风阀/防火阀）。** trial-a 命令发送于班始后 t=6s，风机执行行在
  t=11s 才回读同一曲线（档 3/阀向 1/保底 2/18s）；公共测点 t=15s 测得 **-9±3 Pa，
  区间 [-12,-6] 全负**，相对基线 +8±2 Pa（档 2/阀 1）确认反转；u11 旧盒差压原码
  -14 按管段校准 `Pa = 原码 × 5/8`（由配对观测拟合，见 `data/calibration.json`）
  在传播时差后为 **-8.75 Pa**，同向佐证到 a 支管测点。
- **b 支管只能认定“区间压差异常”，不能定位反转**：trial-b（阀向 2，实际生效 t=25s）
  对应的公共读数 t=34s 为 **-3±4 Pa，区间 [-7,+1] 跨零**；u14/u15/u13 的第 32 号
  端上摘要湿度差显著（区间不跨零），只证明户内气流响应，不能证明风管反转位置。
- **c 段无证据**：`public-check` 只有待办请求，无阀向 3 命令、无公共回采，
  u16/u17/u18 也不在台架设备表。
- **与闷热的关系**：u11 基线片段（t=4）为 23.6℃、湿度 662‰（66.2%）、门磁关闭，
  是高温高湿关门的闷热基线；trial-a 对齐窗内湿度降到 644‰、压力转负，a 支两台
  aggregate 新盒（试调号 31）前后湿度差 -16±3、-17±6‰ 均显著。证据支持水力关联，
  但单次试调同时改变档位与阀向，因果结论需 b 对照与修后复测。
- **下一批改测 b**：阀向 2 真实曲线 + 在生效后 b 传播窗 [6,9]s 内加密公共压力
  （区间不跨零才算确认）+ u13/u14/u15 至少 3 户新的 aggregate 同意（可不开门）；
  a 段正式定位需 u11 重新提交 raw 同意并由指定技师 `tech-wei` 按新工单读取。
- 联调脚本的阶段二用**新同意 + 新工单**真实驱动了 live-a（阀 1，新试调号 33）与
  live-b（阀 2，号 34）两条串行曲线，两条公共新证据都不跨零，更新后的维护范围
  收敛到**风机出口至 a/b 分叉口的共用公共段 + 分叉阀组及两支管首段**。

## 目录与模块

```text
bench/device.mjs          双协议设备台架（原有，未改动）：legacy 20 字节帧 / modern JSON 行
data/site.json            场地拓扑、设备时钟偏移/误差、传播区间、参与窗口、阈值
data/calibration.json     压力原码换算、阀向↔支管标定、门磁/湿度约定、指定技师
data/shift.json           班次原始观察（含 relay 重放）与各使用方来件（试调/同意/撤回/批次）
src/clock.mjs             本机 tick ↔ 工程参考秒换算（uint16 回绕）与误差区间
src/topology.mjs          场地/校准只读视图、区域去重、传播窗、原码换算
src/protocol.mjs          LegacyLink / ModernLink：真实 TCP 收发、校验和、按 id 匹配回包
src/consent.mjs           同意台账（授权/撤回事件溯源、按采集时刻判定、指定技师与工单目的）
src/aggregate-guard.mjs   汇总隐私护栏：k≥3、班次查询配额、线性组合反推检测（有理数秩）
src/evidence.mjs          证据库：归一化、(device,boot,sequence) 去重、relay 归属、校准
src/diagnose.mjs          试调重建（发送≠生效）、传播/阀向对齐、证据分级、支管评估、批次核查、报告
src/service.mjs           DiagnosticService：编排、工单/试调（单风机单曲线）、查询、原始读取、审计
src/server.mjs            本地 HTTP API（角色头 x-role / x-technician / x-resident）
scripts/integrate.mjs     端到端联调与自检，生成 reports/
test/*.test.mjs           37 个 node:test 用例（含真实 TCP 台架与 HTTP 闭环）
```

## HTTP API（`npm run serve`）

本地合成环境用请求头声明角色（无外部鉴权）：

- `x-role: admin`：发起诊断、办工单/复测、查执行区域时段、附加台架；**不返回户内记录**；
- `x-role: technician` + `x-technician: tech-wei`：完整诊断/报告、护栏汇总查询、
  按工单读取 u11 原始片段（必须与同意中的指定技师一致）；
- `x-role: resident` + `x-resident: u11`：只能提交/撤回本户同意。

| 方法 路径 | 角色 | 说明 |
| --- | --- | --- |
| `GET /health` | 公开 | 服务状态 |
| `GET /v1/topology` | 公开 | 拓扑、阈值、标定 |
| `GET /v1/public/pressure` | 公开 | 公共测点长期压力（无户内数据） |
| `POST /v1/consents` | 住户/管理员 | 提交新同意 `{participant,scope:'raw'|'aggregate',trialId,technician,validFrom,validTo}` |
| `POST /v1/consents/revoke` | 住户 | 撤回 `{participant,trialId?}` 或 `{grantId}` |
| `GET /v1/consents?participant=` | 本人/技师/管理员 | 同意台账 |
| `POST /v1/ingest` | 网关 | 登记一条/多条观测（台架来件） |
| `POST /v1/recover` | 网关 | 断线重连恢复设备保存片段 `{device,rows[]}` |
| `POST /v1/links/attach` | admin | 附加台架端口 `{ports:{fan:7320,...}}` |
| `POST /v1/orders` | admin | 建工单 `{title,targetBranches,reason,promisedWindow}` |
| `POST /v1/orders/retest` | admin | 按核查结论自动办理下一批复测单 |
| `GET /v1/orders` | 任意 | 工单列表 |
| `POST /v1/trials` | admin | 下发试调（真实写风机台架；单曲线冲突返回 409 `ACTIVE_TRIAL`） |
| `GET /v1/trials/:id/execution` | admin/技师 | 实际执行区域、发送/生效时刻、真实曲线与依据 |
| `POST /v1/aggregate/query` | 技师 | 护栏汇总 `{queryId,regionBranches?|members?,trialId,at}`；违规 403 |
| `GET /v1/raw/u11?trialId=` | 指定技师 | 原始片段（含逐条放行/隔离原因） |
| `GET /v1/disposition` | admin/技师 | 仅靠获准公共证据仍成立的结论 + 下一批目标（无户内明细） |
| `GET /v1/diagnosis` | 技师 | 结构化完整诊断 |
| `GET /v1/report.md` | 技师 | 中文维修报告（Markdown） |
| `GET /v1/batches` / `GET /v1/batches/:id/audit` | 技师 | 已发布批次按发布时披露内容核查 |
| `POST /v1/batches` | 技师/管理员 | 冻结发布批次 |
| `GET /v1/audit` | 管理员/技师 | 操作审计日志 |

示例：

```bash
# 历史班次完整报告（技师视角）
curl -s -H 'x-role: technician' http://127.0.0.1:7390/v1/report.md

# 管理员只看公共证据处置与下一批
curl -s -H 'x-role: admin' http://127.0.0.1:7390/v1/disposition

# 合法的 b 支三户汇总
curl -s -H 'x-role: technician' -H 'x-technician: tech-wei' \
  -H 'content-type: application/json' \
  -d '{"queryId":"q1","at":50,"regionBranches":["b"],"trialId":"trial-b"}' \
  http://127.0.0.1:7390/v1/aggregate/query
```

启动服务时也可用环境变量自动连外部台架：`BENCH_PORTS='{"fan":7320,"u11":7320,"u13":7321}' npm run serve`。

## 与多终端台架联调（README 原方式仍可用）

```bash
npm run device -- u11 7320     # 旧款户内盒（legacy 帧，可写/可注入）
npm run device -- u13 7321     # 新款户内盒（JSON 行，端上摘要）
npm run device -- fan 7322     # 风机（legacy 帧，试调曲线写入）
npm run device -- duct-public 7323
# ...其余设备 u12/u14/u15 同理
BENCH_PORTS='{"u11":7320,"u13":7321,"fan":7322,"duct-public":7323,"u12":7324,"u14":7325,"u15":7326}' \
  node scripts/integrate.mjs --external
```

第二个参数为 `0` 时台架报告系统分配端口；第三个参数可指定另一份设备表。
设备进程独立启动/重启；连接关闭后再接不会复位，收到 restart 或新进程时
重启号 `boot` 递增、序号归零——证据身份使用 `(device, boot, sequence)`。

## 关键规则如何落地

1. **发送时刻 ≠ 生效时刻**：试调记录 `sentAt`（请求/写帧时刻）与 `apply` 分离；
   优先用风机执行观测行（fan setting 回读）的独立对照时间，缺失时才用
   `fanResponseSeconds=[2,5]` 给区间。报告表同时给出依据与延迟告警。
2. **传播时差与适用管段**：每支管有 `propagationSeconds` 区间；观测必须落在
   `[生效+传播下界, 曲线结束+传播上界]` 窗内，且公共测点回读的实际风量档/阀向
   与命令一致才可比。阀向随后变化（fan t=25 写阀向 2、public t=34 回读阀向 2）
   时按观测实际配置重新归属，而不是沿用请求目标。
3. **证据分级**：压力用对称误差区间判 `reversal-confirmed`（区间完全跨向基线反侧）、
   `anomaly-inconclusive`（跨零）、`consistent-baseline`。零星跨零读数不会被夸大成
   支管反转；定位到支管要求公共测点显著反向 +（a 还有）支管端点压力同向佐证。
4. **旧缓存/relay**：`(device,boot,sequence)` 去重，relay 副本只追加投递记录并继承
   原采样归属；t=4 的 u11#1 早于试调配置，被判定为上一配置缓存，relay 晚到
   （t=52）也不获得新证据身份。
5. **撤回语义**：同意按事件溯源；片段是否合法按采集时刻的授权状态判定。
   u11 在 t=24 撤回 trial-a：u11#2（t=18，撤回前）仍可供指定技师按**原工单**
   处理并支撑已发布批次；u11#3（t=29）隔离，不能成为下一次正式定位证据；
   新工单 `lt-a/live-a` 必须有新同意，联调中据此读到新片段。
6. **汇总隐私**：aggregate 授权户只进组级统计；k≥3（a 支历史仅 u12/u13 两户
   aggregate，查询被拒，结论改由公共证据+raw 工单支撑）；班次查询 ≤4；
   每次放行等价于一个线性方程，护栏用精确有理数秩检测候选查询与同班次已披露
   方程组合后能否表示任一住户单位向量（相邻包含组之差即反推），跨轮共用 u13
   同样在班次内统一记账。API 响应不含任何单户数值。
7. **批次核查**：`reported-ab` 冻结于 t=23（撤回前），按当时可得记录与同意快照
   核查 D1 公共反转 / D2 u11 raw 到达 / D3 两户摘要；当前仅 D1 靠获准公共证据
   仍成立，D2 保留为原工单历史判断。
8. **不阻塞下一次诊断**：服务可在住户未全部重连时凭公共段与已授权户建单/下发；
   重连恢复片段异步入库并做归属核验。延长收集尊重住户 `validTo`/参与窗口与
   工单 deadline；试调秒数 ≤18 且命令带保底档 2，结束即恢复正常送风。
9. **三类资料分用途核验**：原始片段走帧校验+同意+指定技师+工单目的；端上摘要
   校验试调号/有效样本/误差并按时间窗与阀向归属轮次；对外结果走护栏与批次冻结审计。

## 台架协议（摘要，完整见《协议.md》）

- 旧款：20 字节小端帧，`0x54` 起始，请求码 1 读/2 写/3 注入观测/4 重启，
  响应 `0x81` 接收 / `0xff` 拒绝；偏移 2 流水号、4 设备时钟 tick、6 重启号、
  8–15 四个 int16、16 序号、18 校验和（前 18 字节和低 16 位）。
- 新款：每行一个 UTF-8 JSON（`id,operation,...`），操作 read/write/observe/restart；
  写入与注入带 `tick` 与四项 `values`；回包带 `ok,id,device,boot,sequence,tick,values`。
- 时钟：`tick ≡ referenceAt + clockOffset (mod 65536)`，`clockErrorSeconds` 为残差误差；
  `referenceAt`（独立对照）与 `receivedAt`（登记）独立保存；relay 行保留原报文。
