export interface QAVerdict {
  pass: boolean;
  reject?: "pm" | "frontend";
  reason?: string;
}

export function extractHandoffAssignee(content: string): string | null {
  return content.match(/assignee:\s*([a-z0-9_-]+)/i)?.[1]?.toLowerCase() ?? null;
}

export function extractSelfCheckPassed(content: string): boolean {
  if (/self-check:\s*pass/i.test(content)) {
    return true;
  }
  if (/self-check:\s*fail/i.test(content)) {
    return false;
  }
  const section = content.match(/##\s*self-check[\s\S]*$/i)?.[0] ?? "";
  if (!section) {
    return false;
  }
  return /pass|通过|✅/i.test(section) && !/fail|失败|❌/i.test(section);
}

export function extractQAVerdict(content: string): QAVerdict {
  const pass = /verdict:\s*pass/i.test(content);
  const fail = /verdict:\s*fail/i.test(content);
  const rejectRaw = content.match(/reject:\s*(pm|frontend)/i)?.[1]?.toLowerCase();
  const reject = rejectRaw === "pm" || rejectRaw === "frontend" ? rejectRaw : undefined;
  const reasonMatch = content.match(/(?:reason|原因)[:：]\s*(.+)/i);
  const reason = reasonMatch?.[1]?.trim();

  if (pass && !fail) {
    return { pass: true, reason };
  }

  return {
    pass: false,
    reject: reject ?? "frontend",
    reason: reason ?? "QA verdict failed",
  };
}

export function looksLikeTestPlan(content: string): boolean {
  return /#\s*test plan/i.test(content) || /##\s*checklist/i.test(content);
}

export function looksLikeTestReport(content: string): boolean {
  return /#\s*test report/i.test(content) || /verdict:\s*(pass|fail)/i.test(content);
}

export function stageForRole(roleId: string, direct = false): import("../types.js").TaskStage {
  switch (roleId) {
    case "pm":
      return "product_planning";
    case "frontend":
      return direct ? "frontend_implementation" : "frontend_planning";
    case "ptest":
      return "qa_planning";
    default:
      return "intake";
  }
}
