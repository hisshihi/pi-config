import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS = "routerhub-balance";
const ENDPOINT = new URL("https://routerhub.si/v1/balance");
const REFRESH_MS = 5 * 60_000;
const SETTLE_DELAY_MS = 2_000;
const TIMEOUT_MS = 10_000;
const PROVIDERS = new Set(["routerhub-responses", "routerhub-claude", "routerhub-chat"]);

function isRouterHubUrl(value: string): boolean {
  return URL.canParse(value) && new URL(value).origin === ENDPOINT.origin;
}

export default function (pi: ExtensionAPI) {
  let activeProvider: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;

  function cancelRefresh() {
    pending?.abort();
    pending = undefined;
  }

  function clearSettleTimer() {
    clearTimeout(settleTimer);
    settleTimer = undefined;
  }

  function stop() {
    clearInterval(timer);
    timer = undefined;
    cancelRefresh();
    activeProvider = undefined;
  }

  function canRefresh(ctx: ExtensionContext) {
    return settleTimer === undefined && ctx.isIdle();
  }

  async function refresh(ctx: ExtensionContext, provider: string) {
    if (pending || activeProvider !== provider || !canRefresh(ctx)) return;
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    pending = request;

    try {
      const resolved = await ctx.modelRegistry.getProviderAuth(provider);
      signal.throwIfAborted();
      if (!canRefresh(ctx)) return;
      const auth = resolved?.auth;
      if (!auth?.apiKey || (auth.baseUrl !== undefined && !isRouterHubUrl(auth.baseUrl))) {
        ctx.ui.setStatus(STATUS, "RouterHub · нет подходящего API-ключа");
        return;
      }

      const response = await fetch(ENDPOINT, {
        headers: { Authorization: `Bearer ${auth.apiKey}` },
        cache: "no-store",
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("RouterHub HTTP error");
      }
      const data: { currency?: unknown; available_cents?: unknown } | null = await response.json();
      const cents = data?.available_cents;
      if (data?.currency !== "USD" || typeof cents !== "number" || !Number.isSafeInteger(cents) || cents < 0) {
        throw new Error("Invalid RouterHub balance");
      }
      signal.throwIfAborted();
      if (canRefresh(ctx)) ctx.ui.setStatus(STATUS, `RouterHub · $${(cents / 100).toFixed(2)}`);
    } catch {
      if (!request.signal.aborted && canRefresh(ctx)) ctx.ui.setStatus(STATUS, "RouterHub · баланс недоступен");
    } finally {
      if (pending === request) pending = undefined;
    }
  }

  function sync(ctx: ExtensionContext, model = ctx.model) {
    if (!ctx.hasUI) return;
    const provider = model && PROVIDERS.has(model.provider) && isRouterHubUrl(model.baseUrl)
      ? model.provider
      : undefined;
    if (provider === activeProvider) return;

    stop();
    ctx.ui.setStatus(STATUS, undefined);
    if (!provider) return;
    activeProvider = provider;
    timer = setInterval(() => void refresh(ctx, provider), REFRESH_MS);
    timer.unref();
    void refresh(ctx, provider);
  }

  pi.on("session_start", (_event, ctx) => sync(ctx));
  pi.on("model_select", (event, ctx) => sync(ctx, event.model));
  pi.on("agent_start", () => {
    clearSettleTimer();
    cancelRefresh();
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (!activeProvider) return;
    // Даём RouterHub время завершить расчёт, прежде чем читать доступный остаток.
    clearSettleTimer();
    settleTimer = setTimeout(() => {
      settleTimer = undefined;
      if (activeProvider) void refresh(ctx, activeProvider);
    }, SETTLE_DELAY_MS);
    settleTimer.unref();
  });
  pi.on("session_shutdown", () => {
    clearSettleTimer();
    stop();
  });

  pi.registerCommand("routerhub-balance", {
    description: "Обновить баланс RouterHub",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      if (!activeProvider) {
        ctx.ui.notify("Сначала выберите модель RouterHub", "warning");
        return;
      }
      if (!canRefresh(ctx)) {
        ctx.ui.notify("Баланс обновится автоматически после завершения работы агента", "info");
        return;
      }
      await refresh(ctx, activeProvider);
    },
  });
}
