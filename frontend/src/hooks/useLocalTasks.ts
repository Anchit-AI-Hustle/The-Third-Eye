"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { useSession } from "next-auth/react";
import { useLiveTick } from "@/lib/liveSync";
import { dataList, dataInsert, dataUpdate, dataDelete } from "@/lib/dataClient";
import { localDay } from "@/lib/localDay";

// `review` sits between in_progress and done, matching the board at
// /board on the Personal AI OS. tasks.status is a free-text column with no
// check constraint, so a new value needs no migration — rows simply start
// carrying it once someone drags a card into the column.
export type TaskStatus = "todo" | "in_progress" | "review" | "done" | "cancelled";
export type TaskPriority = "low" | "medium" | "high" | "urgent";
export type TaskWorkspace = "office" | "personal";

export interface LocalTask {
  id: string;
  title: string;
  description?: string;
  assignee?: string;
  status: TaskStatus;
  priority: TaskPriority;
  start_date?: string;
  due_date?: string;
  completed_at?: string;
  created_at: string;
  source_type?: string;
  source_link?: string;
  source_detail?: string;
  // Written by the Gmail ingest (lib/ingest.ts -> lib/tasks.ts) into
  // columns the tasks table has carried since the ingestion migration, and
  // until now read by nothing: the tracker captured them and then dropped
  // them at the display layer.
  growth_pillar?: string;
  rationale?: string;
  workspace?: TaskWorkspace;
  agent?: string; // appointed AgentProfile id
  all_updates?: string;
  autopilot_status?: "running" | "done" | "needs_you" | "failed" | null;
  autopilot_report?: string | null;
  autopilot_at?: string | null;
}

export interface TeamMember {
  id: string;
  name: string;
}

const TASK_KEY = "jarvis_tasks_v2";
const TEAM_KEY = "jarvis_team_v1";

/**
 * A write the server refused. The hooks used to drop this silently, so the row
 * stayed on screen (and in the assistant's view of the day) as if it had saved.
 * The event is what a surface listens to in order to say so out loud.
 */
function notifySaveFailed(op: "create" | "update" | "delete" | "load", what: string) {
  console.error(`tasks: ${op} failed for ${what}`);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("te:save-failed", { detail: { entity: "tasks", op, what } }));
}

function ls<T>(key: string): T[] {
  if (typeof window === "undefined") return [];
  try { return JSON.parse(localStorage.getItem(key) ?? "[]"); } catch { return []; }
}
function lsSet(key: string, v: unknown) { localStorage.setItem(key, JSON.stringify(v)); }

/**
 * Fill in `completed_at` from a status change, unless the caller set it itself
 * (the edit form does). Moving a task back out of Done clears the date rather
 * than leaving a finish date on unfinished work.
 */
export function withCompletionStamp(patch: Partial<LocalTask>): Partial<LocalTask> {
  if (!patch.status || patch.completed_at !== undefined) return patch;
  if (patch.status === "done") return { ...patch, completed_at: localDay() };
  return { ...patch, completed_at: "" };
}

export function useLocalTasks(statusFilter?: TaskStatus) {
  const { data: session } = useSession();
  const userId = session?.user?.email ?? null;
  const [tasks, setTasks] = useState<LocalTask[]>([]);
  const [team, setTeam] = useState<TeamMember[]>([]);
  const [ready, setReady] = useState(false);
  // Whether persistence is server-backed. A ref so mutation callbacks always
  // read the current value without being re-created on every load.
  const remote = useRef(false);

  const load = useCallback((markReady = true) => {
    let cancelled = false;
    if (markReady) setReady(false);
    Promise.all([
      dataList<LocalTask>("tasks"),
      dataList<TeamMember>("team_members"),
    ]).then(([t, m]) => {
      // A background refresh that can't reach the server (a dropped
      // connection) keeps the server-backed list rather than switching to local.
      if (cancelled || (!markReady && remote.current && !t.remote)) return;
      // A failed read is not an empty account. Keep the rows already on screen
      // (and, on a first load, say nothing rather than "no tasks") instead of
      // showing zero tasks because a query errored.
      if (t.failed) {
        notifySaveFailed("load", "tasks");
        setReady(true);
        return;
      }
      remote.current = t.remote;
      if (t.remote) {
        setTasks(t.rows);
        setTeam(m.rows);
      } else {
        setTasks(ls<LocalTask>(TASK_KEY));
        setTeam(ls<TeamMember>(TEAM_KEY));
      }
      setReady(true);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => load(), [userId, load]);
  // The latest rows, for naming what failed after an optimistic update.
  const latest = useRef<LocalTask[]>([]);
  useEffect(() => { latest.current = tasks; }, [tasks]);
  // Changes made on another device (or by the server) show up here too.
  const tick = useLiveTick();
  useEffect(() => { if (tick) load(false); }, [tick, load]);

  // Refresh when foreground ingestion (Gmail → tasks) reports new work.
  useEffect(() => {
    const onUpdated = () => load(false);
    window.addEventListener("te:tasks-updated", onUpdated);
    return () => window.removeEventListener("te:tasks-updated", onUpdated);
  }, [load]);

  const create = useCallback(async (data: Omit<LocalTask, "id" | "created_at">) => {
    const t: LocalTask = { ...data, id: crypto.randomUUID(), created_at: new Date().toISOString() };
    setTasks((prev) => {
      const next = [t, ...prev];
      if (!remote.current) lsSet(TASK_KEY, next);
      return next;
    });
    if (remote.current) {
      const saved = await dataInsert("tasks", t);
      // The row on screen is only real if the server took it. When it didn't
      // (a rejected insert, a missing column, a 5xx) re-read so the phantom row
      // disappears and the failure is reported instead of looking saved.
      if (!saved) {
        notifySaveFailed("create", t.title);
        load(false);
        return null;
      }
      // The task autopilot picks it up straight away instead of on its next poll.
      window.dispatchEvent(new CustomEvent("te:task-created"));
    }
    return t;
  }, [load]);

  const update = useCallback(async (id: string, data: Partial<LocalTask>) => {
    // The completion date has to be stamped wherever a task is finished — the
    // Kanban drag, the row buttons and the assistant all only sent `status`, so
    // the tracker's Completed column stayed empty and the dashboard's
    // "completed today" count sat at zero however much work got done.
    const patch = withCompletionStamp(data);
    const before = latest.current.find((t) => t.id === id);
    setTasks((prev) => {
      const next = prev.map((t) => t.id === id ? { ...t, ...patch } : t);
      if (!remote.current) lsSet(TASK_KEY, next);
      return next;
    });
    if (remote.current) {
      const saved = await dataUpdate("tasks", id, patch);
      // Put the row back the way the server still has it, rather than leaving a
      // status change on screen that was never stored.
      if (!saved) {
        notifySaveFailed("update", before?.title ?? id);
        load(false);
        return false;
      }
    }
    return true;
  }, [load]);

  const remove = useCallback(async (id: string) => {
    const before = latest.current.find((t) => t.id === id);
    setTasks((prev) => {
      const next = prev.filter((t) => t.id !== id);
      if (!remote.current) lsSet(TASK_KEY, next);
      return next;
    });
    if (remote.current) {
      const gone = await dataDelete("tasks", id);
      if (!gone) {
        notifySaveFailed("delete", before?.title ?? id);
        load(false);
        return false;
      }
    }
    return true;
  }, [load]);

  const addMember = useCallback(async (name: string) => {
    const m: TeamMember = { id: crypto.randomUUID(), name };
    setTeam((prev) => {
      const next = [...prev, m];
      if (!remote.current) lsSet(TEAM_KEY, next);
      return next;
    });
    if (remote.current) await dataInsert("team_members", m);
  }, []);

  const removeMember = useCallback(async (id: string) => {
    setTeam((prev) => {
      const next = prev.filter((m) => m.id !== id);
      if (!remote.current) lsSet(TEAM_KEY, next);
      return next;
    });
    if (remote.current) await dataDelete("team_members", id);
  }, []);

  const allTasks = tasks;
  const filtered = statusFilter ? tasks.filter((t) => t.status === statusFilter) : tasks;
  return { tasks: filtered, allTasks, team, ready, create, update, remove, addMember, removeMember };
}
