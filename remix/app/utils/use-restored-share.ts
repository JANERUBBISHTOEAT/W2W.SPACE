import { useNavigate } from "react-router";
import { toast } from "sonner";
import { usePageNavigation } from "./use-page-navigation";

export function useRestoredShare() {
  const navigate = useNavigate();
  const capturePage = usePageNavigation();

  return () => {
    const isCurrentPage = capturePage();
    return (path: string, message: string, level: "success" | "warning" = "success") => {
      const open = () => { void navigate(path); };
      if (isCurrentPage()) {
        toast[level](message);
        open();
        return true;
      }
      toast[level](message, {
        duration: level === "warning" ? Infinity : undefined,
        action: { label: "Open new share", onClick: open },
      });
      return false;
    };
  };
}
