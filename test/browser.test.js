import { expect, it, vi } from "vitest";

it("stops the delegated click and sends one anonymous upgrade beacon", async () => {
  const cta = { dataset: { upgradeCta: "post-verify-result" } };
  const sendBeacon = vi.fn();
  const stopPropagation = vi.fn();
  try {
    vi.stubGlobal("document", {
      querySelector: () => null,
      querySelectorAll: (selector) => (selector === ".upgrade" ? [cta] : []),
    });
    vi.stubGlobal("location", { hostname: "dpp.preps.in", pathname: "/" });
    vi.stubGlobal("navigator", { sendBeacon });
    await import("../public/app.js");
    cta.onclick({ stopPropagation });
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(sendBeacon).toHaveBeenCalledOnce();
    const [url, body] = sendBeacon.mock.calls[0];
    expect(url).toBe("https://ops.preps.in/v1/beacon");
    expect(JSON.parse(body)).toEqual({
      app: "cleardpp",
      kind: "funnel",
      route: "/",
      stage: "upgrade_click",
      cta: "post-verify-result",
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
