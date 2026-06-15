import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";

const root = process.cwd();
loadEnv(".env.local");
loadEnv(".env");

const port = Number(process.env.PORT || 3000);
const model = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
const groqApiKey = process.env.GROQ_API_KEY;

const personaOnContext = `
PersonaOn is a meeting tool for people who live in back-to-back calls: founders, investors, recruiters, and operators.
Before each meeting it gives a sharp brief: who the user is meeting, what they likely want, and where the relationship left off.
After the meeting it turns the conversation into a follow-up that compounds, so meetings become searchable memory instead of scattered notes.
The more someone uses PersonaOn, the more it adapts to how they work.
`;

const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg"
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "POST" && url.pathname === "/api/generate") {
      return await handleGenerate(req, res);
    }

    if (req.method === "POST" && url.pathname === "/api/extract-file") {
      return await handleExtractFile(req, res);
    }

    if (req.method !== "GET") {
      return sendJson(res, 405, { error: "Method not allowed" });
    }

    const requested = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    const filePath = resolve(join(root, requested));

    if (!filePath.startsWith(root)) {
      return sendJson(res, 403, { error: "Forbidden" });
    }

    if (!existsSync(filePath)) {
      return sendJson(res, 404, { error: "Not found" });
    }

    const body = await readFile(filePath);
    res.writeHead(200, { "content-type": mime[extname(filePath)] || "application/octet-stream" });
    res.end(body);
  } catch (error) {
    console.error(error);
    sendJson(res, 500, { error: "Server error" });
  }
}).listen(port, () => {
  console.log(`PersonaOn automation running at http://localhost:${port}`);
});

async function handleGenerate(req, res) {
  if (!groqApiKey) {
    return sendJson(res, 500, { error: "Missing GROQ_API_KEY in .env.local" });
  }

  const body = await readJsonBody(req);
  const blog = String(body.blog || "").trim();
  const platform = body.platform ? String(body.platform).toLowerCase() : "all";
  const tone = body.tone ? String(body.tone).toLowerCase() : "conversational";

  if (blog.length < 80) {
    return sendJson(res, 400, { error: "Paste or upload a longer blog before generating posts." });
  }

  const preparedBlog = prepareBlogForModel(blog);
  const prompt = buildPrompt(preparedBlog.text, platform, tone, preparedBlog.wasCondensed);

  const groqResponse = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "authorization": `Bearer ${groqApiKey}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model,
      temperature: 0.82,
      max_tokens: platform === "all" ? 1600 : 1100,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: "You are a senior social strategist for B2B SaaS. Return valid JSON only. Do not use markdown fences."
        },
        {
          role: "user",
          content: prompt
        }
      ]
    })
  });

  const payload = await groqResponse.json().catch(() => ({}));

  if (!groqResponse.ok) {
    return sendJson(res, groqResponse.status, {
      error: payload.error?.message || "Groq generation failed."
    });
  }

  const content = payload.choices?.[0]?.message?.content;
  const parsed = parseModelJson(content);

  if (!parsed) {
    return sendJson(res, 502, { error: "Groq returned malformed JSON. Try regenerate." });
  }

  return sendJson(res, 200, normalizeResult(parsed));
}

async function handleExtractFile(req, res) {
  const body = await readJsonBody(req, 16_000_000);
  const fileName = String(body.fileName || "uploaded-file").toLowerCase();
  const base64 = String(body.contentBase64 || "");

  if (!base64) {
    return sendJson(res, 400, { error: "No file content received." });
  }

  const buffer = Buffer.from(base64, "base64");
  if (buffer.length > 12_000_000) {
    return sendJson(res, 413, { error: "File is too large. Use a file under 12 MB." });
  }

  let text = "";
  if (fileName.endsWith(".txt") || fileName.endsWith(".md")) {
    text = buffer.toString("utf8");
  } else if (fileName.endsWith(".pdf")) {
    text = extractPdfText(buffer);
  } else if (fileName.endsWith(".docx")) {
    text = extractDocxText(buffer);
  } else if (fileName.endsWith(".doc")) {
    text = extractLegacyDocText(buffer);
  } else {
    return sendJson(res, 400, { error: "Upload a PDF, DOC, DOCX, TXT, or MD file." });
  }

  text = cleanExtractedText(text);

  if (text.length < 80 || !isReadableEnglishText(text)) {
    return sendJson(res, 422, {
      error: "I could not extract clean readable English text from this file. If it is a scanned PDF, export it with selectable text or paste the blog text."
    });
  }

  return sendJson(res, 200, {
    fileName,
    characters: text.length,
    text
  });
}

function prepareBlogForModel(blog) {
  const clean = cleanExtractedText(blog);
  const maxChars = 6200;

  if (clean.length <= maxChars) {
    return { text: clean, wasCondensed: false };
  }

  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map(sentence => sentence.trim())
    .filter(sentence => sentence.length > 40);

  const keywords = [
    "meeting", "meetings", "founder", "investor", "recruiter", "operator",
    "memory", "context", "follow-up", "follow up", "notes", "calls",
    "relationship", "conversation", "decision", "action", "productivity",
    "personaon", "ai", "workflow", "customer", "team"
  ];

  const scored = sentences.map((sentence, index) => {
    const lower = sentence.toLowerCase();
    const keywordScore = keywords.reduce((score, keyword) => score + (lower.includes(keyword) ? 3 : 0), 0);
    const positionScore = index < 8 ? 8 : index > sentences.length - 8 ? 5 : 0;
    const lengthScore = sentence.length > 90 && sentence.length < 360 ? 2 : 0;
    return { sentence, index, score: keywordScore + positionScore + lengthScore };
  });

  const selected = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 28)
    .sort((a, b) => a.index - b.index)
    .map(item => item.sentence);

  const opening = clean.slice(0, 1100);
  const ending = clean.slice(-800);
  const digest = [
    "Long blog digest prepared for the model to stay within Groq on-demand TPM limits.",
    "Opening section:",
    opening,
    "Most relevant extracted sections:",
    selected.join("\n"),
    "Closing section:",
    ending
  ].join("\n\n");

  return {
    text: digest.slice(0, maxChars),
    wasCondensed: true
  };
}

function buildPrompt(blog, platform, tone, wasCondensed) {
  const platformInstruction = platform === "all"
    ? "Generate posts for Instagram, X, LinkedIn, and Reddit."
    : `Regenerate only the ${platform} post, but still include the full JSON shape.`;
  const toneInstruction = {
    formal: "formal, polished, credible, and executive-friendly without becoming stiff",
    trendy: "trendy, punchy, culturally current, and energetic without sounding forced",
    conversational: "conversational, warm, direct, and human",
    bold: "bold, sharp, confident, and opinionated without exaggeration",
    educational: "educational, clear, useful, and insight-led",
    founder: "founder-led, practical, reflective, and written like someone building in public"
  }[tone] || "conversational, warm, direct, and human";

  return `
${personaOnContext}

Analyze this blog and convert it into PersonaOn social content.

${platformInstruction}

Blog handling:
- ${wasCondensed ? "This is a condensed digest of a long uploaded blog. Treat it as representative source material and preserve the main argument." : "This is the full blog text."}

Requested tone:
- ${toneInstruction}

Content rules:
- Make the content relevant to the blog and naturally connected to PersonaOn.
- Every post must follow this narrative flow:
  1. Start with a strong, catchy first line that creates curiosity.
  2. Move into a conversational, engaging explanation that keeps attention.
  3. Connect the idea naturally to PersonaOn and its meeting-memory value.
  4. End with a clear CTA such as "Explore PersonaOn at personaon.com" or "Try PersonaOn at personaon.com".
- Keep the tone highly positive, human, useful, and attention grabbing.
- Avoid generic AI hype, stiff corporate phrasing, and obvious sales language.
- Avoid phrases that sound AI-generated, such as "in today's fast-paced world", "game-changer", or "unlock your potential".
- Match length and native behavior by platform.
- Instagram: energetic caption, clear takeaway, line breaks, relevant hashtags, and a CTA.
- X: concise, sharp, can be a short thread, minimal hashtags, and a CTA.
- LinkedIn: professional-human, strong hook, context, insight, PersonaOn angle, 3-5 hashtags.
- Reddit: native discussion tone, less promotional, title and body, asks for opinions, and mention PersonaOn lightly near the end.

Return exactly this JSON shape:
{
  "analysis": {
    "topic": "",
    "audience": "",
    "keyTakeaways": [],
    "personaOnAngle": "",
    "suggestedTone": ""
  },
  "posts": {
    "instagram": {
      "hook": "",
      "content": "",
      "hashtags": []
    },
    "x": {
      "content": "",
      "hashtags": []
    },
    "linkedin": {
      "content": "",
      "hashtags": []
    },
    "reddit": {
      "title": "",
      "body": ""
    }
  }
}

Blog:
${blog}
`;
}

function extractPdfText(buffer) {
  const raw = buffer.toString("latin1");
  const chunks = [];
  const streamRegex = /<<(?:.|\n|\r)*?>>\s*stream\r?\n?([\s\S]*?)\r?\n?endstream/g;
  let match;

  while ((match = streamRegex.exec(raw))) {
    const headerStart = raw.lastIndexOf("<<", match.index);
    const header = headerStart >= 0 ? raw.slice(headerStart, match.index + 2) : "";
    const streamBuffer = Buffer.from(match[1], "latin1");

    if (/FlateDecode/.test(header)) {
      try {
        chunks.push(inflateSync(streamBuffer).toString("latin1"));
      } catch {
        try {
          chunks.push(inflateRawSync(streamBuffer).toString("latin1"));
        } catch {
          chunks.push(match[1]);
        }
      }
    } else {
      chunks.push(match[1]);
    }
  }

  const source = chunks.length ? chunks.join("\n") : raw;
  const textParts = [];
  const literalRegex = /\((?:\\.|[^\\)])*\)\s*T[Jj]/g;
  const arrayRegex = /\[(.*?)\]\s*TJ/gs;

  for (const item of source.match(literalRegex) || []) {
    textParts.push(decodePdfString(item.replace(/\)\s*T[Jj]$/, "").slice(1)));
  }

  for (const item of source.matchAll(arrayRegex)) {
    for (const text of item[1].match(/\((?:\\.|[^\\)])*\)/g) || []) {
      textParts.push(decodePdfString(text.slice(1, -1)));
    }
  }

  return textParts.length ? textParts.join(" ") : source;
}

function decodePdfString(value) {
  return value
    .replace(/\\([nrtbf()\\])/g, (_, char) => ({
      n: "\n",
      r: "\r",
      t: "\t",
      b: "\b",
      f: "\f",
      "(": "(",
      ")": ")",
      "\\": "\\"
    })[char] || char)
    .replace(/\\([0-7]{1,3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

function extractDocxText(buffer) {
  const files = unzipEntries(buffer);
  const documentXml = files["word/document.xml"];
  if (!documentXml) return "";

  return documentXml
    .toString("utf8")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<\/w:tab>/g, "\t")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function unzipEntries(buffer) {
  const entries = {};
  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (eocdOffset === -1) return entries;

  const centralDirectorySize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16);
  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  let offset = centralDirectoryOffset;

  while (offset < centralDirectoryEnd && buffer.readUInt32LE(offset) === 0x02014b50) {
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const fileNameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const fileName = buffer.slice(offset + 46, offset + 46 + fileNameLength).toString("utf8");

    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      offset += 46 + fileNameLength + extraLength + commentLength;
      continue;
    }

    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    const data = buffer.slice(dataStart, dataEnd);

    if (method === 0) {
      entries[fileName] = data;
    } else if (method === 8) {
      entries[fileName] = inflateRawSync(data);
    }

    offset += 46 + fileNameLength + extraLength + commentLength;
  }

  return entries;
}

function findEndOfCentralDirectory(buffer) {
  const minOffset = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  return -1;
}

function extractLegacyDocText(buffer) {
  const utf16 = buffer.toString("utf16le");
  const latin = buffer.toString("latin1");
  const readableUtf16 = (utf16.match(/[A-Za-z0-9][\w\s.,;:'"!?()/-]{20,}/g) || []).join(" ");
  const readableLatin = (latin.match(/[A-Za-z0-9][\w\s.,;:'"!?()/-]{20,}/g) || []).join(" ");
  return readableUtf16.length > readableLatin.length ? readableUtf16 : readableLatin;
}

function cleanExtractedText(text) {
  return String(text || "")
    .replace(/\u0000/g, " ")
    .replace(/[^\x09\x0A\x0D\x20-\x7E\u2018\u2019\u201C\u201D\u2013\u2014]/g, " ")
    .replace(/[□�]{1,}/g, " ")
    .replace(/[^\S\r\n]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isReadableEnglishText(text) {
  const sample = String(text || "").slice(0, 5000);
  if (!sample) return false;

  const letters = (sample.match(/[A-Za-z]/g) || []).length;
  const spaces = (sample.match(/\s/g) || []).length;
  const commonWords = (sample.match(/\b(the|and|for|with|you|your|this|that|meeting|blog|team|from|into|what|how|are|is|to|of|in)\b/gi) || []).length;
  const oddChars = (sample.match(/[^\x09\x0A\x0D\x20-\x7E\u2018\u2019\u201C\u201D\u2013\u2014]/g) || []).length;
  const alphaRatio = letters / Math.max(sample.length, 1);
  const oddRatio = oddChars / Math.max(sample.length, 1);

  return alphaRatio > 0.45 && spaces > 20 && commonWords > 8 && oddRatio < 0.02;
}

function normalizeResult(value) {
  const empty = {
    analysis: {
      topic: "",
      audience: "",
      keyTakeaways: [],
      personaOnAngle: "",
      suggestedTone: ""
    },
    posts: {
      instagram: { hook: "", content: "", hashtags: [] },
      x: { content: "", hashtags: [] },
      linkedin: { content: "", hashtags: [] },
      reddit: { title: "", body: "" }
    }
  };

  return {
    analysis: { ...empty.analysis, ...(value.analysis || {}) },
    posts: {
      instagram: { ...empty.posts.instagram, ...(value.posts?.instagram || {}) },
      x: { ...empty.posts.x, ...(value.posts?.x || {}) },
      linkedin: { ...empty.posts.linkedin, ...(value.posts?.linkedin || {}) },
      reddit: { ...empty.posts.reddit, ...(value.posts?.reddit || {}) }
    }
  };
}

function parseModelJson(content) {
  if (!content) return null;
  try {
    return JSON.parse(content);
  } catch {
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

function readJsonBody(req, maxBytes = 1_200_000) {
  return new Promise((resolveBody, rejectBody) => {
    let data = "";
    req.on("data", chunk => {
      data += chunk;
      if (data.length > maxBytes) {
        req.destroy();
        rejectBody(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      try {
        resolveBody(JSON.parse(data || "{}"));
      } catch {
        rejectBody(new Error("Invalid JSON"));
      }
    });
    req.on("error", rejectBody);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function loadEnv(fileName) {
  const path = join(root, fileName);
  if (!existsSync(path)) return;

  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const rawValue = trimmed.slice(eq + 1).trim();
    const value = rawValue.replace(/^["']|["']$/g, "");
    if (!process.env[key]) process.env[key] = value;
  }
}
