import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const CHAT_ARTIFACT_KINDS = ['html', 'pdf', 'docx', 'image'] as const;
export type ChatArtifactKind = (typeof CHAT_ARTIFACT_KINDS)[number];

/** meeting-service ChatArtifactSummary. */
export interface ChatArtifactSummary {
  artifactId: string;
  kind: ChatArtifactKind;
  title: string;
  version: number;
  mimeType: string;
  sizeBytes: number | null;
  status: 'ready' | 'error';
  error?: string;
  hasFile: boolean;
}

/** One `artifact` stream event, relayed to the desktop as is. */
export interface ChatArtifactProgress {
  toolCallId: string;
  artifactId?: string;
  kind: ChatArtifactKind;
  title: string;
  version: number;
  status: 'generating' | 'ready' | 'error';
  delta?: string;
  error?: string;
}

export interface GenerateChatArtifactInput {
  userId: string;
  organizationId: string;
  conversationId: string;
  toolCallId: string;
  kind: ChatArtifactKind;
  title: string;
  brief: string;
  style?: string;
  reviseArtifactId?: string;
  userMessage?: string;
  surface: string;
}

export type ListedChatArtifact = ChatArtifactSummary & { createdAt: string };

type GenerateLine =
  | { type: 'artifact'; artifact: ChatArtifactProgress }
  | { type: 'result'; artifact: ChatArtifactSummary }
  | { type: 'error'; error: string };

const LIST_TIMEOUT_MS = 5_000;
/** Generation is capped at 3 minutes in meeting-service; allow the PDF render on top. */
const GENERATE_TIMEOUT_MS = 5 * 60 * 1000;

/** Chat files through meeting-service, which owns their generation and storage. */
@Injectable()
export class ChatArtifactsClient {
  private readonly logger = new Logger(ChatArtifactsClient.name);
  private readonly meetingServiceUrl: string | undefined;
  private readonly internalKey: string | undefined;

  constructor(config: ConfigService) {
    this.meetingServiceUrl = config.get<string>('MEETING_SERVICE_URL');
    this.internalKey = config.get<string>('INTERNAL_SERVICE_KEY');
  }

  isAvailable(): boolean {
    return Boolean(this.meetingServiceUrl && this.internalKey);
  }

  /**
   * Makes a file. `onProgress` gets each `artifact` event while it is written.
   * Resolves to the summary, or `{ error }` the chat model can relay.
   */
  async generate(
    input: GenerateChatArtifactInput,
    onProgress: (progress: ChatArtifactProgress) => void,
    signal?: AbortSignal,
  ): Promise<ChatArtifactSummary | { error: string }> {
    if (!this.meetingServiceUrl || !this.internalKey) {
      return { error: 'File creation is not available right now.' };
    }

    const timeout = AbortSignal.timeout(GENERATE_TIMEOUT_MS);
    try {
      const response = await fetch(`${this.meetingServiceUrl}/internal/chat-artifacts/generate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-key': this.internalKey,
        },
        body: JSON.stringify(input),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok || !response.body) {
        this.logger.warn(`[ChatArtifacts] generate returned ${response.status}`);
        return { error: 'The file could not be created.' };
      }

      let result: ChatArtifactSummary | { error: string } | null = null;
      const handleLine = (line: string) => {
        if (!line.trim()) return;
        const parsed = JSON.parse(line) as GenerateLine;
        if (parsed.type === 'artifact') onProgress(parsed.artifact);
        else if (parsed.type === 'result') result = parsed.artifact;
        else if (parsed.type === 'error') result = { error: parsed.error };
      };

      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          handleLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
        }
      }
      handleLine(buffer + decoder.decode());

      return result ?? { error: 'The file could not be created.' };
    } catch (error) {
      if (signal?.aborted) return { error: 'Stopped before the file was finished.' };
      this.logger.warn(`[ChatArtifacts] generate failed: ${String(error)}`);
      return { error: 'The file could not be created.' };
    }
  }

  /** `latest`: newest version of each file. `history`: every version, oldest first. */
  async list(input: {
    userId: string;
    organizationId: string;
    conversationId: string;
    scope: 'latest' | 'history';
  }): Promise<ListedChatArtifact[]> {
    if (!this.meetingServiceUrl || !this.internalKey) return [];
    const query = new URLSearchParams(input);
    try {
      const response = await fetch(
        `${this.meetingServiceUrl}/internal/chat-artifacts?${query.toString()}`,
        {
          headers: { 'x-internal-service-key': this.internalKey },
          signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        this.logger.warn(`[ChatArtifacts] list returned ${response.status}`);
        return [];
      }
      const body = (await response.json()) as { artifacts?: ListedChatArtifact[] };
      return Array.isArray(body.artifacts) ? body.artifacts : [];
    } catch (error) {
      this.logger.warn(`[ChatArtifacts] list failed: ${String(error)}`);
      return [];
    }
  }
}
