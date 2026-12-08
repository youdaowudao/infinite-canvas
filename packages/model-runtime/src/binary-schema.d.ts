declare module "js-binary-schema-parser" {
    export function parse(stream: { data: Uint8Array; pos: number }, schema: unknown): unknown;
}
declare module "js-binary-schema-parser/lib/parsers/uint8.js" {
    export function buildStream(data: Uint8Array): { data: Uint8Array; pos: number };
}
declare module "js-binary-schema-parser/lib/schemas/gif.js" {
    const schema: unknown;
    export default schema;
}
