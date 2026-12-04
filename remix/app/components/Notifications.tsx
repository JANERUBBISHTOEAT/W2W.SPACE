import { useEffect, useRef } from "react";
import { Toaster } from "sonner";

function closeButtonFor(target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest("button,a,input,[role=button]")) return;
  return target.closest('[data-sonner-toast][data-dismissible="true"]:not([data-removed="true"])')
    ?.querySelector<HTMLButtonElement>("[data-close-button]");
}

export default function Notifications() {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const onClick = (event: MouseEvent) => {
      const selection = window.getSelection();
      if (event.defaultPrevented || (selection?.toString() && element.contains(selection.anchorNode))) return;
      closeButtonFor(event.target)?.click();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.key !== "Enter" && event.key !== " ")) return;
      const button = closeButtonFor(event.target);
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      button.click();
    };
    element.addEventListener("click", onClick);
    element.addEventListener("keydown", onKeyDown);
    return () => {
      element.removeEventListener("click", onClick);
      element.removeEventListener("keydown", onKeyDown);
    };
  }, []);
  return <div className="notifications" ref={container}>
    <Toaster richColors position="top-center" closeButton visibleToasts={1}
      toastOptions={{ closeButtonAriaLabel: "Dismiss notification" }} />
  </div>;
}
