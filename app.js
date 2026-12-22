/* ========= StoryChat v2.2 — قاعدة البيانات المحلية IndexedDB ========= */
const DB_NAME = "StoryChatV2DB";
const DB_VERSION = 1;
let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains("settings")) d.createObjectStore("settings", { keyPath: "key" });
      if (!d.objectStoreNames.contains("characters")) d.createObjectStore("characters", { keyPath: "id" });
    };
    req.onsuccess = (e) => { db = e.target.result; resolve(db); };
    req.onerror = (e) => reject(e.target.error);
  });
}

function dbGetAll(store) {
  return new Promise((res, rej) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

function dbPut(store, val) {
  return new Promise((res, rej) => {
    const tx = db.transaction(store, "readwrite");
    const req = tx.objectStore(store).put(val);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

function dbDelete(store, key) {
  return new Promise((res, rej) => {
    const tx = db.transaction(store, "readwrite");
    const req = tx.objectStore(store).delete(key);
    req.onsuccess = () => res();
    req.onerror = () => rej(req.error);
  });
}

/* ========= الحالة العامة وأدوات الأمان ========= */
const SAFE_FALLBACK_AVATAR =
  typeof DEFAULT_AVATAR !== "undefined"
    ? DEFAULT_AVATAR
    : "data:image/svg+xml;utf8," + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect width="120" height="120" rx="60" fill="#7c5cff"/></svg>'
      );

function getFallbackAvatar(letter) {
  if (typeof makeAvatar === "function") return makeAvatar(letter || "ق", "#7c5cff", "#312e81");
  return SAFE_FALLBACK_AVATAR;
}

const DEFAULT_GOOGLE_MODELS = [
  "gemma-4-31b-it",
  "gemma-4-26b-a4b-it",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite"
];

const DEFAULT_DEEP_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3-flash",
  "gemini-2.5-flash",
  "gemini-3.5-flash-lite"
];

const DEFAULT_EMBED_MODELS = [
  "gemini-embedding-001",
  "text-embedding-004"
];

const DEFAULT_TTS_MODELS = [
  "gemini-2.5-flash-preview-tts",
  "gemini-2.5-flash-tts",
  "gemini-3.1-flash-tts",
  "gemini-3.8-flash-tts",
  "gemini-3.8-flash-lite-tts"
];

let state = {
  settings: {
    userName: "أحمد",
    userBio: "طالب جامعي، هادئ وذكي ولا ينخدع بسهولة.",
    googleKey: "",
    googleModel: "gemma-4-31b-it",
    discoveredModels: [],
    discoveredDeepModels: [],
    discoveredEmbedModels: [],
    discoveredTtsModels: [],
    windowSize: 16,
    orKey: "",
    orModel: "deepseek/deepseek-chat-v3-0324:free",
    autoRoute: false
  },
  characters: [],
  currentCharId: null,
  activeFilter: "all",
  engine: "google",
  deepMode: false,
  isBusy: false
};

let activeController = null;
let currentAudio = null;
let currentAudioBtn = null;
const ttsAudioCache = new Map();
const $ = (id) => document.getElementById(id);

/* ========= fetch بمؤقت انتظار + دعم الإيقاف اليدوي الفوري ========= */
async function fetchWithTimeout(url, options = {}, timeoutMs = 45000, externalSignal = null) {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) {
      const e = new Error("تم إيقاف الطلب يدوياً.");
      e.isUserAbort = true;
      throw e;
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === "AbortError") {
      if (externalSignal && externalSignal.aborted) {
        const e = new Error("تم إيقاف الطلب يدوياً.");
        e.isUserAbort = true;
        throw e;
      }
      throw new Error("انتهت مهلة الانتظار — الشبكة بطيئة أو النموذج استغرق وقتاً طويلاً.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

/* ========= تصنيف واكتشاف نماذج Google (يومي + عميق + RAG + صوت TTS) ========= */
function rankGoogleModels(names) {
  const priority = [
    "gemma-4-31b",
    "gemma-4-26b",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-2.5-flash-lite",
    "gemma-3-27b",
    "gemini-2.5-flash",
    "gemini-3-flash"
  ];
  const score = (n) => {
    const idx = priority.findIndex((p) => n.includes(p));
    if (idx !== -1) return idx;
    if (n.includes("gemma")) return 20;
    if (n.includes("flash-lite")) return 25;
    if (n.includes("flash")) return 30;
    return 50;
  };
  return [...new Set(names)].sort((a, b) => score(a) - score(b));
}

function rankDeepModels(names) {
  const blocked = ["neon", "carbon", "pro", "2.0-flash", "2-flash", "tts", "embedding", "image", "live", "nano", "gemma"];
  const filtered = names.filter((n) => {
    const low = n.toLowerCase();
    return !blocked.some((b) => low.includes(b));
  });
  const priority = [
    "helium",
    "hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3-flash",
    "gemini-2.5-flash",
    "gemini-3.5-flash-lite"
  ];
  const score = (n) => {
    const low = n.toLowerCase();
    const idx = priority.findIndex((p) => low.includes(p));
    if (idx !== -1) return idx;
    if (low.includes("flash") && !low.includes("lite")) return 15;
    return 40;
  };
  return [...new Set(filtered)].sort((a, b) => score(a) - score(b));
}

function rankEmbedModels(names) {
  const priority = ["gemini-embedding-2", "gemini-embedding-1", "gemini-embedding-001", "gemini-embedding", "text-embedding-004"];
  const score = (n) => {
    const low = n.toLowerCase();
    const idx = priority.findIndex((p) => low.includes(p));
    return idx !== -1 ? idx : 30;
  };
  return [...new Set(names)].sort((a, b) => score(a) - score(b));
}

function rankTtsModels(names) {
  const priority = ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts", "gemini-3.1-flash-tts", "gemini-2.5-flash-tts", "gemini-2.5-flash-preview-tts"];
  const score = (n) => {
    const low = n.toLowerCase();
    const idx = priority.findIndex((p) => low.includes(p));
    return idx !== -1 ? idx : 30;
  };
  return [...new Set(names)].sort((a, b) => score(a) - score(b));
}

function populateGoogleModelSelect(models, selected) {
  const sel = $("input-google-model");
  if (!sel) return;
  const list = models && models.length ? models : DEFAULT_GOOGLE_MODELS;
  sel.innerHTML = "";
  for (const m of list) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = m;
    sel.appendChild(opt);
  }
  if (selected && list.includes(selected)) {
    sel.value = selected;
  } else if (list.length) {
    sel.value = list[0];
  }
}

let silentDiscoveryDone = false;

async function discoverGoogleCapabilities(apiKey, saveToDB = true) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
  const res = await fetchWithTimeout(url, { method: "GET" }, 18000);
  const data = await res.json();

  if (!res.ok) {
    throw new Error(data.error?.message || `خطأ (${res.status}) — تأكد من صحة المفتاح.`);
  }

  const all = data.models || [];
  const genNames = all
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""));

  const chatModels = rankGoogleModels(
    genNames.filter((n) => {
      const low = n.toLowerCase();
      return !low.includes("embedding") && !low.includes("tts") && !low.includes("image") && !low.includes("live");
    })
  );

  const deepModels = rankDeepModels(genNames);

  const embedModels = rankEmbedModels(
    all
      .filter((m) => {
        const methods = m.supportedGenerationMethods || [];
        return methods.includes("embedContent") || m.name.toLowerCase().includes("embedding");
      })
      .map((m) => m.name.replace(/^models\//, ""))
  );

  const ttsModels = rankTtsModels(
    genNames.filter((n) => n.toLowerCase().includes("tts"))
  );

  state.settings.discoveredModels = chatModels;
  state.settings.discoveredDeepModels = deepModels;
  state.settings.discoveredEmbedModels = embedModels;
  state.settings.discoveredTtsModels = ttsModels;
  silentDiscoveryDone = true;

  if (saveToDB) {
    await dbPut("settings", { key: "main", value: state.settings });
  }

  return { chatModels, deepModels, embedModels, ttsModels };
}

async function ensureCapabilitiesDiscovered() {
  const key = (state.settings.googleKey || "").trim();
  if (!key || silentDiscoveryDone) return;
  const missing =
    !state.settings.discoveredEmbedModels?.length ||
    !state.settings.discoveredTtsModels?.length ||
    !state.settings.discoveredDeepModels?.length;
  if (!missing) {
    silentDiscoveryDone = true;
    return;
  }
  try {
    await discoverGoogleCapabilities(key, true);
  } catch (_) {
    silentDiscoveryDone = true;
  }
}

async function testGoogleKeyAndFetchModels() {
  const key = $("input-google-key").value.trim();
  const box = $("google-test-status");
  box.classList.remove("hidden", "ok", "err");

  if (!key) {
    box.classList.add("err");
    box.textContent = "ألصق مفتاح Google AI Studio أولاً ثم اضغط فحص.";
    return;
  }

  box.textContent = "⏳ جارٍ فحص المفتاح واكتشاف نماذج الدردشة والمشهد العميق والذاكرة (RAG) والصوت (TTS)...";
  $("btn-test-google").disabled = true;

  try {
    const found = await discoverGoogleCapabilities(key, false);
    if (!found.chatModels.length) {
      throw new Error("المفتاح يعمل لكن لم تُرجع القائمة نماذج نصية متاحة.");
    }
    populateGoogleModelSelect(found.chatModels, state.settings.googleModel);
    state.settings.googleModel = $("input-google-model").value;

    box.classList.add("ok");
    box.textContent =
      `✅ المفتاح شغال! تم اكتشاف: ${found.chatModels.length} نموذج دردشة • ` +
      `${found.deepModels.length} نموذج عميق ⭐ • ` +
      `${found.embedModels.length} نموذج ذاكرة RAG 🧠 • ` +
      `${found.ttsModels.length} نموذج صوت 🔊. اضغط «حفظ الإعدادات» لتثبيتها.`;
  } catch (err) {
    box.classList.add("err");
    box.textContent = `❌ فشل الفحص: ${err.message}`;
  } finally {
    $("btn-test-google").disabled = false;
  }
}

/* ========= محرك الذاكرة الدلالية (RAG + Cosine Similarity) عبر Gemini Embedding ========= */
function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    magA += x * x;
    magB += y * y;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom ? dot / denom : 0;
}

async function getTextEmbedding(text, timeoutMs = 8000) {
  const apiKey = (state.settings.googleKey || "").trim();
  if (!apiKey) return null;
  const clean = String(text || "").trim().slice(0, 750);
  if (clean.length < 4) return null;

  await ensureCapabilitiesDiscovered();

  const candidates = [
    ...(state.settings.discoveredEmbedModels || []),
    ...DEFAULT_EMBED_MODELS
  ].filter((v, i, a) => v && a.indexOf(v) === i).slice(0, 4);

  for (const model of candidates) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:embedContent?key=${encodeURIComponent(apiKey)}`;
    const payloads = [
      { content: { parts: [{ text: clean }] }, outputDimensionality: 256 },
      { content: { parts: [{ text: clean }] } }
    ];

    for (const payload of payloads) {
      try {
        const res = await fetchWithTimeout(
          url,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          },
          timeoutMs
        );
        if (res.status === 400 && payload.outputDimensionality) continue;
        if (!res.ok) break;
        const data = await res.json();
        const vec = data?.embedding?.values;
        if (Array.isArray(vec) && vec.length > 0) {
          // تقريب خفيف لتوفير مساحة IndexedDB على الهاتف
          return vec.map((v) => Math.round(v * 10000) / 10000);
        }
      } catch (_) {
        break;
      }
    }
  }
  return null;
}

function stripTagsForRag(text) {
  return String(text || "")
    .replace(/<mood>[\s\S]*?<\/mood>/gi, "")
    .replace(/<mind>[\s\S]*?<\/mind>/gi, "")
    .replace(/💭[^\n]*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function indexTurnToRAG(char, userText, aiText, msgIndex) {
  if (!(state.settings.googleKey || "").trim()) return false;
  const uClean = stripTagsForRag(userText).slice(0, 180);
  const aClean = stripTagsForRag(aiText).slice(0, 260);
  if (!uClean && !aClean) return false;

  const snippet = `${state.settings.userName || "المستخدم"}: ${uClean} | المشهد: ${aClean}`;
  const vec = await getTextEmbedding(snippet, 12000);
  if (!vec) return false;

  const liveChar = state.characters.find((x) => x.id === char.id) || char;
  if (!Array.isArray(liveChar.ragMemories)) liveChar.ragMemories = [];

  if (liveChar.ragMemories.some((m) => m.msgIndex === msgIndex)) return false;

  liveChar.ragMemories.push({
    msgIndex,
    text: snippet,
    vec,
    ts: Date.now()
  });

  // سقف ذكي 400 ذكرى مفهرسة لكل قصة (تغطي أكثر من 800-1200 رسالة دون إثقال الهاتف)
  if (liveChar.ragMemories.length > 400) {
    liveChar.ragMemories = liveChar.ragMemories.slice(-400);
  }

  await dbPut("characters", liveChar);
  return true;
}

async function recallRAGMemories(char, queryText) {
  if (!(state.settings.googleKey || "").trim()) return [];
  const memories = char.ragMemories || [];
  if (!memories.length) return [];

  const winSize = Math.max(8, parseInt(state.settings.windowSize, 10) || 16);
  const totalMsgs = (char.messages || []).length;
  const cutoffIdx = Math.max(0, totalMsgs - winSize);

  // نبحث فقط في الذكريات الأقدم من النافذة الحية حتى لا نكرر ما هو موجود أصلاً في السياق
  const olderMemories = memories.filter((m) => (m.msgIndex ?? 0) < cutoffIdx && Array.isArray(m.vec));
  if (!olderMemories.length) return [];

  const qVec = await getTextEmbedding(queryText, 5500);
  if (!qVec) return [];

  const scored = olderMemories
    .filter((m) => m.vec.length === qVec.length)
    .map((m) => ({ text: m.text, score: cosineSimilarity(qVec, m.vec) }))
    .filter((x) => x.score >= 0.56)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  return scored;
}

async function backfillRAGForCharacter(char, onProgress) {
  const visible = (char.messages || []).filter((m) => !m.hidden);
  if (visible.length < 2) return 0;

  if (!Array.isArray(char.ragMemories)) char.ragMemories = [];
  const existingIdx = new Set(char.ragMemories.map((m) => m.msgIndex));

  const pairs = [];
  for (let i = 0; i < char.messages.length - 1; i++) {
    const m1 = char.messages[i];
    const m2 = char.messages[i + 1];
    if (!m1.hidden && m1.role === "user" && m2.role === "ai" && !existingIdx.has(i + 1)) {
      pairs.push({ u: m1.text, a: m2.text, idx: i + 1 });
    }
  }

  // نفهرس حتى 25 زوجاً في المرة الواحدة لحماية حد الدقيقة
  const batch = pairs.slice(-25);
  let count = 0;
  for (let k = 0; k < batch.length; k++) {
    if (onProgress) onProgress(k + 1, batch.length);
    const ok = await indexTurnToRAG(char, batch[k].u, batch[k].a, batch[k].idx);
    if (ok) count++;
  }
  return count;
}

/* ========= محرك الصوت الواقعي (Gemini Neural TTS — 40 رسالة مجانية يومياً) ========= */
function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function pcm16ToWavBlob(pcmBytes, sampleRate = 24000, channels = 1) {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcmBytes.length, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, pcmBytes.length, true);

  return new Blob([header, pcmBytes], { type: "audio/wav" });
}

function prepareSpeechText(rawStoryText) {
  const lines = String(rawStoryText || "")
    .replace(/<mood>[\s\S]*?<\/mood>/gi, "")
    .replace(/<mind>[\s\S]*?<\/mind>/gi, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("💭") && !l.startsWith("أفكار ") && !l.startsWith("[أفكار"));

  // نفضّل قراءة أسطر الحوار، وإن لم توجد نقرأ النص المنظف من النجمتين
  const dialogueOnly = lines
    .filter((l) => !l.startsWith("*") && /^[^\n:*]{2,26}:/.test(l))
    .map((l) => l.replace(/^[^\n:*]{2,26}:\s*/, "").replace(/\*([^*]+)\*/g, "").trim())
    .filter(Boolean);

  const chosen = dialogueOnly.length ? dialogueOnly.join(" ... ") : lines.join(" ").replace(/\*/g, "");
  return chosen.replace(/\s+/g, " ").trim().slice(0, 620);
}

function stopCurrentAudio() {
  if (currentAudio) {
    try { currentAudio.pause(); } catch (_) {}
    currentAudio = null;
  }
  if (currentAudioBtn) {
    currentAudioBtn.textContent = "🔊 استماع";
    currentAudioBtn.disabled = false;
    currentAudioBtn = null;
  }
}

async function generateGeminiTTSAudioUrl(spokenText) {
  const apiKey = (state.settings.googleKey || "").trim();
  if (!apiKey) throw new Error("أضف مفتاح Google AI Studio من الإعدادات لتشغيل الصوت الواقعي.");

  await ensureCapabilitiesDiscovered();

  const models = [
    ...(state.settings.discoveredTtsModels || []),
    ...DEFAULT_TTS_MODELS
  ].filter((v, i, a) => v && a.indexOf(v) === i).slice(0, 5);

  let lastErr = null;
  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = {
      contents: [
        {
          role: "user",
          parts: [{ text: `اقرأ الحوار التالي بصوت أنثوي عربي طبيعي ومعبّر دون أي إضافات:\n${spokenText}` }]
        }
      ],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: "Aoede" }
          }
        }
      }
    };

    try {
      const res = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        },
        35000
      );

      if (res.status === 429 || res.status === 404 || res.status === 503) {
        const eData = await res.json().catch(() => ({}));
        lastErr = new Error(`${model}: (${res.status}) ${eData.error?.message || "غير متاح"}`);
        continue;
      }

      const data = await res.json();
      if (!res.ok) {
        lastErr = new Error(data.error?.message || `خطأ TTS (${res.status})`);
        continue;
      }

      const parts = data?.candidates?.[0]?.content?.parts || [];
      const audioPart = parts.find((p) => p.inlineData && p.inlineData.data);
      if (!audioPart) {
        lastErr = new Error("لم يرجع النموذج ملفاً صوتياً.");
        continue;
      }

      const mime = (audioPart.inlineData.mimeType || "audio/L16;rate=24000").toLowerCase();
      const bytes = base64ToUint8Array(audioPart.inlineData.data);

      let blob;
      if (mime.includes("pcm") || mime.includes("l16")) {
        const rateMatch = mime.match(/rate=(\d+)/);
        const rate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
        blob = pcm16ToWavBlob(bytes, rate, 1);
      } else {
        blob = new Blob([bytes], { type: mime });
      }

      return { url: URL.createObjectURL(blob), model };
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || new Error("تعذر توليد الصوت حالياً (ربما نفدت حصة الـ 40 رسالة صوتية لليوم).");
}

async function handleSpeakButton(cacheKey, rawText, btn) {
  if (currentAudio && currentAudioBtn === btn) {
    stopCurrentAudio();
    return;
  }
  stopCurrentAudio();

  const spoken = prepareSpeechText(rawText);
  if (!spoken) return;

  btn.disabled = true;
  btn.textContent = "⏳ جارٍ التوليد...";

  try {
    let audioUrl = ttsAudioCache.get(cacheKey);
    if (!audioUrl) {
      const res = await generateGeminiTTSAudioUrl(spoken);
      audioUrl = res.url;
      ttsAudioCache.set(cacheKey, audioUrl);
    }

    const audio = new Audio(audioUrl);
    currentAudio = audio;
    currentAudioBtn = btn;
    btn.disabled = false;
    btn.textContent = "⏹ إيقاف الصوت";

    audio.onended = () => stopCurrentAudio();
    audio.onerror = () => {
      stopCurrentAudio();
      appendSystemNote("⚠️ تعذر تشغيل الملف الصوتي في المتصفح.");
    };
    await audio.play();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "🔊 استماع";
    appendSystemNote("⚠️ الصوت: " + (err?.message || "فشل توليد الصوت."));
  }
}

/* ========= خوارزمية الواقعية v2.2 (التفكير أولاً + المزاج الحي + RAG + التذكير العميق) ========= */
function buildSystemPrompt(char, recalledMemories = []) {
  const userName = state.settings.userName || "أحمد";
  const userBio = state.settings.userBio || "";
  const isDuo = char.type === "duo";

  const ragBlock = recalledMemories && recalledMemories.length
    ? "ذكريات قديمة مسترجعة دلالياً (RAG — تفاصيل سابقة مرتبطة بكلام المستخدم الآن، استثمرها بذكاء وواقعية دون أن تقول إنك تسترجعها):\n" +
      recalledMemories.map((r, i) => `${i + 1}. ${r.text}`).join("\n")
    : "";

  return [
    "أنت محرك سرد تفاعلي لقصص واقعية حية باللغة العربية السليمة والمباشرة فقط. جميع الشخصيات بالغون.",
    `المستخدم اسمه "${userName}".${userBio ? " حقائق ثابتة عنه: " + userBio : ""}`,
    `الشخصيات وطباعها وأجندتها الخفية:\n${char.persona || "شخصية واقعية مستقلة."}`,
    char.voicePrint ? `بصمة الكلام المستقلة (التزم بها حرفياً):\n${char.voicePrint}` : "",
    `خلفية الموقف الحالي:\n${char.scenario || "مشهد حواري واقعي."}`,
    char.moodState ? `الحالة النفسية والمزاج والتوتر الآن (تطوّرها تدريجياً حسب كلام المستخدم):\n${char.moodState}` : "",
    char.summary ? `ذاكرة القصة طويلة الأمد (ملخص الأحداث السابقة):\n${char.summary}` : "",
    ragBlock,
    "=== هيكل الرد الإلزامي (التفكير أولاً ثم الكلام — التزم بهذا الترتيب حرفياً) ===\n" +
    "أولاً: ابدأ فوراً بسطر حالة المزاج والتوتر المحدّثة داخل وسم:\n" +
    "<mood>حالة المزاج والتوتر الحالية في كلمات قليلة (مثلاً: شك حذر، غضب مكتوم، غيرة متصاعدة)</mood>\n" +
    "ثانياً: اكتب الأفكار الداخلية الخام والمتقطعة لكل شخصية داخل وسم <mind> لتقرر دوافعها ومناورتها قبل أن تنطق:\n" +
    "<mind>\n💭 أفكار [الاسم]: [...]\n</mind>\n" +
    "ثالثاً: بعد </mind> مباشرة، اكتب المشهد والحوار بالعربية دون تكرار الأفكار في الأسفل.\n\n" +
    "=== قواعد الواقعية الصارمة ===\n" +
    "1. ممنوع أي مقدمات أو تعليقات خارجية أو نص إنجليزي أو أسلوب أدبي منمق أو فقرات طويلة. استخدم جملاً قصيرة وجافة وواقعية.\n" +
    "2. التقطيع السينمائي السريع: سطر قصير يصف حركة أو نظرة أو صمتاً بين نجمتين *هكذا*، يليه سطر حوار قصير بصيغة (الاسم: الكلام).\n" +
    "3. التقاط كلام المستخدم وتفكيكه: ردّ فعلاً على ما قاله؛ اقتبس عباراته الحادة أو الغريبة وعلّق عليها بطبع الشخصية، وافهم لهجته وأخطاءه الإملائية العفوية بسلاسة.\n" +
    "4. المقاومة النفسية وعدم الاستسلام السريع: للشخصيات كرامة ومصالح وشكوك؛ لا توافق بسهولة بل أظهر الصدمة أو السخرية أو المساومة أو التناقض الداخلي.\n" +
    (isDuo
      ? "5. التضاد الثنائي: أظهر الاختلاف الواضح بين الشخصيتين وتفاعلهما مع بعضهما (مقاطعة، نظرات جانبية، خلاف، غيرة) ومع المستخدم في نفس الرد.\n"
      : "5. استقلالية الشخصية: حافظ على بصمة كلامها الخاصة ولا تتحول لأسلوب مساعد ذكي أو مجاملات روتينية.\n") +
    "6. ممنوع تماماً التحدث بلسان المستخدم أو وصف أفعاله أو قراراته. نوّع عباراتك وتجنب تكرار نفس الأوصاف والجمل."
  ].filter(Boolean).join("\n\n");
}

function buildAuthorsNote(char, isDeep = false) {
  const voiceSnippet = (char.voicePrint || "").trim().slice(0, 240);
  const parts = [
    "تذكير مخرج خفي (طبّقه بصمت ولا تذكره في الرد):",
    char.moodState ? `- المزاج والتوتر الحالي: ${char.moodState}` : "",
    voiceSnippet ? `- بصمة الكلام: ${voiceSnippet}` : "",
    isDeep
      ? "- وضع المشهد العميق ⭐: أعطِ أقصى عمق نفسي ومناورة ذكية وتفاصيل دقيقة في لغة الجسد دون إطالة مملة."
      : "",
    "- ابدأ بـ <mood>...</mood> ثم <mind>...</mind> ثم المشهد فوراً بجمل قصيرة وجافة وتقطيع سريع، اقتبس كلام المستخدم عند اللزوم، لا تكرر الجمل ولا تتكلم بلسانه."
  ];
  return parts.filter(Boolean).join("\n");
}

/* ========= تحليل رد الذكاء وفصل <mood> ونقل <mind> لأسفل الرد ========= */
function parseAIResponse(rawText) {
  let raw = String(rawText || "").trim();
  let mood = "";

  const moodMatch = raw.match(/<mood>([\s\S]*?)<\/mood>/i);
  if (moodMatch) {
    mood = moodMatch[1].replace(/\s+/g, " ").trim().slice(0, 90);
  }

  let mindLines = [];
  const mindMatch = raw.match(/<mind>([\s\S]*?)<\/mind>/i);
  if (mindMatch) {
    mindLines = mindMatch[1]
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => (l.startsWith("💭") ? l : "💭 " + l));
  }

  let scene = raw
    .replace(/<mood>[\s\S]*?<\/mood>/gi, "")
    .replace(/<mind>[\s\S]*?<\/mind>/gi, "")
    .replace(/<\/?(mood|mind)>/gi, "")
    .trim();

  if (!scene && mindLines.length) {
    scene = mindLines.join("\n");
    mindLines = [];
  }

  const alreadyHasThoughts = /(^|\n)\s*(💭|أفكار\s+)/.test(scene);
  const displayText =
    mindLines.length && !alreadyHasThoughts
      ? `${scene}\n\n${mindLines.join("\n")}`
      : scene;

  return {
    displayText: displayText.trim() || raw,
    rawText: raw,
    mood
  };
}

/* ========= تجهيز الرسائل بتناوب صارم + حقن التذكير العميق ========= */
function normalizeContentsForGoogle(historyMsgs, sysPrompt, injectSysInContents, authorsNote) {
  const winSize = Math.max(8, parseInt(state.settings.windowSize, 10) || 16);
  const recent = historyMsgs.slice(-winSize);

  const merged = [];
  for (const m of recent) {
    const role = m.role === "user" ? "user" : "model";
    const txt = ((m.role === "ai" && m.raw) ? m.raw : (m.text || "")).trim();
    if (!txt) continue;
    if (merged.length && merged[merged.length - 1].role === role) {
      merged[merged.length - 1].text += "\n\n" + txt;
    } else {
      merged.push({ role, text: txt });
    }
  }

  if (injectSysInContents) {
    if (merged.length && merged[0].role === "user") {
      merged[0].text = `[تعليمات النظام الصارمة]\n${sysPrompt}\n\n---\n[مدخل المشهد]\n${merged[0].text}`;
    } else {
      merged.unshift({
        role: "user",
        text: `[تعليمات النظام الصارمة]\n${sysPrompt}\n\n---\nابدأ تنفيذ المشهد بالالتزام الكامل بالقواعد.`
      });
    }
  } else if (!merged.length || merged[0].role === "model") {
    merged.unshift({ role: "user", text: "[بداية المشهد]" });
  }

  if (merged[merged.length - 1].role === "model") {
    merged.push({ role: "user", text: "[أكمل المشهد بناءً على آخر تطور.]" });
  }

  if (authorsNote) {
    const lastIdx = merged.length - 1;
    merged[lastIdx].text += `\n\n[${authorsNote}]`;
  }

  return merged.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
}

/* ========= استخراج النص العربي النظيف وعزل التفكير الإنجليزي نهائياً ========= */
function extractCleanTextFromGoogle(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const visibleParts = parts.filter((p) => !p.thought && typeof p.text === "string");
  let text = visibleParts.map((p) => p.text).join("").trim();
  text = text.replace(/<(thought|thinking)>[\s\S]*?<\/\1>/gi, "");
  text = text.replace(/<\|channel>thought[\s\S]*?<channel\|>/gi, "");
  text = text.replace(/<\|thought\|>[\s\S]*?<\|\/thought\|>/gi, "");
  return text.trim();
}

/* ========= استدعاء Google AI Studio (يدعم المسار العادي ومسار ⭐ المشهد العميق) ========= */
async function callGoogleRaw(contents, sysPrompt, preferredModels, opts = {}) {
  const apiKey = state.settings.googleKey.trim();
  if (!apiKey) throw new Error("أضف مفتاح Google AI Studio من الإعدادات (⚙️) أولاً.");

  const baseList = state.settings.discoveredModels?.length
    ? state.settings.discoveredModels
    : DEFAULT_GOOGLE_MODELS;

  const fallbackOrder = [
    ...(preferredModels || []),
    state.settings.googleModel,
    ...baseList
  ]
    .map((m) => (m || "").replace(/^models\//, "").trim())
    .filter((v, i, a) => v && a.indexOf(v) === i)
    .slice(0, 7);

  let lastErr = null;

  for (let i = 0; i < fallbackOrder.length; i++) {
    const model = fallbackOrder[i];
    const isGemma = model.toLowerCase().includes("gemma");

    if (opts.onTryModel) opts.onTryModel(model, i);

    const finalContents = typeof contents === "function" ? contents(isGemma) : contents;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const makeBody = ({ noThink, withPenalties, maxTok }) => {
      const genCfg = {
        temperature: opts.temperature ?? 0.84,
        topP: opts.topP ?? 0.92,
        topK: opts.topK ?? 40,
        maxOutputTokens: maxTok
      };
      if (withPenalties) {
        genCfg.presencePenalty = 0.35;
        genCfg.frequencyPenalty = 0.35;
      }
      if (noThink) {
        genCfg.thinkingConfig = { thinkingBudget: 0 };
      }

      const b = {
        contents: finalContents,
        generationConfig: genCfg,
        safetySettings: [
          { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
        ]
      };
      if (!isGemma && sysPrompt) {
        b.systemInstruction = { parts: [{ text: sysPrompt }] };
      }
      return b;
    };

    const sendReq = (cfg, ms) =>
      fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(makeBody(cfg))
        },
        ms,
        opts.signal || null
      );

    try {
      const usePenalties = opts.usePenalties !== false;
      let res = await sendReq(
        { noThink: true, withPenalties: usePenalties, maxTok: opts.maxTokens ?? 1800 },
        opts.timeoutMs ?? 45000
      );

      if (res.status === 400 && usePenalties) {
        const err1 = await res.clone().json().catch(() => ({}));
        const msg1 = (err1.error?.message || "").toLowerCase();
        if (msg1.includes("penalty") || msg1.includes("presence") || msg1.includes("frequency")) {
          res = await sendReq(
            { noThink: true, withPenalties: false, maxTok: opts.maxTokens ?? 1800 },
            opts.timeoutMs ?? 45000
          );
        }
      }

      if (res.status === 400) {
        res = await sendReq(
          { noThink: false, withPenalties: false, maxTok: Math.max(opts.maxTokens ?? 1800, 4096) },
          Math.max(opts.timeoutMs ?? 45000, 55000)
        );
      }

      if (res.status === 429 || res.status === 503 || res.status === 500 || res.status === 404) {
        const errData = await res.json().catch(() => ({}));
        lastErr = new Error(`${model}: (${res.status}) ${errData.error?.message || "غير متاح حالياً"}`);
        continue;
      }

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error?.message || `خطأ Google (${res.status})`);
      }

      const text = extractCleanTextFromGoogle(data);
      const finishReason = data.candidates?.[0]?.finishReason || "";

      if (!text) {
        if (finishReason === "MAX_TOKENS") {
          lastErr = new Error(`${model}: استنفد الحد في التفكير، جارٍ التبديل للبديل...`);
          continue;
        }
        const reason = finishReason || data.promptFeedback?.blockReason || "رد فارغ";
        throw new Error(`توقف الرد بسبب الفلتر (${reason}). يمكنك التبديل إلى OpenRouter من الزر العلوي.`);
      }

      return { text, usedModel: model };
    } catch (err) {
      if (err && err.isUserAbort) throw err;
      lastErr = err;
      const msg = err?.message || "";
      const retryable =
        msg.includes("مهلة الانتظار") ||
        msg.includes("Failed to fetch") ||
        msg.includes("429") ||
        msg.includes("503") ||
        msg.includes("404") ||
        msg.includes("التبديل للبديل");
      if (!retryable) break;
    }
  }

  throw lastErr || new Error("تعذر الحصول على رد من Google AI Studio. جرّب زر «فحص المفتاح» داخل الإعدادات.");
}

async function callGoogleAPI(char, historyMsgs, recalledMemories, isDeep, onTryModel, signal) {
  if (isDeep) await ensureCapabilitiesDiscovered();

  const sysPrompt = buildSystemPrompt(char, recalledMemories);
  const authorsNote = buildAuthorsNote(char, isDeep);

  const deepList = state.settings.discoveredDeepModels?.length
    ? state.settings.discoveredDeepModels
    : DEFAULT_DEEP_MODELS;

  const preferred = isDeep ? deepList : [state.settings.googleModel];

  return callGoogleRaw(
    (isGemma) => normalizeContentsForGoogle(historyMsgs, sysPrompt, isGemma, authorsNote),
    sysPrompt,
    preferred,
    { onTryModel, signal, maxTokens: isDeep ? 2200 : 1800 }
  );
}

/* ========= استدعاء OpenRouter مع Sampling ومنع التكرار ========= */
async function callOpenRouterRaw(messages, opts = {}) {
  const apiKey = state.settings.orKey.trim();
  if (!apiKey) throw new Error("أضف مفتاح OpenRouter من الإعدادات (⚙️) أولاً.");

  const model = state.settings.orModel.trim() || "deepseek/deepseek-chat-v3-0324:free";
  const headers = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${apiKey}`,
    "HTTP-Referer": location.href,
    "X-Title": "StoryChat v2.2"
  };

  const fullPayload = {
    model,
    messages,
    temperature: opts.temperature ?? 0.85,
    top_p: 0.92,
    min_p: 0.05,
    repetition_penalty: 1.08,
    max_tokens: opts.maxTokens ?? 1500
  };

  let res = await fetchWithTimeout(
    "https://openrouter.ai/api/v1/chat/completions",
    { method: "POST", headers, body: JSON.stringify(fullPayload) },
    opts.timeoutMs ?? 45000,
    opts.signal || null
  );

  if (res.status === 400) {
    const basicPayload = {
      model,
      messages,
      temperature: opts.temperature ?? 0.85,
      top_p: 0.92,
      max_tokens: opts.maxTokens ?? 1500
    };
    res = await fetchWithTimeout(
      "https://openrouter.ai/api/v1/chat/completions",
      { method: "POST", headers, body: JSON.stringify(basicPayload) },
      opts.timeoutMs ?? 45000,
      opts.signal || null
    );
  }

  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `خطأ OpenRouter (${res.status})`);
  let text = (data.choices?.[0]?.message?.content || "").trim();
  text = text.replace(/<(thought|thinking)>[\s\S]*?<\/\1>/gi, "").trim();
  if (!text) throw new Error("أرجع OpenRouter رداً فارغاً.");
  return { text, usedModel: model };
}

async function callOpenRouterAPI(char, historyMsgs, recalledMemories, isDeep, signal) {
  const winSize = Math.max(8, parseInt(state.settings.windowSize, 10) || 16);
  const messages = [{ role: "system", content: buildSystemPrompt(char, recalledMemories) }];
  const recent = historyMsgs.slice(-winSize);
  for (const m of recent) {
    messages.push({
      role: m.role === "user" ? "user" : "assistant",
      content: (m.role === "ai" && m.raw) ? m.raw : m.text
    });
  }
  const note = buildAuthorsNote(char, isDeep);
  if (messages.length > 1 && messages[messages.length - 1].role === "user") {
    messages[messages.length - 1].content += `\n\n[${note}]`;
  } else {
    messages.push({ role: "user", content: `[أكمل المشهد.]\n\n[${note}]` });
  }
  return callOpenRouterRaw(messages, { signal });
}

/* ========= الفاحص المحلي للموجه الهجين ========= */
const EXPLICIT_REGEX = /(قضيب|فرج|كسك|كسها|لحس|الحس|نمارس الجنس|امارس الجنس|نيك|انيك|اغتصاب|عاري تماما|تخلع كل|ممارسة الجنس)/i;

function shouldAutoRouteToOR(text) {
  if (!state.settings.autoRoute) return false;
  if (!state.settings.orKey.trim()) return false;
  if (state.engine !== "google") return false;
  return EXPLICIT_REGEX.test(text || "");
}

/* ========= محرك الذاكرة التراكمية اللانهائية ========= */
let isSummarizing = false;

async function updateLongTermMemory(char, force = false) {
  if (isSummarizing && !force) return false;
  const visible = (char.messages || []).filter((m) => !m.hidden);
  const alreadySum = char.summarizedCount || 0;
  const winSize = parseInt(state.settings.windowSize, 10) || 16;

  if (!force && visible.length - alreadySum < 16) return false;
  if (visible.length < 4) return false;

  const endIdx = force ? visible.length : Math.max(alreadySum + 10, visible.length - Math.floor(winSize / 2));
  const chunk = visible.slice(alreadySum, endIdx);
  if (!chunk.length) return false;

  const transcript = chunk
    .map((m) => `${m.role === "user" ? (state.settings.userName || "المستخدم") : "القصة"}: ${m.text}`)
    .join("\n");

  const prompt =
    "أنت محرر ذاكرة لقصص تفاعلية. ادمج «الملخص القديم» مع «الأحداث الجديدة» في ملخص عربي مضغوط ودقيق (حد أقصى 220 كلمة) يشمل:\n" +
    "- أهم الأحداث والاتفاقات والوعود والأوراق/الأدلة.\n" +
    "- التغير النفسي والعاطفي لكل شخصية تجاه المستخدم وتجاه بعضها.\n" +
    "- آخر مكان وزمن وصلت إليه القصة.\n" +
    "اكتب الملخص بالعربية مباشرة بلا مقدمات.\n\n" +
    `الملخص القديم:\n${char.summary || "(لا يوجد)"}\n\n` +
    (char.moodState ? `المزاج والتوتر الحالي: ${char.moodState}\n\n` : "") +
    `الأحداث الجديدة:\n${transcript}`;

  isSummarizing = true;
  try {
    let summaryText = "";
    if (state.settings.googleKey.trim()) {
      const res = await callGoogleRaw(
        () => [{ role: "user", parts: [{ text: prompt }] }],
        "",
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", state.settings.googleModel],
        { temperature: 0.3, maxTokens: 700, timeoutMs: 30000, usePenalties: false }
      );
      summaryText = res.text;
    } else if (state.settings.orKey.trim()) {
      const res = await callOpenRouterRaw(
        [{ role: "user", content: prompt }],
        { temperature: 0.3, maxTokens: 700, timeoutMs: 30000 }
      );
      summaryText = res.text;
    }

    if (summaryText) {
      const liveChar = state.characters.find((x) => x.id === char.id) || char;
      liveChar.summary = summaryText.trim();
      liveChar.summarizedCount = endIdx;
      await dbPut("characters", liveChar);
      return true;
    }
  } catch (_) {
  } finally {
    isSummarizing = false;
  }
  return false;
}

/* ========= مولّد الشخصيات والقصص بالذكاء الاصطناعي ========= */
async function generateCharacterWithAI() {
  const idea = $("ai-gen-idea").value.trim();
  const statusBox = $("ai-gen-status");
  statusBox.classList.remove("hidden", "ok", "err");

  if (!idea) {
    statusBox.classList.add("err");
    statusBox.textContent = "اكتب فكرة قصيرة أولاً (مثلاً: جارة غامضة أو أختان متنافستان).";
    return;
  }

  statusBox.textContent = "✨ جارٍ تأليف القصة وبصمة الكلام والمشهد الافتتاحي...";
  $("btn-ai-gen").disabled = true;

  const prompt =
    `أنت مصمم قصص تفاعلية واقعية بالعربية. حوّل هذه الفكرة إلى بطاقة قصة متقنة:\n"${idea}"\n\n` +
    "أرجع كائن JSON صالحاً فقط (دون أي نص خارجه) بهذه الحقول بالضبط:\n" +
    "{\n" +
    '  "name": "عنوان القصة",\n' +
    '  "type": "duo أو single",\n' +
    '  "category": "drama أو romance أو mystery",\n' +
    '  "tagline": "سطر قصير مشوق",\n' +
    '  "persona": "الأسماء بأعمار بالغة واضحة (21+) والطباع والأجندة الخفية",\n' +
    '  "voicePrint": "بصمة الكلام المستقلة لكل شخصية: طول الجمل، النبرة، أسلوب الدفاع، نقاط الضعف",\n' +
    '  "scenario": "خلفية الموقف قبل بداية المشهد",\n' +
    '  "firstMsg": "مشهد افتتاحي قصير وجاف يجمع بين *حركة* ثم الاسم: حوار، وينتهي بسطر 💭 أفكار [الاسم]: [...]"\n' +
    "}";

  try {
    let raw = "";
    if (state.settings.googleKey.trim()) {
      const res = await callGoogleRaw(
        () => [{ role: "user", parts: [{ text: prompt }] }],
        "",
        ["gemini-3.5-flash-lite", state.settings.googleModel],
        { temperature: 0.85, maxTokens: 1800, timeoutMs: 40000, usePenalties: false }
      );
      raw = res.text;
    } else if (state.settings.orKey.trim()) {
      const res = await callOpenRouterRaw(
        [{ role: "user", content: prompt }],
        { temperature: 0.85, maxTokens: 1800 }
      );
      raw = res.text;
    } else {
      throw new Error("أضف مفتاح Google AI Studio أو OpenRouter من الإعدادات أولاً.");
    }

    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("لم يرجع النموذج تنسيقاً منظماً، جرّب الضغط على «توليد» مرة أخرى.");
    const parsed = JSON.parse(match[0]);

    $("char-name").value = parsed.name || "";
    $("char-type").value = parsed.type === "single" ? "single" : "duo";
    $("char-category").value = ["drama", "romance", "mystery"].includes(parsed.category) ? parsed.category : "drama";
    $("char-tagline").value = parsed.tagline || "";
    $("char-persona").value = parsed.persona || "";
    $("char-voiceprint").value = parsed.voicePrint || "";
    $("char-scenario").value = parsed.scenario || "";
    $("char-first-msg").value = parsed.firstMsg || "";

    statusBox.classList.add("ok");
    statusBox.textContent = "✅ تم توليد القصة بالكامل! راجع الحقول وعدّل ما تريد ثم اضغط «حفظ القصة».";
  } catch (err) {
    statusBox.classList.add("err");
    statusBox.textContent = `❌ ${err.message}`;
  } finally {
    $("btn-ai-gen").disabled = false;
  }
}

/* ========= تنسيق الرسائل السينمائي + زر كشف الأفكار ========= */
function escapeHTML(str) {
  return String(str || "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function formatStoryText(raw) {
  const cleanedRaw = String(raw || "")
    .replace(/<mood>[\s\S]*?<\/mood>/gi, "")
    .replace(/<\/?mind>/gi, "");

  const lines = cleanedRaw.split("\n");
  const seenSpeakers = [];
  const storyParts = [];
  const thoughtLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const cleanCheck = trimmed.replace(/^[-*•\s]+/, "");
    if (
      cleanCheck.startsWith("💭") ||
      cleanCheck.startsWith("أفكار ") ||
      cleanCheck.startsWith("[أفكار")
    ) {
      thoughtLines.push(cleanCheck.replace(/\*\*/g, ""));
      continue;
    }

    let safe = escapeHTML(trimmed);
    safe = safe.replace(/^\*\*([^*\n:]{2,26}:)\*\*/, "$1").replace(/^\*\*([^*\n:]{2,26})\*\*:/, "$1:");

    if (!safe.startsWith("*")) {
      const spMatch = safe.match(/^([^\n:*<]{2,26}):(\s|$)/);
      if (spMatch && spMatch[1].trim().split(/\s+/).length <= 3) {
        const spName = spMatch[1].trim();
        if (!seenSpeakers.includes(spName)) seenSpeakers.push(spName);
        const cls = seenSpeakers.indexOf(spName) % 2 === 1 ? "speaker-name alt" : "speaker-name";
        safe = safe.replace(/^([^\n:*<]{2,26}):/, `<strong class="${cls}">$1:</strong>`);
      }
    }

    safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    safe = safe.replace(/\*([^*]+)\*/g, '<em class="action-text">*$1*</em>');
    storyParts.push(`<div class="story-line">${safe}</div>`);
  }

  let html = storyParts.join("");

  if (thoughtLines.length > 0) {
    const innerThoughts = thoughtLines
      .map((t) => `<div style="margin-top:6px;line-height:1.55;">${escapeHTML(t)}</div>`)
      .join("");
    html +=
      `<details style="margin-top:9px;border:1px solid var(--thought-border);border-radius:10px;background:var(--thought-bg);white-space:normal;overflow:hidden;">` +
      `<summary style="padding:7px 11px;cursor:pointer;font-size:0.81rem;color:#c4b5fd;font-weight:600;user-select:none;display:flex;align-items:center;justify-content:space-between;list-style:none;">` +
      `<span>💭 كشف الأفكار الداخلية (${thoughtLines.length})</span>` +
      `<span style="font-size:0.72rem;opacity:0.78;">اضغط للعرض ▾</span>` +
      `</summary>` +
      `<div style="padding:2px 11px 9px;border-top:1px solid rgba(124,92,255,0.22);font-size:0.84rem;color:#d7cffc;">${innerThoughts}</div>` +
      `</details>`;
  }

  return html;
}

/* ========= حقن عناصر v2.2 تلقائياً في الواجهة دون تعديل index.html ========= */
function injectV22UI() {
  // 1. تحديث الشارة إلى v2.2
  const badge = document.querySelector(".brand .badge");
  if (badge) badge.textContent = "v2.2";

  // 2. إضافة زر ⭐ مشهد عميق داخل شريط المخرج
  const dirBar = document.querySelector(".director-bar");
  if (dirBar && !$("btn-deep-toggle")) {
    const deepBtn = document.createElement("button");
    deepBtn.id = "btn-deep-toggle";
    deepBtn.className = "dir-btn";
    deepBtn.textContent = "⭐ مشهد عميق";
    deepBtn.title = "استدعاء أقوى نماذج الذكاء للرد القادم فقط (120 طلباً/يوم مجاناً)";
    deepBtn.onclick = () => {
      state.deepMode = !state.deepMode;
      updateDeepModeUI();
    };
    dirBar.insertBefore(deepBtn, dirBar.firstChild);
  }

  // 3. إضافة زر فهرسة ذكريات RAG داخل نافذة الذاكرة
  const memForceBtn = $("btn-force-summarize");
  if (memForceBtn && !$("btn-rag-index")) {
    const ragBtn = document.createElement("button");
    ragBtn.id = "btn-rag-index";
    ragBtn.className = "secondary-btn full-btn";
    ragBtn.textContent = "🧲 فهرسة الذكريات القديمة (RAG الدلالي)";
    ragBtn.onclick = async () => {
      const c = getCurrentChar();
      if (!c) return;
      ragBtn.disabled = true;
      ragBtn.textContent = "⏳ جارٍ فهرسة الذكريات عبر Gemini Embedding...";
      const added = await backfillRAGForCharacter(c, (cur, tot) => {
        ragBtn.textContent = `⏳ جارٍ الفهرسة (${cur}/${tot})...`;
      });
      ragBtn.disabled = false;
      ragBtn.textContent = "🧲 فهرسة الذكريات القديمة (RAG الدلالي)";
      updateMemoryStatsBox(c);
      alert(added > 0 ? `✅ تمت فهرسة ${added} ذكرى جديدة بنجاح في ذاكرة RAG!` : "كل الذكريات مفهرسة بالفعل أو لا توجد رسائل كافية بعد.");
    };
    memForceBtn.insertAdjacentElement("afterend", ragBtn);
  }
}

function updateDeepModeUI() {
  const btn = $("btn-deep-toggle");
  if (!btn) return;
  if (state.deepMode) {
    btn.style.background = "rgba(245, 158, 11, 0.22)";
    btn.style.borderColor = "#fbbf24";
    btn.style.color = "#fde68a";
    btn.style.fontWeight = "700";
    btn.textContent = "⭐ مشهد عميق: مفعّل";
  } else {
    btn.style.background = "";
    btn.style.borderColor = "";
    btn.style.color = "";
    btn.style.fontWeight = "";
    btn.textContent = "⭐ مشهد عميق";
  }
}

function updateMemoryStatsBox(c) {
  if (!c || !$("mem-stats")) return;
  const total = (c.messages || []).filter((m) => !m.hidden).length;
  const ragCount = (c.ragMemories || []).length;
  const moodLine = c.moodState ? ` • المزاج: ${c.moodState}` : "";
  $("mem-stats").textContent =
    `الرسائل: ${total} • الملخص: ${c.summarizedCount || 0} • ذاكرة RAG: ${ragCount} ذكرى • النافذة: ${state.settings.windowSize}${moodLine}`;
}

/* ========= عرض الشاشة الرئيسية والمحادثة ========= */
const CATEGORY_LABELS = { drama: "دراما", romance: "رومانسية", mystery: "غموض" };

function renderHome() {
  const list = $("char-list");
  if (!list) return;
  list.innerHTML = "";
  const q = ($("search-input")?.value || "").trim().toLowerCase();
  const f = state.activeFilter;

  const hasKey = Boolean(state.settings.googleKey.trim() || state.settings.orKey.trim());
  $("key-warning")?.classList.toggle("hidden", hasKey);

  const items = state.characters
    .filter((c) => {
      if (f === "duo" && c.type !== "duo") return false;
      if (f === "single" && c.type !== "single") return false;
      if (["drama", "romance", "mystery"].includes(f) && c.category !== f) return false;
      if (!q) return true;
      return (
        (c.name || "").toLowerCase().includes(q) ||
        (c.tagline || "").toLowerCase().includes(q) ||
        (c.persona || "").toLowerCase().includes(q)
      );
    })
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  if ($("char-count")) {
    $("char-count").textContent = `${items.length} من ${state.characters.length} قصة`;
  }

  for (const c of items) {
    const card = document.createElement("div");
    card.className = "char-card";
    const msgCount = (c.messages || []).filter((m) => !m.hidden).length;
    card.innerHTML = `
      <img class="avatar" src="${c.avatar || SAFE_FALLBACK_AVATAR}" alt="" />
      <div class="char-info">
        <div class="char-info-top">
          <h3>${escapeHTML(c.name)}</h3>
          <div class="tags-row">
            <span class="type-tag ${c.type === "duo" ? "duo" : ""}">${c.type === "duo" ? "ثنائية" : "فردية"}</span>
            <span class="type-tag">${CATEGORY_LABELS[c.category] || "قصة"}</span>
          </div>
        </div>
        <p>${escapeHTML(c.tagline || c.scenario || "")}${msgCount > 1 ? ` • ${msgCount} رسالة` : ""}</p>
      </div>
    `;
    card.onclick = () => openChat(c.id);
    list.appendChild(card);
  }
}

function getCurrentChar() {
  return state.characters.find((c) => c.id === state.currentCharId);
}

function updateEngineBadge() {
  const btn = $("btn-mode-toggle");
  if (!btn) return;
  btn.textContent = state.engine === "google" ? "Google" : "OpenRouter";
  btn.classList.toggle("or-active", state.engine === "openrouter");
}

function setBusyUI(busy) {
  state.isBusy = busy;
  const btn = $("btn-send");
  if (!btn) return;
  if (busy) {
    btn.textContent = "⏹";
    btn.title = "إيقاف الطلب فوراً";
    btn.style.background = "var(--danger)";
  } else {
    btn.textContent = "➤";
    btn.title = "إرسال";
    btn.style.background = "";
  }
}

function openChat(id) {
  stopCurrentAudio();
  state.currentCharId = id;
  state.deepMode = false;
  updateDeepModeUI();
  const c = getCurrentChar();
  if (!c) return;

  if (!c.messages || c.messages.length === 0) {
    c.messages = [{ role: "ai", text: c.firstMsg || "بدأ المشهد.", ts: Date.now() }];
    dbPut("characters", c);
  }

  $("chat-avatar").src = c.avatar || SAFE_FALLBACK_AVATAR;
  $("chat-title").textContent = c.name;
  updateEngineBadge();
  $("chat-subtitle").textContent = c.moodState
    ? `المزاج: ${c.moodState}`
    : (state.engine === "google" ? `جاهز (${state.settings.googleModel})` : "جاهز (OpenRouter)");

  $("view-home").classList.remove("active");
  $("view-chat").classList.add("active");
  renderMessages();
}

function renderMessages() {
  const c = getCurrentChar();
  if (!c) return;
  const box = $("chat-messages");
  box.innerHTML = "";

  c.messages.forEach((m, idx) => {
    if (m.hidden) return;
    const div = document.createElement("div");
    div.className = `msg ${m.role === "user" ? "user" : "ai"}`;

    if (m.role === "user") {
      div.innerHTML = escapeHTML(m.text);
    } else {
      div.innerHTML = formatStoryText(m.text);

      // شريط صغير أنيق أسفل رد الشخصية لزر الصوت الواقعي 🔊 وشارة المشهد العميق ⭐
      const tools = document.createElement("div");
      tools.style.cssText =
        "margin-top:8px;display:flex;align-items:center;justify-content:space-between;gap:8px;white-space:normal;";

      const metaSpan = document.createElement("span");
      metaSpan.style.cssText = "font-size:0.71rem;color:var(--muted);";
      const badges = [];
      if (m.isDeep) badges.push("⭐ مشهد عميق");
      if (m.ragHits > 0) badges.push(`🧠 تذكرت ${m.ragHits}`);
      metaSpan.textContent = badges.join(" • ");

      const speakBtn = document.createElement("button");
      speakBtn.type = "button";
      speakBtn.textContent = "🔊 استماع";
      speakBtn.style.cssText =
        "background:var(--surface-2);border:1px solid var(--border);color:var(--muted);padding:4px 10px;border-radius:99px;font-size:0.74rem;cursor:pointer;";
      const cacheKey = `${c.id}-${idx}-${(m.text || "").length}`;
      speakBtn.onclick = () => handleSpeakButton(cacheKey, m.text, speakBtn);

      tools.appendChild(metaSpan);
      tools.appendChild(speakBtn);
      div.appendChild(tools);
    }
    box.appendChild(div);
  });

  box.scrollTop = box.scrollHeight;
}

function appendSystemNote(text) {
  const box = $("chat-messages");
  const note = document.createElement("div");
  note.className = "msg system-note";
  note.textContent = text;
  box.appendChild(note);
  box.scrollTop = box.scrollHeight;
}

/* ========= إرسال رسالة وتوليد الرد (RAG + التفكير أولاً + المزاج + المشهد العميق) ========= */
async function sendMessage(text, { isHiddenPrompt = false, triggerSummaryAfter = false } = {}) {
  if (state.isBusy) return;
  const c = getCurrentChar();
  if (!c) return;

  stopCurrentAudio();
  const t0 = Date.now();
  const useDeep = state.deepMode;
  activeController = new AbortController();
  const signal = activeController.signal;
  setBusyUI(true);
  $("chat-subtitle").textContent = useDeep ? "⭐ وضع المشهد العميق..." : "تفكر وتكتب الآن...";

  try {
    if (text) {
      c.messages.push({ role: "user", text, hidden: isHiddenPrompt, ts: Date.now() });
      c.updatedAt = Date.now();
      await dbPut("characters", c);
      renderMessages();
    }

    const lastUserMsg = [...c.messages].reverse().find((m) => m.role === "user");
    const checkText = text || (lastUserMsg ? lastUserMsg.text : "");

    // 1. استرجاع ذكريات RAG الدلالية المرتبطة بكلامك (لا يعطّل الإرسال أبداً لو تعذر)
    let recalled = [];
    if (checkText && !isHiddenPrompt && (c.ragMemories || []).length > 0) {
      $("chat-subtitle").textContent = "🧠 استدعاء الذاكرة الدلالية...";
      recalled = await recallRAGMemories(c, checkText).catch(() => []);
    }

    const useOR = state.engine === "openrouter" || shouldAutoRouteToOR(checkText);
    if (useOR && state.engine === "google") {
      appendSystemNote("🔀 تم توجيه هذه الرسالة تلقائياً إلى المسار الحر (OpenRouter) لحماية حساب Google.");
    }

    const result = useOR
      ? await callOpenRouterAPI(c, c.messages, recalled, useDeep, signal)
      : await callGoogleAPI(
          c,
          c.messages,
          recalled,
          useDeep,
          (m, idx) => {
            const prefix = useDeep ? "⭐ عميق" : (idx === 0 ? "تكتب الآن" : "تحويل تلقائي");
            $("chat-subtitle").textContent = `${prefix} (${m})...`;
          },
          signal
        );

    const parsed = parseAIResponse(result.text);
    if (parsed.mood) c.moodState = parsed.mood;

    const aiMsgIdx = c.messages.length;
    c.messages.push({
      role: "ai",
      text: parsed.displayText,
      raw: parsed.rawText,
      isDeep: useDeep,
      ragHits: recalled.length,
      ts: Date.now()
    });
    c.updatedAt = Date.now();
    await dbPut("characters", c);

    // إعادة زر المشهد العميق إلى الوضع العادي تلقائياً بعد استخدامه (لحماية حصة الـ 120)
    if (useDeep) {
      state.deepMode = false;
      updateDeepModeUI();
    }

    if (state.currentCharId === c.id) renderMessages();

    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const shortModel = result.usedModel.split("/").pop();
    const moodTag = parsed.mood ? ` • ${parsed.mood}` : "";
    const ragTag = recalled.length ? ` • 🧠 RAG(${recalled.length})` : "";
    if (state.currentCharId === c.id) {
      $("chat-subtitle").textContent = `${useDeep ? "⭐ " : ""}${shortModel} (${secs}ث)${ragTag}${moodTag}`;
    }

    // 2. فهرسة هذه الجولة في ذاكرة RAG بالخلفية دون أي بطء
    if (checkText && !isHiddenPrompt) {
      indexTurnToRAG(c, checkText, parsed.displayText, aiMsgIdx).catch(() => {});
    }

    // 3. تحديث الملخص التراكمي بالخلفية كل 16 رسالة أو عند القفزة الزمنية
    updateLongTermMemory(c, triggerSummaryAfter).then((updated) => {
      if (updated && state.currentCharId === c.id) {
        $("chat-subtitle").textContent = `${shortModel} • 🧠 تم تحديث الذاكرة${moodTag}`;
      }
    });
  } catch (err) {
    if (err && err.isUserAbort) {
      appendSystemNote("⏹ تم إيقاف الرد. اضغط «🔄 إعادة آخر رد» للمحاولة مجدداً.");
      $("chat-subtitle").textContent = "تم الإيقاف";
    } else {
      appendSystemNote("⚠️ " + (err?.message || "حدث خطأ غير متوقع أثناء الاتصال."));
      $("chat-subtitle").textContent = "فشل الإرسال — اضغط 🔄 لإعادة المحاولة";
    }
  } finally {
    activeController = null;
    setBusyUI(false);
  }
}

/* ========= ضغط صورة الشخصية ========= */
function compressImage(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve(null);
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = () => resolve(null);
      img.onload = () => {
        const canvas = document.createElement("canvas");
        const size = 240;
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        const min = Math.min(img.width, img.height);
        ctx.drawImage(img, (img.width - min) / 2, (img.height - min) / 2, min, min, 0, 0, size, size);
        resolve(canvas.toDataURL("image/jpeg", 0.72));
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

/* ========= ربط الأزرار والأحداث ========= */
function bindEvents() {
  injectV22UI();

  $("search-input").oninput = () => renderHome();

  $("filter-bar").querySelectorAll(".filter-pill").forEach((pill) => {
    pill.onclick = () => {
      $("filter-bar").querySelectorAll(".filter-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.activeFilter = pill.dataset.filter;
      renderHome();
    };
  });

  $("btn-back").onclick = () => {
    stopCurrentAudio();
    if (state.isBusy && activeController) activeController.abort();
    $("view-chat").classList.remove("active");
    $("view-home").classList.add("active");
    renderHome();
  };

  $("btn-mode-toggle").onclick = () => {
    state.engine = state.engine === "google" ? "openrouter" : "google";
    updateEngineBadge();
    $("chat-subtitle").textContent = state.engine === "google"
      ? `جاهز (${state.settings.googleModel})`
      : "جاهز (OpenRouter)";
  };

  $("btn-send").onclick = () => {
    if (state.isBusy) {
      if (activeController) activeController.abort();
      return;
    }
    const inp = $("msg-input");
    const val = inp.value.trim();
    if (!val) return;
    inp.value = "";
    inp.style.height = "auto";
    sendMessage(val);
  };

  $("msg-input").oninput = function () {
    this.style.height = "auto";
    this.style.height = Math.min(this.scrollHeight, 110) + "px";
  };

  document.querySelectorAll(".dir-btn[data-action]").forEach((btn) => {
    btn.onclick = async () => {
      const act = btn.dataset.action;
      const c = getCurrentChar();
      if (!c || state.isBusy) return;

      if (act === "continue") {
        sendMessage("[توجيه مخرج: المستخدم صامت الآن. أكمل المشهد وتفاعل الشخصيات وتصاعد التوتر تلقائياً.]", { isHiddenPrompt: true });
      } else if (act === "timeskip") {
        const dur = prompt("كم مر من الوقت؟ (مثلاً: يومين، أسبوع، شهر)", "يومين");
        if (!dur) return;
        sendMessage(
          `[توجيه مخرج: قفزة زمنية — مرت مدة (${dur}). صف باختصار وجفاف التبعات النفسية وما تغير خلال هذه المدة، ثم افتح المشهد الجديد فوراً.]`,
          { isHiddenPrompt: true, triggerSummaryAfter: true }
        );
      } else if (act === "behind") {
        sendMessage(
          "[توجيه مخرج: مشهد خلف الكواليس في غياب المستخدم تماماً. اعرض حواراً أو لحظة خاصة تكشف ما تخطط له الشخصيات سراً.]",
          { isHiddenPrompt: true }
        );
      } else if (act === "initiative") {
        const lastTs = c.messages[c.messages.length - 1]?.ts || Date.now();
        const mins = Math.max(1, Math.round((Date.now() - lastTs) / 60000));
        const timeNote = mins >= 60 ? `${Math.round(mins / 60)} ساعة` : `${mins} دقيقة`;
        sendMessage(
          `[توجيه مخرج: مر وقت على صمت المستخدم (${timeNote}). اجعل الشخصية تبادر بفتح حديث جديد أو رسالة مفاجئة مرتبطة بآخر موقف بينكما دون انتظار كلامه.]`,
          { isHiddenPrompt: true }
        );
      } else if (act === "regen") {
        if (!c.messages.length) return;
        const last = c.messages[c.messages.length - 1];
        if (c.messages.length > 1 && last.role === "ai") {
          c.messages.pop();
          await dbPut("characters", c);
          renderMessages();
          sendMessage(null);
        } else if (last.role === "user") {
          sendMessage(null);
        }
      }
    };
  });

  $("btn-reset-chat").onclick = async () => {
    stopCurrentAudio();
    if (state.isBusy && activeController) activeController.abort();
    const c = getCurrentChar();
    if (!c || !confirm("هل تريد إعادة بدء هذه القصة من المشهد الأول ومسح رسائلها؟")) return;
    c.messages = [{ role: "ai", text: c.firstMsg || "بدأ المشهد.", ts: Date.now() }];
    c.summary = "";
    c.summarizedCount = 0;
    c.moodState = "";
    c.ragMemories = [];
    await dbPut("characters", c);
    $("chat-subtitle").textContent = state.engine === "google"
      ? `جاهز (${state.settings.googleModel})`
      : "جاهز (OpenRouter)";
    renderMessages();
  };

  $("btn-open-settings").onclick = () => {
    $("input-user-name").value = state.settings.userName;
    $("input-user-bio").value = state.settings.userBio;
    $("input-google-key").value = state.settings.googleKey;
    populateGoogleModelSelect(state.settings.discoveredModels, state.settings.googleModel);
    $("input-window-size").value = String(state.settings.windowSize || 16);
    $("input-or-key").value = state.settings.orKey;
    $("input-or-model").value = state.settings.orModel;
    $("input-auto-route").checked = Boolean(state.settings.autoRoute);
    $("google-test-status").classList.add("hidden");
    $("modal-settings").classList.remove("hidden");
  };

  $("btn-test-google").onclick = testGoogleKeyAndFetchModels;

  $("btn-save-settings").onclick = async () => {
    const newKey = $("input-google-key").value.trim();
    if (newKey !== state.settings.googleKey) silentDiscoveryDone = false;

    state.settings = {
      ...state.settings,
      userName: $("input-user-name").value.trim() || "أحمد",
      userBio: $("input-user-bio").value.trim(),
      googleKey: newKey,
      googleModel: $("input-google-model").value || "gemma-4-31b-it",
      windowSize: parseInt($("input-window-size").value, 10) || 16,
      orKey: $("input-or-key").value.trim(),
      orModel: $("input-or-model").value.trim() || "deepseek/deepseek-chat-v3-0324:free",
      autoRoute: $("input-auto-route").checked
    };
    await dbPut("settings", { key: "main", value: state.settings });
    $("modal-settings").classList.add("hidden");
    renderHome();
  };

  $("btn-export-json").onclick = () => {
    const payload = {
      settings: { ...state.settings, googleKey: "", orKey: "" },
      characters: state.characters.map((ch) => ({
        ...ch,
        // نستثني مصفوفات المتجهات الكبيرة من النسخة الاحتياطية لأنها تُعاد فهرستها بسهولة
        ragMemories: []
      }))
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `storychat-v2-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2500);
  };

  $("input-import-json").onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const list = Array.isArray(data) ? data : (Array.isArray(data.characters) ? data.characters : null);
      if (list) {
        for (const ch of list) {
          if (ch && ch.id && ch.name) await dbPut("characters", ch);
        }
        state.characters = await dbGetAll("characters");
        renderHome();
        alert(`تمت إضافة/استعادة ${list.length} قصة بنجاح.`);
      } else {
        alert("ملف القصص غير صالح.");
      }
    } catch {
      alert("ملف النسخة الاحتياطية غير صالح.");
    }
    e.target.value = "";
  };

  $("btn-memory-info").onclick = () => {
    const c = getCurrentChar();
    if (!c) return;
    updateMemoryStatsBox(c);
    $("mem-summary-text").value = c.summary || "";
    $("modal-memory").classList.remove("hidden");
  };

  $("btn-force-summarize").onclick = async () => {
    const c = getCurrentChar();
    if (!c) return;
    $("btn-force-summarize").disabled = true;
    $("btn-force-summarize").textContent = "⏳ جارٍ تلخيص الأحداث...";
    const ok = await updateLongTermMemory(c, true);
    $("btn-force-summarize").disabled = false;
    $("btn-force-summarize").textContent = "⚡ تحديث الملخص الآن بالذكاء";
    if (ok) {
      $("mem-summary-text").value = c.summary || "";
      updateMemoryStatsBox(c);
    } else {
      alert("تحتاج 4 رسائل على الأقل في القصة، ومفتاح API شغال لتوليد الملخص.");
    }
  };

  $("btn-save-memory").onclick = async () => {
    const c = getCurrentChar();
    if (!c) return;
    c.summary = $("mem-summary-text").value.trim();
    await dbPut("characters", c);
    $("modal-memory").classList.add("hidden");
  };

  const openCharModal = (char = null) => {
    $("modal-char-title").textContent = char ? "تعديل القصة" : "قصة / شخصية جديدة";
    $("ai-gen-idea").value = "";
    $("ai-gen-status").classList.add("hidden");
    $("char-id").value = char ? char.id : "";
    $("char-name").value = char ? char.name : "";
    $("char-type").value = char ? char.type : "duo";
    $("char-category").value = char ? (char.category || "drama") : "drama";
    $("char-tagline").value = char ? (char.tagline || "") : "";
    $("char-persona").value = char ? (char.persona || "") : "";
    $("char-voiceprint").value = char ? (char.voicePrint || "") : "";
    $("char-scenario").value = char ? (char.scenario || "") : "";
    $("char-first-msg").value = char ? (char.firstMsg || "") : "";
    $("char-avatar-file").value = "";
    $("btn-delete-char").classList.toggle("hidden", !char);
    $("modal-char").classList.remove("hidden");
  };

  $("btn-ai-gen").onclick = generateCharacterWithAI;
  $("btn-new-char").onclick = () => openCharModal(null);
  $("btn-edit-current").onclick = () => openCharModal(getCurrentChar());

  $("btn-save-char").onclick = async () => {
    const id = $("char-id").value || ("char-" + Date.now());
    const existing = state.characters.find((c) => c.id === id);
    const file = $("char-avatar-file").files[0];
    const name = $("char-name").value.trim() || "قصة بلا عنوان";
    const compressed = file ? await compressImage(file) : null;
    const avatar = compressed || existing?.avatar || getFallbackAvatar(name[0]);

    const charObj = {
      id,
      name,
      type: $("char-type").value,
      category: $("char-category").value,
      avatar,
      tagline: $("char-tagline").value.trim(),
      persona: $("char-persona").value.trim(),
      voicePrint: $("char-voiceprint").value.trim(),
      scenario: $("char-scenario").value.trim(),
      firstMsg: $("char-first-msg").value.trim() || "بدأ المشهد.",
      messages: existing?.messages || [],
      summary: existing?.summary || "",
      summarizedCount: existing?.summarizedCount || 0,
      moodState: existing?.moodState || "",
      ragMemories: existing?.ragMemories || [],
      updatedAt: Date.now()
    };

    await dbPut("characters", charObj);
    state.characters = await dbGetAll("characters");
    $("modal-char").classList.add("hidden");
    renderHome();

    if (state.currentCharId === id) {
      $("chat-title").textContent = charObj.name;
      $("chat-avatar").src = charObj.avatar;
    }
  };

  $("btn-delete-char").onclick = async () => {
    const id = $("char-id").value;
    if (!id || !confirm("هل تريد حذف هذه القصة ومحادثتها نهائياً؟")) return;
    await dbDelete("characters", id);
    state.characters = await dbGetAll("characters");
    $("modal-char").classList.add("hidden");
    $("view-chat").classList.remove("active");
    $("view-home").classList.add("active");
    renderHome();
  };

  document.querySelectorAll(".close-modal").forEach((b) => {
    b.onclick = () => b.closest(".modal").classList.add("hidden");
  });
}

/* ========= التشغيل الأولي ودمج أي دفعات شخصيات جديدة تلقائياً ========= */
(async function init() {
  try {
    await openDB();
    const savedSettings = await dbGetAll("settings");
    const mainSet = savedSettings.find((s) => s.key === "main");
    if (mainSet) state.settings = { ...state.settings, ...mainSet.value };

    let chars = await dbGetAll("characters");
    const existingIds = new Set(chars.map((c) => c.id));

    if (typeof STARTER_CHARACTERS !== "undefined" && Array.isArray(STARTER_CHARACTERS)) {
      let added = false;
      for (let i = 0; i < STARTER_CHARACTERS.length; i++) {
        const sc = STARTER_CHARACTERS[i];
        if (!existingIds.has(sc.id)) {
          await dbPut("characters", {
            ...sc,
            messages: [],
            summary: "",
            summarizedCount: 0,
            moodState: "",
            ragMemories: [],
            updatedAt: Date.now() - i * 1000
          });
          added = true;
        }
      }
      if (added) chars = await dbGetAll("characters");
    }

    state.characters = chars;
    bindEvents();
    renderHome();
  } catch (err) {
    alert("خطأ أثناء تشغيل التطبيق: " + err.message);
  }
})();
