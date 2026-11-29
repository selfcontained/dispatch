import { ApiError } from "@/lib/api";
import type { Task, TaskBoard } from "@/hooks/use-tasks";
import { useTaskActions } from "@/hooks/use-tasks";
import { toast } from "@/components/ui/toast";
import { tasksInColumn } from "./task-utils";

/**
 * Move a task on its board. A move the server refuses because the assignee
 * is still working leaves the task in place and explains the refusal.
 */
export function useMoveTask(projectId: string, board: TaskBoard | undefined) {
  const actions = useTaskActions(projectId);
  const moveTask = async (task: Task, columnId: string, beforeId?: string) => {
    if (!board || task.id === beforeId) return;
    const ordered = tasksInColumn(board.tasks, columnId);
    if (
      task.columnId === columnId &&
      ordered[ordered.findIndex((item) => item.id === task.id) + 1]?.id ===
        beforeId
    )
      return;
    try {
      await actions.update.mutateAsync({
        id: task.id,
        columnId,
        beforeId: beforeId ?? null,
      });
    } catch (error) {
      toast.error(`Couldn’t move “${task.title}”.`, {
        error,
        description: error instanceof ApiError ? error.message : undefined,
      });
    }
  };
  return { moveTask, dialog: null };
}
