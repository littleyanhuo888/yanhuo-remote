import type { BenchmarkTask, BenchmarkTaskId } from "../types";
import { taskA } from "./a-invoice-logic";
import { taskB } from "./b-slug-feature";
import { taskC } from "./c-shared-normalization";
import { taskD } from "./d-order-log-diagnosis";
import { taskE } from "./e-unicode-crlf";
import { taskF } from "./f-large-focused";
import { taskG } from "./g-cancel-resume";

export const benchmarkTasks: BenchmarkTask[] = [taskA, taskB, taskC, taskD, taskE, taskF, taskG];

export function findBenchmarkTask(id: string): BenchmarkTask | undefined {
  const normalized = id.trim().toUpperCase() as BenchmarkTaskId;
  return benchmarkTasks.find((task) => task.id === normalized);
}

export { taskA, taskB, taskC, taskD, taskE, taskF, taskG };
