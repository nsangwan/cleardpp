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
  [{}, "/pricing", "/pricing", false, ""],
  [{}, "https://buy.polar.sh/test", "https://buy.polar.sh/test", false, ""],
])(
  "delegates an upgrade click once to /api/v1/intent for %j %s without double-counting",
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
      if (href === "/checkout/pro") {
        expect(fetchMock).not.toHaveBeenCalled();
        return;
      }
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("/api/v1/intent");
      expect(init.method).toBe("POST");
      expect(init.keepalive).toBe(true);
      expect(JSON.parse(init.body)).toEqual({
        action: "upgrade_click",
        tier: dataset.upgradeTier || "pro",
        source,
      });
      if (webdriver || search) {
        expect(init.headers["X-PiStack-Internal"]).toBe("1");
      } else {
        expect(init.headers["X-PiStack-Internal"]).toBeUndefined();
      }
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
      search: "?checkout=success",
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
    const body = JSON.stringify({ stage: "upgrade_click", context: "shared" });
    navigator.sendBeacon(
      legacy,
      new Blob([body], { type: "application/json" }),
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(fetch.mock.calls[1][1].body).toBe(body);
  } finally {
    vi.unstubAllGlobals();
  }
});
