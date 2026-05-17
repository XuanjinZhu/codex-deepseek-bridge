import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  createBridgeServer,
  mapReasoningEffort,
  normalizeUpstreamBaseUrl,
  translateChatResponseToResponses,
  transformResponsesRequest,
} from "./deepseek-codex-responses-bridge.mjs";

function startJsonServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const json = raw ? JSON.parse(raw) : null;
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      json,
    });
    await handler(req, res, json);
  });

  return {
    requests,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      return `http://${address.address}:${address.port}`;
    },
    async close() {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function writeSseResponse(res, events) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const event of events) {
    if (event === "[DONE]") {
      res.write("data: [DONE]\n\n");
      continue;
    }
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("normalizeUpstreamBaseUrl strips /v1", () => {
  assert.equal(
    normalizeUpstreamBaseUrl("https://api.deepseek.com/v1"),
    "https://api.deepseek.com",
  );
});

test("mapReasoningEffort follows DeepSeek compatibility", () => {
  assert.equal(mapReasoningEffort("low"), "high");
  assert.equal(mapReasoningEffort("medium"), "high");
  assert.equal(mapReasoningEffort("high"), "high");
  assert.equal(mapReasoningEffort("xhigh"), "max");
  assert.equal(mapReasoningEffort("max"), "max");
  assert.equal(mapReasoningEffort("none"), null);
});

test("transformResponsesRequest converts instructions, input, and custom tools", () => {
  const { request } = transformResponsesRequest(
    {
      model: "deepseek-v4-pro",
      instructions: "Be concise.",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hello" }],
        },
      ],
      tools: [
        {
          type: "custom",
          name: "apply_patch",
          description: "Apply a patch.",
        },
      ],
      reasoning: { effort: "xhigh" },
    },
    { recallToolTurn() { return null; } },
  );

  assert.equal(request.model, "deepseek-v4-pro");
  assert.equal(request.reasoning_effort, "max");
  assert.deepEqual(request.messages, [
    { role: "system", content: "Be concise." },
    { role: "user", content: "hello" },
  ]);
  assert.equal(request.tools[0].function.name, "apply_patch");
  assert.equal(request.tools[0].function.parameters.required[0], "input");
});

test("transformResponsesRequest makes duplicate tool names unique for upstream", () => {
  const { request } = transformResponsesRequest(
    {
      model: "deepseek-v4-pro",
      input: "use duplicate tools",
      tools: [
        {
          type: "custom",
          name: "search",
          description: "Search tool A.",
        },
        {
          type: "custom",
          name: "search",
          description: "Search tool B.",
        },
      ],
    },
    createBridgeServer({ upstreamBaseUrl: "https://api.deepseek.com" }).state,
  );

  assert.deepEqual(
    request.tools.map((tool) => tool.function.name),
    ["search", "search__bridge2"],
  );
});

test("bridge preserves original tool names while replaying unique upstream tool names", () => {
  const bridge = createBridgeServer({
    upstreamBaseUrl: "https://api.deepseek.com",
  });
  const tools = [
    {
      type: "custom",
      name: "search",
      description: "Search tool A.",
    },
    {
      type: "custom",
      name: "search",
      description: "Search tool B.",
    },
  ];

  const { toolRegistry } = transformResponsesRequest(
    {
      model: "deepseek-v4-pro",
      input: "pick the second search tool",
      tools,
    },
    bridge.state,
  );

  const translated = translateChatResponseToResponses(
    {
      id: "chatcmpl_duplicate_tool_names",
      created: 321,
      model: "deepseek-v4-pro",
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_search_2",
                type: "function",
                function: {
                  name: "search__bridge2",
                  arguments: "{\"input\":\"query\"}",
                },
              },
            ],
          },
        },
      ],
    },
    toolRegistry,
    bridge.state,
    "deepseek-v4-pro",
  );

  assert.equal(translated.output[0].type, "custom_tool_call");
  assert.equal(translated.output[0].name, "search");

  const replay = transformResponsesRequest(
    {
      model: "deepseek-v4-pro",
      tools,
      input: [
        {
          type: "custom_tool_call_output",
          call_id: "call_search_2",
          output: "done",
        },
      ],
    },
    bridge.state,
  );

  assert.equal(replay.request.messages[0].tool_calls[0].function.name, "search__bridge2");
});

test("transformResponsesRequest rebuilds grouped tool turns before replaying to DeepSeek", () => {
  const bridge = createBridgeServer({
    upstreamBaseUrl: "https://api.deepseek.com",
  });
  const tools = [
    {
      type: "custom",
      name: "alpha",
      description: "First tool.",
    },
    {
      type: "custom",
      name: "beta",
      description: "Second tool.",
    },
  ];

  const { toolRegistry } = transformResponsesRequest(
    {
      model: "deepseek-v4-pro",
      input: "run both tools",
      tools,
    },
    bridge.state,
  );

  translateChatResponseToResponses(
    {
      id: "chatcmpl_grouped_tools",
      created: 456,
      model: "deepseek-v4-pro",
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_alpha",
                type: "function",
                function: {
                  name: "alpha",
                  arguments: "{\"input\":\"A\"}",
                },
              },
              {
                id: "call_beta",
                type: "function",
                function: {
                  name: "beta",
                  arguments: "{\"input\":\"B\"}",
                },
              },
            ],
          },
        },
      ],
    },
    toolRegistry,
    bridge.state,
    "deepseek-v4-pro",
  );

  const { request } = transformResponsesRequest(
    {
      model: "deepseek-v4-pro",
      tools,
      input: [
        {
          type: "custom_tool_call_output",
          call_id: "call_alpha",
          output: "done A",
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "continue" }],
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_beta",
          output: "done B",
        },
      ],
    },
    bridge.state,
  );

  assert.deepEqual(request.messages, [
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_alpha",
          type: "function",
          function: {
            name: "alpha",
            arguments: "{\"input\":\"A\"}",
          },
        },
        {
          id: "call_beta",
          type: "function",
          function: {
            name: "beta",
            arguments: "{\"input\":\"B\"}",
          },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "call_alpha",
      content: "done A",
    },
    {
      role: "tool",
      tool_call_id: "call_beta",
      content: "done B",
    },
    {
      role: "user",
      content: "continue",
    },
  ]);
});

test("transformResponsesRequest fails locally when a grouped tool turn is incomplete", () => {
  const bridge = createBridgeServer({
    upstreamBaseUrl: "https://api.deepseek.com",
  });
  const tools = [
    {
      type: "custom",
      name: "alpha",
      description: "First tool.",
    },
    {
      type: "custom",
      name: "beta",
      description: "Second tool.",
    },
  ];

  const { toolRegistry } = transformResponsesRequest(
    {
      model: "deepseek-v4-pro",
      input: "run both tools",
      tools,
    },
    bridge.state,
  );

  translateChatResponseToResponses(
    {
      id: "chatcmpl_incomplete_tools",
      created: 789,
      model: "deepseek-v4-pro",
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_alpha",
                type: "function",
                function: {
                  name: "alpha",
                  arguments: "{\"input\":\"A\"}",
                },
              },
              {
                id: "call_beta",
                type: "function",
                function: {
                  name: "beta",
                  arguments: "{\"input\":\"B\"}",
                },
              },
            ],
          },
        },
      ],
    },
    toolRegistry,
    bridge.state,
    "deepseek-v4-pro",
  );

  assert.throws(
    () =>
      transformResponsesRequest(
        {
          model: "deepseek-v4-pro",
          tools,
          input: [
            {
              type: "custom_tool_call_output",
              call_id: "call_alpha",
              output: "done A",
            },
            {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "continue" }],
            },
          ],
        },
        bridge.state,
      ),
    /Missing tool outputs for: call_beta/,
  );
});

test("bridge translates plain text responses", async () => {
  const upstream = startJsonServer(async (req, res, json) => {
    if (req.url === "/chat/completions") {
      assert.equal(json.reasoning_effort, "high");
      assert.deepEqual(json.messages, [
        { role: "system", content: "System prompt." },
        { role: "user", content: "Say hi." },
      ]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl_1",
          created: 123,
          model: "deepseek-v4-pro",
          usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 },
          choices: [
            {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: "hi",
              },
            },
          ],
        }),
      );
      return;
    }

    if (req.url === "/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
      return;
    }
  });

  const upstreamUrl = await upstream.listen();
  const bridge = createBridgeServer({ upstreamBaseUrl: upstreamUrl });
  const address = await bridge.listen(0);
  const baseUrl = `http://${address.address}:${address.port}`;

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer test-key",
    },
    body: JSON.stringify({
      model: "deepseek-v4-pro",
      instructions: "System prompt.",
      input: "Say hi.",
      reasoning: { effort: "medium" },
    }),
  });

  assert.equal(response.status, 200);
  const json = await response.json();
  assert.equal(json.output_text, "hi");
  assert.equal(json.output[0].type, "message");
  assert.equal(json.output[0].content[0].text, "hi");

  await bridge.close();
  await upstream.close();
});

test("bridge streams output_text deltas from DeepSeek SSE", async () => {
  const upstream = startJsonServer(async (req, res, json) => {
    if (req.url === "/chat/completions") {
      assert.equal(json.stream, true);
      writeSseResponse(res, [
        {
          id: "chatcmpl_stream",
          object: "chat.completion.chunk",
          created: 789,
          model: "deepseek-v4-pro",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "Hel" },
              finish_reason: null,
            },
          ],
          usage: null,
        },
        {
          id: "chatcmpl_stream",
          object: "chat.completion.chunk",
          created: 789,
          model: "deepseek-v4-pro",
          choices: [
            {
              index: 0,
              delta: { content: "lo" },
              finish_reason: "stop",
            },
          ],
          usage: null,
        },
        {
          id: "chatcmpl_stream",
          object: "chat.completion.chunk",
          created: 789,
          model: "deepseek-v4-pro",
          choices: [],
          usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
        },
        "[DONE]",
      ]);
      return;
    }

    if (req.url === "/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
    }
  });

  const upstreamUrl = await upstream.listen();
  const bridge = createBridgeServer({ upstreamBaseUrl: upstreamUrl });
  const address = await bridge.listen(0);
  const baseUrl = `http://${address.address}:${address.port}`;

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer test-key",
    },
    body: JSON.stringify({
      model: "deepseek-v4-pro",
      stream: true,
      input: "say hello",
    }),
  });

  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /event: response\.created/);
  assert.match(text, /event: response\.output_item\.added/);
  assert.match(text, /event: response\.output_text\.delta/);
  assert.match(text, /"delta":"Hel"/);
  assert.match(text, /"delta":"lo"/);
  assert.match(text, /"text":"Hello"/);
  assert.match(text, /"total_tokens":15/);

  await bridge.close();
  await upstream.close();
});

test("bridge keeps delayed streams alive past the non-stream timeout", async () => {
  const upstream = startJsonServer(async (req, res, json) => {
    if (req.url === "/chat/completions") {
      assert.equal(json.stream, true);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders?.();

      await delay(70);
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl_delayed_stream",
          object: "chat.completion.chunk",
          created: 999,
          model: "deepseek-v4-pro",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "Delayed" },
              finish_reason: null,
            },
          ],
          usage: null,
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl_delayed_stream",
          object: "chat.completion.chunk",
          created: 999,
          model: "deepseek-v4-pro",
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: "stop",
            },
          ],
          usage: null,
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (req.url === "/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
    }
  });

  const upstreamUrl = await upstream.listen();
  const bridge = createBridgeServer({
    upstreamBaseUrl: upstreamUrl,
    requestTimeoutMs: 20,
    streamConnectTimeoutMs: 20,
    streamHeartbeatMs: 10,
  });
  const address = await bridge.listen(0);
  const baseUrl = `http://${address.address}:${address.port}`;

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer test-key",
    },
    body: JSON.stringify({
      model: "deepseek-v4-pro",
      stream: true,
      input: "take your time",
    }),
  });

  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /^: keep-alive \d+/m);
  assert.match(text, /"text":"Delayed"/);
  assert.match(text, /event: response\.completed/);
  assert.doesNotMatch(text, /response\.failed/);

  await bridge.close();
  await upstream.close();
});

test("bridge translates custom tool calls into custom_tool_call SSE items", async () => {
  const upstream = startJsonServer(async (req, res, json) => {
    if (req.url === "/chat/completions") {
      assert.equal(json.stream, true);
      writeSseResponse(res, [
        {
          id: "chatcmpl_tool",
          object: "chat.completion.chunk",
          created: 456,
          model: "deepseek-v4-pro",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                reasoning_content: "thinking",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_patch",
                    type: "function",
                    function: {
                      name: "apply_patch",
                      arguments: "{\"input\":\"*** Begin",
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
          usage: null,
        },
        {
          id: "chatcmpl_tool",
          object: "chat.completion.chunk",
          created: 456,
          model: "deepseek-v4-pro",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: {
                      arguments: " Patch\\n*** End Patch\\n\"}",
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: null,
        },
        {
          id: "chatcmpl_tool",
          object: "chat.completion.chunk",
          created: 456,
          model: "deepseek-v4-pro",
          choices: [],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        },
        "[DONE]",
      ]);
      return;
    }

    if (req.url === "/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [] }));
    }
  });

  const upstreamUrl = await upstream.listen();
  const bridge = createBridgeServer({ upstreamBaseUrl: upstreamUrl });
  const address = await bridge.listen(0);
  const baseUrl = `http://${address.address}:${address.port}`;

  const response = await fetch(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer test-key",
    },
    body: JSON.stringify({
      model: "deepseek-v4-pro",
      stream: true,
      input: "patch it",
      tools: [
        {
          type: "custom",
          name: "apply_patch",
          description: "Apply a patch.",
        },
      ],
    }),
  });

  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /event: response\.output_item\.done/);
  assert.match(text, /"type":"custom_tool_call"/);
  assert.match(text, /"name":"apply_patch"/);
  assert.match(text, /\*\*\* Begin Patch/);

  await bridge.close();
  await upstream.close();
});
