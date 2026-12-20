import {
   faSeal,
   faUnicorn,
   faUser,
   faUserRobot,
} from "@fortawesome/pro-solid-svg-icons";
import { PROFILE_ICONS, getProfileIcon } from "./profileIcons";

describe("profileIcons", () => {
   it("includes seal and unicorn icons synced with Cards", () => {
      const seal = PROFILE_ICONS.find((entry) => entry.key === "seal");
      const unicorn = PROFILE_ICONS.find((entry) => entry.key === "unicorn");

      expect(seal).toEqual({
         key: "seal",
         label: "Seal",
         icon: faSeal,
         category: "Symbols",
      });
      expect(unicorn).toEqual({
         key: "unicorn",
         label: "Unicorn",
         icon: faUnicorn,
         category: "Animals",
      });

      expect(getProfileIcon("seal")).toBe(faSeal);
      expect(getProfileIcon("unicorn")).toBe(faUnicorn);
   });

   it("resolves default user, robot, and unknown fallbacks", () => {
      expect(getProfileIcon("user")).toBe(faUser);
      expect(getProfileIcon("robot")).toBe(faUserRobot);
      expect(getProfileIcon("does-not-exist")).toBe(faUser);
      expect(getProfileIcon(null)).toBe(faUser);
      expect(getProfileIcon(undefined)).toBe(faUser);
   });
});
