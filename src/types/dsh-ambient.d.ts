declare module '@deepseek-ai/cordis' {
  export interface Context {
    llm: {
      registerAdapter(providers: string[], adapter: unknown): (() => void) & { replace?: (next: unknown) => void };
    };
    emit(event: string, ...args: unknown[]): void;
    effect(fn: () => (() => void) | Promise<void> | Generator<unknown, void, unknown>, label?: string): () => void;
    get<T = unknown>(key: string): T | undefined;
    logger?: {
      info?: (msg: string, ...args: unknown[]) => void;
      warn?: (msg: string, ...args: unknown[]) => void;
      error?: (msg: string, ...args: unknown[]) => void;
    };
  }
}

declare module '@deepseek-ai/dsh-llm' {
  export interface LlmProviderInfo {
    id: string;
    name: string;
  }
  export interface LlmModelInfo {
    provider: string;
    id: string;
    name: string;
    description?: string;
    inputModalities?: readonly ('text' | 'image')[];
  }
  export interface LlmReasoningEffortInfo {
    id: string;
    name: string;
    description?: string;
  }
  export interface LlmModelReasoningInfo {
    efforts: readonly LlmReasoningEffortInfo[];
    defaultEffort?: string;
  }
  export interface LlmResolvedModelInfo extends LlmModelInfo {
    context?: { contextWindow: number };
    defaultMaxTokens?: number;
    reasoning?: LlmModelReasoningInfo;
    systemPromptUpdate?: 'in-history';
    toolUpdate?: 'in-history' | 'addition-only';
  }
  export interface ContentBlock {
    type: string;
    text?: string;
    id?: string;
    name?: string;
    arguments?: string;
    attachment?: ImageAttachmentRef;
    offloaded?: true;
    [key: string]: unknown;
  }
  export interface ImageAttachmentRef {
    attachmentId: string;
    mediaType: string;
    bytes: number;
    width: number;
    height: number;
    name?: string;
    [key: string]: unknown;
  }
  export interface StoredImageAttachment {
    ref: ImageAttachmentRef;
    data: Uint8Array;
  }
  export interface ImageBlock {
    type: 'image';
    attachment: ImageAttachmentRef;
    offloaded?: true;
  }
  export interface Message {
    id?: string;
    role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
    content: ContentBlock[] | string;
    toolCallId?: string;
    isError?: boolean;
    [key: string]: unknown;
  }
  export interface ToolSchema {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    deferLoading?: true;
  }
  export interface GenerateOptions {
    model: string;
    messages: Message[];
    systemPrompt?: string;
    tools?: ToolSchema[];
    reasoningEffort?: string;
    temperature?: number;
    maxTokens?: number;
    stop?: string[];
    signal?: AbortSignal;
    sessionId?: string;
    purpose?: string;
  }
  export interface TokenUsage {
    inputTokens: number;
    outputTokens: number;
    totalTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
  }
  export type FinishReason = 'stop' | 'length' | 'tool-calls' | 'content-filter' | 'error' | 'aborted';
  export type StreamChunk =
    | { type: 'block-start'; index: number; blockType: 'text' | 'reasoning' | 'tool-call' }
    | { type: 'text-delta'; index: number; text: string }
    | { type: 'reasoning-delta'; index: number; text: string }
    | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
    | { type: 'block-end'; index: number; block: ContentBlock }
    | { type: 'usage'; usage: TokenUsage }
    | { type: 'finish'; reason: FinishReason };

  export interface PreparedAdapterCall {
    readonly model: LlmResolvedModelInfo;
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
  }

  export class LlmError extends Error {
    readonly code: string;
    constructor(message: string, code?: string);
  }

  export abstract class LlmAdapter {
    providerInfo(provider: string): LlmProviderInfo;
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
    prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
    abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
  }
}
