// A tiny local relay used by the integration tests: OpenAI-style model list,
// a Sub2API-style /v1/usage endpoint and a streaming chat completions endpoint.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const GOOD_KEY = "sk-good";
export const RELAY_MODELS = ["claude-opus-5-5", "deepseek-flash", "gemini-4-hydrogen", "gpt-6.2-sol", "text-embedding-3-large"];

export async function startRelay(): Promise<{ url: string; server: Server; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const auth = req.headers.authorization ?? "";
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (auth !== `Bearer ${GOOD_KEY}`) return json(401, { error: { message: "invalid key" } });
    if (req.method === "GET" && req.url === "/v1/models") return json(200, { object: "list", data: RELAY_MODELS.map((id) => ({ id, object: "model" })) });
    if (req.method === "GET" && req.url === "/v1/usage") return json(200, { isValid: true, remaining: 42.5, unit: "USD", planName: "wallet" });
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null = null, usage?: object) =>
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
      chunk({ role: "assistant", content: "" });
      setTimeout(() => {
        chunk({ content: "pong" });
        chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 });
        res.end("data: [DONE]\n\n");
      }, 20);
      return;
    }
    json(404, { error: { message: "not found" } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, requests };
}
