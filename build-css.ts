import { transform } from "npm:esbuild@0.25.5";

const input = "./public/style.css";
const output = "./public/style.min.css";

const css = await Deno.readTextFile(input);

const result = await transform(css, {
  loader: "css",
  minify: true,
  legalComments: "none",
});

await Deno.writeTextFile(output, result.code);

console.log(
  `CSS minified: ${css.length} → ${result.code.length} characters`,
);