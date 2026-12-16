# 主线核验记录（2026-12-16）

基线 [831a3aa6d21d7152ca72e760f2dfd60ec8e6a12c](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/commit/831a3aa6d21d7152ca72e760f2dfd60ec8e6a12c)，契约 4.0.0。首次读取时为 20 个开放 Issue、15 个开放 PR、看板 35 条 Todo，无里程碑。后续状态以 GitHub 为准。

## 开放 PR 的实际依赖

按 `git merge-base --is-ancestor <head> <main>` 核对包含关系。0 表示已包含，1 表示未包含。PR 标题或打勾不作为合入依据。

| PR | 目标分支 | 头提交 | 主线包含 | 下一步 |
|---|---|---|---|---|
| [#153](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/153) | dev/v3 | `12da0b33cc` | 是 | f7c39ea 已整合，复查行动点 |
| [#154](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/154) | feat/sim-v2 | `52a2a06718` | 是 | 2a0106a 已整合，保留 [#155](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/155)、[#156](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/156) |
| [#166](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/166) | main | `6c8022643e` | 否 | 有冲突、要求修改，先复核 [#165](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/165) 后差异 |
| [#169](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/169) | closed-stacks/168-base | `6804a0ab36` | 否 | 来源为 [#168](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/168) 的历史基线，先核对 [#191](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/191) 差异 |
| [#170](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/170) | fix/closed-stacks-168-acceptance | `8913baa4c3` | 否 | 叠加 [#169](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/169)，不能直接覆盖 4.0.0 契约 |
| [#174](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/174) | closed-stacks/168-play-396226b | `f4b2f5dc99` | 否 | 核对 [#171](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/171) 与主线差异 |
| [#175](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/175) | closed-stacks/168-play-396226b | `dbd4a89753` | 否 | [#173](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/173) 阻断记录，不能作为通关证明 |
| [#176](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/176) | closed-stacks/168-play-396226b | `82f6d7430e` | 是 | [#191](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/191) 已整合，按原单验收 |
| [#178](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/178) | closed-stacks/168-play-c823037 | `8eb308608f` | 是 | [#191](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/191) 已整合，按原单验收 |
| [#179](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/179) | issue/177a | `ca36895668` | 是 | [#191](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/191) 已整合，按原单验收 |
| [#186](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/186) | closed-stacks/168-play-5acc826 | `9ac870847a` | 是 | 首批迁移，不代表整个目录已完成 |
| [#187](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/187) | closed-stacks/168-play-5acc826 | `ff3f238f54` | 是 | [#191](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/191) 已整合，按原单验收 |
| [#188](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/188) | closed-stacks/168-play-5acc826 | `6e31a933aa` | 是 | [#191](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/191) 已整合，按原单验收 |
| [#189](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/189) | fix/issue-181 | `aca5fae690` | 是 | 基于 [#187](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/187)。检查 [#192](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/192) 与整合后窄屏 |
| [#190](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/190) | main | `b7de399606` | 否 | 有冲突，隔离 Lab305 与闭架 |

## 实测与限制

Windows，Node 24.18.0，从上述主线独立检出，依赖锁与已有安装一致。类型、构建及契约通过。GitHub 没有返回主线检查汇总，未据此判 CI 通过。[#191](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/191) 报告的是受引导的真实模型 t1–t9，自动推进使用内部开关，独立审核未启用。[#173](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/173) 仍需陌生玩家盲测，四结局与整合后窄屏另验。

| 命令 | 结果 |
|---|---|
| `npm run typecheck`、`npm run build:web`、`npm run check:contract` | 退出码均为 0，契约 10/10 |
| `npm test` | 237 文件，1898 通过、6 失败、4 跳过 |
| 下面的定向复测 | 8 文件、67 项通过，使用替身与临时档 |

~~~sh
npx --no-install vitest run --maxWorkers=2 --minWorkers=1 apps/server/src/closed-stacks-177 apps/server/src/closed-stacks-lin apps/web/src/Ending apps/web/src/ending-flow apps/web/src/prop-inspect apps/server/src/closed-stacks-isolation packages/engine/src/v2/conversation-persistence.test.ts
~~~

全量失败分布：turn.action-points 两项；conversation-persistence、check-playtest.guard、closed-stacks-g1b.persistence、closed-stacks-g3.2a.fault 各一项。会话持久化定向复跑通过，保留首次失败记录。其余错误未按通过处理。

补充原单：[#84](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/84) 是实机部署验收，[#150](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/150) 是界面走查，[#155](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/155) 和 [#156](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/156) 是自动回合差异，[#185](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/185) 暂不实施剧情改动。[#192](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/192) 是证据长文溢出，不能凭 [#189](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/pull/189) 的道具检查就判已修。
