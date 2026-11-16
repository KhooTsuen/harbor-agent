/** 自检分组清单：加新组 = import 一行 + GROUPS 加一项；顺序即运行顺序，别顺手重排。 */
import { run as basics } from './groups/01-basics.mjs'
import { run as skillsMemory } from './groups/02-skills-memory.mjs'
import { run as fsSafety } from './groups/03-fs-safety.mjs'
import { run as reliability } from './groups/04-reliability.mjs'
import { run as agentLoop } from './groups/05-agent-loop.mjs'
import { run as promptState } from './groups/06-prompt-state.mjs'
import { run as personaRoutingGroup } from './groups/142-persona-routing.mjs'
import { run as northStarGroup } from './groups/143-north-star.mjs'
import { run as strictModeGroup } from './groups/144-strict-mode.mjs'
import { run as markStepDoneGroup } from './groups/145-mark-step-done.mjs'
import { run as memorySearchGroup } from './groups/146-memory-search.mjs'
import { run as fsRootScopeGroup } from './groups/147-fs-root-scope.mjs'
import { run as promptSplitGroup } from './groups/148-prompt-split.mjs'
import { run as providerBalanceGroup } from './groups/149-provider-balance.mjs'
import { run as usageReasoningGroup } from './groups/150-usage-reasoning.mjs'
import { run as pricingGroup } from './groups/151-pricing.mjs'
import { run as browserIdentityGroup } from './groups/152-browser-identity.mjs'
import { run as userConstraintsGroup } from './groups/153-user-constraints.mjs'
import { run as nativeHostGroup } from './groups/154-native-host.mjs'
import { run as nativeHostInstallGroup } from './groups/155-native-host-install.mjs'
import { run as extBridgeGroup } from './groups/156-ext-bridge.mjs'
import { run as extProtocolGroup } from './groups/157-ext-protocol.mjs'
import { run as extChatGroup } from './groups/158-ext-chat.mjs'
import { run as extCommandGroup } from './groups/160-ext-command.mjs'
import { run as observeGroup } from './groups/159-observe.mjs'
import { run as actGroup } from './groups/161-act.mjs'
import { run as m04RestGroup } from './groups/162-m04-rest.mjs'
import { run as edgeToolsGroup } from './groups/163-edge-tools.mjs'
import { run as m02PanelGroup } from './groups/164-m02-panel.mjs'
import { run as edgeOwnershipGroup } from './groups/174-edge-ownership.mjs'
import { run as edgeSitesDedupeGroup } from './groups/175-edge-sites-dedupe.mjs'
import { run as m02bCardsGroup } from './groups/176-m02b-cards.mjs'
import { run as m02cSettingsGroup } from './groups/177-m02c-settings.mjs'
import { run as compactChunkedGroup } from './groups/178-compact-chunked.mjs'
import { run as edgeP0Group } from './groups/179-edge-p0.mjs'
/* P0（2026-10-23 起）：历史轮次 / 压缩摘要 / 归属 / 折叠 / 协作口径 —— 细节见各组文件头 */
import { run as p0WindowCompactGroup } from './groups/180-p0-window-compact.mjs'
import { run as p0AttributionMemoryGroup } from './groups/181-p0-attribution-memory.mjs'
import { run as p0CompactWriteGroup } from './groups/182-p0-compact-write.mjs'
import { run as p0TrustWindowGroup } from './groups/183-p0-trust-window.mjs'
import { run as p0FoldKeepsRequirementsGroup } from './groups/184-p0-fold-keeps-requirements.mjs'
import { run as p0FoldHardBlockGroup } from './groups/185-p0-fold-hard-block.mjs'
/* P0-1（2026-10-23 第六轮）：「已提示」≠「已获确认」——有损阻断后的恢复条件 */
import { run as p0FoldResumeConsentGroup } from './groups/186-p0-fold-resume-consent.mjs'
/* P0（2026-11-01）：协作口径层 —— 先问再动 / 只在要点上开口 / 汇报 ≤300 字 */
import { run as p0SpeechGroup } from './groups/187-p0-speech.mjs'
/* 2026-11-01：让「先给计划」「开工前先问」两个开关真的会拦人（pre-write-gate） */
import { run as preWriteGateGroup } from './groups/190-pre-write-gate.mjs'
/* 2026-11-02：工具失败事实（蓝图阶段 A 第一切片）—— 退出码不再只留在文本里 */
import { run as toolFailureFactGroup } from './groups/191-tool-failure-fact.mjs'
/* 2026-11-02：项目记忆归属闭环（复用评估 §7）—— scope=project 记得住也找得回，别项目看不见 */
import { run as projectMemoryAttributionGroup } from './groups/192-project-memory-attribution.mjs'
/* 2026-11-02：经验生命周期（自我纠错）—— 失败只建候选、验证达标才注入、反例即暂停 */
import { run as experienceLifecycleGroup } from './groups/193-experience-lifecycle.mjs'
import { run as experienceE2EGroup } from './groups/194-experience-e2e.mjs'
/* 2026-11-02：四个反例回归（成功≠已验证 / 作用域+目标去重 / 脱敏失败放弃 / 纠正按消息去重） */
import { run as experienceCounterexampleGroup } from './groups/195-experience-counterexamples.mjs'
import { run as experienceCounterexampleBGroup } from './groups/196-experience-counterexamples-b.mjs'
import { run as experienceApprovalGroup } from './groups/197-experience-approval.mjs'
import { run as experienceLeftoversGroup } from './groups/200-experience-leftovers.mjs'
/* 2026-11-03：侧边栏显示整条会话（session:messages）—— 切片预算 / 合并规则 / 协议接线 / 锚点 */
import { run as edgeSidepanelHistoryGroup } from './groups/201-edge-sidepanel-history.mjs'
/* 2026-11-04：在设置里一键装浏览器插件 —— 固定 ID / 包装器字节纪律 / 真装一遍 / 不收路径 */
import { run as edgeInstallGroup } from './groups/202-edge-install.mjs'
/* 2026-11-04：扩展记录别当用户消息 —— 摘要从正文里抠 / source 走通 / 两侧共用折叠卡 */
import { run as edgeIngestNoteGroup } from './groups/203-edge-ingest-note.mjs'
/* 2026-11-04：MCP 调用也受本轮运行时约束管（allowTools / allowWrite / allowNetwork + 无确认通道 fail-closed） */
import { run as mcpRuntimeGateGroup } from './groups/204-mcp-runtime-gate.mjs'
/* 2026-11-04（C-1）：敏感文件批准后必须真的能读；记录语义（隔离/once/续期）另起一组 */
import { run as sensitiveGrantGroup } from './groups/205-sensitive-grant.mjs'
import { run as sensitiveGrantRecordGroup } from './groups/206-sensitive-grant-record.mjs'
import { run as memoryMetadataGroup } from './groups/207-memory-metadata.mjs'
/* 2026-11-05：去重键含 scope 与归属 —— 否则「只在本次会话生效」建不起来 */
import { run as memoryDedupeScopeGroup } from './groups/208-memory-dedupe-scope.mjs'
import { run as execParityGroup } from './groups/209-exec-parity.mjs'
import { run as llmAttributionGroup } from './groups/210-llm-attribution.mjs'
import { run as edgeTargetGuardGroup } from './groups/211-edge-target-guard.mjs'
import { run as userGrantsGroup } from './groups/213-user-grants.mjs'
/* P1-A/B（2026-11-07）：上下文消息完整性（空正文工具组 / 孤立 tool / 压缩尾巴）+ 用量口径 */
import { run as contextIntegrityGroup } from './groups/214-context-integrity.mjs'; import { run as usageAccountingGroup } from './groups/215-usage-accounting.mjs'; import { run as recallGroup } from './groups/216-recall.mjs'; import { run as rollbackToConflictGroup } from './groups/217-rollback-to-conflict.mjs'; import { run as growthAuthorizationGroup } from './groups/220-growth-authorization.mjs'; import { run as cardGrantGroup } from './groups/218-card-grant.mjs'; import { run as growthRetentionGroup } from './groups/219-growth-retention.mjs'; import { run as usageRealGroup } from './groups/225-usage-real.mjs'; import { run as dataLocationGroup } from './groups/221-data-location.mjs'; import { run as modelSelectionGroup } from './groups/224-model-selection.mjs'; import { run as migrateReliabilityGroup } from './groups/222-migrate-reliability.mjs'; import { run as migrateAsyncGroup } from './groups/223-migrate-async.mjs'; import { run as usageQueryGroup } from './groups/226-usage-query.mjs'; import { run as backupListPerfGroup } from './groups/227-backup-list-perf.mjs'
import { run as experienceLeftoversUiGroup } from './groups/201-experience-leftovers-ui.mjs'
/* 2026-11-02：界面选择器唯一真相源 —— 前缀匹配会点中「新建对话并指定目录」开原生框 */
import { run as uiSelectorsGroup } from './groups/198-ui-selectors.mjs'
import { run as experienceApprovalUiGroup } from './groups/199-experience-approval-ui.mjs'
import { run as codexAdapterGroup } from './groups/165-codex-adapter.mjs'
import { run as codexStabilityGroup } from './groups/166-codex-stability.mjs'
import { run as probeIsolationGroup } from './groups/167-probe-isolation.mjs'
import { run as projectRootsGroup } from './groups/169-project-roots.mjs'
import { run as collabGroup } from './groups/170-collab.mjs'
import { run as collabStateGroup } from './groups/171-collab-state.mjs'
import { run as downloadProgressGroup } from './groups/172-download-progress.mjs'
import { run as sessionMetaSlotGroup } from './groups/173-session-meta-slot.mjs'
import { run as testFixGroup } from './groups/168-test-fix.mjs'
import { run as llmBody } from './groups/07-llm-body.mjs'
import { run as limits } from './groups/08-limits.mjs'
import { run as browser } from './groups/09-browser.mjs'
import { run as plugins } from './groups/10-plugins.mjs'
import { run as images } from './groups/11-images.mjs'
import { run as requires } from './groups/12-requires.mjs'
import { run as imagesTool } from './groups/13-images-tool.mjs'
import { run as taskContext } from './groups/14-task-context.mjs'
import { run as lifecycle } from './groups/15-lifecycle.mjs'
import { run as eventsBus } from './groups/16-events.mjs'
import { run as metrics } from './groups/17-metrics.mjs'
import { run as plan } from './groups/18-plan.mjs'
import { run as abortTrace } from './groups/19-abort.mjs'
import { run as streamBatch } from './groups/20-streambatch.mjs'
import { run as resume } from './groups/21-resume.mjs'
import { run as recovery } from './groups/22-recovery.mjs'
import { run as approval } from './groups/23-approval.mjs'
import { run as errorKinds } from './groups/24-errors.mjs'
import { run as autoRecover } from './groups/25-autorecover.mjs'
import { run as continueAfterFail } from './groups/26-continue.mjs'
import { run as continuity } from './groups/27-continuity.mjs'
import { run as fileCache } from './groups/28-filecache.mjs'
import { run as contextCache } from './groups/29-contextcache.mjs'
import { run as taskName } from './groups/30-taskname.mjs'
import { run as sessionRedact } from './groups/31-session-redact.mjs'
import { run as notify } from './groups/32-notify.mjs'
import { run as confirmNotify } from './groups/111-confirm-notify.mjs'
import { run as browseNotify } from './groups/112-browse-notify.mjs'
import { run as trayGroup } from './groups/33-tray.mjs'
import { run as taskOutcome } from './groups/34-outcome.mjs'
import { run as checkpoint } from './groups/35-checkpoint.mjs'
import { run as diagnose } from './groups/36-diagnose.mjs'
import { run as writeDiff } from './groups/37-writediff.mjs'
import { run as changesetDiff } from './groups/38-changesetdiff.mjs'
import { run as perf } from './groups/39-perf.mjs'
import { run as taskIndex } from './groups/40-taskindex.mjs'
import { run as budgetGroup } from './groups/41-budget.mjs'
import { run as loopGuard } from './groups/42-loopguard.mjs'
import { run as consoleGroup } from './groups/43-console.mjs'
import { run as steeringGroup } from './groups/44-steering.mjs'
import { run as pauseGroup } from './groups/45-pause.mjs'
import { run as acceptanceGroup } from './groups/46-acceptance.mjs'
import { run as purgeGroup } from './groups/47-purge.mjs'
import { run as profileGroup } from './groups/48-profile.mjs'
import { run as injectionGroup } from './groups/49-injection.mjs'
import { run as pathEncoding } from './groups/50-path-encoding.mjs'
import { run as mcpPresets } from './groups/51-mcp-presets.mjs'
import { run as interrupted } from './groups/52-interrupted.mjs'
import { run as partialPersist } from './groups/53-partial-persist.mjs'
import { run as versionSync } from './groups/54-version-sync.mjs'
import { run as taskReuse } from './groups/55-task-reuse.mjs'
import { run as answers } from './groups/56-answers.mjs'
import { run as logging } from './groups/57-logging.mjs'
import { run as actionLog } from './groups/58-actionlog.mjs'
import { run as selectorStability } from './groups/59-selector.mjs'
import { run as answerPick } from './groups/60-answer-pick.mjs'
import { run as destructive } from './groups/61-destructive.mjs'
import { run as redactFields } from './groups/62-redact-fields.mjs'
import { run as durableIntent } from './groups/63-durable-intent.mjs'
import { run as approvalCenter } from './groups/64-approval-center.mjs'
import { run as tokenBadge } from './groups/65-token-badge.mjs'
import { run as rollbackTo } from './groups/66-rollback-to.mjs'
import { run as artifactGroup } from './groups/67-artifact.mjs'
import { run as skillPerms } from './groups/68-skill-perms.mjs'
import { run as providerCaps } from './groups/70-provider-caps.mjs'
import { run as memoryExplain } from './groups/71-memory-explain.mjs'
import { run as scheduleGroup } from './groups/72-schedule.mjs'
import { run as netPolicyGroup } from './groups/73-net-policy.mjs'
import { run as sessionCrypto } from './groups/74-session-crypto.mjs'
import { run as projectsGroup } from './groups/75-projects.mjs'
import { run as taskPresets } from './groups/76-task-presets.mjs'
import { run as consistencyGroup } from './groups/77-consistency.mjs'
import { run as boundsGroup } from './groups/78-bounds.mjs'
import { run as llmStream } from './groups/79-llm-stream.mjs'
import { run as handlersGroup } from './groups/80-handlers.mjs'
import { run as regenGroup } from './groups/81-regen.mjs'
import { run as taskIsolationGroup } from './groups/82-task-isolation.mjs'
import { run as branchPathGroup } from './groups/83-branch-path.mjs'
import { run as launchSummaryGroup } from './groups/84-launch-summary.mjs'
import { run as tokenOptGroup } from './groups/85-token-opt.mjs'
import { run as visionGroup } from './groups/86-vision.mjs'
import { run as modelChoiceGroup } from './groups/87-model-choice.mjs'
import { run as browserWaitGroup } from './groups/88-browser-wait.mjs'
import { run as errorObserverGroup } from './groups/89-error-observer.mjs'
import { run as errorReaderGroup } from './groups/90-error-reader.mjs'
import { run as switchWiringGroup } from './groups/91-switch-wiring.mjs'
import { run as roundTranscriptGroup } from './groups/92-round-transcript.mjs'
import { run as machinePromptGroup } from './groups/93-machine-prompt.mjs'
import { run as dataDoctorGroup } from './groups/94-data-doctor.mjs'
import { run as runStatsGroup } from './groups/95-run-stats.mjs'
import { run as replayRiskGroup } from './groups/96-replay-risk.mjs'
import { run as projectRulesGroup } from './groups/97-project-rules.mjs'
import { run as rollbackPreviewGroup } from './groups/98-rollback-preview.mjs'
import { run as rollbackConflictGroup } from './groups/212-rollback-conflict.mjs'
import { run as clarifyGroup } from './groups/99-clarify.mjs'
import { run as clarifyTimeoutGroup } from './groups/100-clarify-timeout.mjs'
import { run as confirmBridgeGroup } from './groups/101-confirm-bridge.mjs'
import { run as clarifyUnattendedGroup } from './groups/102-clarify-unattended.mjs'
import { run as clarifyWakeGroup } from './groups/103-clarify-wake.mjs'
import { run as clarifyNoticeGroup } from './groups/104-clarify-notice.mjs'
import { run as clarifyRuleGroup } from './groups/105-clarify-rule.mjs'
import { run as acceptanceVerdictGroup } from './groups/106-acceptance-verdicts.mjs'
import { run as clarifyExitsGroup } from './groups/107-clarify-exits.mjs'
import { run as scaleGateGroup } from './groups/108-scale-gate.mjs'
import { run as scaleConfigGroup } from './groups/109-scale-config.mjs'
import { run as scalePromptGroup } from './groups/110-scale-prompt.mjs'
import { run as probeGroup } from './groups/112-probe.mjs'
import { run as verifyHintGroup } from './groups/113-verify-hint.mjs'
import { run as projectFactsGroup } from './groups/114-project-facts.mjs'
import { run as memoryReflectGroup } from './groups/115-memory-reflect.mjs'
import { run as memoryConflictGroup } from './groups/133-memory-conflict-expire.mjs'
import { run as projectCompleteGroup } from './groups/116-project-context-complete.mjs'
import { run as urlPolicyGroup } from './groups/117-url-policy.mjs'
import { run as safeWriteGroup } from './groups/118-safe-write.mjs'
import { run as downloadGroup } from './groups/119-download.mjs'
import { run as editRulesGroup } from './groups/120-edit-rules.mjs'
import { run as browseNavGroup } from './groups/121-browse-nav.mjs'
import { run as modelProbeGroup } from './groups/122-model-probe.mjs'
import { run as subagentGroup } from './groups/123-subagent.mjs'
import { run as cardTimeoutGroup } from './groups/124-card-timeout.mjs'
import { run as decisionShapeGroup } from './groups/125-decision-shape.mjs'
import { run as eventTypesGroup } from './groups/126-event-types.mjs'
import { run as actionGroup } from './groups/127-action.mjs'
import { run as scaleTargetGroup } from './groups/128-scale-target.mjs'
import { run as actionPermissionGroup } from './groups/129-action-permission.mjs'
import { run as cdpHelpersGroup } from './groups/130-cdp-helpers.mjs'
import { run as testPromptGroup } from './groups/131-test-prompt.mjs'
import { run as planGateGroup } from './groups/132-plan-gate.mjs'
import { run as ipcChannelsGroup } from './groups/134-ipc-channels.mjs'
import { run as cdpGroup } from './groups/135-cdp.mjs'
import { run as browseReadGroup } from './groups/136-browse-read.mjs'
import { run as browseOpsGroup } from './groups/137-browse-ops.mjs'
import { run as browseHistoryGroup } from './groups/138-browse-history.mjs'
import { run as browseSettleGroup } from './groups/139-browse-settle.mjs'
import { run as shellHeartbeatGroup } from './groups/140-shell-heartbeat.mjs'
import { run as decisionEventNamesGroup } from './groups/141-decision-event-names.mjs'
import { run as usagePageFreezeGroup } from './groups/228-usage-page-freeze.mjs'
import { run as replyTruncationGroup } from './groups/229-reply-truncation.mjs'
import { run as summaryPhaseGroup } from './groups/230-summary-phase.mjs'
import { run as experienceMigrationRepairGroup } from './groups/232-experience-migration-repair.mjs'
import { run as experienceIdentityGroup } from './groups/233-experience-identity.mjs'
import { run as experienceTriageGroup } from './groups/231-experience-triage.mjs'
import { run as experienceCausalGroup } from './groups/234-experience-causal.mjs'
import { run as experienceCausalAcceptanceGroup } from './groups/235-experience-causal-acceptance.mjs'
import { run as experienceCausalLifecycleGroup } from './groups/236-experience-causal-lifecycle.mjs'
import { run as experienceRepairAttributionGroup } from './groups/237-experience-repair-attribution.mjs'
import { run as experienceLedgerFinishGroup } from './groups/238-experience-ledger-finish.mjs'
import { run as experienceFailureIsolationGroup } from './groups/239-experience-failure-isolation.mjs'
import { run as experienceInjectionTimeGroup } from './groups/240-experience-injection-time.mjs'
import { run as realExperienceGuardGroup } from './groups/241-real-experience-guard.mjs'
import { run as realExperienceEvidenceGroup } from './groups/242-real-experience-guard.mjs'
/* ★ 顺序即运行顺序，保持既有次序不动 */export const GROUPS = [
  basics, skillsMemory, fsSafety, reliability,
  agentLoop, promptState, switchWiringGroup, roundTranscriptGroup,
  llmBody, limits, browser, plugins,
  images, requires, imagesTool, taskContext,
  lifecycle, eventsBus, metrics, plan,
  abortTrace, streamBatch, resume, recovery,
  approval, errorKinds, autoRecover, continueAfterFail,
  continuity, fileCache, contextCache, taskName,
  sessionRedact, notify, confirmNotify, browseNotify,
  trayGroup, taskOutcome, checkpoint, diagnose,
  writeDiff, changesetDiff, perf, taskIndex,
  budgetGroup, loopGuard, consoleGroup, steeringGroup,
  pauseGroup, acceptanceGroup, purgeGroup, profileGroup,
  injectionGroup, pathEncoding, mcpPresets, interrupted,
  partialPersist, versionSync, taskReuse, answers,
  logging, actionLog, selectorStability, answerPick,
  destructive, redactFields, durableIntent, approvalCenter,
  tokenBadge, rollbackTo, artifactGroup, skillPerms, rollbackConflictGroup, rollbackToConflictGroup,
  providerCaps, memoryExplain, scheduleGroup, netPolicyGroup,
  sessionCrypto, projectsGroup, taskPresets, consistencyGroup,
  boundsGroup, llmStream, handlersGroup, regenGroup,
  taskIsolationGroup, branchPathGroup, launchSummaryGroup, tokenOptGroup,
  visionGroup, modelChoiceGroup, browserWaitGroup, browseNavGroup,
  modelProbeGroup, errorObserverGroup, errorReaderGroup, machinePromptGroup,
  dataDoctorGroup, runStatsGroup, replayRiskGroup, projectRulesGroup,
  rollbackPreviewGroup, clarifyGroup, clarifyTimeoutGroup, confirmBridgeGroup,
  clarifyUnattendedGroup, clarifyWakeGroup, clarifyNoticeGroup, clarifyRuleGroup,
  acceptanceVerdictGroup, clarifyExitsGroup, scaleGateGroup, scaleConfigGroup,
  scalePromptGroup, probeGroup, verifyHintGroup, projectFactsGroup,
  memoryReflectGroup, memoryConflictGroup, projectCompleteGroup, urlPolicyGroup,
  safeWriteGroup, downloadGroup, editRulesGroup, subagentGroup,
  cardTimeoutGroup, decisionShapeGroup, eventTypesGroup, actionGroup,
  scaleTargetGroup, actionPermissionGroup, cdpHelpersGroup, testPromptGroup,
  planGateGroup, personaRoutingGroup, northStarGroup, strictModeGroup,
  markStepDoneGroup, memorySearchGroup, fsRootScopeGroup, promptSplitGroup,
  providerBalanceGroup, usageReasoningGroup, pricingGroup, browserIdentityGroup,
  userConstraintsGroup, nativeHostGroup, nativeHostInstallGroup, ipcChannelsGroup,
  cdpGroup, browseReadGroup, browseOpsGroup, browseHistoryGroup,
  browseSettleGroup, shellHeartbeatGroup, decisionEventNamesGroup, extBridgeGroup,
  extProtocolGroup, extChatGroup, observeGroup, extCommandGroup,
  actGroup, m04RestGroup, edgeToolsGroup, m02PanelGroup,
  codexAdapterGroup, codexStabilityGroup, probeIsolationGroup, testFixGroup,
  projectRootsGroup, collabGroup, collabStateGroup, downloadProgressGroup,
  sessionMetaSlotGroup, edgeOwnershipGroup, edgeSitesDedupeGroup, m02bCardsGroup,
  m02cSettingsGroup, compactChunkedGroup, edgeP0Group, p0WindowCompactGroup,
  p0AttributionMemoryGroup, p0CompactWriteGroup, p0TrustWindowGroup, p0FoldKeepsRequirementsGroup,
  p0FoldHardBlockGroup, p0FoldResumeConsentGroup, p0SpeechGroup,
  preWriteGateGroup, toolFailureFactGroup, projectMemoryAttributionGroup,
  experienceLifecycleGroup, experienceE2EGroup, experienceCounterexampleGroup, experienceCounterexampleBGroup,
  experienceApprovalGroup, uiSelectorsGroup, experienceApprovalUiGroup, experienceLeftoversGroup,
  experienceLeftoversUiGroup, edgeSidepanelHistoryGroup, edgeInstallGroup, edgeIngestNoteGroup, mcpRuntimeGateGroup, sensitiveGrantGroup, sensitiveGrantRecordGroup,
  memoryMetadataGroup, memoryDedupeScopeGroup, execParityGroup, llmAttributionGroup, edgeTargetGuardGroup, userGrantsGroup, contextIntegrityGroup, usageAccountingGroup, recallGroup, cardGrantGroup, growthRetentionGroup, dataLocationGroup, usageRealGroup, modelSelectionGroup, migrateReliabilityGroup, migrateAsyncGroup, usagePageFreezeGroup, usageQueryGroup, backupListPerfGroup, replyTruncationGroup,
  growthAuthorizationGroup, summaryPhaseGroup, experienceTriageGroup, experienceMigrationRepairGroup, experienceIdentityGroup, experienceCausalGroup, experienceCausalAcceptanceGroup, experienceCausalLifecycleGroup, experienceRepairAttributionGroup, experienceLedgerFinishGroup, experienceFailureIsolationGroup, experienceInjectionTimeGroup, realExperienceGuardGroup, realExperienceEvidenceGroup,
]