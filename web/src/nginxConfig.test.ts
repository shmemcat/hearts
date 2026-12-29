import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const WEB_ROOT = resolve(__dirname, "..");

function extractLocationBlock(config: string, header: string): string {
   const idx = config.indexOf(header);
   expect(idx).toBeGreaterThan(-1);
   const openBrace = config.indexOf("{", idx);
   expect(openBrace).toBeGreaterThan(-1);
   const closeBrace = config.indexOf("}", openBrace);
   expect(closeBrace).toBeGreaterThan(openBrace);
   return config.slice(openBrace + 1, closeBrace);
}

describe("Nginx static asset caching precedence", () => {
   for (const file of ["nginx.cards.conf", "nginx.conf"]) {
      it(`${file} uses ^~ prefix modifier for /assets/ with 404 fallback and immutable caching`, () => {
         const config = readFileSync(resolve(WEB_ROOT, file), "utf8");

         expect(config).not.toMatch(/^\s*location\s+\/assets\/\s*\{/m);

         const assetsBlock = extractLocationBlock(
            config,
            "location ^~ /assets/"
         );
         expect(assetsBlock).toMatch(/try_files\s+\$uri\s+=404;/);
         expect(assetsBlock).toMatch(
            /add_header\s+Cache-Control\s+"public,\s*max-age=31536000,\s*immutable";/
         );
      });
   }
});
