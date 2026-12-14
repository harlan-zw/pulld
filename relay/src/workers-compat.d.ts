// Cloudflare workerd supports URL.canParse natively, though @cloudflare/workers-types omits the static method.
declare namespace URL {
  function canParse(url: string | URL, base?: string | URL): boolean
}
