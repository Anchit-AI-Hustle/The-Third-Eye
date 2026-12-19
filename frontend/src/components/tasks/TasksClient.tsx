"use client";

import { useState, useRef, useEffect } from "react";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useLocalTasks, LocalTask, TaskStatus, TaskPriority, TaskWorkspace, TeamMember } from "@/hooks/useLocalTasks";
import {
  Plus, Search, Download, Upload, Users, X, ChevronDown, Edit2, Trash2,
  LayoutGrid, List, AlertCircle, Check, Mail, MessageSquare, Mic, User,
  Briefcase, Heart, MonitorSmartphone, Bot, Loader2,
} from "lucide-react";
import { dataRead } from "@/lib/dataClient";
import { cn } from "@/lib/utils";
import { isOverdue, isDueSoon } from "@/lib/taskDates";
import { TASK_STATUSES, taskStatusLabel } from "@/lib/taskStatus";
import { useAgentProfile, type AgentProfile } from "@/hooks/useAgentProfile";
import { useMode } from "@/hooks/useMode";
import { useModeTags, filterByMode } from "@/hooks/useModeTags";
import { ModeScopeToggle } from "@/components/mode/ModeScopeToggle";
import { AUTOPILOT_RUN, autopilotOff, setAutopilotOff } from "@/components/tasks/TaskAutopilot";
import { localDay } from "@/lib/localDay";

// ─── Types ──────────────────────────────────────────────────────────────────

type ViewMode = "table" | "kanban";
type SortKey = "title" | "assignee" | "start_date" | "due_date" | "priority" | "status";

const STATUS_OPTIONS = TASK_STATUSES;

// Tab split: Office = work, Personal = everything else. Tasks without a
// workspace (legacy rows from email/chat extraction) land on Office.
const WORKSPACES: { value: TaskWorkspace; label: string; icon: typeof Briefcase }[] = [
  { value: "office", label: "Office", icon: Briefcase },
  { value: "personal", label: "Personal", icon: Heart },
];
const WS_KEY = "te_tasks_workspace_v1";

function workspaceOf(t: LocalTask): TaskWorkspace {
  return t.workspace === "personal" ? "personal" : "office";
}

const PRIORITY_OPTIONS: { value: TaskPriority; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "urgent", label: "Urgent" },
];

const PRIORITY_STYLE: Record<TaskPriority, string> = {
  low:    "bg-text-muted/10 text-text-muted border border-text-muted/20",
  medium: "bg-warning/10 text-warning border border-warning/30",
  high:   "bg-accent-red/10 text-accent-red border border-accent-red/30",
  urgent: "bg-accent-red/20 text-accent-red border border-accent-red/50 font-semibold",
};

const STATUS_STYLE: Record<TaskStatus, string> = {
  todo:       "bg-background-elevated text-text-secondary border border-border-default",
  in_progress:"bg-accent-blue/10 text-accent-blue border border-accent-blue/30",
  review:     "bg-accent-violet/10 text-accent-violet border border-accent-violet/30",
  done:       "bg-success/10 text-success border border-success/30",
  cancelled:  "bg-accent-red/10 text-accent-red border border-accent-red/20",
};

function fmtDate(iso?: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

// ─── Empty form ──────────────────────────────────────────────────────────────

function emptyForm(workspace: TaskWorkspace): Omit<LocalTask, "id" | "created_at"> {
  return { title: "", description: "", assignee: "", status: "todo", priority: "medium",
    start_date: "", due_date: "", completed_at: "", workspace, agent: "" };
}

// ─── Main component ──────────────────────────────────────────────────────────

export function TasksClient() {
  const { allTasks, team, ready, create, update, remove, addMember, removeMember } =
    useLocalTasks();
  const { profiles } = useAgentProfile();
  const { modeId } = useMode();
  const { tags, tagItem } = useModeTags();
  const [showAllModes, setShowAllModes] = useState(false);
  const [workspace, setWorkspace] = useState<TaskWorkspace>("office");
  useEffect(() => {
    if (localStorage.getItem(WS_KEY) === "personal") setWorkspace("personal");
  }, []);

  const [view, setView] = useState<ViewMode>("table");
  const [search, setSearch] = useState("");
  const [filterAssignee, setFilterAssignee] = useState("");
  const [filterAgent, setFilterAgent] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [filterPriority, setFilterPriority] = useState("");
  // Where a task came from — Email, Chat, Manual. The ingest has always
  // written source_type; until now nothing let you filter on it.
  const [filterSource, setFilterSource] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("due_date");
  const [sortAsc, setSortAsc] = useState(true);

  const [showModal, setShowModal] = useState(false);
  const [editTask, setEditTask] = useState<LocalTask | null>(null);
  const [showTeam, setShowTeam] = useState(false);
  const [newMemberName, setNewMemberName] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  function switchWorkspace(ws: TaskWorkspace) {
    setWorkspace(ws);
    try { localStorage.setItem(WS_KEY, ws); } catch { /* noop */ }
  }

  // ── Filtering ─────────────────────────────────────────────────────────────
  const modeTasks = filterByMode(allTasks, tags, modeId, showAllModes);
  const wsCounts = modeTasks.reduce(
    (acc, t) => { acc[workspaceOf(t)]++; return acc; },
    { office: 0, personal: 0 } as Record<TaskWorkspace, number>,
  );
  const filtered = modeTasks
    .filter((t) => workspaceOf(t) === workspace)
    .filter((t) => {
      if (search && !t.title.toLowerCase().includes(search.toLowerCase()) &&
          !t.assignee?.toLowerCase().includes(search.toLowerCase())) return false;
      if (filterAssignee && t.assignee !== filterAssignee) return false;
      if (filterAgent && t.agent !== filterAgent) return false;
      if (filterStatus && t.status !== filterStatus) return false;
      if (filterPriority && t.priority !== filterPriority) return false;
      if (filterSource && (t.source_type ?? "") !== filterSource) return false;
      return true;
    })
    .sort((a, b) => {
      let av = (a as any)[sortKey] ?? "";
      let bv = (b as any)[sortKey] ?? "";
      if (!av && bv) return sortAsc ? 1 : -1;
      if (av && !bv) return sortAsc ? -1 : 1;
      return sortAsc ? (av < bv ? -1 : 1) : (av > bv ? -1 : 1);
    });

  // ── Export CSV ────────────────────────────────────────────────────────────
  function exportCSV() {
    const header = "Title,Assignee,Priority,Status,Start Date,Due Date,Completed,Workspace,Agent";
    const rows = allTasks.map((t) =>
      [t.title, t.assignee ?? "", t.priority, t.status,
       t.start_date ?? "", t.due_date ?? "", t.completed_at ?? "", workspaceOf(t), t.agent ?? ""]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(",")
    );
    const blob = new Blob([[header, ...rows].join("\n")], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url;
    a.download = `thirdeye-tasks-${localDay()}.csv`;
    a.click(); URL.revokeObjectURL(url);
  }

  // ── Import CSV ────────────────────────────────────────────────────────────
  function importCSV(file: File) {
    const reader = new FileReader();
    reader.onload = (e) => {
      const lines = (e.target?.result as string).split("\n").slice(1);
      lines.forEach((line) => {
        const [title, assignee, priority, status, start_date, due_date, completed_at, ws, agent] =
          line.split(",").map((v) => v.replace(/^"|"$/g, "").replace(/""/g, '"'));
        if (!title?.trim()) return;
        create({
          title: title.trim(), assignee, status: (status as TaskStatus) || "todo",
          priority: (priority as TaskPriority) || "medium",
          start_date: start_date || undefined, due_date: due_date || undefined,
          completed_at: completed_at || undefined,
          workspace: ws === "personal" ? "personal" : ws === "office" ? "office" : undefined,
          agent: agent || undefined,
        }).then((t) => { if (t?.id) tagItem(t.id, modeId); });
      });
    };
    reader.readAsText(file);
  }

  function openNew() { setEditTask(null); setShowModal(true); }
  function openEdit(t: LocalTask) {
    setEditTask(t); setShowModal(true);
    // The list read leaves out the two heavy read-only columns; the edit dialog
    // shows them, so fetch the whole row for the task being edited.
    dataRead<LocalTask>(`tasks?id=${encodeURIComponent(t.id)}`).then((rows) => { if (rows && rows[0]) setEditTask(rows[0]); });
  }

  // Command palette "New task": opens the composer via a same-page event, or a
  // pending flag that survives navigation to /tasks.
  useEffect(() => {
    const open = () => { try { sessionStorage.removeItem("te:compose"); } catch { /* ignore */ } openNew(); };
    if (typeof window !== "undefined" && sessionStorage.getItem("te:compose") === "task") open();
    window.addEventListener("te:new-task", open);
    return () => window.removeEventListener("te:new-task", open);
  }, []);

  function handleSort(key: SortKey) {
    if (sortKey === key) setSortAsc((v) => !v);
    else { setSortKey(key); setSortAsc(true); }
  }

  const uniqueAssignees = Array.from(new Set(allTasks.map((t) => t.assignee).filter(Boolean))) as string[];
  const uniqueSources = Array.from(new Set(allTasks.map((t) => t.source_type).filter(Boolean))) as string[];

  if (!ready) {
    return <div className="flex justify-center py-20"><div className="w-5 h-5 border-2 border-accent-blue/20 border-t-accent-blue rounded-full animate-spin" /></div>;
  }

  return (
    <div className="space-y-4">
      {/* ── Header ─────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-2.5">
          <div className="w-2 h-2 rounded-full bg-success" />
          <span className="text-text-muted text-sm font-mono">{allTasks.length} tasks</span>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <AutopilotToggle className={btn} />
          <button onClick={exportCSV} className={btn}>
            <Download size={13} /> Export
          </button>
          <button onClick={() => fileRef.current?.click()} className={btn} title="CSV is read in your browser; imported rows are saved as tasks">
            <Upload size={13} /> Import
          </button>
          <input ref={fileRef} type="file" accept=".csv" className="hidden"
            onChange={(e) => e.target.files?.[0] && importCSV(e.target.files[0])} />
          <button onClick={() => setShowTeam(true)} className={btn}>
            <Users size={13} /> Team
            {team.length > 0 && (
              <span className="ml-0.5 text-[10px] font-mono bg-accent-violet/20 text-accent-violet px-1.5 py-0.5 rounded">
                {team.length}
              </span>
            )}
          </button>
          <button onClick={openNew}
            className="flex items-center gap-1.5 px-3 py-2 rounded-input bg-accent-blue text-background-base text-sm font-medium hover:bg-accent-blue/90 transition-colors">
            <Plus size={14} /> New Task
          </button>
        </div>
      </div>

      {/* ── Workspace tabs ─────────────────────────────────────────────── */}
      <div className="flex items-center gap-1 border-b border-border-default" role="tablist" aria-label="Workspace">
        {WORKSPACES.map(({ value, label, icon: Icon }) => (
          <button
            key={value}
            role="tab"
            aria-selected={workspace === value}
            onClick={() => switchWorkspace(value)}
            className={cn(
              "flex items-center gap-2 px-4 py-2.5 text-sm border-b-2 -mb-px transition-colors",
              workspace === value
                ? "border-accent-blue text-text-primary font-medium"
                : "border-transparent text-text-muted hover:text-text-secondary",
            )}
          >
            <Icon size={14} /> {label}
            <span className={cn(
              "text-[10px] font-mono px-1.5 py-0.5 rounded-full",
              workspace === value ? "bg-accent-blue/15 text-accent-blue" : "bg-background-elevated text-text-muted",
            )}>
              {wsCounts[value]}
            </span>
          </button>
        ))}
      </div>

      {/* ── Search + Filters ───────────────────────────────────────────── */}
      <div className="flex items-center gap-2 flex-wrap">
        <div className="flex-1 min-w-[200px] flex items-center gap-2 bg-background-surface border border-border-default rounded-card px-3 py-2.5 focus-within:border-border-hover transition-colors">
          <Search size={14} className="text-text-muted flex-none" />
          <input value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search tasks…"
            className="flex-1 bg-transparent text-sm text-text-primary placeholder:text-text-muted outline-none" />
          {search && <button onClick={() => setSearch("")} aria-label="Clear search"><X size={12} className="text-text-muted hover:text-text-primary" aria-hidden="true" /></button>}
        </div>

        <FilterSelect value={filterAssignee} onChange={setFilterAssignee}
          options={[{ value: "", label: "All assignees" }, ...uniqueAssignees.map((a) => ({ value: a, label: a }))]} />
        <FilterSelect value={filterAgent} onChange={setFilterAgent}
          options={[{ value: "", label: "All agents" }, ...profiles.map((p) => ({ value: p.id, label: p.name }))]} />
        <FilterSelect value={filterStatus} onChange={setFilterStatus}
          options={[{ value: "", label: "All statuses" }, ...STATUS_OPTIONS.map((s) => ({ value: s.value, label: s.label }))]} />
        {uniqueSources.length > 0 && (
          <FilterSelect value={filterSource} onChange={setFilterSource}
            options={[{ value: "", label: "All sources" }, ...uniqueSources.map((x) => ({ value: x, label: x }))]} />
        )}
        <FilterSelect value={filterPriority} onChange={setFilterPriority}
          options={[{ value: "", label: "All priorities" }, ...PRIORITY_OPTIONS.map((p) => ({ value: p.value, label: p.label }))]} />

        <ModeScopeToggle showAll={showAllModes} onChange={setShowAllModes} />

        <div className="flex rounded-card border border-border-default overflow-hidden">
          <button onClick={() => setView("table")} className={cn("px-3 py-2 text-xs flex items-center gap-1.5 transition-colors",
            view === "table" ? "bg-accent-blue text-background-base" : "bg-background-surface text-text-secondary hover:text-text-primary")}>
            <List size={13} /> Table
          </button>
          <button onClick={() => setView("kanban")} className={cn("px-3 py-2 text-xs flex items-center gap-1.5 transition-colors border-l border-border-default",
            view === "kanban" ? "bg-accent-blue text-background-base" : "bg-background-surface text-text-secondary hover:text-text-primary")}>
            <LayoutGrid size={13} /> Kanban
          </button>
        </div>
      </div>

      {/* ── View ───────────────────────────────────────────────────────── */}
      {filtered.length === 0 ? (
        <EmptyState hasFilters={!!(search || filterAssignee || filterAgent || filterStatus || filterPriority || filterSource || !showAllModes)} onNew={openNew} />
      ) : view === "table" ? (
        <TableView tasks={filtered} profiles={profiles} sortKey={sortKey} sortAsc={sortAsc}
          onSort={handleSort} onEdit={openEdit} onDelete={remove} />
      ) : (
        <KanbanView tasks={filtered} profiles={profiles} onEdit={openEdit} onStatusChange={(id, s) => update(id, { status: s })} />
      )}

      {/* ── Modals ─────────────────────────────────────────────────────── */}
      {showModal && (
        <ActionModal
          task={editTask}
          team={team}
          profiles={profiles}
          defaultWorkspace={workspace}
          onSave={async (data) => {
            if (editTask) update(editTask.id, data);
            else {
              const t = await create(data);
              if (t?.id) tagItem(t.id, modeId); // tag new tasks with the active mode
            }
            setShowModal(false);
          }}
          onClose={() => setShowModal(false)}
        />
      )}
      {showTeam && (
        <TeamModal
          team={team}
          newName={newMemberName}
          onNameChange={setNewMemberName}
          onAdd={() => { if (newMemberName.trim()) { addMember(newMemberName); setNewMemberName(""); } }}
          onRemove={removeMember}
          onClose={() => setShowTeam(false)}
        />
      )}
    </div>
  );
}

// ─── Table view ───────────────────────────────────────────────────────────────

function TableView({ tasks, profiles, sortKey, sortAsc, onSort, onEdit, onDelete }: {
  tasks: LocalTask[];
  profiles: AgentProfile[];
  sortKey: string;
  sortAsc: boolean;
  onSort: (k: any) => void;
  onEdit: (t: LocalTask) => void;
  onDelete: (id: string) => void;
}) {
  const TH = ({ label, k }: { label: string; k?: string }) => (
    <th className={cn(
      "text-left text-xs text-text-muted font-medium px-4 py-3 select-none whitespace-nowrap",
      k && "cursor-pointer hover:text-text-secondary"
    )} onClick={() => k && onSort(k)}>
      {label}{k && sortKey === k ? (sortAsc ? " ↑" : " ↓") : ""}
    </th>
  );

  return (
    <div className="bg-background-surface border border-border-default rounded-card overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-border-default bg-background-elevated/50">
            <tr>
              <TH label="Task" k="title" />
              <TH label="Assignee" k="assignee" />
              <TH label="Started" k="start_date" />
              <TH label="Due" k="due_date" />
              <TH label="Completed" k="completed_at" />
              <TH label="Priority" k="priority" />
              <TH label="Status" k="status" />
              <th className="w-16" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border-default">
            {tasks.map((t) => {
              const overdue = isOverdue(t.due_date, t.status);
              const dueSoon = isDueSoon(t.due_date, t.status);
              return (
                <tr key={t.id} className="hover:bg-background-elevated/50 transition-colors group">
                  <td className="px-4 py-3 max-w-[320px]">
                    <div className="flex items-start gap-2">
                      <div className="min-w-0">
                        <p className="text-text-primary leading-snug line-clamp-2">{t.title}</p>
                        {t.description && <p className="text-text-muted text-xs mt-0.5 truncate">{t.description}</p>}
                      </div>
                      <SourceBadge type={t.source_type} link={t.source_link} detail={t.source_detail} />
                      <AutopilotBadge status={t.autopilot_status} />
                      <PillarBadge pillar={t.growth_pillar} />
                      <AgentChip id={t.agent} profiles={profiles} />
                    </div>
                  </td>
                  <td className="px-4 py-3 text-text-secondary whitespace-nowrap">{t.assignee || "-"}</td>
                  <td className="px-4 py-3 text-text-muted whitespace-nowrap">{fmtDate(t.start_date)}</td>
                  <td className="px-4 py-3 whitespace-nowrap">
                    {t.due_date ? (
                      <span className={cn("leading-tight", overdue ? "text-accent-red" : dueSoon ? "text-warning" : "text-text-secondary")}>
                        {fmtDate(t.due_date)}
                        {overdue && <span className="block text-[10px]">(overdue)</span>}
                        {dueSoon && <span className="block text-[10px]">(due soon)</span>}
                      </span>
                    ) : <span className="text-text-muted">-</span>}
                  </td>
                  <td className="px-4 py-3 text-text-muted whitespace-nowrap">{fmtDate(t.completed_at)}</td>
                  <td className="px-4 py-3 whitespace-nowrap">
                    <PriorityBadge priority={t.priority} />
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">
                    <StatusBadge status={t.status} />
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                      <button onClick={() => onEdit(t)} className="text-text-muted hover:text-accent-blue transition-colors" title="Edit">
                        <Edit2 size={13} />
                      </button>
                      <button onClick={() => onDelete(t.id)} className="text-text-muted hover:text-accent-red transition-colors" title="Delete">
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Kanban view ──────────────────────────────────────────────────────────────

const KANBAN_COLS: { status: TaskStatus; label: string }[] = STATUS_OPTIONS.map(
  ({ value, label }) => ({ status: value, label }),
);

function KanbanView({ tasks, profiles, onEdit, onStatusChange }: {
  tasks: LocalTask[];
  profiles: AgentProfile[];
  onEdit: (t: LocalTask) => void;
  onStatusChange: (id: string, s: TaskStatus) => void;
}) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [overCol, setOverCol] = useState<TaskStatus | null>(null);

  const drop = (status: TaskStatus) => {
    if (dragId) onStatusChange(dragId, status);
    setDragId(null); setOverCol(null);
  };

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-4">
      {KANBAN_COLS.map(({ status, label }) => {
        const col = tasks.filter((t) => t.status === status);
        return (
          <div key={status}
            onDragOver={(e) => { e.preventDefault(); setOverCol(status); }}
            onDragLeave={() => setOverCol((c) => (c === status ? null : c))}
            onDrop={() => drop(status)}
            className={cn(
              "bg-background-surface border rounded-card overflow-hidden transition-colors",
              overCol === status ? "border-accent-blue/60 bg-accent-blue/5" : "border-border-default",
            )}>
            <div className="flex items-center justify-between px-4 py-3 border-b border-border-default">
              <div className="flex items-center gap-2">
                <StatusBadge status={status} />
              </div>
              <span className="text-text-muted text-xs font-mono">{col.length}</span>
            </div>
            <div className="p-3 space-y-2 min-h-[120px]">
              {col.map((t) => {
                const overdue = isOverdue(t.due_date, t.status);
                const dueSoon = isDueSoon(t.due_date, t.status);
                return (
                  <div key={t.id}
                    draggable
                    onDragStart={() => setDragId(t.id)}
                    onDragEnd={() => { setDragId(null); setOverCol(null); }}
                    className={cn(
                      "bg-background-elevated border border-border-default rounded-input p-3 hover:border-border-hover transition-colors cursor-grab active:cursor-grabbing",
                      dragId === t.id && "opacity-50",
                    )}
                    onClick={() => onEdit(t)}>
                    <div className="flex items-start justify-between gap-2 mb-2">
                      <p className="text-text-primary text-sm leading-snug">{t.title}</p>
                      <div className="flex items-center gap-1 flex-none">
                        <SourceBadge type={t.source_type} link={t.source_link} detail={t.source_detail} />
                        <AutopilotBadge status={t.autopilot_status} />
                      <AutopilotBadge status={t.autopilot_status} />
                        <PillarBadge pillar={t.growth_pillar} />
                        <AgentChip id={t.agent} profiles={profiles} />
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <PriorityBadge priority={t.priority} />
                      <div className="flex items-center gap-2 text-xs text-text-muted">
                        {t.assignee && <span>{t.assignee}</span>}
                        {t.due_date && (
                          <span className={cn(overdue ? "text-accent-red" : dueSoon && "text-warning")}>
                            {fmtDate(t.due_date)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex gap-1 mt-2">
                      {KANBAN_COLS.filter((c) => c.status !== status).map((c) => (
                        <button key={c.status}
                          onClick={(e) => { e.stopPropagation(); onStatusChange(t.id, c.status); }}
                          className="text-[10px] font-mono text-text-muted hover:text-accent-blue transition-colors px-1.5 py-0.5 rounded border border-border-default hover:border-accent-blue/30">
                          → {c.label}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── Action Modal ─────────────────────────────────────────────────────────────

function ActionModal({ task, team, profiles, defaultWorkspace, onSave, onClose }: {
  task: LocalTask | null;
  team: TeamMember[];
  profiles: AgentProfile[];
  defaultWorkspace: TaskWorkspace;
  onSave: (data: Omit<LocalTask, "id" | "created_at">) => void;
  onClose: () => void;
}) {
  const trapRef = useFocusTrap(true);
  const [form, setForm] = useState<Omit<LocalTask, "id" | "created_at">>(
    task ? { title: task.title, description: task.description ?? "", assignee: task.assignee ?? "",
      status: task.status, priority: task.priority, start_date: task.start_date ?? "",
      due_date: task.due_date ?? "", completed_at: task.completed_at ?? "",
      workspace: workspaceOf(task), agent: task.agent ?? "" }
      : emptyForm(defaultWorkspace)
  );

  const f = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setForm((p) => ({ ...p, [k]: e.target.value }));

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.title.trim()) return;
    onSave({
      ...form,
      start_date: form.start_date || undefined,
      due_date: form.due_date || undefined,
      completed_at: form.completed_at || undefined,
      description: form.description || undefined,
      assignee: form.assignee || undefined,
      // Keep "" rather than dropping the key — undefined is stripped by JSON
      // serialization, so clearing an appointed agent would never persist.
      agent: form.agent ?? "",
    });
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onClick={(e) => e.target === e.currentTarget && onClose()} role="dialog" aria-modal="true" aria-label={task ? "Edit task" : "New task"}>
      <div ref={trapRef} className="bg-background-elevated border border-border-default rounded-card w-full max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-6 py-5 border-b border-border-default">
          <h2 className="font-semibold text-text-primary">{task ? "Edit task" : "New task"}</h2>
          <button onClick={onClose} className="text-text-muted hover:text-text-primary transition-colors" aria-label="Close"><X size={16} aria-hidden="true" /></button>
        </div>

        <form onSubmit={handleSubmit} className="px-6 py-5 space-y-4">
          <Field label="Title" required>
            <input autoFocus value={form.title} onChange={f("title")} placeholder="e.g. Draft Q3 launch plan"
              className={inputCls} required />
          </Field>

          <Field label="Description">
            <textarea value={form.description} onChange={f("description")}
              placeholder="Optional details, links, context…"
              rows={3} className={cn(inputCls, "resize-none")} />
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field label="Assignee">
              <select value={form.assignee} onChange={f("assignee")} className={inputCls}>
                <option value="">- Unassigned -</option>
                {team.map((m) => <option key={m.id} value={m.name}>{m.name}</option>)}
              </select>
            </Field>
            <Field label="Priority">
              <select value={form.priority} onChange={f("priority")} className={inputCls}>
                {PRIORITY_OPTIONS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </select>
            </Field>
          </div>

          <Field label="AI Agent">
            <select value={form.agent} onChange={f("agent")} className={inputCls}>
              <option value="">- No agent appointed -</option>
              {profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>

          <div className="grid grid-cols-3 gap-3">
            <Field label="Start date">
              <input type="date" value={form.start_date} onChange={f("start_date")} className={inputCls} />
            </Field>
            <Field label="Due date">
              <input type="date" value={form.due_date} onChange={f("due_date")} className={inputCls} />
            </Field>
            <Field label="Completed">
              <input type="date" value={form.completed_at} onChange={f("completed_at")} className={inputCls} />
            </Field>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Field label="Status">
              <select value={form.status} onChange={f("status")} className={inputCls}>
                {STATUS_OPTIONS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
            </Field>
            <Field label="Workspace">
              <select value={form.workspace} onChange={f("workspace")} className={inputCls}>
                {WORKSPACES.map((w) => <option key={w.value} value={w.value}>{w.label}</option>)}
              </select>
            </Field>
          </div>

          {task && (
            <Field label="JARVIS autopilot">
              <div className="space-y-2">
                {task.autopilot_report && (
                  <div className="max-h-48 overflow-y-auto rounded-input border border-border-default bg-background-surface px-3 py-2">
                    <pre className="text-xs text-text-secondary whitespace-pre-wrap leading-relaxed">{task.autopilot_report}</pre>
                  </div>
                )}
                <button type="button" disabled={task.autopilot_status === "running"}
                  onClick={() => window.dispatchEvent(new CustomEvent(AUTOPILOT_RUN, { detail: task.id }))}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input border border-accent-blue/40 bg-accent-blue/10 text-accent-blue text-xs font-medium disabled:opacity-50">
                  <Bot size={13} /> {task.autopilot_status === "running" ? "JARVIS is working on it" : task.autopilot_status ? "Run again with JARVIS" : "Run with JARVIS"}
                </button>
              </div>
            </Field>
          )}

          {task?.all_updates && (
            <Field label="Update trail">
              <div className="max-h-32 overflow-y-auto rounded-input border border-border-default bg-background-surface px-3 py-2">
                <pre className="text-xs text-text-muted whitespace-pre-wrap font-mono leading-relaxed">{task.all_updates}</pre>
              </div>
            </Field>
          )}

          <div className="flex justify-end gap-3 pt-2">
            <button type="button" onClick={onClose}
              className="px-4 py-2 rounded-input border border-border-default text-text-secondary hover:text-text-primary text-sm transition-colors">
              Cancel
            </button>
            <button type="submit"
              className="px-4 py-2 rounded-input bg-accent-blue text-background-base text-sm font-medium hover:bg-accent-blue/90 transition-colors flex items-center gap-2">
              <Check size={14} /> Save
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ─── Team Modal ───────────────────────────────────────────────────────────────

function TeamModal({ team, newName, onNameChange, onAdd, onRemove, onClose }: {
  team: TeamMember[];
  newName: string;
  onNameChange: (v: string) => void;
  onAdd: () => void;
  onRemove: (id: string) => void;
  onClose: () => void;
}) {
  const trapRef = useFocusTrap(true);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onClick={(e) => e.target === e.currentTarget && onClose()} role="dialog" aria-modal="true" aria-label="Team members">
      <div ref={trapRef} className="bg-background-elevated border border-border-default rounded-card w-full max-w-sm">
        <div className="flex items-center justify-between px-5 py-4 border-b border-border-default">
          <h2 className="font-semibold text-text-primary">Team Members</h2>
          <button onClick={onClose} className="text-text-muted hover:text-text-primary" aria-label="Close"><X size={16} aria-hidden="true" /></button>
        </div>
        <div className="px-5 py-4 space-y-3">
          <div className="flex gap-2">
            <input value={newName} onChange={(e) => onNameChange(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && onAdd()}
              placeholder="Member name…" className={cn(inputCls, "flex-1")} />              <button onClick={onAdd} disabled={!newName.trim()} aria-label="Add team member"
              className="px-3 py-2 rounded-input bg-accent-blue text-background-base text-sm disabled:opacity-40 transition-colors">
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>
          {team.length === 0 ? (
            <p className="text-text-muted text-sm text-center py-4">No team members yet.</p>
          ) : (
            <ul className="space-y-1">
              {team.map((m) => (
                <li key={m.id} className="flex items-center justify-between px-3 py-2 rounded-input hover:bg-background-surface transition-colors">
                  <div className="flex items-center gap-2.5">
                    <div className="w-6 h-6 rounded-full bg-accent-violet/20 border border-accent-violet/30 flex items-center justify-center text-xs text-accent-violet font-medium">
                      {m.name[0].toUpperCase()}
                    </div>
                    <span className="text-text-primary text-sm">{m.name}</span>
                  </div>
                  <button onClick={() => onRemove(m.id)} className="text-text-muted hover:text-accent-red transition-colors" aria-label={`Remove ${m.name}`}>
                    <X size={13} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Shared UI ────────────────────────────────────────────────────────────────

const SOURCE_META: Record<string, { label: string; icon: typeof Mail; color: string }> = {
  email:   { label: "Email", icon: Mail,          color: "#4FC3F7" },
  chat:    { label: "Chat",  icon: MessageSquare, color: "#A78BFA" },
  voice:   { label: "Voice", icon: Mic,           color: "#34D399" },
  meeting: { label: "Meeting", icon: MessageSquare, color: "#F0C94E" },
  devicelog: { label: "Log Sync", icon: MonitorSmartphone, color: "#A78BFA" },
  assistant: { label: "JARVIS chat", icon: MessageSquare, color: "#4FC3F7" },
};

function PillarBadge({ pillar }: { pillar?: string }) {
  if (!pillar) return null;
  return (
    <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-mono border flex-none bg-success/10 text-success border-success/30">
      {pillar}
    </span>
  );
}

const AUTOPILOT_META: Record<string, { label: string; color: string }> = {
  running: { label: "Agent working", color: "#4FC3F7" },
  done: { label: "Done by agent", color: "#34D399" },
  needs_you: { label: "Needs you", color: "#F0C94E" },
  failed: { label: "Agent failed", color: "#F87171" },
};

function AutopilotBadge({ status }: { status?: string | null }) {
  const meta = status ? AUTOPILOT_META[status] : undefined;
  if (!meta) return null;
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-mono border flex-none"
      style={{ color: meta.color, borderColor: `${meta.color}55` }}>
      {status === "running" ? <Loader2 size={10} className="animate-spin" /> : <Bot size={10} />} {meta.label}
    </span>
  );
}

// Autopilot works every open task, as the selected agent, unless switched off on this device.
function AutopilotToggle({ className }: { className: string }) {
  const [off, setOff] = useState(false);
  useEffect(() => setOff(autopilotOff()), []);
  return (
    <button type="button" className={className} aria-pressed={!off}
      title="When on, your selected agent works every open task, each in its own run, a few at a time"
      onClick={() => { setAutopilotOff(!off); setOff(!off); }}>
      <Bot size={13} /> Autopilot {off ? "off" : "on"}
    </button>
  );
}

function SourceBadge({ type, link, detail }: { type?: string; link?: string; detail?: string }) {
  if (!type) return null;
  const meta = SOURCE_META[type.toLowerCase()] ?? { label: type, icon: User, color: "#8E8EBC" };
  const Icon = meta.icon;
  const inner = (
    <span
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-mono border flex-none"
      style={{ color: meta.color, borderColor: `${meta.color}55` }}
      title={detail || meta.label}
    >
      <Icon size={10} /> {meta.label}
    </span>
  );
  const internal = link?.startsWith("/");
  return link ? (
    <a href={link} target={internal ? undefined : "_blank"} rel={internal ? undefined : "noopener noreferrer"} onClick={(e) => e.stopPropagation()} className="flex-none">
      {inner}
    </a>
  ) : inner;
}

function AgentChip({ id, profiles }: { id?: string; profiles: AgentProfile[] }) {
  if (!id) return null;
  const p = profiles.find((x) => x.id === id);
  // Custom profiles live in this browser's localStorage; on another device the
  // id won't resolve — keep the appointment visible instead of dropping it.
  const color = p?.accentColor ?? "#8E8EBC";
  const label = p ? p.name.replace(/\./g, "") : "Custom agent";
  return (
    <span
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-mono border flex-none"
      style={{ color, borderColor: `${color}55` }}
      title={p ? `Appointed agent: ${p.name}` : `Appointed agent: ${id} (profile not on this device)`}
    >
      <Bot size={10} /> {label}
    </span>
  );
}

function PriorityBadge({ priority }: { priority: TaskPriority }) {
  return (
    <span className={cn("inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium", PRIORITY_STYLE[priority])}>
      {priority.charAt(0).toUpperCase() + priority.slice(1)}
    </span>
  );
}

function StatusBadge({ status }: { status: TaskStatus }) {
  return (
    <span className={cn("inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium", STATUS_STYLE[status])}>
      {taskStatusLabel(status)}
    </span>
  );
}

function FilterSelect({ value, onChange, options }: {
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <div className="relative">
      <select value={value} onChange={(e) => onChange(e.target.value)}
        className="appearance-none bg-background-surface border border-border-default rounded-card px-3 py-2.5 pr-7 text-sm text-text-secondary hover:border-border-hover transition-colors outline-none cursor-pointer">
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <ChevronDown size={12} className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted pointer-events-none" />
    </div>
  );
}

function Field({ label, children, required }: { label: string; children: React.ReactNode; required?: boolean }) {
  return (
    <div>
      <label className="block text-xs text-text-secondary mb-1.5">
        {label}{required && <span className="text-accent-red ml-0.5">*</span>}
      </label>
      {children}
    </div>
  );
}

function EmptyState({ hasFilters, onNew }: { hasFilters: boolean; onNew: () => void }) {
  return (
    <div className="py-16 text-center">
      <AlertCircle size={24} className="mx-auto text-text-muted mb-3 opacity-40" />
      <p className="text-text-muted text-sm">
        {hasFilters ? "No tasks match your filters." : "No tasks yet."}
      </p>
      {!hasFilters && (
        <button onClick={onNew} className="mt-3 text-accent-blue text-sm hover:underline">
          + Create your first task
        </button>
      )}
    </div>
  );
}

const btn = "flex items-center gap-1.5 px-3 py-2 rounded-input border border-border-default bg-background-surface text-text-secondary hover:text-text-primary hover:border-border-hover text-sm transition-colors";
const inputCls = "w-full bg-background-surface border border-border-default rounded-input px-3 py-2 text-sm text-text-primary placeholder:text-text-muted outline-none focus:border-accent-blue/50 transition-colors";
