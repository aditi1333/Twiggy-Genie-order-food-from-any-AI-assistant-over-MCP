import React, { useEffect, useRef, useState } from "react";
import {
  BadgeIndianRupee,
  Check,
  CircleUserRound,
  Leaf,
  LoaderCircle,
  MapPin,
  Plus,
  Send,
  Sparkles,
  Star,
  UtensilsCrossed,
} from "lucide-react";
import { api, EMPTY_CART, normalizeCart, normalizeOrder, sessionUserFrom } from "./api";
import { AuthProfileModal } from "./components/AuthProfileModal";
import { CartSidebar } from "./components/CartSidebar";
import { ToolTraceCard } from "./components/ToolTraceCard";
import {
  CartState,
  ChatMessage,
  DishRecommendation,
  OrderState,
  SessionUser,
  ToolTrace,
} from "./types";

const API_BASE_URL = import.meta.env.VITE_API_URL || "";

const QUICK_PROMPTS = [
  "Find top-rated veg biryani under ₹300",
  "Build a high-protein dinner under ₹450",
  "Show my cart",
  "Preview my order",
];

const WELCOME_HIGHLIGHTS = [
  { icon: UtensilsCrossed, title: "Find your craving", detail: "Explore local menus and popular dishes." },
  { icon: BadgeIndianRupee, title: "Stay on budget", detail: "Get thoughtful picks within your price range." },
  { icon: Leaf, title: "Eat your way", detail: "Keep your diet and allergens in mind." },
];

const ORDER_STEPS: OrderState["status"][] = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
];

function readSseFrames(buffer: string) {
  const frames = buffer.split("\n\n");
  return { rest: frames.pop() || "", frames };
}

function readableChatError(rawMessage: string): string {
  let message = rawMessage.trim();

  for (let depth = 0; depth < 3; depth += 1) {
    try {
      const parsed: unknown = JSON.parse(message);
      if (typeof parsed !== "object" || parsed === null) break;

      const body = parsed as {
        error?: { message?: unknown } | string;
        message?: unknown;
      };
      const nested =
        typeof body.error === "object" && body.error !== null
          ? body.error.message
          : typeof body.error === "string"
            ? body.error
            : body.message;

      if (typeof nested !== "string" || !nested.trim() || nested.trim() === message) break;
      message = nested.trim();
    } catch {
      break;
    }
  }

  const readable = message.replace(/\\n/g, " ").replace(/\s+/g, " ").trim();
  if (/model .*(?:not found|no longer available|unavailable)/i.test(readable)) {
    return "Genie's AI model is unavailable. Check GEMINI_MODEL in .env, restart the API server, and try again.";
  }
  if (readable.startsWith('{"error"') || readable.startsWith('{"code"')) {
    return "Genie couldn't finish that request. Please try again; if it continues, check the API server logs.";
  }
  return readable || "Genie couldn't finish that request. Please try again.";
}

function recordFrom(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function recommendationsFromTools(tools: ToolTrace[] = []): DishRecommendation[] {
  const recommendations = new Map<string, DishRecommendation>();

  for (const tool of tools) {
    if (tool.name !== "get_menu" || tool.status !== "done") continue;
    const result = recordFrom(tool.result);
    const restaurant = recordFrom(result?.restaurant);
    if (!restaurant || !Array.isArray(result?.dishes) || restaurant.is_open === false) continue;

    for (const value of result.dishes) {
      const dish = recordFrom(value);
      if (
        !dish ||
        dish.safe_for_profile !== true ||
        typeof dish.id !== "string" ||
        typeof dish.restaurant_id !== "string" ||
        typeof dish.name !== "string" ||
        typeof dish.price !== "number" ||
        !Number.isFinite(dish.price)
      ) {
        continue;
      }

      recommendations.set(dish.id, {
        id: dish.id,
        restaurant_id: dish.restaurant_id,
        restaurant_name: typeof restaurant.name === "string" ? restaurant.name : "Restaurant",
        name: dish.name,
        price: dish.price,
        veg_type: typeof dish.veg_type === "string" ? dish.veg_type : "dish",
        spice_level: typeof dish.spice_level === "number" ? dish.spice_level : 0,
        rating: typeof dish.rating === "number" ? dish.rating : 0,
        eta_minutes:
          typeof dish.estimated_eta_minutes === "number"
            ? dish.estimated_eta_minutes
            : undefined,
        allergens: Array.isArray(dish.allergens)
          ? dish.allergens.filter((allergen): allergen is string => typeof allergen === "string")
          : [],
      });
    }
  }

  return [...recommendations.values()].slice(0, 4);
}

function assistantTextForCards(text: string, dishes: DishRecommendation[]): string {
  if (dishes.length === 0) return text;
  const names = dishes.map((dish) => dish.name.toLowerCase());
  return text
    .split(/\r?\n/)
    .filter((line) => {
      const plainLine = line.replace(/[*`]/g, "").toLowerCase();
      const isDishLine = /^\s*[-*]\s+/.test(line) && names.some((name) => plainLine.includes(name));
      const isDishDetailLine =
        /^\s*[-*]\s+/.test(line) && /\b(price|spice level|rating|eta)\b/i.test(plainLine);
      return !isDishLine && !isDishDetailLine;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function inlineMarkdown(text: string): React.ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={index} className="font-bold text-slate-900">{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return <code key={index} className="rounded bg-slate-100 px-1 py-0.5 text-[0.9em] text-slate-700">{part.slice(1, -1)}</code>;
    }
    return <React.Fragment key={index}>{part}</React.Fragment>;
  });
}

function renderAssistantText(text: string): React.ReactNode {
  return text
    .trim()
    .split(/\n{2,}/)
    .filter(Boolean)
    .map((block, blockIndex) => {
      const lines = block.split(/\r?\n/).filter((line) => line.trim());
      const bulletLines = lines.map((line) => line.match(/^\s*[-*•]\s+(.+)$/));

      if (bulletLines.length > 0 && bulletLines.every(Boolean)) {
        return (
          <ul key={blockIndex} className="my-2 list-disc space-y-1 pl-5 marker:text-orange-500">
            {bulletLines.map((match, lineIndex) => (
              <li key={lineIndex}>{inlineMarkdown(match?.[1] ?? "")}</li>
            ))}
          </ul>
        );
      }

      if (lines.length === 1 && /^#{1,3}\s+/.test(lines[0])) {
        return (
          <h3 key={blockIndex} className="my-2 text-sm font-extrabold text-slate-900">
            {inlineMarkdown(lines[0].replace(/^#{1,3}\s+/, ""))}
          </h3>
        );
      }

      return (
        <p key={blockIndex} className="my-2 leading-6">
          {lines.map((line, lineIndex) => (
            <React.Fragment key={lineIndex}>
              {lineIndex > 0 && <br />}
              {inlineMarkdown(line)}
            </React.Fragment>
          ))}
        </p>
      );
    });
}

export function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem("genie_token"));
  const [user, setUser] = useState<SessionUser | null>(null);
  const [authOpen, setAuthOpen] = useState<boolean>(!localStorage.getItem("genie_token"));
  const [sessionId, setSessionId] = useState<string | null>(null);

  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "welcome",
      role: "assistant",
      text: "Hi! I am Twiggy Genie. Tell me what you are craving, your budget, or dietary needs, and I will build your cart.",
    },
  ]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [addingRecommendations, setAddingRecommendations] = useState<Record<string, boolean>>({});
  const [addedRecommendations, setAddedRecommendations] = useState<Record<string, number>>({});

  const [cart, setCart] = useState<CartState>(EMPTY_CART);
  const [cartError, setCartError] = useState<string | null>(null);
  const [activeOrder, setActiveOrder] = useState<OrderState | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, streaming]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;

    api<{ user: Parameters<typeof sessionUserFrom>[0]["user"]; profile: Parameters<typeof sessionUserFrom>[0]["profile"] }>(
      "/api/auth/me",
      {},
      token
    )
      .then((data) => {
        if (cancelled) return;
        setUser(sessionUserFrom(data));
        setAuthOpen(false);
      })
      .catch(() => {
        if (cancelled) return;
        localStorage.removeItem("genie_token");
        setToken(null);
        setUser(null);
        setAuthOpen(true);
      });

    api<{ cart: unknown }>("/api/cart", {}, token)
      .then((data) => {
        if (!cancelled) setCart(normalizeCart(data.cart));
      })
      .catch(() => {
        if (!cancelled) setCart(EMPTY_CART);
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleAuthSuccess = (nextUser: SessionUser, nextToken: string) => {
    setUser(nextUser);
    setToken(nextToken);
    localStorage.setItem("genie_token", nextToken);
    setAuthOpen(false);
  };

  const applyOrders = (orders: unknown) => {
    if (!Array.isArray(orders) || orders.length === 0) return;
    const mapped = orders.map(normalizeOrder).filter((order): order is OrderState => Boolean(order));
    const live = mapped.find((order) => order.status !== "DELIVERED" && order.status !== "CANCELLED");
    setActiveOrder(live || mapped[0] || null);
  };

  const sendMessage = async (textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!trimmed || streaming) return;
    if (!token) {
      setAuthOpen(true);
      return;
    }

    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: "user", text: trimmed };
    const assistantId = crypto.randomUUID();

    setMessages((prev) => [...prev, userMsg, { id: assistantId, role: "assistant", text: "", tools: [] }]);
    setInput("");
    setStreaming(true);

    try {
     const res = await fetch(`${API_BASE_URL}/api/chat`, {

        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          message: trimmed,
          ...(sessionId ? { session_id: sessionId } : {}),
        }),
      });

      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        const error = data.error;
        throw new Error(
          typeof error === "string" ? error : error?.message || "Chat request failed."
        );
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const handleEvent = (event: string, payload: Record<string, unknown>) => {
        if (event === "session" && typeof payload.session_id === "string") {
          setSessionId(payload.session_id);
          return;
        }

        if (event === "tool_call") {
          const tool: ToolTrace = {
            id: String(payload.id || crypto.randomUUID()),
            name: String(payload.name || "tool"),
            args: (payload.args as Record<string, unknown>) || {},
            status: "running",
          };
          setMessages((prev) =>
            prev.map((message) =>
              message.id === assistantId ? { ...message, tools: [...(message.tools || []), tool] } : message
            )
          );
          return;
        }

        if (event === "tool_result") {
          setMessages((prev) =>
            prev.map((message) =>
              message.id === assistantId
                ? {
                    ...message,
                    tools: (message.tools || []).map((tool) =>
                      tool.id === payload.id || (tool.name === payload.name && tool.status === "running")
                        ? {
                            ...tool,
                            result: payload.result,
                            status: payload.is_error ? "error" : "done",
                          }
                        : tool
                    ),
                  }
                : message
            )
          );
          return;
        }

        if (event === "token") {
          const chunk = String(payload.text || "");
          setMessages((prev) =>
            prev.map((message) =>
              message.id === assistantId ? { ...message, text: message.text + chunk } : message
            )
          );
          return;
        }

        if (event === "state" || event === "done") {
          if (payload.cart) setCart(normalizeCart(payload.cart));
          if (payload.active_orders) applyOrders(payload.active_orders);
        }

        if (event === "error") {
          const message = readableChatError(
            String(payload.message || "Genie could not finish that request.")
          );
          setMessages((prev) =>
            prev.map((item) =>
              item.id === assistantId ? { ...item, text: item.text || message } : item
            )
          );
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = readSseFrames(buffer);
        buffer = parsed.rest;

        for (const frame of parsed.frames) {
          let eventName = "message";
          const dataLines: string[] = [];
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) continue;
          try {
            handleEvent(eventName, JSON.parse(dataLines.join("\n")));
          } catch {
            // Ignore a partial frame.
          }
        }
      }
    } catch (err) {
      const message = readableChatError(
        err instanceof Error ? err.message : "Chat request failed."
      );
      setMessages((prev) =>
        prev.map((item) => (item.id === assistantId ? { ...item, text: item.text || message } : item))
      );
    } finally {
      setStreaming(false);
    }
  };

  const handleManualCartUpdate = async (dishId: string, quantity: number) => {
    if (!token) return;
    try {
      const data =
        quantity <= 0
          ? await api<{ cart: unknown }>(`/api/cart/items/${encodeURIComponent(dishId)}`, { method: "DELETE" }, token)
          : await api<{ cart: unknown }>(
              `/api/cart/items/${encodeURIComponent(dishId)}`,
              { method: "PATCH", body: JSON.stringify({ quantity }) },
              token
            );
      setCart(normalizeCart(data.cart));
      setCartError(null);
    } catch (err) {
      setCartError(err instanceof Error ? err.message : "Could not update your cart.");
    }
  };

  const handleClearCart = async () => {
    if (!token) return;
    try {
      const data = await api<{ cart: unknown }>("/api/cart", { method: "DELETE" }, token);
      setCart(normalizeCart(data.cart));
      setCartError(null);
    } catch (err) {
      setCartError(err instanceof Error ? err.message : "Could not clear your cart.");
    }
  };

  const handleAddRecommendation = async (
    messageId: string,
    dish: DishRecommendation
  ) => {
    if (!token) {
      setAuthOpen(true);
      return;
    }

    const key = `${messageId}:${dish.id}`;
    setAddingRecommendations((current) => ({ ...current, [key]: true }));
    try {
      const data = await api<{ cart: unknown }>(
        "/api/cart/items",
        {
          method: "POST",
          body: JSON.stringify({ dish_id: dish.id, quantity: 1 }),
        },
        token
      );
      setCart(normalizeCart(data.cart));
      setCartError(null);
      setAddedRecommendations((current) => ({
        ...current,
        [key]: (current[key] ?? 0) + 1,
      }));
    } catch (err) {
      setCartError(err instanceof Error ? err.message : "Could not add that dish to your basket.");
    } finally {
      setAddingRecommendations((current) => ({ ...current, [key]: false }));
    }
  };

  return (
    <div className="flex h-[100dvh] flex-col bg-[#fffaf4] text-slate-900">
      <header className="z-10 flex items-center justify-between border-b border-orange-100/80 bg-white/90 px-4 py-3 shadow-sm backdrop-blur sm:px-7">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gradient-to-br from-orange-500 to-rose-600 text-white shadow-md shadow-orange-200">
            <Sparkles size={20} aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-base font-extrabold leading-tight tracking-tight">Twiggy Genie</h1>
            <p className="mt-0.5 text-[11px] font-medium text-slate-500">Your personal food guide</p>
          </div>
        </div>

        <button
          onClick={() => setAuthOpen(true)}
          className="flex max-w-[62vw] items-center gap-2 rounded-full border border-orange-100 bg-orange-50/70 px-3 py-2 text-xs font-semibold text-slate-700 transition hover:border-orange-200 hover:bg-orange-100 sm:max-w-none sm:px-4"
        >
          <CircleUserRound size={16} className="shrink-0 text-orange-600" aria-hidden="true" />
          <span className="truncate">
            {user ? `${user.name} · ${user.city} · ${user.diet.toUpperCase()}` : "Sign in"}
          </span>
        </button>
      </header>

      {activeOrder && (
        <div className="border-b border-emerald-200 bg-emerald-50/90 px-4 py-2.5 sm:px-6">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-bold text-emerald-900">
              Order {activeOrder.id} • ₹{activeOrder.total}
              {activeOrder.restaurant_name ? ` • ${activeOrder.restaurant_name}` : ""}
            </span>
            <div className="flex items-center gap-1.5">
              {ORDER_STEPS.map((step, idx) => {
                const activeIdx = ORDER_STEPS.indexOf(activeOrder.status);
                const done = activeIdx >= 0 && idx <= activeIdx;
                return (
                  <span
                    key={step}
                    className={`rounded-full px-2.5 py-0.5 font-semibold ${
                      done ? "bg-emerald-600 text-white" : "bg-emerald-100 text-emerald-700"
                    }`}
                  >
                    {step.replace(/_/g, " ")}
                  </span>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex-1 overflow-y-auto bg-gradient-to-br from-[#fffaf4] via-[#fffdf9] to-[#f5faf7] px-4 py-5 sm:px-7 sm:py-8">
            <div className="mx-auto w-full max-w-5xl space-y-5">
              {messages.length === 1 && messages[0].id === "welcome" && (
                <section className="overflow-hidden rounded-[2rem] border border-orange-100 bg-white shadow-sm shadow-orange-100/60">
                  <div className="bg-gradient-to-r from-orange-50 via-amber-50 to-emerald-50/70 px-6 py-7 sm:px-9 sm:py-9">
                    <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-orange-200/80 bg-white/80 px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.16em] text-orange-700">
                      <Sparkles size={14} aria-hidden="true" />
                      Your food, your way
                    </div>
                    <h2 className="max-w-2xl text-3xl font-black leading-tight tracking-tight text-slate-900 sm:text-4xl">
                      What sounds delicious today?
                    </h2>
                    <p className="mt-3 max-w-2xl text-sm leading-6 text-slate-600 sm:text-base">
                      Tell Genie what you’re craving, your budget, or how you like to eat. We’ll find a
                      meal that feels right and help you build your cart.
                    </p>
                    <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs font-semibold text-slate-600">
                      <span className="inline-flex items-center gap-1.5"><MapPin size={14} className="text-orange-600" aria-hidden="true" /> Local menus</span>
                      <span className="inline-flex items-center gap-1.5"><Leaf size={14} className="text-emerald-600" aria-hidden="true" /> Your preferences</span>
                      <span className="inline-flex items-center gap-1.5"><BadgeIndianRupee size={14} className="text-orange-600" aria-hidden="true" /> Your budget</span>
                    </div>
                  </div>
                  <div className="grid gap-px border-t border-orange-100 bg-orange-100 sm:grid-cols-3">
                    {WELCOME_HIGHLIGHTS.map(({ icon: Icon, title, detail }) => (
                      <div key={title} className="flex gap-3 bg-white px-5 py-4 sm:px-6">
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-orange-50 text-orange-600">
                          <Icon size={18} aria-hidden="true" />
                        </span>
                        <div>
                          <h3 className="text-xs font-bold text-slate-800">{title}</h3>
                          <p className="mt-1 text-[11px] leading-4 text-slate-500">{detail}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

            {messages.filter((message) => message.id !== "welcome").map((msg) => {
              const recommendations =
                msg.role === "assistant" ? recommendationsFromTools(msg.tools) : [];
              const displayText =
                msg.role === "assistant"
                  ? assistantTextForCards(msg.text, recommendations)
                  : msg.text;

              return (
              <div key={msg.id} className={`flex items-end gap-2.5 sm:gap-3 ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
                {msg.role === "assistant" && (
                  <span className="mb-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-orange-500 to-rose-600 text-white shadow-sm">
                    <Sparkles size={15} aria-hidden="true" />
                  </span>
                )}
                <div
                  className={`max-w-[88%] rounded-3xl px-4 py-3.5 text-sm leading-6 shadow-sm sm:max-w-[78%] sm:px-5 ${
                    msg.role === "user"
                      ? "rounded-br-lg bg-gradient-to-br from-orange-500 to-orange-600 text-white shadow-orange-200/70"
                      : "rounded-bl-lg border border-slate-100 bg-white text-slate-700 shadow-slate-200/60"
                  }`}
                >
                  <div className={`mb-1.5 text-[10px] font-bold uppercase tracking-[0.14em] ${msg.role === "user" ? "text-orange-100" : "text-orange-600"}`}>
                    {msg.role === "user" ? "You" : "Twiggy Genie"}
                  </div>
                  {msg.tools && msg.tools.length > 0 && (
                    <div className="mb-2">
                      {msg.tools.map((tool) => (
                        <ToolTraceCard key={tool.id} tool={tool} />
                      ))}
                    </div>
                  )}
                  <div className="leading-relaxed">
                    {displayText && msg.role === "assistant"
                      ? renderAssistantText(displayText)
                      : displayText}
                    {!displayText && streaming && msg.role === "assistant" ? (
                      <span className="inline-flex items-center gap-2 text-slate-500">
                        <span className="flex gap-1" aria-hidden="true">
                          <i className="h-1.5 w-1.5 animate-bounce rounded-full bg-orange-400 [animation-delay:-0.2s]" />
                          <i className="h-1.5 w-1.5 animate-bounce rounded-full bg-orange-400 [animation-delay:-0.1s]" />
                          <i className="h-1.5 w-1.5 animate-bounce rounded-full bg-orange-400" />
                        </span>
                        Finding something delicious…
                      </span>
                    ) : null}
                    {recommendations.length > 0 && (
                      <section className="mt-4 border-t border-orange-100 pt-4">
                        <div className="mb-3 flex items-center justify-between gap-2">
                          <div>
                            <h3 className="text-xs font-extrabold text-slate-800">A few picks for you</h3>
                            <p className="mt-0.5 text-[10px] text-slate-500">Choose one to add it straight to your basket.</p>
                          </div>
                          <span className="rounded-full bg-emerald-50 px-2 py-1 text-[9px] font-bold uppercase tracking-wide text-emerald-700">
                            Matches your preferences
                          </span>
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {recommendations.map((dish) => {
                            const key = `${msg.id}:${dish.id}`;
                            const isAdding = Boolean(addingRecommendations[key]);
                            const addedCount = addedRecommendations[key] ?? 0;

                            return (
                              <article key={dish.id} className="rounded-2xl border border-slate-200 bg-gradient-to-br from-white to-orange-50/50 p-3.5 shadow-sm">
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <h4 className="font-bold leading-5 text-slate-900">{dish.name}</h4>
                                    <p className="mt-1 truncate text-[11px] text-slate-500">{dish.restaurant_name}</p>
                                  </div>
                                  <span className="shrink-0 rounded-lg bg-orange-100 px-2 py-1 text-xs font-extrabold text-orange-800">
                                    ₹{dish.price}
                                  </span>
                                </div>
                                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] font-medium text-slate-500">
                                  <span className="inline-flex items-center gap-1">
                                    <Leaf size={12} className="text-emerald-600" aria-hidden="true" />
                                    {dish.veg_type}
                                  </span>
                                  <span>Spice {dish.spice_level}/5</span>
                                  {dish.rating > 0 && (
                                    <span className="inline-flex items-center gap-1">
                                      <Star size={11} className="fill-amber-400 text-amber-400" aria-hidden="true" />
                                      {dish.rating.toFixed(1)}
                                    </span>
                                  )}
                                  {dish.eta_minutes !== undefined && <span>{dish.eta_minutes} min</span>}
                                </div>
                                {dish.allergens.length > 0 && (
                                  <p className="mt-2 text-[10px] text-slate-400">
                                    Contains: {dish.allergens.join(", ")}
                                  </p>
                                )}
                                <div className="mt-3 flex items-center gap-2">
                                  <button
                                    type="button"
                                    disabled={isAdding}
                                    onClick={() => handleAddRecommendation(msg.id, dish)}
                                    aria-label={`${addedCount ? "Add another" : "Add"} ${dish.name} to basket`}
                                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-orange-600 px-3 py-2 text-xs font-bold text-white transition hover:bg-orange-700 disabled:cursor-wait disabled:opacity-60"
                                  >
                                    {isAdding ? (
                                      <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                                    ) : addedCount > 0 ? (
                                      <Plus size={14} aria-hidden="true" />
                                    ) : (
                                      <Plus size={14} aria-hidden="true" />
                                    )}
                                    {isAdding ? "Adding…" : addedCount > 0 ? "Add another" : "Add to basket"}
                                  </button>
                                  {addedCount > 0 && (
                                    <span className="inline-flex shrink-0 items-center gap-1 text-[10px] font-semibold text-emerald-700">
                                      <Check size={13} aria-hidden="true" />
                                      Added{addedCount > 1 ? ` ×${addedCount}` : ""}
                                    </span>
                                  )}
                                </div>
                              </article>
                            );
                          })}
                        </div>
                      </section>
                    )}
                  </div>
                </div>
                {msg.role === "user" && (
                  <span className="mb-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-200 text-[11px] font-bold text-slate-600">
                    {user?.name.charAt(0).toUpperCase() || "Y"}
                  </span>
                )}
              </div>
              );
            })}
              <div ref={bottomRef} />
            </div>
          </div>

          <div className="border-t border-orange-100 bg-white/95 px-3 py-3 shadow-[0_-8px_24px_rgba(15,23,42,0.03)] sm:px-6 sm:py-4">
            <div className="mx-auto max-w-5xl">
            <div className="mb-2.5 flex flex-wrap gap-2">
              {QUICK_PROMPTS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={streaming}
                  onClick={() => sendMessage(chip)}
                  className="rounded-full border border-orange-200/90 bg-orange-50/80 px-3 py-1.5 text-[11px] font-semibold text-orange-800 transition hover:border-orange-300 hover:bg-orange-100 disabled:cursor-not-allowed disabled:opacity-50 sm:text-xs"
                >
                  {chip}
                </button>
              ))}
            </div>

            <form
              onSubmit={(event) => {
                event.preventDefault();
                sendMessage(input);
              }}
              className="flex gap-2 rounded-2xl border border-slate-200 bg-white p-1.5 shadow-sm transition focus-within:border-orange-300 focus-within:ring-4 focus-within:ring-orange-100"
            >
              <input
                type="text"
                aria-label="Ask Twiggy Genie"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                placeholder="Ask Genie to search menus, modify your cart, or checkout..."
                className="min-w-0 flex-1 bg-transparent px-3 py-2 text-sm text-slate-800 outline-none placeholder:text-slate-400 sm:px-4"
              />
              <button
                type="submit"
                disabled={streaming || !input.trim()}
                className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-gradient-to-r from-orange-500 to-orange-600 px-4 py-2.5 text-sm font-bold text-white shadow-sm shadow-orange-200 transition hover:from-orange-600 hover:to-orange-700 disabled:cursor-not-allowed disabled:opacity-50 sm:px-5"
              >
                {streaming ? "Finding…" : <><span className="hidden sm:inline">Send</span><Send size={16} aria-hidden="true" /></>}
              </button>
            </form>
            <p className="mt-2 text-center text-[10px] text-slate-400">
              Genie considers your saved diet, allergens, location, and budget.
            </p>
            </div>
          </div>
        </main>

        <CartSidebar
          cart={cart}
          error={cartError}
          onUpdateQty={handleManualCartUpdate}
          onClearCart={handleClearCart}
          onPromptCheckout={() => sendMessage("Preview my order")}
        />
      </div>

      <AuthProfileModal
        isOpen={authOpen}
        user={user}
        token={token}
        onClose={() => setAuthOpen(false)}
        onAuthSuccess={handleAuthSuccess}
      />
    </div>
  );
}

export default App;
