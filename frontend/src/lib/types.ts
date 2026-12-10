// Mirrors backend/app/schemas.py. Keep in sync when the API changes.

export type JobStatus = "queued" | "transcribing" | "extracting" | "completed" | "failed";
export type Priority = "low" | "medium" | "high";

export interface Decision {
  decision: string;
  context: string | null;
  timestamp_s: number | null;
}

export interface ActionItem {
  id: string;
  task: string;
  owner: string | null;
  due_date: string | null; // YYYY-MM-DD
  priority: Priority;
  timestamp_s: number | null;
  done: boolean;
  edited: boolean; // changed by a person after extraction
}

/** Fields a person can set on an existing item. Omit a field to leave it unchanged. */
export interface ActionItemPatch {
  task?: string;
  owner?: string | null;
  due_date?: string | null;
  priority?: Priority;
  done?: boolean;
}

export interface ActionItemCreate {
  task: string;
  owner: string | null;
  due_date: string | null;
  priority: Priority;
}

export interface MeetingNotes {
  title: string;
  summary: string;
  key_points: string[];
  decisions: Decision[];
  action_items: ActionItem[];
  open_questions: string[];
  participants: string[];
}

export interface Segment {
  start: number;
  end: number;
  text: string;
  speaker: string | null;
}

export interface Transcript {
  language: string | null;
  duration_s: number | null;
  segments: Segment[];
}

export interface MeetingSummary {
  id: string;
  filename: string;
  status: JobStatus;
  title: string | null;
  meeting_date: string;
  created_at: string;
  updated_at: string;
  error: string | null;
}

export interface MeetingDetail extends MeetingSummary {
  transcript: Transcript | null;
  notes: MeetingNotes | null;
}

export interface MeetingList {
  items: MeetingSummary[];
  total: number;
}

export interface PublicConfig {
  max_upload_mb: number;
  audio_extensions: string[];
  transcript_extensions: string[];
  demo_mode: boolean;
}

export const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set(["completed", "failed"]);

export type SearchKind =
  | "title"
  | "summary"
  | "key_point"
  | "decision"
  | "action_item"
  | "open_question"
  | "transcript";

export interface SnippetPart {
  text: string;
  match: boolean;
}

export interface SearchHit {
  meeting_id: string;
  meeting_title: string;
  meeting_date: string;
  kind: SearchKind;
  ref: string | null;
  timestamp_s: number | null;
  snippet: SnippetPart[];
}

export interface SearchResults {
  query: string;
  items: SearchHit[];
  total: number;
}

/** One passage the answer could cite (POST /api/ask). */
export interface AskSource {
  n: number;
  meeting_id: string;
  meeting_title: string;
  meeting_date: string;
  kind: SearchKind;
  ref: string | null;
  timestamp_s: number | null;
  /** Transcript windows are "[m:ss] Speaker: text" lines. */
  text: string;
  cited: boolean;
}

export interface AskAnswer {
  question: string;
  /** Answer text with [n] citation markers. */
  answer: string;
  answerable: boolean;
  citations: number[];
  sources: AskSource[];
}

export type ActionItemStatus = "open" | "done" | "all";

/** An action item with the meeting it came from (GET /api/action-items). */
export interface InboxActionItem extends ActionItem {
  meeting_id: string;
  meeting_title: string;
  meeting_date: string;
  overdue: boolean;
}

export interface ActionItemInbox {
  items: InboxActionItem[];
  total: number;
  owners: string[];
}
