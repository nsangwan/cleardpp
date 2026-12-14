import { renderSVG } from "uqr";
export const qr = (uri: string) =>
  renderSVG(uri, { ecc: "M", boostEcc: false, border: 4 });
