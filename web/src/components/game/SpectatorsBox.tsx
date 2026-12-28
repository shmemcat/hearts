import React, { useEffect, useRef, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faUser } from "@fortawesome/pro-solid-svg-icons";

import { getProfileIcon } from "@/lib/profileIcons";
import type { SpectatorSummary } from "@/types/game";
import styles from "./SpectatorsBox.module.css";

export interface SpectatorsBoxProps {
   spectators?: SpectatorSummary | null;
}

function EyeIcon({ className }: { className?: string }) {
   return (
      <svg
         className={className}
         viewBox="0 0 24 24"
         fill="currentColor"
         aria-hidden="true"
      >
         <path
            fillRule="evenodd"
            d="M12 4.75C6.5 4.75 2.2 8.2 0.8 11.55C0.65 11.84 0.65 12.16 0.8 12.45C2.2 15.8 6.5 19.25 12 19.25C17.5 19.25 21.8 15.8 23.2 12.45C23.35 12.16 23.35 11.84 23.2 11.55C21.8 8.2 17.5 4.75 12 4.75ZM12 6.8A5.2 5.2 0 1 0 12 17.2A5.2 5.2 0 1 0 12 6.8ZM11.65 8.82A3.2 3.2 0 1 1 8.82 11.65A2 2 0 0 0 11.65 8.82Z"
         />
      </svg>
   );
}

export const SpectatorsBox: React.FC<SpectatorsBoxProps> = ({ spectators }) => {
   const [open, setOpen] = useState(false);
   const containerRef = useRef<HTMLDivElement>(null);

   const users = spectators?.users ?? [];
   const guestCount = spectators?.guestCount ?? 0;
   const total = users.length + guestCount;

   useEffect(() => {
      if (total === 0 && open) {
         setOpen(false);
      }
   }, [total, open]);

   useEffect(() => {
      if (!open) return;

      const handlePointerDown = (event: PointerEvent) => {
         if (
            containerRef.current &&
            !containerRef.current.contains(event.target as Node)
         ) {
            setOpen(false);
         }
      };

      const handleKeyDown = (event: KeyboardEvent) => {
         if (event.key === "Escape") {
            setOpen(false);
         }
      };

      document.addEventListener("pointerdown", handlePointerDown);
      document.addEventListener("keydown", handleKeyDown);
      return () => {
         document.removeEventListener("pointerdown", handlePointerDown);
         document.removeEventListener("keydown", handleKeyDown);
      };
   }, [open]);

   if (total === 0) return null;

   return (
      <div className={styles.wrapper} ref={containerRef}>
         <button
            type="button"
            className={`${styles.trigger} ${open ? styles.triggerOpen : ""}`}
            onClick={() => setOpen((prev) => !prev)}
            aria-expanded={open}
            aria-haspopup="dialog"
            aria-label={
               total === 1
                  ? "1 spectator watching"
                  : `${total} spectators watching`
            }
            title={`Watching (${total})`}
         >
            <EyeIcon className={styles.triggerIcon} />
            <span className={styles.triggerCount}>{String(total)}</span>
         </button>

         {open && (
            <div
               className={styles.popover}
               role="dialog"
               aria-label="Spectators"
            >
               <div className={styles.header}>
                  <EyeIcon className={styles.headerIcon} />
                  <span>Watching ({total})</span>
               </div>
               <ul className={styles.list}>
                  {users.map((spec, index) => (
                     <li key={`${spec.name}-${index}`} className={styles.row}>
                        <span className={styles.iconWrap} aria-hidden="true">
                           <FontAwesomeIcon icon={getProfileIcon(spec.icon)} />
                        </span>
                        <span className={styles.name}>{spec.name}</span>
                        {spec.you && (
                           <span className={styles.youBadge}>you</span>
                        )}
                     </li>
                  ))}
                  {guestCount > 0 && (
                     <li className={`${styles.row} ${styles.guestRow}`}>
                        <span className={styles.iconWrap} aria-hidden="true">
                           <FontAwesomeIcon icon={faUser} />
                        </span>
                        <span className={styles.name}>
                           {guestCount === 1
                              ? "1 guest"
                              : `${guestCount} guests`}
                        </span>
                     </li>
                  )}
               </ul>
            </div>
         )}
      </div>
   );
};
