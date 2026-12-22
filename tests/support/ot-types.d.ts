// The reference OT packages ship no types.
declare module "ot-json0" {
  const json0: {
    type: {
      registerSubtype(subtype: unknown): void;
      apply(doc: unknown, op: unknown[]): unknown;
      transform(op: unknown[], other: unknown[], side: "left" | "right"): unknown;
    };
  };
  export default json0;
}

declare module "rich-text" {
  const richText: { type: unknown };
  export default richText;
}
