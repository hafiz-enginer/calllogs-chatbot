const chatWindow = document.getElementById("chat-window");
const chatInput = document.getElementById("chat-input");
const sendBtn = document.getElementById("send-btn");

let memory = [];          // LLM ke liye chat history
let productsCache = [];   // backend se loaded products
let savedProducts = [];   // tumhari "saved products" list
let lastProductName = null;

// meeting flow state (Streamlit jaisa)
let meetingFlow = {
  active: false,
  step: 0,      // 0 = off, 1 = name, 2 = phone, 3 = date, 4 = time, 5 = confirm
  name: null,
  phone: null,
  date: null,
  time: null,
  productName: null,
};

function appendMessage(role, text) {
  const div = document.createElement("div");
  div.classList.add("message", role);
  div.innerText = text;
  chatWindow.appendChild(div);
  chatWindow.scrollTop = chatWindow.scrollHeight;
}

// Initial system msg
appendMessage(
  "system",
  "👋 Welcome! Ask me about products, prices, say 'show products', or 'arrange meeting'."
);

// Load products from backend
async function loadProducts() {
  try {
    const res = await fetch("/api/products");
    const data = await res.json();
    if (data.success) {
      productsCache = data.data || [];
    }
  } catch (err) {
    console.error("Failed to load products", err);
  }
}
loadProducts();

// ---------- helpers for intent + product detection ----------
const ADD_KEYWORDS = ["add", "save", "include", "keep", "mark"];
const REMOVE_KEYWORDS = ["remove", "delete", "forget", "dont need", "don't need", "no need"];
const INFO_KEYWORDS = [
  "price",
  "how much",
  "what is the price",
  "tell me about",
  "details",
  "detail",
  "what's the price",
  "what about",
];

const PRONOUN_KEYWORDS = ["it", "this product", "that product", "this one", "that one"];

function normalize(text) {
  return text.toLowerCase().replace(/[^\w\s]/g, " ").trim();
}

function findProductInText(text) {
  const t = normalize(text);
  for (const p of productsCache) {
    const name = (p.name || "").toLowerCase().trim();
    if (!name) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("\\b" + escaped + "\\b", "i");
    if (re.test(t)) return p;
  }
  return null;
}

function detectIntent(text) {
  const t = normalize(text);
  if (ADD_KEYWORDS.some(k => t.includes(k))) return "add";
  if (REMOVE_KEYWORDS.some(k => t.includes(k))) return "remove";
  if (INFO_KEYWORDS.some(k => t.includes(k))) return "info";
  return null;
}

function isMeetingKeyword(text) {
  const t = normalize(text);
  const keys = ["arrange meeting", "schedule meeting", "book meeting", "set a meeting", "want meeting"];
  return keys.some(k => t.includes(k));
}

function showSavedProductsMessage() {
  if (!savedProducts.length) {
    appendMessage("bot", "🛒 Saved products is empty.");
    return;
  }
  const lines = savedProducts.map((n, i) => `${i + 1}. ${n}`);
  appendMessage("bot", "🛒 Saved products:\n" + lines.join("\n"));
}

// ---------- Meeting flow (frontend side) ----------
function isValidPkPhone(str) {
  const p = (str || "").replace(/\s+/g, "");
  return /^(?:\+92|92|0)?3[0-9]{9}$/.test(p);
}

function normalizePhone(str) {
  let num = (str || "").replace(/\D/g, "");
  if (num.startsWith("0") && num.length === 11) return "+92" + num.slice(1);
  if (num.startsWith("92") && num.length === 12) return "+" + num;
  if (num.startsWith("3") && num.length === 10) return "+92" + num;
  if (num.startsWith("92") && num.length > 12) return "+92" + num.slice(-10);
  return "+92" + num.slice(-10);
}

function isValidDateYMD(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const d = new Date(str + "T00:00:00");
  const [y, m, day] = str.split("-").map(Number);
  return d.getFullYear() === y && d.getMonth() + 1 === m && d.getDate() === day;
}

function isValidTime12h(str) {
  return /^(0?[1-9]|1[0-2]):[0-5][0-9]\s?(AM|PM|am|pm)$/.test(str.trim());
}

async function handleMeetingFlow(text) {
  const t = text.trim();
  // Step 1: ask / extract name
  if (meetingFlow.step === 1) {
    if (!t) {
      const msg = "Let's set up a quick meeting — what's your full name?";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      return;
    }
    try {
      const res = await fetch("/api/extract-name", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: t }),
      });
      const data = await res.json();
      const name = data.name || null;
      if (name) {
        meetingFlow.name = name;
        meetingFlow.step = 2;
        const msg = `Thanks ${name}! Could you please share your phone number (in +92 format)?`;
        appendMessage("bot", msg);
        memory.push({ role: "assistant", content: msg });
      } else {
        const msg = "Please type your full name to proceed.";
        appendMessage("bot", msg);
        memory.push({ role: "assistant", content: msg });
      }
    } catch (err) {
      console.error("extract-name error", err);
      const msg = "Please type your full name.";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
    }
    return;
  }

  // Step 2: phone
  if (meetingFlow.step === 2) {
    if (!t) {
      const msg = "Please provide your contact number (e.g., +923001234567).";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      return;
    }
    if (!isValidPkPhone(t)) {
      const msg = "⚠️ That doesn’t look like a valid phone number. Please use +923XXXXXXXXX format.";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      return;
    }
    meetingFlow.phone = normalizePhone(t);

    if (!savedProducts.length) {
      const msg = "You have no saved products. Please add at least one product first (e.g., 'add eee').";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      // meeting flow end
      meetingFlow = {
        active: false,
        step: 0,
        name: null,
        phone: null,
        date: null,
        time: null,
        productName: null,
      };
      return;
    }

    meetingFlow.productName = savedProducts[0];
    meetingFlow.step = 3;
    const msg = "Got it! We'll use your saved products for this meeting. Please tell me the date you'd like to schedule it (YYYY-MM-DD).";
    appendMessage("bot", msg);
    memory.push({ role: "assistant", content: msg });
    return;
  }

  // Step 3: date
  if (meetingFlow.step === 3) {
    if (!t || !isValidDateYMD(t)) {
      const msg = "⚠️ Please use valid date format (YYYY-MM-DD). Example: 2025-12-12.";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      return;
    }
    meetingFlow.date = t;
    meetingFlow.step = 4;
    const msg = "Great! What time would you prefer for the meeting? (e.g., 10:30 AM)";
    appendMessage("bot", msg);
    memory.push({ role: "assistant", content: msg });
    return;
  }

  // Step 4: time
  if (meetingFlow.step === 4) {
    if (!t || !isValidTime12h(t)) {
      const msg = "⚠️ Please provide time like '10:30 AM' or '2:00 PM'.";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      return;
    }
    meetingFlow.time = t;
    meetingFlow.step = 5;

    const productNames = meetingFlow.productName || "—";
    const summary =
      "📝 Here’s what I’ve got:\n\n" +
      `Name: ${meetingFlow.name}\n` +
      `Phone: ${meetingFlow.phone}\n` +
      `Products: ${productNames}\n` +
      `Date: ${meetingFlow.date}\n` +
      `Time: ${meetingFlow.time}\n\n` +
      "Would you like me to confirm and submit this meeting? (yes / no)";
    appendMessage("bot", summary);
    memory.push({ role: "assistant", content: summary });
    return;
  }

  // Step 5: confirm yes/no
  if (meetingFlow.step === 5) {
    const low = t.toLowerCase();
    if (!low) {
      const msg = "Please reply with 'yes' to confirm or 'no' to cancel.";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      return;
    }

    if (/\byes\b/.test(low)) {
      // send to backend /api/meeting
      const productObj =
        productsCache.find(p => (p.name || "") === meetingFlow.productName) ||
        {};

      try {
        const res = await fetch("/api/meeting", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            customerName: meetingFlow.name,
            phoneNumber: meetingFlow.phone,
            product: productObj,
            date: meetingFlow.date,
            time: meetingFlow.time,
          }),
        });
        const data = await res.json();
        if (data.success) {
          const msg = `✅ Your meeting has been confirmed for ${meetingFlow.date} at ${meetingFlow.time}.`;
          appendMessage("bot", msg);
          memory.push({ role: "assistant", content: msg });
        } else {
          const msg = `⚠️ Could not submit meeting details. ${data.error || "Please try again later."}`;
          appendMessage("bot", msg);
          memory.push({ role: "assistant", content: msg });
        }
      } catch (err) {
        console.error("meeting error", err);
        const msg = "⚠️ Could not submit meeting details due to a network error.";
        appendMessage("bot", msg);
        memory.push({ role: "assistant", content: msg });
      }

      // reset
      meetingFlow = {
        active: false,
        step: 0,
        name: null,
        phone: null,
        date: null,
        time: null,
        productName: null,
      };
      return;
    }

    if (/\bno\b/.test(low)) {
      const msg = "No worries! Meeting cancelled.";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      meetingFlow = {
        active: false,
        step: 0,
        name: null,
        phone: null,
        date: null,
        time: null,
        productName: null,
      };
      return;
    }

    const msg = "Please reply with 'yes' or 'no' to confirm your meeting.";
    appendMessage("bot", msg);
    memory.push({ role: "assistant", content: msg });
    return;
  }
}

// ---------- main sendMessage flow ----------
async function sendMessage() {
  const text = chatInput.value.trim();
  if (!text) return;

  appendMessage("user", text);
  chatInput.value = "";

  // memory mein user msg add
  memory.push({ role: "user", content: text });

  // Agar meetingFlow already active hai -> sirf meeting steps handle honge
  if (meetingFlow.active) {
    await handleMeetingFlow(text);
    return;
  }

  const normalized = normalize(text);
  const intent = detectIntent(text);

  // product object nikal lo agar text mein direct naam ho
  let productObj = findProductInText(text);
  let productName = productObj ? productObj.name : null;

  // agar product nahi mila aur pronoun use hua ho to lastProductName use karo
  if (!productName && PRONOUN_KEYWORDS.some(k => normalized.includes(k)) && lastProductName) {
    productName = lastProductName;
    productObj = productsCache.find(p => p.name === lastProductName) || null;
  }

  // --------- meeting start keywords (arrange meeting etc.) ---------
  if (isMeetingKeyword(text)) {
    meetingFlow = {
      active: true,
      step: 1,
      name: null,
      phone: null,
      date: null,
      time: null,
      productName: null,
    };
    const msg = "Sure! Let's schedule a quick follow-up. What's your full name?";
    appendMessage("bot", msg);
    memory.push({ role: "assistant", content: msg });
    return;
  }

  // --------- services (rule-based) ---------
  const serviceKeywords = ["your service", "your services", "services", "what can you do", "help you with"];
  if (serviceKeywords.some(k => normalized.includes(k))) {
    const msg =
      "I can help you with checking product names and prices, " +
      "scheduling meetings, and collecting your phone number for follow-ups. " +
      "How can I assist you today?";
    appendMessage("bot", msg);
    memory.push({ role: "assistant", content: msg });
    return;
  }

  // --------- show products (rule-based) ---------
  if (["show products", "list products", "see products"].some(k => normalized.includes(k))) {
    if (!productsCache.length) {
      appendMessage("bot", "No products available.");
    } else {
      const lines = productsCache.map((p, i) => {
        const price = p.price ?? "";
        return `${i + 1}. ${p.name} — ${price} PKR`;
      });
      appendMessage("bot", "🛍️ Product List:\n" + lines.join("\n"));
    }
    memory.push({ role: "assistant", content: "Product list shown to user." });
    return;
  }

  // --------- add / remove / info (rule-based, savedProducts) ---------
  if (intent === "add") {
    if (!productName) {
      const msg = "⚠️ Please mention which product you'd like to add (e.g., 'Add CCTV').";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      return;
    }
    lastProductName = productName;
    if (!savedProducts.includes(productName)) {
      savedProducts.push(productName);
      const msg = `✅ Added ${productName} to your saved products!`;
      appendMessage("bot", msg);
      showSavedProductsMessage();
      memory.push({ role: "assistant", content: msg });
    } else {
      const msg = `ℹ️ ${productName} is already in your saved products.`;
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
    }
    return;
  }

  if (intent === "remove") {
    if (!productName) {
      const msg = "⚠️ Please say which product to remove (e.g., 'Remove CCTV').";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      return;
    }
    lastProductName = productName;
    if (savedProducts.includes(productName)) {
      savedProducts = savedProducts.filter(n => n !== productName);
      const msg = `🗑️ Removed ${productName} from your saved products.`;
      appendMessage("bot", msg);
      showSavedProductsMessage();
      memory.push({ role: "assistant", content: msg });
    } else {
      const msg = `ℹ️ ${productName} was not in your saved products.`;
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
    }
    return;
  }

  if (intent === "info") {
    if (!productName && lastProductName) {
      productObj = productsCache.find(p => p.name === lastProductName) || null;
      productName = lastProductName;
    }
    if (!productName || !productObj) {
      const msg = "⚠️ I couldn't find that product in the catalog.";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      return;
    }
    lastProductName = productName;
    const price = productObj.price ?? 0;
    const msg = `💡 ${productObj.name} — Price: 💰 ${price} PKR`;
    appendMessage("bot", msg);
    memory.push({ role: "assistant", content: msg });
    return;
  }

  // --------- Default: LLM backend chat (/api/chat) ---------
  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: text,
        memory: memory,
        products: productsCache,
      }),
    });

    const data = await res.json();
    const reply = data.reply || "⚠️ No reply";

    // backend se agar SHOW_PRODUCTS aya ho
    if (reply === "SHOW_PRODUCTS") {
      if (!productsCache.length && Array.isArray(data.products)) {
        productsCache = data.products;
      }
      if (!productsCache.length) {
        appendMessage("bot", "No products available.");
      } else {
        const lines = productsCache.map((p, i) => {
          const price = p.price ?? "";
          return `${i + 1}. ${p.name} — ${price} PKR`;
        });
        appendMessage("bot", "🛍️ Product List:\n" + lines.join("\n"));
      }
      memory.push({ role: "assistant", content: "Product list shown to user." });
      return;
    }

    // Agar LLM future mein START_MEETING_FLOW de to bhi support:
    if (reply === "START_MEETING_FLOW") {
      meetingFlow = {
        active: true,
        step: 1,
        name: null,
        phone: null,
        date: null,
        time: null,
        productName: null,
      };
      const msg = "Sure! Let's schedule a quick follow-up. What's your full name?";
      appendMessage("bot", msg);
      memory.push({ role: "assistant", content: msg });
      return;
    }

    appendMessage("bot", reply);
    memory.push({ role: "assistant", content: reply });
  } catch (err) {
    console.error(err);
    const msg = "⚠️ Backend error, please try again.";
    appendMessage("bot", msg);
    memory.push({ role: "assistant", content: msg });
  }
}

sendBtn.addEventListener("click", () => {
  sendMessage();
});

chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    sendMessage();
  }
});
