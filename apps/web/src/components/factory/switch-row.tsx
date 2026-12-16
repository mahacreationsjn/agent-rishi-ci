import { Switch } from "@/components/ui/switch";

/** A setting that is on or off, with what it does under its name. */
export function SwitchRow({
  label,
  help,
  checked,
  onChange,
}: {
  label: string;
  help: string;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <div className="flex items-start gap-2.5 text-xs">
      <Switch checked={checked} aria-label={label} onCheckedChange={onChange} />
      <span>
        {label}
        <span className="block text-3xs text-muted-foreground">{help}</span>
      </span>
    </div>
  );
}
