import { fireEvent, render, screen, within } from "@testing-library/react";
import { SpectatorsBox } from "./SpectatorsBox";

describe("SpectatorsBox", () => {
   it("renders nothing when 0 spectators are watching", () => {
      const { container, rerender } = render(
         <SpectatorsBox spectators={{ users: [], guestCount: 0 }} />
      );
      expect(container).toBeEmptyDOMElement();

      rerender(<SpectatorsBox spectators={undefined} />);
      expect(container).toBeEmptyDOMElement();
   });

   it("shows the numeric count next to the eye icon even for a single signed-in spectator", () => {
      render(
         <SpectatorsBox
            spectators={{
               users: [{ name: "Alice", icon: "cat", you: false }],
               guestCount: 0,
            }}
         />
      );
      const button = screen.getByRole("button", {
         name: "1 spectator watching",
      });
      expect(button).toHaveTextContent("1");
      expect(button.querySelector("svg")).not.toBeNull();
   });

   it("shows the total count for multiple spectators or guests", () => {
      const { rerender } = render(
         <SpectatorsBox
            spectators={{
               users: [],
               guestCount: 1,
            }}
         />
      );
      expect(
         screen.getByRole("button", { name: "1 spectator watching" })
      ).toHaveTextContent("1");

      rerender(
         <SpectatorsBox
            spectators={{
               users: [
                  { name: "Alice", icon: "cat", you: true },
                  { name: "Bob", icon: "dragon", you: false },
               ],
               guestCount: 2,
            }}
         />
      );
      expect(
         screen.getByRole("button", { name: "4 spectators watching" })
      ).toHaveTextContent("4");
   });

   it("renders popover with profile icons, you badge, and guest count without signed out text", () => {
      render(
         <SpectatorsBox
            spectators={{
               users: [
                  { name: "Bot 1", icon: "cat", you: true },
                  { name: "DragonFan", icon: "dragon", you: false },
               ],
               guestCount: 2,
            }}
         />
      );

      fireEvent.click(
         screen.getByRole("button", { name: "4 spectators watching" })
      );

      const dialog = screen.getByRole("dialog", { name: "Spectators" });
      expect(within(dialog).getByText("Watching (4)")).toBeInTheDocument();
      expect(within(dialog).getByText("Bot 1")).toBeInTheDocument();
      expect(within(dialog).getByText("you")).toBeInTheDocument();
      expect(within(dialog).getByText("DragonFan")).toBeInTheDocument();
      expect(within(dialog).getByText("2 guests")).toBeInTheDocument();
      expect(dialog.textContent?.toLowerCase()).not.toContain("signed out");

      // Uses profile icons directly (not PlayerIcon BOT_RE which would force fa-robot for "Bot 1").
      const items = within(dialog).getAllByRole("listitem");
      expect(items[0].querySelector('svg[data-icon="cat"]')).not.toBeNull();
      expect(items[0].querySelector('svg[data-icon="robot"]')).toBeNull();
      expect(items[1].querySelector('svg[data-icon="dragon"]')).not.toBeNull();
      expect(items[2].querySelector('svg[data-icon="user"]')).not.toBeNull();
   });

   it("shows singular 1 guest label when guestCount is 1", () => {
      render(
         <SpectatorsBox
            spectators={{
               users: [],
               guestCount: 1,
            }}
         />
      );
      fireEvent.click(
         screen.getByRole("button", { name: "1 spectator watching" })
      );
      const dialog = screen.getByRole("dialog", { name: "Spectators" });
      expect(within(dialog).getByText("1 guest")).toBeInTheDocument();
      expect(dialog.textContent?.toLowerCase()).not.toContain("signed out");
   });

   it("closes the popover on outside pointerdown and on Escape", () => {
      render(
         <div>
            <div data-testid="outside">Outside</div>
            <SpectatorsBox
               spectators={{
                  users: [{ name: "Alice", icon: "cat", you: false }],
                  guestCount: 0,
               }}
            />
         </div>
      );

      const trigger = screen.getByRole("button", {
         name: "1 spectator watching",
      });

      // Open; pointerdown inside the popover keeps it open.
      fireEvent.click(trigger);
      const dialog = screen.getByRole("dialog", { name: "Spectators" });
      expect(dialog).toBeInTheDocument();
      fireEvent.pointerDown(dialog);
      expect(
         screen.getByRole("dialog", { name: "Spectators" })
      ).toBeInTheDocument();

      // Outside pointerdown (including touch pointer events) dismisses the popover.
      fireEvent.pointerDown(screen.getByTestId("outside"), {
         pointerType: "touch",
      });
      expect(
         screen.queryByRole("dialog", { name: "Spectators" })
      ).not.toBeInTheDocument();

      // Re-open then close via Escape.
      fireEvent.click(trigger);
      expect(
         screen.getByRole("dialog", { name: "Spectators" })
      ).toBeInTheDocument();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(
         screen.queryByRole("dialog", { name: "Spectators" })
      ).not.toBeInTheDocument();
   });
});
