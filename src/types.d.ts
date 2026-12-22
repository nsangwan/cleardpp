declare module "digital-link.js" {
  export const Utils: { decompressWebUri: (url: string) => string };
}

interface Env {
  OPS_EVAL_INGEST_TOKEN?: string;
}
