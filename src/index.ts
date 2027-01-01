import { launch, type BrowserWorker } from "@cloudflare/playwright";

interface Env {
  BROWSER: BrowserWorker;
}

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

const TIMEOUT_MS = 30000;
const MAX_TEXT = 20000;
const PROTOCOL_VERSION = "2025-06-18";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
};

const URL_SCHEMA = {
  type: "object",
  properties: {
    url: { type: "string", description: "URL http ou https da página" },
  },
  required: ["url"],
  additionalProperties: false,
};

const TOOLS = [
  {
    name: "screenshot",
    description: "Abre uma URL http ou https no navegador e retorna uma captura de tela PNG da página inteira.",
    inputSchema: URL_SCHEMA,
  },
  {
    name: "get_text",
    description: "Abre uma URL http ou https no navegador e retorna o título e o texto visível da página.",
    inputSchema: URL_SCHEMA,
  },
];

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS, ...extra },
  });
}

function parseTargetUrl(value: unknown): URL {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Informe uma URL válida");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("URL inválida");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Apenas http e https são permitidos");
  }
  return parsed;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function withPage<T>(env: Env, target: URL, fn: (page: any) => Promise<T>): Promise<T> {
  const browser = await launch(env.BROWSER);
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto(target.toString(), { waitUntil: "networkidle", timeout: TIMEOUT_MS });
    return await fn(page);
  } finally {
    await browser.close();
  }
}

async function runTool(name: string, args: Record<string, unknown>, env: Env) {
  try {
    const target = parseTargetUrl(args?.url);

    if (name === "screenshot") {
      const image = await withPage(env, target, (page) =>
        page.screenshot({ type: "png", fullPage: true })
      );
      return {
        content: [{ type: "image", data: toBase64(new Uint8Array(image)), mimeType: "image/png" }],
      };
    }

    if (name === "get_text") {
      const result = await withPage(env, target, async (page) => ({
        url: page.url(),
        title: await page.title(),
        text: String(await page.evaluate(() => document.body?.innerText ?? "")),
      }));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ...result, text: result.text.slice(0, MAX_TEXT) }),
          },
        ],
      };
    }

    return { isError: true, content: [{ type: "text", text: `Ferramenta desconhecida: ${name}` }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: `Falha: ${String(error)}` }] };
  }
}

async function handleRpc(msg: JsonRpcRequest, env: Env): Promise<object | null> {
  if (msg.id === undefined) {
    return null;
  }
  const id = msg.id;
  const params = (msg.params ?? {}) as Record<string, any>;

  switch (msg.method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "playwright-worker", version: "1.0.0" },
        },
      };
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    case "tools/call": {
      const name = String(params.name ?? "");
      if (!TOOLS.some((t) => t.name === name)) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: `Ferramenta desconhecida: ${name}` } };
      }
      const result = await runTool(name, (params.arguments ?? {}) as Record<string, unknown>, env);
      return { jsonrpc: "2.0", id, result };
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "Método não encontrado" } };
  }
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return json({ error: "Use POST" }, 405, { Allow: "POST, OPTIONS" });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido" } }, 400);
  }

  if (Array.isArray(body)) {
    const responses = (
      await Promise.all(body.map((m) => handleRpc(m as JsonRpcRequest, env)))
    ).filter((r): r is object => r !== null);
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: CORS_HEADERS });
    }
    return json(responses);
  }

  const response = await handleRpc(body as JsonRpcRequest, env);
  if (response === null) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  return json(response);
}

async function handleLegacy(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") {
    return json({ error: "Método não permitido" }, 405);
  }

  const { searchParams } = new URL(request.url);
  const format = searchParams.get("format") ?? "png";

  if (format !== "png" && format !== "json") {
    return json({ error: "format deve ser png ou json" }, 400);
  }

  let target: URL;
  try {
    target = parseTargetUrl(searchParams.get("url"));
  } catch (error) {
    return json({ error: String(error).replace("Error: ", "") }, 400);
  }

  try {
    if (format === "json") {
      const result = await withPage(env, target, async (page) => ({
        url: page.url(),
        title: await page.title(),
        text: String(await page.evaluate(() => document.body?.innerText ?? "")),
      }));
      return json({ ...result, text: result.text.slice(0, MAX_TEXT) });
    }

    const image = await withPage(env, target, (page) =>
      page.screenshot({ type: "png", fullPage: true })
    );
    return new Response(image, {
      headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
    });
  } catch (error) {
    return json({ error: "Falha ao processar a página", detalhe: String(error) }, 500);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      return handleMcp(request, env);
    }
    if (pathname === "/") {
      return handleLegacy(request, env);
    }
    return json({ error: "Não encontrado" }, 404);
  },
};
