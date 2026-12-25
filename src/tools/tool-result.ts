import { WanderlogError } from "../errors.js";

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

/** A text as quoted back: on one line, and only its two ends when very long. */
export function quoted(text: string): string {
  const flat = text.replace(/\n/g, " ").trim();
  return flat.length > 500 ? `${flat.slice(0, 250)}…${flat.slice(-250)}` : flat;
}

export function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Runs a tool's body, turning anything it throws into an error result for the agent. */
export async function runTool(body: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await body();
  } catch (err) {
    return errorResult(
      err instanceof WanderlogError
        ? err.toUserMessage()
        : `Unexpected error: ${(err as Error).message}`,
    );
  }
}
