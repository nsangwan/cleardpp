import { expect, it, vi } from "vitest";

it.each([
  [
    { upgradeCta: "post_run_pro", upgradeTier: "pro" },
    "https://buy.polar.sh/test",
    "post_run_pro",
    true,
    "",
  ],
  [{ opsUpgrade: "oem" }, "/pricing", "oem", false, "?internal=1"],
  [{}, "/checkout/pro", "", false, ""],
  [{}, "/checkout/pack49", "", false, ""],
  [{}, "/checkout/starter29", "", false, "?qa=1"],
  [{}, "/pricing", "/pricing", false, ""],
  [{}, "https://buy.polar.sh/test", "https://buy.polar.sh/test", false, ""],
])(
  "avoids duplicate browser intent for %j %s without double-counting",
  async (dataset, href, source, webdriver, search) => {
    vi.resetModules();
    const sendBeacon = vi.fn().mockReturnValue(true);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const document = Object.assign(new EventTarget(), {
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    try {
      vi.stubGlobal("document", document);
      vi.stubGlobal("location", {
        hostname: "dpp.pistacks.com",
        pathname: "/",
        search,
      });
      vi.stubGlobal("navigator", { sendBeacon, webdriver });
      vi.stubGlobal("fetch", fetchMock);
      await import("../public/app.js");
      const sharedClick = vi.fn();
      document.addEventListener("click", sharedClick);
      document.dispatchEvent(new Event("click"));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sendBeacon).not.toHaveBeenCalled();
      expect(sharedClick).toHaveBeenCalledOnce();

      const closest = vi.fn(() => ({
        dataset,
        getAttribute: () => href,
        matches: () => false,
        closest: () => null,
      }));
      Object.assign(document, { closest });
      const click = new Event("click", { cancelable: true });
      document.dispatchEvent(click);
      expect(closest).toHaveBeenCalledWith(
        '[data-upgrade-cta], [data-ops-upgrade], .upgrade, a[href*="buy.polar.sh"], a[href*="/pricing"]',
      );
      expect(click.defaultPrevented).toBe(false);
      // Stopped immediate propagation so beacon.js never fires a second upgrade_click.
      expect(sharedClick).toHaveBeenCalledOnce();
      expect(sendBeacon).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      if (href.includes("polar.sh") || href.startsWith("/checkout/"))
        expect(closest.mock.results[0].value.href).toBe((href.includes("polar.sh") ? "/checkout/pro" : href) + (webdriver || search ? "?internal=1" : ""));
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("reveals and dismisses the ?checkout=success banner and focuses #key", async () => {
  vi.resetModules();
  const banner = { hidden: true };
  const dismissBtn = { onclick: null };
  const keyInput = { focus: vi.fn() };
  const document = Object.assign(new EventTarget(), {
    querySelector: (selector) => {
      if (selector === "#checkout-success-banner") return banner;
      if (selector === "#checkout-success-dismiss") return dismissBtn;
      if (selector === "#key") return keyInput;
      return null;
    },
    querySelectorAll: () => [],
  });
  try {
    vi.stubGlobal("document", document);
    vi.stubGlobal("location", {
      hostname: "dpp.pistacks.com",
      pathname: "/pricing",
      search: "?checkout=success&checkout_id=untrusted",
    });
    vi.stubGlobal("navigator", { webdriver: false });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));
    await import("../public/app.js");
    expect(banner.hidden).toBe(false);
    expect(keyInput.focus).toHaveBeenCalledOnce();
    dismissBtn.onclick();
    expect(banner.hidden).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("routes the shared script's legacy beacon to the new collector only in production", async () => {
  const sendBeacon = vi.fn();
  const fetch = vi.fn().mockResolvedValue(undefined);
  const legacy = "https://ops.preps.in/v1/beacon";
  try {
    vi.stubGlobal("navigator", { sendBeacon });
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("location", { hostname: "localhost" });
    await import("../public/metrics.js");
    navigator.sendBeacon(legacy, "{}");
    expect(fetch).not.toHaveBeenCalled();
    location.hostname = "cleardpp.pistacks.com";
    navigator.sendBeacon(legacy, "{}");
    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://ops.pistacks.com/v1/beacon",
      expect.objectContaining({ body: "{}", credentials: "omit" }),
    );
    navigator.sendBeacon(legacy, JSON.stringify({ stage: "upgrade_click" }));
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = JSON.stringify({ kind: "funnel", stage: "pageview" });
    navigator.sendBeacon(
      legacy,
      new Blob([body], { type: "application/json" }),
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(fetch.mock.calls[1][0]).toBe("/api/funnel");
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ stage: "pageview" });
    vi.stubGlobal("isInternalTraffic", () => true);
    navigator.sendBeacon(legacy, body);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["price", "need_approval", "missing_feature", "dont_trust_output"])(
  "records canceled checkout reason %s without query data",
  async (value) => {
    vi.resetModules();
    const prompt = { hidden: true, contains: () => true };
    const fetch = vi.fn().mockResolvedValue(new Response("{}"));
    try {
      vi.stubGlobal("document", Object.assign(new EventTarget(), {
        querySelector: (s) => s === "#checkout-exit" ? prompt : null,
        querySelectorAll: () => [],
      }));
      vi.stubGlobal("location", {
        hostname: "cleardpp.pistacks.com",
        pathname: "/pricing",
        search: "?checkout=canceled&email=secret@example.com",
      });
      vi.stubGlobal("navigator", { webdriver: false });
      vi.stubGlobal("fetch", fetch);
      await import("../public/app.js");
      expect(prompt.hidden).toBe(false);
      prompt.onclick({ target: { closest: () => ({ value }) } });
      expect(fetch.mock.calls[0][0]).toBe("/api/funnel");
      const body = fetch.mock.calls[0][1].body;
      expect(JSON.parse(body)).toMatchObject({
        stage: "checkout_exit_reason", context: value, route: "/pricing#" + value,
      });
      expect(body).not.toContain("secret");
      navigator.webdriver = true;
      prompt.onclick({ target: { closest: () => ({ value }) } });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
