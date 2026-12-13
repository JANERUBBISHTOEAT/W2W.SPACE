import { useEffect, useRef } from "react";
import { toast, Toaster } from "sonner";
import { NOTIFICATION_DURATION_MS } from "~/utils/constants";

function dismissBody(target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest("button,a,input,[role=button]")) return false;
  const notice = target.closest<HTMLElement>('[data-sonner-toast][data-dismissible="true"]:not([data-removed="true"])');
  if (!notice) return false;
  const button = notice.querySelector<HTMLButtonElement>("[data-close-button]");
  if (button) { button.click(); return true; }
  // Sonner does not render a close button for loading notifications.
  const id = notice.dataset.testid;
  if (!id) return false;
  const active = toast.getToasts().find(item => item.id === id);
  if (!active) return false;
  if ("onDismiss" in active) active.onDismiss?.(active);
  toast.dismiss(active.id);
  return true;
}

export default function Notifications() {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const onClick = (event: MouseEvent) => {
      const selection = window.getSelection();
      if (event.defaultPrevented || (selection?.toString() && element.contains(selection.anchorNode))) return;
      dismissBody(event.target);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.key !== "Enter" && event.key !== " ")) return;
      if (!dismissBody(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    element.addEventListener("click", onClick);
    element.addEventListener("keydown", onKeyDown);
    return () => {
      element.removeEventListener("click", onClick);
      element.removeEventListener("keydown", onKeyDown);
    };
  }, []);
  return <div className="notifications" ref={container}>
    <Toaster richColors position="top-center" closeButton visibleToasts={1} duration={NOTIFICATION_DURATION_MS}
      toastOptions={{ closeButtonAriaLabel: "Dismiss notification" }} />
  </div>;
}
