import { type LoaderFunctionArgs, redirect } from "react-router";
import { resolveToken } from "~/utils/share.server";

export const loader = async ({ params }: LoaderFunctionArgs) => {
  const token = params.token ?? "";
  const result = await resolveToken(token, false, true);
  if (result?.type === "text") return redirect(`/texts/${result.share.id}`);
  if (result?.type === "file") {
    // Pin the file selected by this request in case the alias is recycled before hydration.
    return redirect(`/?${new URLSearchParams({ token, shareId: result.share.id })}`);
  }
  return redirect("/?message=Invalid+Token");
};
