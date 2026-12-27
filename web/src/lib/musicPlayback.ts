// Keep this lock name shared by Hearts, Euchre, Golf, Hand & Foot, and Blackjack, which share an origin.
const MUSIC_LOCK = "cards.background-music.v1";

function isMobileDevice(): boolean {
   if (typeof window === "undefined" || typeof navigator === "undefined") {
      return false;
   }
   const nav = navigator as Navigator & {
      userAgentData?: { mobile?: boolean };
   };
   if (nav.userAgentData?.mobile === true) return true;
   if (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches &&
      window.matchMedia("(hover: none)").matches
   ) {
      return true;
   }
   try {
      return /Android|iPhone|iPad|iPod/i.test(nav.userAgent ?? "");
   } catch {
      return false;
   }
}

/** Hold exclusive playback until disabled, unmounted, or left (pausing when hidden on mobile). */
export function requestMusicPlayback(setOwner: (owner: boolean) => void) {
   let disposed = false;
   let pageActive = true;
   let controller: AbortController | undefined;
   let release: (() => void) | undefined;
   let focusedOnly = !navigator.locks?.request;
   let owner = false;
   const pauseWhenHidden = isMobileDevice();

   const canPlay = () =>
      !disposed && pageActive && (!pauseWhenHidden || !document.hidden);

   const updateOwner = (next: boolean) => {
      if (owner === next) return;
      owner = next;
      setOwner(next);
   };
   // Without Web Locks (for example on HTTP), only the focused tab may play.
   const updateFocus = () => {
      if (focusedOnly) {
         updateOwner(
            !disposed && pageActive && !document.hidden && document.hasFocus()
         );
      }
   };
   const start = () => {
      if (!canPlay() || controller) return;
      if (focusedOnly) {
         updateFocus();
         return;
      }
      const request = new AbortController();
      controller = request;
      void navigator.locks
         .request(MUSIC_LOCK, { signal: request.signal }, async () => {
            if (!canPlay() || request.signal.aborted) {
               if (controller === request) controller = undefined;
               return;
            }
            await new Promise<void>((resolve) => {
               release = resolve;
               updateOwner(true);
            });
         })
         .catch(() => {
            if (disposed || request.signal.aborted) return;
            controller = undefined;
            focusedOnly = true;
            updateFocus();
         });
   };
   const stop = () => {
      // Silence the old owner before making the lock available to another tab.
      updateOwner(false);
      controller?.abort();
      controller = undefined;
      release?.();
      release = undefined;
   };
   const handleVisibilityChange = () => {
      if (focusedOnly) {
         updateFocus();
         return;
      }
      if (!pauseWhenHidden) return;
      if (document.hidden) stop();
      else start();
   };
   const hide = () => {
      pageActive = false;
      stop();
   };
   const show = () => {
      pageActive = true;
      start();
   };
   const blur = () => {
      if (focusedOnly) updateOwner(false);
   };

   window.addEventListener("pagehide", hide);
   window.addEventListener("pageshow", show);
   window.addEventListener("focus", updateFocus);
   window.addEventListener("blur", blur);
   document.addEventListener("visibilitychange", handleVisibilityChange);
   start();

   return () => {
      disposed = true;
      stop();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      window.removeEventListener("focus", updateFocus);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
   };
}
