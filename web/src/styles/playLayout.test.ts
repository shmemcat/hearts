import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const STYLES_DIR = resolve(__dirname);
const GAME_COMPONENTS_DIR = resolve(__dirname, "../components/game");

const playCss = readFileSync(resolve(STYLES_DIR, "play.module.css"), "utf8");
const containersCss = readFileSync(
   resolve(STYLES_DIR, "containers.module.css"),
   "utf8"
);
const gameSeatCss = readFileSync(
   resolve(GAME_COMPONENTS_DIR, "GameSeat.module.css"),
   "utf8"
);
const trickCss = readFileSync(
   resolve(GAME_COMPONENTS_DIR, "Trick.module.css"),
   "utf8"
);

function extractMediaBlock(css: string, queryFragment: string): string {
   const idx = css.indexOf(queryFragment);
   expect(idx).toBeGreaterThan(-1);
   const openBrace = css.indexOf("{", idx);
   expect(openBrace).toBeGreaterThan(-1);
   let depth = 0;
   for (let i = openBrace; i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") {
         depth--;
         if (depth === 0) {
            return css.slice(openBrace + 1, i);
         }
      }
   }
   throw new Error(`Unclosed media block for ${queryFragment}`);
}

function evalClampDvh(expr: string, viewportHeight: number): number {
   const match = expr.match(
      /clamp\(\s*(-?\d+(?:\.\d+)?)px\s*,\s*calc\(\s*(-?\d+(?:\.\d+)?)px\s*\+\s*(-?\d+(?:\.\d+)?)dvh\s*\)\s*,\s*(-?\d+(?:\.\d+)?)px\s*\)/
   );
   if (!match) {
      throw new Error(`Unable to parse clamp expression: ${expr}`);
   }
   const min = Number(match[1]);
   const offset = Number(match[2]);
   const dvhCoeff = Number(match[3]);
   const max = Number(match[4]);
   const preferred = offset + (dvhCoeff / 100) * viewportHeight;
   return Math.min(max, Math.max(min, preferred));
}

function extractRuleProperty(
   block: string,
   selector: string,
   prop: string
): string {
   const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
   const ruleMatch = block.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
   expect(ruleMatch).not.toBeNull();
   const body = ruleMatch![1];
   const match = body.match(new RegExp(`${prop}\\s*:\\s*([^;]+);`));
   if (!match) {
      throw new Error(`Property ${prop} not found inside ${selector}`);
   }
   return match[1].trim();
}

describe("Play layout responsive CSS invariants", () => {
   it("keeps .gameTable max-height clear of top/bottom seats and trick cards across 600px-830px heights", () => {
      const shortPlayBlock = extractMediaBlock(
         playCss,
         "@media only screen and (min-width: 769px) and (max-height: 830px)"
      );
      const shortContainersBlock = extractMediaBlock(
         containersCss,
         "@media only screen and (min-width: 769px) and (max-height: 830px)"
      );
      const shortSeatBlock = extractMediaBlock(
         gameSeatCss,
         "@media only screen and (min-width: 769px) and (max-height: 830px)"
      );

      const gameTableMaxHExpr = extractRuleProperty(
         shortPlayBlock,
         ".gameTable",
         "max-height"
      );
      const gameTableMinHExpr = extractRuleProperty(
         shortPlayBlock,
         ".gameTable",
         "min-height"
      );
      const tableCenterHExpr = extractRuleProperty(
         shortPlayBlock,
         ".tableCenter",
         "height"
      );
      const cardHExpr = extractRuleProperty(
         shortContainersBlock,
         '.content-border-container:has([class*="playContent"])',
         "--hearts-play-card-h"
      );
      const seatPadExpr = extractRuleProperty(
         shortSeatBlock,
         ".gameTableSeat",
         "padding"
      );

      // Single-line seat content height (name 0.95rem + 2px gap + score 0.9rem) is ~38px;
      // use a conservative 40px content height plus top/bottom vertical padding (~46px-52px total).
      const SEAT_CONTENT_H = 40;

      for (const h of [580, 600, 620, 650, 680, 700, 730, 760, 800, 830]) {
         const tableMaxH = evalClampDvh(gameTableMaxHExpr, h);
         const tableMinH = evalClampDvh(gameTableMinHExpr, h);
         const centerH = evalClampDvh(tableCenterHExpr, h);
         const cardH = evalClampDvh(cardHExpr, h);
         const seatPadY = evalClampDvh(seatPadExpr, h);
         const seatH = SEAT_CONTENT_H + 2 * seatPadY;
         const requiredH = 2 * cardH + centerH + 2 * seatH + 16;

         expect(tableMaxH).toBeGreaterThanOrEqual(requiredH);
         expect(tableMinH).toBeLessThanOrEqual(tableMaxH);
         expect(tableMinH).toBeGreaterThanOrEqual(requiredH);
      }

      // Seat labels stay single-line so long names like "Alice (Bot)" never wrap into trick slots.
      expect(gameSeatCss).toMatch(
         /\.gameTableSeatName\s*\{[^}]*white-space:\s*nowrap;/s
      );
      expect(gameSeatCss).toMatch(
         /\.gameTableSeatScore\s*\{[^}]*white-space:\s*nowrap;/s
      );

      // Short-desktop media blocks come after base rules they override.
      expect(
         gameSeatCss.indexOf(
            "@media only screen and (min-width: 769px) and (max-height: 830px)"
         )
      ).toBeGreaterThan(gameSeatCss.indexOf(".gameTableSeatRight"));
      expect(
         trickCss.indexOf(
            "@media only screen and (min-width: 769px) and (max-height: 830px)"
         )
      ).toBeGreaterThan(trickCss.indexOf(".trickTableCenterIcon"));
   });

   it("moves .topBar into normal flow above .gameTableWrapper on narrow desktop widths (769px-1020px)", () => {
      const narrowMatch = playCss.match(
         /@media only screen and \(min-width:\s*769px\) and \(max-width:\s*(\d+)px\)/
      );
      expect(narrowMatch).not.toBeNull();
      const maxWidth = Number(narrowMatch![1]);
      expect(maxWidth).toBeGreaterThanOrEqual(1020);

      const narrowBlock = extractMediaBlock(playCss, narrowMatch![0]);
      const position = extractRuleProperty(narrowBlock, ".topBar", "position");
      const justify = extractRuleProperty(
         narrowBlock,
         ".topBar",
         "justify-content"
      );
      const marginBottom = extractRuleProperty(
         narrowBlock,
         ".topBar",
         "margin-bottom"
      );

      expect(["relative", "static"]).toContain(position);
      expect(justify).toBe("flex-end");
      expect(Number.parseInt(marginBottom, 10)).toBeGreaterThanOrEqual(6);
      // Base .topBar keeps z-index: 25 above round banners and pass center.
      expect(playCss).toMatch(/\.topBar\s*\{[^}]*z-index:\s*25;/s);
   });
});
