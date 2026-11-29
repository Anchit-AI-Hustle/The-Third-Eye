"use client";

import { confirmActionsOn } from "@/lib/explicitRequest";
import { useState, useRef, useEffect, useCallback, useMemo, KeyboardEvent } from "react";
import { useSession } from "next-auth/react";
import { Send, Cpu, Zap, RotateCcw, Volume2, Mic, MicOff, Globe, AlertCircle, Settings, MessageSquare, Phone, PhoneOff, X, Bookmark, History, GitBranch, Paperclip, FileText, PanelLeft, Folder, ExternalLink, ArrowUpRight, MessageCircle, Mail } from "lucide-react";
import { ChatsPanel } from "./ChatsPanel";
import { RecentChats } from "./RecentChats";
import { settleMessages, useChatLibrary } from "@/hooks/useChatLibrary";
import { useLiveTick } from "@/lib/liveSync";
import { ASK_CHAT_ID } from "@/lib/askChatId";
import { useChatTaskSync } from "@/hooks/useChatTaskSync";
import { ATTACHMENT_ACCEPT, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, type Attachment } from "@/lib/attachments";
import { cn } from "@/lib/utils";
import { groupToolLabels } from "@/lib/toolChips";
import { micButton } from "@/lib/micButton";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useVoiceSTT, useTTS, takeSentences } from "@/hooks/useVoice";
import { answerLocally, fitMessages, localModelOn, localModelProgress, localModelReady, localModelSupported, localSystemPrompt } from "@/lib/localModel";
import { matchSystemsCommand } from "@/lib/systems";
import { triggerSystemsOnline } from "@/components/systems/SystemsOnline";
import { NotifyPrompt } from "./NotifyPrompt";
import { takeUrlParam } from "@/lib/urlParam";
import { REMINDERS_CHANGED } from "@/lib/localReminders";
import { useLocalTasks } from "@/hooks/useLocalTasks";
import { useLocalKnowledge } from "@/hooks/useLocalKnowledge";
import { useLocalNotes } from "@/hooks/useLocalNotes";
import { useLocalGoals } from "@/hooks/useLocalGoals";
import { useLocalExpenses } from "@/hooks/useLocalExpenses";
import { useLocalContacts } from "@/hooks/useLocalContacts";
import { useAgentActions, type UndoableAction } from "@/hooks/useAgentActions";
import { useAgentConfirm, classifyVoiceConfirm } from "@/hooks/useAgentConfirm";
import { classifyOpenUrl } from "@/lib/liveActions";
import { isProviderMedia, saveMedia } from "@/lib/mediaFile";
import { useAgentProfile } from "@/hooks/useAgentProfile";
import { useMode } from "@/hooks/useMode";
import { CaptureNote } from "@/components/privacy/CaptureNote";
import { VisionButton } from "./VisionButton";
import { ActionCard } from "./ActionCard";
import { ChecklistCard } from "./ChecklistCard";
import { FileCard } from "./FileCard";
import { forHistory, type SavedFile } from "@/lib/fileSave";
import { CHECKLIST_TOOLS, type Step } from "@/lib/checklist";
import { useWakeWord, isNameTrigger, stripWakeTrigger } from "@/hooks/useWakeWord";
import { useActivationConfig } from "@/hooks/useActivationConfig";
import { useMicReady } from "@/hooks/useMicReady";
import { phraseTriggers } from "@/lib/activation";
import { useCapability } from "@/components/permission/PermissionProvider";
import { isAgentKilled, AGENT_EVENT } from "@/lib/agentControl";
import { Persona3D } from "@/components/persona/Persona3D";
import { personaFor } from "@/lib/persona/personas";
import { toolLabel } from "@/lib/toolLabels";
import { toWhatsAppNumber } from "@/lib/whatsappNumber";
import { deviceSendable, sendFromDevice } from "@/lib/nativeOutreach";
import { routeToPhone } from "@/lib/handoff";

// Replies whose files should save and open on arrival (after the permission
// check); files in reopened chats only act when their buttons are clicked.
const freshFiles = new Set<string>();

export interface MessageLink {
  url: string;
  nativeUrl?: string;
  label?: string;
  action?: string;
  to?: string;
  message?: string;
  missingPhone?: boolean;
}

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  streaming?: boolean;
  toolsUsed?: string[];
  error?: string;
  media?: { kind?: string; url: string; alt?: string }[];
  checklist?: Step[];
  files?: string[];
  saved?: SavedFile[];
  links?: MessageLink[];
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(",")[1] ?? "");
    r.onerror = () => fail(r.error);
    r.readAsDataURL(file);
  });
}

interface LiveBubble {
  phase: "recording" | "transcribing" | "interim";
  level: number;
  text?: string;
}

interface HistoryEntry {
  role: "user" | "assistant";
  content: string | object[];
}

const IDLE_TAGLINES = [
  "All systems online · awaiting your command",
  "Standing by · just speak or type",
  "Ready to assist · what's next?",
  "Listening · I'm here whenever you need me",
  "Systems nominal · speak freely",
];

const SUGGESTIONS = [
  "What are my urgent tasks?",
  "Add a task: review Q2 by Friday",
  "What's today's date?",
  "Help me plan my week",
  "Search my knowledge base",
  "Draft a follow-up email",
];

const LANGUAGES = [
  { code: "", label: "Auto" },
  { code: "en-US", label: "English (US)" },
  { code: "en-GB", label: "English (UK)" },
  { code: "hi-IN", label: "हिन्दी" },
  { code: "es-ES", label: "Español" },
  { code: "fr-FR", label: "Français" },
  { code: "de-DE", label: "Deutsch" },
  { code: "pt-BR", label: "Português" },
  { code: "ja-JP", label: "日本語" },
  { code: "zh-CN", label: "中文" },
  { code: "ar-SA", label: "العربية" },
  { code: "ko-KR", label: "한국어" },
];

const INTRO_KEY = "jarvis_intro_spoken_v1";
const INTRO_LINE = "I'm JARVIS. Tell me what you need done, like sending an email or booking a meeting, and I'll plan it, do it and check every step.";

export function AssistantClient({ userName }: { userName?: string }) {
  const { data: session } = useSession();
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [lang, setLang] = useState("");
  const [showLang, setShowLang] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const [liveBubble, setLiveBubble] = useState<LiveBubble | null>(null);
  const [micOn, setMicOn] = useState(false);
  const [serviceStatus, setServiceStatus] = useState<{ ai: boolean; openai: boolean; database: boolean; serper: boolean } | null>(null);
  const [systemOnline, setSystemOnline] = useState(false);
  const [killed, setKilled] = useState(false);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);
  const [idleIdx, setIdleIdx] = useState(0);
  // How the mic behaves: "call" = hands-free, each utterance auto-sends and the
  // reply is read aloud; "dictate" = speech fills the input box for review and
  // is NOT sent until the user presses send.
  const [voiceMode, setVoiceMode] = useState<"dictate" | "call">("call");
  const { config: activation, update: updateActivation } = useActivationConfig();
  // Conversation checkpoints (inspired by Opcode rewind): save/restore snapshots
  const [checkpoints, setCheckpoints] = useState<{ id: string; label: string; messages: Message[]; history: HistoryEntry[]; timestamp: number }[]>([]);
  // Persist checkpoints to localStorage
  useEffect(() => {
    const email = session?.user?.email;
    if (!email) return;
    try {
      const saved = JSON.parse(localStorage.getItem(`jarvis_checkpoints_v1_${email}`) ?? "[]");
      if (saved.length > 0) setCheckpoints(saved);
    } catch {}
  }, [session?.user?.email]);
  useEffect(() => {
    const email = session?.user?.email;
    if (!email) return;
    localStorage.setItem(`jarvis_checkpoints_v1_${email}`, JSON.stringify(checkpoints.slice(0, 20)));
  }, [checkpoints, session?.user?.email]);
  const [showCheckpoints, setShowCheckpoints] = useState(false);
  const voiceModeRef = useRef<"dictate" | "call">("call");
  useEffect(() => { voiceModeRef.current = voiceMode; }, [voiceMode]);
  // Talk = hands-free conversation: every reply is spoken. Chat replies are read, with a play button on each.
  const talking = micOn && voiceMode === "call";
  const talkingRef = useRef(false);
  useEffect(() => { talkingRef.current = talking; }, [talking]);


  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<HistoryEntry[]>([]);
  const outreachQueueRef = useRef<string[]>([]);
  useEffect(() => {
    const next = () => {
      if (document.visibilityState !== "visible" || !outreachQueueRef.current.length) return;
      const url = outreachQueueRef.current.shift()!;
      setTimeout(() => { try { window.location.href = url; } catch {} }, 700);
    };
    document.addEventListener("visibilitychange", next);
    return () => document.removeEventListener("visibilitychange", next);
  }, []);
  const sendDirect = useCallback((messageId: string, link: MessageLink) => {
    void sendFromDevice(link).then((r) => {
      if (!r) return;
      setMessages((prev) => prev.map((m) => m.id !== messageId ? m : {
        ...m,
        content: `${m.content}\n\n${r.text}`,
        links: r.ok ? m.links?.filter((l) => l !== link) : m.links,
      }));
    });
  }, []);
  const [files, setFiles] = useState<(Attachment & { size: number })[]>([]);
  const [fileNote, setFileNote] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const library = useChatLibrary();
  const taskSync = useChatTaskSync();
  const [showChats, setShowChats] = useState(false);
  const [chatId, setChatId] = useState<string | null>(null);
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  const [projectId, setProjectId] = useState<string | null>(null);
  const project = library.projects.find((x) => x.id === projectId) ?? null;
  // Only a turn the user started marks the chat for saving, so opening an old
  // chat doesn't bump it to the top of the list.
  const dirtyRef = useRef(false);

  const addFiles = useCallback(async (list: FileList | File[] | null) => {
    if (!list) return;
    const array = Array.from(list);
    if (!array.length) return;
    setFileNote(null);
    const next = [...files];
    for (const f of array) {
      const used = next.reduce((n, a) => n + a.size, 0);
      if (next.length >= MAX_ATTACHMENTS) { setFileNote(`Up to ${MAX_ATTACHMENTS} files per message.`); break; }
      if (used + f.size > MAX_ATTACHMENT_BYTES) { setFileNote(`"${f.name}" is too large - files can total 3 MB per message.`); continue; }
      next.push({ name: f.name, mimeType: f.type || "text/plain", data: await readAsBase64(f), size: f.size });
    }
    setFiles(next);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, [files]);

  const handlePaste = useCallback(async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items || items.length === 0) return;
    const filesToUpload: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) filesToUpload.push(file);
      }
    }
    if (filesToUpload.length > 0) {
      e.preventDefault();
      await addFiles(filesToUpload);
    }
  }, [addFiles]);

  const [isDragging, setIsDragging] = useState(false);
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  }, []);
  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }, []);
  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (e.dataTransfer?.files?.length) {
      await addFiles(e.dataTransfer.files);
    }
  }, [addFiles]);

  const memoryRef = useRef<Record<string, string>>({});
  const abortRef = useRef<AbortController | null>(null);
  const isStreamingRef = useRef(false);
  const sendRef = useRef<(text?: string) => Promise<void>>(async () => {});

  // Echo suppression: suppress VAD while TTS is speaking + brief cooldown after
  const suppressRef = useRef(false);
  const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { allTasks } = useLocalTasks();
  const { docs } = useLocalKnowledge();
  const { notes } = useLocalNotes();
  const { goals } = useLocalGoals();
  const { expenses } = useLocalExpenses();
  const { contacts, addContact } = useLocalContacts();
  const applyActions = useAgentActions();
  const [undoable, setUndoable] = useState<UndoableAction[]>([]);
  const {
    pendingActions,
    pendingOpens,
    addPending,
    clearPending,
    supersedePending,
    dismissOpen,
    openLinks,
    confirmAction,
    cancelAction,
  } = useAgentConfirm();
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { active: agent } = useAgentProfile();
  const { modeId } = useMode();

  const offerUndo = useCallback((actions: UndoableAction[]) => {
    if (!actions.length) return;
    setUndoable(actions);
    if (undoTimer.current) clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setUndoable([]), 12000);
  }, []);

  // Device actions run after the reply was written; append what really happened.
  useEffect(() => {
    const onResult = (e: Event) => {
      const r = (e as CustomEvent<{ ok: boolean; applied: string }>).detail;
      if (!r?.applied) return;
      setMessages((prev) => {
        const i = prev.map((m) => m.role).lastIndexOf("assistant");
        if (i < 0) return prev;
        const next = [...prev];
        next[i] = { ...next[i], content: `${next[i].content}\n\n_${r.ok ? "Done on this device" : "Didn't work on this device"}: ${r.applied}_` };
        return next;
      });
    };
    window.addEventListener("te:device-result", onResult);
    return () => window.removeEventListener("te:device-result", onResult);
  }, []);

  const runUndo = useCallback(() => {
    undoable.forEach((a) => a.undo());
    setUndoable([]);
    if (undoTimer.current) clearTimeout(undoTimer.current);
  }, [undoable]);

  const tts = useTTS(agent);
  const ttsRef = useRef(tts);
  useEffect(() => { ttsRef.current = tts; }, [tts]);

  // Replies are text by default; one spoken line on the first visit tells people
  // JARVIS acts, not just answers. Browsers only allow speech after a gesture.
  useEffect(() => {
    if (localStorage.getItem(INTRO_KEY)) return;
    const intro = () => {
      window.removeEventListener("pointerdown", intro);
      window.removeEventListener("keydown", intro);
      localStorage.setItem(INTRO_KEY, "1");
      void ttsRef.current.speak(INTRO_LINE, undefined, true);
    };
    window.addEventListener("pointerdown", intro);
    window.addEventListener("keydown", intro);
    return () => {
      window.removeEventListener("pointerdown", intro);
      window.removeEventListener("keydown", intro);
    };
  }, []);
  const pendingRef = useRef(pendingActions);
  useEffect(() => { pendingRef.current = pendingActions; }, [pendingActions]);

  const stt = useVoiceSTT({
    lang,
    shouldSuppress: useCallback(() => suppressRef.current, []),
    onLevel: useCallback((l: number) => {
      setLiveBubble((prev) => prev?.phase === "recording" || prev?.phase === "interim"
        ? { ...prev, level: l } : prev);
    }, []),
    onSpeechStart: useCallback(() => {
      // The user talking over the assistant's voice silences it at once. The
      // barge detector only fires on sustained speech clearly louder than the
      // assistant's own echo, so its voice and room noise do not cut it off.
      tts.stop();
      suppressRef.current = false;
      setLiveBubble({ phase: "recording", level: 0 });
    }, [tts]),
    onSpeechEnd: useCallback(() => {
      setLiveBubble((prev) => prev ? { ...prev, phase: "transcribing" } : null);
    }, []),
    onInterim: useCallback((text: string) => {
      if (!text) {
        setLiveBubble(null);
        return;
      }
      setLiveBubble((prev) => ({
        phase: "interim",
        level: prev?.level ?? 0,
        text,
      }));
    }, []),
    onTranscript: useCallback((text: string) => {
      setLiveBubble(null);
      const verdict = classifyVoiceConfirm(text);
      const waiting = pendingRef.current.filter((a) => a.status === "pending");
      if (verdict && waiting.length) {
        const last = waiting[waiting.length - 1];
        if (verdict === "confirm") confirmAction(last);
        else cancelAction(last.id);
        return;
      }
      if (voiceModeRef.current === "dictate") {
        setInput((prev) => (prev ? prev.replace(/\s+$/, "") + " " : "") + text);
        return;
      }
      // Words the user actually said replace a reply still being written;
      // a noise alone never does, since only a transcript gets here.
      if (isStreamingRef.current) {
        abortRef.current?.abort();
        isStreamingRef.current = false;
        setIsStreaming(false);
      }
      sendRef.current(text);
    }, [confirmAction, cancelAction]),
  });

  // Wake word: passive listening for the agent's name. Only runs while the mic
  // is OFF, so it never fights the main recognizer for the microphone; saying
  // "JARVIS" (or the active agent's name) flips into hands-free call mode.
  const requestCapability = useCapability();
  const mic = useMicReady();
  // The icon only shows "on" when it can actually listen.
  const wakeEnabled = activation.wakeWordEnabled && mic.ready;
  const onWake = useCallback(async (trigger: string, transcript: string) => {
    if (isStreamingRef.current) return;
    setVoiceMode("call");
    // "Hey JARVIS, what's the weather" carries its command in the same breath
    // as the name — answer it instead of opening the mic and making the user
    // say it again. Only when the agent was actually named, though; a bare
    // "hey"/"ok" wake shouldn't act on whatever followed it.
    const command = isNameTrigger(trigger, agent?.name ?? "JARVIS")
      ? stripWakeTrigger(transcript, trigger)
      : "";
    if (command) { sendRef.current(command); return; }
    stt.enable();
    setMicOn(true);
  }, [stt, agent?.name]);
  useWakeWord({
    agentName: agent?.name ?? "JARVIS",
    extraTriggers: useMemo(() => phraseTriggers(activation.selectedWakeWord), [activation.selectedWakeWord]),
    sensitivity: activation.wakeWordSensitivity,
    enabled: wakeEnabled && !micOn && !tts.speaking,
    onWake,
    cooldownMs: 2000,
  });

  // Track TTS state in a ref so callbacks can see it
  useEffect(() => {
    if (tts.speaking) {
      if (cooldownTimerRef.current) clearTimeout(cooldownTimerRef.current);
      suppressRef.current = true;
    } else {
      // brief cooldown after TTS ends to let mic settle
      cooldownTimerRef.current = setTimeout(() => {
        suppressRef.current = false;
      }, 800);
    }
  }, [tts.speaking]);

  // Persistent memory: load from localStorage on session ready
  useEffect(() => {
    const email = session?.user?.email;
    if (!email) return;
    const key = `jarvis_memory_v1_${email}`;
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
      if (Object.keys(saved).length > 0) memoryRef.current = { ...saved, ...memoryRef.current };
    } catch {}
  }, [session?.user?.email]);

  // Check service status on mount; show "all systems online" banner briefly.
  // Gated on the kill switch: greeting someone with "all systems online" right
  // after they halted the agent is exactly the reassurance a kill switch must
  // never give.
  useEffect(() => {
    fetch("/api/status").then((r) => r.json()).then((d) => {
      setServiceStatus(d);
      if (d.ai && !isAgentKilled()) {
        setSystemOnline(true);
        setTimeout(() => setSystemOnline(false), 4000);
      }
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const sync = () => setKilled(isAgentKilled());
    sync();
    window.addEventListener(AGENT_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(AGENT_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  // Rotate idle taglines every 9s when nothing is happening
  useEffect(() => {
    if (!micOn || isStreaming || tts.speaking || liveBubble) return;
    const t = setInterval(() => setIdleIdx((i) => (i + 1) % IDLE_TAGLINES.length), 9000);
    return () => clearInterval(t);
  }, [micOn, isStreaming, tts.speaking, liveBubble]);

  // Proactive morning briefing (6am–10am, once per day)
  const briefingFiredRef = useRef(false);
  useEffect(() => {
    if (briefingFiredRef.current || !serviceStatus?.ai || messages.length > 0) return;
    const hour = new Date().getHours();
    if (hour < 6 || hour >= 11) return;
    const today = new Date().toDateString();
    const email = session?.user?.email ?? "anon";
    const lastBriefing = localStorage.getItem(`jarvis_briefing_${email}`);
    if (lastBriefing === today) return;
    briefingFiredRef.current = true;
    localStorage.setItem(`jarvis_briefing_${email}`, today);
    setTimeout(() => {
      if (!isStreamingRef.current) {
        sendRef.current("Morning briefing: summarise my tasks, any overdue items, goals progress, and top priorities for today. Keep it sharp.");
      }
    }, 2500);
  }, [serviceStatus, messages.length, session?.user?.email]);

  // Proactive idle check-in (JARVIS-style): after a stretch of inactivity in an
  // active conversation, offer a gentle nudge — without nagging. Resets on any
  // send; capped per session; only while the tab is visible and idle.
  const lastActivityRef = useRef(Date.now());
  const nudgeCountRef = useRef(0);
  useEffect(() => {
    const IDLE_MS = 8 * 60 * 1000;   // 8 minutes
    const id = setInterval(() => {
      if (isStreamingRef.current || tts.speaking) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (messages.length === 0 || nudgeCountRef.current >= 2) return;
      if (Date.now() - lastActivityRef.current < IDLE_MS) return;
      lastActivityRef.current = Date.now();
      nudgeCountRef.current += 1;
      const who = userName ? `, ${userName}` : "";
      setMessages((prev) => [...prev, {
        id: crypto.randomUUID(), role: "assistant",
        content: `Still here${who}. Want a quick task summary, a fresh briefing, or help with something else? Just say the word.`,
      }]);
    }, 60 * 1000);
    return () => clearInterval(id);
  }, [messages.length, tts.speaking, userName]);

  // Show a "done" tagline for 3s after each response
  const prevStreamingRef = useRef(false);
  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming && messages.length > 0) {
      const lines = ["Response delivered · ready for your next command", "Task complete · what's next?", "Done · I'm listening"];
      setDoneMsg(lines[Math.floor(Math.random() * lines.length)]);
      const t = setTimeout(() => setDoneMsg(null), 3000);
      return () => clearTimeout(t);
    }
    prevStreamingRef.current = isStreaming;
  }, [isStreaming, messages.length]);

  // Skill hand-off: the Skills page stashes a composed run and navigates here;
  // pick it up once and send it, so the automation runs through the agent loop.
  const skillRanRef = useRef(false);
  useEffect(() => {
    if (skillRanRef.current) return;
    let text: string | null = null;
    try { text = sessionStorage.getItem("te_pending_skill_run"); if (text) sessionStorage.removeItem("te_pending_skill_run"); } catch { /* noop */ }
    if (text) {
      skillRanRef.current = true;
      setTimeout(() => { if (!isStreamingRef.current) sendRef.current(text!); }, 400);
    }
  }, []);

  // Opens in text mode: the mic only starts when the user picks call or dictate
  // (or says the wake word), and the only unprompted speech is the first-visit intro.
  useEffect(() => () => stt.disable(),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  []);

  useEffect(() => { isStreamingRef.current = isStreaming; }, [isStreaming]);
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, liveBubble]);

  const sendMessage = useCallback(async (text?: string) => {
    const attached = text === undefined ? files : [];
    const msg = (text ?? input).trim() || (attached.length ? "Look at the attached file(s) and tell me what matters in them." : "");
    if (!msg || isStreamingRef.current) return;
    const verdict = classifyVoiceConfirm(msg);
    const action = pendingActions.filter((a) => a.status === "pending").at(-1);
    if (verdict && action) {
      setInput("");
      if (verdict === "confirm") await confirmAction(action);
      else cancelAction(action.id);
      return;
    }
    isStreamingRef.current = true;
    tts.stop();
    supersedePending();

    // "All systems online" / "<system> status" → run the spoken status sequence
    // instead of a normal chat turn.
    const sysCmd = matchSystemsCommand(msg);
    if (sysCmd) {
      isStreamingRef.current = false;
      triggerSystemsOnline(sysCmd);
      setInput("");
      return;
    }

    // Activity → reset the proactive idle timer and re-arm nudges.
    lastActivityRef.current = Date.now();
    nudgeCountRef.current = 0;

    dirtyRef.current = true;
    setInput("");
    setFiles([]);
    setFileNote(null);
    setApiError(null);
    setLiveBubble(null);
    if (textareaRef.current) textareaRef.current.style.height = "auto";

    const userMsg: Message = { id: crypto.randomUUID(), role: "user", content: msg, files: attached.map((a) => a.name) };
    const assistantId = crypto.randomUUID();
    setMessages((prev) => [...prev, userMsg, {
      id: assistantId, role: "assistant", content: "", streaming: true, toolsUsed: [],
    }]);
    setIsStreaming(true);

    const controller = new AbortController();
      let voiced = false;
      let wasHidden = document.visibilityState === "hidden";
      const onStreamVis = () => {
        if (document.visibilityState === "hidden") wasHidden = true;
      };
      document.addEventListener("visibilitychange", onStreamVis);
      abortRef.current = controller;
      isStreamingRef.current = true;

    try {
      const readyDocs = docs.filter((d) => d.processing_status === "ready")
        .map((d) => ({ id: d.id, title: d.title, content: d.content, chunk_count: d.chunk_count }));

      // An unfinished checklist travels with the next message, so "continue" or a
      // confirmed send resumes it instead of starting over.
      const prior = [...messagesRef.current].reverse().find((m) => m.role === "assistant" && m.checklist?.length)?.checklist;
      const openChecklist = prior?.some((s) => s.status !== "done") ? prior : undefined;

      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: msg,
          attachments: [...attached, ...(project?.files ?? [])].map(({ name, mimeType, data }) => ({ name, mimeType, data })),
          projectInstructions: project?.instructions || undefined,
          checklist: openChecklist,
          history: historyRef.current,
          memory: memoryRef.current,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          confirmActions: confirmActionsOn(),
          userName: userName ?? session?.user?.name?.split(" ")[0],
          email: session?.user?.email ?? undefined,
          tasks: allTasks,
          docs: readyDocs,
          goals,
          notes: notes.map((n) => ({ id: n.id, title: n.title, content: n.content })),
          expenses: expenses.map((e) => ({ id: e.id, amount: e.amount, category: e.category, gst_rate: e.gst_rate, spent_on: e.spent_on })),
          contacts: contacts.map((c) => ({ id: c.id, name: c.name, phone: c.phone, email: c.email, relationship: c.relationship, notes: c.notes })),
          accessToken: (session as any)?.accessToken ?? undefined,
          location: typeof window !== "undefined" && (window as any).__teLocation
            ? (window as any).__teLocation
            : undefined,
          deviceInfo: typeof window !== "undefined" ? (window as any).__teDevice : undefined,
          agentName: agent?.name,
          agentId: agent?.id,
          agentPersona: agent?.personality,
          mode: modeId,
          voice: talkingRef.current,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        let errMsg = `HTTP ${res.status}`;
        try { const j = await res.json(); errMsg = j.error ?? errMsg; } catch {}
        throw new Error(errMsg);
      }
      if (!res.body) throw new Error("No response body");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let fullText = "";
      // In Talk, each sentence is spoken as soon as it has streamed in.
      voiced = talkingRef.current && tts.begin(undefined, true);
      let unspoken = "";
      let streamed = false;
      const toolsUsed: string[] = [];
      let remindersChanged = false;
      let eventType = "";

      while (true) {
        const { done, value } = await reader.read();
        if (controller.signal.aborted) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (line.startsWith("event: ")) { eventType = line.slice(7).trim(); continue; }
          if (line.startsWith("data: ")) {
            try {
              const parsed = JSON.parse(line.slice(6));
              if (eventType === "text" && parsed.text !== undefined) {
                fullText += parsed.text;
                streamed = true;
                if (voiced) {
                  const { sentences, rest } = takeSentences(unspoken + parsed.text);
                  sentences.forEach(tts.add);
                  unspoken = rest;
                }
                setMessages((prev) => prev.map((m) =>
                  m.id === assistantId ? { ...m, content: fullText, toolsUsed } : m
                ));
              } else if (eventType === "tool" && parsed.name && !CHECKLIST_TOOLS.has(parsed.name)) {
                if (parsed.name === "manage_reminders") remindersChanged = true;
                toolsUsed.push(toolLabel(parsed.name, parsed.input));
                setMessages((prev) => prev.map((m) =>
                  m.id === assistantId ? { ...m, toolsUsed: [...toolsUsed] } : m
                ));
              } else if (eventType === "checklist" && Array.isArray(parsed.steps)) {
                setMessages((prev) => prev.map((m) =>
                  m.id === assistantId ? { ...m, checklist: parsed.steps } : m
                ));
              } else if (eventType === "confirm" && parsed.tool) {
                addPending({
                  id: parsed.id, tool: parsed.tool, args: parsed.args,
                  summary: parsed.summary, status: "pending",
                  url: parsed.url, openLabel: parsed.openLabel, clientAction: parsed.clientAction,
                });
              } else if (eventType === "error") {
                const errMsg = parsed.message ?? "Unknown error";
                // No cloud provider could answer: the model on this device does.
                if (parsed.code === "no_provider" && !fullText.trim() && localModelOn() && localModelSupported()) {
                  const show = (content: string) => setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, content } : m)));
                  const waiting = () => show(`_No cloud AI is available right now, so I'm answering on this device. Getting the on-device model ready (${Math.round(localModelProgress() * 100)}%; the first time is a download of about 2 GB)…_`);
                  const tick = localModelReady() ? undefined : setInterval(waiting, 700);
                  if (tick) waiting();
                  let text = "";
                  const turns = [...historyRef.current.map((h) => ({ role: h.role === "assistant" ? "assistant" as const : "user" as const, content: typeof h.content === "string" ? h.content : "" })).filter((h) => h.content), { role: "user" as const, content: msg }];
                  const answered = await answerLocally(
                    fitMessages(localSystemPrompt(agent?.name ?? "JARVIS", userName ?? session?.user?.name?.split(" ")[0]), turns),
                    (delta) => { clearInterval(tick); text += delta; show(text); },
                    controller.signal,
                  );
                  clearInterval(tick);
                  if (answered) {
                    fullText = `${text.trim()}\n\n_Answered on this device because no cloud AI was available, so nothing was sent, opened or searched._`;
                    if (voiced) { tts.add(text); tts.end(); }
                    historyRef.current = [...historyRef.current, { role: "user", content: msg }, { role: "assistant", content: text.trim() }];
                    setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, content: fullText, streaming: false } : m)));
                    return;
                  }
                }
                if (voiced) tts.end();
                setMessages((prev) => prev.map((m) => {
                  if (m.id !== assistantId) return m;
                  if (m.content.trim()) return { ...m, streaming: false };
                  return { ...m, content: "", error: errMsg, streaming: false };
                }));
                return;
              } else if (eventType === "done") {
                if (parsed.memory) {
                  memoryRef.current = parsed.memory;
                  // Persist memory to localStorage keyed by user email
                  const email = session?.user?.email;
                  if (email) {
                    localStorage.setItem(`jarvis_memory_v1_${email}`, JSON.stringify(parsed.memory));
                  }
                }
                const routed = await routeToPhone(parsed.sideEffects);
                parsed.sideEffects = routed.effects;
                if (routed.note) {
                  fullText = `${fullText.trim()}\n\n${routed.note}`;
                  setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, content: fullText } : m)));
                }
                const links: MessageLink[] = (parsed.sideEffects ?? [])
                  .filter((fx: any) => fx.type === "open_url" && fx.data?.url)
                  .map((fx: any) => ({
                    url: String(fx.data.url),
                    nativeUrl: fx.data.nativeUrl ? String(fx.data.nativeUrl) : undefined,
                    label: fx.data.label ? String(fx.data.label) : undefined,
                    action: fx.data.action ? String(fx.data.action) : undefined,
                    to: fx.data.to ? String(fx.data.to) : undefined,
                    message: fx.data.message ? String(fx.data.message) : undefined,
                    missingPhone: Boolean(fx.data.missingPhone),
                  }));

                // Outreach deep links (WhatsApp, dialer, SMS) with a number open straight
                // away. Several recipients open one after another: the next one opens
                // when the user comes back from the app (see the visibility effect).
                // In the Android app SMS and calls leave from the phone itself; the
                // outcome is added to the reply rather than opening Messages or the dialer.
                links.filter((l) => !l.missingPhone && deviceSendable(l)).forEach((l) => sendDirect(assistantId, l));
                const outreach = links
                  .filter((l) => (l.action === "whatsapp" || l.action === "call" || l.action === "sms") && !l.missingPhone && !deviceSendable(l))
                  .map((l) => l.nativeUrl || l.url)
                  .filter((u) => /\d{7,15}/.test(u) && /^(whatsapp|tel|sms):/i.test(u));
                if (outreach.length) {
                  outreachQueueRef.current = outreach.slice(1);
                  try { window.location.href = outreach[0]; } catch {}
                }

                let effectiveContent = fullText;
                if (!effectiveContent.trim() || effectiveContent.trim() === "...") {
                  if (links.length) {
                    effectiveContent = `I've prepared ${links.map((l) => l.label || "the action").join(", ")}. Tap below to proceed:`;
                  }
                  fullText = effectiveContent;
                }

                historyRef.current = [
                  ...historyRef.current,
                  { role: "user", content: msg },
                  { role: "assistant", content: effectiveContent },
                ];
                applyActions(parsed.sideEffects).then(offerUndo);
                // The phone app reschedules its reminder notifications.
                if (remindersChanged) window.dispatchEvent(new Event(REMINDERS_CHANGED));
                openLinks(parsed.sideEffects);
                const media = (parsed.sideEffects ?? [])
                  .filter((fx: { type?: string; data?: { url?: string } }) => fx.type === "media" && fx.data?.url)
                  .map((fx: { data: { kind?: string; url: string; alt?: string } }) => fx.data);
                const saved = (parsed.sideEffects ?? [])
                  .filter((fx: { type?: string }) => fx.type === "file")
                  .map((fx: { data: SavedFile }) => fx.data);
                if (saved.length) {
                  saved.forEach((_: SavedFile, i: number) => freshFiles.add(`${assistantId}:${i}`));
                  setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, saved } : m)));
                }
                if (media.length) {
                  setMessages((prev) => prev.map((m) => {
                    if (m.id !== assistantId) return m;
                    // Photos from the person's library show only as thumbnails, not as links in the text.
                    const missing = media.map((x: { url: string }) => x.url).filter((u: string) => !m.content.includes(u) && !u.startsWith("/api/photos/"));
                    return { ...m, media, content: missing.length ? `${m.content}\n\n${missing.join("\n")}` : m.content };
                  }));
                }
                if (links.length || effectiveContent !== fullText) {
                  setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, content: effectiveContent, links } : m)));
                }
                if (voiced) {
                  tts.add(streamed ? unspoken : effectiveContent);
                  unspoken = "";
                  tts.end();
                }
              }
            } catch { /* non-JSON */ }
            eventType = "";
          }
        }
      }

      if (voiced) tts.end();
      setMessages((prev) => prev.map((m) =>
        m.id === assistantId ? { ...m, streaming: false } : m
      ));
    } catch (err: any) {
      if (err?.name === "AbortError") return;
      if (voiced) tts.end();
      const rawErr = err?.message ?? "Unknown error";
      const bgDrop = wasHidden || /load failed|failed to fetch|network|connection|body stream/i.test(rawErr);
      const errMsg = bgDrop
        ? "Connection paused while the app was in the background. Tap Retry or send \"continue\" to pick up."
        : rawErr;
      setApiError(errMsg);
      setMessages((prev) => prev.map((m) =>
        m.id === assistantId ? { ...m, content: m.content || "", error: errMsg, streaming: false } : m
      ));
    } finally {
      document.removeEventListener("visibilitychange", onStreamVis);
      if (abortRef.current === controller) {
        isStreamingRef.current = false;
        setIsStreaming(false);
      }
    }
  }, [input, files, project, session, userName, allTasks, docs, applyActions, tts, addPending, openLinks, offerUndo, supersedePending, pendingActions, confirmAction, cancelAction, notes, goals, expenses, contacts, modeId, agent, sendDirect]);

  useEffect(() => { sendRef.current = sendMessage; }, [sendMessage]);

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  }

  // Save a checkpoint before clearing or at any point
  const messagesRef = useRef<Message[]>([]);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  const saveCheckpoint = useCallback((label?: string) => {
    const cp = {
      id: crypto.randomUUID(),
      label: label || `Snapshot ${new Date().toLocaleTimeString()}`,
      messages: [...messagesRef.current],
      history: [...historyRef.current],
      timestamp: Date.now(),
    };
    setCheckpoints((prev) => [cp, ...prev].slice(0, 20)); // keep last 20
  }, []);

  const restoreCheckpoint = useCallback((cpId: string) => {
    const cp = checkpoints.find((c) => c.id === cpId);
    if (!cp) return;
    saveCheckpoint("Before rewind"); // auto-save before restoring
    abortRef.current?.abort();
    isStreamingRef.current = false;
    setIsStreaming(false);
    clearPending();
    tts.stop();
    setMessages(cp.messages);
    historyRef.current = cp.history;
    setShowCheckpoints(false);
  }, [checkpoints, saveCheckpoint, clearPending, tts]);

  // Leave the current thread. What JARVIS remembers about the user stays.
  function resetThread() {
    taskSync.flush();
    if (isStreaming) abortRef.current?.abort();
    tts.stop();
    isStreamingRef.current = false;
    setMessages([]);
    setLiveBubble(null);
    setApiError(null);
    historyRef.current = [];
    clearPending();
    setIsStreaming(false);
    setChatId(null);
    dirtyRef.current = false;
  }

  function handleClear() {
    if (messages.length > 0) saveCheckpoint("Before clear");
    resetThread();
    memoryRef.current = {};
  }

  // Each finished turn saves the chat; the first one gives it an id and a title.
  useEffect(() => {
    if (isStreaming || !dirtyRef.current || !messages.length || messages.some((m) => m.streaming)) return;
    dirtyRef.current = false;
    const id = chatId ?? crypto.randomUUID();
    if (!chatId) setChatId(id);
    const first = messages.find((m) => m.role === "user")?.content ?? "New chat";
    void library.saveChat({
      id,
      title: first.replace(/\s+/g, " ").slice(0, 60),
      project_id: projectId,
      updated_at: new Date().toISOString(),
      messages: messages.map((m) => (m.saved ? { ...m, saved: forHistory(m.saved) } : m)),
      history: historyRef.current,
    }).then(() => taskSync.schedule(id));
  }, [isStreaming, messages, chatId, projectId, library, taskSync]);

  // fromLink: opened from a task's link on page load; skipped if the user has
  // already started talking, so their turn is never thrown away.
  async function openChat(id: string, fromLink = false) {
    const chat = await library.openChat<Message, HistoryEntry>(id);
    if (!chat || (fromLink && (messagesRef.current.length || isStreamingRef.current))) return;
    resetThread();
    setMessages(settleMessages(chat.messages));
    historyRef.current = chat.history;
    setChatId(chat.id);
    setProjectId(chat.project_id);
    setShowChats(false);
  }

  // Questions the server adds to the "JARVIS needs you" chat appear in it
  // while it is open, between turns.
  const liveTick = useLiveTick();
  useEffect(() => {
    if (!liveTick || chatId !== ASK_CHAT_ID || isStreamingRef.current) return;
    void library.openChat<Message, HistoryEntry>(ASK_CHAT_ID).then((chat) => {
      // The person may have switched chats or started a turn while this was read.
      if (!chat || isStreamingRef.current || chatIdRef.current !== ASK_CHAT_ID) return;
      const have = new Set(messagesRef.current.map((m) => m.id));
      const added = chat.messages.filter((m) => !have.has(m.id));
      if (!added.length) return;
      setMessages((prev) => [...prev, ...settleMessages(added)]);
      historyRef.current = [...historyRef.current, ...added.map((m) => ({ role: m.role, content: m.content }))];
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveTick]);

  // A task in the tracker links back here with ?chat=<id>; a phone
  // notification (the morning briefing) with ?ask=<message>.
  const linkedChat = useRef(false);
  useEffect(() => {
    if (!library.ready || linkedChat.current) return;
    linkedChat.current = true;
    const id = takeUrlParam("chat");
    if (id) void openChat(id, true);
    const ask = takeUrlParam("ask");
    if (ask) void sendMessage(ask);
    // "Hey JARVIS" heard with the app closed (phone service or laptop helper).
    if (takeUrlParam("talk")) void toggleTalk();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library.ready]);

  function newChat(inProject: string | null) {
    resetThread();
    setProjectId(inProject);
    setShowChats(false);
  }

  // Vision (E.D.I.T.H.): a captured screen/camera frame was analyzed — record
  // it in the conversation as a Q&A turn so it reads naturally in the thread.
  const handleVisionResult = useCallback((q: string, _image: string, answer: string) => {
    setInput("");
    setMessages((prev) => [
      ...prev,
      { id: crypto.randomUUID(), role: "user", content: `👁️ ${q}` },
      { id: crypto.randomUUID(), role: "assistant", content: answer },
    ]);
  }, []);

  // Instant interrupt (JARVIS-style): stop the in-flight response + any speech
  // immediately, WITHOUT wiping the conversation. Wired to Escape and the stop
  // control so the user can cut the assistant off mid-answer.
  const interrupt = useCallback(() => {
    if (isStreamingRef.current) abortRef.current?.abort();
    tts.stop();
    setIsStreaming(false);
    setLiveBubble(null);
  }, [tts]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && (isStreamingRef.current || tts.speaking)) {
        e.preventDefault();
        interrupt();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [interrupt, tts.speaking]);

  // Dictation: mic on in "dictate" mode — speech fills the composer, no auto-send.
  async function toggleDictate() {
    if (micOn) { stt.disable(); setMicOn(false); setLiveBubble(null); }
    else {
      if (!(await requestCapability("microphone"))) return;
      mic.markGranted(); setVoiceMode("dictate"); stt.enable(); setMicOn(true);
    }
  }

  async function toggleTalk() {
    if (talking) { stt.disable(); setMicOn(false); setLiveBubble(null); tts.stop(); return; }
    if (micOn) { stt.disable(); setMicOn(false); }
    if (!(await requestCapability("microphone"))) return;
    mic.markGranted(); setVoiceMode("call"); stt.enable(); setMicOn(true);
  }

  const speakReply = useCallback((text: string) => {
    if (tts.speaking) tts.stop();
    else void tts.speak(text, undefined, true);
  }, [tts]);

  const isEmpty = messages.length === 0 && !liveBubble;
  // The active agent's 3D persona — shown in the top bar and empty-state hero,
  // and animated while the agent is speaking.
  const persona = personaFor(agent?.name);

  return (
    <div className="relative flex-1 flex flex-col min-h-0 overflow-hidden">
      {showChats && (
        <>
          <div className="absolute inset-0 z-30 bg-black/40" onClick={() => setShowChats(false)} />
          <ChatsPanel
            chats={library.chats}
            projects={library.projects}
            activeChatId={chatId}
            activeProjectId={projectId}
            onOpen={(id) => void openChat(id)}
            onNew={newChat}
            onRename={(id, title) => void library.renameChat(id, title)}
            onDelete={(id) => { void library.deleteChat(id); if (id === chatId) newChat(projectId); }}
            onSaveProject={(proj) => void library.saveProject(proj)}
            onDeleteProject={(id) => { void library.deleteProject(id); if (id === projectId) setProjectId(null); }}
            onClose={() => setShowChats(false)}
          />
        </>
      )}
      {/* Top bar */}
      <div className="flex-none flex items-center justify-between px-4 sm:px-8 py-2 border-b border-border-default bg-background-surface">
        <div className="flex items-center gap-2 min-w-0">
          <button type="button" onClick={() => setShowChats(true)} title="Chats & projects" aria-label="Chats and projects"
            className="flex-none p-1.5 -ml-1.5 rounded-input text-text-muted hover:text-text-primary transition-colors">
            <PanelLeft size={16} />
          </button>
          {project && (
            <span className="hidden sm:inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-badge bg-accent-blue/10 border border-accent-blue/20 text-accent-blue max-w-[160px]">
              <Folder size={10} className="flex-none" /> <span className="truncate">{project.name}</span>
            </span>
          )}
          <div className="w-9 h-9 flex-none -my-1"><Persona3D color={persona.color} speaking={tts.speaking} className="w-full h-full" /></div>
          <span className={cn("w-1.5 h-1.5 rounded-full",
            tts.speaking ? "bg-accent-violet animate-pulse"
            : suppressRef.current ? "bg-warning animate-pulse"
            : liveBubble?.phase === "recording" || liveBubble?.phase === "interim" ? "bg-accent-blue animate-pulse"
            : micOn && !isStreaming ? "bg-success animate-pulse"
            : isStreaming ? "bg-accent-violet animate-pulse"
            : "bg-text-muted"
          )} />
          <span className={cn("text-[11px] tracking-wide truncate transition-colors duration-300",
            killed ? "text-warning"
            : systemOnline ? "text-text-secondary"
            : doneMsg ? "text-accent-blue"
            : tts.speaking ? "text-accent-violet"
            : isStreaming ? "text-accent-violet"
            : liveBubble ? "text-accent-blue"
            : "text-text-muted"
          )}>
            {killed ? "Agent stopped · turn it back on in Settings"
              : systemOnline ? "Online"
              : stt.recognitionIssue === "server" ? "I heard you, but transcription failed - say it once more"
              : stt.recognitionIssue ? "Browser speech recognition stalled - keep talking, I'll transcribe it here"
              : tts.speaking ? "Speaking · hold on…"
              : doneMsg ?? (
                isStreaming ? "Processing · composing response…"
                : liveBubble?.phase === "transcribing" ? "Got it · thinking…"
                : liveBubble?.phase === "interim" ? "Listening…"
                : liveBubble?.phase === "recording" ? "I hear you…"
                : micOn ? IDLE_TAGLINES[idleIdx]
                : "Mic off · type to interact"
              )}
          </span>
          {apiError?.includes("GEMINI_API_KEY") && (
            <span className="text-[10px] font-mono text-accent-red ml-2">· Add GEMINI_API_KEY in Vercel</span>
          )}
        </div>
        <div className="flex items-center gap-1 relative">
          {(showLang || showCheckpoints) && (
            <div className="fixed inset-0 z-40" onClick={() => { setShowLang(false); setShowCheckpoints(false); }} />
          )}
          <button onClick={() => setShowLang((v) => !v)} aria-label="Select language" aria-expanded={showLang}
            className={cn("p-1.5 rounded-input transition-colors", showLang ? "text-accent-blue" : "text-text-muted hover:text-text-secondary")}>
            <Globe size={12} aria-hidden="true" />
          </button>
          <button onClick={() => { saveCheckpoint(); }} title="Save checkpoint"
            className="p-1.5 rounded-input text-text-muted hover:text-text-secondary transition-colors">
            <Bookmark size={13} aria-hidden="true" />
          </button>
          {checkpoints.length > 0 && (
            <button onClick={() => setShowCheckpoints((v) => !v)} title="Conversation history & rewind"
              className={cn("p-1.5 rounded-input transition-colors", showCheckpoints ? "text-accent-blue" : "text-text-muted hover:text-text-secondary")}>
              <History size={13} aria-hidden="true" />
            </button>
          )}
          {showCheckpoints && (
            <div className="absolute top-8 right-16 bg-background-elevated border border-border-default rounded-card shadow-xl z-50 w-72 py-2 max-h-80 overflow-y-auto">
              <div className="px-3 pb-2 border-b border-border-default">
                <span className="text-[10px] font-mono uppercase tracking-wider text-text-muted">Checkpoints · Rewind</span>
              </div>
              {checkpoints.map((cp) => (
                <button key={cp.id} onClick={() => restoreCheckpoint(cp.id)}
                  className="w-full text-left px-3 py-2 hover:bg-background-surface transition-colors flex items-center gap-2">
                  <GitBranch size={12} className="text-accent-blue flex-none" />
                  <div className="min-w-0 flex-1">
                    <span className="text-xs text-text-primary block truncate">{cp.label}</span>
                    <span className="text-[10px] text-text-muted font-mono">{cp.messages.length} messages · {new Date(cp.timestamp).toLocaleTimeString()}</span>
                  </div>
                </button>
              ))}
              {checkpoints.length === 0 && (
                <p className="text-xs text-text-muted px-3 py-4 text-center">No checkpoints yet. Click the bookmark icon to save one.</p>
              )}
            </div>
          )}
          {showLang && (
            <div className="absolute top-8 right-8 bg-background-elevated border border-border-default rounded-card shadow-xl z-50 min-w-[180px] py-1 max-h-60 overflow-y-auto">
              {LANGUAGES.map((l) => (
                <button key={l.code} onClick={() => { setLang(l.code); setShowLang(false); }}
                  className={cn("w-full text-left px-3 py-1.5 text-xs transition-colors",
                    lang === l.code ? "text-accent-blue bg-accent-blue/10" : "text-text-secondary hover:text-text-primary hover:bg-background-surface")}>
                  {l.label}
                </button>
              ))}
            </div>
          )}
          {messages.length > 0 && (
            <button onClick={handleClear} title="Clear conversation" aria-label="Clear conversation"
              className="p-1.5 rounded-input text-text-muted hover:text-text-secondary transition-colors">
              <RotateCcw size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Setup required banner */}
      {serviceStatus && !serviceStatus.ai && (
        <div className="flex-none px-4 sm:px-8 py-3 bg-warning/5 border-b border-warning/20">
          <div className="flex items-start gap-3">
            <AlertCircle size={14} className="text-warning flex-none mt-0.5" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-warning">The assistant isn&apos;t switched on yet</p>
              <p className="text-xs text-text-muted mt-0.5">No AI provider is set up on this site, so The Third Eye can&apos;t answer. The site owner needs to add one.</p>
            </div>
            <a href="/settings" className="flex-none text-text-muted hover:text-text-secondary transition-colors p-0.5 rounded">
              <Settings size={13} />
            </a>
          </div>
        </div>
      )}

      {/* Error banner */}
      {apiError && !apiError.includes("GEMINI_API_KEY") && (
        <div className="flex-none flex items-center gap-2 px-4 sm:px-8 py-2 bg-accent-red/10 border-b border-accent-red/20">
          <AlertCircle size={12} className="text-accent-red flex-none" />
          <span className="text-xs text-accent-red">{apiError}</span>
        </div>
      )}

      {/* Conversation */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 space-y-5" role="log" aria-label="Conversation" aria-live={isStreaming ? "off" : "polite"} aria-relevant="additions">
        {isEmpty && (
          <EmptyState userName={userName} supported={stt.supported} onSuggest={sendMessage} persona={persona} speaking={tts.speaking}>
            <RecentChats chats={library.chats} onOpen={(id) => void openChat(id)} onShowAll={() => setShowChats(true)} />
          </EmptyState>
        )}

        {messages.map((msg) => (
          <MessageBubble key={msg.id} message={msg} session={session} onAddContact={addContact} onSendDirect={sendDirect} onSpeak={speakReply} />
        ))}

        {pendingActions.map((a) => (
          <ActionCard key={a.id} action={a} onConfirm={() => confirmAction(a)} onCancel={() => cancelAction(a.id)} />
        ))}

        {/* Live voice bubble — waveform or interim text */}
        {liveBubble && (
          <div className="flex items-start gap-3 animate-slide-in flex-row-reverse">
            <UserAvatar session={session} />
            <div className="max-w-[85%] sm:max-w-[75%] items-end flex flex-col">
              <div className="rounded-card px-4 py-3 bg-accent-blue/10 border border-accent-blue/20">
                {liveBubble.phase === "interim" && liveBubble.text ? (
                  <span className="text-sm text-text-primary italic">{liveBubble.text}</span>
                ) : liveBubble.phase === "recording" ? (
                  <VoiceWaveform level={liveBubble.level} />
                ) : (
                  <div className="flex items-center gap-2 text-text-muted text-sm">
                    <span className="w-1.5 h-1.5 rounded-full bg-accent-blue animate-pulse" />
                    Recognising…
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Listening indicator between turns */}
        {micOn && !isStreaming && !tts.speaking && !liveBubble && messages.length > 0 && (
          <div className="flex items-center gap-2 justify-center py-2">
            <span className="w-1 h-1 rounded-full bg-success animate-pulse" />
            <span className="text-[11px] font-mono text-text-muted">listening</span>
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      <div className="flex-none px-4 sm:px-8 pt-3 empty:hidden"><NotifyPrompt /></div>
      {/* Composer — integrated control: mode chip · reply selector · mic · send */}
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={cn(
          "flex-none px-4 sm:px-8 py-4 border-t border-border-default bg-background-base transition-colors",
          isDragging && "bg-accent-blue/10 border-accent-blue/50 ring-2 ring-accent-blue/30"
        )}
      >
        {pendingOpens.length > 0 && (
          <div className="flex items-center flex-wrap gap-2 mb-2 px-3 py-2 rounded-input bg-success/10 border border-success/25 animate-fade-in">
            <span className="text-xs text-text-secondary flex-none">Tap to open:</span>
            {pendingOpens.map((o) => (
              <a key={o.url} href={o.url} {...(classifyOpenUrl(o.url) === "web" ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                onClick={() => dismissOpen(o.url)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-success border border-success/30 rounded-input px-2.5 py-1 hover:bg-success/15 transition-colors">
                <Globe size={12} /> {o.label}
              </a>
            ))}
          </div>
        )}
        {undoable.length > 0 && (
          <div className="flex items-center justify-between gap-3 mb-2 px-3 py-2 rounded-input bg-accent-blue/10 border border-accent-blue/25 animate-fade-in">
            <span className="text-xs text-text-secondary">
              {agent.name} added {undoable.map((u) => u.label).join(", ")}.
            </span>
            <button onClick={runUndo}
              className="flex items-center gap-1.5 text-xs font-medium text-accent-blue hover:underline flex-none">
              <RotateCcw size={12} /> Undo
            </button>
          </div>
        )}
        {(files.length > 0 || fileNote) && (
          <div className="flex flex-wrap items-center gap-1.5 mb-2">
            {files.map((f, i) => (
              <span key={i} className="inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded-badge bg-background-surface border border-border-default text-text-secondary">
                {f.mimeType.startsWith("image/") ? (
                  <img src={`data:${f.mimeType};base64,${f.data}`} alt="" className="w-4 h-4 rounded object-cover flex-none" />
                ) : (
                  <FileText size={11} />
                )}
                <span className="max-w-[180px] truncate">{f.name}</span>
                <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))}
                  className="text-text-muted hover:text-text-primary"><X size={11} /></button>
              </span>
            ))}
            {fileNote && <span className="text-xs text-warning">{fileNote}</span>}
          </div>
        )}
        {/* A click anywhere on the bar that isn't a control lands in the text box. */}
        <div onMouseDown={(e) => {
            if ((e.target as HTMLElement).closest("button, a, input, textarea, [role=group]")) return;
            e.preventDefault();
            textareaRef.current?.focus();
          }}
          className="bg-background-surface border border-border-default rounded-card p-2 sm:px-3 sm:py-2.5 cursor-text focus-within:border-border-hover transition-colors flex flex-col sm:flex-row sm:items-end gap-2">
          
          {/* Top row on mobile, inline on desktop: Textarea takes full width */}
          <div className="flex-1 w-full min-w-0 order-1 sm:order-2">
            <textarea
              data-no-dictate
              ref={textareaRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={micOn ? "Or type here…" : "Ask The Third Eye…"}
              aria-label="Message input"
              rows={1}
              disabled={isStreaming}
              className="w-full min-h-[2.25rem] py-1.5 px-1 bg-transparent text-text-primary placeholder:text-text-muted text-base sm:text-sm resize-none outline-none max-h-32 leading-relaxed disabled:opacity-60"
              style={{ height: "auto" }}
              onInput={(e) => {
                const t = e.currentTarget;
                t.style.height = "auto";
                t.style.height = `${Math.min(t.scrollHeight, 128)}px`;
              }}
            />
          </div>

          {/* Action toolbar: on mobile sits below input; on sm+ sits inline */}
          <div className="flex items-center justify-between w-full sm:w-auto gap-1.5 order-2 sm:order-1 sm:self-center">
            {/* Left toolbar: Attach & Mode */}
            <div className="flex items-center gap-1">
              <input ref={fileInputRef} type="file" multiple accept={ATTACHMENT_ACCEPT} className="hidden"
                onChange={(e) => void addFiles(e.target.files)} />
              <button type="button" onClick={() => fileInputRef.current?.click()} title="Attach files - images, PDFs, code, text" aria-label="Attach files"
                className="flex-none p-1.5 rounded-input text-text-muted hover:text-text-secondary transition-colors">
                <Paperclip size={15} />
              </button>

            </div>

            {/* Right actions: tools + send button */}
            <div className="flex items-center gap-1 sm:order-3">
              {stt.supported && !talking && (() => {
                const m = micButton(micOn, voiceMode);
                return (
                  <button onClick={toggleDictate} title={m.title} aria-pressed={m.live}
                    className={cn("flex-none p-1.5 rounded-input transition-colors",
                      m.tone === "dictate" ? "text-accent-blue bg-accent-blue/10" : "text-text-muted hover:text-text-secondary")}>
                    {m.live ? <Mic size={15} /> : <MicOff size={15} />}
                  </button>
                );
              })()}
              {stt.supported && (
                <button type="button" onClick={() => void toggleTalk()} aria-pressed={talking}
                  title={talking ? "End the conversation" : "Talk - a hands-free spoken conversation"}
                  className={cn("flex-none flex items-center gap-1 px-2 py-1.5 rounded-input text-xs font-medium transition-colors",
                    talking ? "text-success bg-success/15 animate-pulse" : "text-text-secondary hover:text-text-primary border border-border-default")}>
                  {talking ? <PhoneOff size={14} /> : <Phone size={14} />}
                  <span>{talking ? "End" : "Talk"}</span>
                </button>
              )}
              <VisionButton question={input} disabled={isStreaming} onResult={handleVisionResult} />
              {(isStreaming || tts.speaking) ? (
                <button onClick={interrupt} title="Stop (Esc)"
                  className="flex-none flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-input text-accent-red hover:bg-accent-red/10 transition-colors shrink-0">
                  <X size={15} /><span className="text-[11px] font-mono">Esc</span>
                </button>
              ) : (
                <button onClick={() => sendMessage()} disabled={(!input.trim() && !files.length) || isStreaming} aria-label="Send message"
                  className={cn("flex-none p-1.5 rounded-input transition-colors shrink-0 min-w-[32px] min-h-[32px] flex items-center justify-center",
                    input.trim() && !isStreaming ? "text-accent-blue hover:bg-accent-blue/10" : "text-text-muted cursor-not-allowed")}>
                  <Send size={15} />
                </button>
              )}
            </div>
          </div>
        </div>
        <p className={cn("text-[11px] mt-2 text-center", stt.permissionDenied ? "text-accent-red" : "text-text-muted",
          !stt.permissionDenied && !micOn && "hidden sm:block")}>
          {stt.permissionDenied
            ? "Microphone blocked for this site - click the padlock/site-info icon in your browser's address bar, allow Microphone, then reload."
            : micOn && voiceMode === "dictate" ? "Dictation on · your speech fills the box · edit, then Enter to send"
            : talking ? "Talking · just speak, replies are spoken aloud · tap End to stop"
            : "Enter to send · Shift+Enter for new line · Talk for a spoken conversation"}
        </p>
        <CaptureNote id="chat-files" className="mt-1 text-center">
          Attachments, camera frames and voice are sent to an AI provider to answer; files, images and audio aren&apos;t kept, the chat is.
        </CaptureNote>
      </div>
    </div>
  );
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function VoiceWaveform({ level }: { level: number }) {
  const bars = [0.5, 0.8, 1.0, 0.9, 0.6, 0.4, 0.7];
  return (
    <div className="flex items-center gap-1 h-6">
      {bars.map((mult, i) => {
        const h = Math.max(4, Math.round(level * mult * 0.22));
        return (
          <span key={i} className="w-1 rounded-full bg-accent-blue transition-all duration-75"
            style={{ height: `${h}px` }} />
        );
      })}
    </div>
  );
}

function EmptyState({ userName, supported, onSuggest, persona, speaking, children }: { userName?: string; supported: boolean; onSuggest: (t: string) => void; persona: { name: string; color: string }; speaking: boolean; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center h-full min-h-[50vh] gap-8 animate-fade-in">
      <div className="text-center">
        <div className="hud-core w-36 h-36 mx-auto mb-6" style={{ color: persona.color }}>
          <span /><span /><span />
          <Persona3D color={persona.color} speaking={speaking} className="relative w-full h-full" />
        </div>
        <p className="text-text-primary font-display font-light text-2xl tracking-tight mb-1.5">
          {userName ? `Good to see you, ${userName}.` : "Ready when you are."}
        </p>
        <p className="text-text-muted text-[13px]">
          {supported ? "Speak, or choose a starting point." : "Type below to begin."}
        </p>
      </div>
      {children}
      <div className="grid grid-cols-2 gap-1.5 w-full max-w-lg">
        {SUGGESTIONS.map((s) => (
          <button key={s} onClick={() => onSuggest(s)}
            className="text-left px-3 py-2.5 rounded-input bg-white/[0.02] border border-white/[0.07] hover:border-accent-blue/30 hover:bg-accent-blue/5 transition-all text-[12.5px] leading-snug text-text-secondary hover:text-text-primary">
            {s}
          </button>
        ))}
      </div>
    </div>
  );
}

function MessageBubble({
  message,
  session,
  onAddContact,
  onSendDirect,
  onSpeak,
}: {
  message: Message;
  session: any;
  onAddContact?: (c: { name: string; phone?: string; email?: string; notes?: string }) => void;
  onSendDirect: (messageId: string, link: MessageLink) => void;
  onSpeak: (text: string) => void;
}) {
  const isUser = message.role === "user";
  return (
    <div className={cn("flex items-start gap-3 animate-slide-in", isUser && "flex-row-reverse")}>
      {isUser ? <UserAvatar session={session} /> : <AgentAvatar />}
      <div className={cn("max-w-[85%] sm:max-w-[75%]", isUser && "items-end flex flex-col")}>
        {!isUser && message.checklist && message.checklist.length > 0 && <ChecklistCard steps={message.checklist} />}
        {message.toolsUsed && message.toolsUsed.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {groupToolLabels(message.toolsUsed).map(({ label, count }) => {
              const running = message.streaming && label === message.toolsUsed!.at(-1);
              return (
                <span key={label} className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-badge bg-accent-violet/10 border border-accent-violet/20 text-accent-violet">
                  <Zap size={9} className={running ? "animate-pulse" : undefined} />
                  {label}{count > 1 ? ` ×${count}` : ""}{running ? "…" : ""}
                </span>
              );
            })}
          </div>
        )}
        <div className={cn("rounded-card px-4 py-3 text-sm leading-relaxed",
          isUser ? "bg-accent-blue/10 border border-accent-blue/20 text-text-primary"
          : message.error ? "bg-accent-red/5 border border-accent-red/20"
          : "bg-background-surface border border-border-default text-text-primary")}>
          {isUser ? (
            <>
              {message.files && message.files.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-1.5">
                  {message.files.map((f, i) => (
                    <span key={i} className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-badge bg-background-base/60 border border-border-default text-text-secondary">
                      <FileText size={10} /> {f}
                    </span>
                  ))}
                </div>
              )}
              <span className="whitespace-pre-wrap">{message.content}</span>
            </>
          ) : message.error ? (
            <div className="flex items-start gap-2">
              <AlertCircle size={13} className="text-accent-red flex-none mt-0.5" />
              <div>
                <p className="text-accent-red text-sm font-medium">Error</p>
                <p className="text-accent-red/80 text-xs mt-0.5">{message.error}</p>
                {message.error.includes("GEMINI_API_KEY") && (
                  <p className="text-text-muted text-xs mt-2">
                    Add <code className="font-mono bg-background-elevated px-1 rounded">GEMINI_API_KEY</code> in Vercel → Settings → Environment Variables → Redeploy.
                  </p>
                )}
              </div>
            </div>
          ) : (
            <>
              {message.content ? (
                <div className="prose-jarvis">
                  <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
                    a: ({ href, children }) => href && isProviderMedia(href)
                      ? <button type="button" className="underline" onClick={() => { void saveMedia(href, "download"); }}>{children}</button>
                      : <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
                  }}>{message.content}</ReactMarkdown>
                </div>
              ) : message.streaming ? <ThinkingDots /> : null}
              {message.streaming && message.content && (
                <span className="inline-block w-0.5 h-3.5 bg-accent-blue ml-0.5 animate-pulse align-middle" />
              )}
              {!message.streaming && message.content && (
                <button type="button" onClick={() => onSpeak(message.content)} aria-label="Play this reply" title="Play this reply"
                  className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-text-muted hover:text-text-primary">
                  <Volume2 size={12} /> Play
                </button>
              )}
              {message.saved?.map((f, i) => <FileCard key={i} file={f} claimAuto={() => freshFiles.delete(`${message.id}:${i}`)} />)}
              {message.media && (
                <div className={cn(message.media.length > 1 && message.media.every((m) => m.kind === "image") && "grid grid-cols-3 gap-1.5")}>
                  {message.media.map((item) => (
                    <div key={item.url} className="mt-2">
                      {item.kind === "audio" ? (
                        <audio src={item.url} controls className="w-full" />
                      ) : item.kind === "video" ? (
                        <video src={item.url} controls className="w-full rounded-input" />
                      ) : (
                        <img src={item.url} alt={item.alt || ""} className="max-w-full rounded-input" />
                      )}
                      <button type="button" onClick={() => { void saveMedia(item.url, item.alt || item.kind); }}
                        className="mt-1 text-[11px] text-text-muted hover:text-text-primary">
                        Download
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {message.links && message.links.length > 0 && (
                <div className="flex flex-col gap-2.5 mt-3 pt-2.5 border-t border-border-default/60">
                  <div className="flex flex-wrap gap-2">
                    {message.links.map((link, idx) => {
                      const isWhatsApp = link.action === "whatsapp" || link.url.includes("wa.me") || link.url.startsWith("whatsapp:");
                      const isCall = link.action === "call" || link.url.startsWith("tel:");
                      const isSms = link.action === "sms" || link.url.startsWith("sms:");
                      const isEmail = link.action === "email" || link.url.startsWith("mailto:");

                      const handleClick = () => {
                        if (deviceSendable(link)) {
                          onSendDirect(message.id, link);
                        } else if (link.nativeUrl) {
                          try { window.location.href = link.nativeUrl; } catch {}
                          setTimeout(() => {
                            try { window.open(link.url, "_blank", "noopener,noreferrer"); } catch {}
                          }, 600);
                        } else if (/^https?:/i.test(link.url)) {
                          window.open(link.url, "_blank", "noopener,noreferrer");
                        } else {
                          window.location.href = link.url;
                        }
                      };

                      let btnClass = "bg-accent-blue/15 hover:bg-accent-blue/25 text-accent-blue border-accent-blue/30";
                      let IconComp = ExternalLink;

                      if (isWhatsApp) {
                        btnClass = "bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-400 border-emerald-500/40";
                        IconComp = MessageCircle;
                      } else if (isCall) {
                        btnClass = "bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-400 border-emerald-500/40";
                        IconComp = Phone;
                      } else if (isSms) {
                        btnClass = "bg-sky-600/20 hover:bg-sky-600/30 text-sky-400 border-sky-500/40";
                        IconComp = MessageSquare;
                      } else if (isEmail) {
                        btnClass = "bg-purple-600/20 hover:bg-purple-600/30 text-purple-400 border-purple-500/40";
                        IconComp = Mail;
                      }

                      return (
                        <button
                          key={idx}
                          type="button"
                          onClick={handleClick}
                          className={cn(
                            "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-card text-xs font-medium border transition-colors shadow-sm",
                            btnClass
                          )}
                        >
                          <IconComp size={13} />
                          <span>{link.label || "Open"}</span>
                          <ArrowUpRight size={11} className="opacity-70" />
                        </button>
                      );
                    })}
                  </div>
                  {/* Inline quick WhatsApp phone input if phone number was missing */}
                  {message.links
                    .filter((l) => (l.action === "whatsapp" || l.url.includes("wa.me") || l.url.startsWith("whatsapp:")) && (l.missingPhone || !l.url.match(/wa\.me\/\d+/)))
                    .map((link, idx) => (
                      <WhatsAppPhonePicker key={idx} link={link} onSaveContact={onAddContact} />
                    ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function AgentAvatar() {
  return (
    <div className="w-7 h-7 rounded-full bg-accent-blue/20 border border-accent-blue/30 flex-none flex items-center justify-center">
      <Cpu size={13} className="text-accent-blue" />
    </div>
  );
}

function UserAvatar({ session }: { session: any }) {
  if (session?.user?.image)
    return <img src={session.user.image} alt="" className="w-7 h-7 rounded-full flex-none object-cover" />;
  return (
    <div className="w-7 h-7 rounded-full bg-accent-violet/20 border border-accent-violet/30 flex-none flex items-center justify-center text-xs text-accent-violet font-medium">
      {session?.user?.name?.[0]?.toUpperCase() ?? "?"}
    </div>
  );
}

function ThinkingDots() {
  return (
    <div className="flex gap-1 py-0.5">
      {[0, 1, 2].map((i) => (
        <span key={i} className="w-1.5 h-1.5 rounded-full bg-text-muted animate-bounce"
          style={{ animationDelay: `${i * 150}ms` }} />
      ))}
    </div>
  );
}

function WhatsAppPhonePicker({
  link,
  onSaveContact,
}: {
  link: MessageLink;
  onSaveContact?: (c: { name: string; phone?: string; email?: string; notes?: string }) => void;
}) {
  const [phone, setPhone] = useState("");
  const [name] = useState(link.to || "");
  const [sent, setSent] = useState(false);

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = toWhatsAppNumber(phone, Intl.DateTimeFormat().resolvedOptions().timeZone);
    if (!clean) return;

    const contactName = name.trim() || link.to || `Contact ${clean}`;
    if (onSaveContact) {
      onSaveContact({ name: contactName, phone: clean });
    }

    // wa.me hands off to the WhatsApp app on a phone and to WhatsApp Web on a
    // computer; opening the app link as well put WhatsApp up twice.
    setSent(true);
    window.open(`https://wa.me/${clean}?text=${encodeURIComponent(link.message || "")}`, "_blank", "noopener,noreferrer");
  };

  if (sent) {
    return (
      <div className="p-2.5 rounded-card bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-400 flex items-center justify-between animate-fade-in">
        <span>✓ WhatsApp opened & contact saved to device sync!</span>
        <button
          type="button"
          onClick={() => setSent(false)}
          className="text-text-muted hover:text-text-primary text-[11px] underline ml-2"
        >
          Resend
        </button>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSend}
      className="p-3 rounded-card bg-background-elevated/80 border border-emerald-500/30 space-y-2 text-left animate-fade-in"
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-400">
        <MessageCircle size={13} />
        <span>Send WhatsApp to {name || "recipient"}:</span>
      </div>
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="tel"
          placeholder="Phone number (e.g. +91 98765 43210)"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          className="flex-1 px-2.5 py-1.5 text-xs rounded-input bg-background-base border border-border-default focus:border-emerald-500/60 focus:outline-none text-text-primary placeholder:text-text-muted"
        />
        <button
          type="submit"
          disabled={!phone.trim()}
          className="px-3 py-1.5 text-xs font-medium rounded-input bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 transition-colors flex items-center justify-center gap-1 shadow-sm"
        >
          <Send size={11} />
          <span>Send & Save</span>
        </button>
      </div>
      <p className="text-[11px] text-text-muted">
        Entering phone once saves it to your synced contacts across laptop & phone.
      </p>
    </form>
  );
}

