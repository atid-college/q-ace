/** Token usage reported by (or estimated for) one LLM call. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Part of inputTokens served from the provider's prompt cache. */
  cachedTokens: number;
  /** True when counted by Q-Ace (MCP mode) instead of reported by the provider. */
  estimated: boolean;
}

export interface LLMRequest {
  system: string;
  user: string;
  jsonMode?: boolean;
  maxTokens?: number;
  /** Mark the system prompt as a cacheable prefix (needed for Anthropic). */
  cacheSystem?: boolean;
}

export interface LLMResponse {
  text: string;
  usage: TokenUsage;
  model: string;
}

/** A way to reach an LLM: a direct API (v0.1) or the user's own agent through MCP (v0.2). */
export interface LLMProvider {
  readonly id: string;
  complete(request: LLMRequest): Promise<LLMResponse>;
}
