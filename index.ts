import { launch, type BrowserWorker } from "@cloudflare/playwright";

interface Env {
  BROWSER: BrowserWorker;
}

const TIMEOUT_MS = 30000;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "GET") {
      return json({ error: "Método não permitido" }, 405);
    }

    const { searchParams } = new URL(request.url);
    const target = searchParams.get("url");
    const format = searchParams.get("format") ?? "png";

    if (!target) {
      return json({ error: "Informe o parâmetro ?url=https://exemplo.com" }, 400);
    }

    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      return json({ error: "URL inválida" }, 400);
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return json({ error: "Apenas http e https são permitidos" }, 400);
    }

    if (format !== "png" && format !== "json") {
      return json({ error: "format deve ser png ou json" }, 400);
    }

    const browser = await launch(env.BROWSER);

    try {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 720 },
      });

      await page.goto(parsed.toString(), {
        waitUntil: "networkidle",
        timeout: TIMEOUT_MS,
      });

      if (format === "json") {
        const title = await page.title();
        const content = await page.evaluate(() => document.body?.innerText ?? "");
        return json({
          url: page.url(),
          title,
          text: content.slice(0, 20000),
        });
      }

      const screenshot = await page.screenshot({
        type: "png",
        fullPage: true,
      });

      return new Response(screenshot, {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      return json(
        { error: "Falha ao processar a página", detalhe: String(error) },
        500
      );
    } finally {
      await browser.close();
    }
  },
};
