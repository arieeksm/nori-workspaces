import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "../lib/supabase";
import { createInitialDemoTasks, useIsDemoMode } from "../lib/demoData";
import {
  addCompletion,
  EMPTY_STREAK_LOG,
  localDateStamp,
  readStreakLog,
  recordTaskCompletion,
  streakStorageKey,
  type StreakLog,
} from "../lib/streaks";
import type { NewTask, Status, Subtask, Task, TaskPatch } from "../types";

function messageFrom(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return "Something went wrong. Please try again.";
}

function isSubtask(value: unknown): value is Subtask {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" && typeof v.title === "string" && typeof v.done === "boolean";
}

function normalizeTask(row: unknown): Task {
  const r = row as Record<string, unknown>;
  return {
    ...(r as unknown as Task),
    notes: typeof r.notes === "string" ? r.notes : null,
    subtasks: Array.isArray(r.subtasks) ? r.subtasks.filter(isSubtask) : [],
  };
}

export interface UseTasks {
  tasks: Task[];
  /** Local completion history for streaks (see src/lib/streaks.ts). */
  streakLog: StreakLog;
  loading: boolean;
  error: string | null;
  actionError: string | null;
  clearActionError: () => void;
  refetch: () => Promise<void>;
  addTask: (input: NewTask) => Promise<boolean>;
  updateTask: (id: string, patch: TaskPatch) => Promise<boolean>;
  updateStatus: (id: string, status: Status) => Promise<void>;
  deleteTask: (id: string) => Promise<void>;
}

export function useTasks(userId?: string): UseTasks {
  const isDemo = useIsDemoMode();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [streakLog, setStreakLog] = useState<StreakLog>(EMPTY_STREAK_LOG);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const tasksRef = useRef<Task[]>([]);
  tasksRef.current = tasks;

  const refetch = useCallback(async () => {
    setLoading(true);
    setError(null);

    if (isDemo) {
      setTasks(createInitialDemoTasks());
      setLoading(false);
      return;
    }

    const { data, error: fetchError } = await supabase
      .from("tasks")
      .select("*")
      .order("created_at", { ascending: true });

    if (fetchError) {
      setError(messageFrom(fetchError));
    } else {
      setTasks((data ?? []).map(normalizeTask));
    }
    setLoading(false);
  }, [isDemo]);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  // Load this user's streak history; demo mode keeps it in memory only, so the
  // preview still resets on refresh and never pollutes a real account's log.
  useEffect(() => {
    if (isDemo || !userId) {
      setStreakLog(EMPTY_STREAK_LOG);
      return;
    }
    const ownerId = userId;
    setStreakLog(readStreakLog(ownerId));

    function onStorage(event: StorageEvent) {
      if (event.key === streakStorageKey(ownerId)) {
        setStreakLog(readStreakLog(ownerId));
      }
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [isDemo, userId]);

  const addTask = useCallback(
    async (input: NewTask): Promise<boolean> => {
      setActionError(null);

      if (isDemo) {
        const mockTask: Task = {
          id: `demo-${Date.now()}`,
          title: input.title,
          category: input.category,
          priority: input.priority,
          due_date: input.due_date,
          status: "todo",
          created_at: new Date().toISOString(),
          notes: null,
          subtasks: [],
        };
        setTasks((prev) => [...prev, mockTask]);
        return true;
      }

      const { data, error: insertError } = await supabase
        .from("tasks")
        .insert({
          title: input.title,
          category: input.category,
          priority: input.priority,
          due_date: input.due_date,
          status: "todo",
        })
        .select()
        .single();

      if (insertError || !data) {
        setActionError(`Could not add task: ${messageFrom(insertError)}`);
        return false;
      }
      setTasks((prev) => [...prev, normalizeTask(data)]);
      return true;
    },
    [isDemo],
  );

  const updateTask = useCallback(
    async (id: string, patch: TaskPatch): Promise<boolean> => {
      const previous = tasksRef.current.find((t) => t.id === id);
      if (!previous) return false;

      setActionError(null);
      setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));

      // Recorded only after the update succeeds, so a failed save never
      // creates a streak day. Covers both the list toggle and the detail
      // panel, since both funnel through updateTask.
      const becameDone = patch.status === "done" && previous.status !== "done";
      const recordCompletion = () => {
        if (!becameDone) return;
        if (isDemo) {
          setStreakLog((prev) => addCompletion(prev, id, localDateStamp()));
          return;
        }
        const ownerId = userId ?? previous.user_id;
        if (ownerId) setStreakLog(recordTaskCompletion(ownerId, id));
      };

      if (isDemo) {
        recordCompletion();
        return true;
      }

      const { error: updateError } = await supabase.from("tasks").update(patch).eq("id", id);

      if (updateError) {
        const revert = Object.fromEntries(
          (Object.keys(patch) as (keyof TaskPatch)[]).map((key) => [key, previous[key]]),
        ) as unknown as TaskPatch;
        setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...revert } : t)));
        setActionError(`Could not update task: ${messageFrom(updateError)}`);
        return false;
      }
      recordCompletion();
      return true;
    },
    [isDemo, userId],
  );

  const updateStatus = useCallback(
    async (id: string, status: Status) => {
      const previous = tasksRef.current.find((t) => t.id === id);
      if (!previous || previous.status === status) return;
      await updateTask(id, { status });
    },
    [updateTask],
  );

  const deleteTask = useCallback(
    async (id: string) => {
      const removed = tasksRef.current.find((t) => t.id === id);
      if (!removed) return;

      setActionError(null);
      setTasks((prev) => prev.filter((t) => t.id !== id));

      if (isDemo) return;

      const { error: deleteError } = await supabase.from("tasks").delete().eq("id", id);

      if (deleteError) {
        setTasks((prev) => (prev.some((t) => t.id === id) ? prev : [...prev, removed]));
        setActionError(`Could not delete task: ${messageFrom(deleteError)}`);
      }
    },
    [isDemo],
  );

  const clearActionError = useCallback(() => setActionError(null), []);

  return {
    tasks,
    streakLog,
    loading,
    error,
    actionError,
    clearActionError,
    refetch,
    addTask,
    updateTask,
    updateStatus,
    deleteTask,
  };
}
