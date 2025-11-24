from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import HTMLResponse
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel
from typing import List, Dict, Optional
import os
import re
import datetime
import requests
from dotenv import load_dotenv
from openai import OpenAI

# Load env
load_dotenv()
OPENAI_KEY = os.getenv("OPENAI_API_KEY")
PRODUCTS_API = os.getenv("PRODUCTS_API")
MEETINGS_API = os.getenv("MEETINGS_API")

if not OPENAI_KEY:
    raise RuntimeError("OPENAI_API_KEY not set")

client = OpenAI(api_key=OPENAI_KEY)

app = FastAPI()

# CORS (frontend React / normal website dono ke liye open)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# static & templates
app.mount("/static", StaticFiles(directory="static"), name="static")
templates = Jinja2Templates(directory="templates")

BOT_CONTEXT = (
    "You are Call Logs ChatBot 🤝. You help users with checking product names/prices, "
    "scheduling meetings, and collecting user phone numbers (no email required). "
    "Keep answers short and helpful. "
    "If user asks to see all products, reply with the single token: SHOW_PRODUCTS. "
    "If user wants to start meeting flow reply with START_MEETING_FLOW. "
    "Do not modify saved products unless user explicitly asks to add or remove."
)

cached_products: List[Dict] = []


def fetch_products_once() -> List[Dict]:
    """Backend se products fetch karke cache kar deta hai."""
    global cached_products
    if cached_products:
        return cached_products
    if not PRODUCTS_API:
        return []
    try:
        r = requests.get(PRODUCTS_API, timeout=10)
        r.raise_for_status()
        d = r.json()
        if isinstance(d, dict) and d.get("success") and isinstance(d.get("data"), list):
            cached_products = d["data"]
            return cached_products
    except Exception as e:
        print("PRODUCTS_API error:", e)
        return []
    return []


# ------------ intent helpers (Streamlit wali logic) ------------
ADD_KEYWORDS = ["add", "save", "include", "keep", "mark"]
REMOVE_KEYWORDS = ["remove", "delete", "forget", "dont need", "don't need", "no need"]
INFO_KEYWORDS = [
    "price",
    "how much",
    "what is the price",
    "tell me about",
    "details",
    "detail",
    "what's the price",
    "what about",
]


def normalize_text(t: str) -> str:
    return re.sub(r"[^\w\s]", " ", t.lower()).strip()


def detect_intent_and_target(user_text: str, products_list: List[Dict]):
    txt = normalize_text(user_text)
    matched = None
    for p in products_list:
        name = p.get("name", "").lower().strip()
        if name and re.search(rf"\b{re.escape(name)}\b", txt):
            matched = p["name"]
            break

    if any(k in txt for k in REMOVE_KEYWORDS):
        return "remove", matched
    if any(k in txt for k in ADD_KEYWORDS):
        return "add", matched
    if any(k in txt for k in INFO_KEYWORDS):
        return "info", matched
    return None, matched


# ------------ phone helpers (meeting API ke liye) ------------
def normalize_phone(num: str) -> str:
    if not num:
        return ""
    num = re.sub(r"\D", "", num)
    if num.startswith("0") and len(num) == 11:
        return "+92" + num[1:]
    elif num.startswith("92") and len(num) == 12:
        return "+" + num
    elif num.startswith("3") and len(num) == 10:
        return "+92" + num
    elif num.startswith("+92") and len(num) == 13:
        return num
    return "+92" + num[-10:] if len(num) >= 10 else num


def is_valid_pakistani_number(phone: str) -> bool:
    if not phone or not isinstance(phone, str):
        return False
    p = phone.strip().replace(" ", "")
    pattern = re.compile(r"^(?:\+92|92|0)?3[0-9]{9}$")
    return bool(pattern.match(p))


# ------------ LLM based name extractor (Streamlit wali) ------------
def extract_name_with_llm(text: str) -> Optional[str]:
    if not text:
        return None

    try:
        resp = client.chat.completions.create(
            model="gpt-4o-mini",
            messages=[
                {
                    "role": "system",
                    "content": (
                        "You are a strict name extractor for a sales chatbot.\n"
                        "- Extract ONLY the customer's personal name (1 to 3 words).\n"
                        "- Do NOT include any extra words, explanations, or punctuation.\n"
                        "- If you cannot clearly find a name, reply with exactly: NONE"
                    ),
                },
                {"role": "user", "content": text},
            ],
            temperature=0,
            max_tokens=15,
        )

        raw = (resp.choices[0].message.content or "").strip()

        if raw.upper() == "NONE":
            return None

        name = raw.replace("\n", " ").strip()
        name = re.sub(r"[^A-Za-z\s']", " ", name)
        name = re.sub(r"\s+", " ", name).strip()
        if not name:
            return None

        lower = name.lower()
        banned = [
            "sorry",
            "cannot extract",
            "can not extract",
            "provided text",
            "your name",
            "email",
            "phone",
            "contact",
            "assistant",
            "please provide",
            "i am a",
            "i'm a",
        ]
        if any(b in lower for b in banned):
            return None

        parts = name.split()
        parts = parts[:3]
        parts = [p.capitalize() for p in parts]
        cleaned = " ".join(parts)

        if len(cleaned) < 2:
            return None

        return cleaned

    except Exception:
        return None


# ------------ Pydantic models ------------
class ChatRequest(BaseModel):
    message: str
    memory: Optional[List[Dict]] = None
    products: Optional[List[Dict]] = None


class ChatResponse(BaseModel):
    reply: str
    products: Optional[List[Dict]] = None


class MeetingRequest(BaseModel):
    customerName: str
    phoneNumber: str
    product: Dict
    date: str
    time: str


class MeetingResponse(BaseModel):
    success: bool
    backend_status: Optional[int] = None
    backend_body: Optional[Dict] = None
    error: Optional[str] = None


class NameRequest(BaseModel):
    text: str


class NameResponse(BaseModel):
    name: Optional[str] = None


# ------------ Routes ------------

@app.get("/", response_class=HTMLResponse)
async def index(request: Request):
    """HTML frontend serve karta hai."""
    return templates.TemplateResponse("index.html", {"request": request})


@app.get("/api/products")
async def api_products():
    products = fetch_products_once()
    return {"success": True, "count": len(products), "data": products}


@app.post("/api/chat", response_model=ChatResponse)
async def api_chat(body: ChatRequest):
    """Chat endpoint with basic intent handling + LLM."""
    products = body.products or fetch_products_once()
    memory = body.memory or []
    user_msg = body.message or ""
    normalized = user_msg.lower().strip()

    intent, target_name = detect_intent_and_target(user_msg, products)

    # Services (rule-based)
    service_keywords = ["your service", "your services", "services", "what can you do", "help you with"]
    if any(k in normalized for k in service_keywords):
        reply = (
            "I can help you with checking product names and prices, "
            "scheduling meetings, and collecting your phone number. "
            "How can I assist you today?"
        )
        return ChatResponse(reply=reply, products=products)

    # Price/info (rule-based)
    if intent == "info" and target_name:
        product = next(
            (p for p in products if p.get("name", "").lower() == target_name.lower()),
            None,
        )
        if product:
            price = product.get("price", 0)
            try:
                price_str = f"{int(price):,}"
            except Exception:
                price_str = str(price)
            reply = f"💡 {product.get('name')} — Price: 💰 {price_str} PKR"
        else:
            reply = "⚠️ I couldn't find that product in the catalog."
        return ChatResponse(reply=reply, products=products)

    # Show products token
    if any(x in normalized for x in ["show products", "list products", "see products"]):
        return ChatResponse(reply="SHOW_PRODUCTS", products=products)

    # Otherwise: LLM chat
    messages = [{"role": "system", "content": BOT_CONTEXT}]
    for m in memory[-12:]:
        if isinstance(m, dict) and "role" in m and "content" in m:
            messages.append(m)
    product_names = [p.get("name", "") for p in products][:40]
    if product_names:
        messages.append(
            {"role": "system", "content": "Available products: " + ", ".join(product_names)}
        )
    messages.append({"role": "user", "content": user_msg})

    try:
        resp = client.chat.completions.create(
            model="gpt-4o-mini",
            messages=messages,
            temperature=0.4,
            max_tokens=400,
        )
        reply = resp.choices[0].message.content
    except Exception as e:
        reply = f"⚠️ Error contacting OpenAI: {e}"

    return ChatResponse(reply=reply, products=products)


@app.post("/api/meeting", response_model=MeetingResponse)
async def api_meeting(body: MeetingRequest):
    """Meeting final details MEETINGS_API pe forward karta hai."""
    if not MEETINGS_API:
        return MeetingResponse(success=False, error="MEETINGS_API not configured")

    # simple server side validation
    if not body.customerName or not body.phoneNumber or not body.product:
        return MeetingResponse(success=False, error="Missing required fields")

    normalized_phone = normalize_phone(body.phoneNumber)
    if not is_valid_pakistani_number(normalized_phone):
        return MeetingResponse(success=False, error="Invalid Pakistani phone number")

    payload = {
        "customerName": body.customerName,
        "phoneNumber": normalized_phone,
        "product": body.product,
        "status": "Follow Up Required",
        "followDates": [body.date],
        "followTimes": [body.time],
        "details": ["Customer asked for demo"],
        "contactMethod": "By ChatBot",
    }

    try:
        r = requests.post(MEETINGS_API, json=payload, timeout=15)
        ok = r.status_code in (200, 201)
        try:
            backend_body = r.json()
        except Exception:
            backend_body = {"raw": r.text}

        return MeetingResponse(
            success=ok,
            backend_status=r.status_code,
            backend_body=backend_body,
            error=None if ok else "Non-200 from backend",
        )
    except Exception as e:
        return MeetingResponse(success=False, error=str(e))


@app.post("/api/extract-name", response_model=NameResponse)
async def api_extract_name(body: NameRequest):
    name = extract_name_with_llm(body.text)
    return NameResponse(name=name)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)
