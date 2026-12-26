import { AsyncLocalStorage } from "node:async_hooks";

export const WEB_AND_RETRY_JIRA_BUDGET_MS = 34_750;

type BudgetExhaustion = "deadline" | "request-budget";
const invocation = new AsyncLocalStorage<{
  requests: number;
  deadline: number;
  exhaustion?: BudgetExhaustion;
}>();

export const jiraBudgetExhaustion = () => invocation.getStore()?.exhaustion;

export function withJiraBudget<T>(work: () => T, durationMs = 35_000): T {
  return invocation.getStore()
    ? work()
    : invocation.run(
        { requests: 0, deadline: performance.now() + durationMs },
        work,
      );
}

export function checkJiraDeadline() {
  const budget = invocation.getStore();
  const remaining = (budget?.deadline ?? Infinity) - performance.now();
  if (budget && remaining <= 0) {
    budget.exhaustion = "deadline";
    throw new DOMException("Jira deadline exhausted", "TimeoutError");
  }
  return remaining;
}

export function countJiraRequest() {
  checkJiraDeadline();
  const budget = invocation.getStore();
  if (budget && budget.requests++ >= 60) {
    budget.exhaustion = "request-budget";
    throw new Error("Jira request budget exhausted");
  }
}
