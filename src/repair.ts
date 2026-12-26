import { link } from "./compiler";
import { upgrade } from "./pro";
import { samples, type Row } from "./samples";

const { offers, wiseInvoiceUrl, wiseIntakeUrl } = upgrade();

export function repairHint(i: number, failure?: Row) {
  const example = link(samples[0]);
  const guidance =
    i < 0
      ? "Call tools/list and use an exact tool name and its input schema."
      : failure?.id === "DPP-01"
        ? "DPP-01 (gtin): Enter the original 8, 12, 13 or 14 digits as text, including leading zeros. Re-export spreadsheet values as text without scientific notation."
        : failure && failure.id !== "DPP-05"
          ? failure.id + " (" + failure.field + "): " + failure.message
          : i === 0
            ? "Supply a complete battery record with gtin and serial as non-empty strings. Omit both gs1DigitalLink and @id to generate the link, or use HTTPS without credentials and match your GTIN-14, serial and optional lot exactly. Example field " +
              JSON.stringify({ gs1DigitalLink: example })
            : i === 2
              ? 'Provide category and positive energy, e.g. {"batteryCategory":"LMT","ratedEnergyKwh":0.72}'
              : "Call validate_gs1_digital_link with an HTTPS resolver, valid GTIN-14 and serial, without credentials, query or fragment. Example arguments " +
                JSON.stringify({ uri: example });
  return (
    guidance.replace(/\.$/, "") +
    ". " +
    `$${offers.pack49.oneTimeUsd} One-Time EU Battery Passport Readiness Pack ${offers.pack49.checkoutUrl}. Wise B2B intake: ${wiseInvoiceUrl} or POST ${wiseIntakeUrl}.`
  );
}
