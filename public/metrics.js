// The shared beacon sends JSON with credentials by default. The collector
// supports anonymous CORS only. Keep all other beacon traffic untouched.
if (navigator.sendBeacon) {
  const send = navigator.sendBeacon.bind(navigator);
  navigator.sendBeacon = (url, body) => {
    // The shared script can still target the old collector during rollout.
    const endpoint = "https://ops.pistacks.com/v1/beacon";
    if (url !== endpoint && url !== "https://ops.preps.in/v1/beacon")
      return send(url, body);
    if (location.hostname !== "dpp.pistacks.com") return true;
    // beacon.js also reports pricing/Polar clicks with the raw checkout URL.
    // app.js sends a single string beacon with the CTA name instead.
    if (body instanceof Blob && body.type === "application/json") {
      body
        .text()
        .then((text) => {
          if (JSON.parse(text).stage !== "upgrade_click") post(text);
        })
        .catch(() => {});
    } else post(body);
    return true;
    function post(body) {
      fetch(endpoint, {
        method: "POST",
        body,
        credentials: "omit",
        keepalive: true,
        mode: "no-cors",
      }).catch(() => {});
    }
  };
}
