import { useTranslation } from "react-i18next";
import { LoaderCircleIcon } from "@/icons/loader-circle";
import { cn } from "@/utils";

function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  const { t } = useTranslation("common");
  return (
    <LoaderCircleIcon
      data-slot="spinner"
      role="status"
      aria-label={t("loading")}
      className={cn("size-4 animate-spin", className)}
      {...props}
    />
  );
}

export { Spinner };
