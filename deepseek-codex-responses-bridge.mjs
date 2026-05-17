#!/usr/bin/env node

import http from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath, URL } from "node:url";

const DEFAULT_UPSTREAM_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-v4-pro";
const DEFAULT_PORT = 17890;
const DEFAULT_STATE_LIMIT = 2000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120000;
const DEFAULT_STREAM_CONNECT_TIMEOUT_MS = 120000;
const DEFAULT_STREAM_HEARTBEAT_MS = 15000;

const GENERIC_OBJECT_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: true,
};

const LOCAL_SHELL_SCHEMA = {
  type: "object",
  properties: {
    command: {
      type: "array",
      items: { type: "string" },
      description: "Command argv array to execute.",
    },
    workdir: {
      type: "string",
      description: "Optional working directory.",
    },
    timeout_ms: {
      type: "integer",
      description: "Optional timeout in milliseconds.",
    },
  },
  required: ["command"],
  additionalProperties: false,
};

const CUSTOM_TOOL_SCHEMA = {
  type: "object",
  properties: {
    input: {
      type: "string",
      description: "Raw tool input string.",
    },
  },
  required: ["input"],
  additionalProperties: false,
};

class BridgeState {
  constructor(limit = DEFAULT_STATE_LIMIT) {
    this.limit = limit;
    this.toolTurnGroups = new Map();
    this.callToGroup = new Map();
  }

  removeToolTurnGroup(groupId) {
    const existing = this.toolTurnGroups.get(groupId);
    if (!existing) {
      return;
    }

    for (const callId of existing.callIds || []) {
      if (this.callToGroup.get(callId) === groupId) {
        this.callToGroup.delete(callId);
      }
    }

    this.toolTurnGroups.delete(groupId);
  }

  rememberToolTurnGroup(callIds, payload) {
    const normalizedCallIds = [...new Set((callIds || []).filter(Boolean))];
    if (normalizedCallIds.length === 0) {
      return null;
    }

    const existingGroupIds = new Set(
      normalizedCallIds
        .map((callId) => this.callToGroup.get(callId))
        .filter(Boolean),
    );

    for (const groupId of existingGroupIds) {
      this.removeToolTurnGroup(groupId);
    }

    const groupId = `tool_turn_${randomUUID()}`;
    this.toolTurnGroups.set(groupId, {
      groupId,
      callIds: normalizedCallIds,
      updatedAt: Date.now(),
      content: payload?.content || "",
      reasoningContent: payload?.reasoningContent || "",
      toolCalls: Array.isArray(payload?.toolCalls)
        ? payload.toolCalls
            .filter((toolCall) => toolCall && typeof toolCall === "object")
            .map((toolCall) => ({
              ...toolCall,
              function: toolCall.function && typeof toolCall.function === "object"
                ? { ...toolCall.function }
                : toolCall.function,
            }))
        : [],
    });
    for (const callId of normalizedCallIds) {
      this.callToGroup.set(callId, groupId);
    }
    this.prune();
    return groupId;
  }

  getToolTurnGroupByCallId(callId) {
    const groupId = this.callToGroup.get(callId);
    return groupId ? this.toolTurnGroups.get(groupId) || null : null;
  }

  prune() {
    while (this.toolTurnGroups.size > this.limit) {
      const oldestKey = this.toolTurnGroups.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.removeToolTurnGroup(oldestKey);
    }
  }
}

export function normalizeUpstreamBaseUrl(raw) {
  const source = (raw || DEFAULT_UPSTREAM_BASE_URL).trim();
  const url = new URL(source);
  let pathname = url.pathname.replace(/\/+$/, "");
  const knownSuffixes = ["/v1", "/chat/completions", "/responses", "/models"];
  for (const suffix of knownSuffixes) {
    if (pathname === suffix) {
      pathname = "";
      break;
    }
    if (pathname.endsWith(suffix)) {
      pathname = pathname.slice(0, -suffix.length);
      break;
    }
  }
  url.pathname = pathname || "/";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

export function mapReasoningEffort(raw) {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!value || value === "none") {
    return null;
  }
  if (value === "xhigh" || value === "max") {
    return "max";
  }
  return "high";
}

function flattenToolName(namespace, name) {
  return namespace ? `${namespace}__${name}` : name;
}

function normalizeDescription(description, fallback) {
  return typeof description === "string" && description.trim()
    ? description.trim()
    : fallback;
}

function normalizeDurationMs(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    return fallback;
  }
  return Math.floor(number);
}

function createTimeoutSignal(timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { signal: undefined, clear() {} };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  return {
    signal: controller.signal,
    clear() {
      clearTimeout(timeout);
    },
  };
}

function makeUniqueToolName(baseName, usedNames) {
  if (!usedNames.has(baseName)) {
    usedNames.add(baseName);
    return baseName;
  }

  let attempt = 2;
  while (true) {
    const candidate = `${baseName}__bridge${attempt}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
    attempt += 1;
  }
}

export function prepareChatTools(tools = []) {
  const chatTools = [];
  const byFlatName = new Map();
  const upstreamNameByFlatName = new Map();
  const upstreamNameByOriginalName = new Map();
  const usedUpstreamNames = new Set();

  const rememberPreferredNames = (flatName, originalName, upstreamName) => {
    if (!upstreamNameByFlatName.has(flatName)) {
      upstreamNameByFlatName.set(flatName, upstreamName);
    }
    if (typeof originalName === "string" && originalName && !upstreamNameByOriginalName.has(originalName)) {
      upstreamNameByOriginalName.set(originalName, upstreamName);
    }
  };

  const addTool = (flatName, chatTool, meta) => {
    const upstreamName = makeUniqueToolName(flatName, usedUpstreamNames);
    const chatToolWithUniqueName = {
      ...chatTool,
      function: {
        ...chatTool.function,
        name: upstreamName,
      },
    };

    chatTools.push(chatToolWithUniqueName);
    byFlatName.set(upstreamName, {
      ...meta,
      upstreamName,
    });
    rememberPreferredNames(flatName, meta.originalName, upstreamName);
  };

  for (const tool of tools) {
    if (!tool || typeof tool !== "object") {
      continue;
    }

    if (tool.type === "function" && typeof tool.name === "string") {
      addTool(
        tool.name,
        {
          type: "function",
          function: {
            name: tool.name,
            description: normalizeDescription(
              tool.description,
              `${tool.name} tool`,
            ),
            parameters: tool.parameters || GENERIC_OBJECT_SCHEMA,
            strict: Boolean(tool.strict),
          },
        },
        {
          kind: "function",
          originalName: tool.name,
          namespace: null,
          flatName: tool.name,
        },
      );
      continue;
    }

    if (tool.type === "namespace" && typeof tool.name === "string") {
      for (const child of tool.tools || []) {
        if (!child || child.type !== "function" || typeof child.name !== "string") {
          continue;
        }
        const flatName = flattenToolName(tool.name, child.name);
        addTool(
          flatName,
          {
            type: "function",
            function: {
              name: flatName,
              description: normalizeDescription(
                child.description,
                `${tool.name}.${child.name} tool`,
              ),
              parameters: child.parameters || GENERIC_OBJECT_SCHEMA,
              strict: Boolean(child.strict),
            },
          },
          {
            kind: "function",
            originalName: child.name,
            namespace: tool.name,
            flatName,
          },
        );
      }
      continue;
    }

    if (tool.type === "custom" && typeof tool.name === "string") {
      addTool(
        tool.name,
        {
          type: "function",
          function: {
            name: tool.name,
            description: `${normalizeDescription(
              tool.description,
              `${tool.name} custom tool`,
            )}\nReturn the raw tool input string in the JSON field "input".`,
            parameters: CUSTOM_TOOL_SCHEMA,
            strict: false,
          },
        },
        {
          kind: "custom",
          originalName: tool.name,
          namespace: null,
          flatName: tool.name,
        },
      );
      continue;
    }

    if (tool.type === "local_shell") {
      addTool(
        "local_shell",
        {
          type: "function",
          function: {
            name: "local_shell",
            description:
              "Run a local shell command. Use command as an argv array.",
            parameters: LOCAL_SHELL_SCHEMA,
            strict: false,
          },
        },
        {
          kind: "local_shell",
          originalName: "local_shell",
          namespace: null,
          flatName: "local_shell",
        },
      );
      continue;
    }

    if (tool.type === "tool_search") {
      addTool(
        "tool_search",
        {
          type: "function",
          function: {
            name: "tool_search",
            description: normalizeDescription(
              tool.description,
              "Search for tools that match the request.",
            ),
            parameters: tool.parameters || GENERIC_OBJECT_SCHEMA,
            strict: false,
          },
        },
        {
          kind: "tool_search",
          originalName: "tool_search",
          namespace: null,
          flatName: "tool_search",
          execution: tool.execution || "client",
        },
      );
    }
  }

  return {
    chatTools,
    byFlatName,
    upstreamNameByFlatName,
    upstreamNameByOriginalName,
  };
}

function extractApiKeyFromRequest(req) {
  const authorization = req.headers.authorization;
  if (typeof authorization === "string" && authorization.trim()) {
    const trimmed = authorization.trim();
    if (!trimmed.includes("PROXY_MANAGED")) {
      return trimmed.replace(/^Bearer\s+/i, "");
    }
  }

  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim() && !xApiKey.includes("PROXY_MANAGED")) {
    return xApiKey.trim();
  }

  const fallback = process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY;
  return typeof fallback === "string" && fallback.trim() ? fallback.trim() : null;
}

function buildUpstreamHeaders(req) {
  const apiKey = extractApiKeyFromRequest(req);
  if (!apiKey) {
    const error = new Error("Missing DeepSeek API key.");
    error.statusCode = 401;
    throw error;
  }

  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

function contentPartToText(part) {
  if (typeof part === "string") {
    return part;
  }
  if (!part || typeof part !== "object") {
    return "";
  }
  if (typeof part.text === "string") {
    return part.text;
  }
  if (part.type === "input_image") {
    return "[image omitted]";
  }
  return "";
}

function normalizeContentToText(content) {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => contentPartToText(part))
    .filter(Boolean)
    .join("\n");
}

function normalizeToolOutput(output) {
  if (typeof output === "string") {
    return output;
  }
  if (Array.isArray(output)) {
    return output
      .map((part) => contentPartToText(part))
      .filter(Boolean)
      .join("\n");
  }
  if (output && typeof output === "object") {
    if (typeof output.content === "string") {
      return output.content;
    }
    if (typeof output.output === "string") {
      return output.output;
    }
    return JSON.stringify(output);
  }
  return "";
}

function resolveUpstreamToolName(rawName, toolRegistry, namespace = null) {
  const candidateName = typeof rawName === "string" ? rawName : "";
  if (!candidateName) {
    return candidateName;
  }

  if (!toolRegistry || typeof toolRegistry !== "object") {
    return namespace ? flattenToolName(namespace, candidateName) : candidateName;
  }

  const flatName = namespace ? flattenToolName(namespace, candidateName) : candidateName;
  if (toolRegistry.byFlatName?.has(candidateName)) {
    return candidateName;
  }
  if (toolRegistry.upstreamNameByFlatName?.has(flatName)) {
    return toolRegistry.upstreamNameByFlatName.get(flatName);
  }
  if (toolRegistry.upstreamNameByFlatName?.has(candidateName)) {
    return toolRegistry.upstreamNameByFlatName.get(candidateName);
  }
  if (toolRegistry.upstreamNameByOriginalName?.has(candidateName)) {
    return toolRegistry.upstreamNameByOriginalName.get(candidateName);
  }
  return flatName;
}
function normalizeChatMessages(messages, toolRegistry) {
  const out = [];
  for (const message of messages || []) {
    if (!message || typeof message !== "object") {
      continue;
    }
    const role = message.role === "developer" ? "system" : message.role;
    if (!["system", "user", "assistant", "tool"].includes(role)) {
      continue;
    }
    const item = { ...message, role };
    if (Array.isArray(message.tool_calls)) {
      item.tool_calls = message.tool_calls.map((toolCall) => {
        const upstreamName = resolveUpstreamToolName(
          toolCall.function?.name,
          toolRegistry,
          toolCall.namespace || null,
        );
        return {
          ...toolCall,
          function: {
            ...toolCall.function,
            name: upstreamName,
          },
        };
      });
    }
    if (role !== "tool") {
      item.content = normalizeContentToText(message.content);
    } else {
      item.content = typeof message.content === "string"
        ? message.content
        : normalizeContentToText(message.content);
    }
    out.push(item);
  }
  return out;
}

function localShellActionToArguments(action) {
  const exec = action && action.type === "exec" ? action : {};
  return {
    command: Array.isArray(exec.command) ? exec.command : [],
    workdir:
      typeof exec.working_directory === "string" ? exec.working_directory : null,
    timeout_ms:
      typeof exec.timeout_ms === "number" ? exec.timeout_ms : null,
  };
}

function getInputItemCallId(item) {
  if (typeof item?.call_id === "string" && item.call_id) {
    return item.call_id;
  }
  if (typeof item?.id === "string" && item.id) {
    return item.id;
  }
  return null;
}

function isToolCallInputItem(item) {
  return [
    "function_call",
    "local_shell_call",
    "custom_tool_call",
    "tool_search_call",
  ].includes(item?.type);
}

function isToolOutputInputItem(item) {
  return [
    "function_call_output",
    "custom_tool_call_output",
    "tool_search_output",
  ].includes(item?.type);
}

function convertInputToolCallToChatToolCall(item, toolRegistry, stateToolCall = null) {
  const callId = getInputItemCallId(item) || `call_${randomUUID()}`;
  if (stateToolCall && typeof stateToolCall === "object") {
    return {
      ...stateToolCall,
      id: callId,
      function: stateToolCall.function && typeof stateToolCall.function === "object"
        ? { ...stateToolCall.function }
        : stateToolCall.function,
    };
  }

  if (item.type === "function_call") {
    return {
      id: callId,
      type: "function",
      function: {
        name: resolveUpstreamToolName(item.name, toolRegistry, item.namespace || null),
        arguments: typeof item.arguments === "string" ? item.arguments : "{}",
      },
    };
  }

  if (item.type === "local_shell_call") {
    return {
      id: callId,
      type: "function",
      function: {
        name: resolveUpstreamToolName("local_shell", toolRegistry),
        arguments: JSON.stringify(localShellActionToArguments(item.action)),
      },
    };
  }

  if (item.type === "custom_tool_call") {
    return {
      id: callId,
      type: "function",
      function: {
        name: resolveUpstreamToolName(item.name, toolRegistry),
        arguments: JSON.stringify({ input: item.input || "" }),
      },
    };
  }

  if (item.type === "tool_search_call") {
    return {
      id: callId,
      type: "function",
      function: {
        name: resolveUpstreamToolName("tool_search", toolRegistry),
        arguments: JSON.stringify(item.arguments || {}),
      },
    };
  }

  return null;
}

function createToolResultMessage(item) {
  return {
    role: "tool",
    tool_call_id: getInputItemCallId(item) || item.call_id || "",
    content: normalizeToolOutput(item.output || item.tools || ""),
  };
}

function buildToolTurnGroups(items, bridgeState, toolRegistry) {
  const groups = new Map();
  const callIdToGroupId = new Map();
  let fallbackCounter = 0;
  let activeFallbackGroupId = null;
  let previousWasToolCall = false;

  const ensureGroup = (groupId, stateGroup = null) => {
    if (!groups.has(groupId)) {
      groups.set(groupId, {
        groupId,
        firstIndex: Number.POSITIVE_INFINITY,
        itemIndexes: new Set(),
        callItems: [],
        outputItems: [],
        expectedCallIds: new Set(
          Array.isArray(stateGroup?.toolCalls)
            ? stateGroup.toolCalls.map((toolCall) => toolCall?.id).filter(Boolean)
            : [],
        ),
        outputCallIds: new Set(),
        content: stateGroup?.content || "",
        stateToolCalls: Array.isArray(stateGroup?.toolCalls)
          ? stateGroup.toolCalls.filter((toolCall) => toolCall && typeof toolCall === "object")
          : [],
      });
    }
    return groups.get(groupId);
  };

  for (const [index, item] of (items || []).entries()) {
    if (!item || typeof item !== "object") {
      previousWasToolCall = false;
      activeFallbackGroupId = null;
      continue;
    }

    if (isToolCallInputItem(item)) {
      const callId = getInputItemCallId(item) || `call_${randomUUID()}`;
      const stateGroup = bridgeState.getToolTurnGroupByCallId(callId);
      const stateToolCall = Array.isArray(stateGroup?.toolCalls)
        ? stateGroup.toolCalls.find((toolCall) => toolCall?.id === callId) || null
        : null;
      const groupId = stateGroup?.groupId ||
        (previousWasToolCall && activeFallbackGroupId
          ? activeFallbackGroupId
          : `fallback_tool_turn_${fallbackCounter++}`);
      activeFallbackGroupId = groupId;
      previousWasToolCall = true;

      const group = ensureGroup(groupId, stateGroup);
      group.firstIndex = Math.min(group.firstIndex, index);
      group.itemIndexes.add(index);
      group.expectedCallIds.add(callId);
      group.callItems.push({
        index,
        callId,
        toolCall: convertInputToolCallToChatToolCall(item, toolRegistry, stateToolCall),
      });
      callIdToGroupId.set(callId, groupId);
      continue;
    }

    previousWasToolCall = false;
    activeFallbackGroupId = null;

    if (isToolOutputInputItem(item)) {
      const callId = getInputItemCallId(item);
      const stateGroup = callId
        ? bridgeState.getToolTurnGroupByCallId(callId)
        : null;
      const groupId = (callId && callIdToGroupId.get(callId)) ||
        stateGroup?.groupId ||
        null;
      if (!groupId) {
        continue;
      }

      const group = ensureGroup(groupId, stateGroup);
      group.firstIndex = Math.min(group.firstIndex, index);
      group.itemIndexes.add(index);
      if (callId) {
        group.outputCallIds.add(callId);
      }
      group.outputItems.push({
        index,
        callId,
        message: createToolResultMessage(item),
      });
    }
  }

  return [...groups.values()]
    .filter(
      (group) =>
        Number.isFinite(group.firstIndex) && group.expectedCallIds.size > 0,
    )
    .sort((a, b) => a.firstIndex - b.firstIndex);
}

function emitGroupedToolTurnMessages(messages, group) {
  const sortedCallItems = [...group.callItems].sort((a, b) => a.index - b.index);
  const sortedOutputItems = [...group.outputItems].sort((a, b) => a.index - b.index);
  const stateToolCallIds = new Set(
    group.stateToolCalls.map((toolCall) => toolCall?.id).filter(Boolean),
  );
  const actualToolCallsById = new Map(
    sortedCallItems
      .map((entry) => [entry.callId, entry.toolCall])
      .filter((entry) => entry[0] && entry[1]),
  );
  const assistantToolCalls = group.stateToolCalls.length > 0
    ? [
        ...group.stateToolCalls.map(
          (toolCall) => actualToolCallsById.get(toolCall.id) || toolCall,
        ),
        ...sortedCallItems
          .filter((entry) => entry.callId && !stateToolCallIds.has(entry.callId))
          .map((entry) => entry.toolCall)
          .filter(Boolean),
      ]
    : sortedCallItems.map((entry) => entry.toolCall).filter(Boolean);
  const outputCallIds = new Set(
    sortedOutputItems.map((entry) => entry.callId).filter(Boolean),
  );
  const missingCallIds = assistantToolCalls
    .map((toolCall) => toolCall?.id)
    .filter((callId) => !outputCallIds.has(callId));

  if (missingCallIds.length > 0) {
    throw new Error(
      `Incomplete tool turn in replayed history. Missing tool outputs for: ${missingCallIds.join(", ")}`,
    );
  }

  messages.push({
    role: "assistant",
    content: group.content || "",
    tool_calls: assistantToolCalls,
  });
  for (const entry of sortedOutputItems) {
    messages.push(entry.message);
  }
}

function convertInputItemsToMessages(
  items,
  bridgeState,
  toolRegistry,
) {
  const messages = [];
  const groups = buildToolTurnGroups(items, bridgeState, toolRegistry);
  const consumedIndexes = new Set();

  for (const group of groups) {
    for (const index of group.itemIndexes) {
      consumedIndexes.add(index);
    }
  }

  const groupsByStartIndex = new Map(
    groups.map((group) => [group.firstIndex, group]),
  );

  let groupCursor = 0;

  for (const [index, item] of (items || []).entries()) {
    if (!item || typeof item !== "object") {
      continue;
    }

    const pendingGroup =
      groupCursor < groups.length &&
      groups[groupCursor].firstIndex <= index
        ? groups[groupCursor]
        : null;

    if (pendingGroup) {
      groupCursor += 1;

      emitGroupedToolTurnMessages(messages, pendingGroup);
      continue;
    }

    if (consumedIndexes.has(index)) {
      continue;
    }

    if (item.type === "message") {
      const role = item.role === "developer" ? "system" : item.role;
      if (!["system", "user", "assistant", "tool"].includes(role)) {
        continue;
      }
      messages.push({
        role,
        content: normalizeContentToText(item.content),
      });
    }
  }

  return messages;
}
function mapResponseFormat(body) {
  if (body.response_format) {
    return body.response_format;
  }

  const format = body.text?.format;
  if (!format || format.type === "text") {
    return undefined;
  }

  if (format.type === "json_object") {
    return { type: "json_object" };
  }

  if (format.type === "json_schema") {
    return {
      type: "json_schema",
      json_schema: {
        name: format.name || "response",
        schema: format.schema || {},
        strict: format.strict !== false,
      },
    };
  }

  return undefined;
}

function mapToolChoice(toolChoice, toolRegistry) {
  if (!toolChoice) {
    return undefined;
  }

  if (typeof toolChoice === "string") {
    return toolChoice;
  }

  if (toolChoice.type === "function") {
    const requestedName = toolChoice.function?.name || toolChoice.name;
    if (typeof requestedName !== "string" || !requestedName) {
      return undefined;
    }

    const upstreamName =
      toolRegistry.upstreamNameByFlatName.get(requestedName) ||
      toolRegistry.upstreamNameByOriginalName.get(requestedName);
    if (upstreamName) {
      return {
        type: "function",
        function: { name: upstreamName },
      };
    }

    if (toolRegistry.byFlatName.has(requestedName)) {
      return {
        type: "function",
        function: { name: requestedName },
      };
    }
  }

  return undefined;
}
export function transformResponsesRequest(body, bridgeState, defaultModel = DEFAULT_MODEL) {
  const toolRegistry = prepareChatTools(body.tools || []);
  const messages = [];

  if (typeof body.instructions === "string" && body.instructions.trim()) {
    messages.push({
      role: "system",
      content: body.instructions.trim(),
    });
  }

  if (Array.isArray(body.messages)) {
    messages.push(...normalizeChatMessages(body.messages, toolRegistry));
  } else if (typeof body.input === "string") {
    messages.push({ role: "user", content: body.input });
  } else {
    messages.push(...convertInputItemsToMessages(body.input || [], bridgeState, toolRegistry));
  }

  const reasoningEffort = mapReasoningEffort(
    body.reasoning?.effort ||
      body.reasoning_effort ||
      body.model_reasoning_effort,
  );
  const thinkingType =
    body.thinking?.type ||
    (reasoningEffort === null ? "disabled" : "enabled");

  const request = {
    model:
      typeof body.model === "string" && body.model.trim()
        ? body.model.trim()
        : defaultModel,
    messages,
    stream: false,
    ...(toolRegistry.chatTools.length ? { tools: toolRegistry.chatTools } : {}),
    ...(body.max_output_tokens ? { max_tokens: body.max_output_tokens } : {}),
    ...(mapResponseFormat(body) ? { response_format: mapResponseFormat(body) } : {}),
    ...(mapToolChoice(body.tool_choice, toolRegistry)
      ? { tool_choice: mapToolChoice(body.tool_choice, toolRegistry) }
      : {}),
    thinking: { type: thinkingType },
  };

  if (reasoningEffort) {
    request.reasoning_effort = reasoningEffort;
  }

  return { request, toolRegistry };
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== "string") {
    return fallback;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function createAssistantMessageOutput(text) {
  return {
    type: "message",
    role: "assistant",
    content: [
      {
        type: "output_text",
        text,
        annotations: [],
      },
    ],
  };
}

function extractCustomInput(argumentsJson) {
  const parsed = safeJsonParse(argumentsJson, null);
  if (parsed && typeof parsed === "object") {
    if (typeof parsed.input === "string") {
      return parsed.input;
    }
    if (typeof parsed.patch === "string") {
      return parsed.patch;
    }
    const stringValues = Object.values(parsed).filter((value) => typeof value === "string");
    if (stringValues.length === 1) {
      return stringValues[0];
    }
    return JSON.stringify(parsed);
  }
  return typeof argumentsJson === "string" ? argumentsJson : "";
}

function toolCallToResponseItem(toolCall, toolRegistry) {
  const flatName = toolCall.function?.name || "";
  const meta =
    toolRegistry.byFlatName.get(flatName) || {
      kind: "function",
      originalName: flatName,
      namespace: null,
      flatName,
    };
  const callId = toolCall.id || `call_${randomUUID()}`;

  if (meta.kind === "custom") {
    return {
      type: "custom_tool_call",
      call_id: callId,
      name: meta.originalName,
      input: extractCustomInput(toolCall.function?.arguments),
    };
  }

  if (meta.kind === "local_shell") {
    const args = safeJsonParse(toolCall.function?.arguments, {});
    return {
      type: "local_shell_call",
      call_id: callId,
      status: "completed",
      action: {
        type: "exec",
        command: Array.isArray(args?.command) ? args.command : [],
        timeout_ms: typeof args?.timeout_ms === "number" ? args.timeout_ms : null,
        working_directory:
          typeof args?.workdir === "string"
            ? args.workdir
            : typeof args?.working_directory === "string"
              ? args.working_directory
              : null,
        env: null,
        user: null,
      },
    };
  }

  if (meta.kind === "tool_search") {
    return {
      type: "tool_search_call",
      call_id: callId,
      status: "completed",
      execution: meta.execution || "client",
      arguments: safeJsonParse(toolCall.function?.arguments, {}),
    };
  }

  return {
    type: "function_call",
    call_id: callId,
    name: meta.originalName,
    ...(meta.namespace ? { namespace: meta.namespace } : {}),
    arguments: typeof toolCall.function?.arguments === "string"
      ? toolCall.function.arguments
      : "{}",
  };
}

function mapUsage(usage) {
  const promptTokens = Number(usage?.prompt_tokens || 0);
  const completionTokens = Number(usage?.completion_tokens || 0);
  const totalTokens = Number(usage?.total_tokens || promptTokens + completionTokens);
  return {
    input_tokens: promptTokens,
    input_tokens_details: null,
    output_tokens: completionTokens,
    output_tokens_details: null,
    total_tokens: totalTokens,
  };
}

export function translateChatResponseToResponses(
  chatResponse,
  toolRegistry,
  bridgeState,
  requestedModel,
) {
  const choice = Array.isArray(chatResponse?.choices) ? chatResponse.choices[0] || {} : {};
  const message = choice?.message || {};
  const content = typeof message.content === "string" ? message.content : "";
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const output = [];

  if (toolCalls.length > 0) {
    const groupedCallIds = [];
    for (const toolCall of toolCalls) {
      const item = toolCallToResponseItem(toolCall, toolRegistry);
      output.push(item);
      if (typeof item.call_id === "string" && item.call_id) {
        groupedCallIds.push(item.call_id);
      }
    }

    if (content) {
      output.push(createAssistantMessageOutput(content));
    }

    bridgeState.rememberToolTurnGroup(groupedCallIds, {
      reasoningContent:
        typeof message.reasoning_content === "string"
          ? message.reasoning_content
          : "",
      content,
      toolCalls: toolCalls
        .filter((toolCall) => toolCall && typeof toolCall === "object")
        .map((toolCall) => ({
          ...toolCall,
          function: toolCall.function && typeof toolCall.function === "object"
            ? { ...toolCall.function }
            : toolCall.function,
        })),
    });
  } else if (content) {
    output.push(createAssistantMessageOutput(content));
  }

  return {
    id: chatResponse?.id || `resp_${randomUUID()}`,
    object: "response",
    created_at:
      typeof chatResponse?.created === "number"
        ? chatResponse.created
        : Math.floor(Date.now() / 1000),
    status: "completed",
    model: chatResponse?.model || requestedModel || DEFAULT_MODEL,
    output,
    output_text: content,
    usage: mapUsage(chatResponse?.usage),
  };
}
async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let totalSize = 0;
  for await (const chunk of req) {
    chunks.push(chunk);
    totalSize += chunk.length;
    if (totalSize > maxBytes) {
      const error = new Error("Request body too large.");
      error.statusCode = 413;
      throw error;
    }
  }
  if (chunks.length === 0) {
    return {};
  }
  try {
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}
function jsonResponse(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function sseEvent(event) {
  let body = `event: ${event.type}\n`;
  if (Object.keys(event).length > 1) {
    body += `data: ${JSON.stringify(event)}\n`;
  }
  body += "\n";
  return body;
}

function emitSse(res, event) {
  res.write(sseEvent(event));
}

function startSseHeartbeat(res, intervalMs) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return () => {};
  }

  const timer = setInterval(() => {
    if (res.destroyed || res.writableEnded) {
      return;
    }
    res.write(`: keep-alive ${Date.now()}\n\n`);
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function createOutputTextContent(text) {
  return [
    {
      type: "output_text",
      text,
      annotations: [],
    },
  ];
}

function createAssistantMessageItem(id, text) {
  return {
    type: "message",
    role: "assistant",
    id,
    content: createOutputTextContent(text),
  };
}

function createResponseLifecyclePayload(id, model, status, usage = null) {
  return {
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status,
    model,
    output: [],
    usage,
  };
}

function streamBufferedResponse(res, payload) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });

  emitSse(res, {
    type: "response.created",
    response: createResponseLifecyclePayload(
      payload.id,
      payload.model,
      "in_progress",
      null,
    ),
  });

  payload.output.forEach((item, outputIndex) => {
    emitSse(res, {
      type: "response.output_item.done",
      output_index: outputIndex,
      item,
    });
  });

  emitSse(res, {
    type: "response.completed",
    response: createResponseLifecyclePayload(
      payload.id,
      payload.model,
      payload.status,
      payload.usage,
    ),
  });
  res.end();
}

async function* iterateSseMessages(body) {
  if (!body) {
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });

    while (true) {
      const separatorIndex = buffer.indexOf("\n\n");
      if (separatorIndex === -1) {
        break;
      }

      const rawBlock = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(separatorIndex + 2);

      const normalized = rawBlock.replace(/\r/g, "");
      if (!normalized.trim()) {
        continue;
      }

      let event = "message";
      let data = "";
      let hasData = false;

      for (const line of normalized.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        if (trimmed.startsWith("event:")) {
          event = trimmed.slice(6).trim();
          continue;
        }
        if (trimmed.startsWith("data:")) {
          const value = trimmed.slice(5).trimStart();
          if (value === "[DONE]") {
            data = "[DONE]";
          } else if (!data) {
            data = value;
          }
          hasData = true;
        }
      }

      if (hasData) {
        yield { event, data };
      }
    }
  }

  buffer += decoder.decode();
  const trailing = buffer.replace(/\r/g, "").trim();
  if (!trailing) {
    return;
  }

  let event = "message";
  let data = "";
  let hasData = false;
  for (const line of trailing.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith("event:")) {
      event = trimmed.slice(6).trim();
      continue;
    }
    if (trimmed.startsWith("data:")) {
      const value = trimmed.slice(5).trimStart();
      if (value === "[DONE]") {
        data = "[DONE]";
      } else if (!data) {
        data = value;
      }
      hasData = true;
    }
  }
  if (hasData) {
    yield { event, data };
  }
}
function accumulateStreamToolCall(toolCallBuilders, fragment) {
  const key =
    typeof fragment?.index === "number"
      ? fragment.index
      : toolCallBuilders.size;

  const existing = toolCallBuilders.get(key) || {
    id: fragment?.id || `call_${randomUUID()}`,
    type: "function",
    function: {
      name: "",
      arguments: "",
    },
  };

  if (typeof fragment?.id === "string" && fragment.id) {
    existing.id = fragment.id;
  }
  if (typeof fragment?.type === "string" && fragment.type) {
    existing.type = fragment.type;
  }
  if (typeof fragment?.function?.name === "string" && fragment.function.name) {
    existing.function.name = fragment.function.name;
  }
  if (typeof fragment?.function?.arguments === "string") {
    existing.function.arguments += fragment.function.arguments;
  }

  toolCallBuilders.set(key, existing);
}

function emitStreamToolItems(
  res,
  toolCallBuilders,
  toolRegistry,
  bridgeState,
  reasoningContent,
  assistantText,
) {
  const orderedKeys = [...toolCallBuilders.keys()].sort((a, b) => a - b);
  const items = [];
  for (const key of orderedKeys) {
    const toolCall = toolCallBuilders.get(key);
    const item = toolCallToResponseItem(toolCall, toolRegistry);
    items.push(item);
  }

  bridgeState.rememberToolTurnGroup(
    items
      .map((item) => item.call_id)
      .filter((callId) => typeof callId === "string" && callId),
    {
      reasoningContent,
      content: assistantText,
      toolCalls: orderedKeys
        .map((key) => toolCallBuilders.get(key))
        .filter((toolCall) => toolCall && typeof toolCall === "object")
        .map((toolCall) => ({
          ...toolCall,
          function: toolCall.function && typeof toolCall.function === "object"
            ? { ...toolCall.function }
            : toolCall.function,
        })),
    },
  );

  for (let outputIndex = 0; outputIndex < items.length; outputIndex++) {
    emitSse(res, {
      type: "response.output_item.done",
      output_index: outputIndex,
      item: items[outputIndex],
    });
  }
}
function emitStreamFailure(res, responseId, model, message) {
  emitSse(res, {
    type: "response.failed",
    response: {
      id: responseId,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "failed",
      model,
      error: {
        code: "server_error",
        message,
      },
      usage: null,
    },
  });
  res.end();
}

async function streamUpstreamResponseToResponses(
  res,
  upstreamResponse,
  toolRegistry,
  bridgeState,
  requestedModel,
  req,
  heartbeatMs = DEFAULT_STREAM_HEARTBEAT_MS,
) {
  const responseId = `resp_${randomUUID()}`;
  const messageItemId = `msg_${randomUUID()}`;
  const toolCallBuilders = new Map();

  let model = requestedModel || DEFAULT_MODEL;
  let outputText = "";
  let reasoningContent = "";
  let usage = null;
  let messageAdded = false;
  let messageDone = false;
  let toolItemsDone = false;
  let completedSent = false;

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });
  res.flushHeaders?.();

  const stopHeartbeat = startSseHeartbeat(res, heartbeatMs);

  const emitCompleted = () => {
    if (completedSent) {
      return;
    }
    completedSent = true;
    emitSse(res, {
      type: "response.completed",
      response: createResponseLifecyclePayload(responseId, model, "completed", usage),
    });
    res.end();
  };

  const cleanupReqListeners = () => {
    if (req) {
      req.off("close", onClientClose);
      req.off("error", onClientClose);
    }
  };

  const onClientClose = () => {
    cleanupReqListeners();
    try {
      res.end();
    } catch {
      // ignore double-close errors
    }
  };

  if (req) {
    req.once("close", onClientClose);
    req.once("error", onClientClose);
  }

  emitSse(res, {
    type: "response.created",
    response: createResponseLifecyclePayload(responseId, model, "in_progress", null),
  });

  try {
    const upstreamBody = upstreamResponse?.body;
    if (!upstreamBody) {
      emitStreamFailure(res, responseId, model, "Upstream response has no readable body.");
      cleanupReqListeners();
      return;
    }

    for await (const sse of iterateSseMessages(upstreamBody)) {
      if (sse.data === "[DONE]") {
        break;
      }

      if (!sse.data) {
        continue;
      }

      let chunk;
      try {
        chunk = JSON.parse(sse.data);
      } catch {
        continue;
      }

      if (typeof chunk?.model === "string" && chunk.model) {
        model = chunk.model;
      }

      if (chunk?.error?.message) {
        emitStreamFailure(res, responseId, model, chunk.error.message);
        cleanupReqListeners();
        return;
      }

      if (chunk?.usage && (!Array.isArray(chunk.choices) || chunk.choices.length === 0)) {
        usage = mapUsage(chunk.usage);
      }

      const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : null;
      if (!choice) {
        continue;
      }

      const delta = choice.delta || {};

      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        reasoningContent += delta.reasoning_content;
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const fragment of delta.tool_calls) {
          accumulateStreamToolCall(toolCallBuilders, fragment);
        }
      }

      if (typeof delta.content === "string" && delta.content.length > 0) {
        if (!messageAdded) {
          emitSse(res, {
            type: "response.output_item.added",
            item: createAssistantMessageItem(messageItemId, ""),
          });
          messageAdded = true;
        }

        emitSse(res, {
          type: "response.output_text.delta",
          delta: delta.content,
        });
        outputText += delta.content;
      }

      const finishReason = choice.finish_reason;
      if (typeof finishReason === "string" && finishReason) {
        if (finishReason === "tool_calls") {
          if (!toolItemsDone) {
            emitStreamToolItems(
              res,
              toolCallBuilders,
              toolRegistry,
              bridgeState,
              reasoningContent,
              outputText,
            );
            toolItemsDone = true;
          }
          continue;
        }

        if (messageAdded && !messageDone) {
          emitSse(res, {
            type: "response.output_item.done",
            item: createAssistantMessageItem(messageItemId, outputText),
          });
          messageDone = true;
        }
      }
    }

    if (!toolItemsDone && toolCallBuilders.size > 0) {
      emitStreamToolItems(
        res,
        toolCallBuilders,
        toolRegistry,
        bridgeState,
        reasoningContent,
        outputText,
      );
      toolItemsDone = true;
    }

    if (!messageDone && (messageAdded || toolItemsDone)) {
      emitSse(res, {
        type: "response.output_item.done",
        item: createAssistantMessageItem(messageItemId, outputText),
      });
    }

    emitCompleted();
  } catch (error) {
    if (!completedSent) {
      emitStreamFailure(
        res,
        responseId,
        model,
        error instanceof Error ? error.message : String(error),
      );
    }
  } finally {
    stopHeartbeat();
    cleanupReqListeners();
  }
}
async function parseUpstreamError(response) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const json = await response.json().catch(() => null);
    if (json?.error) {
      return json;
    }
    return {
      error: {
        message: JSON.stringify(json),
        type: "upstream_error",
      },
    };
  }

  const text = await response.text().catch(() => "Upstream request failed.");
  return {
    error: {
      message: text || "Upstream request failed.",
      type: "upstream_error",
    },
  };
}

async function forwardModelsRequest(req, res, upstreamBaseUrl) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(new URL("/models", upstreamBaseUrl), {
      method: "GET",
      headers: buildUpstreamHeaders(req),
      signal: controller.signal,
    });

    if (!response.ok) {
      jsonResponse(res, response.status, await parseUpstreamError(response));
      return;
    }

    const payload = await response.json();
    jsonResponse(res, 200, payload);
  } catch (error) {
    jsonResponse(res, error.name === "AbortError" ? 504 : 502, {
      error: {
        message: error instanceof Error ? error.message : String(error),
        type: "upstream_error",
      },
    });
  } finally {
    clearTimeout(timeout);
  }
}
export function createBridgeServer(config = {}) {
  const state = config.state || new BridgeState(config.stateLimit || DEFAULT_STATE_LIMIT);
  const upstreamBaseUrl = normalizeUpstreamBaseUrl(
    config.upstreamBaseUrl || process.env.DEEPSEEK_BASE_URL || DEFAULT_UPSTREAM_BASE_URL,
  );
  const defaultModel = config.defaultModel || process.env.DEEPSEEK_MODEL || DEFAULT_MODEL;
  const requestTimeoutMs = normalizeDurationMs(
    config.requestTimeoutMs ?? process.env.DEEPSEEK_REQUEST_TIMEOUT_MS,
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const streamConnectTimeoutMs = normalizeDurationMs(
    config.streamConnectTimeoutMs ?? process.env.DEEPSEEK_STREAM_CONNECT_TIMEOUT_MS,
    DEFAULT_STREAM_CONNECT_TIMEOUT_MS,
  );
  const streamHeartbeatMs = normalizeDurationMs(
    config.streamHeartbeatMs ?? process.env.DEEPSEEK_STREAM_HEARTBEAT_MS,
    DEFAULT_STREAM_HEARTBEAT_MS,
  );

  const server = http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = requestUrl.pathname;

      if (req.method === "GET" && (pathname === "/" || pathname === "/health")) {
        jsonResponse(res, 200, {
          ok: true,
          upstream_base_url: upstreamBaseUrl,
          default_model: defaultModel,
        });
        return;
      }

      if (
        req.method === "GET" &&
        (pathname === "/models" || pathname === "/v1/models")
      ) {
        await forwardModelsRequest(req, res, upstreamBaseUrl);
        return;
      }

      if (
        req.method === "POST" &&
        (pathname === "/responses" || pathname === "/v1/responses")
      ) {
        const body = await readJsonBody(req);
        const wantsStream = Boolean(body.stream);
        const { request, toolRegistry } = transformResponsesRequest(
          body,
          state,
          defaultModel,
        );
        const upstreamRequest = wantsStream
          ? {
              ...request,
              stream: true,
              stream_options: {
                include_usage: true,
              },
            }
          : request;

        const timeoutSignal = createTimeoutSignal(
          wantsStream ? streamConnectTimeoutMs : requestTimeoutMs,
        );

        try {
          const upstreamResponse = await fetch(
            new URL("/chat/completions", upstreamBaseUrl),
            {
              method: "POST",
              headers: buildUpstreamHeaders(req),
              body: JSON.stringify(upstreamRequest),
              ...(timeoutSignal.signal ? { signal: timeoutSignal.signal } : {}),
            },
          );
          if (wantsStream) {
            timeoutSignal.clear();
          }

          if (!upstreamResponse.ok) {
            jsonResponse(res, upstreamResponse.status, await parseUpstreamError(upstreamResponse));
            return;
          }

          if (wantsStream) {
            await streamUpstreamResponseToResponses(
              res,
              upstreamResponse,
              toolRegistry,
              state,
              request.model,
              req,
              streamHeartbeatMs,
            );
            return;
          }

          const chatResponse = await upstreamResponse.json();
          const translated = translateChatResponseToResponses(
            chatResponse,
            toolRegistry,
            state,
            request.model,
          );

          jsonResponse(res, 200, translated);
          return;
        } finally {
          timeoutSignal.clear();
        }
      }

      jsonResponse(res, 404, {
        error: {
          message: `Unsupported route: ${req.method} ${pathname}`,
          type: "not_found",
        },
      });
    } catch (error) {
      const statusCode =
        typeof error?.statusCode === "number" ? error.statusCode : 500;
      jsonResponse(res, statusCode, {
        error: {
          message: error instanceof Error ? error.message : String(error),
          type: "bridge_error",
        },
      });
    }
  });

  return {
    server,
    state,
    upstreamBaseUrl,
    defaultModel,
    requestTimeoutMs,
    streamConnectTimeoutMs,
    streamHeartbeatMs,
    async listen(port = Number(process.env.DEEPSEEK_BRIDGE_PORT || process.env.PORT || DEFAULT_PORT)) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      return server.address();
    },
    async close() {
      await new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
  };
}

async function main() {
  const bridge = createBridgeServer();
  const address = await bridge.listen();
  const host =
    typeof address === "object" && address ? `${address.address}:${address.port}` : "127.0.0.1";
  console.log(`DeepSeek Codex bridge listening on http://${host}/v1`);
  console.log(`Upstream: ${bridge.upstreamBaseUrl}`);
  console.log(`Default model: ${bridge.defaultModel}`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
