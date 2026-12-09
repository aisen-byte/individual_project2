import { SYSTEM_PROMPT, buildUserPrompt } from "./_shared/prompt.mjs";
import { demoResult } from "./_shared/demo.mjs";

const API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
const MODEL = process.env.GEMINI_MODEL || "gemini-4-hydrogen";
const DEMO_MODE = process.env.DEMO_MODE === "1";
const DEMO_FALLBACK = process.env.DEMO_FALLBACK !== "0";

const MAX_IMAGES = 3;
const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED = new Set(["image/jpeg", "image/png", "image/webp"]);

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function ndjsonFromText(text, extraHeaders = {}) {
  const body = JSON.stringify({ t: text }) + "\n" + JSON.stringify({ done: true }) + "\n";
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function demoResponse(reason) {
  return ndjsonFromText(JSON.stringify(demoResult), {
    "x-lookfinder-demo": reason,
  });
}

function extractText(block) {
  let text = "";
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      continue;
    }
    if (obj.error) throw new Error(obj.error.message || "gemini_error");
    const parts = obj?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (typeof part?.text === "string") text += part.text;
      }
    }
  }
  return text;
}

export default async (req) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { "content-type": "text/plain; charset=utf-8", allow: "POST" },
    });
  }

  let form;
  try {
    form = await req.formData();
  } catch {
    return json(400, { error: "bad_request" });
  }

  const files = form.getAll("image").filter((f) => f && typeof f === "object" && "arrayBuffer" in f);
  if (!files.length) return json(400, { error: "bad_request" });
  if (files.length > MAX_IMAGES) files.length = MAX_IMAGES;

  const images = [];
  for (const file of files) {
    const type = String(file.type || "").toLowerCase();
    if (!ALLOWED.has(type)) return json(400, { error: "bad_request" });
    const buf = Buffer.from(await file.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES) return json(400, { error: "bad_request" });
    images.push({ type, data: buf.toString("base64") });
  }

  const season = String(form.get("season") || "").slice(0, 300);
  const style = String(form.get("style") || "").slice(0, 300);
  const pmin = String(form.get("pmin") || "").replace(/\D/g, "").slice(0, 9);
  const pmax = String(form.get("pmax") || "").replace(/\D/g, "").slice(0, 9);

  if (DEMO_MODE || !API_KEY) {
    return demoResponse(DEMO_MODE ? "forced" : "no_key");
  }

  const userPrompt = buildUserPrompt({
    season,
    style,
    pmin,
    pmax,
    imageCount: images.length,
  });

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}` +
    `:streamGenerateContent?alt=sse`;

  let upstream;
  try {
    upstream = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [
          {
            role: "user",
            parts: [
              { text: userPrompt },
              ...images.map((img) => ({
                inlineData: { mimeType: img.type, data: img.data },
              })),
            ],
          },
        ],
        generationConfig: {
          temperature: 0.15,
          topP: 0.85,
          maxOutputTokens: 8192,
          responseMimeType: "application/json",
        },
      }),
    });
  } catch {
    if (DEMO_FALLBACK) return demoResponse("network");
    return json(502, { error: "failed" });
  }

  if (!upstream.ok) {
    const status = upstream.status;
    let detail = "";
    try {
      detail = await upstream.text();
    } catch {}
    console.error("Gemini error", status, detail.slice(0, 500));

    if (status === 429) return json(429, { error: "rate_limited" });
    if (status === 400 || status === 403) {
      if (DEMO_FALLBACK) return demoResponse("api_error");
      return json(502, { error: "failed" });
    }
    if (DEMO_FALLBACK) return demoResponse("api_error");
    return json(502, { error: "failed" });
  }

  if (!upstream.body) {
    if (DEMO_FALLBACK) return demoResponse("empty");
    return json(502, { error: "failed" });
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const reader = upstream.body.getReader();

  const stream = new ReadableStream({
    async start(controller) {
      let buffer = "";
      let got = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
          const blocks = buffer.split("\n\n");
          buffer = blocks.pop() || "";
          for (const block of blocks) {
            const text = extractText(block);
            if (text) {
              got = true;
              controller.enqueue(encoder.encode(JSON.stringify({ t: text }) + "\n"));
            }
          }
        }
        if (buffer.trim()) {
          const text = extractText(buffer);
          if (text) {
            got = true;
            controller.enqueue(encoder.encode(JSON.stringify({ t: text }) + "\n"));
          }
        }
        if (!got) {
          controller.enqueue(encoder.encode(JSON.stringify({ error: "empty" }) + "\n"));
        } else {
          controller.enqueue(encoder.encode(JSON.stringify({ done: true }) + "\n"));
        }
      } catch (error) {
        console.error("Stream error", error);
        controller.enqueue(encoder.encode(JSON.stringify({ error: "failed" }) + "\n"));
      } finally {
        controller.close();
        try {
          await reader.cancel();
        } catch {}
      }
    },
    cancel() {
      try {
        reader.cancel();
      } catch {}
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
};

export const config = {
  path: "/api/analyze",
};
