import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockFetch = vi.fn();

beforeEach(() => {
   vi.resetModules();
   vi.stubEnv("VITE_SHARED_ACCOUNTS", "true");
   vi.stubGlobal("fetch", mockFetch);
   mockFetch.mockReset();
   localStorage.clear();
});

afterEach(() => {
   vi.unstubAllEnvs();
   vi.unstubAllGlobals();
});

describe("listSavedGames", () => {
   it("throws a clean error instead of SyntaxError on empty or HTML error responses", async () => {
      const { listSavedGames } = await import("./savedGames");
      mockFetch.mockResolvedValueOnce({
         ok: false,
         status: 502,
         json: async () => {
            throw new SyntaxError(
               "Failed to execute 'json' on 'Response': Unexpected end of JSON input"
            );
         },
      });

      await expect(listSavedGames("42")).rejects.toThrow(
         "Couldn’t load your saved games."
      );

      mockFetch.mockResolvedValueOnce({
         ok: false,
         status: 429,
         json: async () => {
            throw new SyntaxError("Unexpected token '<'");
         },
      });

      await expect(listSavedGames("42")).rejects.toThrow(
         "Couldn’t load your saved games."
      );
   });

   it("still loads guest saved games during an accounts session blip", async () => {
      const { listSavedGames, rememberBotGame } = await import("./savedGames");
      rememberBotGame("bot-123", "guest");
      mockFetch
         .mockResolvedValueOnce({
            ok: false,
            status: 502,
            json: async () => {
               throw new SyntaxError("Unexpected end of JSON input");
            },
         })
         .mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({
               games: [
                  {
                     id: "bot-123",
                     multiplayer: false,
                     difficulty: "easy",
                     round: 1,
                  },
               ],
            }),
         });

      const games = await listSavedGames("guest");
      expect(games).toHaveLength(1);
      expect(games[0].id).toBe("bot-123");
   });
});
