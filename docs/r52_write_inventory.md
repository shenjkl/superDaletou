# PRD R52 写入入口实施清单

更新：2026-11-05。用途：把“断连后结果待确认”落实到具体写入口，避免用少数页面已接入来代表 R52 全部完成。此清单是源码盘点台账，不是运行验收结果；每一项在实现前仍应核对当前路由、事务边界和页面调用。

## 已有待确认闭环

以下入口已有页面本机持久索引和服务端请求查询/幂等；部分入口还支持原子封止及关联重试。真实浏览器、HTTP 丢包、并发和重启恢复仍需按 AC76—AC79 验收。

| 写入族 | 入口 | 已覆盖内容 | 限制 |
|---|---|---|---|
| 个人判断/新假设 | `/api/research-decisions`、`/api/research-drafts` | IndexedDB、Web Locks、服务端对象占用、查询、封止、关联重试、终态确认；对象核对会列出占用与旧库未协调请求，支持逐个核验和封止 | 只覆盖这两类对象；旧库其他写入族的冲突处置仍需逐项核对 |
| 固定单期实验/系列逐期登记 | `/api/experiments`、`/api/experiment-series/periods` | 持久准备、查询、原子封止、关联重试 | 不含系列创建、关闭 |
| 训练/历史回测任务 | `/api/jobs`、`/api/backtests` 及对应 `/cancel` | 提交前本机留存、按键查询、沿用原请求继续 | 不含任务的其他修改入口 |
| 更新计划/登录启动 | `/api/update-plans`、编辑/启停/立即补查、运行取消、`/api/autostart` | 创建、编辑、启用、立即补查及运行取消已通过真实产品表单的成功响应丢失、LocalServer 重启和 IndexedDB 恢复；核对唯一计划、编辑值、启用状态、一次性队列及取消状态；正常暂停计划并清理已核实日志；登录启动 `/api/autostart` 另有真实 `LocalServer` HTTP 验收：门禁与内容绑定回执、同键重放且注册表效果幂等、已提交成功响应丢失后在同端口同一 SQLite 上重启核对、注册表状态不可核验时保持待确认并拒绝封止、状态可读后按实核对转 `accepted`、封止后迟到提交被拒且仅允许一次同内容关联重试、同一新键提交与封止各 6 轮竞争只落一个终态；另有真实 Chrome 与 LocalServer 进程重启验收：产品页开启/关闭登录后启动提交后由 CDP 切断已提交的成功响应，同端口同一 SQLite 重启后从真实 IndexedDB 恢复 `accepted`，逐项核对启动命令、面板文案、POST 次数与台账行数；注册表效果已落地但回读不可核验时保持待确认，刷新页面后按原键查询仍是“尚无可核验记录”且不重发，状态可读后经“封止原请求”按实核对转 `accepted` 且不重复注册表效果，收尾 `/api/integrity` 为 `passed` | 合成运行仅由测试调度器领取为 running，再经产品页取消；未执行外部抓取。更新计划各操作的提交/封止并发仍待实测；登录启动真实浏览器验收只有单标签，未覆盖多标签 Web Locks 竞争、注销/重启后的登录时序与 OS 服务进程重启；登录启动 HTTP 用例使用进程内注册表替身，未创建或修改真实 HKCU 启动项，也未验证注销/重启登录时序；外部程序直接改注册表不受服务锁约束 |
| 旧奖金来源声明 | `/api/custom-origin-declarations` | IndexedDB、按事件标识查询、原子封止、关联同内容重试；视图层用例改为整请求体核对，确认视图只发业务字段、请求标识由日志层持有；客户端 `prototype/declaration-write-journal.js` 另有 `tests/test_declaration_write_journal.cjs` 15 项前端直接证据（替身 IndexedDB 驱动真实 `browserStore` 代码路径 + 按 `dlt/custom_origin.py` 语义重写的 HTTP 替身）：标识与整条正文先落库再发送、出站体只带业务字段与标识不带摘要；响应丢失后跨协调器重建仍按同一 `event_id` 重发且两次请求体严格相等、同内容不再产生第二条；已保存但回执丢失按原标识查回 `accepted`，换库清理被拒且副本保留；核验前拦截落 `submitted`+`not_sent` 且零网络调用、恢复后用原标识继续；封止后不能继续提交、关联重试换新标识且正文与摘要与原记录一致、一个封止仅允许一条直接重试且被拒尝试以 `rejected` 留存、重试标识与被封止标识相同在写库前即被拒；已保存声明不会被上报为 `fenced`；提交在途时封止则迟到提交按实落 `fenced` 且服务端零声明；本机正文与自身摘要不匹配时封止被拒、继续提交因回执摘要不符而拒绝自称成功、随后状态查询 409；十种损坏副本一律拒绝列举/查询/清理/重试且不被静默删除；无锁、`open` 失败、非 strict 耐久三种情况不发送；共享锁域与共享库的第二页在途时被拒、第一页完成后复用副本；写入前修改表单对象不改变快照。五处产品变异均被指定用例杀死，产品文件逐字节复原；另有真实 Chrome、真实 `LocalServer` 与真实 IndexedDB 验收（`tests/test_declaration_write_journal_localserver_browser.cjs`，播种脚本 `tests/seed_declaration_browser.py` 直写无 `provenance` 的旧评估，因其不能经产品 HTTP 入口产生）：已提交的 200 被切断后台账确已落库而本机停在 `submitted`，同端口同一 SQLite 重启并刷新页面后按原 `event_id` 恢复为 `accepted`、面板给出“服务端已保存”、重启与刷新期间到达服务端的 POST 与浏览器尝试各恰 1 次，UI 确认后本机副本清空而服务端 append-only 声明仍在；改在请求阶段拦截时浏览器尝试计数增加而到达服务端的计数不增加、台账零新增，且不刷新页面、靠页面自身重连把待确认行重新变为可处置（操作区恰为查询、继续、封止三项）且不重发；封止得到真实 409 并按本机 WebCrypto 摘要落封止行，关联重试新铸标识携带 `retry_of` 且核验为 `accepted`（`custom_origin_write_retries` 恰一条），对同一封止的第二次重试确已到达服务端并被 `_check_retry` 拒为 400、本机落 `rejected` 且该标识不在声明表出现；收尾 `/api/integrity` 为 `passed`。两处产品变异（恢复时不查服务端、重试不携带 `retry_of`）均被该用例杀死，产品文件逐字节复原 | 替身 IndexedDB 与真实浏览器存储都不覆盖 `onblocked`、`onversionchange` 与真实多进程存储竞争；真实浏览器用例只有单标签串行，未覆盖多标签同键提交/封止竞争；“JS 端摘要等于 Python 端摘要”在本族已由真实回执闭合（封止按本机摘要落库、状态查询按同一摘要判 `accepted`/`fenced`），但仍未直接断言两端 canonical 文本逐字节相等；只覆盖小型声明；本族 `retry` 不像 paper/holdout 族先复用本机已有直接重试子记录，重复点击会新铸标识并依赖服务端唯一重试约束被拒、本机累积 `rejected` 行——真实浏览器已确认被拒尝试不会写入声明表，属日志卫生差异，本轮未改；服务重启是同端口同 SQLite 的新 OS 进程，不等同 Windows 服务或计划任务重启，未覆盖重连失败、端口变更与浏览器进程重启 |
| 固定排除范围 | `/api/holdout-reservations` | IndexedDB、请求键和摘要查询、同库封止/提交竞争、同范围幂等、关联同范围重试 | 只覆盖该接口；直接访问数据库或旧版外部客户端不在合同内 |
| 固定历史评估 | `/api/fixed-evaluations`、`/start`、`/supersede`、`/recalculate-amounts` | IndexedDB、操作级请求键和摘要、状态查询、事务内封止、同操作同内容关联重试、结果与固定协议/尝试/更正记录校验。真实 LocalServer HTTP 覆盖协议固定成功回执丢失后同端口服务进程重启、状态查询与同键重放；环境指纹变化后替代待执行协议的成功回执丢失、状态查询与同键重放；封止后迟到固定请求返回 fenced 且不产生额外评估记录。另有真实 HTTP start 响应丢失、按原键查到 accepted、评估完成后同键重放且仅一条尝试记录 | 尚未覆盖真实浏览器/IndexedDB 页面恢复、start 跨服务重启、recalculate 丢响应和金额更正发布、提交/封止并发；样例奖金当前一致，未构造金额更正发布样例；直接数据库写入和旧外部客户端不在合同内 |
| 前瞻单期/系列关闭 | `/api/experiments/close`、`/api/experiment-series/close` | IndexedDB、按键与摘要查询、SQLite 事务内封止/关闭互斥、同对象同原因关联重试；关闭结果关联不可变关闭记录。单期实验和多期系列均有真实 `LocalServer` HTTP 验收：成功响应丢失后按原键查询、同键重放仅一条关闭记录，以及关闭/封止并发时唯一终态。另有真实 Chrome 产品级验收：两类产品表单提交后由 CDP 切断成功响应，重启 LocalServer 并刷新页面，从真实 IndexedDB 恢复接受状态，在 UI 核对/清理，SQLite 两类关闭记录各恰好一条 | 尚未覆盖浏览器进程重启、多标签关闭竞争；旧外部客户端和直接数据库写入不在合同内 |
| 开奖冲突复核/纸面重算 | `/api/draw-conflicts/resolve`、`/api/paper-results/recalculate-issue` | IndexedDB 严格持久日志、Web Locks、请求摘要、查询/继续/封止/同内容关联重试/核实后清理；SQLite 写事务协调接受、封止与重试；复核后各实验重算结果可按原请求查询 | 真实 Chrome 表单提交、成功响应丢失、LocalServer 进程重启（同一 SQLite）、页面刷新后按原键恢复已接受回执；复算完成，原历史发布保留且只追加一条新发布，随后核实并清理本机副本。HTTP 用例还模拟旧触发器并验证迁移和同键重放；数据库完整性 15 项通过。原子封止与提交竞争、多个请求键争用同奖期仍未实测 |
| 组合生成、模型选择决策与收益评估 | `/api/pairs`、`/api/model-selection-decisions`、`/api/model-selection-decisions/fence`、`/api/evaluations`、对应封止路由及 `/api/pair-evaluation-writes` | 真实 LocalServer HTTP 覆盖实际树模型训练产物驱动的组合生成：成功响应丢失后同端口服务进程重启、按原键查 `accepted`、同键重放。另对模型选择追加决策和收益评估注入提交后响应丢失；查询接受回执、同键重放，并直接核对选择历史和评估各仅一条业务记录。真实 Chrome 通过产品训练、生成、选择、评估表单操作三类写入；每次丢弃已提交响应后分别重启服务进程、刷新页面，从 IndexedDB 恢复原键，查询接受回执、在产品 UI 核实后清理本机日志，并经 SQLite 验证每类业务行和回执各恰好一条。修复并复验评估回执中默认奖期缺失造成的状态核验失败，以及模型选择状态核验误用不存在的 `decision_seq` 列问题 | 尚未覆盖多标签页提交/封止竞争、评估计算中途取消或重启；直接数据库写入和旧外部客户端不在合同内 |
| 本地捆绑快照导入 | `/api/snapshots/import-bundled`、`/api/snapshots/import-bundled-status`、`/api/snapshots/import-bundled-fence` | 浏览器先持久保存请求键；服务端在同一导入事务写入内容摘要和结果回执；同键同内容返回原结果、同键不同内容拒绝；不同请求键的相同快照复用已留存来源观察，避免重复观察副作用；可事务封止原请求，并仅允许一次同内容直接关联重试。真实 `LocalServer` HTTP 验收覆盖：未认证/跨站/缺键/非法键拒绝、接受回执与按键状态查询、事务提交后丢弃成功响应并按原键查询与同键重放（仅一条导入回执、一条快照与一条来源观察）、同端口服务对象重启后的状态恢复、封止先提交后迟到导入被明确拒绝且不产生业务行、封止原请求的一次同内容直接关联重试（第二次重试、指向未知或已接受请求的重试均拒绝）、同键更换捆绑文件内容被拒绝且不改写既有回执、提交与封止在途竞争只落一个终态；各场景后完整性检查 `passed` | 尚未覆盖真实浏览器/IndexedDB 页面恢复与产品导入面板操作；直接数据库写入和旧外部客户端不在合同内 |
| 滚动/静态自动登记计划 | `/api/rolling-registration-plans`、`/api/static-registration-plans` 及取消/重试 | 前端 IndexedDB/Web Locks、状态查询、继续、封止、关联重试；服务端写回执与计划变更事务协调；完整性检查请求与业务计划。滚动自动登记及静态登记现有真实 HTTP 响应丢失、同端口 LocalServer 对象重启、按键状态查询/重放及后台计划完成验收；滚动链路从训练计划串联至自动登记 | 尚未覆盖真实浏览器 IndexedDB 恢复、取消/重试故障注入、并发封止及浏览器/OS 服务进程重启；直接数据库写入和旧外部客户端不在合同内 |
| 来源复核与更正 | `/api/source-reviews`、`/api/source-corrections`、`/api/source-corrections/retry` | 来源原文和请求先存 IndexedDB；状态查询、继续、封止、同内容关联重试、核实后清理；接受回执与来源/更正事务关联，follow-up 状态单独表达；更正复算重试现以 `paper_write_requests` 回执和独立 IndexedDB 操作记录持久化，并在同一 SQLite 事务将失败任务排回 pending，状态查询返回当前 follow-up；来源族与恢复族共用同一 IndexedDB 库 `dlt-source-write-journal` 的同一 `writes` 仓与同一服务端写入台账，来源面板现按 `operation.startsWith('source_')` 独占过滤（恢复面板按 `recovery_` 过滤），多条待确认记录的模板拼接已补 `.join('')` | 来源复核已通过真实 Chrome 双页面产品表单同对象并发、HTTP 丢响应、LocalServer 进程重启（同端口/SQLite）和页面刷新恢复；来源更正已通过真实产品表单、HTTP 丢响应、服务及 Chrome 进程重启，并由产品 UI 核实接受回执和清理本机副本。另有真实 Chrome + 真实 IndexedDB 的面板分区验收 `tests/test_source_recovery_journal_panel_partition_localserver_browser.cjs`：向真实存储注入 `source_review`/`source_correction`/`recovery_prepare` 各一条后，来源面板恰渲染两条且每条标签与它自己的请求键一一对应、恢复键既不出现在面板文本也不出现在 innerHTML、按钮只绑定两条来源键，切到数据页后恢复面板恰渲染一条并标注“准备候选”且不含任何来源键，页面重载后两族记录仍从真实 IndexedDB 各自恢复、每条记录都不含口令，渲染期间对六条写入/封止路由零 POST，收尾 `/api/integrity` 为 `passed`；三处产品变异（去掉来源过滤、去掉 `.join('')`、反转恢复过滤）各被指定断言杀死。边界：分区用例的记录由测试注入真实存储，不是真实恢复表单提交产生；只覆盖单标签，未覆盖 Web Locks 多标签竞争与服务重启后的本族页面恢复；滚动计划面板仅补了 `.join('')`，仍无独立分区用例。其他写入族仍待验收 |
| 多期实验系列创建 | `/api/experiment-series`、`/write-status`、`/fence` | 发送前以系列键和完整 manifest 写入 IndexedDB；服务端在系列记录事务中保存不可变请求与结果，支持未知/接受/封止查询、事务封止及一次同内容直接关联重试；封止与迟到创建互斥。真实 `LocalServer` HTTP 验收覆盖：未认证/跨站/缺字段拒绝、未知键查询、创建成功回执、事务提交后丢弃成功响应并按原键查到 `committed`、同键同协议重放仅一条系列记录、同键更换协议明确拒绝且原记录不变、先封止后迟到创建被拒且零业务行、封止原请求的一次同内容直接关联重试（第二次重试、指向未知或已创建请求的重试均拒绝）、服务对象在同端口与同一 SQLite 上重启后三种终态仍可按键核对、创建与封止并发只落一个终态；各场景后完整性检查 `passed` | 尚未覆盖真实浏览器/IndexedDB 页面恢复与封止/提交并发下的前端协调；直接数据库写入和旧外部客户端不在合同内 |
| 滚动训练计划命令 | `/api/rolling-training-plans`、`/cancel`、`/retry` | 创建/取消/重试均先存 IndexedDB；原键查询、继续、封止、关联同内容重试；服务端回执与计划变更同事务，封止与迟到提交互斥。创建请求现通过真实 HTTP 成功响应丢失、同端口 LocalServer 对象重启、原键查询/重放及训练计划完成验收；并串联后续滚动登记完成 | 尚未覆盖真实浏览器 IndexedDB 恢复、取消/重试丢响应、并发封止及浏览器/OS 服务进程重启；失败后重试仍受计划业务状态约束 |
| 加密快照解密候选/激活 | `/api/encrypted-backup/prepare-candidate`、`/activate-candidate`、`/api/recovery-write-status`、`/api/recovery-writes/fence` | 稳定请求键/摘要、严格持久 IndexedDB（不含口令）、服务端接受/封止与一次性关联重试、目标数据库不可变回执及中断后协调；路径限制和目标不覆盖。真实 `LocalServer` HTTP 已覆盖两条恢复写入链：门禁与扁平 `accepted` 回执、按键与摘要查询、同键重放不重复产生文件；已提交响应丢失后同端口服务对象重启并按原键核对；明文候选已发布但接受台账写入失败时，由文件内与摘要绑定的回执完成核对并转成 `accepted`；封止后迟到提交被拒且零文件；关联重试必须换目标且仅允许一次；同一新键的提交与封止经恢复锁串行后只有一个终态；以上场景完整性检查均 `passed`；本机侧与来源族共用同一 IndexedDB 库与同一服务端写入台账，恢复面板现按 `recovery_` 前缀独占渲染，并有真实 Chrome 分区证据（`tests/test_source_recovery_journal_panel_partition_localserver_browser.cjs`：注入一条 `recovery_prepare` 后来源面板不渲染它、恢复键不出现在来源面板文本或 HTML，数据页恢复面板恰渲染一条并标注“准备候选”、按钮只绑定恢复键，页面重载后仍从真实 IndexedDB 恢复且每条记录都不含口令，渲染期间对恢复写入/封止路由零 POST）；真实 Chrome 端到端恢复证据（`tests/test_recovery_write_journal_localserver_browser.cjs`：由产品自身的“准备隔离恢复候选”表单提交 `recovery_prepare`，CDP 在浏览器边界切断已提交的成功响应后本机副本停在 `submitted` 且候选文件与目标库内不可变回执真实落地，`LocalServer` 以新 OS 进程同端口同 SQLite 重启并重载页面后按原键恢复为 `accepted` 且零额外 POST，确定未到达的请求经“查询”不误重发、封止后换新目标关联重试且被放弃的目标始终无文件，口令不出现在 IndexedDB、面板或 outbound 之外的本机副本中，完整性检查 `passed`）；同族激活写入的真实 Chrome 证据（`tests/test_recovery_activate_journal_localserver_browser.cjs`：由产品自身的“生成新的可运行副本”表单提交 `recovery_activate`，切断已提交响应后本机副本停在 `submitted` 而恢复副本真实落地且解除隔离、同时携带准备与激活两条不可变回执，被激活的候选仍保持隔离且只保留自己的准备回执，`LocalServer` 新 OS 进程重启加重载页面后按原键恢复为 `accepted` 且零重发，确定未到达的激活经查询不误重发、封止后换新目标关联重试且被放弃的目标始终不存在，激活路由本身不含口令） | 尚未覆盖 `recovery_activate`（激活候选）与准备候选在多标签下的 Web Locks 竞争、OS 服务进程重启和口令下载路由的丢响应；只读复核路由（`inspect`、`verify-candidate`、`verify-restored-copy`）没有独立的真实浏览器用例；前端曾有一处真实缺陷已修复并有证据（`coordinator.list()` 返回不含 `request` 的索引摘要，恢复面板的“继续原请求/换新目标关联重试”因此报“Cannot convert undefined or null to object”，详见下方 2026-11-06 小节）；Windows ACL 与隔离标记强制另由 `test_encrypted_backup.py`、`test_recovery.py` 覆盖，本 HTTP 类仅屏蔽沙箱目录的权限检查点；对已是直接重试的已接受请求再次封止必须回显 `retry_of`，否则状态无法核验并返回 400；直接数据库写入和旧外部客户端不在合同内 |

## 尚需完成的验收与范围核实

所有待确认日志所用的 JSON 提交及封止 POST（含方案生成/评估、纸面复核/重算和恢复文件路由）统一经写入客户端处理；无法解析的响应体及 HTTP 5xx 会标记为连接/结果待核实状态，持久待确认索引保留原请求，不把响应歧义当成明确失败。口令加密快照下载仍使用二进制响应专用路径；它不创建待确认索引且不写持久业务台账。此处理只解决响应体或服务端错误的歧义提示，真实丢包、后端事务提交点、刷新与重启行为仍需按 AC76—AC79 实测。

组合生成与收益评估的服务端封止和关联重试已补齐源码接入。当前 POST 路由静态追踪另确认以下入口只做只读读取或临时计算：`/api/holdout-audit` 使用只读 SQLite 连接及 `query_only`；`/api/source-review-preview` 从只读连接读取已存资料，文本分页在内存执行，PDF 子进程只返回受限 PNG 字节；`/api/source-review-capture` 只从白名单 HTTPS 主机读取有大小/时限限制的原件并返回内容摘要，不写入业务数据库；`/api/generation-replay`、`/api/paper-replay` 及 `/api/experiment-series/rolling-preview` 在只读事务内核验并于内存组装结果；`/api/encrypted-backup/inspect`、`/verify-candidate`、`/verify-restored-copy` 只读验证输入文件或数据库。这些入口当前没有持久业务写副作用，无须纳入待确认写入日志。剩余重点是 AC76—AC79 的真实浏览器/HTTP/并发/重启验收；在完成这些验收前，不据此宣称 R52 整体完成。

逐路由复核（2026-11-04）发现 `/api/source-corrections/retry` 会推进持久 follow-up，已接入纸面写入回执合同：请求键、摘要、`correction_id` 与 scope 写入不可变回执；重试与封止共用 SQLite 写事务；回执落盘时将 follow-up 排回 pending，进程中断后可由既有启动恢复扫描领取；同键重放不会再创建新请求，状态接口补充当前 follow-up。浏览器前瞻页复用 IndexedDB、Web Locks 查询/继续/封止/核实后清理；原请求封止后仅可关联同内容重试，已知计算失败可发起新的显式命令。当前只有源码和语法检查，真实 HTTP、浏览器、丢响应、封止竞争与服务重启仍未验收。

只读、临时计算或文件导出入口须先确认是否产生持久业务副作用；不能仅因使用 POST 就强行套用写入日志。上述入口已完成源码边界核实；若将来改为持久化审计记录、生成服务器文件或更新业务状态，须重新纳入写入盘点。

## 接入顺序与验收

1. 前瞻实验/系列关闭已完成代码接入；固定评估和排除范围也已有请求恢复实现。三类都仍需真实链路验收：证明原请求查询、封止与提交竞争只有一个结果，重复提交不重复产生业务记录。
2. 完成 P1 的来源和开奖记录操作，重点处理大文件索引、原始字节摘要、后续重算任务关联及部分失败状态。
3. 完成计划任务和其他生成/评估入口，并标明“请求已受理”和“后台任务完成”的不同状态；系列创建已接入源码，仍需真实链路验收。
4. 每类入口补齐 AC76—AC79 的故障路径：成功响应丢失、查询暂时未知、刷新/重启恢复、封止胜出、提交胜出、同键不同内容、同对象不同键并发、局部计算失败。
5. 汇总逐入口追踪表后再判断 R52 是否完成。VM 模拟、单元测试或本机哈希不能替代真实 HTTP 与浏览器验收。

## 固定历史评估写入增量（2026-11-03）

固定协议、启动运行、创建关联版本和金额重算现在均在浏览器发送前写入独立 IndexedDB 日志，带操作类型、原请求键及规范化输入摘要，并使用 Web Locks 协调同一请求的多标签页操作。页面可按原键查询、继续、封止和关联相同操作与内容的重试；未知状态保留原请求，终态经服务端核验后才可清理本机副本。协议和运行/更正业务记录与接受回执在同一 SQLite 写事务内提交；服务端封止与迟到写入互斥。金额重算的幂等键绑定到原固定范围，运行启动回执关联到具体尝试。

完整性检查核对请求摘要、规范化输入、不可变回执/封止/重试链及其与固定协议、运行尝试、更正记录或关联范围的引用。请求级幂等仅解决不确定写入的恢复；失败后的研究运行重试仍须按原运行规则生成新命令，不能把“HTTP 请求已受理”误当成后台任务完成。

此次只做源码静态审阅；未新增或运行自动化用例，未启动服务或浏览器。未验证真实 IndexedDB 严格持久写入、Web Locks、HTTP 响应丢失、封止/提交并发、刷新和服务重启恢复；也未覆盖直接数据库写入或旧版外部客户端。因此 AC76—AC79 与 R52 仍未验收通过。

## 本地捆绑快照导入待确认增量（2026-11-03）

`/api/snapshots/import-bundled` 的浏览器请求日志现可查询服务端未知、接受或封止状态。新增封止路由在 SQLite `BEGIN IMMEDIATE` 写锁内与导入事务竞争；封止先提交后，同键迟到导入会被拒绝。对已封止导入，页面可生成新请求键并提交同内容的一次直接关联重试，服务端持久化唯一关联及原请求摘要；重复原请求保留既有结果，改变请求内容或关联目标均拒绝。完整性检查覆盖接受/封止互斥、封止摘要、不可变触发器和直接重试链。恢复面板提供查询、继续、封止、关联重试及核实后清理。

仅完成源码静态审阅和语法检查；未运行自动化用例、HTTP、浏览器或服务重启验收。真实 IndexedDB/Web Locks、响应丢失、封止/提交并发和重启恢复仍未验证，不能据此认定 AC76—AC79 或 R52 整体完成。

## 前瞻实验关闭写入增量（2026-11-03）

单期实验和系列关闭表单已接入独立 IndexedDB 待确认日志。发送前保存对象键、原因、操作类型、摘要和请求键；状态查询、继续、封止及关联同内容重试沿用原请求。服务端使用 `BEGIN IMMEDIATE` 协调接受回执与关闭业务行，封止与迟到关闭互斥；关闭结果只追加，不删除已固定对象。页面恢复入口位于前瞻实验页和证据页。

完整性检查核对日志/关闭记录关联、摘要、触发器和唯一重试。仅做源码静态审阅，未执行自动化用例、服务、真实 HTTP 或浏览器；本机 IndexedDB/Web Locks、丢失响应、并发封止和刷新/重启恢复尚未验收。其余未接入项见上表，R52/AC76—AC79 不能标为整体完成。

## 滚动训练计划创建请求回执增量（2026-11-03）

`/api/rolling-training-plans` 创建操作现要求请求键。服务端在计划创建所用的 `BEGIN IMMEDIATE` SQLite 写事务中保存不可变请求内容和结果；同键同内容返回原计划，同键不同内容拒绝。新增 `/api/rolling-training-plan-writes?key=...` 查询已接受回执或未知状态。前端创建调用生成请求键并核对响应。

随后，前瞻页创建/取消/重试入口均增加严格持久 IndexedDB 暂存、Web Locks 同对象串行、原键状态查询/继续及核实后清理。服务端回执与各自状态变更同事务保存；封止接口与写入口共用 SQLite 写锁，封止后拒绝原键迟到写入；同内容关联重试受限为已封止原请求的一次直接重试。取消请求重放会继续对关联训练任务发出幂等取消。

未新增或运行自动化测试，未执行真实 HTTP、浏览器、响应丢失、封止竞争、并发及重启验收；登记计划家族仍未接入，不得据此认定 R52 已完成。

## 滚动登记计划创建请求回执增量（2026-11-03）

`/api/rolling-registration-plans` 的创建、取消和重试现要求请求键，并在对应计划状态写事务中保存不可变请求/结果回执；同键同内容返回原结果，同键不同内容拒绝。新增按键状态查询，前瞻页三个入口共用严格持久 IndexedDB 日志，支持原键查询、继续和核实后清理；完整性检查核对回执与计划标识/请求内容。

滚动登记计划现增加服务端事务封止和一次性同内容关联重试，页面复用待确认日志。静态登记计划创建/取消/重试现接入 IndexedDB 待确认日志、按键查询/继续/封止和关联同内容重试；服务端在 SQLite 写锁内协调提交与封止，并以唯一直接重试链约束关联操作。完整性检查现验证静态登记回执与业务计划、接受/封止互斥及重试链。仅做源码编译检查，未运行自动化测试、HTTP、浏览器或重启验收。

## 官方来源复核待确认写入前端接入（2026-11-03）

来源复核表单现计算上传文件 SHA-256 与规范化请求摘要，并在发送前将原始 Base64、请求键和摘要写入严格持久 IndexedDB；前瞻页展示待确认项，支持查询、同键继续、原子封止、已封止后的关联同内容重试及核实接受后清理。服务端复用 `source_write_protocol` 的提交/封止合同。

前端也已将全局/单期来源更正接入相同日志合同，并保持“更正请求已接受”与后续纸面结果重算状态分开。文件原始字节会暂存在本机 IndexedDB，清理操作只在服务端核实接受后开放。仅做源码编译和 JS 语法检查，未进行测试或真实浏览器/HTTP/重启验收。

## 恢复写入重试边界修正（2026-11-04）

代码复核发现恢复文件副作用原先可能先于 `retry_of` 关系校验发生；伪造或重复的关联重试可能因此创建目标文件，但无法写入接受账本。现增加无副作用的重试关系及对象封止预检，在文件操作之前验证重试来源、输入一致性和唯一重试限制；最终接受事务仍会再次核验并持久化。通用 `/api/source-writes/fence` 现只接受来源复核/更正，恢复封止必须走受恢复锁保护的专用路由。仅执行 Python 编译和 JavaScript 语法检查，尚未做并发/HTTP 故障注入验收。

## 恢复操作部分失败提示（2026-11-04）

浏览器待确认日志现在保存服务端核实后的结果体（不含密码），查询、继续原请求和初次成功均更新该结果。恢复卡片会明确显示 `staging_cleanup: failed`，提示用户检查候选目录中可能残留的临时明文文件；这类结果仍保留目标文件已发布及检查状态，不误报为回滚或全失败。仅做 Python 编译和 JavaScript 语法检查，未做页面运行验证。

## 来源更正 HTTP 丢响应与封止路径（2026-11-05）

新增真实 `LocalServer` HTTP 用例：更正事务提交后丢弃响应，随后按原请求键/摘要查询到同一接受回执，再按原键重放并确认只写入一条更正；先封止再迟到提交会返回 409 且业务记录数不变；同时在途的提交与封止竞争最终只有接受/单条更正或封止/零更正两种结果。Python 3.12.14 定向用例通过。浏览器 IndexedDB/Web Locks、刷新/服务重启恢复仍未验收；该证据不能外推到其他 R52 写入族。

## 来源日志真实浏览器存储/刷新切片（2026-11-05）

`tests/test_source_write_journal_browser.cjs` 以 Chrome headless 加载真实来源写入日志模块，使用浏览器 IndexedDB 严格持久事务和 `navigator.locks`。请求已在本地测试端点记录接受后模拟 HTTP 响应丢失；同一对象的重叠操作被锁拦截；刷新后原键仍可从 IndexedDB 读取，查询回执后核实清理。该浏览器用例与内存协调器用例共 17 项通过。状态端点是测试替身，不是项目 `LocalServer`；未验证跨标签调度、浏览器进程重启、服务重启或产品页面真实表单路径。

来源复核与更正的产品级联调均纳入 `tests/test_source_write_journal_localserver_browser.cjs`：真实 Chrome 两个同源页面通过前瞻页来源复核表单提交相同合成原件；实际 `saveSourceReview` 与 IndexedDB 协调器由 Web Locks 串行，首个请求在后端 200 后被 CDP 切断，第二页等待后复用同一回执，只产生一次 POST。随后通过相同页面另存替代规则来源、打开更正表单并提交全局更正；CDP 在更正事务返回 200 后切断响应。两个故障场景分别终止并重启 `LocalServer` OS 进程，沿用同一端口和 SQLite 数据库。更正故障后还关闭 Chrome 浏览器进程并用同一 profile 重启，从 IndexedDB 恢复原请求；恢复 UI 与状态 API 核验原请求回执，服务端各仅有一条对应记录，最后由页面核实清理本机副本。该集成、浏览器持久化切片及协调器回归共 18 项通过。仍未覆盖其他写入族。

## 关联重试接受状态查询修正（2026-11-04）

来源写入账本的 accepted 状态此前省略 `retry_of`，导致浏览器恢复查询把服务端已接受的关联重试误判为请求内容不匹配。查询结果现在返回与不可变接受行相同的关联键；适用于来源和复用该协议的恢复写入。仅执行 Python 编译和 JavaScript 语法检查，未运行状态流测试或真实 HTTP。

## 关联重试完整性检查自匹配缺陷修复（2026-11-05）

`tests/test_bundled_import_http.py` 的真实 HTTP 验收发现：完整性检查在核对“封止后一次同内容直接关联重试”时，用 `SELECT 1 FROM <retry table> WHERE retry_of=?` 并要求查无记录，而该查询必然命中正在被核对的这一行本身，因此任何已按 R52 合同完成关联重试的库都会被判为 `content or reference check failed`。同一写法存在于捆绑快照导入、组合草稿、多期实验系列创建和收益评估四个重试台账，即这四族一旦走完“封止—关联重试—接受”恢复路径，本机完整性状态就会长期失败，页面无法恢复“已核验”。检查现已改为排除当前行（`retry_of=? AND request_key<>?`），保留“每个封止原请求至多一条直接重试”的真实不变式；该不变式另由 `retry_of` 上的 UNIQUE 约束和存储层预检共同保证，实测第二次直接重试返回明确拒绝、直接插入重复子记录触发 `UNIQUE constraint failed`，因此修复未削弱防护。仅调整核对条件，未改动任何写入合同或回执结构。

## 本地捆绑快照导入真实 HTTP 丢响应与服务重启验收（2026-11-05）

新增 `tests/test_bundled_import_http.py`，在真实 `LocalServer` 上覆盖该写入族：未认证读取状态返回 401、跨站与 CSRF 缺失返回 403、缺请求键与非法请求键返回 400；接受后按键查询返回扁平回执（`status`、`request_key`、`request_sha256`、`request`、`result`、`retry_of`），与浏览器协调器 `prototype/pair-evaluation-journal.js` 对 `bundle_import` 的解析一致；SQLite 事务已提交后丢弃成功响应，按原键查到 `accepted` 并核对快照与来源观察各一条，同端口服务对象重启后用新会话再次查询并按原键重放，仍只有一条导入回执；先封止再迟到提交返回明确拒绝且业务表零新增，封止原请求的一次同内容直接关联重试被接受、第二次重试及指向未知或已接受请求的重试被拒绝，对已接受请求执行封止返回接受终态且不落封止行；以备用捆绑文件制造同键不同内容，请求被拒绝且原回执与行数不变；提交与封止并发时最终只可能是“接受且一条导入、封止路由返回接受回执”或“封止且迟到提交被拒、零业务行”，两种结果均通过完整性检查。完整性 15 项与本族 5 项在同一运行中共 20 项通过。真实浏览器 IndexedDB 与产品导入面板的丢响应恢复仍未覆盖，其他 R52 写入族仍需按 AC76—AC79 逐族验收。

## 多期实验系列创建真实 HTTP 丢响应、封止竞争与服务重启验收（2026-11-05）

扩展 `tests/test_prospective_series_http.py`，新增 `test_series_creation_recovers_after_response_loss_fence_and_restart`。真实 `LocalServer` 下：未认证状态查询 401、缺标识或非法标识 400、跨站 403、缺 `series_key` 400；未知请求键查询为 `unknown`；创建返回 `committed` 且 `experiment_series` 恰有一条记录；在 JSON 响应写回前切断已提交创建的连接后，按原键查询仍为 `committed`，同键同协议重放不新增记录，同键更换实验假设被明确拒绝且原回执内容不变。对新的未知键先执行事务封止，封止路由返回 409 与 `fenced` 回执，迟到的同键创建被拒绝且不产生业务行；随后仅允许一次同内容直接关联重试，第二次重试和以未知键或已创建键为重试目标的请求都被拒绝。服务对象在同一端口和同一 SQLite 文件上重启并使用新会话后，`committed`/`fenced`/重试后的 `committed` 三种终态仍可按原键核对，重放不产生第二条系列；另对同一新键并发提交与封止，最终只可能是“创建提交且封止路由返回既有 `committed`”或“封止成功且迟到提交被拒、零业务行”，两种结果均通过完整性检查。验收需在服务对象上注入夹具的合成时钟（`server.experiments = self.repo`），否则奖期日历截止按真实时间判定，首次运行因此暴露的是测试装配问题而非产品合同缺陷。真实浏览器 IndexedDB 恢复与前端协调器并发处置仍未覆盖。

## 加密快照恢复写入真实 HTTP 丢响应、发布中断核对与封止竞争（2026-11-05）

新增 `tests/test_recovery_write_http.py`：定向 5 项通过（约 35 秒），并与加密备份、恢复和完整性用例同批 48 项通过。真实 `LocalServer` 下核对 `prepare-candidate` 与 `activate-candidate` 两条恢复写入链。门禁与回执：未认证状态查询 401、CSRF 不符 403、缺 `request_key`、请求摘要不符、相对路径、未确认明文风险或含额外字段均 400；口令过短被拒绝且响应不回显口令。合法解密返回扁平 `accepted` 回执（含 `operation`、`request_sha256`、`retry_of: null`）、`result.status = prepared` 与 `check.status = passed`；候选库内 `recovery_write_receipts` 恰有一条与请求键/操作/摘要一致且隔离标记保留。按原键加操作加摘要查询返回同一回执与同一结果；操作类型不符 409、缺参数 400。同键重放返回同一结果，候选文件字节摘要不变、回执仍一条、目录无 `.dlt-*` 残留；另一请求键指向已被占用的同一目标被拒绝且不覆盖。

已提交响应丢失与重启：在 JSON 写回前切断已提交 `prepare` 的连接，客户端得到连接异常，按原键查询为 `accepted`；同一端口同一 SQLite 上重建服务对象并使用新会话后仍可核对，同键重放不产生第二份候选。`activate` 同样验证丢响应、查询 `accepted`、服务重启与同键重放结果一致；恢复副本已解除隔离并同时携带候选与激活两条回执，原候选保持隔离。

发布与台账之间的中断：注入“明文候选已发布但接受台账写入失败”，HTTP 返回 500、台账零行且状态查询诚实返回 `unknown`；随后同键重发由服务端用发布文件内与请求摘要绑定的回执完成核对，返回 `accepted` 且 `result.reconciled = true`，文件字节摘要不变、台账恰一条，之后重放直接复用该回执。

封止与关联重试：对尚未执行的 `prepare` 先封止返回 409 `fenced`，迟到同键提交被拒且不产生文件；关联重试指向同一目标被拒绝（合同要求对象键不同），换新目标并携带 `retry_of` 的重试返回 `accepted` 且只落一条重试链，原目标仍不存在；同一封止原请求的第二次直接重试被拒绝。对本身已是直接重试的已接受请求再次封止时，未回显 `retry_of` 会因状态无法核验返回 400，回显后返回既有 `accepted`——这是当前合同的明确要求。同一新键上并发提交与封止由恢复锁串行化，最终只存在一个终态台账行且与磁盘文件存在性一致；`fenced` 分支下迟到提交被拒且不产生文件。以上场景 `/api/integrity` 均为 `passed`。

边界：本族仍是测试进程内重建 `LocalServer` 对象，不等同于 OS 服务进程重启；真实浏览器 IndexedDB/Web Locks 页面恢复、多标签竞争、口令下载路由的响应丢失未覆盖；Windows ACL 与隔离标记强制由 `test_encrypted_backup.py`、`test_recovery.py` 覆盖，本类只为沙箱可运行而屏蔽目录权限检查点。R52 其他写入族与 AC76—AC79 整体验收仍未完成。

## Windows 登录启动写入真实 HTTP 丢响应、状态不可核验与封止竞争（2026-11-05）

新增 `tests/test_autostart_write_http.py`：定向 5 项通过（约 29 秒），同一文件连续两次整文件复跑均通过，并与登录启动单元测试及更新计划编辑/取消/后台循环/分页用例同批 50 项通过。用例使用真实 `LocalServer` 套接字与会话 Cookie，注册表侧复用 `tests/test_autostart.py` 的进程内替身，因此不接触真实启动项。门禁与回执：未认证状态查询 401，无会话 Cookie、跨站 Origin 或 CSRF 不符 403；缺 `request_key`、`enabled` 非布尔、端口与当前服务实例不一致、端口为字符串、`retry_of` 为空或指向未封止请求均 400，以上失败均未写注册表；未知请求键状态查询返回“尚无可核验记录”，不把无记录说成未提交。合法启用返回 200 与扁平 `accepted` 回执，回执 `request` 只含 `{enabled, port}`、`result` 与页面状态一致，启动命令由真实 `pythonw.exe`、`start-local.pyw`、数据库绝对路径与端口组成。同键重放返回同一结果与同一 `created_at` 且注册表不再写入；另一请求键重复启用同样不重复注册表效果（该写入族的对象键是单例 `windows_autostart/current_user`）；关闭只移除本实例拥有的条目；对已接受的直接请求执行封止返回既有 `accepted`；未知额外字段被忽略且不改变内容绑定的请求。以上场景 `/api/integrity` 为 `passed`。

已提交响应丢失与重启：在 JSON 写回前切断已提交启用请求的连接，客户端得到连接异常，注册表确已变更一次；按原键查询为 `accepted` 且结果为 `enabled`。同一端口同一 SQLite 上重建服务对象并使用新会话后，同键重放结果与 `created_at` 一致、台账仍一条、注册表写入仍为一次；换新键重复启用仍不重复注册表效果，符合 AC76“按原请求键恢复、不以新键重建业务效果”。

状态不可核验路径：当注册表当前值无法读取时，启用请求返回 500，注册表实际已变更但接受台账零行、状态查询保持“尚无可核验记录”，即不把已发生的副作用谎报为成功；此时对该请求执行封止同样返回 500（“登录启动状态无法核验，不能封止请求”），不落封止台账，服务不凭猜测宣布失败或封止。待状态可读且实际值与请求一致后，对同一原请求键执行封止即按实核对返回 `accepted` 并落一条接受台账，其后同键重放复用该回执且不再触碰注册表。

封止、迟到提交与关联重试：对新键先封止返回 409 `fenced` 且注册表零写入；迟到同键提交返回 409 且回执 `write.status = fenced`；同键更换 `enabled` 内容返回 400；再次封止返回既有 `fenced` 且 `created_at` 不变、台账仍一条。仅允许一次指向该封止请求的同内容关联重试：新键携带 `retry_of` 返回 `accepted` 并落一条重试链，第二次以同一封止请求为重试目标的提交返回 400 且不产生台账。对本身已是直接重试的已接受请求再次封止时，未回显 `retry_of` 因状态无法核验返回 400，回显后返回既有 `accepted` 且不重复重试链——与恢复写入族一致，是当前合同的明确要求。注册表中存在其他程序写入的条目时，任何请求键的启用都返回 400 并保持原条目不变、不覆盖、不删除。

并发：同一新请求键上提交与封止连续竞争 6 轮，每轮台账只能是“接受 1 条、封止 0 条”或“接受 0 条、封止 1 条”，且注册表写入次数、条目存在性与两个响应的 `write.status` 都与该终态一致，按键查询分别回到 `accepted`/`fenced`，均无重试行；另用同族临时探针脚本重复 12 轮，两种分支各出现 6 次（探针未纳入回归）。

边界：注册表为进程内替身，未创建、修改或删除真实 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 值，未验证 Windows 注销/重启后的登录启动时序；当前用户注册表不是事务数据库，外部程序直接改动不受本机服务锁控制；真实 Chrome 登录启动面板的 IndexedDB/Web Locks 页面恢复已由同日 Chrome 增量补足（见下一节），多标签竞争、OS 服务进程重启及 260 字符限制下的真实路径验收仍待完成。R52 其他写入族与 AC76—AC79 整体验收仍未完成。

## Windows 登录启动写入真实 Chrome 与 LocalServer 进程重启恢复（2026-11-05）

新增 `tests/test_autostart_write_journal_localserver_browser.cjs`：真实 headless Chrome 打开产品“数据与规则”页，经 `#autostart-controls` 的开启/关闭按钮提交登录启动写入，CDP 只在浏览器边界切断响应，LocalServer 以新 OS 进程、同一端口和同一 SQLite 重启，页面从真实 IndexedDB 恢复。`node --test` 定向 1/1 通过（约 17 秒），随后连续两轮整文件复跑同样通过。注册表侧新增 `tests/fake_registry.py`：用 JSON 侧车文件模拟当前用户 `Run` 项，状态像真实注册表一样跨服务进程重启保持，因此全程未创建、修改或删除本机 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 值；侧车 `blind` 让所有读写抛 `PermissionError`（产品报 `unavailable` 且不保存），`blind_observe` 只让只读查询句柄失败，即“效果已写入、确认读失败”这一登录启动特有的形状。`tests/browser_local_server.py` 改为仅当 `DLT_BROWSER_TEST_REGISTRY_STATE` 存在时才安装该替身，同族更新计划浏览器用例复跑仍 1/1 通过（约 32 秒），说明该钩子对其他写入族无影响。

AC76 已提交成功响应丢失后按原键恢复并跨服务进程重启：点击“开启登录后启动”，服务端返回 200 后由 `Fetch.failRequest` 切断。页面保持“结果待确认”、连接提示为本机服务连接或状态无法确认，替身注册表确已写入一次，命令由真实 `pythonw.exe`、`start-local.pyw`、本次测试数据库绝对路径与端口组成；按原请求键直查回执为 `accepted`，SQLite 台账恰为接受 1、封止 0、重试 0、本族回执 1，且整段只发出 1 次 POST。终止 LocalServer 并以新 PID、同端口、同 SQLite 重启后刷新页面：IndexedDB 仍只有一条本机记录且原请求键不变，恢复为 `accepted`、`result.autostart.state = enabled`，面板同时给出“服务端已记录”和 `Windows 登录后启动：已开启。`，控件显示已开启并提供关闭动作；注册表写入次数与命令字符串均未变化、重启与恢复期间 POST 次数仍为 1，回执 `request` 恰为 `{enabled: true, port}`。由产品 UI 确认后清理，本机日志清空且面板隐藏。

AC77/AC78 效果已落地但无法核验，刷新与查询不得把“查无记录”说成未提交、不得盲目重发：置 `blind_observe` 后点击“关闭登录后启动”，产品得到 500，注册表效果确已落地（条目移除、写入计数第二次），本机记录仍为 `submitted`/“结果待确认”，文案未出现“已拒绝”或“失败”，POST 恰为 2 次。刷新页面后连接重新核验为 `verified`，IndexedDB 保留同一条 `submitted` 记录，按原键查询返回“尚无可核验记录”而非任何成功或失败断言，页面未因此重发（POST 仍 2 次），操作区恰好提供查询后继续原操作、封止原请求与查询请求三项，并写明“查无记录仍不代表原请求未到达服务端”。恢复可读后先执行查询：记录仍是同一请求键、仍是 `submitted` 且不发 POST。再执行封止：登录启动的封止按实核对落为 `accepted`，`result.autostart.state = disabled`，面板显示 `Windows 登录后启动：已关闭。`、控件回到未开启；替身注册表写入次数仍为 2（封止没有重复副作用），台账接受 1、封止 0、重试 0、本族回执 2，POST 仍为 2 次；UI 确认后日志清空，收尾 `/api/integrity` 为 `passed`。

Web Locks 的真实边界也被这次验收暴露并记录：同一请求键的核对与封止由 `dlt-update-write:<key>` 串行化，先前一轮在上一次动作的锁尚未释放时点击下一步，产品如实返回“该计划正在其他页面核对，请稍后重试”而不是重复执行；用例改为经 `navigator.locks.query()` 观察该锁释放后再点击下一步，并断言收尾不存在锁占用提示。这不是产品缺陷，而是合同要求的行为，本族现有证据只覆盖单标签串行操作。

边界：注册表仍是文件侧车替身，未创建、修改或删除真实 `HKCU` 启动项，未验证注销/重启后的登录时序、真实开机由注册表拉起 `start-local.pyw` 的路径与 260 字符上限；服务重启是同端口同 SQLite 的新 OS 进程，不等同于 Windows 服务或计划任务重启；未覆盖多标签同键竞争、浏览器进程重启、封止后关联重试的浏览器路径（已由 HTTP 用例覆盖）与直接改注册表的外部程序；本族仍只有单标签 Chrome 证据，AC76—AC79 整体验收与其他 R52 写入族未完成。

## AC34 桌面/窄屏与键盘操作对写入面板的影响（2026-11-05）

新增 `tests/test_ac34_viewport_keyboard_localserver_browser.cjs`：真实 headless Chrome 下八张产品页在 1440/920/390 三档宽度逐控件命中测试（共 282 个可见控件，最终版本连续四次复跑通过），并断言页面不被撑宽、超宽表格只能在自有滚动容器内横滚。本清单相关部分：面板是在一次登录启动写入停在 `submitted` 的真实状态下测得的——待确认写入日志恰渲染一篇文章、操作区恰为查询/继续/封止三项，用例进一步显式断言这三项在 1440/920/390 每一档都作为可见控件进入同一轮命中测试，且整轮没有任何控件被判为被遮挡或落在视口外，即窄屏不会让“结果待确认”记录的处置入口变得不可达，也不会因此撑宽页面。

修复的真实缺陷（影响写入面板可达性）：`prototype/styles.css` 中 `@media(max-width:680px)` 的收起抽屉只用 `transform:translateX(-100%)` 移出屏幕，侧栏导航链接仍留在 Tab 顺序里，键盘用户会聚焦到一块看不见的导航，从而在到达面板操作区前反复经过无效站点；现补收起态 `visibility:hidden` 并以 `transition:transform .18s,visibility 0s .18s` 延后失效、展开态立即恢复可见，`prefers-reduced-motion` 下 `transition:none` 使可见性即时生效。

边界：本次只验证几何可达与键盘可达，不验证写入语义；折叠 `<details>` 内的控件与 `.skip-link` 由键盘链路覆盖，未纳入逐点命中测试；窄屏下空测试库使部分页面可见控件很少（390 档 `prospective` 仅 2 个），真实数据量下的窄屏表现仍待验证；headless Chrome 单档 900px 高度、无真机触摸。多标签 Web Locks 竞争、注销/重启登录时序与 OS 服务进程重启等既有 R52 边界不变。

## 来源与恢复写入日志的前端面板分区（2026-11-05）

真实缺陷：来源族与恢复族按设计共用同一 IndexedDB 库 `dlt-source-write-journal` 的同一 `writes` 仓与同一服务端写入台账（`dlt/source_write_protocol.py` 的状态查询对 `source_write_requests`/`source_write_fences` 做 UNION），但只有恢复面板做了前缀过滤。一条停在 `submitted` 的 `recovery_prepare` 因此会出现在“前瞻与验证”页的来源面板中，并因 `operation.endsWith('correction')` 被标成“来源更正”，其“查询并封止原请求”接到 `/api/source-writes/fence`——该路由的操作白名单只接受 `source_review|source_correction`，服务端会以“该来源写入接口不接受此操作类型”拒绝。处置入口指向错误路由、标签与所属族不符，属可用性缺陷，不破坏台账。

修复：`prototype/app.js` 的来源面板渲染器补 `.filter(x=>x.operation.startsWith('source_'))`，与恢复面板的 `recovery_` 过滤对称；另修正来源面板与滚动计划面板把 `Array.map(...)` 直接插进模板而未 `.join('')` 造成的逗号相连与破碎 HTML。产品改动仅两行，未改 `dlt/` 服务端代码。

证据：新增 `tests/test_source_recovery_journal_panel_partition_localserver_browser.cjs`（真实 headless Chrome + 真实 `LocalServer` + 真实 IndexedDB，定向 1/1 通过并连续两次绿）。用产品自身模块 `window.SourceWriteJournal.browserStore/indexedDB` 与 `digest()` 注入三条真实形状记录，面板由产品自身 3 秒刷新循环驱动（`app.js` 是 IIFE，测试无法调用其内部函数）。断言含：来源面板恰两条且标签与各自请求键一一对应、恢复键不在其文本或 innerHTML 中、按钮只绑定来源键、数据页恢复面板恰一条并标注“准备候选”且不含来源键、`Page.reload` 后两族记录仍从真实存储分别恢复、每条记录 `JSON.stringify` 都不含 `password`、渲染期间对六条写入/封止路由零 POST、收尾 `/api/integrity` 为 `passed`。三处产品变异（去来源过滤、去 `.join('')`、反转恢复过滤）各被指定断言杀死，产品文件逐字节复原。同批 `node --test tests/*.cjs` 为 158 项 / 148 通过 / 0 失败 / 10 跳过；既有 `tests/test_source_write_journal_localserver_browser.cjs` 仍 1/1 通过。

边界：本轮记录由测试注入真实存储，不是真实恢复表单提交产生，故不代替恢复族的真实表单端到端浏览器恢复与服务重启恢复证据；只覆盖单标签，未覆盖 Web Locks 多标签竞争、`onblocked`/`onversionchange`；滚动计划面板只补了分隔符，仍无独立分区用例；“渲染不产生写入 POST”仅对面板渲染成立。

## 加密快照恢复写入的真实 Chrome 表单提交、进程重启恢复与关联重试（2026-11-06）

真实缺陷（本轮由浏览器用例暴露并修复）：`prototype/source-write-journal.js` 的 `browserStore.listSummaries()` 只返回 `{version, operation, request_key, request_sha256, retry_of, phase, submission_state, created_at}` 这八个索引字段，而 `coordinator.list()` 优先使用它。恢复面板的点击处理器却写成 `x = (await j.list()).find(v => v.request_key === key)` 并随后 `Object.entries(x.request)` 回填表单，`x.request` 恒为 `undefined`，于是“继续原请求”和“换新目标关联重试”两个处置入口都抛 `Cannot convert undefined or null to object`，只在 toast 里显示“恢复请求核对失败：…”，重试按钮更会静默退化为一次不带 `retry_of` 的新 `begin`——服务端会接受它，形成一条与封止原请求无关联的重复候选，正是 R52 合同禁止的形状。来源面板的同类处理器只把键传给协调器，不读 `request`，因此不受影响。

修复：协调器新增 `async get(key){const x=await store.get(key);return x?valid(x):null;}`（复用既有的 `valid()` 白名单与口令检查，按 `request_key` 取回完整记录）；`prototype/app.js:302` 的恢复面板处理器改为 `x = await j.get(key); if (!x) throw new Error('找不到本机恢复写入记录，请重新填写恢复表单');`，后续回填逻辑不变。产品改动共两文件、三行（`git diff --stat prototype/` 为 `app.js | 2 +-`、`source-write-journal.js | 1 +`），未改 `dlt/` 服务端与 HTTP 合同。

证据：新增 `tests/test_recovery_write_journal_localserver_browser.cjs`（真实 headless Chrome + 真实 `LocalServer` + 真实 IndexedDB，673 行）与 `tests/seed_recovery_browser.py`（75 行，从浏览器测试的真实 SQLite 生成一个真 `.dltbak` 快照，写入经 `protect_private_directory` 保护的 `restore/` 目录，`--verify` 直接读 `source_write_requests`/`source_write_fences`/`source_write_retries` 台账、每个候选库的 `recovery_quarantine` 与 append-only `recovery_write_receipts`）。三阶段连续两次绿（约 71 秒、68 秒），定向 1/1 通过：

- 阶段 1：用产品自身的“准备隔离恢复候选”表单提交 `recovery_prepare`（口令字段由测试写入真实表单，走产品自己的 `submitRecoveryForm`），`Fetch` 在响应阶段拿到 200 后 `failRequest(ConnectionReset)`。本机副本落为 `submitted` 且 `submission_state` 不是 `not_sent`，`request` 恰为 `{source, destination, acknowledge}`、`body` 与 `request` 逐字段相等、序列化文本不含 `password`，而出站体确含口令并复用了同一 `request_key`；服务端台账恰一条 `result.status = prepared`、恰好一个候选明文文件且 `quarantined = true`、库内回执与键/操作/摘要一致。随后 `LocalServer` 以新 OS 进程（PID 断言不同）在同一端口同一 SQLite 上重启并 `Page.reload`：面板按原键恢复为 `accepted`、`server_result.status = prepared`、仍无口令，`prepare` 到达次数仍为 1（重载不重发），恢复出的记录只暴露查询与“核实成功清理”两个操作；直接状态查询回显同一 `accepted` 回执。清理后本机副本为空、面板文本收敛为空，但服务端台账与候选文件仍在（append-only）。
- 阶段 2：把请求在离开浏览器前切断（`arrivals` 恒为 1、无回执、第二个候选文件确不存在）后，连点两次“查询”使 `attempts.prepare` 仍为 2 且到达数不变，证明未知请求的核对不会变成重发；“查询并封止原请求”经 `clickUntilSent` 送达恰一次，本机副本转 `fenced`，台账恰一条封止且 `request` 与本机副本一致、阶段 1 的接受台账未被触碰。再点“换新目标关联重试”，每一轮都先断言表单已由封止副本重新装载（`source`/`destination` 与封止行逐字相等）才提交，重试成功落为第三个候选，台账恰一条 `retries = {request_key, retry_of: 封止键, operation: recovery_prepare}`、接受台账共两条、被放弃的目标始终不存在、重试候选同样隔离且携带自己的回执；面板同时两条，操作区恰为 `check×2/dismiss/retry`，文本不含口令。
- 阶段 3：再一次 `Page.reload` 后两条本机副本仍在且相位为 `accepted`/`fenced`、到达次数不变、都无口令，`/api/integrity` 为 `passed`。

变异检验：把 `app.js` 该行还原成 `(await j.list()).find(...)` 后，用例在 112 秒内以“关联重试未指向封止请求”失败，证明新断言承载产品缺陷而非自证通过；产品文件随后逐字节还原（备份删除）。同批 `node --test tests/*.cjs` 为 159 项 / 148 通过 / 0 失败 / 11 跳过（约 1.74 秒，跳过项为按环境变量自我门控的真实浏览器用例），上一轮的分区用例 `test_source_recovery_journal_panel_partition_localserver_browser.cjs` 仍 1/1 通过（约 67.6 秒）。调试期间测试自身修掉三处会伪造绿灯的写法：响应阶段的 `Fetch` 暂停必须用 `continueResponse` 释放（此前用 `continueRequest`）、重试预填断言在表单残留上一次值时会空洞成立（改为逐轮要求与封止行逐字相等）、单次乐观点击把页面内失败当成网络问题（改为 `clickUntilSent` 轮询并以页面 toast 为证据）。

边界：仍是单标签页，未覆盖 Web Locks 多标签竞争、`onblocked`/`onversionchange`；重启的是用例自己拉起的 `LocalServer` 子进程，非注册为系统服务的实例；本轮真实浏览器证据只到 `prepare-candidate`，同清单下一小节的激活用例补齐了 `recovery_activate`；服务端 `dlt/` 代码未改动，故未重跑 Python 全量回归。

## 加密快照激活候选的真实 Chrome 表单提交、进程重启恢复与换新目标关联重试（2026-11-06）

新增 `tests/test_recovery_activate_journal_localserver_browser.cjs`（764 行），把恢复族剩下的那条写入 `recovery_activate` 补到与 `recovery_prepare` 同等的真实证据级别；`tests/seed_recovery_browser.py` 的 `--verify` 相应扩展，除 `candidate*.sqlite` 外再枚举 `restored*.sqlite` 的隔离标记与 append-only 回执。产品代码本轮零改动（上一轮的小节缺陷修复已在同日的 `get()`/`app.js:302` 提交中，`git diff --stat prototype/` 在本轮结束时为空）。

真实 Chrome + 真实 `LocalServer` + 真实 IndexedDB 下的形状：阶段 1 先用产品自己的“准备隔离恢复候选”表单正常准备一个候选（不切断），断言服务端台账恰一条 `prepared`、候选文件 `quarantined = true` 且只带准备回执，再断言产品把新候选路径自动交给“只读复核候选”与“生成新的可运行副本”两个表单，而激活目标位仍必须由操作者填写——后续激活因此由真实机器状态驱动，不是测试自己拼的路径。阶段 2 提交 `recovery_activate` 并在响应阶段取得 200 后 `failRequest(ConnectionReset)`：本机副本落 `submitted`、`submission_state` 不是 `not_sent`、`request` 恰为 `{candidate,destination,acknowledge,enable_restored_plans}` 四字段、`body` 与之严格相等；激活表单根本没有口令字段，出站体也不含 `password`（这是与准备路由不同的合同点：激活只读已解密的明文候选，不再需要口令），而候选文件字节与恢复副本文件都是真的：恢复副本存在、非隔离、大小非零、携带“准备 + 激活”两条回执且激活回执与本机键/摘要一致，候选保持隔离并只保留自己的准备回执，台账 `result.status = restored_copy_ready`、封止与重试表为空。阶段 3 先在重启前做“核实后清理”：本机副本与面板归零而恢复副本文件与两条 append-only 台账仍在；再用新 OS 进程（PID 断言变化）同端口同 SQLite 重启并 `Page.reload`，被切断的激活按原键恢复为 `accepted`、`server_result.status = restored_copy_ready`、面板标注“激活候选”、POST 到达数不变、重启后再做一次完整性与“不新增恢复副本”核对，页面直查 `/api/recovery-write-status` 回显同一 `accepted`。阶段 4 的确定未到达形状：请求阶段 `ConnectionRefused`，`attempts.activate` 增到 2 而 `arrivals.activate` 停在 1，第二个恢复副本文件确实不存在、台账不增；两次“查询状态”都不变成重发；“查询并封止原请求”恰送达一次，台账落恰一条 `recovery_activate` 封止且其 `request` 与本机副本一致、已接受的激活台账未被触碰。阶段 5 用面板的“换新目标关联重试”，每一轮先断言表单已由封止副本重新装载（候选与目标逐字相等）才提交，重试落为第三个恢复副本，台账 `source_write_retries` 恰一条 `{新键 → 被封止键, operation: recovery_activate}`、接受台账共三条、被封止的目标始终不存在、新副本同样非隔离且带自己的激活回执，面板两条并操作区恰为 `check×2/dismiss/retry`；再次 `Page.reload` 后两条本机副本仍在且相位 `accepted`/`fenced`、均为激活写入、到达计数不变、均不含口令，清空存储后面板归零而台账保持 3 请求/1 封止/1 重试，`/api/integrity` 为 `passed`。

证据稳定性：加固后连续三次绿（约 67.6 / 64.4 / 73.7 秒），同批 `node --test tests/*.cjs` 为 160 项 / 148 通过 / 0 失败 / 12 跳过，同日准备族用例 `test_recovery_write_journal_localserver_browser.cjs` 在用例改造后仍 1/1 通过（约 57.6 秒，证明 `--verify` 扩展没有回归它）。变异检验：把 `prototype/app.js:302` 由 `j.get(key)` 还原成 `(await j.list()).find(...)`（即恢复到“索引摘要不含 request”的缺陷状态），本用例在 120 秒内失败于阶段 5，12 轮全部报 `恢复请求核对失败：Cannot convert undefined or null to object` 并因“表单未被封止副本重新装载”而拒绝提交——证明这条真实重试路径与准备族同样被该缺陷打死，且逐轮装载核对不是空断言；产品文件随后逐字节复原（`git diff --stat prototype/` 为空）。

一处未定位的稳定性事实（测试脚手架，不是已证实的产品缺陷）：加固前的那次运行在阶段 1 就失败——准备行在 30 秒轮询窗口内没有转成 `accepted`。据此加固为三件事：每次表单提交前显式等待 `document.body.dataset.serverStatus==='verified'`（避免落在 3 秒刷新自认“连接不确定”的窗口里，那会让 `begin` 直接把副本记成确定未发送而根本不发出请求）、准备行若真的停在 `not_sent` 就改点产品自己的“继续原请求”控件恢复（仍然只让服务端收到一次写入，且不使用例自己伪造新提交）、轮询失败时把页面面板、toast、表单状态与本机记录一并写进错误信息。加固后三次运行均未复现，但根因未被直接证据锁定，因此记录为未定位的时序观察。

边界：只有单标签页（多标签 `dlt-source-write:*` Web Locks 竞争已由下一小节的两个真实标签页用例补齐，同时暴露并修复了该族锁名退化的一处缺陷）；`onblocked`/`onversionchange` 仍无独立用例；重启的是用例自己拉起的 `LocalServer` 子进程，不等于 Windows 服务或计划任务重启；只读复核路由（`inspect`、`verify-candidate`、`verify-restored-copy`）仍无独立真实浏览器用例；口令下载路由的响应丢失未覆盖；`dlt/` 服务端代码未改动，未重跑 Python 全量回归（`--verify` 的改造由本族四次真实台账读取实际执行验证）。阶段 7 继续标记进行中，Windows 干净环境安装与启动、登录启动与注销时序、桌面/窄屏页面验收与 AC01—AC79 整体验收仍未完成。

## 恢复写入族两个真实 Chrome 标签页的 Web Lock 竞争（2026-11-06）

新增 `tests/test_recovery_multitab_locks_localserver_browser.cjs`（595 行，`timeout: 420000`），闭合上一节“只有单标签页”的缺口，并在过程中发现且修复恢复族 Web Lock 锁名退化的一处真实产品缺陷。脚手架形状：headless Chrome 只把命令行首个 URL 绑成标签页，第二个页面必须走浏览器级 `Target.createTarget`；两个标签页用 `?tab=a#data` 与 `?tab=b#data` 区分（`dlt/app.py` 按 `urlsplit(self.path).path` 路由、`app.js` 忽略 `location.search`，所以仍是同一个数据页）；每个标签页各自一条 DevTools WebSocket、各自的出站请求计数与请求体记录；标签页 A 的 `prepare-candidate` 在**请求阶段**被 `Fetch` 暂停且故意不释放，用它把 Web Lock 与本机副本长时间按住，标签页 B 只计数、一律放行，因此 B 的计数为零就等于“该页什么都没发出去”。

缺陷与修复：`prototype/source-write-journal.js` 的 `begin`、`check`、`continueOriginal`、`fence` 四处把 `api.objectKey(operation,request)` 的返回值直接当作 `locked()` 的锁名，而恢复族的实现（`prototype/app.js:299`）是 `async` 函数，于是锁名退化为 `String(Promise)` 即 `[object Promise]`——整个恢复族（`recovery_prepare` 与 `recovery_activate` 全部）在浏览器里只有一把全局锁：任何一个在途写入都会让另一个标签页对**完全无关的目标路径**收到“同一来源对象正在其他页面处理”，并且拒绝发生在写本机副本与发请求之前，既不新增副本也不产生任何 POST。对照事实：来源复核族的 `objectKey`（`app.js:291`）是同步函数，从未受影响；纯替身层 `tests/test_source_write_journal_browser.cjs:138` 的 `objectKey` 也是同步的，因此该层的假锁实现把这个 async/sync 合同差异完全掩盖了。修复只有四个词：四处改为 `await api.objectKey(...)`（对同步实现同样成立），只动前端库，`dlt/` 未改。

承载性证据就是“修复前后同一条断言”：修复前那次运行（`.tmp/recovery-browser/mt3`）在阶段 2 失败，失败消息把三件事钉在一起——表单状态逐字为 `结果待核实：同一来源对象正在其他页面处理`、该标签页 `counts.prepare === 0`（没有任何请求离开页面）、本机存储仍只有 `candidate-mt-1` 这一条 `submitted` 副本；补上 `await` 后连续两次整用例通过（`mt5` 56.5 秒、`mt6` 60.0 秒，`stage: final: passed`）。中途还修掉两处会自己造假的测试写法：其一是 `b.poll` 拿的是过期条目对象（`secondStart.entry.phase` 永远是首轮读到的 `submitted`，改成每轮重新 `rowFor`）；其二是把页面的在途文案 `正在执行本机恢复操作…` 也当成“失败信号”，导致第一轮就退出（改为只有非在途、非空的终态文案才算落定，并在提交前清空 `[role=status]`、逐字核对 `busy/destination/valid`）。

六个阶段全部只走产品自己的表单、面板与 3 秒刷新回路，测试不向存储注入任何记录。阶段 1：A 的被按住请求证明出站体真的带口令、`counts.prepare === 1`、候选文件不存在、服务端台账四类全空、本机唯一副本为 `submitted` 且 `submission_state === null`、副本原文不含口令；随后用 A 页面对**自己**这条在途对象点“查询状态”也必须得到同一拒绝，这一门同时证明在途写入确实持有该对象锁，并排除“后台标签页延迟授予”之类的假竞争。阶段 2：B 从共享 IndexedDB 读到同一条 `submitted` 副本（同 `request_key` 与 `request_sha256`）并渲染出别的标签页那一行（不清空）；B 对这条对象各点两轮“查询并封止原请求”与“查询状态”，两轮都得到逐字的 `恢复请求核对失败：同一来源对象正在其他页面处理`，同时 `counts.fence === 0`、`counts.prepare === 0`、台账 `fences` 仍为空、副本相位不变；B 用完全相同的三字段内容再提交一次同样被拒且不新增副本（`journal(b).length === 1`）；换一个目标路径 `candidate-mt-2.sqlite` 提交就必须成功——本机副本先出现再转 `accepted`、`server_result.status === 'prepared'`、`counts.prepare === 1`、两条副本共用同一个对象仓、面板两行并排、A 那条仍是 `submitted` 且 A 的目标文件仍不存在。阶段 3：释放 A 被暂停的请求后，A 的**原请求键**直接转 `accepted` 且 `counts.prepare` 仍为 1（释放只让服务端收到那一次写入，绝不重发），候选文件真实创建；B 经共享存储收敛为两条 `accepted`；台账恰两条回执、逐条与本机摘要绑定、`result.status === 'prepared'`、`fences` 与 `retries` 为空、两个候选都 `quarantined = true` 且各自只带自己的准备回执。阶段 4：B 再提交与 A 完全相同的内容时命中已 `accepted` 的本机副本，只做状态查询，不再发出 prepare POST、不新增副本、台账仍两条。阶段 5：同一个“查询状态”控件此刻必须成功且不再出现竞争文案，也不得把已接受副本降级。阶段 6：B 用面板“核实后清理”清掉两条副本后，A 的本机存储同时归零、A 的面板随之清空，而台账保持 2 请求 / 0 封止 / 0 重试、两个候选文件仍在、`/api/integrity` 为 `passed`。

两项新的浏览器测量事实（探针 `.tmp/probe_hidden_locks.cjs`）：其一，这套 headless Chrome 的 `navigator.locks.query()` 在锁确实互斥时仍报 `held:[] / pending:[]`——同页自竞争与跨页竞争都实测为拒绝，但 query 一律为空，因此本用例完全不使用 query()，竞争只以行为证据断言（页面自己的拒绝文案 + 被拒标签页的请求计数 + 本机副本数量）；据此，其余九个 `*_localserver_browser.cjs` 里的 `waitForJournalIdle` 式守卫实际从未等待过任何东西，是应清理的空断言，也很可能是此前一次未定位 flake 的来源。其二，可见性反直觉：命令行首个标签页在 headless 里是 `document.visibilityState === 'hidden'`，而 `Target.createTarget` 新建的标签页是 `visible` 且 `hasFocus()`；对未竞争的锁两者用 `{ifAvailable:true}` 都立即拿到授予（`Target.activateTarget`、`Page.setWebLifecycleState:'active'`、`Emulation.setFocusEmulationEnabled` 三种手段都不改变结果），所以竞争行为与后台节流无关，本轮竞争证据不依赖标签页可见性。

边界：`onblocked` 在本族仍不可达——产品在 `locked()` 里用 `{ifAvailable:true}` 永不排队，且恒以版本 1 打开暂存库；而 `browserStore.open()` 的 `onversionchange`（含 `opening` 缓存重置）与版本冲突期间的读写行为，已由下一小节的阶段 7 补齐；两个标签页同属一个浏览器进程与一个用户配置目录，未覆盖跨浏览器进程或跨配置文件；锁名退化只在前端，服务端从不按对象串行，跨进程写入的互斥仍依赖 SQLite 事务与请求键唯一约束；本轮未覆盖 `recovery_activate` 的多标签竞争（同族单标签用例覆盖其封止与关联重试）。产品库改动后，同族准备用例 `test_recovery_write_journal_localserver_browser.cjs` 复跑 1/1 通过（69.6 秒），激活用例 `test_recovery_activate_journal_localserver_browser.cjs` 复跑 1/1 通过（68.0 秒）。同批 `node --test tests/*.cjs` 为 161 项 / 148 通过 / 0 失败 / 13 跳过（浏览器族按环境变量自我门控）。阶段 7 继续标记进行中，Windows 干净环境安装与启动、登录启动与注销时序、桌面/窄屏页面验收与 AC01—AC79 整体验收仍未完成。

## 恢复写入族共享暂存的版本冲突与本页面自竞争拒绝（2026-11-06）

`tests/test_recovery_multitab_locks_localserver_browser.cjs` 从 6 个阶段扩到 8 个（799 行，标题改为 contend per destination on the Web Lock and survive a store version change），新增的两个阶段各自暴露并修复了一个真实缺陷。

缺陷二（本轮修）：`prototype/source-write-journal.js:20` 的 `check()` 把整段服务端状态查询放在 `locked(objectKey,...)` 里，而 `prototype/app.js:301` 的面板刷新每 3 秒对每条本机副本调用 `check()`；`locked()` 用 `{ifAvailable:true}` 不排队，于是**只有一个标签页时**，操作者对同一目标的提交只要落进刷新查询的往返窗口，就会被拒并在表单上显示 `结果待核实：同一来源对象正在其他页面处理`——而此时并没有第二个页面参与。上一小节阶段 4 那次"复用已接受副本的提交被拒、90 秒轮询超时、被拒标签页 `prepare` 计数没有增加"的运行就是这个窗口，不再算未定位 flake（更早那次的观测症状是停在 `not_sent`，与本缺陷文案不同，不并入结论）。修复把锁只留给会改状态的段落：`check()` 先在锁外做 `state(x)`，`unknown` 直接返回原摘要不发写；确有终态时在锁内**重新** `store.get(key)` 再回写，避免用查询前读到的旧行覆盖并发提交的结果。该并发是安全的：`dlt/source_write_protocol.py:115` 对未知请求键返回 `{status:'unknown'}` 且不改服务端任何状态，只读查询既不会双写也不会封止，而两个写入者落盘的都只会是服务端已确认的终态。由此确定的合同是：改动类操作（写、续发、封止，以及把核对结果回写本机）仍按对象互斥并立即拒绝；只读核对既不排队也不该被拒。

阶段 7 证据（版本冲突）：阶段 6 清空共享暂存后先由 A 正常准备出 `candidate-mt-3.sqlite`，并在提升版本前用 4 秒窗口证明页面刷新确实在发状态查询（否则"提升后零查询"是空断言）。B 用 `indexedDB.open(name, 2)` 提升版本，12 秒上限内实测拿到 `version=2`、`objectStoreNames=['writes']` 且事件序列恰为 `upgrade:1->2`——这条提升**只有产品自己在 `onversionchange` 里关闭连接并把 `opening` 缓存重置为 null 才可能完成**（`prototype/source-write-journal.js:7`），因此该断言直接承载 `onversionchange` 分支。随后两个页面的 `browserStore().list()` 都以同一句 `The requested version (1) is less than the existing version (2).` 失败（同一数据库、且没有把冲突伪装成空日志），面板改为 `恢复待确认记录读取失败：<...version...>` 且不再显示请求键；冲突存续期间基线稳定后的 10 秒（三次刷新）里 `status` 计数零增长、`prepare` 计数不变、`fence` 为 0，即既不盲目重发也不擅自封止。关闭 v2 连接并 `deleteDatabase` 后，产品能重新打开并按原键写入 `candidate-mt-4.sqlite`，本机只剩这一条副本，而服务端台账保有全部 4 个目标各一条回执（含冲突中失去本机副本的第三条）、`fences` 为空、`/api/integrity` 为 `passed`。`onblocked` 在产品自有路径上仍不可达：版本恒为 1、`onversionchange` 立即关闭、`locked()` 永不排队；本轮用它做的是 `deleteDatabase` 的超时兜底而非断言。

阶段 8 证据（新合同的直接断言）：拦截器新增 `statusHold` 开关（`tests/test_recovery_multitab_locks_localserver_browser.cjs:263`），把 A 自己刷新循环发出的状态 GET 停在请求阶段，先确证它真的在飞，再提交同一目标：表单进入 `正在执行本机恢复操作…` 且 `busy==='true'`（说明它拿到了锁、在等自己的核对结果），4 秒后既没有竞争文案也没有任何 `prepare` POST；释放后按复用完成，不发第二条 POST、本机仍 1 条、台账仍 4 条，全程 B 的 `prepare` 计数一次都没动——即"其他页面"确实是空的。同一写法也前移进阶段 1 当作门禁：写入在飞时本页 `查询` 必须得到真答复且不改状态、不触碰任何写路由，而 `封止`（改动类）仍被拒且 `fence` 计数为 0；阶段 2 里另一页对同一在飞对象的只读查询同样不再被拒，两条写路由计数仍为 0。`dlt/` 服务端代码本轮零改动。

用例自身修掉的三处会伪造绿灯或误报的写法：阶段 7 的"零状态查询"基线原先在提升瞬间取，会把提升前已发出的在飞请求算成违规，改为提升并稳定 4 秒后再取；`deleteDatabase` 的求值表达式原写成 `(async () => await new Promise(...)()`，少一个右括号，页面报的是 `SyntaxError: Unexpected end of input`（来自 `Runtime.evaluate` 而非产品），说明跨 DevTools 的多行表达式必须真跑过一遍才算数；阶段 1 原先用 `查询` 作为"锁确实被持有"的门禁，在新合同下它不再是竞争者，改用 `封止`。

连带回归：产品库 `check()` 改动后，`test_recovery_write_journal_localserver_browser.cjs` 1/1 通过（66.0 秒）、`test_recovery_activate_journal_localserver_browser.cjs` 1/1 通过（77.3 秒）、`test_source_recovery_journal_panel_partition_localserver_browser.cjs` 1/1 通过（65.8 秒），而 `test_source_write_journal_localserver_browser.cjs` 连续两次稳定失败在 15.9/15.7 秒，报 `product correction form is invalid` 且 `new` 为空——把 `check()` 还原后它 21.6 秒通过，说明是本用例的等待信号错了：`prototype/app.js:1057` 的 `prepareSourceCorrection()` 是同步用 `backend.reviews` 缓存拼 `<option>`，该缓存靠 `prototype/app.js:1609` 的 3 秒 `setInterval` 刷新，而用例在点击"核实后清理"后只轮询到 IndexedDB 副本消失（`store.remove` 先落地、`refreshBackend()` 还没回来）就打开更正表单，选中不存在的 option 会静默读成空值；改动前它只是靠锁带来的额外延迟侥幸赶上。修法是用产品自己的控件反复打开表单，直到 `old` 与 `new` 两个下拉真的同时提供原复核与替代复核（150 轮上限），再展开 `<details>` 填写提交。加固后该用例在"改后产品"下 1/1 通过两次（22.3 / 22.0 秒），在"改前产品"下同样 1/1 通过（22.4 秒），证明这条修改与时序耦合无关、不是把用例迁就产品。同批 `node --test tests/*.cjs` 为 161 项 / 148 通过 / 0 失败 / 13 跳过（约 1.59 秒）。

变异检验：把 `prototype/source-write-journal.js:20` 用 `git checkout` 还原成改动前状态后，多标签用例在 60.0 秒失败于阶段 1，报错逐字为 `the page refused its own read-only query while writing: "恢复请求核对失败：同一来源对象正在其他页面处理"`——新断言承载的是产品缺陷而不是自证通过；产品文件随后逐字节复原（`git diff --numstat` 对该文件只有 1 行增删）。修复后 8 个阶段连续三次绿（93.2 / 92.6 / 91.2 秒）。

边界：同类缺陷当时在另一套库里没动——`prototype/paper-write-journal.js:19` 的 `check()` 和 `:24` 的 `dismiss()` 同样把状态查询整段放进对象锁（拒绝文案是 `该对象正在其他页面核对请求`），已由下一小节修复并取证。同时更正上一小节写宽了的一句：真正每 3 秒调用 `check()` 的刷新循环实测只有五处——`prototype/app.js:279` 与 `:280`（组合生成/收益评估与本机快照导入共用同一套日志）、`:284`（纸面结果）、`:301`（恢复写入）、`:303`（来源复核）；滚动计划 `:305`、实验关闭 `:730`、固定评估 `:686`、来源声明 `:757`、预留 `:777`、研究写入 `:935`、更新计划 `:331` 等刷新循环并不调用它，这些族的锁内网络查询（`prototype/rolling-plan-write-journal.js:36`、`prototype/prospective-closure-write-journal.js:26`）因此只在操作者对同一面板里同一对象连点两个按钮时才可能自竞争（点击处理只禁用被点中的那个按钮），属于同一类但不同暴露强度，记为待办而非本轮改动。其余边界不变：`onblocked` 在产品自有路径上不可达、两标签页同属一个浏览器进程与一个用户配置目录、未覆盖 `recovery_activate` 的多标签竞争与只读复核三条路由、重启的仍是用例自己拉起的 `LocalServer` 子进程。阶段 7 继续标记进行中，Windows 干净环境安装与启动、登录启动与注销时序、桌面/窄屏页面验收与 AC01—AC79 整体验收仍未完成。

## 纸面结果写入族把只读核对移出对象锁（2026-11-06）

缺陷与可达性：`prototype/paper-write-journal.js:19` 的 `check()` 把一次 `GET /api/paper-results/write-status` 整段放在 `locked(objectKey(x))` 里，而 `prototype/app.js:284` 的 `refreshPaperWriteJournal()` 会对每一条待确认记录调用它，且它挂在 3 秒一次的 `refreshBackend()` 链上（`app.js:414` 的 `#data` 分支和 `app.js:416` 的 `#prospective` 分支都会走到）。于是单个页面就能用自己还没回来的只读核对占住该奖期的锁，操作者这时点面板上的"核实后清理"会被 `app.js:285` 的点击处理立即拒绝，提示逐字为 `写入请求核对失败：该对象正在其他页面核对请求`——这台机器上并没有第二个页面。这与提交 8331704 修掉的来源族缺陷是同一形状，只是锁名换成 `String(request.issue)`、拒绝文案换了一套。

修复沿用同一条合同：改变状态的操作（写入、重发、封止、清理本机副本）继续按对象互斥并立即拒绝，只读状态查询任何时候都不取锁、不被拒绝、也不被归咎于其他页面；服务端 `write-status` 对不认识的 `request_key` 返回 `unknown` 且不改任何状态，所以锁外查询是安全的。改动后 `check` 先在锁外查状态，`unknown` 就原样返回本机副本，只有确实要把 `accepted`/`fenced` 落盘时才取锁，并在锁内重新 `find(key)` 之后再写，避免用锁外的旧快照覆盖或复活记录。顺带修掉 `find()`（`:15`）的一处死代码：原来写作 `valid(await store.get(key))`，缺失记录会先被 `valid` 判成 `本机纸面结果请求无法核验`，紧随其后的 `找不到本机纸面结果请求` 永远不可能出现；改为先判空再校验。这不是措辞问题——修复后的 `check` 正是靠这条消息把"操作员刚清掉了副本"与"副本损坏"分开，而改动前那次挂起的 `check` 在副本被清掉之后会用锁外快照 `store.put` 把它复活。面板每条 `check` 本来就包在 `app.js:284` 的条目级 try/catch 里，所以这条失败不会把整块面板打成"读取失败"。

证据分两层。第一层是新增的 `tests/test_paper_write_journal_locks_browser.cjs`：真实 headless Chrome、真实 `navigator.locks`、真实 IndexedDB `dlt-paper-write-journal`，替身只承担 HTTP 与 `objectKey`（同步实现，与 `app.js:283` 一致），竞争用页面内的门控精确挂起"某一条记录的查询"。三段都是行为断言：阶段 1 同一奖期的两个写入必然互斥——第二个被拒、服务端零次额外落库、零次状态查询、本机不留副本，而另一奖期的写入在同一把锁被占用时照样成功，直接证明锁是按对象而不是全局；阶段 2 挂起某条已接受记录的只读核对后，同对象的新写入与"确认后清理"都必须成功、本机副本必须真的消失、被挂起的那次核对释放后必须以 `找不到本机纸面结果请求` 如实失败而不是把副本写回来；阶段 3 重发在途时同对象的封止必须仍被拒绝，且 `fences===0`、本机 `phase` 未被偷改。改前该用例 2.3 秒失败于阶段 2，消息逐字为 `the page refused its own cleanup while its read-only status query was in flight: "该对象正在其他页面核对请求"`；改后 2.1 秒、2.3 秒两次通过。

第二层是真实产品端到端：扩展 `tests/test_paper_write_recovery_browser.cjs`（真实 LocalServer + 真 `app.js` 的 3 秒轮询 + 真实开奖冲突复核表单），在 CDP 请求阶段挂起产品自己发出的那条 `write-status` GET，先证明它确实挂住（`statusCount` 只在挂起模式装上之后才开始增长，且必须等到 `heldStatus` 落地），再点真实面板上的"核实后清理"。断言是：轮询期间 toast 一旦出现"正在其他页面"立即失败并引用原文；本机副本必须在挂起未释放时就消失；`postCount` 仍为 1（一次挂起的只读查询不得激起写入重发）；清理自己的状态查询必须发得出去；释放后再等 4 秒，副本不得复活；最后整条本机日志清空。还原产品文件后该用例 25.9 秒失败并引用 `写入请求核对失败：该对象正在其他页面核对请求`，修复后 36.0 秒通过，产品文件随后逐字节复原（`git diff --numstat` 对 `prototype/paper-write-journal.js` 只有 2 行增删）。

可复用的测量事实：`Fetch.enable` 的后一次调用会取代前一次的 patterns 集合，所以同一段用例里要同时给出响应阶段的 POST 与请求阶段的 GET，不能分两次 enable；请求阶段挂起的释放方法是 `Fetch.continueRequest`，响应阶段才是 `Fetch.continueResponse`；多段竞争用页面内门控（替身 `api` 里 `await` 一个由 Node 侧触发的 resolve）比 CDP 更好写，因为可以按 `request_key` 精确挂起，CDP 只能按 URL 匹配，而本族面板每 3 秒就打同一条路由。`navigator.locks.query()` 依旧不可依赖（沿上一小节的实测），本用例全程只用行为证据。

边界与下一步：`dismiss()`（`:24`）仍在锁内查状态，按合同允许（它是改变状态的操作），但它也会让"其他页面"这句误导话术在挂起的清理之后短暂出现在同页第二次点击上，未改；`objectKey` 在 `:17`、`:19`、`:20`、`:21`、`:24` 处仍未 `await`，今天 `app.js:283` 的实现是同步的所以不发病，但来源族已因同一写法付出过整族退化成一把全局锁的代价（提交 8b6676a），列为待办而不是本轮改动。优先级最高的下一个目标是 `prototype/pair-evaluation-journal.js:20`：它是同类模式里唯一还挂着真实 3 秒轮询且未修的族（`app.js:279` 与 `:280` 两个刷新循环都调它），锁名是 `x.request_key`，拒绝与断言形状可以直接复用本轮两个用例。纸面族仍未测跨浏览器进程或跨配置文件的竞争，也未测共享暂存的版本冲突。同批 `node --test tests/*.cjs` 为 162 项 / 148 通过 / 0 失败 / 14 跳过（约 2.55 秒，新增项是按环境变量自我门控的真实浏览器用例）。阶段 7 继续标记进行中，Windows 干净环境安装与启动、登录启动与注销时序、桌面/窄屏页面验收与 AC01—AC79 整体验收仍未完成。

## 生成与评估写入族把只读核对移出请求锁（2026-11-06）

缺陷与可达性：`prototype/pair-evaluation-journal.js:20` 的 `check()` 把 `GET /api/pair-evaluation-writes` 整段放在 `locked(x.request_key)` 里，而这一族被两个刷新循环按 3 秒轮询：`app.js:279` 的 `refreshPairEvaluationJournal()`（草稿生成、收益评估、模型选择三类，过滤掉 `bundle_import`）和 `app.js:280` 的 `refreshBundledImportJournal()`（快照导入一类），两者都挂在 `refreshBackend()` 链上。于是同一个页面可以用自己还没回来的只读核对，把自己这条请求的"确认后清理""继续原请求""封止原请求"和同奖期的新草稿全部挡下来，提示逐字为 `生成与评估请求核对失败：同一生成或评估请求正在其他页面处理`（`app.js:281` 的点击处理），而本机并没有第二个页面。形状与来源族（8331704）、纸面族（c0f378b）完全一致，锁名换成 `x.request_key`，拒绝文案换成第三套。

修复沿用同一条合同，改动两行：`check` 先在锁外查状态，`accepted`/`fenced` 之外原样返回本机副本，只有确实要落盘时才取锁并在锁内重新 `find(key)` 之后再写，避免用锁外旧快照覆盖或复活记录；`find()`（`:16`）原来写作 `valid(await store.get(key))`，缺失记录会先被 `valid` 判成 `本机生成与评估请求无法核验`，紧随其后的 `本机找不到这条请求` 是永不出现的死代码，改为先判空再校验——修复后的 `check` 正是靠这条消息把"操作员刚清掉副本"与"副本损坏"分开。本族比前两族多一处依赖：`begin()` 在锁内会对同内容旧记录调 `status()`（`:18`），这条查询仍在锁内，但它的持锁者是改变状态的操作本身，符合合同，未动。

证据同样分两层。第一层是新增的 `tests/test_pair_evaluation_journal_locks_browser.cjs`：真实 headless Chrome、真实 `navigator.locks`、真实 IndexedDB `dlt-pair-evaluation-journal`，替身只承担 HTTP 与 `begin()` 的锁名映射（按 `pair_create→target_issue`、`bundle_import→常量`、其余→操作名，与 `:18` 一致），竞争用页面内门控按 `request_key` 精确挂起查询。三段行为断言：阶段 1 同一 `target_issue` 的两个草稿必然互斥——第二个被拒、本机不留副本、服务端零次额外落库且零次状态查询，而 `bundle_import` 在同一把锁被占用时照样成功，证明锁按请求/目标而非全局；阶段 2 挂起某条已接受记录的只读核对后，同目标的 `begin` 与"确认后清理"都必须成功、副本必须真的消失、释放后那次核对必须以 `本机找不到这条请求` 如实失败而不是把副本写回来，`commits` 只允许因为那次新草稿而 +1、状态查询恰好两次（被挂起的一次与清理自己的一次）；阶段 3 重发在途时同请求的封止必须仍被拒绝，且 `fences===0`、本机 `phase` 未被偷改。改前该用例 1.9 秒失败于阶段 2，消息逐字为 `the page refused its own cleanup while its read-only status query was in flight: "同一生成或评估请求正在其他页面处理"`；改后 1.80 秒、1.73 秒两次通过。

第二层是真实产品端到端：扩展 `tests/test_pair_evaluation_write_journal_localserver_browser.cjs`，在 `pair_create` 那一次恢复里把原来直接点"确认后清理"的两行换成完整挂起场景——重新 `Fetch.enable` 给出三条响应阶段 POST 加一条请求阶段 `GET /api/pair-evaluation-writes*`，先等产品自己的轮询打到该路由（`statusQueries>0`，否则说明这条证据没接上真实轮询），记下基线后按 `key` 挂住属于这条记录的那一次查询，清空 `#toast`、`window.confirm=()=>true`，点真实面板 `#pair-evaluation-journal [data-pair-eval="dismiss"]`；断言是轮询期间 toast 一旦出现"正在其他页面"立即失败并引用原文、`postCounts.pair_create` 仍为 1（一次挂起的只读查询不得激起写入重发）、清理自己的状态查询必须发得出去（`statusQueries` 必须超过基线）、释放 `heldStatus` 后再等 4 秒副本不得复活。还原产品文件后该用例 24.1 秒失败并引用 `生成与评估请求核对失败：同一生成或评估请求正在其他页面处理`；修复后 46.3 秒与 44.6 秒两次通过，产品文件随后逐字节复原（`git diff --numstat` 对 `prototype/pair-evaluation-journal.js` 只有 2 行增删）。

连带回归与一条测量教训。把带浏览器环境变量的整批 `node --test tests/*.cjs` 一次跑起来时，`tests/test_source_write_journal_localserver_browser.cjs` 连续两轮失败：第一轮报 `:291` 的 `phase` 断言 `actual 'accepted' / expected 'submitted'`，第二轮该用例直接撞到 90 秒用例超时，同一批里另外八个真实浏览器用例也报 `DevTools WebSocket open timed out` 之类的超时。单独跑同一个用例是 21.5—23.4 秒通过，说明这是并发容量问题而不是产品缺陷：这批用例每个都要拉起真实 Chrome 加真实 LocalServer，十五个一起跑会把机器压垮，之前的"同批 162 项 2.55 秒"是因为那批根本没设浏览器环境变量、真实浏览器用例全部自跳过。`tests/test_source_write_journal_localserver_browser.cjs:287` 那条断言本身也确实是过度规定：它要求本机副本在被丢响应的那一刻仍可被读到 `submitted`，但 8331704 把来源族 `check()` 移出锁之后，产品自己的 3 秒轮询不再被第二个标签页的对象锁挡住，完全可以在用例读到之前就把副本核对成 `accepted`——同一份记录、同一个服务端事实（`:277` 已经断言全程只有一次 POST 到达服务端），两种相位都是正确行为。改为接受 `submitted` 或 `accepted` 并保留其余证据强度：丢响应后副本必须仍在、重启真实 LocalServer 并刷新页面后仍必须是 `accepted` 且面板必须给出"核实后清理"（`:316`、`:317`），最后仍要真的清空。教训记录成约定：真实浏览器用例要一个个跑（或最多两个），整批回归只跑不设浏览器环境变量的那条命令。

边界与下一步：`dismiss()`（`:24`）与 `begin()` 锁内的 `status()`（`:18`）仍按老形状把查询放在锁内，前者与纸面族同一待办，后者按合同是改变状态的操作本身；本族仍未测跨浏览器进程或跨配置文件的竞争，也未测共享暂存的版本冲突；阶段 3 只覆盖了 `bundle_import` 的封止竞争，`selection_decision` 的封止与 `retry()` 的关联重试未在本用例里出现。剩下的同类模式还有两处只在点击驱动路径上：`prototype/rolling-plan-write-journal.js:36` 与 `prototype/prospective-closure-write-journal.js:26`（此句的"只在点击驱动路径上"已被下一小节实测推翻：两族都挂在周期性刷新循环上）。同批 `node --test tests/*.cjs`（不设浏览器环境变量）为 163 项 / 148 通过 / 0 失败 / 15 跳过（约 1.72 秒）。阶段 7 继续标记进行中，Windows 干净环境安装与启动、登录启动与注销时序、桌面/窄屏页面验收与 AC01—AC79 整体验收仍未完成。

## 自动计划写入族把只读核对移出对象锁，并更正周期性核对的范围（2026-11-06）

先更正一条被前面小节写窄了的事实。`prototype/app.js:1609` 的 `setInterval(()=>{if(backend.ready)refreshBackend();else connectBackend();},3000)` 是主轮询，`refreshBackend()` 按页面把各写入日志的刷新函数逐个串起来：`:412` 回测页调 `refreshDeclarationWriteJournal()`、`refreshHoldoutWriteJournal()`、`refreshFixedEvaluationWriteJournal()`；`:414` 数据页调 `refreshPaperWriteJournal()`、`refreshBundledImportJournal()`、`refreshRecoveryWriteJournal()`；`:416` 前瞻页调 `refreshRollingPlanWriteJournal()`、`refreshSourceWriteJournal()`、`refreshPaperWriteJournal()`；`:417` 前瞻页调 `refreshFixedExperimentWrites()`；`:430` 生成页调 `refreshPairEvaluationJournal()`；`:437` 与 `:438` 在成功与失败两条分支上调 `refreshTaskWriteJournal()`（训练/回测页）和 `refreshUpdateWriteJournal()`（数据页）。另有三条独立的 5 秒定时器在 `:1248`：`refreshHoldoutWriteJournal()`、`refreshFixedEvaluationWriteJournal()`（均回测页）与 `refreshProspectiveClosureWriteJournal()`（前瞻/证据页）。逐条对这些记录调 `check()` 的循环在 `:126`（固定实验）、`:240`（任务）、`:279` 与 `:280`（生成与评估）、`:284`（纸面）、`:301`（恢复）、`:303`（来源）、`:307`（自动计划）、`:334`（更新计划）、`:689`（固定评估）、`:733`（实验关闭）、`:760`（来源声明，按 `entry.event_id`）、`:780`（排除范围）。因此实施计划里"全仓只有 `app.js:279`、`:280`、`:284`、`:301`、`:303` 五处刷新循环调用 `check()`，滚动计划、实验关闭、固定评估、来源声明、预留、研究写入、更新计划等族不调用它"这句是错的，纸面族与生成评估族两小节据它推出来的"其余族只在连点两个按钮时才自竞争"也同样偏窄；真相是几乎所有还在锁内查网络的族都挂在 3 秒或 5 秒轮询上。`prototype/research-write-journal.js:141` 的 `check(slot)` 也按槽位取锁并被 `app.js:954` 逐条调用，其锁内是否发网络请求本轮未逐行确认，列入待办。

缺陷与可达性：`prototype/rolling-plan-write-journal.js:36` 的 `check()` 原先把 `read(x)`（`:27`，一次 `GET` 状态查询）整段放在 `locked(first.operation+':'+objectKey)` 里，锁名按 `create`/`static_create` 用 `series_key:issue`、按 `registration_create` 用 `training_plan_id`、其余用 `request.id`，而 `app.js:307` 的 `refreshRollingPlanWriteJournal()` 在前瞻页每 3 秒对每条待确认记录调它一次，面板"查询状态"按钮（`app.js:309`）走的也是同一个 `check()`。于是单个页面能用自己还没回来的只读核对占住"某个系列的某一期"这把对象锁，操作者这时给同一期再登记一条计划，会被 `:25` 的 `locked()` 以 `ifAvailable:true` 立即拒绝，提示逐字为 `滚动训练计划请求核对失败：该计划正在其他页面核对，请稍后重试`（`app.js:309` 的 toast 前缀）——这台机器上并没有第二个页面。形状与来源族（8331704）、纸面族（c0f378b）、生成评估族（b12e8e8）一致，只是锁名换成"操作 + 业务对象"，拒绝文案换成第四套。

修复只改一行，沿用同一条合同：只读核对先在锁外 `read(first)`，非 `accepted` 就原样返回本机副本，只有确实要把终态落盘时才取锁，并在锁内重新 `store.get(key)` 之后再写，避免用锁外的旧快照覆盖别处刚写入的结果；顺带把 `valid(await store.get(key));if(!first)throw new Error('本机找不到该自动计划请求')` 这个永不成立的顺序改成先判空再 `valid`，否则缺失记录会先撞上 `本机自动计划请求无法核验`，而修复后的 `check` 正是靠 `本机找不到该自动计划请求` 这条消息把"操作员刚清掉副本"与"副本损坏"分开。本族的锁名本身还有一处不一致值得记进待办：`dismiss()`（`:38`）用的是 `locked(key)` 即请求键，而 `fenceOriginal`（`:31`）、`beginOperation`（`:34`）、`check`（`:36`）、`continueOriginal`（`:37`）用的是"操作 + 业务对象"，所以清理本机副本与该对象的其他操作今天并不互斥——这也是本轮用例里"挂起核对后清理仍成功"这条断言改动前也能通过的原因，它不是判据，判据是同对象新计划必须仍能提交。

证据是一层：新增 `tests/test_auto_plan_write_journal_locks_browser.cjs`，真实 headless Chrome、真实 `navigator.locks`、真实 IndexedDB `dlt-rolling-plan-write-journal`，替身只承担 `/_test/commit`、`/_test/status`、`/_test/fence` 三条 HTTP 路由，页面内直接构造产品协调器并在 `api.post` 里从 store 回读刚写入的 `canonical_request`，保证发给服务端的正是产品自己规范化过的请求体（`normalize()` 会把 `start_at`/`internal_deadline` 改写成 `+00:00` 并删掉 `confirmed`，替身若自造请求体就会在状态核对时被 `请求键对应内容不符，本机记录已保留` 挡下）。三段行为断言：阶段 1 同一 `series_key:issue` 的两个 `create` 必然互斥——第二个被拒、本机只留一条该对象的记录、服务端 `commits===2` 且 `statusQueries===0`（被锁拒绝的写入不得查询状态），而另一系列 `S2` 在同一把锁被占用时照样成功，证明锁按业务对象而非全局；阶段 2 用页面门控挂住某条已受理记录的 `check`，此后同系列同奖期的新计划必须提交成功（`beginError` 必须为空字符串——这就是改动前唯一失败的断言）、`dismiss` 必须成功且副本必须真的消失、被挂起的那次核对释放后必须以 `本机找不到该自动计划请求` 如实失败而不是把副本写回来，`commits` 只因那次新计划 +1、状态查询恰好两次；阶段 3 让 `continueOriginal` 的 POST 在途时，同对象的 `fenceOriginal` 必须仍被拒绝，且 `fences===0`、本机 `phase` 未被偷改、`commits` 只 +1。改后 1.56 秒、1.91 秒、1.67 秒三次通过；把 `prototype/rolling-plan-write-journal.js` 用 `git checkout` 还原后，该用例 1.80 秒失败于阶段 2，消息逐字为 `a read-only query blocked a new plan for the same series and issue: "该计划正在其他页面核对，请稍后重试"`，产品文件随后逐字节复原（`git diff --numstat` 对该文件只有 1 行增删）。

覆盖缺口：本族面板此前没有任何真实产品端到端的浏览器用例——`#rolling-plan-write-journal`（`app.js:305` 的 `refreshRollingPlanWriteJournal()` 渲染，按钮为 `data-rolling-write="check|continue|fence|retry|dismiss"`，点击处理在 `app.js:309`）在既有 `*_localserver_browser.cjs` 里从未被驱动，本轮证据只到"产品模块 + 真实锁 + 真实 IndexedDB"这一层，替身承担的是 HTTP。下一轮应补一个真实 LocalServer 版本：在 CDP 请求阶段挂住产品自己发出的那条自动计划状态 GET，再点真实面板按钮，把 3 秒轮询与点击的时序钉在真产品上。（该缺口已由下一小节闭合，并且正是在真产品上补测时才暴露出两个此前完全看不见的缺陷。）

边界与下一步：`dismiss()`（`:38`）与 `fenceOriginal`（`:31`）、`continueOriginal`（`:37`）的锁内查询按合同允许，但 `:31`、`:37`、`:38` 三处仍是 `valid(await store.get(key));if(!x)throw …` 的死代码顺序，失败信息会把"记录不存在"说成"记录无法核验"，未在本轮改动；本族仍未测跨浏览器进程或跨配置文件的竞争，也未测共享暂存的版本冲突；同类模式里仍挂在轮询上且未修的还有 `prototype/prospective-closure-write-journal.js:26`、`declaration-write-journal.js:124`、`fixed-evaluation-write-journal.js:148`、`holdout-write-journal.js:125`、`task-write-journal.js:146`、`update-write-journal.js:136`、`fixed-experiment-journal.js:161`，它们的拒绝文案同属 `…正在其他页面核对，请稍后重试` 一句。同批 `node --test tests/*.cjs`（不设浏览器环境变量）为 164 项 / 148 通过 / 0 失败 / 16 跳过（约 4.06 秒）。阶段 7 继续标记进行中，Windows 干净环境安装与启动、登录启动与注销时序、桌面/窄屏页面验收与 AC01—AC79 整体验收仍未完成。

## 自动计划族真实产品端到端补测暴露的两个只在被服务内容上才成立的缺陷（2026-11-06）

本轮把上一小节留下的覆盖缺口补上：新增 `tests/test_auto_plan_write_journal_localserver_browser.cjs`（464 行）与 `tests/seed_auto_plan_browser.py`，真实 headless Chrome 打开被服务的产品页 `/#prospective`，连真实 `LocalServer`（`tests/browser_local_server.py`）、真实 SQLite、真实 IndexedDB `dlt-rolling-plan-write-journal`、真实 `navigator.locks`、真实 3 秒 `refreshBackend` 轮询；播种脚本用 `test_rolling_policy` 的夹具建一个 `rolling_retrain_v1` 且未关闭的实验系列，使 26017 与 26018 两期都够格，并且刻意把日历复核的 `reviewed_at` 回填到一天之前——否则 `dlt/rolling_training.py:154` 的 `_time(calendar['reviewed_at']) > self._now()` 会让播种好的日历在真实墙钟面前自己不合格。补测过程中先后撞到两个真实产品缺陷，两者都只在"被服务的页面"这一层成立，此前所有替身层与 require 导入层证据都无法察觉。

缺陷一：create 族的规范化时间戳与服务端存的字节不相等。`prototype/rolling-plan-write-journal.js` 的 `normalize()` 原先用 `new Date(value.start_at).toISOString().replace(/Z$/,'+00:00')` 生成 `canonical_request` 里的时间戳，而 `toISOString()` 对整分钟的时刻必然写出 `.000`；服务端一侧 `dlt/prospective.py:28` 的 `_time()` 返回 `datetime.fromisoformat(...).astimezone(timezone.utc)`，`dlt/rolling_training.py:119` 把它 `isoformat()` 存进 `request_json`，而 Python 的 `isoformat()` 在微秒为零时不写小数部分。日志层 `read()`（`:27`）把 `JSON.stringify(stable(state.request))` 与 `canonical_request` 逐字符比对，于是回执永远不等，抛 `请求键对应内容不符，本机记录已保留`。关键在于 `send()` 不做这个比对：POST 正常成功、计划正常落库、面板照常显示"服务端已受理"，故障只在此后任何一次要读回执的动作上出现——`查询状态`（`check`）、`核实后清理`（`dismiss`）、`继续原请求`（`continueOriginal`）、`查询并封止原请求`（`fenceOriginal`）、`关联重试`（`retryFenced`）以及同内容重复提交（`beginOperation` 命中已有副本的分支）全部失败，toast 前缀是 `滚动训练计划请求核对失败：`。命中范围是三个 create 操作：`create`（`start_at`）、`registration_create`（`internal_deadline`）、`static_create`（两者都带），`cancel`/`retry` 不含时间戳因此不受影响；换句话说 R52 断线恢复在自动计划的整个创建族上对真实产品是失效的，而 HTTP 定向用例（`test_rolling_training_http.py` 等）从不构造 JS 侧字符串，所以一直是绿的。修复是新增 `stamp()`：`toISOString()` 后若以 `.000Z` 结尾就删掉整个小数段，否则保留毫秒，再补 `+00:00`，三个 create 操作统一走它。

缺陷二：静态白名单挡住了两个写入日志模块，被服务的页面根本加载不到它们。`prototype/index.html:26` 用 17 个 `<script src>` 加载前端模块，而 `dlt/app.py:72` 的 `ALLOWED_FILES` 缺 `rolling-plan-write-journal.js` 与 `training-search-journal.js`，`dlt/app.py:957` 对被挡住的名称统一回 404 `{'error': '未找到页面'}`。后果是真实产品里 `window.RollingPlanWriteJournal` 与 `window.TrainingSearchJournal` 恒为 `undefined`：按 `app.js:268` 与 `app.js:175` 的各自门禁，前者让前瞻页的自动计划面板按 `app.js:307` 的 catch 渲染成"待确认请求暂不可读取：本机滚动训练计划暂存不可用，操作未发送。"、`submitRollingPlan` 与自动登记提交全部失败，后者让训练页参数搜索在 `app.js:1566` 抛出 `本机参数搜索暂存不可用，未提交训练。`（这两句失败文案是按上述代码路径推出的，本轮实测到的逐字证据是用例自己的门禁消息 `the product auto plan journal module is not loaded on the page` 与那条 404 响应体）。修复是往白名单补这两个文件名，并新增一条通用守护 `tests/test_app.py::test_every_page_asset_is_served`：抓取被服务的 `/` 里所有 `src=`/`href=` 指向的 `.js`/`.css` 名称，断言数量大于 10 且逐个 `GET` 必须 200，失败消息直接引用被挡的名字与响应体开头——补 `rolling-plan-write-journal.js` 后正是这条守护立刻指出第二个漏网的 `training-search-journal.js`，不需要为每个模块单独写用例。

证据分两层。第一层是新增的纯 node 用例 `tests/test_auto_plan_canonical_timestamp_node.cjs`（不需要 Chrome）：三个 create 操作各一条，请求体逐字段照抄 `dlt/rolling_training.py:118-119`、`dlt/rolling_registration.py:158-159`、`dlt/static_registration.py:188-191` 的构造方式，并让真实服务的 `_time()` 经子进程把同一组输入规范化一遍，断言日志层的 `canonical_request` 与服务端存的字符串逐字相等；随后是行为断言——`begin` 落 `accepted`、`check` 仍 `accepted`（这一步在缺陷一存在时就是失败点）、`dismiss` 真的清空本机副本，外加一条丢响应分支（`api.post` 抛错后副本停在 `submitted`，`continueOriginal` 必须核对成 `accepted`）。修复前三项全红、三项全失败在字符串比对上；修复后 3/3 通过（363 / 328 / 305 毫秒）。第二层是上面的真实产品端到端用例：阶段 1 由日志层真实提交 26017 的计划，断言恰一次 POST 到达 LocalServer、`GET /api/rolling-training-plans` 里确有该计划、真实面板渲染出"服务端已受理"、本机恰一条 `accepted` 副本、且副本的 `canonical_request.start_at` 与状态路由回显的字节严格相等（这一条就是缺陷一的判据）；随后在同一步骤里真实点面板的"核实后清理"清理掉一条已受理的 cancel 副本，断言本机副本消失而服务端计划仍在、且同页另一条 create 副本不受影响、清理过程中 toast 绝不出现"正在其他页面"。阶段 2 用 `Fetch.failRequest(ConnectionReset)` 在 LocalServer 已返回 200 之后切断响应，先 create 后 cancel 各一次，断言本机副本必须停在 `submitted`/`accepted`、服务端计划确实落库、且全程 POST 计数不增（丢响应不得激起重发）；再以新 OS 进程同端口同 SQLite 重启 LocalServer 并 `Page.reload`，只靠产品自己的 3 秒轮询把两条都收敛成"服务端已受理"，用例零重发。阶段 3 是上一小节那处修复的真实产品版：在 CDP 请求阶段按 `key` 挂住产品自己轮询发出的那条状态 GET，然后要求同系列同奖期的新计划仍能提交成功、该副本的"查询状态"与"核实后清理"仍能成功（且不得出现 `核对失败|内容不符`——这条在缺陷一存在时必然失败）、服务端计划仍在，释放挂起后不得把已清掉的副本写回来，收尾本机只剩那一条恢复过来的 create 副本。修复前（仅还原 `stamp()`）该用例 12.9 秒失败于阶段 1 的字节相等断言，消息逐字为 `actual: '2026-11-06T09:23:00.000+00:00', expected: '2026-11-06T09:23:00+00:00'`；修复后 33.9 秒、29.8 秒两次通过。

三条必须记下的脚手架事实。其一，`Runtime.evaluate` 带 `awaitPromise:true` 时会等待"完成值"，而 `window.x = promise` 这类赋值表达式的完成值正是那个未决 Promise——把丢响应用例写成赋值再等 `waitDropped`，evaluate 与 `failRequest` 互等，症状是 20 秒的 `Runtime.evaluate timeout`，看不出任何产品含义；改成 `(()=>{window.x=promise;return 1})()` 立刻正常。其二，页面暴露的只有 UMD 全局 `window.RollingPlanWriteJournal`，`getRollingPlanWriteJournal()`、`backendPost` 都关在 `app.js` 的 IIFE 作用域里，所以驱动写入的门禁只能用产品模块自己再装配一个协调器（同一个 store、同一个 `navigator.locks`、同一组产品路由），而面板的渲染与轮询始终是产品自己那个实例——两者共享存储与锁，但不是同一个对象。其三，绕开 `backendPost` 自己发 POST 必须带 `X-DLT-CSRF`（取自 `GET /api/session`），否则真实服务一律回 `本机操作校验失败`；本轮调试时正是这条把阶段 1 卡住。

边界与下一步：本轮的写入由门禁协调器发起，产品自己的自动计划表单 `submitRollingPlan`（`app.js:903-908` 渲染的 `form#rolling-plan-form`）到日志层这一段仍未被真实点击驱动过；`registration_create` 与 `static_create` 只有 node 契约证据，没有真实产品端到端用例；本族仍未测跨浏览器进程或跨配置文件的竞争。跨语言时间戳还留一条已知的边界：若输入带非零亚秒小数，JS 写 3 位、Python 写 6 位，`stamp()` 并不相等，而产品表单是 `datetime-local` 分钟精度（微秒恒为零），当前不可达，故只在契约层记录，不为此加回退分支。同批 `node --test tests/*.cjs`（不设浏览器环境变量）为 168 项 / 151 通过 / 0 失败 / 17 跳过（约 2.2 秒）；`python -m unittest tests.test_app` 为 15 项通过（约 114 秒）。阶段 7 继续标记进行中，Windows 干净环境安装与启动、登录启动与注销时序、备份恢复异常路径、桌面/窄屏页面验收与 AC01—AC79 整体验收仍未完成。
