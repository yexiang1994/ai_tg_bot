import { setMaxListeners } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createArtifactStore, type ArtifactStore } from "../artifacts/index.js";
import { createRoleExecutorRegistry } from "../executors/registry.js";
import type { RoleExecutor, RoleExecutorRegistry } from "../executors/types.js";
import { isMessageAllowedForRole, isMessageAllowedGlobally, routeMessageToRoles } from "../router/index.js";
import { createStorage, type Storage } from "../storage/index.js";
import { createTelegramGateway, type TelegramGateway } from "../telegram/index.js";
import type { ArtifactRecord, ArtifactType, OrchestratorConfig, ProjectConfig, RoleConfig, StandardMessage, TaskRecord, TaskStage } from "../types.js";
import { WorkspaceTaskQueue } from "../queue/index.js";
import {
  extractHandoffAssignee,
  extractQAVerdict,
  extractSelfCheckPassed,
  looksLikeTestPlan,
  looksLikeTestReport,
  stageForRole,
} from "../workflow/parsers.js";
import { buildRoleMetaReply, isRoleMetaQuestion, summarizePipeline } from "./meta.js";
import {
  diagnoseNoReply,
  formatNoReplyDiagnosis,
  formatSkipExplanation,
  isNoReplyQuestion,
  shouldExplainSkippedReply,
  type SkipReason,
} from "./no-reply-diagnosis.js";
import { filterMeaningfulTasks, formatProgressReply, formatTaskListReply, isMeaningfulTask } from "./task-report.js";
import { formatTaskId, resolveTaskByRef } from "./task-ids.js";
import { createTaskMonitor } from "./task-monitor-runner.js";
import {
  checkRetryLimit,
  classifyProblemType,
  extractRetryEventsFromTasks,
  type RetryProblemType,
} from "./retry-guard.js";

export interface OrchestratorApp {
  start(): Promise<void>;
  handleMessage(message: StandardMessage): Promise<void>;
  stop(reason?: string): void;
}

const TELEGRAM_STARTUP_TIMEOUT_MS = 30_000;

interface QARejectSummary {
  reason: string;
  issues: string[];
  issueLabel: string;
  artifactPath?: string;
}

interface ProjectRejectSummary {
  reason: string;
}

export function createOrchestratorApp(
  config: OrchestratorConfig,
  dependencies: Partial<{
    storage: Storage;
    telegram: TelegramGateway;
    executor: RoleExecutorRegistry;
    /** @deprecated inject executor instead */
    codex: Pick<RoleExecutor, "run">;
    artifacts: ArtifactStore;
  }> = {},
): OrchestratorApp {
  const storage = dependencies.storage ?? createStorage(config.storage.sqlitePath);
  const telegram = dependencies.telegram ?? createTelegramGateway(config);
  const executor =
    dependencies.executor ??
    (dependencies.codex
      ? {
          run: (role, message, options) => dependencies.codex!.run(role, message, options),
        }
      : createRoleExecutorRegistry(config, storage));
  const artifacts = dependencies.artifacts ?? createArtifactStore(config.artifacts);
  const queue = new WorkspaceTaskQueue({ maxConcurrentWorkspaces: config.codex.maxConcurrentWorkspaces });
  const taskMessages = new Map<string, StandardMessage>();
  const roleTimeoutMs = config.cursor.timeoutSeconds * 1000;
  const roleTimeoutSeconds = roleTimeoutMs / 1000;
  let draining: Promise<void> | null = null;

  for (const project of config.projects.items) {
    storage.upsertProject(project);
  }

  const recoveredTasks = storage.recoverInterruptedTasks({ olderThanMinutes: 10 });
  if (recoveredTasks.length > 0) {
    console.warn(
      `[orchestrator] recovered ${recoveredTasks.length} interrupted task(s): ${recoveredTasks.map((task) => task.id).join(", ")}`,
    );
  }

  const monitoring = config.monitoring ?? {
    enabled: true,
    scanIntervalSeconds: 180,
    notifyAfterSeconds: 180,
  };
  const taskMonitor = createTaskMonitor({
    storage,
    telegram,
    roles: config.roles,
    enabled: monitoring.enabled,
    config: {
      scanIntervalMs: monitoring.scanIntervalSeconds * 1000,
      notifyAfterMs: monitoring.notifyAfterSeconds * 1000,
    },
    botIdForRole,
    log: (line) => console.log(line),
  });

  async function handleMessage(message: StandardMessage): Promise<void> {
    storage.saveTelegramUpdate(message);

    if (await handleRobotTestBotHandoff(message)) {
      return;
    }

    if (message.isFromBot && !config.telegram.allowBotMessages) {
      console.log(`[orchestrator:debug:msg] isFromBot=true, skipping`);
      storage.createTask({
        ...buildTaskInput(message),
        roleId: "system",
        workspace: "system",
        status: "skipped",
        error: "message from a Telegram Bot account; bot-to-bot handoff is handled internally",
      });
      return;
    }

    if (isAddressedToAnotherBot(message)) {
      storage.createTask({
        ...buildTaskInput(message),
        roleId: "system",
        workspace: "system",
        status: "skipped",
        error: "message addressed to another Telegram bot",
      });
      return;
    }

    if (isAddressedToAnotherRole(message)) {
      storage.createTask({
        ...buildTaskInput(message),
        roleId: "system",
        workspace: "system",
        status: "skipped",
        error: "message addressed to another role",
      });
      return;
    }

    if (!isMessageAllowedGlobally(message, config.telegram.allowedChatIds, config.telegram.allowedUserIds)) {
      storage.createTask({
        ...buildTaskInput(message),
        roleId: "system",
        workspace: "system",
        status: "skipped",
        error: "message not allowed by global Telegram allow list",
      });
      await replySkipExplanation(message, "global_denied");
      return;
    }

    if (await handleWorkflowCommand(message)) {
      return;
    }

    if (await handleRoleMetaQuestion(message)) {
      return;
    }

    const roles = rolesForMessage(message);
    if (config.workflow && !isDirectExecution(message) && !shouldRunTargetedRoleDirectly(message, roles)) {
      await handleProductFirstMessage(message, roles);
      return;
    }

    if (roles.length === 0) {
      storage.createTask({
        ...buildTaskInput(message),
        roleId: "system",
        workspace: "system",
        status: "skipped",
        error: "no role triggers matched",
      });
      await replySkipExplanation(message, "no_trigger");
      return;
    }

    let enqueuedCount = 0;
    for (const baseRole of roles) {
      const role = resolveRoleWorkspace(baseRole, message);
      if (!isMessageAllowedForRole(message, role)) {
        storage.createTask({
          ...buildTaskInput(message),
          roleId: role.roleId,
          workspace: role.workspace,
          status: "skipped",
          error: "message not allowed by role allow list",
        });
        continue;
      }

      if (
        role.roleId === "frontend" &&
        config.workflow?.requireProductPlanForImplementation &&
        !isDirectExecution(message)
      ) {
        const blockedTask = storage.createTask({
          ...buildTaskInput(message),
          roleId: role.roleId,
          assignedRoleId: role.roleId,
          workspace: role.workspace,
          status: "blocked",
          stage: "blocked",
          error: "Product Plan is required before frontend implementation",
        });
        storage.addTaskEvent(blockedTask.id, "blocked", { reason: "missing_product_plan" });
        await telegram.reply(message.chatId, `前端任务已阻塞：缺少 Product Plan。\ntaskId: ${formatTaskId(blockedTask.id)}`, {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: botIdForRole(role),
        });
        continue;
      }

      const task = storage.createTask({
        ...buildTaskInput(message),
        roleId: role.roleId,
        workspace: role.workspace,
        stage: stageForRole(role.roleId, isDirectExecution(message)),
      });
      storage.addTaskEvent(task.id, "queued", { roleId: role.roleId });
      enqueueTask(task, message);
      acknowledgeTaskInBackground(task, role, "已收到任务，已加入执行队列。");
      enqueuedCount += 1;
    }

    if (enqueuedCount === 0) {
      await replySkipExplanation(message, "role_denied");
    }

    draining ??= queue
      .drain((task) => processTaskSafely(task, message))
      .finally(() => {
        draining = null;
      });

    await draining;
  }

  async function runTask(task: TaskRecord, message: StandardMessage): Promise<void> {
    const baseRole = config.roles.find((candidate) => candidate.roleId === task.roleId);
    const role = baseRole ? { ...baseRole, workspace: task.workspace } : undefined;
    if (!role) {
      const error = `Unknown role: ${task.roleId}`;
      storage.updateTaskStatus(task.id, "failed", error);
      const replyBotId = config.roles.find((candidate) => candidate.roleId === task.roleId)?.telegramBotId ?? message.sourceBotId;
      await telegram.reply(task.chatId, `[系统]\n任务失败: ${error}\ntaskId: ${formatTaskId(task.id)}`, {
        threadId: task.threadId,
        replyToMessageId: task.messageId,
        botId: replyBotId,
      });
      return;
    }

    storage.incrementTaskAttempts(task.id);
    storage.updateTaskStatus(task.id, "running");
    storage.addTaskEvent(task.id, "started", { workspace: task.workspace });

    try {
      const taskMessage = messageForTask(task, message);
      const result = await runRoleWithTimeout(role, taskMessage);
      const resultText = result?.text ?? "";
      storage.addTaskEvent(task.id, "agent_output", result);
      storage.addTaskEvent(task.id, "codex_output", result);

      if (isFrontendStage(task.stage)) {
        await handleFrontendTaskCompletion(task, message, role, resultText);
        return;
      }

      if (isQAStage(task.stage)) {
        await handleQATaskCompletion(task, message, role, resultText);
        return;
      }

      if (task.stage === "project_review") {
        await handleProjectReviewTaskCompletion(task, message, role, resultText);
        return;
      }

      if (task.stage === "product_planning") {
        await handleProductTaskCompletion(task, message, role, resultText);
        return;
      }

      if (task.roleId === "robot_test") {
        await handleRobotTestTaskCompletion(task, role, resultText);
        return;
      }

      let artifact: ArtifactRecord | null = null;
      if (task.stage === "frontend_planning" || task.stage === "frontend_implementation") {
        artifact = writeImplementationPlan(task, role, resultText);
        storage.attachArtifactToTask(task.id, artifact.id);
        storage.updateTaskStage(task.id, "done");
      }
      storage.updateTaskStatus(task.id, "succeeded");
      await telegram.reply(task.chatId, artifact ? formatArtifactReply(role, artifact, resultText) : formatReply(role, resultText), {
        threadId: task.threadId,
        replyToMessageId: task.messageId,
        botId: botIdForRole(role),
        document: artifact ? { path: artifact.path } : undefined,
      });
      storage.addTaskEvent(task.id, "telegram_reply", { text: result.text });
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      storage.updateTaskStatus(task.id, "failed", messageText);
      storage.updateTaskStage(task.id, "blocked");
      storage.addTaskEvent(task.id, "failed", { error: messageText });
      await telegram.reply(task.chatId, `Role ${role.displayName} failed: ${messageText}`, {
        threadId: task.threadId,
        replyToMessageId: task.messageId,
        botId: botIdForRole(role),
      });
    }
  }

  async function handleRobotTestTaskCompletion(task: TaskRecord, role: RoleConfig, resultText: string): Promise<void> {
    const artifact = writeTestReport(task, role, resultText);
    storage.attachArtifactToTask(task.id, artifact.id);
    const hasPassVerdict = /verdict:\s*pass/i.test(resultText);
    const hasFailVerdict = /verdict:\s*fail/i.test(resultText);
    if (hasFailVerdict || !hasPassVerdict) {
      const error = hasFailVerdict ? "Flow test verdict failed" : "Flow test verdict missing";
      storage.updateTaskStage(task.id, "blocked");
      storage.updateTaskStatus(task.id, "failed", error);
      storage.addTaskEvent(task.id, "flow_test_failed", { artifactId: artifact.id, error });
    } else {
      storage.updateTaskStage(task.id, "done");
      storage.updateTaskStatus(task.id, "succeeded");
      storage.addTaskEvent(task.id, "flow_test_passed", { artifactId: artifact.id });
    }
    await telegram.reply(task.chatId, formatArtifactReply(role, artifact, resultText), {
      threadId: task.threadId,
      replyToMessageId: task.messageId,
      botId: botIdForRole(role),
      document: { path: artifact.path },
    });
    storage.addTaskEvent(task.id, "flow_test_reported", { artifactId: artifact.id });
    storage.addTaskEvent(task.id, "telegram_reply", { text: resultText });
  }

  async function processTaskSafely(task: TaskRecord, message: StandardMessage): Promise<void> {
    const taskMessage = taskMessages.get(task.id) ?? messageFromTaskRecord(task, message);
    try {
      await runTask(task, taskMessage);
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      storage.addTaskEvent(task.id, "telegram_reply_failed", { error: messageText });
      console.warn(`[orchestrator] task ${task.id} processor failed after task state update: ${messageText}`);
    } finally {
      taskMessages.delete(task.id);
    }
  }

  async function handleFrontendTaskCompletion(
    task: TaskRecord,
    message: StandardMessage,
    role: RoleConfig,
    resultText: string,
  ): Promise<void> {
    const artifact = writeImplementationPlan(task, role, resultText);
    storage.attachArtifactToTask(task.id, artifact.id);

    if (config.workflow?.requireSelfCheckBeforeQA && !extractSelfCheckPassed(resultText)) {
      // 三点叫停检查：自检反复不通过
      const allTasks = storage.listTasks();
      const retryEvents = extractRetryEventsFromTasks(allTasks);
      const stopResult = checkRetryLimit(retryEvents, "self_check_fail", task.parentTaskId, findRootTaskId(task.id));

      if (stopResult.shouldStop) {
        storage.updateTaskStage(task.id, "blocked");
        storage.updateTaskStatus(task.id, "blocked", `三点叫停: ${stopResult.message}`);
        storage.addTaskEvent(task.id, "retry_stopped", {
          problemType: "self_check_fail",
          count: stopResult.count,
          history: stopResult.history,
        });
        await telegram.reply(
          task.chatId,
          stopResult.message,
          {
            threadId: task.threadId,
            replyToMessageId: task.messageId,
            botId: botIdForRole(role),
          },
        );
        return;
      }

      storage.updateTaskStage(task.id, "frontend_self_check");
      storage.updateTaskStatus(task.id, "failed", "Self-check missing or failed");
      storage.addTaskEvent(task.id, "self_check_failed", {});
      await telegram.reply(
        task.chatId,
        `[${role.displayName}]\n自检未通过或缺少 Self-check: PASS。\n请修复后重新提交。\ntaskId: ${formatTaskId(task.id)}`,
        {
          threadId: task.threadId,
          replyToMessageId: task.messageId,
          botId: botIdForRole(role),
        },
      );
      return;
    }

    storage.updateTaskStage(task.id, "ready_for_qa");
    storage.updateTaskStatus(task.id, "succeeded");
    const qaMention = telegramMentionForRoleId("ptest");
    await telegram.reply(
      task.chatId,
      formatArtifactReply(role, artifact, resultText) +
        (config.workflow?.requireQAAfterImplementation && qaMention
          ? `\n交接: ${qaMention} 请根据 Product Plan 与交付物进行验收测试。`
          : ""),
      {
        threadId: task.threadId,
        replyToMessageId: task.messageId,
        botId: botIdForRole(role),
        document: { path: artifact.path },
      },
    );
    storage.addTaskEvent(task.id, "telegram_reply", { text: resultText });

    if (config.workflow?.requireQAAfterImplementation) {
      await enqueueQATask(task, message, artifact);
    } else {
      storage.updateTaskStage(task.id, "done");
    }
  }

  async function handleProductTaskCompletion(
    task: TaskRecord,
    message: StandardMessage,
    role: RoleConfig,
    resultText: string,
  ): Promise<void> {
    if (!looksLikeProductPlan(resultText)) {
      storage.updateTaskStage(task.id, "done");
      storage.updateTaskStatus(task.id, "succeeded");
      await telegram.reply(task.chatId, formatReply(role, resultText), {
        threadId: task.threadId,
        replyToMessageId: task.messageId,
        botId: botIdForRole(role),
      });
      storage.addTaskEvent(task.id, "telegram_reply", { text: resultText });
      return;
    }

    const artifact = writeProductPlan(task, role, resultText);
    storage.attachArtifactToTask(task.id, artifact.id);
    storage.updateTaskStage(task.id, "ready_for_frontend");
    storage.updateTaskStatus(task.id, "succeeded");
    await telegram.reply(
      task.chatId,
      formatPlanReply("Product Plan", artifact, resultText, {
        assigneeMention: telegramMentionForRoleId("frontend") ?? "@frontend",
        instruction: "请根据 Product Plan 制定开发计划并实施。",
      }),
      {
        threadId: task.threadId,
        replyToMessageId: task.messageId,
        botId: botIdForRole(role),
        document: { path: artifact.path },
      },
    );
    storage.addTaskEvent(task.id, "telegram_reply", { text: resultText });
    if (extractHandoffAssignee(resultText) === "frontend") {
      await enqueueFrontendTaskFromProductPlan(task, message, artifact);
    }
  }

  async function handleQATaskCompletion(
    task: TaskRecord,
    message: StandardMessage,
    role: RoleConfig,
    resultText: string,
  ): Promise<void> {
    let primaryArtifact: ArtifactRecord | null = null;

    if (looksLikeTestPlan(resultText)) {
      primaryArtifact = writeTestPlan(task, role, resultText);
      storage.attachArtifactToTask(task.id, primaryArtifact.id);
      storage.updateTaskStage(task.id, "qa_testing");
    }

    if (looksLikeTestReport(resultText) || /verdict:/i.test(resultText)) {
      const report = writeTestReport(task, role, resultText);
      primaryArtifact = report;
      if (!task.artifactId) {
        storage.attachArtifactToTask(task.id, report.id);
      }
    }

    const verdict = extractQAVerdict(resultText);

    if (verdict.pass) {
      storage.updateTaskStage(task.id, "qa_passed");
      storage.updateTaskStatus(task.id, "succeeded");
      const projectMention = telegramMentionForRoleId("project") ?? "@project";
      await telegram.reply(
        task.chatId,
        formatPlanReply("Test Report", primaryArtifact, resultText, {
          assigneeMention: projectMention,
          instruction: "验收已通过，项目可归档或部署。",
        }),
        {
          threadId: task.threadId,
          replyToMessageId: task.messageId,
          botId: botIdForRole(role),
          document: primaryArtifact ? { path: primaryArtifact.path } : undefined,
        },
      );
      storage.addTaskEvent(task.id, "qa_passed", { verdict });
      await enqueueProjectReviewTask(task, message, primaryArtifact);
      return;
    }

    const rejectRoleId = verdict.reject ?? "frontend";
    const rejectSummary = buildQARejectSummary(verdict.reason ?? "QA rejected", resultText, primaryArtifact);
    storage.updateTaskStage(task.id, rejectRoleId === "pm" ? "rejected_to_pm" : "rejected_to_dev");
    storage.updateTaskStatus(task.id, "failed", rejectSummary.reason);
    const rejectMention = telegramMentionForRoleId(rejectRoleId) ?? `@${rejectRoleId}`;
    await telegram.reply(
      task.chatId,
      [
        `[${role.displayName}] 验收未通过`,
        `Verdict: FAIL`,
        `打回: ${rejectMention}`,
        `原因: ${rejectSummary.reason}`,
        rejectSummary.issues.length > 0 ? `Failed items: ${rejectSummary.issues.join("；")}` : undefined,
        primaryArtifact ? `Path: ${primaryArtifact.path}` : undefined,
      ]
        .filter((line): line is string => line !== undefined && line.length > 0)
        .join("\n"),
      {
        threadId: task.threadId,
        replyToMessageId: task.messageId,
        botId: botIdForRole(role),
        document: primaryArtifact ? { path: primaryArtifact.path } : undefined,
      },
    );
    storage.addTaskEvent(task.id, "qa_rejected", { rejectRoleId, reason: rejectSummary.reason, issues: rejectSummary.issues });
    await enqueueRejectTask(task, message, rejectRoleId, rejectSummary);
  }

  async function handleProjectReviewTaskCompletion(
    task: TaskRecord,
    message: StandardMessage,
    role: RoleConfig,
    resultText: string,
  ): Promise<void> {
    const verdict = extractProjectAcceptanceVerdict(resultText);
    if (verdict.pass) {
      storage.updateTaskStage(task.id, "done");
      storage.updateTaskStatus(task.id, "succeeded");
      await telegram.reply(task.chatId, formatReply(role, resultText), {
        threadId: task.threadId,
        replyToMessageId: task.messageId,
        botId: botIdForRole(role),
      });
      storage.addTaskEvent(task.id, "project_accepted", { verdict });
      return;
    }

    const summary = { reason: verdict.reason ?? "Project acceptance failed" };
    storage.updateTaskStage(task.id, "rejected_to_pm");
    storage.updateTaskStatus(task.id, "failed", summary.reason);
    await telegram.reply(
      task.chatId,
      [
        `[${role.displayName}] 项目验收未通过`,
        "Verdict: FAIL",
        `打回: ${telegramMentionForRoleId("pm") ?? "@pm"}`,
        `原因: ${summary.reason}`,
      ].join("\n"),
      {
        threadId: task.threadId,
        replyToMessageId: task.messageId,
        botId: botIdForRole(role),
      },
    );
    storage.addTaskEvent(task.id, "project_rejected", summary);
    await enqueueProjectRejectTask(task, message, summary);
  }

  async function enqueueQATask(parentTask: TaskRecord, message: StandardMessage, implArtifact: ArtifactRecord): Promise<void> {
    const basePtestRole = config.roles.find((candidate) => candidate.roleId === "ptest");
    if (!basePtestRole) {
      return;
    }

    const ptestRole = resolveRoleWorkspace(basePtestRole, message);
    const qaTask = storage.createTask({
      ...buildTaskInput(message, parentTask.projectId),
      parentTaskId: parentTask.id,
      roleId: ptestRole.roleId,
      assignedRoleId: ptestRole.roleId,
      workspace: ptestRole.workspace,
      stage: "qa_planning",
      artifactId: implArtifact.id,
    });
    storage.addTaskEvent(qaTask.id, "queued_for_qa", { parentTaskId: parentTask.id });
    enqueueTask(qaTask, message);
    acknowledgeTaskInBackground(qaTask, ptestRole, "已收到全栈交付，开始制定测试计划并执行验收。");
  }

  async function enqueueFrontendTaskFromProductPlan(
    parentTask: TaskRecord,
    message: StandardMessage,
    productPlan: ArtifactRecord,
  ): Promise<void> {
    const baseFrontendRole = config.roles.find((candidate) => candidate.roleId === "frontend");
    if (!baseFrontendRole) {
      return;
    }

    const frontendRole = resolveRoleWorkspace(baseFrontendRole, message);
    const frontendTask = storage.createTask({
      ...buildTaskInput(message, parentTask.projectId),
      parentTaskId: parentTask.id,
      roleId: frontendRole.roleId,
      assignedRoleId: frontendRole.roleId,
      workspace: frontendRole.workspace,
      stage: "frontend_planning",
      artifactId: productPlan.id,
    });
    storage.addTaskEvent(frontendTask.id, "queued", {
      roleId: frontendRole.roleId,
      sourceProductPlanTaskId: parentTask.id,
    });
    enqueueTask(frontendTask, message);
    acknowledgeTaskInBackground(frontendTask, frontendRole, "已收到产品计划，开始制定开发计划并实施。");
  }

  async function enqueueProjectReviewTask(
    parentTask: TaskRecord,
    message: StandardMessage,
    testReportArtifact: ArtifactRecord | null,
  ): Promise<void> {
    const baseProjectRole = config.roles.find((candidate) => candidate.roleId === "project");
    if (!baseProjectRole) {
      return;
    }

    const projectRole = resolveRoleWorkspace(baseProjectRole, message);
    const projectTask = storage.createTask({
      ...buildTaskInput(message, parentTask.projectId),
      parentTaskId: parentTask.id,
      roleId: projectRole.roleId,
      assignedRoleId: projectRole.roleId,
      workspace: projectRole.workspace,
      stage: "project_review",
      artifactId: testReportArtifact?.id,
      text: formatProjectReviewTaskText(message.text, testReportArtifact),
    });
    storage.addTaskEvent(projectTask.id, "queued_for_project_review", { parentTaskId: parentTask.id });
    enqueueTask(projectTask, message);
    acknowledgeTaskInBackground(projectTask, projectRole, "已收到测试通过结果，开始项目经理验收。");
  }

  async function enqueueRejectTask(
    parentTask: TaskRecord,
    message: StandardMessage,
    rejectRoleId: string,
    summary: QARejectSummary,
  ): Promise<void> {
    // 三点叫停检查：同一任务链上相同类型的问题是否已出现 3 次
    const problemType: RetryProblemType = rejectRoleId === "pm" ? "qa_reject_pm" : "qa_reject_dev";
    const allTasks = storage.listTasks();
    const retryEvents = extractRetryEventsFromTasks(allTasks);
    const stopResult = checkRetryLimit(retryEvents, problemType, parentTask.id, findRootTaskId(parentTask.id));

    if (stopResult.shouldStop) {
      // 叫停：创建 blocked 任务并通知人工
      const baseRole = config.roles.find((candidate) => candidate.roleId === rejectRoleId);
      const role = baseRole ? resolveRoleWorkspace(baseRole, message) : undefined;
      const blockedTask = storage.createTask({
        ...buildTaskInput(message, parentTask.projectId),
        parentTaskId: parentTask.id,
        roleId: rejectRoleId,
        assignedRoleId: rejectRoleId,
        workspace: role?.workspace ?? "system",
        status: "blocked",
        stage: "blocked",
        error: `三点叫停: ${stopResult.message}`,
      });
      storage.addTaskEvent(blockedTask.id, "retry_stopped", {
        problemType,
        count: stopResult.count,
        history: stopResult.history,
        parentTaskId: parentTask.id,
      });
      const botId = role ? botIdForRole(role) : message.sourceBotId;
      await telegram.reply(
        message.chatId,
        stopResult.message,
        {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId,
        },
      );
      return;
    }

    const baseRole = config.roles.find((candidate) => candidate.roleId === rejectRoleId);
    if (!baseRole) {
      return;
    }

    const role = resolveRoleWorkspace(baseRole, message);
    const childTask = storage.createTask({
      ...buildTaskInput(message, parentTask.projectId),
      parentTaskId: parentTask.id,
      roleId: role.roleId,
      assignedRoleId: role.roleId,
      workspace: role.workspace,
      stage: stageForRole(role.roleId),
      text: formatQARejectTaskText(message.text, rejectRoleId, summary),
    });
    storage.addTaskEvent(childTask.id, "queued_by_qa_reject", {
      parentTaskId: parentTask.id,
      reason: summary.reason,
      issues: summary.issues,
    });
    enqueueTask(childTask, message);
    acknowledgeTaskInBackground(childTask, role, `收到，正在处理验收问题：${summary.issueLabel}`);
  }

  async function enqueueProjectRejectTask(
    parentTask: TaskRecord,
    message: StandardMessage,
    summary: ProjectRejectSummary,
  ): Promise<void> {
    // 三点叫停检查：项目验收打回是否已出现 3 次
    const allTasks = storage.listTasks();
    const retryEvents = extractRetryEventsFromTasks(allTasks);
    const stopResult = checkRetryLimit(retryEvents, "project_reject", parentTask.id, findRootTaskId(parentTask.id));

    if (stopResult.shouldStop) {
      const blockedTask = storage.createTask({
        ...buildTaskInput(message, parentTask.projectId),
        parentTaskId: parentTask.id,
        roleId: config.workflow?.defaultIntakeRole ?? "pm",
        assignedRoleId: config.workflow?.defaultIntakeRole ?? "pm",
        workspace: "system",
        status: "blocked",
        stage: "blocked",
        error: `三点叫停: ${stopResult.message}`,
      });
      storage.addTaskEvent(blockedTask.id, "retry_stopped", {
        problemType: "project_reject",
        count: stopResult.count,
        history: stopResult.history,
        parentTaskId: parentTask.id,
      });
      await telegram.reply(
        message.chatId,
        stopResult.message,
        {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        },
      );
      return;
    }

    const basePmRole = config.roles.find((candidate) => candidate.roleId === config.workflow?.defaultIntakeRole);
    if (!basePmRole) {
      return;
    }

    const pmRole = resolveRoleWorkspace(basePmRole, message);
    const pmTask = storage.createTask({
      ...buildTaskInput(message, parentTask.projectId),
      parentTaskId: parentTask.id,
      roleId: pmRole.roleId,
      assignedRoleId: pmRole.roleId,
      workspace: pmRole.workspace,
      stage: "product_planning",
      text: formatProjectRejectTaskText(message.text, summary),
    });
    storage.addTaskEvent(pmTask.id, "queued_by_project_reject", {
      parentTaskId: parentTask.id,
      reason: summary.reason,
    });
    enqueueTask(pmTask, message);
    acknowledgeTaskInBackground(pmTask, pmRole, `收到，正在根据项目验收问题修改产品计划：${summary.reason}`);
  }

  async function drainQueue(message: StandardMessage): Promise<void> {
    draining ??= queue
      .drain((task) => processTaskSafely(task, message))
      .finally(() => {
        draining = null;
      });
    await draining;
  }

  function enqueueTask(task: TaskRecord, sourceMessage: StandardMessage): void {
    taskMessages.set(task.id, sourceMessage);
    queue.enqueue(task);
  }

  async function handleProductFirstMessage(message: StandardMessage, matchedRoles: RoleConfig[]): Promise<void> {
    const basePmRole = config.roles.find((role) => role.roleId === config.workflow?.defaultIntakeRole);
    const pmRole = basePmRole ? resolveRoleWorkspace(basePmRole, message) : undefined;
    if (!pmRole) {
      storage.createTask({
        ...buildTaskInput(message),
        roleId: "system",
        workspace: "system",
        status: "blocked",
        stage: "blocked",
        error: `default intake role not found: ${config.workflow?.defaultIntakeRole}`,
      });
      await telegram.reply(
        message.chatId,
        `无法处理需求：未找到产品经理角色（${config.workflow?.defaultIntakeRole}）。\n请检查 orchestrator 配置。`,
        {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        },
      );
      return;
    }

    const originalFrontendRole = matchedRoles.find((role) => role.roleId === "frontend");

    // Deduplicate: prevent the same user message (same updateId) from creating
    // multiple PM tasks when received by different bots simultaneously.
    // If a non-skipped PM task already exists for this updateId, skip creation.
    const existingPmTask = storage.listTasks().find(
      (t) => t.updateId === message.updateId && t.roleId === pmRole.roleId && t.status !== "skipped",
    );
    if (existingPmTask) {
      storage.createTask({
        ...buildTaskInput(message),
        roleId: "system",
        workspace: "system",
        status: "skipped",
        error: `duplicate PM task for updateId=${message.updateId}; existing task=${existingPmTask.id.substring(0, 8)}`,
      });
      return;
    }

    const pmTask = storage.createTask({
      ...buildTaskInput(message),
      roleId: pmRole.roleId,
      assignedRoleId: pmRole.roleId,
      workspace: pmRole.workspace,
      stage: "product_planning",
    });
    acknowledgeTaskInBackground(pmTask, pmRole, "已收到任务，产品经理开始做需求分析和整体规划。");

    let productPlan: ArtifactRecord | null = null;
    let productPlanText = "";
    let handoffAssignee: string | null = null;
    let shouldCreateFrontend = false;
    try {
      storage.incrementTaskAttempts(pmTask.id);
      storage.updateTaskStatus(pmTask.id, "running");
      const result = await runRoleWithTimeout(pmRole, message);
      productPlanText = result?.text ?? "";
      storage.addTaskEvent(pmTask.id, "agent_output", result ?? {});
      storage.addTaskEvent(pmTask.id, "codex_output", result ?? {});
      if (productPlanText) {
        productPlan = writeProductPlan(pmTask, pmRole, productPlanText);
        storage.attachArtifactToTask(pmTask.id, productPlan.id);
      }
      handoffAssignee = productPlan ? extractHandoffAssignee(productPlanText) : null;
      shouldCreateFrontend =
        originalFrontendRole !== undefined || handoffAssignee === "frontend" || message.text.includes("#需求");
      storage.updateTaskStage(pmTask.id, "ready_for_frontend");
      storage.updateTaskStatus(pmTask.id, "succeeded");
      await telegram.reply(
        message.chatId,
        formatPlanReply(
          "Product Plan",
          productPlan,
          productPlanText,
          productPlan !== null && shouldCreateFrontend
            ? {
                assigneeMention: telegramMentionForRoleId("frontend") ?? "@frontend",
                instruction: "请根据上面的 Product Plan 制定开发计划并实施。",
              }
            : undefined,
        ),
        {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: botIdForRole(pmRole),
          document: productPlan ? { path: productPlan.path } : undefined,
        },
      );
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      storage.updateTaskStage(pmTask.id, "blocked");
      storage.updateTaskStatus(pmTask.id, "failed", messageText);
      storage.addTaskEvent(pmTask.id, "failed", { error: messageText });
      await telegram.reply(message.chatId, `产品规划失败，任务已阻塞。\ntaskId: ${formatTaskId(pmTask.id)}\nerror: ${messageText}`, {
        threadId: message.threadId,
        replyToMessageId: message.messageId,
        botId: botIdForRole(pmRole),
      });
      return;
    }

    if (!shouldCreateFrontend) {
      return;
    }

    const baseFrontendRole = config.roles.find((role) => role.roleId === "frontend");
    const frontendRole = baseFrontendRole ? resolveRoleWorkspace(baseFrontendRole, message) : undefined;
    if (!frontendRole) {
      return;
    }

    if (config.workflow?.requireProductPlanForImplementation && !productPlan) {
      const blockedTask = storage.createTask({
        ...buildTaskInput(message),
        parentTaskId: pmTask.id,
        roleId: frontendRole.roleId,
        assignedRoleId: frontendRole.roleId,
        workspace: frontendRole.workspace,
        status: "blocked",
        stage: "blocked",
        error: "Product Plan is required before frontend implementation",
      });
      storage.addTaskEvent(blockedTask.id, "blocked", { reason: "missing_product_plan" });
      await telegram.reply(message.chatId, `前端任务已阻塞：缺少 Product Plan。\ntaskId: ${formatTaskId(blockedTask.id)}`, {
        threadId: message.threadId,
        replyToMessageId: message.messageId,
        botId: botIdForRole(frontendRole),
      });
      return;
    }

    const frontendTask = storage.createTask({
      ...buildTaskInput(message),
      parentTaskId: pmTask.id,
      roleId: frontendRole.roleId,
      assignedRoleId: frontendRole.roleId,
      workspace: frontendRole.workspace,
      stage: "frontend_planning",
      artifactId: productPlan?.id,
    });
    storage.addTaskEvent(frontendTask.id, "queued", {
      roleId: frontendRole.roleId,
      productPlanArtifactId: productPlan?.id,
    });
    enqueueTask(frontendTask, message);

    await drainQueue(message);
  }

  async function handleWorkflowCommand(message: StandardMessage): Promise<boolean> {
    const parts = commandPartsForMessage(message);
    const command = normalizeTelegramCommand(parts[0]);
    const isCreateProjectAlias = command.toLowerCase() === "create" && parts[1]?.toLowerCase() === "project";

    if (
      !["/status", "/plan", "/handoff", "/id", "/whoami", "/whereami", "/project", "/tasks", "/progress", "/conversation", "/files", "/dispatch", "/deploy", "/git", "/why"].includes(command) &&
      !isCreateProjectAlias &&
      !isPlanRequestQuestion(message) &&
      !isRoleResponsibilityQuestion(message) &&
      !isRoleMetaQuestion(message.text) &&
      !isTaskStatusQuestion(message) &&
      !isNoReplyQuestion(message.text)
    ) {
      return false;
    }

    const [, firstArg, secondArg, ...restArgs] = parts;
    if (isCreateProjectAlias) {
      await handleProjectCommand(message, "create", parts[2], parts.slice(3));
      return true;
    }

    if (command === "/tasks" || isTaskStatusQuestion(message)) {
      await replyWithRecentTasks(message);
      return true;
    }

    if (command === "/why" || isNoReplyQuestion(message.text)) {
      await replyWithNoReplyDiagnosis(message);
      return true;
    }

    if (command === "/progress") {
      if (!isOrchestratorAdmin(message)) {
        await telegram.reply(message.chatId, "仅项目总指挥 bot 可查看全局进度。请 @sys_project_bot 使用 /progress。", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return true;
      }
      await replyWithProgress(message);
      return true;
    }

    if (command === "/conversation") {
      if (!isProjectCommandAllowed(message)) {
        await telegram.reply(message.chatId, "仅项目总指挥 bot 可查看对话记录。请 @sys_project_bot 使用 /conversation。", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return true;
      }
      await replyWithConversation(message, firstArg);
      return true;
    }

    if (command === "/files") {
      if (!isProjectCommandAllowed(message)) {
        await telegram.reply(message.chatId, "仅项目总指挥 bot 可查看项目文件。请 @sys_project_bot 使用 /files。", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return true;
      }
      await replyWithProjectFiles(message);
      return true;
    }

    if (command === "/dispatch") {
      if (!isOrchestratorAdmin(message)) {
        await telegram.reply(message.chatId, "仅项目总指挥 bot 可调度其他角色。请 @sys_project_bot 使用 /dispatch。", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return true;
      }
      const roleId = firstArg;
      const dispatchText = [secondArg, ...restArgs].join(" ").trim();
      if (!roleId || !dispatchText) {
        await telegram.reply(message.chatId, "Usage: /dispatch <roleId> <instruction>", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return true;
      }
      await dispatchRoleTask(message, roleId, dispatchText);
      return true;
    }

    if (command === "/deploy") {
      if (!isOrchestratorAdmin(message)) {
        await telegram.reply(message.chatId, "仅项目总指挥 bot 可发起部署。", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return true;
      }
      const projectHint = firstArg && !firstArg.startsWith("@") ? firstArg : currentProjectIdFor(message) ?? "";
      await dispatchRoleTask(
        message,
        "frontend",
        `部署项目${projectHint ? ` ${projectHint}` : ""}到可访问环境，汇报 URL 与健康检查结果。`,
      );
      return true;
    }

    if (command === "/git") {
      if (!isOrchestratorAdmin(message)) {
        await telegram.reply(message.chatId, "仅项目总指挥 bot 可发起 git 操作。", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return true;
      }
      const gitArgs = [firstArg, secondArg, ...restArgs].filter(Boolean).join(" ").trim();
      if (!gitArgs) {
        await telegram.reply(message.chatId, "Usage: /git commit <message> | /git status | ...", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return true;
      }
      await dispatchRoleTask(message, "frontend", `在 workspace 执行 git 操作: git ${gitArgs}`);
      return true;
    }

    if (isRoleResponsibilityQuestion(message) || isRoleMetaQuestion(message.text)) {
      await replyWithRoleMeta(message);
      return true;
    }

    if (isPlanRequestQuestion(message) && command !== "/plan") {
      await replyWithPlan(message);
      return true;
    }

    if (command === "/status") {
      const task = resolveTaskByRef(storage.listTasks(), firstArg);
      await telegram.reply(
        message.chatId,
        task
          ? `Task ${formatTaskId(task.id)}\nrole: ${task.roleId}\nstage: ${task.stage}\nstatus: ${task.status}`
          : "Usage: /status <taskId>",
        { threadId: message.threadId, replyToMessageId: message.messageId, botId: message.sourceBotId },
      );
      return true;
    }

    if (command === "/id") {
      await telegram.reply(
        message.chatId,
        [
          "Telegram IDs",
          `chatId: ${message.chatId}`,
          `userId: ${message.userId ?? "unknown"}`,
          `threadId: ${message.threadId ?? "none"}`,
          `messageId: ${message.messageId}`,
        ].join("\n"),
        { threadId: message.threadId, replyToMessageId: message.messageId, botId: message.sourceBotId },
      );
      return true;
    }

    if (command === "/whoami") {
      await telegram.reply(message.chatId, `userId: ${message.userId ?? "unknown"}`, {
        threadId: message.threadId,
        replyToMessageId: message.messageId,
        botId: message.sourceBotId,
      });
      return true;
    }

    if (command === "/whereami") {
      await telegram.reply(
        message.chatId,
        [`chatId: ${message.chatId}`, `threadId: ${message.threadId ?? "none"}`].join("\n"),
        { threadId: message.threadId, replyToMessageId: message.messageId, botId: message.sourceBotId },
      );
      return true;
    }

    if (command === "/project") {
      const projectArgs = firstArg?.startsWith("@") ? [secondArg, ...restArgs] : [firstArg, secondArg, ...restArgs];
      await handleProjectCommand(message, projectArgs[0], projectArgs[1], projectArgs.slice(2));
      return true;
    }

    if (command === "/plan") {
      await replyWithPlan(message, firstArg);
      return true;
    }

    if (command === "/handoff") {
      const roleId = firstArg;
      const sourceTask = resolveTaskByRef(storage.listTasks(), secondArg);
      const baseRole = roleId ? config.roles.find((candidate) => candidate.roleId === roleId) : undefined;
      const role = baseRole ? resolveRoleWorkspace(baseRole, message) : undefined;

      if (!role || !sourceTask || !sourceTask.artifactId) {
        await telegram.reply(message.chatId, "Usage: /handoff frontend <taskId>", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return true;
      }

      const childTask = storage.createTask({
        ...buildTaskInput(message),
        parentTaskId: sourceTask.id,
        roleId: role.roleId,
        assignedRoleId: role.roleId,
        workspace: role.workspace,
        stage: stageForRole(role.roleId),
        artifactId: sourceTask.artifactId,
      });
      storage.addTaskEvent(childTask.id, "queued_by_handoff", { sourceTaskId: sourceTask.id });
      enqueueTask(childTask, message);
      await drainQueue(message);
      return true;
    }

    return true;
  }

  async function replyWithRecentTasks(message: StandardMessage): Promise<void> {
    const admin = isOrchestratorAdmin(message);
    const sourceRoleIds = roleIdsForSourceBot(message.sourceBotId);
    const visibleRoleIds = admin
      ? config.roles.map((role) => role.roleId)
      : sourceRoleIds.length > 0
        ? sourceRoleIds
        : config.roles.map((role) => role.roleId);
    const projectId = currentProjectIdFor(message);
    const project = projectId ? storage.getProject(projectId) : null;
    const allTasks = storage.listTasks();
    const projectScoped = allTasks.filter(
      (task) => !projectId || task.projectId === projectId || !task.projectId,
    );
    const meaningful = filterMeaningfulTasks(allTasks, {
      roleIds: visibleRoleIds,
      projectId,
      limit: 8,
    });
    const hiddenCount = projectScoped.filter((task) => !isMeaningfulTask(task, visibleRoleIds)).length;

    const text = formatTaskListReply(meaningful, config.roles, {
      projectId,
      projectName: project?.name,
      hiddenCount,
    });

    await telegram.reply(message.chatId, text, {
      threadId: message.threadId,
      replyToMessageId: message.messageId,
      botId: message.sourceBotId,
    });
  }

  async function replyWithProgress(message: StandardMessage): Promise<void> {
    const projectId = currentProjectIdFor(message);
    const project = projectId ? storage.getProject(projectId) : null;
    const text = formatProgressReply(config.roles, storage.listTasks(), {
      projectId,
      projectName: project?.name,
    });

    await telegram.reply(message.chatId, text, {
      threadId: message.threadId,
      replyToMessageId: message.messageId,
      botId: message.sourceBotId,
    });
  }

  async function replyWithConversation(message: StandardMessage, limitArg?: string): Promise<void> {
    const parsedLimit = limitArg ? Number.parseInt(limitArg, 10) : undefined;
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : undefined;
    const updates = storage.listTelegramUpdates({ chatId: message.chatId, threadId: message.threadId, limit });
    const lines = updates.map((update) => {
      const source = update.sourceBotId ?? "unknown";
      const text = update.text.replace(/\s+/g, " ").trim();
      return `- ${source}#${update.messageId}: ${text}`;
    });
    const replyText = ["对话记录", `最近 ${updates.length} 条`, ...(lines.length > 0 ? lines : ["暂无对话记录。"])].join("\n");

    await telegram.reply(message.chatId, replyText, {
      threadId: message.threadId,
      replyToMessageId: message.messageId,
      botId: message.sourceBotId,
    });
  }

  async function replyWithProjectFiles(message: StandardMessage): Promise<void> {
    const projectId = currentProjectIdFor(message);
    const project = projectId ? storage.getProject(projectId) : null;
    const tasksById = new Map(storage.listTasks().map((task) => [task.id, task]));
    const artifacts = storage
      .listArtifacts()
      .filter((artifact) => {
        const task = tasksById.get(artifact.taskId);
        return !projectId || task?.projectId === projectId;
      })
      .slice(-12);
    const lines = artifacts.map((artifact) => {
      const task = tasksById.get(artifact.taskId);
      return `- ${artifact.type} | ${basename(artifact.path)} | taskId: ${formatTaskId(artifact.taskId)} | role: ${task?.roleId ?? artifact.createdByRoleId}`;
    });
    const replyText = [
      "项目文件",
      `项目: ${project?.projectId ?? projectId ?? "all"}${project ? ` (${project.name})` : ""}`,
      ...(lines.length > 0 ? lines : ["当前没有项目文件。"]),
    ].join("\n");

    await telegram.reply(message.chatId, replyText, {
      threadId: message.threadId,
      replyToMessageId: message.messageId,
      botId: message.sourceBotId,
    });
  }

  async function replyWithNoReplyDiagnosis(message: StandardMessage): Promise<void> {
    const diagnosis = diagnoseNoReply({
      message,
      roles: config.roles,
      bots: config.telegram.bots ?? [],
      sourceRoleIds: roleIdsForSourceBot(message.sourceBotId),
      tasks: storage.listTasks(),
      addressedToAnotherBot: isAddressedToAnotherBot(message),
      addressedToCurrentBot: isAddressedToCurrentBot(message),
    });
    const text = formatNoReplyDiagnosis(diagnosis, config.roles);

    await telegram.reply(message.chatId, text, {
      threadId: message.threadId,
      replyToMessageId: message.messageId,
      botId: message.sourceBotId,
    });
  }

  async function replySkipExplanation(message: StandardMessage, skipReason: SkipReason): Promise<void> {
    if (!shouldExplainSkippedReply(message, skipReason, isAddressedToCurrentBot(message))) {
      return;
    }

    const sourceRoleIds = roleIdsForSourceBot(message.sourceBotId);
    const roles =
      sourceRoleIds.length > 0
        ? config.roles.filter((role) => sourceRoleIds.includes(role.roleId))
        : config.roles;
    const text = formatSkipExplanation(skipReason, message, roles);

    await telegram.reply(message.chatId, text, {
      threadId: message.threadId,
      replyToMessageId: message.messageId,
      botId: message.sourceBotId,
    });
  }

  async function dispatchRoleTask(message: StandardMessage, roleId: string, instruction: string): Promise<void> {
    const baseRole = config.roles.find((candidate) => candidate.roleId === roleId);
    const role = baseRole ? resolveRoleWorkspace(baseRole, message) : undefined;
    if (!role) {
      await telegram.reply(message.chatId, `Unknown role: ${roleId}`, {
        threadId: message.threadId,
        replyToMessageId: message.messageId,
        botId: message.sourceBotId,
      });
      return;
    }

    const task = storage.createTask({
      ...buildTaskInput(message),
      roleId: role.roleId,
      assignedRoleId: role.roleId,
      workspace: role.workspace,
      stage: stageForRole(role.roleId),
      text: instruction,
    });
    storage.addTaskEvent(task.id, "dispatched", { by: "project", instruction });
    enqueueTask(task, message);
    acknowledgeTaskInBackground(task, role, `项目总指挥已下达任务：${instruction}`);
    await drainQueue(message);
  }

  function isOrchestratorAdmin(message: StandardMessage): boolean {
    const roleIds = roleIdsForSourceBot(message.sourceBotId);
    return config.roles.some((role) => roleIds.includes(role.roleId) && role.orchestratorAdmin);
  }

  function isProjectCommandAllowed(message: StandardMessage): boolean {
    return isOrchestratorAdmin(message) || message.sourceBotId === "project";
  }

  async function handleRoleMetaQuestion(message: StandardMessage): Promise<boolean> {
    if (!message.sourceBotId || !isRoleMetaQuestion(message.text)) {
      return false;
    }

    await replyWithRoleMeta(message);
    return true;
  }

  async function replyWithRoleMeta(message: StandardMessage): Promise<void> {
    const roleIds = roleIdsForSourceBot(message.sourceBotId);
    const roles = config.roles.filter((role) => roleIds.includes(role.roleId));
    if (roles.length === 0) {
      return;
    }

    const projectId = currentProjectIdFor(message);
    const pipelineSummary = summarizePipeline(storage.listTasks(), projectId);
    const text = buildRoleMetaReply(roles, message.text, config, {
      workspaceFor: (role) => resolveRoleWorkspace(role, message).workspace,
      projectId,
      pipelineSummary,
    });

    await telegram.reply(message.chatId, text, {
      threadId: message.threadId,
      replyToMessageId: message.messageId,
      botId: message.sourceBotId,
    });
  }

  async function replyWithPlan(message: StandardMessage, taskId?: string): Promise<void> {
    await telegram.reply(message.chatId, "收到，我会查找最近的计划文件并作为附件发送。", {
      threadId: message.threadId,
      replyToMessageId: message.messageId,
      botId: message.sourceBotId,
    });

    const plan = taskId ? planForTask(taskId) : latestPlanForMessage(message);
    if (!plan) {
      await telegram.reply(message.chatId, taskId ? `没有找到 task ${taskId} 的计划文件。` : "没有找到当前对话里的计划文件。", {
        threadId: message.threadId,
        replyToMessageId: message.messageId,
        botId: message.sourceBotId,
      });
      return;
    }

    await telegram.reply(message.chatId, formatPlanResendReply(plan.task, plan.artifact), {
      threadId: message.threadId,
      replyToMessageId: message.messageId,
      botId: message.sourceBotId,
      document: { path: plan.artifact.path },
    });
    await telegram.reply(message.chatId, `已发送计划文件。\ntaskId: ${formatTaskId(plan.task.id)}`, {
      threadId: message.threadId,
      replyToMessageId: message.messageId,
      botId: message.sourceBotId,
    });
  }

  function planForTask(taskId: string): { task: TaskRecord; artifact: ArtifactRecord } | null {
    const task = resolveTaskByRef(storage.listTasks(), taskId);
    const artifact = task?.artifactId ? storage.getArtifact(task.artifactId) : null;
    return task && artifact ? { task, artifact } : null;
  }

  function latestPlanForMessage(message: StandardMessage): { task: TaskRecord; artifact: ArtifactRecord } | null {
    const roleIds = roleIdsForSourceBot(message.sourceBotId);
    const preferredTypes = new Set(
      roleIds.includes("ptest")
        ? ["test_plan", "test_report", "implementation_plan", "product_plan"]
        : roleIds.includes("frontend") && !roleIds.includes("pm")
          ? ["implementation_plan"]
          : roleIds.includes("pm") && !roleIds.includes("frontend")
            ? ["product_plan"]
            : ["product_plan", "implementation_plan", "test_plan", "test_report"],
    );

    for (const task of storage.listTasks().slice().reverse()) {
      if (task.chatId !== message.chatId || task.threadId !== message.threadId || !task.artifactId) {
        continue;
      }

      const artifact = storage.getArtifact(task.artifactId);
      if (artifact && preferredTypes.has(artifact.type)) {
        return { task, artifact };
      }
    }

    return null;
  }

  async function handleProjectCommand(
    message: StandardMessage,
    action: string | undefined,
    projectId: string | undefined,
    restArgs: string[],
  ): Promise<void> {
    if (action === "list") {
      const projects = storage.listProjects();
      const text =
        projects.length === 0
          ? "No projects configured."
          : projects.map((project) => `${project.projectId}: ${project.name}`).join("\n");
      await telegram.reply(message.chatId, text, {
        threadId: message.threadId,
        replyToMessageId: message.messageId,
        botId: message.sourceBotId,
      });
      return;
    }

    if (action === "current") {
      const currentProjectId = currentProjectIdFor(message);
      const project = currentProjectId ? storage.getProject(currentProjectId) : null;
      await telegram.reply(
        message.chatId,
        project
          ? [`Current project: ${project.projectId}`, `name: ${project.name}`, formatProjectWorkspaces(project)].join("\n")
          : "Current project: none",
        { threadId: message.threadId, replyToMessageId: message.messageId, botId: message.sourceBotId },
      );
      return;
    }

    if (action === "set" && projectId) {
      const project = storage.getProject(projectId);
      if (!project) {
        await telegram.reply(message.chatId, `Unknown project: ${projectId}`, {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return;
      }

      storage.setConversationProject(message.chatId, message.threadId, project.projectId);
      await telegram.reply(message.chatId, `Current project set to ${project.projectId}\n${formatProjectWorkspaces(project)}`, {
        threadId: message.threadId,
        replyToMessageId: message.messageId,
        botId: message.sourceBotId,
      });
      return;
    }

    if (action === "create" && projectId) {
      if (!config.projects.allowCreateFromTelegram) {
        await telegram.reply(message.chatId, "Project creation from Telegram is disabled.", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return;
      }

      if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) {
        await telegram.reply(message.chatId, "Usage: /project create <projectId> [name]. projectId may only contain letters, numbers, _, and -.", {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        });
        return;
      }

      const project = createProjectFolders(projectId, restArgs.join(" ").trim() || projectId);
      storage.upsertProject(project);
      storage.setConversationProject(message.chatId, message.threadId, project.projectId);
      await telegram.reply(message.chatId, `Project created and selected: ${project.projectId}\n${formatProjectWorkspaces(project)}`, {
        threadId: message.threadId,
        replyToMessageId: message.messageId,
        botId: message.sourceBotId,
      });
      return;
    }

    await telegram.reply(
      message.chatId,
      ["Usage:", "/project list", "/project current", "/project set <projectId>", "/project create <projectId> [name]"].join("\n"),
      { threadId: message.threadId, replyToMessageId: message.messageId, botId: message.sourceBotId },
    );
  }

  function writeProductPlan(task: TaskRecord, role: RoleConfig, content: string): ArtifactRecord {
    const written = artifacts.writeArtifact({
      taskId: task.id,
      type: "product_plan",
      title: extractTitle(content, "product-plan"),
      content,
    });
    const artifact = storage.createArtifact({
      taskId: task.id,
      type: "product_plan",
      path: written.path,
      createdByRoleId: role.roleId,
      gitCommit: written.gitCommit,
      gitUrl: written.gitUrl,
    });
    storage.addTaskEvent(task.id, "artifact_created", artifact);
    return artifact;
  }

  async function acknowledgeTask(task: TaskRecord, role: RoleConfig, text: string): Promise<void> {
    await telegram.reply(task.chatId, `[${role.displayName}]\n${text}\ntaskId: ${formatTaskId(task.id)}`, {
      threadId: task.threadId,
      replyToMessageId: task.messageId,
      botId: botIdForRole(role),
    });
    storage.addTaskEvent(task.id, "acknowledged", { text });
  }

  function acknowledgeTaskInBackground(task: TaskRecord, role: RoleConfig, text: string): void {
    void acknowledgeTask(task, role, text).catch((error) => {
      const messageText = error instanceof Error ? error.message : String(error);
      storage.addTaskEvent(task.id, "telegram_reply_failed", { error: messageText, acknowledgement: true });
      console.warn(`[orchestrator] acknowledgement failed task=${task.id}: ${messageText}`);
    });
  }

  async function runRoleWithTimeout(role: RoleConfig, message: StandardMessage) {
    const abort = new AbortController();
    setMaxListeners(100, abort.signal);
    let timer: NodeJS.Timeout | undefined;

    try {
      timer = setTimeout(() => {
        abort.abort(new Error(`Role ${role.roleId} timed out after ${roleTimeoutSeconds}s`));
      }, roleTimeoutMs);
      return await executor.run(role, message, { signal: abort.signal });
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async function notifyRecoveredTasks(): Promise<void> {
    for (const task of recoveredTasks) {
      const role = config.roles.find((candidate) => candidate.roleId === task.roleId);
      const text = [
        "[系统恢复通知]",
        "任务因进程重启中断，已标记为失败。",
        `原因: ${task.error ?? "进程重启中断"}`,
        "请重新发送消息重试。",
        `taskId: ${formatTaskId(task.id)}`,
      ].join("\n");

      try {
        await telegram.reply(task.chatId, text, {
          threadId: task.threadId,
          replyToMessageId: task.messageId,
          botId: role ? botIdForRole(role) : undefined,
        });
        storage.addTaskEvent(task.id, "recovery_notified", {});
      } catch (error) {
        const messageText = error instanceof Error ? error.message : String(error);
        storage.addTaskEvent(task.id, "telegram_reply_failed", { error: messageText, recovery: true });
        console.warn(`[orchestrator] failed to notify recovered task=${task.id}: ${messageText}`);
      }
    }
  }

  function writeImplementationPlan(task: TaskRecord, role: RoleConfig, content: string): ArtifactRecord {
    return writeTypedArtifact(task, role, "implementation_plan", content, "implementation-plan");
  }

  function writeTestPlan(task: TaskRecord, role: RoleConfig, content: string): ArtifactRecord {
    return writeTypedArtifact(task, role, "test_plan", content, "test-plan");
  }

  function writeTestReport(task: TaskRecord, role: RoleConfig, content: string): ArtifactRecord {
    return writeTypedArtifact(task, role, "test_report", content, "test-report");
  }

  function writeTypedArtifact(
    task: TaskRecord,
    role: RoleConfig,
    type: ArtifactType,
    content: string,
    fallbackTitle: string,
  ): ArtifactRecord {
    const written = artifacts.writeArtifact({
      taskId: task.id,
      type,
      title: extractTitle(content, fallbackTitle),
      content,
    });
    const artifact = storage.createArtifact({
      taskId: task.id,
      type,
      path: written.path,
      createdByRoleId: role.roleId,
      gitCommit: written.gitCommit,
      gitUrl: written.gitUrl,
    });
    storage.addTaskEvent(task.id, "artifact_created", artifact);
    return artifact;
  }

  function resolveRoleWorkspace(role: RoleConfig, message: StandardMessage): RoleConfig {
    const projectId = currentProjectIdFor(message);
    if (!projectId) {
      return role;
    }

    const project = storage.getProject(projectId);
    const workspace = project?.workspaces[role.roleId];
    return workspace ? { ...role, workspace } : role;
  }

  function currentProjectIdFor(message: StandardMessage): string | null {
    return storage.getConversationProject(message.chatId, message.threadId) ?? config.projects.defaultProjectId;
  }

  function buildTaskInput(message: StandardMessage, projectId?: string | null) {
    return taskInputFor(message, projectId ?? currentProjectIdFor(message));
  }

  function createProjectFolders(projectId: string, name: string): ProjectConfig {
    const projectRoot = join(config.projects.root, projectId);
    const productPlanWorkspace = join(projectRoot, "product-plans");
    const frontendWorkspace = join(projectRoot, "app");
    const qaWorkspace = join(projectRoot, "qa");
    const orchestrationWorkspace = join(projectRoot, "orchestration");
    const flowTestWorkspace = join(projectRoot, "flow-test");

    mkdirSync(productPlanWorkspace, { recursive: true });
    mkdirSync(frontendWorkspace, { recursive: true });
    mkdirSync(qaWorkspace, { recursive: true });
    mkdirSync(orchestrationWorkspace, { recursive: true });
    writeAgentFileIfMissing(
      join(productPlanWorkspace, "AGENTS.md"),
      ["# Role: 产品经理", "", "你是该项目的产品角色，负责需求分析、产品设计和整体规划。"].join("\n"),
    );
    writeAgentFileIfMissing(
      join(frontendWorkspace, "AGENTS.md"),
      ["# Role: 全栈工程师", "", "你是该项目的全栈角色，在当前 workspace 内实施前后端改动并完成自检。"].join("\n"),
    );
    writeAgentFileIfMissing(
      join(qaWorkspace, "AGENTS.md"),
      ["# Role: 测试工程师", "", "你是该项目的测试角色，负责验收与 Playwright 界面测试。"].join("\n"),
    );
    writeAgentFileIfMissing(
      join(orchestrationWorkspace, "AGENTS.md"),
      ["# Role: 项目总指挥", "", "你是该项目的协调角色，负责进度与跨角色调度。"].join("\n"),
    );
    const workspaces: Record<string, string> = {
      pm: productPlanWorkspace,
      frontend: frontendWorkspace,
      ptest: qaWorkspace,
      project: orchestrationWorkspace,
    };
    if (config.roles.some((role) => role.roleId === "robot_test")) {
      mkdirSync(flowTestWorkspace, { recursive: true });
      writeAgentFileIfMissing(
        join(flowTestWorkspace, "AGENTS.md"),
        [
          "# Role: Flow Test Engineer",
          "",
          "Validate Telegram orchestration flows across product, implementation, QA, project acceptance, and rework loops.",
        ].join("\n"),
      );
      workspaces.robot_test = flowTestWorkspace;
    }
    writeAgentFileIfMissing(
      join(qaWorkspace, "playwright.config.ts"),
      [
        "import { defineConfig, devices } from '@playwright/test';",
        "export default defineConfig({",
        "  testDir: './tests',",
        "  use: { ...devices['Desktop Chrome'], channel: 'chrome' },",
        "});",
      ].join("\n"),
    );

    return {
      projectId,
      name,
      workspaces,
    };
  }

  async function handleRobotTestBotHandoff(message: StandardMessage): Promise<boolean> {
    if (!roleIdsForSourceBot(message.sourceBotId).includes("robot_test")) {
      return false;
    }
    if (!isMessageAllowedGlobally(message, config.telegram.allowedChatIds, config.telegram.allowedUserIds)) {
      return false;
    }

    const targetBot = mentionedTargetBot(message);
    if (!targetBot || targetBot.botId === message.sourceBotId) {
      return false;
    }

    const targetLabel = targetBot.username ? `@${targetBot.username}` : targetBot.botId;
    try {
      await telegram.reply(
        message.chatId,
        `[robot_test]\nInternal handoff to ${targetLabel} accepted; processing via orchestrator because Telegram does not redeliver bot messages to bots.`,
        {
          threadId: message.threadId,
          replyToMessageId: message.messageId,
          botId: message.sourceBotId,
        },
      );
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      console.warn(`[orchestrator] robot_test handoff acknowledgement failed: ${messageText}`);
    }

    await handleMessage({
      ...message,
      sourceBotId: targetBot.botId,
      updateId: syntheticBotHandoffUpdateId(message, targetBot.botId),
      raw: {
        syntheticBotHandoff: {
          fromBotId: message.sourceBotId,
          toBotId: targetBot.botId,
          originalUpdateId: message.updateId,
        },
        originalRaw: message.raw,
      },
    });
    return true;
  }

  function mentionedTargetBot(message: StandardMessage) {
    const mentioned = new Set(mentionedUsernames(message));
    return (config.telegram.bots ?? []).find(
      (bot) => bot.username && mentioned.has(bot.username.toLowerCase()) && bot.botId !== message.sourceBotId,
    );
  }

  function syntheticBotHandoffUpdateId(message: StandardMessage, targetBotId: string): number {
    const botIndex = Math.max(
      0,
      (config.telegram.bots ?? []).findIndex((bot) => bot.botId === targetBotId),
    );
    return Math.abs(message.updateId) * 1000 + botIndex + 1;
  }

  function isAddressedToAnotherBot(message: StandardMessage): boolean {
    if (!message.sourceBotId) {
      return false;
    }

    const usernames = mentionedUsernames(message);
    if (usernames.length === 0) {
      return false;
    }

    const currentBot = config.telegram.bots?.find((bot) => bot.botId === message.sourceBotId);
    const knownBotUsernames = new Set(
      config.telegram.bots?.flatMap((bot) => (bot.username ? [bot.username.toLowerCase()] : [])) ?? [],
    );
    const currentUsername = currentBot?.username?.toLowerCase();
    return usernames.some((username) => knownBotUsernames.has(username) && username !== currentUsername);
  }

  function rolesForMessage(message: StandardMessage): RoleConfig[] {
    const explicitRoleIds = explicitlyMentionedRoleIds(message);
    if (explicitRoleIds.length > 0) {
      const sourceRoleIds = roleIdsForSourceBot(message.sourceBotId);
      return config.roles.filter(
        (role) =>
          explicitRoleIds.includes(role.roleId) &&
          (sourceRoleIds.length === 0 || sourceRoleIds.includes(role.roleId)),
      );
    }

    const routedRoles = routeMessageToRoles(message, config.roles);
    const sourceRoleIds = roleIdsForSourceBot(message.sourceBotId);
    if (!isAddressedToCurrentBot(message) || sourceRoleIds.length === 0) {
      return routedRoles;
    }

    return config.roles.filter((role) => sourceRoleIds.includes(role.roleId));
  }

  function shouldRunTargetedRoleDirectly(message: StandardMessage, roles: RoleConfig[]): boolean {
    const defaultIntakeRole = config.workflow?.defaultIntakeRole;
    const sourceRoleIds = roleIdsForSourceBot(message.sourceBotId);
    if (explicitlyMentionedRoleIds(message).some((roleId) => roleId !== defaultIntakeRole)) {
      return true;
    }

    return (
      isAddressedToCurrentBot(message) &&
      sourceRoleIds.some((roleId) => roleId !== defaultIntakeRole) &&
      roles.some((role) => sourceRoleIds.includes(role.roleId))
    );
  }

  function isAddressedToAnotherRole(message: StandardMessage): boolean {
    const explicitRoleIds = explicitlyMentionedRoleIds(message);
    const sourceRoleIds = roleIdsForSourceBot(message.sourceBotId);
    return explicitRoleIds.length > 0 && sourceRoleIds.length > 0 && !explicitRoleIds.some((roleId) => sourceRoleIds.includes(roleId));
  }

  function explicitlyMentionedRoleIds(message: StandardMessage): string[] {
    const mentioned = new Set(
      mentionedUsernames(message),
    );
    return config.roles
      .filter((role) => mentioned.has(role.roleId.toLowerCase()))
      .map((role) => role.roleId);
  }

  function mentionedUsernames(message: StandardMessage): string[] {
    return Array.from(message.text.matchAll(/@([a-zA-Z0-9_]+)/g)).map((match) => match[1].toLowerCase());
  }

  function isAddressedToCurrentBot(message: StandardMessage): boolean {
    if (!message.sourceBotId) {
      return false;
    }

    const currentBot = config.telegram.bots?.find((bot) => bot.botId === message.sourceBotId);
    const currentUsername = currentBot?.username?.toLowerCase();
    if (!currentUsername) {
      return false;
    }

    return message.text.toLowerCase().includes(`@${currentUsername}`);
  }

  function roleIdsForSourceBot(sourceBotId: string | undefined): string[] {
    if (!sourceBotId) {
      return [];
    }

    return config.telegram.bots?.find((bot) => bot.botId === sourceBotId)?.roleIds ?? [];
  }

  function telegramMentionForRoleId(roleId: string): string | null {
    const bot = config.telegram.bots?.find((candidate) => candidate.roleIds.includes(roleId) && candidate.username);
    return bot?.username ? `@${bot.username}` : null;
  }

  function messageFromTaskRecord(task: TaskRecord, fallback: StandardMessage): StandardMessage {
    return {
      ...fallback,
      updateId: task.updateId,
      chatId: task.chatId,
      userId: task.userId,
      messageId: task.messageId,
      threadId: task.threadId,
      text: task.text,
    };
  }

  function messageForTask(task: TaskRecord, message: StandardMessage): StandardMessage {
    const lines = [
      "Current Task Topic:",
      `- taskId: ${formatTaskId(task.id)}`,
      `- roleId: ${task.roleId}`,
      task.assignedRoleId ? `- assignedRoleId: ${task.assignedRoleId}` : undefined,
      `- stage: ${task.stage}`,
      `- sourceMessageId: ${task.messageId}`,
      "Only answer the current task topic. Ignore previous unrelated conversation or another role's old topic.",
      "",
      "User message:",
      task.text || message.text,
    ];
    if (task.artifactId) {
      const artifact = storage.getArtifact(task.artifactId);
      if (artifact) {
        const label =
          artifact.type === "product_plan"
            ? "Source Product Plan"
            : artifact.type === "implementation_plan"
              ? "Source Implementation Plan"
              : "Source Artifact";
        lines.push(
          "",
          `${label}:`,
          `- artifactId: ${artifact.id}`,
          `- path: ${artifact.path}`,
          ...(artifact.gitCommit ? [`- gitCommit: ${artifact.gitCommit}`] : []),
          ...(artifact.gitUrl ? [`- gitUrl: ${artifact.gitUrl}`] : []),
        );
      }
    }

    if (task.roleId === "ptest" && task.parentTaskId) {
      const parent = storage.getTask(task.parentTaskId);
      const parentArtifact = parent?.artifactId ? storage.getArtifact(parent.artifactId) : null;
      if (parentArtifact?.type === "implementation_plan") {
        lines.push("", "Deliverable from fullstack:", `- path: ${parentArtifact.path}`);
      }
      const productPlan = findRelatedProductPlan(task);
      if (productPlan) {
        lines.push("", "Related Product Plan:", `- path: ${productPlan.path}`);
      }
    }

    if (task.roleId === "frontend") {
      lines.push("", "You must read the source plan before implementing. Output Self-check: PASS when done.");
    }

    return {
      ...message,
      updateId: task.updateId,
      chatId: task.chatId,
      userId: task.userId,
      messageId: task.messageId,
      threadId: task.threadId,
      text: lines.filter((line): line is string => line !== undefined).join("\n"),
    };
  }

  function findRelatedProductPlan(task: TaskRecord): ArtifactRecord | null {
    let current: TaskRecord | null = task;
    while (current) {
      if (current.artifactId) {
        const artifact = storage.getArtifact(current.artifactId);
        if (artifact?.type === "product_plan") {
          return artifact;
        }
      }
      current = current.parentTaskId ? storage.getTask(current.parentTaskId) : null;
    }
    return storage.listArtifacts().find((artifact) => artifact.type === "product_plan") ?? null;
  }

  /**
   * 沿 parentTaskId 追溯到根任务（无 parentTaskId 的任务），返回根任务 ID。
   * 用于三点叫停机制，确保整个任务链路上的同类失败都被计入。
   */
  function findRootTaskId(taskId: string): string {
    let current: TaskRecord | null = storage.getTask(taskId);
    while (current?.parentTaskId) {
      const parent = storage.getTask(current.parentTaskId);
      if (!parent) break;
      current = parent;
    }
    return current?.id ?? taskId;
  }

  return {
    async start() {
      taskMonitor.start();
      let startupTimer: NodeJS.Timeout | undefined;
      try {
        const telegramStarted = telegram.start(handleMessage);
        const startupTimeout = new Promise<never>((_, reject) => {
          startupTimer = setTimeout(() => {
            reject(new Error(`Telegram startup timed out after ${TELEGRAM_STARTUP_TIMEOUT_MS / 1000} seconds`));
          }, TELEGRAM_STARTUP_TIMEOUT_MS);
          startupTimer.unref?.();
        });
        await notifyRecoveredTasks();
        await Promise.race([telegramStarted, startupTimeout]);
      } catch (error) {
        taskMonitor.stop();
        throw error;
      } finally {
        if (startupTimer) {
          clearTimeout(startupTimer);
        }
      }
    },
    handleMessage,
    stop(reason) {
      taskMonitor.stop();
      telegram.stop(reason);
      storage.close();
    },
  };
}

function buildQARejectSummary(
  reason: string,
  reportText: string,
  artifact: ArtifactRecord | null,
): QARejectSummary {
  const issues = extractQARejectIssues(reportText, reason);
  return {
    reason,
    issues,
    issueLabel: summarizeQAIssueLabel(issues, reason),
    artifactPath: artifact?.path,
  };
}

function extractQARejectIssues(reportText: string, reason: string): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const line of reportText.split(/\r?\n/)) {
    const cleaned = line.trim().replace(/^[-*]\s*/, "");
    if (!/\bBUG-\d+\b/i.test(cleaned)) {
      continue;
    }
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      issues.push(cleaned);
    }
  }

  if (issues.length > 0) {
    return issues;
  }

  return reason
    .split(/[;；。]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 6);
}

function summarizeQAIssueLabel(issues: string[], reason: string): string {
  const ids = Array.from(
    new Set(
      issues
        .join("\n")
        .match(/\bBUG-\d+\b/gi)
        ?.map((id) => id.toUpperCase()) ?? [],
    ),
  ).sort((a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]));

  if (ids.length >= 2) {
    return `${ids[0]} ~ ${ids[ids.length - 1]}`;
  }
  if (ids.length === 1) {
    return ids[0];
  }

  const fallback = issues[0] ?? reason;
  return fallback.length > 80 ? `${fallback.slice(0, 77)}...` : fallback;
}

function formatQARejectTaskText(originalText: string, rejectRoleId: string, summary: QARejectSummary): string {
  return [
    originalText.trim(),
    "",
    "QA Reject Summary",
    "Verdict: FAIL",
    `Reject To: ${rejectRoleId}`,
    `Reason: ${summary.reason}`,
    summary.artifactPath ? `Test Report: ${summary.artifactPath}` : undefined,
    "Failed items:",
    ...summary.issues.map((issue) => `- ${issue}`),
    "",
    `Required response: 收到，正在处理验收问题：${summary.issueLabel}`,
    "Fix all failed items, then output Self-check: PASS.",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function formatProjectReviewTaskText(originalText: string, testReportArtifact: ArtifactRecord | null): string {
  return [
    originalText.trim(),
    "",
    "Project Acceptance Request",
    "QA Verdict: PASS",
    testReportArtifact ? `Source Test Report Path: ${testReportArtifact.path}` : undefined,
    "Required output: Verdict: PASS or Verdict: FAIL with Reason.",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function formatProjectRejectTaskText(originalText: string, summary: ProjectRejectSummary): string {
  return [
    originalText.trim(),
    "",
    "Project Acceptance Reject Summary",
    "Verdict: FAIL",
    "Reject To: pm",
    `Reason: ${summary.reason}`,
    "Required output: regenerate Product Plan, include Handoff assignee: frontend.",
  ].join("\n");
}

function extractProjectAcceptanceVerdict(content: string): { pass: boolean; reason?: string } {
  const pass = /verdict:\s*pass/i.test(content);
  const fail = /verdict:\s*fail/i.test(content);
  const reasonMatch = content.match(/(?:reason|原因)[:：]\s*(.+)/i);
  const reason = reasonMatch?.[1]?.trim();
  return pass && !fail ? { pass: true, reason } : { pass: false, reason: reason ?? "Project acceptance failed" };
}

function taskInputFor(message: StandardMessage, projectId?: string | null) {
  return {
    updateId: message.updateId,
    chatId: message.chatId,
    userId: message.userId,
    messageId: message.messageId,
    threadId: message.threadId,
    text: message.text,
    projectId: projectId ?? undefined,
  };
}

function formatReply(role: RoleConfig, text: string): string {
  return `[${role.displayName}]\n${text}`;
}

function botIdForRole(role: RoleConfig): string | undefined {
  return role.telegramBotId;
}

function isDirectExecution(message: StandardMessage): boolean {
  return message.text.includes("--direct");
}

function looksLikeProductPlan(text: string): boolean {
  return /#\s*Product Plan/i.test(text);
}

function extractTitle(content: string, fallback: string): string {
  const firstHeading = content.split(/\r?\n/).find((line) => line.startsWith("# "));
  return (
    firstHeading
      ?.replace(/^#\s*/, "")
      .replace(/^(Product Plan|Frontend Implementation Plan|Implementation Plan|Test Plan|Test Report):\s*/i, "") ?? fallback
  );
}

function formatPlanReply(
  label: string,
  artifact: ArtifactRecord | null | undefined,
  content: string,
  handoff?: { assigneeMention: string; instruction: string },
): string {
  const summary = summarizeForTelegram(content);
  return artifact
    ? [
        `${label} created.`,
        `计划内容摘要: ${summary}`,
        `Path: ${artifact.path}`,
        formatGitLine(artifact.gitUrl),
        handoff ? `交接: ${handoff.assigneeMention} ${handoff.instruction}` : undefined,
      ]
        .filter((line): line is string => line !== undefined && line.length > 0)
        .join("\n")
    : [`${label} was not created.`, summary].filter(Boolean).join("\n");
}

function formatArtifactReply(role: RoleConfig, artifact: ArtifactRecord, content: string): string {
  return [
    `[${role.displayName}]`,
    summarizeForTelegram(content),
    `Path: ${artifact.path}`,
    formatGitLine(artifact.gitUrl),
  ]
    .filter((line): line is string => line !== undefined && line.length > 0)
    .join("\n");
}

function formatPlanResendReply(task: TaskRecord, artifact: ArtifactRecord): string {
  const content = readArtifactText(artifact.path);
  const label =
    artifact.type === "product_plan"
      ? "Product Plan"
      : artifact.type === "implementation_plan"
        ? "Implementation Plan"
        : artifact.type === "test_plan"
          ? "Test Plan"
          : "Test Report";
  return [
    `${label} for task ${formatTaskId(task.id)}`,
    content ? summarizeForTelegram(content) : "完整计划见附件。",
    `Path: ${artifact.path}`,
    formatGitLine(artifact.gitUrl),
  ]
    .filter((line): line is string => line !== undefined && line.length > 0)
    .join("\n");
}

function isFrontendStage(stage: TaskStage): boolean {
  return stage === "frontend_planning" || stage === "frontend_implementation" || stage === "frontend_self_check";
}

function formatGitLine(gitUrl: string | undefined): string | undefined {
  return gitUrl && !gitUrl.toLowerCase().startsWith("file://") ? `Git: ${gitUrl}` : undefined;
}

function isQAStage(stage: TaskStage): boolean {
  return stage === "qa_planning" || stage === "qa_testing";
}

function readArtifactText(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

function summarizeForTelegram(content: string): string {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith("#"))
    .slice(0, 4);
  return lines.length > 0 ? lines.join(" ") : "Plan completed.";
}

function normalizeTelegramCommand(command: string | undefined): string {
  return command?.replace(/@[a-zA-Z0-9_]+$/, "") ?? "";
}

function commandPartsForMessage(message: StandardMessage): string[] {
  const text = message.text.trim().replace(/^@[a-zA-Z0-9_]+\s+/, "");
  return text.split(/\s+/);
}

function isTaskStatusQuestion(message: StandardMessage): boolean {
  // Avoid false positives on long requirement messages that happen to
  // contain words like "任务状态" or "/tasks" in instructions.
  // Only match when the message is short enough to be a status query,
  // or when the matching phrase appears near the start of the message.
  const text = message.text;
  if (text.length > 300) {
    // For long messages, only match if the triggering phrase is in the
    // first 80 characters (likely a standalone query, not embedded instructions).
    const head = text.slice(0, 80);
    return /有什么任务|有哪些任务|有那些任务|現在有什么任务|现在有什么任务|现在.*任务|问.*任务|任务状态|任务列表|当前任务|卡在哪里|卡住|what.*tasks|task.*status/i.test(head);
  }
  return /有什么任务|有哪些任务|有那些任务|現在有什么任务|现在有什么任务|现在.*任务|问.*任务|任务状态|任务列表|当前任务|不是规划任务|卡在哪里|卡住|what.*tasks|task.*status/i.test(text);
}

function isPlanRequestQuestion(message: StandardMessage): boolean {
  return /(?:发|发送|给我|补发|查看|看|send|resend|show).{0,16}(?:之前|最近|上次|latest|previous).{0,16}(?:plan|计划|规划)|(?:之前|最近|上次|latest|previous).{0,16}(?:plan|计划|规划).{0,16}(?:发|发送|给我|补发|查看|看|send|resend|show)/i.test(
    message.text,
  );
}

function isRoleResponsibilityQuestion(message: StandardMessage): boolean {
  return /你的职责是什么|你是什么角色|你负责什么|职责是什么|角色是什么|who are you|what.*role|responsibilit/i.test(
    message.text,
  );
}

function formatProjectWorkspaces(project: ProjectConfig): string {
  return Object.entries(project.workspaces)
    .map(([roleId, workspace]) => `${roleId}: ${workspace}`)
    .join("\n");
}

function writeAgentFileIfMissing(path: string, content: string): void {
  if (!existsSync(path)) {
    writeFileSync(path, `${content.trim()}\n`, "utf8");
  }
}
