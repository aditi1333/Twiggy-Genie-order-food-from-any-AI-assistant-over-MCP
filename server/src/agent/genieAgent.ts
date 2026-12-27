import { GoogleGenAI, type Content, type FunctionDeclaration, type Part } from "@google/genai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { config } from "../config.js";
import { createTwiggyMcpServer } from "../mcp/mcpServer.js";
import { viewCart } from "../services/cartService.js";
import {
  appendChatMessage,
  type ChatMessageDTO,
  type ToolTraceEntry,
} from "../services/chatStore.js";
import { listOrders } from "../services/orderService.js";
import type { AuthenticatedContext, CartDTO, OrderDTO } from "../types.js";
import { AppError } from "../utils/errors.js";
import { buildGenieSystemPrompt } from "./systemPrompt.js";

const MAX_TOOL_ROUNDS = 8;
const MAX_HISTORY_MESSAGES = 16;

export interface AgentStreamCallbacks {
  onToolCall: (entry: { id: string; name: string; args: Record<string, unknown> }) => void;
  onToolResult: (entry: ToolTraceEntry) => void;
  onToken: (text: string) => void;
  onState: (state: { cart: CartDTO; active_orders: OrderDTO[] }) => void;
}

export interface AgentTurnResult {
  assistantText: string;
  toolCalls: ToolTraceEntry[];
  cart: CartDTO;
  activeOrders: OrderDTO[];
}

function getActiveOrders(userId: string): OrderDTO[] {
  return listOrders(userId).slice(0, 5);
}

function historyToGeminiContents(
  history: ChatMessageDTO[],
  newUserMessage: string
): Content[] {
  const recent = history.slice(-MAX_HISTORY_MESSAGES);
  const contents: Content[] = [];

  for (const msg of recent) {
    if (!msg.text.trim()) continue;
    let text = msg.text;
    // Provide compact context of previous tool calls so multi-turn follow-ups like
    // "make it two" or "yes" know exact dish IDs & confirmation IDs from earlier turns!
    if (msg.role === "assistant" && msg.tool_calls.length > 0) {
      const compactTrace = msg.tool_calls
        .map((tc) => {
          const rStr =
            typeof tc.result === "string"
              ? tc.result
              : JSON.stringify(tc.result);
          const clipped = rStr.length > 1200 ? `${rStr.slice(0, 1200)}...` : rStr;
          return `[tool ${tc.name}(${JSON.stringify(tc.args)}) => ${tc.is_error ? "ERROR " : ""}${clipped}]`;
        })
        .join("\n");
      text = `${text}\n\n<prior_tool_context>\n${compactTrace}\n</prior_tool_context>`;
    }
    contents.push({
      role: msg.role === "assistant" ? "model" : "user",
      parts: [{ text }],
    });
  }

  contents.push({
    role: "user",
    parts: [{ text: newUserMessage }],
  });

  return contents;
}

function safeParseToolText(rawText: string): unknown {
  try {
    return JSON.parse(rawText);
  } catch {
    return { text: rawText };
  }
}

/**
 * Strips potentially sensitive or huge blobs before storing/streaming UI trace cards
 * while keeping dish IDs, confirmation IDs, errors, and restaurant names visible.
 */
function summarizeResultForTrace(toolName: string, parsed: unknown): unknown {
  if (parsed && typeof parsed === "object" && "restaurants" in parsed) {
    const obj = parsed as { restaurants?: unknown[]; count?: number; city?: string; user_profile?: unknown };
    if (Array.isArray(obj.restaurants) && obj.restaurants.length > 8) {
      return {
        ...obj,
        restaurants: obj.restaurants.slice(0, 8),
        _truncated_note: `Showing first 8 of ${obj.restaurants.length} restaurants in trace`,
      };
    }
  }
  if (parsed && typeof parsed === "object" && "dishes" in parsed) {
    const obj = parsed as { dishes?: unknown[]; restaurant?: unknown; total_dishes?: number; filtered_count?: number };
    if (Array.isArray(obj.dishes) && obj.dishes.length > 10) {
      return {
        ...obj,
        dishes: obj.dishes.slice(0, 10),
        _truncated_note: `Showing first 10 of ${obj.dishes.length} dishes in trace`,
      };
    }
  }
  void toolName;
  return parsed;
}

const MUTATING_TOOLS = new Set(["add_to_cart", "place_order", "cancel_order", "preview_order"]);

/**
 * Runs a single Genie AI turn using Gemini (`gemini-3.5-flash-lite` by default) connected
 * directly to the exact 8-tool Twiggy MCP Server via InMemoryTransport.
 */
export async function runGenieChatTurn(
  auth: AuthenticatedContext,
  sessionId: string,
  history: ChatMessageDTO[],
  userMessage: string,
  callbacks: AgentStreamCallbacks
): Promise<AgentTurnResult> {
  if (!config.geminiApiKey) {
    throw new AppError(
      503,
      "GEMINI_NOT_CONFIGURED",
      "GEMINI_API_KEY is missing. Please add it to your root .env file and restart the server."
    );
  }

  // Persist user message first
  appendChatMessage(sessionId, "user", userMessage, []);

  // Connect official MCP Client <-> Twiggy MCP Server scoped strictly to `auth`
  const mcpServer = createTwiggyMcpServer(auth);
  const mcpClient = new Client({ name: "twiggy-genie-agent", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await mcpServer.connect(serverTransport);
  await mcpClient.connect(clientTransport);

  const collectedToolCalls: ToolTraceEntry[] = [];
  let assistantText = "";

  try {
    const { tools: mcpTools } = await mcpClient.listTools();
    const functionDeclarations: FunctionDeclaration[] = mcpTools.map((t) => ({
      name: t.name,
      description: t.description ?? "",
      parametersJsonSchema: t.inputSchema,
    }));

    const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    const initialCart = viewCart(auth.user.id, auth.profile);
    const systemInstruction = buildGenieSystemPrompt(auth.profile, initialCart);
    const contents = historyToGeminiContents(history, userMessage);

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const stream = await ai.models.generateContentStream({
        model: config.geminiModel,
        contents,
        config: {
          systemInstruction,
          temperature: 0.2,
          tools: [{ functionDeclarations }],
        },
      });

      const modelParts: Part[] = [];
      const pendingCalls: Array<{
        id?: string;
        name: string;
        args: Record<string, unknown>;
      }> = [];

      for await (const chunk of stream) {
        const candidateParts = chunk.candidates?.[0]?.content?.parts ?? [];
        for (const part of candidateParts) {
          if (part.functionCall && part.functionCall.name) {
            modelParts.push(part);
            pendingCalls.push({
              id: part.functionCall.id,
              name: part.functionCall.name,
              args: (part.functionCall.args ?? {}) as Record<string, unknown>,
            });
          } else if (typeof part.text === "string" && part.text.length > 0) {
            // Preserve thought parts only in modelParts if needed; stream visible text
            if (!part.thought) {
              assistantText += part.text;
              callbacks.onToken(part.text);
            }
            modelParts.push(part);
          } else {
            modelParts.push(part);
          }
        }
      }

      if (pendingCalls.length === 0) {
        break;
      }

      contents.push({
        role: "model",
        parts: modelParts,
      });

      const responseParts: Part[] = [];
      let stateChanged = false;

      for (const call of pendingCalls) {
        const callId = call.id || `tc_${round}_${collectedToolCalls.length + 1}`;
        callbacks.onToolCall({
          id: callId,
          name: call.name,
          args: call.args,
        });

        const startedAt = Date.now();
        let parsedResult: unknown;
        let isError = false;

        try {
          const mcpResult = await mcpClient.callTool({
            name: call.name,
            arguments: call.args,
          });
          isError = Boolean(mcpResult.isError);
          const contentArr = Array.isArray(mcpResult.content)
            ? mcpResult.content
            : [];
          const firstText =
            contentArr[0] &&
            typeof contentArr[0] === "object" &&
            "text" in contentArr[0]
              ? String((contentArr[0] as { text?: unknown }).text ?? "{}")
              : "{}";
          parsedResult = safeParseToolText(firstText);
        } catch (toolErr) {
          isError = true;
          parsedResult = {
            error: {
              code: "TOOL_EXECUTION_ERROR",
              message:
                toolErr instanceof Error ? toolErr.message : String(toolErr),
            },
          };
        }

        const durationMs = Date.now() - startedAt;
        const traceEntry: ToolTraceEntry = {
          id: callId,
          name: call.name,
          args: call.args,
          result: summarizeResultForTrace(call.name, parsedResult),
          is_error: isError,
          duration_ms: durationMs,
        };
        collectedToolCalls.push(traceEntry);
        callbacks.onToolResult(traceEntry);

        if (MUTATING_TOOLS.has(call.name)) {
          stateChanged = true;
        }

        responseParts.push({
          functionResponse: {
            id: call.id,
            name: call.name,
            response:
              parsedResult &&
              typeof parsedResult === "object" &&
              !Array.isArray(parsedResult)
                ? (parsedResult as Record<string, unknown>)
                : { value: parsedResult },
          },
        });
      }

      contents.push({
        role: "user",
        parts: responseParts,
      });

      if (stateChanged) {
        callbacks.onState({
          cart: viewCart(auth.user.id, auth.profile),
          active_orders: getActiveOrders(auth.user.id),
        });
      }
    }

    if (!assistantText.trim()) {
      const fallback =
        "I checked your request with Twiggy's menu tools. Could you clarify what you'd like to do next?";
      assistantText = fallback;
      callbacks.onToken(fallback);
    }

    appendChatMessage(sessionId, "assistant", assistantText, collectedToolCalls);

    const finalCart = viewCart(auth.user.id, auth.profile);
    const activeOrders = getActiveOrders(auth.user.id);
    callbacks.onState({ cart: finalCart, active_orders: activeOrders });

    return {
      assistantText,
      toolCalls: collectedToolCalls,
      cart: finalCart,
      activeOrders,
    };
  } finally {
    await Promise.allSettled([mcpClient.close(), mcpServer.close()]);
  }
}
