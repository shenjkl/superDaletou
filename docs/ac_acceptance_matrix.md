# AC01—AC79 逐条验收证据矩阵

生成日期：2026-11-06。判定条件原文取自 [PRD.md](../PRD.md) 第 9 节验收标准表（`PRD.md:474`—`PRD.md:554`，AC01—AC79 共 79 行），逐行摘录，不改写含义。

本矩阵只做一件事：对每条 AC，指出**当前仓库里最强的可执行证据**在哪、它属于哪一类证据、以及据此能说什么、不能说什么。它不是完成声明。

## 图例

证据强度（一条 AC 可以有多个证据，表内只列最强的一条，其余写进缺口或备注）：

| 代号 | 含义 | 能证明什么 | 不能证明什么 |
|---|---|---|---|
| H | 真实 HTTP：真实 `LocalServer` 套接字、真实会话 Cookie/CSRF、真实 SQLite | 服务端合同、状态码、门禁、幂等、并发终态 | 浏览器是否真的这样调用；页面是否显示了对应文案 |
| C | 真实 Chrome 端到端：真 `navigator.locks`、真 IndexedDB、真页面点击；需 `DLT_BROWSER_TEST_ROOT` 与 Chrome 才执行，默认 `skip` | 前端恢复链路、面板文案、跨进程重启后的找回 | 并发容量与真实设备表现 |
| V | Node VM 视图字符串断言：在沙箱里渲染 `app.js` 的模板字符串 | 生成的 HTML/文案内容 | 布局、样式、可点击性、真实存储 |
| U | 进程内 SQLite／库级单元：直接调 `dlt/` 函数或仓储 | 业务规则、计算、约束、拒绝分支 | HTTP 门禁、真实服务生命周期 |
| S | 桩／替身命中：仅在测试里出现一个假的响应或 URL 分支 | 什么都不能证明，只用于说明"看起来有其实没有" | — |

判定：

- **已验收**——该 AC 的 Given/When/Then 每个分支都有 H/C 级证据，或规则分支虽为 U 级但 AC 本身是数据规则而非界面规则，且缺口不影响判定条件的成立。
- **部分验收**——至少一个分支有有效证据，另一关键分支缺证据（尤其"界面显示…""提示…""不冒称…"这类可观察分支）。
- **未验收**——判定条件的关键行为在测试里没有可执行证据（含实现存在但零用例）。
- **证据不可核验**——只有台账叙述或人工观察，仓库里找不到可重跑的用例。

统计（本矩阵结论）：

| 判定 | 条数 | AC |
|---|---:|---|
| 已验收 | 45 | 03 04 05 07 08 09 10 11 12 14 16 17 20 21 22 26 27 28 29 30 33 37 38 39 41 42 43 45 46 49 50 52 53 54 55 56 57 60 63 68 69 70 76 78 79 |
| 部分验收 | 34 | 01 02 06 13 15 18 19 23 24 25 31 32 34 35 36 40 44 47 48 51 58 59 61 62 64 65 66 67 71 72 73 74 75 77 |
| 未验收 | 0 | 上一轮把 31 与 36 移入部分验收（判定关键行为已有可重跑用例并被十次变异逐条杀掉，剩下的只是界面证据强度与四处无障碍属性不一致）。本轮把 33 移入已验收：四个分支（无写权限/磁盘失败、保存、不报告成功、不破坏原记录）都有真实 `LocalServer` 与真实文件系统故障下的可重跑用例 |
| 证据不可核验 | 0 | 本轮未把任何 AC 判为该级；但 AC73 的"真实 Chrome 八页离线"台账叙述属此类，已在行内注明 |

## AC01—AC20

| AC | 判定条件（PRD 摘录） | 最强证据 | 强度 | 判定 | 缺口 / 最小补证动作 |
|---|---|---|---|---|---|
| AC01 | 有快照和待观察实验 / 打开概览 / 截止期、有效期数和来源一致，入口可达 | `tests/test_overview_view.cjs:47` `renders verified record states, calendar ordering, last success and distinct issues`；另有 `tests/test_overview_route.py` | V | 部分验收 | 该用例文件首行自称"this is not browser validation"；无 C 级证据覆盖"打开概览后三个入口真的可点"。补：真实 Chrome 概览页入口点击可达断言 |
| AC02 | 无模型/无前瞻 / 打开相应页面 / 显示暂无结果，不出现虚构指标或曲线 | 概览页空库分支由 `test_overview_view.cjs` 覆盖 | V | 部分验收 | 生成/回测/前瞻页的"暂无结果"未逐页断言。补：逐页空库渲染断言 + 无非零指标的正向断言 |
| AC03 | 来源包含非法号码或重复期号 / 更新 / 异常隔离，旧可用快照不丢失 | `tests/test_source_quarantine.py:102` `test_invalid_numbers_are_quarantined_and_the_previous_snapshot_stays_usable`、`:123` `test_duplicate_issue_is_quarantined_without_replacing_retained_draws`、`:140` 幂等与冲突理由拒绝、`:154` 隔离行不可改删、`:166` 留存失败只报失败且从不导入、`:178` 列表与原文下载的路由门禁、`:209` 原文不可被改写 | U | 已验收 | 本轮补。真实套接字级 403 未单列（各 `*_http.py` 的通用门禁覆盖同形状），且隔离面板 `sourceQuarantinePanel`（`prototype/app.js:1222`）在非空记录下的渲染零断言——`tests/test_data_connection_view.cjs:26` 只提供 `{records:[]}` 替身。补：与 AC31/AC36/AC71 同批的面板文案与表列用例 |
| AC04 | 来源更正已结算奖期 / 更新 / 差异和受影响引用可见，原记录未覆盖 | `tests/test_source_correction_http.py:60` `test_http_correction_invalidates_recalculates_and_retries_idempotently` | H | 已验收 | "差异可见"的页面呈现仍只有 V 级；不影响判定 |
| AC05 | 已启用有效计划 / 达到计划触发点 / 执行一次逻辑更新，重复触发不双写 | `tests/test_scheduler.py:78` `test_paused_by_default_coalesces_missed_and_deduplicates_claims` | U | 已验收 | — |
| AC06 | 跨年或改期 / 选择目标 / 由日历解析；未核验时阻断而不是数字+1 | `tests/test_calendar_correction.py:89/109/137`（截止与登记关系、改期需新观察、非法期号不能声明）、`:232` HTTP 复算保留历史 | U/H | 部分验收 | "日历未核验时阻断"分支无测试。补：未核验日历下目标期选择被拒且不做数字+1 的用例 |
| AC07 | 税费/派奖规则缺失 / 计算收益 / 拒绝有效结算并记录缺失版本 | `tests/test_snapshots.py:30` `test_missing_prizes_allow_numbers_but_never_settle_without_rule`（`:36` 断言 `numbers_usable == 1`） | U | 已验收 | — |
| AC08 | 训练输入包含目标/保留期信息 / 提交 / 拒绝并指出时间或预处理泄漏 | `tests/test_models.py:74` `test_strict_replay_rejects_late_or_unknown_availability`、`:84` `test_strict_replay_rejects_a_prediction_after_target_availability`、`:100` `test_strict_prediction_rejects_late_prediction_and_late_inputs` | U | 已验收 | — |
| AC09 | 执行器结束但权重缺失 / 核验 / 不发布就绪产物，生成被阻止 | `tests/test_model_repository.py:68` `test_missing_snapshot_bad_window_or_unproven_strict_replay_do_not_publish`、`:107` `test_model_is_not_ready_if_snapshot_projection_is_damaged`、`:117` `test_rehashed_artifact_with_wrong_training_targets_is_not_ready` | U | 已验收 | — |
| AC10 | 任务运行中 / 取消 / 最终仅一个合法终态，部分产物不可推理 | `tests/test_training_jobs.py:53` `test_cancel_kills_worker_and_prevents_artifact_publication`、`:66` 单活与超时、`:76` 停止等待清理 | U | 已验收 | — |
| AC11 | 原任务失败 / 重试 / 新运行关联原任务并保留失败日志 | `tests/test_job_retry.py:73` 失败训练→重试新运行携带 `retry_of` 且原行 `error`/`finished_at` 逐字保留、`artifact_id` 仍为空、重试自己发布产物；`:87` 在途与已成功任务不可被关联、未知标识与被取消任务分别按合同处理、四类非法 `retry_of` 形状被拒；`:108` 改种子/改名/改时限的关联重试全被拒且不留任何行；`:122` 已取消任务可关联且重试键幂等；`:165` 回测族同四条合同；`:249` H 级真实 `LocalServer` 下 `POST /api/jobs` 携带 `retry_of`、原失败日志与 `artifact_status=ready`、四种非法关联各得 400 且 `GET /api/jobs?key=` 回 404、`/api/integrity` 为 `passed` | H/U | 已验收 | 本轮补。边界：前端"重试"按钮（`prototype/app.js:463` 经 `task-write-journal` 的 `training` 操作携带 `retry_of`）仍无 C 级用例，`tests/*.cjs` 中训练重试命中 0；本轮产品代码零改动，故 AC11 判定只依赖既有服务端合同 |
| AC12 | 同快照、方法、种子/环境 / 重放 / 合法子注和成本一致 | `tests/test_generation_replay.py:57` `test_generation_replay_redacts_free_text_and_reproduces_all_methods`、`:76` `test_digest_or_candidate_tampering_fails_replay` | U | 已验收 | — |
| AC13 | 预算不足一注或结构 / 生成 / 无空包/超预算包，显示所需成本 | 生成侧预算校验有 U 级用例 | U | 部分验收 | `remaining_fen`／"显示所需成本"无断言；`prototype/check_budget_edges.cjs` 是 3 行一次性脚本、不是回归。补：断言响应携带所需成本字段并被面板渲染 |
| AC14 | 有效候选 / 生成对照 / 成本、结构、追加及重复策略一致，种子来源可追溯 | `tests/test_pair_validation.py:24/37/51`（校验和不足以使不公平配对有效、复合与胆拖必须匹配声明池、模型对照不冒称候选重放） | U | 已验收 | — |
| AC15 | 已生成后修改参数 / 尝试登记 / 阻止旧结果按新配置登记 | `tests/test_custom_scenarios.py:77` `test_modified_scenario_even_with_rehashed_request_and_result_is_withdrawn` | U | 部分验收 | 前端"页面改参数后再点登记"这条真实操作序列无 C 级用例。补：生成页改参数→登记被拒的浏览器用例 |
| AC16 | 连续重复请求同一逻辑生成 / 提交 / 不产生重复有效包或半个配对 | `tests/test_pair_repository.py:34` `test_restart_idempotence_and_input_collision`、`:58` `test_failed_insert_leaves_no_partial_pair`；H 级 `tests/test_app.py:723`（同键重放仍 200）与 `:725`（同键改输入 400），均在 `test_real_train_over_local_http` 内 | U/H | 已验收 | — |
| AC17 | 两个相同注数但号码不同的包 / 评估 / 结果分别引用真实包，不复用无关布局概率 | `tests/test_evaluation.py:105` `test_distinct_layouts_produce_distinct_results` | U | 已验收 | — |
| AC18 | 使用模拟 / 查看结果 / 显示样本、种子、区间方法；精确结果不冒称模拟区间 | 模拟来源与区间方法在服务端结果里可读回（`tests/test_custom_scenarios.py:47/59` 等） | U | 部分验收 | 只验了"数据里有"，未验"页面上有"；缺反向断言（精确结果不得出现"模拟区间"字样）。补：`doesNotMatch` 类反向断言 + C 级文案 |
| AC19 | 旧运行晚于新配置返回 / 展示 / 旧结果不成为当前结果；取消不改写为完成 | `tests/test_evaluation_supersession.py:89` `test_failed_attempt_cannot_be_reclassified_as_unused`、`:242` `test_start_and_supersede_have_one_atomic_winner` | U | 部分验收 | "旧结果迟到不得成为当前结果"缺服务端专用用例（连接纪元/迟到响应主要在前端侧）。补：H 级迟到写回被拒用例 |
| AC20 | 成本不同且使用历史奖金 / 比较 / 列明投入与情景、不直接排名，保留不参与基准 | `tests/test_portfolio_comparison.py:31` `test_different_costs_and_full_pair_results_are_preserved`、`:51` 税假设或目标不同被拒、`:65` 不同单价作为独立成本假设保留 | U | 已验收 | — |

## AC21—AC40

| AC | 判定条件（PRD 摘录） | 最强证据 | 强度 | 判定 | 缺口 / 最小补证动作 |
|---|---|---|---|---|---|
| AC21 | 为历史目标期运行全流程 / 读取数据 / 特征、预处理、训练、生成均不得读取目标或未来期；仅严格时点重放还须证明输入当时可获得，否则标记历史重建 | `tests/test_models.py:74` 与 `:84`（严格重放要求当时可得）；历史重建标记由 `dlt/backtest.py:68` 硬性要求且 `tests/test_backtest.py` 全程按此运行 | U | 已验收 | 边界：回测入口恒为 `historical_reconstruction`，所以"严格重放被拒"这一分支不能在回测入口被验收，只能在模型侧（现有做法）。若要入口级证据，需先解除硬编码或补入口用例 |
| AC22 | 多次尝试且某期失败 / 查看报告 / 全部尝试及失败/排除可见，保留评估不混用 | `tests/test_holdout_audit.py:37` `test_detects_training_generation_and_historical_backtest_without_conflating_ranges`、`:54` `test_failed_attempt_and_corrupt_record_are_conservatively_reported`；`tests/test_backtest.py:104` | U | 已验收 | 报告页呈现为 V 级 |
| AC23 | 同期开奖500副本 / 汇总 / 按预定聚合形成一个奖期值，不将500视为独立样本量，也不由此推定跨期统计独立 | `tests/test_backtest.py:78` `test_rolling_all_methods_and_per_period_aggregation`（`:79` 逐副本求算术平均）、`tests/test_series_report.py:46` 仅计独立奖期、`:72` 先平均替代副本再跨期 | U | 部分验收 | 两处问题：①本会话实测"500 副本"量级在回测用例命中 0，最大只测到 3 副本；②`docs/backtest_limits.md` 与 `tests/test_backtest.py:52` 的 `max_replicas:10` 与 PRD 的 500 相冲突。补：按 PRD 量级（或先修正 PRD/限额）跑一次聚合与"不当作独立样本量"断言 |
| AC24 | 从候选进入草稿 / 返回、复核、保存 / 参数与全部子注不变，刷新重启可恢复正式记录 | C 级 `tests/test_pair_evaluation_write_journal_localserver_browser.cjs`（真实表单生成草稿、丢响应、LocalServer 进程重启后从 IndexedDB 找回）；H 级 `tests/test_app.py:704` 与 `:720`（`/api/pairs` 丢响应后按 key 重开仍同一记录） | C | 部分验收 | "返回后参数与全部子注不变"这条编辑器状态保持无断言。补：C 级用例在草稿→返回→重进后逐项比对子注 |
| AC25 | 已过截止或截止无法核验 / 提交 / 不计为合格前瞻，保留异常原因 | `tests/test_prospective.py:188` `test_deadline_equality_rejected_and_no_partial_freeze`（已过/等于截止均拒） | U | 部分验收 | 本会话实测 `not eligible`／"不计为合格"在 `tests/*.py` 命中 0，即"保留异常原因"未断言（实现见 `dlt/prospective.py:738`）。补：断言拒绝原因落库且可查 |
| AC26 | 一个包内多注中奖且有多个替代包 / 计算 / 各包分别汇总奖金和按适用税费单位计算税额，不跨替代场景合并 | `tests/test_settlement.py:27` `test_tax_applies_to_combined_portfolio_not_each_ticket` | U | 已验收 | — |
| AC27 | 同输入重复计算 / 执行 / 不重复累计；更正版本新建结果并保留原值 | `tests/test_prospective_settlement.py:200` `test_conflict_review_correction_replaces_current_not_history`、`tests/test_series_report.py:132`；幂等另见 `tests/test_custom_scenarios.py:93` | U | 已验收 | — |
| AC28 | 关机/休眠期间错过更新且已有提前登记实验 / 后台服务恢复 / 补查官方数据，对核验通过记录自动补算，不补造开奖前组合、不重复累计 | `tests/test_prospective_settlement.py:238`（工作进程重启后补算恢复）、`:262`（从留存旧快照追平且不重复出结果）、`:274`（缺失旧目标如实报告）、`:285`（补查仍拒绝非官方或过早观察） | U | 已验收 | — |
| AC29 | 固定版本/已完成结算 / 尝试直接编辑删除 / 拒绝破坏历史，可追加备注或新版本 | `tests/test_evaluation_supersession.py:34/81/89/193/228`（继嗣链、篡改方法/预算被检出、已消耗评估不得重分类） | U | 已验收 | "追加备注"这一条只在前端文案层，未见用例；不影响判定 |
| AC30 | 阴性/失败试验 / 查看并创建新假设 / 原结果保留，新假设独立关联 | `tests/test_research_decisions.py:62` `test_draft_is_linked_and_future_series_must_match`、`tests/test_prospective_settlement.py:643` `test_new_experiment_can_reference_corrected_rule_version` | U | 已验收 | — |
| AC31 | 只有任务完成或30/100期计数 / 请求优势结论 / 不自动升级，显示证据限制 | 本轮补。`tests/test_evidence_non_upgrade.py:45` 30 与 100 期全为正差额时 `describe_pairs` 的键集冻结为 18 个描述字段，无结论/认证/分级字段且字符串值不含升级词；`:55` 单期巨额中奖只留下 `largest_absolute_issue` 与占比，不生成结论；`:64` 空与部分区间记为 `no_results`/`partial`（数据不全）而非“证据弱”；`:75` 携带真实训练产物（`model_artifact_id` 为 64 位摘要）的组合与无模型组合的 `evidence=='pending'`、`recommendation=='no evidence supporting preferential adoption'` 完全相同。界面侧 `tests/test_evidence_limit_copy_view.cjs:30`（离线证据页“30 期用于流程检查；100 期作描述性回顾，达到期数不自动获得显著性或盈利认证”）、`:40`（已连接页“尚未形成采用结论”“当前没有自动推荐或显著性结论”，且 `未证实` 恰 2 处）、`tests/test_overview_view.cjs:126`（概览页“训练完成或出现中奖结果，都不自动证明方法优于随机或可以盈利”，有数据与空数据两态都断言） | U/V | 部分验收 | 产品里不存在证据等级判定函数（`dlt/` 与 `prototype/app.js` 均无分级实现），“不自动升级”目前以“结论字段根本不产出”实现，用例只能冻结描述字段集合；将来若引入分级逻辑，这三处键集断言必须同步改写而不是默认沿用。界面证据止于 V 级字符串（不加载布局、不触发 hover），无 C 级面板可见性与 H 级用例。补：真实 Chrome 概览页与证据页文案可见性 |
| AC32 | 未核验统计协议 / 请求自动采用建议 / 仅显示描述结果与暂无依据，不生成购买推荐 | 无对应用例（本会话实测 `auto_adopt`／"自动采用"／`accept_suggestion` 在 `tests/*.py` 命中 0） | S | 部分验收 | 判为部分只因"不生成购买推荐"这一禁止面已由 R33/R34 侧的其他用例与产品无该功能事实间接成立。补：`dlt/candidates.py:193` 分支的直接用例 |
| AC33 | 记录无写权限或磁盘失败 / 保存 / 不报告成功，不破坏原记录 | `tests/test_write_failure.py`（9 项，2026-11-06 新增）：H 级真实 `LocalServer` + 两条真实文件系统故障——文件只读（`os.chmod` 与 `SetFileAttributesW` 实测均得 `attempt to write a readonly database`，在写锁处失败）与 `<db>-journal` 路径目录占位（`BEGIN IMMEDIATE` 仍成功、首条页写入 `unable to open database file`，靠回滚保护原记录）；`/api/snapshots/import-bundled` 故障期 500 且响应体只有固定失败文案、不含 `snapshot_id`，`-fence` 故障期 500 且不留封止行，恢复写权限后同一请求键 200/`accepted` 且旧回执不变；U 级连接层"放行首条写、第二条写抛 `disk I/O error`"的缝证事务中途失败整体回滚（新快照行与第二条计划行均不残留，`count(snapshots)` 不变） | H/U | 已验收 | 边界：①代表性两族（快照导入/封止、自动计划创建）加直接库层，其余 R52 写入族未在同一故障下逐族施加——产品没有集中连接工厂、`sqlite3.connect(path)` 遍布调用点，故文件级故障对其同样生效，但这是推理不是用例；②没有制造真实 disk-full，"磁盘失败"由 journal 路径占用（真实文件系统）与连接层 `OperationalError`（测试缝）两种替代；③本条判定条件不含界面半句，写失败时页面如何显示仍属第 3 类系统性缺口；④两条文件级故障都落在首条写语句上，只有中途故障缝能区分事务边界：初跑时去掉 `BEGIN IMMEDIATE` 的 M3/M5 全绿，补缝后 M5 红 1 项，M3 仍绿直到把故障注入换成"内容确属新增的 bundle"（重复导入同一 bundled 文件时首条内容写是 `INSERT OR IGNORE` 空操作）才红 1 项 |
| AC34 | 桌面/窄屏及键盘 / 配置、查看、登记 / 行内/页内操作可达，表格内部滚动，页面不撑宽 | `tests/test_ac34_viewport_keyboard_localserver_browser.cjs`（282 个可见控件命中测试、三档宽度、表内横向滚动、Tab/Enter/Escape 链路） | C | 部分验收 | 测试库为空，`prospective` 在 390 档仅 2 个可见控件；真实数据量与真机、浏览器缩放、读屏软件未覆盖。补：带数据播种的同用例 |
| AC35 | 不参与成本为0 / 查看ROI与净收益 / ROI不适用、净收益0，无除零或无穷大排名 | `tests/test_series_report.py:108` `test_zero_cost_and_no_prizes_have_no_roi_or_prize_concentration` | U | 部分验收 | 页面侧只有 V 级字符串，未断言"排名列表里不出现 ROI 值"。补：C 级或 V 级反向断言 |
| AC36 | 鼠标停在理论平均奖金列名 / 查看 / 提示“包含未中奖及罕见大奖”，没有重复图表 | 本轮补。`tests/test_prize_expectation_view.cjs:67` 逐字命中计算结果表的 `<span class="prize-expectation-label" title="包含未中奖及罕见大奖" tabindex="0" aria-description="包含未中奖及罕见大奖">理论平均奖金（税前）</span>`，并断言该列名标签只出现 1 次、`<table` 只出现 1 次、无 `<svg`/`<canvas`/`<img`、概率条恰 4 个（每方案只有中任意奖与整期盈利两条，理论平均奖金列不画条）；`:77` 已保存组合对照同列名带 `title`+`tabindex="0"` 且仍是单表单视图。`tests/test_evaluation_scenarios_view.cjs:196` 覆盖实际评估结果表与情景对照表两处同列名提示。实现点 `prototype/app.js:561/574/1397/1410` | V | 部分验收 | `title` 气泡由浏览器原生渲染，V 级用例只能证明属性存在与不重复图表，真实鼠标悬浮与读屏播报未验证。四个渲染点里 `:574`（已保存组合对照）与 `:1397`（情景对照）只有 `title`、缺 `aria-description`，键盘聚焦后读屏用户是否获得同等提示不确定；`:196` 已把这一差异按现状固化为断言。补：统一四处无障碍属性并加 C 级悬浮验证 |
| AC37 | 已启用更新计划且本机后台运行 / 关闭所有浏览器页面并到达触发时间 / 更新仍执行并保存运行结果，重开页面可查看，同一计划不重复创建执行器 | `tests/test_scheduler.py:152` `test_separate_worker_runs_without_browser_and_persists_outcome`（真实 `python -m dlt.worker run`） | U/H | 已验收 | "重开页面可查看"未做 C 级断言 |
| AC38 | 官方结果及奖金齐备且提前登记记录通过核验 / 数据更新完成 / 无需人工点击即计算并记录各包净收益和配对差额；重复更新不重复累计 | `tests/test_prospective_settlement.py:61` `test_complete_idempotent_pair_groups_and_close`、`:262` | U | 已验收 | — |
| AC39 | 自动计算时缺奖金、规则未知或来源不一致 / 核验发现异常 / 受影响计算暂停并记录原因，不以零或旧值发布成功结果 | `tests/test_prospective_settlement.py:192` `test_missing_payout_and_promotion_block_without_result`、`:219`、`:363` | U | 已验收 | — |
| AC40 | 计划缺重试/时区/超时字段 / 启用 / 返回缺失字段且保持停用，不能启动后台运行 | `tests/test_scheduler.py:78`（停用由默认保证）与更新计划编辑用例中的 `timeout_seconds` 缺失分支 | U | 部分验收 | 仅覆盖 `timeout_seconds`；"重试/时区字段缺失"未逐一验证，且 `set_enabled` 不复核必填字段。补：逐字段缺失→启用被拒→仍不启动后台的用例 |

## AC41—AC60

| AC | 判定条件（PRD 摘录） | 最强证据 | 强度 | 判定 | 缺口 / 最小补证动作 |
|---|---|---|---|---|---|
| AC41 | 收益计算缺奖金而阻断 / 新官方版本补齐并核验 / 自动新建幂等重试；摘要不符未处置则继续阻断 | `tests/test_prospective_settlement.py:192`、`:414` `test_rule_correction_invalidates_then_recalculates_same_draw`、`:504` `test_correction_queue_recovers_after_interruption_without_duplicate_publication`、`:75` | U | 已验收 | — |
| AC42 | 某配对净差原值10，更正值7 / 发布更正组 / 当前汇总仅计7，保留10的历史版本而不是累计17 | `tests/test_prospective_settlement.py:200`、`tests/test_series_report.py:132` | U | 已验收 | — |
| AC43 | 仅有今天抓取的历史文件且历史发布时间未知 / 回测 / 标为历史重建；不能标为严格时点重放或前瞻 | `tests/test_models.py:74` `test_strict_replay_rejects_late_or_unknown_availability`（"发布时间未知"即拒绝严格重放），回测入口按 `dlt/backtest.py:68` 只能标历史重建 | U | 已验收 | 同 AC21 边界 |
| AC44 | 协议接受本地留存但实际无第三方证明 / 截止前登记 / 仅按该等级校验并显示未经独立认证；要求第三方的协议拒绝同一凭证 | 登记侧按协议等级校验有 U 级用例；"显示未经独立认证"仅前端文案 | U/V | 部分验收 | 补：同一凭证在两种协议等级下分别"接受并标注"/"被拒"的对照用例 + 文案断言 |
| AC45 | 提交时间恰好等于已确定截止 / 提交 / 判为迟到且不计合格前瞻 | `tests/test_prospective.py:188` `test_deadline_equality_rejected_and_no_partial_freeze`、`:195` `test_deadline_or_clock_changes_inside_transaction_are_rejected` | U | 已验收 | 注：此前台账把本条挂在 `tests/test_prospective_series.py:188/195`，行号对应的是无关用例，已更正 |
| AC46 | 实验已有固定待开奖包 / 关闭实验并在开奖后更新 / 禁止新增包，但已有包仍自动计算且结果保留 | `tests/test_prospective_series.py:62` `test_two_periods_preserve_protocol_and_close_without_cancelling_existing`、`:216` `test_closed_series_still_settles_its_already_fixed_period`；并发关闭与登记见 `:123` | U | 已验收 | — |
| AC47 | 服务中断且存在已提交结果 / 恢复与同时触发补查 / 仅一个执行权、已有提交不重复发布，不补造历史包 | `tests/test_prospective_settlement.py:599` `test_simultaneous_correction_followups_have_one_active_owner`、`:619` `test_expired_correction_owner_cannot_publish_and_recovery_is_idempotent` | U | 部分验收 | 缺"真实进程被杀"这一环（现有用例按逻辑过期/接管模拟，未 SIGKILL 真进程；`tests/test_training_jobs.py:53` 只对训练任务杀进程）。补：后台补查进程被强杀后的恢复用例 |
| AC48 | 候选包写成功但对照写失败 / 尝试发布 / 整个配对不发布，界面不显示保存成功，旧记录完整 | `tests/test_prospective_settlement.py:352` `test_failed_publication_rolls_back_whole_pair_group`、`tests/test_pair_repository.py:58` | U | 部分验收 | "界面不显示保存成功"无断言（AC76 族前端证据里同样缺这一条）。补：注入对照写失败后面板文案断言 |
| AC49 | 协议固定三副本但一对缺失 / 汇总 / 本期主指标不发布，不能只平均其余两副本 | `tests/test_series_report.py:117` `test_missing_replica_blocks_whole_period_even_with_valid_result_hash`、`tests/test_backtest.py:104` | U | 已验收 | 注：此前台账挂在 `tests/test_prospective_series.py:117`（实为"生成器代码属于固定方法"用例），已更正 |
| AC50 | 来源号码齐备、奖金缺失 / 训练只依赖号码的方法并计算收益 / 号码输入可用但收益等待，奖金不填0 | `tests/test_snapshots.py:30/36` | U | 已验收 | — |
| AC51 | 已固定包依赖截止26123，随后新增26124 / 更新 / 旧包不被自动替换或作废；若其依赖旧号码更正则标待复核 | "标待复核"有 U 级证据：`tests/test_prospective_settlement.py:363`、`tests/test_backtest_repository.py:51` | U | 部分验收 | 缺正向"新增更晚奖期不会使旧包被替换或作废"的断言。补：新增 26124 后旧固定包逐项不变的对照用例 |
| AC52 | 从其他网站发起本机写操作或生成研究导出 / 执行 / 跨站写入被拒绝，研究导出不包含令牌、凭据和机器路径；完整备份按R49单独处理 | `tests/test_source_export_policy.py:28` `test_original_is_retained_but_not_exported_with_credentials_or_paths`；跨站拒绝另有多条 H 级门禁用例（各 `*_http.py` 的 403 分支） | U/H | 已验收 | 边界：导出用例的 handler 是替身、无真实套接字，故导出侧为 U 级；跨站 403 侧为 H 级 |
| AC53 | 官方确认某期更正但复算失败 / 查看当前汇总 / 旧值仅历史可查，当前标记待复核并显示缺口，不保留已核验结论或填零 | `tests/test_prospective_settlement.py:363`、`:395` `test_unexpected_recalculation_failure_is_recorded_and_not_waiting`、`:553` | U | 已验收 | — |
| AC54 | 原请求已失败/取消 / 相同键重发、同键改输入、主动重试 / 分别返回原终态、拒绝冲突、新建关联retry_of的运行 | `tests/test_prospective.py:108`、`tests/test_pair_repository.py:34`、`tests/test_research_decisions.py:258` `test_retry_is_linked_only_to_one_fenced_same_object`；H 级见 `tests/test_app.py:463` | U/H | 已验收 | 边界：训练/回测作业族的 `retry_of` 关联重试由 `tests/test_job_retry.py` 于同日闭合（见 AC11），本条自身的写入族与研究判断族证据不变 |
| AC55 | 固定观察范围中有待复核或缺对奖期 / 生成报告 / 展示计划/有效/缺失范围，部分结果标为部分，不因排除缺口而自动升级结论 | `tests/test_series_report.py:46` `test_empty_partial_complete_mean_counts_only_independent_issues`、`:144` `test_unregistered_issue_after_draw_is_marked_missed`、`:156` | U | 已验收 | — |
| AC56 | 数据是事后抓取且无历史可用时间证据 / 启动历史回测 / 可按历史重建运行并标注限制；选择严格时点重放则被拒绝 | `tests/test_models.py:74` + `tests/test_backtest.py` 按历史重建全流程运行（`dlt/backtest.py:68`） | U | 已验收 | "标注限制"的页面呈现为 V 级 |
| AC57 | 有两笔中奖且税费规则的计税单位未核验 / 自动收益计算 / 不把包内奖金合计后自行猜税，记录阻断原因；提供核验版本后按该版本重算 | `tests/test_tax_unit_gate.py:34` `test_new_registration_rejects_unstated_tax_unit`、`:38` `test_existing_result_waits_for_review_and_recalculation` | U | 已验收 | — |
| AC58 | 固定实验尚无结果 / 用户记录理由并关闭 / 新登记被阻止；此前固定包仍可结算；记录显示结果不足并保留原协议 | `tests/test_prospective_series.py:62/216`（关闭后仍结算已固定包） | U | 部分验收 | `no_results` 分支与"结果不足"文案未断言。补：无结果关闭→新登记被拒→文案断言 |
| AC59 | 从否定结果创建新假设 / 保存草稿并查看关联 / 草稿与原判断、结果版本可追溯；不自动登记或声明独立验证 | `tests/test_research_decisions.py:62`、`:348` `test_draft_slots_are_scoped_to_parent_decision` | U | 部分验收 | "不自动登记、不声明独立验证"这一禁止面无正向断言。补：草稿存在时台账无登记记录、无独立验证声明的对照断言 |
| AC60 | 页面展示证据后来源发生更正 / 保存个人判断 / 拒绝按过期证据直接保存，要求重新加载；历史判断和原快照不被覆盖 | `tests/test_research_decisions.py:97` `test_source_correction_invalidates_the_observed_result`（`:115` 同用例断言拒绝）；H 级见 `:393`、`:415`、`:474` | U/H | 已验收 | — |

## AC61—AC79

| AC | 判定条件（PRD 摘录） | 最强证据 | 强度 | 判定 | 缺口 / 最小补证动作 |
|---|---|---|---|---|---|
| AC61 | 服务运行时设备休眠并错过多次计划 / 恢复后 / 合并补查至最新，计划与结果不重复发布；服务未启动时显示无法执行，启动后再补查 | `tests/test_scheduler.py:78`（错过的合并与去重声明）、`tests/test_prospective_settlement.py:262/334` | U | 部分验收 | 真实休眠/唤醒时序不在本机可控范围，未验证；"服务未启动时显示无法执行"为 V 级文案。补：C 级断言不可执行状态文案 |
| AC62 | 选择生成重放包、结算重放包或完整备份 / 查看内容和用途 / 明确标注各自覆盖范围；前两者不能冒充可恢复完整台账的备份 | `tests/test_paper_replay.py:37`（导出白名单与独立复算）、`tests/test_encrypted_backup.py`（完整备份内容） | U | 部分验收 | 缺"重放包不能当完整备份"的显式对照（三类内容域差异只在各自用例里隐含）。补：一次用例内比对三类导出成员集合 |
| AC63 | 恢复候选存在损坏引用或不完整数据 / 执行恢复核验 / 不覆盖原库、不启用候选中的计划，显示原因 | `tests/test_recovery.py:281` `test_incomplete_source_is_not_published`、`:288` `test_corrupt_or_unrecognized_source_is_not_published`、`:93` `test_copy_retains_enabled_plan_but_does_not_execute_it`、`:105`、`:259` `test_existing_target_is_never_overwritten` | U | 已验收 | — |
| AC64 | 仅有历史描述或来源待复核 / 查看优势、盈利和可重复结论 / 展示证据不足及限制，不把描述统计、模拟误差区间或本机时间当成推断依据 | 描述统计与推断分离在 `tests/test_custom_origin.py`、`tests/test_holdout_audit.py:26`（本机无记录不证明独立性）有 U 级证据 | U | 部分验收 | 结论升级禁止的页面断言缺失（与 AC31 同一缺口根因）。补：待复核来源下"证据不足"文案与等级不升级对照 |
| AC65 | 一期内有多个替代组合包 / 查看投入、收益与ROI / 分别计算各包，跨期汇总仅使用同一已定义研究对象的成本；零成本ROI不适用，不虚构总实际投注 | `tests/test_series_report.py:72`（先按副本平均再跨期）、`:108`；`tests/test_portfolio_comparison.py:65` | U | 部分验收 | "查看"侧为 V 级；同一研究对象成本口径的页面断言缺。补：面板 ROI/投入列与数据一致性的 C 级用例 |
| AC66 | 官方截止已过但本地资料刚完成核验 / 尝试固定奖期包 / 即使资料随后齐备也不能补成合格前瞻，只保留异常或探索记录 | `tests/test_prospective.py:188`、`tests/test_prospective_settlement.py:219/285`（补查仍拒过早/非官方） | U | 部分验收 | "随后资料齐备也不改判合格"这一时序对照没有专门用例。补：截止后补核验→仍不合格前瞻的用例 |
| AC67 | 已启用计划但后台服务尚未运行 / 关闭浏览器并到达触发时间 / 不显示已完成；服务启动后补查，不能声称关机期间已执行 | `tests/test_scheduler.py:78`（默认停用与补查） | U | 部分验收 | 前端"不显示已完成"无断言；真实关机期间不执行只有逻辑层证据。补：V/C 级文案与状态对照 |
| AC68 | 发现已发布计算使用错误的金额精度且无法证明某历史结果未受影响 / 核查和汇总 / 该结果待复核并退出当前有效汇总；原值和影响范围可查，不能填零 | `tests/test_prospective_settlement.py:142` `test_legacy_wrong_amount_is_withdrawn_then_versioned_on_recalculation`、`:133`、`:75` | U | 已验收 | 注：此前台账挂在 `tests/test_recovery.py:142/75`（实为隔离标记与真实发布用例），已更正 |
| AC69 | 留存输入齐备且修复计算错误 / 按原输入和协议重算 / 追加可追溯更正并重新核验；输入不足则不发布更正，保留阻断原因 | `tests/test_prospective_settlement.py:142`（追加版本化更正）、`:95` `test_old_fixed_result_survives_when_generation_code_is_unavailable`（输入不足不发布）、`:414` | U | 已验收 | 注：此前台账挂在 `tests/test_recovery.py:155/133/95`，已更正 |
| AC70 | 奖期包已固定但尚未开奖 / 重复检查及补查 / 仅保留一个等待记录、无成功金额；开奖、奖金和规则齐备且核验后才计算 | `tests/test_prospective_settlement.py:219` `test_unofficial_or_early_source_is_blocked`、`:233` `test_unverified_draw_is_blocked`、`tests/test_prospective.py:93` | U | 已验收 | 注：此前台账挂在 `tests/test_recovery.py:249/259/274`（实为恢复副本与 WAL 边占用例），已更正 |
| AC71 | 用历史奖金作为固定情景 / 查看方案概率和理论平均奖金 / 展示开奖模型及固定奖金、分奖、派奖和限额假设，不能显示为目标期官方预测 | 本轮补界面侧：`tests/test_evaluation_scenarios_view.cjs:188` 逐条命中情景说明的开奖模型（按均匀随机开奖假设计算）、固定奖金情景、分奖与限额（不重算新增中奖者分奖或限额）、派奖（不含派奖）、票价人工假设、分别计税与“此计算不是下一期奖金预测”，并反向断言全页不出现“官方预测／官方开奖预测／预测下一期奖金”；`:196` 在评估结果表与情景对照表重复同一条反向断言并断言计税单位口径。数据侧继续由 `tests/test_custom_scenarios.py:47`（派奖与税费独立算例）、`:59`、`tests/test_settlement.py`、`tests/test_app.py:160` 与 `tests/test_portfolio_comparison.py:36`（`assurance` 明示不构成采用建议）覆盖 | U/V | 部分验收 | 界面证据仍只有 V 级字符串：真实 Chrome 未验证该提示在实际字号与窄屏下可读、可聚焦；`dlt/scenarios.py:79/116` 与 `dlt/historical_scenarios.py:165/167` 生成的假设文本到页面的中文呈现没有 H/C 级链路用例。补：C 级情景说明面板可见性用例 |
| AC72 | 来源原文含凭据且无法安全净化 / 导出重放包或完整备份 / 研究导出不含该原文并提示复核缺口；完整备份仅在明确提示敏感原文及保护条件下保留，不称脱敏 | `tests/test_source_export_policy.py:28`；`tests/test_encrypted_backup.py` | U | 部分验收 | 凭据分支未走真实 HTTP 导出路由；"明确提示敏感原文"的文案无断言。补：含凭据原文的 H 级导出对照 + 提示文案 |
| AC73 | 已打开页面后本机服务停止 / 请求当前状态或提交写入 / 显示连接不可用，旧结果不冒充已重新核验，当前页面会话中保留未提交编辑；恢复连接后重新核验 | 前端纪元/脏输入保留为 V 级（`tests/test_*.cjs` 视图用例）；服务停止—重连在多条 C 级用例里间接经过 | V | 部分验收 | `IMPLEMENTATION_PLAN.md:742`、`:746` 所述"真实 Chrome 八页离线"属人工观察、仓库里没有对应用例，故不能作为验收凭据。补：专页离线八页 C 级用例（含未提交编辑保留与重连后重新核验） |
| AC74 | 服务可访问但表单字段无效或版本冲突 / 提交 / 显示对应字段或冲突提示，不将整个服务标为失联；需要重载对象时保留当前编辑 | 字段无效→400 有 H 级用例（各 `*_http.py` 门禁分支） | H | 部分验收 | 本会话实测"409 版本冲突"在 `tests/*.cjs` 命中仅 1 个文件且是前端替身（`tests/test_declaration_write_journal.cjs`），无真实冲突 UI 断言。补：真实 409→字段级冲突提示且不判失联的 C 级用例 |
| AC75 | 某页面断连前有在途读取，重连后新读取成功或失败 / 旧读取迟到 / 不能覆盖新核验结果或输入；某依赖读取失败时依赖它的操作仍不可用，其他已核验功能可用 | 连接纪元与脏输入保留主要由 V 级视图用例覆盖 | V | 部分验收 | 无 C 级"迟到读取不覆盖新结果"的时序用例。补：CDP 挂起旧 GET→重连→新读取→释放旧读取，断言页面仍为新值 |
| AC76 | 服务端已提交固定操作但成功响应丢失 / 重连并查询原请求 / 显示原提交结果，仅一个业务记录；不能用新请求标识再创建一次 | `tests/test_app.py:463`—`490`（真实 HTTP 丢响应→`committed` 且业务行数恰 1）；C 级覆盖多族：`tests/test_source_write_journal_localserver_browser.cjs`、`tests/test_declaration_write_journal_localserver_browser.cjs`、`tests/test_pair_evaluation_write_journal_localserver_browser.cjs`、`tests/test_paper_write_recovery_browser.cjs`、`tests/test_autostart_write_journal_localserver_browser.cjs`、`tests/test_update_write_journal_localserver_browser.cjs`、`tests/test_auto_plan_write_journal_localserver_browser.cjs` | H/C | 已验收 | 边界：`prototype/research-write-journal.js` 的浏览器恢复路径未同批覆盖；前端 `declaration-write-journal.js` 的日志卫生差异（重复点击新铸标识）已记录 |
| AC77 | 提交结果暂时无法查询，或查询确认未提交但已过截止 / 恢复连接 / 分别保持待确认并禁止盲目重发，或依截止规则拒绝合格前瞻；未提交编辑不得被覆盖 | `tests/test_autostart_write_journal_localserver_browser.cjs`（`blind_observe` 造成"副作用已落地、确认读失败"→保持 `submitted`、面板三项、封止后按实核对）、`tests/test_recovery_write_http.py`（状态不可核验→`unknown`→发布文件回执核对转 `accepted`） | H/C | 部分验收 | "查无记录且已过截止→拒合格前瞻"这一分支在写入族无用例（截止判定侧证据在 AC45/AC25，但两者未串起来）。补：把状态查询与截止判定串成一条 H 级用例 |
| AC78 | 写请求已发出、响应丢失且原请求可能仍在途 / 刷新页面后查询，或查询暂时无记录 / 保留并显示待确认索引；不能仅因查无记录断言未提交；稍后可按原请求标识核对，正式结果和审计记录不重复 | `tests/test_source_write_journal_localserver_browser.cjs:453`（丢响应后本机副本仍可读到待确认）、`:525`（LocalServer 进程重启后恢复 `accepted`、审计记录唯一）；多族同样形状 | C | 已验收 | 边界：`:287` 的相位断言已放宽为 `submitted`/`accepted` 二选一（8331704 把来源族 `check()` 移出锁后产品轮询可先行核对），属正确行为而非弱化 |
| AC79 | 原请求未完成且与封止同时到达服务端 / 并发提交及封止 / 只能提交并返回原结果，或成功封止并拒绝迟到提交；不能先告知未提交又出现原操作。索引保存失败时不发送写请求 | `tests/test_app.py:625`—`668`（同一新键并发提交与封止→仅一个终态）；C 级 `tests/test_recovery_multitab_locks_localserver_browser.cjs`（多标签锁竞争）、`tests/test_bundled_import_http.py`、`tests/test_autostart_write_http.py`；"索引保存失败不发送"由多条前端用例断言 `notSent` 分支 | H/C | 已验收 | 边界：`navigator.locks.query()` 在本机 Chrome 恒空，既有 C 级用例的"锁空闲"前置是空断言，真实互斥证据来自行为断言而非锁查询 |

## 跨条系统性缺口

这些缺口一次影响多条 AC，比逐条补更划算：

1. **Windows 真机与干净环境**：登录启动的全部证据都建立在 `tests/fake_registry.py` 文件化替身注册表之上（为遵守"不触碰真实 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`"的约束）。因此 AC05/AC37/AC61/AC67/AC76 里凡是涉及"开机由注册表拉起 `start-local.pyw`""注销/重启登录时序""260 字符路径上限"的分支，都还没有真机证据。任何"Windows 安装/登录启动已验收"的说法目前不成立。
2. **备份恢复异常路径**：主 SQLite 写失败注入本轮已建（`tests/test_write_failure.py`：文件只读、`<db>-journal` 目录占位两条真实文件系统故障，加一条连接层"首条写放行、第二条写失败"的中途故障缝），但只施加在快照导入/封止与自动计划创建两族；其余 R52 写入族（组合生成、评估、登记、恢复激活等）尚未在同一故障下逐族验证，真实 disk-full 也仍未制造。AC77 的截止串联同样未测。
3. **界面可观察分支缺断言**：AC01/02/13/15/18/31/35/36/44/48/51/58/59/64/65/67/71/72/73/74/75 的缺口同属一类——数据层有证据，"显示…""提示…""不冒称…"这一 Then 半句没有断言。根因是 V 级视图用例不加载 `styles.css`、不执行布局，而 C 级用例目前只为写入恢复族而建。
4. **跨浏览器进程/跨配置文件竞争**：写入族现有 C 级用例都是单标签串行（点击前用 `navigator.locks.query()` 等空闲，但该 API 恒空，实为行为观察）。共享暂存的版本冲突竞争未测。
5. **HTTP 用例对跨语言规范化不敏感**：Python 侧用例不构造 JS 字符串，故 `toISOString()` 与 `isoformat()` 这类差异只有真浏览器或专门的 node 契约用例能抓到——`tests/test_auto_plan_canonical_timestamp_node.cjs` 是本仓库第一条这类证据，目前只覆盖自动计划族。
6. **真实浏览器用例不可并发**：十五个 C 级用例并发会把机器压垮（曾出现 `DevTools WebSocket open timed out`）。约定：C 级逐个跑，整批回归用不设 `DLT_BROWSER_TEST_ROOT` 的 `node --test tests/*.cjs`——因此"同批 148 通过"这类数字里 C 级实际执行数为 **0**，不能当作浏览器验收凭据。

## 矛盾与更正

本轮逐条核对时发现的台账/子代理错记，均已就地修正：

- **AC36 由"已验收"改判"未验收"**：`包含未中奖及罕见大奖` 与 `prize-expectation-label` 在 `tests/` 命中 0，`prototype/app.js` 内出现 4 次——属"有实现无验收"，此前 Cluster C 的声称不成立。
- **AC03 初判"未验收"，同日已闭合为已验收**：矩阵初次逐条核对时来源隔离链（`record_quarantine`／`/api/source-quarantine`）零用例，且 `tests/` 里 40 处 `quarantine` 命中全部属于恢复暂存隔离标记、是另一个概念，不可混用；随后新增 `tests/test_source_quarantine.py`（7 项）直接把非法号码、重复期号、幂等与冲突理由、append-only、留存失败不谎报、路由门禁与原文不可改写串成一条链，判定改回已验收，剩余边界只有面板渲染与真实套接字级 403。
- **AC11 初判"未验收"，同日已闭合为已验收**：作业族 `retry_of` 当时零命中；新增 `tests/test_job_retry.py`（6 项，含一条真实 `LocalServer` H 级）后，AC54 中"作业族仍零用例"的限定已删除。
- **band 3 的行号错锚 2 处与文件名错引 1 处**：AC45 曾被记为 `tests/test_prospective_series.py:188/195`（该两行实为 oversized-seed 与 largest-valid-seed 用例），正确锚点 `tests/test_prospective.py:188/195`；AC49 曾被记为 `tests/test_prospective_series.py:117`（实为生成器代码用例），正确锚点 `tests/test_series_report.py:117`。该段还引用过一个仓库里不存在的滚动训练测试文件（缺 `test_` 前缀），真实文件是 `tests/test_rolling_training.py`。本轮另发现两处文件级错引：`/api/pairs` 的 H 级证据实际在 `tests/test_app.py`（`test_real_train_over_local_http`），不存在独立的组合生成 HTTP 文件；AC23 的限额口径来自 `docs/backtest_limits.md` 而非用例。
- **band 4 的行号错锚 3 处**：AC68/AC69/AC70 曾被记到 `tests/test_recovery.py:142/75/155/133/249/259/274`，该文件这几行讲的是隔离标记、真实发布与恢复副本/WAL；三条的正确锚点集中在 `tests/test_prospective_settlement.py`（见上表）。
- **AC23 与限额矛盾**：PRD 写"500 副本"，`docs/backtest_limits.md` 与 `tests/test_backtest.py:52` 的上限是 10。需产品侧决定是改 PRD 还是改限额，再谈验收。
- **AC21/AC43/AC56 的入口性限制**：`dlt/backtest.py:68` 硬性要求历史回测使用 `historical_reconstruction`，导致"严格时点重放被拒"永远不能在回测入口被验收；现有证据在模型层，属可接受但需知情的替代。
- **台账滞后**：`IMPLEMENTATION_PLAN.md:695` 与 `:742`、`:746` 若干叙述落后于当前代码与用例（例如把人工观察写成浏览器用例）。本矩阵以仓库现状为准，不以台账叙述作为证据。
- **提交号不作凭据**：本仓库仅约 60 个提交，多数断言来自初始发布 `bdf32a5`；某条 AC"在某个提交里被验收"不等于它今天仍可重跑，故本矩阵只列可定位的用例与实测结论。

## 本次抽验记录

以下为本会话亲自执行并逐条读取输出的核验，构成上表中"命中 0""错锚已更正"等断言的依据：

1. `git log --oneline -3` → HEAD 为 `7b8665c fix auto plan create receipts and serve two journal modules`；工作区仅有未跟踪的 `tmpd5vhpdzd/`（待用户处置）。
2. `grep -n "^| AC" PRD.md` → AC 表在 `PRD.md:474`—`PRD.md:554`，逐行摘录 79 条判定条件原文（本文件"判定条件"列即其原文截断）。
3. 存在性核验：27 个被引用证据文件全部存在（`wc -l` 逐一打印），其中 `prototype/check_budget_edges.cjs` 仅 3 行（据此判定它不是一次可回归的用例）。
4. 行号—用例名核验（node 脚本回读每个 `file:line` 并向上找最近的 `def test_`/`test(` 声明）：54 个锚点全部落在真实测试声明上，输出逐条读取；其中 `tests/test_prospective_series.py:117`、`:188`、`:195`、`tests/test_recovery.py:75/142/155/133/249/259/274` 的用例名与其被声称的 AC 语义不符，触发上面两条错锚更正。
5. 第二轮锚点补验：`tests/test_prospective.py:93/108/188/195`、`tests/test_backtest.py:78/104`、`tests/test_series_report.py:132`、`tests/test_prospective_settlement.py:75/105/352/414/504/599/619`、`tests/test_app.py:463/625/668`、`tests/test_research_decisions.py:97/115`、`tests/test_tax_unit_gate.py:38`、`tests/test_generation_replay.py:57` 全部命中真实用例名。
6. 零覆盖核验（本会话 grep 计数；AC03 一处在同日补测后已失效，保留为核对过程记录）：来源隔离四个函数名 `tests/` 命中 0（唯一命中为 `tests/test_data_connection_view.cjs:26` 的 `{records:[]}` 替身）；作业族 `retry_of` 命中 0；`包含未中奖及罕见大奖`/`prize-expectation-label` 命中 0；主库写失败关键字命中 0；`tests/*.cjs` 中 `409` 命中 1 个文件；`not eligible`/"不计为合格"命中 0；`auto_adopt`/"自动采用"/`accept_suggestion` 命中 0；"500"与 `replicas` 同行命中 0。
7. AC31 假阳性排除：`tests/` 内 15 处"样本不足"命中全部位于 `tests/test_research_decisions.py` 的 `limitations` 字段赋值，逐条读取上下文后确认与证据等级不自动升级无关。
8. 限额口径核验：读取 `docs/backtest_limits.md` 全文，确认"副本数最多 10 个""目标期 × 副本总量最多 100 组"。
9. AC03 补测后的重跑记录：`python -m unittest -v tests.test_source_quarantine` 为 7 项通过（约 3.0 秒）；与 `tests.test_snapshots` 同批 17 项通过（约 7.1 秒）。变异检验两次：把 `dlt/official.py:108` 的 `_retain_invalid_payload` 调用去掉并改写提示，7 项中 3 failures + 2 errors；把 `dlt/snapshots.py:195` 的 `if existing and existing != expected:` 冲突校验短路为 `if False:`，7 项中 1 failure（正是幂等与冲突理由那条）。两次运行后产品文件均逐字节复原（`restored identical` 为 True，`git diff --numstat` 对两文件为空）。另实测 `sourceQuarantinePanel`／`source-quarantine-panel` 在 `tests/` 命中 0，`tests/test_official_source.py` 不存在——即面板渲染与独立 HTTP 文件均为缺口而非既有证据。
10. AC11 补测后的重跑记录：`python -m unittest -v tests.test_job_retry` 为 6 项通过（约 17.0 秒）；与 `tests.test_training_jobs`、`tests.test_backtest_jobs` 同批 20 项通过（约 32.2 秒）。变异检验五次，逐条单独施加：M1 `dlt/training_jobs.py:128` 的 `request['retry_of']=retry_of.strip()` 改为 `pass` → 5 项失败（含 H 级那条）；M2 `:177` 终态守卫 `if original[1] not in ('failed','cancelled'):` 短路为 `if False:` → 2 项失败；M3 `:183` 配置相等校验短路 → 2 项失败；M4/M5 对 `dlt/backtest_jobs.py:94`/`:100` 施加同样两处短路 → 各 2 项与 1 项失败，全部落在回测关联用例上。五次运行后两个产品文件均逐字节复原（`restored byte-identical: True`，`git diff --numstat` 对两文件为空）。另实测前端训练重试入口 `prototype/app.js:463` 在 `tests/*.cjs` 命中 0。
- **AC33 的"主库写失败注入命中 0"本轮已闭合，闭合手段需要记录**：可用手段是实测出来的，不是推理出来的。本机 Python 3.12.10 + SQLite 3.49.1 下，`os.chmod(db, S_IREAD)` 与 `SetFileAttributesW(..., FILE_ATTRIBUTE_READONLY)` 都得到 `attempt to write a readonly database`；数据库文件被打开时改名失败（WinError 32），"只读且被移动"这条路不存在；对目录 `chmod` 无效，`icacls <dir> /deny` 虽能阻断回滚日志创建，但需外部进程、用户名含非 ASCII 且清理脆弱，弃用。最终采用的两条真实故障是"文件只读"与"`<db>-journal` 路径用目录占位"。同时留下一条方法学教训：这两条故障都落在事务的**首条写语句**上，因此把 `BEGIN IMMEDIATE` 去掉的产品变异初跑照样全绿；只有再补一条连接层"放行首条写、第二条写抛 `disk I/O error`"的故障缝，用例才真正具备区分事务边界的能力——而该缝又必须配合**内容确属新增**的数据，因为重复导入同一 bundled 文件时首条内容写是 `INSERT OR IGNORE` 空操作，变异同样杀不掉。
11. AC31/AC36/AC71 补测后的重跑记录：`node --test tests/test_prize_expectation_view.cjs tests/test_evidence_limit_copy_view.cjs tests/test_evaluation_scenarios_view.cjs tests/test_overview_view.cjs tests/test_portfolio_comparison_view.cjs` 为 30 项通过、0 失败；全批 `node --test tests/*.cjs`（不设 `DLT_BROWSER_TEST_ROOT`）为 175 项：158 通过、17 跳过、0 失败（跳过项全部是需要 `DLT_BROWSER_TEST_ROOT` 的 C 级用例，故本批没有任何真实浏览器执行计数）。`python -m unittest tests.test_evidence_non_upgrade tests.test_candidates tests.test_paired_description` 为 14 项通过。变异检验十次，逐条单独施加：M1 计算结果表列名去掉 `tabindex="0"` → 红；M2 已保存组合对照列名去掉 `title` → 红；M3 在计算结果表的表注前追加 `<svg class="prize-chart">` → 红（正是“没有重复图表”那一支）；M4 离线证据页把“达到期数不自动获得显著性或盈利认证”改成“达到期数即获得显著性与盈利认证” → 红；M5 已连接证据页删掉“当前没有自动推荐或显著性结论。” → 红；M6 概览页把“都不自动证明方法优于随机或可以盈利”改成“即证明方法优于随机且可以盈利” → 红；M7 把“此计算不是下一期奖金预测。”改口为“此计算可作为下一期奖金预测。” → 红（新增用例与 `:35` 旧用例同时红）；M8 评估结果列名去掉 `aria-description` → 红；M9 `dlt/candidates.py:193` 推荐语升级为 `model artifact supports preferential adoption` → 红；M10 在 `dlt/paired_description.py` 的 `base` 里追加 `conclusion='certified superior'` → 红。十次运行后三个产品文件逐字节复原（`git diff --numstat -- prototype/app.js dlt/candidates.py dlt/paired_description.py` 为空）。另实测 `官方预测` 在 `prototype/` 命中 0，故反向不冒称断言不是空转。
12. AC33 补测后的重跑记录：`python -m unittest tests.test_write_failure` 为 9 项通过（约 34.0 秒）；与 `tests.test_snapshots`、`tests.test_scheduler` 同批 29 项通过（约 40.5 秒）。故障手段全部本机实测后选定：`os.chmod(db, S_IREAD)` 与 `SetFileAttributesW(..., FILE_ATTRIBUTE_READONLY)` 均得 `attempt to write a readonly database`；数据库被打开时改名失败（WinError 32），"只读且被移动"这条路不存在；对目录 `chmod` 无效；`icacls <dir> /deny <user>:(AD,WD)` 能阻断回滚日志创建但需外部进程、用户名含非 ASCII 且清理脆弱，弃用；最终采用 `<db>-journal` 路径目录占位，得到"`BEGIN IMMEDIATE` 仍成功、首条页写入 `unable to open database file`"这种真正考验回滚的故障。变异检验五次，逐条单独施加：M1（HTTP 兜底失败映射成 200 成功响应）红 5 项；M2（查无记录的导入回执谎报 `accepted`）红 7 项；M3（导入取消单事务）红 1 项；M4（已接受回执识别短路）红 5 项；M5（计划创建取消单事务）红 1 项。五次运行后三个产品文件均逐字节复原（`restored byte-identical: True`，`git diff --numstat` 对 `dlt/app.py dlt/snapshots.py dlt/scheduler.py` 为空）。另如实记录一条方法学局限与它的修补过程：两条文件级故障都落在事务的**首条写语句**上，所以 M3/M5 初跑全绿；补一条连接层"放行首条写、第二条写抛 `disk I/O error`"的故障缝后 M5 立刻变红，但同一缝在 HTTP 侧仍杀不掉 M3，原因是重复导入同一个 bundled 文件时首条内容写是 `INSERT OR IGNORE` 空操作、事务边界缺失也不留新行；改用内容确属新增的 bundle（`26122` 期 `lotteryPromotionFlag` 置 1）后 M3 才红。

## 下一步（按性价比排序）

1. “实现有、用例零”的硬缺口已全部闭合（AC03 → `tests/test_source_quarantine.py`，AC11 → `tests/test_job_retry.py`，AC31/AC36/AC71 界面分支 → `tests/test_evidence_non_upgrade.py`、`tests/test_prize_expectation_view.cjs`、`tests/test_evidence_limit_copy_view.cjs` 及两个既有用例文件的追加项）。未验收已归零，剩余 34 条为部分验收。
2. AC31/AC36/AC71 的界面分支本轮已由 V/U 级用例覆盖（含“官方预测”零命中的反向不冒称断言），三条仍停在部分验收的原因只剩证据强度：把 AC03 隔离面板、AC35 反向不排名、AC36 悬浮与读屏、AC71 情景说明合并成一个真实 Chrome 面板文案用例族最划算。
3. 就 AC23 的 500 副本与限额 10 冲突向产品侧取得裁定，再决定补测口径。
4. 把主库写失败注入（`tests/test_write_failure.py` 的两条文件级故障与中途故障缝）逐族推广到其余 R52 写入入口，并与 AC77 的截止串联。
5. Windows 干净环境安装与真机登录启动（影响第一类系统性缺口，需用户在场执行）。
