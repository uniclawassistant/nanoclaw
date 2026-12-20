export interface AdditionalMount {
  hostPath: string; // Absolute path on host (supports ~ for home)
  containerPath?: string; // Optional — defaults to basename of hostPath. Mounted at /workspace/extra/{value}
  readonly?: boolean; // Default: true for safety
}

/**
 * Mount Allowlist - Security configuration for additional mounts
 * This file should be stored at ~/.config/nanoclaw/mount-allowlist.json
 * and is NOT mounted into any container, making it tamper-proof from agents.
 */
export interface MountAllowlist {
  // Directories that can be mounted into containers
  allowedRoots: AllowedRoot[];
  // Glob patterns for paths that should never be mounted (e.g., ".ssh", ".gnupg")
  blockedPatterns: string[];
  // If true, non-main groups can only mount read-only regardless of config
  nonMainReadOnly: boolean;
}

export interface AllowedRoot {
  // Absolute path or ~ for home (e.g., "~/projects", "/var/repos")
  path: string;
  // Whether read-write mounts are allowed under this root
  allowReadWrite: boolean;
  // Optional description for documentation
  description?: string;
}

export interface ContainerConfig {
  additionalMounts?: AdditionalMount[];
  timeout?: number; // Default: 300000 (5 minutes)
  contextThreshold?: number;
}

export interface RegisteredGroup {
  name: string;
  folder: string;
  trigger: string;
  added_at: string;
  containerConfig?: ContainerConfig;
  requiresTrigger?: boolean; // Default: true for groups, false for solo chats
  isMain?: boolean; // True for the main control group (no trigger, elevated privileges)
}

export interface NewMessage {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  forwarded_from?: string | null;
  content: string;
  timestamp: string;
  is_from_me?: boolean;
  is_bot_message?: boolean;
  thread_id?: string;
  reply_to_message_id?: string;
  reply_to_message_content?: string;
  reply_to_sender_name?: string;
  reply_to_quoted_text?: string;
  // Optional media metadata — set by channels that deliver attachments.
  // Used by get_message to return attachment paths without parsing content.
  message_type?: 'text' | 'photo' | 'document' | 'voice' | 'video' | 'sticker';
  file_path?: string;
}

export interface ScheduledTask {
  id: string;
  group_folder: string;
  chat_jid: string;
  prompt: string;
  script?: string | null;
  schedule_type: 'cron' | 'interval' | 'once';
  schedule_value: string;
  context_mode: 'group' | 'isolated';
  next_run: string | null;
  last_run: string | null;
  last_result: string | null;
  status: 'active' | 'paused' | 'completed';
  created_at: string;
}

export type WorkHaltKind = 'count' | 'hours' | 'empty' | 'unknown';

export interface WorkHalt {
  kind: WorkHaltKind;
  reason: string;
}

export interface OpenWork {
  id: string;
  group_folder: string;
  chat_jid: string;
  remaining: string;
  opened_at: string;
  continuation_count: number;
  last_continuation_at: string | null;
  empty_continuation_count: number;
  pending_task_id: string | null;
  claimed_task_id: string | null;
  status: 'open' | 'halted';
  halted_kind: WorkHaltKind | null;
  halted_reason: string | null;
}

export interface TaskRunLog {
  task_id: string;
  run_at: string;
  duration_ms: number;
  status: 'success' | 'error';
  result: string | null;
  error: string | null;
}

// --- Channel abstraction ---

export type MessageFormat = 'markdown' | 'rich';

export interface Channel {
  name: string;
  connect(): Promise<void>;
  // Returns the channel-native message_id for the first delivered chunk, or
  // undefined on failure. Used by the host to log outgoing messages for
  // get_message recall.
  sendMessage(
    jid: string,
    text: string,
    threadId?: string,
    format?: MessageFormat,
  ): Promise<string | undefined>;
  isConnected(): boolean;
  ownsJid(jid: string): boolean;
  disconnect(): Promise<void>;
  // Optional: send a voice message (OGG Opus buffer).
  // Returns `{ ok: true, message_id }` on success, `{ ok: false, error }` on
  // terminal failure (after retries). Same contract as `sendDocument`.
  sendVoice?(
    jid: string,
    audio: Buffer,
    threadId?: string,
  ): Promise<{ ok: true; message_id: string } | { ok: false; error: string }>;
  // Optional: send a photo from a local file path.
  // Returns `{ ok: true, message_id }` on success, `{ ok: false, error }` on
  // terminal failure (after retries). Same contract as `sendDocument`.
  sendPhoto?(
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
  ): Promise<{ ok: true; message_id: string } | { ok: false; error: string }>;
  // Optional: send a file as a document (no compression by Telegram).
  // Returns the message_id on success, or an error string on terminal failure
  // (after retries). Errors are surfaced to the caller so the agent can see
  // the underlying API rejection — e.g. file too large, unsupported format.
  sendDocument?(
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
    filename?: string,
  ): Promise<{ ok: true; message_id: string } | { ok: false; error: string }>;
  // Optional: forward or copy an existing message into another chat on this
  // channel. `mode` distinguishes Telegram's forwardMessage (keeps the
  // "Forwarded from" tag) from copyMessage (sends as a new message from us,
  // optionally with a different caption).
  forwardMessage?(args: {
    toJid: string;
    fromJid: string;
    messageId: string;
    mode: 'forward' | 'copy';
    captionOverride?: string;
    threadId?: string;
  }): Promise<{ ok: true; message_id: string } | { ok: false; error: string }>;
  // Optional: typing indicator. Channels that support it implement it.
  setTyping?(jid: string, isTyping: boolean): Promise<void>;
  // Optional: set a reaction on a message. `emoji: null` removes the reaction.
  setReaction?(
    jid: string,
    messageId: string,
    emoji: string | null,
  ): Promise<void>;
  // Optional: read the cached last-set reaction for a message.
  // Returns `undefined` if no state has been recorded (never set by this process),
  // `null` if explicitly cleared, or the emoji string if currently set.
  getCachedReaction?(jid: string, messageId: string): string | null | undefined;
  // Optional: message ids in this chat that currently hold a cached 👀 working
  // marker. The turn-end auto-clear reads these to clear the 👀 from wherever it
  // was actually set, instead of re-resolving a single (possibly drifted) target.
  getCachedEyeMessageIds?(jid: string): string[];
  // Optional: sync group/chat names from the platform.
  syncGroups?(force: boolean): Promise<void>;
}

// Callback type that channels use to deliver inbound messages
export type OnInboundMessage = (chatJid: string, message: NewMessage) => void;

// Callback for chat metadata discovery.
// name is optional — channels that deliver names inline (Telegram) pass it here;
// channels that sync names separately (via syncGroups) omit it.
export type OnChatMetadata = (
  chatJid: string,
  timestamp: string,
  name?: string,
  channel?: string,
  isGroup?: boolean,
) => void;
