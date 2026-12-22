import { DEFAULT_SANDBOX_DISK_GB, type DockerTargetConfig } from "@agent-rishi/contracts";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** The disk limit as the form's text. */
export const diskLimitOf = (docker: DockerTargetConfig | null): string =>
  String(docker?.diskGb ?? DEFAULT_SANDBOX_DISK_GB);

/** The Docker target's settings with the limit typed in the form. */
export function withDiskLimit(
  docker: DockerTargetConfig | null,
  typed: string,
): DockerTargetConfig {
  return { ...(docker ?? { image: null, cpus: 2, memoryMb: 4096 }), diskGb: Number(typed) };
}

/** How much disk a container may use (`docs/remote-runners.md` §5.2). */
export function DockerDiskField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor="docker-disk-gb">Disk limit per container (GB)</Label>
      <Input
        id="docker-disk-gb"
        type="number"
        min={1}
        max={10000}
        required
        className="w-32"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <div className="text-[11px] text-muted-foreground">
        A container that holds more is stopped. Its files are kept.
      </div>
    </div>
  );
}
