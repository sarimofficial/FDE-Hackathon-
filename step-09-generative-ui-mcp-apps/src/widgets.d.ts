// The built widgets (dist/widgets/*.html) are imported as text: the "rules" entry in
// wrangler.jsonc tells Wrangler (and the tests) to bundle .html files as strings.
declare module "*.html" {
  const html: string;
  export default html;
}
