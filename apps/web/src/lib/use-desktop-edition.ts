import { useQuery } from "@tanstack/react-query";
import { platform } from "@/lib/platform";

export function useDesktopEdition() {
  return useQuery({
    queryKey: ["desktop-edition"],
    enabled: Boolean(platform.desktopEdition),
    queryFn: async () => (await platform.desktopEdition?.()) ?? null,
    staleTime: Infinity,
  }).data;
}
