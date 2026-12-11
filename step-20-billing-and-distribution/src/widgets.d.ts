// Text modules. The "rules" entry in wrangler.jsonc tells Wrangler (and the tests) to
// bundle these files as strings: the built widgets (dist/widgets/*.html, step 09) and the
// skills' Markdown (skills/**/*.md, step 10).
declare module "*.html" {
  const html: string;
  export default html;
}
declare module "*.md" {
  const markdown: string;
  export default markdown;
}
