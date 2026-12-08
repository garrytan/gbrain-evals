// gbrain v0.60.818.0+ imports @jsquash/png's WASM asset with `{ type: 'file' }`,
// which resolves to a default string path in Bun; the package's own .wasm.d.ts
// exports only WASM bindings without a default export.
export {};

declare module '@jsquash/png/codec/pkg/squoosh_png_bg.wasm' {
  const asset: string;
  export default asset;
}
