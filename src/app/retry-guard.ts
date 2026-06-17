/**
 * 重复问题三点叫停机制
 *
 * 当同一任务链（通过 parentTaskId 串联到同一个根任务）上出现相同类型的失败 3 次或以上时，
 * 自动叫停并阻止继续创建同类型子任务，要求人工干预。
 *
 * v2 修复：追溯整个任务链（包括 succeeded 的中间节点）到根任务，
 * 统计同根下所有相同类型的失败事件，而非只看 failed/blocked 任务形成的降级链。
 *
 * 问题类型分类：
 * - qa_reject_dev: QA 打回到全栈（实现缺陷）
 * - qa_reject_pm: QA 打回到产品（规格问题）
 * - self_check_fail: 全栈自检不通过
 * - project_reject: 项目验收打回
 * - execution_failed: 角色执行失败
 */

export type RetryProblemType =
  | "qa_reject_dev"
  | "qa_reject_pm"
  | "self_check_fail"
  | "project_reject"
  | "execution_failed";

export interface RetryEvent {
  taskId: string;
  parentTaskId?: string;
  problemType: RetryProblemType;
  reason: string;
  roleId: string;
  timestamp: string;
}

export interface RetryStopResult {
  shouldStop: boolean;
  problemType: RetryProblemType;
  count: number;
  history: Array<{ taskId: string; reason: string; timestamp: string }>;
  message: string;
}

const MAX_RETRIES_BEFORE_STOP = 3;

/**
 * 从 task_events 和任务链中提取重试历史
 * 此函数用于检查同一根任务链路上相同类型的问题是否超过阈值
 *
 * @param events - 从所有任务（包括 succeeded）提取的重试事件
 * @param problemType - 要检查的问题类型
 * @param parentTaskId - 当前被检查的任务的 parentTaskId（用于定位链路）
 * @param rootTaskId - 可选的根任务 ID，如果已知可以直接用
 */
export function checkRetryLimit(
  events: RetryEvent[],
  problemType: RetryProblemType,
  parentTaskId: string | undefined,
  rootTaskId?: string,
): RetryStopResult {
  // 沿根任务链查找相同类型的问题
  const relatedEvents = findRelatedEvents(events, problemType, parentTaskId, rootTaskId);
  const count = relatedEvents.length;

  const history = relatedEvents.map((e) => ({
    taskId: e.taskId,
    reason: e.reason,
    timestamp: e.timestamp,
  }));

  if (count >= MAX_RETRIES_BEFORE_STOP) {
    return {
      shouldStop: true,
      problemType,
      count,
      history,
      message: formatStopMessage(problemType, count, history),
    };
  }

  return {
    shouldStop: false,
    problemType,
    count,
    history,
    message: "",
  };
}

/**
 * 沿 parentTaskId 链追溯到一个根任务（无 parentTaskId 的任务），
 * 然后收集以该根任务为起点的整棵任务树上所有相同类型的事件。
 *
 * v2 修复：使用 ALL 任务的 parent 映射（包括 succeeded）来确保链路不会在中间断裂。
 */
function findRelatedEvents(
  events: RetryEvent[],
  problemType: RetryProblemType,
  parentTaskId: string | undefined,
  rootTaskId?: string,
): RetryEvent[] {
  // 如果已知 rootTaskId，直接用；否则从事件中向上追溯
  let resolvedRootId = rootTaskId;

  if (!resolvedRootId && parentTaskId) {
    // 构建 taskId → parentTaskId 映射（使用所有事件，不仅限于 failed）
    const parentMap = new Map<string, string>();
    for (const event of events) {
      if (event.parentTaskId) {
        parentMap.set(event.taskId, event.parentTaskId);
      }
    }

    // 从 parentTaskId 向上追溯到根
    let current: string | undefined = parentTaskId;
    while (current) {
      const parent = parentMap.get(current);
      if (!parent) {
        // current 没有父节点，它就是根
        resolvedRootId = current;
        break;
      }
      current = parent;
    }
  }

  if (!resolvedRootId) {
    // 无法定位根任务，只按 parentTaskId 直接匹配
    return events
      .filter((e) => e.problemType === problemType && parentTaskId && e.parentTaskId === parentTaskId)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  // 收集以 resolvedRootId 为根的所有 taskId（BFS）
  const childMap = new Map<string, string[]>();
  for (const event of events) {
    if (event.parentTaskId) {
      const children = childMap.get(event.parentTaskId) ?? [];
      children.push(event.taskId);
      childMap.set(event.parentTaskId, children);
    }
  }

  const chainIds = new Set<string>([resolvedRootId]);
  const queue = [resolvedRootId];
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    const children = childMap.get(parentId) ?? [];
    for (const childId of children) {
      if (!chainIds.has(childId)) {
        chainIds.add(childId);
        queue.push(childId);
      }
    }
  }

  // 过滤同一根链上相同类型的事件
  return events
    .filter(
      (e) =>
        e.problemType === problemType &&
        (chainIds.has(e.taskId) || (parentTaskId && e.parentTaskId === parentTaskId)),
    )
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/**
 * 根据错误类型和 QA 打回信息推断问题类型
 */
export function classifyProblemType(
  currentStage: string,
  rejectRoleId?: string,
  error?: string | null,
): RetryProblemType {
  if (currentStage === "rejected_to_dev") {
    return "qa_reject_dev";
  }
  if (currentStage === "rejected_to_pm") {
    return "qa_reject_pm";
  }
  if (currentStage === "frontend_self_check") {
    return "self_check_fail";
  }
  if (error?.includes("Project acceptance")) {
    return "project_reject";
  }
  if (error?.includes("Self-check")) {
    return "self_check_fail";
  }
  return "execution_failed";
}

/**
 * 将所有任务（包括 succeeded）转换为 RetryEvent。
 * v2 修复：不跳过 succeeded 任务，保留完整的 parentTaskId 链路映射，
 * 让 findRelatedEvents 能正确追溯到根任务。
 * 只有 succeeded 的任务不产生 problemType 计数（它们没有失败类型），
 * 但它们的 parentTaskId 映射对链路追踪至关重要。
 */
export function extractRetryEventsFromTasks(
  tasks: Array<{
    id: string;
    parentTaskId?: string;
    roleId: string;
    status: string;
    stage: string;
    error?: string | null;
    updatedAt: string;
  }>,
): RetryEvent[] {
  const events: RetryEvent[] = [];

  for (const task of tasks) {
    if (task.status === "failed" || task.status === "blocked") {
      const problemType = classifyProblemType(task.stage, undefined, task.error);
      events.push({
        taskId: task.id,
        parentTaskId: task.parentTaskId,
        problemType,
        reason: task.error ?? "Unknown error",
        roleId: task.roleId,
        timestamp: task.updatedAt,
      });
    } else {
      // v2: 非 failed/blocked 任务也加入列表（作为链路节点），
      // problemType 设为 execution_failed 不会被匹配，但 parentTaskId 会被用于链路追踪
      events.push({
        taskId: task.id,
        parentTaskId: task.parentTaskId,
        problemType: "execution_failed",
        reason: "",
        roleId: task.roleId,
        timestamp: task.updatedAt,
      });
    }
  }

  return events;
}

function formatStopMessage(
  problemType: RetryProblemType,
  count: number,
  history: Array<{ taskId: string; reason: string; timestamp: string }>,
): string {
  const problemLabel = problemTypeLabel(problemType);
  const lines = [
    `## ⚠️ 叫停 — 人工干预需要`,
    ``,
    `问题类型: ${problemLabel}`,
    `出现次数: ${count} 次`,
    `历史:`,
  ];

  for (const [index, entry] of history.entries()) {
    const taskIdSuffix = entry.taskId.slice(-4);
    lines.push(
      `- 第 ${index + 1} 次: ${entry.reason.slice(0, 60)} (taskId: ...${taskIdSuffix})`,
    );
  }

  lines.push("");
  lines.push("建议操作:");
  lines.push(...suggestActions(problemType));
  lines.push("");
  lines.push("系统已阻止自动流转，请人工介入后重新发起。");

  return lines.join("\n");
}

function problemTypeLabel(type: RetryProblemType): string {
  switch (type) {
    case "qa_reject_dev":
      return "QA 反复打回全栈（实现缺陷）";
    case "qa_reject_pm":
      return "QA 反复打回产品（规格问题）";
    case "self_check_fail":
      return "全栈自检反复不通过";
    case "project_reject":
      return "项目验收反复打回";
    case "execution_failed":
      return "角色执行反复失败";
  }
}

function suggestActions(type: RetryProblemType): string[] {
  switch (type) {
    case "qa_reject_dev":
      return [
        "- 请人工审查前端代码和 QA 反馈问题",
        "- 确认开发环境是否正常",
        "- 确认 QA 的验收标准是否合理",
      ];
    case "qa_reject_pm":
      return [
        "- 请人工审查 Product Plan 规格",
        "- 确认需求是否完整无矛盾",
        "- 与用户确认最终需求",
      ];
    case "self_check_fail":
      return [
        "- 请人工检查项目构建配置",
        "- 确认依赖是否完整",
        "- 确认 workspace 状态",
      ];
    case "project_reject":
      return [
        "- 请人工审查项目验收标准",
        "- 确认 PM/Frontend/QA 的产出是否完整",
        "- 与用户确认验收期望",
      ];
    case "execution_failed":
      return [
        "- 请人工检查角色运行环境",
        "- 确认 Cursor/Codex 认证是否有效",
        "- 检查 workspace 是否存在",
      ];
  }
}
