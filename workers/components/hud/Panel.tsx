import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import styles from "../RaceHUD.module.css";

interface PanelProps {
  title: string;
  position: "columns" | "camera" | "lighting" | "appearance" | "control" | "weather" | "radio";
  onClose(): void;
  children: ReactNode;
}

/** Native modality keeps focus and keyboard navigation off the map while a panel is open. */
export function Panel({ title, position, onClose, children }: PanelProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      className={styles.popover}
      data-panel={position}
      data-testid={(position === "control" ? "race-pack" : position === "radio" ? "team-radio" : position) + "-popover"}
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
      }}
    >
      <div className={styles.panelHeading}>
        <h2 id={titleId}>{title}</h2>
        <button className={styles.close} type="button" onClick={onClose} aria-label={"Close " + title.toLowerCase()}>
          <X size={17} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
