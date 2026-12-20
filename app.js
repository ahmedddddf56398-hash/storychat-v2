/* ========= قاعدة البيانات المحلية IndexedDB ========= */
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

let state = {
  settings: {
    userName: "أحمد",
    userBio: "طالب جامعي، هادئ وذكي ولا ينخدع بسهولة.",
    googleKey: "",
    googleModel: "gemma-4-31b-it",
    discoveredModels: [],
    windowSize: 16,
    orKey: "",
    orModel: "deepseek/deepseek-chat-v3-0324:free",
    autoRoute: false
  },
  characters: [],
  currentCharId: null,
  activeFilter: "all",
  engine: "google",
  isBusy: false
};

let activeController = null;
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

/* ========= فحص مفتاح Google وجلب النماذج الحقيقية المتاحة ========= */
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

function populateGoogleModelSelect(models, selected) {
  const sel = $("input-google-model");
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

async function testGoogleKeyAndFetchModels() {
  const key = $("input-google-key").value.trim();
  const box = $("google-test-status");
  box.classList.remove("hidden", "ok", "err");

  if (!key) {
    box.classList.add("err");
    box.textContent = "ألصق مفتاح Google AI Studio أولاً ثم اضغط فحص.";
    return;
  }

  box.textContent = "⏳ جارٍ الاتصال بـ Google وفحص النماذج المتاحة لحسابك...";
  $("btn-test-google").disabled = true;

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`;
    const res = await fetchWithTimeout(url, { method: "GET" }, 18000);
    const data = await res.json();

    if (!res.ok) {
      throw new Error(data.error?.message || `خطأ (${res.status}) — تأكد من صحة المفتاح.`);
    }

    const rawModels = (data.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
      .map((m) => m.name.replace(/^models\//, ""))
      .filter((n) => !n.includes("embedding") && !n.includes("tts") && !n.includes("image") && !n.includes("live"));

    if (!rawModels.length) {
      throw new Error("المفتاح يعمل لكن لم تُرجع القائمة نماذج نصية متاحة.");
    }

    const ranked = rankGoogleModels(rawModels);
    state.settings.discoveredModels = ranked;
    populateGoogleModelSelect(ranked, state.settings.googleModel);
    state.settings.googleModel = $("input-google-model").value;

    box.classList.add("ok");
    box.textContent = `✅ المفتاح شغال! تم العثور على ${ranked.length} نموذجاً نصياً، والأفضل المتاح لك: ${ranked[0]}. اضغط «حفظ الإعدادات» لتثبيتها.`;
  } catch (err) {
    box.classList.add("err");
    box.textContent = `❌ فشل الفحص: ${err.message}`;
  } finally {
    $("btn-test-google").disabled = false;
  }
}

/* ========= خوارزمية الواقعية وبناء التوجيه النظامي ========= */
function buildSystemPrompt(char) {
  const userName = state.settings.userName || "أحمد";
  const userBio = state.settings.userBio || "";
  const isDuo = char.type === "duo";

  return [
    "أنت محرك سرد تفاعلي لقصص واقعية حية باللغة العربية السليمة والمباشرة فقط. جميع الشخصيات بالغون.",
    `المستخدم اسمه "${userName}".${userBio ? " حقائق ثابتة عنه: " + userBio : ""}`,
    `الشخصيات وطباعها وأجندتها الخفية:\n${char.persona || "شخصية واقعية مستقلة."}`,
    char.voicePrint ? `بصمة الكلام المستقلة (التزم بها حرفياً):\n${char.voicePrint}` : "",
    `خلفية الموقف الحالي:\n${char.scenario || "مشهد حواري واقعي."}`,
    char.summary ? `ذاكرة القصة طويلة الأمد (أحداث سابقة تؤثر على المشهد الحالي):\n${char.summary}` : "",
    "=== خوارزمية الواقعية الصارمة (التزم بها حرفياً دون أي استثناء) ===\n" +
    "1. اكتب رد المشهد بالعربية مباشرة وفوراً بلا أي مقدمات، ولا تكتب أي تخطيط أو تحليل أو نص إنجليزي.\n" +
    "2. ممنوع تماماً الأسلوب الأدبي المنمق أو الاستعارات المبالغ فيها أو الفقرات الطويلة. استخدم جملاً قصيرة وجافة وواقعية كأنها مشهد حي.\n" +
    "3. التقطيع السينمائي السريع: سطر قصير يصف حركة أو نظرة أو صمتاً بين نجمتين *هكذا*، يليه مباشرة سطر حوار قصير بصيغة (الاسم: الكلام).\n" +
    "4. التقاط كلام المستخدم وتفكيكه: ردّ فعلاً على ما قاله المستخدم؛ اقتبس عباراته عند اللزوم وعلّق عليها بطبع الشخصية، وافهم لهجته أو أخطاءه الإملائية العفوية بسلاسة.\n" +
    "5. المقاومة النفسية وعدم الاستسلام السريع: للشخصيات كرامة ومصالح وشكوك؛ أظهر الصدمة أو السخرية أو التفاوض أو التناقض الداخلي كإنسان حقيقي.\n" +
    (isDuo
      ? "6. التضاد الثنائي: أظهر الاختلاف الواضح بين الشخصيتين وتفاعلهما مع بعضهما (مقاطعة، نظرات جانبية، خلاف، غيرة) ومع المستخدم في نفس الرد.\n"
      : "6. استقلالية الشخصية: حافظ على بصمة كلامها الخاصة ولا تتحول لأسلوب مساعد ذكي أو مجاملات روتينية.\n") +
    "7. ممنوع تماماً التحدث بلسان المستخدم أو وصف أفعاله أو قراراته.\n" +
    "8. في نهاية كل رد فقط، اكتب الأفكار الداخلية الخام والمتقطعة في سطر مستقل لكل شخصية يبدأ هكذا:\n" +
    "💭 أفكار [الاسم]: [...]"
  ].filter(Boolean).join("\n\n");
}

/* ========= تجهيز الرسائل بتناوب صارم user/model ========= */
function normalizeContentsForGoogle(historyMsgs, sysPrompt, injectSysInContents) {
  const winSize = Math.max(8, parseInt(state.settings.windowSize, 10) || 16);
  const recent = historyMsgs.slice(-winSize);

  const merged = [];
  for (const m of recent) {
    const role = m.role === "user" ? "user" : "model";
    const txt = (m.text || "").trim();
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

/* ========= استدعاء Google AI Studio مع إيقاف التفكير البطيء + تدوير ذكي ========= */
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
    .slice(0, 6);

  let lastErr = null;

  for (let i = 0; i < fallbackOrder.length; i++) {
    const model = fallbackOrder[i];
    const isGemma = model.toLowerCase().includes("gemma");

    if (opts.onTryModel) opts.onTryModel(model, i);

    const finalContents = typeof contents === "function" ? contents(isGemma) : contents;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const makeBody = (withNoThink, maxTok) => {
      const b = {
        contents: finalContents,
        generationConfig: {
          temperature: opts.temperature ?? 0.82,
          maxOutputTokens: maxTok
        },
        safetySettings: [
          { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
        ]
      };
      if (withNoThink) {
        b.generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }
      if (!isGemma && sysPrompt) {
        b.systemInstruction = { parts: [{ text: sysPrompt }] };
      }
      return b;
    };

    try {
      // المحاولة 1: تعطيل التفكير الداخلي لسرعة فورية ومنع التخطيط الإنجليزي
      let res = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(makeBody(true, opts.maxTokens ?? 1800))
        },
        opts.timeoutMs ?? 45000,
        opts.signal || null
      );

      // إذا رفض النموذج thinkingBudget: 0، نعيد المحاولة بدونه وبسقف 4096 توكن ليكتمل الرد العربي بالكامل
      if (res.status === 400) {
        res = await fetchWithTimeout(
          url,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(makeBody(false, Math.max(opts.maxTokens ?? 1800, 4096)))
          },
          Math.max(opts.timeoutMs ?? 45000, 55000),
          opts.signal || null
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

async function callGoogleAPI(char, historyMsgs, onTryModel, signal) {
  const sysPrompt = buildSystemPrompt(char);
  return callGoogleRaw(
    (isGemma) => normalizeContentsForGoogle(historyMsgs, sysPrompt, isGemma),
    sysPrompt,
    [state.settings.googleModel],
    { onTryModel, signal }
  );
}

/* ========= استدعاء OpenRouter ========= */
async function callOpenRouterRaw(messages, opts = {}) {
  const apiKey = state.settings.orKey.trim();
  if (!apiKey) throw new Error("أضف مفتاح OpenRouter من الإعدادات (⚙️) أولاً.");

  const model = state.settings.orModel.trim() || "deepseek/deepseek-chat-v3-0324:free";
  const res = await fetchWithTimeout(
    "https://openrouter.ai/api/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
        "HTTP-Referer": location.href,
        "X-Title": "StoryChat v2"
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: opts.temperature ?? 0.85,
        max_tokens: opts.maxTokens ?? 1500
      })
    },
    opts.timeoutMs ?? 45000,
    opts.signal || null
  );

  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `خطأ OpenRouter (${res.status})`);
  let text = (data.choices?.[0]?.message?.content || "").trim();
  text = text.replace(/<(thought|thinking)>[\s\S]*?<\/\1>/gi, "").trim();
  if (!text) throw new Error("أرجع OpenRouter رداً فارغاً.");
  return { text, usedModel: model };
}

async function callOpenRouterAPI(char, historyMsgs, signal) {
  const winSize = Math.max(8, parseInt(state.settings.windowSize, 10) || 16);
  const messages = [{ role: "system", content: buildSystemPrompt(char) }];
  for (const m of historyMsgs.slice(-winSize)) {
    messages.push({ role: m.role === "user" ? "user" : "assistant", content: m.text });
  }
  return callOpenRouterRaw(messages, { signal });
}
/* ====== نهاية الجزء 1 — ألصق الجزء 2 أسفل هذا السطر مباشرة ====== */
/* ========= الفاحص المحلي للموجه الهجين ========= */
const EXPLICIT_REGEX = /(قضيب|فرج|كسك|كسها|لحس|الحس|نمارس الجنس|امارس الجنس|نيك|انيك|اغتصاب|عاري تماما|تخلع كل|ممارسة الجنس)/i;

function shouldAutoRouteToOR(text) {
  if (!state.settings.autoRoute) return false;
  if (!state.settings.orKey.trim()) return false;
  if (state.engine !== "google") return false;
  return EXPLICIT_REGEX.test(text || "");
}

/* ========= محرك الذاكرة اللانهائية (مع قفل منع التداخل) ========= */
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
    `الأحداث الجديدة:\n${transcript}`;

  isSummarizing = true;
  try {
    let summaryText = "";
    if (state.settings.googleKey.trim()) {
      const res = await callGoogleRaw(
        () => [{ role: "user", parts: [{ text: prompt }] }],
        "",
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", state.settings.googleModel],
        { temperature: 0.3, maxTokens: 700, timeoutMs: 30000 }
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
    // لا نُعطل المحادثة إذا تعذر التلخيص الخلفي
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
        { temperature: 0.85, maxTokens: 1800, timeoutMs: 40000 }
      );
      raw = res.text;
    } else if (state.settings.orKey.trim()) {
      const res = await callOpenRouterRaw([{ role: "user", content: prompt }], { temperature: 0.85, maxTokens: 1800 });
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

/* ========= تنسيق الرسائل السينمائي (يدعم الأسماء المركبة والأفكار) ========= */
function escapeHTML(str) {
  return String(str || "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function formatStoryText(raw) {
  const lines = String(raw || "").split("\n");
  const seenSpeakers = [];

  return lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return "";

    if (trimmed.startsWith("💭") || trimmed.startsWith("أفكار ") || trimmed.startsWith("[أفكار")) {
      return `<div class="thought-box">${escapeHTML(trimmed)}</div>`;
    }

    let safe = escapeHTML(trimmed);
    // تنظيف النجمتين حول اسم المتحدث إن وضعها النموذج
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
    return `<div class="story-line">${safe}</div>`;
  }).filter(Boolean).join("");
}

/* ========= عرض الشاشة الرئيسية والمحادثة ========= */
const CATEGORY_LABELS = { drama: "دراما", romance: "رومانسية", mystery: "غموض" };

function renderHome() {
  const list = $("char-list");
  list.innerHTML = "";
  const q = ($("search-input").value || "").trim().toLowerCase();
  const f = state.activeFilter;

  const hasKey = Boolean(state.settings.googleKey.trim() || state.settings.orKey.trim());
  $("key-warning").classList.toggle("hidden", hasKey);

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

  $("char-count").textContent = `${items.length} من ${state.characters.length} قصة`;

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
  btn.textContent = state.engine === "google" ? "Google" : "OpenRouter";
  btn.classList.toggle("or-active", state.engine === "openrouter");
}

function setBusyUI(busy) {
  state.isBusy = busy;
  const btn = $("btn-send");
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
  state.currentCharId = id;
  const c = getCurrentChar();
  if (!c) return;

  if (!c.messages || c.messages.length === 0) {
    c.messages = [{ role: "ai", text: c.firstMsg || "بدأ المشهد.", ts: Date.now() }];
    dbPut("characters", c);
  }

  $("chat-avatar").src = c.avatar || SAFE_FALLBACK_AVATAR;
  $("chat-title").textContent = c.name;
  updateEngineBadge();
  $("chat-subtitle").textContent = state.engine === "google"
    ? `جاهز (${state.settings.googleModel})`
    : "جاهز (OpenRouter)";

  $("view-home").classList.remove("active");
  $("view-chat").classList.add("active");
  renderMessages();
}

function renderMessages() {
  const c = getCurrentChar();
  if (!c) return;
  const box = $("chat-messages");
  box.innerHTML = "";
  for (const m of c.messages) {
    if (m.hidden) continue;
    const div = document.createElement("div");
    div.className = `msg ${m.role === "user" ? "user" : "ai"}`;
    div.innerHTML = m.role === "user" ? escapeHTML(m.text) : formatStoryText(m.text);
    box.appendChild(div);
  }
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

/* ========= إرسال رسالة وتوليد الرد مع زر إيقاف فوري ========= */
async function sendMessage(text, { isHiddenPrompt = false, triggerSummaryAfter = false } = {}) {
  if (state.isBusy) return;
  const c = getCurrentChar();
  if (!c) return;

  const t0 = Date.now();
  activeController = new AbortController();
  const signal = activeController.signal;
  setBusyUI(true);
  $("chat-subtitle").textContent = "تكتب الآن...";

  try {
    if (text) {
      c.messages.push({ role: "user", text, hidden: isHiddenPrompt, ts: Date.now() });
      c.updatedAt = Date.now();
      await dbPut("characters", c);
      renderMessages();
    }

    const useOR = state.engine === "openrouter" || shouldAutoRouteToOR(text);
    if (useOR && state.engine === "google") {
      appendSystemNote("🔀 تم توجيه هذه الرسالة تلقائياً إلى المسار الحر (OpenRouter) لحماية حساب Google.");
    }

    const result = useOR
      ? await callOpenRouterAPI(c, c.messages, signal)
      : await callGoogleAPI(
          c,
          c.messages,
          (m, idx) => {
            $("chat-subtitle").textContent = idx === 0
              ? `تكتب الآن (${m})...`
              : `تحويل تلقائي إلى (${m})...`;
          },
          signal
        );

    c.messages.push({ role: "ai", text: result.text, ts: Date.now() });
    c.updatedAt = Date.now();
    await dbPut("characters", c);
    if (state.currentCharId === c.id) renderMessages();

    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const shortModel = result.usedModel.split("/").pop();
    if (state.currentCharId === c.id) {
      $("chat-subtitle").textContent = `متصل • ${shortModel} (${secs}ث)`;
    }

    updateLongTermMemory(c, triggerSummaryAfter).then((updated) => {
      if (updated && state.currentCharId === c.id) {
        $("chat-subtitle").textContent = `متصل • ${shortModel} • 🧠 تم تحديث الذاكرة`;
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

  document.querySelectorAll(".dir-btn").forEach((btn) => {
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
          // إعادة المحاولة بعد فشل أو إيقاف دون إعادة الكتابة
          sendMessage(null);
        }
      }
    };
  });

  $("btn-reset-chat").onclick = async () => {
    if (state.isBusy && activeController) activeController.abort();
    const c = getCurrentChar();
    if (!c || !confirm("هل تريد إعادة بدء هذه القصة من المشهد الأول ومسح رسائلها؟")) return;
    c.messages = [{ role: "ai", text: c.firstMsg || "بدأ المشهد.", ts: Date.now() }];
    c.summary = "";
    c.summarizedCount = 0;
    await dbPut("characters", c);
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
    state.settings = {
      ...state.settings,
      userName: $("input-user-name").value.trim() || "أحمد",
      userBio: $("input-user-bio").value.trim(),
      googleKey: $("input-google-key").value.trim(),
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
      characters: state.characters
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
      if (Array.isArray(data.characters)) {
        for (const ch of data.characters) await dbPut("characters", ch);
        state.characters = await dbGetAll("characters");
        renderHome();
        alert(`تمت استعادة ${data.characters.length} قصة بنجاح.`);
      }
    } catch {
      alert("ملف النسخة الاحتياطية غير صالح.");
    }
    e.target.value = "";
  };

  $("btn-memory-info").onclick = () => {
    const c = getCurrentChar();
    if (!c) return;
    const total = (c.messages || []).filter((m) => !m.hidden).length;
    $("mem-stats").textContent = `إجمالي الرسائل المحفوظة: ${total} • المُؤرشفة في الملخص: ${c.summarizedCount || 0} • النافذة الحية: آخر ${state.settings.windowSize} رسالة`;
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
      const total = (c.messages || []).filter((m) => !m.hidden).length;
      $("mem-stats").textContent = `✅ تم التحديث! إجمالي الرسائل: ${total} • المُؤرشفة في الملخص: ${c.summarizedCount || 0}`;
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
